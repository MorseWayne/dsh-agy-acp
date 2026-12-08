import { cancelled, canFinishConfinedTurn, policyKey, SessionPolicyChangedError, type DecidePermissionOptions, type SessionPolicy, type FilePolicy } from './permission-manager.ts'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addAbortListener, EventEmitter } from 'node:events'
import { AcpClient, AcpProcessExitError, AcpRpcError, AcpTimeoutError } from '../acp/client.ts'
import { transcriptCandidates } from '../acp/transcript-usage.ts'
import { diagnosticAuxiliaryPurpose, logDiagnostic, PromptDiagnostics } from '../acp/prompt-diagnostics.ts'
import type { McpToolView } from '../common/mcp-step.ts'
import { resolveModelAccountRoute } from '../common/account-routing.ts'
import {
  AccountVerificationError,
  accountVerificationErrorCode,
  classifyAccountVerificationError,
  formatAccountVerificationReason,
  isAccountVerificationError,
} from '../common/account-verification.ts'
import { enforcesGeoFence, isGeoUnsupportedError } from '../common/geo.ts'
import { sanitizeDiagnosticText } from '../common/sanitize.ts'
import {
  supportsMcpHttp,
  supportsSessionLoad,
  supportsSessionResume,
  type AcpConfigOption,
  type AcpMcpServerSpec,
  type AcpUsage,
  type InitializeResult,
  type PromptContentBlock,
  type SessionLoadResult,
  type SessionNewResult,
  type SessionPromptResult,
  type SessionResumeResult,
  type SessionUpdatePayload,
  type RequestPermissionParams,
  type RequestPermissionResult,
} from '../acp/protocol.ts'
import {
  PROVIDER_ID,
  type AcpCapabilitiesSnapshot,
  type AccountEgressSnapshot,
  type AccountFailureOptions,
  type AccountHealthSnapshot,
  type AccountLease,
  type AccountLoginSessionSnapshot,
  type AccountProvider,
  type AccountQuotaSample,
  type AcpModelOption,
  type EnvironmentSnapshot,
  type McpBridgeSnapshot,
  type McpToolCatalogSnapshot,
  type PluginConfig,
  type ReviewProviderOption,
  type SessionSummary,
  type StatusSnapshot,
  type UsageTotals,
} from '../common/types.ts'

import { MultiAccountPool, NO_ENABLED_ACCOUNTS, classifyAccountError, isAuthFailureError, isQuotaOrRateLimitError, isTosViolationError } from './account-pool.ts'
import { UsageStore } from './usage-store.ts'
import {
  AccountQuotaError,
  mapQuotaGroupsToFamilies,
  readAccountQuota,
  readDirectAccountQuota,
  requireFileCredentialMode,
} from './account-quota.ts'
import { EgressBlockedError, EgressGuard } from './egress-guard.ts'
import { createPrivateProcessTemp } from './session-cleanup.ts'
import { matchesBindingAccount, type SessionIndex } from './session-index.ts'
import { defaultEffort, sortedEfforts } from '../common/effort.ts'
import { createTurnOutcomeWatcher } from '../acp/turn-outcome.ts'
import { mapUsage } from '../acp/usage.ts'
import { mergeModelCatalog, modelCatalog, selectOption, values, type ModelCatalog } from './model-catalog.ts'

export class EgressCheckError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
  }
}

export class UnsupportedModelError extends Error {
  constructor(
    readonly accountId: string,
    readonly model: string,
    message = `ACP account ${accountId} did not advertise model ${model}`,
  ) {
    super(message)
    this.name = 'UnsupportedModelError'
  }
}

export interface ManagedAcpSession {
  models: AcpModelOption[]
  modelRoutes: ModelCatalog['routes']
  dshSessionKey: string
  acpSessionId: string
  accountId: string
  cwd: string
  currentModel: string
  /** Requested model ID used by account routing; upstream may expose a different canonical ID. */
  routingModel?: string
  currentEffort: string
  currentMode: string
  title?: string
  resumed?: boolean
  resumedVia?: 'resume' | 'load'
  mcpTransport?: 'http' | 'stdio' | 'none'
  promptCapabilities?: {
    image?: boolean
    audio?: boolean
    embeddedContext?: boolean
  }
  configOptions: AcpConfigOption[]
  hasMcpServers?: boolean
  supportsSystemPromptAppend?: boolean
  appliedSystemHash?: string | null
  appliedCompactionId?: string | null
  contextUsed: number | null
  contextSize: number
  lastActiveAt: number
}

export interface AuxiliaryPromptParams {
  purpose?: string
  sessionKey?: string
  model?: string
  effort?: string
  /** When true and `effort` is not specified, pick the model's lowest available `thought_level`. */
  preferLowestEffort?: boolean
  verifySelection?: boolean
  systemPromptAppend: string
  systemFallbackBlock: PromptContentBlock
  prompt: PromptContentBlock[]
  signal?: AbortSignal
  timeoutMs?: number
  onUpdate?: (update: SessionUpdatePayload) => void
}

function emptyUsageTotals(): UsageTotals {
  return { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0 }
}

interface AccountModelCatalog {
  catalog: ModelCatalog
  complete?: boolean
  unsupportedModels?: Set<string>
  /** Selected base models whose live thought selector gave authoritative choices. */
  observedEfforts?: Map<string, ReadonlySet<string>>
  image?: boolean
  windows: Map<string, number>
}

type CatalogRefreshSource = 'menu' | 'request' | 'runtime' | 'retry'
type CatalogProbeSource = CatalogRefreshSource | 'manual' | 'account-verification' | 'enterprise-login'
const CATALOG_TTL_MS = 5 * 60_000
// 菜单只展示模型；较短的请求预检时效不受这个展示窗口影响。
const CATALOG_MENU_TTL_MS = 30 * 60_000

interface MenuObservation {
  catalog: ModelCatalog
  expiresAt: number
  menuRefreshAt: number
  initResult?: InitializeResult
  tier: string | null
}

export interface CallModelCapabilities {
  model: AcpModelOption
  image: boolean
  contextWindow?: number
}

interface TurnPermissions {
  requests: number
  pending: Set<string>
  granted: Set<string>
  interruptedBeforeGrant?: string
}

export interface SessionPoolDeps {
  getConfig: () => PluginConfig
  resolveBin: () => string | null
  readPolicy: (key: string) => SessionPolicy
  prepareArgv: (argv: string[], policy: FilePolicy, signal?: AbortSignal) => Promise<string[]>
  onPermission?: (req: RequestPermissionParams, key: string, signal: AbortSignal, launchPolicy: SessionPolicy, opts?: DecidePermissionOptions) => Promise<RequestPermissionResult>
  isMcpBridgeActive?: () => boolean
  getMcpBridgeSnapshot?: () => McpBridgeSnapshot
  getMcpToolCatalog?: () => McpToolCatalogSnapshot | undefined
  getEnvironmentSnapshot?: () => EnvironmentSnapshot
  onAccountVerification?: (accountId: string, result: 'verified' | 'local_only') => void
  getActiveLoginSnapshot?: () => AccountLoginSessionSnapshot | null
  listReviewProviders?: () => ReviewProviderOption[]
  onConfigPatch?: (patch: Partial<PluginConfig>) => void | Promise<void>
  onConfigReset?: () => void | Promise<void>
  hasPersistedConfig?: () => boolean
  onSessionClosed?: (key: string) => void
  accountProvider?: AccountProvider
  egressGuard?: EgressGuard
  sessionIndex?: SessionIndex
  usageStore?: UsageStore
  getMcpServers?: (sessionKey: string, opts?: { preferHttp?: boolean; listMcpTools?: McpToolView }) => Promise<AcpMcpServerSpec[]>
  log?: (msg: string) => void
}

/**
 * Manages persistent `agy acp` processes (one per DSH session and policy) and maps DSH session keys
 * to long-lived ACP sessions, eliminating per-turn CLI cold starts while supporting
 * multi-account isolation and failover.
 */
export class AcpSessionPool extends EventEmitter {
  private readonly clients = new Map<string, AcpClient>()
  private readonly policies = new Map<string, string>()
  private readonly auxiliaryTargets = new Map<string, Set<AbortController>>()
  private readonly opening = new Map<string, AbortController>()
  private readonly active = new Map<string, { controller: AbortController; launchPolicy: SessionPolicy; retire: boolean; permissions: TurnPermissions; done: Promise<void>; settle(): void }>()
  private readonly lifetime = new AbortController()
  private disposed = false
  private traceSession = process.env.DSH_AGY_ACP_TRACE_SESSION
  private readonly quotaSamples = new Map<string, AccountQuotaSample>()
  private readonly quotaReads = new Map<string, Promise<void>>()
  private configQueue: Promise<void> = Promise.resolve()
  private catalogGeneration = 0
  private leaseRevision = 0
  private readonly generations = new Map<string,{version:number; revision:number; controller:AbortController}>()
  private generation(id:string) {
    let current = this.generations.get(id)
    if (!current) { current = {version:0, revision:0, controller:new AbortController()}; this.generations.set(id,current) }
    return current
  }
  private catalogProbe?: Promise<AcpModelOption[]>
  private catalogRetry?: ReturnType<typeof setTimeout>
  private catalogRetryCount = 0
  private catalogSignature = ''
  private catalogScope = ''
  private catalogController = new AbortController()
  private catalogBackoffUntil = 0
  private readonly sessions = new Map<string, ManagedAcpSession>()
  private readonly sessionEnvs = new Map<string, NodeJS.ProcessEnv | undefined>()

  /** Effective process environment bound to this session's account (if isolated). */
  accountEnvFor(session: ManagedAcpSession): NodeJS.ProcessEnv | undefined {
    // Undefined is a legitimate environment only for a still-bound explicit host.
    if (!this.owns(session)) throw new Error('ACP session no longer belongs to this account')
    this.assertAccountEnabled(session.accountId)
    return this.sessionEnvs.get(session.dshSessionKey)
  }

  /** Where agy writes this session's per-call transcript, under the account's own HOME. */
  transcriptPaths(session: ManagedAcpSession): string[] {
    return transcriptCandidates(session.acpSessionId, this.accountEnvFor(session))
  }
  private readonly sessionUnsubs = new Map<string, () => void>()
  private readonly accountProvider: AccountProvider
  private readonly egressGuard: EgressGuard
  private readonly menuObservations = new Map<string, MenuObservation>()
  private readonly accountCatalogs = new Map<string, AccountModelCatalog>()
  // Freshness of a successful targeted handshake, not proof of model or effort support.
  private readonly targetProbeExpiry = new Map<string, number>()
  private readonly targetProbes = new Map<string, { done: Promise<void>; controller: AbortController; waiters: number }>()
  private lastError: string | null = null
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private readonly usageStore: UsageStore
  private usageTotals: UsageTotals = emptyUsageTotals()

  constructor(private readonly deps: SessionPoolDeps) {
    super()
    this.accountProvider = deps.accountProvider ?? new MultiAccountPool({ accounts: [], modelRouting: deps.getConfig().modelAccountRouting })
    this.usageStore = deps.usageStore ?? new UsageStore({ persist: false })
    this.egressGuard = deps.egressGuard ?? new EgressGuard({ log: deps.log })
    this.sweepTimer = setInterval(() => {
      void this.sweepIdleSessions()
    }, 60_000)
    this.sweepTimer.unref?.()
  }

  private accountSource(id: string) {
    const profile = this.accountProvider.getProfile ? this.accountProvider.getProfile(id) :
      this.accountProvider.getHealthSnapshots().find(a => a.id === id)
    return profile && (profile.source ?? 'host')
  }

  private accountLabel(accountId: string): string {
    return this.accountProvider.getHealthSnapshots?.().find(a => a.id === accountId)?.label ?? accountId
  }

  private findActiveGeoBlockedError(exclude?: ReadonlySet<string>): EgressBlockedError | null {
    const mode = this.deps.getConfig().geoFenceMode
    if (mode === 'off' || mode === 'warn') return null
    const now = Date.now()
    for (const acc of this.accountProvider.getHealthSnapshots?.() ?? []) {
      if (!acc.enabled || exclude?.has(acc.id)) continue
      const env = this.accountProvider.getAccountEnv?.(acc.id)
      const snap = this.egressGuard.getSnapshot(acc.id, env)
      if (!snap || snap.expiresAt <= now) continue
      if (snap.status === 'unsupported' || (mode === 'strict' && (snap.status === 'unknown' || snap.status === 'error'))) {
        return new EgressBlockedError(acc.id, acc.label, snap)
      }
    }
    return null
  }

  private recordUnsupportedModel(accountId: string, model: string): void {
    if (!model.trim() || this.disposed || !this.accountStates().some(a => a.enabled && a.id === accountId)) return
    const account: AccountModelCatalog = this.accountCatalogs.get(accountId) ?? {
      catalog: { models: [], routes: new Map() },
      windows: new Map(),
    }
    account.unsupportedModels ??= new Set()
    account.unsupportedModels.add(model)
    this.accountCatalogs.set(accountId, account)
  }

  private isAccountModelKnownUnsupported(accountId: string, model: string): boolean {
    if (!model.trim()) return false
    const entry = this.accountCatalogs.get(accountId)
    if (!entry) return false
    if (entry.unsupportedModels?.has(model)) return true
    return Boolean(entry.complete && !entry.catalog.routes.has(model))
  }

  private accountEffortSupport(accountId: string, model: string, effort: string): boolean | undefined {
    const account = this.accountCatalogs.get(accountId)
    const route = account?.catalog.routes.get(model)
    if (route?.kind === 'legacy') return false
    if (route?.effort) return route.effort === effort
    const choices = account?.observedEfforts?.get(model)
    if (choices) return choices.has(effort)
    // Fixed variants for a non-current base prove positive choices only.
    return account?.catalog.models.find(m => m.value === model)?.efforts.includes(effort) || undefined
  }

  private excludeUnsupportedAccounts(model: string | undefined, exclude?: ReadonlySet<string>, effort?: string): ReadonlySet<string> | undefined {
    if (!model?.trim() || this.isStrictModelRoute(model)) return exclude
    const merged = new Set(exclude)
    const unknown: string[] = []
    let hasKnownEffort = false
    for (const { id, enabled } of this.accountStates()) {
      if (!enabled || exclude?.has(id)) continue
      const effortSupport = effort ? this.accountEffortSupport(id, model, effort) : undefined
      if (this.isAccountModelKnownUnsupported(id, model) || effortSupport === false) merged.add(id)
      else if (effortSupport === undefined) unknown.push(id)
      else if (this.accountEligible(id, model)) hasKnownEffort = true
    }
    if (effort && hasKnownEffort) for (const id of unknown) merged.add(id)
    return merged.size === (exclude?.size ?? 0) ? exclude : merged
  }

