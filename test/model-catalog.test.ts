import { fixtureSession } from './fixtures/messages.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { AcpClient } from '../src/acp/client.ts'
import type { AcpConfigOption, SessionNewResult } from '../src/acp/protocol.ts'
import { resolveConfig } from '../src/common/config.ts'
import { PROVIDER_ID } from '../src/common/types.ts'
import { AcpAdapter } from '../src/provider/adapter.ts'
import { AcpRunStore } from '../src/provider/run-store.ts'
import { MultiAccountPool } from '../src/runtime/account-pool.ts'
import { mergeModelCatalog, modelCatalog, type ModelCatalog } from '../src/runtime/model-catalog.ts'
import { policyKey } from '../src/runtime/permission-manager.ts'
import { SessionIndex } from '../src/runtime/session-index.ts'
import { AcpSessionPool, type ManagedAcpSession } from '../src/runtime/session-pool.ts'
import { createFixtureAccountProvider, fakeHost, FIXTURE_ACCOUNT_ID } from './fixtures/session-policy.ts'

function selector(id: string, category: string, currentValue: string, ids: string[]): AcpConfigOption {
  return { id, category, name: category, type: 'select', currentValue, options: [{ groupId: 'group', name: 'Group', options: ids.map(value => ({ value, name: value })) }] }
}
const bases = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'claude-opus-5-5', 'claude-sonnet-5-5']
const variants = bases.flatMap(base => (['gemini-4-neon', 'gemini-4-hydrogen'].includes(base) ? ['high', 'xhigh', 'medium', 'low'] : ['medium', 'high', 'low']).map(e => `${base}-${e}`))
const standalone = ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon', 'gpt-oss-120b-medium']
const ids = [...variants, ...standalone]
function setup(): SessionNewResult {
  return { sessionId: 's', configOptions: [selector('engine', 'model', bases[0]!, [...bases, bases[0]!]), selector('thinking', 'thought_level', 'medium', ['low', 'medium', 'high', 'xhigh'])], models: { currentModelId: variants[0]!, availableModels: ids.map(modelId => ({ modelId, name: modelId })) } }
}
test('preserves all 27 CLI IDs, grouped base selectors, and independent orchestrators without guessing models', () => {
  const { models, routes } = modelCatalog(setup())
  assert.equal(ids.length, 27)
  assert.deepEqual(new Set(models.map(m => m.value)), new Set([...ids, ...bases]))
  assert.equal(models.length, new Set(models.map(m => m.value)).size)
  assert.deepEqual(models.find(m => m.value === bases[0])?.efforts, ['low', 'medium', 'high', 'xhigh'])
  assert.equal(models.find(m => m.value === bases[0])?.nativeEffort, 'medium')
  assert.deepEqual(models.find(m => m.value === 'gemini-4-hydrogen-xhigh')?.efforts, ['xhigh'])
  assert.deepEqual(models.filter(m => !m.variantOf).map(m => m.value), [...bases, ...standalone])
  assert.deepEqual(models.find(m => m.value === 'claude-opus-5-5')?.efforts, ['low', 'medium', 'high'])
  assert.equal(models.find(m => m.value === 'claude-opus-5-5-high')?.variantOf, 'claude-opus-5-5')
  assert.equal(routes.get('gpt-oss-120b-medium')?.kind, 'legacy')
  assert.equal(routes.has('gpt-oss-120b'), false)
  assert.deepEqual(modelCatalog({ models: setup().models }).models.map(m => m.value), ids)
})

test('routes a fixed variant through the real config IDs and an independent legacy model through set_model', async t => {
  const pool = new AcpSessionPool({ ...fakeHost, getConfig: resolveConfig, resolveBin: () => null })
  t.after(() => pool.dispose())
  const data = setup()
  const options = data.configOptions!
  const calls: unknown[] = []
  const client = {
    async sessionSetConfigOption(p: {configId: string; value: string}) {
      calls.push([p.configId, p.value]); options.find(o => o.id === p.configId)!.currentValue = p.value
      return { configOptions: options }
    },
    async request(method: string, params: unknown) { calls.push([method, params]) },
  } as unknown as AcpClient
  const session: ManagedAcpSession = { models: modelCatalog(data).models, modelRoutes: modelCatalog(data).routes, dshSessionKey: 'd', acpSessionId: 's', accountId: 'a', cwd: '.', currentModel: bases[0]!, currentEffort: 'medium', currentMode: '', configOptions: options, contextUsed: 0, contextSize: 0, lastActiveAt: 0 }
  const sync = pool.syncSessionOptions.bind(pool)
  await sync(client, session, {model: 'gemini-4-hydrogen-xhigh', effort: 'low'})
  await sync(client, session, {model: 'gemini-pro-orchestrator-argon', effort: 'medium'})
  assert.deepEqual(calls, [['engine', 'gemini-4-hydrogen'], ['thinking', 'xhigh'], ['session/set_model', { sessionId: 's', modelId: 'gemini-pro-orchestrator-argon' }]])
  await assert.rejects(sync(client, session, { model: bases[0], effort: 'impossible' }), /did not select reasoning effort/)
  const refusing = { sessionSetConfigOption: async () => ({ configOptions: options }) } as unknown as AcpClient
  await assert.rejects(sync(refusing, session, { model: bases[0], effort: 'low' }), /did not select reasoning effort/)
})

