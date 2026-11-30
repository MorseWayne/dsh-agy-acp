import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnEnterprisePty } from '../src/runtime/enterprise-pty-login.ts'
import { EnterpriseScreen } from '../src/runtime/enterprise-screen.ts'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { validateGcpProjectId, validateGcpLocation, validateLoginCodeInput } from '../src/common/account-validation.ts'
import { AccountLoginManager } from '../src/runtime/account-login.ts'

const destination = new URL('https://accounts.google.com/o/oauth2/v2/auth')
destination.search = new URLSearchParams({client_id:'fixture',redirect_uri:'https://antigravity.google/oauth-callback',code_challenge_method:'S256',code_challenge:'fixture-challenge',response_type:'code',scope:'https://www.googleapis.com/auth/cloud-platform',state:'private-fixture-state'}).toString()
const url = destination.href
const frame = () => new Promise<void>(resolve => setImmediate(resolve))
const menu = "Select available subscription:\n❯ Engineering\n  Research\n  Can't find your subscription? Enter a Google Cloud project\n"

test('validates native project, location and authorization code input without forwarding callback parameters', () => {
  for (const v of ['a12345','hello-project','a'.repeat(30)]) assert.ok(validateGcpProjectId(v).ok)
  for (const v of ['short','12abcd','abc-DEf','abcde-','a'.repeat(31),'foo-bar\r']) assert.ok(!validateGcpProjectId(v).ok)
  for (const v of ['global','us','eu']) assert.ok(validateGcpLocation(v).ok)
  for (const v of ['EU','us-central1','global\n']) assert.ok(!validateGcpLocation(v).ok)
  assert.deepEqual(validateLoginCodeInput('https://antigravity.google/oauth-callback?code=4%2Fabc_5&state=private'),{ok:true,value:'4/abc_5'})
  assert.deepEqual(validateLoginCodeInput('\r\n 4/abc_5 \r\n'),{ok:true,value:'4/abc_5'})
  assert.deepEqual(validateLoginCodeInput('\n https://antigravity.google/oauth-callback?code=4%2Fabc_5\r'),{ok:true,value:'4/abc_5'})
  for (const v of ['x\ry','x\ny','https://antigravity.google/oauth-\ncallback?code=x','x\x1b[A','x'.repeat(4097),'https://evil.test/oauth-callback?code=a','https://antigravity.google/a?code=a','https://antigravity.google/oauth-callback?code=x%0ay','https://antigravity.google/oauth-callback?code=a&code=b','https://antigravity.google/oauth-callback?code=a%26b']) assert.ok(!validateLoginCodeInput(v).ok)
})

test('VT surface positions, erases, scrolls and retains only visible highlights', () => {
  const s = new EnterpriseScreen()
  s.feed('abcde\x1b[2DXY\x1b[2B\x1b[1Ghi\b!\tq\x1b[Cz')
  assert.deepEqual(s.rows(),['abcXY','h!      q z'])
  s.feed('\x1b[1;3f\x1b[1K\x1b[3;3H\x1b[0K'); assert.deepEqual(s.rows(),['XY','h!'])
  s.feed('\x1b[1;2H\x1b[2K\x1b[7mnew\x1b[27m\x1b[3;1H\x1b[K'); assert.deepEqual(s.rows(),['❯ new'])
  s.feed('\x1b[1;2Habc\x1b[H\x1b[0J\x1b[40;1Hbottom\r\nnext'); assert.deepEqual(s.rows(),['bottom','next'])
  s.feed('\x1b[39;4H\x1b[J'); assert.deepEqual(s.rows(),['bot'])
  s.feed('\x1b[2J\x1b[?1049hA\x1b['); assert.ok(s.incomplete)
  s.feed('2GB'); assert.deepEqual(s.rows(),['AB']); s.feed('\x1b[?1049l'); assert.deepEqual(s.rows(),[])
})

