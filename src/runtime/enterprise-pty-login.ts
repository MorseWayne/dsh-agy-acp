import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { EnterpriseScreen, hasPendingLogin, recognizePage, type LoginPage } from './enterprise-screen.ts'
import { validateGcpLocation, validateGcpProjectId } from '../common/account-validation.ts'
import type { AccountLoginSessionSnapshot as Snapshot } from '../common/types.ts'

// The relay owns/reaps the native CLI session. Its stdin closing (including a host crash)
// is a shutdown request, not EOF to the native wizard. No transcript file or shell.
const PTY_RELAY = String.raw`
import os, sys, pty, select, fcntl, struct, termios, signal, time
signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGTERM])
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 240, 0, 0))
pid = os.fork()
if pid == 0:
    os.close(master)
    os.setsid()
    signal.pthread_sigmask(signal.SIG_UNBLOCK, [signal.SIGTERM])
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    for fd in (0, 1, 2): os.dup2(slave, fd)
    os.close(slave)
    os.execvp(sys.argv[1], [sys.argv[1]])
os.close(slave)
status = None
def reap(flags):
    global status
    if status is None:
        child, raw = os.waitpid(pid, flags)
        if child: status = os.waitstatus_to_exitcode(raw)
def stop(*args): raise SystemExit(0) # explicit shutdown requested by the controller
signal.signal(signal.SIGTERM, stop)
try:
    signal.pthread_sigmask(signal.SIG_UNBLOCK, [signal.SIGTERM])
    while True:
        ready, _, _ = select.select([0, master], [], [])
        for fd in ready:
            data = os.read(fd, 32768)
            if not data: raise EOFError()
            dest = master if fd == 0 else 1
            while data: data = data[os.write(dest, data):]
except (EOFError, OSError): pass
finally:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    os.close(master)
    try: os.kill(pid, signal.SIGTERM) # also covers a child not yet through setsid()
    except ProcessLookupError: pass
    try: os.killpg(pid, signal.SIGTERM)
    except ProcessLookupError: pass
    end = time.monotonic() + 0.8
    while time.monotonic() < end:
        try: reap(os.WNOHANG)
        except ChildProcessError: pass
        try: os.killpg(pid, 0)
        except ProcessLookupError: break
        time.sleep(0.02)
    try: os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError: pass
    try: reap(0)
    except ChildProcessError: pass
sys.exit(status if status is not None and status >= 0 else 128 - (status or -1))
`

export type SpawnEnterprisePty = (bin: string, opts: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess
export const spawnEnterprisePty: SpawnEnterprisePty = (bin, { cwd, env }) =>
  spawn('python3', ['-I', '-c', PTY_RELAY, bin], { cwd, env: { ...env, TERM:'xterm-256color' }, stdio: ['pipe', 'pipe', 'ignore'] })

const SSH_FALLBACK = '可改用 SSH 隔离终端登录，完成后刷新账号登录态。'
const UNKNOWN = '未识别企业登录界面或界面发生变化。'
const WAIT_CODE_ECHO = '等待官方 CLI 确认授权码输入。'
const WAIT_AFTER_RETURN = '已向 CLI 发送回车，等待官方界面下一步。'
function failureReason(text: string) {
  if (/\binvalid_grant\b|\binvalid (?:authorization )?code\b|\bexpired\b/i.test(text)) return '授权码无效或已过期，请重新发起登录获取新授权码。'
  if (/\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN)\b|dial tcp|proxyconnect|connection (?:refused|reset|failed|timed out)|(?:network|proxy) (?:request |connection )?(?:error|failed|failure|unreachable)|network is unreachable|no such host|(?:could not|failed to) connect|TLS handshake timeout|i\/o timeout/i.test(text)) return '连接 Google 失败，请检查网络与代理配置。'
  if (/No license available for this project and location\./i.test(text)) return '此项目和区域没有可用的企业许可，请联系管理员。'
  if (/\b(?:error|fatal)\s*[:!]|authentication failed/i.test(text)) return '企业登录失败。'
}
export class WizardConflict extends Error { readonly status = 409 }
interface WizardOptions {
  child: ChildProcess
  snapshot: Snapshot
  changed: () => void
  ready: () => boolean
  binding?: () => {gcpProjectId?:string; gcpLocation?:string} | undefined
  watchReady?: (onChange: () => void) => () => void
  commit: () => Promise<void>
  cleanup: () => void
  now: () => number
  startMs: number
  idleMs: number
  exchangeMs: number
  codeSubmitDelayMs?: number
}

