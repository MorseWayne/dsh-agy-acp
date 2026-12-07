import assert from 'node:assert/strict'
import test from 'node:test'
import { validateJsonSchemaValue, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { deriveAgyMirrorRowModel, relativizeDisplayPath } from '../src/client/mirror-tool-model.ts'
import { capturePreEditLocations, defineAgyAcpMirrorTool, largeEditPresentation, presentMirrorCall, presentMirrorResult } from '../src/provider/mirror-tool.ts'
import { AcpRunStore } from '../src/provider/run-store.ts'

test('mirror-tool extracts ACP content diffs and text exit code into canonical output and presentationMeta', async () => {
  const store = new AcpRunStore()
  const rec = store.create('sess-vis')

  const editStep = rec.pushUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc_edit_diff',
    name: 'edit_file',
    kind: 'edit',
    title: 'Edit src/app.ts',
    status: 'completed',
    content: [
      {
        type: 'diff',
        path: '/repo/src/app.ts',
        oldText: 'const x = 1\n',
        newText: 'const x = 2\nconst y = 3\n',
      },
    ],
  })

  const cmdStep = rec.pushUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc_cmd_fail',
    name: 'run_command',
    kind: 'execute',
    title: 'Run tests',
    status: 'completed',
    rawInput: { CommandLine: 'pnpm test', toolSummary: 'Unit test execution' },
    content: [
      {
        type: 'content',
        content: {
          type: 'text',
          text: 'Created At: 2026-11-27T01:00:00+08:00\nCompleted At: 2026-11-27T01:00:02+08:00\nCommand exited with code 2.\n\nCommand output:\nAssertionError: boom',
        },
      },
    ],
  })

  const mirror = defineAgyAcpMirrorTool(store)

  // 1. ACP content diff is persisted and validates strictly against output.schema
  const editArgs = { run: rec.id, step: editStep, toolCallId: 'tc_edit_diff', tool: 'edit_file', kind: 'edit' }
  const editVal = (await mirror.execute(editArgs, { agent: { session: { id: 'sess-vis' } } } as ToolRunContext)) as Record<string, unknown>
  validateJsonSchemaValue(mirror.output.schema, editVal)
  assert.deepEqual(editVal.diffs, [
    { path: '/repo/src/app.ts', oldText: 'const x = 1\n', newText: 'const x = 2\nconst y = 3\n' },
  ])
  const editMeta = mirror.output.presentationMeta?.(editArgs, editVal as never)
  const editView = presentMirrorResult(editArgs, {
    content: [{ type: 'text', text: String(editVal.output) }],
    isError: false,
    meta: editMeta,
  })
  assert.equal(editView.card, 'diff')
  if (editView.card === 'diff') {
    assert.equal(editView.diffs.length, 1)
    assert.equal(editView.diffs[0]?.path, '/repo/src/app.ts')
  }

  // 2. Exit code is extracted from agy command preamble text
  const cmdArgs = {
    run: rec.id,
    step: cmdStep,
    toolCallId: 'tc_cmd_fail',
    tool: 'run_command',
    kind: 'execute',
    input: { CommandLine: 'pnpm test', toolSummary: 'Unit test execution' },
  }
  const cmdVal = (await mirror.execute(cmdArgs, { agent: { session: { id: 'sess-vis' } } } as ToolRunContext)) as Record<string, unknown>
  validateJsonSchemaValue(mirror.output.schema, cmdVal)
  assert.equal(cmdVal.exitCode, 2)
  assert.equal(cmdVal.isError, true)
})

