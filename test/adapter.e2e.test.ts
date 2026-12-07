import { createAssistantMessage, createToolResultMessage, createSystemMessage } from '@deepseek-ai/dsh-llm'
import { fixtureUser, fixtureAssistant, fixturePtcSdk, fixtureSession } from './fixtures/messages.ts'
import { createFixtureAccountProvider, fakeHost, FIXTURE_ACCOUNT_ID } from './fixtures/session-policy.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import type { GenerateOptions, Message, StreamChunk } from '@deepseek-ai/dsh-llm'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { AcpClient } from '../src/acp/client.ts'
import { resolveConfig } from '../src/common/config.ts'
import { MIRROR_TOOL_NAME, PROVIDER_ID, WRAPPER_TOOL_NAME } from '../src/common/types.ts'
import { AcpAdapter } from '../src/provider/adapter.ts'
import { defineAgyAcpMirrorTool } from '../src/provider/mirror-tool.ts'
import { AcpRunStore } from '../src/provider/run-store.ts'
import { decidePermission, type SessionPolicy } from '../src/runtime/permission-manager.ts'
import { MultiAccountPool } from '../src/runtime/account-pool.ts'
import { EgressGuard } from '../src/runtime/egress-guard.ts'
import { SessionIndex } from '../src/runtime/session-index.ts'
import { AcpSessionPool, type SessionPoolDeps } from '../src/runtime/session-pool.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FAKE_AGY_BIN = path.join(__dirname, 'fixtures', 'fake-agy.mjs')
chmodSync(FAKE_AGY_BIN, 0o755)

async function collectChunks(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const c of iterable) {
    chunks.push(c)
  }
  return chunks
}

function createHarness(overrides: Partial<Pick<SessionPoolDeps, 'accountProvider' | 'onPermission' | 'log' | 'readPolicy'>> = {}) {
  const cfg = resolveConfig({
    enabled: true,
    requestTimeoutMs: 10_000,
  })
  const permissionLog: string[] = []
  const runs = new AcpRunStore()
  const pool = new AcpSessionPool({
    ...fakeHost,
    accountProvider: createFixtureAccountProvider(),
    getConfig: () => cfg,
    resolveBin: () => FAKE_AGY_BIN,
    onPermission: async (req) => {
      permissionLog.push(req.toolCall.name ?? 'unknown')
      const allow = req.options.find((o) => o.kind === 'allow_once')
      return allow
        ? { outcome: { outcome: 'selected', optionId: allow.optionId } }
        : { outcome: { outcome: 'cancelled' } }
    },
    ...overrides,
  })
  const adapter = new AcpAdapter({
    getConfig: () => cfg,
    pool,
    runs,
    log: overrides.log,
  })
  const mirrorTool = defineAgyAcpMirrorTool(runs)
  return { adapter, pool, cfg, runs, mirrorTool, permissionLog }
}

test('AcpAdapter.stream() reuses persistent ACP session across multi-turn conversation', async () => {
  const { adapter, pool } = createHarness()
  try {
    const turn1 = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('hello turn 1')],
        sessionId: fixtureSession('dsh-conv-1'),
      } as GenerateOptions<string>),
    )

    const text1 = turn1
      .filter((c) => c.type === 'text-delta')
      .map((c) => c.text)
      .join('')
    assert.equal(text1, '[sess_1#1] hello turn 1')
    assert.equal(pool.getStatus().activeSessions, 1)

    const turn2 = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [
          fixtureUser('hello turn 1'),
          fixtureAssistant(text1),
          fixtureUser('follow up turn 2'),
        ],
        sessionId: 'dsh-conv-1',
      } as GenerateOptions<string>),
    )

    const text2 = turn2
      .filter((c) => c.type === 'text-delta')
      .map((c) => c.text)
      .join('')
    assert.equal(text2, '[sess_1#2] follow up turn 2')
    assert.equal(pool.getStatus().activeSessions, 1)

    const usageChunk = turn2.find((c) => c.type === 'usage')
    assert.ok(usageChunk && usageChunk.type === 'usage')
    assert.equal(usageChunk.usage.inputTokens, 200) // agy reports the uncached prompt only
    assert.equal(usageChunk.usage.cacheReadTokens, 300)
  } finally {
    pool.dispose()
  }
})

test('empty incomplete tool turns surface an error and keep redacted, per-prompt counts', async t => {
  const logs: string[] = []
  const sessionKey = 'b7267ca7-7eeb-4174-af17-d886b420def0', model = 'gemini-4-neon'
  const readPolicy = (sessionId: string): SessionPolicy => ({ sessionId, workspaceRoot: process.cwd(), mode: 'workspace-write', preset: 'custom', approval: 'never' })
  const { adapter, pool, runs } = createHarness({ log: msg => logs.push(msg), readPolicy,
    onPermission: (req, key, signal, launch, opts) => decidePermission(req, () => readPolicy(key), async () => 'rejected', signal, launch, undefined, opts) })
  t.after(() => pool.dispose())
  const { client, session } = await pool.getOrCreateSession(sessionKey, process.cwd(), model)
  const prompts = t.mock.method(client, 'sessionPrompt')
  const stream = (text: string) => collectChunks(adapter.stream({ sessionId: fixtureSession(sessionKey), model, provider: PROVIDER_ID,
    messages: [{ role: 'user', content: [{ type: 'text', text }] }] } as GenerateOptions<string>))
  const warnings = () => logs.filter(line => line.startsWith('ACP prompt warning ')).map(line => JSON.parse(line.slice('ACP prompt warning '.length)))
  for (const stopReason of ['end_turn', 'stop']) {
    const result = await stream('EMPTY_STOP_DIAGNOSTIC PRIVATE_PROMPT ' + (stopReason === 'stop' ? 'NONSTANDARD_STOP' : ''))
    assert.equal(result.some(c => c.type === 'text-delta'), false)
    const finish = result.find(c => c.type === 'finish')
    assert.equal(finish?.reason.kind, 'error')
    assert.equal(finish?.reason.failure?.code, 'ACP_TOOL_INCOMPLETE')
    assert.match(finish?.reason.failure?.message ?? '', /可能已经执行|may have (?:already )?(?:run|executed)/i)
    const warning = warnings().at(-1)
    const rec = runs.get(warning.runId)!
    assert.ok(rec?.isSettled)
    const redactedAccountId = `hash:${createHash('sha256').update(FIXTURE_ACCOUNT_ID).digest('hex').slice(0, 12)}`
    assert.deepEqual(warning, { sessionKey, runId: rec.id, accountId: redactedAccountId, model, mode: 'workspace-write', preset: 'custom', approval: 'never',
      stopReason, aborted: false, emptyConclusion: true, textChunks: 0, textChars: 0, textCharsSinceTool: 0, thoughtChunks: 1, thoughtChars: 'PRIVATE_THOUGHT'.length,
      nativeTools: 3, completed: 1, failed: 1, unfinished: 1, reverseMcpCalls: 0, permissionRequests: 3, allowed: 1, denied: 1, cancelled: 1,
      otherSelections: 0, lateUpdates: 0, lateActivityUpdates: 0, lateTextChars: 0 })
    // A protocol barrier after recording cleanup; the pool still has its metadata listener.
    await client.request('test/late-diagnostics', { sessionId: session.acpSessionId })
    assert.equal(rec.diagnostics.lateUpdates, 1)
    assert.equal(rec.diagnostics.lateTextChars, 'PRIVATE_LATE_TEXT'.length)
    assert.equal(rec.diagnostics.textChars, 0)
    assert.ok(logs.includes(`ACP post-response update runId=${rec.id} lateUpdates=1 lateTextChars=17`))
  }
  assert.ok(logs.includes('ACP model/tool update without a matching session listener'))
  const normal = await stream('PRIVATE_NORMAL_TEXT')
  assert.ok(normal.some(c => c.type === 'text-delta' && c.text.includes('PRIVATE_NORMAL_TEXT')))
  assert.equal(warnings().length, 2)
  assert.notEqual(warnings()[0].runId, warnings()[1].runId)
  assert.equal(prompts.mock.callCount(), 3) // no prompt was replayed
  assert.doesNotMatch(logs.join('\n'), /PRIVATE_|git (?:push|status)|\/private\/|EMPTY_STOP_DIAGNOSTIC/)
})

test('auxiliary outcomes separate caller timeouts from regular completion and never log raw purpose or abort reasons', async t => {
  const logs: string[] = []
  const reported = Promise.withResolvers<void>()
  const { adapter, pool } = createHarness({ log: line => {
    logs.push(line)
    if (line.startsWith('ACP auxiliary ') && line.includes('caller-timeout')) reported.resolve()
  } })
  t.after(() => pool.dispose())

  const options = { provider: PROVIDER_ID, model: 'gemini-4-neon' }
  const controller = new AbortController()
  const stream = adapter.stream({ ...options, purpose: 'timeline-report', signal: controller.signal,
    messages: [fixtureUser('SLOW_CANCEL')],
  } as GenerateOptions<string>)
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') controller.abort(new DOMException('PRIVATE_ABORT_REASON', 'TimeoutError'))
  }
  assert.ok(controller.signal.aborted)
  await reported.promise
  await collectChunks(adapter.stream({ ...options, purpose: 'PRIVATE_PURPOSE', messages: [fixtureUser('example')] } as GenerateOptions<string>))
  await collectChunks(adapter.stream({ ...options, purpose: 'session-title', messages: [fixtureUser('ACP_TERMINAL_CASE:plain-aborted')] } as GenerateOptions<string>))

  const outcomes = logs.filter(line => line.startsWith('ACP auxiliary ')).map(line => JSON.parse(line.slice('ACP auxiliary '.length)))
  assert.deepEqual(outcomes.map(({ purpose, outcome }) => ({ purpose, outcome })), [
    { purpose: 'timeline-report', outcome: 'caller-timeout' },
    { purpose: 'other', outcome: 'completed' },
    { purpose: 'session-title', outcome: 'peer-cancelled' },
  ])
  assert.ok(outcomes.every(result => Number.isInteger(result.elapsedMs) && result.elapsedMs >= 0))
  assert.doesNotMatch(logs.join('\n'), /PRIVATE_ABORT_REASON|PRIVATE_PURPOSE|ACP prompt warning/)
})