function fixture(t: TestContext, isEnterpriseReady = () => false, codeSubmitDelayMs: number | null = 0) {
  const home = mkdtempSync(join(tmpdir(),'agy-wizard-'))
  const proc = Object.assign(new EventEmitter(), {stdin:new PassThrough(), stdout:new PassThrough(), kill:() => { queueMicrotask(() => proc.emit('close',1,'SIGTERM')); return true }})
  const writes: string[] = [], states: string[] = []
  let cleanup = 0, committed = 0
  proc.stdin.on('data', b => writes.push(String(b)))
  const manager = new AccountLoginManager({spawnEnterprisePtyFn: () => proc as unknown as ChildProcess, startTimeoutMs:18000, codeSubmitDelayMs:codeSubmitDelayMs ?? undefined})
  manager.on('change', () => { const s = manager.getActiveSnapshot(); if (s) states.push(s.state) })
  const start = () => manager.startLogin({authMethod:'oauth-business',accountId:'tmp',accountLabel:'Business',bin:'fake',cwd:home,env:{HOME:home, SSH_CONNECTION:'fixture'}, isEnterpriseReady, onBeforeSuccess:({outputLog,gcpProjectId,gcpLocation}) => { assert.equal(outputLog,''); assert.equal(gcpProjectId,'fixture-project'); assert.equal(gcpLocation,'eu'); committed++; return {accountId:'enterprise',accountLabel:'Work'} }, onCleanup:() => {cleanup++}})
  async function feed(text: string) { proc.stdout.write(text); await frame() }
  // Older fixtures describe complete pages rather than native VT deltas.
  const show = (page: string) => feed('\x1b[H\x1b[2J' + page.replace(/(?<!\r)\n/g,'\r\n'))
  async function oauth(osc = false) {
    const p = start()
    await show('\x1b[7mUse a personal account\x1b[0m\n  Use a Google Cloud project\n')
    assert.deepEqual(writes.splice(0),['\x1b[B'])
    await show('Use a personal account\n> Use a Google Cloud project\n'); assert.deepEqual(writes.splice(0),['\r'])
    await show('> Continue with Google Cloud\n  Continue with Advanced SSO\n')
    assert.deepEqual(writes.splice(0),['\r'])
    if (osc) { await show(`\x1b]8;;${url}\x1b\\Open Google\x1b]8;;\x1b\\`) }
    else { await show(url.slice(0,82)+'\r\n'); assert.equal(manager.getActiveSnapshot()?.state,'starting'); await feed(url.slice(82)+'\r\nPaste the authorization code below:') }
    const state = await p; assert.equal(state.authUrl,url); assert.equal(state.state,'awaiting_code'); assert.equal(manager.getPrivateSnapshot(state.loginId)?.authUrl,url)
    assert.equal(manager.getPrivateSnapshot(''),null); assert.equal(manager.getPublicSnapshot()?.authUrl,undefined)
    assert.ok(!JSON.stringify(manager.getPublicSnapshot()).includes(state.loginId)); return state
  }
  t.after(() => { manager.dispose(); rmSync(home,{recursive:true,force:true}) })
  return { proc, writes, states, manager, start, feed, show, oauth, counts:() => [cleanup,committed] }
}

