import assert from 'node:assert/strict'
import test from 'node:test'
// @ts-expect-error React is supplied without its declaration package
import React from 'react'
// @ts-expect-error ReactDOM is supplied without its declaration package
import { renderToStaticMarkup } from 'react-dom/server'
import { SessionsPanel } from '../src/client/sessions-panel.ts'
import type { SessionSummary } from '../src/common/types.ts'

function renderSession(contextUsed: number | null, contextSize: number): string {
  const session: SessionSummary = {
    accountId: 'work', dshSessionKey: 'chat', acpSessionId: 'acp', cwd: '/',
    currentModel: 'model', currentEffort: '', currentMode: 'default', lastActiveAt: 1,
    contextUsed, contextSize,
  }
  return renderToStaticMarkup(React.createElement(SessionsPanel, {
    sessions: [session], accounts: [], notice: '', busy: false, resettingSessions: false,
    sessionMsg: '', onResetSessions() {},
  }))
}

test('session details distinguish the latest AGY report from the DSH history estimate', () => {
  const html = renderSession(500, 2000)
  assert.match(html, /上下文占用取自 AGY 最近一次原生上报。DSH 压缩历史消息时单独估算用量。/)
  assert.match(html, /ACP 上下文 500 \/ 2\.0k（25\.0%）/)
})

test('unknown usage or capacity omits the percentage, while a reported zero is displayed', () => {
  for (const capacity of [0, 2000]) {
    const html = renderSession(null, capacity)
    assert.match(html, /ACP 上下文 待上报 ·/)
    assert.doesNotMatch(html, /role="progressbar"/)
  }
  const partial = renderSession(500, 0)
  assert.match(partial, /ACP 上下文 500（容量未知） ·/)
  assert.doesNotMatch(partial, /role="progressbar"/)

  const zero = renderSession(0, 2000)
  assert.match(zero, /ACP 上下文 0 \/ 2\.0k（0\.0%）/)
  assert.match(zero, /aria-valuenow="0"/)
})