test('deriveAgyMirrorRowModel visualizes terminal, diff, read, search, web, steps, and generic calls cleanly without run-id wrapper', () => {
  const opts = { cwd: '/home/wayne/repo', home: '/home/wayne', locale: 'zh' as const }

  // 1. Terminal with agy timestamp preamble & non-zero exit code
  const term = deriveAgyMirrorRowModel(
    {
      kind: 'tool-result',
      callId: 'c1',
      call: {
        name: 'agy_acp_tool',
        argsRaw: JSON.stringify({
          run: '03516375-450',
          step: 1,
          tool: 'run_command',
          kind: 'execute',
          input: { CommandLine: 'git push origin main', toolSummary: 'Push branch' },
        }),
      },
      content: [
        {
          type: 'text',
          text: 'Created At: 2026-11-27T01:03:05+08:00\nCompleted At: 2026-11-27T01:03:11+08:00\nCommand exited with code 128.\n\nCommand output:\nfatal: unable to access remote',
        },
      ],
      isError: true,
    },
    opts,
  )
  assert.equal(term.category, 'terminal')
  assert.equal(term.title, '运行命令')
  assert.equal(term.summary, 'Push branch')
  assert.equal(term.state, 'error')
  assert.equal(term.exitLabel, '退出码 128')
  assert.equal(term.terminal?.command, 'git push origin main')
  assert.equal(term.terminal?.output, 'fatal: unable to access remote')
  assert.equal(term.terminal?.exitCode, 128)
  assert.equal(term.expandable, true)

  // 2. Edit with ACP meta.diffs (relativized path + clickable filePath)
  const diff = deriveAgyMirrorRowModel(
    {
      kind: 'tool-result',
      callId: 'c2',
      call: {
        name: 'agy_acp_tool',
        argsRaw: JSON.stringify({
          run: '03516375-450',
          step: 2,
          tool: 'edit_file',
          kind: 'edit',
          locations: [{ path: '/home/wayne/repo/src/client/theme.ts', line: 42 }],
        }),
      },
      content: [{ type: 'text', text: '(no output)' }],
      isError: false,
      meta: {
        output: '(no output)',
        isError: false,
        diffSource: 'acp',
        diffs: [{ path: '/home/wayne/repo/src/client/theme.ts', oldText: 'old', newText: 'new' }],
      },
    },
    opts,
  )
  assert.equal(diff.category, 'diff')
  assert.equal(diff.title, '编辑')
  assert.equal(diff.summary, 'src/client/theme.ts')
  assert.equal(diff.filePath, '/home/wayne/repo/src/client/theme.ts')
  assert.equal(diff.filePathLine, 42)
  assert.deepEqual(diff.diff?.diffs, [{ path: 'src/client/theme.ts', oldText: 'old', newText: 'new' }])
  assert.equal(diff.expandable, true)

  // 3. Read file with `(no output)` stays clickable without junk output card
  const readNoOut = deriveAgyMirrorRowModel(
    {
      kind: 'tool-result',
      callId: 'c3',
      call: {
        name: 'agy_acp_tool',
        argsRaw: JSON.stringify({
          run: '03516375-450',
          step: 3,
          tool: 'read_file',
          kind: 'read',
          input: { Path: '/home/wayne/repo/src/index.ts', StartLine: 10, EndLine: 80 },
        }),
      },
      content: [{ type: 'text', text: '(no output)' }],
      isError: false,
    },
    opts,
  )
  assert.equal(readNoOut.category, 'read')
  assert.equal(readNoOut.title, '读取')
  assert.equal(readNoOut.summary, 'src/index.ts:10–80')
  assert.equal(readNoOut.filePath, '/home/wayne/repo/src/index.ts')
  assert.equal(readNoOut.filePathLine, 10)
  assert.equal(readNoOut.outputText, undefined)
  assert.equal(readNoOut.expandable, false)

  // 4. Read file with numbered content produces native ReadBlock data
  const readRich = deriveAgyMirrorRowModel(
    {
      kind: 'tool-result',
      callId: 'c4',
      call: {
        name: 'agy_acp_tool',
        argsRaw: JSON.stringify({
          run: '03516375-450',
          step: 4,
          tool: 'read_file',
          kind: 'read',
          input: { Path: '/home/wayne/repo/src/index.ts', StartLine: 1 },
        }),
      },
      content: [{ type: 'text', text: 'Showing lines 1-2 of 50\n1: import a\n2: export const b = 1\n' }],
      isError: false,
    },
    opts,
  )
  assert.equal(readRich.read?.label, 'src/index.ts')
  assert.equal(readRich.read?.lang, 'ts')
  assert.equal(readRich.read?.totalLines, 50)
  assert.equal(readRich.read?.lines.length, 2)
  assert.equal(readRich.expandable, true)

  // 5. Grep search produces native SearchBlock matches data
  const grep = deriveAgyMirrorRowModel(
    {
      kind: 'tool-result',
      callId: 'c5',
      call: {
        name: 'agy_acp_tool',
        argsRaw: JSON.stringify({
          run: '03516375-450',
          step: 5,
          tool: 'grep_search',
          kind: 'search',
          input: { Query: 'ToolRow', SearchPath: '/home/wayne/repo/src' },
        }),
      },
      content: [{ type: 'text', text: '/home/wayne/repo/src/a.ts:12:export const ToolRow = 1' }],
      isError: false,
    },
    opts,
  )
  assert.equal(grep.category, 'search')
  assert.equal(grep.title, '搜索文件内容')
  assert.equal(grep.summary, 'ToolRow · src')
  assert.equal(grep.search?.kind, 'matches')
  if (grep.search?.kind === 'matches') {
    assert.equal(grep.search.files[0]?.path, 'src/a.ts')
  }

  // 6. update_steps renders checklist progress summary & items
  const steps = deriveAgyMirrorRowModel(
    {
      kind: 'tool-result',
      callId: 'c6',
      call: {
        name: 'agy_acp_tool',
        argsRaw: JSON.stringify({
          run: '03516375-450',
          step: 6,
          tool: 'update_steps',
          input: {
            steps: [
              { title: '分析问题', status: 'done' },
              { title: '实现可视化', status: 'in_progress' },
              { title: '运行测试', status: 'pending' },
            ],
          },
        }),
      },
      content: [{ type: 'text', text: '(no output)' }],
      isError: false,
    },
    opts,
  )
  assert.equal(steps.category, 'steps')
  assert.equal(steps.title, '更新进度')
  assert.equal(steps.summary, '1/3 已完成 · 实现可视化')
  assert.equal(steps.steps?.items.length, 3)
  assert.equal(steps.expandable, true)

  // 7. Generic tool unwraps inner input (never leaks run/step/toolCallId)
  const subagent = deriveAgyMirrorRowModel(
    {
      kind: 'tool-result',
      callId: 'c7',
      call: {
        name: 'agy_acp_tool',
        argsRaw: JSON.stringify({
          run: '03516375-450',
          step: 7,
          toolCallId: 'tc_sub_1',
          tool: 'invoke_subagent',
          input: { Role: 'Codebase Researcher', Prompt: 'Inspect tool slots' },
        }),
      },
      content: [{ type: 'text', text: 'Started subagent' }],
      isError: false,
    },
    opts,
  )
  assert.equal(subagent.category, 'agent')
  assert.equal(subagent.title, '子代理')
  assert.equal(subagent.summary, 'Codebase Researcher')
  assert.ok(subagent.inputText?.includes('Codebase Researcher'))
  assert.equal(subagent.inputText?.includes('03516375-450'), false)
  assert.equal(subagent.inputText?.includes('toolCallId'), false)

  // 8. Historical title-only frame where tool === 'tool'
  const titleOnly = deriveAgyMirrorRowModel(
    {
      phase: 'start',
      callId: 'c8',
      name: 'agy_acp_tool',
      argsRaw: JSON.stringify({
        run: '03516375-450',
        step: 8,
        tool: 'tool',
        kind: 'read',
        title: 'File /home/wayne/repo/package.json',
      }),
    },
    opts,
  )
  assert.equal(titleOnly.category, 'read')
  assert.equal(titleOnly.title, '读取')
  assert.equal(titleOnly.summary, 'package.json')
  assert.equal(titleOnly.filePath, '/home/wayne/repo/package.json')
  assert.equal(titleOnly.state, 'running')
})

