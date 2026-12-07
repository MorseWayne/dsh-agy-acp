// Pure, platform-neutral (Node + Browser) helpers for classifying and projecting
// Antigravity ACP mirrored tool calls (`agy_acp_tool`) into structured UI cards.

export type MirrorToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'fetch' | 'other'

export interface MirrorLocation {
  path: string
  line?: number
}

export interface MirrorFileDiff {
  path: string
  oldText: string | null
  newText: string
}

export interface MirrorReadLine {
  number: number
  text: string
}

export interface MirrorReadCardData {
  path: string
  offset: number
  lines: MirrorReadLine[]
  totalLines: number
  lang?: string
}

export interface MirrorSearchMatch {
  lineNumber: number
  line: string
}

export interface MirrorSearchFileGroup {
  path: string
  matches: MirrorSearchMatch[]
}

export type MirrorSearchCardData =
  | { shape: 'matches'; files: MirrorSearchFileGroup[]; truncated: boolean; total: number }
  | { shape: 'paths'; paths: string[]; truncated: boolean; total: number }

export interface MirrorWebSource {
  url: string
  title?: string
  snippet?: string
  publishedAt?: string
}

export interface MirrorStepItem {
  title: string
  status: 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed'
}

export interface MirrorAcpContentEntryLike {
  type?: string
  content?: { type?: string; text?: string }
  path?: string
  oldText?: string | null
  newText?: string
}

export const TERMINAL_TOOL_NAMES = new Set([
  'run_command',
  'bash',
  'shell',
  'execute_command',
  'terminal',
  'command_status',
])

export const EDIT_TOOL_NAMES = new Set([
  'edit_file',
  'edit',
  'write_file',
  'write',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
])

export const WRITE_TOOL_NAMES = new Set(['write_file', 'write', 'write_to_file'])
export const READ_TOOL_NAMES = new Set(['read_file', 'read', 'view_file', 'view_file_outline', 'view_code_item'])
export const SEARCH_TOOL_NAMES = new Set(['grep_search', 'grep', 'glob', 'find_by_name', 'list_dir', 'search_files'])
export const CONTENT_SEARCH_TOOL_NAMES = new Set(['grep_search', 'grep'])
export const PATH_SEARCH_TOOL_NAMES = new Set(['glob', 'find_by_name', 'list_dir', 'search_files'])
export const FETCH_TOOL_NAMES = new Set(['search_web', 'web_search', 'web_fetch', 'read_url_content'])
export const WEB_SEARCH_TOOL_NAMES = new Set(['search_web', 'web_search'])
export const WEB_FETCH_TOOL_NAMES = new Set(['web_fetch', 'read_url_content'])
export const DELETE_TOOL_NAMES = new Set(['delete_file', 'remove_file'])
export const MOVE_TOOL_NAMES = new Set(['move_file', 'rename_file'])
export const STEPS_TOOL_NAMES = new Set(['update_steps', 'todo_write'])
export const SUBAGENT_TOOL_NAMES = new Set([
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'send_message',
  'swarm',
  'run_workflow',
])
export const SCHEDULE_TOOL_NAMES = new Set(['schedule'])
export const TASK_TOOL_NAMES = new Set(['manage_task'])

const EXT_TO_LANG: Record<string, string> = {
  '.ts': 'ts',
  '.tsx': 'tsx',
  '.mts': 'ts',
  '.cts': 'ts',
  '.js': 'js',
  '.jsx': 'jsx',
  '.mjs': 'js',
  '.cjs': 'js',
  '.json': 'json',
  '.md': 'md',
  '.py': 'py',
  '.sh': 'sh',
  '.bash': 'sh',
  '.zsh': 'sh',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.css': 'css',
  '.scss': 'scss',
  '.html': 'html',
  '.xml': 'xml',
  '.go': 'go',
  '.rs': 'rs',
  '.java': 'java',
  '.kt': 'kt',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.hpp': 'cpp',
  '.sql': 'sql',
  '.rb': 'rb',
  '.php': 'php',
  '.swift': 'swift',
  '.vue': 'vue',
  '.svelte': 'svelte',
}

export const MAX_READ_CARD_LINES = 500
export const MAX_SEARCH_ITEMS = 200
export const MAX_WEB_SOURCES = 20
export const MAX_DIFF_FILES = 16

