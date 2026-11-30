import type {
  AccountAuthMethod,
  AccountHealthSnapshot,
  AccountLoginSessionSnapshot,
  GcpLocationOption,
  StatusSnapshot,
} from '../common/types.ts'
import { formatAccountAuthOutcome } from './account-display.ts'

export type WizardDisplayMode =
  | { kind: 'none' }
  | { kind: 'interactive'; login: AccountLoginSessionSnapshot }
  | { kind: 'other_window'; login: AccountLoginSessionSnapshot }

export interface ManualLoginFallbackState {
  accountId: string
  accountLabel: string
  manualCommand: string
}

export interface BusinessStartFailureState {
  message: string
  accountId?: string
  accountLabel?: string
  proxyUrl?: string
}

export interface LoginSessionGuard {
  activeLoginId: string | null
  cancelledLoginIds?: ReadonlySet<string>
  requestLoginId?: string
  requestStepVersion?: number
}

export interface LoginSubmitResponse {
  ok: boolean
  httpStatus?: number
  notFound?: boolean
  login?: AccountLoginSessionSnapshot
  status?: StatusSnapshot
  error?: string
}

export interface LoginTransitionResult {
  nextLocalLogin: AccountLoginSessionSnapshot | null
  completed: boolean
  ignored?: boolean
  bannerMessage?: string
  feedbackMessage?: string
  clearCodeInput?: boolean
  handledLoginId?: string
}

export interface LoginStartOutcome {
  accepted: boolean
  nextLocalLogin?: AccountLoginSessionSnapshot | null
  businessStartFailure?: BusinessStartFailureState | null
  batchMessage?: string
  loginFeedback?: string
  openAuthUrl?: string
}

export interface ConflictSyncContext {
  requestLoginId: string
  requestStepVersion?: number
  getCurrentLocalLogin: () => AccountLoginSessionSnapshot | null
  getActiveLoginId: () => string | null
  getCancelledLoginIds: () => ReadonlySet<string>
  getCurrentAccounts: () => AccountHealthSnapshot[]
  prevAccountsCount: number
  fallbackError: string
  fetchLatestState: (loginId: string) => Promise<LoginSubmitResponse>
  onStatus?: (status: StatusSnapshot) => void
}

export const SESSION_ENDED_HINT = '登录会话已结束，请在下方账号卡片查看最新状态或点击刷新状态'

export const GCP_LOCATION_OPTIONS: ReadonlyArray<{ value: GcpLocationOption; label: string }> = [
  { value: 'global', label: 'global（全球默认，推荐）' },
  { value: 'us', label: 'us（美国区域）' },
  { value: 'eu', label: 'eu（欧盟区域）' },
]

export function normalizeGcpLocation(raw: string | undefined): GcpLocationOption {
  return raw === 'us' || raw === 'eu' ? raw : 'global'
}

export function isTerminalLoginState(state: AccountLoginSessionSnapshot['state']): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled'
}

/**
 * Redacted public SSE snapshots always have an empty `loginId` and omit private fields
 * (`authUrl`, `subscriptions`, `selfAssignPrompt`, `manualCommand`).
 * Never let a redacted public snapshot, mismatched session, cancelled session, or older
 * `stepVersion` overwrite a window-owned `localLogin` or resurrect a closed wizard.
 */
export function mergePrivateLoginSnapshot(
  current: AccountLoginSessionSnapshot | null,
  incoming: AccountLoginSessionSnapshot | null | undefined,
  guard?: LoginSessionGuard,
): AccountLoginSessionSnapshot | null {
  if (!incoming || !incoming.loginId) return current
  if (guard?.cancelledLoginIds?.has(incoming.loginId)) return current
  if (guard && guard.activeLoginId !== incoming.loginId) return current
  if (current && current.loginId && current.loginId !== incoming.loginId) return current
  if (
    current &&
    typeof current.stepVersion === 'number' &&
    typeof incoming.stepVersion === 'number' &&
    incoming.stepVersion < current.stepVersion
  ) {
    return current
  }
  return incoming
}