test('relativizeDisplayPath handles cwd and POSIX home cleanly', () => {
  assert.equal(relativizeDisplayPath('/home/wayne/repo/src/a.ts', '/home/wayne/repo', '/home/wayne'), 'src/a.ts')
  assert.equal(relativizeDisplayPath('/home/wayne/notes.md', '/home/wayne/repo', '/home/wayne'), '~/notes.md')
  assert.equal(relativizeDisplayPath('/etc/hosts', '/home/wayne/repo', '/home/wayne'), '/etc/hosts')
})

test('edit summaries measure escaped JSON bytes, bound side fields and keep only valid edit pairs and ranges', () => {
  const rec = new AcpRunStore().create()
  function project(rawInput: unknown, name = 'edit_file') {
    const step = rec.pushUpdate({ sessionUpdate: 'tool_call', toolCallId: String(rec.items.length), name, rawInput })
    return largeEditPresentation(rec.getToolCall(step)!)
  }
  const empty = { Path: 'a', Content: '' }
  const body = 'x'.repeat(4096 - Buffer.byteLength(JSON.stringify(empty)))
  assert.equal(project({ ...empty, Content: body }, 'write_file'), undefined)
  assert.equal(project({ ...empty, Content: body + 'x' }, 'write_file')?.input.editCount, 1)
  for (const key of ['Edits', 'ReplacementChunks']) {
    const pair = (a: string, b: string) => key === 'Edits' ? { Target: a, Replacement: b } : { TargetContent: a, ReplacementContent: b }
    const input = { Path: 'a', [key]: [null, { Replacement: 'missing target' },
      { ...pair('', 'x'), StartLine: 6, EndLine: 3 }, { ...pair('y', ''), StartLine: 12, EndLine: 18 }] }
    const args = { run: 'r', step: 1, tool: 'edit_file', input }
    const call = presentMirrorCall(args)
    assert.equal(call.card, 'diff')
    if (call.card !== 'diff') throw Error('missing call diff')
    assert.deepEqual(call.diffs, [{ path: 'a', oldText: '', newText: 'x' }, { path: 'a', oldText: 'y', newText: '' }])
    assert.deepEqual(capturePreEditLocations({ sessionUpdate: 'tool_call', toolCallId: 't', name: 'edit_file', rawInput: input }),
      [{ path: 'a' }, { path: 'a', line: 12 }])
    const summary = project({ ...input, Description: '\u0001'.repeat(720) })
    assert.equal(summary?.input.editCount, 2)
    assert.equal(summary.input.StartLine, undefined)
    const running = deriveAgyMirrorRowModel({ callId: 'c', argsRaw: JSON.stringify({ ...args, ...summary }) })
    assert.match(running.summary, /拟改.*a.*2 段/)
    assert.match(presentMirrorCall({ ...args, ...summary }).title, /Proposed edit.*a.*2 edits/)
    assert.equal(deriveAgyMirrorRowModel({ callId: 'c', argsRaw: JSON.stringify({ ...args, tool: 'read_file' }) }).category, 'read')
  }
  const long = project({ Path: 'verylong/'.repeat(1000), Content: body })
  assert.ok(Buffer.byteLength(JSON.stringify(long)) < 512)
  assert.ok(long && !('Path' in long.input))
  assert.equal(project({ Path: 'a', Edits: Array(800).fill({ Target: body, Replacement: '' }) })?.input.editCount, undefined)
})

