import type { McpToolResult, McpTextContent } from '../common/mcp-result.ts'
import { MAX_IMAGE_ATTACHMENT_BYTES, MAX_TOTAL_ATTACHMENTS_BYTES, type ReadPromptImage } from './prompt-builder.ts'

type ReceiptImage = { type: 'image-ref'; ref: unknown; offloaded: boolean }
export interface HostToolReceipt {
  content: Array<McpTextContent | ReceiptImage>
  isError: boolean
}

/** Inspect the final rendered receipt only. JSON in text or nested structured output
 * is never interpreted as an attachment, and an ordinary user upload isn't a receipt. */
export function projectToolReceipt(raw: unknown, isError: unknown): HostToolReceipt {
  const content: HostToolReceipt['content'] = []
  let text: string[] = []
  const flush = () => {
    if (text.length) content.push({ type: 'text', text: text.join('\n') })
    text = []
  }
  if (typeof raw === 'string') text.push(raw)
  else if (Array.isArray(raw)) for (const block of raw) {
    if (block?.type === 'image') {
      flush()
      content.push({ type: 'image-ref', ref: block.attachment, offloaded: Boolean(block.offloaded) })
    } else {
      // Preserve the pre-existing text-only result (including legacy structured blocks).
      text.push(block?.type === 'text' && typeof block.text === 'string' ? block.text : JSON.stringify(block))
    }
  }
  flush()
  if (!content.length) content.push({ type: 'text', text: '' })
  return { content, isError: Boolean(isError) }
}

type ImageRef = Parameters<ReadPromptImage>[0]
function imageRef(raw: unknown): ImageRef | undefined {
  if (!raw || typeof raw !== 'object') return
  const { attachmentId, mediaType, bytes, width, height } = raw as Partial<ImageRef>
  if (typeof attachmentId !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(attachmentId) ||
      !(mediaType === 'image/png' || mediaType === 'image/jpeg' || mediaType === 'image/webp' || mediaType === 'image/gif') ||
      !positiveInt(bytes) || !positiveInt(width) || !positiveInt(height)) return
  // Name/originalDimensions are display-only. Never forward a path, arbitrary
  // metadata, inline data, or a URI to the backend, even from a matching receipt.
  return { attachmentId, mediaType, bytes, width, height }
}

const positiveInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
const omitted = (why: string): McpTextContent => ({ type: 'text', text: `[tool result image omitted: ${why}]` })

export function receiptImageBudget() {
  let remaining = MAX_TOTAL_ATTACHMENTS_BYTES, reads = 0
  return (bytes: number) => {
    if (!positiveInt(bytes) || bytes > MAX_IMAGE_ATTACHMENT_BYTES || bytes > remaining || reads >= 64) return false
    remaining -= bytes; reads++ // reserve before I/O, including failed reads
    return true
  }
}

/** No I/O for ordinary text, errors, offloads or non-read_image tools. The exact
 * recorded session's positive ACP prompt image capability is a conservative gate;
 * MCP does not separately negotiate whether a client forwards tool images to its model. */
export function prepareMcpReceipt(
  receipt: HostToolReceipt, tool: string, imageCapable: boolean, read: ReadPromptImage | undefined,
  reserve: (bytes: number) => boolean, beginRead: () => AbortSignal,
): McpToolResult | Promise<McpToolResult> {
  const result: McpToolResult = { content: [], isError: receipt.isError }
  // The host read_image contract returns exactly one image (adjacent text is allowed).
  const count = receipt.content.reduce((n, b) => n + Number(b.type === 'image-ref'), 0)
  let image: { index: number; ref: ImageRef } | undefined
  for (const block of receipt.content) {
    if (block.type === 'text') { result.content.push(block); continue }
    const ref = imageRef(block.ref)
    const reason = tool !== 'read_image' ? 'unsupported tool image result'
      : receipt.isError ? 'tool returned an error'
      : block.offloaded ? 'offloaded by DSH'
      : count !== 1 ? 'expected one read_image attachment'
      : !imageCapable ? 'peer does not support image input'
      : !read ? 'attachment service unavailable'
      : !ref ? 'invalid image reference'
      : !reserve(ref.bytes) ? 'exceeds attachment limit' : undefined
    if (!reason && ref) image = { index: result.content.length, ref }
    // Missing pixels defeat read_image's purpose. For an unrelated host tool
    // (which may have side effects), an omitted illustration does not undo success.
    else if (tool === 'read_image') result.isError = true
    // Also the fallback when reading/verifying the referenced object fails.
    result.content.push(omitted(reason ?? 'verified attachment unavailable'))
  }
  if (tool === 'read_image' && !receipt.isError && count === 0) {
    result.content.push(omitted('host returned no image block')); result.isError = true
  }
  if (!image || !read) return result
  const { index, ref } = image
  const signal = beginRead()
  return (async () => {
    try {
      signal.throwIfAborted()
      // The attachment service verifies the digest, encoded format, length and
      // dimensions; also reject an inconsistent service response before encoding.
      const stored = await read(ref, signal)
      signal.throwIfAborted()
      const s = stored.ref
      if (s.attachmentId === ref.attachmentId && s.mediaType === ref.mediaType && s.bytes === ref.bytes &&
          s.width === ref.width && s.height === ref.height && stored.data instanceof Uint8Array && stored.data.byteLength === ref.bytes) {
        result.content[index] = { type: 'image', mimeType: ref.mediaType,
          data: Buffer.from(stored.data.buffer, stored.data.byteOffset, stored.data.byteLength).toString('base64') }
        return result
      }
    } catch { /* Never echo backend diagnostics, paths, or bytes. */ }
    result.isError = true
    return result
  })()
}
