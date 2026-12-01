import { fixtureSession } from './fixtures/messages.ts'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { AcpClient } from '../src/acp/client.ts'
import { resolveConfig } from '../src/common/config.ts'
import { PROVIDER_ID } from '../src/common/types.ts'
import { AcpAdapter } from '../src/provider/adapter.ts'
import { AcpRunStore } from '../src/provider/run-store.ts'
import { MultiAccountPool } from '../src/runtime/account-pool.ts'
import { EgressGuard } from '../src/runtime/egress-guard.ts'
import { policyKey } from '../src/runtime/permission-manager.ts'
import { SessionIndex } from '../src/runtime/session-index.ts'
import { AcpSessionPool } from '../src/runtime/session-pool.ts'
import { fakeHost } from './fixtures/session-policy.ts'

const fakeAgy = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url))
const gemini = 'gemini-4-neon'
const claude = 'claude-sonnet-5-5'

const chatOptions = (model = gemini) => ({ provider: PROVIDER_ID, model, sessionId: fixtureSession('chat'),
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
}) as GenerateOptions
const streamChat = async (adapter: AcpAdapter) => {
  const chunks: StreamChunk[] = []
  for await (const chunk of adapter.stream(chatOptions())) chunks.push(chunk)
  return chunks
}

for (const mode of ['omitted provider', 'empty provider', 'disabled only'] as const) {
  test(`no enabled accounts (${mode}): no probe, process, retry, or synthetic fallback`, async t => {
    const accounts = mode === 'disabled only' ? [{ id: 'disabled', enabled: false }] : []
    const accountProvider = mode === 'omitted provider' ? undefined : new MultiAccountPool({ accounts })
    const cfg = resolveConfig({ accounts })
    const prepareArgv = t.mock.fn(fakeHost.prepareArgv)
    const egressProbe = t.mock.fn(async () => assert.fail('accountless calls must not run an egress probe'))
    const pool = new AcpSessionPool({ ...fakeHost, accountProvider, getConfig: () => cfg, resolveBin: () => fakeAgy, prepareArgv,
      egressGuard: new EgressGuard({ probeFn: egressProbe }),
    })
    t.after(() => pool.dispose())
    const setTimeout = t.mock.method(globalThis, 'setTimeout')
    const missing = /没有已启用的 Antigravity 账号.*添加账号或启用已有账号/
    const adapter = new AcpAdapter({ pool, runs: new AcpRunStore(), getConfig: () => cfg })
    assert.equal(pool.enabledAccountCount(), 0)
    assert.deepEqual(pool.getStatus().accounts.map(a => [a.id, a.enabled]), accounts.map(a => [a.id, a.enabled]))
    assert.deepEqual(await pool.refreshModels(), [])
    assert.deepEqual(await pool.forceRefreshModels(), [])
    assert.deepEqual(await adapter.listModels(PROVIDER_ID), [])
    if (accountProvider) await assert.rejects(accountProvider.acquire('chat', gemini), missing)
    await assert.rejects(pool.getOrCreateSession('chat', process.cwd(), gemini), missing)
    await assert.rejects(pool.runAuxiliaryPrompt({ model: gemini, systemPromptAppend: '',
      systemFallbackBlock: { type: 'text', text: 'Review' }, prompt: [{ type: 'text', text: 'Review this' }],
    }), missing)
    await assert.rejects(adapter.prepareCall(PROVIDER_ID, gemini), missing)
    await assert.rejects(adapter.resolveModel(PROVIDER_ID, gemini), missing)
    await assert.rejects(streamChat(adapter), missing)
    assert.throws(() => pool.switchActiveAccount('default'), /default.*不存在/)
    await assert.rejects(pool.checkAccountEgress('default'), /default.*不存在|未找到该账号/)
    await assert.rejects(pool.refreshAccountQuota('default'), /未找到|不存在/)
    assert.deepEqual(pool.getStatus().sessions, [])
    assert.deepEqual(pool.getStatus().models, [])
    assert.equal(pool.getStatus().connected, false)
    assert.equal(prepareArgv.mock.callCount(), 0, 'no subprocess can be launched')
    assert.equal(egressProbe.mock.callCount(), 0)
    assert.equal(setTimeout.mock.callCount(), 0, 'absence is not a transient error and must not schedule a retry')
  })
}