test('auxiliary tool diagnostics are opt-in and bounded without dropping streamed updates', async t => {
  const prompts = t.mock.method(AcpClient.prototype, 'sessionPrompt')
  const logs: string[] = []
  for (const enabled of [false, true]) {
    const { pool } = createHarness(enabled ? { log: msg => logs.push(msg) } : {})
    let toolFrames = 0
    try {
      await pool.runAuxiliaryPrompt({ model: 'gemini-4-neon', systemPromptAppend: '', systemFallbackBlock: { type: 'text', text: 'system' },
        prompt: [{ type: 'text', text: 'MANY_AUX_DIAGNOSTIC_TOOLS' }],
        onUpdate: update => { if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') toolFrames++ } })
      assert.equal(toolFrames, 260)
      assert.equal(Boolean(prompts.mock.calls.at(-1)?.arguments[2]), enabled)
    } finally { pool.dispose() }
  }
  const warnings = logs.filter(line => line.startsWith('ACP prompt warning '))
  assert.equal(warnings.length, 1)
  const summary = JSON.parse(warnings[0]!.slice('ACP prompt warning '.length))
  assert.equal(summary.nativeTools, 256)
  assert.equal(summary.completed, 255)
  assert.equal(summary.failed, 1)
  assert.equal(summary.droppedToolFrames, 3) // excess IDs, not unique calls: repeated dropped frames count too
  assert.doesNotMatch(warnings[0]!, /private-/)
})

for (const [stopReason, kind] of [['max_tokens', 'max-tokens'], ['aborted', 'aborted']] as const) {
  test(`terminal ACP stop reason without caller cancellation: ${stopReason}`, async t => {
    const { adapter, pool } = createHarness()
    t.after(() => pool.dispose())
    const options = { provider: PROVIDER_ID, model: 'gemini-4-neon', sessionId: fixtureSession('terminal-plain'),
      messages: [{ role: 'user', content: [{ type: 'text', text: `ACP_TERMINAL_CASE:plain-${stopReason}` }] }],
    } as GenerateOptions
    const stream = stopReason === 'max_tokens'
      ? (await adapter.prepareCall(options.provider, options.model)).stream(options)
      : adapter.stream(options)
    const chunks = await collectChunks(stream)
    assert.equal(chunks.flatMap(c => c.type === 'text-delta' ? [c.text] : []).join(''), 'partial answer')
    assert.deepEqual(chunks.filter(c => c.type === 'finish').map(c => c.reason.kind), [kind])
  })
}

for (const { scenario, text, kind } of [
  { scenario: 'denied', text: '', kind: 'error' },
  { scenario: 'failed', text: 'I will check the fixture.', kind: 'error' },
  { scenario: 'failed-with-answer', text: 'I will check the fixture.I could not read it; no changes were made.', kind: 'stop' },
] as const) {
  test(`terminal native tool evidence: ${scenario}`, async t => {
    const { adapter, pool } = createHarness({
      onPermission: async () => ({ outcome: { outcome: 'selected', optionId: 'reject' } }),
    })
    t.after(() => pool.dispose())
    const success = t.mock.method(pool, 'reportAccountSuccess')
    const failure = t.mock.method(pool, 'reportAccountFailure')
    const chunks = await collectChunks(adapter.stream({ provider: PROVIDER_ID, model: 'gemini-4-neon',
      sessionId: fixtureSession('terminal-native'), messages: [{ role: 'user', content: [{ type: 'text', text: `ACP_TERMINAL_CASE:${scenario}` }] }],
    } as GenerateOptions<string>))
    assert.equal(chunks.flatMap(c => c.type === 'text-delta' ? [c.text] : []).join(''), text)
    const finishes = chunks.filter(c => c.type === 'finish')
    assert.deepEqual(finishes.map(c => c.reason.kind), [kind])
    const reason = finishes[0]?.reason
    assert.equal(reason && 'failure' in reason ? reason.failure?.code : undefined, kind === 'error' ? 'ACP_TOOL_INCOMPLETE' : undefined)
    assert.equal(success.mock.callCount(), kind === 'stop' ? 1 : 0)
    assert.equal(failure.mock.callCount(), 0)
  })
}

for (const { scenario, kind, code } of [
  { scenario: 'pending', kind: 'error', code: 'ACP_TOOL_RESULT_UNKNOWN' },
  { scenario: 'nonzero-exit', kind: 'error', code: 'ACP_TOOL_INCOMPLETE' },
  { scenario: 'end_turn', kind: 'stop', code: undefined },
  { scenario: 'max_tokens', kind: 'max-tokens', code: undefined },
  { scenario: 'aborted', kind: 'aborted', code: 'ABORTED' },
  { scenario: 'max_turn_requests', kind: 'error', code: 'ACP_MAX_TURN_REQUESTS' },
  { scenario: 'error', kind: 'error', code: 'ACP_PROMPT_ERROR' },
  { scenario: 'unknown', kind: 'error', code: 'ACP_UNKNOWN_STOP_REASON' },
  { scenario: 'missing', kind: 'error', code: 'ACP_UNKNOWN_STOP_REASON' },
] as const) {
  test(`terminal ACP result with a native mirror receipt: ${scenario}`, async t => {
    const logs: string[] = []
    const { adapter, pool, runs, mirrorTool, permissionLog } = createHarness({ log: msg => logs.push(msg) })
    t.after(() => pool.dispose())
    const sessionId = 'terminal-mirror', model = 'gemini-4-neon'
    const prompts = t.mock.method(AcpClient.prototype, 'sessionPrompt')
    const success = t.mock.method(pool, 'reportAccountSuccess')
    const failure = t.mock.method(pool, 'reportAccountFailure')
    const tools = [{ name: MIRROR_TOOL_NAME, description: '', parameters: { type: 'object', properties: {} } }]
    const history: unknown[] = [{ role: 'user', content: [{ type: 'text', text: `ACP_TERMINAL_CASE:${scenario}` }] }]
    const stream = () => collectChunks(adapter.stream({ provider: PROVIDER_ID, model, sessionId, tools,
      messages: history } as unknown as GenerateOptions<string>))
    runs.beginHostTurn(sessionId, 1)
    const first = await stream()
    assert.equal(first.find(c => c.type === 'finish')?.reason.kind, 'tool-calls')
    const call = first.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
    assert.ok(call?.type === 'block-end' && call.block.type === 'tool-call')
    const args = JSON.parse(call.block.arguments)
    const value = await mirrorTool.execute(args, { agent: { session: { id: sessionId } } } as ToolRunContext) as {
      output: string; isError: boolean; exitCode?: number
    }
    const rendered = mirrorTool.output.render(args, value)
    if (scenario === 'pending') {
      assert.deepEqual(permissionLog, ['read_file']) // Approval is not an execution receipt.
      assert.equal(value.isError, true)
      assert.match(JSON.stringify(rendered), /unknown|unavailable|未知|不确定|未收到/i)
      assert.doesNotMatch(JSON.stringify(rendered), /\(no output\)/)
    } else if (scenario === 'nonzero-exit') {
      assert.equal(value.isError, true)
      assert.equal(value.exitCode, 1)
    } else {
      assert.equal(value.isError, false)
      assert.equal(value.output, '(no output)') // A genuine completed call may have no output.
    }
    // The host executed the mirror action successfully; its inner ACP result can still be unknown.
    history.push({ role: 'assistant', content: [call.block] }, { role: 'tool', toolCallId: call.block.id,
      content: rendered, isError: false })
    if (kind !== 'stop') {
      history.push({ role: 'user', id: 'terminal-relay', source: { kind: 'agent-message' },
        content: [{ type: 'text', text: 'Queued message must not start another prompt' }] })
    }
    const last = await stream()
    const text = [...first, ...last].flatMap(c => c.type === 'text-delta' ? [c.text] : []).join('')
    assert.equal(text, scenario === 'pending' || scenario === 'nonzero-exit' || scenario === 'end_turn' ? '' : 'partial answer')
    const finishes = last.filter(c => c.type === 'finish')
    assert.deepEqual(finishes.map(c => c.reason.kind), [kind])
    const reason = finishes[0]?.reason
    assert.equal(reason && 'failure' in reason ? reason.failure?.code : undefined, code)
    if (scenario === 'unknown') assert.doesNotMatch(JSON.stringify(last), /PRIVATE_UNRECOGNIZED_REASON/)
    if (scenario === 'pending' && reason?.kind === 'error') assert.match(reason.failure?.message ?? '', /核对|verify/i)
    if (kind !== 'stop') assert.ok(logs.some(msg => msg.endsWith('route=continue delivery=queued')))
    assert.equal(prompts.mock.callCount(), 1, 'must not replay the request or send the queued prompt')
    assert.equal(success.mock.callCount(), kind === 'stop' ? 1 : 0)
    assert.equal(failure.mock.callCount(), 0)
  })
}

for (const { scenario, peer, step, code, accountCode } of [
  { scenario: 'current TOS', peer: 'failed', step: 'TOS_VIOLATION', code: 'ACP_TOS_VIOLATION', accountCode: 'TOS_VIOLATION' },
  { scenario: 'stale TOS', peer: 'failed', step: undefined, code: 'ACP_TOOL_INCOMPLETE', accountCode: undefined },
  { scenario: 'current quota at unknown stop', peer: 'trajectory-unknown', step: 'reason:QUOTA_EXHAUSTED', code: 'QUOTA_EXHAUSTED', accountCode: 'QUOTA_EXHAUSTED' },
] as const) {
  test(`terminal ACP trusted trajectory: ${scenario}`, async t => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'agy-terminal-trajectory-'))
    let db: DatabaseSync | undefined
    t.after(() => {
      db?.close()
      rmSync(home, { recursive: true, force: true })
    })
    const env = { ...process.env, HOME: home, USERPROFILE: home, ANTIGRAVITY_APP_DATA_DIR: home }
    const primary = 'trajectory-primary'
    const accountProvider = new MultiAccountPool({ preferredAccountId: primary,
      accounts: [primary, 'trajectory-backup'].map(id => ({ id, source: 'host', env })),
    })
    const { adapter, pool } = createHarness({ accountProvider })
    t.after(() => pool.dispose())
    const sessionId = 'terminal-trajectory', model = 'gemini-4-neon'
    const { client, session } = await pool.getOrCreateSession(sessionId, process.cwd(), model)
    assert.equal(pool.enabledAccountCount(), 2)
    assert.equal(session.accountId, primary)
    const directory = path.join(home, 'conversations')
    mkdirSync(directory)
    db = new DatabaseSync(path.join(directory, `${session.acpSessionId}.db`))
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)')
    const insert = db.prepare('INSERT INTO steps (step_type, step_payload) VALUES (17, ?)')
    insert.run(Buffer.from('TOS_VIOLATION')) // An old step is not evidence about this prompt.
    const sessionPrompt = AcpClient.prototype.sessionPrompt
    const prompts = t.mock.method(AcpClient.prototype, 'sessionPrompt', function (this: AcpClient, ...args: Parameters<typeof sessionPrompt>) {
      // Adapter has already captured the watcher baseline, but the real peer has not replied.
      if (this === client && step) insert.run(Buffer.from(step))
      return sessionPrompt.apply(this, args)
    })
    const success = t.mock.method(pool, 'reportAccountSuccess')
    const failure = t.mock.method(pool, 'reportAccountFailure')
    const chunks = await collectChunks(adapter.stream({ provider: PROVIDER_ID, model, sessionId: fixtureSession(sessionId),
      messages: [{ role: 'user', content: [{ type: 'text', text: `ACP_TERMINAL_CASE:${peer}` }] }],
    } as GenerateOptions<string>))
    const finish = chunks.find(c => c.type === 'finish')
    assert.equal(finish?.reason.kind, 'error')
    assert.equal(finish?.reason.failure?.code, code)
    assert.equal(prompts.mock.callCount(), 1, 'trusted health evidence must not replay an abnormal turn on the backup')
    assert.equal(success.mock.callCount(), 0)
    assert.deepEqual(failure.mock.calls.map(({ arguments: args }) => [args[0], args[3]?.code]), accountCode ? [[primary, accountCode]] : [])
  })
}

