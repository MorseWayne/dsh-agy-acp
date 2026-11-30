import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AcpClient } from '../src/acp/client.ts'
import type { SessionNewResult } from '../src/acp/protocol.ts'
import { sanitizeDiagnosticText } from '../src/common/sanitize.ts'
import { resolveConfig } from '../src/common/config.ts'
import { AccountStore } from '../src/runtime/account-store.ts'
import { MultiAccountPool } from '../src/runtime/account-pool.ts'
import { AcpSessionPool } from '../src/runtime/session-pool.ts'
import { fakeHost } from './fixtures/session-policy.ts'

const peer = String.raw`
import {createInterface} from 'node:readline'; import {appendFileSync,existsSync} from 'node:fs'; import {join} from 'node:path';
const h = process.env.HOME;
for await (const line of createInterface({input:process.stdin})) {
  const {id, method, params} = JSON.parse(line); appendFileSync(join(h,'wire'),JSON.stringify([method,params])+ '\n');
  let result = {}, error;
  if(method==='initialize') result={protocolVersion:1};
  if(method==='authenticate' && existsSync(join(h,'deny'))) {
    const raw='raw-auth-error https://antigravity.google/oauth-callback?code=private-code&state=private-state&code_challenge=private-pkce';
    console.log('stdout-'+raw); console.error('stderr-'+raw); error={code:-32601,message:'rpc-'+raw,data:{secret:raw}};
  }
  if(method==='session/new') result={sessionId:'fixture-session',_meta:{antigravity:{tier:{name:'private-personal-tier'}}},models:{currentModelId:'fresh',availableModels:existsSync(join(h,'empty'))?[]:[{modelId:'fresh',name:'Fresh'}]}};
  console.log(JSON.stringify({jsonrpc:'2.0',id,...(error?{error}:{result})}));
}`

test('only business clients explicitly authenticate; verification is pinned and stale generations cannot publish', async t => {
  const root = mkdtempSync(join(tmpdir(),'agy-auth-probe-'))
  const script = join(root,'peer.mjs'); writeFileSync(script,peer)
  const store = new AccountStore({filePath:join(root,'accounts.json'),accountsRootDir:join(root,'accounts')})
  const personal = store.toAccountProfile(store.addAccount({label:'personal'})), business = store.toAccountProfile(store.addAccount({label:'business'}))
  business.authMethod = 'oauth-business'; personal.authMethod = 'oauth-personal'
  const accounts = new MultiAccountPool({accounts:[personal,business], preferredAccountId:personal.id})
  const commits: string[] = [], diagnostics:string[] = []
  const pool = new AcpSessionPool({...fakeHost, readPolicy:key => ({...fakeHost.readPolicy(key), workspaceRoot:root}), accountProvider:accounts, getConfig:() => resolveConfig({workspaceRoot:root,geoFenceMode:'off'}),resolveBin:() => process.execPath,
    log:line => diagnostics.push(line), prepareArgv:async () => [process.execPath,script], onAccountVerification:(id,status) => commits.push(`${id}:${status}`)})
  t.after(() => { pool.dispose(); rmSync(root,{recursive:true,force:true}) })
  const wire = (home:string): Array<[string,Record<string,unknown>]> => readFileSync(join(home,'wire'),'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(await pool.verifyAccountAuthAndRefreshCatalog(personal.id),'verified'); assert.ok(!wire(personal.homeDir!).some(([method]) => method === 'authenticate'))
  assert.equal(pool.getStatus().tierName,'private-personal-tier'); assert.deepEqual(pool.getStatus().models.map(m => m.value),['fresh'])
  pool.switchActiveAccount(business.id)
  assert.equal(pool.getStatus().tierName,null); assert.deepEqual(pool.getStatus().models,[])
  writeFileSync(join(business.homeDir!,'deny'),'1'); assert.equal(await pool.verifyAccountAuthAndRefreshCatalog(business.id),'local_only')
  assert.deepEqual(wire(business.homeDir!).slice(-2).map(([m]) => m),['initialize','authenticate'],'no session/new fallback on auth failure')
  assert.deepEqual(wire(business.homeDir!)[1]![1],{methodId:'oauth-business'})
  assert.equal(pool.getStatus().tierName,null); assert.deepEqual(pool.getStatus().models,[])
  const stream = (s:unknown) => diagnostics.push(JSON.stringify(s)); pool.on('status',stream)
  await assert.rejects(pool.getOrCreateSession('enterprise-check',root),/企业 ACP 身份核验未通过/)
  pool.off('status',stream)
  assert.doesNotMatch(JSON.stringify([diagnostics,pool.getStatus()]), /raw-auth-error|private-(?:code|state|pkce)|oauth-callback/)
  assert.doesNotMatch(sanitizeDiagnosticText('https://accounts.google.com/o/oauth2/auth?code=private-code https://antigravity.google/oauth-callback?state=private-state code_challenge=private-pkce code=private-code state=private-state'), /private|accounts.google|oauth-callback/)
  rmSync(join(business.homeDir!,'deny')); writeFileSync(join(business.homeDir!,'empty'),'1')
  assert.equal(await pool.verifyAccountAuthAndRefreshCatalog(business.id),'local_only','old personal catalog cannot prove business license')
  rmSync(join(business.homeDir!,'empty')); pool.switchActiveAccount(business.id)
  // Deliberately resolve an old native call even after its process was evicted.
  const started = Promise.withResolvers<void>(), stale = Promise.withResolvers<SessionNewResult>()
  const original = AcpClient.prototype.sessionNew
  let held = false
  t.mock.method(AcpClient.prototype,'sessionNew',function(this:AcpClient, ...args:Parameters<typeof original>) {
    if (!held) { held = true; started.resolve(); return stale.promise }
    return original.apply(this,args)
  })
  commits.length = 0
  const old = pool.verifyAccountAuthAndRefreshCatalog(business.id); await started.promise
  assert.equal(await pool.verifyAccountAuthAndRefreshCatalog(business.id),'verified')
  stale.resolve({sessionId:'old',models:{currentModelId:'stale',availableModels:[{modelId:'stale',name:'Stale'}]}})
  assert.equal(await old,'local_only'); assert.deepEqual(commits,['business:verified'])
  assert.deepEqual(pool.getStatus().models.map(m => m.value),['fresh'])
})