test('fresh edit replay distinguishes final ACP, earlier ACP, proposed input, failed and unfinished receipts', async () => {
  const placeholder = { run: 'old', step: 0, tool: 'tool', title: 'starting', input: { Path: 'stale' } }
  for (const mode of ['actual', 'clipped', 'missing-before', 'earlier', 'input', 'failed', 'unknown']) {
    const store = new AcpRunStore(), rec = store.create()
    const step = rec.pushUpdate({ sessionUpdate: 'tool_call', toolCallId: 'e', status: 'pending' })
    const args = { ...placeholder, run: rec.id, step }
    const prefix = 'common\n'.repeat(mode === 'clipped' ? 4000 : 1400)
    const diff = { type: 'diff', path: 'final.ts', oldText: prefix + 'old-tail', newText: prefix + 'actual-tail' }
    const input = { Path: 'final.ts', Edits: [{ Target: 'proposed-before', Replacement: 'a'.repeat(6000) + 'planned-tail' }] }
    rec.pushUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'e', name: 'edit_file', kind: 'edit', rawInput: input,
      ...(mode === 'earlier' ? { content: [diff] } : mode === 'actual' ? { content: [{ ...diff, newText: 'early-only' }] } : {}) })
    if (mode === 'unknown') rec.finish('stop')
    else rec.pushUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'e', status: mode === 'failed' ? 'failed' : 'completed',
      rawOutput: 'receipt-' + mode, content: mode === 'missing-before' ? [{ type: 'diff', path: 'final.ts', newText: 'new file' }] :
        ['actual', 'clipped', 'failed'].includes(mode) ? [diff] : [{ type: 'content', content: { type: 'text', text: 'receipt-' + mode } }] })
    const tool = defineAgyAcpMirrorTool(store)
    const value = await tool.execute(args, {} as ToolRunContext)
    validateJsonSchemaValue(tool.output.schema, value)
    const content = tool.output.render(args, value as never)
    const meta = JSON.parse(JSON.stringify(tool.output.presentationMeta!(args, value as never)))
    assert.ok(meta.input.bodyOmitted)
    assert.ok(mode === 'unknown' || content[0]?.type === 'text' && content[0].text === 'receipt-' + mode)
    store.forget(rec.id)
    const result = { content, meta, isError: false }
    const host = defineAgyAcpMirrorTool(new AcpRunStore()).presentResult!(args, result)!
    const client = deriveAgyMirrorRowModel({ kind: 'tool-result', callId: 'e', call: { name: 'agy_acp_tool', argsRaw: JSON.stringify(args) }, ...result })
    assert.equal(client.filePath, 'final.ts')
    assert.equal(client.diff, undefined)
    assert.equal(host.card, 'generic')
    const views = [JSON.stringify(host), client.outputText ?? '']
    for (const view of views) {
      if (mode === 'failed' || mode === 'unknown') {
        assert.doesNotMatch(view, /planned-tail|actual-tail|proposed-before/)
        assert.equal(client.state, 'error')
        assert.match(client.outputText!, /receipt-failed|result unknown/i)
      } else if (mode === 'input') {
        assert.match(view, /proposed-before/); assert.match(view, /planned-tail/)
        assert.match(view, /unverified/); assert.ok(Buffer.byteLength(meta.proposedPreview) < 3000)
      } else if (mode === 'earlier') {
        assert.match(view, /Earlier ACP diff/); assert.match(view, /actual-tail/); assert.doesNotMatch(view, /planned-tail/)
      } else if (mode === 'missing-before') {
        assert.match(view, /Incomplete ACP diff/); assert.match(view, /new file/)
        assert.equal(client.filePathLine, undefined)
      } else {
        assert.match(view, /actual-tail/); assert.doesNotMatch(view, /planned-tail|early-only/)
        if (mode === 'actual') {
          assert.equal(client.filePathLine, 1401); assert.match(view, /final.ts:1401/)
          assert.doesNotMatch(view, /common.*common/s)
        } else {
          assert.match(view, /Incomplete ACP diff/); assert.equal(client.filePathLine, undefined)
        }
      }
    }
  }
})