async function assertMirrorContinuation(format: 'legacy' | 'tool role' | 'runtime-context' | 'time-context') {
  const { adapter, pool, mirrorTool, permissionLog } = createHarness()
  try {
    const mirrorSchema = { name: MIRROR_TOOL_NAME, description: '', parameters: { type: 'object', properties: {} } }

    // Span 1: triggers tool execution + permission callback -> finishes with tool-calls
    const span1 = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        tools: [mirrorSchema],
        messages: [fixtureUser('please USE_TOOL now')],
        sessionId: 'dsh-tool-conv',
      } as unknown as GenerateOptions<string>),
    )

    assert.deepEqual(permissionLog, ['run_command'])
    // Without a transcript, live occupancy stays in session status, not billable step usage.
    assert.equal(span1.some(c => c.type === 'usage'), false)
    const observed = pool.getStatus().sessions[0]!
    assert.equal(observed.contextUsed, 320)
    assert.equal(observed.contextSize, 65536)
    assert.equal((await adapter.resolveModel(PROVIDER_ID, 'gemini-4-neon')).context?.contextWindow, 65536)

    const reasoning1 = span1
      .filter((c) => c.type === 'reasoning-delta')
      .map((c) => c.text)
      .join('')
    assert.equal(reasoning1, 'Let me run a command.')

    const text1 = span1
      .filter((c) => c.type === 'text-delta')
      .map((c) => c.text)
      .join('')
    assert.equal(text1, 'Running check...')

    const toolBlockEnd = span1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
    assert.ok(toolBlockEnd && toolBlockEnd.type === 'block-end' && toolBlockEnd.block.type === 'tool-call')
    assert.equal(toolBlockEnd.block.name, MIRROR_TOOL_NAME)

    const finish1 = span1.find((c) => c.type === 'finish')
    assert.ok(finish1 && finish1.type === 'finish')
    assert.equal(finish1.reason.kind, 'tool-calls')

    // DSH executes the mirror tool & presents native terminal card
    const parsedArgs = JSON.parse(toolBlockEnd.block.arguments) as Record<string, unknown>
    const callView = mirrorTool.presentCall?.(parsedArgs)
    assert.deepEqual(callView, {
      card: 'terminal',
      title: 'echo hello',
      description: 'Run echo',
      cwd: '/tmp',
    })

    await assert.rejects(mirrorTool.execute(parsedArgs, {} as ToolRunContext), /another DSH session/)
    const value = (await mirrorTool.execute(parsedArgs, { agent: { session: { id: 'dsh-tool-conv' } } } as ToolRunContext)) as Record<string, unknown>
    const rendered = mirrorTool.output.render(parsedArgs, value as never)
    const meta = mirrorTool.output.presentationMeta?.(parsedArgs, value as never)
    const resultView = mirrorTool.presentResult?.(parsedArgs, {
      content: rendered,
      isError: false,
      meta,
    })
    assert.deepEqual(resultView, {
      card: 'terminal',
      title: 'echo hello',
      output: 'hello\n',
      exitCode: 0,
    })

    // Span 2: echo the result in the host's format; keep the same ACP prompt alive.
    const result = { toolCallId: toolBlockEnd.block.id, content: rendered, isError: false }
    const history = [
      { role: 'user', content: [{ type: 'text', text: 'please USE_TOOL now' }] },
      { role: 'assistant', content: [toolBlockEnd.block] },
      format === 'legacy'
        ? { role: 'user', content: [{ type: 'tool-result', ...result }] }
        : { role: 'tool', source: { kind: 'tool' }, ...result },
    ]
    const continuationMessages = format === 'runtime-context' || format === 'time-context'
      ? [...history, { role: 'user', content: [{ type: 'text', text: 'Updated host context' }], source: { kind: format } }]
      : history
    const span2 = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        tools: [mirrorSchema],
        messages: continuationMessages,
        sessionId: 'dsh-tool-conv',
      } as unknown as GenerateOptions<string>),
    )

    const text2 = span2
      .filter((c) => c.type === 'text-delta')
      .map((c) => c.text)
      .join('')
    assert.equal(text2, 'Command succeeded with hello.')

    const usage2 = span2.find((c) => c.type === 'usage')
    assert.ok(usage2 && usage2.type === 'usage')
    // No agy transcript here: the run-cumulative ACP usage (1000 prompt-side > live context 320) is scaled
    // down to usage_update.used while keeping its cache-hit ratio (40% read, 10% write).
    assert.equal(usage2.usage.inputTokens, 160)
    assert.equal(usage2.usage.cacheReadTokens, 128)
    assert.equal(usage2.usage.cacheWriteTokens, 32)
    assert.equal(usage2.usage.reasoningTokens, 120)
    assert.equal(pool.getStatus().usageTotals.inputTokens, 500) // pool totals keep raw ACP buckets
    assert.equal(pool.getStatus().usageTotals.cachedWriteTokens, 100)

    const followUp = await collectChunks(adapter.stream({ provider: PROVIDER_ID, model: 'claude-sonnet-5-5', sessionId: 'dsh-tool-conv',
      messages: [...history, { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'switch model' }] }],
    } as unknown as GenerateOptions<string>))
    assert.equal(followUp.filter(c => c.type === 'text-delta').map(c => c.text).join(''), '[sess_1#2] switch model')
    assert.equal(pool.getStatus().sessions[0]?.contextUsed, null)
    assert.equal(pool.getStatus().sessions[0]?.contextSize, 0)
    const nextModel = await adapter.resolveModel(PROVIDER_ID, 'claude-sonnet-5-5')
    assert.notEqual(nextModel.context?.contextWindow, 65536)
    assert.equal(nextModel.reasoning?.defaultEffort, 'medium') // returned on model switch, not guessed at session/new

    const finish2 = span2.find((c) => c.type === 'finish')
    assert.ok(finish2 && finish2.type === 'finish')
    assert.equal(finish2.reason.kind, 'stop')
  } finally {
    pool.dispose()
  }
}

for (const format of ['legacy', 'tool role', 'runtime-context', 'time-context'] as const) {
  test(`AcpAdapter.stream() resumes the original ACP prompt after a ${format} mirror result`, () => assertMirrorContinuation(format))
}

for (const scenario of ['follow-up', 'error', 'abort', 'abort follow-up', 'next agent turn', 'next user turn'] as const) {
  test(`native mirror receipt with a DSH inbox message: ${scenario}`, { timeout: 10_000 }, async t => {
    const { adapter, pool, runs, mirrorTool } = createHarness()
    t.after(() => pool.dispose())
    const sessionId = 'mirror-midturn'
    const tools = [{ name: MIRROR_TOOL_NAME, description: '', parameters: { type: 'object', properties: {} } }]
    const marker = scenario === 'error' ? 'MIDTURN_NATIVE_ERROR' : scenario === 'abort' ? 'MIDTURN_NATIVE_ABORT' : 'MIDTURN_NATIVE'
    const controller = new AbortController()
    const history: unknown[] = [{ role: 'user', content: [{ type: 'text', text: marker }] }]
    const stream = () => adapter.stream({ provider: PROVIDER_ID, model: 'gemini-4-neon', sessionId, tools, messages: history, signal: controller.signal } as unknown as GenerateOptions<string>)
    runs.beginHostTurn(sessionId, 1)
    const first = await collectChunks(stream())
    assert.equal(first.find(c => c.type === 'finish')?.reason.kind, 'tool-calls')
    const call = first.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
    assert.ok(call?.type === 'block-end' && call.block.type === 'tool-call')
    const args = JSON.parse(call.block.arguments)
    assert.equal(args.tool, 'read_file')
    const value = await mirrorTool.execute(args, { agent: { session: { id: sessionId } } } as ToolRunContext)
    const rec = runs.get(args.run)!
    // The mock sends terminal output immediately, so prove the producer really settled before this host step.
    assert.equal((await rec.waitFor(2))?.kind, scenario === 'error' ? 'error' : 'done')
    assert.equal(pool.activeSignal(sessionId), undefined)
    assert.equal(rec.isSettled, true)
    history.push({ role: 'assistant', content: [call.block] },
      { role: 'tool', toolCallId: call.block.id, content: mirrorTool.output.render(args, value as never) })
    const fresh = scenario === 'next agent turn' || scenario === 'next user turn'
    if (fresh) {
      runs.endHostTurn(sessionId, 1)
      runs.beginHostTurn(sessionId, 2)
    }
    const kind = scenario === 'next user turn' ? 'user' : 'agent-message'
    const relay = scenario === 'abort follow-up' ? 'Follow-up must wait for cancellation' : 'New information from the inbox'
    history.push({ role: 'user', id: 'relay-1', source: { kind }, content: [{ type: 'text', text: relay }] })
    const next: StreamChunk[] = []
    let followUpRun: ReturnType<AcpRunStore['getActiveForOwner']>
    for await (const chunk of stream()) {
      next.push(chunk)
      if (scenario === 'abort follow-up' && chunk.type === 'text-delta' && chunk.text.startsWith('FOLLOWUP')) {
        followUpRun = runs.getActiveForOwner(sessionId)
        controller.abort()
      }
    }
    const text = next.flatMap(c => c.type === 'text-delta' ? [c.text] : []).join('')
    const finish = next.find(c => c.type === 'finish')
    assert.equal(next.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').length, 0)
    if (fresh) {
      assert.equal(text, '[sess_1#2] New information from the inbox')
      assert.equal(finish?.reason.kind, 'stop')
    } else if (scenario === 'follow-up') {
      assert.equal(text, 'NATIVE_COMPLETE|FOLLOWUP[sess_1#2;reads=1]:agent-message=New information from the inbox')
      assert.equal(finish?.reason.kind, 'stop')
      assert.deepEqual(next.filter(c => c.type === 'block-start').map(c => c.index), [0, 1])
      const usage = next.filter(c => c.type === 'usage')
      assert.equal(usage.length, 1)
      assert.equal(usage[0]?.usage.outputTokens, 10)
      assert.equal(pool.getStatus().usageTotals.outputTokens, 10)
    } else if (scenario === 'abort follow-up') {
      assert.equal(text, 'NATIVE_COMPLETE|FOLLOWUP[sess_1#2;reads=1]:agent-message=Follow-up must wait for cancellation')
      assert.equal(finish?.reason.kind, 'aborted')
      assert.ok(followUpRun?.isCancelled)
      runs.endHostTurn(sessionId, 1)
      runs.beginHostTurn(sessionId, 2)
      const fresh = await collectChunks(adapter.stream({ provider: PROVIDER_ID, model: 'gemini-4-neon', sessionId,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'After cancellation' }] }],
      } as unknown as GenerateOptions<string>))
      assert.equal(fresh.flatMap(c => c.type === 'text-delta' ? [c.text] : []).join(''), '[sess_1#3] After cancellation')
      const canceled = followUpRun.items[1]
      assert.equal(canceled?.kind === 'done' && canceled.stopReason, 'cancelled')
      assert.equal(pool.activeSignal(sessionId), undefined)
    } else {
      assert.equal(text, 'NATIVE_COMPLETE|')
      assert.equal(finish?.reason.kind, scenario === 'error' ? 'error' : 'aborted')
      if (finish?.reason.kind === 'error') assert.match(finish.reason.failure!.message, /native prompt failed after tool/)
      assert.equal(pool.activeSignal(sessionId), undefined)
    }
    assert.equal(rec.isReleased, true)
  })
}

