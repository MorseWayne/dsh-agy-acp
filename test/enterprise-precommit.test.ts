import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { apply } from '../src/index.ts'
import type { StatusSnapshot } from '../src/common/types.ts'
import { AccountLoginManager, type StartAccountLoginParams } from '../src/runtime/account-login.ts'
import { AccountStore } from '../src/runtime/account-store.ts'
import type { FilePolicy } from '../src/runtime/permission-manager.ts'
import type { ExactRouteSpec } from '../src/transport/sse.ts'

const peer = String.raw`
import { appendFileSync, readFileSync } from 'node:fs'; import { join } from 'node:path'; import { createInterface } from 'node:readline';
const home = process.env.HOME, wire = new URL('./wire', import.meta.url);
const token = JSON.parse(readFileSync(join(home, '.gemini/antigravity-cli/antigravity-oauth-token')));
for await (const line of createInterface({ input:process.stdin })) {
  const {id, method, params} = JSON.parse(line);
  appendFileSync(wire, JSON.stringify({home, method, params, proxy:process.env.HTTP_PROXY, fileMode:process.env.AGY_ACP_FORCE_FILE_STORAGE}) + '\n');
  let result = {}, error;
  if (method === 'initialize') result = {protocolVersion:1, agentInfo:{name:token.testMode, version:'fixture'}};
  if (method === 'authenticate' && token.testMode === 'deny') error = {code:-32601, message:'private-native-diagnostic'};
  if (method === 'session/new') result = {sessionId:'probe', models:{currentModelId:'stale', availableModels:token.testMode === 'empty' ? [] : [{modelId:'verified-model',name:'Model'}]}};
  console.log(JSON.stringify({jsonrpc:'2.0',id,...(error ? {error} : {result})}));
}`
const leaf = (home: string) => join(home, '.gemini/antigravity-cli/antigravity-oauth-token')
function seed(home: string, mode: string) {
  writeFileSync(leaf(home), JSON.stringify({ auth_method:'gcp', project_id:'my-project', token:{access_token:'fixture-'+mode}, testMode:mode }))
}