test('legacy results retain input or recorded details as unverified and suppress details on error or interruption', () => {
  const args = { run: 'r', step: 0, tool: 'edit_file', input: { Path: 'a', Target: 'old-plan', Replacement: 'new-plan' } }
  const content = [{ type: 'text' as const, text: 'receipt' }]
  const call = { name: 'agy_acp_tool', argsRaw: JSON.stringify(args) }
  for (const meta of [undefined, { diffs: [{ path: 'b', oldText: 'record-before', newText: 'record-after' }] }]) {
    const host = presentMirrorResult(args, { meta, content, isError: false })
    const client = deriveAgyMirrorRowModel({ callId: 'c', kind: 'tool-result', call, meta, content })
    for (const view of [JSON.stringify(host), JSON.stringify(client)]) {
      assert.match(view, meta ? /record-after/ : /new-plan/)
      assert.match(view, meta ? /unverified|来源未记录/ : /Proposed edit|拟改/)
    }
    for (const stopped of [false, true]) {
      const block = { meta: { ...meta, stopped }, content, isError: !stopped }
      const row = deriveAgyMirrorRowModel({ callId: 'c', kind: 'tool-result', call, ...block })
      const view = presentMirrorResult(args, block)
      assert.equal(row.state, stopped ? 'stopped' : 'error')
      assert.doesNotMatch(JSON.stringify([row, view]), /new-plan|record-after/)
    }
  }
  const unknown = { content: [{ type: 'text' as const, text: 'Tool result unknown: no final execution receipt is available.' }], isError: false }
  const row = deriveAgyMirrorRowModel({ kind: 'tool-result', callId: 'c', call, ...unknown })
  assert.equal(row.state, 'error')
  assert.doesNotMatch(JSON.stringify([row, presentMirrorResult(args, unknown)]), /new-plan/)

})