const RUNTIME_TIMESTAMP_LINE_RE = /^\s*(?:Created|Completed)\s+At:\s+\S/i

export function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

export function firstString(obj: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.length > 0) return val
  }
  return undefined
}

export function firstNumber(obj: Record<string, unknown> | null, keys: readonly string[]): number | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'number' && Number.isFinite(val)) return val
  }
  return undefined
}

export function normalizeMirrorToolName(tool?: string): string {
  return (tool ?? '').trim().toLowerCase()
}

export function inferLangFromPath(filePath: string): string | undefined {
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  const base = slash >= 0 ? filePath.slice(slash + 1) : filePath
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return undefined
  return EXT_TO_LANG[base.slice(dot).toLowerCase()]
}

export function classifyMirrorToolKind(tool?: string, rawKind?: string): MirrorToolKind {
  if (
    rawKind === 'read' ||
    rawKind === 'edit' ||
    rawKind === 'delete' ||
    rawKind === 'move' ||
    rawKind === 'search' ||
    rawKind === 'execute' ||
    rawKind === 'fetch' ||
    rawKind === 'other'
  ) {
    return rawKind
  }
  const name = normalizeMirrorToolName(tool)
  if (TERMINAL_TOOL_NAMES.has(name)) return 'execute'
  if (EDIT_TOOL_NAMES.has(name)) return 'edit'
  if (READ_TOOL_NAMES.has(name)) return 'read'
  if (SEARCH_TOOL_NAMES.has(name)) return 'search'
  if (FETCH_TOOL_NAMES.has(name)) return 'fetch'
  if (DELETE_TOOL_NAMES.has(name)) return 'delete'
  if (MOVE_TOOL_NAMES.has(name)) return 'move'
  return 'other'
}

export function extractMirrorFilePath(
  input: Record<string, unknown> | null,
  locations?: readonly MirrorLocation[],
): string | undefined {
  return (
    firstString(input, [
      'Path',
      'TargetFile',
      'target_file',
      'AbsolutePath',
      'absolute_path',
      'file_path',
      'filePath',
      'path',
      'File',
      'file',
      'DirectoryPath',
      'SearchPath',
    ]) ?? locations?.[0]?.path
  )
}

export function extractCommandFromInput(input: Record<string, unknown> | null): string | undefined {
  return firstString(input, ['CommandLine', 'command_line', 'commandLine', 'command', 'cmd', 'script'])
}

export function extractCwdFromInput(input: Record<string, unknown> | null): string | undefined {
  return firstString(input, ['Cwd', 'WorkingDirectory', 'working_dir', 'workingDir', 'cwd', 'workdir', 'workingDirectory'])
}

export function extractCommandDescription(
  input: Record<string, unknown> | null,
  title?: string,
  command?: string,
): string | undefined {
  const fromInput = firstString(input, ['Description', 'description', 'toolSummary'])
  if (fromInput) return fromInput
  if (title && title !== command) return title
  return undefined
}

/** Extracts ACP standard `content: [{ type: 'diff', path, oldText, newText }]` entries. */
export function extractAcpContentDiffs(content?: readonly MirrorAcpContentEntryLike[]): MirrorFileDiff[] {
  if (!Array.isArray(content) || content.length === 0) return []
  const diffs: MirrorFileDiff[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object' || item.type !== 'diff') continue
    if (typeof item.path !== 'string' || item.path.trim() === '') continue
    if (typeof item.newText !== 'string') continue
    const oldText = typeof item.oldText === 'string' ? item.oldText : null
    diffs.push({ path: item.path, oldText, newText: item.newText })
    if (diffs.length >= MAX_DIFF_FILES) break
  }
  return diffs
}

export function isMirrorEdit(tool?: string, kind?: string): boolean {
  return kind === 'edit' || EDIT_TOOL_NAMES.has(normalizeMirrorToolName(tool))
}

export function editChunks(input: Record<string, unknown> | null): unknown[] | undefined {
  const chunks = input?.Edits ?? input?.ReplacementChunks ?? input?.replacement_chunks ?? input?.chunks
  return Array.isArray(chunks) ? chunks : undefined
}

function stringField(input: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) if (typeof input[key] === 'string') return input[key]
  return undefined
}