// Allow only these forward transitions. A partial redraw of an old menu cannot
// reopen that step or authorize an input on an unrelated native page.
const stages = {
  start:['initial'], method:['continue'], browser:['auth'],
  exchanged:['billing','subscription','project','self','confirm','complete'],
  subscribed:['subscription','project','self','confirm','complete'], manual:['project'],
  project:['region','location','self','confirm','complete'],
  chosen:['region','license','self','confirm','complete'], region:['license','self','confirm','complete'], done:['complete'],
} as const satisfies Record<string,readonly LoginPage['kind'][]>
const waiting = (state:Snapshot['state']) => state === 'starting' || state === 'exchanging' || state === 'verifying'

export class EnterpriseWizard {
  private readonly screen = new EnterpriseScreen()
  private readonly decoder = new StringDecoder('utf8')
  private stage: keyof typeof stages = 'start'
  private offer?: LoginPage
  private consumed?: string
  private submittedCode?: string
  private oauthParams: string[] = []
  private closingVeto?: string
  private settleTimer?: ReturnType<typeof setTimeout>
  private settleFrame?: string
  private exiting = false
  private pendingReturn?: {url:string; due:boolean}
  private timer?: ReturnType<typeof setTimeout>
  private submitTimer?: ReturnType<typeof setTimeout>
  private drain?: ReturnType<typeof setImmediate>
  private unsubscribe?: () => void
  private closing = false
  private reaped = false
  private finished = false
  private waiters = new Set<(snapshot:Snapshot)=>void>()
  private get s() { return this.opts.snapshot }
  constructor(private readonly opts: WizardOptions) {
    const {child} = opts
    child.stdout?.on('data',(b: Buffer) => {
      if (this.finished || this.reaped) return
      const text = this.decoder.write(b)
      this.screen.feed(text)
      if (this.closing) { this.closingVeto ??= this.shutdownVeto() ?? failureReason(text) ?? (hasPendingLogin(text) ? UNKNOWN : undefined); return }
      if (!this.drain) this.drain = setImmediate(() => {
        this.drain = undefined
        try { this.parse() } catch { this.fail() }
      })
    })
    child.stdin?.on('error', () => { if (!this.closing) this.fail() })
    child.once('error', () => this.fail())
    child.once('exit', () => { this.exiting = true }) // pipe close can lag process exit
    child.once('close', (code,signal) => { void this.closed(code,signal).catch(()=>this.fail()) })
    this.unsubscribe = opts.watchReady?.(() => {
      if (this.s.state === 'exchanging' && !this.drain && !this.closing && !this.reaped && !this.finished) { try { this.parse() } catch { this.fail() } }
    })
    this.deadline(opts.startMs)
  }
  private deadline(ms: number) {
    clearTimeout(this.timer)
    this.s.expiresAt = this.opts.now()+ms
    this.timer = setTimeout(() => this.timeout(),ms)
    this.timer.unref?.()
  }
  private timeout() {
    // Only these fixed hints belong to the current code exchange; never copy CLI output.
    const last = this.s.message
    this.fail('企业登录等待当前步骤超时。'+(last === WAIT_CODE_ECHO || last === WAIT_AFTER_RETURN ? '最后进度：'+last : ''))
  }
  private progress(message:string) {
    // Prompt the owner to fetch the new private message. No new input or deadline.
    this.s.message = message
    this.s.stepVersion = (this.s.stepVersion ?? 0)+1
    this.notify()
  }
  private notify() {
    this.opts.changed()
    if (!waiting(this.s.state)) {
      for (const resolve of this.waiters) resolve(structuredClone(this.s))
      this.waiters.clear()
    }
  }
  wait(): Promise<Snapshot> {
    return !waiting(this.s.state) ? Promise.resolve(structuredClone(this.s)) : new Promise(resolve => this.waiters.add(resolve))
  }
  private advance(state:Snapshot['state'], message:string, details:Partial<Snapshot> = {}) {
    for (const key of ['authUrl','terminal','subscriptions','canEnterProjectManually','selfAssignPrompt'] as const) delete this.s[key]
    Object.assign(this.s,details,{state,message,stepVersion:(this.s.stepVersion ?? 0)+1})
    if (state !== 'succeeded' && state !== 'failed' && state !== 'cancelled') this.deadline(state.startsWith('awaiting') ? this.opts.idleMs : this.opts.exchangeMs)
    this.notify()
  }
  private stop() {
    // Never send Ctrl+C, Enter or any other keyboard input to the post-login CLI.
    // The relay's signal handler owns group termination and waitpid.
    if (this.reaped) return
    this.opts.child.kill('SIGTERM'); this.opts.child.stdin?.end()
  }
  private clear() {
    this.unsubscribe?.(); this.unsubscribe = undefined
    clearTimeout(this.timer); clearImmediate(this.drain); clearTimeout(this.submitTimer); this.unsettle()
    this.drain = this.submitTimer = undefined; this.pendingReturn = undefined; this.submittedCode = undefined
    this.screen.reset(); this.offer = undefined; this.consumed = undefined; this.oauthParams.length = 0
  }
  private end(state:'failed'|'cancelled',message:string) {
    if (this.finished) return
    this.finished = true; this.clear()
    if (this.reaped) this.opts.cleanup(); else this.stop()
    this.advance(state,message)
  }
  private fail(reason = UNKNOWN) { this.end('failed',reason+SSH_FALLBACK) }
  cancel() { this.end('cancelled','已取消企业账号登录') }
  private shutdownVeto() {
    const text = this.screen.rows().join('\n')
    return failureReason(text) ?? (hasPendingLogin(text) ? UNKNOWN : undefined)
  }
  private matchesBinding(project = this.s.gcpProjectId) {
    if (!this.opts.binding) return true
    const b = this.opts.binding()
    return !!b && (!project || b.gcpProjectId === project) && (!this.s.gcpLocation || (b.gcpLocation ?? 'global') === this.s.gcpLocation)
  }
  private async closed(code:number|null, signal:NodeJS.Signals|null) {
    this.reaped = true
    if (this.finished) { this.opts.cleanup(); return }
    this.screen.feed(this.decoder.end())
    // Real TUI teardown restores/clears the alternate screen. Only our explicit
    // completion-triggered shutdown + reaped relay qualifies, never exit 0 alone.
    const reason = this.closingVeto ?? this.shutdownVeto()
    if (!this.closing || code !== 0 || signal || reason || !this.matchesBinding() || !this.opts.ready() || this.opts.now() >= this.s.expiresAt) { this.fail(reason); return }
    this.clear()
    this.advance('verifying','正在核验企业认证，尚未保存账号…')
    if (this.finished) return
    try {
      await this.opts.commit()
      if (this.finished) return // cancelled, expired or disposed during online verification
      this.finished = true; this.clear(); this.advance('succeeded','已核验并保存企业账号')
    } catch { this.fail('未能核验或保存企业凭据。') }
  }
  private get incomplete() { return this.screen.incomplete || (this.decoder as StringDecoder & {lastNeed:number}).lastNeed > 0 }
  private page() {
    if (this.incomplete) return
    const p = recognizePage(this.screen,this.submittedCode)
    if (p && 'rows' in p && p.rows.some(r=>this.oauthParams.some(v=>r.includes(v)))) return
    return p
  }
  private legal(page: LoginPage) { return (stages[this.stage] as readonly string[]).includes(page.kind) }
  private finishTerminal() {
    this.unsettle(); this.closing = true; this.offer = undefined
    this.advance('exchanging','正在关闭企业登录终端…'); this.stop()
  }
  private unsettle() { clearTimeout(this.settleTimer); this.settleTimer = undefined; this.settleFrame = undefined }
  // A specific subscribed license (or an explicitly approved self-assignment) has
  // already been chosen. Require the native credential to bind that very project,
  // then allow a stable post-login surface to CLOSE the PTY, never to grant input.
  private settledBinding(text:string, settled:boolean) {
    if ((this.stage !== 'chosen' && this.stage !== 'done') || this.incomplete || this.offer || this.s.state !== 'exchanging' || !this.s.gcpProjectId
      || !text.trim() || hasPendingLogin(text) || /[\u2800-\u28ff]|loading|pending|please wait|authenticating|checking|fetching|license|billing|subscription|\.\.\./i.test(text)
      || text.split('\n').length < 2 || !this.opts.ready()) { this.unsettle(); return }
    if (!this.opts.binding || !this.matchesBinding()) { this.unsettle(); return }
    const frame = createHash('sha256').update(text).digest('hex')
    if (this.settleFrame === frame && settled) { this.finishTerminal(); return }
    if (this.settleFrame !== frame) {
      this.unsettle(); this.settleFrame = frame
      this.settleTimer = setTimeout(() => {
        this.settleTimer = undefined
        if (this.drain) { this.settleFrame = undefined; return }
        try { this.parse(true) } catch { this.fail() }
      },300)
      this.settleTimer.unref?.()
    }
  }
  private parse(settled = false) {
    if (this.finished || this.closing || this.exiting || this.reaped || this.drain) return
    if (this.opts.now() >= this.s.expiresAt) { this.timeout(); return }
    const text = this.screen.rows().join('\n'), reason = failureReason(text)
    if (reason) { this.fail(reason); return }
    const page = this.page(), pending = this.pendingReturn
    if (pending) {
      // A TUI text field requires text and submit as distinct events. An unrelated
      // screen (including an early billing/chat screen) must never get that Return.
      if (this.incomplete) return
      if (page?.kind !== 'auth' || page.url !== pending.url) { this.fail(); return }
      if (pending.due && page.echoed) {
        this.pendingReturn = undefined; this.stage = 'exchanged'
        if (this.write('\r') && this.s.message === WAIT_CODE_ECHO) this.progress(WAIT_AFTER_RETURN)
      }
      return
    }
    if (!page || !this.legal(page)) {
      if (this.offer) { this.offer = undefined; this.advance('exchanging','正在等待可识别的企业登录画面…') }
      if (!page) this.settledBinding(text,settled); else this.unsettle()
      return
    }
    this.unsettle()
    if (page.kind === 'complete') {
      const selected = ['chosen','region','done'].includes(this.stage)
      if ((selected || page.boundProject) && (!page.boundProject || !this.s.gcpProjectId || page.boundProject === this.s.gcpProjectId)
        && this.matchesBinding(page.boundProject ?? this.s.gcpProjectId) && this.opts.ready()) {
        if (page.boundProject) this.s.gcpProjectId = page.boundProject
        this.finishTerminal()
      } else if (this.offer) { this.offer = undefined; this.advance('exchanging','正在等待企业凭据…') }
      else if (this.s.message === WAIT_AFTER_RETURN) this.progress('正在等待企业凭据…')
      return
    }
    const id = JSON.stringify(page)
    if (id === this.consumed || id === JSON.stringify(this.offer)) return // cursor blink or same-focus redraw, not an acknowledgement
    this.consumed = undefined; this.offer = page
    if ('keys' in page) this.advance('awaiting_terminal','请在官方企业登录菜单中移动焦点并确认。',{terminal:{rows:page.rows.slice(),keys:page.keys.slice()}})
    else if (page.kind === 'auth') {
      const params = new URL(page.url).searchParams
      this.oauthParams = [params.get('state')!,params.get('code_challenge')!]
      this.advance('awaiting_code','请在浏览器授权并粘贴授权码',{authUrl:page.url})
    }
    else if (page.kind === 'self') this.advance('awaiting_self_assign','企业许可分配需要明确确认',{selfAssignPrompt:'是否将此订阅的一个许可分配给当前账号？'})
    else this.advance('awaiting_project',page.kind === 'project' ? '请输入可信的 Google Cloud 项目 ID 与区域。账号活动及数据可能由该项目所属组织记录。' : '请选择项目区域')
  }
  private current(version:unknown) {
    const page = !this.drain && this.offer ? this.page() : undefined
    if (this.finished || this.exiting || this.reaped || this.closing || !this.opts.child.stdin?.writable || !Number.isSafeInteger(version) || version !== this.s.stepVersion
      || !page || !this.legal(page) || JSON.stringify(page) !== JSON.stringify(this.offer) || this.opts.now() >= this.s.expiresAt) throw new WizardConflict('当前终端画面或版本已变化')
    return page
  }
  private consume(page:LoginPage) {
    this.consumed = JSON.stringify(page); this.offer = undefined
    this.advance('exchanging',page.kind === 'auth' ? WAIT_CODE_ECHO : '正在等待企业登录终端响应…')
  }
  private write(input:string) {
    if (this.finished || this.closing || this.exiting || this.reaped) return
    if (this.drain || this.incomplete || !this.opts.child.stdin?.writable) { this.fail(); return }
    if (this.opts.now() >= this.s.expiresAt) { this.timeout(); return }
    try { this.opts.child.stdin.write(input); return true } catch { this.fail() }
  }
  code(code:string,version:unknown) {
    const page = this.current(version)
    if (page.kind !== 'auth' || this.s.state !== 'awaiting_code') throw new WizardConflict('当前阶段不接受授权码')
    this.submittedCode = code; this.pendingReturn = {url:page.url,due:false}; this.consume(page)
    this.write(code)
    if (!this.finished) {
      const submit = () => { if (this.pendingReturn) this.pendingReturn.due = true; this.parse() }
      if (this.opts.codeSubmitDelayMs === 0) submit()
      else { this.submitTimer = setTimeout(submit,this.opts.codeSubmitDelayMs ?? 60); this.submitTimer.unref?.() }
    }
    return this.wait()
  }
  step(input:Record<string,unknown>) {
    const page = this.current(input.stepVersion)
    let bytes:string | undefined
    if ('keys' in page && input.action === 'terminal_key' && this.s.state === 'awaiting_terminal') {
      const key = input.key
      if (key !== 'up' && key !== 'down' && key !== 'enter' || !page.keys.includes(key)) throw new WizardConflict('不允许对当前焦点执行此操作')
      bytes = key === 'up' ? '\x1b[A' : key === 'down' ? '\x1b[B' : '\r'
      if (key === 'enter') {
        const item = page.items[page.focus]!
        if (!item.enter) throw new WizardConflict('不允许确认此目标')
        switch (page.kind) {
          case 'initial': this.stage = 'method'; break
          case 'continue': this.stage = 'browser'; break
          case 'billing': this.stage = 'subscribed'; break
          case 'license':
            // Keep the native screen untouched until a second, explicit consent.
            this.advance('awaiting_self_assign','确认将组织许可分配给此账号',{selfAssignPrompt:`将 ${item.label} 许可（${item.projectId} / ${item.location}）分配给当前账号？客户数据将记录在该组织项目中。`})
            return this.wait()
          case 'region': this.s.gcpLocation = item.location; this.stage = 'region'; break
          case 'subscription':
            this.stage = item.manual ? 'manual' : 'chosen'
            if (item.projectId) this.s.gcpProjectId = item.projectId
            if (item.location) this.s.gcpLocation = item.location
            break
          case 'confirm': if (/^(?:no|cancel)$/i.test(item.label)) { this.cancel(); return this.wait() }; this.stage = 'done'; break
        }
      }
    } else if ((page.kind === 'project' || page.kind === 'location') && input.action === 'manual_project' && this.s.state === 'awaiting_project') {
      const project = validateGcpProjectId(input.gcpProjectId), region = validateGcpLocation(input.gcpLocation)
      if (!project.ok || !region.ok || (page.kind === 'location' && project.value !== this.s.gcpProjectId)) throw new WizardConflict('项目 ID 或区域无效')
      this.s.gcpProjectId = project.value; this.s.gcpLocation = region.value
      this.stage = page.kind === 'project' ? 'project' : 'region'; bytes = (page.kind === 'project' ? project.value : region.value)+'\r'
    } else if ((page.kind === 'self' || page.kind === 'license') && input.action === 'confirm_self_assign' && this.s.state === 'awaiting_self_assign') {
      if (input.confirm === false) { this.cancel(); return this.wait() }
      if (input.confirm === true) {
        this.stage = 'done'; bytes = page.kind === 'self' ? 'y\r' : '\r'
        if (page.kind === 'license') { this.s.gcpProjectId = page.items[page.focus]!.projectId; this.s.gcpLocation = page.items[page.focus]!.location }
      }
    }
    if (!bytes) throw new WizardConflict('不能在当前界面执行该操作')
    this.consume(page); this.write(bytes); return this.wait()
  }
}
