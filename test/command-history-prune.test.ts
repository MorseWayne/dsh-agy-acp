import assert from 'node:assert/strict'
import test from 'node:test'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { pruneAgyReadHistory, readAgyReadHistory } from '../src/provider/read-history-prune.ts'
import { defineReadHistoryTool } from '../src/provider/read-history-tool.ts'
import { buildAuxiliaryPromptBlocks, buildPromptBlocks } from '../src/provider/prompt-builder.ts'

type RecordData = Record<string, any>
type Option = { surfaceOp: 'append' | { op: 'replace'; startSeq: number; endSeq: number }; sourceEventSeqs?: number[] }
type Input = [string, RecordData, Option?]
type Event = { type: string; seq: number; data: RecordData } & Partial<Option>

const APPEND = { surfaceOp: 'append' } as const
const METER = { estimateMessage: (msg: unknown) => Math.ceil(((msg as RecordData).content[0].text as string).length / 4) + 8 }
const LONG_CMD = '🚀'.repeat(512) + ' secret middle command output ' + 'line-output-'.repeat(260) + '🏁'.repeat(512)
const LONG_READ = '📘'.repeat(768) + ' middle read body ' + 'read-body-'.repeat(260) + '📗'.repeat(256)
const HOST_MARK = '\n\n[... tool result middle pruned ...]\n\n'
const HOST_HEAD = 'h'.repeat(4095) + '🍉'
const HOST_TAIL = '🌙' + 't'.repeat(1023)
const HOST_ORIGINAL = HOST_HEAD + 'HOST_DROPPED_SECRET' + '字'.repeat(4000) + HOST_TAIL
const HOST_VISIBLE = HOST_HEAD + HOST_MARK + HOST_TAIL

class Session {
  events: Event[] = []
  inheritedEventCount = 0
  surface = { nodes: [] as number[], contentGeneration: 0 }
  currentBatchPublication?: Event
  get seq() { return this.events.length }
  async readEvents(from: number, to: number) { return this.events.slice(from, to) }
  deriveEventMessage(e: Event) { return e.data.message }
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
  append(inputs: Input[]) { return inputs.map(args => this.events[this.log(...args)]!) }
  cold() {
    const s = new Session()
    s.events = structuredClone(this.events)
    s.surface = structuredClone(this.surface)
    s.inheritedEventCount = this.inheritedEventCount
    return s
  }
}

function addMcpBash(s: Session, text = LONG_CMD, opts: {
  provider?: string; id?: string; assistantName?: string; dispatchName?: string;
  meta?: RecordData; isError?: boolean; error?: RecordData; extraBlocks?: RecordData[];
} = {}) {
  const step = s.seq + 1
  const id = opts.id ?? `agyacp:cmd-run:${step}`
  const assistantName = opts.assistantName ?? 'bash'
  const dispatchName = opts.dispatchName ?? assistantName
  const args = JSON.stringify({ command: 'npm test', description: 'Run tests' })
  s.log('assistant/message', {
    turn: 1, step, stream: [],
    message: {
      role: 'assistant', id: `asst-${step}`,
      source: { kind: 'model', provider: opts.provider ?? 'antigravity-acp', model: 'gemini-4-neon' },
      content: [{ type: 'tool-call', id, name: assistantName, arguments: args }],
    },
  }, APPEND)
  const call = s.log('tool/call', { turn: 1, step, callId: id, name: dispatchName, arguments: args })
  return s.log('tool/result', {
    turn: 1, step,
    meta: opts.meta ?? { cwd: '/workspace' },
    message: {
      role: 'tool', id: `msg-${step}`,
      source: { kind: 'tool', callId: id },
      toolCallId: id,
      content: [{ type: 'text', text }, ...(opts.extraBlocks ?? [])],
      isError: opts.isError ?? false,
    },
    ...(opts.error ? { error: opts.error } : {}),
  }, { ...APPEND, sourceEventSeqs: [call] })
}

