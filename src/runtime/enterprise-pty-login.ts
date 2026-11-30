import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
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
  spawn('python3', ['-I', '-c', PTY_RELAY, bin], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] })

const FALLBACK = '企业登录界面未完成或不受支持。请准备隔离终端登录，完成后刷新账号登录态。'
const SELF = /self[- ]assign|assign (?:yourself |a |this )?(?:a )?(?:subscription|licen[cs]e)/i
const MANUAL = /(?:can.t find your subscription|enter a google cloud project)/i
const PROJECT = /(?:enter|input|provide|type).{0,30}project (?:id|identifier)|project id\s*[:?]/i
const REGION = /(?:select|choose|enter).{0,30}(?:region|location)|(?:location|region)\s*[:?]/i
const SUBS = /select (?:an? |available )?subscription\s*[:?]/i
const prefix = /^\s*(?:[│┃]\s*)?/u
const marker = /^(?:[❯›>→»●◉▸▶]|\(\*\))\s*/u
const clean = (s: string) => s.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
const rows = (s: string) => clean(s.replace(/\x1b\[(?:[0-9]+;)*7(?:;[0-9]+)*m(?=\s*[^\s❯›>→»●◉▸▶])/g, '❯ ')).split('\n').map(l => l.replace(prefix, '').replace(/[│┃]\s*$/u, '').trim()).filter(Boolean)
const label = (row: string) => row.replace(marker, '').replace(/^(?:[○◯•]|\( \)|\d+[.)])\s*/u, '').trim()

