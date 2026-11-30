import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { spawnEnterprisePty } from '../src/runtime/enterprise-pty-login.ts'
import { EnterpriseScreen, recognizePage } from '../src/runtime/enterprise-screen.ts'
import { validateGcpProjectId, validateGcpLocation, validateLoginCodeInput } from '../src/common/account-validation.ts'
import { AccountLoginManager } from '../src/runtime/account-login.ts'
import type { AccountLoginSessionSnapshot as Snapshot, LoginTerminalKey } from '../src/common/types.ts'

const dest = new URL('https://accounts.google.com/o/oauth2/v2/auth')
dest.search = new URLSearchParams({client_id:'884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com', redirect_uri:'https://antigravity.google/oauth-callback',code_challenge_method:'S256',code_challenge:'X'.repeat(43),response_type:'code',scope:'https://www.googleapis.com/auth/cloud-platform',state:'private-fixture-state'}).toString()
const url = dest.href
const osc = (text:string,target=url) => `\x1b]8;id=1;${target}\x1b\\${text}\x1b]8;;\x1b\\`
const frame = () => new Promise<void>(resolve=>setImmediate(resolve))
const boot = '\x1b[?1049h\x1b[?25l\x1b[>4;2m\x1b[>4m\x1b[>5u\x1b[?2026$p\x1b[?2027$p\x1b[?2004h\x1b[?5W\x1b[?u\x1b]7501;sample\x07\x1b]11;?\x07'
const banner = '▄▀▀▄\n▀▀▀▀▀▀\nWelcome to the Antigravity CLI. You are currently not signed in.\n'
const initial = 'Select login method:\n> 1. Google OAuth\n  2. Use a Google Cloud project\n↑/↓ Navigate · enter Select'
const method = 'Select Google Cloud sign-in method:\n> 1. Continue with Google Cloud\n  2. Use advanced SSO config\n↑/↓ Navigate · enter Select · esc Back'
const billing = 'Select billing model:\n  1. Subscriptions – Use Antigravity CLI through your Gemini subscription.\n> 2. Pay As You Go – Pay only for the tokens you use, billed through Gemini platform.'
const trust = 'Verify that these licenses were provided by your administrator and that you trust the project ID before proceeding.\nAccount activity and data may be logged by your organization.'
const selfAssign = 'Select subscription:\n\nLicenses are provided by your organization admin. Your Customer Data will be logged into the project that corresponds to the subscription you select below.\n\n> 1. Standard (Project: fixture-project, Location: eu)\nenter Select · esc Back'
const subscriptions = `Select available subscription:\n\n${trust}\n\n> 1. DevOps (Project: first-project, Location: us)\n  2. Gemini Enterprise Plus - EU (Project: fixture-project, Location: eu)\n  3. 工程 2 (Project: third-project, Location: global)\n  4. Can't find your subscription? Enter a Google Cloud project\n↑/↓ Navigate · enter Select · esc Back`
const projectPage = 'Provide Google Cloud project:\nYour Antigravity CLI use will be associated with provided project. Make sure you trust the project ID before proceeding. Account activity and data may be logged by your organization.\n\n❯ my-gcp-project'
const regions = 'Choose region:\n> global\n  us\n  eu\n\nFor a full list of available locations and deployment endpoints, please refer to the official documentation: https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/locations'
const authPrompt = 'After authenticating, copy the code displayed in the browser and paste it below:'
const authPage = (target=url,field='authorization code...') => ['Open the URL below in your browser:', '─'.repeat(238),...Array.from({length:Math.ceil(target.length/160)},(_,i)=>osc(target.slice(i*160,(i+1)*160),target)), '─'.repeat(238),'Copy and paste the URL or click on the link below:','─'.repeat(238),osc('→ Click here to authenticate',target),'─'.repeat(238),authPrompt,'❯ '+field,'shift+up/down Navigate'].join('\n')
const clear = (s:string) => '\x1b[H\x1b[2J'+s.replace(/(?<!\r)\n/g,'\r\n')
const chat = 'Type / to see available commands'
const chatHome = ['▄▀▀▄','Antigravity CLI','Project: fixture-project','│ '+chat+' │','Workspace: private-fixture'].join('\n')
const boundHome = '▄▀▀▄  Antigravity CLI v1.5.20\n▄▀▀  GCP Project: fixture-project\nWorkspace: fixture'
const focus = (page:string,n:number) => { const target = page === regions ? ['global','us','eu'][n-1] : n+'.'; return page.replace(/^> /gm,'  ').replace(`  ${target}`,`> ${target}`) }
const conflict = (p:Promise<unknown>) => assert.rejects(p, {status:409})

