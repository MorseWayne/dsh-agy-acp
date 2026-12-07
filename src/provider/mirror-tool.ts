import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import type { AcpToolCallUpdate } from '../acp/protocol.ts'
import { copyBoundedText, sanitizeToolPayload } from '../acp/payload-bounds.ts'
import path from 'node:path'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  defineTool,
  type DiffCallView,
  type FileDiff,
  type FileLocation,
  type GenericCallView,
  type GenericResultView,
  type ReadResultView,
  type SearchResultView,
  type TerminalCallView,
  type TerminalResultView,
  type ToolCallKind,
  type ToolCallView,
  type ToolDefinition,
  type ToolResult,
  type ToolResultView,
  type WebFetchResultView,
  type WebResultView,
  type WebSearchResultView,
  type WebSource,
} from '@deepseek-ai/dsh-tools'
import {
  asRecord,
  classifyMirrorToolKind,
  editChunks,
  editLineRange,
  editSegmentCount,
  editSegments,
  isMirrorEdit,
  inputEditPreview,
  unknownEditReceipt,
  proposedEditLabel,
  extractAcpContentDiffs,
  extractCommandDescription,
  extractCommandFromInput,
  extractCwdFromInput,
  extractExitCodeFromText,
  extractHttpStatusFromText,
  extractMirrorFilePath,
  formatDiffExcerpt,
  recordedDiffPreview,
  firstNumber,
  firstString,
  MAX_DIFF_FILES,
  MAX_WEB_SOURCES,
  normalizeMirrorToolName,
  parseReadOutputData,
  parseSearchOutputData,
  parseWebSourcesArray,
  parseWebSourcesFromText,
  structuredTerminalExitCode,
  TERMINAL_TOOL_NAMES,
  WEB_FETCH_TOOL_NAMES,
  WEB_SEARCH_TOOL_NAMES,
} from '../common/mirror-presentation.ts'
import { MIRROR_TOOL_NAME } from '../common/types.ts'
import {
  normalizeLocations,
  type AcpRunStore,
  type MergedToolCall,
  type NormalizedLocation,
} from './run-store.ts'

export interface MirrorToolInput {
  run: string
  step: number
  toolCallId?: string
  tool?: string
  title?: string
  kind?: string
  input?: unknown
  locations?: NormalizedLocation[]
}

interface MirrorResultMeta {
  output?: string
  isError: boolean
  exitCode?: number
  signal?: string
  tool?: string
  title?: string
  kind?: string
  input?: unknown
  locations?: NormalizedLocation[]
  diffs?: FileDiff[]
  diffSource?: string
  diffPreview?: string
  proposedPreview?: string
  httpStatus?: number
  webSources?: WebSource[]
}

const COMPACT_INPUT_KEYS = [
  'CommandLine', 'command', 'cmd', 'script', 'command_line', 'commandLine',
  'Cwd', 'cwd', 'workdir', 'workingDirectory', 'working_dir',
  'Description', 'description', 'toolSummary',
  'Path', 'TargetFile', 'target_file', 'AbsolutePath', 'absolute_path', 'file_path', 'filePath', 'path', 'File', 'file', 'DirectoryPath', 'SearchPath',
  'StartLine', 'EndLine', 'offset', 'line', 'start_line', 'end_line',
  'Query', 'query', 'Pattern', 'pattern',
  'Url', 'url',
  'EmptyFile', 'empty_file',
] as const

const MAX_DISPLAY_INPUT_BYTES = 16 * 1024
const MAX_META_OUTPUT_BYTES = 64 * 1024
const MAX_META_DIFF_BYTES = 48 * 1024

export type LosslessJson =
  | string
  | number
  | boolean
  | null
  | LosslessJson[]
  | { [key: string]: LosslessJson }

function fitText(text: string, maxBytes: number, json = false): string {
  // Bound both the string inspected and its UTF-8/JSON wire representation.
  const size = (s: string) => Buffer.byteLength(json ? JSON.stringify(s) : s)
  let lo = 0, hi = Math.min(text.length, maxBytes)
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (size(text.slice(0, mid)) <= maxBytes) lo = mid
    else hi = mid - 1
  }
  return copyBoundedText(text.slice(0, lo).replace(/[\uD800-\uDBFF]$/u, ''))
}

/** Preserve small JSON; for oversized input retain only useful display fields. */
export function compactDisplayInput(raw: unknown, maxBytes = MAX_DISPLAY_INPUT_BYTES): LosslessJson | undefined {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 2) return undefined
  maxBytes = Math.min(maxBytes, 64 * 1024)
  const safe = sanitizeToolPayload(raw, { maxTotalText: maxBytes + 1, perStringLimit: maxBytes + 1 })
  if (safe === undefined) return undefined
  if (Buffer.byteLength(JSON.stringify(safe)) <= maxBytes) return safe as LosslessJson
  if (typeof raw === 'string') return fitText(raw, maxBytes, true)
  const rec = asRecord(safe)
  if (!rec) return undefined
  const compact: { [key: string]: LosslessJson } = {}
  for (const key of COMPACT_INPUT_KEYS) {
    const val = rec[key]
    if (typeof val === 'string') compact[key] = fitText(val, 1024, true)
    else if (typeof val === 'number' || typeof val === 'boolean') compact[key] = val
    if (Buffer.byteLength(JSON.stringify(compact)) > maxBytes) delete compact[key]
  }
  return Object.keys(compact).length ? compact : undefined
}