test('a missing legacy default route fails closed in strict mode, but ordinary routes may use an explicit spare', async t => {
  const cfg = resolveConfig({ accounts: [{ id: 'spare', env: { FAKE_ACCOUNT_TAG: 'spare' } }],
    modelAccountRouting: { models: { [gemini]: { accountId: 'default', fallback: 'strict' } } },
  })
  const accounts = new MultiAccountPool({ accounts: cfg.accounts, modelRouting: cfg.modelAccountRouting })
  const prepareArgv = t.mock.fn(fakeHost.prepareArgv)
  const pool = new AcpSessionPool({ ...fakeHost, accountProvider: accounts, getConfig: () => cfg, resolveBin: () => fakeAgy, prepareArgv })
  t.after(() => pool.dispose())
  const adapter = new AcpAdapter({ pool, runs: new AcpRunStore(), getConfig: () => cfg })
  const strict = /严格锁定.*default.*不存在/
  await assert.rejects(adapter.prepareCall(PROVIDER_ID, gemini), strict)
  await assert.rejects(streamChat(adapter), strict)
  assert.equal(prepareArgv.mock.callCount(), 0, 'strict routing must not even probe the spare account')
  assert.equal(accounts.getHealthSnapshots()[0]?.lastUsedAt, null)
  accounts.setModelRouting({ models: { [gemini]: { accountId: 'default', fallback: 'auto' } } })
  const chunks = await streamChat(adapter)
  assert.equal(chunks.find(c => c.type === 'finish')?.reason.kind, 'stop')
  assert.match(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /^<spare>/)
  assert.equal(prepareArgv.mock.callCount(), 1)
  assert.equal(pool.getStatus().sessions[0]?.accountId, 'spare')
})

test('a retired strict other-family binding does not block the model menu or unaffected models', async t => {
  const cfg = resolveConfig({ accounts: [{ id: 'spare', env: { FAKE_ACCOUNT_TAG: 'spare' } }],
    modelAccountRouting: { families: { other: { accountId: 'default', fallback: 'strict' } } },
  })
  const accounts = new MultiAccountPool({ accounts: cfg.accounts, modelRouting: cfg.modelAccountRouting })
  const prepareArgv = t.mock.fn(fakeHost.prepareArgv)
  const pool = new AcpSessionPool({ ...fakeHost, accountProvider: accounts, getConfig: () => cfg, resolveBin: () => fakeAgy, prepareArgv })
  t.after(() => pool.dispose())
  const adapter = new AcpAdapter({ pool, runs: new AcpRunStore(), getConfig: () => cfg })
  const model = 'some-unknown-model'
  await assert.rejects(adapter.prepareCall(PROVIDER_ID, model), /严格锁定.*default.*不存在/)
  await assert.rejects(pool.getOrCreateSession('chat', process.cwd(), model), /严格锁定.*default.*不存在/)
  assert.equal(prepareArgv.mock.callCount(), 0)
  assert.ok((await adapter.listModels(PROVIDER_ID)).some(m => m.id === gemini))
  assert.equal((await adapter.prepareCall(PROVIDER_ID, gemini)).model.id, gemini)
  const chunks = await streamChat(adapter)
  assert.equal(chunks.find(c => c.type === 'finish')?.reason.kind, 'stop')
  assert.match(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /^<spare>/)
})