function fixture(t:TestContext, options:{delay?:number; verify?: () => Promise<void>; binding?:()=>{gcpProjectId?:string;gcpLocation?:string}|undefined} = {}) {
  const home = mkdtempSync(join(tmpdir(),'agy-closed-wizard-'))
  const writes:string[] = [], states:string[] = [], publicViews:string[] = []
  let cleanup=0, saves=0, notifications=0, stops=0, ready=false, watch = ()=>{}, closed=false
  const proc = Object.assign(new EventEmitter(), {stdin:new PassThrough(),stdout:new PassThrough(),kill:(sig:string) => { assert.equal(sig,'SIGTERM'); stops++; return true }})
  proc.stdin.on('data', b => {
    const bytes = String(b); writes.push(bytes)
    if (!options.delay && /^[A-Za-z0-9._~+/=-]+$/.test(bytes)) proc.stdout.write(clear(authPage(url,bytes)))
  })
  const manager = new AccountLoginManager({spawnEnterprisePtyFn: (_bin,{cwd,env}) => { assert.equal(cwd,home); assert.equal(env.TERM,'xterm-256color'); return proc as unknown as ChildProcess },codeSubmitDelayMs:options.delay ?? 0,startTimeoutMs:2000,exchangeTimeoutMs:3000,idleExpiryMs:4000,onLoginSuccess:()=>{notifications++}})
  manager.on('change',()=>{ const s=manager.getActiveSnapshot(); if(s) states.push(s.state); publicViews.push(JSON.stringify(manager.getPublicSnapshot())) })
  const start = () => manager.startLogin({authMethod:'oauth-business',accountId:'temp',accountLabel:'Work',bin:'isolated-fixture',cwd:home,env:{HOME:home,SSH_CONNECTION:'fixture',TERM:'dumb'},isEnterpriseReady:()=>ready,getEnterpriseBinding:options.binding,watchEnterpriseReady:f=>{watch=f;return ()=>{watch=()=>{}}},onBeforeSuccess:async({outputLog})=>{assert.equal(outputLog,''); saves++; await options.verify?.(); return {accountId:'added',accountLabel:'Enterprise'} },onCleanup:()=>{cleanup++}})
  const feed = async (text:string)=>{proc.stdout.write(text); await frame()}
  const show = (text:string)=>feed(clear(text))
  const key = (s:Snapshot,k:LoginTerminalKey)=>manager.submitStep(s.loginId,{action:'terminal_key',key:k,stepVersion:s.stepVersion})
  function end(code=0) { if (!closed) { closed=true; proc.emit('close',code,null) } }
  const input = ()=>writes.splice(0)
  const atMenu = async () => {
    const p=start(); await feed(boot+clear(banner+initial)); const s=await p
    assert.equal(s.state,'awaiting_terminal'); assert.deepEqual(s.terminal?.keys,['down']); assert.deepEqual(input(),[]); return s
  }
  async function browser() {
    const s=await atMenu(), moving=key(s,'down'); assert.deepEqual(input(),['\x1b[B'])
    await show(banner+focus(initial,2)); const moved=await moving; assert.ok(moved.stepVersion! > s.stepVersion!); assert.deepEqual(input(),[])
    const advancing=key(moved,'enter'); assert.deepEqual(input(),['\r']); await show(banner+method); const m=await advancing
    assert.deepEqual(m.terminal?.keys,['down','enter']); const pending=key(m,'enter'); assert.deepEqual(input(),['\r']); return {loginId:s.loginId,pending}
  }
  async function oauth() {
    const {pending} = await browser(); await show(authPage()); const s=await pending
    assert.equal(s.state,'awaiting_code'); assert.equal(s.authUrl,url); assert.equal(s.terminal,undefined); return s
  }
  function token() { ready=true; watch() }
  t.after(()=>{manager.dispose(); end(); rmSync(home,{recursive:true,force:true})})
  return {manager,proc,states,publicViews,input,start,atMenu,browser,oauth,show,feed,key,end,token,counts:()=>({cleanup,saves,notifications,stops})}
}

