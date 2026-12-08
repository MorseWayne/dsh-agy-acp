import {
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  type ToolCallId,
  type ToolSchema,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { AcpProcessExitError, AcpRpcError, AcpTimeoutError, type AcpClient } from '../acp/client.ts'
import type { AcpToolCallUpdate, PromptContentBlock } from '../acp/protocol.ts'
import {
  createTurnOutcomeWatcher,
  evaluateInlineWarningFallback,
  extractResetAtMs,
  isCorruptedThoughtSignatureRpc,
  isInvalidThinkingSignatureError,
} from '../acp/turn-outcome.ts'
import { mapContextUsage } from '../acp/usage.ts'
import { callUsageToTokenUsage, TranscriptUsageTailer } from '../acp/transcript-usage.ts'
import { stepToolSchemas, type McpToolView } from '../common/mcp-step.ts'
import { defaultEffort, effortLabel } from '../common/effort.ts'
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
  buildActiveReplacementGuidance,
  buildLazyToolCatalogGuidance,
  resolveEffectiveMcpToolPolicy,
  resolveToolExposure,
} from '../common/mcp-tool-policy.ts'
import {
  MIRROR_TOOL_NAME,
  PROVIDER_ID,
  WRAPPER_TOOL_NAME,
  type AcpModelOption,
  type PluginConfig,
} from '../common/types.ts'
import { isQuotaOrRateLimitError, isTosViolationError } from '../runtime/account-pool.ts'
import { policyKey, SessionPolicyChangedError } from '../runtime/permission-manager.ts'
import { EgressBlockedError } from '../runtime/egress-guard.ts'
import { formatCatalogProbeError, UnsupportedModelError, type AcpSessionPool, type ManagedAcpSession } from '../runtime/session-pool.ts'
import { continuationSource, detectContinuation, endsWithAcpReceipt, type ContinuationMessage } from './continuation.ts'
import { prepareMcpReceipt, receiptImageBudget } from './tool-receipt.ts'
import { createPreEditLocator, compactDisplayInput, largeEditPresentation } from './mirror-tool.ts'
import {
  buildAuxiliaryPromptBlocks,
  buildMidTurnPromptBlock,
  buildPromptBlocksWithAttachments,
  type ReadPromptImage,
  type ReadPromptFile,
  buildSystemPromptBlock,
  latestCompactionId,
  prepareAuxiliarySystemPrompt,
  prepareSystemPrompt,
  type PromptMessage,
} from './prompt-builder.ts'
import {
  AcpRunRecording,
  encodeMirrorCallId,
  normalizeLocations,
  type AcpRunStore,
  type DelegatedMcpResult,
  type MergedToolCall,
  type PendingMcpCall,
} from './run-store.ts'

export interface AcpAdapterDeps {
  getConfig: () => PluginConfig
  pool: AcpSessionPool
  runs: AcpRunStore
  scopeMcpTools?: (key: string, declared: readonly ToolSchema[], codeMode: boolean) => McpToolView
  readImage?: ReadPromptImage
  readFileStream?: ReadPromptFile
  log?: (msg: string) => void
}

export function resolveAutoReviewRedirectOptions(
  options: GenerateOptions<string>,
  cfg: Pick<PluginConfig, 'enabled' | 'autoReviewProvider' | 'autoReviewModel' | 'autoReviewEffort'>,
): GenerateOptions<string> | null {
  const purpose: string | undefined = options.purpose
  if (!cfg.enabled || options.provider !== PROVIDER_ID || purpose !== 'auto-review') {
    return null
  }
  const reviewProvider = cfg.autoReviewProvider.trim()
  const reviewModel = cfg.autoReviewModel.trim()
  if (!reviewProvider || reviewProvider === PROVIDER_ID || !reviewModel) {
    return null
  }
  const reviewEffort = cfg.autoReviewEffort.trim()
  return {
    ...options,
    provider: reviewProvider,
    model: reviewModel,
    ...(reviewEffort ? { reasoningEffort: ReasoningEffortId(reviewEffort) } : {}),
  }
}

// A PTC root exposes only run_code. The host attributes the step's generated
// ToolArgsMap to tools:sdk in the leading system message.
function ptcBindingNames(messages: GenerateOptions['messages']): ReadonlySet<string> {
  const head = messages[0]
  if (head?.role !== 'system' || head.source?.kind !== 'system-prompt') return new Set()
  const sdk = head.source.sections?.find(section => section.name === 'tools:sdk')
  if (sdk?.state !== 'active') return new Set()
  const block = head.content[sdk.contentIndex]
  if (block?.type !== 'text') return new Set()
  const members = /^interface ToolArgsMap \{\n([\s\S]*?)^\}$/mu.exec(block.text)?.[1] ?? ''
  // Reverse MCP accepts ASCII tool identifiers. Match top-level members only.
  return new Set(Array.from(members.matchAll(/^ {2}(?:([a-zA-Z_][\w]*)|"([a-zA-Z0-9_.:-]+)")\??: /gmu),
    match => match[1] ?? match[2]!))
}

function acpError(message: string, code: string): LlmError {
  return LlmError.fromFailure({ message, code })
}

export class AcpAdapter extends LlmAdapter {
  private readonly recordingSessions = new WeakMap<AcpRunRecording, PromptSession>()

  constructor(private readonly deps: AcpAdapterDeps) {
    super()
  }

  private inputModalities(): ('text' | 'image')[] {
    return this.deps.readImage && this.deps.pool.supportsImageInput() ? ['text', 'image'] : ['text']
  }

  override providerInfo(_provider: string): LlmProviderInfo {
    return { id: PROVIDER_ID, name: 'Antigravity (ACP)' }
  }

  override async listModels(_provider: string): Promise<LlmModelInfo[]> {
    const models = await this.deps.pool.readModelMenu()
    return models.filter(m => !m.variantOf).map((m) => ({
      provider: PROVIDER_ID, id: m.value, name: m.name, inputModalities: this.inputModalities(),
    }))
  }

  override async resolveModel(_provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    signal?.throwIfAborted()
    this.deps.pool.assertModelAccountAvailable(model)
    if (this.deps.pool.isStrictModelRoute(model)) {
      const selected = await this.deps.pool.resolveCallModelCapabilities(model, signal).catch((err: unknown) => {
        signal?.throwIfAborted()
        if (err instanceof LlmError) throw err
        throw new LlmError(formatCatalogProbeError(err), 'DISCOVERY_FAILED', { cause: err })
      })
      signal?.throwIfAborted()
      const caps = selected?.capabilities
      return this.modelInfo(model, caps?.model, caps?.image && this.deps.readImage ? ['text', 'image'] : ['text'],
        caps?.contextWindow ?? this.deps.pool.defaultContextWindowFor(model))
    }
    const models = await this.deps.pool.refreshModels(undefined, signal, 'request').catch((err: unknown) => {
      signal?.throwIfAborted()
      if (err instanceof LlmError) throw err
      throw new LlmError(formatCatalogProbeError(err), 'DISCOVERY_FAILED', { cause: err })
    })
    signal?.throwIfAborted()
    this.deps.pool.assertModelAccountAvailable(model)
    const matched = models.find((m) => m.value === model)
    return this.modelInfo(model, matched, this.inputModalities(), this.deps.pool.contextWindowFor(model))
  }