const EDIT_MIRROR_BYTES = 4096
const MAX_MIRROR_PATH_BYTES = 512

// rawInput/args here have already passed the ACP recording's node and text budgets.
export function largeEditPresentation(tc: MergedToolCall) {
  if (!isMirrorEdit(tc.name, tc.kind)) return
  const raw = tc.rawInput ?? tc.args
  if (raw === undefined || Buffer.byteLength(JSON.stringify(raw)) <= EDIT_MIRROR_BYTES) {
    // Even a small call can carry the entire body again in its title or repeated locations.
    let overhead = tc.title ? Buffer.byteLength(JSON.stringify(tc.title)) : 0
    for (const loc of tc.locations ?? []) {
      if (overhead > EDIT_MIRROR_BYTES) break
      overhead += Buffer.byteLength(JSON.stringify(loc))
    }
    if (overhead <= EDIT_MIRROR_BYTES) return
  }
  const input = asRecord(raw)
  const path = extractMirrorFilePath(input, tc.locations)
  // Never turn a shortened filename into a navigation target.
  const safePath = path && Buffer.byteLength(JSON.stringify(path)) <= MAX_MIRROR_PATH_BYTES &&
    !path.startsWith('[Earlier output truncated]') && !'[Earlier output truncated]\n\n'.startsWith(path) ? path : undefined
  const locations = tc.locations?.filter(loc => loc.path === safePath).slice(0, 4)
  const segments = editSegments(input, tc.name)
  const range = segments[0] ?? editLineRange(input)
  const line = locations?.[0]?.line ?? range.start
  const count = editChunks(input) ? tc.editChunkCount : editSegmentCount(input, tc.name)
  return {
    input: {
      bodyOmitted: true,
      ...(safePath ? { Path: safePath } : path ? { pathLabel: '…' + fitText(path.slice(-80), 192, true) } : {}),
      ...(safePath && line ? { StartLine: line } : {}),
      ...(safePath && line && range.end && range.end >= line ? { EndLine: range.end } : {}),
      ...(count !== undefined ? { editCount: count } : {}),
    },
    ...(locations?.length ? { locations } : {}),
  }
}

function classifyToolKind(tool?: string, rawKind?: string): ToolCallKind {
  return classifyMirrorToolKind(tool, rawKind)
}

function extractFilePath(input: Record<string, unknown> | null, locations?: readonly NormalizedLocation[]): string | undefined {
  return extractMirrorFilePath(input, locations)
}

const PRE_EDIT_FILE_MAX_BYTES = 1024 * 1024

interface WorkspaceIdentity { supplied: string; real: string; dev: number; ino: number }

function bindWorkspace(supplied?: string): WorkspaceIdentity | undefined {
  if (!supplied || !path.isAbsolute(supplied) || process.platform !== 'linux') return
  try {
    const real = realpathSync(supplied)
    const st = statSync(real)
    if (!st.isDirectory() || real === path.parse(real).root) return
    return { supplied, real, dev: st.dev, ino: st.ino }
  } catch { return }
}

function sameWorkspace(expected: WorkspaceIdentity): boolean {
  const now = bindWorkspace(expected.supplied)
  return now?.real === expected.real && now.dev === expected.dev && now.ino === expected.ino
}

/** Linux fd-backed verification: never follow a caller path outside the DSH workspace.
 * Without a trustworthy local root and descriptor path, do not open any target.
 * Presenters never call this function; a replay may already be post-edit. */
function readPreEditSnapshot(filePath: string, workspace?: WorkspaceIdentity): string | undefined {
  if (!workspace || !filePath || filePath.length > 4096 || !sameWorkspace(workspace)) return
  const { supplied: workspaceRoot, real: root } = workspace
  let fd: number | undefined
  try {
    const inRoot = (p: string): boolean => {
      const rel = path.relative(root, p)
      return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
    }
    const candidate = path.resolve(workspaceRoot, filePath)
    const relative = path.relative(workspaceRoot, candidate)
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return
    const real = realpathSync(candidate)
    if (!inRoot(real) || !lstatSync(candidate).isFile()) return
    // O_PATH pins even a racing special file without activating a device/FIFO.
    // Node does not export Linux O_PATH. Reopen only a verified regular inode.
    fd = openSync(real, 0x200000 /* Linux O_PATH */ | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    const handle = `/proc/self/fd/${fd}`
    if (!st.isFile() || st.nlink !== 1 || st.size > PRE_EDIT_FILE_MAX_BYTES || !inRoot(realpathSync(handle)) || !sameWorkspace(workspace)) return
    const dataFd = openSync(handle, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const buf = Buffer.alloc(st.size + 1)
      let n = 0
      while (n < buf.length) {
        const read = readSync(dataFd, buf, n, buf.length - n, n)
        if (!read) break
        n += read
      }
      const after = fstatSync(dataFd)
      if (n !== st.size || after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs || buf.subarray(0, n).includes(0)) return
      return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, n)).replaceAll('\r\n', '\n')
    } finally { closeSync(dataFd) }
  } catch { return } finally { if (fd !== undefined) closeSync(fd) }
}

