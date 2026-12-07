import { defineTool } from '@deepseek-ai/dsh-tools'
import { READ_HISTORY_TOOL_NAME } from '../common/types.ts'
import { readAgyReadHistory } from './read-history-prune.ts'

// Offsets refer to the recorded JS string, not bytes or line numbers on a possibly changed file.
const PAGE = 4096
const splitsPair = (text: string, offset: number) => offset > 0 && offset < text.length &&
  text.charCodeAt(offset - 1) >= 0xd800 && text.charCodeAt(offset - 1) <= 0xdbff &&
  text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff

export function defineReadHistoryTool(lookup = readAgyReadHistory) {
  return defineTool({
    name: READ_HISTORY_TOOL_NAME,
    description: 'Read the recorded output cited by an AGY read or command excerpt in this session. Host-trimmed excerpts return only what DSH kept. Does not reopen files or rerun commands.',
    parameters: {
      seq: { type: 'integer', required: true, description: 'Exact result sequence printed in the excerpt.' },
      offset: { type: 'integer', description: 'Omit to start; otherwise use nextOffset from the previous page.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        text: { type: 'string', required: true }, nextOffset: { type: 'integer' },
      } },
      render: (_args, value) => [{ type: 'text', text:
        (value.nextOffset === undefined ? '[End of recorded output]' : `[More recorded output: nextOffset=${value.nextOffset}]`) + '\n' + value.text }],
    },
    isConcurrencySafe: () => true,
    async execute({ seq, offset = 0 }, exec) {
      exec.signal.throwIfAborted()
      if (!Number.isSafeInteger(seq) || seq < 0 || !Number.isSafeInteger(offset) || offset < 0) {
        throw new Error('Expected non-negative integer seq and offset.')
      }
      if (!exec.agent?.session) throw new Error('This tool requires the current session.')
      const text = await lookup(exec.agent.session, seq, exec.signal)
      exec.signal.throwIfAborted()
      if (text === undefined) throw new Error('No recoverable AGY read excerpt or command output at this sequence in this session.')
      if (offset > text.length || splitsPair(text, offset)) throw new Error('Invalid page offset for this recorded output.')
      let end = Math.min(offset + PAGE, text.length)
      if (splitsPair(text, end)) end--
      return { text: text.slice(offset, end), ...(end < text.length ? { nextOffset: end } : {}) }
    },
  })
}