test('enterprise web starts are refused without side effects; manual refresh verifies staged credentials before takeover', {skip: process.platform === 'win32'}, async t => {
  const dir = mkdtempSync(join(tmpdir(),'agy-panel-precommit-'))
  const cleanups: Array<() => void> = []
  const env = { DSH_AGY_ACP_ACCOUNTS_PATH: 'accounts.json', DSH_AGY_ACP_CONFIG_PATH:'config.json', DSH_AGY_ACP_USAGE_PATH:'usage.json', DSH_AGY_ACP_SESSIONS_PATH:'sessions.json' }
  const prev = { ...process.env }
  t.after(() => {
    while (cleanups.length) cleanups.pop()!()
    for (const k of Object.keys(env)) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k] }
    rmSync(dir, {recursive:true,force:true})
  })
  for (const [k, file] of Object.entries(env)) process.env[k] = join(dir,file)
  const script = join(dir,'peer.mjs'); writeFileSync(script,peer)
  const store = new AccountStore()
  const original = store.addAccount({label:'Original'})
  store.setPreferredAccount(original.id)
  const routes = new Map<string, ExactRouteSpec['handler']>()
  const services = new Map<string, unknown>([
    ['connection', {requestRejection: () => undefined}], ['webServer', {register: (s: ExactRouteSpec) => {routes.set(s.path,s.handler)}}],
  ])
  const host = {
    get:(id: string) => services.get(id),
    inject:(ids: string[], setup: (host: unknown) => void | (() => void)) => { if (ids.every(id => services.has(id))) {const close = setup(host); if (close) cleanups.push(close)} },
    on() {}, emit() {}, effect:(setup: () => () => void) => cleanups.push(setup()),
    sandbox:{ confine: async (argv: string[], policy: FilePolicy) => {
      assert.deepEqual(argv,[realpathSync(process.execPath),'acp'])
      if (policy.workspaceRoot !== dir) {
        assert.match(basename(policy.workspaceRoot),/^\.pending-cwd-/); assert.deepEqual(readdirSync(policy.workspaceRoot),[])
      }
      assert.deepEqual(policy,{sessionId:'__catalog__',workspaceRoot:policy.workspaceRoot,mode:'read-only'})
      return {argv:[process.execPath,script],enforcement:'full'}
    } },
  }
  apply(host as unknown as Parameters<typeof apply>[0], {agyBin:process.execPath, workspaceRoot:dir, geoFenceMode:'off'})
  const post = async (endpoint: string, body: object) => {
    const path = '/plugins/agy-acp/accounts/'+endpoint
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),{method:'POST', url:path, headers:{'content-type':'application/json'}})
    let code = 0, reply!: { status: StatusSnapshot; accountId: string; error: string }
    const res = {writeHead(n:number) {code=n;return this},end(data:string) {reply=JSON.parse(data)}}
    await routes.get(path)!(req as unknown as IncomingMessage,res as unknown as ServerResponse)
    return {code,...reply}
  }
  const proxyUrl = 'http://proxy.test:8080'
  const prepared = await post('manual-login/prepare',{label:'Business',proxyUrl})
  assert.equal(prepared.code,200); assert.equal(prepared.status.serverPlatform,process.platform)
  const id = prepared.accountId, manual = store.resolvePendingAccountHome('manual-'+id), target = store.resolveManagedAccountHome(id)
  const refresh = () => post('refresh-auth',{accountId:id})
  const readWire = () => readFileSync(join(dir,'wire'),'utf8').trim().split('\n').map(line => JSON.parse(line))
  const manifest = () => readFileSync(store.filePath,'utf8')
  const originalManifest = manifest()
  seed(manual,'deny'); assert.notEqual((await refresh()).code,200)
  assert.equal(manifest(),originalManifest); assert.equal(existsSync(leaf(target)),false)
  assert.deepEqual(readWire().map(x => x.method),['initialize','authenticate'])

  seed(manual,'ok'); const success = await refresh(); assert.equal(success.code,200)
  assert.equal(success.status.preferredAccountId,original.id)
  assert.equal(success.status.accounts.find(a => a.id === id)?.authVerification,'verified')
  assert.equal(existsSync(manual),false)
  const wire = readWire().slice(2)
  assert.deepEqual(wire.map(x => x.method),['initialize','authenticate','session/new','session/close'])
  assert.deepEqual(wire[1].params,{methodId:'oauth-business'}); const probeCwd = wire[2].params.cwd
  assert.match(basename(probeCwd),/^\.pending-cwd-/)
  assert.deepEqual(wire[2].params,{cwd:probeCwd,mcpServers:[]}); assert.equal(existsSync(probeCwd),false)
  assert.ok(wire.every(x => x.home === manual && x.proxy === proxyUrl && x.fileMode === '1'))
  const oldToken = readFileSync(leaf(target),'utf8'), oldManifest = manifest(), homes = readdirSync(store.accountsRootDir)
  const start = t.mock.method(AccountLoginManager.prototype,'startLogin',async (params: StartAccountLoginParams) => {
    assert.equal(params.authMethod,'oauth-personal'); params.onCleanup?.(); return {accountId:params.accountId}
  })
  for (const input of [{authMethod:'oauth-business'}, {accountId:id,authMethod:'oauth-business'}, {accountId:id}, {accountId:id,authMethod:'oauth-personal'}]) {
    const result = await post('login/start',input)
    assert.equal(result.code,409); assert.match(result.error,/宿主终端/)
    assert.equal(result.status.preferredAccountId,original.id)
  }
  assert.equal(start.mock.callCount(),0); assert.equal(manifest(),oldManifest); assert.equal(readFileSync(leaf(target),'utf8'),oldToken)
  assert.deepEqual(readdirSync(store.accountsRootDir),homes)
  for (const input of [{},{accountId:original.id,authMethod:'oauth-personal'}]) assert.equal((await post('login/start',input)).code,200)
  assert.equal(start.mock.callCount(),2)

  assert.equal((await post('manual-login/prepare',{accountId:id})).code,200)
  seed(manual,'empty')
  assert.notEqual((await post('refresh-auth',{accountId:id})).code,200); assert.equal(manifest(),oldManifest); assert.equal(readFileSync(leaf(target),'utf8'),oldToken)
  const beforeCurrent = readWire().length, staged = readFileSync(leaf(manual))
  const current = await post('refresh-auth',{accountId:id,source:'current'})
  assert.equal(current.code,200); assert.equal(current.status.accounts.find(a => a.id === id)?.authVerification,'verified')
  const currentProbe = readWire().slice(beforeCurrent)
  assert.ok(currentProbe.some(x => x.method === 'authenticate')); assert.ok(currentProbe.every(x => x.home === target))
  assert.equal(readFileSync(leaf(target),'utf8'),oldToken); assert.deepEqual(readFileSync(leaf(manual)),staged)
  seed(manual,'manual-ok'); const taken = await refresh()
  assert.equal(taken.code,200); assert.equal(taken.status.preferredAccountId,original.id); assert.ok(!existsSync(manual))
  assert.equal(taken.status.accounts.find(a => a.id === id)?.authVerification,'verified'); assert.match(readFileSync(leaf(target),'utf8'),/manual-ok/)
})

