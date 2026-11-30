import assert from 'node:assert/strict'
import test from 'node:test'
// @ts-expect-error React is supplied without its declaration package
import React from 'react'
// @ts-expect-error ReactDOM is supplied without its declaration package
import { renderToStaticMarkup } from 'react-dom/server'
import type {
  AccountHealthSnapshot,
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
import { AccountsPanel, ManualEnterpriseLoginPanel } from '../src/client/accounts-panel.ts'
import {
  MAX_PRIVATE_SYNC_CATCHUPS, SESSION_ENDED_HINT, createPrivateLoginSyncController, createVolatileLoginOwnerStore,
  resolveLoginStartOutcome, resolveRehydratedLoginResponse, resolveSubmissionWithConflictSync, resolveWizardDisplay,
  windowLoginOwnerStore, type LoginSessionSnapshot,
} from '../src/client/enterprise-login-state.ts'
import { cancelAccountLogin, fetchAccountLoginState, prepareManualEnterpriseLogin, refreshAccountAuth, startPersonalAccountLogin, submitAccountLoginCode } from '../src/client/panel-actions.ts'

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

function makeLogin(overrides: Partial<LoginSessionSnapshot> = {}): LoginSessionSnapshot {
  return {
    loginId: 'secret-login-id-123',
    accountId: 'pending-personal',
    accountLabel: '新个人号',
    isNewAccount: true,
    authMethod: 'oauth-personal',
    state: 'awaiting_code',
    stepVersion: 1,
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=private-token',
    message: '请在浏览器完成授权',
    startedAt: now,
    expiresAt: now + 600_000,
    ...overrides,
  }
}

const renderPanel = (serverPlatform: string, accounts = [makeBusinessAccount()], activeLogin?: LoginSessionSnapshot) =>
  renderToStaticMarkup(React.createElement(AccountsPanel, { accounts, serverPlatform, activeLogin, applyStatus: () => {} })) as string

function button(html: string, text: string): string {
  const result = [...html.matchAll(/<button\b[^>]*>[^<]*<\/button>/g)].map(m => m[0]).find(tag => tag.endsWith(`>${text}</button>`))
  assert.ok(result, `missing button: ${text}`)
  return result
}

test('enterprise add and re-login have exactly one terminal entry; only the DSH host platform gates it', t => {
  // A Windows browser connected to a Linux DSH host is supported.
  t.mock.getter(globalThis, 'navigator', () => ({ platform: 'Win32', userAgent: 'Windows NT 10.0' } as Navigator))
  const linux = renderPanel('linux')
  assert.doesNotMatch(button(linux, '+ 添加企业号（终端）'), /disabled/)
  assert.doesNotMatch(button(linux, '在终端重新登录'), /disabled/)
  assert.doesNotMatch(linux, /原生 Windows|兜底|引导登录 研发企业号|企业号 Google Cloud 项目登录向导/)
  const windows = renderPanel('win32')
  assert.match(button(windows, '+ 添加企业号（终端）'), /disabled/)
  assert.match(button(windows, '在终端重新登录'), /disabled/)
  assert.doesNotMatch(button(windows, '+ 添加个人号'), /disabled/)
  assert.match(windows, />原生 Windows 宿主暂不支持企业号终端登录/)
  assert.match(windows, /个人网页登录尚未在原生 Windows 完整验证/)
  assert.doesNotMatch(button(windows, '刷新认证状态'), /disabled/)
  const pending = makeBusinessAccount({ email: undefined, authVerification: 'unverified', authStatus: 'not_logged_in' })
  assert.doesNotMatch(button(renderPanel('linux', [pending]), '在终端登录'), /disabled/)
})

test('even a private legacy enterprise snapshot cannot open a web step, while personal OAuth keeps its URL and callback field', () => {
  for (const state of ['awaiting_code', 'awaiting_terminal', 'awaiting_subscription', 'failed'] as const) {
    const legacy = makeLogin({ state, authMethod: 'oauth-business', manualCommand: 'legacy-private-cmd' })
    assert.doesNotMatch(renderPanel('linux', [], legacy), /Google 账号登录向导|Google 授权码或回调网址|legacy-private-cmd|private-token|重新打开 Google 登录页/)
    assert.equal(resolveLoginStartOutcome({ ok: true, login: legacy }).openAuthUrl, undefined)
    assert.equal(resolveRehydratedLoginResponse(legacy.loginId, { ok: true, login: legacy }, [], { activeLoginId: legacy.loginId }).clearOwnership, true)
  }
  for (const platform of ['linux', 'win32']) {
    const personal = makeLogin()
    const html = renderPanel(platform, [], personal)
    assert.match(html, /Google 账号登录向导/)
    assert.match(html, /Google 授权码或回调网址/)
    assert.match(html, /打开 Google 登录页 ↗/)
    assert.match(html, /提交完成登录/)
    assert.match(html, /专属代理/)
    assert.equal(resolveLoginStartOutcome({ ok: true, login: personal }).openAuthUrl, personal.authUrl)
  }
})

test('personal web calls and manual enterprise calls use distinct endpoints; a re-login keeps its account ID', async () => {
  const calls: Array<[string, unknown]> = []
  const request: typeof fetch = async (url, init) => {
    calls.push([String(url).replace('/plugins/agy-acp/accounts/', ''), init?.body && JSON.parse(String(init.body))])
    return Response.json({ ok: true, login: makeLogin(), accountId: 'corp-gcp', manualCommand: 'isolated-command', status: makeStatus([makeBusinessAccount()]) })
  }
  await startPersonalAccountLogin(undefined, request)
  await startPersonalAccountLogin({ accountId: 'alice', proxyUrl: 'http://localhost:1234' }, request)
  await submitAccountLoginCode('p1', 'callback', request)
  await fetchAccountLoginState('p1', request)
  await cancelAccountLogin('p1', request)
  const prepared = await prepareManualEnterpriseLogin({}, request)
  assert.equal(prepared.manualCommand, 'isolated-command')
  await prepareManualEnterpriseLogin({ accountId: prepared.accountId }, request)
  await refreshAccountAuth(prepared.accountId!, 'current', request)
  const verified = await refreshAccountAuth(prepared.accountId!, undefined, request)
  assert.equal(verified.status?.accounts[0]?.authVerification, 'verified')
  assert.deepEqual(calls, [
    ['login/start', { authMethod: 'oauth-personal' }], ['login/start', { authMethod: 'oauth-personal', accountId: 'alice', proxyUrl: 'http://localhost:1234' }],
    ['login/code', { loginId: 'p1', code: 'callback' }], ['login/state?loginId=p1', undefined], ['login/cancel', { loginId: 'p1' }],
    ['manual-login/prepare', {}], ['manual-login/prepare', { accountId: 'corp-gcp' }],
    ['refresh-auth', { accountId: 'corp-gcp', source: 'current' }], ['refresh-auth', { accountId: 'corp-gcp' }],
  ])
})

test('ManualEnterpriseLoginPanel renders isolated local terminal command and takeover CTA, and outcome messages distinguish verified vs local_only', () => {
  const html = renderToStaticMarkup(
    React.createElement(ManualEnterpriseLoginPanel, {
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
  assert.match(html, /企业号终端登录 · 研发企业号/)
  assert.match(html, /在运行 DSH 的机器上打开终端/)
  assert.match(html, /若 DSH 在远端，可通过 SSH 连接/)
  assert.doesNotMatch(html, /兜底/)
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
  assert.match(verifiedHtml, /aria-label="刷新 研发企业号 的认证状态"[^>]*>刷新认证状态<\/button>/)
  assert.match(verifiedHtml, /aria-label="终端登录 研发企业号"[^>]*>在终端重新登录<\/button>/)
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
  // Even standalone AccountCard without explicit onRefreshAuth renders "刷新认证状态" for managed business accounts
  assert.match(localOnlyHtml, />刷新认证状态<\/button>/)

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
  assert.doesNotMatch(personalHtml, /企业号 · GCP|已在线验证|已保存 · 待在线验证|>刷新认证状态<\/button>|>在终端重新登录<\/button>/)
})

test('same-window start and remount rehydration never flash other_window and preserve volatile loginId ownership', () => {
  const redactedSse = makeLogin({
    loginId: '',
    authUrl: undefined,
    state: 'starting',
    stepVersion: 0,
  })

  // ① Same window waiting for startAccountLogin first screen must NOT display "另一窗口"
  const startingMode = resolveWizardDisplay(null, redactedSse, {
    isStartingLocal: true,
    startingAuthMethod: 'oauth-personal',
  })
  assert.equal(startingMode.kind, 'starting_local')
  if (startingMode.kind === 'starting_local') {
    assert.equal(startingMode.reason, 'starting')
    assert.equal(startingMode.authMethod, 'oauth-personal')
  }

  // Rehydrating an owned loginId after tab/modal remount also must NOT display "另一窗口"
  const rehydratingMode = resolveWizardDisplay(null, redactedSse, {
    rehydratingLoginId: 'owned-cap-1',
  })
  assert.equal(rehydratingMode.kind, 'starting_local')
  if (rehydratingMode.kind === 'starting_local') {
    assert.equal(rehydratingMode.reason, 'rehydrating')
  }

  // SSR render of AccountsPanel while module volatile store has inFlightStart or ownedLoginId
  // shows same-window loading/rehydrating card and NEVER "另一窗口正在进行"
  try {
    windowLoginOwnerStore.reset()
    windowLoginOwnerStore.beginStart('oauth-personal', '__new_personal__')
    const startingHtml = renderToStaticMarkup(
      React.createElement(AccountsPanel, {
        accounts: [],
        activeLogin: redactedSse,
        applyStatus: () => {},
      }),
    )
    assert.match(startingHtml, /正在本窗口准备 Google 授权登录/)
    assert.match(startingHtml, />取消启动<\/button>/)
    assert.doesNotMatch(startingHtml, /另一窗口正在进行/)

    windowLoginOwnerStore.finishStart(windowLoginOwnerStore.getStartSeq(), 'owned-remount-1')
    const rehydrateHtml = renderToStaticMarkup(
      React.createElement(AccountsPanel, {
        accounts: [],
        activeLogin: redactedSse,
        applyStatus: () => {},
      }),
    )
    assert.match(rehydrateHtml, /正在恢复当前窗口登录/)
    assert.match(rehydrateHtml, />取消登录<\/button>/)
    assert.doesNotMatch(rehydrateHtml, /另一窗口正在进行/)
  } finally {
    windowLoginOwnerStore.reset()
  }

  // ② Volatile owner store keeps ONLY loginId/seq (no authUrl/code/terminal cached) and handles late start after unmount
  const store = createVolatileLoginOwnerStore()
  const { seq: seq1 } = store.beginStart('oauth-personal', '__new_personal__')
  assert.equal(store.getOwnedLoginId(), null)
  assert.equal(store.getInFlightStart()?.seq, seq1)

  // Component unmounts while start is in flight, then start finishes with loginId -> ownership recorded & subscribers notified
  let notified = 0
  const unsub = store.subscribe(() => {
    notified += 1
  })
  const lateAccept = store.finishStart(seq1, 'late-arrived-login-1')
  assert.equal(lateAccept.accepted, true)
  assert.equal(store.getOwnedLoginId(), 'late-arrived-login-1')
  assert.equal(store.getInFlightStart(), null)
  assert.equal(notified, 1)
  // Verify snapshot shape contains ONLY ownedLoginId / inFlightStart / startSeq (never authUrl/code/terminal)
  assert.deepEqual(Object.keys(store.getSnapshot()).sort(), ['inFlightStart', 'ownedLoginId', 'startSeq'])
  unsub()

  // Rehydrating via resolveRehydratedLoginResponse reloads private terminal/authUrl state cleanly
  const hydratedActive = resolveRehydratedLoginResponse(
    'late-arrived-login-1',
    {
      ok: true,
      httpStatus: 200,
      login: makeLogin({
        loginId: 'late-arrived-login-1',
        state: 'starting',
        stepVersion: 1,
        authUrl: undefined,
      }),
    },
    [],
    {
      activeLoginId: store.getOwnedLoginId(),
      cancelledLoginIds: store.getCancelledLoginIds(),
      requestLoginId: 'late-arrived-login-1',
    },
  )
  assert.equal(hydratedActive.ignored, undefined)
  assert.equal(hydratedActive.clearOwnership, false)
  assert.equal(hydratedActive.nextLocalLogin?.loginId, 'late-arrived-login-1')
  assert.equal(hydratedActive.nextLocalLogin?.state, 'starting')

  // Rehydration 404 clears ownership without inferring enterprise success
  const hydrated404 = resolveRehydratedLoginResponse(
    'late-arrived-login-1',
    { ok: false, httpStatus: 404, notFound: true, error: '登录会话不存在' },
    [makeBusinessAccount({ id: 'pending-biz-1' })],
    {
      activeLoginId: 'late-arrived-login-1',
      cancelledLoginIds: new Set<string>(),
      requestLoginId: 'late-arrived-login-1',
    },
  )
  assert.equal(hydrated404.completed, false)
  assert.equal(hydrated404.clearOwnership, true)
  assert.equal(hydrated404.bannerMessage, SESSION_ENDED_HINT)

  // Rehydration transient network error keeps ownership and surfaces retryableError (never flips to other_window)
  const hydratedNetErr = resolveRehydratedLoginResponse(
    'late-arrived-login-1',
    { ok: false, error: '网络超时' },
    [],
    {
      activeLoginId: 'late-arrived-login-1',
      cancelledLoginIds: new Set<string>(),
      requestLoginId: 'late-arrived-login-1',
    },
  )
  assert.equal(hydratedNetErr.clearOwnership, false)
  assert.equal(hydratedNetErr.retryableError, '网络超时')

  // Stale start cancelled/invalidated before returning loginId returns staleLoginIdToCancel for backend PTY cleanup
  const { seq: seq2 } = store.beginStart('oauth-personal', '__new_personal__')
  const { cancelledOwnedLoginId } = store.invalidateAll({ cancelOwned: true })
  assert.equal(cancelledOwnedLoginId, null)
  const staleFinish = store.finishStart(seq2, 'orphan-pty-99')
  assert.equal(staleFinish.accepted, false)
  assert.equal(staleFinish.staleLoginIdToCancel, 'orphan-pty-99')
  assert.equal(store.isCancelled('orphan-pty-99'), true)
  assert.equal(store.getOwnedLoginId(), null)
})

test('private SSE sync controller performs bounded catch-up refetch on concurrent SSE bursts and drops stale/cancelled responses', async () => {
  const loginId = 'sync-burst-1'
  let local: LoginSessionSnapshot | null = makeLogin({
    loginId,
    state: 'starting',
    stepVersion: 1,
    authUrl: undefined,
  })
  let latestSse: LoginSessionSnapshot | null = makeLogin({
    loginId: '',
    state: 'starting',
    stepVersion: 2,
    authUrl: undefined,
  })
  let activeLoginId: string | null = loginId
  const cancelledIds = new Set<string>()
  const appliedStatuses: StatusSnapshot[] = []

  const resolvers: Array<() => void> = []
  const fetchCalls: string[] = []
  let fetchStep = 0
  let resolveSecondFetchStarted: (() => void) | null = null
  const secondFetchStarted = new Promise<void>(resolve => {
    resolveSecondFetchStarted = resolve
  })

  const controller = createPrivateLoginSyncController({
    maxCatchUps: 2,
    fetchState: async id => {
      fetchCalls.push(id)
      fetchStep += 1
      const currentCall = fetchStep
      if (currentCall === 2) resolveSecondFetchStarted?.()
      await new Promise<void>(resolve => {
        resolvers.push(resolve)
      })
      if (currentCall === 1) {
        // First fetch returns stepVersion 2 while SSE has already advanced to stepVersion 4
        return {
          ok: true,
          httpStatus: 200,
          login: makeLogin({ loginId: id, state: 'starting', stepVersion: 2, authUrl: undefined }),
        }
      }
      // Catch-up fetch catches up to stepVersion 4 (awaiting_code)
      return {
        ok: true,
        httpStatus: 200,
        login: makeLogin({
          loginId: id,
          state: 'awaiting_code',
          stepVersion: 4,
          authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=caught-up',
        }),
      }
    },
    getActiveLoginId: () => activeLoginId,
    getCancelledLoginIds: () => cancelledIds,
    getCurrentLocalLogin: () => local,
    getLatestSseActiveLogin: () => latestSse,
    getCurrentAccounts: () => [],
    onStatus: s => appliedStatuses.push(s),
    onTransition: t => {
      if (!t.ignored) local = t.nextLocalLogin
    },
  })

  // Start fetch 1 for SSE stepVersion 2
  const runPromise = controller.trigger({ loginId, prevAccountsCount: 0, prevActiveLogin: local })
  assert.equal(controller.isSyncing(), true)
  assert.equal(fetchCalls.length, 1)

  // Two concurrent SSE ticks arrive while fetch 1 is in flight (stepVersion 3, then 4)
  latestSse = makeLogin({ loginId: '', state: 'starting', stepVersion: 3, authUrl: undefined })
  void controller.trigger({ loginId, prevAccountsCount: 0, prevActiveLogin: latestSse })
  latestSse = makeLogin({ loginId: '', state: 'awaiting_code', stepVersion: 4, authUrl: undefined })
  void controller.trigger({ loginId, prevAccountsCount: 0, prevActiveLogin: latestSse })
  assert.equal(fetchCalls.length, 1, 'concurrent SSE ticks are coalesced instead of firing parallel GETs')

  // Resolve fetch 1 -> controller automatically triggers bounded catch-up fetch 2
  resolvers.shift()!()
  await secondFetchStarted
  assert.equal(fetchCalls.length, 2, 'controller performs catch-up fetch after concurrent SSE advanced stepVersion')
  resolvers.shift()!()
  await runPromise

  assert.equal(local?.state, 'awaiting_code')
  assert.equal(local?.stepVersion, 4)
  assert.equal(controller.isSyncing(), false)

  // Bounded cap: even if SSE keeps advancing and fetches stay stale, catch-ups stop at maxCatchUps
  let staleCount = 0
  let staleLocal: LoginSessionSnapshot | null = makeLogin({ loginId: 'cap-1', state: 'starting', stepVersion: 1 })
  let staleSse: LoginSessionSnapshot | null = makeLogin({ loginId: '', state: 'starting', stepVersion: 2 })
  const boundedCtrl = createPrivateLoginSyncController({
    maxCatchUps: MAX_PRIVATE_SYNC_CATCHUPS,
    fetchState: async id => {
      staleCount += 1
      // Simulate another SSE arriving during every single fetch
      staleSse = makeLogin({ loginId: '', state: 'starting', stepVersion: staleCount + 2 })
      void boundedCtrl.trigger({ loginId: id, prevAccountsCount: 0, prevActiveLogin: staleSse })
      return {
        ok: true,
        httpStatus: 200,
        login: makeLogin({ loginId: id, state: 'starting', stepVersion: 1 }),
      }
    },
    getActiveLoginId: () => 'cap-1',
    getCancelledLoginIds: () => new Set<string>(),
    getCurrentLocalLogin: () => staleLocal,
    getLatestSseActiveLogin: () => staleSse,
    getCurrentAccounts: () => [],
    onTransition: t => {
      if (!t.ignored) staleLocal = t.nextLocalLogin
    },
  })
  await boundedCtrl.trigger({ loginId: 'cap-1', prevAccountsCount: 0, prevActiveLogin: staleLocal })
  assert.equal(staleCount, 1 + MAX_PRIVATE_SYNC_CATCHUPS, 'catch-up refetch must be strictly bounded')

  // Cancelled or switched session while in-flight submission resolves must NOT apply stale status or state
  const pollutedStatuses: StatusSnapshot[] = []
  const sessionB = makeLogin({ loginId: 'session-B', state: 'starting', stepVersion: 1 })
  const staleSubmitRes = await resolveSubmissionWithConflictSync(
    {
      ok: true,
      httpStatus: 200,
      login: makeLogin({ loginId: 'session-A', state: 'exchanging', stepVersion: 2 }),
      status: makeStatus([makeBusinessAccount({ id: 'old-status-acct' })]),
    },
    {
      requestLoginId: 'session-A',
      requestStepVersion: 1,
      getCurrentLocalLogin: () => sessionB,
      getActiveLoginId: () => 'session-B',
      getCancelledLoginIds: () => new Set(['session-A']),
      getCurrentAccounts: () => [],
      prevAccountsCount: 0,
      fallbackError: 'err',
      onStatus: s => pollutedStatuses.push(s),
      fetchLatestState: async () => {
        throw new Error('should not fetch')
      },
    },
  )
  assert.equal(staleSubmitRes.ignored, true)
  assert.equal(staleSubmitRes.nextLocalLogin, sessionB)
  assert.equal(pollutedStatuses.length, 0, 'cancelled/switched session response must never push stale status into new session')
})
