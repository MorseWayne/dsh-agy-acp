import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createAssistantMessage, createToolResultMessage, createUserMessage, type Message, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { AcpClient, AcpRpcError } from '../src/acp/client.ts'
import { isCorruptedThoughtSignatureRpc } from '../src/acp/turn-outcome.ts'
import { resolveConfig } from '../src/common/config.ts'
import { MIRROR_TOOL_NAME, PROVIDER_ID } from '../src/common/types.ts'
import { AcpAdapter } from '../src/provider/adapter.ts'
import { buildPromptBlocks, latestCompactionId, type PromptMessage } from '../src/provider/prompt-builder.ts'
import { AcpRunStore } from '../src/provider/run-store.ts'
import { SessionIndex } from '../src/runtime/session-index.ts'
import { AcpSessionPool } from '../src/runtime/session-pool.ts'
import { fixtureAssistant, fixtureSession, fixtureUser } from './fixtures/messages.ts'
import { createFixtureAccountProvider, fakeHost } from './fixtures/session-policy.ts'

const binary = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url))
const sessionId = fixtureSession('offline-continuity')
const model = 'gemini-4-neon'

function harness(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'agy-continuity-'))
  const cfg = resolveConfig({ enabled: true, requestTimeoutMs: 5000 })
  const accounts = createFixtureAccountProvider({ FAKE_SESSION_STORE_FILE: path.join(dir, 'fake-native.json'), HOME: dir })
  const index = new SessionIndex({ filePath: path.join(dir, 'index.json') })
  const pool = new AcpSessionPool({ ...fakeHost, accountProvider: accounts, sessionIndex: index, getConfig: () => cfg, resolveBin: () => binary })
  const runs = new AcpRunStore()
  const adapter = new AcpAdapter({ pool, runs, getConfig: () => cfg })
  t.after(() => { pool.dispose(); rmSync(dir, { recursive: true, force: true }) })
  const prompts = t.mock.method(AcpClient.prototype, 'sessionPrompt')
  const sessionNews = t.mock.method(AcpClient.prototype, 'sessionNew')
  const sessionResumes = t.mock.method(AcpClient.prototype, 'sessionResume')
  const sessionLoads = t.mock.method(AcpClient.prototype, 'sessionLoad')
  const turn = async (messages: Message[], tools?: Array<{ name: string; description: string; parameters: Record<string, unknown> }>) => {
    const chunks: StreamChunk[] = []
    for await (const c of adapter.stream({ provider: PROVIDER_ID, model, sessionId, messages, ...(tools ? { tools } : {}) })) chunks.push(c)
    return { chunks, finish: chunks.find(c => c.type === 'finish')?.reason, text: chunks.flatMap(c => c.type === 'text-delta' ? [c.text] : []).join('') }
  }
  return { pool, accounts, index, runs, prompts, sessionNews, sessionResumes, sessionLoads, turn }
}

for (const restored of [false, true]) {
  test(`DSH → foreign provider → agy imports the unseen turns once on a ${restored ? 'restored' : 'live'} session`, async t => {
    const { pool, prompts, turn } = harness(t)
    const history: Message[] = [fixtureUser('already in native history')]
    const first = await turn(history)
    assert.equal(first.finish?.kind, 'stop')
    history.push(fixtureAssistant(first.text), fixtureUser('Use port 4173.'),
      createAssistantMessage({ source: { provider: 'other', model: 'same-model-name' }, content: [{ type: 'text', text: 'Confirmed: port 4173.' }] }),
      fixtureUser('Continue with that port.'))
    if (restored) pool.invalidate(sessionId) // close the connection, retaining its persisted binding
    const second = await turn(history)
    assert.equal(second.finish?.kind, 'stop')
    const args = prompts.mock.calls[1]!.arguments[0]
    assert.equal(args.sessionId, prompts.mock.calls[0]!.arguments[0].sessionId)
    assert.equal(Boolean(pool.getStatus().sessions[0]?.resumed), restored)
    assert.equal(args.prompt.length, 2)
    assert.match(JSON.stringify(args.prompt[0]), /Use port 4173/)
    assert.match(JSON.stringify(args.prompt[0]), /Confirmed: port 4173/)
    assert.doesNotMatch(JSON.stringify(args.prompt[0]), /already in native history|Continue with that port/)
    assert.deepEqual(args.prompt[1], { type: 'text', text: 'Continue with that port.' })
    await turn([...history, fixtureAssistant(second.text), fixtureUser('Next.')])
    assert.deepEqual(prompts.mock.calls[2]!.arguments[0].prompt, [{ type: 'text', text: 'Next.' }])
    assert.equal(prompts.mock.callCount(), 3)
  })
}