test('each mirrored DSH step reports the exact usage of its agy model calls from the transcript', async () => {
  const appData = mkdtempSync(path.join(os.tmpdir(), 'agy-acp-transcript-'))
  const saved = { appData: process.env.ANTIGRAVITY_APP_DATA_DIR, flag: process.env.FAKE_TRANSCRIPT }
  process.env.ANTIGRAVITY_APP_DATA_DIR = appData
  process.env.FAKE_TRANSCRIPT = '1'
  // A previous turn's call must never be re-billed.
  const logs = path.join(appData, 'brain', 'sess_1', '.system_generated', 'logs')
  mkdirSync(logs, { recursive: true })
  writeFileSync(path.join(logs, 'transcript.jsonl'),
    JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 9999, output_tokens: 9 }) + '\n')
  const { adapter, pool, mirrorTool } = createHarness()
  try {
    const mirrorSchema = { name: MIRROR_TOOL_NAME, description: '', parameters: { type: 'object', properties: {} } }
    const userMsg = { role: 'user', content: [{ type: 'text', text: 'please USE_TOOL now' }] }
    // A fresh fake agy process names its first ACP session sess_1.
    const span1 = await collectChunks(adapter.stream({ provider: PROVIDER_ID, model: 'gemini-4-neon', tools: [mirrorSchema],
      messages: [userMsg], sessionId: 'dsh-transcript' } as unknown as GenerateOptions<string>))
    const usage1 = span1.filter(c => c.type === 'usage')
    assert.equal(usage1.length, 1)
    assert.deepEqual(usage1[0]!.type === 'usage' && usage1[0]!.usage,
      { inputTokens: 300, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 340 })

    const toolBlockEnd = span1.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
    assert.ok(toolBlockEnd && toolBlockEnd.type === 'block-end' && toolBlockEnd.block.type === 'tool-call')
    const parsedArgs = JSON.parse(toolBlockEnd.block.arguments) as Record<string, unknown>
    const value = await mirrorTool.execute(parsedArgs, { agent: { session: { id: 'dsh-transcript' } } } as ToolRunContext)
    const rendered = mirrorTool.output.render(parsedArgs, value as never)
    const span2 = await collectChunks(adapter.stream({ provider: PROVIDER_ID, model: 'gemini-4-neon', tools: [mirrorSchema],
      messages: [userMsg, { role: 'assistant', content: [toolBlockEnd.block] },
        { role: 'tool', source: { kind: 'tool' }, toolCallId: toolBlockEnd.block.id, content: rendered, isError: false }],
      sessionId: 'dsh-transcript' } as unknown as GenerateOptions<string>))
    const usage2 = span2.filter(c => c.type === 'usage')
    assert.equal(usage2.length, 1)
    // The cached second call is reported as such (94% hit), not as the run-cumulative ACP envelope.
    assert.deepEqual(usage2[0]!.type === 'usage' && usage2[0]!.usage,
      { inputTokens: 20, outputTokens: 60, cacheReadTokens: 330, cacheWriteTokens: 0, totalTokens: 410 })
    assert.equal(pool.getStatus().usageTotals.cachedReadTokens, 400) // pool totals use the exact run envelope
  } finally {
    pool.dispose()
    if (saved.appData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR
    else process.env.ANTIGRAVITY_APP_DATA_DIR = saved.appData
    if (saved.flag === undefined) delete process.env.FAKE_TRANSCRIPT
    else process.env.FAKE_TRANSCRIPT = saved.flag
    rmSync(appData, { recursive: true, force: true })
  }
})

for (const scenario of ['cached', 'error', 'cancelled', 'no-usage', 'transcript'] as const) {
  test(`usage across two mirrored tools: ${scenario}`, { timeout: 10_000 }, async t => {
    const appData = mkdtempSync(path.join(os.tmpdir(), 'agy-acp-span-usage-'))
    const withTranscript = scenario === 'transcript'
    const env = { ...process.env, HOME: appData, USERPROFILE: appData, ANTIGRAVITY_APP_DATA_DIR: appData, FAKE_TRANSCRIPT: withTranscript ? '1' : '0' }
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const { adapter, pool, runs, mirrorTool } = createHarness({
      accountProvider: createFixtureAccountProvider(env),
      onPermission: async ({ toolCall }) => {
        const gate = gates[Number(toolCall.toolCallId.split('-').at(-1))]
        assert.ok(gate)
        await gate.promise
        return { outcome: { outcome: 'selected', optionId: 'allow' } }
      },
    })
    t.after(() => {
      for (const gate of gates) gate.resolve()
      pool.dispose()
      rmSync(appData, { recursive: true, force: true })
    })
    const sessionId = 'dsh-usage-across-tools'
    const tools = [{ name: MIRROR_TOOL_NAME, description: '', parameters: { type: 'object', properties: {} } }]
    const messages: unknown[] = [{ role: 'user', content: [{ type: 'text', text: `USAGE_ACROSS_TOOLS ${scenario}` }] }]
    const stream = () => collectChunks(adapter.stream({ provider: PROVIDER_ID, model: 'gemini-4-neon', sessionId, tools, messages } as unknown as GenerateOptions<string>))
    const usageOf = (span: StreamChunk[]) => span.filter(c => c.type === 'usage').map(c => c.usage)
    const samples = []
    const boundaryUsage = [
      { inputTokens: 80, outputTokens: 40, cacheReadTokens: 3920, cacheWriteTokens: 0, totalTokens: 4040 },
      { inputTokens: 120, outputTokens: 50, cacheReadTokens: 4780, cacheWriteTokens: 100, totalTokens: 5050 },
    ]

    for (const [index, contextUsed] of [4000, 5000].entries()) {
      const span = await stream()
      assert.equal(span.find(c => c.type === 'finish')?.reason.kind, 'tool-calls')
      assert.equal(runs.getActiveForOwner(sessionId)?.hasUsageSource, withTranscript)
      assert.equal(pool.getStatus().sessions[0]?.contextUsed, contextUsed)
      const usage = usageOf(span)
      assert.deepEqual(usage, withTranscript ? [boundaryUsage[index]] : [])
      samples.push(...usage)

      const call = span.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
      assert.ok(call?.type === 'block-end' && call.block.type === 'tool-call')
      const args = JSON.parse(call.block.arguments)
      assert.equal(args.toolCallId, `usage-tool-${index}`)
      gates[index]!.resolve()
      const value = await mirrorTool.execute(args, { agent: { session: { id: sessionId } } } as ToolRunContext)
      messages.push({ role: 'assistant', content: [call.block] },
        { role: 'tool', toolCallId: call.block.id, content: mirrorTool.output.render(args, value as never) })
    }

    const terminal = await stream()
    const finish = terminal.find(c => c.type === 'finish')
    const usage = usageOf(terminal)
    if (scenario === 'error' || scenario === 'cancelled') {
      assert.equal(finish?.reason.kind, scenario === 'error' ? 'error' : 'aborted')
      if (scenario === 'error') assert.match(finish?.reason.failure?.message ?? '', /usage fixture tool failed/)
      assert.deepEqual([...samples, ...usage], [])
      return
    }

    assert.equal(finish?.reason.kind, 'stop')
    assert.equal(pool.getStatus().sessions[0]?.contextUsed, 6000)
    if (scenario === 'no-usage') {
      assert.deepEqual(usage, [{ inputTokens: 6000, outputTokens: 0 }]) // successful occupancy-only fallback stays supported
    } else if (withTranscript) {
      assert.deepEqual(usage, [{ inputTokens: 20, outputTokens: 60, cacheReadTokens: 5970, cacheWriteTokens: 10, totalTokens: 6060 }])
    } else {
      assert.deepEqual(usage, [{ inputTokens: 88, outputTokens: 150, cacheReadTokens: 5868, cacheWriteTokens: 44, totalTokens: 6150 }])
    }
    if (scenario === 'cached' || withTranscript) {
      samples.push(...usage)
      const cacheRead = samples.reduce((sum, u) => sum + (u.cacheReadTokens ?? 0), 0)
      const promptTokens = samples.reduce((sum, u) => sum + u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0), 0)
      assert.equal(cacheRead / promptTokens, 0.978)
    }
  })
}

test('resolved reasoning defaults match persistent ACP selection after returning to Default', async () => {
  const { adapter, pool, cfg } = createHarness()
  const model = 'gemini-4-neon'
  const resolve = async () => (await adapter.resolveModel(PROVIDER_ID, model)).reasoning
  const turn = (effort?: string) => collectChunks(adapter.stream({ provider: PROVIDER_ID, model,
    reasoningEffort: effort, sessionId: fixtureSession('reasoning'), messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  } as GenerateOptions<string>))
  try {
    const listed = (await adapter.listModels(PROVIDER_ID)).map(m => m.id)
    assert.deepEqual(listed, ['gemini-4-neon', 'claude-sonnet-5-5'])
    assert.deepEqual(pool.getStatus().models.map(m => m.value), listed)
    assert.deepEqual((await resolve())?.efforts.map(e => e.id), ['low', 'medium', 'high'])
    assert.equal((await resolve())?.defaultEffort, 'medium')
    cfg.defaultEffort = 'invalid'
    assert.equal((await resolve())?.defaultEffort, 'medium')
    cfg.defaultEffort = 'high'
    assert.equal((await resolve())?.defaultEffort, 'high')
    assert.equal((await adapter.resolveModel(PROVIDER_ID, `${model}-low`)).reasoning?.defaultEffort, 'low')
    await turn('low')
    assert.equal(pool.getStatus().sessions[0]?.currentEffort, 'low')
    await turn()
    assert.equal(pool.getStatus().sessions[0]?.currentEffort, 'high')
    assert.equal(pool.getStatus().sessions[0]?.contextUsed, null) // billing alone is not occupancy
  } finally { pool.dispose() }
})

test('AcpAdapter.stream() propagates AbortSignal to session/cancel and finishes as aborted', async () => {
  const { adapter, pool } = createHarness()
  try {
    const ac = new AbortController()
    const chunks: StreamChunk[] = []

    for await (const chunk of adapter.stream({
      provider: PROVIDER_ID,
      model: 'gemini-4-neon',
      messages: [fixtureUser('SLOW_CANCEL test')],
      sessionId: fixtureSession('dsh-cancel-conv'),
      signal: ac.signal,
    } as GenerateOptions<string>)) {
      chunks.push(chunk)
      if (chunk.type === 'text-delta') {
        ac.abort()
      }
    }

    const text = chunks
      .filter((c) => c.type === 'text-delta')
      .map((c) => c.text)
      .join('')
    assert.equal(text, 'working...')

    const finish = chunks.find((c) => c.type === 'finish')
    assert.ok(finish && finish.type === 'finish')
    assert.equal(finish.reason.kind, 'aborted')

    // Ensure the underlying session remains usable after cancellation
    const followUp = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('after cancel')],
        sessionId: fixtureSession('dsh-cancel-conv'),
      } as GenerateOptions<string>),
    )
    const followText = followUp
      .filter((c) => c.type === 'text-delta')
      .map((c) => c.text)
      .join('')
    assert.equal(followText, '[sess_1#2] after cancel')
  } finally {
    pool.dispose()
  }
})

test('AcpAdapter.stream() emits live pending tool card immediately, merges incremental completion, and resumes', async () => {
  const { adapter, pool, mirrorTool } = createHarness()
  const mirrorSchema = { name: MIRROR_TOOL_NAME, description: '', parameters: { type: 'object', properties: {} } }
  try {
    const t0 = Date.now()
    const span1 = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        tools: [mirrorSchema],
        messages: [fixtureUser('run LIVE_TOOL_INCREMENTAL')],
        sessionId: 'dsh-live-tool',
      } as unknown as GenerateOptions<string>),
    )
    const toolBlockEnd = span1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
    assert.ok(toolBlockEnd && toolBlockEnd.type === 'block-end' && toolBlockEnd.block.type === 'tool-call')
    const parsedArgs = JSON.parse(toolBlockEnd.block.arguments) as Record<string, unknown>
    assert.equal(parsedArgs.toolCallId, 'tc_live')
    assert.deepEqual(mirrorTool.presentCall?.(parsedArgs), {
      card: 'terminal',
      title: 'echo live',
      description: 'Run live echo',
      cwd: '/tmp',
    })

    // mirrorTool.execute awaits the delayed completion frame (which omits name/rawInput)
    const value = (await mirrorTool.execute(parsedArgs, { agent: { session: { id: 'dsh-live-tool' } } } as ToolRunContext)) as Record<string, unknown>
    assert.ok(Date.now() - t0 >= 60)
    const rendered = mirrorTool.output.render(parsedArgs, value as never)
    const meta = mirrorTool.output.presentationMeta?.(parsedArgs, value as never)
    assert.deepEqual(mirrorTool.presentResult?.(parsedArgs, { content: rendered, isError: false, meta }), {
      card: 'terminal',
      title: 'echo live',
      output: 'live ok\n',
      exitCode: 0,
    })

    const span2 = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        tools: [mirrorSchema],
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'run LIVE_TOOL_INCREMENTAL' }] },
          { role: 'assistant', content: [toolBlockEnd.block] },
          { role: 'tool', toolCallId: toolBlockEnd.block.id, content: rendered, isError: false },
        ],
        sessionId: 'dsh-live-tool',
      } as unknown as GenerateOptions<string>),
    )
    assert.equal(span2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Live tool finished.')
  } finally {
    pool.dispose()
  }
})