/**
 * Resolves what the AccountsPanel login area should render from window-local private state
 * and the server-broadcast redacted SSE `activeLogin`.
 */
export function resolveWizardDisplay(
  localLogin: AccountLoginSessionSnapshot | null,
  activeLogin: AccountLoginSessionSnapshot | null | undefined,
): WizardDisplayMode {
  if (localLogin && localLogin.loginId) {
    if (localLogin.state === 'succeeded') return { kind: 'none' }
    return { kind: 'interactive', login: localLogin }
  }
  if (!activeLogin || activeLogin.state === 'succeeded') {
    return { kind: 'none' }
  }
  if (!activeLogin.loginId) {
    if (activeLogin.state === 'failed' || activeLogin.state === 'cancelled') {
      return { kind: 'none' }
    }
    return { kind: 'other_window', login: activeLogin }
  }
  return { kind: 'interactive', login: activeLogin }
}

/**
 * Determines whether an SSE `activeLogin` update means this window should fetch its
 * private login state via `GET /plugins/agy-acp/accounts/login/state?loginId=...`.
 */
export function shouldSyncPrivateLoginOnSseChange(
  localLogin: AccountLoginSessionSnapshot | null,
  prevActiveLogin: AccountLoginSessionSnapshot | null | undefined,
  nextActiveLogin: AccountLoginSessionSnapshot | null | undefined,
): boolean {
  if (!localLogin || !localLogin.loginId) return false
  if (isTerminalLoginState(localLogin.state)) return false
  if (!nextActiveLogin) {
    return Boolean(prevActiveLogin) || localLogin.state === 'verifying' || localLogin.state === 'exchanging'
  }
  return (
    nextActiveLogin.state !== localLogin.state ||
    nextActiveLogin.stepVersion !== localLogin.stepVersion ||
    nextActiveLogin.accountId !== localLogin.accountId
  )
}

/**
 * Resolves the UI outcome of `startAccountLogin`, ensuring enterprise startup failures
 * without a PTY session always surface an SSH terminal fallback entry.
 */
export function resolveLoginStartOutcome(
  opts: {
    authMethod: AccountAuthMethod
    accountId?: string
    accountLabel?: string
    proxyUrl?: string
  },
  res: {
    ok: boolean
    login?: AccountLoginSessionSnapshot
    error?: string
  },
  guard?: {
    isStaleRequest?: boolean
    cancelledLoginIds?: ReadonlySet<string>
  },
): LoginStartOutcome {
  if (guard?.isStaleRequest) return { accepted: false }
  if (res.login?.loginId && guard?.cancelledLoginIds?.has(res.login.loginId)) {
    return { accepted: false }
  }
  if (res.login) {
    if (res.ok && res.login.authUrl) {
      return {
        accepted: true,
        nextLocalLogin: res.login,
        businessStartFailure: null,
        openAuthUrl: res.login.authUrl,
      }
    }
    return {
      accepted: true,
      nextLocalLogin: res.login,
      businessStartFailure: null,
      loginFeedback: res.error || '无法生成 Google 登录链接，请检查 agy 是否已正确安装。',
    }
  }
  const msg = res.error || '无法生成 Google 登录链接，请检查 agy 是否已正确安装。'
  if (opts.authMethod === 'oauth-business') {
    return {
      accepted: true,
      businessStartFailure: {
        message: msg,
        accountId: opts.accountId,
        accountLabel: opts.accountLabel,
        proxyUrl: opts.proxyUrl,
      },
    }
  }
  return {
    accepted: true,
    businessStartFailure: null,
    batchMessage: msg,
  }
}

/**
 * Applies a private HTTP response (`login/code`, `login/step`, or `login/state`) to the
 * window-owned `localLogin` without prematurely closing multi-step enterprise flows,
 * without misreporting 404 on an already-logged-in existing account as success, and
 * without allowing stale/cancelled responses to overwrite newer state or resurrect a wizard.
 */