  private async acquireAccountLease(
    sessionKey: string,
    model: string | undefined,
    excludeAccountIds?: ReadonlySet<string>,
    effort?: string,
  ): Promise<AccountLease> {
    try {
      if (model !== undefined) this.assertModelAccountAvailable(model)
      else if (this.enabledAccountCount() === 0) throw new Error(NO_ENABLED_ACCOUNTS)
      const effectiveExclude = this.excludeUnsupportedAccounts(model, excludeAccountIds, effort)
      const started = this.leaseRevision
      let lease: AccountLease
      try {
        lease = await this.accountProvider.acquire(sessionKey, model, effectiveExclude)
      } catch (err) {
        // Entitlements can change. Relax only the catalog hint, never scheduler health,
        // a strict binding, or accounts already tried by this request.
        if (effectiveExclude === excludeAccountIds || !isNoHealthyAccounts(err) || this.isStrictModelRoute(model ?? '')) throw err
        lease = await this.accountProvider.acquire(sessionKey, model, excludeAccountIds)
      }
      try {
        this.assertAccountEnabled(lease.accountId)
        if (excludeAccountIds?.has(lease.accountId)) throw new Error(`ACP scheduler returned already-tried account ${lease.accountId}`)
        if (this.generation(lease.accountId).revision > started) throw new Error('Account credentials changed during lease acquisition; retry')
        return lease
      } catch (err) { lease.release(); throw err }
    } catch (err) {
      if (isNoHealthyAccounts(err)) {
        const geoErr = this.findActiveGeoBlockedError(excludeAccountIds)
        if (geoErr) throw geoErr
      }
      throw err
    }
  }

  async assertEgressAllowed(
    accountId: string,
    env: NodeJS.ProcessEnv | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    this.assertAccountEnabled(accountId)
    const mode = this.deps.getConfig().geoFenceMode
    if (mode === 'off') return
    const prev = this.egressGuard.getSnapshot(accountId, env)
    try {
      const snap = await this.egressGuard.assertAllowed({
        accountId,
        accountLabel: this.accountLabel(accountId),
        env,
        mode,
        signal,
      })
      if (snap) {
        if (snap.status === 'supported') {
          this.accountProvider.clearGeoBlock?.(accountId)
        }
        if (!prev || prev.checkedAt !== snap.checkedAt || prev.status !== snap.status) {
          this.emitStatus()
        }
      }
    } catch (err) {
      if (err instanceof EgressBlockedError) {
        if (!enforcesGeoFence(this.deps.getConfig().geoFenceMode)) return
        this.accountProvider.markGeoBlocked?.(accountId, err.snapshot.expiresAt, err.message)
        this.emitStatus()
      }
      throw err
    }
  }

  async checkAccountEgress(accountId?: string): Promise<void> {
    if (this.disposed || !this.deps.getConfig().enabled) {
      throw new EgressCheckError('ACP 插件未启用', 409)
    }
    const accounts = this.accountProvider.getHealthSnapshots?.() ?? []
    const probeOne = async (id: string): Promise<AccountEgressSnapshot> => {
      const env = this.accountProvider.getAccountEnv?.(id)
      const snap = await this.egressGuard.check(id, env, { force: true, signal: this.lifetime.signal })
      if (snap.status === 'supported') {
        this.accountProvider.clearGeoBlock?.(id)
      } else if (snap.status === 'unsupported' && enforcesGeoFence(this.deps.getConfig().geoFenceMode)) {
        this.accountProvider.markGeoBlocked?.(id, snap.expiresAt, snap.reason)
      }
      return snap
    }

    let anySupported = false
    if (accountId !== undefined) {
      const target = accounts.find(a => a.id === accountId)
      if (!target) {
        throw new EgressCheckError('未找到该账号', 404)
      }
      if (!target.enabled) throw new EgressCheckError('账号已停用', 409)
      const snap = await probeOne(accountId)
      anySupported = snap.status === 'supported'
    } else {
      const enabled = accounts.filter(a => a.enabled)
      const results = await Promise.all(enabled.map(a => probeOne(a.id)))
      anySupported = results.some(r => r.status === 'supported')
    }

    if (anySupported && this.lastError && (this.lastError.startsWith('[安全拦截]') || this.lastError.startsWith('[地域风控熔断]'))) {
      this.lastError = null
      void this.refreshModels().catch(() => {})
    }
    this.emitStatus()
  }

  onGeoPolicyChanged(): void {
    if (enforcesGeoFence(this.deps.getConfig().geoFenceMode)) return
    this.accountProvider.clearGeoBlock?.()
    if (/^\[(?:安全拦截|地域(?:风控|限制)熔断)\]/.test(this.lastError ?? '')) this.lastError = null
    this.emitStatus()
  }

  recordGeoRejection(accountId: string, env?: NodeJS.ProcessEnv, publishError = true): AccountEgressSnapshot | null {
    if (!enforcesGeoFence(this.deps.getConfig().geoFenceMode)) return null
    this.assertAccountEnabled(accountId)
    const resolvedEnv = env ?? this.accountProvider.getAccountEnv?.(accountId)
    const snap = this.egressGuard.recordGeoRejection(accountId, resolvedEnv, () => {
      if (!this.disposed) this.emitStatus()
    })
    this.accountProvider.markGeoBlocked?.(accountId, snap.expiresAt, snap.reason)
    if (publishError) {
      this.lastError = `[地域风控熔断] 账号“${this.accountLabel(accountId)}”触发上游 Google 地域限制（400），已在本地熔断 60 秒；请切换至支持地区节点后点击「检测出口」。`
    }
    this.emitStatus()
    return snap
  }

  notifyStatusChange(): void {
    this.reconcileMenuAccounts()
    this.emitStatus()
  }

  reportAccountSuccess(accountId: string, model: string): void {
    this.accountProvider.reportSuccess?.(accountId, model)
    this.emitStatus()
  }

  reportAccountFailure(accountId: string, model: string, error: unknown, options?: AccountFailureOptions): void {
    this.recordAccountFailureUsage(accountId, model, error, options)
    // The account scheduler itself applies a geo cooldown on reportFailure.
    if (enforcesGeoFence(this.deps.getConfig().geoFenceMode) || classifyAccountError(error) !== 'geo') {
      this.accountProvider.reportFailure?.(accountId, model, error, options)
    }
    this.emitStatus()
  }

  // Broken session history is a failed turn, but must not affect the account scheduler.
  recordAccountFailureUsage(accountId: string, model: string, error: unknown, options?: AccountFailureOptions): void {
    if (this.disposed || (error instanceof Error && (error.name === 'AbortError' ||
      ('code' in error && error.code === 'ABORT_ERR')))) return
    this.usageStore.recordFailure({ accountId, accountLabel: this.accountLabel(accountId), model,
      rateLimited: options?.code === 'QUOTA_EXHAUSTED' || isQuotaOrRateLimitError(error) })
  }

  clearAccountCooldown(accountId?: string): void {
    this.accountProvider.clearCooldown?.(accountId)
    this.emitStatus()
  }

  getAccountHealthSnapshots(): AccountHealthSnapshot[] {
    return (this.accountProvider.getHealthSnapshots?.() ?? []).map(account => {
      const egress = account.enabled ? this.egressGuard.getSnapshot(account.id, this.accountProvider.getAccountEnv?.(account.id)) : undefined
      return {
        ...account,
        ...(egress ? { egress } : {}),
        quota: this.quotaSamples.get(account.id),
        quotaRefreshUnavailable: !this.deps.getConfig().enabled ? 'ACP 插件未启用' : account.quotaRefreshUnavailable,
      }
    })
  }

  /** Observation only: never acquire a scheduler-selected fallback or change local cooldowns. */
  async refreshAccountQuota(id: string, opts?: { maxAgeMs?: number }): Promise<void> {
    if (this.disposed || !this.deps.getConfig().enabled) throw new AccountQuotaError('ACP 插件未启用', 409)
    const account = this.getAccountHealthSnapshots().find(a => a.id === id)
    if (!account) throw new AccountQuotaError('未找到该账号', 404)
    if (account.quotaRefreshUnavailable || !account.enabled || !this.accountProvider.acquireQuotaLease) {
      throw new AccountQuotaError(account.quotaRefreshUnavailable || '此账号不支持配额查询', 409)
    }
    if (typeof opts?.maxAgeMs === 'number' && Number.isFinite(opts.maxAgeMs) && opts.maxAgeMs > 0) {
      const existing = this.quotaSamples.get(id)
      const now = Date.now()
      if (existing && now - existing.sampledAt < opts.maxAgeMs) {
        const hasExpiredBucket = existing.groups.some(
          g =>
            (g.fiveHour?.resetAt != null && g.fiveHour.resetAt <= now) ||
            (g.sevenDay?.resetAt != null && g.sevenDay.resetAt <= now),
        )
        if (!hasExpiredBucket) return
      }
    }
    const pending = this.quotaReads.get(id)
    if (pending) return pending
    const task = this.probeAccountQuota(id).finally(() => { if (this.quotaReads.get(id) === task) this.quotaReads.delete(id) })
    this.quotaReads.set(id, task)
    return task
  }

  private async probeAccountQuota(id: string): Promise<void> {
    const bin = this.deps.resolveBin()
    if (!bin) throw new AccountQuotaError('未找到 agy CLI', 503)
    const cwd = this.deps.getConfig().workspaceRoot || process.cwd()
    const signal = AbortSignal.any([this.lifetime.signal, this.generation(id).controller.signal])
    const lease = await this.accountProvider.acquireQuotaLease!(id)
    try {
      signal.throwIfAborted()
      if (lease.accountId !== id) throw new AccountQuotaError('账号环境不匹配，未查询配额', 409)
      try {
        await this.assertEgressAllowed(lease.accountId, lease.env, signal)
      } catch (err) {
        if (err instanceof EgressBlockedError) {
          throw new AccountQuotaError(err.message, 451)
        }
        throw err
      }
      const policy: FilePolicy = { sessionId: '__quota__', mode: 'read-only', workspaceRoot: cwd }
      if (lease.requiresFileCredentialMode) {
        const versionArgv = await this.deps.prepareArgv([bin, '--version'], policy, signal)
        await requireFileCredentialMode(versionArgv, lease.env, cwd, signal)
      }
      let groups = lease.directQuotaHome
        ? await readDirectAccountQuota(lease.env, signal, { accountHome: lease.directQuotaHome })
        : null
      let source: 'direct' | 'cli' = 'direct'
      if (!groups?.length) {
        signal.throwIfAborted()
        source = 'cli'
        const argv = await this.deps.prepareArgv([bin, '-p', '/usage', '--output-format', 'stream-json'], policy, signal)
        groups = await readAccountQuota(argv, lease.env, cwd, signal)
      }
      signal.throwIfAborted()
      const sample: AccountQuotaSample = { groups, sampledAt: Date.now(), source }
      this.quotaSamples.set(id, sample)
      this.accountProvider.markAuthVerified?.(id)
      if (this.deps.getConfig().quotaAwareScheduling) {
        this.applySampleToScheduler(id, sample)
      }
      this.emitStatus()
    } catch (err) {
      if (!signal.aborted) {
        if (err instanceof AccountQuotaError && err.verificationKind) {
          this.reportAccountFailure(id, '', err, { code: accountVerificationErrorCode(err.verificationKind) })
        } else if (isAccountVerificationError(err)) {
          const kind = classifyAccountVerificationError(err)!
          this.reportAccountFailure(id, '', err, { code: accountVerificationErrorCode(kind) })
        }
      }
      throw err
    } finally { lease.release() }
  }

  private applySampleToScheduler(accountId: string, sample: AccountQuotaSample): void {
    if (!this.accountProvider.updateQuota) return
    const mapped = mapQuotaGroupsToFamilies(sample.groups)
    this.accountProvider.clearQuotaSamples?.(accountId)
    for (const [family, buckets] of Object.entries(mapped)) {
      if (buckets) {
        this.accountProvider.updateQuota(accountId, family as Parameters<NonNullable<AccountProvider['updateQuota']>>[1], buckets)
      }
    }
  }

  syncQuotaSchedulingMode(): void {
    if (this.deps.getConfig().quotaAwareScheduling) {
      for (const [id, sample] of this.quotaSamples) {
        this.applySampleToScheduler(id, sample)
      }
    } else {
      this.accountProvider.clearQuotaSamples?.()
    }
  }

  private callAccountFor(model: string): string | undefined {
    const route = resolveModelAccountRoute(this.accountProvider.getModelRouting?.(), model)?.rule
    if (route?.fallback === 'strict') return route.accountId
    // The host adapter interface provides no conversation ID here. A preferred
    // account with automatic fallback is not a reliable account identity.
    const enabled = this.accountStates().filter(a => a.enabled)
    return enabled.length === 1 ? enabled[0]?.id : undefined
  }

  async resolveCallModelCapabilities(model: string, signal?: AbortSignal): Promise<{ capabilities?: CallModelCapabilities } | undefined> {
    signal?.throwIfAborted()
    if (this.disposed) throw new Error('ACP session pool disposed')
    this.assertModelAccountAvailable(model)
    const accountId = this.callAccountFor(model)
    if (!accountId) return undefined
    const read = (): CallModelCapabilities | undefined => {
      const account = this.accountCatalogs.get(accountId)
      const modelOption = account?.catalog.models.find(m => m.value === model)
      if (!account || !modelOption) return undefined
      return {
        model: modelOption, image: account.image === true,
        contextWindow: account.windows.get(model) ?? this.defaultContextWindowFor(model),
      }
    }
    const observed = read()
    if (observed?.model.efforts.length || (observed && this.accountCatalogs.get(accountId)?.catalog.routes.get(model)?.kind === 'legacy')) {
      return { capabilities: observed }
    }
    const enabled = this.accountStates().filter(a => a.enabled)
    if (!this.isStrictModelRoute(model) && enabled.length === 1 && enabled[0]?.id === accountId) {
      // Cold single-account preparation may share the existing constrained menu probe.
      await this.refreshModels(undefined, signal, 'request')
    } else {
      // Strict routing must never refresh capabilities under a different account.
      await this.refreshTargetCatalog(accountId, model, signal)
    }
    signal?.throwIfAborted()
    this.assertModelAccountAvailable(model)
    if (this.callAccountFor(model) !== accountId) throw new Error('ACP account routing changed during call preparation; retry the turn')
    return { capabilities: read() }
  }