test('an explicit host default never restores or evicts unowned legacy default sessions', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-legacy-default-session-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const disk = path.join(dir, 'native.json')
  writeFileSync(disk, JSON.stringify({ 'legacy-native': { turns: 41 } }))
  const indexPath = path.join(dir, 'index.json')
  const fixture = new SessionIndex({ filePath: indexPath })
  for (const key of ['legacy', 'unowned']) {
    fixture.upsert({ dshSessionKey: key, acpSessionId: 'legacy-native', accountId: 'default', cwd: process.cwd(),
      policyFingerprint: policyKey(fakeHost.readPolicy(key)),
    })
  }
  const sessionIndex = new SessionIndex({ filePath: indexPath })
  const cfg = resolveConfig({ accounts: [{ id: 'default', label: 'Configured host', env: { FAKE_SESSION_STORE_FILE: disk } }] })
  const accountProvider = new MultiAccountPool({ accounts: cfg.accounts })
  const pool = new AcpSessionPool({ ...fakeHost, accountProvider, getConfig: () => cfg, resolveBin: () => fakeAgy, sessionIndex })
  t.after(() => pool.dispose())
  const load = t.mock.method(AcpClient.prototype, 'sessionLoad')
  const open = () => pool.getOrCreateSession('legacy', process.cwd(), gemini)
  assert.equal(sessionIndex.get('legacy')?.accountSource, undefined)
  const fresh = await open()
  assert.equal(fresh.session.accountId, 'default')
  assert.notEqual(fresh.session.acpSessionId, 'legacy-native')
  assert.equal(fresh.session.resumed, undefined)
  assert.equal(load.mock.callCount(), 0, 'old native ID was not even sent to the new host subprocess')
  const saved = new SessionIndex({ filePath: indexPath }).get('legacy')!
  assert.equal(saved.accountSource, 'host')
  assert.equal(saved.acpSessionId, fresh.session.acpSessionId)

  pool.invalidate('legacy')
  const resumed = await open()
  assert.equal(resumed.session.resumedVia, 'load')
  assert.equal(resumed.session.acpSessionId, saved.acpSessionId)
  assert.equal(load.mock.callCount(), 1)
  pool.evictSessionsForAccount('default')
  assert.equal(sessionIndex.get('legacy'), undefined)
  assert.equal(sessionIndex.get('unowned')?.acpSessionId, 'legacy-native')
  assert.equal(sessionIndex.size, 1)
})

