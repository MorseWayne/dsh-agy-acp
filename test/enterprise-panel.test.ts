import assert from 'node:assert/strict'
import test from 'node:test'
// @ts-expect-error React is supplied without its declaration package
import React from 'react'
// @ts-expect-error ReactDOM is supplied without its declaration package
import { renderToStaticMarkup } from 'react-dom/server'
import type {
  AccountHealthSnapshot,
  AccountLoginSessionSnapshot,
  StatusSnapshot,
} from '../src/common/types.ts'
import { AccountCard } from '../src/client/account-card.ts'
import {
  formatAccountAuthOutcome,
  formatAuthMethodBadge,
  formatAuthVerificationBadge,
  formatEnterpriseMetaParts,
  shouldAutoFetchQuota,
} from '../src/client/account-display.ts'
import { AccountsPanel, BusinessStartFallbackBanner, ManualLoginFallbackPanel } from '../src/client/accounts-panel.ts'
import {
  SESSION_ENDED_HINT,
  applyLoginTransition,
  mergePrivateLoginSnapshot,
  resolveLoginStartOutcome,
  resolveSubmissionWithConflictSync,
  resolveWizardDisplay,
  shouldSyncPrivateLoginOnSseChange,
} from '../src/client/enterprise-login-state.ts'
import {
  fetchAccountLoginState,
  postJson,
  prepareManualEnterpriseLogin,
  refreshAccountAuth,
  startAccountLogin,
  submitAccountLoginCode,
  submitAccountLoginStep,
} from '../src/client/panel-actions.ts'

const now = 1_750_000_000_000

function makeBusinessAccount(overrides: Partial<AccountHealthSnapshot> = {}): AccountHealthSnapshot {
  return {
    id: 'corp-gcp',
    label: '研发企业号',
    email: 'dev@company.example',
    enabled: true,
    source: 'managed',
    authMethod: 'oauth-business',
    authStatus: 'logged_in',
    authVerification: 'verified',
    gcpProjectId: 'acme-genai-prod',
    gcpLocation: 'us',
    userTier: 'enterprise',
    tierDisplayName: 'Gemini Enterprise',
    quotaRefreshUnavailable: '企业号不适用个人配额直查，配额由对应 Google Cloud 项目管理',
    hasSandboxHome: true,
    editable: true,
    canInteractiveLogin: true,
    activeLeases: 0,
    families: {},
    lastError: null,
    lastUsedAt: null,
    ...overrides,
  }
}

function makeStatus(accounts: AccountHealthSnapshot[]): StatusSnapshot {
  return {
    providerId: 'antigravity-acp',
    enabled: true,
    connected: true,
    agentName: 'agy',
    agentVersion: '1.5.17',
    tierName: 'Enterprise',
    activeSessions: 0,
    sessions: [],
    mcpBridgeActive: false,
    usageTotals: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0 },
    accounts,
    models: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high'] }],
    config: {
      agyBin: '',
      workspaceRoot: '',
      defaultModel: '',
      defaultEffort: '',
      mcpBridge: false,
      sessionIdleTtlMs: 1_800_000,
      requestTimeoutMs: 600_000,
    },
    lastError: null,
    updatedAt: now,
  }
}

function makeLogin(overrides: Partial<AccountLoginSessionSnapshot> = {}): AccountLoginSessionSnapshot {
  return {
    loginId: 'secret-login-id-123',
    accountId: 'pending-biz-1',
    accountLabel: '新企业号',
    isNewAccount: true,
    authMethod: 'oauth-business',
    state: 'awaiting_code',
    stepVersion: 1,
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=private-token',
    message: '请在浏览器完成企业号授权',
    startedAt: now,
    expiresAt: now + 600_000,
    ...overrides,
  }
}