const neon = 'gemini-4-neon'
const carbon = 'gemini-4-carbon'
const carbonOptions = [
  { ...selector('engine', 'model', carbon, []), options: [
    { value: carbon, name: 'Gemini 4 Carbon (updated)' },
    { value: 'new-model', name: 'New Model' },
  ] },
  selector('thinking', 'thought_level', 'low', ['low', 'high']),
]

function assertNeonRetained(actual: ModelCatalog, original = modelCatalog(setup())) {
  for (const id of [neon, ...variants.filter(id => id.startsWith(`${neon}-`)), ...standalone]) {
    assert.deepEqual(actual.models.find(m => m.value === id), original.models.find(m => m.value === id), id)
    assert.deepEqual(actual.routes.get(id), original.routes.get(id), id)
  }
}

test('partial snapshots preserve known routes and rename selectors; complete snapshots replace inventory without forgetting non-current levels', () => {
  const original = modelCatalog(setup())
  const partial = mergeModelCatalog(original, modelCatalog({ configOptions: carbonOptions }))
  assertNeonRetained(partial, original)
  assert.deepEqual(partial.models.find(m => m.value === carbon), {
    value: carbon, name: 'Gemini 4 Carbon (updated)', efforts: ['low', 'medium', 'high'], nativeEffort: 'low',
  })
  assert.deepEqual(partial.models.find(m => m.value === 'new-model'), { value: 'new-model', name: 'New Model', efforts: [] })
  assert.equal(original.models.find(m => m.value === carbon)?.nativeEffort, undefined, 'merge must not mutate its inputs')

  const complete = mergeModelCatalog(partial, modelCatalog({
    configOptions: [selector('engine', 'model', neon, [neon, carbon]), selector('thinking', 'thought_level', 'low', ['low'])],
    models: { currentModelId: neon, availableModels: [{ modelId: 'standalone-v2', name: 'Standalone' }] },
  }))
  assert.deepEqual(complete.models.map(m => [m.value, m.efforts, m.nativeEffort]), [
    [neon, ['low'], 'low'], [carbon, ['low', 'medium', 'high'], 'low'], ['standalone-v2', [], undefined],
  ])
  assert.deepEqual([...complete.routes.keys()], [neon, carbon, 'standalone-v2'])
})