  private modelInfo(
    model: string, matched: AcpModelOption | undefined, inputModalities: ('text' | 'image')[], contextWindow?: number,
  ): LlmResolvedModelInfo {
    const effort = defaultEffort(matched, this.deps.getConfig().defaultEffort)
    return {
      provider: PROVIDER_ID,
      id: model,
      name: matched?.name ?? model,
      inputModalities,
      ...(contextWindow ? { context: { contextWindow } } : {}),
      ...(matched && effort
        ? {
            reasoning: {
              defaultEffort: ReasoningEffortId(effort),
              efforts: matched.efforts.map((e) => ({
                id: ReasoningEffortId(e),
                name: effortLabel(e),
              })),
            },
          }
        : {}),
    }
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<{
    model: LlmResolvedModelInfo
    stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk>
  }> {
    const selected = await this.deps.pool.resolveCallModelCapabilities(model, signal).catch((err: unknown) => {
      signal?.throwIfAborted()
      if (err instanceof LlmError) throw err
      throw new LlmError(formatCatalogProbeError(err), 'DISCOVERY_FAILED', { cause: err })
    })
    signal?.throwIfAborted()
    const caps = selected?.capabilities
    let modelInfo: LlmResolvedModelInfo
    if (selected) {
      modelInfo = this.modelInfo(model, caps?.model, caps?.image && this.deps.readImage ? ['text', 'image'] : ['text'],
        caps?.contextWindow ?? this.deps.pool.defaultContextWindowFor(model))
    } else {
      // With automatic account selection this is only a discovery preflight.
      // Never use another account's observed context window to plan this call.
      const { context: _unscopedContext, ...discovery } = await this.resolveModel(provider, model, signal)
      const defaultWindow = this.deps.pool.defaultContextWindowFor(model)
      modelInfo = defaultWindow === undefined ? discovery : { ...discovery, context: { contextWindow: defaultWindow } }
    }
    return {
      model: modelInfo,
      stream: (options) => this.stream({ ...options, signal: options.signal ?? signal }, true),
    }
  }

  override async *stream(options: GenerateOptions<string>, verifySelection = false): AsyncIterable<StreamChunk> {
    const cfg = this.deps.getConfig()
    if (!cfg.enabled) {
      throw acpError('dsh-agy-acp is disabled by config', 'PROVIDER_DISABLED')
    }

    if (options.purpose) {
      yield* this.streamAuxiliary(options, verifySelection)
      return
    }

    const sessionKey = options.sessionId
    if (!sessionKey) {
      throw new Error('Antigravity requires an identified DSH conversation turn; auxiliary calls cannot execute native tools')
    }

    const cwd = this.deps.pool.policy(sessionKey).workspaceRoot
    const requestedModel = options.model || cfg.defaultModel || ''
    this.deps.pool.assertModelAccountAvailable(requestedModel)
    const hasMirrorTool = Boolean(options.tools?.some((t) => t.name === MIRROR_TOOL_NAME))
    const runCodeTool = options.tools?.find((t) => t.name === WRAPPER_TOOL_NAME)
    const isCodeMode = Boolean(runCodeTool) && !hasMirrorTool
    const bindings = isCodeMode ? ptcBindingNames(options.messages) : undefined
    const canMirrorNativeTools = hasMirrorTool || bindings?.has(MIRROR_TOOL_NAME) === true
    const canDelegateMcpTools = Boolean(options.tools?.length)
    const declared = stepToolSchemas(options.tools ?? [], bindings)
    const listMcpTools = this.deps.scopeMcpTools?.(sessionKey, declared, isCodeMode) ?? (() => declared)
    const driveMode: DriveRecordingMode = {
      listMcpTools,
      canMirrorNativeTools,
      canDelegateMcpTools,
      isCodeMode,
    }

    // Only a result for the host step this recording actually emitted can resume it.
    const continuationMessages = options.messages as readonly ContinuationMessage[]
    const rec = this.deps.runs.getContinuationForOwner(sessionKey)
    const continuation = detectContinuation(continuationMessages, rec, rec ? this.deps.runs.hasHostTurn(rec) : false)
    if (!continuation && endsWithAcpReceipt(continuationMessages)) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: {
        code: 'ACP_STALE_RECEIPT', message: '此工具回执对应的 ACP 步骤已结束，未重新执行。'
      } } }
      return
    }
    let messages = options.messages as readonly PromptMessage[]
    let recoveryPolicy: string | undefined
    if (rec && continuation) {
      rec.listMcpTools = listMcpTools
      rec.delegatesMcp = canDelegateMcpTools && Boolean(this.recordingSessions.get(rec)?.session.hasMcpServers)
      const lastItemIndex = Math.max(...continuation.toolResults.map(entry => entry.itemIndex))
      const callId = encodeMirrorCallId(rec.id, lastItemIndex)
      const callIndex = options.messages.findLastIndex(m => m.role === 'assistant' &&
        m.content.some(b => b.type === 'tool-call' && b.id === callId))
      if (callIndex >= 0 && !continuation.midTurnMessages.length && !options.signal?.aborted && !cfg.mcpBridge) {
        recoveryPolicy = rec.claimApprovalRecovery(lastItemIndex)
      }
      if (recoveryPolicy && policyKey(this.deps.pool.policy(sessionKey)) === recoveryPolicy) {
        // Keep the original user input (including images). The interrupted tool never produced a result.
        rec.releaseRecording()
        messages = messages.slice(0, callIndex)
        this.deps.log?.(`recreating ACP session "${sessionKey}" after interrupted approval (retry 1/1)`)
      } else {
        const onContAbort = () => rec.requestCancel()
        options.signal?.addEventListener('abort', onContAbort, { once: true })
        try {
          if (options.signal?.aborted) onContAbort()
          else this.deliverToolResults(rec, continuation)
          yield* this.driveRecording(rec, rec.cursor, driveMode, options.signal)
        } finally {
          options.signal?.removeEventListener('abort', onContAbort)
        }
        return
      }
    } else if (rec) {
      this.logContinuation(rec, continuationSource(continuationMessages.at(-1)), 'fresh', 'none')
    }

    // 2. Fresh turn over persistent ACP session (with automatic 429/geo failover + 1x pre-output crash recovery).
    const compactionId = latestCompactionId(messages)
    const triedAccounts = new Set<string>()
    let crashRetried = recoveryPolicy !== undefined
    let nextBlockIndex = 0
    let lastEgressBlockedError: EgressBlockedError | null = null
    let lastVerificationError: AccountVerificationError | null = null
    const maxAccounts = this.deps.pool.enabledAccountCount()
    const maxIterations = maxAccounts + 2
    const retryUnsupported = (err: UnsupportedModelError) => {
      if (options.signal?.aborted || triedAccounts.has(err.accountId)) return false
      triedAccounts.add(err.accountId)
      if (triedAccounts.size >= maxAccounts || this.deps.pool.isStrictModelRoute?.(err.model)) return false
      this.deps.log?.(`account "${err.accountId}" could not select model "${err.model}", failing over (${triedAccounts.size}/${maxAccounts} tried)`)
      return true
    }

    for (let iter = 0; iter < maxIterations; iter++) {
      options.signal?.throwIfAborted()
      let client: Awaited<ReturnType<AcpSessionPool['getOrCreateSession']>>['client']
      let session: ManagedAcpSession
      let created: boolean
      try {
        ;({ client, session, created } = await this.deps.pool.getOrCreateSession(
          sessionKey,
          cwd,
          requestedModel,
          triedAccounts.size > 0 ? triedAccounts : undefined,
          undefined,
          {
            forceNew: Boolean(recoveryPolicy),
            checkReplacementModel: true,
            effort: options.reasoningEffort,
            listMcpTools,
            compactionId,
          },
        ))
      } catch (err) {
        if (err instanceof UnsupportedModelError && retryUnsupported(err)) continue
        if (err instanceof EgressBlockedError && !options.signal?.aborted) {
          lastEgressBlockedError = err
          const alreadyTried = triedAccounts.has(err.accountId)
          triedAccounts.add(err.accountId)
          if (!alreadyTried && triedAccounts.size < maxAccounts && !this.deps.pool.isStrictModelRoute?.(requestedModel)) {
            this.deps.log?.(
              `account "${err.accountId}" blocked by local egress geo-fence, failing over (${triedAccounts.size}/${maxAccounts} tried)`,
            )
            continue
          }
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: { code: 'ACP_ERROR', message: err.message },
            },
          }
          return
        }
        if (err instanceof AccountVerificationError && !options.signal?.aborted) {
          lastVerificationError = err
          const alreadyTried = triedAccounts.has(err.accountId)
          triedAccounts.add(err.accountId)
          if (!alreadyTried && triedAccounts.size < maxAccounts && !this.deps.pool.isStrictModelRoute?.(requestedModel)) {
            this.deps.log?.(
              `account "${err.accountId}" requires Google verification (${err.verificationKind}), failing over (${triedAccounts.size}/${maxAccounts} tried)`,
            )
            continue
          }
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                code: err.code,
                message: `[需验证账号] 账号“${err.accountId}”：${err.message}。已暂停该账号自动轮换；请在浏览器完成验证后点击「刷新配额」或「重新登录」。`,
              },
            },
          }
          return
        }
        if (lastVerificationError && err instanceof Error && /No healthy accounts available/i.test(err.message)) {
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                code: lastVerificationError.code,
                message: `[需验证账号] 账号“${lastVerificationError.accountId}”：${lastVerificationError.message}。已暂停该账号自动轮换；请在浏览器完成验证后点击「刷新配额」或「重新登录」。`,
              },
            },
          }
          return
        }
        if (lastEgressBlockedError && err instanceof Error && /No healthy accounts available/i.test(err.message)) {
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: { code: 'ACP_ERROR', message: lastEgressBlockedError.message },
            },
          }
          return
        }
        throw err
      }

      const targetModel = requestedModel || session.currentModel
      const policy = this.deps.pool.policy(sessionKey)
      if (recoveryPolicy && (!created || session.hasMcpServers || recoveryPolicy !== policyKey(policy))) {
        throw new Error('恢复时会话或权限已变更，请重新发起请求。')
      }
      const nativeAuto = session.configOptions.find(o => o.id === 'mode')?.options?.some(o => 'value' in o ? o.value === 'auto' : o.options.some(v => v.value === 'auto'))
      const targetMode = policy.preset === 'auto' && policy.mode === 'danger-full-access' && nativeAuto ? 'auto' : 'default'

      try {
        await this.deps.pool.syncSessionOptions(client, session, {
          model: targetModel,
          effort: options.reasoningEffort,
          configuredEffort: cfg.defaultEffort,
          mode: targetMode,
          verifySelection: verifySelection || Boolean(requestedModel || options.reasoningEffort),
        })
      } catch (err) {
        if (err instanceof AcpProcessExitError) {
          if (this.deps.pool.owns(session)) this.deps.pool.invalidate(sessionKey)
          if (!crashRetried && !options.signal?.aborted) {
            crashRetried = true
            this.deps.log?.(`agy acp exited during option sync for "${sessionKey}", recreating session (retry 1/1)`)
            continue
          }
        }
        if (err instanceof UnsupportedModelError) {
          if (created && this.deps.pool.owns(session)) await this.deps.pool.closeSession(sessionKey)
          if (retryUnsupported(err)) continue
        }
        throw err
      }

      session.routingModel = targetModel
      this.deps.pool.notifyStatusChange()
      const baseBlocks = await buildPromptBlocksWithAttachments(messages, created, undefined, session.promptCapabilities, this.deps.readImage, options.signal, this.deps.readFileStream)
      let replacementGuidance: string[] | undefined
      let lazyToolCatalog: string | null = null
      if (session.hasMcpServers) {
        const effectivePolicy = resolveEffectiveMcpToolPolicy(cfg.mcpToolPolicy, cfg.mcpExposeOverlappingTools)
        const sessionHostTools = listMcpTools()
        const scopedAvailableNames = new Set(sessionHostTools.map(t => t.name))
        replacementGuidance = buildActiveReplacementGuidance(effectivePolicy, scopedAvailableNames)
        const lazyTools = sessionHostTools.filter(
          (t) =>
            t.name !== MIRROR_TOOL_NAME &&
            t.name !== WRAPPER_TOOL_NAME &&
            resolveToolExposure(t.name, effectivePolicy).mode === 'lazy',
        )
        lazyToolCatalog = buildLazyToolCatalogGuidance(lazyTools)
      }
      const preparedSystem = prepareSystemPrompt(options.system, messages, {
        ...(replacementGuidance !== undefined ? { replacementGuidance } : {}),
        lazyToolCatalog,
      })
      let pendingSystemHash: string | null = null
      let promptBlocks = baseBlocks
      if (preparedSystem) {
        if (created || session.appliedSystemHash === null) {
          promptBlocks = [buildSystemPromptBlock(preparedSystem.append, false), ...baseBlocks]
          pendingSystemHash = preparedSystem.hash
        } else if (session.appliedSystemHash !== preparedSystem.hash) {
          promptBlocks = [buildSystemPromptBlock(preparedSystem.append, true), ...baseBlocks]
          pendingSystemHash = preparedSystem.hash
        }
      }

      if (session.currentMode !== targetMode) throw new Error(`Antigravity did not accept permission mode ${targetMode}`)
      const launch = { client, session, policy, targetModel, targetMode }
      const { rec, turn } = this.startRecording(launch, promptBlocks, driveMode, options.signal, pendingSystemHash,
        !crashRetried && !cfg.mcpBridge)

      // Peek first item before yielding so quota/429/geo failover and pre-output crash recovery stay seamless.
      // Never fail over on TOS_VIOLATION to avoid cascading bans across backup accounts.
      const firstItem = await rec.waitFor(0, options.signal)
      if (firstItem?.kind === 'error' && !firstItem.noAccountFailover && !(firstItem.error instanceof AcpProcessExitError) && !turn.permissions.requests && !options.signal?.aborted) {
        const isTosErr =
          isTosViolationError(firstItem.error) ||
          (firstItem.error instanceof LlmError && firstItem.error.code === 'ACP_TOS_VIOLATION')
        const isGeoErr =
          isGeoUnsupportedError(firstItem.error) ||
          (firstItem.error instanceof LlmError && firstItem.error.code === 'ACP_GEO_UNSUPPORTED')
        const isVerErr = isAccountVerificationError(firstItem.error)
        if (!isTosErr && !this.deps.pool.isStrictModelRoute?.(targetModel) && (isQuotaOrRateLimitError(firstItem.error) || isGeoErr || isVerErr)) {
          triedAccounts.add(session.accountId)
          if (triedAccounts.size < maxAccounts) {
            this.deps.log?.(
              `account "${session.accountId}" hit ${isGeoErr ? 'geo-restriction' : isVerErr ? 'account-verification' : 'quota/rate-limit'} on "${targetModel}", failing over (${triedAccounts.size}/${maxAccounts} tried)`,
            )
            rec.releaseRecording()
            await this.deps.pool.closeSession(sessionKey)
            continue
          }
        }
      }

      const resumeAt = yield* this.driveRecording(rec, 0, driveMode, options.signal, nextBlockIndex, () =>
        !crashRetried && !options.signal?.aborted && !turn.permissions.requests &&
        !session.hasMcpServers && targetMode !== 'auto' && this.deps.runs.isLatestForOwner(rec) &&
        rec.items.every(item => item.kind === 'error' || (item.kind === 'update' &&
          ['agent_thought_chunk', 'usage_update', 'session_info_update', 'available_commands_update',
            'config_option_update'].includes(item.update.sessionUpdate))))
      if (resumeAt !== undefined && !options.signal?.aborted) {
        crashRetried = true
        recoveryPolicy = policyKey(policy)
        nextBlockIndex = resumeAt
        this.deps.log?.(`ACP exited before an answer or tool call for "${sessionKey}"; recreating session (retry 1/1)`)
        continue
      }
      return
    }
    throw new Error(`ACP exhausted account attempts for model ${requestedModel}`)
  }

  private startRecording(
    launch: PromptSession,
    promptBlocks: PromptContentBlock[],
    mode: DriveRecordingMode,
    signal?: AbortSignal,
    pendingSystemHash?: string | null,
    canRecoverApproval = false,
  ) {
      const { client, session, policy, targetModel, targetMode } = launch
      const sessionKey = session.dshSessionKey
      const usageMeta = { accountId: session.accountId, model: session.routingModel || targetModel }
      const cfg = this.deps.getConfig()
      const turn = this.deps.pool.beginPrompt(session, signal)
      const outcomeWatcher = createTurnOutcomeWatcher(
        session.acpSessionId,
        this.deps.pool.accountEnvFor(session),
      )
      const rec = this.deps.runs.create(sessionKey, createPreEditLocator(policy.workspaceRoot, !mode.isCodeMode))
      this.recordingSessions.set(rec, launch)
      rec.listMcpTools = mode.listMcpTools
      rec.delegatesMcp = mode.canDelegateMcpTools && Boolean(session.hasMcpServers)
      // Retain the last known occupancy for terminal fallback if no fresh usage_update arrives.
      if (typeof session.contextUsed === 'number') rec.contextUsed = session.contextUsed
      // Exact per-call usage (cache hits included) comes from agy's transcript; ACP only reports a run total.
      rec.attachUsageSource(new TranscriptUsageTailer(this.deps.pool.transcriptPaths(session)))
      rec.setCancelHandler(() => {
        turn.cancel()
        client.sessionCancel(session.acpSessionId)
      })

      const unsubscribe = client.onSessionUpdate(session.acpSessionId, (update) => {
        // A finished model call is on disk by the time its tool call / occupancy is announced.
        if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update' || update.sessionUpdate === 'usage_update') {
          rec.flushUsage()
        }
        rec.pushUpdate(update)
        if (update.sessionUpdate === 'usage_update' && typeof update.used === 'number') {
          this.deps.pool.recordContextUsage(session, targetModel, update.used, typeof update.size === 'number' ? update.size : 0)
        }
      })

      const onAbort = (): void => {
        rec.requestCancel()
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      let cleanedUp = false
      const cleanupTurn = (): void => {
        if (cleanedUp) return
        cleanedUp = true
        turn.finish()
        unsubscribe()
        rec.setCancelHandler(null)
        signal?.removeEventListener('abort', onAbort)
      }

      // Use the live policy: a user may disable protection while a prompt is in flight.
      const finishGeoFailure = (upstream: Error, noFailover = false): void => {
        const snap = this.deps.pool.recordGeoRejection(session.accountId)
        const error = acpError(snap
          ? `[地域限制熔断] Google API 拒绝了当前网络出口地域${snap.country ? `（${snap.country}）` : ''}。已断开当前连接并在本地暂停使用该账号出口 60 秒；切换出口后可点击「检测出口」。`
          : sanitizeDiagnosticText(upstream.message, 300), 'ACP_GEO_UNSUPPORTED')
        if (snap) {
          this.deps.pool.reportAccountFailure(session.accountId, targetModel, upstream)
          if (this.deps.pool.owns(session)) this.deps.pool.invalidate(sessionKey)
        } else {
          this.deps.pool.recordAccountFailureUsage(session.accountId, targetModel, upstream)
        }
        cleanupTurn()
        rec.fail(error, !snap || noFailover)
      }

      // Run `session/prompt` in background so the recording can span multiple DSH tool-mirror loops.
      void client
        .sessionPrompt({ sessionId: session.acpSessionId, prompt: promptBlocks }, cfg.requestTimeoutMs, rec.diagnostics)
        .then((res) => {
          const cancelled = signal?.aborted || rec.isCancelled || res.stopReason === 'cancelled' || res.stopReason === 'aborted'
          rec.diagnostics.summary(this.deps.log, { sessionKey, ...usageMeta, mode: policy.mode, preset: policy.preset, approval: policy.approval },
            res.stopReason, cancelled)
          const reason = rec.finishReason(cancelled ? 'cancelled' : res.stopReason)
          // Keep independent, per-prompt trajectory evidence (e.g. TOS/geo). An abnormal
          // terminal reason itself is neither evidence against this account nor eligible for replay.
          const noAccountFailover = reason.kind !== 'stop' && res.stopReason !== 'refusal'
          const hiddenFailure = cancelled ? undefined : outcomeWatcher.check(res) ?? (!noAccountFailover &&
            evaluateInlineWarningFallback(res.stopReason, rec.inlineMessageText, rec.hasThoughtOrTool, res.usage))
          if (hiddenFailure) {
            if (res.usage) this.deps.pool.recordTurnUsage(res.usage, { ...usageMeta, countRequest: false })
            if (hiddenFailure.kind === 'tos') {
              const tosErr = acpError(
                `[风控熔断] 账号“${session.accountId}”触发上游服务条款/账号风控限制（TOS_VIOLATION）。已立即本地隔离该账号并中止自动切换备用账号，以防连坐封禁；请排查请求内容与账号状态后在控制台手动解除隔离。`,
                'ACP_TOS_VIOLATION',
              )
              this.deps.pool.reportAccountFailure(session.accountId, targetModel, tosErr, { code: 'TOS_VIOLATION' })
              if (this.deps.pool.owns(session)) this.deps.pool.evictSession(sessionKey)
              cleanupTurn()
              rec.fail(tosErr, noAccountFailover)
              return
            }
            if (hiddenFailure.kind === 'geo') {
              finishGeoFailure(new Error(`${hiddenFailure.code}: ${hiddenFailure.message}`), noAccountFailover)
              return
            }
            if (hiddenFailure.kind === 'account_verification') {
              const kind = classifyAccountVerificationError(hiddenFailure) ?? 'verify_account'
              const verCode = accountVerificationErrorCode(kind)
              const verErr = acpError(
                `[需验证账号] 账号“${session.accountId}”：${formatAccountVerificationReason(kind)}。已暂停该账号自动轮换；请在浏览器完成验证后点击「刷新配额」或「重新登录」。`,
                verCode,
              )
              this.deps.pool.reportAccountFailure(session.accountId, targetModel, verErr, { code: verCode })
              if (this.deps.pool.owns(session)) this.deps.pool.evictSession(sessionKey)
              cleanupTurn()
              rec.fail(verErr, noAccountFailover)
              return
            }
            if (hiddenFailure.sessionBroken) {
              // Saved thinking signature corrupted: permanently broken native session, evict so next turn rebuilds cleanly.
              this.deps.log?.(`evicting corrupted ACP session "${sessionKey}" (${hiddenFailure.code})`)
              const err = acpError(hiddenFailure.message, hiddenFailure.code)
              this.deps.pool.recordAccountFailureUsage(session.accountId, usageMeta.model, err)
              if (this.deps.pool.owns(session)) this.deps.pool.evictSession(sessionKey)
              cleanupTurn()
              rec.fail(err, noAccountFailover)
              return
            }
            const err = acpError(
              hiddenFailure.kind === 'quota'
                ? `QUOTA_EXHAUSTED: ${hiddenFailure.message}`
                : hiddenFailure.message,
              hiddenFailure.code,
            )
            this.deps.pool.reportAccountFailure(session.accountId, targetModel, err, {
              ...(hiddenFailure.resetAt !== undefined ? { resetAt: hiddenFailure.resetAt } : {}),
              code: hiddenFailure.code,
            })
            cleanupTurn()
            rec.fail(err, noAccountFailover)
            return
          }
          if (pendingSystemHash) this.deps.pool.recordAppliedSystemHash(session, pendingSystemHash)
          if (reason.kind === 'stop') this.deps.pool.reportAccountSuccess(session.accountId, targetModel)
          this.deps.pool.recordTurnUsage(res.usage, { ...usageMeta, countRequest: !cancelled })
          // Release active turn slot synchronously BEFORE waking consumers to prevent next-turn race.
          cleanupTurn()
          rec.finish(res.stopReason, res.usage, reason)
        })
        .catch((err: unknown) => {
          if (err instanceof SessionPolicyChangedError) {
            cleanupTurn()
            rec.fail(err)
            return
          }
          const isCleanRpcError = err instanceof AcpRpcError
          let error = err instanceof Error ? err : new Error(String(err))
          const parsedResetAt = extractResetAtMs(error.message)
          if (err instanceof AcpProcessExitError) {
            const { interruptedBeforeGrant, granted } = turn.permissions
            if (interruptedBeforeGrant) {
              if (mode.canMirrorNativeTools && canRecoverApproval && !session.hasMcpServers && targetMode !== 'auto' && policy.approval === 'ask') {
                rec.allowApprovalRecovery(interruptedBeforeGrant, policyKey(policy))
              }
              error = new Error(`工具审批因 ACP 退出而中断，该请求尚未获准执行。 ${err.message}`, { cause: err })
            } else if ([...granted].some(id => !rec.getToolCall(id)?.settled)) {
              error = new Error(`工具已获准执行，但未收到执行结果。请先核对执行状态，再决定是否重试。 ${err.message}`, { cause: err })
            }
          }
          let forceInvalidate = false
          let evictCorruptedSession = false
          const corruptRpc = err instanceof AcpRpcError && isCorruptedThoughtSignatureRpc(err)
          if (signal?.aborted || rec.isCancelled) {
            // Cancellation can reject session/prompt with a generic RPC/process error.
            // Keep normal transport cleanup below, without counting an account failure.
          } else if (!(err instanceof AcpProcessExitError) && (isInvalidThinkingSignatureError(error) || (corruptRpc && session.resumed))) {
            this.deps.pool.recordAccountFailureUsage(session.accountId, usageMeta.model, error)
            evictCorruptedSession = true
            error = acpError(
              'Antigravity 历史会话中的 thinking 签名已失效（INVALID_THINKING_SIGNATURE），已自动重置原生会话，下条消息将携带摘要重建新会话。',
              'INVALID_THINKING_SIGNATURE',
            )
          } else if (corruptRpc) {
            // A fresh binding has no restored history to retire. Never loop through replacements
            // (or penalize an account) for this upstream rejection.
            error = acpError('Antigravity 拒绝了本轮思考签名；没有重放请求或更换账号。', 'ACP_THOUGHT_SIGNATURE')
            this.deps.pool.recordAccountFailureUsage(session.accountId, usageMeta.model, error)
          } else if (!(err instanceof AcpProcessExitError) && isTosViolationError(error)) {
            this.deps.pool.reportAccountFailure(session.accountId, targetModel, error)
            forceInvalidate = true
            error = acpError(
              `[风控熔断] 账号“${session.accountId}”触发上游服务条款/账号风控限制（TOS_VIOLATION）。已立即本地隔离该账号并中止自动切换备用账号，以防连坐封禁；请排查请求内容与账号状态后在控制台手动解除隔离。`,
              'ACP_TOS_VIOLATION',
            )
          } else if (!(err instanceof AcpProcessExitError) && isAccountVerificationError(error)) {
            const kind = classifyAccountVerificationError(error)!
            const verCode = accountVerificationErrorCode(kind)
            this.deps.pool.reportAccountFailure(session.accountId, targetModel, error, { code: verCode })
            forceInvalidate = true
            error = acpError(
              `[需验证账号] 账号“${session.accountId}”：${formatAccountVerificationReason(kind)}。已暂停该账号自动轮换；请在浏览器完成验证后点击「刷新配额」或「重新登录」。`,
              verCode,
            )
          } else if (!(err instanceof AcpProcessExitError) && isGeoUnsupportedError(error)) {
            finishGeoFailure(error)
            return
          } else {
            this.deps.pool.reportAccountFailure(
              session.accountId,
              targetModel,
              error,
              parsedResetAt !== undefined ? { resetAt: parsedResetAt } : undefined,
            )
          }
          // Preserve healthy persistent processes on clean JSON-RPC application errors (`AcpRpcError`).
          // Invalidate on timeout, process crash, transport failure, TOS quarantine, corrupted history, or dead child.
          const shouldInvalidate =
            forceInvalidate || !client.isRunning || err instanceof AcpTimeoutError || !isCleanRpcError
          if (evictCorruptedSession && this.deps.pool.owns(session)) {
            this.deps.pool.evictSession(sessionKey)
          } else if (shouldInvalidate && this.deps.pool.owns(session)) {
            this.deps.pool.invalidate(sessionKey)
          }
          cleanupTurn()
          rec.fail(error)
        })
        .finally(() => {
          cleanupTurn()
        })

      return { rec, turn }
  }

  private logContinuation(rec: AcpRunRecording, source: string, route: 'continue' | 'fresh', delivery: string): void {
    this.deps.log?.(`ACP continuation sessionKey=${JSON.stringify(rec.owner)} runId=${rec.id} source.kind=${source} route=${route} delivery=${delivery}`)
  }

  private deliverToolResults(rec: AcpRunRecording, continuation: NonNullable<ReturnType<typeof detectContinuation>>): void {
    const reserve = receiptImageBudget()
    const imageCapable = this.recordingSessions.get(rec)?.session.promptCapabilities?.image === true
    rec.acknowledgeToolResults()
    rec.collectMidTurnMessages(continuation.midTurnMessages)
    for (const { itemIndex, result } of continuation.toolResults) {
      const item = rec.items[itemIndex]
      if (item?.kind !== 'mcp-call' || !rec.canResolveMcpCall(itemIndex) || item.call.receiptRead) continue
      const prepared = prepareMcpReceipt(result, item.call.name, imageCapable, this.deps.readImage, reserve,
        () => (item.call.receiptRead = new AbortController()).signal)
      if (prepared instanceof Promise) {
        // Do not block the ACP stream or sibling text receipts on attachment I/O.
        // Timeout/disconnect/turn end invalidates this call even if the backend finishes late.
        void prepared.then(receipt => {
          if (rec.canResolveMcpCall(itemIndex)) this.resolveMcpReceipt(rec, itemIndex, receipt)
        })
      } else this.resolveMcpReceipt(rec, itemIndex, prepared)
    }
    const queued = rec.undeliveredMidTurnMessages().at(-1)
    if (queued) this.logContinuation(rec, queued.source, 'continue', 'queued')
  }

  private resolveMcpReceipt(rec: AcpRunRecording, itemIndex: number, result: DelegatedMcpResult): void {
    const pending = rec.undeliveredMidTurnMessages()
    const receipt = pending.length ? { ...result, content: [...result.content, buildMidTurnPromptBlock(pending)] } : result
    if (rec.resolveMcpCall(itemIndex, receipt) && pending.length) {
      rec.markMidTurnMessagesDelivered()
      this.logContinuation(rec, pending.at(-1)!.source, 'continue', 'mcp-result')
    }
  }

  private async *streamAuxiliary(options: GenerateOptions<string>, verifySelection: boolean): AsyncIterable<StreamChunk> {
    if (options.signal?.aborted) {
      yield {
        type: 'finish',
        reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Request aborted by caller' } },
      }
      return
    }

    const cfg = this.deps.getConfig()
    const auxMessages = options.messages as readonly PromptMessage[]
    const { append, fallbackBlock } = prepareAuxiliarySystemPrompt(options.purpose!, options.system, auxMessages)
    const prompt = buildAuxiliaryPromptBlocks(auxMessages)
    const rec = new AcpRunRecording(undefined, options.sessionId)
    const ac = new AbortController()
    const onAbort = (): void => ac.abort(options.signal?.reason)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    rec.setCancelHandler(() => ac.abort())
    const combinedSignal = options.signal ? AbortSignal.any([ac.signal, options.signal]) : ac.signal

    const purpose: string | undefined = options.purpose
    const isAutoReview = purpose === 'auto-review'
    const useInternalReviewConfig =
      isAutoReview && (!cfg.autoReviewProvider || cfg.autoReviewProvider === PROVIDER_ID)
    const configuredReviewModel = useInternalReviewConfig ? cfg.autoReviewModel.trim() : ''
    const configuredReviewEffort = useInternalReviewConfig ? cfg.autoReviewEffort.trim() : ''
    const resolvedModel = configuredReviewModel || options.model || cfg.defaultModel || undefined
    const resolvedEffort = configuredReviewEffort || options.reasoningEffort || undefined

    void this.deps.pool
      .runAuxiliaryPrompt({
        purpose,
        sessionKey: options.sessionId,
        model: resolvedModel,
        effort: resolvedEffort,
        preferLowestEffort: isAutoReview && !resolvedEffort,
        verifySelection,
        systemPromptAppend: append,
        systemFallbackBlock: fallbackBlock,
        prompt,
        signal: combinedSignal,
        onUpdate: (update) => rec.pushUpdate(update),
      })
      .then((res) => {
        rec.finish(res.stopReason, res.usage)
      })
      .catch((err: unknown) => {
        let error = err instanceof Error ? err : new Error(String(err))
        if (isTosViolationError(error)) {
          error = acpError(
            '[风控熔断] 账号触发上游服务条款/账号风控限制（TOS_VIOLATION）。已本地隔离该账号并中止自动切号；请核查账号状态后手动解除隔离。',
            'ACP_TOS_VIOLATION',
          )
        } else if (isAccountVerificationError(error)) {
          const kind = classifyAccountVerificationError(error)!
          error = acpError(
            `[需验证账号] ${formatAccountVerificationReason(kind)}。已暂停该账号自动轮换；请在浏览器完成验证后点击「刷新配额」或「重新登录」。`,
            accountVerificationErrorCode(kind),
          )
        } else if (isGeoUnsupportedError(error)) {
          error = acpError(
            enforcesGeoFence(this.deps.getConfig().geoFenceMode)
              ? '[地域限制熔断] Google API 拒绝了当前出口地域，已在本地暂停使用该账号出口 60 秒。'
              : sanitizeDiagnosticText(error.message, 300),
            'ACP_GEO_UNSUPPORTED',
          )
        }
        rec.fail(error)
      })
      .finally(() => {
        rec.setCancelHandler(null)
        options.signal?.removeEventListener('abort', onAbort)
      })

    yield* this.driveRecording(
      rec,
      0,
      { listMcpTools: () => [], canMirrorNativeTools: false, canDelegateMcpTools: false, isCodeMode: false },
      options.signal,
    )
  }

  private async *driveRecording(
    rec: AcpRunRecording,
    startIndex: number,
    mode: DriveRecordingMode,
    signal?: AbortSignal,
    blockStart = 0,
    canRetryExit?: () => boolean,
  ): AsyncGenerator<StreamChunk, number | void> {
    const { canMirrorNativeTools, canDelegateMcpTools, isCodeMode } = mode
    let idx = Math.max(startIndex, rec.cursor)
    let blockIdx = blockStart
    let openType: 'text' | 'reasoning' | null = null
    let openAcc = ''

    const closeOpenBlock = (): StreamChunk | null => {
      if (openType === null) return null
      const chunk: StreamChunk =
        openType === 'text'
          ? { type: 'block-end', index: blockIdx, block: { type: 'text', text: openAcc } }
          : { type: 'block-end', index: blockIdx, block: { type: 'reasoning', text: openAcc } }
      blockIdx++
      openType = null
      openAcc = ''
      return chunk
    }

    const emitToolChunks = (tc: MergedToolCall, stepIdx: number): StreamChunk[] => {
      rec.markToolEmitted(tc.toolCallId)
      rec.expectToolResult(stepIdx)
      const toolName = isCodeMode ? WRAPPER_TOOL_NAME : MIRROR_TOOL_NAME
      const callId = encodeMirrorCallId(rec.id, stepIdx) as ToolCallId
      const summary = !isCodeMode ? largeEditPresentation(tc) : undefined
      const locations = summary ? summary.locations : normalizeLocations(tc.locations)
      const rawInput = tc.rawInput ?? tc.args
      const mirrorPayload: Record<string, unknown> = {
        run: rec.id,
        step: stepIdx,
        toolCallId: tc.toolCallId,
        tool: tc.name ?? 'tool',
        ...(!summary && tc.title ? { title: tc.title } : {}),
        ...(tc.kind ? { kind: tc.kind } : {}),
        ...(locations ? { locations } : {}),
      }
      if (summary) {
        mirrorPayload.input = summary.input
      } else if (rawInput !== undefined) {
        const isEditLike =
          tc.kind === 'edit' ||
          /^(?:edit|write|replace|multi_replace|apply_patch)/i.test(tc.name ?? '')
        const inputVal = isCodeMode
          ? compactDisplayInput(rawInput)
          : compactDisplayInput(rawInput, isEditLike ? MAX_STANDARD_EDIT_INPUT_BYTES : MAX_STANDARD_INPUT_BYTES)
        if (inputVal !== undefined) mirrorPayload.input = inputVal
      }

      const argsJson = isCodeMode
        ? JSON.stringify({
            code: `await tools[${JSON.stringify(MIRROR_TOOL_NAME)}](${JSON.stringify(mirrorPayload)})`,
            description: tc.title ? `Mirror ${tc.title}` : `Mirror ${tc.name ?? 'tool'}`,
          })
        : JSON.stringify(mirrorPayload)

      const startChunk: StreamChunk = { type: 'block-start', index: blockIdx, blockType: 'tool-call' }
      const endChunk: StreamChunk = {
        type: 'block-end',
        index: blockIdx,
        block: {
          type: 'tool-call',
          id: callId,
          name: toolName,
          arguments: argsJson,
        },
      }
      blockIdx++
      return [startChunk, endChunk]
    }

    const emitMcpToolChunks = (call: PendingMcpCall): StreamChunk[] => {
      call.emitted = true
      rec.expectToolResult(call.itemIndex)
      const callId = encodeMirrorCallId(rec.id, call.itemIndex) as ToolCallId
      const toolName = isCodeMode ? WRAPPER_TOOL_NAME : call.name
      const argsJson = isCodeMode
        ? JSON.stringify({
            code: `inspect(await tools[${JSON.stringify(call.name)}](${JSON.stringify(call.args)}))`,
            description: `Call ${call.name}`,
          })
        : JSON.stringify(call.args)

      const startChunk: StreamChunk = { type: 'block-start', index: blockIdx, blockType: 'tool-call' }
      const endChunk: StreamChunk = {
        type: 'block-end',
        index: blockIdx,
        block: {
          type: 'tool-call',
          id: callId,
          name: toolName,
          arguments: argsJson,
        },
      }
      blockIdx++
      return [startChunk, endChunk]
    }

    const emitSpanUsage = async function* (
      emittedBatchIds: ReadonlySet<string>,
      sawPostToolContent: boolean,
    ): AsyncGenerator<StreamChunk> {
      // One DSH step = the agy model calls since the previous step. With the transcript, report their exact
      // usage; skip the 160ms poll loop on continuation cuts of the same model call that cannot emit a new record.
      const boundaryRetries = rec.expectsNewCallUsage(emittedBatchIds) ? BOUNDARY_USAGE_RETRIES : 0
      const spanUsage =
        sawPostToolContent && rec.hasPendingUsage
          ? rec.consumeSpanUsage()
          : await takeSpanUsage(rec, boundaryRetries, signal)
      // At a tool boundary only transcript counters are billable; occupancy alone has no cache split.
      if (spanUsage) {
        yield { type: 'usage', usage: callUsageToTokenUsage(spanUsage) }
      }
    }

    while (true) {
      if (signal?.aborted || rec.isCancelled || rec.isReleased) {
        rec.releaseRecording()
        const closed = closeOpenBlock()
        if (closed) yield closed
        yield {
          type: 'finish',
          reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Request aborted by caller' } },
        }
        return
      }

      if (canMirrorNativeTools && !rec.hasPendingUnemittedMcpCall()) {
        const readyDeferred = rec.takeReadyDeferredNativeTools()
        if (readyDeferred.length > 0) {
          const closed = closeOpenBlock()
          if (closed) yield closed
          const batch = isCodeMode ? [readyDeferred[0]!] : readyDeferred
          if (isCodeMode) {
            for (const rem of readyDeferred.slice(1)) rec.deferNativeTool(rem.toolCallId)
          }
          const emittedBatchIds = new Set<string>()
          for (const tc of batch) {
            emittedBatchIds.add(tc.toolCallId)
            for (const c of emitToolChunks(tc, tc.step)) yield c
          }
          rec.cursor = Math.max(rec.cursor, idx)
          yield* emitSpanUsage(emittedBatchIds, false)
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
      }

      const item = await rec.waitFor(idx, signal)
      if (signal?.aborted || rec.isCancelled || rec.isReleased) {
        rec.releaseRecording()
        const closed = closeOpenBlock()
        if (closed) yield closed
        yield {
          type: 'finish',
          reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Request aborted by caller' } },
        }
        return
      }
      if (!item) {
        rec.releaseRecording()
        const closed = closeOpenBlock()
        if (closed) yield closed
        yield { type: 'finish', reason: rec.finishReason('unknown') }
        return
      }

      if (item.kind === 'error') {
        const mayRetry = item.error instanceof AcpProcessExitError && canRetryExit?.()
        rec.releaseRecording()
        const closed = closeOpenBlock()
        if (closed) yield closed
        if (item.error instanceof SessionPolicyChangedError) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: item.error.message } } }
          return
        }
        if (mayRetry) return blockIdx
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: { code: item.error instanceof LlmError ? item.error.code ?? 'ACP_ERROR' : 'ACP_ERROR', message: item.error.message },
          },
        }
        return
      }

      if (item.kind === 'done') {
        if (canMirrorNativeTools) {
          const readyDeferred = rec.takeReadyDeferredNativeTools()
          if (readyDeferred.length > 0) {
            const closed = closeOpenBlock()
            if (closed) yield closed
            const batch = isCodeMode ? [readyDeferred[0]!] : readyDeferred
            if (isCodeMode) {
              for (const rem of readyDeferred.slice(1)) rec.deferNativeTool(rem.toolCallId)
            }
            const emittedBatchIds = new Set<string>()
            for (const tc of batch) {
              emittedBatchIds.add(tc.toolCallId)
              for (const c of emitToolChunks(tc, tc.step)) yield c
            }
            rec.cursor = Math.max(rec.cursor, idx)
            yield* emitSpanUsage(emittedBatchIds, true)
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
        }
        const closed = closeOpenBlock()
        if (closed) yield closed
        const priorUsageCount = rec.consumedSpanUsageCount
        const spanUsage = await takeSpanUsage(rec, FINAL_USAGE_RETRIES, signal)
        const reason = signal?.aborted || rec.isCancelled || rec.isReleased ? rec.finishReason('cancelled') : item.reason
        let usage: TokenUsage | undefined
        if (spanUsage) {
          // agy's transcript.jsonl PLANNER_RESPONSE currently omits thinking_tokens.
          // When this run had a single model call, enrich with the run-level thoughtTokens safely.
          const thought = item.usage?.thoughtTokens
          const enriched =
            spanUsage.reasoningTokens === undefined &&
            priorUsageCount === 0 &&
            typeof thought === 'number' &&
            Number.isSafeInteger(thought) &&
            thought > 0 &&
            thought <= spanUsage.outputTokens
              ? { ...spanUsage, reasoningTokens: thought }
              : spanUsage
          usage = callUsageToTokenUsage(enriched)
        } else if (!rec.hasUsageSource && (item.usage || reason.kind === 'stop')) {
          // Preserve the occupancy-only fallback for completed prompts, not cancelled prompts without usage.
          usage = mapContextUsage(item.usage, rec.contextUsed)
        }
        rec.cursor = Math.max(rec.cursor, idx + 1)
        const pending = rec.undeliveredMidTurnMessages()
        const launch = this.recordingSessions.get(rec)
        if (reason.kind === 'stop' && pending.length && launch) {
          // The producer drops pool.active before publishing done. Begin on the very same
          // persistent session; never recreate it or replay the preceding prompt or tools.
          try {
            const { session } = launch
            await this.deps.pool.assertEgressAllowed(session.accountId, this.deps.pool.accountEnvFor(session), signal)
            if (rec.isCancelled || rec.isReleased || policyKey(this.deps.pool.policy(session.dshSessionKey)) !== policyKey(launch.policy)) {
              throw new SessionPolicyChangedError()
            }
            const { rec: next } = this.startRecording(launch, [buildMidTurnPromptBlock(pending)], mode, signal)
            next.inheritMidTurnMessageKeys(rec)
            this.logContinuation(rec, pending.at(-1)!.source, 'continue', 'session/prompt')
            rec.releaseRecording()
            for await (const chunk of this.driveRecording(next, 0, mode, signal, blockIdx)) {
              if (chunk.type === 'usage') {
                usage = mergeStepUsage(usage, chunk.usage)
              } else if (chunk.type === 'finish') {
                if (usage) yield { type: 'usage', usage }
                yield chunk
              } else {
                yield chunk
              }
            }
          } catch (error) {
            rec.releaseRecording()
            if (usage) yield { type: 'usage', usage }
            if (signal?.aborted || error instanceof SessionPolicyChangedError) {
              yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'ACP follow-up aborted' } } }
            } else {
              yield { type: 'finish', reason: { kind: 'error', failure: { code: 'ACP_ERROR', message: error instanceof Error ? error.message : String(error) } } }
            }
          }
          return
        }
        rec.releaseRecording()
        if (usage) yield { type: 'usage', usage }
        yield { type: 'finish', reason }
        return
      }

      if (item.kind === 'mcp-call') {
        const call = item.call
        if (call.settled || call.emitted) {
          idx++
          rec.cursor = Math.max(rec.cursor, idx)
          continue
        }
        if (!canDelegateMcpTools) {
          rec.rejectMcpCall(call.itemIndex, new Error('Delegated MCP execution requires an active DSH tool loop'))
          idx++
          rec.cursor = Math.max(rec.cursor, idx)
          continue
        }
        if (!mode.listMcpTools().some(tool => tool.name === call.name)) {
          this.resolveMcpReceipt(rec, call.itemIndex, {
            content: [{ type: 'text', text: `Error: Tool "${call.name}" is not available in this DSH step` }],
            isError: true,
          })
          idx++
          rec.cursor = Math.max(rec.cursor, idx)
          continue
        }

        const closed = closeOpenBlock()
        if (closed) yield closed

        const emittedBatchIds = new Set<string>([`mcp:${call.itemIndex}`])
        for (const c of emitMcpToolChunks(call)) yield c

        // Standard mode: coalesce sibling concurrent delegated MCP calls arriving in the same model turn,
        // without mixing in unsettled mirror (`agy_acp_tool`) calls that could deadlock waiting on agy.
        let sawPostToolContent = false
        if (!isCodeMode) {
          const batchDeadline = Date.now() + TOOL_BATCH_MAX_WAIT_MS
          while (true) {
            let nextItem = idx + 1 < rec.items.length ? rec.items[idx + 1] : null
            if (!nextItem && !rec.isSettled && !signal?.aborted) {
              const waitMs = Math.min(TOOL_BATCH_COALESCE_MS, batchDeadline - Date.now())
              if (waitMs > 0) {
                nextItem = await rec.waitForWithin(idx + 1, waitMs, signal)
              }
            }
            if (!nextItem) break
            if (nextItem.kind === 'mcp-call') {
              const nextCall = nextItem.call
              if (nextCall.settled || nextCall.emitted) {
                idx++
                continue
              }
              if (!mode.listMcpTools().some(tool => tool.name === nextCall.name)) {
                this.resolveMcpReceipt(rec, nextCall.itemIndex, {
                  content: [{ type: 'text', text: `Error: Tool "${nextCall.name}" is not available in this DSH step` }],
                  isError: true,
                })
                idx++
                continue
              }
              idx++
              emittedBatchIds.add(`mcp:${nextCall.itemIndex}`)
              for (const c of emitMcpToolChunks(nextCall)) yield c
              continue
            }
            if (nextItem.kind !== 'update') {
              sawPostToolContent = true
              break
            }
            const nu = nextItem.update
            if (nu.sessionUpdate === 'usage_update') {
              idx++
              continue
            }
            if (nu.sessionUpdate === 'tool_call' || nu.sessionUpdate === 'tool_call_update') {
              const nextTc = nu as AcpToolCallUpdate
              const nextId =
                typeof nextTc.toolCallId === 'string' && nextTc.toolCallId.trim() !== ''
                  ? nextTc.toolCallId
                  : `step:${idx + 1}`
              if (rec.isSuppressedMcpTool(nextId) || rec.isToolEmitted(nextId)) {
                idx++
                continue
              }
              // Defer an interleaved unsettled native tool so sibling MCP calls arriving right after can still coalesce.
              const nextMerged = rec.getToolCall(nextId)
              if (canMirrorNativeTools && nextMerged && !nextMerged.settled) {
                rec.deferNativeTool(nextId)
                idx++
                continue
              }
              break
            }
            sawPostToolContent = true
            break
          }
        }

        rec.cursor = Math.max(rec.cursor, idx + 1)
        yield* emitSpanUsage(emittedBatchIds, sawPostToolContent)
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }

      const u = item.update
      if (u.sessionUpdate === 'agent_thought_chunk' && u.content && typeof u.content === 'object' && 'text' in u.content) {
        const delta = String(u.content.text ?? '')
        if (delta) {
          if (openType !== 'reasoning') {
            const closed = closeOpenBlock()
            if (closed) yield closed
            openType = 'reasoning'
            openAcc = ''
            yield { type: 'block-start', index: blockIdx, blockType: 'reasoning' }
          }
          openAcc += delta
          yield { type: 'reasoning-delta', index: blockIdx, text: delta }
        }
      } else if (u.sessionUpdate === 'agent_message_chunk' && u.content && typeof u.content === 'object' && 'text' in u.content) {
        const delta = String(u.content.text ?? '')
        if (delta) {
          if (openType !== 'text') {
            const closed = closeOpenBlock()
            if (closed) yield closed
            openType = 'text'
            openAcc = ''
            yield { type: 'block-start', index: blockIdx, blockType: 'text' }
          }
          openAcc += delta
          yield { type: 'text-delta', index: blockIdx, text: delta }
        }
      } else if (canMirrorNativeTools && (u.sessionUpdate === 'tool_call_update' || u.sessionUpdate === 'tool_call')) {
        const tcUpdate = u as AcpToolCallUpdate
        const toolCallId =
          typeof tcUpdate.toolCallId === 'string' && tcUpdate.toolCallId.trim() !== ''
            ? tcUpdate.toolCallId
            : `step:${idx}`
        if (rec.delegatesMcp && rec.isSuppressedMcpTool(toolCallId)) {
          // Suppressed: this `dsh-tools` MCP call is delegated and rendered as a real native DSH tool call.
        } else if (!rec.isToolEmitted(toolCallId)) {
          const merged = rec.getToolCall(toolCallId)
          if (merged && rec.delegatesMcp && !merged.settled && rec.hasUnsettledSuppressedMcpTool()) {
            // Defer unsettled native mirror tools while a reverse MCP tool is in flight to prevent
            // agy/DSH mutual-wait deadlocks if agy executes tools sequentially.
            rec.deferNativeTool(toolCallId)
          } else if (merged && isToolReadyToEmit(rec, idx, merged)) {
            const closed = closeOpenBlock()
            if (closed) yield closed

            const emittedBatchIds = new Set<string>([merged.toolCallId])
            for (const c of emitToolChunks(merged, idx)) yield c

            // Standard mode: batch contiguous concurrent tool calls, including a short micro-batch window
            // when the tool just started (not yet settled) so sibling parallel tool frames arriving over
            // stdio land in one DSH step instead of fanning out into multiple hollow steps.
            let sawPostToolContent = false
            if (!isCodeMode) {
              const batchDeadline = Date.now() + TOOL_BATCH_MAX_WAIT_MS
              while (true) {
                let nextItem = idx + 1 < rec.items.length ? rec.items[idx + 1] : null
                if (!nextItem && !merged.settled && !rec.isSettled && !signal?.aborted) {
                  const waitMs = Math.min(TOOL_BATCH_COALESCE_MS, batchDeadline - Date.now())
                  if (waitMs > 0) {
                    nextItem = await rec.waitForWithin(idx + 1, waitMs, signal)
                  }
                }
                if (!nextItem) break
                if (nextItem.kind === 'mcp-call') break
                if (nextItem.kind !== 'update') {
                  sawPostToolContent = true
                  break
                }
                const nu = nextItem.update
                if (nu.sessionUpdate === 'usage_update') {
                  idx++
                  continue
                }
                if (nu.sessionUpdate !== 'tool_call' && nu.sessionUpdate !== 'tool_call_update') {
                  sawPostToolContent = true
                  break
                }
                const nextTc = nu as AcpToolCallUpdate
                const nextId =
                  typeof nextTc.toolCallId === 'string' && nextTc.toolCallId.trim() !== ''
                    ? nextTc.toolCallId
                    : `step:${idx + 1}`
                if (rec.delegatesMcp && rec.isSuppressedMcpTool(nextId)) break
                if (rec.isToolEmitted(nextId)) {
                  idx++
                  continue
                }
                const nextMerged = rec.getToolCall(nextId)
                if (
                  !nextMerged ||
                  (rec.delegatesMcp && !nextMerged.settled && rec.hasUnsettledSuppressedMcpTool()) ||
                  !isToolReadyToEmit(rec, idx + 1, nextMerged)
                ) {
                  break
                }
                idx++
                emittedBatchIds.add(nextMerged.toolCallId)
                for (const c of emitToolChunks(nextMerged, idx)) yield c
              }
            }

            rec.cursor = Math.max(rec.cursor, idx + 1)
            yield* emitSpanUsage(emittedBatchIds, sawPostToolContent)
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
        }
      }

      idx++
      rec.cursor = Math.max(rec.cursor, idx)
    }
  }
}

