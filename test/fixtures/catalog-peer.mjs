// Minimal offline peer for full and partial model-catalog responses.
import { appendFileSync, existsSync } from 'node:fs'
import { createInterface } from 'node:readline'

const { full, update, restoredVia, restored, tag, callsFile, failFile, failMessage, agentInfo, promptCapabilities, selectionReplies } =
  JSON.parse(process.env.FAKE_CATALOG_PEER_SETUP ?? process.argv[2])
let activeOptions = full.configOptions
const record = method => { if (callsFile) appendFileSync(callsFile, `${tag}:${method}\n`) }
const write = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const { id, method, params } = JSON.parse(line)
  record(method)
  switch (method) {
    case 'initialize':
      write({ id, result: { protocolVersion: 1, agentInfo, agentCapabilities: {
        ...(restoredVia === 'resume' ? { sessionCapabilities: { resume: {} } } : {}),
        ...(restoredVia === 'load' ? { loadSession: true } : {}),
        promptCapabilities,
      } } })
      break
    case 'session/new':
      if (failMessage || (failFile && existsSync(failFile))) write({ id, error: { code: -32603, message: failMessage ?? 'temporary catalog failure' } })
      else write({ id, result: full })
      break
    case 'session/set_config_option':
      activeOptions = activeOptions?.map(option => {
        if (option.id !== params.configId) return option
        const advertised = option.options?.flatMap(entry => 'value' in entry ? [entry] : entry.options) ?? []
        return advertised.some(entry => entry.value === params.value) ? { ...option, currentValue: params.value } : option
      })
      const reply = selectionReplies?.[params.value]
      if (reply) activeOptions = activeOptions?.map(option => reply.find(entry => entry.id === option.id) ?? option)
      write({ id, result: { configOptions: reply ?? activeOptions } })
      break
    case 'session/prompt': {
      const thought = activeOptions?.find(option => option.category === 'thought_level')
      write({ method: 'session/update', params: { sessionId: params.sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${tag ?? 'peer'}:${thought?.currentValue ?? '-'}` },
      } } })
      write({ id, result: { stopReason: 'end_turn' } })
      break
    }
    case `session/${restoredVia}`:
      write({ id, result: { configOptions: restored } })
      break
    case 'catalog_test/config_update':
      write({ method: 'session/update', params: { sessionId: full.sessionId, update: {
        sessionUpdate: 'config_option_update', configOptions: update,
      } } })
      // Response acts as a barrier: the previous notification has been consumed.
      write({ id, result: {} })
      break
    case 'session/close':
      write({ id, result: {} })
      break
    default:
      write({ id, error: { code: -32601, message: `Unexpected ${method}` } })
  }
}