  private async refreshTargetCatalog(accountId: string, model: string, signal?: AbortSignal): Promise<void> {
    // Establish the roster before acquiring a lease can synchronously announce an account change.
    this.reconcileMenuAccounts()
    const key = JSON.stringify([accountId, model])
    if ((this.targetProbeExpiry.get(key) ?? 0) > Date.now()) return
    let probe = this.targetProbes.get(key)
    if (!probe) {
      const generation = this.catalogGeneration
      const controller = new AbortController()
      const runSignal = AbortSignal.any([this.lifetime.signal, this.catalogController.signal, controller.signal])
      // Install the in-flight entry before lease acquisition can notify synchronous listeners.
      const done = Promise.resolve().then(async () => {
        await this.probeCatalog(undefined, generation, { accountId, model }, 'request', runSignal)
        runSignal.throwIfAborted()
        // The account catalog remains the sole source of capabilities, including a missing model.
        // Bound keys even when callers supply many distinct, unlisted model IDs.
        this.targetProbeExpiry.delete(key)
        if (this.targetProbeExpiry.size >= 256) this.targetProbeExpiry.delete(this.targetProbeExpiry.keys().next().value!)
        this.targetProbeExpiry.set(key, Date.now() + CATALOG_TTL_MS)
      }).finally(() => { if (this.targetProbes.get(key)?.done === done) this.targetProbes.delete(key) })
      probe = { done, controller, waiters: 0 }
      this.targetProbes.set(key, probe)
    }
    probe.waiters++
    const aborted = signal ? Promise.withResolvers<never>() : undefined
    const listener = signal && aborted ? addAbortListener(signal, () => aborted.reject(signal.reason)) : undefined
    try {
      await (aborted ? Promise.race([probe.done, aborted.promise]) : probe.done)
    } finally {
      listener?.[Symbol.dispose]()
      if (--probe.waiters === 0 && this.targetProbes.get(key) === probe) {
        this.targetProbes.delete(key)
        probe.controller.abort(signal?.reason)
      }
    }
  }

  supportsImageInput(): boolean {
    const entries = this.visibleMenuObservations()
    return entries.length > 0 && entries.every(([, entry]) => entry.initResult?.agentCapabilities?.promptCapabilities?.image === true)
  }

  defaultContextWindowFor(model: string): number | undefined {
    return model.startsWith('claude') ? 200_000 : model.startsWith('gemini') ? 1_048_576 : undefined
  }

  contextWindowFor(model: string): number | undefined {
    const accountId = this.callAccountFor(model)
    return (accountId ? this.accountCatalogs.get(accountId)?.windows.get(model) : undefined) ?? this.defaultContextWindowFor(model)
  }

  recordContextUsage(sess: ManagedAcpSession, model: string, used: number, size: number): void {
    if (!this.owns(sess) || !Number.isSafeInteger(used) || used < 0) return
    sess.contextUsed = used
    if (Number.isSafeInteger(size) && size > 0) {
      sess.contextSize = size
      this.accountCatalogs.get(sess.accountId)?.windows.set(model, size)
    }
    sess.lastActiveAt = Date.now()
    this.emitStatus()
  }

  recordTurnUsage(usage: AcpUsage | undefined, meta?: { accountId?: string; model?: string; countRequest?: boolean }): void {
    if (this.disposed || (!usage && !meta?.countRequest)) return
    if (usage) {
      const sample = mapUsage(usage)
      this.usageTotals = {
        inputTokens: this.usageTotals.inputTokens + sample.inputTokens,
        outputTokens: this.usageTotals.outputTokens + sample.outputTokens,
        cachedReadTokens: this.usageTotals.cachedReadTokens + (sample.cacheReadTokens ?? 0),
        cachedWriteTokens: this.usageTotals.cachedWriteTokens + (sample.cacheWriteTokens ?? 0),
        reasoningTokens: this.usageTotals.reasoningTokens + (sample.reasoningTokens ?? 0),
      }
    }
    if (meta?.accountId) {
      this.usageStore.recordTurn({ accountId: meta.accountId, accountLabel: this.accountLabel(meta.accountId),
        model: meta.model, countRequest: meta.countRequest, usage: usage && { ...usage, reasoningTokens: usage.thoughtTokens } })
    }
    this.emitStatus()
  }

  resetUsageStats(): void {
    this.usageStore.reset()
    this.usageTotals = emptyUsageTotals()
    this.emitStatus()
  }

  private runConfigOp<T>(op: () => Promise<T>): Promise<T> {
    const next = this.configQueue.catch(() => {}).then(async () => {
      if (this.disposed) throw new Error('ACP session pool disposed')
      return await op()
    })
    this.configQueue = next.then(() => {}, () => {})
    return next
  }

  async updateConfig(patch: Partial<PluginConfig>): Promise<void> {
    await this.runConfigOp(async () => {
      await this.deps.onConfigPatch?.(patch)
      this.syncQuotaSchedulingMode()
      this.emitStatus()
    })
  }

  async resetConfig(): Promise<void> {
    await this.runConfigOp(async () => {
      await this.deps.onConfigReset?.()
      this.syncQuotaSchedulingMode()
      this.emitStatus()
    })
  }

  getStatus(): StatusSnapshot {
    const preferredAccountId = this.accountProvider.getPreferredAccountId?.() ?? null
    const accounts = this.getAccountHealthSnapshots()
    const menu = this.visibleMenuObservations()
    const common = (read: (entry: MenuObservation) => string | null | undefined): string | null => {
      if (!menu.length) return null
      const first = read(menu[0]![1])
      return first && menu.every(([, entry]) => read(entry) === first) ? first : null
    }
    const inits = menu.flatMap(([, entry]) => entry.initResult ? [entry.initResult] : [])
    const cfg = this.deps.getConfig()
    const sessions: SessionSummary[] = Array.from(this.sessions.values(), (s) => ({
      dshSessionKey: s.dshSessionKey,
      acpSessionId: s.acpSessionId,
      accountId: s.accountId,
      cwd: s.cwd,
      currentModel: s.currentModel,
      currentEffort: s.currentEffort,
      currentMode: s.currentMode,
      ...(s.title ? { title: s.title } : {}),
      ...(s.resumed ? { resumed: true } : {}),
      ...(s.resumedVia ? { resumedVia: s.resumedVia } : {}),
      ...(s.mcpTransport ? { mcpTransport: s.mcpTransport } : {}),
      contextUsed: s.contextUsed,
      contextSize: s.contextSize,
      lastActiveAt: s.lastActiveAt,
    }))
    const liveLabels = new Map(accounts.map(a => [a.id, a.label]))
    const connected = Array.from(this.clients.values()).some((c) => c.isRunning)
    const mcpBridge = this.deps.getMcpBridgeSnapshot?.()
    const mcpToolCatalog = this.deps.getMcpToolCatalog?.()
    const capabilities: AcpCapabilitiesSnapshot | undefined = inits.length && inits.length === menu.length
      ? {
          resumeSession: inits.every(supportsSessionResume),
          loadSession: inits.every(supportsSessionLoad),
          mcpHttp: inits.every(supportsMcpHttp),
          image: inits.every(init => init.agentCapabilities?.promptCapabilities?.image === true),
          audio: inits.every(init => init.agentCapabilities?.promptCapabilities?.audio === true),
          embeddedContext: inits.every(init => init.agentCapabilities?.promptCapabilities?.embeddedContext === true),
          systemPromptAppend: inits.every(init => Boolean(init.agentCapabilities?._meta?.antigravity?.systemPrompt?.append)),
        }
      : undefined
    return {
      providerId: PROVIDER_ID,
      serverPlatform: process.platform,
      enabled: cfg.enabled,
      connected,
      agentName: common(entry => entry.initResult?.agentInfo?.name),
      agentVersion: common(entry => entry.initResult?.agentInfo?.version),
      tierName: common(entry => entry.tier),
      ...(capabilities ? { capabilities } : {}),
      activeSessions: sessions.length,
      ...(this.deps.sessionIndex ? { persistedSessions: this.deps.sessionIndex.size } : {}),
      sessions,
      mcpBridgeActive: this.deps.isMcpBridgeActive?.() ?? false,
      ...(mcpBridge ? { mcpBridge } : {}),
      ...(mcpToolCatalog ? { mcpToolCatalog } : {}),
      usageTotals: { ...this.usageTotals },
      accountUsage: this.usageStore.getSnapshot({ liveLabels }),
      accounts,
      preferredAccountId,
      models: this.publicModels(menu).filter(m => !m.variantOf),
      ...(this.deps.listReviewProviders ? { reviewProviders: this.deps.listReviewProviders() } : {}),
      ...(this.deps.getEnvironmentSnapshot ? { environment: this.deps.getEnvironmentSnapshot() } : {}),
      ...(this.deps.getActiveLoginSnapshot ? { activeLogin: this.deps.getActiveLoginSnapshot() } : {}),
      config: {
        agyBin: cfg.agyBin,
        workspaceRoot: cfg.workspaceRoot,
        defaultModel: cfg.defaultModel,
        defaultEffort: cfg.defaultEffort,
        autoReviewProvider: cfg.autoReviewProvider,
        autoReviewModel: cfg.autoReviewModel,
        autoReviewEffort: cfg.autoReviewEffort,
        mcpBridge: cfg.mcpBridge,
        mcpExposeOverlappingTools: cfg.mcpExposeOverlappingTools,
        ...(cfg.mcpToolPolicy ? { mcpToolPolicy: cfg.mcpToolPolicy } : {}),
        ...(cfg.modelAccountRouting ? { modelAccountRouting: cfg.modelAccountRouting } : {}),
        quotaAwareScheduling: cfg.quotaAwareScheduling,
        sessionIdleTtlMs: cfg.sessionIdleTtlMs,
        requestTimeoutMs: cfg.requestTimeoutMs,
        geoFenceMode: cfg.geoFenceMode,
      },
      hasPersistedConfig: this.deps.hasPersistedConfig?.() ?? false,
      lastError: this.lastError,
      updatedAt: Date.now(),
    }
  }

  policy(key: string): SessionPolicy {
    const p = this.deps.readPolicy(key)
    if (p.sessionId !== key) throw new Error('DSH permission owner mismatch')
    return p
  }

  owns(session: ManagedAcpSession): boolean {
    return this.sessions.get(session.dshSessionKey) === session
  }

  /** Do not trim history on a cold bind, a model switch, or a session without the reverse bridge. */
  hasReadHistoryBinding(key: string, model: string): boolean {
    const session = this.sessions.get(key)
    if (!session?.hasMcpServers || session.routingModel !== model || this.opening.has(key)) return false
    const route = session.modelRoutes.get(model)
    return session.currentModel === (route?.value ?? model) &&
      !(route?.kind === 'config' && route.effort && route.effort !== session.currentEffort)
  }

  policyChanged(key: string): void {
    this.deps.sessionIndex?.delete(key)
    const turn = this.active.get(key)
    if (turn) {
      try {
        const current = this.policy(key)
        if (this.policies.get(key) === policyKey(current)) return
        if (!this.sessions.get(key)?.hasMcpServers && canFinishConfinedTurn(turn.launchPolicy, current)) {
          turn.retire = true
          return
        }
      } catch { /* Unknown authority requires closing the existing sandbox. */ }
    }
    this.invalidate(key, new SessionPolicyChangedError())
  }

  recordAppliedSystemHash(session: ManagedAcpSession, hash: string): void {
    if (!this.owns(session)) return
    session.appliedSystemHash = hash
    this.deps.sessionIndex?.updateMeta(session.dshSessionKey, { appliedSystemHash: hash })
  }

  private applySessionMetadataUpdate(key: string, session: ManagedAcpSession, update: SessionUpdatePayload): boolean {
    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      session.configOptions = update.configOptions
      const nextModel = findCurrentOption(update.configOptions, 'model')
      const modelChanged = Boolean(nextModel && nextModel !== session.currentModel)
      if (nextModel && modelChanged) {
        session.currentModel = nextModel
        session.contextUsed = null
        session.contextSize = 0
      }
      const nextEffort = findCurrentOption(update.configOptions, 'thought_level')
      // Partial updates may omit thought_level. The selection remains evidence only for the same model.
      if (nextEffort !== undefined || modelChanged) {
        session.currentEffort = nextEffort ?? ''
      }
      const nextMode = findCurrentOption(update.configOptions, 'mode')
      if (nextMode) {
        session.currentMode = nextMode
      }
      session.lastActiveAt = Date.now()
      this.captureCatalogFromSession({ configOptions: update.configOptions }, { accountId: session.accountId, session })
      return true
    }

    if (update.sessionUpdate === 'session_info_update' && typeof update.title === 'string') {
      const cleanTitle = sanitizeDiagnosticText(update.title, 120)
      const nextTitle = cleanTitle || undefined
      if (nextTitle !== session.title) {
        session.title = nextTitle
        this.deps.sessionIndex?.updateMeta(key, { title: nextTitle ?? '', touch: false })
        return true
      }
      return false
    }

    if (update.sessionUpdate === 'usage_update' && typeof update.used === 'number' && Number.isSafeInteger(update.used) && update.used >= 0) {
      session.contextUsed = update.used
      const size = typeof update.size === 'number' && Number.isSafeInteger(update.size) && update.size > 0 ? update.size : 0
      if (size > 0) {
        session.contextSize = size
        if (session.currentModel) {
          this.accountCatalogs.get(session.accountId)?.windows.set(session.currentModel, size)
        }
      }
      session.lastActiveAt = Date.now()
      return true
    }