const TARGET_KEYS = ['Target', 'TargetContent', 'target_content', 'oldText', 'old_string']
const REPLACEMENT_KEYS = ['Replacement', 'ReplacementContent', 'replacement_content', 'newText', 'new_string']
const WRITE_KEYS = ['Content', 'CodeContent', 'code_content', 'content']

export function editLineRange(input: Record<string, unknown> | null): { start?: number; end?: number } {
  const start = input?.StartLine ?? input?.start_line
  const end = input?.EndLine ?? input?.end_line
  if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 1) return {}
  if (end === undefined) return { start }
  return typeof end === 'number' && Number.isSafeInteger(end) && end >= start ? { start, end } : {}
}

function editPair(input: Record<string, unknown> | null, chunk: boolean) {
  if (!input) return
  const replacement = stringField(input, REPLACEMENT_KEYS)
  const target = stringField(input, TARGET_KEYS)
  // A top-level replacement may be a whole-file overwrite. A chunk needs both sides.
  if (replacement !== undefined && (!chunk || target !== undefined)) {
    return { oldText: target ?? null, newText: replacement }
  }
  if (!chunk) {
    const content = stringField(input, WRITE_KEYS)
    if (content !== undefined) return { oldText: null, newText: content }
  }
}

/** Keep the source index with each valid pair so malformed siblings cannot shift line hints. */
export function editSegments(input: Record<string, unknown> | null, tool?: string) {
  const chunks = editChunks(input)
  const records = chunks ? chunks.slice(0, 32) : [input]
  return records.flatMap((value, index) => {
    const rec = asRecord(value)
    const pair = editPair(rec, Boolean(chunks)) ??
      (!chunks && WRITE_TOOL_NAMES.has(normalizeMirrorToolName(tool)) && (rec?.EmptyFile === true || rec?.empty_file === true)
        ? { oldText: null, newText: '' } : undefined)
    return pair ? [{ ...pair, index, ...editLineRange(rec) }] : []
  })
}

/** Count only validated pairs. Never scan an unbounded raw ACP list to produce a label. */
export function editSegmentCount(input: Record<string, unknown> | null, tool?: string): number | undefined {
  const chunks = editChunks(input)
  if (!chunks) return editSegments(input, tool).length || undefined
  if (chunks.length > 512) return undefined
  const valid = chunks.reduce<number>((count, item) => count + (editPair(asRecord(item), true) ? 1 : 0), 0)
  return valid || (chunks.length === 0 ? 0 : undefined)
}

export function extractInputFileDiffs(
  tool: string | undefined,
  input: Record<string, unknown> | null,
  locations?: readonly MirrorLocation[],
  kind?: string,
): MirrorFileDiff[] {
  const path = extractMirrorFilePath(input, locations)
  if (!path || !isMirrorEdit(tool, kind)) return []
  return editSegments(input, tool).map(({ oldText, newText }) => ({ path, oldText, newText }))
}

export function proposedEditLabel(path: string | undefined, line: number | undefined, count: unknown, zh: boolean): string {
  const target = path && line ? `${path}:${line}` : path
  const segments = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
    ? (zh ? `${count} 段` : `${count} edit${count === 1 ? '' : 's'}`) : undefined
  return [zh ? '拟改' : 'Proposed edit', target, segments].filter(Boolean).join(' · ')
}

function excerpt(text: string, start: number, end: number): string {
  const left = start === 0 ? 0 : Math.max(start - 100, text.lastIndexOf('\n', start - 1) + 1)
  const newline = text.indexOf('\n', end)
  const right = Math.min(text.length, end + 100, newline < 0 ? text.length : newline)
  const span = text.slice(left, right)
  const sample = span.length <= 480 ? span : span.slice(0, 240) + ' … ' + span.slice(-240)
  return (left > 0 ? '… ' : '') + sample.toWellFormed() + (right < text.length ? ' …' : '')
}

export function formatDiffExcerpt({ path, oldText, newText }: MirrorFileDiff, head = 0, tail = 0, line?: number): string {
  const parts = [path + (line ? `:${line}` : '')]
  if (oldText !== null) parts.push('Before | ' + excerpt(oldText, head, oldText.length - tail))
  parts.push('After  | ' + excerpt(newText, head, newText.length - tail))
  return parts.join('\n')
}

