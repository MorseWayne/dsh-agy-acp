// Bounded VT surface matching the relay's TIOCSWINSZ. No scrollback or transcript.
const HEIGHT = 40, WIDTH = 240
const blank = () => ({ chars: Array<string>(WIDTH).fill(' '), inverse: new Uint8Array(WIDTH) })

export class EnterpriseScreen {
  private grid = Array.from({length: HEIGHT}, blank)
  private x = 0
  private y = 0
  private inverse = false
  private mode: 'text' | 'esc' | 'csi' | 'osc' | 'oscEsc' = 'text'
  private sequence = ''
  private oversized = false
  readonly links: string[] = []
  get incomplete() { return this.mode !== 'text' }

  reset() {
    this.grid = Array.from({length: HEIGHT}, blank)
    this.x = this.y = 0; this.inverse = false; this.links.length = 0
    this.mode = 'text'; this.sequence = ''; this.oversized = false
  }
  private down() {
    if (this.y < HEIGHT - 1) this.y++
    else { this.grid.shift(); this.grid.push(blank()) }
  }
  private erase(row: number, from = 0, to = WIDTH) {
    this.grid[row]!.chars.fill(' ', from, to)
    this.grid[row]!.inverse.fill(0, from, to)
  }
  private csi(params: string, op: string) {
    if (params === '?1049' && (op === 'h' || op === 'l')) { this.reset(); return }
    if (!/^[\d;]*$/.test(params)) return // private modes, mouse reports, etc.
    const values = params.split(';').map(Number), n = values[0] || 1
    const col = Math.min(this.x, WIDTH - 1) // WIDTH denotes a pending autowrap
    switch (op) {
      case 'H': case 'f': this.y = Math.min(n, HEIGHT) - 1; this.x = Math.min(values[1] || 1, WIDTH) - 1; break
      case 'A': this.y = Math.max(0, this.y - n); this.x = col; break
      case 'B': this.y = Math.min(HEIGHT - 1, this.y + n); this.x = col; break
      case 'C': this.x = Math.min(WIDTH - 1, col + n); break
      case 'D': this.x = Math.max(0, col - n); break
      case 'G': this.x = Math.min(WIDTH, n) - 1; break
      case 'K':
        if (!values[0]) this.erase(this.y, col)
        if (values[0] === 1) this.erase(this.y, 0, col + 1)
        if (values[0] === 2) this.erase(this.y)
        break
      case 'J':
        if (!values[0] || values[0] === 2) {
          const start = values[0] === 2 ? 0 : this.y
          for (let r = start; r < HEIGHT; r++) this.erase(r, !values[0] && r === start ? col : 0)
          if (values[0] === 2 || (start === 0 && col === 0)) this.links.length = 0
        }
        break
      case 'm':
        for (let i = 0; i < values.length; i++) {
          const v = values[i]
          if (v === 38 || v === 48 || v === 58) { // indexed/RGB operands aren't SGR attributes
            if (values[i+1] === 5) i += 2
            else if (values[i+1] === 2) i += 4
          } else if (v === 7) this.inverse = true
          else if (v === 0 || v === 27) this.inverse = false
        }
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
          const link = !this.oversized && /^8;[^;]*;(https:\/\/[^\x00-\x20\x7f]+)$/.exec(this.sequence)?.[1]
          if (link && !this.links.includes(link)) { this.links.push(link); if (this.links.length > 8) this.links.shift() }
          this.mode = 'text'; this.sequence = ''
        } else if (ch === '\x1b') this.mode = 'oscEsc'
        else { if (this.mode === 'oscEsc') this.oversized = true; this.mode = 'osc'; this.collect(ch, 16_384) }
        continue
      }
      if (ch === '\x1b') { this.mode = 'esc'; this.sequence = ''; this.oversized = false; continue }
      if (this.mode === 'esc') { this.mode = ch === '[' ? 'csi' : ch === ']' ? 'osc' : 'text'; continue }
      if (this.mode === 'csi') {
        if (ch >= '@' && ch <= '~') { if (!this.oversized) this.csi(this.sequence, ch); this.mode = 'text'; this.sequence = '' }
        else this.collect(ch, 128)
        continue
      }
      switch (ch) {
        case '\r': this.x = 0; break
        case '\n': this.x = Math.min(this.x, WIDTH - 1); this.down(); break
        case '\b': this.x = Math.max(0, Math.min(this.x, WIDTH - 1) - 1); break
        case '\t': this.x = Math.min(WIDTH - 1, (Math.floor(this.x / 8) + 1) * 8); break
        default:
          if (ch < ' ' || ch === '\x7f') break
          if (this.x >= WIDTH) { this.x = 0; this.down() }
          this.grid[this.y]!.chars[this.x] = ch
          this.grid[this.y]!.inverse[this.x++] = this.inverse && ch.trim() ? 1 : 0
      }
    }
  }
  rows(): string[] {
    const lines = []
    for (const {chars, inverse} of this.grid) {
      const line = chars.join('').trim().replace(/^[│┃]\s*|\s*[│┃]$/gu, '').trim()
      if (line) lines.push(inverse.includes(1) && !/^[❯›>→»●◉▸▶]|^\(\*\)/u.test(line) ? '❯ ' + line : line)
    }
    return lines
  }
}