test('validates authorization codes, project IDs and regions without forwarding callback parameters',()=>{
  for (const v of ['a12345','hello-project','a'.repeat(30)]) assert.ok(validateGcpProjectId(v).ok)
  for (const v of ['short','12abcd','abc-DEf','abcde-','a'.repeat(31),'foo-bar\r']) assert.ok(!validateGcpProjectId(v).ok)
  for (const v of ['global','us','eu']) assert.ok(validateGcpLocation(v).ok)
  for (const v of ['EU','us-central1','global\n']) assert.ok(!validateGcpLocation(v).ok)
  assert.deepEqual(validateLoginCodeInput('\r\n https://antigravity.google/oauth-callback?code=4%2Fabc_5&state=private\r'),{ok:true,value:'4/abc_5'})
  for(const v of ['x\ry','x\ny','x\x1b[A','x'.repeat(4097),'https://evil.test/oauth-callback?code=a','https://antigravity.google/oauth-callback?code=x%0ay','https://antigravity.google/oauth-callback?code=a&code=b']) assert.ok(!validateLoginCodeInput(v).ok)
})
test('bounded VT tracks cursor, highlight, erase, alt screen and partial OSC links',()=>{
  const s=new EnterpriseScreen(); s.feed('abcde\x1b[2DXY\x1b[2B\x1b[1Ghi\b!\tq\x1b[Cz'); assert.deepEqual(s.rows(),['abcXY','h!      q z'])
  s.feed('\x1b[1;3f\x1b[1K\x1b[3;3H\x1b[0K'); assert.deepEqual(s.rows(),['XY','h!'])
  s.feed('\x1b[1;2H\x1b[2K\x1b[7mnew\x1b[27m\x1b[3;1H\x1b[K'); assert.deepEqual(s.rows(),['❯ new'])
  s.feed('\x1b[?1049h\x1b]8;;'+url+'\x1b'); assert.ok(s.incomplete); s.feed('\\Open Google\x1b]8;;\x1b\\'); assert.deepEqual(s.lines(),[{text:'Open Google',link:url}]); s.feed(clear('Open Google')); assert.equal(s.lines()[0]?.link,undefined)
})

