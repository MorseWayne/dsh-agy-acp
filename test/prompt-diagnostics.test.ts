import assert from 'node:assert/strict'
import test from 'node:test'
import { AcpRunRecording } from '../src/provider/run-store.ts'

const context = { sessionKey: '/secret/session', accountId: 'private-slug', model: 'ghp_CredentialShapedModel',
  preset: 'private preset', mode: 'workspace-write', approval: 'never' }

test('normal stops stay quiet after late metadata, but an abnormal stop or late model activity still warns', () => {
  const rec = new AcpRunRecording()
  const d = rec.diagnostics
  rec.pushUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'complete answer' } })
  rec.finish('end_turn')
  for (const sessionUpdate of ['usage_update', 'session_info_update', 'config_option_update']) rec.pushUpdate({ sessionUpdate })
  const logs: string[] = [], log = (msg: string) => logs.push(msg)
  for (const reason of ['end_turn', 'stop']) d.summary(log, context, reason, false)
  assert.equal(logs.length, 0)
  d.summary(log, context, 'max_tokens', false)
  assert.equal(JSON.parse(logs[0]!.slice('ACP prompt warning '.length)).lateUpdates, 3)
  rec.pushUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private' } })
  d.summary(log, context, 'end_turn', false)
  assert.equal(logs.length, 2)
  const summary = JSON.parse(logs[1]!.slice('ACP prompt warning '.length))
  assert.equal(summary.lateUpdates, 4)
  assert.equal(summary.lateActivityUpdates, 1)
  assert.equal(summary.lateTextChars, 0)
})

test('recording counts late text without consuming it, and diagnostics never echo arbitrary strings', async () => {
  const rec = new AcpRunRecording('private-run')
  rec.delegatesMcp = true
  rec.pushUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'private progress' } })
  rec.pushUpdate({ sessionUpdate: 'tool_call', toolCallId: 'private-id' })
  // The partial call becomes identifiable as a reverse-MCP wrapper only on the update.
  rec.pushUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'private-id', name: 'mcp_dsh-tools_read', status: 'completed' })
  const pending = rec.enqueueMcpCall('private-tool', { path: '/secret/file' })
  assert.ok(rec.resolveMcpCall(rec.items.length - 1, { content: [] }))
  await pending
  const logs: string[] = []
  const log = (msg: string) => logs.push(msg)
  rec.diagnostics.summary(log, context, 'end_turn', false)
  assert.equal(logs.length, 1, 'progress before tools is not a final answer')
  const first = JSON.parse(logs[0]!.slice('ACP prompt warning '.length))
  assert.equal(first.nativeTools, 0)
  assert.equal(first.reverseMcpCalls, 1)
  assert.equal(first.emptyConclusion, true)
  assert.equal(first.textChunks, 1)
  assert.equal(first.textChars, 16)
  assert.equal(first.textCharsSinceTool, 0)
  rec.pushUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'private conclusion' } })
  rec.diagnostics.summary(log, context, 'end_turn', false)
  assert.equal(logs.length, 1, 'normal tool then answer should be quiet')
  rec.finish('end_turn')
  const size = rec.items.length
  rec.pushUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'private late' } })
  rec.pushUpdate({ sessionUpdate: '/secret/kind' })
  assert.equal(rec.items.length, size)
  rec.diagnostics.summary(log, context, '/secret/stop', false)
  const summary = JSON.parse(logs.at(-1)!.slice('ACP prompt warning '.length))
  assert.equal(summary.stopReason, 'unknown')
  assert.equal(summary.lateUpdates, 2)
  assert.equal(summary.lateTextChars, 12)
  assert.equal(summary.textChunks, 2)
  assert.equal(summary.textChars, 34)
  assert.equal(summary.emptyConclusion, false)
  for (const id of ['sessionKey', 'runId', 'accountId', 'model']) assert.match(summary[id], /^hash:[0-9a-f]{12}$/)
  assert.doesNotMatch(logs.join('\n'), /private|secret|ghp_|Credential/)
})