for (const manual of [true,false]) test(`enterprise wizard: ${manual ? 'manual project/region' : 'subscription selection'} and explicit self-assignment`, async t => {
  const {proc, writes, states, manager, show, feed, oauth, counts} = fixture(t)
  const {loginId} = await oauth(!manual)
  const posted = manager.submitCode(loginId,'https://antigravity.google/oauth-callback?code=fixture-code-secret')
  assert.deepEqual(writes.splice(0),['fixture-code-secret','\r']); assert.equal(proc.stdin.writableEnded,false)
  await show('Select available subscription:\nSubscriptions – use through subscription\n> Pay As You Go – billed per use\n')
  assert.equal(manager.getPrivateSnapshot(loginId)?.subscriptions,undefined)
  assert.deepEqual(writes.splice(0),['\x1b[A']) // Enter is unsafe until the cursor move is acknowledged
  await show('> Subscriptions – use through subscription\n  Pay As You Go – billed per use\n')
  assert.deepEqual(writes.splice(0),['\r'])
  await show(menu)
  const list = await posted
  assert.equal(list.state,'awaiting_subscription'); assert.equal(list.subscriptions?.length,2); assert.equal(list.canEnterProjectManually,true)
  assert.equal(manager.getPublicSnapshot()?.subscriptions,undefined)
  await assert.rejects(manager.submitStep(loginId,{action:'select_subscription',subscriptionId:'sub-1',stepVersion:list.stepVersion!-1}))
  await assert.rejects(manager.submitStep(loginId,{action:'select_subscription',subscriptionId:'sub-7',stepVersion:list.stepVersion}))
  const choosing = manager.submitStep(loginId,{action:manual ? 'manual_project' : 'select_subscription', subscriptionId:'sub-1',stepVersion:list.stepVersion})
  assert.deepEqual(writes.splice(0),[manual ? '\x1b[B\x1b[B' : '\x1b[B'])
  await show(menu.replace('❯ Engineering','  Engineering').replace(manual ? '  Can' : '  Research',manual ? '❯ Can' : '❯ Research')); assert.deepEqual(writes.splice(0),['\r'])
  let confirmation = choosing
  if (manual) {
    await show('Enter Google Cloud project ID:'); const project = await choosing
    assert.equal(project.state,'awaiting_project')
    await feed('\r\n ⣯  Signing in...'); assert.deepEqual(manager.getActiveSnapshot(),project)
    confirmation = manager.submitStep(loginId,{action:'manual_project',gcpProjectId:'fixture-project',gcpLocation:'eu',stepVersion:project.stepVersion})
    assert.deepEqual(writes.splice(0),['fixture-project\r'])
    await show('Choose region:\n> global\n  us\n  eu\n'); assert.deepEqual(writes.splice(0),['\x1b[B\x1b[B'])
    await show('Choose region:\n global\n us\n> eu\n'); assert.deepEqual(writes.splice(0),['\r'])
  }
  await show('Self-assign a license to your account? [y/N]')
  const prompt = await confirmation; assert.equal(prompt.state,'awaiting_self_assign'); assert.ok(prompt.selfAssignPrompt); assert.deepEqual(writes,[])
  await feed('\r\n ⣿ \x1b[?25h'); assert.deepEqual(manager.getActiveSnapshot(),prompt); assert.deepEqual(writes,[])
  await assert.rejects(manager.submitStep(loginId,{action:'confirm_self_assign',stepVersion:prompt.stepVersion}))
  const finish = manager.submitStep(loginId,{action:'confirm_self_assign',confirm:manual,stepVersion:prompt.stepVersion})
  if (manual) {
    assert.deepEqual(writes.splice(0),['y\r']); await show('Type / to see available commands'); assert.deepEqual(writes,['\x03'])
    assert.deepEqual(counts(),[0,0]); proc.emit('close',0); assert.equal((await finish).state,'succeeded'); assert.ok(states.includes('verifying')); assert.deepEqual(counts(),[0,1])
  } else { assert.equal((await finish).state,'cancelled'); await frame(); assert.deepEqual(counts(),[1,0]); assert.deepEqual(writes,[]) }
  assert.equal(manager.getPublicSnapshot(),null); assert.doesNotMatch(JSON.stringify(manager.getPrivateSnapshot(loginId)),/fixture-code-secret|private-fixture-state/)
})