function businessUrl(raw: string): string | undefined {
  const targets = [...raw.matchAll(/\x1b\]8;[^;\x07]*;(https:\/\/[^\x1b\x07]+)(?:\x07|\x1b\\)/g)].map(m => m[1]!)
  const text = clean(raw)
  // A delimited prompt is a protocol barrier: never publish a half-read query string.
  const start = text.indexOf('https://accounts.google.com/')
  if (start >= 0) {
    const tail = text.slice(start)
    const stop = tail.search(/(?:paste|enter) (?:the |your )?(?:authorization |auth )?code|authorization code\s*:/i)
    if (stop > 0) targets.push(tail.slice(0, stop).replace(/[│┃]/g, '').replace(/\s*\n\s*/g, '').trim().split(/[\s<>"']/)[0]!)
  }
  for (const candidate of targets) {
    try {
      const u = new URL(candidate), q = u.searchParams
      const scope = (q.get('scope') ?? '').split(/\s+/)
      if (u.origin === 'https://accounts.google.com' && !u.username && !u.password && !u.hash && /^\/o\/oauth2\/(?:v2\/)?auth$/.test(u.pathname) && q.get('redirect_uri') === 'https://antigravity.google/oauth-callback' && q.get('code_challenge_method') === 'S256' && q.get('code_challenge') && scope.includes('https://www.googleapis.com/auth/cloud-platform') && !scope.some(v => /aicode/i.test(v))) return u.href
    } catch { /* incomplete frame */ }
  }
}

type Option = { row: string; label: string; detail?: string; projectId?: string; location?: string }

function subscriptionOptions(lines: string[]): Option[] {
  const out: Option[] = []
  for (const row of lines) {
    if (/^[─╰╭└┌┘┐╯╮]|^(?:use (?:the )?arrow|↑|press |esc\b|enter to )/i.test(row)) continue
    const item = label(row), previous = out.at(-1)
    if (/^(?:project(?: id)?|region|location|detail|description)\s*:/i.test(item) && previous && !marker.test(row)) {
      previous.detail = [previous.detail,item].filter(Boolean).join(' · ').slice(0,200)
      const project = validateGcpProjectId(/\bproject(?: id)?:\s*([\w-]+)/i.exec(item)?.[1])
      const location = validateGcpLocation(/\b(?:region|location):\s*(global|us|eu)\b/i.exec(item)?.[1])
      if (project.ok) previous.projectId = project.value
      if (location.ok) previous.location = location.value
    } else out.push({row,label:item})
  }
  return out
}
type MenuKind = 'initial' | 'continue' | 'billing' | 'subscription' | 'region' | 'confirm'
function screenMenu(kind:MenuKind, lines:string[]): Option[] {
  if (kind === 'subscription') {
    const title = lines.findLastIndex(l => SUBS.test(l))
    if (title >= 0) return subscriptionOptions(lines.slice(title+1))
    const choices = lines.filter(l => /^subscription\b/i.test(label(l)) || MANUAL.test(label(l)))
    return choices.length >= 2 ? subscriptionOptions(choices) : []
  }
  const pattern = kind === 'billing' ? /^(?:Subscriptions|Pay As You Go)\b/i : kind === 'region' ? /^(global|us|eu)\b/i : kind === 'confirm' ? /^(?:yes|no|cancel|confirm|self[- ]assign)\b/i : /^(?:Use |Sign in |Continue |Log in |Back\b|Login |Google Account|Personal Account)/i
  return lines.filter(l => pattern.test(label(l))).map(row => ({row,label:label(row)}))
}
function selection(options: Option[], target: number): string | undefined {
  const active = options.map((o,i) => marker.test(o.row) ? i : -1).filter(i => i >= 0)
  if (target < 0 || target >= options.length || active.length !== 1) return undefined
  const delta = target - active[0]!
  return (delta < 0 ? '\x1b[A' : '\x1b[B').repeat(Math.abs(delta)) + '\r'
}

export class WizardConflict extends Error { readonly status = 409 }
interface WizardOptions {
  child: ChildProcess
  snapshot: Snapshot
  changed: () => void
  ready: () => boolean
  watchReady?: (onChange: () => void) => () => void
  commit: () => Promise<void>
  cleanup: () => void
  now: () => number
  startMs: number
  idleMs: number
  exchangeMs: number
}

/** The parser consumes a frame only once. Each keyboard operation needs a positive screen match. */
export class EnterpriseWizard {
  private raw = ''
  private phase: 'initial' | 'continue' | 'url' | 'post' | 'region' = 'initial'
  private timer?: ReturnType<typeof setTimeout>
  private drain?: ReturnType<typeof setImmediate>
  private options: Option[] = []
  private submittedCode?: string
  private manual = -1
  private billingChosen = false
  private navigation?: { kind:MenuKind; target:number; signature:string; accepted:() => void }
  private confirmOptions?: Option[]
  private regionMenu?: Option[]
  private unsubscribe?: () => void
  private confirmKey?: string
  private closing = false
  private finished = false
  private committing = false
  private waiters = new Set<(snapshot: Snapshot) => void>()
  private readonly decoder = new StringDecoder('utf8')
  private get s() { return this.opts.snapshot }
  constructor(private readonly opts: WizardOptions) {
    const { child } = opts
    child.stdout?.on('data', (b: Buffer) => {
      if (this.finished) return
      if (['awaiting_project','awaiting_subscription','awaiting_self_assign'].includes(this.s.state)) {
        // Revoke the entire old frame before yielding to HTTP. Never combine a cursor from
        // the previous paint with options or a prompt arriving in the new one.
        this.options = []; this.confirmKey = undefined; this.regionMenu = undefined; this.confirmOptions = undefined; this.raw = ''
        this.advance('exchanging','企业终端画面更新中…')
      }
      this.raw = (this.raw + this.decoder.write(b)).slice(-32_768)
      if (!this.drain) this.drain = setImmediate(() => { this.drain = undefined; try { this.parse() } catch { this.fail() } })
    })
    child.stdin?.on('error', () => { if (!this.closing) this.fail() })
    child.once('error', () => this.fail())
    child.once('close', (code, signal) => { void this.closed(code,signal) })
    this.unsubscribe = opts.watchReady?.(() => {
      if (this.s.state === 'exchanging' && !this.drain && !this.closing && !this.finished) this.parse()
    })
    this.deadline(opts.startMs)
  }
  private deadline(ms: number) {
    clearTimeout(this.timer)
    this.s.expiresAt = this.opts.now() + ms
    this.timer = setTimeout(() => this.fail(), ms)
    this.timer.unref?.()
  }
  private notify() {
    this.opts.changed()
    if (!['starting','exchanging','verifying'].includes(this.s.state)) {
      for (const resolve of this.waiters) resolve(structuredClone(this.s))
      this.waiters.clear()
    }
  }
  wait(): Promise<Snapshot> {
    if (!['starting','exchanging','verifying'].includes(this.s.state)) return Promise.resolve(structuredClone(this.s))
    return new Promise(resolve => this.waiters.add(resolve))
  }
  private advance(state: Snapshot['state'], message: string, details: Partial<Snapshot> = {}) {
    for (const key of ['authUrl','subscriptions','canEnterProjectManually','selfAssignPrompt'] as const) delete this.s[key]
    Object.assign(this.s, details, { state, message, stepVersion: (this.s.stepVersion ?? 0) + 1 })
    this.deadline(state.startsWith('awaiting') ? this.opts.idleMs : this.opts.exchangeMs)
    this.notify()
  }
  private key(keys: string) {
    this.raw = ''
    if (!this.opts.child.stdin?.writable || this.finished) { this.fail(); return }
    this.opts.child.stdin.write(keys)
  }
  private signature(options:Option[]) { return JSON.stringify(options.map(({row:_,...rest}) => rest)) }
  private choose(kind:MenuKind, options:Option[], target:number, accepted:() => void) {
    const keys = selection(options,target)
    if (!keys) return false
    if (keys === '\r') { accepted(); this.key(keys) }
    else {
      this.navigation = {kind,target,signature:this.signature(options),accepted}
      this.key(keys.slice(0,-1)) // movement only; a matching new frame must confirm focus
    }
    return true
  }
  private fail() { this.end('failed', FALLBACK) }
  private end(state: 'failed' | 'cancelled', message: string) {
    if (this.finished || this.committing) return
    this.finished = true
    this.unsubscribe?.(); this.raw = ''; this.submittedCode = undefined
    this.advance(state, message)
    clearTimeout(this.timer); clearImmediate(this.drain)
    if (this.opts.child.exitCode == null && this.opts.child.signalCode == null) { this.opts.child.stdin?.end(); this.opts.child.kill('SIGTERM') }
  }
  cancel() { this.end('cancelled', '已取消企业账号登录') }
  private async closed(code:number|null, signal:NodeJS.Signals|null) {
    this.unsubscribe?.(); this.submittedCode = undefined
    clearTimeout(this.timer); clearImmediate(this.drain); this.drain = undefined
    const finalFrame = rows(this.raw + this.decoder.end()).join('\n')
    this.raw = ''
    if (this.finished) { this.opts.cleanup(); return }
    // A token can predate billing or self-assignment. Unexpected exit (including exit 0)
    // is never completion; also inspect the last bytes, which may precede our parse task.
    const rejected = /\b(?:error|fatal)\s*[:!]|authentication failed|pay as you go/i.test(finalFrame) || SELF.test(finalFrame) || SUBS.test(finalFrame) || PROJECT.test(finalFrame)
    if (!this.closing || rejected || !(code === 0 || code === 130 || signal === 'SIGINT')) {
      this.fail(); this.opts.cleanup(); return
    }
    this.committing = true
    this.advance('verifying', '正在保存凭据并核验企业认证…'); clearTimeout(this.timer)
    try {
      await this.opts.commit()
      this.advance('succeeded', '已保存企业账号，请查看账号的在线核验状态')
    } catch { this.advance('failed', FALLBACK); this.opts.cleanup() }
    clearTimeout(this.timer); this.finished = true
  }
  private parse() {
    if (this.closing || this.finished) return
    // Discard superseded full-screen paints, not fragments of a partially received escape sequence.
    const screen = this.raw.split(/\x1b\[(?:2J|H\x1b\[J)/).at(-1)!
    const lines = rows(screen), text = lines.join('\n')
    if (/^(?:error|fatal)\s*[:!]|authentication failed/im.test(text)) { this.fail(); return }
    if (/\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*)?$/.test(screen)) return // split control sequence
    const billingVisible = /pay as you go/i.test(text)
    if (this.navigation) {
      const nav = this.navigation
      if (billingVisible && nav.kind !== 'billing') { this.fail(); return }
      const options = screenMenu(nav.kind,lines)
      if (!options.length) return
      if (this.signature(options) !== nav.signature) { this.fail(); return }
      if (selection(options,nav.target) === '\r') { this.navigation = undefined; nav.accepted(); this.key('\r') }
      return
    }
    if (billingVisible) {
      // Dominates every other heading, including a stale 'Select available subscription:'
      // painted above the billing choices. A partial billing frame has no legal user actions.
      const options = screenMenu('billing',lines)
      if (this.phase === 'post' && this.s.state === 'exchanging' && !this.billingChosen && options.length === 2 && options.some(o => /^Pay As You Go/i.test(o.label))) {
        this.choose('billing',options,options.findIndex(o => /^Subscriptions\b/i.test(o.label)), () => {this.billingChosen = true})
      }
      return
    }
    if (this.phase === 'initial' || this.phase === 'continue') {
      const initial = this.phase === 'initial'
      const target = initial ? /^Use a Google Cloud project\b/i : /^Continue with Google Cloud\b/i
      if (!lines.some(l => target.test(label(l)))) return
      const options = screenMenu(this.phase,lines)
      this.choose(this.phase, options, options.findIndex(o => target.test(o.label)), () => { this.phase = initial ? 'continue' : 'url' }); return
    }
    if (this.phase === 'url') {
      const url = businessUrl(screen)
      if (url) { this.phase = 'post'; this.raw = ''; this.advance('awaiting_code', '请在浏览器授权并粘贴授权码', {authUrl:url}) }
      return
    }
    if (this.s.state === 'awaiting_code') return
    if (this.s.state !== 'exchanging' && this.s.state !== 'awaiting_subscription' && this.s.state !== 'awaiting_self_assign' && this.s.state !== 'awaiting_project') return
    if (SELF.test(text)) {
      const choices = screenMenu('confirm',lines)
      const confirmKey = /\[y\/n\]|\(y\/n\)/i.test(text) ? 'y\r' : undefined
      this.confirmOptions = choices
      if (this.s.state === 'awaiting_self_assign' && confirmKey === this.confirmKey) return
      this.confirmKey = confirmKey
      this.advance('awaiting_self_assign', '企业许可分配需要明确确认', {selfAssignPrompt:'是否将此订阅的一个许可分配给当前账号？'}); return
    }
    const start = lines.findLastIndex(l => SUBS.test(l))
    const headerless = lines.filter(l => /^(?:subscription\s*[:#]|subscription\s+\d+\b)/i.test(label(l))).length >= 2
    if (start >= 0 || headerless) {
      const choices = screenMenu('subscription',lines)
      if (!choices.length || choices.length > 80 || choices.filter(o => marker.test(o.row)).length !== 1) return
      if (choices.some(o => {
        const content = `${o.label} ${o.detail ?? ''}`
        return !o.label || o.label.length > 200 || /https?:\/\/|(?:code|token)=|[\x00-\x1f]/i.test(content) || (this.submittedCode && content.includes(this.submittedCode))
      })) { this.fail(); return }
      const subs = choices.flatMap((o,i) => MANUAL.test(o.label) ? [] : [{id:`sub-${i}`,label:o.label,detail:o.detail,projectId:o.projectId,location:o.location}])
      const manual = choices.findIndex(o => MANUAL.test(o.label))
      if (this.s.state === 'awaiting_subscription' && JSON.stringify(choices) === JSON.stringify(this.options)) return
      this.options = choices; this.manual = manual
      this.advance('awaiting_subscription','请选择企业订阅或手动输入项目', {subscriptions:subs, canEnterProjectManually:manual >= 0}); return
    }
    if (REGION.test(text)) {
      if (this.phase !== 'region') {
        this.regionMenu = screenMenu('region',lines)
        if (!this.regionMenu.length && !/(?:enter|input|type).{0,24}(?:region|location)/i.test(text)) return
        if (this.s.state !== 'awaiting_project') this.advance('awaiting_project','请选择该项目的区域')
        return
      }
      const region = this.s.gcpLocation!
      const options = screenMenu('region',lines)
      if (options.length) this.choose('region',options,options.findIndex(o => o.label.split(/\s/)[0] === region), () => {this.phase = 'post'})
      else if (/(?:enter|input|type).{0,24}(?:region|location)/i.test(text)) {this.phase = 'post'; this.key(region+'\r')}
      return
    }
    if (PROJECT.test(text)) {
      this.regionMenu = undefined
      if (this.s.state !== 'awaiting_project') this.advance('awaiting_project','请输入项目 ID 与区域')
      return
    }
    if (this.s.state !== 'exchanging') { if (text) this.fail(); return }
    if (this.opts.ready() || /(?:type \/ to see available commands|type \/help|\? for shortcuts|ask (?:me )?anything)/i.test(text)) {
      this.closing = true; this.key('\x03')
      clearTimeout(this.timer); this.timer = setTimeout(() => this.opts.child.kill('SIGTERM'), 1200); this.timer.unref?.()
    }
  }
  code(code: string) {
    if (this.s.state !== 'awaiting_code') throw new WizardConflict('当前阶段不接受授权码')
    this.submittedCode = code
    this.advance('exchanging', '正在验证授权码…'); this.key(code+'\r'); return this.wait()
  }
  step(input: Record<string,unknown>) {
    // Consume queued output before validating a version so a stale selection cannot target another row.
    if (this.drain) throw new WizardConflict('终端画面正在更新')
    if (!Number.isSafeInteger(input.stepVersion) || input.stepVersion !== this.s.stepVersion || this.finished) throw new WizardConflict('步骤已过期，请重新获取登录状态')
    let keys: string | undefined
    let navigation: {kind:MenuKind; options:Option[]; target:number} | undefined
    if (this.s.state === 'awaiting_subscription') {
      const i = input.action === 'manual_project' ? this.manual : input.action === 'select_subscription' && this.s.subscriptions?.some(s => s.id === input.subscriptionId) ? Number(String(input.subscriptionId).slice(4)) : -1
      navigation = {kind:'subscription',options:this.options,target:i}
      const option = this.options[i]
      if (option && i !== this.manual) { this.s.gcpProjectId = option.projectId ?? this.s.gcpProjectId; this.s.gcpLocation = option.location ?? this.s.gcpLocation }
    } else if (this.s.state === 'awaiting_project' && input.action === 'manual_project') {
      const project = validateGcpProjectId(input.gcpProjectId), region = validateGcpLocation(input.gcpLocation)
      if (!project.ok || !region.ok) throw new WizardConflict('项目 ID 或区域无效')
      this.s.gcpProjectId = project.value; this.s.gcpLocation = region.value
      if (this.regionMenu) {
        if (this.regionMenu.length) navigation = {kind:'region',options:this.regionMenu,target:this.regionMenu.findIndex(o => o.label.split(/\s/)[0] === region.value)}
        else keys = region.value + '\r'
        this.regionMenu = undefined; this.phase = 'post'
      } else { keys = project.value+'\r'; this.phase = 'region' }
    } else if (this.s.state === 'awaiting_self_assign' && input.action === 'confirm_self_assign') {
      if (input.confirm === false) { this.cancel(); return this.wait() }
      if (input.confirm === true) {
        keys = this.confirmKey
        if (!keys && this.confirmOptions) navigation = {kind:'confirm',options:this.confirmOptions,target:this.confirmOptions.findIndex(o => /^(?:yes|confirm|self[- ]assign)\b/i.test(o.label))}
      }
    }
    if (!keys && !(navigation && selection(navigation.options,navigation.target))) throw new WizardConflict('不能在当前界面执行该操作，请刷新或使用终端登录')
    this.advance('exchanging','正在处理企业登录步骤…')
    if (navigation) this.choose(navigation.kind,navigation.options,navigation.target,() => {})
    else this.key(keys!)
    return this.wait()
  }
}
