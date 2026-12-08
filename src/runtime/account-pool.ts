import { EventEmitter } from 'node:events'
import path from 'node:path'
import { lstatSync, realpathSync } from 'node:fs'
import os from 'node:os'
import { AUTO_ACCOUNT_ID, classifyModelFamily, compactModelAccountRouting, equalModelAccountRouting, resolveModelAccountRoute } from '../common/account-routing.ts'
import { maskProxyUrlForDisplay } from '../common/account-validation.ts'
import {
  classifyAccountVerificationError,
  formatAccountVerificationReason,
  isAccountVerificationError,
  type AccountVerificationKind,
} from '../common/account-verification.ts'
import { isGeoUnsupportedError } from '../common/geo.ts'
import { sanitizeDiagnosticText } from '../common/sanitize.ts'
import type {
  AccountAuthStatus,
  AccountFailureOptions,
  AccountHealthSnapshot,
  AccountLease,
  AccountProfileConfig,
  AccountProvider,
  FamilyQuotaState,
  ModelFamily,
  ModelAccountRoutingConfig,
  QuotaBucketState,
} from '../common/types.ts'
import { BUSINESS_QUOTA_UNAVAILABLE } from './account-quota.ts'
import { readAccountAuthFromHome } from './account-store.ts'
import { detectLinuxCaBundle } from './session-cleanup.ts'
import type { CredentialSlotLeaseManager } from './credential-lease.ts'

export { classifyModelFamily }

export const NO_ENABLED_ACCOUNTS = '没有已启用的 Antigravity 账号。请添加账号或启用已有账号。'

const HARD_TOS_VIOLATION_PATTERNS: readonly RegExp[] = [
  /\btos[_ -]?violation\b/i,
  /\bterms\s+of\s+service\b[\s\S]{0,60}\b(?:violat|suspend|ban|terminat|disable|restrict)/i,
  /\b(?:violat|suspend|ban|terminat|disable|restrict)\w*\b[\s\S]{0,60}\bterms\s+of\s+service\b/i,
  /\b(?:account|user)\s+(?:has\s+been\s+)?(?:suspended|banned|disabled|terminated|restricted)\b/i,
  /\b(?:account_restricted|abuse_detected)\b/i,
]
const VALIDATION_REQUIRED_PATTERN = /\bvalidation_required\b/i

const LOOPBACK_NO_PROXY_ENTRIES = ['127.0.0.1', 'localhost', '::1'] as const

const PROXY_ENV_KEYS = [
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
  'https_proxy',
  'http_proxy',
  'all_proxy',
] as const

export type AccountErrorCategory = 'tos' | 'verification' | 'geo' | 'quota' | 'other'

export function isTosViolationError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '')
  if (!msg) return false
  if (HARD_TOS_VIOLATION_PATTERNS.some((re) => re.test(msg))) return true
  if (VALIDATION_REQUIRED_PATTERN.test(msg) && !isAccountVerificationError(error)) return true
  return false
}

export function isQuotaOrRateLimitError(error: unknown): boolean {
  if (isTosViolationError(error) || isAccountVerificationError(error)) return false
  const msg = error instanceof Error ? error.message : String(error ?? '')
  const lower = msg.toLowerCase()
  return (
    lower.includes('429') ||
    lower.includes('resource_exhausted') ||
    lower.includes('rate limit') ||
    lower.includes('ratelimit') ||
    lower.includes('too many requests') ||
    lower.includes('quota') ||
    lower.includes('limit exceeded') ||
    lower.includes('overloaded')
  )
}

const AUTH_FAILURE_PATTERNS: readonly RegExp[] = [
  /\bunauthenticated\b/i,
  /\bnot\s+logged\s+in\b/i,
  /\blogin\s+required\b/i,
  /\bauthentication\s+(?:required|failed|expired)\b/i,
  /\bplease\s+log\s*in\b/i,
  /\binvalid_grant\b/i,
  /\binvalid\s+(?:oauth|auth(?:entication)?|access)\s*(?:token|credentials?)\b/i,
  /\boauth\b[\s\S]{0,40}\b(?:expired|revoked|invalid|required)\b/i,
  /\bhttp\s*401\b/i,
  /\b401\s+unauthorized\b/i,
]

export function isAuthFailureError(error: unknown): boolean {
  if (
    isTosViolationError(error) ||
    isAccountVerificationError(error) ||
    isGeoUnsupportedError(error) ||
    isQuotaOrRateLimitError(error)
  ) {
    return false
  }
  const msg = error instanceof Error ? error.message : String(error ?? '')
  if (!msg) return false
  return AUTH_FAILURE_PATTERNS.some((re) => re.test(msg))
}

/** Classifies an upstream/account failure by strict risk precedence: TOS > verification > geo > quota > other. */
export function classifyAccountError(error: unknown): AccountErrorCategory {
  if (isTosViolationError(error)) return 'tos'
  if (isAccountVerificationError(error)) return 'verification'
  if (isGeoUnsupportedError(error)) return 'geo'
  if (isQuotaOrRateLimitError(error)) return 'quota'
  return 'other'
}