test('panel-actions covers enterprise login start, state, code, multi-step, manual prepare, and refresh-auth APIs', async () => {
  const calls: Array<{ url: string; method: string; body?: unknown }> = []
  const biz = makeBusinessAccount()
  const status = makeStatus([biz])
  const login = makeLogin({ state: 'awaiting_subscription', stepVersion: 2 })

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ url, method, body })

    if (url.startsWith('/plugins/agy-acp/accounts/login/state')) {
      if (url.includes('missing-id')) {
        return Response.json({ error: '登录会话不存在' }, { status: 404 })
      }
      return Response.json({ ok: true, login, status })
    }
    if (url === '/plugins/agy-acp/accounts/manual-login/prepare') {
      return Response.json({
        ok: true,
        accountId: 'corp-gcp',
        manualCommand: "env -i HOME='/tmp/sandbox' agy",
        status,
      })
    }
    if (url === '/plugins/agy-acp/accounts/refresh-auth') {
      return Response.json({ ok: true, status })
    }
    return Response.json({ ok: true, login, status })
  }

  const started = await startAccountLogin(
    {
      authMethod: 'oauth-business',
      label: '研发企业号',
      proxyUrl: 'http://127.0.0.1:7890',
      gcpProjectId: 'acme-genai-prod',
      gcpLocation: 'eu',
    },
    mockFetch,
  )
  assert.equal(started.ok, true)
  assert.equal(started.login?.loginId, login.loginId)
  assert.deepEqual(calls.at(-1), {
    url: '/plugins/agy-acp/accounts/login/start',
    method: 'POST',
    body: {
      authMethod: 'oauth-business',
      label: '研发企业号',
      proxyUrl: 'http://127.0.0.1:7890',
      gcpProjectId: 'acme-genai-prod',
      gcpLocation: 'eu',
    },
  })

  const stateOk = await fetchAccountLoginState('secret-login-id-123', mockFetch)
  assert.equal(stateOk.ok, true)
  assert.equal(stateOk.notFound, undefined)
  assert.equal(stateOk.login?.state, 'awaiting_subscription')
  assert.equal(calls.at(-1)?.url, '/plugins/agy-acp/accounts/login/state?loginId=secret-login-id-123')
  assert.equal(calls.at(-1)?.method, 'GET')

  const state404 = await fetchAccountLoginState('missing-id', mockFetch)
  assert.equal(state404.ok, false)
  assert.equal(state404.notFound, true)

  const codeRes = await submitAccountLoginCode('secret-login-id-123', '4/auth-code', mockFetch)
  assert.equal(codeRes.ok, true)
  assert.deepEqual(calls.at(-1), {
    url: '/plugins/agy-acp/accounts/login/code',
    method: 'POST',
    body: { loginId: 'secret-login-id-123', code: '4/auth-code' },
  })

  await submitAccountLoginStep(
    { loginId: 'secret-login-id-123', stepVersion: 2, action: 'select_subscription', subscriptionId: 'sub-0' },
    mockFetch,
  )
  assert.deepEqual(calls.at(-1), {
    url: '/plugins/agy-acp/accounts/login/step',
    method: 'POST',
    body: { loginId: 'secret-login-id-123', stepVersion: 2, action: 'select_subscription', subscriptionId: 'sub-0' },
  })

  await submitAccountLoginStep(
    { loginId: 'secret-login-id-123', stepVersion: 2, action: 'manual_project' },
    mockFetch,
  )
  assert.deepEqual(calls.at(-1)?.body, {
    loginId: 'secret-login-id-123',
    stepVersion: 2,
    action: 'manual_project',
  })

  await submitAccountLoginStep(
    {
      loginId: 'secret-login-id-123',
      stepVersion: 3,
      action: 'manual_project',
      gcpProjectId: 'acme-genai-prod',
      gcpLocation: 'global',
    },
    mockFetch,
  )
  assert.deepEqual(calls.at(-1)?.body, {
    loginId: 'secret-login-id-123',
    stepVersion: 3,
    action: 'manual_project',
    gcpProjectId: 'acme-genai-prod',
    gcpLocation: 'global',
  })

  await submitAccountLoginStep(
    { loginId: 'secret-login-id-123', stepVersion: 4, action: 'confirm_self_assign', confirm: true },
    mockFetch,
  )
  assert.deepEqual(calls.at(-1)?.body, {
    loginId: 'secret-login-id-123',
    stepVersion: 4,
    action: 'confirm_self_assign',
    confirm: true,
  })

  const manual = await prepareManualEnterpriseLogin(
    { accountId: 'corp-gcp', gcpProjectId: 'acme-genai-prod', gcpLocation: 'us' },
    mockFetch,
  )
  assert.equal(manual.ok, true)
  assert.equal(manual.accountId, 'corp-gcp')
  assert.match(manual.manualCommand ?? '', /^env -i /)
  assert.deepEqual(calls.at(-1), {
    url: '/plugins/agy-acp/accounts/manual-login/prepare',
    method: 'POST',
    body: { accountId: 'corp-gcp', gcpProjectId: 'acme-genai-prod', gcpLocation: 'us' },
  })

  const refreshed = await refreshAccountAuth('corp-gcp', mockFetch)
  assert.equal(refreshed.ok, true)
  assert.equal(refreshed.status?.accounts[0]?.authVerification, 'verified')
  assert.deepEqual(calls.at(-1), {
    url: '/plugins/agy-acp/accounts/refresh-auth',
    method: 'POST',
    body: { accountId: 'corp-gcp' },
  })
})