test('standard native edit mirrors omit large UTF-8 bodies, preserve small calls and leave PTC arguments intact', async t => {
  const h = createHarness()
  t.after(() => h.pool.dispose())
  for (const mode of ['small', 'large', 'PTC']) {
    const ptc = mode === 'PTC'
    const sessionId = 'edit-size-' + mode
    const body = mode === 'small' ? 'new' : '备'.repeat(2400)
    const input = { Path: 'notes', Edits: [{ Target: 'old', Replacement: body, StartLine: 9 }, { Target: 'delete', Replacement: '' }] }
    const chunks = await collectChunks(h.adapter.stream({ provider: PROVIDER_ID, model: 'gemini-4-neon', sessionId,
      tools: [{ name: ptc ? WRAPPER_TOOL_NAME : MIRROR_TOOL_NAME, description: '', parameters: { type: 'object' } }],
      messages: [...(ptc ? [fixturePtcSdk(MIRROR_TOOL_NAME)] : []), fixtureUser('MIRROR_EDIT_SIZE ' + mode.toUpperCase())],
    } as unknown as GenerateOptions))
    const calls = chunks.flatMap(c => c.type === 'block-end' && c.block.type === 'tool-call' ? [c.block] : [])
    assert.equal(calls.length, 1)
    const call = calls[0]!
    assert.equal(call.name, ptc ? WRAPPER_TOOL_NAME : MIRROR_TOOL_NAME)
    const payload = JSON.parse(call.arguments)
    if (ptc) {
      const args = JSON.parse(payload.code.slice(payload.code.indexOf('](') + 2, -1))
      assert.deepEqual(args.input, input)
      assert.deepEqual(args.locations, [{ path: 'notes', line: 9 }])
      assert.ok(args.title.includes('备'))
      assert.equal(payload.description, 'Mirror ' + args.title)
      continue
    }
    assert.equal(payload.toolCallId, 'tc_edit_size')
    assert.equal(payload.tool, 'edit_file')
    assert.deepEqual(h.runs.get(payload.run)?.getToolCall(payload.step)?.rawInput, input)
    if (mode === 'small') {
      assert.deepEqual(payload.input, input)
      assert.equal(payload.title, 'Edit notes')
    } else {
      assert.ok(Buffer.byteLength(call.arguments) < 512)
      assert.doesNotMatch(call.arguments, /备|delete|Replacement/)
      assert.deepEqual(payload.input, { bodyOmitted: true, Path: 'notes', StartLine: 9, editCount: 2 })
    }
    const value = await h.mirrorTool.execute(payload, { agent: { session: { id: sessionId } } } as ToolRunContext)
    assert.deepEqual(h.mirrorTool.output.render(payload, value as never), [{ type: 'text', text: 'edit receipt' }])
  }
})

test('empty placeholder in_progress tool emits immediately and upgrades via presentationMeta on completion', async () => {
  const { adapter, pool, mirrorTool } = createHarness()
  const mirrorSchema = { name: MIRROR_TOOL_NAME, description: '', parameters: { type: 'object', properties: {} } }
  try {
    const span1 = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        tools: [mirrorSchema],
        messages: [fixtureUser('EMPTY_PLACEHOLDER_TOOL')],
        sessionId: 'dsh-empty-tool',
      } as unknown as GenerateOptions<string>),
    )
    const toolBlockEnd = span1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
    assert.ok(toolBlockEnd && toolBlockEnd.type === 'block-end' && toolBlockEnd.block.type === 'tool-call')
    const parsedArgs = JSON.parse(toolBlockEnd.block.arguments) as Record<string, unknown>
    assert.equal(mirrorTool.presentCall?.(parsedArgs)?.card, 'generic')

    const value = (await mirrorTool.execute(parsedArgs, { agent: { session: { id: 'dsh-empty-tool' } } } as ToolRunContext)) as Record<string, unknown>
    const rendered = mirrorTool.output.render(parsedArgs, value as never)
    const meta = mirrorTool.output.presentationMeta?.(parsedArgs, value as never)
    assert.deepEqual(mirrorTool.presentResult?.(parsedArgs, { content: rendered, isError: false, meta }), {
      card: 'terminal',
      title: 'echo late',
      output: 'late\n',
      exitCode: 0,
    })
  } finally {
    pool.dispose()
  }
})

test('aborting exec.signal during live mirrorTool.execute cancels the underlying ACP turn', async () => {
  const { adapter, pool, mirrorTool } = createHarness()
  const mirrorSchema = { name: MIRROR_TOOL_NAME, description: '', parameters: { type: 'object', properties: {} } }
  try {
    const span1 = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        tools: [mirrorSchema],
        messages: [fixtureUser('SLOW_TOOL_CANCEL')],
        sessionId: 'dsh-tool-abort',
      } as unknown as GenerateOptions<string>),
    )
    const toolBlockEnd = span1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
    assert.ok(toolBlockEnd && toolBlockEnd.type === 'block-end' && toolBlockEnd.block.type === 'tool-call')
    const parsedArgs = JSON.parse(toolBlockEnd.block.arguments) as Record<string, unknown>

    const ac = new AbortController()
    setTimeout(() => ac.abort(), 40)
    const value = (await mirrorTool.execute(parsedArgs, {
      agent: { session: { id: 'dsh-tool-abort' } },
      signal: ac.signal,
    } as ToolRunContext)) as { output: string; isError: boolean }
    assert.equal(value.isError, true)
    assert.match(value.output, /aborted/i)

    // Wait briefly for cancelled turn to settle, then verify session remains usable
    await new Promise(r => setTimeout(r, 30))
    const follow = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('ping after abort')],
        sessionId: fixtureSession('dsh-tool-abort'),
      } as GenerateOptions<string>),
    )
    assert.equal(follow.filter(c => c.type === 'text-delta').map(c => c.text).join(''), '[sess_1#2] ping after abort')
  } finally {
    pool.dispose()
  }
})

test('parallel tool calls with out-of-order completion resume cleanly without duplicates and Code Mode retains input', async () => {
  const { adapter, pool, mirrorTool } = createHarness()
  const mirrorSchema = { name: MIRROR_TOOL_NAME, description: '', parameters: { type: 'object', properties: {} } }
  const codeSchema = { name: WRAPPER_TOOL_NAME, description: '', parameters: { type: 'object', properties: {} } }
  try {
    const span1 = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        tools: [mirrorSchema],
        messages: [fixtureUser('PARALLEL_TOOLS')],
        sessionId: 'dsh-parallel',
      } as unknown as GenerateOptions<string>),
    )
    const toolBlocks = span1
      .filter((c): c is Extract<StreamChunk, { type: 'block-end' }> => c.type === 'block-end' && c.block.type === 'tool-call')
      .map(c => c.block as Extract<typeof c.block, { type: 'tool-call' }>)
    assert.ok(toolBlocks.length >= 1)

    // Execute every emitted tool call concurrently and feed results back in reverse order
    const results = await Promise.all(
      toolBlocks.map(async (b) => {
        const args = JSON.parse(b.arguments) as Record<string, unknown>
        const value = await mirrorTool.execute(args, { agent: { session: { id: 'dsh-parallel' } } } as ToolRunContext)
        return {
          role: 'tool',
          toolCallId: b.id,
          content: mirrorTool.output.render(args, value as never),
          isError: false,
        }
      }),
    )

    let messages: unknown[] = [
      { role: 'user', content: [{ type: 'text', text: 'PARALLEL_TOOLS' }] },
      { role: 'assistant', content: toolBlocks },
      ...results.reverse(),
    ]
    let finalText = ''
    const seenToolCallIds = new Set(toolBlocks.map(b => (JSON.parse(b.arguments) as { toolCallId?: string }).toolCallId))

    for (let hop = 0; hop < 3; hop++) {
      const nextSpan = await collectChunks(
        adapter.stream({
          provider: PROVIDER_ID,
          model: 'gemini-4-neon',
          tools: [mirrorSchema],
          messages,
          sessionId: 'dsh-parallel',
        } as unknown as GenerateOptions<string>),
      )
      finalText += nextSpan.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      const moreTools = nextSpan
        .filter((c): c is Extract<StreamChunk, { type: 'block-end' }> => c.type === 'block-end' && c.block.type === 'tool-call')
        .map(c => c.block as Extract<typeof c.block, { type: 'tool-call' }>)
      if (moreTools.length === 0) break
      const moreResults = await Promise.all(
        moreTools.map(async (b) => {
          const args = JSON.parse(b.arguments) as Record<string, unknown>
          assert.equal(seenToolCallIds.has(args.toolCallId as string), false)
          seenToolCallIds.add(args.toolCallId as string)
          const value = await mirrorTool.execute(args, { agent: { session: { id: 'dsh-parallel' } } } as ToolRunContext)
          return { role: 'tool', toolCallId: b.id, content: mirrorTool.output.render(args, value as never), isError: false }
        }),
      )
      messages = [...messages, { role: 'assistant', content: moreTools }, ...moreResults]
    }
    assert.equal(seenToolCallIds.size, 2)
    assert.equal(finalText, 'Both parallel tools done.')

    // Code Mode preserves bounded input inside run_code wrapper
    const codeSpan = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        tools: [codeSchema],
        messages: [fixturePtcSdk(MIRROR_TOOL_NAME), fixtureUser('LIVE_TOOL_INCREMENTAL')],
        sessionId: 'dsh-code-mode',
      } as unknown as GenerateOptions<string>),
    )
    const codeBlock = codeSpan.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
    assert.ok(codeBlock && codeBlock.type === 'block-end' && codeBlock.block.type === 'tool-call')
    assert.equal(codeBlock.block.name, WRAPPER_TOOL_NAME)
    const wrapperArgs = JSON.parse(codeBlock.block.arguments) as { code: string }
    assert.match(wrapperArgs.code, /echo live/)
  } finally {
    pool.dispose()
  }
})

test('host system instructions pass via prompt blocks (never _meta.antigravity.systemPrompt.append), skip when unchanged, and update inline on change', async () => {
  const { adapter, pool } = createHarness()
  try {
    const t1 = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        system: 'Rule Alpha',
        messages: [
          createSystemMessage('You are an AI agent powered by DeepSeek Harness.'),
          fixtureUser('ECHO_SYSTEM 1'),
        ],
        sessionId: 'dsh-sys',
      } as GenerateOptions<string>),
    )
    const out1 = t1.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.match(out1, /^SYS=NONE\|\|PROMPT=<host_system_instructions>[\s\S]*Rule Alpha[\s\S]*DeepSeek Harness[\s\S]*<\/host_system_instructions>/)

    // Unchanged system prompt should not inject updated tag
    const t2 = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        system: 'Rule Alpha',
        messages: [
          createSystemMessage('You are an AI agent powered by DeepSeek Harness.'),
          fixtureUser('ECHO_SYSTEM 2'),
        ],
        sessionId: 'dsh-sys',
      } as GenerateOptions<string>),
    )
    const out2 = t2.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(out2.includes('<host_system_instructions>'), false)
    assert.equal(out2.includes('<host_system_instructions_updated>'), false)

    // Changed system prompt injects updated tag without destroying persistent session
    const t3 = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        system: 'Rule Beta',
        messages: [fixtureUser('ECHO_SYSTEM 3')],
        sessionId: fixtureSession('dsh-sys'),
      } as GenerateOptions<string>),
    )
    const out3 = t3.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.match(out3, /<host_system_instructions_updated>[\s\S]*Rule Beta[\s\S]*<\/host_system_instructions_updated>/)
    assert.equal(pool.getStatus().activeSessions, 1)

    // Clearing system prompt does NOT inject an empty updated tag
    const t4 = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('ECHO_SYSTEM 4')],
        sessionId: fixtureSession('dsh-sys'),
      } as GenerateOptions<string>),
    )
    const out4 = t4.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(out4.includes('<host_system_instructions_updated>'), false)
  } finally {
    pool.dispose()
  }

  // Still works identically when peer does not advertise systemPrompt.append
  const prevEnv = process.env.FAKE_NO_SYSTEM_APPEND
  process.env.FAKE_NO_SYSTEM_APPEND = '1'
  const fallbackHarness = createHarness()
  try {
    const fb = await collectChunks(
      fallbackHarness.adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        system: 'Fallback Rule',
        messages: [fixtureUser('ECHO_SYSTEM fb')],
        sessionId: fixtureSession('dsh-sys-fb'),
      } as GenerateOptions<string>),
    )
    const out = fb.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.match(out, /^SYS=NONE\|\|PROMPT=<host_system_instructions>[\s\S]*Fallback Rule/)
  } finally {
    if (prevEnv === undefined) delete process.env.FAKE_NO_SYSTEM_APPEND
    else process.env.FAKE_NO_SYSTEM_APPEND = prevEnv
    fallbackHarness.pool.dispose()
  }
})

