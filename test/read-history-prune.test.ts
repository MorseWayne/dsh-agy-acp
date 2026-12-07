import assert from 'node:assert/strict'
import test from 'node:test'
import { pruneAgyReadHistory, readAgyReadHistory } from '../src/provider/read-history-prune.ts'
import { buildAuxiliaryPromptBlocks, buildPromptBlocks } from '../src/provider/prompt-builder.ts'

type RecordData = Record<string, any>
type Option = { surfaceOp: 'append' | { op: 'replace'; startSeq: number; endSeq: number }; sourceEventSeqs?: number[] }
type Input = [string, RecordData, Option?]
type Event = { type: string; seq: number; data: RecordData } & Partial<Option>
class Session {
  events: Event[] = []
  inheritedEventCount = 0
  surface = { nodes: [] as number[], contentGeneration: 0 }
  currentBatchPublication?: Event
  batches = 0
  reads = 0
  maxPage = 0
  onRead?: () => void
  rejectBatch = false
  projected = new Map<number, RecordData>()
  get seq() { return this.events.length }
  async readEvents(from: number, to: number) {
    this.reads += to - from; this.maxPage = Math.max(this.maxPage, to - from)
    const result = this.events.slice(from, to)
    this.onRead?.()
    return result
  }
  deriveEventMessage(e: Event) { return this.projected.get(e.seq) ?? e.data.message }
  log(type: string, data: RecordData, opt?: Option) {
    const e = { seq: this.seq, type, data, ...opt }
    if (opt?.surfaceOp === 'append') this.surface.nodes.push(e.seq)
    else if (opt) {
      const op = opt.surfaceOp as Exclude<Option['surfaceOp'], string>
      const start = this.surface.nodes.indexOf(op.startSeq), end = this.surface.nodes.indexOf(op.endSeq)
      assert.ok(start >= 0 && end >= start)
      this.surface.nodes.splice(start, end - start + 1, e.seq)
      this.surface.contentGeneration++
    }
    this.events.push(e)
    return e.seq
  }
  append(inputs: Input[]) {
    if (this.rejectBatch) throw new Error('atomic validation failed')
    this.batches++
    return inputs.map(args => this.events[this.log(...args)]!)
  }
  reopened() {
    const s = new Session()
    s.events = structuredClone(this.events); s.surface = structuredClone(this.surface)
    return s
  }
}
const APPEND = { surfaceOp: 'append' } as const
const LONG = '🥳'.repeat(768) + ' private middle ' + 'abcdefghijk'.repeat(256) + '🎈'.repeat(256)
const METER = { estimateMessage: () => 1234 }
interface Variation {
  assistantTool?: string; dispatchTool?: string; provider?: string; tool?: string; id?: string; wrongSource?: boolean
  resultStep?: number; interrupted?: boolean; msg?: RecordData; meta?: RecordData; error?: RecordData; inputTool?: string
}
function read(s: Session, text = LONG, v: Variation = {}) {
  const step = s.seq + 1, id = v.id ?? `agyacp:the-run:${step}`, name = v.assistantTool ?? 'agy_acp_tool'
  const args = JSON.stringify({ run: 'the-run', step, tool: v.inputTool ?? 'read_file', toolCallId: `tool-${step}` })
  const a = s.log('assistant/message', { turn: 1, step, message: { role: 'assistant', content: [{ type: 'tool-call', id, name, arguments: args }],
    id: `asst-${step}`, source: { kind: 'model', provider: v.provider ?? 'antigravity-acp', model: 'gemini' } }, stream: [], ...(v.interrupted ? { interrupted: true } : {}) }, APPEND)
  const c = s.log('tool/call', { turn: 1, step, callId: id, name: v.dispatchTool ?? name, arguments: args })
  const r = s.log('tool/result', { turn: 1, step: v.resultStep ?? step,
    message: { role: 'tool', source: { kind: 'tool', callId: id }, id: `msg-${step}`, toolCallId: id, content: [{ type: 'text', text }], isError: false, ...v.msg },
    meta: { tool: v.tool ?? 'read_file', isError: false, output: 'different private presentation-only payload', ...v.meta }, ...v.error && { error: v.error },
  }, { ...APPEND, sourceEventSeqs: [v.wrongSource ? a : c] })
  return r
}
function retain(s: Session, n = 20) { return Array.from({ length: n }, () => read(s, 'short')) }
function replace(s: Session, from: number, text: string) {
  const prev = s.events[from]!
  return s.log('tool/result', { ...prev.data, message: { ...prev.data.message, content: [{ type: 'text', text }] } },
    { surfaceOp: { op: 'replace', startSeq: from, endSeq: from }, sourceEventSeqs: [from] })
}