function uniqueSnippetLine(text: string, snippet: string, from: number, to: number): number | undefined {
  if (!snippet || !Number.isSafeInteger(from) || from < 1 || to < from || (to !== Infinity && !Number.isSafeInteger(to))) return
  const needle = snippet.replaceAll('\r\n', '\n')
  let start = 0
  for (let line = 1; line < from; line++) {
    const nl = text.indexOf('\n', start)
    if (nl === -1) return
    start = nl + 1
  }
  let end = text.length
  if (to !== Infinity) {
    let at = start
    for (let line = from; line <= to; line++) {
      const nl = text.indexOf('\n', at)
      if (nl === -1) { at = text.length; break }
      at = nl + 1
    }
    end = at
  }
  const window = text.slice(start, end)
  const index = window.indexOf(needle)
  if (index < 0 || window.indexOf(needle, index + 1) !== -1 || (index && window[index - 1] !== '\n')) return
  const after = index + needle.length
  if (after !== window.length && !needle.endsWith('\n') && window[after] !== '\n') return
  let line = from
  for (let nl = window.indexOf('\n'); nl >= 0 && nl < index; nl = window.indexOf('\n', nl + 1)) line++
  return line
}

export function locateUniqueSnippetLine(filePath: string, snippet: string, from = 1, to = Infinity, workspaceRoot?: string): number | undefined {
  const text = readPreEditSnapshot(filePath, bindWorkspace(workspaceRoot))
  return text === undefined ? undefined : uniqueSnippetLine(text, snippet, from, to)
}

// DSH's FileDiff has no offset or completeness field. Keep excerpts as labelled text
// so host/client diff widgets cannot renumber them from 1 or compute misleading totals.
function projectAcpDiffs(frame: NonNullable<MergedToolCall['diffFrame']>): Pick<MirrorResultMeta, 'diffs' | 'diffPreview' | 'locations'> {
  const diffs = extractAcpContentDiffs(frame.entries)
  const incomplete = frame.incomplete
  if (!diffs.length) return {}
  const overflow = frame.entries.filter(c => c?.type === 'diff').length > diffs.length
  if (!incomplete && !overflow && diffs.every(d => Buffer.byteLength(JSON.stringify(d)) <= EDIT_MIRROR_BYTES) &&
      Buffer.byteLength(JSON.stringify(diffs)) <= MAX_META_DIFF_BYTES) return { diffs }

  const parts: string[] = []
  let budget = MAX_META_DIFF_BYTES - 128
  let firstLocation: FileLocation | undefined
  for (const { path, oldText, newText } of diffs) {
    let head = 0
    let tail = 0
    let line: number | undefined
    if (!incomplete && oldText !== null) {
      const limit = Math.min(oldText.length, newText.length)
      while (head < limit && oldText.charCodeAt(head) === newText.charCodeAt(head)) head++
      while (tail < limit - head && oldText.charCodeAt(oldText.length - tail - 1) === newText.charCodeAt(newText.length - tail - 1)) tail++
      if (head !== oldText.length || head !== newText.length) {
        line = 1
        for (let at = newText.indexOf('\n'); at >= 0 && at < head; at = newText.indexOf('\n', at + 1)) line++
      }
    }
    // For ingress-clipped strings only the retained text is known. Never infer an offset.
    const pathLabel = path.length <= 512 ? path : '…' + path.slice(-120)
    if (!parts.length && path === pathLabel && !incomplete) firstLocation = { path, ...(line ? { line } : {}) }
    const part = formatDiffExcerpt({ path: pathLabel, oldText, newText }, head, tail, line)
    budget -= Buffer.byteLength(JSON.stringify(part)) + 4
    if (budget < 0) break
    parts.push(part)
  }
  if (overflow || parts.length < diffs.length) parts.push('… additional diffs omitted')
  const heading = incomplete ? 'Incomplete ACP diff · retained excerpts only' : 'ACP diff excerpt · surrounding text omitted'
  return { diffPreview: [heading, ...parts].join('\n'), ...(firstLocation ? { locations: [firstLocation] } : {}) }
}