    return false
  }

  private bindPersistentSessionUpdates(key: string, client: AcpClient, session: ManagedAcpSession): void {
    this.sessionUnsubs.get(key)?.()
    const unsub = client.onSessionUpdate(session.acpSessionId, (update) => {
      if (this.sessions.get(key) !== session) return
      // During an active prompt, usage_update is already handled via recordContextUsage with targetModel.
      if (update.sessionUpdate === 'usage_update' && this.active.has(key)) return
      if (this.applySessionMetadataUpdate(key, session, update)) {
        this.emitStatus()
      }
    })
    this.sessionUnsubs.set(key, unsub)
  }

  activeSignal(key: string): AbortSignal | undefined {
    const signal = this.active.get(key)?.controller.signal
    if (!signal || signal.aborted || this.policies.get(key) !== policyKey(this.policy(key))) return undefined
    return signal
  }

  /** Pause the active ACP prompt inactivity timer while a delegated DSH tool call or approval runs. */
  pauseTurnTimer(key: string): () => void {
    const client = this.clients.get(key)
    const session = this.sessions.get(key)
    if (!client || !session || !this.active.has(key)) return () => {}
    return client.pauseSessionTimer(session.acpSessionId)
  }

  beginPrompt(session: ManagedAcpSession, signal?: AbortSignal) {
    const key = session.dshSessionKey
    const launchPolicy = this.policy(key)
    this.assertAccountEnabled(session.accountId)
    if (this.sessions.get(key) !== session || this.active.has(key) || this.opening.has(key) || this.policies.get(key) !== policyKey(launchPolicy)) {
      throw new Error('ACP session policy changed or session is busy; retry the turn')
    }
    signal?.throwIfAborted()
    const ac = new AbortController()
    const cancel = () => ac.abort()
    signal?.addEventListener('abort', cancel, { once: true })
    const { promise: done, resolve: settle } = Promise.withResolvers<void>()
    const permissions: TurnPermissions = { requests: 0, pending: new Set(), granted: new Set() }
    const turn = { controller: ac, launchPolicy, retire: false, permissions, done, settle }
    this.active.set(key, turn)
    return { cancel, permissions, finish: () => {
      signal?.removeEventListener('abort', cancel)
      cancel()
      settle()
      if (this.active.get(key) === turn) {
        this.active.delete(key)
        if (turn.retire) this.invalidate(key)
      }
    } }
  }

  private async newClient(
    account: string | { pendingEnterpriseBin: string }, // a pending login has no scheduler identity
    policy: FilePolicy,
    env: NodeJS.ProcessEnv | undefined,
    signal: AbortSignal,
    onPermission?: (r: RequestPermissionParams) => Promise<RequestPermissionResult>,
    onExit?: (code: number | null, signal: NodeJS.Signals | null, client: AcpClient) => void,
    source?: CatalogProbeSource,
  ): Promise<{ client: AcpClient; initResult: InitializeResult }> {
    if (typeof account === 'string') this.assertAccountEnabled(account)
    const bin = typeof account === 'string' ? this.deps.resolveBin() : account.pendingEnterpriseBin
    if (!bin) throw new Error('agy binary not found — install Antigravity CLI first')
    // The host owns the writable roots. Never implicitly grant the credential or executable directory.
    const argv = await this.deps.prepareArgv([bin, 'acp'], policy, signal)
    signal.throwIfAborted()
    if (!argv[0] || this.disposed) throw new Error('ACP launch unavailable')
    if (typeof account === 'string') this.assertAccountEnabled(account)
    let [exe, ...args] = argv
    if (process.platform === 'linux' && this.traceSession === policy.sessionId) {
      this.traceSession = undefined
      const trace = join(mkdtempSync(join(tmpdir(), 'dsh-acp-signal-')), 'signals.log')
      // Keep the sandbox runner as the direct child. Trace one launch, including its descendants.
      args = ['-DDD', '-f', '-qq', '-tt', '-Y', '--seccomp-bpf', '-e', 'trace=kill,pidfd_send_signal',
        '-e', 'signal=SIGTERM', '-o', trace, '--', ...argv]
      exe = '/usr/bin/strace'
      this.deps.log?.(`ACP signal trace for "${policy.sessionId}": ${trace}`)
    }
    const method = typeof account !== 'string' ? 'oauth-business' : this.accountProvider.getProfile
      ? this.accountProvider.getProfile(account)?.authMethod : this.accountProvider.getHealthSnapshots?.().find(a => a.id === account)?.authMethod
    const business = method === 'oauth-business'
    const temp = createPrivateProcessTemp(env, { argv })
    const client = new AcpClient({ bin: exe, args, env: temp.env, cwd: policy.workspaceRoot, privateAuthDiagnostics:business,
      onClose: () => { temp.cleanup() },
      defaultTimeoutMs: this.deps.getConfig().requestTimeoutMs, onPermission, onExit, onLog: this.deps.log })
    const stop = () => client.dispose(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    try {
      try { client.start() } catch (err) { temp.cleanup(); throw err }
      this.deps.log?.(`ACP started for "${policy.sessionId}" (pid=${client.pid}, executable=${argv[0]})${source ? ` source=${source}` : ''}`)
      const initResult = await client.initialize()
      if (business) await client.authenticate('oauth-business')
      signal.throwIfAborted()
      return { client, initResult }
    } catch (err) {
      client.dispose(); signal.throwIfAborted()
      if (business) throw new Error('企业 ACP 身份核验未通过，请检查 CLI 版本、登录状态和网络')
      throw err
    } finally { signal.removeEventListener('abort', stop) }
  }

  async getOrCreateSession(
    key: string,
    cwd: string,
    model = '',
    exclude?: ReadonlySet<string>,
    systemPrompt?: { append: string; hash: string },
    options?: {
      forceNew?: boolean
      checkReplacementModel?: boolean
      effort?: string
      listMcpTools?: McpToolView
      compactionId?: string | null
    },
  ): Promise<{ client: AcpClient; session: ManagedAcpSession; created: boolean }> {
    if (this.disposed || this.opening.has(key)) throw new Error('ACP session unavailable or opening')
    this.assertModelAccountAvailable(model)
    const previous = this.active.get(key)
    if (previous?.controller.signal.aborted) await previous.done
    else if (previous) throw new Error('ACP session already has an active turn')
    const policy = this.policy(key)
    if (cwd !== policy.workspaceRoot) throw new Error('DSH workspace changed during startup')
    const fingerprint = policyKey(policy)
    const effort = options?.effort
    const effectiveExclude = this.excludeUnsupportedAccounts(model, exclude, effort)
    const existing = this.sessions.get(key)
    const current = this.clients.get(key)
    const compactionId = options?.compactionId
    const existingCompactionChanged = Boolean(
      compactionId && existing && existing.appliedCompactionId !== compactionId,
    )
    const forceNew = Boolean(options?.forceNew || existingCompactionChanged)
    if (forceNew) {
      if (existingCompactionChanged) {
        this.deps.log?.(`recreating ACP session "${key}" after DSH compaction (${compactionId})`)
      }
      this.deps.sessionIndex?.delete(key)
    }
    const existingRoute = existing?.modelRoutes.get(model)
    const existingThought = selectOption(existing?.configOptions, 'thought_level')
    const liveEffort = existingThought?.currentValue ?? existing?.currentEffort
    const refreshLive = options?.checkReplacementModel && existing && model && (
      (model !== existing.currentModel && !existingRoute) ||
      (effort && (this.accountEffortSupport(existing.accountId, model, effort) === false ||
        ((existingRoute?.value ?? model) === existing.currentModel &&
          liveEffort !== effort && !values(existingThought).some(option => option.value === effort))))
    )
    if (
      !forceNew && !refreshLive &&
      // A model hint must not mask an unhealthy live account. Let the scheduler decide.
      (!options?.checkReplacementModel || effectiveExclude === exclude) &&
      existing &&
      current?.isRunning &&
      this.accountStates().some(a => a.enabled && a.id === existing.accountId) &&
      !effectiveExclude?.has(existing.accountId) &&
      !this.accountProvider.shouldSwitchSessionAccount?.(existing.accountId, model, effectiveExclude) &&
      this.policies.get(key) === fingerprint
    ) {
      const existingEnv = this.accountEnvFor(existing)
      await this.assertEgressAllowed(existing.accountId, existingEnv, this.lifetime.signal)
      if (!this.owns(existing)) throw new Error('Account session was evicted; retry')
      if (!options?.checkReplacementModel) existing.routingModel = model || existing.currentModel
      existing.lastActiveAt = Date.now()
      this.deps.sessionIndex?.updateMeta(key, { touch: true })
      return { client: current, session: existing, created: false }
    }
    // Only an idle, still-authorized live binding is eligible for a model handoff.
    const preserve = options?.checkReplacementModel && model && !forceNew && existing && current?.isRunning &&
      this.policies.get(key) === fingerprint && this.accountStates().some(a => a.id === existing.accountId && a.enabled)
    if (!preserve && (existing || current)) this.invalidate(key)
    const opening = new AbortController()
    this.opening.set(key, opening)
    const stopOpening = () => client?.dispose(opening.signal.reason)
    opening.signal.addEventListener('abort', stopOpening, { once: true })
    let lease: AccountLease | undefined
    let unlinkGeneration: (() => void) | undefined
    let client: AcpClient | undefined
    try {
      lease = await this.acquireAccountLease(key, model, exclude, effort)
      const genSignal = this.generation(lease.accountId).controller.signal
      const invalidate = () => opening.abort(genSignal.reason)
      genSignal.addEventListener('abort', invalidate, {once:true}); unlinkGeneration = () => genSignal.removeEventListener('abort',invalidate)
      opening.signal.throwIfAborted()
      await this.assertEgressAllowed(lease.accountId, lease.env, opening.signal)
      opening.signal.throwIfAborted()

      // Keep a scheduler-confirmed live session unless its selector itself needs a fresh handshake.
      if (preserve && lease.accountId === existing.accountId && !refreshLive) {
        if (!this.owns(existing)) throw new Error('Account session was evicted; retry')
        return { client: current, session: existing, created: false }
      }

      const makePermissionBridge = () => async (req: RequestPermissionParams): Promise<RequestPermissionResult> => {
        const turn = this.active.get(key)
        if (!turn || this.clients.get(key) !== client || req.sessionId !== this.sessions.get(key)?.acpSessionId) return cancelled()
        const { signal } = turn.controller
        const live = this.policy(key)
        if (signal.aborted || (fingerprint !== policyKey(live) && !(turn.retire && canFinishConfinedTurn(policy, live)))) return cancelled()
        const permissions = turn.permissions
        const id = req.toolCall.toolCallId
        permissions.requests++
        permissions.pending.add(id)
        try {
          const hasReverseMcpBridge = Boolean(this.sessions.get(key)?.hasMcpServers)
          const result = await this.deps.onPermission?.(req, key, signal, policy, { hasReverseMcpBridge }) ?? cancelled()
          if (signal.aborted) return cancelled()
          const { outcome } = result
          if (outcome.outcome === 'selected' && req.options.some(o =>
            o.optionId === outcome.optionId && (o.kind === 'allow_once' || o.kind === 'allow_always'))) {
            permissions.granted.add(id)
          }
          return result
        } finally {
          permissions.pending.delete(id)
        }
      }

      const makeExitHandler = () => (code: number | null, signal: NodeJS.Signals | null, exitedClient: AcpClient): void => {
        if (this.clients.get(key) !== exitedClient) return
        const activeTurn = this.active.get(key)
        const permissions = activeTurn?.permissions
        const phase = permissions?.pending.size ? 'permission-pending' : permissions?.granted.size ? 'after-grant' : activeTurn ? 'prompt' : 'idle'
        this.deps.log?.(`agy acp session "${key}" exited unexpectedly (pid=${exitedClient.pid}, phase=${phase}, code=${code}, signal=${signal})`)
        if (phase !== 'idle') {
          this.deps.sessionIndex?.delete(key)
        }
        // Snapshot before aborting the approval. Its promise may resolve during cleanup.
        if (activeTurn && !activeTurn.controller.signal.aborted && permissions?.requests === 1 && !permissions.granted.size) {
          permissions.interruptedBeforeGrant = permissions.pending.values().next().value
        }
        this.sessionUnsubs.get(key)?.()
        this.sessionUnsubs.delete(key)
        this.clients.delete(key)
        this.sessions.delete(key)
        this.sessionEnvs.delete(key)
        this.policies.delete(key)
        if (activeTurn) {
          activeTurn.controller.abort()
          activeTurn.settle()
          this.active.delete(key)
        }
        this.deps.onSessionClosed?.(key)
        this.emitStatus()
      }

      const leaseEnv = lease.env
      const launched = await this.newClient(lease.accountId, policy, leaseEnv, opening.signal, makePermissionBridge(), makeExitHandler())
      client = launched.client
      const supportsSystemPromptAppend = Boolean(launched.initResult.agentCapabilities?._meta?.antigravity?.systemPrompt?.append)
      opening.signal.throwIfAborted()
      let sessionResult: SessionNewResult | undefined
      let selected: Awaited<ReturnType<AcpSessionPool['selectAdvertisedModel']>> | undefined
      if (preserve) {
        // No prompt, permission or MCP authority until the replacement has proven its model.
        // With no bridge this is the real session. A bridge must be reissued, not shared.
        sessionResult = await client.sessionNew({ cwd, mcpServers: [] })
        try {
          selected = await this.selectAdvertisedModel(client, sessionResult, lease.accountId, model, undefined, effort)
          opening.signal.throwIfAborted()
          if (policyKey(this.policy(key)) !== fingerprint) throw new SessionPolicyChangedError()
        } catch (err) {
          if (!opening.signal.aborted) await this.finishHelperSession(client, launched.initResult, sessionResult.sessionId)
          throw err
        }
        this.releaseLiveSession(key)
      }
      const mcpServers = await this.deps.getMcpServers?.(key, {
        preferHttp: supportsMcpHttp(launched.initResult),
        listMcpTools: () => this.opening.get(key) === opening && !opening.signal.aborted
          ? options?.listMcpTools?.() ?? [] : [],
      }) ?? []
      opening.signal.throwIfAborted()
      if (sessionResult && mcpServers.length) {
        await this.finishHelperSession(client, launched.initResult, sessionResult.sessionId)
        opening.signal.throwIfAborted()
        sessionResult = undefined
        selected = undefined
      }

      this.assertAccountEnabled(lease.accountId)
      const persisted = !forceNew ? this.deps.sessionIndex?.get(key) : undefined
      const accountSource = this.accountSource(lease.accountId) ?? 'host'
      const persistedCompactionMatches =
        compactionId === undefined ||
        compactionId === null ||
        persisted?.appliedCompactionId === compactionId
      if (persisted && !persistedCompactionMatches) {
        this.deps.log?.(`starting a fresh ACP session for "${key}" after DSH compaction (${compactionId})`)
      }
      const persistedMatches = Boolean(
        persisted &&
        persistedCompactionMatches &&
        matchesBindingAccount(persisted, lease.accountId, accountSource) &&
        persisted.cwd === cwd &&
        persisted.policyFingerprint === fingerprint,
      )

      let resumedFromDisk = false
      let resumedVia: 'resume' | 'load' | undefined
      // Ignore replayed conversation content. Only the latest three kinds of metadata affect a restored session.
      const bufferedLoadUpdates = new Map<string, SessionUpdatePayload>()
      const rememberMetadata = (u: SessionUpdatePayload): void => {
        if (!['session_info_update', 'config_option_update', 'usage_update'].includes(u.sessionUpdate)) return
        bufferedLoadUpdates.delete(u.sessionUpdate)
        bufferedLoadUpdates.set(u.sessionUpdate, u)
      }

      if (!preserve && persistedMatches && persisted) {
        // Never inject DSH's host system prompt via `_meta.antigravity.systemPrompt.append`:
        // Google Cloud Code upstream returns HTTP 429 RESOURCE_EXHAUSTED (triggering ~2.5m silent
        // agy retries) when native `systemInstruction` contains third-party harness identity.
        // Host instructions are delivered via `<host_system_instructions>` prompt blocks instead.
        const resumePayload = {
          sessionId: persisted.acpSessionId,
          cwd,
          mcpServers,
        }

        const canLoad = supportsSessionLoad(launched.initResult)

        // Prefer lightweight `session/resume` (no full history replay storm); fall back to `session/load`.
        if (supportsSessionResume(launched.initResult)) {
          const unsubResume = client.onSessionUpdate(persisted.acpSessionId, rememberMetadata)
          try {
            const resumeRes: SessionResumeResult = await client.sessionResume(resumePayload)
            sessionResult = restoredSessionResult(resumeRes, persisted.acpSessionId)
            resumedFromDisk = true
            resumedVia = 'resume'
          } catch (resumeErr) {
            opening.signal.throwIfAborted()
            const allowFallbackToLoad = canLoad && canFallbackFromResumeToLoad(resumeErr)
            if (!canReplaceUnrestorableSession(resumeErr) && !allowFallbackToLoad) throw resumeErr
            bufferedLoadUpdates.clear()
            this.deps.log?.(
              `ACP session/resume unavailable for "${key}"; ${canLoad ? 'trying session/load' : 'starting a new session'}`,
            )
          } finally {
            unsubResume()
          }
        }

        if (!sessionResult && canLoad) {
          const unsubReplay = client.onSessionUpdate(persisted.acpSessionId, rememberMetadata)
          try {
            const loadRes: SessionLoadResult = await client.sessionLoad(resumePayload)
            sessionResult = restoredSessionResult(loadRes, persisted.acpSessionId)
            resumedFromDisk = true
            resumedVia = 'load'
          } catch (loadErr) {
            opening.signal.throwIfAborted()
            // Operational failures leave the index intact. Replace the binding only
            // after the peer definitively cannot restore it and a new session succeeds.
            if (!canReplaceUnrestorableSession(loadErr)) throw loadErr
            bufferedLoadUpdates.clear()
            this.deps.log?.(`ACP session/load unavailable for "${key}"; starting a new session`)
          } finally {
            unsubReplay()
          }
        }
      }

      if (!sessionResult) {
        sessionResult = await client.sessionNew({
          cwd,
          mcpServers,
        })
      }

      opening.signal.throwIfAborted()
      if (!selected && !resumedFromDisk && options?.checkReplacementModel && model && (preserve || persisted || effort)) {
        // A cold native binding (or the second, bridged handshake) is not replaced on rejection.
        try {
          selected = await this.selectAdvertisedModel(client, sessionResult, lease.accountId, model, undefined, effort)
          opening.signal.throwIfAborted()
        } catch (err) {
          if (!opening.signal.aborted) await this.finishHelperSession(client, launched.initResult, sessionResult.sessionId)
          throw err
        }
      }
      if (policyKey(this.policy(key)) !== fingerprint) throw new Error('DSH session policy changed during startup')
      const selectedOptions = selected?.route?.kind === 'legacy' ? undefined : selected?.configOptions
      const { routes: modelRoutes, models } = this.captureCatalogFromSession(sessionResult, {
        accountId: lease.accountId, initResult: launched.initResult, image: launched.initResult.agentCapabilities?.promptCapabilities?.image === true,
        deferPublish: Boolean(selectedOptions?.length),
      })
      const configOptions = selected?.configOptions ?? sessionResult.configOptions ?? []
      const appliedSystemHash = resumedFromDisk ? (persisted?.appliedSystemHash ?? null) : null
      const appliedCompactionId = resumedFromDisk
        ? (persisted?.appliedCompactionId ?? compactionId ?? null)
        : (compactionId ?? null)
      const mcpTransport: ManagedAcpSession['mcpTransport'] =
        mcpServers.length === 0
          ? 'none'
          : mcpServers.some((s) => s.type === 'http')
            ? 'http'
            : 'stdio'
      const session: ManagedAcpSession = {
        models,
        modelRoutes,
        dshSessionKey: key,
        acpSessionId: sessionResult.sessionId,
        accountId: lease.accountId,
        cwd,
        routingModel: model,
        currentModel: selected?.currentModel ?? findCurrentOption(configOptions, 'model') ?? sessionResult.models?.currentModelId ?? '',
        currentEffort: findCurrentOption(configOptions, 'thought_level') ?? '',
        currentMode: findCurrentOption(configOptions, 'mode') ?? sessionResult.modes?.currentModeId ?? '',
        ...(resumedFromDisk && persisted?.title ? { title: persisted.title } : {}),
        ...(resumedFromDisk ? { resumed: true } : {}),
        ...(resumedVia ? { resumedVia } : {}),
        mcpTransport,
        ...(launched.initResult.agentCapabilities?.promptCapabilities
          ? { promptCapabilities: launched.initResult.agentCapabilities.promptCapabilities }
          : {}),
        configOptions,
        hasMcpServers: mcpServers.length > 0,
        supportsSystemPromptAppend,
        appliedSystemHash,
        appliedCompactionId,
        contextUsed: null,
        contextSize: 0,
        lastActiveAt: Date.now(),
      }
      if (selectedOptions?.length) {
        // session/new describes the peer's initial model. Selection replies describe only
        // changed options, not replacement inventories: preserve the discovered routes.
        this.captureCatalogFromSession({ configOptions: selectedOptions }, { accountId: lease.accountId, session, deferPublish: true })
        this.publishMenu()
      }
      for (const replayUpdate of bufferedLoadUpdates.values()) {
        this.applySessionMetadataUpdate(key, session, replayUpdate)
      }
      this.clients.set(key, client)
      this.sessions.set(key, session)
      this.sessionEnvs.set(key, lease.env)
      this.policies.set(key, fingerprint)
      this.bindPersistentSessionUpdates(key, client, session)
      this.deps.sessionIndex?.upsert({
        dshSessionKey: key,
        acpSessionId: session.acpSessionId,
        accountId: session.accountId,
        accountSource,
        cwd: session.cwd,
        policyFingerprint: fingerprint,
        appliedSystemHash: session.appliedSystemHash,
        appliedCompactionId: session.appliedCompactionId,
        ...(session.title ? { title: session.title } : {}),
      })
      this.emitStatus()
      return { client, session, created: !resumedFromDisk }
    } catch (err) {
      client?.dispose()
      if (!preserve || !this.owns(existing)) this.deps.onSessionClosed?.(key)
      if (lease && !opening.signal.aborted && isAccountVerificationError(err)) {
        const kind = classifyAccountVerificationError(err)!
        const wrapped = err instanceof AccountVerificationError ? err : new AccountVerificationError(lease.accountId, kind)
        this.reportAccountFailure(lease.accountId, model, wrapped, { code: wrapped.code })
        throw wrapped
      }
      throw err
    } finally { unlinkGeneration?.(); opening.signal.removeEventListener('abort', stopOpening); this.opening.delete(key); lease?.release() }
  }

  /** Select the requested identity on the actual peer; a stale echo is not evidence of missing entitlement. */
  private async selectAdvertisedModel(client: AcpClient, setup: SessionNewResult, accountId: string, model: string,
    configOptions = setup.configOptions ?? [], effort?: string) {
    const route = modelCatalog(setup).routes.get(model)
    const target = route?.value ?? model
    let currentModel = findCurrentOption(configOptions, 'model') ?? setup.models?.currentModelId ?? ''
    if (target && target !== currentModel) {
      if (route?.kind === 'legacy') {
        await client.request('session/set_model', { sessionId: setup.sessionId, modelId: target }, 15_000)
        currentModel = target
      } else {
        const selector = selectOption(configOptions, 'model')
        if (!route && !values(selector).some(o => o.value === target)) {
          this.recordUnsupportedModel(accountId, model)
          throw new UnsupportedModelError(accountId, model)
        }
        const result = await client.sessionSetConfigOption({ sessionId: setup.sessionId, configId: selector?.id ?? 'model', value: target })
        currentModel = findCurrentOption(result.configOptions ?? [], 'model') ?? target
        if (currentModel !== target) {
          throw new UnsupportedModelError(accountId, model, `ACP account ${accountId} did not select model ${model}`)
        }
        // An unreturned thought selector belonged to the previous model. Never carry it over.
        const oldThought = selectOption(configOptions, 'thought_level')
        configOptions = withModelSelector(result.configOptions ?? configOptions.filter(option => option !== oldThought && option !== selector),
          selector, currentModel)
      }
    }
    const fixedEffort = route?.kind === 'config' ? route.effort : undefined
    if (effort && (route?.kind === 'legacy' || (fixedEffort && effort !== fixedEffort))) {
      throw new UnsupportedModelError(accountId, model, `ACP account ${accountId} did not advertise reasoning effort ${effort} for ${model}`)
    }
    const targetEffort = fixedEffort ?? effort
    if (targetEffort) {
      const thought = selectOption(configOptions, 'thought_level')
      if (thought?.currentValue !== targetEffort) {
        if (!thought || !values(thought).some(v => v.value === targetEffort)) {
          throw new UnsupportedModelError(accountId, model, `ACP account ${accountId} did not select reasoning effort ${targetEffort} for ${model}`)
        }
        const res = await client.sessionSetConfigOption({ sessionId: setup.sessionId, configId: thought.id, value: targetEffort })
        if (res.configOptions) {
          if (findCurrentOption(res.configOptions, 'thought_level') !== targetEffort ||
              (findCurrentOption(res.configOptions, 'model') ?? currentModel) !== currentModel) {
            throw new UnsupportedModelError(accountId, model, `ACP account ${accountId} did not select reasoning effort ${targetEffort} for ${model}`)
          }
          configOptions = withModelSelector(res.configOptions, selectOption(configOptions, 'model'), currentModel)
        } else {
          configOptions = configOptions.map(option => option === thought ? { ...option, currentValue: targetEffort } : option)
        }
      }
    }
    if (route && this.isAccountModelKnownUnsupported(accountId, model)) {
      // A fresh positive invalidates the hint, including an older complete inventory. Do not publish this helper's menu.
      this.captureCatalogFromSession(setup, { accountId, fromProbe: 'target' })
    }
    return { currentModel, configOptions, route }
  }

  /**
   * Stateless, read-only, tool-free auxiliary prompt execution (e.g. `session-title`, `compaction`).
   * Never enters `this.sessions`, refuses all permissions, enforces `mode=default`, and cleans up immediately.
   */
  async runAuxiliaryPrompt(params: AuxiliaryPromptParams): Promise<SessionPromptResult> {
    const key = params.sessionKey
    if (!key) return this.reportAuxiliaryPrompt(params)
    const controller = new AbortController()
    const targets = this.auxiliaryTargets.get(key) ?? new Set<AbortController>()
    this.auxiliaryTargets.set(key, targets)
    targets.add(controller)
    try {
      return await this.reportAuxiliaryPrompt({ ...params, signal: params.signal
        ? AbortSignal.any([params.signal, controller.signal]) : controller.signal })
    } finally {
      targets.delete(controller)
      if (!targets.size && this.auxiliaryTargets.get(key) === targets) this.auxiliaryTargets.delete(key)
    }
  }

  private async reportAuxiliaryPrompt(params: AuxiliaryPromptParams): Promise<SessionPromptResult> {
    if (!this.deps.log) return this.executeAuxiliaryPrompt(params)
    const purpose = diagnosticAuxiliaryPurpose(params.purpose)
    const startedAt = performance.now()
    const report = (outcome: string, stopReason?: string) => {
      logDiagnostic(this.deps.log, `ACP auxiliary ${JSON.stringify({ purpose, outcome,
        elapsedMs: Math.round(performance.now() - startedAt), ...(stopReason ? { stopReason } : {}) })}`)
    }
    try {
      const result = await this.executeAuxiliaryPrompt(params)
      const outcome = result.stopReason === 'cancelled' || result.stopReason === 'aborted' ? 'peer-cancelled'
        : result.stopReason === 'end_turn' || result.stopReason === 'stop' ? 'completed' : 'unexpected-stop'
      report(outcome, result.stopReason)
      return result
    } catch (err) {
      const outcome = params.signal?.aborted ? (params.signal.reason?.name === 'TimeoutError' ? 'caller-timeout' : 'caller-cancelled')
        : this.lifetime.signal.aborted ? 'pool-disposed'
          : err instanceof AcpTimeoutError ? 'acp-timeout' : 'failed'
      report(outcome)
      throw err
    }
  }

  private async executeAuxiliaryPrompt(params: AuxiliaryPromptParams): Promise<SessionPromptResult> {
    if (this.disposed) throw new Error('ACP session pool disposed')
    const cfg = this.deps.getConfig()
    const baseSignal = params.signal ? AbortSignal.any([this.lifetime.signal, params.signal]) : this.lifetime.signal
    baseSignal.throwIfAborted()

    const cwd = params.sessionKey ? this.policy(params.sessionKey).workspaceRoot : cfg.workspaceRoot || process.cwd()

    const requestedModel = params.model || cfg.defaultModel || ''
    this.assertModelAccountAvailable(requestedModel)
    const maxAccounts = this.isStrictModelRoute(requestedModel) ? 1 : this.enabledAccountCount()
    const triedAccounts = new Set<string>()

    const denyAllPermissions = async (req: RequestPermissionParams): Promise<RequestPermissionResult> => {
      const reject = req.options.find(o => o.kind === 'reject_once')
      return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : cancelled()
    }

    for (let attempt = 0; attempt < maxAccounts; attempt++) {
      const lease = await this.acquireAccountLease(
        '__auxiliary__',
        requestedModel,
        triedAccounts.size > 0 ? triedAccounts : undefined,
        params.effort,
      )
      let client: AcpClient | undefined
      const genSignal = this.generation(lease.accountId).controller.signal
      const runSignal = AbortSignal.any([baseSignal, genSignal])
      const stopStale = () => client?.dispose(genSignal.reason)
      genSignal.addEventListener('abort',stopStale,{once:true})
      let acpSessionId: string | undefined
      let helperInit: InitializeResult | undefined
      let usageModel = requestedModel
      let unsub: (() => void) | undefined
      const onAbort = (): void => {
        if (runSignal.reason instanceof SessionPolicyChangedError) { client?.dispose(runSignal.reason); return }
        if (acpSessionId && client?.isRunning) client.sessionCancel(acpSessionId)
      }

      try {
        runSignal.throwIfAborted()
        await this.assertEgressAllowed(lease.accountId, lease.env, runSignal)
        runSignal.throwIfAborted()
        if (params.sessionKey && this.policy(params.sessionKey).workspaceRoot !== cwd) throw new SessionPolicyChangedError()
        const launched = await this.newClient(
          lease.accountId, { sessionId: '__auxiliary__', mode: 'read-only', workspaceRoot: cwd },
          lease.env,
          runSignal,
          denyAllPermissions,
        )
        client = launched.client
        helperInit = launched.initResult
        runSignal.throwIfAborted()

        const res = await client.sessionNew({
          cwd,
          mcpServers: [],
        })
        acpSessionId = res.sessionId
        runSignal.throwIfAborted()

        let configOptions = res.configOptions ?? []
        const modeOpt = selectOption(configOptions, 'mode')
        let currentMode = modeOpt?.currentValue ?? res.modes?.currentModeId ?? ''
        if (currentMode !== 'default') {
          const canSetDefault =
            values(modeOpt).some(o => o.value === 'default') ||
            Boolean(res.modes?.availableModes?.some(m => m.id === 'default'))
          if (canSetDefault) {
            const modeRes = await client.sessionSetConfigOption({
              sessionId: acpSessionId,
              configId: modeOpt?.id ?? 'mode',
              value: 'default',
            })
            if (modeRes.configOptions) configOptions = modeRes.configOptions
            currentMode = modeRes.configOptions ? (findCurrentOption(modeRes.configOptions, 'mode') ?? '') : 'default'
          }
          if (currentMode !== 'default' && currentMode !== 'plan' && currentMode !== '') {
            throw new Error(`Antigravity auxiliary call refused unsafe permission mode "${currentMode}"`)
          }
        }

        const selection = await this.selectAdvertisedModel(client, res, lease.accountId, requestedModel, configOptions, params.effort)
        configOptions = selection.configOptions
        const { currentModel, route } = selection
        const thoughtOpt = selectOption(configOptions, 'thought_level')
        if (!params.effort && params.preferLowestEffort && route?.kind !== 'legacy' && !route?.effort && thoughtOpt) {
          const targetEffort = sortedEfforts(values(thoughtOpt).map(o => o.value))[0]
          if (targetEffort && thoughtOpt.currentValue !== targetEffort) {
            const eRes = await client.sessionSetConfigOption({
              sessionId: acpSessionId,
              configId: thoughtOpt.id,
              value: targetEffort,
            })
            if (eRes.configOptions) configOptions = eRes.configOptions
            const retained = findCurrentOption(eRes.configOptions ?? [], 'model')
            if (requestedModel && retained && retained !== currentModel) {
              throw new UnsupportedModelError(lease.accountId, requestedModel, `ACP account ${lease.accountId} did not retain model ${requestedModel}`)
            }
            if (eRes.configOptions && findCurrentOption(configOptions, 'thought_level') !== targetEffort) {
              throw new UnsupportedModelError(lease.accountId, requestedModel, `ACP account ${lease.accountId} did not select reasoning effort ${targetEffort} for ${requestedModel}`)
            }
          }
        }

        // Auxiliary attempts have no mirror recording in the pool. Retain only a digest and
        // status per tool until this physical prompt returns (never aggregate across failover).
        const diagnostics = this.deps.log ? new PromptDiagnostics(randomUUID().slice(0, 12)) : undefined
        if (diagnostics) {
          const states = new Map<string, 'in_progress' | 'completed' | 'failed'>()
          unsub = client.onSessionUpdate(acpSessionId, update => {
            if (!diagnostics.responded) {
              diagnostics.observe(update)
              if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
                const id = typeof update.toolCallId === 'string' && update.toolCallId
                  ? createHash('sha256').update(update.toolCallId).digest('hex') : `missing:${states.size}`
                const previous = states.get(id)
                if (previous === undefined && states.size >= 256) diagnostics.droppedToolFrames++
                else {
                  const next = update.status === 'completed' || update.status === 'failed' ? update.status : previous ?? 'in_progress'
                  diagnostics.tool(previous, next)
                  states.set(id, next)
                }
              }
            }
            params.onUpdate?.(update)
          })
        } else if (params.onUpdate) unsub = client.onSessionUpdate(acpSessionId, params.onUpdate)
        runSignal.addEventListener('abort', onAbort, { once: true })
        runSignal.throwIfAborted()

        const promptBlocks = [params.systemFallbackBlock, ...params.prompt]
        const timeoutMs = params.timeoutMs ?? Math.min(cfg.requestTimeoutMs, 90_000)
        usageModel = requestedModel || currentModel
        const meta = { accountId: lease.accountId, model: usageModel }
        const watcher = createTurnOutcomeWatcher(acpSessionId, lease.env)
        const result = await client.sessionPrompt({ sessionId: acpSessionId, prompt: promptBlocks }, timeoutMs, diagnostics)
        const completed = result.stopReason !== 'cancelled' && result.stopReason !== 'aborted'
        const aborted = runSignal.aborted || !completed
        if (diagnostics && (!aborted || diagnostics.completed || diagnostics.failed || diagnostics.unfinished || diagnostics.droppedToolFrames)) {
          diagnostics.summary(this.deps.log, { sessionKey: params.sessionKey ?? '__auxiliary__', ...meta,
            mode: 'read-only', preset: 'read-only', approval: 'never' }, result.stopReason, aborted)
        }
        runSignal.throwIfAborted()
        const hidden = completed && watcher.check(result)
        if (hidden) {
          this.recordTurnUsage(result.usage, { ...meta, countRequest: false })
          throw Object.assign(new Error(`${hidden.kind === 'quota' ? 'QUOTA_EXHAUSTED' : hidden.code}: ${hidden.message}`), { resetAt: hidden.resetAt })
        }
        // A limit/unknown response still consumed a request, but is not a successful completion.
        if (result.stopReason === 'end_turn' || result.stopReason === 'stop') this.reportAccountSuccess(lease.accountId, requestedModel)
        this.recordTurnUsage(result.usage, { ...meta, countRequest: completed })
        return result
      } catch (err) {
        if (runSignal.aborted) throw err
        if (isTosViolationError(err)) {
          this.reportAccountFailure(lease.accountId, usageModel, err)
          throw err
        }
        if (isAccountVerificationError(err)) {
          const kind = classifyAccountVerificationError(err)!
          const wrapped = err instanceof AccountVerificationError ? err : new AccountVerificationError(lease.accountId, kind)
          this.reportAccountFailure(lease.accountId, usageModel, wrapped, { code: wrapped.code })
          triedAccounts.add(lease.accountId)
          if (triedAccounts.size < maxAccounts && !this.isStrictModelRoute(usageModel) && !runSignal.aborted) {
            continue
          }
          throw wrapped
        }
        if (err instanceof UnsupportedModelError) {
          triedAccounts.add(lease.accountId)
          if (triedAccounts.size < maxAccounts && !runSignal.aborted) {
            continue
          }
          throw err
        }
        if (err instanceof EgressBlockedError) {
          triedAccounts.add(lease.accountId)
          if (triedAccounts.size < maxAccounts && !runSignal.aborted) {
            continue
          }
          throw err
        }
        if (isGeoUnsupportedError(err)) {
          if (!this.recordGeoRejection(lease.accountId, lease.env)) {
            this.recordAccountFailureUsage(lease.accountId, usageModel, err)
            throw err
          }
          triedAccounts.add(lease.accountId)
          this.reportAccountFailure(lease.accountId, usageModel, err)
          if (triedAccounts.size < maxAccounts && !runSignal.aborted) {
            continue
          }
          throw err
        }
        const resetAt = err instanceof Error && 'resetAt' in err && typeof err.resetAt === 'number' ? err.resetAt : undefined
        this.reportAccountFailure(lease.accountId, usageModel, err, { resetAt })
        throw err
      } finally {
        genSignal.removeEventListener('abort',stopStale)
        runSignal.removeEventListener('abort', onAbort)
        unsub?.()
        if (!runSignal.aborted) await this.finishHelperSession(client, helperInit, acpSessionId)
        client?.dispose()
        lease.release()
      }
    }
    throw new Error('Auxiliary prompt exhausted all candidate accounts')
  }

  async syncSessionOptions(
    client: AcpClient,
    session: ManagedAcpSession,
    desired: { model?: string; effort?: string; configuredEffort?: string; mode?: string; verifySelection?: boolean },
  ): Promise<void> {
    const route = desired.model ? session.modelRoutes.get(desired.model) : undefined
    const model = route?.value ?? desired.model
    if (desired.verifySelection && model && model !== session.currentModel && !route &&
        !values(selectOption(session.configOptions, 'model')).some(e => e.value === model)) {
      this.recordUnsupportedModel(session.accountId, desired.model!)
      throw new UnsupportedModelError(session.accountId, desired.model!)
    }
    if (desired.verifySelection && desired.effort && (route?.kind === 'legacy' ||
        (route?.kind === 'config' && route.effort && route.effort !== desired.effort))) {
      throw new UnsupportedModelError(session.accountId, desired.model ?? session.currentModel,
        `ACP account ${session.accountId} did not advertise reasoning effort ${desired.effort} for ${desired.model}`)
    }
    if (model && model !== session.currentModel) {
      let catalogOptions: AcpConfigOption[] | undefined
      if (route?.kind === 'legacy') {
        await client.request('session/set_model', { sessionId: session.acpSessionId, modelId: model }, 15_000)
        session.currentModel = model
        session.currentEffort = ''
      } else {
        const modelOption = selectOption(session.configOptions, 'model')
        const res = await client.sessionSetConfigOption({
          sessionId: session.acpSessionId,
          configId: modelOption?.id ?? 'model', value: model,
        })
        if (res.configOptions) session.configOptions = res.configOptions
        session.currentModel = res.configOptions ? findCurrentOption(res.configOptions, 'model') ?? model : model
        session.currentEffort = findCurrentOption(res.configOptions ?? [], 'thought_level') ?? ''
        if (session.currentModel !== model) {
          const requested = desired.model ?? model
          if (!route && !values(selectOption(session.configOptions, 'model')).some(e => e.value === model)) {
            this.recordUnsupportedModel(session.accountId, requested)
          }
          throw new UnsupportedModelError(session.accountId, requested, `agy did not select model ${model}`)
        }
        if (res.configOptions) {
          // Some peers advertise levels only after switching. Use the new thought selector, never the old model's.
          catalogOptions = modelOption && !selectOption(res.configOptions, 'model')
            ? [...res.configOptions, { ...modelOption, currentValue: model }]
            : res.configOptions
        }
      }
      session.contextUsed = null
      session.contextSize = 0
      if (catalogOptions && this.owns(session)) this.captureCatalogFromSession({ configOptions: catalogOptions }, { accountId: session.accountId, session })
    }
    const fixedEffort = route?.kind === 'config' ? route.effort : undefined
    const effort = route?.kind === 'legacy' ? undefined : fixedEffort ?? desired.effort
      ?? defaultEffort(session.models.find(m => m.value === model), desired.configuredEffort ?? '')
    if (effort && effort !== session.currentEffort) {
      const option = selectOption(session.configOptions, 'thought_level')
      if (option && values(option).some(o => o.value === effort)) {
        const res = await client.sessionSetConfigOption({ sessionId: session.acpSessionId, configId: option.id, value: effort })
        if (res.configOptions) session.configOptions = res.configOptions
        session.currentEffort = res.configOptions ? findCurrentOption(res.configOptions, 'thought_level') ?? '' : effort
        const retained = findCurrentOption(res.configOptions ?? [], 'model')
        if (retained && retained !== session.currentModel) {
          session.currentModel = retained
          throw new UnsupportedModelError(session.accountId, desired.model ?? model ?? retained,
            `agy did not retain model ${desired.model} while selecting reasoning effort ${effort}`)
        }
      }
      if (session.currentEffort !== effort) {
        throw new UnsupportedModelError(session.accountId, desired.model ?? session.currentModel,
          `agy did not select reasoning effort ${effort} for ${desired.model}`)
      }
    }

    if (desired.mode && desired.mode !== session.currentMode) {
      const res = await client.sessionSetConfigOption({
        sessionId: session.acpSessionId,
        configId: 'mode',
        value: desired.mode,
      })
      if (res.configOptions) {
        session.configOptions = res.configOptions
        session.currentMode = findCurrentOption(res.configOptions, 'mode') ?? desired.mode
        const retained = route?.kind === 'legacy' ? undefined : findCurrentOption(res.configOptions, 'model')
        if (desired.verifySelection && model && retained && retained !== model) {
          session.currentModel = retained
          throw new UnsupportedModelError(session.accountId, desired.model ?? model, `agy did not retain model ${desired.model}`)
        }
        if (route?.kind === 'config' || (desired.verifySelection && effort)) {
          session.currentEffort = findCurrentOption(res.configOptions, 'thought_level') ?? ''
          if (effort && session.currentEffort !== effort) {
            throw new UnsupportedModelError(session.accountId, desired.model ?? session.currentModel,
              `agy did not retain reasoning effort ${effort} for ${desired.model}`)
          }
        }
      } else {
        session.currentMode = desired.mode
      }
    }
  }

  invalidateCatalog(): void {
    this.accountCatalogs.clear()
    // Existing menu entries are a last-known-good fallback until re-probed.
    for (const entry of this.menuObservations.values()) entry.expiresAt = entry.menuRefreshAt = 0
    this.restartCatalogProbe()
    this.reconcileMenuAccounts()
  }

  private menuAccountIds(): string[] {
    const preferred = this.accountProvider.getPreferredAccountId?.()
    return this.accountStates().filter(a => a.enabled && (!preferred || a.id === preferred)).map(a => a.id)
  }

  private accountEligible(id: string, model?: string): boolean {
    return this.accountProvider.isAccountEligible?.(id, model) ?? this.accountStates().some(a => a.enabled && a.id === id)
  }

  private visibleMenuObservations(): Array<[string, MenuObservation]> {
    return this.menuAccountIds().flatMap(id => {
      const entry = this.menuObservations.get(id)
      return entry && this.accountEligible(id) ? [[id, entry]] : []
    })
  }

  private publicModels(entries = this.visibleMenuObservations()): AcpModelOption[] {
    const result = new Map<string, AcpModelOption>()
    const routing = this.accountProvider.getModelRouting?.()
    for (const [accountId, { catalog }] of entries) {
      for (const model of catalog.models) {
        if (!this.accountEligible(accountId, model.value)) continue
        const rule = resolveModelAccountRoute(routing, model.value)?.rule
        if (rule?.fallback === 'strict' && rule.accountId !== accountId) continue
        const existing = result.get(model.value)
        if (!existing || (existing.variantOf && !model.variantOf)) {
          result.set(model.value, { ...model, efforts: [...model.efforts] })
        } else if (Boolean(model.variantOf) === Boolean(existing.variantOf)) {
          existing.efforts = sortedEfforts([...existing.efforts, ...model.efforts])
          if (existing.nativeEffort !== model.nativeEffort) delete existing.nativeEffort
        }
      }
    }
    return [...result.values()]
  }

  private publishMenu(recovered = false): void {
    const menu = this.visibleMenuObservations()
    const signature = JSON.stringify([this.publicModels(menu), this.supportsImageInput()])
    if (!this.catalogSignature && !menu.length && !recovered) {
      this.catalogSignature = signature
      return
    }
    if (signature === this.catalogSignature && !recovered) return
    this.catalogSignature = signature
    this.emit('models-updated')
    this.emitStatus()
  }

  /** An empty inventory is a valid, stable menu, not a transient discovery failure. */
  private reconcileMenuAccounts(): boolean {
    if (this.disposed) return false
    const enabled = this.accountStates().filter(a => a.enabled).map(a => a.id)
    const scope = JSON.stringify([this.accountProvider.getPreferredAccountId?.() ?? null, enabled])
    if (scope !== this.catalogScope) {
      this.catalogScope = scope
      this.restartCatalogProbe()
      this.lastError = null
      const keep = new Set(enabled)
      for (const id of this.menuObservations.keys()) if (!keep.has(id)) this.menuObservations.delete(id)
      for (const id of this.accountCatalogs.keys()) if (!keep.has(id)) this.accountCatalogs.delete(id)
    }
    if (!this.catalogProbe) this.publishMenu()
    return enabled.length > 0
  }

  private restartCatalogProbe(): void {
    this.catalogGeneration++
    this.catalogController.abort(new Error('ACP catalog scope changed; retry discovery'))
    this.catalogController = new AbortController()
    this.targetProbes.clear()
    this.targetProbeExpiry.clear()
    this.catalogBackoffUntil = 0
    clearTimeout(this.catalogRetry)
    this.catalogRetry = undefined
    this.catalogRetryCount = 0
    this.catalogProbe = undefined
  }

  async readModelMenu(): Promise<AcpModelOption[]> {
    if (this.disposed) throw new Error('ACP session pool disposed')
    if (!this.reconcileMenuAccounts()) return []
    const cached = this.publicModels()
    if (!cached.length) return this.refreshModels(undefined, undefined, 'menu')

    const now = Date.now()
    if (!this.catalogProbe && now >= this.catalogBackoffUntil &&
        this.menuAccountIds().some(id => this.accountEligible(id) && (this.menuObservations.get(id)?.menuRefreshAt ?? 0) <= now)) {
      void this.runCatalogProbe(undefined, 'menu').catch(() => { /* 探测已记录错误和重试状态。 */ })
    }
    return cached
  }

  private runCatalogProbe(cwd: string | undefined, source: CatalogProbeSource): Promise<AcpModelOption[]> {
    if (!this.catalogProbe) {
      const gen = this.catalogGeneration
      const signal = AbortSignal.any([this.lifetime.signal, this.catalogController.signal])
      const probe = this.probeMenuCatalog(cwd, gen, signal, source).then(({ errors, succeeded }) => {
        signal.throwIfAborted()
        const tosError = errors.find(isTosViolationError)
        const recovered = this.lastError !== null && !errors.length
        if (!errors.length) {
          this.lastError = null
          this.catalogBackoffUntil = 0
          clearTimeout(this.catalogRetry)
          this.catalogRetry = undefined
          this.catalogRetryCount = 0
        } else {
          this.lastError = formatCatalogProbeError(tosError ?? errors[0])
          // TOS terminates this round and cancels even an earlier transient retry.
          if (tosError) {
            clearTimeout(this.catalogRetry)
            this.catalogRetry = undefined
          }
          const retryable = !tosError && errors.some(err => !(err instanceof EgressBlockedError) && !isGeoUnsupportedError(err) && !isAccountVerificationError(err))
          const delay = retryable ? [5_000, 30_000, 60_000][this.catalogRetryCount] : undefined
          if (delay !== undefined && !this.catalogRetry) {
            this.catalogRetryCount++
            this.catalogRetry = setTimeout(() => {
              this.catalogRetry = undefined
              this.catalogBackoffUntil = 0
              void this.refreshModels(cwd, undefined, 'retry').catch(() => {})
            }, delay)
            this.catalogRetry.unref?.()
          }
          this.catalogBackoffUntil = Date.now() + (delay ?? 30_000)
        }
        this.publishMenu(recovered)
        if (errors.length) this.emitStatus()
        if (tosError || (!succeeded && errors.length)) throw tosError ?? errors[0]
        return this.publicModels()
      }).finally(() => {
        if (this.catalogProbe === probe) this.catalogProbe = undefined
      })
      this.catalogProbe = probe
    }
    return this.catalogProbe
  }

  async refreshModels(cwd?: string, signal?: AbortSignal, source: CatalogRefreshSource = 'runtime'): Promise<AcpModelOption[]> {
    signal?.throwIfAborted()
    if (this.disposed) throw new Error('ACP session pool disposed')
    if (!this.reconcileMenuAccounts()) return []
    const now = Date.now()
    const eligible = this.menuAccountIds().filter(id => this.accountEligible(id))
    const cached = this.publicModels()
    if (!this.catalogProbe && ((cached.length > 0 && now < this.catalogBackoffUntil) ||
      (eligible.length > 0 && eligible.every(id => (this.menuObservations.get(id)?.expiresAt ?? 0) > now)))) return cached
    const probe = this.runCatalogProbe(cwd, source)
    // Cancel only this caller's wait: the constrained probe is shared by unrelated callers.
    const aborted = signal ? Promise.withResolvers<never>() : undefined
    const listener = signal && aborted ? addAbortListener(signal, () => aborted.reject(signal.reason)) : undefined
    try {
      await (aborted ? Promise.race([probe, aborted.promise]) : probe)
      this.reconcileMenuAccounts()
      return this.publicModels()
    } catch (err) {
      signal?.throwIfAborted()
      if (!this.disposed) {
        const hasAccounts = this.reconcileMenuAccounts()
        const fallback = this.publicModels()
        if (!hasAccounts || fallback.length > 0) return fallback
      }
      throw err
    } finally {
      listener?.[Symbol.dispose]()
    }
  }

  async forceRefreshModels(cwd?: string): Promise<AcpModelOption[]> {
    if (this.disposed) throw new Error('ACP session pool disposed')
    if (!this.reconcileMenuAccounts()) return []
    this.restartCatalogProbe()
    await this.runCatalogProbe(cwd, 'manual')
    this.reconcileMenuAccounts()
    return this.publicModels()
  }

  // Only the child which just created this disposable session may retire it. If the peer
  // has no native delete operation, close it and leave shared profile files untouched.
  private async finishHelperSession(client?: AcpClient, init?: InitializeResult, id?: string): Promise<void> {
    if (!id || !client?.isRunning || [...this.sessions.values()].some(s => s.acpSessionId === id) ||
        this.deps.sessionIndex?.hasNativeSession(id)) return
    const capability = init?.agentCapabilities?.sessionCapabilities?.delete
    const method = capability === true || (capability && typeof capability === 'object' && !Array.isArray(capability))
      ? 'session/delete' : 'session/close'
    await client.request(method, { sessionId: id }, 1_000).catch(() => {})
  }

  /** Run the same confined, prompt-free native handshake for menu and staged-login probes.
   * The staged form is deliberately not associated with a scheduler account or a live catalog. */
  private async readNativeCatalog(account: string | { pendingEnterpriseBin: string }, root: string, env: NodeJS.ProcessEnv | undefined, signal: AbortSignal, source: CatalogProbeSource) {
    signal.throwIfAborted()
    const policy: FilePolicy = { sessionId: '__catalog__', workspaceRoot: root, mode: 'read-only' }
    const { client, initResult } = await this.newClient(account, policy, env, signal, undefined, undefined, source)
    let sessionId: string | undefined
    const stop = () => client.dispose(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    try {
      signal.throwIfAborted()
      const res = await client.sessionNew({ cwd: root, mcpServers: [] })
      sessionId = res.sessionId
      signal.throwIfAborted()
      return { res, initResult }
    } finally {
      try { if (!signal.aborted) await this.finishHelperSession(client, initResult, sessionId) }
      finally { signal.removeEventListener('abort', stop); client.dispose() }
    }
  }

  /** Verify only pending credentials. No retries, fallback leases, cached models or publication. */
  async verifyPendingEnterprise(bin: string, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
    if (!env.HOME || !env.SSH_CONNECTION || env.AGY_ACP_FORCE_FILE_STORAGE !== '1') throw new Error('企业登录核验必须使用隔离 HOME')
    const deadline = AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(30_000)])
    deadline.throwIfAborted()
    const aborted = Promise.withResolvers<never>()
    const listener = addAbortListener(deadline, () => aborted.reject(deadline.reason))
    const probe = async () => {
      const cfg = this.deps.getConfig()
      await this.egressGuard.assertAllowed({ accountId: '__pending_enterprise__', env, mode: cfg.geoFenceMode, signal: deadline })
      const result = await this.readNativeCatalog({ pendingEnterpriseBin: bin }, cwd, env, deadline, 'enterprise-login')
      deadline.throwIfAborted()
      if (!result.res.sessionId?.trim() || !modelCatalog(result.res).models.length) throw new Error('Empty ACP session or catalog')
      return result
    }
    try { return await Promise.race([probe(), aborted.promise]) }
    catch {
      // Do not surface raw enterprise RPC, authentication, path or proxy diagnostics.
      throw new Error('企业 ACP 核验未通过：未能确认企业身份和可用模型，账号未保存')
    } finally { listener[Symbol.dispose]() }
  }

  publishVerifiedEnterprise(accountId: string, { res, initResult }: { res: SessionNewResult; initResult: InitializeResult }): void {
    if (!this.accountStates().some(a => a.enabled && a.id === accountId)) return
    this.evictSessionsForAccount(accountId)
    const preferred = this.accountProvider.getPreferredAccountId?.()
    const publish = preferred === accountId || (!preferred && this.enabledAccountCount() === 1)
    this.captureCatalogFromSession(res, { accountId, fromProbe: publish ? 'menu' : 'target', initResult,
      image: initResult.agentCapabilities?.promptCapabilities?.image === true })
  }

  private async probeMenuCatalog(cwd: string | undefined, expectedGen: number, signal: AbortSignal, source: CatalogProbeSource) {
    const ids = this.menuAccountIds()
    const eligible = ids.filter(id => this.accountEligible(id))
    const now = Date.now()
    // 后台刷新仍按请求预检的时效补齐账号，保证并发预检可以安全地等待同一个探测。
    const due = eligible.filter(id => source === 'manual' || (this.menuObservations.get(id)?.expiresAt ?? 0) <= now)
    const errors: unknown[] = []
    let succeeded = eligible.some(id => !due.includes(id) && this.menuObservations.has(id))
    // Reuse the scheduler's diagnostic when all accounts are blocked; never launch a blocked peer.
    for (const accountId of eligible.length ? due : ids.slice(0, 1)) {
      signal.throwIfAborted()
      try {
        await this.probeCatalog(cwd, expectedGen, { accountId, menu: true }, source, signal)
        succeeded = true
      } catch (err) {
        signal.throwIfAborted()
        const previous = this.menuObservations.get(accountId)
        if (previous) previous.expiresAt = previous.menuRefreshAt = 0
        errors.push(err)
        if (isTosViolationError(err)) break
      }
    }
    return { errors, succeeded }
  }

  private async probeCatalog(
    cwd: string | undefined,
    expectedGen: number | undefined,
    target: { accountId: string; model?: string; menu?: boolean; verification?: boolean },
    source: CatalogProbeSource,
    baseSignal = this.lifetime.signal,
  ): Promise<AcpModelOption[]> {
    const { accountId } = target
    const generation = this.generation(accountId)
    const signal = AbortSignal.any([baseSignal, generation.controller.signal])
    signal.throwIfAborted()
    const exclude = new Set(this.accountStates().filter(a => a.id !== accountId).map(a => a.id))
    const lease = target.verification ? await this.acquireVerificationLease(accountId)
      : await this.acquireAccountLease('__catalog__', target.model, exclude)
    try {
      signal.throwIfAborted()
      if (lease.accountId !== accountId) throw new Error('ACP catalog account changed during preparation; retry the turn')
      await this.assertEgressAllowed(accountId, lease.env, signal)
      const root = cwd || this.deps.getConfig().workspaceRoot || process.cwd()
      const { res, initResult } = await this.readNativeCatalog(accountId, root, lease.env, signal, source)
      signal.throwIfAborted()
      if (expectedGen !== undefined && expectedGen !== this.catalogGeneration) throw new Error('ACP catalog scope changed; retry discovery')
      this.assertAccountEnabled(accountId)
      const publish = target.menu || (target.verification && this.accountProvider.getPreferredAccountId?.() === accountId)
      const live = this.captureCatalogFromSession(res, {
        accountId, fromProbe: publish ? 'menu' : 'target', deferPublish: target.menu,
        initResult, image: initResult.agentCapabilities?.promptCapabilities?.image === true,
      })
      this.accountProvider.markAuthVerified?.(accountId)
      return live.models
    } catch (err) {
      signal.throwIfAborted()
      if (target.verification || lease.accountId !== accountId) throw err
      if (isTosViolationError(err) || isAccountVerificationError(err) || isAuthFailureError(err)) this.reportAccountFailure(accountId, '', err)
      if (isGeoUnsupportedError(err)) this.recordGeoRejection(accountId, lease.env, false)
      throw err
    } finally {
      lease.release()
    }
  }

  workspaceChanged(key: string): void {
    const reason = new SessionPolicyChangedError()
    for (const controller of this.auxiliaryTargets.get(key) ?? []) controller.abort(reason)
    this.invalidate(key, reason)
  }

  invalidate(key: string, reason?: Error): void {
    if (reason instanceof SessionPolicyChangedError) {
      this.deps.sessionIndex?.delete(key)
    }
    if (!this.opening.has(key) && !this.sessions.has(key) && !this.clients.has(key)) return
    this.opening.get(key)?.abort(reason)
    this.releaseLiveSession(key, reason)
  }

  private releaseLiveSession(key: string, reason?: Error): void {
    this.active.get(key)?.controller.abort()
    this.active.get(key)?.settle()
    this.active.delete(key)
    this.sessionUnsubs.get(key)?.()
    this.sessionUnsubs.delete(key)
    this.sessions.delete(key)
    this.sessionEnvs.delete(key)
    this.policies.delete(key)
    const client = this.clients.get(key)
    this.clients.delete(key)
    client?.dispose(reason)
    this.deps.onSessionClosed?.(key)
    this.emitStatus()
  }

  isStrictModelRoute(model: string): boolean {
    return this.accountProvider.isStrictModelRoute?.(model) ?? false
  }

  enabledAccountCount(): number {
    return this.accountStates().filter(a => a.enabled).length
  }

  private accountStates(): ReadonlyArray<Pick<AccountHealthSnapshot, 'id' | 'enabled'>> {
    return this.accountProvider.getAccountStates?.() ?? this.accountProvider.getHealthSnapshots?.() ?? []
  }

  private assertAccountEnabled(id: string): void {
    const account = this.accountStates().find(a => a.id === id)
    if (!account?.enabled) throw new Error(`账号“${id}”${account ? '已停用' : '不存在'}`)
  }

  /** Validate inventory before any discovery or I/O, including cached session reuse. */
  assertModelAccountAvailable(model: string): void {
    const states = this.accountStates()
    const rule = resolveModelAccountRoute(this.accountProvider.getModelRouting?.(), model)?.rule
    if (rule?.fallback === 'strict') {
      const account = states.find(a => a.id === rule.accountId)
      if (!account?.enabled) throw new Error(`模型“${model}”已严格锁定到账号“${rule.accountId}”：${account ? '账号已停用' : '账号不存在'}`)
    }
    if (!states.some(a => a.enabled)) throw new Error(NO_ENABLED_ACCOUNTS)
  }

  /** Switch future turns without interrupting an in-flight prompt. Cold bindings are
   * resumed only after the scheduler acquires a lease for the same account. */
  switchActiveAccount(accountId: string | null): void {
    if (accountId !== null) this.assertAccountEnabled(accountId)
    this.accountProvider.setPreferredAccount?.(accountId)
    this.reconcileMenuAccounts()
    if (accountId !== null) {
      const routing = this.accountProvider.getModelRouting?.()
      for (const [key, session] of this.sessions) {
        if (session.accountId === accountId || resolveModelAccountRoute(routing, session.routingModel || session.currentModel)) continue
        this.deps.sessionIndex?.delete(key)
        const turn = this.active.get(key)
        if (turn) turn.retire = true
        else this.invalidate(key)
      }
    }
    this.emitStatus()
  }

  /** Retire live sessions pinned to an account without interrupting active turns (e.g. after re-login). */
  retireSessionsForAccount(accountId: string): void {
    for (const [key, session] of [...this.sessions.entries()]) {
      if (session.accountId !== accountId) continue
      this.deps.sessionIndex?.delete(key)
      const turn = this.active.get(key)
      if (turn) turn.retire = true
      else this.invalidate(key)
    }
  }

  private async acquireVerificationLease(id:string): Promise<AccountLease> {
    // This API leases precisely one named isolated environment (not a scheduler fallback).
    if (!this.accountProvider.acquireQuotaLease) throw new Error('Named account lease unavailable')
    return this.accountProvider.acquireQuotaLease(id)
  }

  async verifyAccountAuthAndRefreshCatalog(accountId:string): Promise<'verified' | 'local_only'> {
    this.assertAccountEnabled(accountId)
    this.evictSessionsForAccount(accountId)
    const generation = this.generation(accountId)
    let status: 'verified' | 'local_only' = 'local_only'
    try {
      const models = await this.probeCatalog(undefined, undefined, {accountId, model:'', verification:true}, 'account-verification', AbortSignal.any([this.lifetime.signal, generation.controller.signal]))
      if (models.length) status = 'verified'
    } catch { /* Local credentials remain intact even when an older CLI rejects authenticate. */ }
    if (this.disposed || generation !== this.generation(accountId) || !this.accountStates().some(a => a.enabled && a.id === accountId)) return 'local_only'
    this.deps.onAccountVerification?.(accountId,status); this.emitStatus(); return status
  }

  /** Evict live sessions currently pinned to an account (e.g. after removal, disable, or proxy change). */
  evictSessionsForAccount(accountId: string, reason?: Error): number {
    const old = this.generation(accountId)
    this.generations.set(accountId,{version:old.version+1, revision:++this.leaseRevision, controller:new AbortController()})
    old.controller.abort(reason ?? new Error('Account credentials changed'))
    this.deps.sessionIndex?.deleteAccount(accountId, this.accountSource(accountId))
    this.accountCatalogs.delete(accountId)
    this.menuObservations.delete(accountId)
    this.restartCatalogProbe()
    this.quotaSamples.delete(accountId); this.quotaReads.delete(accountId); this.accountProvider.clearQuotaSamples?.(accountId)
    this.publishMenu()
    let closed = 0
    for (const [key, session] of [...this.sessions.entries()]) {
      if (session.accountId === accountId) {
        this.invalidate(key, reason)
        closed++
      }
    }
    return closed
  }

  evictSession(key: string, reason?: Error): void {
    this.deps.sessionIndex?.delete(key)
    this.invalidate(key, reason)
  }

  async closeSession(key: string): Promise<void> {
    this.deps.sessionIndex?.delete(key)
    this.invalidate(key)
  }

  async resetAllSessions(): Promise<number> {
    this.deps.sessionIndex?.clear()
    const keys = new Set([...this.sessions.keys(), ...this.opening.keys(), ...this.clients.keys()])
    for (const key of keys) this.invalidate(key)
    this.emitStatus()
    return keys.size
  }

  async sweepIdleSessions(): Promise<void> {
    const ttl = this.deps.getConfig().sessionIdleTtlMs
    const now = Date.now()
    for (const [key, sess] of this.sessions) {
      // Preserve SessionIndex entry across idle sweeps so next turn restores via `session/load`.
      if (!this.active.has(key) && now - sess.lastActiveAt > ttl) {
        this.invalidate(key)
      }
    }
  }

  dispose(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    this.disposed = true
    clearTimeout(this.catalogRetry)
    this.lifetime.abort()
    this.egressGuard.dispose()
    const keys = new Set([...this.sessions.keys(), ...this.opening.keys(), ...this.clients.keys()])
    if (keys.size) {
      const busy = [...keys].filter(key => this.active.has(key) || this.opening.has(key)).length
      this.deps.log?.(`plugin unloading/reloading: terminating ${keys.size} ACP session(s) (${busy} with an in-flight turn)`)
    }
    const reason = new Error('dsh-agy-acp 插件已重载或卸载（例如 dist/ 被重新构建），当前 ACP 会话被终止，请重新发起请求。')
    for (const key of keys) this.invalidate(key, reason)
    this.accountProvider.dispose?.()
    this.removeAllListeners()
    this.usageStore.dispose()
  }

  private captureCatalogFromSession(
    res: Pick<SessionNewResult, 'configOptions' | 'models' | '_meta'>,
    { accountId, session, fromProbe, image, initResult, deferPublish }: {
      accountId: string; session?: ManagedAcpSession; fromProbe?: 'menu' | 'target'; image?: boolean; initResult?: InitializeResult
      deferPublish?: boolean
    },
  ): ModelCatalog {
    const snapshot = modelCatalog(res)
    if (fromProbe && !snapshot.models.length) throw new Error('agy returned an empty ACP model catalog')
    if (this.disposed || !this.accountStates().some(a => a.enabled && a.id === accountId)) return snapshot
    const account: AccountModelCatalog = this.accountCatalogs.get(accountId) ?? { catalog: { models: [], routes: new Map() }, windows: new Map() }
    if (image !== undefined) account.image = image
    this.accountCatalogs.set(accountId, account)
    if (!snapshot.models.length) return account.catalog
    if (session) {
      const local = mergeModelCatalog({ models: session.models, routes: session.modelRoutes }, snapshot)
      session.models = local.models
      session.modelRoutes = local.routes
    }
    const catalog = mergeModelCatalog(account.catalog, snapshot)
    account.catalog = catalog
    if (snapshot.complete) {
      account.complete = true
      account.unsupportedModels?.clear()
      for (const id of account.observedEfforts?.keys() ?? []) {
        if (!catalog.routes.has(id)) account.observedEfforts?.delete(id)
      }
    } else {
      for (const model of snapshot.models) account.unsupportedModels?.delete(model.value)
    }
    if (snapshot.currentModel && snapshot.hasThoughtLevels) {
      const observed = snapshot.models.find(model => model.value === snapshot.currentModel)
      if (observed) (account.observedEfforts ??= new Map()).set(observed.value, new Set(observed.efforts))
    }

    // The public observation has its own merge history. A targeted preparation may
    // return fewer options, and may not establish a previously unprobed account's menu.
    const previous = this.menuObservations.get(accountId)
    const menuIds = this.menuAccountIds()
    if (fromProbe === 'target' || !menuIds.includes(accountId) ||
      (fromProbe !== 'menu' && !previous && menuIds.length !== 1)) return catalog
    const observedAt = Date.now()
    this.menuObservations.set(accountId, {
      catalog: previous ? mergeModelCatalog(previous.catalog, snapshot) : snapshot,
      expiresAt: snapshot.complete ? observedAt + CATALOG_TTL_MS : previous?.expiresAt ?? 0,
      menuRefreshAt: snapshot.complete || fromProbe === 'menu' ? observedAt + CATALOG_MENU_TTL_MS : previous?.menuRefreshAt ?? 0,
      initResult: initResult ?? previous?.initResult,
      tier: res._meta?.antigravity?.tier?.name ?? previous?.tier ?? null,
    })
    if (!deferPublish) this.publishMenu()
    return catalog
  }

  private emitStatus(): void {
    if (this.listenerCount('status') === 0) return
    this.emit('status', this.getStatus())
  }
}