export function applyLoginTransition(
  prevLocal: AccountLoginSessionSnapshot | null,
  res: LoginSubmitResponse,
  currentAccounts: AccountHealthSnapshot[],
  prevAccountsCount: number,
  fallbackError: string,
  guard?: LoginSessionGuard,
): LoginTransitionResult {
  const expectedLoginId = guard?.requestLoginId ?? prevLocal?.loginId ?? ''
  if (guard) {
    if (expectedLoginId && guard.cancelledLoginIds?.has(expectedLoginId)) {
      return { ignored: true, nextLocalLogin: prevLocal, completed: false }
    }
    if (guard.activeLoginId !== expectedLoginId) {
      return { ignored: true, nextLocalLogin: prevLocal, completed: false }
    }
  }
  if (!prevLocal) {
    return { ignored: true, nextLocalLogin: null, completed: false }
  }

  if (res.login) {
    if (res.login.loginId && res.login.loginId !== prevLocal.loginId) {
      return { ignored: true, nextLocalLogin: prevLocal, completed: false }
    }
    if (
      res.login.loginId &&
      typeof prevLocal.stepVersion === 'number' &&
      typeof res.login.stepVersion === 'number' &&
      res.login.stepVersion < prevLocal.stepVersion
    ) {
      return { ignored: true, nextLocalLogin: prevLocal, completed: false }
    }
  } else if (
    !res.ok &&
    !res.notFound &&
    res.httpStatus !== 404 &&
    guard?.requestStepVersion !== undefined &&
    typeof prevLocal.stepVersion === 'number' &&
    prevLocal.stepVersion > guard.requestStepVersion
  ) {
    return { ignored: true, nextLocalLogin: prevLocal, completed: false }
  }

  const accounts = res.status?.accounts ?? currentAccounts
  const findAccount = (id: string | undefined): AccountHealthSnapshot | undefined =>
    id ? accounts.find(a => a.id === id) : undefined

  if (res.notFound || res.httpStatus === 404) {
    const existing = findAccount(prevLocal.accountId)
    const newAccountAppeared =
      Boolean(prevLocal.isNewAccount) &&
      (Boolean(existing) || accounts.length > prevAccountsCount)
    if (newAccountAppeared) {
      const targetAccount = existing ?? accounts[accounts.length - 1]
      return {
        nextLocalLogin: null,
        completed: true,
        clearCodeInput: true,
        handledLoginId: prevLocal.loginId,
        bannerMessage: formatAccountAuthOutcome(targetAccount, prevLocal.accountLabel, {
          isNewAccount: true,
          authMethod: prevLocal.authMethod,
        }),
      }
    }
    return {
      nextLocalLogin: null,
      completed: false,
      clearCodeInput: true,
      handledLoginId: prevLocal.loginId,
      bannerMessage: SESSION_ENDED_HINT,
    }
  }

  if (res.ok) {
    const nextLogin = res.login
    if (nextLogin && nextLogin.state !== 'succeeded') {
      const merged = mergePrivateLoginSnapshot(prevLocal, nextLogin, guard)
      return {
        nextLocalLogin: merged,
        completed: false,
        clearCodeInput: true,
        feedbackMessage:
          merged && (merged.state === 'failed' || merged.state === 'cancelled')
            ? merged.message
            : '',
      }
    }
    const targetId = nextLogin?.accountId || prevLocal.accountId
    const targetAccount = findAccount(targetId)
    const finalLabel = nextLogin?.accountLabel || targetAccount?.label || prevLocal.accountLabel
    return {
      nextLocalLogin: null,
      completed: true,
      clearCodeInput: true,
      handledLoginId: prevLocal.loginId,
      bannerMessage: formatAccountAuthOutcome(targetAccount, finalLabel, {
        isNewAccount: prevLocal.isNewAccount,
        authMethod: nextLogin?.authMethod ?? prevLocal.authMethod,
      }),
    }
  }

  return {
    nextLocalLogin: mergePrivateLoginSnapshot(prevLocal, res.login, guard),
    completed: false,
    feedbackMessage: res.error || fallbackError,
  }
}