test('redacted SSE activeLogin NEVER overwrites window-owned localLogin private fields and renders read-only hint in other windows', () => {
  const privateLocal = makeLogin({
    loginId: 'private-cap-id',
    state: 'awaiting_subscription',
    stepVersion: 2,
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=secret',
    subscriptions: [
      { id: 'sub-0', label: 'Engineering Enterprise', projectId: 'eng-proj-1', location: 'global' },
    ],
    canEnterProjectManually: true,
    selfAssignPrompt: 'Self-assign license?',
    manualCommand: "env -i HOME='/isolated' agy",
  })

  const redactedSse: AccountLoginSessionSnapshot = {
    loginId: '',
    accountId: privateLocal.accountId,
    accountLabel: privateLocal.accountLabel,
    authMethod: 'oauth-business',
    state: 'awaiting_subscription',
    stepVersion: 2,
    message: 'Google 账号登录',
    startedAt: now,
    expiresAt: now + 600_000,
    isNewAccount: true,
  }

  // Merging redacted SSE snapshot must keep ALL private fields intact
  const merged = mergePrivateLoginSnapshot(privateLocal, redactedSse)
  assert.equal(merged, privateLocal)
  assert.equal(merged?.loginId, 'private-cap-id')
  assert.equal(merged?.authUrl, privateLocal.authUrl)
  assert.deepEqual(merged?.subscriptions, privateLocal.subscriptions)
  assert.equal(merged?.selfAssignPrompt, privateLocal.selfAssignPrompt)
  assert.equal(merged?.manualCommand, privateLocal.manualCommand)

  // Stale stepVersion from an older response must not roll back a newer localLogin
  const stalePrivate = { ...privateLocal, stepVersion: 1, state: 'awaiting_code' as const }
  assert.equal(mergePrivateLoginSnapshot(privateLocal, stalePrivate), privateLocal)

  // Wizard display keeps interactive localLogin when present
  const ownedMode = resolveWizardDisplay(privateLocal, redactedSse)
  assert.equal(ownedMode.kind, 'interactive')
  if (ownedMode.kind === 'interactive') {
    assert.equal(ownedMode.login.loginId, 'private-cap-id')
    assert.equal(ownedMode.login.subscriptions?.length, 1)
  }

  // Same state & stepVersion on SSE does not require redundant private fetch
  assert.equal(shouldSyncPrivateLoginOnSseChange(privateLocal, redactedSse, redactedSse), false)
  // Step version or state advance on SSE triggers private state sync
  assert.equal(
    shouldSyncPrivateLoginOnSseChange(privateLocal, redactedSse, { ...redactedSse, stepVersion: 3, state: 'awaiting_project' }),
    true,
  )
  // SSE activeLogin cleared while localLogin still active triggers private state sync
  assert.equal(shouldSyncPrivateLoginOnSseChange(privateLocal, redactedSse, null), true)

  // Another window with NO localLogin sees a concise read-only banner + cancel button (never an editable form)
  const otherMode = resolveWizardDisplay(null, redactedSse)
  assert.equal(otherMode.kind, 'other_window')
  const otherHtml = renderToStaticMarkup(
    React.createElement(AccountsPanel, {
      accounts: [],
      activeLogin: redactedSse,
      applyStatus: () => {},
    }),
  )
  assert.match(otherHtml, /另一窗口正在进行登录，请在该窗口完成或点击取消/)
  assert.match(otherHtml, />取消登录<\/button>/)
  assert.doesNotMatch(otherHtml, /粘贴授权码|提交并继续下一步|选择此订阅/)
})