test('same conversation switches process, disk identity and MCP bridge only across runnable account bindings', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-model-route-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cfg = resolveConfig({
    modelAccountRouting: { models: { [claude]: { accountId: 'two' }, [`${gemini}-high`]: { accountId: 'two' } } },
    accounts: ['one', 'two'].map(id => ({ id, env: { FAKE_SESSION_STORE_FILE: path.join(dir, `${id}.json`) } })),
  })
  const accountPool = new MultiAccountPool({ accounts: cfg.accounts, preferredAccountId: 'one', modelRouting: cfg.modelAccountRouting })
  const events: string[] = []
  let bridge = 0
  const sessionIndex = new SessionIndex({ filePath: path.join(dir, 'index.json') })
  const pool = new AcpSessionPool({ ...fakeHost, accountProvider: accountPool, getConfig: () => cfg, resolveBin: () => fakeAgy, sessionIndex,
    getMcpServers: async key => {
      events.push(`open-${++bridge}:${key}`)
      return [{ type: 'http', name: `bridge-${bridge}`, url: `http://127.0.0.1/mock/${bridge}` }]
    },
    onSessionClosed: key => { events.push(`close-${bridge}:${key}`) },
  })
  t.after(() => pool.dispose())
  const open = (model: string) => pool.getOrCreateSession('chat', process.cwd(), model)
  const first = await open(gemini)
  assert.ok(first.created && first.session.hasMcpServers)
  assert.equal(first.session.accountId, 'one')
  assert.ok(existsSync(path.join(dir, 'one.json')))
  const second = await open(claude)
  assert.ok(second.created && !second.session.resumed && second.session.hasMcpServers)
  assert.equal(second.session.accountId, 'two')
  assert.ok(existsSync(path.join(dir, 'two.json')), 'the mock subprocess used the second account environment')
  assert.ok(!first.client.isRunning && second.client.isRunning)
  assert.notEqual(first.client.pid, second.client.pid)
  assert.equal(sessionIndex.get('chat')?.accountId, 'two')
  assert.deepEqual(events, ['open-1:chat', 'close-1:chat', 'open-2:chat'])

  const alias = `${gemini}-high`
  const same = await open(alias)
  assert.equal(same.client, second.client)
  assert.equal(same.created, false)
  await pool.syncSessionOptions(same.client, same.session, { model: alias })
  assert.equal(same.session.currentModel, gemini, 'upstream canonical ID differs from routed model alias')
  const turn = pool.beginPrompt(same.session)
  pool.switchActiveAccount('one')
  turn.finish()
  assert.ok(second.client.isRunning, 'changing global primary must not retire an explicitly routed active turn')
  assert.equal(events.length, 3)

  const back = await open(gemini)
  assert.equal(back.created, true)
  assert.equal(back.session.accountId, 'one')
  assert.equal(second.client.isRunning, false)
  assert.deepEqual(events.slice(3), ['close-2:chat', 'open-3:chat'])
  accountPool.reportFailure('two', claude, 'HTTP 429')
  const fallback = await open(claude)
  assert.equal(fallback.created, false)
  assert.equal(fallback.client, back.client, 'healthy shared session is kept while target cools down')
  assert.equal(events.length, 5)
  accountPool.clearCooldown('two')
  const recovered = await open(claude)
  assert.equal(recovered.created, true)
  assert.equal(recovered.session.accountId, 'two')
  assert.equal(back.client.isRunning, false)
})

for (const scenario of ['strict-429', 'strict-geo', 'auto-429', 'auto-tos'] as const) {
  test(`adapter obeys model binding for ${scenario}`, async t => {
    const strict = scenario.startsWith('strict')
    const force = scenario.endsWith('429') ? 'FAKE_FORCE_429' : scenario.endsWith('geo') ? 'FAKE_FORCE_GEO_400' : 'FAKE_FORCE_TOS'
    const cfg = resolveConfig({
      accounts: [{ id: 'primary', env: { [force]: '1' } }, { id: 'spare', env: { FAKE_ACCOUNT_TAG: 'spare' } }],
      modelAccountRouting: { families: { 'gemini-pro': { accountId: 'primary', fallback: strict ? 'strict' : 'auto' } } },
    })
    const accounts = new MultiAccountPool({ accounts: cfg.accounts, preferredAccountId: 'spare', modelRouting: cfg.modelAccountRouting })
    const pool = new AcpSessionPool({ ...fakeHost, getConfig: () => cfg, resolveBin: () => fakeAgy, accountProvider: accounts })
    t.after(() => pool.dispose())
    const logs: string[] = []
    const adapter = new AcpAdapter({ pool, runs: new AcpRunStore(), getConfig: () => cfg, log: msg => logs.push(msg) })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({ provider: PROVIDER_ID, model: gemini, sessionId: fixtureSession('chat'),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    } as GenerateOptions)) chunks.push(chunk)
    const finish = chunks.find(c => c.type === 'finish')
    assert.ok(finish)
    if (scenario === 'auto-429') {
      assert.equal(finish.reason.kind, 'stop')
      assert.match(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /<spare>/)
    } else {
      assert.ok(finish.reason.kind === 'error')
      assert.match(finish.reason.failure.message, scenario === 'auto-tos' ? /TOS/ : scenario === 'strict-geo' ? /地域/ : /429/)
      assert.ok(!logs.some(s => s.includes('failing over')), 'never make a second attempt')
      assert.equal(accounts.getHealthSnapshots().find(a => a.id === 'spare')?.lastUsedAt, null)
      if (scenario === 'strict-429') assert.equal(pool.getStatus().sessions[0]?.accountId, 'primary', 'clean RPC error preserves process')
      if (scenario === 'auto-tos') assert.equal(accounts.getHealthSnapshots().find(a => a.id === 'primary')?.tosBlocked, true)
    }
  })
}