test('options.purpose auxiliary calls enforce mode=default, deny all permissions, stay out of main sessions, and anonymous non-purpose still rejects', async () => {
  const { adapter, pool } = createHarness()
  try {
    const auxChunks = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        purpose: 'session-title',
        system: 'Generate a short title.',
        messages: [fixtureUser('AUX_TRY_TOOL')],
      } as GenerateOptions<string>),
    )
    const auxText = auxChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(auxText, 'AUX_MODE=default|READ=false|EXEC=false|SYS=NONE')
    assert.equal(pool.getStatus().activeSessions, 0)
    const usage = auxChunks.find(c => c.type === 'usage')
    assert.ok(usage && usage.type === 'usage' && usage.usage.inputTokens === 40)

    const auxSysChunks = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        purpose: 'compaction',
        system: 'Summarize concisely.',
        messages: [
          createSystemMessage('You are an AI agent powered by DeepSeek Harness.'),
          fixtureUser('ECHO_SYSTEM aux'),
        ],
      } as GenerateOptions<string>),
    )
    const auxSysText = auxSysChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.match(auxSysText, /^SYS=NONE\|\|PROMPT=<host_system_instructions>[\s\S]*Summarize concisely\.[\s\S]*Auxiliary Task: compaction/)

    // Missing sessionId WITHOUT purpose must still throw
    await assert.rejects(
      async () => collectChunks(adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('anonymous')],
      } as GenerateOptions<string>)),
      /identified DSH conversation turn/,
    )
  } finally {
    pool.dispose()
  }
})

test('AcpRpcError preserves persistent process and releases turn lock immediately; AcpTimeoutError invalidates without retry', async () => {
  const { adapter, pool, cfg } = createHarness()
  try {
    // Turn 1: clean JSON-RPC error -> process stays alive & active turn lock is released synchronously
    const errTurn = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('RPC_ERR_RECOVERABLE')],
        sessionId: fixtureSession('dsh-rpc-keep'),
      } as GenerateOptions<string>),
    )
    const errFinish = errTurn.find(c => c.type === 'finish')
    assert.ok(errFinish && errFinish.type === 'finish' && errFinish.reason.kind === 'error')
    assert.equal(pool.getStatus().activeSessions, 1)

    // Immediate next turn reuses exact same sess_1 (#2) with no lock race
    const okTurn = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('still alive')],
        sessionId: fixtureSession('dsh-rpc-keep'),
      } as GenerateOptions<string>),
    )
    assert.equal(okTurn.filter(c => c.type === 'text-delta').map(c => c.text).join(''), '[sess_1#2] still alive')

    // Timeout MUST invalidate process, never auto-retry, and attach sanitized stderr
    cfg.requestTimeoutMs = 150
    const timeoutTurn = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('TIMEOUT_NEVER_REPLY')],
        sessionId: fixtureSession('dsh-rpc-keep'),
      } as GenerateOptions<string>),
    )
    const timeoutFinish = timeoutTurn.find(c => c.type === 'finish')
    assert.ok(timeoutFinish && timeoutFinish.type === 'finish' && timeoutFinish.reason.kind === 'error')
    assert.match(timeoutFinish.reason.failure.message, /timed out/)
    assert.match(timeoutFinish.reason.failure.message, /upstream slow hang/)
    assert.equal(timeoutFinish.reason.failure.message.includes('super_secret_token_999'), false)
    assert.equal(pool.getStatus().activeSessions, 0)
  } finally {
    pool.dispose()
  }
})

test('pre-output process crash auto-recovers once with digest, reports sanitized stderr on repeat crash, and cleans zombie sessions on idle exit', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-crash-'))
  const counterFile = path.join(tmpDir, 'crash-count')
  const syncCrashFile = path.join(tmpDir, 'sync-crash-count')
  const prevCounter = process.env.FAKE_CRASH_COUNTER_FILE
  const prevAlways = process.env.FAKE_CRASH_ALWAYS
  const prevSync = process.env.FAKE_CRASH_ON_SYNC_FILE

  const { adapter, pool } = createHarness()
  try {
    // 1. Pre-output crash on first attempt -> silently recreates and succeeds on retry 1/1
    process.env.FAKE_CRASH_COUNTER_FILE = counterFile
    delete process.env.FAKE_CRASH_ALWAYS
    const recovered = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [
          fixtureUser('earlier context'),
          fixtureAssistant('earlier answer'),
          fixtureUser('CRASH_BEFORE_OUTPUT now'),
        ],
        sessionId: 'dsh-crash-once',
      } as GenerateOptions<string>),
    )
    const recoveredText = recovered.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.match(recoveredText, /^RECOVERED:/)
    assert.match(recoveredText, /earlier context/)

    // 2. Crash during syncSessionOptions on reused session also auto-recovers once
    process.env.FAKE_CRASH_ON_SYNC_FILE = syncCrashFile
    const syncRecovered = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'claude-sonnet-5-5',
        messages: [fixtureUser('after sync crash')],
        sessionId: fixtureSession('dsh-crash-once'),
      } as GenerateOptions<string>),
    )
    assert.match(syncRecovered.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /after sync crash/)
    delete process.env.FAKE_CRASH_ON_SYNC_FILE

    // 3. Persistent crash (2x) stops after 1 retry and surfaces sanitized stderr
    process.env.FAKE_CRASH_ALWAYS = '1'
    const failed = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('CRASH_BEFORE_OUTPUT again')],
        sessionId: fixtureSession('dsh-crash-always'),
      } as GenerateOptions<string>),
    )
    const failFinish = failed.find(c => c.type === 'finish')
    assert.ok(failFinish && failFinish.type === 'finish' && failFinish.reason.kind === 'error')
    assert.match(failFinish.reason.failure.message, /fatal peer crash/)
    assert.equal(failFinish.reason.failure.message.includes('AIzaSySecretKey'), false)
    assert.match(failFinish.reason.failure.message, /\[REDACTED\]/)
    delete process.env.FAKE_CRASH_ALWAYS
    delete process.env.FAKE_CRASH_COUNTER_FILE

    // 4. Idle unexpected exit automatically evicts zombie session via onExit
    const idleTurn = await collectChunks(
      adapter.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('EXIT_IDLE_SOON')],
        sessionId: fixtureSession('dsh-idle-exit'),
      } as GenerateOptions<string>),
    )
    assert.equal(idleTurn.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'bye soon')
    await new Promise(r => setTimeout(r, 150))
    assert.equal(pool.getStatus().sessions.some(s => s.dshSessionKey === 'dsh-idle-exit'), false)
  } finally {
    if (prevCounter === undefined) delete process.env.FAKE_CRASH_COUNTER_FILE
    else process.env.FAKE_CRASH_COUNTER_FILE = prevCounter
    if (prevAlways === undefined) delete process.env.FAKE_CRASH_ALWAYS
    else process.env.FAKE_CRASH_ALWAYS = prevAlways
    if (prevSync === undefined) delete process.env.FAKE_CRASH_ON_SYNC_FILE
    else process.env.FAKE_CRASH_ON_SYNC_FILE = prevSync
    pool.dispose()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('EgressGuard blocks HK main chat & auxiliary calls with zero subprocess launches, guards reused sessions on TTL drift, circuit-breaks runtime 400, and fails over across MultiAccountPool', async () => {
  // 1. Single account on HK: main chat & auxiliary call must spawn 0 subprocesses
  let launches = 0
  let currentCountry: 'HK' | 'US' = 'HK'
  let fakeNow = Date.now()
  let probes = 0
  const cfg1 = resolveConfig({ enabled: true, geoFenceMode: 'block', requestTimeoutMs: 10_000 })
  const guard1 = new EgressGuard({
    now: () => fakeNow,
    probeFn: async () => {
      probes++
      return {
        status: currentCountry === 'HK' ? 'unsupported' : 'supported',
        country: currentCountry,
        ipMasked: '203.0.113.*',
        proxyMode: 'proxy',
        probeSource: 'mock-trace',
      }
    },
  })
  const runs1 = new AcpRunStore()
  const pool1 = new AcpSessionPool({
    ...fakeHost,
    accountProvider: new MultiAccountPool({ accounts: [{ id: FIXTURE_ACCOUNT_ID, source: 'host' }], now: () => fakeNow }),
    egressGuard: guard1,
    getConfig: () => cfg1,
    resolveBin: () => FAKE_AGY_BIN,
    prepareArgv: async (argv) => {
      launches++
      return argv
    },
  })
  const adapter1 = new AcpAdapter({ getConfig: () => cfg1, pool: pool1, runs: runs1 })

  try {
    const blockedMain = await collectChunks(
      adapter1.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('hello from HK')],
        sessionId: fixtureSession('dsh-hk-block'),
      } as GenerateOptions<string>),
    )
    const finMain = blockedMain.find(c => c.type === 'finish')
    assert.ok(finMain && finMain.type === 'finish' && finMain.reason.kind === 'error')
    assert.match(finMain.reason.failure.message, /\[安全拦截\].*HK/)
    assert.equal(launches, 0, 'main chat must not launch agy subprocess when egress is HK')

    const blockedAux = await collectChunks(
      adapter1.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        purpose: 'session-title',
        messages: [fixtureUser('summarize title')],
      } as GenerateOptions<string>),
    )
    const finAux = blockedAux.find(c => c.type === 'finish')
    assert.ok(finAux && finAux.type === 'finish' && finAux.reason.kind === 'error')
    assert.match(finAux.reason.failure.message, /\[安全拦截\].*HK/)
    assert.equal(launches, 0, 'auxiliary call must not launch agy subprocess when egress is HK')

    // 2. Switch VPN to US + manual check -> creates session; then TTL expires & drifts to HK -> reused session blocked locally!
    currentCountry = 'US'
    await pool1.checkAccountEgress(FIXTURE_ACCOUNT_ID)
    const turn1 = await collectChunks(
      adapter1.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('turn 1 on US')],
        sessionId: fixtureSession('dsh-drift-reuse'),
      } as GenerateOptions<string>),
    )
    assert.equal(turn1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), '[sess_1#1] turn 1 on US')
    assert.equal(launches, 1)

    // Advance past 5-minute supported TTL and flip node to HK
    fakeNow += 301_000
    currentCountry = 'HK'
    const driftedTurn2 = await collectChunks(
      adapter1.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('turn 2 drifted to HK')],
        sessionId: fixtureSession('dsh-drift-reuse'),
      } as GenerateOptions<string>),
    )
    const finDrift = driftedTurn2.find(c => c.type === 'finish')
    assert.ok(finDrift && finDrift.type === 'finish' && finDrift.reason.kind === 'error')
    assert.match(finDrift.reason.failure.message, /\[安全拦截\].*HK/)
    assert.equal(launches, 1)

    // Switch back to US -> existing persistent session [sess_1] resumes at turn #2 (proving turn 2 never reached fake-agy!)
    currentCountry = 'US'
    await pool1.checkAccountEgress(FIXTURE_ACCOUNT_ID)
    const turn3 = await collectChunks(
      adapter1.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('turn 3 back on US')],
        sessionId: fixtureSession('dsh-drift-reuse'),
      } as GenerateOptions<string>),
    )
    assert.equal(turn3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), '[sess_1#2] turn 3 back on US')

    // 3. Leaked upstream Google 400 (`FORCE_GEO_400`) during valid cache window immediately arms local circuit breaker
    const leaked400 = await collectChunks(
      adapter1.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('FORCE_GEO_400')],
        sessionId: fixtureSession('dsh-drift-reuse'),
      } as GenerateOptions<string>),
    )
    const fin400 = leaked400.find(c => c.type === 'finish')
    assert.ok(fin400 && fin400.type === 'finish' && fin400.reason.kind === 'error')
    assert.match(fin400.reason.failure.message, /\[地域限制熔断\]/)
    assert.equal(pool1.getStatus().accounts[0]?.egress?.probeSource, 'runtime-400')
    assert.equal(pool1.getStatus().activeSessions, 0, 'sticky agy process must be torn down after geo 400')

    // Immediate next turn (1ms later!) is blocked locally BEFORE sending `session/prompt` to fake-agy
    const blockedAfter400 = await collectChunks(
      adapter1.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('immediate follow-up')],
        sessionId: fixtureSession('dsh-drift-reuse'),
      } as GenerateOptions<string>),
    )
    const finNext = blockedAfter400.find(c => c.type === 'finish')
    assert.ok(finNext && finNext.type === 'finish' && finNext.reason.kind === 'error')
    assert.match(finNext.reason.failure.message, /\[安全拦截\]/)

    // 3b. Inline `⚠ FAILED_PRECONDITION (code 400)` with end_turn & zero usage (read-only sandbox fallback)
    //     also triggers runtime-400 circuit breaker and tears down the sticky process.
    await pool1.checkAccountEgress(FIXTURE_ACCOUNT_ID)
    const inlineGeoTurn = await collectChunks(
      adapter1.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('INLINE_GEO_400')],
        sessionId: fixtureSession('dsh-inline-geo'),
      } as GenerateOptions<string>),
    )
    const finInlineGeo = inlineGeoTurn.find(c => c.type === 'finish')
    assert.ok(finInlineGeo && finInlineGeo.type === 'finish' && finInlineGeo.reason.kind === 'error')
    assert.match(finInlineGeo.reason.failure.message, /\[地域限制熔断\]/)
    assert.equal(pool1.getStatus().accounts[0]?.egress?.probeSource, 'runtime-400')
    assert.equal(pool1.getStatus().activeSessions, 0, 'sticky agy process must be torn down after inline geo 400')

    // Disabling releases the existing geo cooldown. Manual results stay visible but never gate a turn.
    cfg1.geoFenceMode = 'off'
    pool1.onGeoPolicyChanged()
    currentCountry = 'HK'
    const beforeManual = probes
    await pool1.checkAccountEgress(FIXTURE_ACCOUNT_ID)
    assert.equal(probes, beforeManual + 1)
    assert.equal(pool1.getStatus().accounts[0]?.egress?.country, 'HK')
    for (const [prompt, aux] of [['FORCE_GEO_400', false], ['INLINE_GEO_400', false], ['FORCE_GEO_400', true], ['after refusal', false]] as const) {
      const chunks = await collectChunks(adapter1.stream({ provider: PROVIDER_ID, model: 'gemini-4-neon',
        ...(aux ? { purpose: 'session-title' } : { sessionId: fixtureSession('geo-off') }), messages: [fixtureUser(prompt)],
      } as GenerateOptions<string>))
      const end = chunks.find(c => c.type === 'finish')
      if (prompt === 'after refusal') {
        assert.equal(end?.reason.kind, 'stop', 'same account can be used immediately after a geo refusal')
      } else {
        assert.ok(end?.reason.kind === 'error')
        assert.match(end.reason.failure.message, /location is not supported/i)
        assert.doesNotMatch(end.reason.failure.message, /熔断|60 秒/)
      }
      assert.equal(probes, beforeManual + 1, 'no automatic checks or background reprobes when off')
      assert.equal(pool1.getStatus().activeSessions, 1, 'main connection remains open')
    }
  } finally {
    pool1.dispose()
  }

  // 4. MultiAccountPool: Account A (HK) is skipped with 0 subprocess launches, seamlessly failing over to Account B (US)
  const cfgMulti = resolveConfig({
    enabled: true,
    geoFenceMode: 'block',
    accounts: [
      { id: 'acct-hk', label: '香港节点账号', env: { FAKE_ACCOUNT_TAG: 'acct-hk' } },
      { id: 'acct-us', label: '美国节点账号', env: { FAKE_ACCOUNT_TAG: 'acct-us' } },
    ],
  })
  const launchedEnvs: string[] = []
  const multiPool = new MultiAccountPool({ accounts: cfgMulti.accounts })
  const multiGuard = new EgressGuard({
    probeFn: async (accountId) => ({
      status: accountId === 'acct-hk' ? 'unsupported' : 'supported',
      country: accountId === 'acct-hk' ? 'HK' : 'US',
      ipMasked: '198.51.100.*',
      proxyMode: 'proxy',
      probeSource: 'mock',
    }),
  })
  const poolMulti = new AcpSessionPool({
    ...fakeHost,
    accountProvider: multiPool,
    egressGuard: multiGuard,
    getConfig: () => cfgMulti,
    resolveBin: () => FAKE_AGY_BIN,
    prepareArgv: async (argv) => {
      launchedEnvs.push(argv.join(' '))
      return argv
    },
  })
  const adapterMulti = new AcpAdapter({ getConfig: () => cfgMulti, pool: poolMulti, runs: new AcpRunStore() })

  try {
    const failoverTurn = await collectChunks(
      adapterMulti.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('hello multi geo')],
        sessionId: fixtureSession('dsh-multi-geo'),
      } as GenerateOptions<string>),
    )
    const text = failoverTurn.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(text, '<acct-us> [sess_1#1] hello multi geo')
    assert.equal(launchedEnvs.length, 1, 'only acct-us should launch an agy subprocess')
    assert.equal(poolMulti.getStatus().sessions[0]?.accountId, 'acct-us')
    assert.equal(poolMulti.getStatus().accounts.find(a => a.id === 'acct-hk')?.egress?.status, 'unsupported')
    assert.equal(poolMulti.getStatus().accounts.find(a => a.id === 'acct-us')?.egress?.status, 'supported')
  } finally {
    poolMulti.dispose()
  }
})

