import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { pruneAgyReadHistory } from '../src/provider/read-history-prune.ts'
import { defineReadHistoryTool } from '../src/provider/read-history-tool.ts'

// Independent alpha.4 wire fixtures. B is already a lossy disclosure boundary:
// the only text the reader may return for B is precisely the body of B.
const MARK = '\n\n[... tool result middle pruned ...]\n\n'
const HEAD = 'a'.repeat(4095) + '🍉'
const TAIL = '🌙' + 'z'.repeat(1023)
const SECRET = 'REMOVED_BY_THE_HOST'
const PRIVATE_META = 'FOR_PRESENTATION_ONLY'
const ORIGINAL = HEAD + SECRET + '中'.repeat(4000) + TAIL
const VISIBLE = HEAD + MARK + TAIL
const V1 = '[AGY read history v1; sha256='

type Data = Record<string, any>
type Intent = { surfaceOp: 'append' | { op: 'replace'; startSeq: number; endSeq: number }; sourceEventSeqs?: number[] }
type Input = [string, Data, Intent?]
type Entry = Partial<Intent> & { type: string; data: Data; seq: number; time: number }
const append: Intent = { surfaceOp: 'append' }
// alpha.4 default single-text price includes four block + four role tokens.
const meter = { estimateMessage: (msg: unknown) => Math.ceil(((msg as Data).content[0].text as string).length / 4) + 8 }

class Log {
  history: Entry[] = []
  surface = { nodes: [] as number[], contentGeneration: 0 }
  inheritedEventCount = 0
  currentBatchPublication = undefined
  get seq() { return this.history.length }
  async readEvents(start: number, end: number) { return this.history.slice(start, end) }
  deriveEventMessage(e: Entry) { return e.data.message }
  append(batch: Input[]) { return batch.map(row => this.add(...row)) }
  add(type: string, data: Data, intent?: Intent) {
    const e: Entry = { type, data, seq: this.seq, time: 1_700_000_000_000 + this.seq, ...intent }
    const op = intent?.surfaceOp
    if (op === 'append') this.surface.nodes.push(e.seq)
    else if (op) {
      assert.equal(op.startSeq, op.endSeq)
      const index = this.surface.nodes.indexOf(op.startSeq)
      assert.notEqual(index, -1)
      this.surface.nodes[index] = e.seq
      this.surface.contentGeneration++
    }
    this.history.push(e)
    return e
  }
  cold() {
    const s = new Log()
    s.history = structuredClone(this.history); s.surface = structuredClone(this.surface)
    s.inheritedEventCount = this.inheritedEventCount
    return s
  }
}

function read(s: Log, text: string) {
  const step = s.seq + 1, id = `agyacp:test:${step}`, name = 'agy_acp_tool'
  const args = JSON.stringify({ run: 'test', step, tool: 'read_file' })
  s.add('assistant/message', { turn: 1, step, stream: [], message: { role: 'assistant', id: `asst-${step}`,
    source: { kind: 'model', provider: 'antigravity-acp', model: 'fixture' }, content: [{ type: 'tool-call', id, name, arguments: args }] } }, append)
  const call = s.add('tool/call', { turn: 1, step, callId: id, name, arguments: args })
  return s.add('tool/result', { turn: 1, step, meta: { tool: 'read_file', isError: false, output: PRIVATE_META },
    message: { role: 'tool', id: `result-${step}`, source: { kind: 'tool', callId: id }, toolCallId: id,
      content: [{ type: 'text', text }] } }, { ...append, sourceEventSeqs: [call.seq] })
}
function replace(s: Log, previous: Entry, text: string, interleave = false) {
  const at = previous.seq
  s.add('compaction/prune', { shadowedRange: { start: at, end: at }, shadowedSeqs: [at], shadowedTokenCount: meter.estimateMessage(previous.data.message) })
  if (interleave) s.add('fixture/unrelated', {})
  const data = structuredClone(previous.data)
  data.message.content[0].text = text
  return s.add('tool/result', data, { surfaceOp: { op: 'replace', startSeq: at, endSeq: at }, sourceEventSeqs: [at] })
}
function example(recent = 20, text = ORIGINAL, displayed = VISIBLE) {
  const s = new Log(), a = read(s, text)
  for (let n = 0; n < recent; n++) read(s, `short read ${n}`)
  // The host appends B *after* newer reads. The window is by surface position, not seq.
  const b = replace(s, a, displayed), price = s.history[b.seq - 1]!
  return { s, a, b, price }
}
const reader = defineReadHistoryTool()
function page(s: Log, seq: number, offset = 0) {
  return reader.execute({ seq, offset }, { signal: new AbortController().signal,
    agent: { session: s, ctx: { get: (name: string) => name === 'tokenMeter' ? meter : undefined } },
  } as unknown as ToolRunContext) as Promise<{ text: string; nextOffset?: number }>
}
async function inaccessible(s: Log, ...seqs: number[]) {
  for (const at of seqs) await assert.rejects(page(s, at), /No recoverable AGY read excerpt/, `unexpected access to seq=${at}`)
}