test('protects the last 20 successes including short reads; authentic, atomic price + single-node replacement', async () => {
  const s = new Session(), old = read(s), border = read(s, '🦋'.repeat(2048)), recent = read(s)
  retain(s, 19)
  const before = s.seq, surface = [...s.surface.nodes]
  assert.equal(await readAgyReadHistory(s, old), undefined)
  assert.equal(await pruneAgyReadHistory(s, METER), 1)
  assert.equal(s.seq, before + 2); assert.equal(s.batches, 1)
  const price = s.events[before]!, replaced = s.events[before + 1]!, original = s.events[old]!
  assert.equal(price.type, 'compaction/prune'); assert.deepEqual(price.data, { shadowedRange: { start: old, end: old }, shadowedSeqs: [old], shadowedTokenCount: 1234 })
  assert.deepEqual(replaced.surfaceOp, { op: 'replace', startSeq: old, endSeq: old }); assert.deepEqual(replaced.sourceEventSeqs, [old])
  assert.deepEqual(replaced.data.meta, original.data.meta)
  assert.deepEqual(s.surface.nodes, surface.map(n => n === old ? replaced.seq : n)); assert.ok(s.surface.nodes.includes(border)); assert.ok(s.surface.nodes.includes(recent))
  const { content, ...fields } = replaced.data.message, { content: source, ...beforeFields } = original.data.message
  assert.deepEqual(fields, beforeFields); assert.equal(content.length, 1); assert.ok(content[0].text.includes('🥳'.repeat(768))); assert.ok(content[0].text.endsWith('🎈'.repeat(256)))
  for (const blocks of [buildAuxiliaryPromptBlocks([{ role: 'tool', content }]), buildPromptBlocks([{ role: 'tool', content }], true)]) {
    assert.match(JSON.stringify(blocks).replaceAll('\\"', '"'), /agy_read_history\(\{"seq":2\}\)/)
  }
  assert.match(content[0].text, /agy_read_history\(\{"seq":2\}\)/); assert.match(content[0].text, /dsh_call_tool/); assert.doesNotMatch(content[0].text, /private/)
  assert.equal(source[0].text, LONG); assert.equal(await readAgyReadHistory(s, old), LONG)
  assert.equal(await readAgyReadHistory(s, recent), undefined); assert.equal(await readAgyReadHistory(s, replaced.seq), undefined)
  s.reads = 0; assert.equal(await pruneAgyReadHistory(s, METER), 0); assert.equal(s.reads, 0)
  const fork = s.reopened(); fork.inheritedEventCount = fork.seq; assert.equal(await readAgyReadHistory(fork, old), LONG)
  fork.reads = 0; assert.equal(await readAgyReadHistory(fork, old), LONG); assert.equal(fork.reads, 2)
  const other = new Session(); read(other, 'wrong text'); assert.equal(await readAgyReadHistory(other, old), undefined)
  const neverIssued = new Session(); read(neverIssued); neverIssued.inheritedEventCount = neverIssued.seq; retain(neverIssued)
  assert.equal(await pruneAgyReadHistory(neverIssued, METER), 0)
})

test('rejects false provenance, non-read tools, rich, aborted, failed, uncertain and unpaired results', async () => {
  const s = new Session()
  const excluded = [
    { assistantTool: 'real_mcp_read' }, { assistantTool: 'run_code' }, { dispatchTool: 'other' }, { provider: 'other' },
    { id: 'ordinary-id' }, { wrongSource: true }, { resultStep: 9999 }, { interrupted: true }, { inputTool: 'edit' },
    { tool: 'read_file_other' }, { meta: { isError: undefined } }, { meta: { stopped: true } }, { meta: { isError: true } },
    { msg: { isError: true } }, { msg: { source: { kind: 'tool', callId: 'wrong' } } }, { error: { code: 'UNKNOWN' } },
    { msg: { content: [{ type: 'text', text: LONG }, { type: 'image', attachment: {} }] } },
    { msg: { content: [{ type: 'text', text: LONG }, { type: 'text', text: LONG }] } },
  ].map(v => read(s, LONG, v))
  excluded.push(read(s, 'Aborted waiting for tool completion. ' + LONG))
  const valid = read(s, LONG, { inputTool: 'tool' }); retain(s)
  assert.equal(await pruneAgyReadHistory(s, METER), 1); assert.ok(!s.surface.nodes.includes(valid))
  for (const n of excluded) { assert.ok(s.surface.nodes.includes(n)); assert.equal(await readAgyReadHistory(s, n), undefined) }
})

test('respects summaries, preexisting foreign prunes, and a projected body different from the stored event', async () => {
  const s = new Session(), hidden = read(s), foreign = read(s), projected = read(s), projectedOrigin = read(s)
  s.log('user/message', { role: 'user', content: [{ type: 'text', text: 'summary' }] },
    { surfaceOp: { op: 'replace', startSeq: hidden - 2, endSeq: hidden }, sourceEventSeqs: [hidden - 2, hidden] })
  const trimmed = replace(s, foreign, 'already privately transformed ' + LONG)
  s.projected.set(projected, { ...s.events[projected]!.data.message, content: [{ type: 'text', text: 'public version '.repeat(256) }] })
  const msg = s.events[projectedOrigin]!.data.message
  s.projected.set(projectedOrigin, { ...msg, source: { ...msg.source, transformed: true } })
  retain(s)
  assert.equal(await pruneAgyReadHistory(s, METER), 0); assert.ok(s.surface.nodes.includes(trimmed))
  for (const n of [hidden, foreign, trimmed, projected, projectedOrigin]) assert.equal(await readAgyReadHistory(s, n), undefined)
})