test('agy 1.5.20: replay numbered menus, cursor-only acknowledgements, OSC 8 links and exchange spinner', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const {manager, start, feed, writes, proc, counts} = fixture(t, () => false, null)
  const take = () => writes.splice(0)
  const started = start()
  // Feed native positioning bytes verbatim; in particular there is no menu text in the Down reply.
  await feed('\x1b[?1049h\x1b[?25l\x1b[H\x1b[2J Welcome to the Antigravity CLI. You are currently not signed in.\r\n\r\n ⣾  Signing in...\x1b]0;agy\x07\x1b]0;agy\x07\r Select login method:\r\n > 1. Google OAuth\n\x1b[4G2. Use a Google Cloud project\n\n\x1b[4G↑/↓ Navigate · enter Select')
  assert.deepEqual(take(),['\x1b[B'])
  await feed('\r\x1b[3A   \r\n > ')
  assert.deepEqual(take(),['\r'])
  await feed('\x1b[2A\tGoogle Cloud sign-in method:\r\n > 1. Continue with Google Cloud\r\n   2. Use advanced SSO config\x1b[K\n\n\x1b[C · esc Back')
  assert.deepEqual(take(),['\r'])

  // Screen 3: synthesize only the private OAuth data; each displayed fragment has a full link target.
  const auth = url.replace('/v2/auth','/auth'), width = Math.ceil(auth.length / 4)
  const parts = Array.from({length:4}, (_,i) => auth.slice(i*width,(i+1)*width))
  await feed('\r\x1b[4A\x1b[J\x1b]8;id=1;' + auth + '\x1b')
  assert.equal(manager.getActiveSnapshot()?.state,'starting') // split ST, no truncated URL
  const open = '\x1b]8;id=1;' + auth + '\x1b\\', close = '\x1b]8;;\x1b\\'
  await feed('\\' + parts.map((part,i) => (i ? open : '') + part + close).join('\r\n') + '\r\nAfter authenticating, copy the code displayed in the browser and paste it below:\r\nauthorization code...')
  const {loginId, authUrl} = await started; assert.equal(authUrl,auth)
  const posted = manager.submitCode(loginId, '\r\nfixture-code-secret\r\n')
  assert.deepEqual(take(),['fixture-code-secret']); t.mock.timers.tick(59); assert.deepEqual(take(),[])
  t.mock.timers.tick(1); assert.deepEqual(take(),['\r'])
  await feed('\r ⣯  Signing in...\r ⣟ \r ⡿ ')
  assert.equal(manager.getActiveSnapshot()?.state,'exchanging'); assert.deepEqual(take(),[])
  await feed('\r\x1b[5A\x1b[JSelect billing model:\r\n   Subscriptions – use a subscription\r\n > Pay As You Go – billed per use')
  assert.deepEqual(take(),['\x1b[A']); assert.equal(manager.getActiveSnapshot()?.subscriptions,undefined)
  await feed('\r   \x1b[A\r > '); assert.deepEqual(take(),['\r'])
  await feed("\r\x1b[A\x1b[JSelect subscription:\r\n > 1. Engineering\r\n   2. Research\r\n      Project ID: fixture-project\r\n      Location: eu\r\n   3. Can't find your subscription? Enter a Google Cloud project\r\n   ↑/↓ Navigate · enter Select\r\n")
  const list = await posted
  assert.equal(list.state,'awaiting_subscription'); assert.deepEqual(list.subscriptions?.map(s=>s.label),['Engineering','Research'])
  await feed('\r ⣯  Signing in...'); await feed('\r ⣟ \x1b[?25l')
  assert.deepEqual(manager.getPrivateSnapshot(loginId),list); assert.deepEqual(take(),[])
  const finish = manager.submitStep(loginId,{action:'select_subscription',subscriptionId:'sub-1',stepVersion:list.stepVersion})
  assert.deepEqual(take(),['\x1b[B'])
  await feed('\r\x1b[6A   \r\n > '); assert.deepEqual(take(),['\r'])
  await feed('\r\x1b[2A\x1b[JType / to see available commands'); assert.deepEqual(take(),['\x03'])
  proc.emit('close',0); assert.equal((await finish).state,'succeeded'); assert.deepEqual(counts(),[0,1])
})

test('a cursorless repaint revokes both old version and subscription options before HTTP can submit', async t => {
  const {manager,proc,oauth,show,writes} = fixture(t); const {loginId} = await oauth()
  const sent = manager.submitCode(loginId,'fixture-secret'); await show(menu); const old = await sent
  writes.length = 0
  proc.stdout.write('\x1b[2JSelect available subscription:\nUnfocused row\n')
  await assert.rejects(manager.submitStep(loginId,{stepVersion:old.stepVersion,action:'select_subscription',subscriptionId:'sub-0'}))
  await frame(); const current = manager.getPrivateSnapshot(loginId)!
  assert.equal(current.subscriptions,undefined); assert.notEqual(current.stepVersion,old.stepVersion); assert.deepEqual(writes,[])
  manager.cancelLogin(loginId)
})

test('a changed list invalidates old choices; billing supersedes even actionable subscription rows', async t => {
  const {manager, oauth, show, feed, writes} = fixture(t); const {loginId} = await oauth()
  const posted = manager.submitCode(loginId,'fixture-code'); await show(menu); const original = await posted
  writes.length = 0
  await feed('\x1b[3;1H  Sales\x1b[K'); const changed = manager.getActiveSnapshot()!
  assert.notEqual(changed.stepVersion,original.stepVersion); assert.equal(changed.subscriptions?.[1]?.label,'Sales')
  await assert.rejects(manager.submitStep(loginId,{action:'select_subscription',subscriptionId:'sub-1',stepVersion:original.stepVersion}))
  await feed('\x1b[6;1HSelect billing model:\r\n> Pay As You Go – ...')
  assert.equal(manager.getActiveSnapshot()?.subscriptions,undefined); assert.deepEqual(writes,[])
  manager.cancelLogin(loginId)
})