function parseMetaDiffs(raw: unknown): FileDiff[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: FileDiff[] = []
  for (const item of raw.slice(0, MAX_DIFF_FILES)) {
    const rec = asRecord(item)
    if (!rec || typeof rec.path !== 'string' || !rec.path) continue
    if (rec.oldText !== null && typeof rec.oldText !== 'string') continue
    if (typeof rec.newText !== 'string') continue
    out.push({ path: rec.path, oldText: rec.oldText, newText: rec.newText })
  }
  return out.length > 0 ? out : undefined
}

/** Run once on sanitized start-frame input, before storing mirror locations. */
export function createPreEditLocator(workspaceRoot?: string, includeEditsArray = true): (tc: AcpToolCallUpdate) => NormalizedLocation[] | undefined {
  const workspace = bindWorkspace(workspaceRoot)
  return tc => !includeEditsArray && Array.isArray(asRecord(tc.rawInput ?? tc.args)?.Edits)
    ? undefined : captureLocations(tc, workspace)
}

export function capturePreEditLocations(tc: AcpToolCallUpdate, workspaceRoot?: string): NormalizedLocation[] | undefined {
  return captureLocations(tc, bindWorkspace(workspaceRoot))
}

function captureLocations(tc: AcpToolCallUpdate, workspace?: WorkspaceIdentity): NormalizedLocation[] | undefined {
  if (tc.sessionUpdate !== 'tool_call' || tc.status === 'completed' || tc.status === 'failed' ||
      !isMirrorEdit(tc.name, tc.kind)) return
  const input = asRecord(tc.rawInput ?? tc.args)
  const filePath = extractFilePath(input, tc.locations)
  if (!filePath) return
  const segments = editSegments(input, tc.name)
  if (!segments.some(d => d.oldText)) return
  const text = readPreEditSnapshot(filePath, workspace)
  const locations = segments.map(({ oldText, start, end, index }) => {
    const exact = oldText && text !== undefined ? uniqueSnippetLine(text, oldText, start ?? 1, end ?? Infinity) : undefined
    const hint = tc.locations?.[index]?.path === filePath ? tc.locations[index]?.line : undefined
    const line = exact ?? hint ?? start
    return { path: filePath, ...(line && Number.isSafeInteger(line) && line >= 1 ? { line } : {}) }
  })
  return locations.some(loc => loc.line) ? locations : undefined
}

function buildTerminalCallView(args: MirrorToolInput): TerminalCallView | null {
  const name = normalizeMirrorToolName(args.tool)
  const input = asRecord(args.input)
  const command = extractCommandFromInput(input)
  const isTerminal = TERMINAL_TOOL_NAMES.has(name) || args.kind === 'execute'
  if (!isTerminal || !command) return null

  const cwd = extractCwdFromInput(input)
  const description = extractCommandDescription(input, args.title, command)

  return {
    card: 'terminal',
    title: command,
    ...(description ? { description } : {}),
    ...(cwd ? { cwd } : {}),
  }
}

function buildDiffCallView(args: MirrorToolInput): DiffCallView | null {
  const name = normalizeMirrorToolName(args.tool)
  const input = asRecord(args.input)
  const firstPath = extractFilePath(input, args.locations)
  if (!firstPath || !isMirrorEdit(name, args.kind)) return null
  const segments = editSegments(input, args.tool)
  if (!segments.length) return null
  const diffs = segments.map(({ oldText, newText }) => ({ path: firstPath, oldText, newText }))
  const locations = segments.map(({ start, index }, i) => {
    const loc = args.locations?.[args.locations.length === segments.length ? i : index]
    const line = (loc?.path === firstPath ? loc.line : undefined) ?? start
    return { path: firstPath, ...(line && Number.isSafeInteger(line) && line >= 1 ? { line } : {}) }
  })
  const locatedLine = locations[0]?.line
  const verb = name.includes('write') ? 'Write' : 'Edit'
  const title = args.title || (locatedLine ? `${verb} ${firstPath}:${locatedLine}` : `${verb} ${firstPath}`)

  return {
    card: 'diff',
    title,
    diffs,
    locations,
  }
}