/** Merges `127.0.0.1,localhost,::1` into a `NO_PROXY` list without duplicating existing entries. */
export function mergeLoopbackNoProxy(existing: string | undefined): string {
  const parts = (existing ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (parts.includes('*')) return parts.join(',')

  const seen = new Set<string>()
  const out: string[] = []
  const normalize = (entry: string): string => entry.toLowerCase().replace(/^\[|\]$/g, '')

  for (const part of parts) {
    const key = normalize(part)
    if (!seen.has(key)) {
      seen.add(key)
      out.push(part)
    }
  }
  for (const loopback of LOOPBACK_NO_PROXY_ENTRIES) {
    if (!seen.has(loopback)) {
      seen.add(loopback)
      out.push(loopback)
    }
  }
  return out.join(',')
}

const BLOCK_REASON = {
  missing: '账号不存在', disabled: '账号已停用', excluded: '本次请求已排除此账号', tos: 'TOS 风控隔离',
  verification: '账号需完成 Google 身份验证或资格确认（已暂停自动轮换）',
  geo: '账号网络出口处于地域熔断期', cooldown: '模型大类处于冷却期', quota: '模型大类配额耗尽',
} as const
interface AccountBlock {
  kind: keyof typeof BLOCK_REASON
  until?: number
}

interface InternalAccountState {
  profile: AccountProfileConfig
  activeLeases: number
  families: Map<ModelFamily, FamilyQuotaState>
  geoBlockedUntil?: number
  tosBlockedAt?: number
  tosBlockedReason?: string
  verificationBlockedAt?: number
  verificationKind?: AccountVerificationKind
  verificationReason?: string
  lastError: string | null
  lastUsedAt: number | null
}

export interface MultiAccountPoolOptions {
  modelRouting?: ModelAccountRoutingConfig
  preferredAccountId?: string | null
  accounts: AccountProfileConfig[]
  slotManager?: Pick<CredentialSlotLeaseManager, 'acquire'>
  baseCooldownMs?: number
  maxCooldownMs?: number
  now?: () => number
  inspectAuthStatus?: (profile: AccountProfileConfig) => AccountAuthStatus
  onAuthObserved?: (accountId: string, state: 'verified' | 'failed') => void
  log?: (msg: string) => void
}

/** Ambient credential/runtime env vars stripped from isolated accounts so host creds never bleed in. */
const STRIPPED_ISOLATED_ENV_KEYS = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT', 'DBUS_SESSION_BUS_ADDRESS', 'GOOGLE_CLOUD_REGION', 'GEMINI_API_BASE_URL',
  'GOOGLE_GEMINI_BASE_URL','GOOGLE_VERTEX_BASE_URL','GOOGLE_CLOUD_ACCESS_TOKEN','GCE_METADATA_HOST',
  'GCE_METADATA_IP','GOOGLE_API_USE_MTLS_ENDPOINT', 'ANTIGRAVITY_API_URL', 'AGY_GATEWAY_URL',
  'AGY_ACP_CCPA_PROJECT',
  'AGY_ACP_ENABLE_OAUTH',
  'GEMINI_HOME',
  'GEMINI_CLI_HOME',
  'ANTIGRAVITY_GEMINI_DIR',
  'ANTIGRAVITY_APP_DATA_DIR',
  'CLOUDSDK_CONFIG',
  'CLOUDSDK_AUTH_ACCESS_TOKEN',
  'GOOGLE_OAUTH_ACCESS_TOKEN',
  'GOOGLE_GHA_CREDS_PATH',
  'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE',
  'GOOGLE_GENAI_USE_GCA',
  'XDG_RUNTIME_DIR',
  'BROWSER',
  'PYTHONUNBUFFERED',
  'AGY_ACP_FORCE_FILE_STORAGE',
  'ELECTRON_RUN_AS_NODE',
  'CHROME_CRASHPAD_PIPE_NAME',
])