test('a provider gap carries bounded historical tool facts, not executable tool calls or stale host prompts', () => {
  const text = (role: string, value: string, source?: PromptMessage['source']): PromptMessage =>
    ({ role, source, content: [{ type: 'text', text: value }] })
  const foreign = { kind: 'model', provider: 'other' }
  const messages: PromptMessage[] = [fixtureAssistant('old reply'), text('user', 'stale snapshot', { kind: 'runtime-context' }), text('tool', 'old native receipt'),
    text('user', 'deploy?'), text('user', 'stale status', { kind: 'runtime-context' }), text('developer', 'stale declarations'),
    text('user', 'port 4173', { kind: 'user-question-reply' }), text('user', 'port available', { kind: 'agent-message', form: 'relay' }),
    { role: 'assistant', source: foreign, content: [{ type: 'tool-call', name: 'bash', id: 'c1' as never, arguments: '{"command":"npm test"}' }] },
    text('tool', 'passed' + 'x'.repeat(30_000)), text('assistant', 'tests passed', foreign), text('user', 'next')]
  const blocks = buildPromptBlocks(messages, false)
  assert.deepEqual(blocks.map(b => b.type), ['text', 'text'])
  assert.match(JSON.stringify(blocks[0]), /tool_call: bash/)
  assert.match(JSON.stringify(blocks[0]), /tool_result.*passed/)
  assert.match(JSON.stringify(blocks[0]), /\[user\]: port 4173/)
  assert.match(JSON.stringify(blocks[0]), /\[agent relay\]: port available/)
  assert.doesNotMatch(JSON.stringify(blocks[0]), /old native receipt|stale status|stale declarations/)
  assert.ok(JSON.stringify(blocks[0]).length < 2000)
  assert.equal(buildPromptBlocks(messages, true).length, 2) // new sessions only need the normal digest
  assert.deepEqual(buildPromptBlocks([text('assistant', 'unattributed legacy reply'), text('user', 'next')], false), [blocks[1]])
  const failed = buildPromptBlocks(messages.map(m => m.role === 'tool' ? { ...m, isError: true } : m), false)
  assert.match(JSON.stringify(failed[0]), /\[tool_error\]: passed/)
})

test('recognize only the bounded agy RPC diagnostic, not general 400/500 errors or quoted content', () => {
  const detail = 'INVALID_ARGUMENT (code 400): Corrupted thought signature'
  for (const data of [detail, { details: detail }, { message: detail }]) {
    assert.equal(isCorruptedThoughtSignatureRpc(new AcpRpcError(-32603, 'Internal error', data)), true)
  }
  for (const data of [{ details: detail.replace('400', '500') }, { details: 'INVALID_ARGUMENT (code 400): invalid model' },
    { message: `someone quoted '${detail}'` }, { toolResult: detail }, { details: ' '.repeat(20_000) + detail }]) {
    assert.equal(isCorruptedThoughtSignatureRpc(new AcpRpcError(-32603, 'Internal error', data)), false)
  }
  assert.equal(isCorruptedThoughtSignatureRpc(new AcpRpcError(429, 'Internal error', { details: detail })), false)
})

test('a corrupted resumed binding is retired without replay, account switching or repeated retirement of a fresh session', async t => {
  const { pool, index, prompts, accounts, turn } = harness(t)
  const accountFailure = t.mock.method(accounts, 'reportFailure')
  await turn([fixtureUser('start')])
  assert.ok(index.get(sessionId))
  pool.invalidate(sessionId)
  const marker = fixtureUser('TEST_CORRUPT_SIGNATURE_RPC')
  const broken = await turn([marker])
  assert.equal(broken.finish?.kind, 'error')
  assert.equal(broken.finish.failure?.code, 'INVALID_THINKING_SIGNATURE')
  assert.equal(prompts.mock.callCount(), 2)
  assert.equal(index.get(sessionId), undefined)
  assert.equal(pool.getStatus().activeSessions, 0)
  const fresh = await turn([marker])
  assert.equal(fresh.finish?.kind, 'error')
  assert.equal(fresh.finish.failure?.code, 'ACP_THOUGHT_SIGNATURE')
  assert.ok(index.get(sessionId))
  assert.equal(pool.getStatus().activeSessions, 1)
  assert.equal(pool.getStatus().sessions[0]?.resumed, undefined)
  assert.equal(prompts.mock.callCount(), 3)
  assert.equal(accountFailure.mock.callCount(), 0)
})