for (const scenario of ['before grant', 'after grant', 'repeat exit', 'caller cancelled', 'policy changed'] as const) {
  test(`SIGTERM during a mirror tool call: ${scenario}`, { timeout: 10_000 }, async t => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'dsh-approval-exit-'))
    const sessionId = 'approval-test'
    const cfg = resolveConfig({ mcpBridge: false })
    const runs = new AcpRunStore()
    const logs: string[] = []
    const caller = new AbortController()
    let approvals = 0
    let oldApprovalClosed = false
    let approvalPolicy: 'ask' | 'never' = 'ask'
    const pool = new AcpSessionPool({
      ...fakeHost, accountProvider: createFixtureAccountProvider(), resolveBin: () => FAKE_AGY_BIN, getConfig: () => cfg,
      readPolicy: () => ({ sessionId, workspaceRoot: cwd, mode: 'workspace-write', preset: 'workspace-write', approval: approvalPolicy }),
      log: message => logs.push(message),
      async onPermission(_req, _key, signal) {
        approvals++
        if (scenario !== 'after grant' && (approvals === 1 || scenario === 'repeat exit')) {
          const launch = logs.findLast(line => line.startsWith('ACP started'))
          const pid = Number(launch?.match(/pid=(\d+)/)?.[1])
          assert.ok(pid > 0)
          process.kill(pid, 'SIGTERM')
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
          oldApprovalClosed = true
        }
        return { outcome: { outcome: 'selected', optionId: 'allow' } }
      },
    })
    t.after(() => { pool.dispose(); rmSync(cwd, { recursive: true, force: true }) })
    const adapter = new AcpAdapter({ pool, runs, getConfig: () => cfg })
    const mirror = defineAgyAcpMirrorTool(runs)
    const history: Message[] = [
      fixtureUser('earlier context'),
      fixtureAssistant('ack'),
      fixtureUser('APPROVAL_EXIT' + (scenario === 'after grant' ? ' AFTER_GRANT' : '')),
    ]
    const stream = () => collectChunks(adapter.stream({ provider: PROVIDER_ID, model: 'gemini-4-neon', sessionId, messages: history, signal: caller.signal,
      tools: [{ name: MIRROR_TOOL_NAME, description: '', parameters: { type: 'object', properties: {} } }] } as unknown as GenerateOptions<string>))
    async function mirrorResult(chunks: StreamChunk[]) {
      const end = chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
      assert.ok(end?.type === 'block-end' && end.block.type === 'tool-call')
      const args = JSON.parse(end.block.arguments)
      const result = await mirror.execute(args, { agent: { session: { id: sessionId } } } as ToolRunContext)
      const content = mirror.output.render(args, result as never)
      history.push(createAssistantMessage({ source: { provider: PROVIDER_ID, model: 'gemini-4-neon' }, content: [end.block] }),
        createToolResultMessage({ callId: end.block.id, content, isError: false }))
      return result as { output: string; isError: boolean }
    }

    const first = await mirrorResult(await stream())
    assert.equal(first.isError, true)
    if (scenario === 'after grant') {
      assert.match(first.output, /已获准执行/)
    } else {
      assert.equal(oldApprovalClosed, true)
      assert.match(first.output, /尚未获准执行/)
      assert.equal(existsSync(path.join(cwd, 'executions')), false)
    }
    if (scenario === 'caller cancelled') caller.abort()
    if (scenario === 'policy changed') approvalPolicy = 'never'
    let next = await stream()
    if (scenario === 'before grant' || scenario === 'repeat exit') {
      await mirrorResult(next)
      next = await stream()
      assert.equal(approvals, 2)
    } else {
      assert.equal(approvals, 1)
    }
    assert.ok(logs.some(line => line.includes(`phase=${scenario === 'after grant' ? 'after-grant' : 'permission-pending'}`)))
    const finish = next.find(c => c.type === 'finish')
    assert.equal(finish?.reason.kind, scenario === 'before grant' ? 'stop' : scenario === 'caller cancelled' ? 'aborted' : 'error')
    if (scenario === 'before grant') {
      assert.match(next.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /earlier context/)
    }
    if (scenario === 'after grant' || scenario === 'before grant') {
      assert.equal(readFileSync(path.join(cwd, 'executions'), 'utf8'), 'executed\n')
    } else {
      assert.equal(existsSync(path.join(cwd, 'executions')), false)
    }
  })
}