test('a second-stage read excerpt authorizes exactly the visible host body, across paged and cold reads', async () => {
  const { s, a, b, price } = example(19)
  await inaccessible(s, a.seq, b.seq)
  assert.equal(await pruneAgyReadHistory(s, meter), 0, 'one replaced read + 19 successes still fit in the recent window')
  const retained = read(s, 'newest read'), before = s.seq, beforeSurface = [...s.surface.nodes]
  assert.equal(await pruneAgyReadHistory(s, meter), 1)
  assert.equal(s.seq, before + 2)
  const [cost, c] = s.history.slice(before) as [Entry, Entry]
  assert.equal(cost.type, 'compaction/prune'); assert.deepEqual(cost.data, { shadowedRange: { start: b.seq, end: b.seq }, shadowedSeqs: [b.seq], shadowedTokenCount: meter.estimateMessage(b.data.message) })
  assert.deepEqual(c.sourceEventSeqs, [b.seq]); assert.deepEqual(c.surfaceOp, { op: 'replace', startSeq: b.seq, endSeq: b.seq })
  assert.deepEqual(s.surface.nodes, beforeSurface.map(n => n === b.seq ? c.seq : n))
  const expectedData = structuredClone(b.data), displayed = c.data.message.content[0].text
  expectedData.message.content[0].text = displayed; assert.deepEqual(c.data, expectedData)
  assert.match(displayed, /^\[AGY read history v2; sha256=/)
  assert.ok(displayed.length < VISIBLE.length); assert.match(displayed, new RegExp(`agy_read_history\\(\\{"seq":${b.seq}\\}`)); assert.doesNotMatch(displayed, /REMOVED_BY_THE_HOST|FOR_PRESENTATION_ONLY/)
  assert.equal(a.data.message.content[0].text, ORIGINAL); assert.equal(b.data.message.content[0].text, VISIBLE)
  for (const history of [s, s.cold()]) {
    await inaccessible(history, a.seq, c.seq, price.seq, cost.seq, retained.seq)
    const first = await page(history, b.seq); assert.equal(first.text, 'a'.repeat(4095)); assert.equal(first.nextOffset, first.text.length)
    await assert.rejects(page(history, b.seq, 4096), /offset/)
    const second = await page(history, b.seq, first.nextOffset); assert.equal(second.nextOffset, undefined)
    const result = first.text + second.text
    assert.equal(result, VISIBLE); assert.ok(result.includes(MARK)); assert.doesNotMatch(result, /REMOVED_BY_THE_HOST|FOR_PRESENTATION_ONLY/)
    assert.equal(await pruneAgyReadHistory(history, meter), 0); assert.equal(history.seq, before + 2)
  }
})

test('only a single, exact host prune of a successful native read can become a source', async () => {
  const mutations: Record<string, (f: ReturnType<typeof example>) => void> = {
    'missing price': ({ price }) => { price.type = 'fixture/foreign' },
    'negative price': ({ price }) => { price.data.shadowedTokenCount = -1 },
    'positive but incorrect price': ({ price }) => { price.data.shadowedTokenCount++ },
    'wrong price target': ({ price, b }) => { price.data.shadowedSeqs = [b.seq] },
    'alleged source does not match replaced node': ({ b, a }) => { b.sourceEventSeqs = [a.seq - 1] },
    'different turn': ({ b }) => { b.data.turn++ },
    'different step': ({ b }) => { b.data.step++ },
    'different call ID': ({ b }) => { b.data.message.toolCallId = b.data.message.source.callId = 'agyacp:test:999' },
    'different message identity': ({ b }) => { b.data.message.id += '!' },
    'failed original': ({ a }) => { a.data.meta.isError = true },
    'failed replacement': ({ b }) => { b.data.message.isError = true },
    'not a native call': ({ s, a }) => { s.history[a.seq - 1]!.data.name = 'read_file' },
    'bare AGY read_file name is not provenance': ({ s }) => { s.history[0]!.data.message.source.provider = 'other' },
    'modified presentation meta': ({ b }) => { b.data.meta.output = 'another private payload' },
    'added non-body field': ({ b }) => { b.data.message.content[0].private = 'not part of the text' },
    'similar but noncanonical marker': ({ b }) => { b.data.message.content[0].text = HEAD + MARK.trim() + TAIL },
    'fake retained head': ({ b }) => { b.data.message.content[0].text = 'X' + VISIBLE.slice(1) },
    'fake retained tail': ({ b }) => { b.data.message.content[0].text = VISIBLE.slice(0, -1) + 'X' },
    'second third-party rewrite after otherwise canonical B': ({ s, b }) => { replace(s, b, VISIBLE) },
  }
  for (const [reason, change] of Object.entries(mutations)) {
    const f = example(); change(f); const before = f.s.seq
    assert.equal(await pruneAgyReadHistory(f.s, meter), 0, reason); assert.equal(f.s.seq, before, reason)
    await inaccessible(f.s.cold(), f.a.seq, f.b.seq, f.s.seq - 1)
  }
})

test('the host cutoff counts code points; matched timestamps cannot replace adjacency or pricing', async () => {
  const atLimit = HEAD + '中'.repeat(3072) + TAIL
  assert.equal([...atLimit].length, 8192); assert.ok(atLimit.length > 8192)
  for (const [body, expected] of [[atLimit, 0], [atLimit + '!', 1]] as const) {
    const retained = HEAD + MARK + Array.from(body).slice(-1024).join('')
    const { s } = example(20, body, retained)
    assert.equal(await pruneAgyReadHistory(s, meter), expected)
  }
  const s = new Log(), a = read(s, ORIGINAL)
  for (let n = 0; n < 20; n++) read(s, 'recent')
  const b = replace(s, a, VISIBLE, true)
  for (const e of s.history.slice(-3)) e.time = b.time
  assert.equal(await pruneAgyReadHistory(s, meter), 0)
  await inaccessible(s.cold(), b.seq, a.seq)
})

test('cold lookup validates both links before disclosing a previously issued host-stage page', async () => {
  const { s, a, b } = example()
  assert.equal(await pruneAgyReadHistory(s, meter), 1)
  const c = s.seq - 1
  const mutations: Record<string, (e: Entry[]) => void> = {
    'wrong positive first shadow price': es => { es[b.seq - 1]!.data.shadowedTokenCount++ },
    'wrong positive second shadow price': es => { es[c - 1]!.data.shadowedTokenCount++ },
    'original assistant from a foreign provider': es => { es[0]!.data.message.source.provider = 'other' },
    'B no longer matches the original head': es => { es[a.seq]!.data.message.content[0].text = 'X' + ORIGINAL.slice(1) },
    'B reveals the suppressed middle': es => { es[b.seq]!.data.message.content[0].text = ORIGINAL },
    'C claims A rather than B': es => { es[c]!.sourceEventSeqs = [a.seq] },
    'C price not adjacent': es => { es[c - 1]!.type = 'foreign/event' },
    'C is a different receipt': es => { es[c]!.data.message.id += '-foreign' },
    'C has a different output sidecar': es => { es[c]!.data.meta.output = 'changed' },
    'C fingerprint intact but text not issued': es => { es[c]!.data.message.content[0].text += 'x' },
  }
  for (const [label, tamper] of Object.entries(mutations)) {
    const cold = s.cold(); tamper(cold.history)
    await assert.rejects(page(cold, b.seq), /No recoverable AGY read excerpt/, label)
    await inaccessible(cold, a.seq, c)
  }
})

test('cold replay supports previously issued v1 append-result locators without granting their neighbours', async () => {
  const s = new Log(), oldText = 'Q'.repeat(2100), a = read(s, oldText)
  for (let n = 0; n < 20; n++) read(s, 'short')
  const hash = createHash('sha256').update(oldText, 'utf16le').digest('hex')
  const published = `${V1}${hash}; recover with agy_read_history({"seq":${a.seq}}). If on demand: dsh_call_tool({"name":"agy_read_history","arguments":{"seq":${a.seq}}}).]\n${'Q'.repeat(768)}\n[… middle omitted …]\n${'Q'.repeat(256)}`
  const c = replace(s, a, published), cold = s.cold()
  assert.deepEqual(await page(cold, a.seq), { text: oldText }); await inaccessible(cold, a.seq - 1, c.seq)
})