function addMirrorRunCommand(s: Session, text = LONG_CMD, opts: { inputTool?: string; meta?: RecordData } = {}) {
  const step = s.seq + 1
  const id = `agyacp:cmd-run:${step}`
  const args = JSON.stringify({ run: 'cmd-run', step, tool: opts.inputTool ?? 'run_command' })
  s.log('assistant/message', {
    turn: 1, step, stream: [],
    message: {
      role: 'assistant', id: `asst-${step}`,
      source: { kind: 'model', provider: 'antigravity-acp', model: 'gemini-4-neon' },
      content: [{ type: 'tool-call', id, name: 'agy_acp_tool', arguments: args }],
    },
  }, APPEND)
  const call = s.log('tool/call', { turn: 1, step, callId: id, name: 'agy_acp_tool', arguments: args })
  return s.log('tool/result', {
    turn: 1, step,
    meta: { tool: 'run_command', isError: false, exitCode: 0, output: 'private-sidecar', ...opts.meta },
    message: {
      role: 'tool', id: `msg-${step}`,
      source: { kind: 'tool', callId: id },
      toolCallId: id,
      content: [{ type: 'text', text }],
      isError: false,
    },
  }, { ...APPEND, sourceEventSeqs: [call] })
}

function addMirrorRead(s: Session, text = LONG_READ) {
  const step = s.seq + 1
  const id = `agyacp:read-run:${step}`
  const args = JSON.stringify({ run: 'read-run', step, tool: 'read_file' })
  s.log('assistant/message', {
    turn: 1, step, stream: [],
    message: {
      role: 'assistant', id: `asst-${step}`,
      source: { kind: 'model', provider: 'antigravity-acp', model: 'gemini-4-neon' },
      content: [{ type: 'tool-call', id, name: 'agy_acp_tool', arguments: args }],
    },
  }, APPEND)
  const call = s.log('tool/call', { turn: 1, step, callId: id, name: 'agy_acp_tool', arguments: args })
  return s.log('tool/result', {
    turn: 1, step,
    meta: { tool: 'read_file', isError: false },
    message: {
      role: 'tool', id: `msg-${step}`,
      source: { kind: 'tool', callId: id },
      toolCallId: id,
      content: [{ type: 'text', text }],
      isError: false,
    },
  }, { ...APPEND, sourceEventSeqs: [call] })
}