function isNoHealthyAccounts(err: unknown): boolean {
  return err instanceof Error && /^No healthy accounts available\b/i.test(err.message)
}

function canReplaceUnrestorableSession(err: unknown): boolean {
  if (!(err instanceof AcpRpcError) || isTosViolationError(err) || isAccountVerificationError(err) || isGeoUnsupportedError(err)) return false
  // JSON-RPC method not found, or the peer explicitly says the native session is absent.
  // In particular, process exits, timeouts, internal errors and EROFS are not evidence of loss.
  return err.code === -32601 ||
    (err.code === -32002 && /^ACP RPC error \(-32002\): (?:session not found|unknown session)(?:\s*[:.]|$)/i.test(err.message))
}

function canFallbackFromResumeToLoad(err: unknown): boolean {
  if (!(err instanceof AcpRpcError) || isTosViolationError(err) || isAccountVerificationError(err) || isGeoUnsupportedError(err)) return false
  // agy `session/resume` checks only its local summary store and returns -32603 directing callers
  // to retry via `session/load`, which checks trajectory storage and distinguishes missing (-32002)
  // from operational failures (such as EROFS).
  return err.code === -32603 &&
    /^ACP RPC error \(-32603\): Failed to read session [^\r\n]+;\s*retry,\s*or load it with session\/load\b/i.test(err.message)
}