/**
 * Handles a `login/code` or `login/step` submission response:
 * - Drops late responses for cancelled or switched sessions.
 * - On HTTP 409 conflict, automatically fetches the latest private login snapshot via
 *   `fetchLatestState(loginId)` so the wizard smoothly catches up to the current step.
 */
export async function resolveSubmissionWithConflictSync(
  res: LoginSubmitResponse,
  ctx: ConflictSyncContext,
): Promise<LoginTransitionResult> {
  if (res.status) ctx.onStatus?.(res.status)

  const makeGuard = (): LoginSessionGuard => ({
    activeLoginId: ctx.getActiveLoginId(),
    cancelledLoginIds: ctx.getCancelledLoginIds(),
    requestLoginId: ctx.requestLoginId,
    requestStepVersion: ctx.requestStepVersion,
  })

  const isSessionStillActive = (): boolean => {
    if (ctx.getCancelledLoginIds().has(ctx.requestLoginId)) return false
    if (ctx.getActiveLoginId() !== ctx.requestLoginId) return false
    const current = ctx.getCurrentLocalLogin()
    return Boolean(current && current.loginId === ctx.requestLoginId)
  }

  if (!isSessionStillActive()) {
    return {
      ignored: true,
      nextLocalLogin: ctx.getCurrentLocalLogin(),
      completed: false,
    }
  }

  if (!res.ok && res.httpStatus === 409) {
    const beforeSync = ctx.getCurrentLocalLogin()
    const fresh = await ctx.fetchLatestState(ctx.requestLoginId)
    if (fresh.status) ctx.onStatus?.(fresh.status)
    if (!isSessionStillActive()) {
      return {
        ignored: true,
        nextLocalLogin: ctx.getCurrentLocalLogin(),
        completed: false,
      }
    }
    const latestLocal = ctx.getCurrentLocalLogin()
    const synced = applyLoginTransition(
      latestLocal,
      fresh,
      ctx.getCurrentAccounts(),
      ctx.prevAccountsCount,
      res.error || ctx.fallbackError,
      makeGuard(),
    )
    if (
      !synced.ignored &&
      !synced.completed &&
      synced.nextLocalLogin &&
      beforeSync &&
      synced.nextLocalLogin.state === beforeSync.state &&
      synced.nextLocalLogin.stepVersion === beforeSync.stepVersion &&
      !synced.feedbackMessage &&
      res.error
    ) {
      return { ...synced, feedbackMessage: res.error }
    }
    return synced
  }

  return applyLoginTransition(
    ctx.getCurrentLocalLogin(),
    res,
    ctx.getCurrentAccounts(),
    ctx.prevAccountsCount,
    ctx.fallbackError,
    makeGuard(),
  )
}

export function loginStatePillMeta(
  state: AccountLoginSessionSnapshot['state'],
): { label: string; tone: 'success' | 'error' | 'warn' | 'info' } {
  switch (state) {
    case 'succeeded':
      return { label: '登录成功', tone: 'success' }
    case 'failed':
      return { label: '登录未完成', tone: 'error' }
    case 'cancelled':
      return { label: '已取消登录', tone: 'error' }
    case 'starting':
      return { label: '正在打开 Google 登录页…', tone: 'warn' }
    case 'awaiting_code':
      return { label: '等待粘贴授权码', tone: 'warn' }
    case 'exchanging':
      return { label: '正在验证授权并识别账号…', tone: 'warn' }
    case 'awaiting_subscription':
      return { label: '第 2 步 · 选择企业订阅', tone: 'info' }
    case 'awaiting_project':
      return { label: '第 2 步 · 填写 GCP 项目', tone: 'info' }
    case 'awaiting_self_assign':
      return { label: '确认分配企业许可', tone: 'warn' }
    case 'verifying':
      return { label: '正在保存并在线验证…', tone: 'info' }
  }
}