test('DSH compaction checkpoint resets live and persisted ACP sessions on the next fresh turn and pins the summary in the handoff digest', async t => {
  const { pool, index, prompts, sessionNews, sessionResumes, sessionLoads, turn } = harness(t)
  const first = await turn([fixtureUser('initial task')])
  assert.equal(first.finish?.kind, 'stop')
  assert.equal(sessionNews.mock.callCount(), 1)
  assert.match(first.text, /^\[sess_1#1\]/)
  assert.equal(index.get(sessionId)?.appliedCompactionId, null)

  // First compaction: live ACP session must be replaced with a fresh session carrying the checkpoint summary.
  const checkpointBody = '### 任务目标\n' + '核心约束与决策记录。'.repeat(500) + '\n### 下一步\n完成最终验证。'
  const checkpoint: Message = createUserMessage({
    source: { kind: 'compact-checkpoint', compactionId: 'cmp-1' } as never,
    content: [
      { type: 'text', text: 'This is an automatically generated checkpoint.\n\n<compacted-summary>' },
      { type: 'text', text: checkpointBody },
      { type: 'text', text: '</compacted-summary>' },
    ],
  })
  const historyAfterCompact: Message[] = [
    checkpoint,
    fixtureAssistant('retained recent reply'),
    fixtureUser('continue after compaction'),
  ]
  const second = await turn(historyAfterCompact)
  assert.equal(second.finish?.kind, 'stop')
  const secondArgs = prompts.mock.calls[1]!.arguments[0]
  assert.equal(sessionNews.mock.callCount(), 2, 'new compactionId must start a brand-new ACP session')
  assert.equal(sessionResumes.mock.callCount(), 0)
  assert.equal(sessionLoads.mock.callCount(), 0)
  assert.match(second.text, /^\[sess_1#1\]/, 'fresh ACP session restarts native turn counter at #1')
  assert.equal(index.get(sessionId)?.appliedCompactionId, 'cmp-1')
  assert.equal(pool.getStatus().sessions[0]?.resumed, undefined)
  assert.match(JSON.stringify(secondArgs.prompt[0]), /<prior_conversation_digest>/)
  assert.match(JSON.stringify(secondArgs.prompt[0]), /核心约束与决策记录/)
  assert.match(JSON.stringify(secondArgs.prompt[0]), /完成最终验证/)
  assert.deepEqual(secondArgs.prompt[1], { type: 'text', text: 'continue after compaction' })

  // Subsequent turn under the same compactionId must reuse the fresh session without recreating again.
  const third = await turn([...historyAfterCompact, fixtureAssistant(second.text), fixtureUser('same checkpoint follow up')])
  assert.equal(third.finish?.kind, 'stop')
  assert.equal(sessionNews.mock.callCount(), 2)
  assert.match(third.text, /^\[sess_1#2\]/, 'same compactionId continues on the same live ACP session')
  assert.deepEqual(prompts.mock.calls[2]!.arguments[0].prompt, [{ type: 'text', text: 'same checkpoint follow up' }])

  // After process eviction, a newer compactionId must NOT resume the pre-compaction persisted binding.
  pool.invalidate(sessionId)
  const checkpoint2: Message = createUserMessage({
    source: { kind: 'compact-checkpoint', compactionId: 'cmp-2' } as never,
    content: [{ type: 'text', text: '<compacted-summary>\nSecond compaction state.\n</compacted-summary>' }],
  })
  const fourth = await turn([checkpoint2, fixtureAssistant('tail'), fixtureUser('after second compact')])
  assert.equal(fourth.finish?.kind, 'stop')
  const fourthArgs = prompts.mock.calls[3]!.arguments[0]
  assert.equal(sessionNews.mock.callCount(), 3)
  assert.equal(sessionResumes.mock.callCount(), 0, 'stale pre-compaction binding must not be resumed')
  assert.equal(sessionLoads.mock.callCount(), 0, 'stale pre-compaction binding must not be loaded')
  assert.equal(pool.getStatus().sessions[0]?.resumed, undefined)
  assert.equal(index.get(sessionId)?.appliedCompactionId, 'cmp-2')
  assert.match(JSON.stringify(fourthArgs.prompt[0]), /Second compaction state/)
})

test('buildPromptBlocks preserves the latest compaction checkpoint at the top even when recent history exceeds the digest budget', () => {
  const checkpointText = 'CHECKPOINT_HEAD ' + '关键历史目标与架构决策。'.repeat(400) + ' CHECKPOINT_TAIL'
  assert.ok(checkpointText.length > 4500)
  const messages: PromptMessage[] = [
    {
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'cmp-old' },
      content: [{ type: 'text', text: 'STALE_OLDER_CHECKPOINT' }],
    },
    {
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId: 'cmp-latest' },
      content: [
        { type: 'text', text: 'Checkpoint preamble\n\n<compacted-summary>' },
        { type: 'text', text: checkpointText },
        { type: 'text', text: '</compacted-summary>' },
      ],
    },
    ...Array.from({ length: 12 }, (_, idx): PromptMessage[] => [
      { role: 'user', content: [{ type: 'text' as const, text: `recent user ${idx}: ` + 'u'.repeat(2500) }] },
      { role: 'assistant', content: [{ type: 'text' as const, text: `recent assistant ${idx}: ` + 'a'.repeat(2500) }] },
    ]).flat(),
    { role: 'user', content: [{ type: 'text', text: 'final live question' }] },
  ]
  assert.equal(latestCompactionId(messages), 'cmp-latest')
  assert.match(latestCompactionId([{ role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'fallback body' }] }]) ?? '', /^checkpoint:[0-9a-f]{32}$/)

  const blocks = buildPromptBlocks(messages, true)
  assert.equal(blocks.length, 2)
  const digest = blocks[0]!.type === 'text' ? blocks[0]!.text : ''
  assert.ok(digest.includes('CHECKPOINT_HEAD'))
  assert.ok(digest.includes('CHECKPOINT_TAIL'))
  assert.ok(!digest.includes('STALE_OLDER_CHECKPOINT'))
  assert.ok(digest.includes('recent assistant 11:'))
  assert.ok(digest.indexOf('CHECKPOINT_HEAD') < digest.indexOf('recent assistant 11:'))
  assert.ok(digest.length <= 24_100)
  assert.deepEqual(blocks[1], { type: 'text', text: 'final live question' })
})

test('mid-turn compaction does not abort an active continuation; the ACP session resets cleanly on the next fresh turn', async t => {
  const { index, runs, prompts, sessionNews, turn } = harness(t)
  const mirrorTools = [{ name: MIRROR_TOOL_NAME, description: '', parameters: { type: 'object', properties: {} } }]
  runs.beginHostTurn(sessionId, 1)
  const step1 = await turn([fixtureUser('ACP_TERMINAL_CASE:failed-with-answer')], mirrorTools)
  assert.equal(step1.finish?.kind, 'tool-calls')
  const callEnd = step1.chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.ok(callEnd?.type === 'block-end' && callEnd.block.type === 'tool-call')
  assert.equal(sessionNews.mock.callCount(), 1)

  // Simulate automatic DSH compaction firing between step 1 and step 2 of the same turn.
  const checkpoint: Message = createUserMessage({
    source: { kind: 'compact-checkpoint', compactionId: 'cmp-mid-turn' } as never,
    content: [{ type: 'text', text: '<compacted-summary>\nMid-turn compacted background.\n</compacted-summary>' }],
  })
  const step2 = await turn([
    checkpoint,
    createAssistantMessage({ source: { provider: PROVIDER_ID, model }, content: [callEnd.block] }),
    createToolResultMessage({ callId: callEnd.block.id, content: [{ type: 'text', text: 'tool completed' }], isError: false }),
  ], mirrorTools)
  runs.endHostTurn(sessionId, 1)
  assert.equal(step2.finish?.kind, 'stop')
  assert.equal(prompts.mock.callCount(), 1, 'continuation must finish the in-flight recording without starting a new ACP prompt')
  assert.equal(sessionNews.mock.callCount(), 1)

  // Next fresh turn detects cmp-mid-turn and starts a clean replacement ACP session with the checkpoint digest.
  const nextTurn = await turn([
    checkpoint,
    fixtureAssistant(step2.text),
    fixtureUser('next user turn after mid-turn compaction'),
  ])
  assert.equal(nextTurn.finish?.kind, 'stop')
  assert.equal(prompts.mock.callCount(), 2)
  assert.equal(sessionNews.mock.callCount(), 2)
  assert.match(nextTurn.text, /^\[sess_1#1\]/)
  assert.equal(index.get(sessionId)?.appliedCompactionId, 'cmp-mid-turn')
  assert.match(JSON.stringify(prompts.mock.calls[1]!.arguments[0].prompt[0]), /Mid-turn compacted background/)
})