/** agy appends a call's transcript record asynchronously; wait briefly for it before reporting a step. */
const BOUNDARY_USAGE_RETRIES = 4
const FINAL_USAGE_RETRIES = 6
const USAGE_RETRY_MS = 40
const TOOL_BATCH_COALESCE_MS = 35
const TOOL_BATCH_MAX_WAIT_MS = 70
const MAX_STANDARD_INPUT_BYTES = 16 * 1024
const MAX_STANDARD_EDIT_INPUT_BYTES = 64 * 1024

async function takeSpanUsage(rec: AcpRunRecording, retries: number, signal?: AbortSignal) {
  rec.flushUsage()
  for (let i = 0; i < retries && !rec.hasPendingUsage && rec.hasUsageSource && !signal?.aborted; i++) {
    await new Promise(resolve => setTimeout(resolve, USAGE_RETRY_MS))
    rec.flushUsage()
  }
  return rec.consumeSpanUsage()
}

function mergeStepUsage(previous: TokenUsage | undefined, latest: TokenUsage): TokenUsage {
  if (!previous) return latest
  // The host keeps one usage sample per step. Keep the most recent prompt-side
  // occupancy/cache buckets and all generation, as for multiple calls in one prompt.
  const additionalOutput = previous.outputTokens
  const reasoning = (previous.reasoningTokens ?? 0) + (latest.reasoningTokens ?? 0)
  return {
    ...latest,
    outputTokens: additionalOutput + latest.outputTokens,
    ...(latest.totalTokens !== undefined ? { totalTokens: latest.totalTokens + additionalOutput } : {}),
    ...(previous.reasoningTokens !== undefined || latest.reasoningTokens !== undefined ? { reasoningTokens: reasoning } : {}),
  }
}

function isToolReadyToEmit(rec: AcpRunRecording, idx: number, tc: MergedToolCall): boolean {
  if (tc.status === 'completed' || tc.status === 'failed' || tc.status === 'pending') return true
  const hasMetadata =
    Boolean(tc.name) ||
    Boolean(tc.title) ||
    tc.rawInput !== undefined ||
    tc.args !== undefined ||
    Boolean(tc.locations?.length)
  if (hasMetadata) return true
  // Pure placeholder `in_progress` frame: coalesce if next item is already buffered; otherwise emit immediately.
  return idx + 1 >= rec.items.length
}

interface DriveRecordingMode {
  readonly listMcpTools: McpToolView
  readonly canMirrorNativeTools: boolean
  readonly canDelegateMcpTools: boolean
  readonly isCodeMode: boolean
}

interface PromptSession {
  readonly client: AcpClient
  readonly session: ManagedAcpSession
  readonly policy: ReturnType<AcpSessionPool['policy']>
  readonly targetModel: string
  readonly targetMode: string
}
