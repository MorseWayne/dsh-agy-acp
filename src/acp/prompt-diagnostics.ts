import { createHash } from 'node:crypto'
import type { RequestPermissionParams, RequestPermissionResult, SessionUpdatePayload } from './protocol.ts'

// Only model/tool activity extends prompt liveness or independently warrants a late-frame warning.
export const PROMPT_ACTIVITY_UPDATES: ReadonlySet<string> = new Set([
  'agent_message', 'agent_message_chunk', 'agent_thought', 'agent_thought_chunk',
  'tool_call', 'tool_call_update', 'tool_call_content_chunk', 'terminal_output_chunk', 'terminal_update',
  'plan', 'plan_update', 'plan_removed', 'compaction_update', 'compaction_summary_chunk',
])

// Never serialize an update, permission option, tool ID, policy object, or arbitrary peer string.
const STOP_REASONS = new Set(['end_turn', 'stop', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled', 'aborted', 'error'])
export function normalizeStopReason(value: unknown): string {
  return typeof value === 'string' && STOP_REASONS.has(value) ? value : 'unknown'
}
const AUXILIARY_PURPOSES = new Set(['auto-review', 'session-title', 'compaction', 'timeline-report'])
export function diagnosticAuxiliaryPurpose(purpose?: string): string {
  return purpose && AUXILIARY_PURPOSES.has(purpose) ? purpose : 'other'
}

const PRESETS = new Set(['read-only', 'workspace-write', 'danger-full-access', 'custom', 'auto'])
// A syntactically valid slug can itself be a credential, title or filename. Preserve only
// generated UUIDs/short run IDs and recognized model vocabulary; fingerprint arbitrary labels.
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i
const SHORT_RUN_ID = /^[\da-f]{8}-[\da-f]{3}$/i
const MODEL = /^(?:gemini|claude|gpt)(?:-(?:\d{1,3}(?:\.\d{1,2})?b?|pro|flash|neon|argon|carbon|hydrogen|orchestrator|opus|sonnet|haiku|oss|low|medium|high|xhigh|max)){1,7}$/
function diagnosticId(value: string, safe: boolean): string {
  return safe ? value : `hash:${createHash('sha256').update(value).digest('hex').slice(0, 12)}`
}

export function logDiagnostic(log: ((msg: string) => void) | undefined, msg: string): void {
  try { log?.(msg) } catch { /* Observation must not affect dispatch, outcome or retries. */ }
}

type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed'
function bucket(status: ToolStatus) { return status === 'completed' || status === 'failed' ? status : 'unfinished' }

function chunkChars(update: SessionUpdatePayload): number {
  const c = 'content' in update ? update.content : undefined
  return c && typeof c === 'object' && 'text' in c && typeof c.text === 'string' ? c.text.length : 0
}

/** One physical prompt. Detach its live permission listener before retaining these counters for late frames. */
export class PromptDiagnostics {
  textChunks = 0
  textChars = 0
  textCharsSinceTool = 0
  thoughtChunks = 0
  thoughtChars = 0
  permissionRequests = 0
  allowed = 0
  denied = 0
  cancelled = 0
  otherSelections = 0
  lateUpdates = 0
  lateActivityUpdates = 0
  lateTextChars = 0
  droppedToolFrames = 0
  completed = 0
  failed = 0
  unfinished = 0
  reverseMcpCalls = 0
  responded = false
  readonly runId: string
  constructor(runId: string, public onToolPermission?: (id: string, allowed: boolean) => void) {
    this.runId = diagnosticId(runId, SHORT_RUN_ID.test(runId))
  }

  // Reuse the recording's existing merged status. A duplicate tool notification is not another call.
  tool(previous: ToolStatus | undefined, next: ToolStatus | undefined): void {
    if (previous) this[bucket(previous)]--
    if (next) this[bucket(next)]++
  }

  observe(update: SessionUpdatePayload): void {
    if (update.sessionUpdate === 'agent_message_chunk') {
      this.textChunks++
      const n = chunkChars(update)
      this.textChars += n
      this.textCharsSinceTool += n
    } else if (update.sessionUpdate === 'agent_thought_chunk') {
      this.thoughtChunks++
      this.thoughtChars += chunkChars(update)
    } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      this.textCharsSinceTool = 0
    }
  }

  late(update: SessionUpdatePayload): void {
    this.lateUpdates++
    if (PROMPT_ACTIVITY_UPDATES.has(update.sessionUpdate)) this.lateActivityUpdates++
    if (update.sessionUpdate === 'agent_message_chunk') this.lateTextChars += chunkChars(update)
  }

  permission(req: RequestPermissionParams, { outcome }: RequestPermissionResult): void {
    const id = req.toolCall?.toolCallId
    const interaction = typeof id === 'string' && id.startsWith('interaction_')
    const record = (allowed: boolean) => {
      if (!this.responded && !interaction && typeof id === 'string') this.onToolPermission?.(id, allowed)
    }
    if (outcome.outcome === 'cancelled') { this.cancelled++; record(false); return }
    if (interaction) { this.otherSelections++; return }
    const kind = Array.isArray(req.options) ? req.options.find(o => o?.optionId === outcome.optionId)?.kind : undefined
    if (kind === 'allow_once' || kind === 'allow_always') { this.allowed++; record(true) }
    else if (kind === 'reject_once' || kind === 'reject_always') { this.denied++; record(false) }
    else this.otherSelections++ // Non-binary ACP choices are not tool authorizations.
  }

  summary(log: ((msg: string) => void) | undefined, context: {
    sessionKey: string; accountId: string; model: string; mode: string; preset: string; approval: string
  }, stopReason: string, aborted: boolean): void {
    if (!log) return
    const nativeTools = this.completed + this.failed + this.unfinished
    const emptyConclusion = !aborted && this.textCharsSinceTool === 0 && (this.thoughtChunks > 0 || nativeTools + this.reverseMcpCalls > 0)
    const normalStop = stopReason === 'end_turn' || (stopReason === 'stop' && this.textCharsSinceTool > 0)
    if (!emptyConclusion && normalStop && !this.denied && !this.cancelled && !this.lateActivityUpdates && !this.droppedToolFrames) return
    logDiagnostic(log, `ACP prompt warning ${JSON.stringify({ sessionKey: diagnosticId(context.sessionKey, UUID.test(context.sessionKey) || context.sessionKey === '__auxiliary__'), runId: this.runId,
      accountId: diagnosticId(context.accountId, context.accountId === 'default'), model: diagnosticId(context.model, MODEL.test(context.model)),
      mode: ['workspace-write', 'read-only', 'danger-full-access'].includes(context.mode) ? context.mode : 'other',
      preset: PRESETS.has(context.preset) ? context.preset : 'other', approval: ['ask', 'never'].includes(context.approval) ? context.approval : 'other',
      stopReason: normalizeStopReason(stopReason), aborted, emptyConclusion,
      textChunks: this.textChunks, textChars: this.textChars, textCharsSinceTool: this.textCharsSinceTool,
      thoughtChunks: this.thoughtChunks, thoughtChars: this.thoughtChars, nativeTools, completed: this.completed,
      failed: this.failed, unfinished: this.unfinished, reverseMcpCalls: this.reverseMcpCalls,
      permissionRequests: this.permissionRequests, allowed: this.allowed, denied: this.denied, cancelled: this.cancelled,
      otherSelections: this.otherSelections, lateUpdates: this.lateUpdates, lateActivityUpdates: this.lateActivityUpdates,
      lateTextChars: this.lateTextChars, ...(this.droppedToolFrames ? { droppedToolFrames: this.droppedToolFrames } : {}) })}`)
  }
}
