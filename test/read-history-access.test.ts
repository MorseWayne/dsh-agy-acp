import assert from 'node:assert/strict'
import test from 'node:test'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { READ_HISTORY_TOOL_NAME, PROVIDER_ID } from '../src/common/types.ts'
import { resolveEffectiveMcpToolPolicy } from '../src/common/mcp-tool-policy.ts'
import { ReverseMcpBridge } from '../src/mcp/server.ts'
import { createReadHistoryGate } from '../src/provider/read-history-gate.ts'
import { defineReadHistoryTool } from '../src/provider/read-history-tool.ts'

test('history reader pages recorded text losslessly, scoped only to the invoking agent', async () => {
  const session = {}, signal = new AbortController().signal
  const text = '中'.repeat(4095) + '🍉\r\nsecond page\n' + 'x'.repeat(4100)
  const tool = defineReadHistoryTool(async (s, seq) => s === session && seq === 12 ? text : undefined)
  const exec = { agent: { session }, signal } as ToolRunContext
  let offset = 0, joined = ''
  for (let n = 0; n < 4; n++) {
    const p = await tool.execute({ seq: 12, offset }, exec) as { text: string; nextOffset?: number }
    assert.ok(p.text.length <= 4096 && p.text.isWellFormed())
    assert.equal(p.text, text.slice(offset, offset + p.text.length))
    joined += p.text
    if (p.nextOffset === undefined) break
    assert.equal(p.nextOffset, offset + p.text.length); offset = p.nextOffset
  }
  assert.equal(joined, text)
  await assert.rejects(async () => tool.execute({ seq: 12, offset: 4096 }, exec), /offset/)
  await assert.rejects(async () => tool.execute({ seq: 12 }, { signal } as ToolRunContext), /current session/)
  await assert.rejects(async () => tool.execute({ seq: 12 }, { agent: { session: {} }, signal } as ToolRunContext), /No recoverable/)
  await assert.rejects(async () => tool.execute({ seq: -1 }, exec), /non-negative/)
  await assert.rejects(async () => tool.execute({ seq: 12 }, { ...exec, signal: AbortSignal.abort() }), /abort/i)
  const abort = new AbortController()
  const cancelled = defineReadHistoryTool(async (_session, _seq, signal) => {
    assert.equal(signal, abort.signal); abort.abort(); return text
  })
  await assert.rejects(async () => cancelled.execute({ seq: 12 }, { ...exec, signal: abort.signal }), /abort/i)
})

test('only the prepared native AGY step may excerpt, subject to the live bridge and tool scope at commit', async () => {
  const mirror = {}, reader = {}, modelSelection = { provider: PROVIDER_ID, model: 'a' }
  let previous = modelSelection, visible = true, bridge: object | undefined = {}, accepted = 0
  let onRead: (() => void) | undefined
  const agent = { session: { id: 's', requestHeader: () => ({ config: previous }) }, ctx: { get: () => ({ estimateMessage: () => 0 }) } }
  const step = { agent, modelSelection, signal: new AbortController().signal }
  const gate = createReadHistoryGate({ mirror, reader, bridge: () => bridge, toolsStillVisible: () => visible, warn: assert.fail },
    async (s, _meter, _signal, canCommit) => {
      assert.equal(s, agent.session); onRead?.(); if (canCommit?.()) accepted++; return 0
    })
  const assemble = (entries: object[] = [mirror, reader]) => gate.observe({ ...step, scope: agent, session: agent.session,
    toolStep: { agent, declares: def => entries.includes(def) } })
  await gate.before(step); assert.equal(accepted, 0) // previous header is not proof
  for (const list of [[reader], [mirror], [{}], []]) { assemble(list); await gate.before(step) }
  assert.equal(accepted, 0)
  previous = { provider: 'other', model: 'a' }; assemble(); await gate.before(step); previous = modelSelection
  assemble(); await gate.before({ ...step, modelSelection: { provider: PROVIDER_ID, model: 'b' } })
  bridge = undefined; assemble(); await gate.before(step); bridge = {}
  visible = false; assemble(); await gate.before(step); visible = true
  onRead = () => { bridge = {} }; assemble(); await gate.before(step)
  assert.equal(accepted, 0)
  onRead = undefined; assemble(); await gate.before(step); await gate.before(step); assert.equal(accepted, 1)
})

test('a recovery route is usable only after this bridge has published the matching eager or on-demand entry', async t => {
  const name = READ_HISTORY_TOOL_NAME
  let mode: 'eager' | 'lazy' | 'off' = 'lazy', offered = true
  const bridge = new ReverseMcpBridge({ listTools: () => offered ? [{ name }] : [],
    toolPolicy: () => resolveEffectiveMcpToolPolicy({ overrides: { [name]: mode } }),
    callTool: async (target, args) => ({ content: [{ type: 'text', text: `${target}:${args.seq}` }] }) })
  await bridge.start(); t.after(() => bridge.dispose())
  const http = bridge.getHttpMcpServerSpec()!
  const rpc = async (method: string, params?: unknown) => {
    const res = await fetch(http.url, { method: 'POST', headers: { ...Object.fromEntries(http.headers!.map(h => [h.name, h.value])),
      'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    return (await res.json()).result
  }
  assert.equal(bridge.offersReadHistory, false)
  await rpc('tools/list'); assert.equal(bridge.offersReadHistory, true)
  assert.equal((await rpc('tools/call', { name: 'dsh_call_tool', arguments: { name, arguments: { seq: 12 } } })).content[0].text, `${name}:12`)
  mode = 'off'; assert.equal(bridge.offersReadHistory, false)
  mode = 'eager'; assert.equal(bridge.offersReadHistory, false)
  await rpc('tools/list'); assert.equal(bridge.offersReadHistory, true)
  assert.equal((await rpc('tools/call', { name, arguments: { seq: 12 } })).content[0].text, `${name}:12`)
  offered = false; await rpc('tools/list'); assert.equal(bridge.offersReadHistory, false)
})