/** Excerpts from inputs and legacy metadata have no independent completion/offset evidence. */
export function recordedDiffPreview(diffs: readonly MirrorFileDiff[], more = false): string | undefined {
  const parts: string[] = []
  let remaining = 2048
  for (const diff of diffs.slice(0, 8)) {
    const path = diff.path.length <= 240 ? diff.path : '…' + diff.path.slice(-120)
    const part = formatDiffExcerpt({ ...diff, path })
    if (remaining < 100) break
    parts.push(part.length <= remaining ? part : part.slice(0, remaining).toWellFormed() + ' …')
    remaining -= part.length + 1
  }
  if (parts.length < diffs.length || more) parts.push('… additional edits omitted')
  return parts.length ? parts.join('\n') : undefined
}

export function inputEditPreview(tool: string | undefined, input: Record<string, unknown> | null,
  locations: readonly MirrorLocation[] | undefined, kind?: string): string | undefined {
  if (!isMirrorEdit(tool, kind) || input?.bodyOmitted === true) return
  const path = extractMirrorFilePath(input, locations) ?? ''
  const diffs = editSegments(input, tool).map(({ oldText, newText }) => ({ path, oldText, newText }))
  return recordedDiffPreview(diffs, (editChunks(input)?.length ?? 0) > 32)
}

export function unknownEditReceipt(output: string): boolean {
  return output.startsWith('Tool result unknown: no final execution receipt is available.') ||
    output.startsWith('Aborted waiting for tool completion.')
}

export function skipLeadingRuntimeTimestamps(lines: readonly string[]): number {
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    if (line.trim() === '' || RUNTIME_TIMESTAMP_LINE_RE.test(line)) {
      i++
      continue
    }
    break
  }
  return i
}

/** Only a terminal tool's structured status is execution evidence; another tool's `code` need not be an exit code. */
export function structuredTerminalExitCode(call: { name?: string; kind?: string; rawOutput?: unknown }): number | undefined {
  if (call.kind !== 'execute' && !TERMINAL_TOOL_NAMES.has(normalizeMirrorToolName(call.name))) return undefined
  const code = firstNumber(asRecord(call.rawOutput), ['exit_code', 'exitCode', 'code'])
  return code !== undefined && Number.isInteger(code) ? code : undefined
}

/** Extracts exit code from agy command output header like `Command exited with code 0.` */
export function extractExitCodeFromText(text: string): number | undefined {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const start = skipLeadingRuntimeTimestamps(lines)
  for (let i = start; i < Math.min(lines.length, start + 6); i++) {
    const m = /^\s*Command exited with code\s+(-?\d+)\.?\s*$/i.exec(lines[i] ?? '')
    if (m) {
      const code = Number(m[1])
      if (Number.isInteger(code)) return code
    }
  }
  const tail = /\n\[exit code:\s*(-?\d+)\]\s*$/i.exec(text)
  if (tail) {
    const code = Number(tail[1])
    if (Number.isInteger(code)) return code
  }
  return undefined
}

/** Strips agy runtime command preamble (`Created At:` / `Completed At:` / `Command exited with code N.` / `Command output:`) for clean terminal cards. */
export function cleanTerminalOutputText(text: string): string {
  const raw = text.replace(/\r\n/g, '\n')
  const lines = raw.split('\n')
  let idx = skipLeadingRuntimeTimestamps(lines)
  let strippedHeader = idx > 0

  if (idx < lines.length && /^\s*Command exited with code\s+-?\d+\.?\s*$/i.test(lines[idx] ?? '')) {
    idx++
    strippedHeader = true
    while (idx < lines.length && (lines[idx] ?? '').trim() === '') idx++
  }

  if (strippedHeader && idx < lines.length) {
    const cur = (lines[idx] ?? '').trim()
    if (/^Command output:\s*$/i.test(cur)) {
      idx++
    } else if (/^No output from the command\.?\s*$/i.test(cur)) {
      return ''
    }
  }

  let body = strippedHeader ? lines.slice(idx).join('\n') : raw
  body = body.replace(/\n\[exit code:\s*(?:-?\d+|null)\]\s*$/i, '')
  if (body.trim() === '(no output)') return ''
  return body
}