async function collectRoutingTurn(stream: AsyncIterable<StreamChunk>) {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return {
    text: chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
    finish: chunks.find(c => c.type === 'finish')?.reason,
  }
}

async function assertRoutingFailure(stream: AsyncIterable<StreamChunk>) {
  // Preflight can reject, while a turn that has started can report a terminal stream error.
  let error: unknown
  let text = ''
  let finish: Extract<StreamChunk, { type: 'finish' }>['reason'] | undefined
  try {
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') text += chunk.text
      if (chunk.type === 'finish') {
        assert.equal(finish, undefined, 'only one finish is allowed')
        finish = chunk.reason
      }
    }
  } catch (err) { error = err }
  assert.equal(text, '', 'never prompt the wrong model')
  if (error !== undefined) {
    assert.equal(finish, undefined)
    assert.ok(error instanceof Error && error.message.trim())
    return error.message
  }
  assert.ok(finish?.kind === 'error' && finish.failure.message.trim(), 'must not complete with an empty stream')
  return finish.failure.message
}

function createRoutingHarness(t: TestContext, cfg: ReturnType<typeof resolveConfig>, sessionIndex?: SessionIndex) {
  const accounts = new MultiAccountPool({ accounts: cfg.accounts, preferredAccountId: cfg.accounts[0]?.id,
    modelRouting: cfg.modelAccountRouting })
  const prepareArgv = t.mock.fn(fakeHost.prepareArgv)
  const pool = new AcpSessionPool({ ...fakeHost, accountProvider: accounts, getConfig: () => cfg, resolveBin: () => fakeAgy,
    prepareArgv, sessionIndex })
  t.after(() => pool.dispose())
  const adapter = new AcpAdapter({ pool, runs: new AcpRunStore(), getConfig: () => cfg })
  return { accounts, pool, adapter, prepareArgv }
}

async function runNeonAuxiliary(pool: AcpSessionPool, verifySelection?: true) {
  let text = ''
  const result = await pool.runAuxiliaryPrompt({ model: gemini, systemPromptAppend: '',
    ...(verifySelection ? { verifySelection } : {}),
    systemFallbackBlock: { type: 'text', text: 'Title' }, prompt: [{ type: 'text', text: 'aux test' }],
    onUpdate: update => {
      if (update.sessionUpdate === 'agent_message_chunk') {
        const content = update.content as { type?: string; text?: string } | undefined
        if (content?.type === 'text' && typeof content.text === 'string') text += content.text
      }
    },
  })
  assert.equal(result.stopReason, 'end_turn')
  return text
}

const routingOptions = (model: string, sessionId: string, text = 'hello') => ({
  ...chatOptions(model), sessionId: fixtureSession(sessionId), messages: [{ role: 'user', content: [{ type: 'text', text }] }],
}) as GenerateOptions
const limited = { id: 'limited', env: { FAKE_ADVERTISED_MODELS: claude, FAKE_ACCOUNT_TAG: 'limited' } }
const neonPeer = (id: string) => ({ id, env: { FAKE_ADVERTISED_MODELS: `${claude},${gemini}`, FAKE_ACCOUNT_TAG: id, FAKE_ECHO_MODEL: '1' } })