function createCatalogHarness(t: TestContext, options: {
  full?: SessionNewResult
  update?: AcpConfigOption[]
  selectionReplies?: Record<string, AcpConfigOption[]>
  restoredVia?: 'resume' | 'load'
} = {}) {
  const probeLaunches: string[] = []
  const { restoredVia, full = setup(), update = carbonOptions, selectionReplies } = options
  const key = 'catalog-session'
  const cwd = process.cwd()
  let sessionIndex: SessionIndex | undefined
  if (restoredVia) {
    const dir = mkdtempSync(join(tmpdir(), 'acp-catalog-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    sessionIndex = new SessionIndex({ filePath: join(dir, 'sessions.json') })
    sessionIndex.upsert({ dshSessionKey: key, acpSessionId: full.sessionId,
      accountId: FIXTURE_ACCOUNT_ID, cwd, policyFingerprint: policyKey(fakeHost.readPolicy(key)) })
  }
  const pool = new AcpSessionPool({
    ...fakeHost, accountProvider: createFixtureAccountProvider(), getConfig: resolveConfig, resolveBin: () => process.execPath, sessionIndex,
    async prepareArgv(_argv, policy) {
      if (policy.sessionId === '__catalog__') probeLaunches.push(policy.sessionId)
      return [process.execPath, fileURLToPath(new URL('./fixtures/catalog-peer.mjs', import.meta.url)),
        JSON.stringify({ full, restoredVia, restored: carbonOptions, update, selectionReplies })]
    },
  })
  t.after(() => pool.dispose())
  const adapter = new AcpAdapter({ getConfig: resolveConfig, pool, runs: new AcpRunStore() })
  return { pool, adapter, probeLaunches, open: (model = '', effort?: string) => pool.getOrCreateSession(key, cwd, model, undefined, undefined,
    effort ? { checkReplacementModel: true, effort } : undefined) }
}

async function assertResolvedNeon(adapter: AcpAdapter) {
  const { reasoning } = await adapter.resolveModel(PROVIDER_ID, neon)
  assert.deepEqual(reasoning?.efforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh'])
  assert.equal(reasoning?.defaultEffort, 'medium')
}

test('config_option_update preserves another model and its routes in the session and cache without extending the TTL', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { pool, adapter, probeLaunches, open } = createCatalogHarness(t)
  const { client, session } = await open()
  now += 4 * 60_000
  await client.request('catalog_test/config_update')
  assert.equal(session.currentModel, carbon)
  assert.equal(session.currentEffort, 'low')
  assertNeonRetained({ models: session.models, routes: session.modelRoutes })
  const cached = await pool.refreshModels()
  for (const model of modelCatalog(setup()).models.filter(m => m.value === neon || m.variantOf === neon || standalone.includes(m.value))) {
    assert.deepEqual(cached.find(m => m.value === model.value), model)
  }
  await assertResolvedNeon(adapter)
  assert.equal(probeLaunches.length, 0, 'regression assertions must read the updated cache, not a new probe')

  now += 60_000 + 1
  await pool.refreshModels()
  assert.equal(probeLaunches.length, 1, 'partial notification must not extend the original TTL')
})

test('a partial option update retains selected effort and native context for the same model', async t => {
  const full = setup()
  const update = [full.configOptions![0]!]
  const { pool, open } = createCatalogHarness(t, { full, update })
  const { client, session } = await open(neon, 'medium')
  pool.recordContextUsage(session, neon, 321, 250_000)
  await client.request('catalog_test/config_update')
  assert.equal(session.configOptions.some(option => option.category === 'thought_level'), false)
  assert.equal(session.currentEffort, 'medium')
  const reused = await open(neon, 'medium')
  assert.equal(reused.client, client)
  assert.equal(reused.session, session)
  assert.equal(reused.created, false)
  assert.deepEqual([session.contextUsed, session.contextSize], [321, 250_000])
  await assert.rejects(open(neon, 'max'), /did not select reasoning effort max/)
  assert.equal(pool.owns(session), true, 'a confirmed unsupported effort preserves the original session')
})

test('a partial model switch does not attribute the former model’s effort to the new model', async t => {
  const { open } = createCatalogHarness(t, { update: [selector('engine', 'model', carbon, [neon, carbon])] })
  const { client, session } = await open(neon, 'medium')
  await client.request('catalog_test/config_update')
  assert.equal(session.currentModel, carbon)
  assert.equal(session.currentEffort, '')
})

for (const restoredVia of ['resume', 'load'] as const) {
  test(`partial session/${restoredVia} inherits cached levels and routes`, async t => {
    const { pool, adapter, probeLaunches, open } = createCatalogHarness(t, { restoredVia })
    await pool.refreshModels()
    const { session } = await open()
    assert.equal(session.resumedVia, restoredVia)
    assert.equal(session.currentModel, carbon)
    assertNeonRetained({ models: session.models, routes: session.modelRoutes })
    await assertResolvedNeon(adapter)
    assert.equal(probeLaunches.length, 1, 'resolving the restored cache must not require another probe')
  })

  test(`cold partial session/${restoredVia} never suppresses complete discovery`, async t => {
    const { adapter, probeLaunches, open } = createCatalogHarness(t, { restoredVia })
    const { session } = await open()
    assert.equal(session.resumedVia, restoredVia)
    assert.equal(session.currentModel, carbon)
    await assertResolvedNeon(adapter)
    assert.equal(probeLaunches.length, 1)
  })
}

test('syncSessionOptions publishes thought levels learned only after selecting a model', async t => {
  const full = setup()
  full.models!.availableModels = full.models!.availableModels.filter(m => !m.modelId.startsWith(`${carbon}-`))
  const { pool, adapter, probeLaunches, open } = createCatalogHarness(t, { full })
  const { client, session } = await open()
  assert.equal((await adapter.resolveModel(PROVIDER_ID, carbon)).reasoning, undefined)
  const setConfig = t.mock.method(client, 'sessionSetConfigOption', async () => ({ configOptions: carbonOptions }))
  let updates = 0
  pool.on('models-updated', () => { updates++ })
  await pool.syncSessionOptions(client, session, { model: carbon })
  assert.deepEqual(setConfig.mock.calls.map(call => call.arguments[0]), [{ sessionId: session.acpSessionId, configId: 'engine', value: carbon }])
  const observed = session.models.find(m => m.value === carbon)
  assert.deepEqual(observed?.efforts, ['low', 'high'])
  assert.equal(observed?.nativeEffort, 'low')
  assert.deepEqual(pool.getStatus().models.find(m => m.value === carbon), observed)
  const { reasoning } = await adapter.resolveModel(PROVIDER_ID, carbon)
  assert.deepEqual(reasoning?.efforts.map(e => e.id), ['low', 'high'])
  assert.equal(reasoning?.defaultEffort, 'low')
  assert.equal(updates, 1)
  assert.equal(probeLaunches.length, 0)
})

test('cold preselection merges actual thought options without replacing the initial model inventory', async t => {
  const full = setup()
  full.models!.availableModels = full.models!.availableModels.filter(model => !model.modelId.startsWith(`${carbon}-`))
  const { open, pool, adapter, probeLaunches } = createCatalogHarness(t, { full, selectionReplies: {
    [carbon]: [selector('thinking', 'thought_level', 'low', ['low', 'high'])],
    high: [selector('thinking', 'thought_level', 'high', ['low', 'high'])],
  } })
  let updates = 0
  pool.on('models-updated', () => { updates++ })
  const { session } = await open(carbon, 'high')
  assert.equal(session.currentModel, carbon)
  assert.equal(session.currentEffort, 'high')
  assert.deepEqual(session.models.find(model => model.value === carbon)?.efforts, ['low', 'high'])
  assertNeonRetained({ models: session.models, routes: session.modelRoutes }, modelCatalog(full))
  assert.equal(updates, 1, 'publish once, after both initial and selected evidence are merged')
  assert.deepEqual((await adapter.resolveModel(PROVIDER_ID, carbon)).reasoning?.efforts.map(effort => effort.id), ['low', 'high'])
  assert.deepEqual((await adapter.prepareCall(PROVIDER_ID, carbon)).model.reasoning?.efforts.map(effort => effort.id), ['low', 'high'])
  assert.equal(probeLaunches.length, 0, 'both lookups use verified post-selection evidence')
})

test('cold single-account calls use only family defaults for unlisted models', async t => {
  const { adapter } = createCatalogHarness(t)
  const claude = await adapter.prepareCall(PROVIDER_ID, 'claude-unlisted')
  assert.equal(claude.model.context?.contextWindow, 200_000)
  const unknown = await adapter.prepareCall(PROVIDER_ID, 'unknown-unlisted')
  assert.equal(unknown.model.context, undefined)
})

test('prepared calls probe the strict target and never apply another account’s levels on dispatch', async t => {
  const first = setup()
  const second = setup()
  second.sessionId = 'account-two-session'
  second.configOptions![1] = selector('thinking', 'thought_level', 'low', ['low'])
  second.models!.availableModels = second.models!.availableModels.filter(m => !m.modelId.startsWith(`${neon}-`) || m.modelId === `${neon}-low`)
  const cfg = resolveConfig({ accounts: [first, second].map((full, i) => ({
    id: `account-${i + 1}`, env: { FAKE_CATALOG_PEER_SETUP: JSON.stringify({ full }) },
  })) })
  const accounts = new MultiAccountPool({ accounts: cfg.accounts, preferredAccountId: 'account-1' })
  let probeCount = 0
  const pool = new AcpSessionPool({
    ...fakeHost, accountProvider: accounts, getConfig: () => cfg, resolveBin: () => process.execPath,
    async prepareArgv(_argv, policy) {
      if (policy.sessionId === '__catalog__') {
        probeCount++
        assert.equal(policy.mode, 'read-only')
      }
      return [process.execPath, fileURLToPath(new URL('./fixtures/catalog-peer.mjs', import.meta.url))]
    },
  })
  t.after(() => pool.dispose())
  const adapter = new AcpAdapter({ getConfig: () => cfg, pool, runs: new AcpRunStore() })
  const current = await pool.getOrCreateSession('first', process.cwd(), neon)
  assert.equal(current.session.accountId, 'account-1')
  assert.ok(current.session.models.find(m => m.value === neon)?.efforts.includes('high'))
  pool.recordContextUsage(current.session, neon, 1000, 256_000)
  accounts.setModelRouting({ models: { [neon]: { accountId: 'account-1', fallback: 'strict' } } })
  const own = await adapter.prepareCall(PROVIDER_ID, neon)
  assert.equal(own.model.context?.contextWindow, 256_000)

  accounts.setModelRouting({ models: { [neon]: { accountId: 'account-2', fallback: 'strict' } } })
  const strict = await adapter.prepareCall(PROVIDER_ID, neon)
  assert.deepEqual(strict.model.reasoning?.efforts.map(e => e.id), ['low'])
  assert.deepEqual((await adapter.resolveModel(PROVIDER_ID, neon)).reasoning?.efforts.map(e => e.id), ['low'])
  assert.equal(strict.model.context?.contextWindow, 1_048_576)
  assert.equal(probeCount, 1, 'must not reuse catalog metadata from account-1')

  accounts.setModelRouting({ models: { [neon]: { accountId: 'account-2' } } })
  await pool.forceRefreshModels() // The menu discovers with account-1. The model route selects account-2.
  const automatic = await adapter.prepareCall(PROVIDER_ID, neon)
  assert.ok(automatic.model.reasoning?.efforts.some(e => e.id === 'high'), 'provisional menu evidence')
  assert.equal(automatic.model.context?.contextWindow, 1_048_576)
  const unknownFamily = await adapter.prepareCall(PROVIDER_ID, 'gpt-oss-120b-medium')
  assert.equal(unknownFamily.model.context, undefined)
  let response = ''
  for await (const chunk of automatic.stream({ provider: PROVIDER_ID, model: neon, sessionId: fixtureSession('actual'),
    reasoningEffort: ReasoningEffortId('high'), messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  } as GenerateOptions)) {
    if (chunk.type === 'text-delta') response += chunk.text
  }
  assert.equal(response, 'peer:high')
  assert.equal(pool.getStatus().sessions.find(s => s.dshSessionKey === 'actual')?.accountId, 'account-1')
  assert.equal(probeCount, 2, 'do not fan out to unrelated accounts')
})

test('strict account discovery and sessions leave the public model menu unchanged', async t => {
  const home = mkdtempSync(join(tmpdir(), 'acp-account-catalog-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const modelsA = [neon, carbon, 'gemini-4-hydrogen']
  const modelsB = [neon]
  const publicA = modelsA.filter(id => id !== neon) // Strict Neon is bound to B, not the preferred A.
  const profile = (id: string, models: string[], efforts: string[]) => {
    const full: SessionNewResult = {
      sessionId: `${id}-session`,
      configOptions: [selector('engine', 'model', neon, models), selector('thinking', 'thought_level', efforts[0]!, efforts)],
      models: { currentModelId: neon, availableModels: models.map(modelId => ({ modelId, name: modelId })) },
    }
    return { id, homeDir: join(home, id), env: { FAKE_CATALOG_PEER_SETUP: JSON.stringify({ full }) } }
  }
  const cfg = resolveConfig({
    workspaceRoot: home,
    accounts: [profile('a', modelsA, ['medium', 'high']), profile('b', modelsB, ['low'])],
    modelAccountRouting: { models: { [neon]: { accountId: 'b', fallback: 'strict' } } },
  })
  const accounts = new MultiAccountPool({ accounts: cfg.accounts, preferredAccountId: 'a', modelRouting: cfg.modelAccountRouting })
  const pool = new AcpSessionPool({
    ...fakeHost, accountProvider: accounts, getConfig: () => cfg, resolveBin: () => process.execPath,
    readPolicy: key => ({ ...fakeHost.readPolicy(key), workspaceRoot: home }),
    prepareArgv: async () => [process.execPath, fileURLToPath(new URL('./fixtures/catalog-peer.mjs', import.meta.url))],
  })
  t.after(() => pool.dispose())
  const adapter = new AcpAdapter({ getConfig: () => cfg, pool, runs: new AcpRunStore() })
  const statusIds = () => pool.getStatus().models.map(m => m.value)
  const menuIds = async () => (await adapter.listModels(PROVIDER_ID)).map(m => m.id)
  const menuUpdates: string[][] = []
  pool.on('models-updated', () => menuUpdates.push(statusIds()))
  assert.deepEqual(await menuIds(), publicA)
  const original = structuredClone(pool.getStatus().models)
  assert.deepEqual(original.map(m => m.value), publicA)

  const statusUpdates: (typeof original)[] = []
  pool.on('status', (status: ReturnType<AcpSessionPool['getStatus']>) => statusUpdates.push(structuredClone(status.models)))
  const assertPublicMenuIsA = async () => {
    assert.deepEqual(pool.getStatus().models, original)
    assert.deepEqual(await menuIds(), publicA)
    assert.deepEqual(menuUpdates, [publicA], 'only public discovery should publish a menu update')
    for (const models of statusUpdates) assert.deepEqual(models, original)
  }
  const strict = await adapter.prepareCall(PROVIDER_ID, neon)
  assert.deepEqual(strict.model.reasoning?.efforts.map(e => e.id), ['low'])
  assert.equal(strict.model.reasoning?.defaultEffort, 'low')
  await assertPublicMenuIsA()

  const { session } = await pool.getOrCreateSession('strict-chat', home, neon)
  assert.equal(session.accountId, 'b')
  assert.deepEqual(session.models.map(m => m.value), modelsB)
  assert.equal(session.currentEffort, 'low')
  await assertPublicMenuIsA()

  // Switching the selected account withdraws A's menu before the first live B probe.
  pool.switchActiveAccount('b')
  assert.deepEqual(statusIds(), [])
  await pool.forceRefreshModels()
  assert.deepEqual(await menuIds(), modelsB)
  assert.deepEqual(statusIds(), modelsB)
  assert.deepEqual(menuUpdates, [publicA, [], modelsB])
})

function createAutomaticCatalogHarness(t: TestContext, specs: Array<{
  id: string; models: string[]; efforts: string[]; disabled?: boolean; failFile?: string; failMessage?: string
}>) {
  const root = mkdtempSync(join(tmpdir(), 'acp-auto-menu-'))
  const callsFile = join(root, 'calls')
  writeFileSync(callsFile, '')
  const cfg = resolveConfig({ workspaceRoot: root, accounts: specs.map(spec => ({
    id: spec.id, enabled: !spec.disabled, env: { FAKE_CATALOG_PEER_SETUP: JSON.stringify({
      tag: spec.id, callsFile, failFile: spec.failFile && join(root, spec.failFile), failMessage: spec.failMessage,
      agentInfo: { name: 'offline agy', version: '1.2.3' },
      promptCapabilities: { image: spec.id === 'a', audio: true },
      full: {
        sessionId: spec.id,
        configOptions: [selector('engine', 'model', neon, spec.models), selector('thinking', 'thought_level', spec.efforts[0]!, spec.efforts)],
        models: { currentModelId: neon, availableModels: spec.models.map(modelId => ({ modelId, name: modelId })) },
        _meta: { antigravity: { tier: { id: spec.id, name: `tier-${spec.id}` } } },
      } satisfies SessionNewResult,
    }) },
  })) })
  const accounts = new MultiAccountPool({ accounts: cfg.accounts })
  const pool = new AcpSessionPool({
    ...fakeHost, accountProvider: accounts, getConfig: () => cfg, resolveBin: () => process.execPath,
    readPolicy: key => ({ ...fakeHost.readPolicy(key), workspaceRoot: root }),
    prepareArgv: async () => [process.execPath, fileURLToPath(new URL('./fixtures/catalog-peer.mjs', import.meta.url))],
  })
  accounts.on('change', () => pool.notifyStatusChange())
  t.after(() => { pool.dispose(); rmSync(root, { recursive: true, force: true }) })
  const adapter = new AcpAdapter({ pool, getConfig: () => cfg, runs: new AcpRunStore() })
  const calls = (method: string) => readFileSync(callsFile, 'utf8').trim().split('\n')
    .filter(line => line.endsWith(`:${method}`)).map(line => line.split(':')[0])
  return { root, cfg, accounts, pool, adapter, calls }
}

const hydrogen = 'gemini-4-hydrogen'
const menuIds = (pool: AcpSessionPool) => pool.getStatus().models.map(model => model.value)

test('strict preparations reuse successful effortless handshakes only for that account, model and catalog generation', async t => {
  const { accounts, pool, adapter, calls } = createAutomaticCatalogHarness(t, [
    { id: 'a', models: [neon, carbon], efforts: ['low'] },
    { id: 'b', models: [neon, carbon], efforts: ['medium'] },
  ])
  const unknown = 'gemini-unknown'
  const routeTo = (accountId: string) => accounts.setModelRouting({ models: {
    [carbon]: { accountId, fallback: 'strict' }, [unknown]: { accountId, fallback: 'strict' },
  } })
  routeTo('b')
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  // The catalog lists Carbon but reveals thought choices only for the current model, Neon.
  const prepare = () => adapter.prepareCall(PROVIDER_ID, carbon)
  const model = await adapter.resolveModel(PROVIDER_ID, carbon)
  const call = await prepare()
  assert.equal(model.reasoning, undefined)
  assert.equal(call.model.reasoning, undefined)
  assert.deepEqual(calls('session/new'), ['b'])
  for (let i = 0; i < 2; i++) assert.equal((await pool.resolveCallModelCapabilities(unknown))?.capabilities, undefined)
  assert.deepEqual(calls('session/new'), ['b', 'b'], 'unlisted stays unknown, with its own freshness key')
  now += 5 * 60_000 + 1
  await prepare()
  routeTo('a')
  await prepare()
  pool.evictSessionsForAccount('a')
  await prepare()
  pool.invalidateCatalog()
  await prepare()
  assert.deepEqual(calls('session/new'), ['b', 'b', 'b', 'a', 'a', 'a'])
  assert.deepEqual(menuIds(pool), [], 'targeted reads must not publish a menu')
  // Discovery freshness cannot satisfy explicit effort validation on the real dispatch peer.
  await assert.rejects(async () => {
    for await (const _ of (await prepare()).stream({ provider: PROVIDER_ID, model: carbon,
      sessionId: fixtureSession('strict-effortless'), reasoningEffort: ReasoningEffortId('high'),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    } as GenerateOptions)) { /* failed selection emits no answer */ }
  }, /reasoning effort high/)
  assert.deepEqual(calls('session/prompt'), [])
})

test('concurrent strict preflights share one handshake; cancelling one waiter or a failing handshake does not poison another call', async t => {
  const { root, accounts, pool, calls } = createAutomaticCatalogHarness(t, [
    { id: 'a', models: [neon, carbon], efforts: ['low'], failFile: 'simulate-failure' },
  ])
  accounts.setModelRouting({ models: { [carbon]: { accountId: 'a', fallback: 'strict' } } })
  const marker = join(root, 'simulate-failure')
  writeFileSync(marker, '')
  await assert.rejects(pool.resolveCallModelCapabilities(carbon), /temporary catalog failure/)
  rmSync(marker)
  const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>()
  const acquire = accounts.acquire.bind(accounts)
  t.mock.method(accounts, 'acquire', async (...args: Parameters<typeof acquire>) => {
    entered.resolve(); await gate.promise; return acquire(...args)
  })
  const controller = new AbortController()
  const first = pool.resolveCallModelCapabilities(carbon, controller.signal)
  const second = pool.resolveCallModelCapabilities(carbon)
  await entered.promise
  const rejected = assert.rejects(first, /withdraw first/)
  controller.abort(new Error('withdraw first'))
  try { await rejected } finally { gate.resolve() }
  assert.deepEqual((await second)?.capabilities?.model.efforts, [])
  await pool.resolveCallModelCapabilities(carbon)
  assert.deepEqual(calls('session/new'), ['a', 'a'], 'one failed handshake, then one shared success')
})

test('when the last strict waiter leaves, an immediate replacement can probe without waiting for the abandoned lease', async t => {
  const { accounts, pool, calls } = createAutomaticCatalogHarness(t, [
    { id: 'a', models: [neon, carbon], efforts: ['low'] },
  ])
  accounts.setModelRouting({ models: { [carbon]: { accountId: 'a', fallback: 'strict' } } })
  const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>()
  const acquire = accounts.acquire.bind(accounts)
  t.mock.method(accounts, 'acquire', async (...args: Parameters<typeof acquire>) => {
    entered.resolve(); await gate.promise; return acquire(...args)
  }, { times: 1 })
  const controller = new AbortController()
  const rejected = assert.rejects(pool.resolveCallModelCapabilities(carbon, controller.signal), /abandon/)
  await entered.promise
  controller.abort(new Error('abandon'))
  try {
    await rejected
    await pool.resolveCallModelCapabilities(carbon)
  } finally { gate.resolve() }
  await new Promise<void>(resolve => setImmediate(resolve)) // let the abandoned lease finish
  await pool.resolveCallModelCapabilities(carbon)
  assert.deepEqual(calls('session/new'), ['a'])
})

test('automatic menu probes eligible accounts, caches independently and updates roster and preference scope', async t => {
  const { root, cfg, accounts, pool, adapter, calls } = createAutomaticCatalogHarness(t, [
    { id: 'a', models: [neon, carbon], efforts: ['high'] },
    { id: 'b', models: [neon, hydrogen], efforts: ['low'], failFile: 'b-failure' },
    { id: 'disabled', models: [neon, 'disabled-only'], efforts: ['max'], disabled: true },
    { id: 'blocked', models: [neon, 'blocked-only'], efforts: ['max'] },
  ])
  accounts.markGeoBlocked('blocked', Date.now() + 60_000, 'fixture account-wide geo block')
  const marker = join(root, 'b-failure')
  writeFileSync(marker, '')
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  assert.deepEqual((await adapter.listModels(PROVIDER_ID)).map(model => model.id), [neon, carbon])
  assert.deepEqual(calls('session/new'), ['a', 'b'])
  assert.match(pool.getStatus().lastError ?? '', /temporary catalog failure/)
  await adapter.listModels(PROVIDER_ID)
  assert.deepEqual(calls('session/new'), ['a', 'b'], 'failed account is in backoff; no duplicate probes')

  rmSync(marker)
  const recovered = once(pool, 'models-updated')
  t.mock.timers.tick(5_000)
  assert.deepEqual((await adapter.listModels(PROVIDER_ID)).map(model => model.id), [neon, carbon], 'menu does not wait for in-flight recovery')
  await recovered
  assert.deepEqual((await adapter.listModels(PROVIDER_ID)).map(model => model.id), [neon, carbon, hydrogen])
  assert.deepEqual(calls('session/new'), ['a', 'b', 'b'], 'retry only the stale account')
  assert.deepEqual((await adapter.resolveModel(PROVIDER_ID, neon)).reasoning?.efforts.map(e => e.id), ['low', 'high'])
  const status = pool.getStatus()
  assert.equal(status.lastError, null)
  assert.equal(status.agentName, 'offline agy')
  assert.equal(status.agentVersion, '1.2.3')
  assert.equal(status.tierName, null, 'do not borrow an account tier for an aggregate')
  assert.equal(status.capabilities?.audio, true)
  assert.equal(status.capabilities?.image, false)

  pool.switchActiveAccount('a')
  assert.deepEqual(menuIds(pool), [neon, carbon])
  assert.deepEqual((await adapter.resolveModel(PROVIDER_ID, neon)).reasoning?.efforts.map(e => e.id), ['high'])
  assert.equal(pool.getStatus().tierName, 'tier-a')
  assert.equal(pool.getStatus().capabilities?.image, true)
  pool.switchActiveAccount(null)
  assert.deepEqual(menuIds(pool), [neon, carbon, hydrogen])
  assert.deepEqual(calls('session/new'), ['a', 'b', 'b'], 'switch uses safe per-account cache without an unnecessary probe')

  writeFileSync(marker, '')
  await pool.forceRefreshModels()
  assert.deepEqual(menuIds(pool), [neon, carbon, hydrogen], 'a warm refresh failure retains last-known-good entries')
  assert.deepEqual(calls('session/new'), ['a', 'b', 'b', 'a', 'b'])
  rmSync(marker)
  const recoveredAfterForce = once(pool, 'models-updated')
  t.mock.timers.tick(5_000)
  await recoveredAfterForce
  assert.deepEqual(calls('session/new'), ['a', 'b', 'b', 'a', 'b', 'b'], 'a failure in a forced refresh overrides that account’s old freshness')
  assert.equal(pool.getStatus().lastError, null)

  accounts.syncProfiles(cfg.accounts.map(profile => profile.id === 'a' ? { ...profile, enabled: false } : profile))
  assert.deepEqual(menuIds(pool), [neon, hydrogen], 'disable withdraws just that account’s models')
  assert.deepEqual((await adapter.resolveModel(PROVIDER_ID, neon)).reasoning?.efforts.map(e => e.id), ['low'])
  accounts.syncProfiles(cfg.accounts.filter(profile => profile.id === 'a').map(profile => ({ ...profile, enabled: false })))
  assert.deepEqual(menuIds(pool), [], 'removal withdraws the remaining cache immediately')
})

test('model-independent discovery ignores other cooldown while model and effort contributions honor each family', async t => {
  const claude = 'claude-sonnet-5-5'
  const other = 'plain-a'
  const { accounts, pool, adapter, calls } = createAutomaticCatalogHarness(t, [
    { id: 'a', models: [neon, carbon, claude, other], efforts: ['high'] },
    { id: 'b', models: [neon, hydrogen], efforts: ['low'] },
  ])
  accounts.reportFailure('a', '', 'HTTP 429 RESOURCE_EXHAUSTED')
  await assert.rejects(accounts.acquire('default-model-request', '', new Set(['b'])), /family "other"/)
  assert.deepEqual((await adapter.listModels(PROVIDER_ID)).map(model => model.id), [neon, carbon, claude, hydrogen])
  assert.deepEqual(calls('session/new'), ['a', 'b'], 'other-family cooldown cannot prevent model-independent discovery')
  assert.deepEqual((await adapter.resolveModel(PROVIDER_ID, neon)).reasoning?.efforts.map(effort => effort.id), ['low', 'high'])

  accounts.reportFailure('a', neon, 'HTTP 429 RESOURCE_EXHAUSTED')
  assert.deepEqual(menuIds(pool), [claude, neon, hydrogen], 'Gemini cooldown removes only that account’s Gemini contributions')
  assert.deepEqual((await adapter.resolveModel(PROVIDER_ID, neon)).reasoning?.efforts.map(effort => effort.id), ['low'])
  pool.switchActiveAccount('a')
  assert.deepEqual(menuIds(pool), [claude], 'an explicitly selected peer must not borrow models from B')
  accounts.clearCooldown('a')
  assert.deepEqual(menuIds(pool), [neon, carbon, claude, other], 'health changes reproject already cached evidence')
  assert.deepEqual(calls('session/new'), ['a', 'b'])
})

test('automatic dispatch chooses model plus effort for chat and auxiliary, and strict routing never borrows effort', async t => {
  const { accounts, pool, adapter, calls } = createAutomaticCatalogHarness(t, [
    { id: 'a', models: [neon, carbon], efforts: ['high'] },
    { id: 'b', models: [neon, hydrogen], efforts: ['low'] },
  ])
  await adapter.listModels(PROVIDER_ID)
  const turn = async (effort: string) => {
    const prepared = await adapter.prepareCall(PROVIDER_ID, neon)
    let text = ''
    for await (const chunk of prepared.stream({ provider: PROVIDER_ID, model: neon, sessionId: fixtureSession('dispatch-chat'),
      reasoningEffort: ReasoningEffortId(effort), messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    } as GenerateOptions)) if (chunk.type === 'text-delta') text += chunk.text
    return text
  }
  assert.equal(await turn('high'), 'a:high')
  assert.equal(await turn('low'), 'b:low', 'an existing chat transfers only after the new peer validates the effort')
  await assert.rejects(turn('xhigh'), /reasoning effort xhigh/)
  assert.deepEqual(calls('session/prompt'), ['a', 'b'])
  assert.equal(pool.getStatus().sessions[0]?.accountId, 'b', 'a rejected effort preserves the working chat')

  const auxiliary = await pool.runAuxiliaryPrompt({ model: neon, effort: 'high', systemPromptAppend: '',
    systemFallbackBlock: { type: 'text', text: 'title' }, prompt: [{ type: 'text', text: 'make a title' }] })
  assert.equal(auxiliary.stopReason, 'end_turn')
  assert.deepEqual(calls('session/prompt'), ['a', 'b', 'a'])

  accounts.setModelRouting({ models: { [neon]: { accountId: 'b', fallback: 'strict' } } })
  assert.deepEqual(pool.getStatus().models.find(model => model.value === neon)?.efforts, ['low'])
  assert.deepEqual((await adapter.resolveModel(PROVIDER_ID, neon)).reasoning?.efforts.map(e => e.id), ['low'])
  const beforeStrict = calls('session/new').length
  await assert.rejects(turn('high'), /reasoning effort high/)
  assert.ok(calls('session/new').slice(beforeStrict).every(id => id === 'b'))
  assert.deepEqual(calls('session/prompt'), ['a', 'b', 'a'])

  accounts.setModelRouting(undefined)
  accounts.reportFailure('a', neon, 'HTTP 429 RESOURCE_EXHAUSTED')
  await assert.rejects(turn('high'), /reasoning effort high|No healthy accounts/)
  assert.deepEqual(calls('session/prompt'), ['a', 'b', 'a'], 'cooldown may not be bypassed to satisfy an effort')
})

test('a TOS failure supersedes an earlier transient catalog error and stops further probing and retries', async t => {
  const { pool, calls } = createAutomaticCatalogHarness(t, [
    { id: 'a', models: [neon], efforts: ['high'], failMessage: 'first transient error' },
    { id: 'b', models: [neon], efforts: ['low'], failMessage: 'TOS_VIOLATION' },
    { id: 'c', models: [neon], efforts: ['low'] },
  ])
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  await assert.rejects(pool.refreshModels(), /TOS_VIOLATION/)
  assert.match(pool.getStatus().lastError ?? '', /风控熔断.*TOS_VIOLATION/)
  assert.equal(pool.getStatus().accounts.find(account => account.id === 'b')?.tosBlocked, true)
  t.mock.timers.tick(100_000)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(calls('session/new'), ['a', 'b'])
})
