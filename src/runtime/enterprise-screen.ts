// Bounded VT surface matching TIOCSWINSZ. No scrollback, transcript or terminal responses.
import { validateGcpLocation, validateGcpProjectId } from '../common/account-validation.ts'
import type { LoginTerminalKey } from '../common/types.ts'

const HEIGHT = 40, WIDTH = 240
// Wide glyphs used in CJK subscription names occupy two VT cells. Empty text in
// the trailing cell retains its column without duplicating the glyph in rows().
const wide = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]/u
const blank = () => ({ chars: Array<string>(WIDTH).fill(' '), inverse: new Uint8Array(WIDTH), links: Array<string | undefined>(WIDTH) })
type Line = { text: string; link?: string | false; mixedDoc?: true }
const regionDoc = 'https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/locations'
const regionHelp = 'For a full list of available locations and deployment endpoints, please refer to the official documentation: '+regionDoc
const trust = 'Verify that these licenses were provided by your administrator and that you trust the project ID before proceeding. Account activity and data may be logged by your organization.'
const recording = 'Licenses are provided by your organization admin. Your Customer Data will be logged into the project that corresponds to the subscription you select below.'
const projectTrust = ' Make sure you trust the project ID before proceeding. Account activity and data may be logged by your organization.'
const compact = (s:string) => s.replace(/\s/gu,'')
const marker = /^(?:[❯›>→»●◉▸▶]|\(\*\))\s+/u

export class EnterpriseScreen {
  private grid = Array.from({length: HEIGHT}, blank)
  private x = 0
  private y = 0
  private inverse = false
  private link?: string
  private unsafe = false
  private syncing = false
  private mode: 'text' | 'esc' | 'csi' | 'osc' | 'oscEsc' = 'text'
  private sequence = ''
  private oversized = false
  get incomplete() { return this.unsafe || this.syncing || this.mode !== 'text' }