function buildGenericCallView(args: MirrorToolInput): GenericCallView {
  const input = asRecord(args.input)
  const kind = classifyToolKind(args.tool, args.kind)
  const filePath = extractFilePath(input, args.locations)
  const line = firstNumber(input, ['StartLine', 'offset', 'line', 'start_line']) ?? args.locations?.[0]?.line
  const query = firstString(input, ['Query', 'query', 'Pattern', 'pattern'])
  const url = firstString(input, ['Url', 'url'])

  let title = args.title
  if (isMirrorEdit(args.tool, args.kind) && input?.bodyOmitted === true) {
    title = proposedEditLabel(filePath ?? firstString(input, ['pathLabel']), line, input.editCount, false)
  }
  if (!title) {
    if (kind === 'edit' && filePath) {
      title = line ? `Edit ${filePath}:${line}` : `Edit ${filePath}`
    } else if (kind === 'read' && filePath) {
      title = line ? `Read ${filePath}:${line}` : `Read ${filePath}`
    } else if (kind === 'search' && query) {
      title = filePath ? `Search "${query}" in ${filePath}` : `Search "${query}"`
    } else if (kind === 'search' && filePath) {
      title = `List ${filePath}`
    } else if (kind === 'fetch' && (url || query)) {
      title = url ? `Fetch ${url}` : `Search web "${query}"`
    } else if (filePath) {
      title = `${args.tool ?? 'tool'} ${filePath}`
    } else {
      title = args.tool ?? MIRROR_TOOL_NAME
    }
  }

  const locations: FileLocation[] | undefined = args.locations?.length
    ? args.locations.map(l => ({ path: l.path, ...(l.line !== undefined ? { line: l.line } : {}) }))
    : filePath
      ? [{ path: filePath, ...(line !== undefined && line >= 1 ? { line: Math.floor(line) } : {}) }]
      : undefined

  return {
    card: 'generic',
    title,
    kind,
    ...(args.input !== undefined ? { rawInput: args.input } : {}),
    ...(locations ? { locations } : {}),
  }
}

function buildReadResultView(args: MirrorToolInput, outputText: string): ReadResultView | null {
  const kind = classifyToolKind(args.tool, args.kind)
  if (kind !== 'read') return null
  const input = asRecord(args.input)
  const filePath = extractFilePath(input, args.locations)
  if (!filePath) return null
  const offsetHint = firstNumber(input, ['StartLine', 'offset', 'line', 'start_line']) ?? args.locations?.[0]?.line
  const parsed = parseReadOutputData(filePath, outputText, offsetHint)
  if (!parsed) return null

  const generic = buildGenericCallView(args)
  return {
    card: 'read',
    title: generic.title,
    path: parsed.path,
    offset: parsed.offset,
    lines: parsed.lines,
    totalLines: parsed.totalLines,
    ...(parsed.lang ? { lang: parsed.lang } : {}),
    content: [{ type: 'text', text: parsed.lines.map(l => l.text).join('\n') }],
  }
}

function buildSearchResultView(args: MirrorToolInput, outputText: string): SearchResultView | null {
  const kind = classifyToolKind(args.tool, args.kind)
  const input = asRecord(args.input)
  const parsed = parseSearchOutputData(args.tool, kind, input, outputText)
  if (!parsed) return null
  const generic = buildGenericCallView(args)
  if (parsed.shape === 'matches') {
    return {
      card: 'search',
      shape: 'matches',
      title: generic.title,
      files: parsed.files,
      truncated: parsed.truncated,
      total: parsed.total,
    }
  }
  return {
    card: 'search',
    shape: 'paths',
    title: generic.title,
    paths: parsed.paths,
    truncated: parsed.truncated,
    total: parsed.total,
  }
}

function buildWebResultView(
  args: MirrorToolInput,
  outputText: string,
  meta: MirrorResultMeta | null,
): WebResultView | null {
  const name = normalizeMirrorToolName(args.tool)
  const kind = classifyToolKind(args.tool, args.kind)
  if (kind !== 'fetch') return null

  const input = asRecord(args.input)
  const generic = buildGenericCallView(args)
  const url = firstString(input, ['Url', 'url'])

  if (WEB_SEARCH_TOOL_NAMES.has(name) || (!WEB_FETCH_TOOL_NAMES.has(name) && !url)) {
    const sources = meta?.webSources?.length ? meta.webSources : parseWebSourcesFromText(outputText)
    if (sources.length === 0) return null
    const view: WebSearchResultView = {
      card: 'web',
      kind: 'search',
      title: generic.title,
      sources,
      truncated: sources.length >= MAX_WEB_SOURCES,
    }
    return view
  }

  // WebFetchResultView requires finite HTTP statusCode (100-599); never fabricate 200.
  const statusCode = meta?.httpStatus ?? extractHttpStatusFromText(outputText)
  if (!url || statusCode === undefined) return null

  const view: WebFetchResultView = {
    card: 'web',
    kind: 'fetch',
    title: generic.title,
    url,
    statusCode,
    truncated: /truncated/i.test(outputText),
  }
  return view
}

export function presentMirrorCall(args: MirrorToolInput): ToolCallView {
  return buildTerminalCallView(args) ?? buildDiffCallView(args) ?? buildGenericCallView(args)
}

function extractResultText(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n')
}

