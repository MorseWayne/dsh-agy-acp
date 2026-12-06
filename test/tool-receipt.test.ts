import assert from 'node:assert/strict'
import test from 'node:test'
import { detectContinuation } from '../src/provider/continuation.ts'
import { MAX_IMAGE_ATTACHMENT_BYTES as maxImage, type ReadPromptImage } from '../src/provider/prompt-builder.ts'
import { AcpRunRecording, encodeMirrorCallId } from '../src/provider/run-store.ts'
import { prepareMcpReceipt, projectToolReceipt, receiptImageBudget } from '../src/provider/tool-receipt.ts'

const ref = { attachmentId: 'sha256:' + 'b'.repeat(64), mediaType: 'image/webp', bytes: 40, width: 2, height: 3 }
const image = { type: 'image', attachment: ref }
const text = { type: 'text', text: 'preserve host text' }
const noRead = (): never => assert.fail('must not attempt attachment I/O')

test('only a direct final image from the matching authorized read_image is eligible', async () => {
  for (const [tool, block, isError, caps, reason] of [
    ['other', image, false, true, /unsupported tool/],
    ['read_image', image, true, true, /tool returned an error/],
    ['read_image', { ...image, offloaded: true }, false, true, /offloaded by DSH/],
    ['read_image', image, false, false, /does not support image/],
    ['read_image', { type: 'image', data: 'raw', mimeType: 'image/png' }, false, true, /invalid image reference/],
    ['read_image', { ...image, attachment: { ...ref, attachmentId: '/path/to/file' } }, false, true, /invalid image reference/],
    ['read_image', { ...image, attachment: { ...ref, mediaType: 'image/svg+xml' } }, false, true, /invalid image reference/],
    ['read_image', { ...image, attachment: { ...ref, bytes: maxImage + 1 } }, false, true, /exceeds attachment limit/],
    ['read_image', { ...image, attachment: { ...ref, width: NaN } }, false, true, /invalid image reference/],
    ['read_image', { type: 'file', attachment: ref }, false, true, /no image block/],
    ['read_image', { type: 'anything', content: [image] }, false, true, /no image block/],
    ['read_image', { type: 'text', text: JSON.stringify(image) }, false, true, /no image block/],
  ] as const) {
    const result = await prepareMcpReceipt(projectToolReceipt([text, block], isError), tool, caps, noRead, receiptImageBudget(), noRead)
    assert.equal(result.isError, tool === 'read_image' || isError)
    assert.match(JSON.stringify(result.content), /preserve host text/)
    assert.ok(result.content.every(b => b.type === 'text')); assert.match(JSON.stringify(result.content), reason)
  }
  const none = await prepareMcpReceipt(projectToolReceipt([image], false), 'read_image', true, undefined, receiptImageBudget(), noRead)
  assert.match(JSON.stringify(none.content), /service unavailable/)
  const extra = await prepareMcpReceipt(projectToolReceipt([image, image], false), 'read_image', true, noRead, receiptImageBudget(), noRead)
  assert.match(JSON.stringify(extra.content), /expected one read_image attachment/)
  const nested = { type: 'structured', value: { content: [image] } }
  assert.deepEqual(await prepareMcpReceipt(projectToolReceipt([text, nested], false), 'other', true, noRead, receiptImageBudget(), noRead),
    { content: [{ type: 'text', text: `${text.text}\n${JSON.stringify(nested)}` }], isError: false })
  assert.deepEqual(await prepareMcpReceipt(projectToolReceipt('denied', true), 'read_image', true, noRead, receiptImageBudget(), noRead),
    { content: [{ type: 'text', text: 'denied' }], isError: true })
})

test('failure of verified storage or inconsistent returned metadata never yields partial bytes or backend paths', async () => {
  for (const read of [
    () => { throw new Error('/private/store/missing') },
    async r => ({ ref: r, data: Buffer.alloc(r.bytes + 1) }),
    async r => ({ ref: { ...r, mediaType: 'image/jpeg' }, data: Buffer.alloc(r.bytes) }),
    async r => ({ ref: { ...r, width: r.width + 1 }, data: Buffer.alloc(r.bytes) }),
    async r => ({ ref: { ...r, bytes: r.bytes + 1 }, data: Buffer.alloc(r.bytes) }),
    async r => ({ ref: { ...r, attachmentId: ('sha256:' + '0'.repeat(64)) as typeof r.attachmentId }, data: Buffer.alloc(r.bytes) }),
  ] satisfies ReadPromptImage[]) {
    const result = await prepareMcpReceipt(projectToolReceipt([image, text], false), 'read_image', true, read,
      receiptImageBudget(), () => new AbortController().signal)
    assert.deepEqual(result, { isError: true, content: [{ type: 'text', text: '[tool result image omitted: verified attachment unavailable]' }, text] })
  }
})

test('budget charges failed reads before I/O across sibling receipts; old/fresh uploads cannot join a receipt', () => {
  const reserve = receiptImageBudget()
  for (let i = 0; i < 5; i++) assert.equal(reserve(maxImage), true)
  assert.equal(reserve(1), false)
  const rec = new AcpRunRecording('r'); rec.expectToolResult(0)
  const id = encodeMirrorCallId('r', 0)
  assert.equal(detectContinuation([{ role: 'user', content: [image] }], rec), null)
  assert.equal(detectContinuation([{ role: 'tool', toolCallId: encodeMirrorCallId('wrong', 0), content: [image] }], rec), null)
  const legacy = detectContinuation([{ role: 'user', content: [{ type: 'tool-result', toolCallId: id, content: [image] }, image, text] }], rec)!
  assert.equal(legacy.toolResults.length, 1)
  assert.deepEqual(legacy.toolResults[0]!.result.content, [{ type: 'image-ref', ref, offloaded: false }])
  assert.deepEqual(legacy.midTurnMessages.map(m => m.text), [text.text])
})