test('one version authorizes exactly one whitelisted keystroke; only a changed focus acknowledges movement',async t=>{
  const f=fixture(t), first=await f.atMenu(), {loginId}=first
  for (const k of ['enter','up','\r','\x1b[B','down\n','help']) await conflict(f.manager.submitStep(loginId,{action:'terminal_key',key:k,stepVersion:first.stepVersion}))
  await conflict(f.manager.submitStep(loginId,{action:'manual_project',gcpProjectId:'a12345',gcpLocation:'us',stepVersion:first.stepVersion})); await conflict(f.manager.submitCode(loginId,'secret',first.stepVersion)); assert.deepEqual(f.input(),[])
  const moving=f.key(first,'down'); assert.deepEqual(f.input(),['\x1b[B']); await conflict(f.key(first,'down'))
  await f.feed('\x1b[?25l'); assert.equal(f.manager.getPrivateSnapshot(loginId)?.state,'exchanging'); assert.equal(f.manager.getPrivateSnapshot(loginId)?.terminal,undefined)
  // Native cursor-only redraw, no new menu text in the response.
  await f.feed('\x1b[5;1H  \x1b[6;1H> '); const moved=await moving; assert.ok(moved.stepVersion!>first.stepVersion!); assert.deepEqual(moved.terminal?.keys,['up','enter']); assert.deepEqual(f.input(),[])
  const methodPending=f.key(moved,'enter'); await f.show(focus(method,2)); const sso=await methodPending
  await conflict(f.key(sso,'enter')); assert.deepEqual(sso.terminal?.keys,['up']); assert.deepEqual(f.input(),['\r'])
  assert.doesNotMatch(f.publicViews.join(''),/login method|Google Cloud|terminal":|subscriptions|\bsecret\b/); assert.ok(!f.publicViews.join('').includes(loginId)); assert.equal(f.manager.getPrivateSnapshot(''),null)
})

test('only current visible OSC8 enterprise target and a recognized input field can issue a code capability',async t=>{
  const f=fixture(t), {loginId,pending}=await f.browser()
  const badUrl = (key:string,value:string) => {const u=new URL(url);u.searchParams.set(key,value);return u.href}
  for(const bad of [url+'\n'+authPrompt+'\n❯ authorization code...',osc('Open Google')+'\n'+authPrompt,authPage()+'\n'+chat,
    authPage('https://evil.invalid/?target=x'),authPage(badUrl('client_id','unknown.apps.googleusercontent.com')),authPage(badUrl('code_challenge_method','plain')),
    authPage(badUrl('redirect_uri','https://example.invalid/path')),authPage(badUrl('scope','https://www.googleapis.com/auth/aicode')),
    authPage(url+'&state=second'), authPage().replace(osc('→ Click here to authenticate'),osc('→ Click here to authenticate',badUrl('state','another-fixture-state')))]) {
    await f.show(bad); const s=f.manager.getPrivateSnapshot(loginId)!; assert.equal(s.authUrl,undefined); assert.equal(s.terminal,undefined); await conflict(f.manager.submitCode(loginId,'private-code',s.stepVersion)); assert.deepEqual(f.input(),[])
  }
  const page=clear(authPage()), split=page.indexOf('\x1b\\'); await f.feed(page.slice(0,split+1)); assert.equal(f.manager.getPrivateSnapshot(loginId)?.authUrl,undefined)
  await f.feed(page.slice(split+1)); const auth=await pending; assert.equal(auth.authUrl,url); assert.equal(auth.terminal,undefined)
  await conflict(f.manager.submitCode(loginId,'private-code')); await conflict(f.manager.submitCode(loginId,'private-code',auth.stepVersion!-1))
  f.proc.stdout.write('\r\nchat overlay'); await conflict(f.manager.submitCode(loginId,'private-code',auth.stepVersion)); await frame(); assert.equal(f.manager.getPrivateSnapshot(loginId)?.authUrl,undefined)
  await f.show(authPage()); assert.ok(f.manager.getPrivateSnapshot(loginId)!.stepVersion!>auth.stepVersion!); await conflict(f.manager.submitCode(loginId,'private-code',auth.stepVersion)); assert.deepEqual(f.input(),[])
  assert.doesNotMatch(f.publicViews.join(''),/private-fixture-state|code_challenge|authUrl|terminal":/)
})

for(const choice of ['manual','subscription'] as const) test(`user drives billing, ${choice}, region and confirmation, then native CLI is reaped before commit`,async t=>{
  const f=fixture(t), auth=await f.oauth(), {loginId}=auth
  const posted=f.manager.submitCode(loginId,'https://antigravity.google/oauth-callback?code=Private-Authorization-Code',auth.stepVersion); await frame(); assert.deepEqual(f.input(),['Private-Authorization-Code','\r']); await conflict(f.manager.submitCode(loginId,'replay',auth.stepVersion))
  f.token(); await f.show('⡿  Signing in...'); assert.equal(f.counts().stops,0); assert.deepEqual(f.input(),[])
  await f.show(billing); const bill=await posted; assert.deepEqual(bill.terminal?.keys,['up']); await conflict(f.key(bill,'enter')); const move=f.key(bill,'up'); await f.show(focus(billing,1)); const approved=f.key(await move,'enter'); assert.deepEqual(f.input(),['\x1b[A','\r'])
  await f.show(subscriptions); let s=await approved; assert.match(s.terminal!.rows.join('\n'),/工程 2/); assert.match(s.terminal!.rows.join('\n'),/Gemini Enterprise Plus - EU · fixture-project · eu/)
  const n=choice==='manual'?4:2
  for(let i=2;i<=n;i++){const p=f.key(s,'down'); await f.show(focus(subscriptions,i)); s=await p;assert.deepEqual(f.input(),['\x1b[B'])}
  let next=f.key(s,'enter'); assert.deepEqual(f.input(),['\r'])
  if(choice==='manual') {
    await f.show(projectPage+'\nNo licenses found. Please enter project ID manually.'); const form=await next; assert.equal(form.state,'awaiting_project'); assert.equal(form.terminal,undefined)
    await conflict(f.manager.submitStep(loginId,{action:'manual_project',gcpProjectId:'x\r',gcpLocation:'us',stepVersion:form.stepVersion}))
    next=f.manager.submitStep(loginId,{action:'manual_project',gcpProjectId:'fixture-project',gcpLocation:'us',stepVersion:form.stepVersion}); assert.deepEqual(f.input(),['fixture-project\r'])
  }
  await f.show(regions); s=await next; assert.equal(s.state,'awaiting_terminal'); assert.deepEqual(f.input(),[])
  for(let i=2;i<=3;i++){const p=f.key(s,'down'); await f.show(focus(regions,i));s=await p;assert.deepEqual(f.input(),['\x1b[B'])}
  next=f.key(s,'enter'); assert.deepEqual(f.input(),['\r'])
  if(choice==='manual') {
    await f.show(selfAssign); const license=await next; assert.equal(license.state,'awaiting_terminal'); assert.match(license.terminal!.rows.join('\n'),/Customer Data will be logged/)
    const confirm=await f.key(license,'enter'); assert.equal(confirm.state,'awaiting_self_assign'); assert.match(confirm.selfAssignPrompt!,/fixture-project/); assert.deepEqual(f.input(),[])
    await conflict(f.manager.submitStep(loginId,{action:'confirm_self_assign',confirm:true,stepVersion:license.stepVersion})); await conflict(f.key(confirm,'enter'))
    next=f.manager.submitStep(loginId,{action:'confirm_self_assign',confirm:true,stepVersion:confirm.stepVersion}); assert.deepEqual(f.input(),['\r'])
  } else {
    await f.show('Self-assign a license to your account?\n> Yes\n  No'); const confirm=await next; assert.equal(confirm.state,'awaiting_terminal'); next=f.key(confirm,'enter'); assert.deepEqual(f.input(),['\r'])
  }
  await f.show(chatHome); assert.deepEqual(f.input(),[]); assert.deepEqual(f.counts(),{stops:1,cleanup:0,saves:0,notifications:0}); await f.feed('\x1b[?25h\x1b[?1049l'); f.end()
  const result=await next; assert.equal(result.state,'succeeded'); assert.equal(result.gcpProjectId,'fixture-project'); assert.equal(result.gcpLocation,'eu'); assert.ok(f.states.includes('verifying')); assert.deepEqual(f.counts(),{stops:1,cleanup:0,saves:1,notifications:1})
  assert.doesNotMatch(JSON.stringify(result),/code_challenge|Authorization-Code|private-fixture-state|terminal":/); assert.equal(f.manager.getPublicSnapshot(),null)
})

test('unknown row, wrong-stage menu, mixed chat, duplicate focus, partial escape, changed subscription invalidate old capability',async t=>{
  const f=fixture(t), auth=await f.oauth(), posted=f.manager.submitCode(auth.loginId,'EchoedFixtureSecret',auth.stepVersion); await frame(); await f.show(subscriptions); let prev=await posted; f.input()
  for (const bad of [subscriptions+'\nUnrecognized row',subscriptions+'\n'+chat,subscriptions+'\nSelect billing model:', subscriptions.replace('  2.','> 2.'),subscriptions.replace('DevOps','EchoedFixtureSecret'), subscriptions.replace('DevOps','https://private.example'),subscriptions.replace('DevOps','Token123'),subscriptions.replace('DevOps','ABCDEFG_43secret'),subscriptions.replace('DevOps','private-fixture-state'),subscriptions.replace('DevOps',''),method]) {
    await f.show(bad); const s=f.manager.getPrivateSnapshot(auth.loginId)!; assert.equal(s.terminal,undefined); await conflict(f.key(prev,'enter')); assert.deepEqual(f.input(),[])
    await f.show(subscriptions); const current=f.manager.getPrivateSnapshot(auth.loginId)!; assert.ok(current.stepVersion!>prev.stepVersion!); prev=current
  }
  f.proc.stdout.write('\x1b['); await conflict(f.key(prev,'enter')); await frame(); assert.equal(f.manager.getPrivateSnapshot(auth.loginId)?.terminal,undefined)
  await f.feed('0m'); const old=f.manager.getPrivateSnapshot(auth.loginId)!; await f.show(subscriptions.replace('DevOps','Sales')); assert.ok(f.manager.getPrivateSnapshot(auth.loginId)!.stepVersion!>old.stepVersion!); await conflict(f.key(old,'enter')); assert.deepEqual(f.input(),[])
})

for(const which of ['cancel','exit','billing','chat','unknown','cursor-only','echo'] as const) test(`delayed authorization submit guarded across ${which}`,async t=>{
  t.mock.timers.enable({apis:['setTimeout']}); const f=fixture(t,{delay:60}), s=await f.oauth(), p=f.manager.submitCode(s.loginId,'private-code',s.stepVersion); assert.deepEqual(f.input(),['private-code'])
  if(which==='cancel') f.manager.cancelLogin(s.loginId); else if(which==='exit') f.end(1)
  else if(which==='cursor-only') await f.feed('\x1b[?25h'); else if(which==='echo') await f.show(authPage(url,'private-code'))
  else await f.show(which==='billing'?billing:which==='chat'?chat:'unknown terminal frame')
  t.mock.timers.tick(60)
  if(which==='echo'){assert.deepEqual(f.input(),['\r']);f.manager.cancelLogin(s.loginId)}else {assert.deepEqual(f.input(),[]);if(which==='cursor-only')f.manager.cancelLogin(s.loginId)}
  const result=await p; assert.match(result.state,/cancelled|failed/); assert.doesNotMatch(JSON.stringify(result),/private-code|private-fixture-state/)
})

for (const echoed of [false,true]) test(`code exchange timeout reports only its last safe phase (echoed=${echoed})`,async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']})
  const f=fixture(t,{delay:60}), auth=await f.oauth(), {loginId}=auth, code='private-code'
  const posted=f.manager.submitCode(loginId,code,auth.stepVersion), snapshot=()=>f.manager.getPrivateSnapshot(loginId)!
  const waiting=snapshot(); assert.equal(waiting.state,'exchanging'); assert.match(waiting.message,/等待官方 CLI 确认授权码输入/); assert.deepEqual(f.input(),[code])
  const changes=f.publicViews.length
  if (echoed) await f.show(authPage(url,code))
  t.mock.timers.tick(60)
  const phase=snapshot(); assert.deepEqual(f.input(),echoed?['\r']:[]); assert.equal(phase.expiresAt,waiting.expiresAt)
  assert.equal(phase.stepVersion,waiting.stepVersion!+(echoed?1:0)); assert.equal(f.publicViews.length,changes+(echoed?1:0))
  assert.equal(JSON.parse(f.publicViews.at(-1)!).stepVersion,phase.stepVersion)
  if (echoed) {
    assert.match(phase.message,/已向 CLI 发送回车，等待官方界面下一步/)
    await f.show('private-terminal-output'); assert.deepEqual(snapshot(),phase)
  } else assert.equal(phase.message,waiting.message)
  await conflict(f.manager.submitCode(loginId,code,phase.stepVersion)); await conflict(f.key(phase,'enter'))
  t.mock.timers.tick(2939); assert.equal(snapshot().state,'exchanging'); t.mock.timers.tick(1)
  const result=await posted; assert.equal(result.state,'failed'); assert.match(result.message,/超时/); assert.ok(result.message.includes('最后进度：'+phase.message))
  assert.deepEqual(f.input(),[]); assert.deepEqual(snapshot(),result)
  assert.doesNotMatch(JSON.stringify([waiting,phase,result])+f.publicViews.join(''),/private-code|private-fixture-state|accounts\.google\.com|code_challenge|authUrl|"terminal":|private-terminal-output|After authenticating/)
})

for (const page of [billing,boundHome]) test(`recognized ${page===billing?'menu':'completion page'} clears the code phase before a later timeout`,async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']})
  const f=fixture(t), auth=await f.oauth(), {loginId}=auth, posted=f.manager.submitCode(loginId,'private-code',auth.stepVersion)
  await frame(); assert.deepEqual(f.input(),['private-code','\r']); assert.match(f.manager.getPrivateSnapshot(loginId)!.message,/已向 CLI 发送回车/)
  await f.show(page); const next=f.manager.getPrivateSnapshot(loginId)!
  if (page===billing) { assert.equal((await posted).state,'awaiting_terminal'); assert.match(next.message,/企业登录菜单/) }
  else { assert.equal(next.state,'exchanging'); assert.match(next.message,/等待企业凭据/) }
  t.mock.timers.tick(next.expiresAt-Date.now()); const result=f.manager.getPrivateSnapshot(loginId)!
  assert.equal(result.state,'failed'); assert.match(result.message,/超时/); assert.doesNotMatch(next.message+result.message,/授权码输入|发送回车|最后进度/)
  assert.deepEqual(f.input(),[]); await posted
})

for(const which of ['early token','unexpected exit','nonzero','last error','last menu','chat plus menu'] as const) test(`no commit for ${which}`,async t=>{
  const f=fixture(t), s=await f.oauth(), p=f.manager.submitCode(s.loginId,'private-code',s.stepVersion); await frame(); f.input(); f.token()
  if(which==='early token') await f.show(chat); else if(which==='chat plus menu') await f.show(boundHome+'\n'+billing); else if(which!=='unexpected exit') await f.show(boundHome)
  assert.equal(f.counts().stops, ['nonzero','last error','last menu'].includes(which) ? 1 : 0)
  if(which==='last error') f.proc.stdout.write('\r\nFatal: private-code'); if(which==='last menu') f.proc.stdout.write(clear(subscriptions))
  if(which.startsWith('last')) f.proc.stdout.write('\x1b[?1049l')
  f.end(which==='nonzero'?1:0); const result=await p; assert.equal(result.state,'failed'); assert.equal(f.counts().saves,0); assert.equal(f.counts().cleanup,1); assert.deepEqual(f.input(),[])
  assert.doesNotMatch(JSON.stringify(result),/private-code|private-fixture-state/)
})
for(const which of ['cancel','dispose','timeout'] as const) test(`verifying ${which} aborts immediately and cannot resurrect a late result`,async t=>{
  t.mock.timers.enable({apis:['setTimeout']}); const barrier=Promise.withResolvers<void>();const f=fixture(t,{verify:()=>barrier.promise}), s=await f.oauth(), p=f.manager.submitCode(s.loginId,'private-code',s.stepVersion); await frame(); f.token(); await f.show(boundHome); f.end(); assert.equal(f.manager.getPrivateSnapshot(s.loginId)?.state,'verifying'); assert.equal(f.counts().saves,1)
  if(which==='cancel')f.manager.cancelLogin(s.loginId);else if(which==='dispose')f.manager.dispose();else t.mock.timers.tick(3001)
  const ended=await p;assert.equal(ended.state,which==='timeout'?'failed':'cancelled');assert.equal(f.counts().cleanup,1);barrier.resolve();await frame();assert.deepEqual(f.manager.getPrivateSnapshot(s.loginId),ended);assert.equal(f.counts().notifications,0)
})
test('native long input wraps without releasing the code; partial echo never submits Return', async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=fixture(t,{delay:60}), s=await f.oauth(), code='4/'+'Ab1_'.repeat(281)+'Z'
  const pending=f.manager.submitCode(s.loginId,code,s.stepVersion); assert.deepEqual(f.input(),[code]); t.mock.timers.tick(60)
  const chunks=code.match(/.{1,236}/g)!; await f.show(authPage(url,chunks.slice(0,-1).join('\n'))); assert.deepEqual(f.input(),[])
  await f.show(authPage(url,chunks.join('\n'))); assert.deepEqual(f.input(),['\r']); f.manager.cancelLogin(s.loginId); assert.ok(!JSON.stringify(await pending).includes(code))
})