for (const [output, expected] of [['invalid_grant',/授权码无效或已过期/],['invalid code',/授权码无效或已过期/],['code expired',/授权码无效或已过期/],['dial tcp: connection refused',/网络与代理/]] as const) test(`sanitized enterprise failure: ${output}`, async t => {
  const {manager, oauth, show} = fixture(t); const {loginId} = await oauth()
  const sent = manager.submitCode(loginId,'private-code'); await show(`Error: ${output} https://antigravity.google/oauth-callback?code=private-code`)
  const failed = await sent; assert.equal(failed.state,'failed'); assert.match(failed.message,expected); assert.match(failed.message,/SSH/)
  assert.doesNotMatch(JSON.stringify(failed),/private-code|oauth-callback|private-fixture-state/)
})

for (const action of ['cancel','close','billing'] as const) test(`pending authorization Return never escapes into a new screen after ${action}`, async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const {manager,proc,oauth,show,writes} = fixture(t,() => false,null); const {loginId} = await oauth()
  const sent = manager.submitCode(loginId,'private-code')
  if (action === 'cancel') manager.cancelLogin(loginId)
  else if (action === 'close') proc.emit('close',1,null)
  else await show('Select billing model:\n> Pay As You Go\n  Subscriptions')
  t.mock.timers.tick(60); assert.deepEqual(writes,['private-code']); assert.equal((await sent).state,action === 'cancel' ? 'cancelled' : 'failed')
})

for (const which of ['early success','nonzero','buffered error'] as const) test(`no commit for ${which} even if a local gcp token is ready`, async t => {
  const {manager,proc,oauth,show,writes,counts} = fixture(t,() => true); const {loginId} = await oauth()
  const submitted = manager.submitCode(loginId,'fixture-secret')
  if (which !== 'early success') {await show('Type / to see available commands'); assert.ok(writes.includes('\x03'))}
  if (which === 'buffered error') proc.stdout.write('\r\nFatal: fixture-error')
  proc.emit('close',which === 'nonzero' ? 1 : 0,null)
  assert.equal((await submitted).state,'failed'); assert.deepEqual(counts(),[1,0])
})

test('native Python relay creates a wide controlling PTY and reaps a TERM-resistant CLI on cancellation', {skip:process.platform==='win32'}, async t => {
  const home = mkdtempSync(join(tmpdir(),'agy-relay-')), bin = join(home,'fixture-cli')
  writeFileSync(bin,`#!/usr/bin/env python3\nimport os,signal\nsignal.signal(signal.SIGHUP,signal.SIG_IGN)\nsignal.signal(signal.SIGTERM,signal.SIG_IGN)\nprint(os.getpid(),os.getpgrp(),os.get_terminal_size(0).columns,flush=True)\nwhile True: signal.pause()\n`,{mode:0o700})
  const child = spawnEnterprisePty(bin,{cwd:home,env:{PATH:process.env.PATH,HOME:home}})
  const closed = once(child,'close')
  t.after(async () => { child.stdin?.end(); await closed; rmSync(home,{recursive:true,force:true}) })
  const [ready] = await once(child.stdout!,'data')
  const [pid,group,columns] = String(ready).trim().split(/\s+/).map(Number)
  assert.equal(columns,240); assert.equal(pid,group)
  child.kill('SIGTERM'); await closed
  assert.throws(() => process.kill(pid!,0),{code:'ESRCH'})
})

test('unknown screens time out without keys and errors never expose terminal output', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date'],now:42})
  const {start,show,writes,counts} = fixture(t)
  const failed = assert.rejects(start(), err => err instanceof Error && /隔离终端/.test(err.message) && !/oauth-callback|secret/.test(err.message))
  await show('unknown https://antigravity.google/oauth-callback?code=secret')
  t.mock.timers.tick(18_001); await failed; await frame(); assert.deepEqual(writes,[]); assert.deepEqual(counts(),[1,0])
})