// A supported fallback may replace the old native session; later turns reuse that replacement.
test('prepared chat fails over past an unsupported account and reuses the supported replacement', async t => {
  const { accounts, pool, adapter, prepareArgv } = createRoutingHarness(t, resolveConfig({ accounts: [
    { id: 'primary', env: { FAKE_FORCE_429: '1' } }, limited, neonPeer('backup'),
  ] }))
  const neon = await adapter.prepareCall(PROVIDER_ID, gemini)
  const turn = (id: string) => collectRoutingTurn(neon.stream(routingOptions(gemini, id)))
  const first = await turn('failover-chat')
  assert.equal(first.finish?.kind, 'stop')
  assert.match(first.text, /^<backup> .*model=gemini-4-neon/)
  assert.equal(accounts.getHealthSnapshots().find(a => a.id === 'limited')?.lastError, null)

  accounts.setPreferredAccount('limited')
  const before = prepareArgv.mock.callCount()
  assert.match((await turn('skip-known-chat')).text, /^<backup>/)
  assert.equal(prepareArgv.mock.callCount() - before, 1, 'skip the known-unsupported preferred account')

  const sonnet = await adapter.prepareCall(PROVIDER_ID, claude)
  const original = await collectRoutingTurn(sonnet.stream(routingOptions(claude, 'switch-chat')))
  assert.match(original.text, /^<limited>/)
  assert.match((await turn('switch-chat')).text, /^<backup> \[sess_\d+#1\]/)
  const replacement = pool.getStatus().sessions.find(s => s.dshSessionKey === 'switch-chat')
  assert.equal(replacement?.accountId, 'backup')
  assert.match((await turn('switch-chat')).text, /^<backup> \[sess_\d+#2\]/)
})

for (const route of ['strict same account', 'strict other account', 'no alternative'] as const) {
  test(`Claude → unsupported Neon → Claude preserves the native session (${route})`, async t => {
    const strictTarget = route === 'no alternative' ? undefined : route === 'strict same account' ? 'limited' : 'other-limited'
    const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-unsupported-model-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const indexPath = path.join(dir, 'index.json')
    const sessionIndex = new SessionIndex({ filePath: indexPath })
    const { adapter, pool, accounts } = createRoutingHarness(t, resolveConfig({
      accounts: [{ ...limited, env: { ...limited.env, FAKE_SESSION_STORE_FILE: path.join(dir, 'native.json') } },
        ...(route === 'strict other account' ? [{ id: 'other-limited', env: { FAKE_ADVERTISED_MODELS: claude } }] : []),
        ...(strictTarget ? [neonPeer('backup')] : [])],
      modelAccountRouting: strictTarget ? { models: { [gemini]: { accountId: strictTarget, fallback: 'strict' } } } : undefined,
    }), sessionIndex)
    const sonnet = await adapter.prepareCall(PROVIDER_ID, claude)
    const claudeTurn = () => collectRoutingTurn(sonnet.stream(routingOptions(claude, 'keep-chat')))
    const first = await claudeTurn()
    assert.equal(first.finish?.kind, 'stop')
    const nativeId = /^<limited> \[(sess_\d+)#1\]/.exec(first.text)?.[1]
    assert.ok(nativeId)

    const neon = await adapter.prepareCall(PROVIDER_ID, gemini)
    assert.match(await assertRoutingFailure(neon.stream(routingOptions(gemini, 'keep-chat'))), /gemini-4-neon/)
    const live = pool.getStatus().sessions.find(s => s.dshSessionKey === 'keep-chat')
    const saved = new SessionIndex({ filePath: indexPath }).get('keep-chat')
    assert.deepEqual([live?.accountId, live?.acpSessionId], ['limited', nativeId])
    assert.deepEqual([saved?.accountId, saved?.acpSessionId], ['limited', nativeId])

    const last = await claudeTurn()
    assert.equal(last.finish?.kind, 'stop')
    assert.ok(last.text.startsWith(`<limited> [${nativeId}#2]`), last.text)
    if (strictTarget) {
      assert.match(await assertRoutingFailure(neon.stream(routingOptions(gemini, 'new-chat'))), /gemini-4-neon/)
      assert.equal(pool.getStatus().activeSessions, 1, 'a rejected new conversation must not leave another active session')
      assert.equal(sessionIndex.get('new-chat'), undefined)
      assert.equal(accounts.getHealthSnapshots().find(a => a.id === 'backup')?.lastUsedAt, null)
    }
  })
}

test('unsupported-model exclusion plus geo cooldown does not produce an empty stream or repeat native attempts', async t => {
  const geo = neonPeer('geo')
  const { adapter, pool, prepareArgv } = createRoutingHarness(t, resolveConfig({ geoFenceMode: 'block',
    accounts: [{ ...geo, env: { ...geo.env, FAKE_FORCE_GEO_400: '1' } }, limited],
    modelAccountRouting: { models: { [claude]: { accountId: 'limited', fallback: 'strict' } } },
  }))
  const sonnet = await adapter.prepareCall(PROVIDER_ID, claude)
  assert.match((await collectRoutingTurn(sonnet.stream(routingOptions(claude, 'warm')))).text, /^<limited>/)
  const neon = await adapter.prepareCall(PROVIDER_ID, gemini)
  const prompts = t.mock.method(AcpClient.prototype, 'sessionPrompt')
  const before = prepareArgv.mock.callCount()
  assert.match(await assertRoutingFailure(neon.stream(routingOptions(gemini, 'geo-chat'))), /地域|geo|location|gemini-4-neon/i)
  assert.equal(prompts.mock.callCount(), 1, 'only the Neon-capable account can receive the prompt')
  assert.ok(prepareArgv.mock.callCount() - before <= 2, 'each account may launch at most once')
  assert.equal(pool.getStatus().accounts.find(a => a.id === 'geo')?.egress?.probeSource, 'runtime-400')

  const cooled = prepareArgv.mock.callCount()
  assert.match(await assertRoutingFailure(neon.stream(routingOptions(gemini, 'geo-chat'))), /地域|geo|location|gemini-4-neon/i)
  assert.equal(prompts.mock.callCount(), 1, 'the geo-cooled account cannot receive another prompt')
  assert.ok(prepareArgv.mock.callCount() - cooled <= 1, 'only one bounded recheck while the other account is cooled')
})

test('auxiliary explicitly selects the requested model by default, even after switching accounts', async t => {
  const { pool } = createRoutingHarness(t, resolveConfig({ accounts: [limited, neonPeer('backup')] }))
  assert.match(await runNeonAuxiliary(pool), /^<backup> .*model=gemini-4-neon/)
  assert.equal(pool.getStatus().activeSessions, 0)
})

test('one advertised model selection returning the old value does not poison future routing', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-ignored-model-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const marker = path.join(dir, 'ignored-model')
  const flaky = neonPeer('flaky')
  const { pool } = createRoutingHarness(t, resolveConfig({ accounts: [
    { ...flaky, env: { ...flaky.env, FAKE_IGNORE_MODEL_SET_ONCE_FILE: marker } }, neonPeer('backup'),
  ] }))
  assert.match(await runNeonAuxiliary(pool, true), /^<backup> .*model=gemini-4-neon/)
  assert.equal(readFileSync(marker, 'utf8'), gemini, 'the advertised selection was attempted and ignored once')
  assert.match(await runNeonAuxiliary(pool, true), /^<flaky> .*model=gemini-4-neon/)
})

test('a stale model exclusion permits a bounded recheck when other accounts cannot run', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-stale-model-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const catalog = path.join(dir, 'models')
  writeFileSync(catalog, claude)
  const recovered = neonPeer('recovered')
  const { pool, accounts, prepareArgv } = createRoutingHarness(t, resolveConfig({ accounts: [
    { ...recovered, env: { ...recovered.env, FAKE_ADVERTISED_MODELS_FILE: catalog } }, neonPeer('backup'),
  ] }))
  assert.match(await runNeonAuxiliary(pool, true), /^<backup> .*model=gemini-4-neon/)
  accounts.reportFailure('backup', gemini, 'HTTP 429 RESOURCE_EXHAUSTED')
  const before = prepareArgv.mock.callCount()
  await assert.rejects(runNeonAuxiliary(pool, true), Error)
  assert.ok(prepareArgv.mock.callCount() - before <= 1, 'stale exclusion does not loop if the original account is still unsupported')

  writeFileSync(catalog, `${claude},${gemini}`)
  const changed = prepareArgv.mock.callCount()
  assert.match(await runNeonAuxiliary(pool, true), /^<recovered> .*model=gemini-4-neon/)
  assert.equal(prepareArgv.mock.callCount() - changed, 1)
  accounts.clearCooldown('backup')
  assert.match(await runNeonAuxiliary(pool, true), /^<recovered> .*model=gemini-4-neon/)
})

test('a live session can recheck a stale model catalog when its backup is cooling down', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-stale-live-model-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const catalog = path.join(dir, 'models')
  writeFileSync(catalog, claude)
  const primary = neonPeer('primary')
  const indexPath = path.join(dir, 'index.json')
  const sessionIndex = new SessionIndex({ filePath: indexPath })
  const { adapter, accounts, pool, prepareArgv } = createRoutingHarness(t, resolveConfig({ accounts: [
    { ...primary, env: { ...primary.env, FAKE_ADVERTISED_MODELS_FILE: catalog } }, neonPeer('backup'),
  ] }), sessionIndex)
  const sonnet = await adapter.prepareCall(PROVIDER_ID, claude)
  const neon = await adapter.prepareCall(PROVIDER_ID, gemini)
  const claudeTurn = () => collectRoutingTurn(sonnet.stream(routingOptions(claude, 'stale-live')))
  const neonTurn = () => neon.stream(routingOptions(gemini, 'stale-live'))
  const first = await claudeTurn()
  assert.equal(first.finish?.kind, 'stop')
  const nativeId = /^<primary> \[(sess_\d+)#1\] model=claude-sonnet-5-5/.exec(first.text)?.[1]
  assert.ok(nativeId)

  accounts.reportFailure('backup', gemini, 'HTTP 429 RESOURCE_EXHAUSTED')
  const prompts = t.mock.method(AcpClient.prototype, 'sessionPrompt')
  const beforeFailure = prepareArgv.mock.callCount()
  assert.match(await assertRoutingFailure(neonTurn()), /gemini-(?:4-neon|pro)/)
  assert.equal(prompts.mock.callCount(), 0)
  assert.ok(prepareArgv.mock.callCount() - beforeFailure <= 2, 'failed recheck must be bounded')
  const live = pool.getStatus().sessions.find(s => s.dshSessionKey === 'stale-live')
  const saved = new SessionIndex({ filePath: indexPath }).get('stale-live')
  assert.deepEqual([live?.accountId, live?.acpSessionId], ['primary', nativeId])
  assert.deepEqual([saved?.accountId, saved?.acpSessionId], ['primary', nativeId])
  assert.ok((await claudeTurn()).text.startsWith(`<primary> [${nativeId}#2] model=${claude}`))

  // Only a fresh session handshake sees the model added to the peer's catalog.
  writeFileSync(catalog, `${claude},${gemini}`)
  const beforeRecovery = prepareArgv.mock.callCount()
  const promptsBeforeRecovery = prompts.mock.callCount()
  const recovered = await collectRoutingTurn(neonTurn())
  assert.equal(recovered.finish?.kind, 'stop')
  assert.match(recovered.text, /^<primary> .*model=gemini-4-neon/)
  assert.equal(prompts.mock.callCount() - promptsBeforeRecovery, 1, 'no prompt was sent to the cooled backup')
  const launches = prepareArgv.mock.callCount() - beforeRecovery
  assert.ok(launches >= 1 && launches <= 2, 'recover through a bounded fresh handshake')
})