function restoredSessionResult(result: SessionLoadResult | SessionResumeResult, sessionId: string): SessionNewResult {
  if (result.sessionId !== undefined && result.sessionId !== sessionId) {
    throw new Error('ACP recovery returned a different session ID; the original binding was preserved')
  }
  return { ...result, sessionId }
}

function findCurrentOption(options: AcpConfigOption[], id: string): string | undefined {
  return selectOption(options, id)?.currentValue
}

function withModelSelector(options: AcpConfigOption[], previous: AcpConfigOption | undefined, selected: string): AcpConfigOption[] {
  if (!previous) return options
  const next = selectOption(options, 'model')
  if (!next) return [...options, { ...previous, currentValue: selected }]
  if (!next.options && next.id === previous.id) {
    return options.map(option => option === next ? { ...next, options: previous.options } : option)
  }
  return options
}

export function formatCatalogProbeError(err: unknown): string {
  if (isTosViolationError(err)) {
    return '[风控熔断] 账号触发上游服务条款/账号风控限制（TOS_VIOLATION），已本地隔离并暂停自动重试与切号；请核查账号状态后再手动解除隔离。'
  }
  const verificationKind = classifyAccountVerificationError(err)
  if (verificationKind) {
    return `[需验证账号] ${formatAccountVerificationReason(verificationKind)}；已暂停该账号自动轮换，不影响其他正常账号。`
  }
  if (err instanceof EgressBlockedError) {
    return sanitizeDiagnosticText(err.message, 260)
  }
  if (isGeoUnsupportedError(err)) {
    return `Google 拒绝了本次模型目录请求：${sanitizeDiagnosticText(err instanceof Error ? err.message : String(err), 220)}`
  }
  if (err instanceof AcpTimeoutError) {
    return err.stderrTail
      ? `ACP 模型目录探测超时，请检查 agy CLI 登录状态或网络连接（${err.stderrTail}）`
      : 'ACP 模型目录探测超时，请检查 agy CLI 登录状态或网络连接。'
  }
  if (err instanceof AcpProcessExitError) {
    if (err.causeError && /ENOENT/i.test(err.causeError)) {
      return '未找到 agy 可执行文件，请检查 PATH 或插件配置中的 agyBin 路径。'
    }
    if (err.causeError) {
      return `ACP 模型目录探测启动失败：${sanitizeDiagnosticText(err.causeError, 160)}`
    }
    const base = `ACP 模型目录探测进程异常退出（code=${String(err.code)}, signal=${String(err.signal)}）`
    return err.stderrTail ? `${base}：${err.stderrTail}` : base
  }
  const msg = err instanceof Error ? err.message : String(err ?? '')
  if (/binary not found|ENOENT/i.test(msg)) {
    return '未找到 agy 可执行文件，请检查 PATH 或插件配置中的 agyBin 路径。'
  }
  if (/refusing unconfined startup/i.test(msg)) {
    return '宿主只读沙箱不可用（未满足完整受限约束），已拒绝无沙箱探测模型目录。'
  }
  if (/empty ACP model catalog/i.test(msg)) {
    return 'agy 返回了空的 ACP 模型目录，请检查当前账号登录状态。'
  }
  const safe = sanitizeDiagnosticText(msg, 200)
  return safe ? `ACP 模型目录探测失败：${safe}` : 'ACP 模型目录探测失败；请检查 agy 登录状态和只读探测环境。'
}