test('enterprise wizard multi-step transitions never close prematurely and render every stage cleanly', () => {
  const baseAccounts: AccountHealthSnapshot[] = []
  const step0 = makeLogin({ state: 'awaiting_code', stepVersion: 0 })

  // Stage 1: awaiting_code -> renders business title, next-step CTA, and SSH fallback
  const codeHtml = renderToStaticMarkup(
    React.createElement(AccountsPanel, { accounts: baseAccounts, activeLogin: step0, applyStatus: () => {} }),
  )
  assert.match(codeHtml, /\+ 添加个人号/)
  assert.match(codeHtml, /\+ 添加企业号（GCP 项目）/)
  assert.match(codeHtml, /企业号 · Google Cloud 项目登录/)
  assert.match(codeHtml, /打开 Google 登录页/)
  assert.match(codeHtml, /复制登录链接（适合无痕窗口）/)
  assert.match(codeHtml, /提交并继续下一步/)
  assert.match(codeHtml, /在 SSH 终端手动登录（兜底）/)

  // Submitting code for enterprise advances to awaiting_subscription (must NOT close wizard)
  const subSnapshot = makeLogin({
    state: 'awaiting_subscription',
    stepVersion: 1,
    subscriptions: [
      { id: 'sub-0', label: 'Engineering Gemini', projectId: 'eng-prod-01', location: 'global', detail: '组织订阅' },
      { id: 'sub-1', label: 'Research Lab', projectId: 'res-eu-02', location: 'eu' },
    ],
    canEnterProjectManually: true,
    message: '请选择企业订阅或手动填写项目',
  })
  const t1 = applyLoginTransition(step0, { ok: true, login: subSnapshot }, baseAccounts, 0, 'err')
  assert.equal(t1.completed, false)
  assert.equal(t1.nextLocalLogin?.state, 'awaiting_subscription')
  assert.equal(t1.nextLocalLogin?.subscriptions?.length, 2)

  const subHtml = renderToStaticMarkup(
    React.createElement(AccountsPanel, { accounts: baseAccounts, activeLogin: t1.nextLocalLogin, applyStatus: () => {} }),
  )
  assert.match(subHtml, /第 2 步 · 选择企业订阅/)
  assert.match(subHtml, /Engineering Gemini/)
  assert.match(subHtml, /项目 eng-prod-01 · 区域 global · 组织订阅/)
  assert.match(subHtml, /Research Lab/)
  assert.match(subHtml, /选择此订阅/)
  assert.match(subHtml, /找不到订阅？手动输入 Google Cloud 项目 ID/)

  // Stage 2B: awaiting_project -> project input + global/us/eu location select, NEVER Pay As You Go
  const projSnapshot = makeLogin({
    state: 'awaiting_project',
    stepVersion: 2,
    gcpProjectId: 'acme-genai-prod',
    gcpLocation: 'global',
    message: '请输入 Google Cloud 项目 ID 与区域',
  })
  const t2 = applyLoginTransition(t1.nextLocalLogin!, { ok: true, login: projSnapshot }, baseAccounts, 0, 'err')
  assert.equal(t2.completed, false)
  assert.equal(t2.nextLocalLogin?.state, 'awaiting_project')

  const projHtml = renderToStaticMarkup(
    React.createElement(AccountsPanel, { accounts: baseAccounts, activeLogin: t2.nextLocalLogin, applyStatus: () => {} }),
  )
  assert.match(projHtml, /第 2 步 · 填写 GCP 项目/)
  assert.match(projHtml, /aria-label="Google Cloud 项目 ID"/)
  assert.match(projHtml, /value="acme-genai-prod"/)
  assert.match(projHtml, /aria-label="Google Cloud 区域"/)
  assert.match(projHtml, /value="global"[^>]*selected=""/)
  assert.match(projHtml, /value="us"/)
  assert.match(projHtml, /value="eu"/)
  assert.match(projHtml, /确认项目并继续/)
  assert.doesNotMatch(projHtml, /Pay As You Go|按量付费/)

  // Stage 3: awaiting_self_assign -> explicit manual confirmation buttons
  const assignSnapshot = makeLogin({
    state: 'awaiting_self_assign',
    stepVersion: 3,
    selfAssignPrompt: 'Google 询问是否为 dev@company.example 自助分配 Gemini Enterprise 许可？',
    message: '等待确认自助分配许可',
  })
  const t3 = applyLoginTransition(t2.nextLocalLogin!, { ok: true, login: assignSnapshot }, baseAccounts, 0, 'err')
  assert.equal(t3.completed, false)
  assert.equal(t3.nextLocalLogin?.state, 'awaiting_self_assign')

  const assignHtml = renderToStaticMarkup(
    React.createElement(AccountsPanel, { accounts: baseAccounts, activeLogin: t3.nextLocalLogin, applyStatus: () => {} }),
  )
  assert.match(assignHtml, /需要你手动确认企业许可分配/)
  assert.match(assignHtml, /自助分配 Gemini Enterprise 许可/)
  assert.match(assignHtml, />确认分配许可<\/button>/)
  assert.match(assignHtml, />取消<\/button>/)

  // Stage 4: verifying -> progress message
  const verifyingHtml = renderToStaticMarkup(
    React.createElement(AccountsPanel, {
      accounts: baseAccounts,
      activeLogin: makeLogin({ state: 'verifying', stepVersion: 4 }),
      applyStatus: () => {},
    }),
  )
  assert.match(verifyingHtml, /正在保存并在线验证…/)

  // Stage 5: succeeded -> closes wizard and differentiates verified vs local_only banners
  const verifiedAccount = makeBusinessAccount({ id: 'corp-gcp', label: 'Work GCP', authVerification: 'verified' })
  const tVerified = applyLoginTransition(
    t3.nextLocalLogin!,
    {
      ok: true,
      login: makeLogin({ state: 'succeeded', stepVersion: 4, accountId: 'corp-gcp', accountLabel: 'Work GCP' }),
      status: makeStatus([verifiedAccount]),
    },
    baseAccounts,
    0,
    'err',
  )
  assert.equal(tVerified.completed, true)
  assert.equal(tVerified.nextLocalLogin, null)
  assert.match(tVerified.bannerMessage ?? '', /已在线验证并刷新模型列表/)

  const localOnlyAccount = makeBusinessAccount({ id: 'corp-local', label: 'Offline GCP', authVerification: 'local_only' })
  const tLocalOnly = applyLoginTransition(
    t3.nextLocalLogin!,
    {
      ok: true,
      login: makeLogin({ state: 'succeeded', stepVersion: 4, accountId: 'corp-local', accountLabel: 'Offline GCP' }),
      status: makeStatus([localOnlyAccount]),
    },
    baseAccounts,
    0,
    'err',
  )
  assert.equal(tLocalOnly.completed, true)
  assert.equal(tLocalOnly.nextLocalLogin, null)
  assert.match(tLocalOnly.bannerMessage ?? '', /凭据已保存，在线验证待完成/)
  assert.match(tLocalOnly.bannerMessage ?? '', /刷新状态/)

  // 404 on existing account re-login must NEVER masquerade as success even when the account was already logged_in
  const existingRelogin = makeLogin({ isNewAccount: false, accountId: 'corp-gcp', accountLabel: 'Work GCP' })
  const t404Existing = applyLoginTransition(
    existingRelogin,
    { ok: false, httpStatus: 404, notFound: true },
    [verifiedAccount],
    1,
    'err',
  )
  assert.equal(t404Existing.completed, false)
  assert.equal(t404Existing.nextLocalLogin, null)
  assert.equal(t404Existing.bannerMessage, SESSION_ENDED_HINT)
  assert.doesNotMatch(t404Existing.bannerMessage ?? '', /已在线验证|已重新登录|登录成功/)

  // 404 on a brand-new account succeeds ONLY when that new account has actually appeared in accounts
  const newAccount404Appeared = applyLoginTransition(
    makeLogin({ isNewAccount: true, accountId: 'corp-gcp', accountLabel: 'Work GCP' }),
    { ok: false, httpStatus: 404, notFound: true },
    [verifiedAccount],
    0,
    'err',
  )
  assert.equal(newAccount404Appeared.completed, true)
  assert.equal(newAccount404Appeared.nextLocalLogin, null)
  assert.match(newAccount404Appeared.bannerMessage ?? '', /已在线验证/)

  const newAccount404Missing = applyLoginTransition(
    makeLogin({ isNewAccount: true, accountId: 'pending-missing', accountLabel: '新企业号' }),
    { ok: false, httpStatus: 404, notFound: true },
    [],
    0,
    'err',
  )
  assert.equal(newAccount404Missing.completed, false)
  assert.equal(newAccount404Missing.nextLocalLogin, null)
  assert.equal(newAccount404Missing.bannerMessage, SESSION_ENDED_HINT)

  // Failed business wizard highlights SSH terminal fallback
  const failedHtml = renderToStaticMarkup(
    React.createElement(AccountsPanel, {
      accounts: baseAccounts,
      activeLogin: makeLogin({
        state: 'failed',
        message: '页面引导超时，请在隔离终端完成登录',
        manualCommand: "env -i HOME='/tmp/iso' agy",
      }),
      applyStatus: () => {},
    }),
  )
  assert.match(failedHtml, /agy-acp-wizard-fallback--highlight/)
  assert.match(failedHtml, /env -i HOME=&#x27;\/tmp\/iso&#x27; agy/)
  assert.match(failedHtml, /复制终端命令/)
})

test('ManualLoginFallbackPanel renders isolated SSH command and takeover CTA, and outcome messages distinguish verified vs local_only', () => {
  const html = renderToStaticMarkup(
    React.createElement(ManualLoginFallbackPanel, {
      manualLogin: {
        accountId: 'corp-gcp',
        accountLabel: '研发企业号',
        manualCommand: "env -i HOME='/var/dsh/accounts/corp-gcp' XDG_CONFIG_HOME='/var/dsh/accounts/corp-gcp/.config' agy",
      },
      copiedCommand: false,
      refreshing: false,
      feedback: '',
      onCopyCommand: () => {},
      onRefreshAuth: () => {},
      onClose: () => {},
    }),
  )
  assert.match(html, /SSH 终端手动登录 · 研发企业号/)
  assert.match(html, /企业号隔离目录兜底/)
  assert.match(html, /env -i HOME=/)
  assert.match(html, />复制终端命令<\/button>/)
  assert.match(html, />我已在终端完成登录，刷新接管<\/button>/)

  assert.match(
    formatAccountAuthOutcome(makeBusinessAccount({ authVerification: 'verified' }), '研发企业号', { isRefresh: true }),
    /已在线验证并刷新模型列表/,
  )
  assert.match(
    formatAccountAuthOutcome(makeBusinessAccount({ authVerification: 'local_only' }), '研发企业号', { isRefresh: true }),
    /凭据已保存，在线验证待完成/,
  )
})

test('AccountCard renders enterprise badges, GCP metadata, verified vs local_only states, refresh-auth/manual buttons, and skips personal quota auto-fetch', () => {
  const verifiedBiz = makeBusinessAccount({ authVerification: 'verified' })
  assert.deepEqual(formatAuthMethodBadge(verifiedBiz), { label: '企业号 · GCP', tone: 'info' })
  assert.deepEqual(formatAuthMethodBadge({ authMethod: 'oauth-personal' }), { label: '个人号', tone: 'neutral' })
  assert.equal(formatAuthVerificationBadge(verifiedBiz)?.label, '已在线验证')
  assert.equal(formatAuthVerificationBadge(verifiedBiz)?.tone, 'success')
  assert.deepEqual(formatEnterpriseMetaParts(verifiedBiz), [
    '项目 acme-genai-prod',
    '区域 us',
    '计划 Gemini Enterprise',
  ])

  // Enterprise accounts NEVER auto-fetch personal quota even if quotaRefreshUnavailable is omitted
  assert.equal(shouldAutoFetchQuota(verifiedBiz, now, true), false)
  assert.equal(shouldAutoFetchQuota({ ...verifiedBiz, quotaRefreshUnavailable: undefined }, now, true), false)

  const verifiedHtml = renderToStaticMarkup(
    React.createElement(AccountCard, {
      account: verifiedBiz,
      applyStatus: () => {},
      onStartLogin: () => {},
      onManualLogin: () => {},
    }),
  )
  assert.match(verifiedHtml, /agy-acp-pill--info[^>]*>企业号 · GCP<\/span>/)
  assert.match(verifiedHtml, /agy-acp-pill--success[^>]*>已在线验证<\/span>/)
  assert.match(verifiedHtml, /项目 acme-genai-prod · 区域 us · 计划 Gemini Enterprise/)
  assert.match(verifiedHtml, /aria-label="刷新 研发企业号 的认证状态"[^>]*>刷新状态<\/button>/)
  assert.match(verifiedHtml, /aria-label="终端登录 研发企业号"[^>]*>终端登录<\/button>/)
  assert.match(verifiedHtml, /企业号不适用个人配额直查/)
  assert.match(verifiedHtml, /<button[^>]*disabled=""[^>]*aria-label="刷新 研发企业号 的配额"/)

  // local_only NEVER masquerades as verified
  const localOnlyBiz = makeBusinessAccount({
    authVerification: 'local_only',
    tierDisplayName: undefined,
    userTier: 'paid',
  })
  const localOnlyHtml = renderToStaticMarkup(
    React.createElement(AccountCard, { account: localOnlyBiz, applyStatus: () => {} }),
  )
  assert.match(localOnlyHtml, /agy-acp-pill--warn[^>]*>已保存 · 待在线验证<\/span>/)
  assert.doesNotMatch(localOnlyHtml, />已在线验证<\/span>/)
  assert.match(localOnlyHtml, /项目 acme-genai-prod · 区域 us · 计划 paid/)
  // Even standalone AccountCard without explicit onRefreshAuth renders "刷新状态" for managed business accounts
  assert.match(localOnlyHtml, />刷新状态<\/button>/)

  // Personal account shows "个人号" badge and does not show business-only controls
  const personalHtml = renderToStaticMarkup(
    React.createElement(AccountCard, {
      account: {
        ...verifiedBiz,
        id: 'alice',
        label: 'Alice',
        authMethod: 'oauth-personal',
        authVerification: 'verified',
        gcpProjectId: undefined,
        gcpLocation: undefined,
        userTier: undefined,
        tierDisplayName: undefined,
        quotaRefreshUnavailable: undefined,
      },
      applyStatus: () => {},
    }),
  )
  assert.match(personalHtml, />个人号<\/span>/)
  assert.doesNotMatch(personalHtml, /企业号 · GCP|已在线验证|已保存 · 待在线验证|>刷新状态<\/button>|>终端登录<\/button>/)
})

test('new enterprise account can always launch SSH terminal fallback even when PTY start fails', async () => {
  // Top action bar always offers direct SSH terminal enterprise login without waiting for PTY startup
  const emptyPanelHtml = renderToStaticMarkup(
    React.createElement(AccountsPanel, {
      accounts: [],
      agyFound: true,
      applyStatus: () => {},
    }),
  )
  assert.match(emptyPanelHtml, /\+ 添加企业号（GCP 项目）/)
  assert.match(emptyPanelHtml, />终端登录企业号<\/button>/)

  // Simulate PTY startup failure (e.g., missing python3 / unrecognized first screen / startup timeout)
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url === '/plugins/agy-acp/accounts/login/start') {
      return Response.json(
        { error: '未检测到 python3，无法启动企业号交互引导，请改用隔离终端手动登录' },
        { status: 500 },
      )
    }
    if (url === '/plugins/agy-acp/accounts/manual-login/prepare') {
      return Response.json({
        ok: true,
        accountId: 'biz-new-1',
        manualCommand: "env -i HOME='/var/dsh/accounts/biz-new-1' agy",
      })
    }
    return Response.json({ ok: false }, { status: 404 })
  }

  const startRes = await startAccountLogin({ authMethod: 'oauth-business' }, mockFetch)
  assert.equal(startRes.ok, false)
  assert.equal(startRes.httpStatus, 500)
  assert.equal(startRes.login, undefined)

  const startOutcome = resolveLoginStartOutcome({ authMethod: 'oauth-business' }, startRes)
  assert.equal(startOutcome.accepted, true)
  assert.ok(startOutcome.businessStartFailure)
  assert.match(startOutcome.businessStartFailure.message, /未检测到 python3/)

  // Failure banner renders prominent SSH fallback CTA
  const bannerHtml = renderToStaticMarkup(
    React.createElement(BusinessStartFallbackBanner, {
      failure: startOutcome.businessStartFailure,
      preparing: false,
      agyFound: true,
      onStartManualLogin: () => {},
      onDismiss: () => {},
    }),
  )
  assert.match(bannerHtml, /agy-acp-wizard-fallback--highlight/)
  assert.match(bannerHtml, /企业号页面引导启动失败/)
  assert.match(bannerHtml, /未检测到 python3/)
  assert.match(bannerHtml, />改用 SSH 终端手动登录（兜底）<\/button>/)

  // Clicking the fallback CTA invokes prepareManualEnterpriseLogin and renders ManualLoginFallbackPanel
  const prepared = await prepareManualEnterpriseLogin({}, mockFetch)
  assert.equal(prepared.ok, true)
  assert.equal(prepared.httpStatus, 200)
  assert.equal(prepared.accountId, 'biz-new-1')
  const manualHtml = renderToStaticMarkup(
    React.createElement(ManualLoginFallbackPanel, {
      manualLogin: {
        accountId: prepared.accountId!,
        accountLabel: prepared.accountId!,
        manualCommand: prepared.manualCommand!,
      },
      copiedCommand: false,
      refreshing: false,
      feedback: '',
      onCopyCommand: () => {},
      onRefreshAuth: () => {},
      onClose: () => {},
    }),
  )
  assert.match(manualHtml, /env -i HOME=&#x27;\/var\/dsh\/accounts\/biz-new-1&#x27; agy/)
  assert.match(manualHtml, />我已在终端完成登录，刷新接管<\/button>/)

  // Stale or cancelled startAccountLogin response is ignored
  const staleOutcome = resolveLoginStartOutcome(
    { authMethod: 'oauth-business' },
    { ok: true, login: makeLogin({ loginId: 'late-start-1' }) },
    { isStaleRequest: true },
  )
  assert.equal(staleOutcome.accepted, false)
  const cancelledOutcome = resolveLoginStartOutcome(
    { authMethod: 'oauth-business' },
    { ok: true, login: makeLogin({ loginId: 'cancelled-start-1' }) },
    { cancelledLoginIds: new Set(['cancelled-start-1']) },
  )
  assert.equal(cancelledOutcome.accepted, false)
})