test('bound, explicitly selected subscription can finish without a chat help string; early/mismatched binding cannot',async t=>{
  t.mock.timers.enable({apis:['setTimeout']}); let location='eu'
  const f=fixture(t,{binding:()=>({gcpProjectId:'first-project',gcpLocation:location})}), s=await f.oauth(), sent=f.manager.submitCode(s.loginId,'private-code',s.stepVersion)
  await frame(); f.token(); const workspace='Antigravity CLI\nWorkspace: private-workspace'; await f.show(workspace); t.mock.timers.tick(350); assert.equal(f.counts().stops,0)
  await f.show(subscriptions); const menu=await sent; const selected=f.key(menu,'enter'); await f.show(workspace); t.mock.timers.tick(350); assert.equal(f.counts().stops,0)
  location='us'; f.token(); t.mock.timers.tick(290); await f.show('Checking subscriptions…'); t.mock.timers.tick(350); assert.equal(f.counts().stops,0)
  await f.show(workspace); t.mock.timers.tick(301); assert.equal(f.counts().stops,1); assert.equal(f.manager.getPrivateSnapshot(s.loginId)?.terminal,undefined); await f.feed('\x1b[?1049l'); f.end(); assert.equal((await selected).state,'succeeded')
})

test('split UTF-8 and process exit revoke all write paths before stream close',async t=>{
  const f=fixture(t), s=await f.atMenu(); f.proc.stdout.write(Buffer.from([0xe2])); await frame(); await conflict(f.key(s,'down')); assert.deepEqual(f.input(),[])
  f.proc.stdout.write(Buffer.from([0x88,0x9a])); await f.show(initial); const restored=f.manager.getPrivateSnapshot(s.loginId)!; f.proc.emit('exit',0,null); await conflict(f.key(restored,'down')); f.end(); assert.deepEqual(f.input(),[])
})