test('fail closed on lock, publication, missing capabilities, concurrent surface/log changes, cancellation or lost tool access', async () => {
  const s = new Session(); read(s); retain(s)
  assert.equal(await pruneAgyReadHistory({}, METER), 0); assert.equal(await pruneAgyReadHistory(s, undefined), 0)
  s.currentBatchPublication = s.events[0]; assert.equal(await pruneAgyReadHistory(s, METER), 0); s.currentBatchPublication = undefined
  s.log('compaction/prune', { shadowedRange: { start: 2, end: 2 }, shadowedSeqs: [2], shadowedTokenCount: 7 })
  assert.equal(await pruneAgyReadHistory(s, METER), 0)
  s.log('compaction/start', {}); assert.equal(await pruneAgyReadHistory(s, METER), 0)
  s.log('compaction/end', {}); s.onRead = () => { s.onRead = undefined; s.log('compaction/start', {}) }
  assert.equal(await pruneAgyReadHistory(s, METER), 0); assert.equal(await pruneAgyReadHistory(s, METER), 0)
  s.log('session/end-seed', {}); const controller = new AbortController()
  s.onRead = () => { s.onRead = undefined; controller.abort() }; assert.equal(await pruneAgyReadHistory(s, METER, controller.signal), 0)
  let allowed = true; s.onRead = () => { s.onRead = undefined; allowed = false }
  assert.equal(await pruneAgyReadHistory(s, METER, undefined, () => allowed), 0)
  assert.equal(await pruneAgyReadHistory(s, { estimateMessage: () => NaN }), 0)
  s.rejectBatch = true; const originalEnd = s.seq; await assert.rejects(pruneAgyReadHistory(s, METER), /atomic validation failed/)
  assert.equal(s.seq, originalEnd); assert.equal(s.batches, 0); s.rejectBatch = false
  assert.deepEqual(await Promise.all([pruneAgyReadHistory(s, METER), pruneAgyReadHistory(s, METER)]), [1, 0])
})

test('authenticates issued replacement, exact full body and target identity on a cold read', async () => {
  const s = new Session(), original = read(s); retain(s); await pruneAgyReadHistory(s, METER)
  const forged = s.reopened(); forged.events[original]!.data.message.content[0].text = LONG.replace(' private middle ', ' secret altered ')
  assert.equal(await readAgyReadHistory(forged, original), undefined)
  const noPrice = s.reopened(); noPrice.events[noPrice.seq - 2]!.data.shadowedSeqs = [0]; assert.equal(await readAgyReadHistory(noPrice, original), undefined)
  const wrongCall = s.reopened(); wrongCall.events[original - 1]!.data.name = 'real_mcp'; assert.equal(await readAgyReadHistory(wrongCall, original), undefined)
  const wrongIdentity = s.reopened(); wrongIdentity.events.at(-1)!.data.message.id = 'other'; assert.equal(await readAgyReadHistory(wrongIdentity, original), undefined)
  const foreign = replace(s, s.events.at(-1)!.seq, 'newer replacement'); assert.equal(await readAgyReadHistory(s, original), LONG)
  assert.equal(await readAgyReadHistory(s, foreign), undefined); assert.ok(s.surface.nodes.includes(foreign))
})

test('amortizes a cold log in bounded pages and caps per-step writes', async () => {
  const s = new Session(); for (let n = 0; n < 1100; n++) s.log('step/end', { turn: 0, step: n })
  for (let n = 0; n < 25; n++) read(s); retain(s)
  assert.equal(await readAgyReadHistory(s, 299), undefined); assert.equal(s.reads, 1); s.reads = 0
  assert.equal(await pruneAgyReadHistory(s, METER), 0); assert.equal(s.reads, 1024); assert.ok(s.maxPage <= 64)
  assert.equal(await pruneAgyReadHistory(s, METER), 16); assert.equal(await pruneAgyReadHistory(s, METER), 9)
  assert.equal(s.batches, 2); s.reads = 0; assert.equal(await pruneAgyReadHistory(s, METER), 0); assert.equal(s.reads, 0)
  const cold = s.reopened(), ctl = new AbortController()
  cold.onRead = () => { if (cold.reads >= 16) ctl.abort() }
  assert.equal(await readAgyReadHistory(cold, 1102, ctl.signal), undefined); assert.ok(cold.reads <= 66)
})