  reset() {
    this.grid = Array.from({length: HEIGHT}, blank)
    this.x = this.y = 0; this.inverse = this.unsafe = this.syncing = false; this.link = undefined
    this.mode = 'text'; this.sequence = ''; this.oversized = false
  }
  private down() {
    if (this.y < HEIGHT - 1) this.y++
    else { this.grid.shift(); this.grid.push(blank()) }
  }
  private erase(row: number, from = 0, to = WIDTH) {
    if (this.grid[row]!.chars[from] === '') from--
    if (this.grid[row]!.chars[to] === '') to++
    this.grid[row]!.chars.fill(' ', from, to)
    this.grid[row]!.inverse.fill(0, from, to)
    this.grid[row]!.links.fill(undefined, from, to)
  }
  private csi(params: string, op: string) {
    if (op === 'h' || op === 'l') {
      if (params === '?1049') { this.reset(); if (op === 'l') this.unsafe = true; return }
      if (params === '?2026') { this.syncing = op === 'h'; return }
      if (/^\?(?:25|1000|1002|1003|1004|1006|2004)$/.test(params)) return
    }
    if (/^\??\d*$/.test(params) && (op === 'c' || op === 'n')) return // queries: deliberately no answer
    // agy probes DEC modes, sets default tab stops, and enables keyboard protocols.
    // These do not paint or move cells. Never synthesize terminal responses.
    if ((op === 'p' && /^\?(?:2026|2027)\$$/.test(params)) || (op === 'W' && params === '?5')
      || (op === 'u' && /^(?:\?|>5)$/.test(params)) || (op === 'm' && /^>4(?:;2)?$/.test(params))) return
    if (!/^[\d;]*$/.test(params)) { this.unsafe = true; return }
    const values = params.split(';').map(Number), n = values[0] || 1
    const col = Math.min(this.x, WIDTH - 1)
    switch (op) {
      case 'H': case 'f': this.y = Math.min(n, HEIGHT) - 1; this.x = Math.min(values[1] || 1, WIDTH) - 1; break
      case 'A': this.y = Math.max(0, this.y - n); this.x = col; break
      case 'B': this.y = Math.min(HEIGHT - 1, this.y + n); this.x = col; break
      case 'C': this.x = Math.min(WIDTH - 1, col + n); break
      case 'D': this.x = Math.max(0, col - n); break
      case 'G': this.x = Math.min(WIDTH, n) - 1; break
      case 'K':
        if (!values[0]) this.erase(this.y, col)
        else if (values[0] === 1) this.erase(this.y, 0, col + 1)
        else if (values[0] === 2) this.erase(this.y)
        else this.unsafe = true
        break
      case 'J':
        if (!values[0] || values[0] === 2) {
          const start = values[0] === 2 ? 0 : this.y
          for (let r = start; r < HEIGHT; r++) this.erase(r, !values[0] && r === start ? col : 0)
        } else this.unsafe = true
        break
      case 'm':
        for (let i = 0; i < values.length; i++) {
          const v = values[i]
          if (v === 38 || v === 48 || v === 58) {
            if (values[i+1] === 5) i += 2
            else if (values[i+1] === 2) i += 4
          } else if (v === 7) this.inverse = true
          else if (v === 0 || v === 27) this.inverse = false
        }
        break
      default: this.unsafe = true
    }
  }
  private collect(ch: string, max: number) {
    if (this.sequence.length < max) this.sequence += ch
    else this.oversized = true
  }
  feed(text: string) {
    for (const ch of text) {
      if (this.mode === 'osc' || this.mode === 'oscEsc') {
        if (ch === '\x07' || (this.mode === 'oscEsc' && ch === '\\')) {
          if (this.oversized) this.unsafe = true
          else if (this.sequence.startsWith('8;')) {
            const match = /^8;[\w=.:,-]*;([^\x00-\x20\x7f]*)$/.exec(this.sequence)
            if (match) this.link = match[1] || undefined
            else this.unsafe = true
          } else if (!/^(?:0|1|2|10|11|7501);/.test(this.sequence)) this.unsafe = true
          this.mode = 'text'; this.sequence = ''
        } else if (ch === '\x1b') this.mode = 'oscEsc'
        else { if (this.mode === 'oscEsc') this.oversized = true; this.mode = 'osc'; this.collect(ch, 8192) }
        continue
      }
      if (ch === '\x1b') { this.mode = 'esc'; this.sequence = ''; this.oversized = false; continue }
      if (this.mode === 'esc') {
        if (ch === '[') this.mode = 'csi'
        else if (ch === ']') this.mode = 'osc'
        else { this.mode = 'text'; this.unsafe = true }
        continue
      }
      if (this.mode === 'csi') {
        if (ch >= '@' && ch <= '~') {
          if (!this.oversized) this.csi(this.sequence, ch); else this.unsafe = true
          this.mode = 'text'; this.sequence = ''
        } else this.collect(ch, 128)
        continue
      }
      switch (ch) {
        case '\r': this.x = 0; break
        case '\n': this.x = Math.min(this.x, WIDTH - 1); this.down(); break
        case '\b': this.x = Math.max(0, Math.min(this.x, WIDTH - 1) - 1); break
        case '\t': this.x = Math.min(WIDTH - 1, (Math.floor(this.x / 8) + 1) * 8); break
        case '\x07': break
        default:
          if (ch < ' ' || /[\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u.test(ch)) { this.unsafe = true; break }
          const width = wide.test(ch) ? 2 : 1
          if (this.x + width > WIDTH) { this.x = 0; this.down() }
          const row = this.grid[this.y]!
          if (row.chars[this.x] === '' || row.chars[this.x + width] === '') this.erase(this.y,this.x,this.x + width)
          row.chars[this.x] = ch; row.links[this.x] = this.link
          row.inverse[this.x++] = this.inverse && ch.trim() ? 1 : 0
          if (width === 2) { row.chars[this.x] = ''; row.links[this.x] = undefined; row.inverse[this.x++] = 0 }
      }
    }
  }
  lines(): Line[] {
    const lines: Line[] = []
    for (const {chars, inverse, links} of this.grid) {
      const text = chars.join('').trim()
      if (!text) continue
      const destinations = new Set(chars.flatMap((ch,i) => ch.trim() ? [links[i]] : []))
      const link = destinations.size === 1 ? [...destinations][0] : false
      const highlighted = chars.every((ch,i)=>!ch.trim() || inverse[i] === 1)
      lines.push({text:highlighted && !marker.test(text) ? '❯ ' + text : text, link,...(link === false && destinations.size === 2 && destinations.has(undefined) && destinations.has(regionDoc) ? {mixedDoc:true as const} : {})})
    }
    return lines
  }
  rows() { return this.lines().map(l => l.text) }
}

// Only this grammar can issue an input capability. No raw PTY row is copied to a
// snapshot. Every visible non-chrome row must belong to the *same* recognized page.
const chrome = /^(?:[▄▀ ]+|Welcome to the Antigravity CLI\. You are currently not signed in\.|[\u2800-\u28ff](?:\s+Signing in\.\.\.)?|(?:↑\/↓ Navigate · )?enter (?:Select|Continue|Confirm|Submit)(?: · esc Back)?|(?:· )?esc Back)$/u
const prompt = /^(?:After authenticating, copy the code displayed in the browser and paste it below:|Paste the authorization code below:|Enter (?:the )?authorization code:)$/i
const placeholder = /^authorization code(?:\.\.\.|…|:)$/i
const selfAssign = /^Self[- ]assign (?:a license|this subscription) to your account\?$/i
const manual = /^Can't find your subscription\? Enter a Google Cloud project\.?$/i
const chat = /^(?:Type \/ to see available commands|Type \/help(?: for help)?|\? for shortcuts|Ask (?:me )?anything)[.!…]*$/i
const chatOrDanger = /(?:type \/|for shortcuts|ask (?:me )?anything|chat prompt|authorization|password|credential|secret|token|oauth|advanced sso|pay as you go|personal account|shell|command|prompt|https?:|www\.)/i

// Public installed Google OAuth client ID for the enterprise method in agy 1.5.20.
// An upstream client rotation fails closed until its official flow is verified.
const enterpriseClient = '884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com'
const scopeAllowlist = new Set(['openid', ...['cloud-platform','userinfo.email','userinfo.profile','cclog','experimentsandconfigs'].map(s=>'https://www.googleapis.com/auth/'+s)])
function businessUrl(candidate: string): boolean {
  if (!/^https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s<>"'\\#]+$/.test(candidate)) return false
  try {
    const u = new URL(candidate), q = u.searchParams
    if (new Set(q.keys()).size !== q.size || u.href !== candidate || [...q.keys()].some(k => !['client_id','redirect_uri','response_type','code_challenge','code_challenge_method','scope','state','access_type','prompt'].includes(k))) return false
    if ((q.has('access_type') && q.get('access_type') !== 'offline') || (q.has('prompt') && !/^(?:consent|select_account)(?: (?:consent|select_account))*$/.test(q.get('prompt')!))) return false
    const scope = (q.get('scope') ?? '').split(/\s+/)
    return q.get('client_id') === enterpriseClient && q.get('response_type') === 'code' && q.get('redirect_uri') === 'https://antigravity.google/oauth-callback'
      && q.get('code_challenge_method') === 'S256' && /^[A-Za-z0-9_-]{43}$/.test(q.get('code_challenge') ?? '')
      && /^[A-Za-z0-9_-]{16,128}$/.test(q.get('state') ?? '') && scope.includes('https://www.googleapis.com/auth/cloud-platform') && scope.every(s=>scopeAllowlist.has(s))
  } catch { return false }
}

export type MenuKind = 'initial' | 'continue' | 'billing' | 'subscription' | 'license' | 'region' | 'confirm'
type Item = { label: string; enter: boolean; manual?: boolean; projectId?: string; location?: string }
type Menu = { kind: MenuKind; rows: string[]; keys: LoginTerminalKey[]; items: Item[]; focus: number }
export type LoginPage = Menu | {kind:'auth'; url:string; echoed:boolean} | {kind:'project' | 'location' | 'self'} | {kind:'complete'; boundProject?:string}
const menuTitles: Record<MenuKind,string> = { initial:'Select login method:', continue:'Select Google Cloud sign-in method:', billing:'Select billing model:', subscription:'Select available subscription:', license:'Select subscription:', region:'Choose region:', confirm:'Self-assign a license to your account?' }
const titleKind = (row: string): MenuKind | undefined => {
  if (/^Select login method:$/i.test(row)) return 'initial'
  if (/^(?:Select )?Google Cloud sign-in method:$/i.test(row)) return 'continue'
  if (/^Select billing model:$/i.test(row)) return 'billing'
  if (/^Select (?:an? |available )subscription:$/i.test(row)) return 'subscription'
  if (row === 'Select subscription:') return 'license'
  if (/^(?:Choose|Select) (?:a )?(?:region|location):$/i.test(row)) return 'region'
  if (selfAssign.test(row)) return 'confirm'
}
function itemFor(kind: MenuKind, name: string): Item | undefined {
  const item = (label: string, enter = true): Item => ({label,enter})
  switch (kind) {
    case 'initial':
      if (/^(?:Google OAuth|Use a personal account)$/i.test(name)) return item('Google OAuth',false)
      if (name === 'Use a Google Cloud project') return item(name)
      break
    case 'continue':
      if (name === 'Continue with Google Cloud') return item(name)
      if (/^(?:Use advanced SSO config|Continue with Advanced SSO)$/i.test(name)) return item('Use advanced SSO config',false)
      break
    case 'billing':
      if (/^Subscriptions(?: [–-] use (?:a subscription|through subscription|(?:Antigravity(?: CLI)?|agy) through your Gemini subscription\.))?$/i.test(name)) return item('Subscriptions')
      if (/^Pay As You Go(?: [–-] (?:billed per use|Pay only for the tokens you use, billed through Gemini platform\.))?$/i.test(name)) return item('Pay As You Go',false)
      break
    case 'region': if (validateGcpLocation(name).ok) return {...item(name),location:name}; break
    case 'confirm': if (/^(?:Yes|No|Confirm|Cancel)$/i.test(name)) return item(name); break
    case 'subscription': case 'license': {
      if (kind === 'subscription' && manual.test(name)) return {...item("Can't find your subscription? Enter a Google Cloud project"),manual:true}
      const formatted = /^([^()]+) \(Project: ([a-z][a-z0-9-]*), Location: ([a-z]+)\)$/.exec(name)
      if (!formatted) return
      const project = validateGcpProjectId(formatted[2]), location = validateGcpLocation(formatted[3])
      if (!project.ok || !location.ok) return
      name = formatted[1]!
      // Numbered, human-readable display names only. Reject opaque IDs, markup,
      // token-like strings, URLs, control characters, or a pasted code echoed here.
      if (name === name.normalize('NFC') && /^[\p{L}\p{Nd}][\p{L}\p{Nd} -]{0,59}$/u.test(name)
        && /\p{L}/u.test(name) && !chatOrDanger.test(name) && !/(?:ya29|GOCSPX|AIza|eyJ|sk-|ghp-|github-pat-|AKIA|refresh|bearer|private key|api key|access key|type your|send a message)/i.test(name)
        && name.split(/[ -]+/).every(word => word.length <= 18 && !/\d{6}|(?=(?:.*[A-Z]){4})(?=(?:.*[a-z]){4})[A-Za-z\d]{12}/.test(word))) return {...item(name),projectId:project.value,location:location.value}
    }
  }
}
function menu(kind: MenuKind, body: string[]): Menu | undefined {
  const items: Item[] = []; let focus = -1, numbered: boolean | undefined
  const notice = kind === 'license' ? recording : kind === 'subscription' ? trust : undefined
  if (notice) {
    const end = body.findIndex(row => /^\d+\. |^[❯›>]/u.test(row))
    if (end <= 0 || compact(body.slice(0,end).join('')) !== compact(notice)) return
    body = body.slice(end)
  }
  for (const row of body) {
    const active = marker.test(row), rest = row.replace(marker,''), n = /^(\d{1,2})\. (.+)$/.exec(rest)
    if ((numbered !== undefined && numbered !== !!n) || (n && Number(n[1]) !== items.length+1)) return
    numbered = !!n
    if ((kind === 'subscription' || kind === 'license') && !numbered) return
    const option = itemFor(kind, n ? n[2]! : rest)
    if (!option || items.some(i => i.label === option.label && i.projectId === option.projectId && i.location === option.location)) return
    if (active) { if (focus !== -1) return; focus = items.length }
    items.push(option)
  }
  if (focus < 0 || !items.length || items.length > HEIGHT) return
  if (['initial','continue','billing'].includes(kind) && (items.length !== 2 || items.every(i=>i.enter))) return
  if (kind === 'subscription' && !items.at(-1)?.manual) return
  if (kind === 'confirm' && (items.length !== 2 || !items.some(i => /^(?:no|cancel)$/i.test(i.label)) || !items.some(i => /^(?:yes|confirm)$/i.test(i.label)))) return
  if ((kind === 'region' && items.length !== 3) || (kind === 'license' && items.length !== 1)) return
  const keys: LoginTerminalKey[] = []
  if (focus > 0) keys.push('up'); if (focus < items.length-1) keys.push('down'); if (items[focus]!.enter) keys.push('enter')
  return {kind, items, focus, keys, rows:[menuTitles[kind],...(notice ? [notice] : []),...items.map((i,k) => `${k === focus ? '❯ ' : '  '}${k+1}. ${i.label}${i.projectId ? ' · '+i.projectId : ''}${i.location && kind !== 'region' ? ' · '+i.location : ''}`)]}
}

// Shutdown evidence is intentionally distinct from an input capability. A native
// chat home can include a logo, project banner and assorted help text, none of
// which are ever projected. An unfinished licensing/login screen vetoes shutdown.
export function hasPendingLogin(text: string) {
  return /(?:not signed in|signing in|select (?:login|billing|(?:an? |available )?subscription)|sign-in method|Google OAuth|Use a Google Cloud project|advanced SSO|Continue with Google Cloud|Subscriptions\b|Pay As You Go|self[- ]assign|\bassign .{0,24}(?:license|subscription)|(?:select|choose|enter|input|provide) .{0,24}(?:project|region|location)|authorization code|after authenticating|click here to authenticate|can't find your subscription)/i.test(text)
}
export function recognizePage(screen: EnterpriseScreen, submittedCode?: string): LoginPage | undefined {
  if (screen.incomplete) return
  const lines = screen.lines().filter(l => l.link !== undefined || !chrome.test(l.text))
  if (!lines.length) return
  // Native region help can wrap or be OSC8-linked. Only remove the exact static
  // footer with the official documentation target, never release a clickable link.
  if (titleKind(lines[0]!.text) === 'region') {
    const i = lines.findIndex(l=>l.text.startsWith('For a full list of available locations'))
    if (i > 0 && compact(lines.slice(i).map(l=>l.text).join('')) === compact(regionHelp)
      && lines.slice(i).every(l=>l.link === undefined || l.link === regionDoc || l.mixedDoc)) lines.splice(i)
  }
  if (lines.some(l => l.link !== undefined)) {
    const links = new Set(lines.flatMap(l => typeof l.link === 'string' ? [l.link] : []))
    if (links.size !== 1) return
    const [url] = links
    if (!url || !businessUrl(url)) return
    let seenPrompt = false, seenLink = false, seenField = false, echoLength = 0, ended = false
    for (const l of lines) {
      if (l.link === url && !seenPrompt && (url.includes(l.text) || /^(?:Open Google|→ Click here to authenticate)$/.test(l.text))) seenLink = true
      else if (l.link !== undefined) return
      else if (!seenPrompt && /^─{2,240}$/.test(l.text)) continue
      else if (!seenLink && l.text === 'Open the URL below in your browser:') continue
      else if (seenLink && !seenPrompt && l.text === 'Copy and paste the URL or click on the link below:') continue
      else if (prompt.test(l.text) && seenLink && !seenPrompt) seenPrompt = true
      else if (seenPrompt && !seenField && placeholder.test(l.text.replace(marker,''))) seenField = true
      else if (seenField && l.text === 'shift+up/down Navigate' && !ended) ended = true
      else if (seenPrompt && submittedCode && !ended && (!seenField || echoLength)) {
        // Native 1.5.20 wraps a long code across 236-column text-input rows.
        // Compare slices of the submitted value, never join/log a transcript.
        const fragment = l.text.replace(marker,'')
        if (!fragment || !submittedCode.startsWith(fragment,echoLength)) return
        echoLength += fragment.length; seenField = true
      }
      else return
    }
    return seenField ? {kind:'auth',url,echoed:!!submittedCode && echoLength === submittedCode.length} : undefined
  }
  const rows = lines.map(l=>l.text)
  if (submittedCode && rows.some(r=>r.includes(submittedCode))) return
  const logoPrefix = /^[▄▀\s│┃]*/u
  const banner = rows.map(row=>row.replace(logoPrefix,'').trim())
  const projects = banner.map(r=>/^GCP Project: ([a-z][a-z0-9-]+)$/.exec(r)?.[1]).filter(Boolean)
  const boundProject = projects.length === 1 && validateGcpProjectId(projects[0]).ok && banner.some(r=>/^Antigravity CLI(?:\s+\(?v?\d[\d.]*\)?)?$/i.test(r)) ? projects[0] : undefined
  if (boundProject || rows.some(row=>chat.test(row.replace(/^[│┃]\s*|\s*[│┃]$/gu,'').replace(marker,'').trim()))) {
    return hasPendingLogin(screen.rows().join('\n')) ? undefined : {kind:'complete',boundProject}
  }
  const first = rows[0]!
  if (first === 'Provide Google Cloud project:' && rows.at(-1) === 'No licenses found. Please enter project ID manually.') rows.pop()
  if (first === 'Provide Google Cloud project:' && rows.at(-1)?.replace(marker,'') === 'my-gcp-project') {
    const help = compact(rows.slice(1,-1).join(''))
    if (['Antigravity','Antigravity CLI','agy'].some(product => help === compact(`Your ${product} use will be associated with provided project.`+projectTrust))) return {kind:'project'}
  }
  if (rows.length === 1) {
    if (/^(?:Enter|Input|Provide) (?:a |your )?(?:Google Cloud |GCP )?project ID:$/i.test(first)) return {kind:'project'}
    if (/^Enter (?:the |a )?(?:region|location):$/i.test(first)) return {kind:'location'}
    if (selfAssign.test(first.replace(/ \[y\/n\]$/i,'')) && / \[y\/n\]$/i.test(first)) return {kind:'self'}
  }
  const kind = titleKind(first)
  return kind ? menu(kind,rows.slice(1)) : undefined
}