export function buildAccountEnv(profile: AccountProfileConfig): NodeJS.ProcessEnv | undefined {
  const env: NodeJS.ProcessEnv = {}
  let modified = false

  // When an account uses an isolated homeDir or explicit env, scrub ambient cloud/Gemini credentials
  // (case-insensitive for Windows) so host variables never leak into another account.
  const scrubAmbient = Boolean(profile.homeDir || Object.keys(profile.env ?? {}).length)
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase()
    if ((scrubAmbient && (STRIPPED_ISOLATED_ENV_KEYS.has(upper) || /^(?:CLOUDSDK_|GOOGLE_GENAI_|AGY_.*GATEWAY|ANTIGRAVITY_.*GATEWAY|GEMINI_.*GATEWAY|GOOGLE_CLOUD_)/.test(upper))) ||
        (profile.homeDir && ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME'].includes(upper))) {
      modified = true
      continue
    }
    env[k] = v
  }

  if (profile.homeDir) {
    const absHome = path.resolve(profile.homeDir)
    env.HOME = absHome
    env.USERPROFILE = absHome
    env.XDG_CONFIG_HOME = path.join(absHome, '.config')
    env.XDG_DATA_HOME = path.join(absHome, '.local', 'share')
    env.XDG_CACHE_HOME = path.join(absHome, '.cache')
    env.XDG_STATE_HOME = path.join(absHome, '.local', 'state')
    env.GEMINI_HOME = path.join(absHome, '.gemini')
    env.AGY_ACP_FORCE_FILE_STORAGE = '1'
    if (process.platform === 'win32') {
      env.APPDATA = path.join(absHome, 'AppData', 'Roaming')
      env.LOCALAPPDATA = path.join(absHome, 'AppData', 'Local')
    }
    env.AGY_CLI_DISABLE_AUTO_UPDATE = '1'
    modified = true
  }

  let hasProxy = false
  if (profile.env) {
    for (const [k, v] of Object.entries(profile.env)) {
      const key = process.platform === 'win32' ? k.toUpperCase() : k
      if (process.platform === 'win32') {
        for (const prev of Object.keys(env)) if (prev !== key && prev.toUpperCase() === key) delete env[prev]
      }
      env[key] = v
      if ((PROXY_ENV_KEYS as readonly string[]).includes(k) && v.trim()) {
        hasProxy = true
      }
      modified = true
    }
  }

  const caBundle = detectLinuxCaBundle(env)
  if (caBundle) {
    env.SSL_CERT_FILE = caBundle
    modified = true
  }

  if (hasProxy) {
    const existingNoProxy = [env.NO_PROXY, env.no_proxy].filter((v): v is string => Boolean(v?.trim())).join(',')
    const merged = mergeLoopbackNoProxy(existingNoProxy)
    env.NO_PROXY = merged
    env.no_proxy = merged
    modified = true
  }

  return modified ? env : undefined
}