test('409 conflict automatically fetches private login state and smoothly advances to the latest step', async () => {
  const loginId = 'biz-409-session'
  let currentLocal: AccountLoginSessionSnapshot | null = makeLogin({
    loginId,
    state: 'awaiting_subscription',
    stepVersion: 1,
  })
  const advancedSnapshot = makeLogin({
    loginId,
    state: 'awaiting_project',
    stepVersion: 2,
    gcpProjectId: 'acme-genai-prod',
    gcpLocation: 'global',
    message: '请输入 Google Cloud 项目 ID 与区域',
  })

  const fetchedUrls: string[] = []
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    fetchedUrls.push(url)
    if (url === '/plugins/agy-acp/accounts/login/step' || url === '/plugins/agy-acp/accounts/login/code') {
      return Response.json({ error: '步骤版本已过期，请同步最新状态' }, { status: 409 })
    }
    if (url === `/plugins/agy-acp/accounts/login/state?loginId=${encodeURIComponent(loginId)}`) {
      return Response.json({ ok: true, login: advancedSnapshot })
    }
    return Response.json({ error: 'not found' }, { status: 404 })
  }

  // Verify postJson & step/code helpers propagate httpStatus === 409
  const rawPost = await postJson('/plugins/agy-acp/accounts/login/code', { loginId, code: 'abc' }, mockFetch)
  assert.equal(rawPost.ok, false)
  assert.equal(rawPost.httpStatus, 409)

  const stepRes = await submitAccountLoginStep(
    { loginId, stepVersion: 1, action: 'select_subscription', subscriptionId: 'sub-0' },
    mockFetch,
  )
  assert.equal(stepRes.ok, false)
  assert.equal(stepRes.httpStatus, 409)

  const transition = await resolveSubmissionWithConflictSync(stepRes, {
    requestLoginId: loginId,
    requestStepVersion: 1,
    getCurrentLocalLogin: () => currentLocal,
    getActiveLoginId: () => loginId,
    getCancelledLoginIds: () => new Set<string>(),
    getCurrentAccounts: () => [],
    prevAccountsCount: 0,
    fallbackError: '步骤失败',
    fetchLatestState: id => fetchAccountLoginState(id, mockFetch),
  })

  assert.equal(transition.ignored, undefined)
  assert.equal(transition.completed, false)
  assert.equal(transition.nextLocalLogin?.state, 'awaiting_project')
  assert.equal(transition.nextLocalLogin?.stepVersion, 2)
  assert.equal(transition.feedbackMessage, '')
  assert.ok(fetchedUrls.includes(`/plugins/agy-acp/accounts/login/state?loginId=${loginId}`))

  // 409 on code submit where server already finished on an existing logged_in account returns 404 -> never claims success
  const existingRelogin = makeLogin({
    loginId: 'relogin-409',
    isNewAccount: false,
    accountId: 'corp-gcp',
    accountLabel: '研发企业号',
    state: 'awaiting_code',
    stepVersion: 0,
  })
  const verifiedAccount = makeBusinessAccount({ id: 'corp-gcp', authStatus: 'logged_in', authVerification: 'verified' })
  const reloginTransition = await resolveSubmissionWithConflictSync(
    { ok: false, httpStatus: 409, error: '登录会话状态冲突' },
    {
      requestLoginId: 'relogin-409',
      requestStepVersion: 0,
      getCurrentLocalLogin: () => existingRelogin,
      getActiveLoginId: () => 'relogin-409',
      getCancelledLoginIds: () => new Set<string>(),
      getCurrentAccounts: () => [verifiedAccount],
      prevAccountsCount: 1,
      fallbackError: '授权码验证失败',
      fetchLatestState: async () => ({ ok: false, httpStatus: 404, notFound: true }),
    },
  )
  assert.equal(reloginTransition.completed, false)
  assert.equal(reloginTransition.nextLocalLogin, null)
  assert.equal(reloginTransition.bannerMessage, SESSION_ENDED_HINT)
})

