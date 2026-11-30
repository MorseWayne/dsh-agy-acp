import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { AccountStore, hasLocalOAuthTokenFile, readAccountAuthFromHome } from '../src/runtime/account-store.ts'
import { buildAccountEnv, MultiAccountPool } from '../src/runtime/account-pool.ts'
import { BUSINESS_QUOTA_UNAVAILABLE, readDirectAccountQuota } from '../src/runtime/account-quota.ts'

const cli = (home:string,...names:string[]) => join(home,'.gemini','antigravity-cli',...names)
const read = (file:string) => JSON.parse(readFileSync(file,'utf8'))
function setup(t:TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'agy-store-')); t.after(() => rmSync(dir,{recursive:true,force:true}))
  const opts = {filePath:join(dir,'accounts.json'),accountsRootDir:join(dir,'accounts')}
  return {store:new AccountStore(opts),opts}
}
const email = 'analyst@example.test'
function token(home:string,business:boolean, project?:string, tier?:string) {
  writeFileSync(cli(home,'antigravity-oauth-token'),JSON.stringify({token:{access_token:'testonly', expiry:'2099-01-01T00:00:00Z'},auth_method:business?'gcp':'consumer',id_token_email:email,project_id:project,region:business?'us':undefined,user_tier:tier,tier_display_name:tier && 'Enterprise'}),{mode:0o600})
}

test('staged re-login preserves identity, settings and the original account on failure; deduplication includes method and project', t => {
  const {store,opts} = setup(t)
  const add = (id:string,biz:boolean,project?:string) => { const home = store.preparePendingAccountHome(id); token(home,biz,project,biz?'enterprise':undefined); return store.commitPendingAccount({pendingId:id,authMethod:biz?'oauth-business':'oauth-personal'}) }
  const p = add('personal',false), b = add('business',true,'fixture-one'), c = add('another',true,'fixture-two')
  assert.equal(new Set([p.id,b.id,c.id]).size,3); assert.equal(p.email,b.email); assert.equal(b.authStatus,'logged_in'); assert.equal(b.authVerification,'local_only')
  const target = store.resolveManagedAccountHome(b.id), file = cli(target,'settings.json')
  assert.deepEqual(read(file),{auth:{type:'oauth-business'},gcp:{project:'fixture-one',location:'us'}})
  assert.deepEqual(read(cli(target,'cache','acp-auth-state.json')),{methodId:'oauth-business'})
  assert.equal(hasLocalOAuthTokenFile(target,'oauth-personal'),false)
  writeFileSync(file,JSON.stringify({...read(file), unrelated:{theme:'light'}}))
  assert.equal(add('again',true,'fixture-one').id,b.id); assert.deepEqual(read(file).unrelated,{theme:'light'})
  const original = read(cli(target,'antigravity-oauth-token'))
  const next = store.preparePendingAccountHome('relogin'); token(next,false)
  assert.throws(() => store.commitPendingAccount({pendingId:'relogin',targetAccountId:b.id,authMethod:'oauth-business'}))
  token(next,true); assert.equal(hasLocalOAuthTokenFile(next,'oauth-business'),false)
  assert.throws(() => store.commitPendingAccount({pendingId:'relogin',targetAccountId:b.id,authMethod:'oauth-business'}))
  assert.deepEqual(read(cli(target,'antigravity-oauth-token')),original)
  token(next,true,'changed-project','enterprise'); assert.equal(store.commitPendingAccount({pendingId:'relogin',targetAccountId:b.id,authMethod:'oauth-business'}).id,b.id)
  assert.equal(new AccountStore(opts).listManaged().find(a => a.id === b.id)?.gcpProjectId,'changed-project')
  assert.deepEqual(read(file).unrelated,{theme:'light'}); assert.equal(store.listManaged().length,3)
})

test('native Windows rejects enterprise manual preparation before creating a new account or staging an existing one', t => {
  const {store,opts} = setup(t)
  const account = store.addAccount({label:'Work'}), original = readFileSync(opts.filePath)
  const platform = Object.getOwnPropertyDescriptor(process,'platform')!
  Object.defineProperty(process,'platform',{...platform,value:'win32'})
  try {
    for (const input of [{label:'New'},{accountId:account.id}]) {
      assert.throws(() => store.prepareManualEnterpriseLogin(input), /原生 Windows 宿主不支持/)
    }
  } finally { Object.defineProperty(process,'platform',platform) }
  assert.deepEqual(readFileSync(opts.filePath),original)
  assert.deepEqual(readdirSync(opts.accountsRootDir),[account.id])
})