test('excerpts older AGY bash and run_command outputs with an independent 12-result window and 512/512 head-tail', async () => {
  const s = new Session()
  const oldRead = addMirrorRead(s, LONG_READ)
  const oldBash = addMcpBash(s, LONG_CMD)
  const oldRunCmd = addMirrorRunCommand(s, LONG_CMD, { inputTool: 'tool' })
  const borderBash = addMcpBash(s, 'x'.repeat(2048))
  // 11 more commands -> total 14 commands: oldBash + oldRunCmd age out (>12); borderBash is <=2048.
  // oldRead is still the only read (<=20), proving read and command windows are independent.
  for (let i = 0; i < 11; i++) addMcpBash(s, `short cmd ${i}`)

  assert.equal(await pruneAgyReadHistory(s, METER), 2)
  assert.ok(s.surface.nodes.includes(oldRead), 'command traffic must not evict read_file window')
  assert.ok(s.surface.nodes.includes(borderBash), '2048-char command stays intact')
  assert.ok(!s.surface.nodes.includes(oldBash))
  assert.ok(!s.surface.nodes.includes(oldRunCmd))

  const replacedBash = s.events.find(e => e.type === 'tool/result' && e.sourceEventSeqs?.[0] === oldBash)!
  const bashExcerpt = replacedBash.data.message.content[0].text as string
  assert.match(bashExcerpt, /^\[AGY command history v1; sha256=[0-9a-f]{64}; recover with agy_read_history\(\{"seq":\d+\}\)\./)
  assert.ok(bashExcerpt.includes('🚀'.repeat(512)))
  assert.ok(bashExcerpt.endsWith('🏁'.repeat(512)))
  assert.doesNotMatch(bashExcerpt, /secret middle command output/)
  for (const blocks of [
    buildAuxiliaryPromptBlocks([{ role: 'tool', content: replacedBash.data.message.content }]),
    buildPromptBlocks([{ role: 'tool', content: replacedBash.data.message.content }], true),
  ]) {
    assert.match(JSON.stringify(blocks).replaceAll('\\"', '"'), new RegExp(`agy_read_history\\(\\{"seq":${oldBash}\\}\\)`))
  }

  // Both hot and cold lookups recover the exact full output losslessly via agy_read_history.
  const tool = defineReadHistoryTool()
  for (const target of [s, s.cold()]) {
    assert.equal(await readAgyReadHistory(target, oldBash), LONG_CMD)
    assert.equal(await readAgyReadHistory(target, oldRunCmd), LONG_CMD)
    assert.equal(await readAgyReadHistory(target, oldRead), undefined)

    const exec = { agent: { session: target }, signal: new AbortController().signal } as unknown as ToolRunContext
    let offset = 0
    let joined = ''
    for (let page = 0; page < 5; page++) {
      const res = await tool.execute({ seq: oldBash, offset }, exec) as { text: string; nextOffset?: number }
      joined += res.text
      if (res.nextOffset === undefined) break
      offset = res.nextOffset
    }
    assert.equal(joined, LONG_CMD)
  }
})

test('rejects foreign, non-ACP-ID, failed, stopped, or mismatched bash/run_command results', async () => {
  const s = new Session()
  const excluded = [
    addMcpBash(s, LONG_CMD, { provider: 'aisub2api' }),
    addMcpBash(s, LONG_CMD, { id: 'ordinary-bash-id' }),
    addMcpBash(s, LONG_CMD, { dispatchName: 'other_tool' }),
    addMcpBash(s, LONG_CMD, { isError: true }),
    addMcpBash(s, LONG_CMD, { error: { code: 'EXEC_FAILED' } }),
    addMcpBash(s, LONG_CMD, { meta: { isError: true } }),
    addMcpBash(s, LONG_CMD, { meta: { stopped: true } }),
    addMcpBash(s, LONG_CMD, { meta: { signal: 'SIGTERM' } }),
    addMcpBash(s, LONG_CMD, { meta: { exitCode: 1 } }),
    addMcpBash(s, LONG_CMD, { meta: { tool: 'read_file' } }),
    addMcpBash(s, LONG_CMD, { extraBlocks: [{ type: 'image', attachment: {} }] }),
    addMirrorRunCommand(s, LONG_CMD, { meta: { isError: undefined } }),
    addMirrorRunCommand(s, LONG_CMD, { meta: { exitCode: 2 } }),
  ]
  for (let i = 0; i < 12; i++) addMcpBash(s, `ok ${i}`)

  assert.equal(await pruneAgyReadHistory(s, METER), 0)
  for (const seq of excluded) {
    assert.ok(s.surface.nodes.includes(seq), `excluded seq=${seq} should remain untouched`)
    assert.equal(await readAgyReadHistory(s, seq), undefined)
  }
})

test('second-stage host-pruned bash output issues v2 command excerpt and only discloses host-retained text', async () => {
  const s = new Session()
  const aSeq = addMcpBash(s, HOST_ORIGINAL)
  for (let i = 0; i < 12; i++) addMcpBash(s, `recent ${i}`)
  const a = s.events[aSeq]!
  s.log('compaction/prune', {
    shadowedRange: { start: aSeq, end: aSeq },
    shadowedSeqs: [aSeq],
    shadowedTokenCount: METER.estimateMessage(a.data.message),
  })
  const bData = structuredClone(a.data)
  bData.message.content[0].text = HOST_VISIBLE
  const bSeq = s.log('tool/result', bData, { surfaceOp: { op: 'replace', startSeq: aSeq, endSeq: aSeq }, sourceEventSeqs: [aSeq] })

  assert.equal(await pruneAgyReadHistory(s, METER), 1)
  const c = s.events.at(-1)!
  const displayed = c.data.message.content[0].text as string
  assert.match(displayed, /^\[AGY command history v2; sha256=/)
  assert.doesNotMatch(displayed, /HOST_DROPPED_SECRET/)

  for (const target of [s, s.cold()]) {
    assert.equal(await readAgyReadHistory(target, aSeq), undefined)
    assert.equal(await readAgyReadHistory(target, bSeq), HOST_VISIBLE)
  }
})