test('late responses never overwrite a higher stepVersion or resurrect a cancelled/switched wizard', async () => {
  const loginId = 'biz-race-session'
  const newerStep = makeLogin({
    loginId,
    state: 'awaiting_self_assign',
    stepVersion: 3,
    selfAssignPrompt: '确认分配企业许可？',
  })
  const staleStep = makeLogin({
    loginId,
    state: 'awaiting_subscription',
    stepVersion: 2,
  })
  const staleTerminal = makeLogin({
    loginId,
    state: 'failed',
    stepVersion: 2,
    message: '旧步骤失败',
  })

  // 1. Direct merge rejects lower stepVersion (including terminal) and mismatched/cancelled loginId
  assert.equal(mergePrivateLoginSnapshot(newerStep, staleStep), newerStep)
  assert.equal(mergePrivateLoginSnapshot(newerStep, staleTerminal), newerStep)
  assert.equal(
    mergePrivateLoginSnapshot(newerStep, makeLogin({ loginId: 'other-session', stepVersion: 9 })),
    newerStep,
  )
  assert.equal(
    mergePrivateLoginSnapshot(null, makeLogin({ loginId, stepVersion: 4 }), {
      activeLoginId: null,
      cancelledLoginIds: new Set([loginId]),
    }),
    null,
  )

  // 2. Late HTTP response after SSE already advanced localLogin to stepVersion 3 is ignored
  const lateStepResult = await resolveSubmissionWithConflictSync(
    { ok: true, httpStatus: 200, login: staleStep },
    {
      requestLoginId: loginId,
      requestStepVersion: 1,
      getCurrentLocalLogin: () => newerStep,
      getActiveLoginId: () => loginId,
      getCancelledLoginIds: () => new Set<string>(),
      getCurrentAccounts: () => [],
      prevAccountsCount: 0,
      fallbackError: 'err',
      fetchLatestState: async () => {
        throw new Error('should not fetch state for non-409')
      },
    },
  )
  assert.equal(lateStepResult.ignored, true)
  assert.equal(lateStepResult.nextLocalLogin, newerStep)

  // 3. Late error without login payload for an older stepVersion is also ignored
  const lateErrorResult = applyLoginTransition(
    newerStep,
    { ok: false, httpStatus: 500, error: '旧请求超时' },
    [],
    0,
    'err',
    { activeLoginId: loginId, cancelledLoginIds: new Set(), requestLoginId: loginId, requestStepVersion: 1 },
  )
  assert.equal(lateErrorResult.ignored, true)
  assert.equal(lateErrorResult.nextLocalLogin, newerStep)

  // 4. Cancelling during an in-flight 409 state sync NEVER resurrects the cancelled wizard
  let activeLoginId: string | null = loginId
  let currentLocal: AccountLoginSessionSnapshot | null = makeLogin({ loginId, state: 'awaiting_code', stepVersion: 1 })
  const cancelledIds = new Set<string>()

  const cancelledDuring409 = await resolveSubmissionWithConflictSync(
    { ok: false, httpStatus: 409, error: '冲突' },
    {
      requestLoginId: loginId,
      requestStepVersion: 1,
      getCurrentLocalLogin: () => currentLocal,
      getActiveLoginId: () => activeLoginId,
      getCancelledLoginIds: () => cancelledIds,
      getCurrentAccounts: () => [],
      prevAccountsCount: 0,
      fallbackError: 'err',
      fetchLatestState: async () => {
        // User clicks cancel while state sync request is in flight
        cancelledIds.add(loginId)
        activeLoginId = null
        currentLocal = null
        return { ok: true, httpStatus: 200, login: newerStep }
      },
    },
  )
  assert.equal(cancelledDuring409.ignored, true)
  assert.equal(cancelledDuring409.nextLocalLogin, null)

  // 5. Late response for a previously active session after switching to a brand new session is ignored
  const newerSession = makeLogin({ loginId: 'biz-session-2', state: 'awaiting_code', stepVersion: 0 })
  const switchedResult = await resolveSubmissionWithConflictSync(
    { ok: true, httpStatus: 200, login: makeLogin({ loginId: 'biz-session-1', state: 'awaiting_project', stepVersion: 2 }) },
    {
      requestLoginId: 'biz-session-1',
      requestStepVersion: 1,
      getCurrentLocalLogin: () => newerSession,
      getActiveLoginId: () => 'biz-session-2',
      getCancelledLoginIds: () => new Set<string>(),
      getCurrentAccounts: () => [],
      prevAccountsCount: 0,
      fallbackError: 'err',
      fetchLatestState: async () => {
        throw new Error('should not fetch')
      },
    },
  )
  assert.equal(switchedResult.ignored, true)
  assert.equal(switchedResult.nextLocalLogin, newerSession)
})