function canonicalPath(dir: string): string {
  let resolved = path.resolve(dir)
  // Resolve existing ancestors even when the final store has not been created yet.
  const suffix: string[] = []
  let ancestor = resolved
  while (true) {
    try { resolved = path.join(realpathSync(ancestor), ...suffix); break } catch { /* try its parent */ }
    if (ancestor === path.dirname(ancestor)) break
    suffix.unshift(path.basename(ancestor))
    ancestor = path.dirname(ancestor)
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** A proxy or slot lock alone does not identify an agy credential store. Do not invent SSH markers. */
function quotaUnavailable(profile: AccountProfileConfig, profiles: AccountProfileConfig[]): string | undefined {
  if (profile.enabled === false) return '账号已停用'
  if (profiles.length === 1 && !profile.homeDir) return undefined // a single explicitly configured host profile

  const effectiveHome = (e: NodeJS.ProcessEnv) => (process.platform === 'win32' ? e.USERPROFILE : e.HOME)
  const storePaths = (e: NodeJS.ProcessEnv) => {
    const gemini = path.join(effectiveHome(e) || '.', '.gemini')
    return [
      e.GEMINI_HOME || gemini,
      e.GEMINI_CLI_HOME || gemini,
      e.ANTIGRAVITY_GEMINI_DIR || gemini,
      e.ANTIGRAVITY_APP_DATA_DIR || path.join(gemini, 'antigravity-cli'),
    ].map(canonicalPath)
  }
  const overlaps = (a: string, b: string) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep)

  const checkIsolated = (candidate: AccountProfileConfig): string | undefined => {
    if (!candidate.homeDir) return '多账号查询需要独立的账号 HOME'
    const env = buildAccountEnv(candidate)!
    const home = canonicalPath(candidate.homeDir)
    if (home === canonicalPath(os.homedir()) || home === path.parse(home).root) return '账号 HOME 与本机环境重叠'
    const configuredHome = path.resolve(candidate.homeDir)
    if (home !== (process.platform === 'win32' ? configuredHome.toLowerCase() : configuredHome)) return '账号 HOME 不得经过符号链接'
    if (canonicalPath(effectiveHome(env) || '.') !== home) return '账号环境覆盖了独立 HOME'
    const stores = storePaths(env)
    if (stores.some(dir => dir !== home && !dir.startsWith(home + path.sep))) return '账号凭据目录未隔离'
    // Check the actual file-backed stores as well as their parents. A symlink/hardlinked
    // token is not grounds for running the CLI under someone else's sign-in either.
    const gemini = env.GEMINI_HOME || path.join(home, '.gemini')
    for (const dir of new Set([path.join(gemini, 'antigravity-acp'), env.ANTIGRAVITY_APP_DATA_DIR || path.join(gemini, 'antigravity-cli')])) {
      for (const entry of [dir, path.join(dir, 'antigravity-oauth-token'), path.join(dir, 'acp_token.json')]) {
        try {
          const stat = lstatSync(entry)
          if (stat.isSymbolicLink() || (entry === dir ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
              (process.getuid && stat.uid !== process.getuid()) || !canonicalPath(entry).startsWith(home + path.sep)) return '账号凭据文件未隔离'
        } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return '无法确认账号凭据文件归属' }
      }
    }
    if (profiles.some(p => p !== candidate && (p.homeDir && overlaps(home, canonicalPath(p.homeDir)) || storePaths(buildAccountEnv(p) ?? process.env).some(dir => stores.some(store => overlaps(store, dir)))))) {
      return '多个账号共享凭据目录，无法归属配额'
    }
    // Desktop keyrings are user-wide even when HOME differs. Only accept the CLI's
    // existing file-backed SSH mode, or an explicitly private Linux bus inside this HOME.
    const privateBusPath = /^unix:path=([^,;%]+)$/.exec(env.DBUS_SESSION_BUS_ADDRESS ?? '')?.[1]
    const privateLinuxBus = process.platform === 'linux' && privateBusPath && canonicalPath(privateBusPath).startsWith(home + path.sep)
    if (!env.SSH_CONNECTION?.trim() && !privateLinuxBus) return '无法确认独立凭据环境；请检查该账号的 agy 登录环境'
    return undefined
  }

  if (!profile.homeDir) {
    // An explicitly configured host may use the ambient store only if no other
    // configured account can share it. The profile's ID confers no privileges.
    const allOthersIsolated = profiles.every(other => other === profile || checkIsolated(other) === undefined)
    return allOthersIsolated ? undefined : '多账号查询需要独立的账号 HOME'
  }

  return checkIsolated(profile)
}

/**
 * Phase 3 multi-account pool implementing `AccountProvider`.
 *
 * Features:
 * - Per-account isolated `HOME` / `XDG_*` sandbox & custom environment injection
 * - Optional cross-process credential slot lease (`CredentialSlotLeaseManager`)
 * - Dual-bucket quota tracking (5h rolling + 7d weekly) per model family
 * - Independent per-model-family cooldown & automatic 429/exhaustion failover
 * - Session-sticky account preference to preserve prompt cache hit rates
 */
export class MultiAccountPool extends EventEmitter implements AccountProvider {
  private readonly accounts = new Map<string, InternalAccountState>()
  private profiles: AccountProfileConfig[] = []
  private readonly quotaRestrictions = new Map<string, string | undefined>()
  private readonly sessionSticky = new Map<string, string>()
  private preferredAccountId: string | null = null
  private modelRouting?: ModelAccountRoutingConfig
  private readonly baseCooldownMs: number
  private readonly maxCooldownMs: number
  private readonly now: () => number

  constructor(private readonly opts: MultiAccountPoolOptions) {
    super()
    this.baseCooldownMs = opts.baseCooldownMs ?? 30_000
    this.maxCooldownMs = opts.maxCooldownMs ?? 15 * 60_000
    this.now = opts.now ?? (() => Date.now())
    this.preferredAccountId = opts.preferredAccountId ?? null
    this.modelRouting = compactModelAccountRouting(opts.modelRouting)
    this.syncProfiles(opts.accounts, false)
  }

  /**
   * Hot-reloads the active account list while preserving live leases, quota buckets,
   * cooldowns, and TOS quarantine state for unchanged accounts.
   */
  syncProfiles(nextProfiles: readonly AccountProfileConfig[], notify = true): void {
    // Discard obsolete synthetic profiles supplied by older JS callers as well.
    const cloned = nextProfiles.filter(p => p.source === undefined || p.source === 'host' || p.source === 'managed').map((p) => ({
      ...p,
      ...(p.env ? { env: { ...p.env } } : {}),
    }))
    this.profiles = cloned
    const prevMap = new Map(this.accounts)
    this.accounts.clear()
    this.quotaRestrictions.clear()

    const nextIds = new Set<string>()
    for (const profile of cloned) {
      nextIds.add(profile.id)
      const unavailable = quotaUnavailable(profile, cloned)
      if (!profile.authMethod && !unavailable && profile.homeDir) profile.authMethod = readAccountAuthFromHome(profile.homeDir).authMethod
      this.quotaRestrictions.set(profile.id, profile.authMethod === 'oauth-business' ? BUSINESS_QUOTA_UNAVAILABLE : unavailable)
      const existing = prevMap.get(profile.id)
      if (existing) {
        existing.profile = profile
        this.accounts.set(profile.id, existing)
      } else {
        this.accounts.set(profile.id, {
          profile,
          activeLeases: 0,
          families: new Map(),
          lastError: null,
          lastUsedAt: null,
        })
      }
    }

    if (this.preferredAccountId !== null && !this.isEnabled(this.preferredAccountId)) {
      this.preferredAccountId = null
      this.sessionSticky.clear()
    }
    for (const [sessionKey, accountId] of this.sessionSticky) {
      if (!nextIds.has(accountId)) {
        this.sessionSticky.delete(sessionKey)
      }
    }

    if (notify) {
      this.emit('change')
    }
  }

  private isEnabled(accountId: string): boolean {
    const account = this.accounts.get(accountId)
    return Boolean(account && account.profile.enabled !== false)
  }

  setModelRouting(routing: ModelAccountRoutingConfig | undefined): void {
    if (equalModelAccountRouting(this.modelRouting, routing)) return
    this.modelRouting = compactModelAccountRouting(routing)
    this.emit('change')
  }

  getModelRouting(): ModelAccountRoutingConfig | undefined {
    return this.modelRouting && structuredClone(this.modelRouting)
  }

  isStrictModelRoute(model: string): boolean {
    return resolveModelAccountRoute(this.modelRouting, model)?.rule.fallback === 'strict'
  }

  isAccountEligible(accountId: string, model?: string): boolean {
    const family = model === undefined ? undefined : classifyModelFamily(model)
    return !this.accountBlock(this.accounts.get(accountId), family, this.now())
  }

  shouldSwitchSessionAccount(currentAccountId: string, model: string, exclude?: ReadonlySet<string>): boolean {
    const now = this.now()
    const family = classifyModelFamily(model)
    const healthy = (id: string) => !this.accountBlock(this.accounts.get(id), family, now, exclude)
    if (!healthy(currentAccountId)) return true
    const rule = resolveModelAccountRoute(this.modelRouting, model)?.rule
    if ((!model.trim() && !rule) || rule?.accountId === AUTO_ACCOUNT_ID) return false
    const target = rule?.accountId ?? this.preferredAccountId
    return Boolean(target && target !== currentAccountId && (rule?.fallback === 'strict' || healthy(target)))
  }

  getPreferredAccountId(): string | null {
    return this.preferredAccountId
  }

  setPreferredAccount(accountId: string | null): void {
    const next = accountId !== null && this.isEnabled(accountId) ? accountId : null
    if (next === this.preferredAccountId) return
    this.preferredAccountId = next
    this.sessionSticky.clear()
    this.emit('change')
  }

  getProfile(accountId: string): AccountProfileConfig | undefined {
    const acc = this.accounts.get(accountId)
    return acc ? { ...acc.profile, ...(acc.profile.env ? { env: { ...acc.profile.env } } : {}) } : undefined
  }

  async acquireQuotaLease(accountId: string): Promise<AccountLease & { requiresFileCredentialMode: boolean; directQuotaHome?: string }> {
    const acc = this.accounts.get(accountId)
    if (!acc) throw new Error('未知账号')
    const reason = quotaUnavailable(acc.profile, this.profiles)
    if (reason) throw new Error(reason)
    const slot = await this.opts.slotManager?.acquire(accountId)
    // A process-global slot can be awaited; validate again against the current filesystem after it is granted.
    const changed = this.accounts.get(accountId) !== acc ? '账号已移除' : quotaUnavailable(acc.profile, this.profiles)
    if (changed) { slot?.release(); throw new Error(changed) }
    const env = buildAccountEnv(acc.profile)
    const requiresFileCredentialMode = Boolean(acc.profile.homeDir && env?.SSH_CONNECTION?.trim())
    return { accountId, env, requiresFileCredentialMode,
      ...(requiresFileCredentialMode ? { directQuotaHome: path.resolve(acc.profile.homeDir!) } : {}),
      release: () => slot?.release() }
  }

  getAccountEnv(accountId: string): NodeJS.ProcessEnv | undefined {
    const acc = this.accounts.get(accountId)
    // Undefined means inherit the process environment. It is never a safe
    // representation of a missing/disabled account.
    if (!acc || acc.profile.enabled === false) throw new Error(`账号“${accountId}”${acc ? '已停用' : '不存在'}`)
    return buildAccountEnv(acc.profile)
  }

  markGeoBlocked(accountId: string, untilMs: number, reason?: string): void {
    const acc = this.accounts.get(accountId)
    if (!acc) return
    acc.geoBlockedUntil = Math.max(acc.geoBlockedUntil ?? 0, untilMs)
    if (reason) {
      acc.lastError = sanitizeDiagnosticText(reason, 240) || acc.lastError
    }
    this.opts.log?.(
      `account "${accountId}" entered local geo-fence cooldown (${Math.max(1, Math.ceil((untilMs - this.now()) / 1000))}s)`,
    )
    this.emit('change')
  }

  clearGeoBlock(accountId?: string): void {
    let changed = false
    for (const acc of this.accounts.values()) {
      if (accountId && acc.profile.id !== accountId) continue
      if (acc.geoBlockedUntil !== undefined) {
        acc.geoBlockedUntil = undefined
        changed = true
      }
    }
    if (changed) {
      this.emit('change')
    }
  }

  updateQuota(
    accountId: string,
    family: ModelFamily,
    buckets: { fiveHour?: QuotaBucketState; sevenDay?: QuotaBucketState },
  ): void {
    const acc = this.accounts.get(accountId)
    if (!acc) return
    const state = this.getOrCreateFamily(acc, family)
    if (buckets.fiveHour) state.fiveHour = buckets.fiveHour
    if (buckets.sevenDay) state.sevenDay = buckets.sevenDay
    this.emit('change')
  }

  clearQuotaSamples(accountId?: string): void {
    let changed = false
    for (const acc of this.accounts.values()) {
      if (accountId !== undefined && acc.profile.id !== accountId) continue
      for (const state of acc.families.values()) {
        if (state.fiveHour || state.sevenDay) {
          state.fiveHour = undefined
          state.sevenDay = undefined
          changed = true
        }
      }
    }
    if (changed) this.emit('change')
  }

  async acquire(
    sessionKey: string,
    model: string | undefined,
    excludeAccountIds?: ReadonlySet<string>,
  ): Promise<AccountLease> {
    const routing = this.modelRouting
    const rule = model === undefined ? undefined : resolveModelAccountRoute(routing, model)?.rule
    const targetId = rule ? (rule.accountId === AUTO_ACCOUNT_ID ? null : rule.accountId) : this.preferredAccountId
    // Catalog handshakes have no model; an empty string is still an actual request and uses the 'other' family.
    const family = model === undefined ? undefined : classifyModelFamily(model)
    const scope = family === undefined ? 'catalog discovery' : `model family "${family}"`
    const now = this.now()

    const candidates: InternalAccountState[] = []
    let earliestReset = Number.POSITIVE_INFINITY
    let tosBlockedCount = 0
    let verificationBlockedCount = 0

    const strict = rule?.fallback === 'strict'
    const profiles = strict ? [this.accounts.get(rule.accountId)] : this.accounts.values()
    for (const acc of profiles) {
      const block = this.accountBlock(acc, family, now, excludeAccountIds)
      if (block) {
        if (strict) throw new Error(`模型“${model}”已严格锁定到账号“${rule.accountId}”：${BLOCK_REASON[block.kind]}`)
        if (block.kind === 'tos') tosBlockedCount++
        if (block.kind === 'verification') verificationBlockedCount++
        if (block.until !== undefined) earliestReset = Math.min(earliestReset, block.until)
      } else if (acc) {
        candidates.push(acc)
      }
    }

    if (candidates.length === 0) {
      if (!this.profiles.some(p => p.enabled !== false)) throw new Error(NO_ENABLED_ACCOUNTS)
      if (tosBlockedCount > 0 && !Number.isFinite(earliestReset)) {
        throw new Error(
          `No healthy accounts available for ${scope}: ${tosBlockedCount} account(s) quarantined due to TOS violation`,
        )
      }
      if (verificationBlockedCount > 0 && !Number.isFinite(earliestReset)) {
        throw new Error(
          `No healthy accounts available for ${scope}: ${verificationBlockedCount} account(s) require Google account verification or license eligibility`,
        )
      }
      const waitHint = Number.isFinite(earliestReset)
        ? ` (earliest recovery in ${Math.max(1, Math.ceil((earliestReset - now) / 1000))}s)`
        : ''
      throw new Error(`No healthy accounts available for ${scope}${waitHint}`)
    }

    // Neither an explicit preference nor stickiness can override the health/exclusion filter.
    const stickyId = this.sessionSticky.get(sessionKey)
    let chosen = candidates.find(c => c.profile.id === targetId)
      ?? candidates.find(c => c.profile.id === stickyId)

    if (!chosen) {
      candidates.sort((a, b) => {
        if (family !== undefined) {
          const qa = this.effectiveRemainingQuota(a, family, now)
          const qb = this.effectiveRemainingQuota(b, family, now)
          if (Math.abs(qb - qa) > 0.05) return qb - qa
        }
        if (a.activeLeases !== b.activeLeases) return a.activeLeases - b.activeLeases
        return (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0)
      })
      chosen = candidates[0]!
    }

    const slotHandle = this.opts.slotManager ? await this.opts.slotManager.acquire(chosen.profile.id) : null
    // Slot acquisition may wait on another process. Do not launch a stale binding if the
    // route was replaced or the account was disabled, removed or quarantined meanwhile.
    if (slotHandle && (this.modelRouting !== routing || this.accounts.get(chosen.profile.id) !== chosen ||
      this.accountBlock(chosen, family, this.now(), excludeAccountIds))) {
      await slotHandle.release()
      return this.acquire(sessionKey, model, excludeAccountIds)
    }
    chosen.activeLeases += 1
    chosen.lastUsedAt = now
    this.sessionSticky.set(sessionKey, chosen.profile.id)
    this.emit('change')

    let released = false
    const accountId = chosen.profile.id
    return {
      accountId,
      env: buildAccountEnv(chosen.profile),
      release: () => {
        if (released) return
        released = true
        chosen!.activeLeases = Math.max(0, chosen!.activeLeases - 1)
        slotHandle?.release()
        this.emit('change')
      },
    }
  }

  markAuthVerified(accountId: string): void {
    const acc = this.accounts.get(accountId)
    if (!acc) return
    const clearedVerification = acc.verificationBlockedAt !== undefined
    if (clearedVerification) {
      acc.verificationBlockedAt = undefined
      acc.verificationKind = undefined
      acc.verificationReason = undefined
      acc.lastError = null
    }
    this.opts.onAuthObserved?.(accountId, 'verified')
    if (clearedVerification) {
      this.emit('change')
    }
  }

  reportSuccess(accountId: string, model: string): void {
    const acc = this.accounts.get(accountId)
    if (!acc) return
    const family = classifyModelFamily(model)
    const state = this.getOrCreateFamily(acc, family)
    state.consecutiveFailures = 0
    state.cooldownUntil = undefined
    acc.verificationBlockedAt = undefined
    acc.verificationKind = undefined
    acc.verificationReason = undefined
    acc.lastError = null
    this.opts.onAuthObserved?.(accountId, 'verified')
    this.emit('change')
  }

  reportFailure(accountId: string, model: string, error: unknown, options?: AccountFailureOptions): void {
    const acc = this.accounts.get(accountId)
    if (!acc) return
    const family = classifyModelFamily(model)
    const state = this.getOrCreateFamily(acc, family)
    const message = error instanceof Error ? error.message : String(error)
    const safeMessage = sanitizeDiagnosticText(message, 240)
    acc.lastError = safeMessage || 'Request failed'
    state.consecutiveFailures += 1

    const category = classifyAccountError(error)
    if (category === 'tos') {
      acc.tosBlockedAt = this.now()
      acc.tosBlockedReason = safeMessage || 'TOS_VIOLATION'
      this.opts.log?.(
        `account "${accountId}" quarantined due to TOS/account-restriction violation (failover halted): ${acc.tosBlockedReason}`,
      )
    } else if (category === 'verification') {
      const kind = classifyAccountVerificationError(error) ?? 'verify_account'
      acc.verificationBlockedAt = this.now()
      acc.verificationKind = kind
      acc.verificationReason = formatAccountVerificationReason(kind)
      acc.lastError = acc.verificationReason
      this.opts.log?.(
        `account "${accountId}" paused from automatic rotation (Google account verification/eligibility required: ${kind})`,
      )
    } else if (category === 'quota') {
      const now = this.now()
      const maxExplicitCooldownMs = 24 * 60 * 60_000
      const explicitReset =
        typeof options?.resetAt === 'number' &&
        Number.isFinite(options.resetAt) &&
        options.resetAt > now
          ? Math.min(options.resetAt, now + maxExplicitCooldownMs)
          : undefined
      const backoff = Math.min(
        this.maxCooldownMs,
        this.baseCooldownMs * 2 ** Math.min(state.consecutiveFailures - 1, 6),
      )
      state.cooldownUntil = explicitReset ?? now + backoff
      const waitSec = Math.max(1, Math.round((state.cooldownUntil - now) / 1000))
      this.opts.log?.(
        `account "${accountId}" entered ${waitSec}s cooldown for family "${family}"${explicitReset ? ' (upstream resetAt)' : ''}: ${safeMessage}`,
      )
    } else if (category === 'geo') {
      acc.geoBlockedUntil = Math.max(acc.geoBlockedUntil ?? 0, this.now() + 60_000)
    } else if (isAuthFailureError(error)) {
      this.opts.onAuthObserved?.(accountId, 'failed')
    }
    this.emit('change')
  }

  clearCooldown(accountId?: string): void {
    for (const acc of this.accounts.values()) {
      if (accountId && acc.profile.id !== accountId) continue
      acc.lastError = null
      acc.geoBlockedUntil = undefined
      acc.tosBlockedAt = undefined
      acc.tosBlockedReason = undefined
      acc.verificationBlockedAt = undefined
      acc.verificationKind = undefined
      acc.verificationReason = undefined
      for (const state of acc.families.values()) {
        state.cooldownUntil = undefined
        state.consecutiveFailures = 0
      }
    }
    this.emit('change')
  }

  getAccountStates(): ReadonlyArray<Pick<AccountHealthSnapshot, 'id' | 'enabled'>> {
    return this.profiles.map(p => ({ id: p.id, enabled: p.enabled !== false }))
  }

  getHealthSnapshots(): AccountHealthSnapshot[] {
    const list: AccountHealthSnapshot[] = []
    const enabled = this.profiles.filter(p => p.enabled !== false)
    const effectiveActiveId = this.preferredAccountId ?? (enabled.length === 1 ? enabled[0]!.id : null)
    for (const acc of this.accounts.values()) {
      const families: Partial<Record<ModelFamily, FamilyQuotaState>> = {}
      for (const [fam, st] of acc.families) {
        families[fam] = {
          ...(st.fiveHour ? { fiveHour: { ...st.fiveHour } } : {}),
          ...(st.sevenDay ? { sevenDay: { ...st.sevenDay } } : {}),
          ...(st.cooldownUntil !== undefined ? { cooldownUntil: st.cooldownUntil } : {}),
          consecutiveFailures: st.consecutiveFailures,
        }
      }
      const source = acc.profile.source ?? 'host'
      const rawProxy =
        acc.profile.proxyUrl ||
        acc.profile.env?.HTTPS_PROXY ||
        acc.profile.env?.HTTP_PROXY ||
        acc.profile.env?.ALL_PROXY ||
        acc.profile.env?.https_proxy ||
        acc.profile.env?.http_proxy ||
        acc.profile.env?.all_proxy
      const proxyDisplay = maskProxyUrlForDisplay(rawProxy)
      const authStatus = this.opts.inspectAuthStatus?.(acc.profile)
      list.push({
        id: acc.profile.id,
        label: acc.profile.label ?? acc.profile.id,
        ...(acc.profile.email ? { email: acc.profile.email } : {}),
        authMethod:acc.profile.authMethod, authVerification:acc.profile.authVerification,
        gcpProjectId:acc.profile.gcpProjectId, gcpLocation:acc.profile.gcpLocation, userTier:acc.profile.userTier, tierDisplayName:acc.profile.tierDisplayName,
        isPreferred: this.preferredAccountId === acc.profile.id,
        isEffectiveActive: effectiveActiveId === acc.profile.id,
        enabled: acc.profile.enabled !== false,
        source,
        ...(authStatus ? { authStatus } : {}),
        ...(proxyDisplay ? { proxyDisplay } : {}),
        ...(rawProxy?.trim() ? { hasProxy: true } : {}),
        editable: source === 'managed',
        canInteractiveLogin: source === 'managed' || Boolean(acc.profile.homeDir),
        quotaRefreshUnavailable: this.quotaRestrictions.get(acc.profile.id),
        ...(acc.tosBlockedAt !== undefined
          ? {
              tosBlocked: true,
              tosBlockedAt: acc.tosBlockedAt,
              ...(acc.tosBlockedReason ? { tosBlockedReason: acc.tosBlockedReason } : {}),
            }
          : {}),
        ...(acc.verificationBlockedAt !== undefined
          ? {
              verificationRequired: true,
              verificationKind: acc.verificationKind ?? 'verify_account',
              verificationBlockedAt: acc.verificationBlockedAt,
              ...(acc.verificationReason ? { verificationReason: acc.verificationReason } : {}),
            }
          : {}),
        hasSandboxHome: Boolean(acc.profile.homeDir),
        activeLeases: acc.activeLeases,
        families,
        lastError: acc.lastError,
        lastUsedAt: acc.lastUsedAt,
      })
    }
    return list
  }

  dispose(): void {
    this.sessionSticky.clear()
    this.removeAllListeners()
  }

  private getOrCreateFamily(acc: InternalAccountState, family: ModelFamily): FamilyQuotaState {
    let st = acc.families.get(family)
    if (!st) {
      st = { consecutiveFailures: 0 }
      acc.families.set(family, st)
    }
    return st
  }

  /** Shared eligibility gate. Model-independent discovery ignores family-specific cooldown and quota. */
  private accountBlock(acc: InternalAccountState | undefined, family: ModelFamily | undefined, now: number, exclude?: ReadonlySet<string>): AccountBlock | null {
    if (!acc) return { kind: 'missing' }
    if (acc.profile.enabled === false) return { kind: 'disabled' }
    if (exclude?.has(acc.profile.id)) return { kind: 'excluded' }
    if (acc.tosBlockedAt !== undefined) return { kind: 'tos' }
    if (acc.verificationBlockedAt !== undefined) return { kind: 'verification' }
    const blocks: number[] = []
    let kind: AccountBlock['kind'] = 'quota'
    if (acc.geoBlockedUntil !== undefined) {
      if (acc.geoBlockedUntil > now) {
        kind = 'geo'
        blocks.push(acc.geoBlockedUntil)
      } else {
        acc.geoBlockedUntil = undefined
      }
    }

    const st = family === undefined ? undefined : acc.families.get(family)
    if (st) {
      if (st.cooldownUntil !== undefined && st.cooldownUntil > now) {
        kind = 'cooldown'
        blocks.push(st.cooldownUntil)
      }
      if (st.fiveHour && st.fiveHour.remainingFraction <= 0) {
        if (!st.fiveHour.resetAt || st.fiveHour.resetAt > now) {
          blocks.push(st.fiveHour.resetAt ?? now + this.baseCooldownMs)
        }
      }
      if (st.sevenDay && st.sevenDay.remainingFraction <= 0) {
        if (!st.sevenDay.resetAt || st.sevenDay.resetAt > now) {
          blocks.push(st.sevenDay.resetAt ?? now + this.maxCooldownMs)
        }
      }
    }

    return blocks.length > 0 ? { kind, until: Math.max(...blocks) } : null
  }

  private effectiveRemainingQuota(acc: InternalAccountState, family: ModelFamily, now: number): number {
    const st = acc.families.get(family)
    if (!st) return 1
    const five =
      st.fiveHour && (!st.fiveHour.resetAt || st.fiveHour.resetAt > now)
        ? st.fiveHour.remainingFraction
        : 1
    const seven =
      st.sevenDay && (!st.sevenDay.resetAt || st.sevenDay.resetAt > now)
        ? st.sevenDay.remainingFraction
        : 1
    return Math.min(five, seven)
  }
}