function parseResultMeta(meta: unknown): MirrorResultMeta | null {
  const rec = asRecord(meta)
  if (!rec) return null
  const locations = normalizeLocations(rec.locations)
  const diffs = parseMetaDiffs(rec.diffs)
  const webSources = parseWebSourcesArray(rec.webSources)
  const httpStatus =
    typeof rec.httpStatus === 'number' && Number.isInteger(rec.httpStatus) && rec.httpStatus >= 100 && rec.httpStatus <= 599
      ? rec.httpStatus
      : undefined
  return {
    ...(typeof rec.output === 'string' ? { output: rec.output } : {}),
    isError: Boolean(rec.isError),
    ...(typeof rec.exitCode === 'number' ? { exitCode: rec.exitCode } : {}),
    ...(typeof rec.signal === 'string' ? { signal: rec.signal } : {}),
    ...(typeof rec.tool === 'string' && rec.tool ? { tool: rec.tool } : {}),
    ...(typeof rec.title === 'string' && rec.title ? { title: rec.title } : {}),
    ...(typeof rec.kind === 'string' && rec.kind ? { kind: rec.kind } : {}),
    ...(rec.input !== undefined ? { input: rec.input } : {}),
    ...(locations ? { locations } : {}),
    ...(diffs ? { diffs } : {}),
    ...(typeof rec.diffSource === 'string' ? { diffSource: rec.diffSource } : {}),
    ...(typeof rec.diffPreview === 'string' ? { diffPreview: rec.diffPreview } : {}),
    ...(typeof rec.proposedPreview === 'string' ? { proposedPreview: rec.proposedPreview } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(webSources ? { webSources } : {}),
  }
}

function hasEffectiveInput(v: unknown): boolean {
  if (v === undefined || v === null) return false
  if (typeof v === 'object' && !Array.isArray(v)) return Object.keys(v as Record<string, unknown>).length > 0
  return true
}

export function presentMirrorResult(args: MirrorToolInput, result: ToolResult): ToolResultView {
  const meta = parseResultMeta(result.meta)
  const outputText = meta?.output ?? extractResultText(result.content)
  const isError = Boolean(result.isError || meta?.isError)
  const edit = isMirrorEdit(meta?.tool ?? args.tool, meta?.kind ?? args.kind)
  const effectiveArgs: MirrorToolInput = {
    ...args,
    ...(meta?.tool && (edit || !args.tool || args.tool === 'tool') ? { tool: meta.tool } : {}),
    ...(meta?.title && (edit || !args.title) ? { title: meta.title } : {}),
    ...(meta?.kind && (edit || !args.kind) ? { kind: meta.kind } : {}),
    ...(meta?.input !== undefined && (edit || !hasEffectiveInput(args.input)) ? { input: meta.input } : {}),
    ...(meta?.locations?.length && (edit || !args.locations?.length) ? { locations: meta.locations } : {}),
  }

  const terminalCall = buildTerminalCallView(effectiveArgs)
  if (terminalCall) {
    const view: TerminalResultView = {
      card: 'terminal',
      title: terminalCall.title,
      output: outputText,
      ...(meta?.signal
        ? { signal: meta.signal }
        : meta?.exitCode !== undefined
          ? { exitCode: meta.exitCode }
          : {}),
    }
    return view
  }

  if (edit || meta?.diffs?.length || meta?.diffPreview) {
    const input = asRecord(effectiveArgs.input)
    const path = meta?.diffs?.[0]?.path ?? (meta?.diffPreview ? meta.locations?.[0]?.path : undefined) ??
      extractFilePath(asRecord(meta?.input), meta?.locations) ?? extractFilePath(input, effectiveArgs.locations)
    const line = effectiveArgs.locations?.find(loc => loc.path === path)?.line ??
      (path === extractFilePath(input) ? editLineRange(input).start : undefined)
    const target = path && line ? `${path}:${line}` : path
    const title = target ? `Edit ${target}` : 'Edit'
    if (isError || unknownEditReceipt(outputText) || asRecord(result.meta)?.stopped === true) {
      return { card: 'generic', title, ...(outputText ? { content: [{ type: 'text', text: outputText }] } : {}) }
    }
    if (meta?.diffPreview && meta.diffSource === 'acp') {
      return { card: 'generic', title: `${title} · ACP diff excerpt`, content: [
        { type: 'text', text: meta.diffPreview }, ...result.content,
      ] }
    }
    if (meta?.diffs?.length) {
      if (meta.diffSource === 'acp') return { card: 'diff', title, diffs: meta.diffs }
      return { card: 'generic', title: `${title} · recorded preview (unverified)`,
        content: [{ type: 'text', text: recordedDiffPreview(meta.diffs)! }, ...result.content] }
    }
    const count = input?.bodyOmitted ? input.editCount : editSegmentCount(input, effectiveArgs.tool)
    const original = asRecord(args.input)
    const preview = meta?.proposedPreview ?? inputEditPreview(effectiveArgs.tool, input, effectiveArgs.locations, effectiveArgs.kind) ??
      (original !== input && path === extractFilePath(original, args.locations)
        ? inputEditPreview(effectiveArgs.tool, original, args.locations, effectiveArgs.kind) : undefined)
    const proposedTitle = proposedEditLabel(path ?? firstString(input, ['pathLabel']), line, count, false)
    return { card: 'generic', title: proposedTitle,
      ...(preview ? { content: [{ type: 'text', text: preview }, ...result.content] } : {}) }
  }

  if (!isError) {
    const readView = buildReadResultView(effectiveArgs, outputText)
    if (readView) return readView

    const searchView = buildSearchResultView(effectiveArgs, outputText)
    if (searchView) return searchView

    const webView = buildWebResultView(effectiveArgs, outputText, meta)
    if (webView) return webView
  }

  const genericCall = buildGenericCallView(effectiveArgs)
  const view: GenericResultView = {
    card: 'generic',
    title: genericCall.title,
  }
  return view
}

function formatToolOutput(update: Pick<MergedToolCall, 'content' | 'rawOutput'>): string {
  if (Array.isArray(update.content) && update.content.length > 0) {
    const texts = update.content
      .map((c) => c.content?.text)
      .filter((t): t is string => typeof t === 'string' && t.length > 0)
    if (texts.length > 0) return texts.join('\n')
  }
  if (update.rawOutput !== undefined) {
    if (typeof update.rawOutput === 'string') return update.rawOutput
    if (typeof update.rawOutput === 'object' && update.rawOutput !== null && 'output' in update.rawOutput) {
      const out = (update.rawOutput as { output?: unknown }).output
      if (typeof out === 'string') return out
    }
    try {
      return JSON.stringify(update.rawOutput, null, 2)
    } catch {
      return String(update.rawOutput)
    }
  }
  return '(no output)'
}

function extractSignal(update: Pick<MergedToolCall, 'rawOutput'>): string | undefined {
  const raw = asRecord(update.rawOutput)
  return firstString(raw, ['signal'])
}

function extractHttpStatus(update: Pick<MergedToolCall, 'rawOutput'>, outputText: string): number | undefined {
  const raw = asRecord(update.rawOutput)
  const code = firstNumber(raw, ['statusCode', 'status_code', 'httpStatus', 'status'])
  if (code !== undefined && Number.isInteger(code) && code >= 100 && code <= 599) return code
  return extractHttpStatusFromText(outputText)
}

function extractWebSources(update: Pick<MergedToolCall, 'rawOutput'>, outputText: string): WebSource[] | undefined {
  const raw = asRecord(update.rawOutput)
  const fromRaw =
    parseWebSourcesArray(raw?.sources) ??
    parseWebSourcesArray(raw?.results) ??
    parseWebSourcesArray(raw?.items)
  if (fromRaw?.length) return fromRaw
  const fromText = parseWebSourcesFromText(outputText)
  return fromText.length > 0 ? fromText : undefined
}

const LOCATION_ARRAY_SCHEMA = {
  type: 'array' as const,
  items: {
    type: 'object' as const,
    additionalProperties: false as const,
    properties: {
      path: { type: 'string' as const, required: true as const },
      line: { type: 'integer' as const },
    },
  },
}

const DIFF_ARRAY_SCHEMA = {
  type: 'array' as const,
  items: {
    type: 'object' as const,
    additionalProperties: false as const,
    properties: {
      path: { type: 'string' as const, required: true as const },
      oldText: { oneOf: [{ type: 'string' as const }, { type: 'null' as const }] as const, required: true as const },
      newText: { type: 'string' as const, required: true as const },
    },
  },
}

const WEB_SOURCES_SCHEMA = {
  type: 'array' as const,
  items: {
    type: 'object' as const,
    additionalProperties: false as const,
    properties: {
      url: { type: 'string' as const, required: true as const },
      title: { type: 'string' as const },
      snippet: { type: 'string' as const },
      publishedAt: { type: 'string' as const },
    },
  },
}

/**
 * Defines the synthetic DSH mirror tool (`agy_acp_tool`).
 * Awaits live completion of the underlying ACP tool call and projects native DSH cards
 * (`terminal`, `diff`, `read`, `search`, `web`, `generic`).
 */
export function defineAgyAcpMirrorTool(runs: AcpRunStore): ToolDefinition {
  return defineTool({
    name: MIRROR_TOOL_NAME,
    description: 'Internal mirror that replays Antigravity ACP tool steps into DSH native tool cards.',
    parameters: {
      run: { type: 'string', required: true },
      step: { type: 'integer', required: true },
      toolCallId: { type: 'string' },
      tool: { type: 'string' },
      title: { type: 'string' },
      kind: { type: 'string' },
      input: { type: 'json' },
      locations: LOCATION_ARRAY_SCHEMA,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          output: { type: 'string', required: true },
          isError: { type: 'boolean', required: true },
          exitCode: { type: 'integer' },
          signal: { type: 'string' },
          tool: { type: 'string' },
          title: { type: 'string' },
          kind: { type: 'string' },
          input: { type: 'json' },
          locations: LOCATION_ARRAY_SCHEMA,
          diffs: DIFF_ARRAY_SCHEMA,
          diffSource: { type: 'string' },
          diffPreview: { type: 'string' },
          proposedPreview: { type: 'string' },
          httpStatus: { type: 'integer' },
          webSources: WEB_SOURCES_SCHEMA,
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: value.output }]
      },
      presentationMeta(_args, value) {
        const cappedOutput = fitText(value.output, MAX_META_OUTPUT_BYTES)
        return {
          output: cappedOutput,
          isError: value.isError,
          ...(value.exitCode !== undefined ? { exitCode: value.exitCode } : {}),
          ...(value.signal !== undefined ? { signal: value.signal } : {}),
          ...(value.tool !== undefined ? { tool: value.tool } : {}),
          ...(value.title !== undefined ? { title: value.title } : {}),
          ...(value.kind !== undefined ? { kind: value.kind } : {}),
          ...(value.input !== undefined ? { input: value.input } : {}),
          ...(value.locations !== undefined ? { locations: value.locations } : {}),
          ...(value.diffs ? { diffs: value.diffs } : {}),
          ...(value.diffSource ? { diffSource: value.diffSource } : {}),
          ...(value.diffPreview ? { diffPreview: value.diffPreview } : {}),
          ...(value.proposedPreview ? { proposedPreview: value.proposedPreview } : {}),
          ...(value.httpStatus !== undefined ? { httpStatus: value.httpStatus } : {}),
          ...(value.webSources !== undefined ? { webSources: value.webSources } : {}),
        }
      },
    },
    isConcurrencySafe() {
      return true
    },
    async execute(args, exec) {
      const rec = runs.get(args.run)
      if (rec?.owner && rec.owner !== exec.agent?.session.id) {
        throw new Error('ACP recording belongs to another DSH session')
      }
      const unknownResult = 'Tool result unknown: no final execution receipt is available. Verify the actual effects before retrying.'
      if (!rec) return { output: unknownResult, isError: true }

      const key = args.toolCallId ?? args.step
      const completion = await rec.waitForToolCompletion(key, exec.signal)
      const merged = completion.tool

      const summary = merged && largeEditPresentation(merged)
      const input = summary?.input ?? (merged && compactDisplayInput(merged.rawInput ?? merged.args))
      const locations = summary ? summary.locations : normalizeLocations(merged?.locations)
      const display = {
        ...(merged?.name ? { tool: merged.name } : {}),
        ...(merged?.title && !summary ? { title: merged.title } : {}),
        ...(merged?.kind ? { kind: merged.kind } : {}),
        ...(input !== undefined ? { input } : {}),
        ...(locations ? { locations } : {}),
      }
      if (completion.aborted && !merged?.settled) return {
        output: `Aborted waiting for tool completion. ${unknownResult}`, isError: true, ...display,
      }
      if (!merged?.settled) return {
        output: completion.runError ? `${unknownResult}\n${completion.runError}` : unknownResult,
        isError: true, ...display,
      }

      const kind = classifyToolKind(merged.name ?? args.tool, merged.kind ?? args.kind)
      const output = formatToolOutput(merged)
      const exitCode = structuredTerminalExitCode(merged) ?? (kind === 'execute' ? extractExitCodeFromText(output) : undefined)
      const signal = extractSignal(merged)
      const isError =
        merged.status === 'failed' ||
        (exitCode !== undefined && exitCode !== 0)
      const frame = !isError ? merged.diffFrame : undefined
      const change = frame?.final ? projectAcpDiffs(frame) : {}
      const confirmed = Boolean(change.diffs || change.diffPreview)
      let proposedPreview: string | undefined
      if (!isError && !confirmed) {
        const earlier = frame && recordedDiffPreview(extractAcpContentDiffs(frame.entries))
        if (earlier) proposedPreview = 'Earlier ACP diff · unconfirmed excerpt\n' + earlier
        else {
          const plan = inputEditPreview(merged.name ?? args.tool, asRecord(merged.rawInput ?? merged.args), locations, kind)
          if (plan) proposedPreview = 'Proposed edit · input excerpt, unverified\n' + plan
        }
      }
      const httpStatus = kind === 'fetch' ? extractHttpStatus(merged, output) : undefined
      const webSources = kind === 'fetch' ? extractWebSources(merged, output) : undefined

      return {
        output,
        isError,
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(signal !== undefined ? { signal } : {}),
        ...display,
        ...change,
        ...(confirmed ? { diffSource: 'acp' } : {}),
        ...(proposedPreview ? { proposedPreview } : {}),
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(webSources ? { webSources } : {}),
      }
    },
    presentCall(args) {
      return presentMirrorCall(args)
    },
    presentResult(args, result) {
      return presentMirrorResult(args, result)
    },
  })
}