test('manual command is isolated and credential-free; sync reads native data and never invents entitlement', {skip: process.platform === 'win32'}, t => {
  const {store} = setup(t)
  const {accountId,manualCommand} = store.prepareManualEnterpriseLogin({label:'Manual',proxyUrl:'http://user:password@example.test:8080'})
  assert.match(manualCommand,/^env -i /); assert.match(manualCommand,/HOME='/); assert.match(manualCommand,/XDG_CONFIG_HOME=/); assert.doesNotMatch(manualCommand,/password|user:/)
  const staging = store.resolvePendingAccountHome(`manual-${accountId}`); assert.ok(manualCommand.includes(staging)); assert.throws(() => store.syncManagedAccountAuthFromDisk(accountId))
  token(staging,true,undefined,'paid'); writeFileSync(cli(staging,'settings.json'),JSON.stringify({gcp:{project:'from-settings',location:'eu'},prefs:{key:1}}))
  const saved = store.syncManagedAccountAuthFromDisk(accountId)
  assert.equal(saved.email,email); assert.equal(saved.userTier,'paid'); assert.equal(saved.tierDisplayName,'Enterprise'); assert.equal(saved.gcpProjectId,'from-settings'); assert.equal(saved.authMethod,'oauth-business')
  const home = store.resolveManagedAccountHome(accountId); assert.equal(read(cli(home,'settings.json')).prefs.key,1)
  token(home,true); assert.equal(readAccountAuthFromHome(home).authStatus,'not_logged_in','settings alone are not proof of enterprise entitlement')
})

test('default manual preparation reuses only its own unfinished account and staging HOME', {skip: process.platform === 'win32'}, t => {
  const {store,opts} = setup(t)
  const explicit = store.addAccount({label:'Google 企业账号'})
  store.prepareManualEnterpriseLogin({accountId:explicit.id})
  const variants = [{label:'Team'}, {proxyUrl:'http://proxy.test'}, {gcpProjectId:'project-one'}, {gcpLocation:'eu'}]
  for (const hints of variants) store.prepareManualEnterpriseLogin(hints)
  const original = store.prepareManualEnterpriseLogin({}), manifest = readFileSync(opts.filePath)
  assert.notEqual(original.accountId,explicit.id)
  assert.equal(store.listManaged().length,variants.length+2)
  assert.deepEqual(store.prepareManualEnterpriseLogin({}), original)
  assert.deepEqual(new AccountStore(opts).prepareManualEnterpriseLogin({}), original)
  assert.deepEqual(readFileSync(opts.filePath),manifest)
  assert.notEqual(store.prepareManualEnterpriseLogin({proxyUrl:'http://other.test'}).accountId,original.accountId)
  assert.equal(store.prepareManualEnterpriseLogin({accountId:explicit.id}).accountId,explicit.id)
  // Losing the staging slot or finishing the login must stop reuse, even for the default label.
  store.cleanupPendingAccountHome('manual-'+original.accountId)
  const next = store.prepareManualEnterpriseLogin({}); assert.notEqual(next.accountId,original.accountId)
  token(store.resolvePendingAccountHome('manual-'+next.accountId),true,'project-two')
  store.syncManagedAccountAuthFromDisk(next.accountId)
  store.prepareManualEnterpriseLogin({accountId:next.accountId})
  assert.notEqual(store.prepareManualEnterpriseLogin({}).accountId,next.accountId)
})

test('isolated manual login forwards only terminal proxies unless the account has its own', {skip: process.platform === 'win32'}, t => {
  const {store} = setup(t)
  const keys = ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy']
  const inherited = Object.fromEntries(keys.map(k => [k, `fixture ${k} *`]))
  const dedicated = 'http://proxy.example.test:8080'
  for (const proxyUrl of [undefined,dedicated]) {
    const {accountId,manualCommand:cmd} = store.prepareManualEnterpriseLogin({label:'Proxy',proxyUrl,bin:'env'})
    assert.match(cmd,/^env -i /); assert.doesNotMatch(cmd,/GOOGLE_|GEMINI_API_KEY|CLOUDSDK_|AGY_MANUAL_PROXY/)
    for (const k of keys) assert.equal(cmd.includes('${'+k+':+'+k+'="$'+k+'"}'),!proxyUrl)
    // Exercise the generated POSIX command with env as the harmless stand-in for agy.
    const run = (env: NodeJS.ProcessEnv) => execFileSync('sh',['-c',cmd],{encoding:'utf8',env:{PATH:process.env.PATH,GOOGLE_APPLICATION_CREDENTIALS:'fake-secret',...env}}).trim().split('\n')
    const actual = run(inherited)
    for (const k of keys) {
      const value = !proxyUrl ? inherited[k] : k === 'NO_PROXY' ? 'localhost,127.0.0.1,::1' : k === k.toUpperCase() ? dedicated : undefined
      assert.equal(actual.find(v=>v.startsWith(k+'=')),value === undefined ? undefined : k+'='+value)
    }
    assert.ok(!actual.some(v=>v.includes('fake-secret')))
    assert.ok(actual.includes('HOME='+store.resolvePendingAccountHome('manual-'+accountId)))
    for (const v of ['AGY_ACP_FORCE_FILE_STORAGE=1','AGY_CLI_DISABLE_AUTO_UPDATE=1','BROWSER=none']) assert.ok(actual.includes(v))
    if (!proxyUrl) assert.ok(!run({HTTPS_PROXY:''}).some(v => /^(?:https?|all|no)_proxy=/i.test(v)))
  }
})

for (const preferred of ['other',null] as const) test(`manual takeover and staged re-login preserve routing (${preferred}), history and nested settings`, t => {
  const {store,opts} = setup(t)
  const a = store.addAccount({label:'Other'}), b = store.addAccount({label:'Work'}), dst = store.resolveManagedAccountHome(b.id)
  store.setPreferredAccount(preferred,new Set([a.id,b.id])); const host = { id: 'default', label: 'Host fixture' } as const
  const history = cli(dst,'brain','session'); mkdirSync(history,{recursive:true}); writeFileSync(join(history,'steps'),'native history')
  const settings = cli(dst,'settings.json'), nested = {editor:{theme:'old',languages:['zh']}}
  writeFileSync(settings,JSON.stringify({auth:{custom:nested},gcp:{custom:nested},ui:nested}))
  const legacy = join(dst,'.gemini','antigravity-acp','antigravity-oauth-token')
  mkdirSync(join(dst,'.gemini','antigravity-acp'),{recursive:true}); writeFileSync(legacy,'old credential')
  for (const manual of process.platform === 'win32' ? [false] : [false,true]) {
    if (manual) store.prepareManualEnterpriseLogin({accountId:b.id})
    const staging = manual ? store.resolvePendingAccountHome('manual-'+b.id) : store.preparePendingAccountHome('refresh')
    token(staging,true,'new-project','entitled'); writeFileSync(cli(staging,'settings.json'),JSON.stringify({auth:{custom:'erase'},gcp:{custom:'erase'},ui:'erase'}))
    const apply = () => manual ? store.syncManagedAccountAuthFromDisk(b.id) : store.commitPendingAccount({pendingId:'refresh',targetAccountId:b.id,authMethod:'oauth-business'})
    if (!manual) {
      // Force metadata publication to fail *after* leaf installation, exercising reverse rollback.
      const meta = readFileSync(opts.filePath); rmSync(opts.filePath); mkdirSync(opts.filePath)
      assert.throws(apply); assert.equal(readFileSync(legacy,'utf8'),'old credential'); assert.equal(existsSync(cli(dst,'antigravity-oauth-token')),false)
      assert.deepEqual(read(settings),{auth:{custom:nested},gcp:{custom:nested},ui:nested})
      rmSync(opts.filePath,{recursive:true}); writeFileSync(opts.filePath,meta)
    }
    assert.equal(apply().id,b.id); const saved = read(settings)
    assert.deepEqual(saved.gcp,{custom:nested,project:'new-project',location:'us'}); assert.deepEqual(saved.auth,{custom:nested,type:'oauth-business'}); assert.deepEqual(saved.ui,nested)
    assert.equal(readFileSync(join(history,'steps'),'utf8'),'native history'); assert.ok(!existsSync(legacy))
    assert.equal(store.getPreferredAccountId(),preferred)
    assert.deepEqual(store.buildEffectiveProfiles([host]).find(a => a.id === host.id), { ...host, source: 'host' })
  }
})

test('credential discovery tries valid matching later store, without rewriting or relabeling native tokens', t => {
  const {store} = setup(t); const staging = store.preparePendingAccountHome('two')
  const oldStore = join(staging,'.gemini','antigravity-acp'); mkdirSync(oldStore,{recursive:true}); token(staging,true,'legacy-project')
  renameSync(cli(staging,'antigravity-oauth-token'),join(oldStore,'antigravity-oauth-token')); token(staging,false)
  assert.equal(readAccountAuthFromHome(staging,'oauth-business').gcpProjectId,'legacy-project')
  token(staging,true); assert.equal(readAccountAuthFromHome(staging).gcpProjectId,'legacy-project')
})

test('business quota is unavailable by declared method or disk token; no direct request, no cooldown', async t => {
  const {store} = setup(t), a = store.addAccount({label:'quota'})
  const profile = store.toAccountProfile(a); token(profile.homeDir!,true,'example-project')
  const pool = new MultiAccountPool({accounts:[profile]}); t.after(() => pool.dispose())
  assert.equal(pool.getHealthSnapshots()[0]!.quotaRefreshUnavailable,BUSINESS_QUOTA_UNAVAILABLE)
  assert.equal(pool.getHealthSnapshots()[0]!.lastError,null)
  let sent = false
  for (const method of [undefined,'oauth-business'] as const) {
    await assert.rejects(readDirectAccountQuota(buildAccountEnv(profile),new AbortController().signal,{accountHome:profile.homeDir,authMethod:method,fetcher:async () => { sent = true; throw new Error('unexpected') }}),/企业号不适用个人配额直查/)
  }
  assert.equal(sent,false)
})