for(const [error,reason] of [['invalid_grant',/授权码无效/],['dial tcp: connection refused',/网络与代理/],['No license available for this project and location.',/没有可用的企业许可/]] as const) test(`sanitized native failure: ${error}`,async t=>{
  const f=fixture(t), s=await f.oauth(), posted=f.manager.submitCode(s.loginId,'private-code',s.stepVersion); await frame(); await f.show('Error: '+error+' private-code '+url)
  const result=await posted; assert.equal(result.state,'failed'); assert.match(result.message,reason); assert.doesNotMatch(JSON.stringify(result),/private-code|private-fixture-state|accounts.google.com/)
})

test('unrecognized boot expires without returning secret text or allowing keys',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});const f=fixture(t), p=assert.rejects(f.start(),err=>err instanceof Error && /SSH/.test(err.message) && !err.message.includes('secret')); await f.show('Type /help\nunknown secret');t.mock.timers.tick(2001);await p; f.end(); assert.deepEqual(f.input(),[]); assert.equal(f.counts().cleanup,1)
})
test('malformed/unsupported screen operations stay non-actionable',()=>{
  for(const bad of ['Bi\u202edi','\x1b[?6h','\x1b[4L','\x1b[?2026h','\x1b]8;;unclosed','\x1b[42;abc;']) {const s=new EnterpriseScreen();s.feed(clear(initial)+bad); assert.equal(recognizePage(s),undefined)}
})
test('real Python relay sets TERM and reaps TERM-resistant native process group', {skip:process.platform==='win32'}, async t=>{
  const home=mkdtempSync(join(tmpdir(),'agy-relay-')), bin=join(home,'fixture-cli')
  writeFileSync(bin,`#!/usr/bin/env python3\nimport os,signal\nsignal.signal(signal.SIGHUP,signal.SIG_IGN)\nsignal.signal(signal.SIGTERM,signal.SIG_IGN)\nprint(os.getpid(),os.getpgrp(),os.get_terminal_size(0).columns,os.environ['TERM'],flush=True)\nwhile True: signal.pause()\n`,{mode:0o700})
  const child=spawnEnterprisePty(bin,{cwd:home,env:{PATH:process.env.PATH,HOME:home,TERM:'dumb'}}), closed=once(child,'close');t.after(async()=>{child.stdin?.end();await closed;rmSync(home,{recursive:true,force:true})})
  const [ready]=await once(child.stdout!,'data'), [pid,group,columns,term]=String(ready).trim().split(/\s+/); assert.equal(columns,'240'); assert.equal(pid,group); assert.equal(term,'xterm-256color'); child.kill('SIGTERM'); await closed;assert.throws(()=>process.kill(Number(pid),0),{code:'ESRCH'})
})
