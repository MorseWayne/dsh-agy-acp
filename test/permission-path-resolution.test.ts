import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { RequestPermissionParams } from '../src/acp/protocol.ts'
import { decidePermission, type SessionPolicy } from '../src/runtime/permission-manager.ts'

const signal = () => new AbortController().signal
const outcome = (optionId: string) => ({ outcome: { outcome: 'selected', optionId } })

function makeEditReq(filePath: string): RequestPermissionParams {
  return {
    sessionId: 's',
    toolCall: {
      toolCallId: 't-path',
      sessionUpdate: 'tool_call',
      kind: 'edit',
      name: 'edit_file',
      rawInput: { Path: filePath, Content: 'updated' },
    },
    options: [
      { optionId: 'ok', kind: 'allow_once', name: 'OK' },
      { optionId: 'no', kind: 'reject_once', name: 'No' },
    ],
  }
}

test('decidePermission rejects dangling symlinks and symlink + .. traversal outside workspace', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'agy-path-res-'))
  const workDir = path.join(root, 'work')
  const outsideDir = path.join(root, 'outside')
  const outsideSub = path.join(outsideDir, 'sub')
  mkdirSync(path.join(workDir, 'src', 'nested'), { recursive: true })
  mkdirSync(outsideSub, { recursive: true })
  writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret')
  writeFileSync(path.join(workDir, 'src', 'ok.ts'), 'export const ok = 1\n')

  // Symlink inside workspace pointing to outside/sub
  symlinkSync(outsideSub, path.join(workDir, 'escape-dir'))
  // Dangling symlink pointing to non-existent file outside workspace
  symlinkSync(path.join(outsideDir, 'dangling-target.txt'), path.join(workDir, 'dangling-file'))
  // Dangling symlink pointing to non-existent directory outside workspace
  symlinkSync(path.join(outsideDir, 'missing-dir'), path.join(workDir, 'dangling-dir'))

  const policies: SessionPolicy[] = [
    { sessionId: 's', mode: 'workspace-write', approval: 'never', workspaceRoot: workDir, preset: 'custom' },
    { sessionId: 's', mode: 'workspace-write', approval: 'ask', workspaceRoot: workDir, preset: 'workspace-write' },
  ]

  try {
    for (const policy of policies) {
      const denyAsk = async () => 'rejected'
      const failIfAsked = async () => { assert.fail(`unexpected ask for safe path under ${policy.preset}`) }

      // 1. Safe non-existent nested file inside workspace still allowed
      assert.deepEqual(
        await decidePermission(makeEditReq('src/new-dir/file.ts'), () => policy, failIfAsked, signal()),
        outcome('ok'),
      )

      // 2. Safe real directory traversal inside workspace (src/nested/../ok.ts) still allowed
      assert.deepEqual(
        await decidePermission(makeEditReq('src/nested/../ok.ts'), () => policy, failIfAsked, signal()),
        outcome('ok'),
      )

      // 3. Relative symlink + .. escaping to outside/secret.txt must be denied (not lexically collapsed)
      assert.deepEqual(
        await decidePermission(makeEditReq('escape-dir/../secret.txt'), () => policy, denyAsk, signal()),
        outcome('no'),
      )

      // 4. Absolute symlink + .. escaping to outside/secret.txt must be denied
      assert.deepEqual(
        await decidePermission(makeEditReq(`${workDir}${path.sep}escape-dir${path.sep}..${path.sep}secret.txt`), () => policy, denyAsk, signal()),
        outcome('no'),
      )

      // 5. Dangling symlink to non-existent outside file must be denied
      assert.deepEqual(
        await decidePermission(makeEditReq('dangling-file'), () => policy, denyAsk, signal()),
        outcome('no'),
      )

      // 6. Path descending through dangling symlink directory must be denied
      assert.deepEqual(
        await decidePermission(makeEditReq('dangling-dir/new.txt'), () => policy, denyAsk, signal()),
        outcome('no'),
      )

      // 7. Non-existent directory followed by .. must fail closed
      assert.deepEqual(
        await decidePermission(makeEditReq('no-such-dir/../src/ok.ts'), () => policy, denyAsk, signal()),
        outcome('no'),
      )
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
