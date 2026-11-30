import type { FinishReason } from '@deepseek-ai/dsh-llm'

export type ToolIssue = 'failed' | 'unknown'

/** A prompt response is terminal, but is not necessarily a completed answer. Never echo a peer-defined reason. */
export function acpFinishReason(stopReason: unknown, toolIssue?: ToolIssue): FinishReason {
  switch (stopReason) {
    case 'end_turn':
    case 'stop':
      if (toolIssue === 'failed') return { kind: 'error', failure: { code: 'ACP_TOOL_INCOMPLETE',
        message: '本轮有工具请求被拒绝或执行失败，未收到最终答复。部分操作可能已经执行；请先核对工具回执，不要自动重做。' } }
      if (toolIssue === 'unknown') return { kind: 'error', failure: { code: 'ACP_TOOL_RESULT_UNKNOWN',
        message: '未收到工具的最终执行回执或最终答复，执行结果未知。请先核对实际状态，不要自动重做。' } }
      return { kind: 'stop' }
    case 'max_tokens': return { kind: 'max-tokens' }
    case 'max_turn_requests': return { kind: 'error', failure: { code: 'ACP_MAX_TURN_REQUESTS', message: 'ACP 已达到本轮请求次数上限，回复可能不完整。' } }
    case 'aborted':
    case 'cancelled': return { kind: 'aborted', failure: { code: 'ABORTED', message: 'ACP prompt cancelled' } }
    case 'error': return { kind: 'error', failure: { code: 'ACP_PROMPT_ERROR', message: 'ACP 报告本轮因错误终止。' } }
    case 'refusal': return { kind: 'error', failure: { code: 'REFUSAL', message: 'ACP 拒绝了本轮请求。' } }
    default: return { kind: 'error', failure: { code: 'ACP_UNKNOWN_STOP_REASON', message: 'ACP 未返回可识别的终止原因，无法确认本轮完成。' } }
  }
}