test('late verifier cannot commit cancelled or replaced staged credentials', async t => {
  const dir = mkdtempSync(join(tmpdir(),'agy-staging-proof-')); t.after(() => rmSync(dir,{recursive:true,force:true}))
  const store = new AccountStore({filePath:join(dir,'accounts.json')})
  for (const cancel of [true,false]) {
    const pendingId = 'test', home = store.preparePendingAccountHome(pendingId); seed(home,'original')
    const ac = new AbortController(), barrier = Promise.withResolvers<void>()
    const result = store.verifyAndCommitPendingEnterprise({pendingId},ac.signal,() => barrier.promise)
    if (cancel) ac.abort(); else seed(home,'replaced')
    barrier.resolve(); await assert.rejects(result)
    assert.equal(existsSync(store.filePath),false); assert.deepEqual(store.listManaged(),[])
    store.cleanupPendingAccountHome(pendingId)
  }
})

test('concurrent edits, native refresh, removal or a winning takeover invalidate only the stale target proof', async t => {
  const dir = mkdtempSync(join(tmpdir(),'agy-target-revision-')); t.after(() => rmSync(dir,{recursive:true,force:true}))
  const store = new AccountStore({filePath:join(dir,'accounts.json')})
  const target = store.addAccount({label:'Original'}), home = store.resolveManagedAccountHome(target.id)
  seed(home,'original')
  for (const race of ['proxy','native-refresh','manual-takeover','remove-and-recreate']) {
    const pendingId = 'panel', staged = store.preparePendingAccountHome(pendingId); seed(staged,'stale')
    const barrier = Promise.withResolvers<void>(), signal = new AbortController().signal
    const stale = store.verifyAndCommitPendingEnterprise({pendingId,targetAccountId:target.id},signal,() => barrier.promise)
    if (race === 'proxy') store.updateAccount({accountId:target.id,proxyUrl:'http://new-proxy.test:8888'})
    else if (race === 'native-refresh') seed(home,'refreshed')
    else if (race === 'manual-takeover') {
      const manual = 'manual-'+target.id; seed(store.preparePendingAccountHome(manual),'newer')
      await store.verifyAndCommitPendingEnterprise({pendingId:manual,targetAccountId:target.id},signal,async () => ({}))
    } else { store.removeAccount(target.id); store.addAccount({id:target.id,label:'Recreated'}); seed(home,'new-identity') }
    const expected = readFileSync(store.filePath,'utf8'), expectedToken = readFileSync(leaf(home),'utf8')
    barrier.resolve(); await assert.rejects(stale,/目标账号在登录或核验期间已更改/)
    assert.equal(readFileSync(store.filePath,'utf8'),expected); assert.equal(readFileSync(leaf(home),'utf8'),expectedToken)
    store.cleanupPendingAccountHome(pendingId)
  }
})