export function parseReadOutputData(
  filePath: string,
  outputText: string,
  offsetHintRaw?: number,
): MirrorReadCardData | null {
  if (!filePath || !outputText || outputText === '(no output)') return null

  const rawLines = outputText.replace(/\r\n/g, '\n').split('\n')
  let startIdx = skipLeadingRuntimeTimestamps(rawLines)
  let totalLinesHint: number | undefined
  let offsetHint = offsetHintRaw !== undefined && Number.isFinite(offsetHintRaw) && offsetHintRaw >= 1
    ? Math.floor(offsetHintRaw)
    : 1

  const headerMatch = /^\s*Showing lines\s+(\d+)\s*(?:to|-)\s*(\d+)\s+of\s+(\d+)/i.exec(rawLines[startIdx] ?? '')
  if (headerMatch) {
    offsetHint = Math.max(1, Number(headerMatch[1]))
    totalLinesHint = Math.max(1, Number(headerMatch[3]))
    startIdx++
  }

  const bodyLines = rawLines.slice(startIdx)
  if (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === '') {
    bodyLines.pop()
  }
  if (bodyLines.length === 0) return null

  const numberedRe = /^\s*(\d+)(?::\s?|\t|\s*\|\s?)(.*)$/
  const nonEmptyCount = bodyLines.filter(l => l.trim() !== '').length
  const numberedMatches = bodyLines.map(l => numberedRe.exec(l))
  const numberedHitCount = numberedMatches.filter(Boolean).length
  const isNumbered = nonEmptyCount > 0 && numberedHitCount >= Math.ceil(nonEmptyCount * 0.8)

  const parsed: MirrorReadLine[] = []
  let runningLine = offsetHint
  for (let i = 0; i < bodyLines.length && parsed.length < MAX_READ_CARD_LINES; i++) {
    const m = isNumbered ? numberedMatches[i] : null
    if (m) {
      const n = Math.max(1, Number(m[1]))
      runningLine = n + 1
      parsed.push({ number: n, text: m[2] ?? '' })
    } else {
      parsed.push({ number: runningLine++, text: bodyLines[i]! })
    }
  }
  if (parsed.length === 0) return null

  const offset = parsed[0]!.number
  const totalLines = Math.max(totalLinesHint ?? 0, offset + bodyLines.length - 1)
  const lang = inferLangFromPath(filePath)

  return {
    path: filePath,
    offset,
    lines: parsed,
    totalLines,
    ...(lang ? { lang } : {}),
  }
}

export function parseSearchOutputData(
  tool: string | undefined,
  kind: MirrorToolKind,
  input: Record<string, unknown> | null,
  outputText: string,
): MirrorSearchCardData | null {
  if (kind !== 'search') return null
  if (!outputText || outputText === '(no output)') return null

  const name = normalizeMirrorToolName(tool)
  const hasQuery = Boolean(firstString(input, ['Query', 'query', 'Pattern', 'pattern']))

  if (CONTENT_SEARCH_TOOL_NAMES.has(name) || (hasQuery && !PATH_SEARCH_TOOL_NAMES.has(name))) {
    const fileMap = new Map<string, MirrorSearchFileGroup>()
    let total = 0
    let retained = 0
    let truncated = false

    const rawLines = outputText.replace(/\r\n/g, '\n').split('\n')
    const lines = rawLines.slice(skipLeadingRuntimeTimestamps(rawLines))
    for (const raw of lines) {
      const line = raw.trimEnd()
      if (!line) continue
      if (/truncated|showing\s+\d+\s+of/i.test(line)) {
        truncated = true
        continue
      }
      const m = /^([^:\s][^:]*):(\d+):(.*)$/.exec(line)
      if (!m) continue
      const filePath = m[1]!
      const lineNumber = Number(m[2])
      if (!Number.isInteger(lineNumber) || lineNumber < 1) continue
      total++
      if (retained >= MAX_SEARCH_ITEMS) {
        truncated = true
        continue
      }
      let group = fileMap.get(filePath)
      if (!group) {
        group = { path: filePath, matches: [] }
        fileMap.set(filePath, group)
      }
      group.matches.push({ lineNumber, line: m[3] ?? '' })
      retained++
    }

    if (fileMap.size > 0) {
      return {
        shape: 'matches',
        files: [...fileMap.values()],
        truncated,
        total,
      }
    }
    return null
  }

  if (PATH_SEARCH_TOOL_NAMES.has(name) || kind === 'search') {
    const paths: string[] = []
    let truncated = false
    let total = 0

    const trimmed = outputText.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const p =
              typeof item === 'string'
                ? item.trim()
                : firstString(asRecord(item), ['path', 'Path', 'filePath', 'name', 'Name'])
            if (!p) continue
            total++
            if (paths.length < MAX_SEARCH_ITEMS) paths.push(p)
            else truncated = true
          }
        }
      } catch {
        // fall through to line parser
      }
    }

    if (paths.length === 0) {
      const rawLines = outputText.replace(/\r\n/g, '\n').split('\n')
      const pathLines = rawLines.slice(skipLeadingRuntimeTimestamps(rawLines))
      for (const raw of pathLines) {
        const line = raw.trim()
        if (!line) continue
        if (RUNTIME_TIMESTAMP_LINE_RE.test(line)) continue
        if (/truncated|more files|showing\s+\d+/i.test(line)) {
          truncated = true
          continue
        }
        if (line.length > 260 || /\s{2,}/.test(line)) continue
        total++
        if (paths.length < MAX_SEARCH_ITEMS) paths.push(line)
        else truncated = true
      }
    }

    if (paths.length > 0) {
      return {
        shape: 'paths',
        paths,
        truncated,
        total,
      }
    }
  }

  return null
}