test('SIGTERM after reasoning recovers once with distinct block indices, while partial answers are preserved', async t => {
  const { adapter, pool } = createHarness()
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-reasoning-exit-'))
  t.after(() => { pool.dispose(); rmSync(dir, { recursive: true, force: true }) })
  const previous = process.env.FAKE_CRASH_COUNTER_FILE
  t.after(() => {
    if (previous === undefined) delete process.env.FAKE_CRASH_COUNTER_FILE
    else process.env.FAKE_CRASH_COUNTER_FILE = previous
  })
  for (const partial of [false, true]) {
    const counter = path.join(dir, String(partial))
    process.env.FAKE_CRASH_COUNTER_FILE = counter
    const chunks = await collectChunks(adapter.stream({
      provider: PROVIDER_ID, model: 'gemini-4-neon', sessionId: `reasoning-${partial}`,
      messages: [{ role: 'user', content: [{ type: 'text',
        text: 'CRASH_BEFORE_OUTPUT DURING_REASONING' + (partial ? ' ANSWER_STARTED' : '') }] }],
    } as unknown as GenerateOptions<string>))
    assert.equal(readFileSync(counter, 'utf8'), partial ? '1' : '2')
    assert.deepEqual(chunks.filter(c => c.type === 'block-start').map(c => c.index), [0, 1])
    assert.deepEqual(chunks.filter(c => c.type === 'block-end').map(c => c.index), [0, 1])
    assert.deepEqual(chunks.filter(c => c.type === 'finish').map(c => c.reason.kind), [partial ? 'error' : 'stop'])
  }
})

test('session/load preserves native context across idle and restart, retains the binding on EROFS, and replaces only a missing session', async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-load-'))
  const storeFile = path.join(tmpDir, 'fake-agy-sessions.json')
  const indexFile = path.join(tmpDir, 'sessions.json')
  const prevStore = process.env.FAKE_SESSION_STORE_FILE
  const prevFail = process.env.FAKE_FAIL_SESSION_LOAD
  process.env.FAKE_SESSION_STORE_FILE = storeFile
  delete process.env.FAKE_FAIL_SESSION_LOAD

  t.after(() => {
    if (prevStore === undefined) delete process.env.FAKE_SESSION_STORE_FILE
    else process.env.FAKE_SESSION_STORE_FILE = prevStore
    if (prevFail === undefined) delete process.env.FAKE_FAIL_SESSION_LOAD
    else process.env.FAKE_FAIL_SESSION_LOAD = prevFail
    rmSync(tmpDir, { recursive: true, force: true })
  })

  const cfg = resolveConfig({ enabled: true, sessionIdleTtlMs: 60_000, requestTimeoutMs: 10_000 })
  const sessionIndex1 = new SessionIndex({ filePath: indexFile })
  const pool1 = new AcpSessionPool({
    ...fakeHost,
    accountProvider: createFixtureAccountProvider(),
    sessionIndex: sessionIndex1,
    getConfig: () => cfg,
    resolveBin: () => FAKE_AGY_BIN,
  })
  const adapter1 = new AcpAdapter({ getConfig: () => cfg, pool: pool1, runs: new AcpRunStore() })

  try {
    // Turn 1: creates sess_1 via session/new
    const t1 = await collectChunks(
      adapter1.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [fixtureUser('first turn')],
        sessionId: fixtureSession('conv-load-1'),
      } as GenerateOptions<string>),
    )
    assert.equal(t1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), '[sess_1#1] first turn')
    assert.equal(pool1.getStatus().persistedSessions, 1)

    // Simulate idle TTL sweep -> closes child process while preserving SessionIndex
    const liveSess = pool1.getStatus().sessions[0]!
    assert.equal(liveSess.acpSessionId, 'sess_1')
    ;(pool1 as unknown as { sessions: Map<string, { lastActiveAt: number }> }).sessions.get('conv-load-1')!.lastActiveAt = 1
    await pool1.sweepIdleSessions()
    assert.equal(pool1.getStatus().activeSessions, 0)
    assert.equal(pool1.getStatus().persistedSessions, 1)

    // Turn 2: restores sess_1 via session/load -> turn #2, NO <prior_conversation_digest>, NO leaked replay text, contextUsed=1234 restored!
    const history2: Message[] = [
      fixtureUser('first turn'),
      fixtureAssistant('[sess_1#1] first turn'),
      fixtureUser('second turn after idle'),
    ]
    const t2 = await collectChunks(
      adapter1.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: history2,
        sessionId: 'conv-load-1',
      } as GenerateOptions<string>),
    )
    const text2 = t2.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(text2, '[sess_1#2] second turn after idle')
    assert.equal(text2.includes('prior_conversation_digest'), false)
    assert.equal(text2.includes('STALE_REPLAY_TEXT_MUST_NOT_LEAK'), false)
    const snap2 = pool1.getStatus().sessions[0]!
    assert.equal(snap2.resumed, true)
    assert.equal(snap2.contextUsed, 1234)
    assert.equal(snap2.contextSize, 65536)

    // Dynamic notifications (`session_info_update` + `config_option_update`) sync immediately to status & SessionIndex
    const dynTurn = await collectChunks(
      adapter1.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [...history2, fixtureUser('EMIT_DYNAMIC_UPDATES')],
        sessionId: 'conv-load-1',
      } as GenerateOptions<string>),
    )
    assert.equal(dynTurn.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'Dynamic updates pushed.')
    const afterDyn = pool1.getStatus().sessions[0]!
    assert.equal(afterDyn.title, '重构登录模块')
    assert.equal(afterDyn.currentModel, 'claude-sonnet-5-5')
    assert.equal(afterDyn.currentEffort, 'high')
  } finally {
    pool1.dispose()
  }

  // Simulate full DSH/plugin restart: new pool + new SessionIndex reading persisted sessions.json
  const sessionIndex2 = new SessionIndex({ filePath: indexFile })
  sessionIndex2.load()
  let coldProbes = 0
  const pool2 = new AcpSessionPool({
    ...fakeHost,
    accountProvider: createFixtureAccountProvider(),
    sessionIndex: sessionIndex2,
    getConfig: () => cfg,
    resolveBin: () => FAKE_AGY_BIN,
    async prepareArgv(argv, policy) {
      if (policy.sessionId !== '__catalog__') return argv
      assert.equal(policy.mode, 'read-only')
      coldProbes++
      return [...argv, '--test-catalog-probe']
    },
  })
  const adapter2 = new AcpAdapter({ getConfig: () => cfg, pool: pool2, runs: new AcpRunStore() })

  try {
    const history3: Message[] = [
      fixtureUser('first turn'),
      fixtureAssistant('reply 1'),
      fixtureUser('turn after restart'),
    ]
    const turnAfterRestart = {
      provider: PROVIDER_ID, model: 'gemini-4-neon', sessionId: 'conv-load-1',
      messages: history3, reasoningEffort: ReasoningEffortId('high'),
    } as GenerateOptions
    const prepare = async () => {
      const call = await adapter2.prepareCall(PROVIDER_ID, turnAfterRestart.model)
      assert.ok(call.model.reasoning?.efforts.some(({ id }) => id === 'high'))
      return call
    }
    const initial = sessionIndex2.get('conv-load-1')!
    const cold = await prepare()
    assert.equal(coldProbes, 1)
    assert.deepEqual(sessionIndex2.get('conv-load-1'), initial, 'the constrained helper must not write the conversation binding')
    const t3 = await collectChunks(cold.stream(turnAfterRestart))
    assert.equal(t3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), '[sess_1#4] turn after restart')
    const coldRestored = pool2.getStatus().sessions[0]!
    assert.equal(coldRestored.title, '重构登录模块')
    assert.equal(coldRestored.acpSessionId, initial.acpSessionId)
    assert.equal(coldRestored.accountId, initial.accountId)
    assert.equal(coldRestored.cwd, initial.cwd)
    assert.equal(coldRestored.currentEffort, 'high')
    assert.equal(sessionIndex2.get('conv-load-1')?.policyFingerprint, initial.policyFingerprint)
    // Simulate a temporary load failure before any prompt. The exact account,
    // workspace, policy and native ID must survive both in memory and on disk.
    ;(pool2 as unknown as { sessions: Map<string, { lastActiveAt: number }> }).sessions.get('conv-load-1')!.lastActiveAt = 1
    await pool2.sweepIdleSessions()
    const original = sessionIndex2.get('conv-load-1')
    assert.ok(original)
    assert.equal(original.acpSessionId, 'sess_1')
    assert.equal(original.accountId, FIXTURE_ACCOUNT_ID)
    process.env.FAKE_FAIL_SESSION_LOAD = 'erofs'
    const prepared = await prepare()
    await assert.rejects(collectChunks(prepared.stream(turnAfterRestart)), /EROFS/)
    assert.deepEqual(sessionIndex2.get('conv-load-1'), original)
    const reread = new SessionIndex({ filePath: indexFile })
    reread.load()
    assert.deepEqual(reread.get('conv-load-1'), original)
    assert.equal(pool2.getStatus().activeSessions, 0)

    // Retry succeeds with the original context, under the same cwd and policy.
    delete process.env.FAKE_FAIL_SESSION_LOAD
    const retry = await prepare()
    assert.equal(coldProbes, 1, 'verified capabilities avoid a second helper on retry')
    const retried = await collectChunks(retry.stream(turnAfterRestart))
    assert.equal(retried.filter(c => c.type === 'text-delta').map(c => c.text).join(''), '[sess_1#5] turn after restart')
    const restored = pool2.getStatus().sessions[0]!
    assert.equal(restored.resumedVia, 'load')
    assert.equal(restored.accountId, original.accountId)
    assert.equal(restored.cwd, original.cwd)
    assert.equal(restored.currentEffort, 'high')
    assert.equal(sessionIndex2.get('conv-load-1')?.policyFingerprint, original.policyFingerprint)

    // Definitive session-not-found is still eligible for a fresh turn with a digest.
    ;(pool2 as unknown as { sessions: Map<string, { lastActiveAt: number }> }).sessions.get('conv-load-1')!.lastActiveAt = 1
    await pool2.sweepIdleSessions()
    process.env.FAKE_FAIL_SESSION_LOAD = '1'
    const t4 = await collectChunks(
      adapter2.stream({
        provider: PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: history3,
        sessionId: 'conv-load-1',
      } as GenerateOptions<string>),
    )
    const text4 = t4.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.match(text4, /prior_conversation_digest/)
    assert.match(text4, /turn after restart/)
    assert.equal(pool2.getStatus().sessions[0]?.resumed, undefined)
  } finally {
    pool2.dispose()
  }
})

test('pool.dispose() during an in-flight turn reports a plugin reload reason instead of a bare "AcpClient disposed"', async () => {
  const logs: string[] = []
  const cfg = resolveConfig({ enabled: true, requestTimeoutMs: 10_000 })
  const runs = new AcpRunStore()
  const pool = new AcpSessionPool({ ...fakeHost, accountProvider: createFixtureAccountProvider(), getConfig: () => cfg, resolveBin: () => FAKE_AGY_BIN, log: m => logs.push(m) })
  const adapter = new AcpAdapter({ getConfig: () => cfg, pool, runs })
  const chunks: StreamChunk[] = []
  let thrown: unknown
  try {
    for await (const c of adapter.stream({
      provider: PROVIDER_ID,
      model: 'gemini-4-neon',
      messages: [fixtureUser('SLOW_CANCEL please')],
      sessionId: fixtureSession('dsh-reload-1'),
    } as GenerateOptions<string>)) {
      chunks.push(c)
      if (c.type === 'text-delta' && chunks.filter(x => x.type === 'text-delta').length === 1) pool.dispose()
    }
  } catch (err) {
    thrown = err
  } finally {
    pool.dispose()
  }
  const finish = chunks.find(c => c.type === 'finish')
  const message = thrown instanceof Error
    ? thrown.message
    : finish && finish.type === 'finish' ? JSON.stringify(finish.reason) : ''
  assert.match(message, /插件已重载或卸载/)
  assert.doesNotMatch(message, /AcpClient disposed/)
  assert.ok(logs.some(l => /terminating 1 ACP session\(s\) \(1 with an in-flight turn\)/.test(l)), logs.join('\n'))
})