export function parseWebSourcesFromText(text: string): MirrorWebSource[] {
  const sources: MirrorWebSource[] = []
  const seen = new Set<string>()
  const mdLinkRe = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g
  for (const m of text.matchAll(mdLinkRe)) {
    const title = m[1]?.trim()
    const url = m[2]?.trim()
    if (!url || seen.has(url)) continue
    seen.add(url)
    sources.push({ url, ...(title ? { title } : {}) })
    if (sources.length >= MAX_WEB_SOURCES) break
  }
  return sources
}

export function parseWebSourcesArray(raw: unknown): MirrorWebSource[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: MirrorWebSource[] = []
  for (const item of raw) {
    const rec = asRecord(item)
    const url = firstString(rec, ['url', 'Url', 'link', 'href'])
    if (!url) continue
    const title = firstString(rec, ['title', 'Title', 'name'])
    const snippet = firstString(rec, ['snippet', 'Snippet', 'summary', 'description'])
    const publishedAt = firstString(rec, ['publishedAt', 'published_at', 'date'])
    out.push({
      url,
      ...(title ? { title } : {}),
      ...(snippet ? { snippet } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    })
    if (out.length >= MAX_WEB_SOURCES) break
  }
  return out.length > 0 ? out : undefined
}

export function extractHttpStatusFromText(text: string): number | undefined {
  const m = /(?:^|\n)\s*(?:HTTP\/[\d.]+\s+|Status(?:\s+Code)?:\s*)([1-5]\d{2})\b/i.exec(text)
  if (!m) return undefined
  const n = Number(m[1])
  return Number.isInteger(n) && n >= 100 && n <= 599 ? n : undefined
}

export function extractStepsFromInput(input: Record<string, unknown> | null): MirrorStepItem[] | null {
  if (!input) return null
  const raw = input.steps ?? input.todos
  if (!Array.isArray(raw) || raw.length === 0) return null
  const out: MirrorStepItem[] = []
  for (const entry of raw) {
    const rec = asRecord(entry)
    if (!rec) continue
    const title = firstString(rec, ['title', 'content', 'activeForm', 'text'])
    if (!title) continue
    const rawStatus = typeof rec.status === 'string' ? rec.status.trim().toLowerCase() : 'pending'
    const status: MirrorStepItem['status'] =
      rawStatus === 'done' || rawStatus === 'completed'
        ? 'done'
        : rawStatus === 'in_progress' || rawStatus === 'running'
          ? 'in_progress'
          : rawStatus === 'skipped'
            ? 'skipped'
            : rawStatus === 'failed' || rawStatus === 'error'
              ? 'failed'
              : 'pending'
    out.push({ title, status })
  }
  return out.length > 0 ? out : null
}
