// @ts-expect-error runtime React is supplied by the DSH web host
import React from 'react'
import { DEFAULT_ACCOUNT_ID, validateGcpProjectId } from '../common/account-validation.ts'
import type {
  AccountAuthMethod,
  AccountAuthStatus,
  AccountHealthSnapshot,
  AccountLoginSessionSnapshot,
  AcpModelOption,
  GcpLocationOption,
  GeoFenceMode,
  ModelAccountRoutingConfig,
  StatusSnapshot,
} from '../common/types.ts'
import { AccountCard } from './account-card.ts'
import { AccountUsagePanel } from './account-usage-panel.ts'
import {
  AUTO_QUOTA_RETRY_COOLDOWN_MS,
  AUTO_QUOTA_TTL_MS,
  formatAccountAuthOutcome,
  requestAccountAction,
  requestAllAccountsEgressCheck,
  shouldAutoFetchQuota,
} from './account-display.ts'
import {
  GCP_LOCATION_OPTIONS,
  applyLoginTransition,
  loginStatePillMeta,
  mergePrivateLoginSnapshot,
  normalizeGcpLocation,
  resolveLoginStartOutcome,
  resolveSubmissionWithConflictSync,
  resolveWizardDisplay,
  shouldSyncPrivateLoginOnSseChange,
  type BusinessStartFailureState,
  type LoginTransitionResult,
  type ManualLoginFallbackState,
} from './enterprise-login-state.ts'
import {
  cancelAccountLogin,
  copyToClipboard,
  fetchAccountLoginState,
  prepareManualEnterpriseLogin,
  refreshAccountAuth,
  removeManagedAccount,
  selectActiveAccount,
  startAccountLogin,
  submitAccountLoginCode,
  submitAccountLoginStep,
  updateManagedAccount,
  type AccountLoginStepInput,
} from './panel-actions.ts'
import { ModelRoutingPanel } from './model-routing-panel.ts'
import { theme } from './theme.ts'

const h = React.createElement
const autoQuotaAttempted = new Map<string, { at: number; authStatus?: AccountAuthStatus }>()

export interface AccountsPanelProps {
  accounts: AccountHealthSnapshot[]
  accountUsage?: StatusSnapshot['accountUsage']
  models?: AcpModelOption[]
  modelAccountRouting?: ModelAccountRoutingConfig
  refreshingModels?: boolean
  onRefreshModels?: () => void
  preferredAccountId?: string | null
  geoFenceMode?: GeoFenceMode
  agyFound?: boolean
  activeLogin?: AccountLoginSessionSnapshot | null
  applyStatus: (next: StatusSnapshot) => void
}

export interface ManualLoginFallbackPanelProps {
  manualLogin: ManualLoginFallbackState
  copiedCommand: boolean
  refreshing: boolean
  feedback: string
  onCopyCommand: () => void
  onRefreshAuth: () => void
  onClose: () => void
}

export function ManualLoginFallbackPanel({
  manualLogin,
  copiedCommand,
  refreshing,
  feedback,
  onCopyCommand,
  onRefreshAuth,
  onClose,
}: ManualLoginFallbackPanelProps): unknown {
  return h(
    'div',
    {
      className: 'agy-acp-wizard',
      role: 'region',
      'aria-label': 'SSH 终端手动登录（企业号兜底）',
    },
    h(
      'div',
      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        h('strong', { style: { fontSize: '13.5px' } }, `SSH 终端手动登录 · ${manualLogin.accountLabel}`),
        h('span', { className: 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--info' }, '企业号隔离目录兜底'),
      ),
      h(
        'button',
        {
          type: 'button',
          onClick: onClose,
          className: 'agy-acp-btn agy-acp-btn--sm',
        },
        '关闭',
      ),
    ),
    h(
      'p',
      { className: 'agy-acp-caption', style: { margin: '6px 0 8px', color: theme.textSecondary } },
      '请在服务器终端（SSH）粘贴并运行下方命令完成企业号登录。该命令已隔离到专属目录，不会覆盖本机默认登录状态。',
    ),
    h(
      'pre',
      {
        className: 'agy-acp-env-log',
        'aria-label': '隔离目录终端登录命令',
        style: { marginBottom: '8px' },
      },
      manualLogin.manualCommand,
    ),
    h(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
      h(
        'button',
        {
          type: 'button',
          onClick: onCopyCommand,
          className: 'agy-acp-btn agy-acp-btn--sm',
        },
        copiedCommand ? '已复制命令' : '复制终端命令',
      ),
      h(
        'button',
        {
          type: 'button',
          disabled: refreshing,
          onClick: onRefreshAuth,
          className: 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm',
        },
        refreshing ? '正在读取凭据并在线验证…' : '我已在终端完成登录，刷新接管',
      ),
    ),
    feedback
      ? h(
          'div',
          {
            role: 'status',
            className: 'agy-acp-caption',
            style: { marginTop: '8px', color: theme.stateWarn, fontWeight: 500 },
          },
          feedback,
        )
      : null,
  )
}

export interface BusinessStartFallbackBannerProps {
  failure: BusinessStartFailureState
  preparing: boolean
  agyFound?: boolean
  onStartManualLogin: () => void
  onDismiss: () => void
}

export function BusinessStartFallbackBanner({
  failure,
  preparing,
  agyFound = true,
  onStartManualLogin,
  onDismiss,
}: BusinessStartFallbackBannerProps): unknown {
  return h(
    'div',
    {
      className: 'agy-acp-wizard-fallback agy-acp-wizard-fallback--highlight',
      role: 'alert',
      'aria-label': '企业号登录启动失败兜底提示',
      style: { marginTop: 0, marginBottom: '10px' },
    },
    h(
      'div',
      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', flexWrap: 'wrap' } },
      h(
        'div',
        { style: { flex: '1 1 240px', minWidth: 0 } },
        h(
          'div',
          { style: { fontSize: '13px', fontWeight: 600, color: theme.textPrimary } },
          failure.accountLabel
            ? `企业号「${failure.accountLabel}」页面引导启动失败`
            : '企业号页面引导启动失败',
        ),
        h(
          'div',
          { className: 'agy-acp-caption', style: { marginTop: '3px', color: theme.stateWarn, fontWeight: 500 } },
          failure.message,
        ),
        h(
          'div',
          { className: 'agy-acp-caption', style: { marginTop: '3px' } },
          '无需依赖网页 PTY 引导，可直接生成隔离目录命令在 SSH 终端完成登录，再一键刷新接管。',
        ),
      ),
      h(
        'button',
        {
          type: 'button',
          onClick: onDismiss,
          'aria-label': '关闭企业号失败提示',
          className: 'agy-acp-btn agy-acp-btn--sm',
          style: { padding: '1px 7px', fontSize: '12px' },
        },
        '×',
      ),
    ),
    h(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '8px' } },
      h(
        'button',
        {
          type: 'button',
          disabled: preparing || !agyFound,
          onClick: onStartManualLogin,
          className: 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm',
        },
        preparing ? '正在生成终端命令…' : '改用 SSH 终端手动登录（兜底）',
      ),
    ),
  )
}

function openOAuthPopupShell(): Window | null {
  if (typeof window === 'undefined' || typeof window.open !== 'function') return null
  try {
    const popup = window.open('', '_blank')
    if (!popup) return null
    try {
      popup.document.title = '正在打开 Google 登录…'
      if (popup.document.body) {
        popup.document.body.style.fontFamily = 'system-ui, -apple-system, sans-serif'
        popup.document.body.style.padding = '32px'
        popup.document.body.style.color = '#334155'
        popup.document.body.textContent = '正在准备 Google OAuth 授权登录页面，请稍候…'
      }
    } catch {
      // ignore cross-origin or restricted popup document
    }
    return popup
  } catch {
    return null
  }
}

function navigateOAuthPopup(popup: Window | null, authUrl: string): boolean {
  if (!popup || popup.closed) return false
  try {
    popup.opener = null
    popup.location.replace(authUrl)
    return true
  } catch {
    return false
  }
}

function closeOAuthPopup(popup: Window | null): void {
  if (!popup || popup.closed) return
  try {
    popup.close()
  } catch {
    // ignore
  }
}

export const AccountsPanel = React.memo(function AccountsPanel({
  accounts,
  accountUsage,
  models = [],
  modelAccountRouting,
  refreshingModels,
  onRefreshModels,
  preferredAccountId,
  geoFenceMode,
  agyFound = true,
  activeLogin,
  applyStatus,
}: AccountsPanelProps): unknown {
  const [checkingAll, setCheckingAll] = React.useState(false)
  const [switchingId, setSwitchingId] = React.useState('')
  const [batchMsg, setBatchMsg] = React.useState('')
  const [autoRefreshingIds, setAutoRefreshingIds] = React.useState({} as Record<string, boolean>)
  const [autoQuotaErrors, setAutoQuotaErrors] = React.useState({} as Record<string, string>)
  const mountedRef = React.useRef(true)
  const inFlightAutoRef = React.useRef(new Set<string>())

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Lazily fetch quota for eligible enabled accounts when the Accounts panel is open.
  React.useEffect(() => {
    const now = Date.now()
    const targets = accounts.filter(account => {
      if (!shouldAutoFetchQuota(account, now, agyFound, AUTO_QUOTA_TTL_MS)) return false
      if (inFlightAutoRef.current.has(account.id)) return false
      const prev = autoQuotaAttempted.get(account.id)
      const justLoggedIn = prev && prev.authStatus !== 'logged_in' && account.authStatus === 'logged_in'
      if (prev && !justLoggedIn && now - prev.at < AUTO_QUOTA_RETRY_COOLDOWN_MS) return false
      return true
    })
    if (targets.length === 0) return

    for (const account of targets) {
      const id = account.id
      inFlightAutoRef.current.add(id)
      autoQuotaAttempted.set(id, { at: now, authStatus: account.authStatus })
      setAutoRefreshingIds((prev: Record<string, boolean>) => ({ ...prev, [id]: true }))
      setAutoQuotaErrors((prev: Record<string, string>) => {
        if (!prev[id]) return prev
        const next = { ...prev }
        delete next[id]
        return next
      })
      void requestAccountAction('refresh', id, fetch, { maxAgeMs: AUTO_QUOTA_TTL_MS })
        .then(nextStatus => {
          if (!mountedRef.current) return
          applyStatus(nextStatus)
        })
        .catch(error => {
          if (!mountedRef.current) return
          const msg = error instanceof Error ? error.message : '自动获取配额失败，可点击「刷新配额」重试。'
          setAutoQuotaErrors((prev: Record<string, string>) => ({ ...prev, [id]: msg }))
        })
        .finally(() => {
          inFlightAutoRef.current.delete(id)
          if (!mountedRef.current) return
          setAutoRefreshingIds((prev: Record<string, boolean>) => {
            if (!prev[id]) return prev
            const next = { ...prev }
            delete next[id]
            return next
          })
        })
    }
  }, [accounts, agyFound, applyStatus])

  // Edit existing managed account form state (rename / proxy)
  const [editingAccount, setEditingAccount] = React.useState(null as AccountHealthSnapshot | null)
  const [labelInput, setLabelInput] = React.useState('')
  const [proxyInput, setProxyInput] = React.useState('')
  const [clearProxy, setClearProxy] = React.useState(false)
  const [savingEdit, setSavingEdit] = React.useState(false)
  const [editError, setEditError] = React.useState('')

  // Direct OAuth login wizard state (personal & enterprise multi-step)
  const [localLogin, setLocalLogin] = React.useState(null as AccountLoginSessionSnapshot | null)
  const [startingTarget, setStartingTarget] = React.useState('') // '__new_personal__' | '__new_business__' | accountId | ''
  const [authCodeInput, setAuthCodeInput] = React.useState('')
  const [submittingCode, setSubmittingCode] = React.useState(false)
  const [submittingStep, setSubmittingStep] = React.useState('')
  const [gcpProjectInput, setGcpProjectInput] = React.useState(activeLogin?.gcpProjectId ?? '')
  const [gcpLocationInput, setGcpLocationInput] = React.useState(
    normalizeGcpLocation(activeLogin?.gcpLocation) as GcpLocationOption,
  )
  const [loginFeedback, setLoginFeedback] = React.useState('')
  const [popupNotice, setPopupNotice] = React.useState('')
  const [copiedUrl, setCopiedUrl] = React.useState(false)
  const [showNewProxyBox, setShowNewProxyBox] = React.useState(false)
  const [newAccountProxy, setNewAccountProxy] = React.useState('')

  // Manual SSH terminal fallback panel state (enterprise)
  const [manualLogin, setManualLogin] = React.useState(null as ManualLoginFallbackState | null)
  const [businessStartFailure, setBusinessStartFailure] = React.useState(null as BusinessStartFailureState | null)
  const [preparingManualTarget, setPreparingManualTarget] = React.useState('')
  const [copiedManualCmd, setCopiedManualCmd] = React.useState(false)
  const [refreshingManualAuth, setRefreshingManualAuth] = React.useState(false)
  const [manualFeedback, setManualFeedback] = React.useState('')

  const wizardDisplay = resolveWizardDisplay(localLogin, activeLogin)
  const wizardLogin = wizardDisplay.kind === 'interactive' ? wizardDisplay.login : null

  const accountsRef: { current: AccountHealthSnapshot[] } = React.useRef(accounts)
  accountsRef.current = accounts
  const localLoginRef: { current: AccountLoginSessionSnapshot | null } = React.useRef(localLogin)
  const activeLoginIdRef: { current: string | null } = React.useRef(
    localLogin?.loginId || (activeLogin?.loginId ? activeLogin.loginId : null),
  )
  const prevActiveLoginRef: { current: AccountLoginSessionSnapshot | null } = React.useRef(activeLogin ?? null)
  const prevAccountsCountRef: { current: number } = React.useRef(accounts.length)
  const cancelledLoginIdsRef: { current: Set<string> } = React.useRef(new Set<string>())
  const handledSubmitLoginIdRef: { current: string } = React.useRef('')
  const startRequestSeqRef: { current: number } = React.useRef(0)
  const syncingPrivateRef: { current: boolean } = React.useRef(false)

  const commitLocalLogin = React.useCallback((next: AccountLoginSessionSnapshot | null): void => {
    localLoginRef.current = next
    activeLoginIdRef.current = next?.loginId ? next.loginId : null
    setLocalLogin(next)
  }, [])

  const syncProjectInputsFromLogin = (login: AccountLoginSessionSnapshot | null): void => {
    if (!login) return
    if (login.gcpProjectId) setGcpProjectInput(login.gcpProjectId)
    if (login.gcpLocation) setGcpLocationInput(normalizeGcpLocation(login.gcpLocation))
  }

  const resetWizardUiAfterDone = (): void => {
    commitLocalLogin(null)
    setAuthCodeInput('')
    setLoginFeedback('')
    setPopupNotice('')
    setShowNewProxyBox(false)
    setNewAccountProxy('')
    setGcpProjectInput('')
    setGcpLocationInput('global')
  }

  const applyTransitionResult = (
    transition: LoginTransitionResult,
    opts?: { clearPopupNotice?: boolean },
  ): void => {
    if (transition.ignored) return
    if (transition.handledLoginId) handledSubmitLoginIdRef.current = transition.handledLoginId
    if (transition.completed || transition.nextLocalLogin === null) {
      resetWizardUiAfterDone()
      if (transition.bannerMessage) setBatchMsg(transition.bannerMessage)
      return
    }
    commitLocalLogin(transition.nextLocalLogin)
    syncProjectInputsFromLogin(transition.nextLocalLogin)
    if (transition.clearCodeInput) setAuthCodeInput('')
    if (opts?.clearPopupNotice) setPopupNotice('')
    if (transition.feedbackMessage !== undefined) setLoginFeedback(transition.feedbackMessage)
  }

  // Synchronize redacted SSE `activeLogin` updates WITHOUT ever overwriting `localLogin`'s private fields.
  React.useEffect(() => {
    const prev = prevActiveLoginRef.current
    const prevCount = prevAccountsCountRef.current
    prevActiveLoginRef.current = activeLogin ?? null
    prevAccountsCountRef.current = accounts.length

    const currentLocal = localLoginRef.current

    if (currentLocal && currentLocal.loginId) {
      if (
        cancelledLoginIdsRef.current.has(currentLocal.loginId) ||
        activeLoginIdRef.current !== currentLocal.loginId ||
        handledSubmitLoginIdRef.current === currentLocal.loginId
      ) {
        return
      }
      if (!shouldSyncPrivateLoginOnSseChange(currentLocal, prev, activeLogin)) {
        return
      }
      if (syncingPrivateRef.current) return
      syncingPrivateRef.current = true
      const loginId = currentLocal.loginId
      void fetchAccountLoginState(loginId)
        .then(res => {
          if (!mountedRef.current) return
          if (res.status) applyStatus(res.status)
          const transition = applyLoginTransition(
            localLoginRef.current,
            res,
            accountsRef.current,
            prevCount,
            '未能同步最新登录状态，请稍后重试。',
            {
              activeLoginId: activeLoginIdRef.current,
              cancelledLoginIds: cancelledLoginIdsRef.current,
              requestLoginId: loginId,
            },
          )
          applyTransitionResult(transition)
        })
        .finally(() => {
          syncingPrivateRef.current = false
        })
      return
    }

    // No window-owned `localLogin`: handle non-redacted legacy/complete `activeLogin` completions only.
    if (activeLogin) {
      if (activeLogin.state === 'succeeded') {
        resetWizardUiAfterDone()
        const target = accounts.find(a => a.id === activeLogin.accountId)
        setBatchMsg(
          formatAccountAuthOutcome(target, activeLogin.accountLabel, {
            isNewAccount: activeLogin.isNewAccount,
            authMethod: activeLogin.authMethod,
          }),
        )
      } else if (activeLogin.loginId && !cancelledLoginIdsRef.current.has(activeLogin.loginId)) {
        const merged = mergePrivateLoginSnapshot(localLoginRef.current, activeLogin, {
          activeLoginId: activeLogin.loginId,
          cancelledLoginIds: cancelledLoginIdsRef.current,
        })
        commitLocalLogin(merged)
        syncProjectInputsFromLogin(merged)
      }
      return
    }

    if (prev && prev.state === 'succeeded') {
      const target = accounts.find(a => a.id === prev.accountId)
      setBatchMsg(
        formatAccountAuthOutcome(target, prev.accountLabel, {
          isNewAccount: prev.isNewAccount,
          authMethod: prev.authMethod,
        }),
      )
    }
  }, [activeLogin, accounts, applyStatus, commitLocalLogin])

  const enabledAccounts = accounts.filter(a => a.enabled)
  const enabledCount = enabledAccounts.length
  const hasMultipleAccounts = accounts.length > 1
  const activeAccount =
    accounts.find(a => a.isEffectiveActive) ??
    (preferredAccountId ? accounts.find(a => a.id === preferredAccountId && a.enabled) : undefined) ??
    (enabledAccounts.length === 1 ? enabledAccounts[0] : undefined)
  const collapsedDefault =
    accounts.length > 1 ? (accounts.find(a => a.id === DEFAULT_ACCOUNT_ID && !a.enabled) ?? null) : null
  const visibleAccounts = collapsedDefault ? accounts.filter(a => a.id !== DEFAULT_ACCOUNT_ID) : accounts

  const openEditForm = (account: AccountHealthSnapshot): void => {
    setEditingAccount(account)
    setLabelInput(account.label)
    setProxyInput('')
    setClearProxy(false)
    setEditError('')
  }

  const closeEditForm = (): void => {
    setEditingAccount(null)
    setEditError('')
  }

  const launchOAuthFlow = async (opts: {
    accountId?: string
    proxyUrl?: string
    authMethod?: AccountAuthMethod
  }): Promise<void> => {
    if (startingTarget || !agyFound) return
    const authMethod: AccountAuthMethod = opts.authMethod ?? 'oauth-personal'
    const targetKey =
      opts.accountId || (authMethod === 'oauth-business' ? '__new_business__' : '__new_personal__')
    const reqSeq = ++startRequestSeqRef.current
    const existingAccount = opts.accountId ? accountsRef.current.find(a => a.id === opts.accountId) : undefined
    setStartingTarget(targetKey)
    setLoginFeedback('')
    setPopupNotice('')
    setAuthCodeInput('')
    setBatchMsg('')
    setBusinessStartFailure(null)
    setGcpProjectInput('')
    setGcpLocationInput('global')

    // Open a blank tab synchronously inside the click gesture so browsers do not block the OAuth popup.
    const popup = openOAuthPopupShell()

    try {
      const res = await startAccountLogin({
        accountId: opts.accountId,
        proxyUrl: opts.proxyUrl,
        authMethod,
      })
      if (!mountedRef.current) {
        closeOAuthPopup(popup)
        return
      }
      if (res.status) applyStatus(res.status)
      const outcome = resolveLoginStartOutcome(
        {
          authMethod,
          accountId: opts.accountId,
          accountLabel: existingAccount?.label,
          proxyUrl: opts.proxyUrl,
        },
        res,
        {
          isStaleRequest: startRequestSeqRef.current !== reqSeq,
          cancelledLoginIds: cancelledLoginIdsRef.current,
        },
      )
      if (!outcome.accepted) {
        closeOAuthPopup(popup)
        return
      }
      if (outcome.nextLocalLogin) {
        commitLocalLogin(outcome.nextLocalLogin)
        syncProjectInputsFromLogin(outcome.nextLocalLogin)
      }
      if (outcome.openAuthUrl) {
        const navigated = navigateOAuthPopup(popup, outcome.openAuthUrl)
        if (navigated) {
          setPopupNotice(
            authMethod === 'oauth-business'
              ? '已在新标签页打开 Google 企业号授权页面，完成授权后把授权码贴回下方，再继续选择订阅或填写 GCP 项目。'
              : '已在新标签页打开 Google 授权页面，完成授权后把授权码贴回下方即可。',
          )
        } else {
          closeOAuthPopup(popup)
          setPopupNotice('浏览器拦截了自动弹出窗口，请点击下方「打开 Google 登录页 ↗」继续。')
        }
      } else {
        closeOAuthPopup(popup)
        if (outcome.loginFeedback) setLoginFeedback(outcome.loginFeedback)
        if (outcome.businessStartFailure) {
          setBusinessStartFailure(outcome.businessStartFailure)
        } else if (outcome.batchMessage) {
          setBatchMsg(outcome.batchMessage)
        }
      }
    } catch {
      closeOAuthPopup(popup)
      if (!mountedRef.current || startRequestSeqRef.current !== reqSeq) return
      if (authMethod === 'oauth-business') {
        setBusinessStartFailure({
          message: '启动企业号 Google 登录失败，可改用下方 SSH 终端手动登录（兜底）。',
          accountId: opts.accountId,
          accountLabel: existingAccount?.label,
          proxyUrl: opts.proxyUrl,
        })
      } else {
        setBatchMsg('启动 Google 登录失败，请稍后重试。')
      }
    } finally {
      if (mountedRef.current) setStartingTarget('')
    }
  }

  const handlePrepareManualLogin = async (opts: {
    accountId?: string
    accountLabel?: string
    proxyUrl?: string
    gcpProjectId?: string
    gcpLocation?: GcpLocationOption
  }): Promise<void> => {
    if (preparingManualTarget || !agyFound) return
    const targetKey = opts.accountId || '__manual_new__'
    setPreparingManualTarget(targetKey)
    setManualFeedback('')
    setCopiedManualCmd(false)
    try {
      const projectTrimmed = opts.gcpProjectId?.trim()
      const projectChecked = projectTrimmed ? validateGcpProjectId(projectTrimmed) : null
      const res = await prepareManualEnterpriseLogin({
        accountId: opts.accountId,
        proxyUrl: opts.proxyUrl,
        ...(projectChecked?.ok ? { gcpProjectId: projectChecked.value, gcpLocation: opts.gcpLocation ?? 'global' } : {}),
      })
      if (!mountedRef.current) return
      if (res.status) applyStatus(res.status)
      if (res.ok && res.accountId && res.manualCommand) {
        const matched = (res.status?.accounts ?? accountsRef.current).find(a => a.id === res.accountId)
        setBusinessStartFailure(null)
        setManualLogin({
          accountId: res.accountId,
          accountLabel: matched?.label || opts.accountLabel || res.accountId,
          manualCommand: res.manualCommand,
        })
      } else {
        const msg = res.error || '无法生成终端手动登录命令，请稍后重试。'
        if (wizardLogin) setLoginFeedback(msg)
        else setBatchMsg(msg)
      }
    } finally {
      if (mountedRef.current) setPreparingManualTarget('')
    }
  }

  const handleRefreshManualAuth = async (targetAccountId: string, fallbackLabel: string): Promise<void> => {
    if (refreshingManualAuth) return
    setRefreshingManualAuth(true)
    setManualFeedback('')
    try {
      const res = await refreshAccountAuth(targetAccountId)
      if (!mountedRef.current) return
      if (res.status) applyStatus(res.status)
      if (!res.ok) {
        setManualFeedback(res.error || '尚未检测到有效的企业号凭据，请先在终端完成登录再重试。')
        return
      }
      const updated = res.status?.accounts.find(a => a.id === targetAccountId)
      const outcomeMsg = formatAccountAuthOutcome(updated, fallbackLabel, {
        authMethod: 'oauth-business',
        isRefresh: true,
      })
      setBatchMsg(outcomeMsg)
      if (!updated || updated.authStatus === 'logged_in') {
        setManualLogin(null)
        setManualFeedback('')
        setBusinessStartFailure(null)
        if (localLoginRef.current && localLoginRef.current.accountId === targetAccountId) {
          cancelledLoginIdsRef.current.add(localLoginRef.current.loginId)
          resetWizardUiAfterDone()
        }
      } else {
        setManualFeedback('已刷新状态，但该账号仍未登录，请确认终端登录已完成。')
      }
    } finally {
      if (mountedRef.current) setRefreshingManualAuth(false)
    }
  }

  const handleSaveEdit = async (): Promise<void> => {
    if (savingEdit || !editingAccount) return
    const label = labelInput.trim()
    if (!label) {
      setEditError('请填写账号名称')
      return
    }
    setSavingEdit(true)
    setEditError('')
    try {
      const payload: { accountId: string; label?: string; proxyUrl?: string } = {
        accountId: editingAccount.id,
        label,
      }
      if (clearProxy) {
        payload.proxyUrl = ''
      } else if (proxyInput.trim()) {
        payload.proxyUrl = proxyInput.trim()
      }
      const res = await updateManagedAccount(payload)
      if (res.status) applyStatus(res.status)
      if (!res.ok) {
        setEditError(res.error || '更新账号失败，请重试')
        return
      }
      closeEditForm()
      setBatchMsg(`已保存账号「${label}」的配置（立即生效）。`)
    } finally {
      setSavingEdit(false)
    }
  }

  const handleToggleEnabled = async (account: AccountHealthSnapshot): Promise<void> => {
    setBatchMsg('')
    const nextEnabled = !account.enabled
    const res = await updateManagedAccount({ accountId: account.id, enabled: nextEnabled })
    if (res.status) applyStatus(res.status)
    setBatchMsg(
      res.ok
        ? `账号「${account.label}」已${nextEnabled ? '启用' : '停用'}。`
        : res.error || '切换账号状态失败，请重试。',
    )
  }

  const handleRemoveAccount = async (account: AccountHealthSnapshot, purgeData: boolean): Promise<void> => {
    setBatchMsg('')
    const res = await removeManagedAccount(account.id, purgeData)
    if (res.status) applyStatus(res.status)
    setBatchMsg(
      res.ok
        ? `已删除账号「${account.label}」${purgeData ? '并清理本地登录目录' : ''}。`
        : res.error || '删除账号失败，请重试。',
    )
  }

  const handleSelectAccount = async (accountId: string | null): Promise<void> => {
    if (switchingId) return
    const targetKey = accountId ?? '__auto__'
    setSwitchingId(targetKey)
    setBatchMsg('')
    try {
      const targetAccount = accountId ? accounts.find(a => a.id === accountId) : undefined
      const res = await selectActiveAccount(accountId)
      if (res.status) applyStatus(res.status)
      if (res.ok) {
        if (accountId) {
          const updatedLabel =
            res.status?.accounts.find(a => a.id === accountId)?.label ?? targetAccount?.label ?? accountId
          setBatchMsg(`已切换为「${updatedLabel}」，下一轮对话将立即使用此账号。`)
        } else {
          setBatchMsg('已切换为多账号自动轮换模式。')
        }
      } else {
        setBatchMsg(res.error || '切换账号失败，请重试。')
      }
    } finally {
      setSwitchingId('')
    }
  }

  const handleSubmitCode = async (): Promise<void> => {
    if (!wizardLogin || submittingCode) return
    const code = authCodeInput.trim()
    if (!code) {
      setLoginFeedback('请先粘贴浏览器里显示的授权码（或跳转后的完整网址）。')
      return
    }
    const submittedLoginId = wizardLogin.loginId
    const submittedStepVersion = wizardLogin.stepVersion
    if (!localLoginRef.current && submittedLoginId) {
      localLoginRef.current = wizardLogin
      activeLoginIdRef.current = submittedLoginId
    }
    setSubmittingCode(true)
    setLoginFeedback('')
    try {
      const res = await submitAccountLoginCode(submittedLoginId, code)
      if (!mountedRef.current) return
      const transition = await resolveSubmissionWithConflictSync(res, {
        requestLoginId: submittedLoginId,
        requestStepVersion: submittedStepVersion,
        getCurrentLocalLogin: () => localLoginRef.current,
        getActiveLoginId: () => activeLoginIdRef.current,
        getCancelledLoginIds: () => cancelledLoginIdsRef.current,
        getCurrentAccounts: () => accountsRef.current,
        prevAccountsCount: prevAccountsCountRef.current,
        fallbackError: '授权码验证失败，请重新打开登录页后再试。',
        fetchLatestState: id => fetchAccountLoginState(id),
        onStatus: status => {
          if (mountedRef.current) applyStatus(status)
        },
      })
      if (!mountedRef.current) return
      applyTransitionResult(transition, { clearPopupNotice: true })
    } finally {
      if (mountedRef.current) setSubmittingCode(false)
    }
  }

  const handleSubmitStep = async (stepKey: string, input: AccountLoginStepInput): Promise<void> => {
    if (!wizardLogin || submittingStep) return
    const submittedLoginId = input.loginId
    const submittedStepVersion = input.stepVersion
    if (!localLoginRef.current && submittedLoginId) {
      localLoginRef.current = wizardLogin
      activeLoginIdRef.current = submittedLoginId
    }
    setSubmittingStep(stepKey)
    setLoginFeedback('')
    try {
      const res = await submitAccountLoginStep(input)
      if (!mountedRef.current) return
      const transition = await resolveSubmissionWithConflictSync(res, {
        requestLoginId: submittedLoginId,
        requestStepVersion: submittedStepVersion,
        getCurrentLocalLogin: () => localLoginRef.current,
        getActiveLoginId: () => activeLoginIdRef.current,
        getCancelledLoginIds: () => cancelledLoginIdsRef.current,
        getCurrentAccounts: () => accountsRef.current,
        prevAccountsCount: prevAccountsCountRef.current,
        fallbackError: '当前步骤未能完成，请重试或改用 SSH 终端手动登录。',
        fetchLatestState: id => fetchAccountLoginState(id),
        onStatus: status => {
          if (mountedRef.current) applyStatus(status)
        },
      })
      if (!mountedRef.current) return
      applyTransitionResult(transition)
    } finally {
      if (mountedRef.current) setSubmittingStep('')
    }
  }

  const handleSubmitManualProject = async (): Promise<void> => {
    if (!wizardLogin || wizardLogin.stepVersion == null) return
    const checked = validateGcpProjectId(gcpProjectInput.trim())
    if (!checked.ok) {
      setLoginFeedback(checked.error)
      return
    }
    await handleSubmitStep('manual_project_submit', {
      loginId: wizardLogin.loginId,
      stepVersion: wizardLogin.stepVersion,
      action: 'manual_project',
      gcpProjectId: checked.value,
      gcpLocation: gcpLocationInput,
    })
  }

  const handleCancelLogin = async (loginId?: string): Promise<void> => {
    startRequestSeqRef.current += 1
    const targetLoginId = loginId !== undefined ? loginId : (activeLoginIdRef.current ?? wizardLogin?.loginId ?? '')
    if (targetLoginId) {
      cancelledLoginIdsRef.current.add(targetLoginId)
    }
    setBusinessStartFailure(null)
    resetWizardUiAfterDone()
    const res = await cancelAccountLogin(targetLoginId || undefined)
    if (mountedRef.current && res.status) applyStatus(res.status)
  }

  const handleCopyAuthUrl = async (url: string): Promise<void> => {
    const ok = await copyToClipboard(url)
    if (ok) {
      setCopiedUrl(true)
      setTimeout(() => setCopiedUrl(false), 2000)
    }
  }

  const handleCopyManualCommand = async (cmd: string): Promise<void> => {
    const ok = await copyToClipboard(cmd)
    if (ok) {
      setCopiedManualCmd(true)
      setTimeout(() => setCopiedManualCmd(false), 2000)
    }
  }

  const handleCheckAllEgress = async (): Promise<void> => {
    if (checkingAll || enabledCount === 0) return
    setCheckingAll(true)
    setBatchMsg('')
    try {
      const nextStatus = await requestAllAccountsEgressCheck()
      applyStatus(nextStatus)
      const enabledAfter = nextStatus.accounts.filter(a => a.enabled)
      const supportedCount = enabledAfter.filter(a => a.egress?.status === 'supported').length
      const unsupportedCount = enabledAfter.filter(a => a.egress?.status === 'unsupported').length
      if (unsupportedCount > 0) {
        setBatchMsg(`已完成全部出口检测：${supportedCount} 个合规，${unsupportedCount} 个受限。`)
      } else {
        setBatchMsg(`已完成全部出口检测（${supportedCount}/${enabledAfter.length} 个合规）。`)
      }
    } catch (error) {
      setBatchMsg(error instanceof Error ? error.message : '全部出口检测失败，请稍后重试。')
    } finally {
      setCheckingAll(false)
    }
  }

  const renderLoginWizard = (): unknown => {
    if (wizardDisplay.kind === 'other_window') {
      const remoteLogin = wizardDisplay.login
      const remoteIsBusiness = remoteLogin.authMethod === 'oauth-business'
      return h(
        'div',
        {
          className: 'agy-acp-notice agy-acp-notice--warn',
          role: 'status',
          'aria-label': '其他窗口登录中提示',
        },
        h(
          'div',
          { style: { flex: '1 1 240px', minWidth: 0 } },
          h(
            'strong',
            { style: { fontSize: '12.5px' } },
            remoteIsBusiness ? '另一窗口正在进行企业号登录' : '另一窗口正在进行登录',
          ),
          h(
            'div',
            { className: 'agy-acp-caption', style: { marginTop: '2px', color: theme.textSecondary } },
            '另一窗口正在进行登录，请在该窗口完成或点击取消。',
          ),
        ),
        h(
          'button',
          {
            type: 'button',
            onClick: () => void handleCancelLogin(''),
            className: 'agy-acp-btn agy-acp-btn--sm',
          },
          '取消登录',
        ),
      )
    }

    if (!wizardLogin) return null
    const isBusiness = wizardLogin.authMethod === 'oauth-business'
    const isWaitingCode = wizardLogin.state === 'awaiting_code'
    const isWaitingSub = wizardLogin.state === 'awaiting_subscription'
    const isWaitingProject = wizardLogin.state === 'awaiting_project'
    const isWaitingSelfAssign = wizardLogin.state === 'awaiting_self_assign'
    const isBusy =
      wizardLogin.state === 'starting' ||
      wizardLogin.state === 'exchanging' ||
      wizardLogin.state === 'verifying'
    const isDone = wizardLogin.state === 'succeeded'
    const isFailed = wizardLogin.state === 'failed' || wizardLogin.state === 'cancelled'
    const isNew = Boolean(wizardLogin.isNewAccount)
    const pill = loginStatePillMeta(wizardLogin.state)
    const pillClass =
      pill.tone === 'success'
        ? 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--success'
        : pill.tone === 'error'
          ? 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--error'
          : pill.tone === 'info'
            ? 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--info'
            : 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--warn'

    const wizardTitle = isBusiness
      ? isNew && !isDone
        ? '企业号 · Google Cloud 项目登录'
        : `企业号 · Google Cloud 项目登录 · ${wizardLogin.accountLabel}`
      : isNew && !isDone
        ? '个人 Google 账号登录 · 添加新账号'
        : `个人 Google 账号登录 · ${wizardLogin.accountLabel}`

    const projectValidation = gcpProjectInput.trim() ? validateGcpProjectId(gcpProjectInput.trim()) : null
    const busyText =
      wizardLogin.state === 'verifying'
        ? '正在保存隔离凭据并向 Google 在线验证企业号权限与模型列表，请稍候…'
        : wizardLogin.state === 'exchanging'
          ? isBusiness
            ? '正在验证授权码并读取可用企业订阅与项目列表，请稍候…'
            : '正在验证授权并识别账号，请稍候…'
          : '请稍候，正在启动隔离登录进程并准备 Google 授权页…'

    const renderEnterpriseFallbackBox = (highlight: boolean): unknown => {
      if (!isBusiness) return null
      const inlineCmd = wizardLogin.manualCommand
      return h(
        'div',
        {
          className: highlight
            ? 'agy-acp-wizard-fallback agy-acp-wizard-fallback--highlight'
            : 'agy-acp-wizard-fallback',
        },
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h(
            'div',
            { style: { flex: '1 1 240px', minWidth: 0 } },
            h(
              'div',
              { style: { fontSize: '12.5px', fontWeight: 600 } },
              highlight ? '页面引导未完成？可改用 SSH 终端手动登录（兜底）' : '在 SSH 终端手动登录（兜底）',
            ),
            h(
              'div',
              { className: 'agy-acp-caption', style: { marginTop: '2px' } },
              '遇到企业 SSO、复杂终端菜单或远程服务器环境时，可在隔离目录中手动登录，再一键刷新接管。',
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              disabled: Boolean(preparingManualTarget) || !agyFound,
              onClick: () =>
                void handlePrepareManualLogin({
                  accountId: isNew ? undefined : wizardLogin.accountId,
                  accountLabel: wizardLogin.accountLabel,
                  proxyUrl: isNew ? newAccountProxy.trim() || undefined : undefined,
                  gcpProjectId: gcpProjectInput.trim() || wizardLogin.gcpProjectId || undefined,
                  gcpLocation: gcpLocationInput,
                }),
              className: highlight
                ? 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm'
                : 'agy-acp-btn agy-acp-btn--sm',
            },
            preparingManualTarget ? '正在生成终端命令…' : '在 SSH 终端手动登录（兜底）',
          ),
        ),
        inlineCmd
          ? h(
              'div',
              { style: { marginTop: '8px' } },
              h('pre', { className: 'agy-acp-env-log', style: { marginBottom: '6px' } }, inlineCmd),
              h(
                'div',
                { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => void handleCopyManualCommand(inlineCmd),
                    className: 'agy-acp-btn agy-acp-btn--sm',
                  },
                  copiedManualCmd ? '已复制命令' : '复制终端命令',
                ),
                !isNew
                  ? h(
                      'button',
                      {
                        type: 'button',
                        disabled: refreshingManualAuth,
                        onClick: () => void handleRefreshManualAuth(wizardLogin.accountId, wizardLogin.accountLabel),
                        className: 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm',
                      },
                      refreshingManualAuth ? '正在验证…' : '我已在终端完成登录，刷新接管',
                    )
                  : null,
              ),
            )
          : null,
      )
    }

    return h(
      'div',
      {
        className: 'agy-acp-wizard',
        role: 'region',
        'aria-label': isBusiness ? '企业号 Google Cloud 项目登录向导' : 'Google 账号登录向导',
      },
      h(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('strong', { style: { fontSize: '13.5px' } }, wizardTitle),
          h('span', { className: pillClass }, pill.label),
          wizardLogin.proxyDisplay
            ? h('span', { className: 'agy-acp-pill agy-acp-pill--sm' }, `代理 ${wizardLogin.proxyDisplay}`)
            : null,
          wizardLogin.gcpProjectId
            ? h('span', { className: 'agy-acp-pill agy-acp-pill--sm' }, `项目 ${wizardLogin.gcpProjectId}`)
            : null,
          wizardLogin.gcpLocation
            ? h('span', { className: 'agy-acp-pill agy-acp-pill--sm' }, `区域 ${wizardLogin.gcpLocation}`)
            : null,
        ),
        h(
          'button',
          {
            type: 'button',
            onClick: () => void handleCancelLogin(),
            className: 'agy-acp-btn agy-acp-btn--sm',
          },
          isDone || isFailed ? '关闭' : '取消登录',
        ),
      ),

      popupNotice && isWaitingCode
        ? h(
            'p',
            { className: 'agy-acp-caption', style: { margin: '6px 0 0', color: theme.textPrimary, fontWeight: 500 } },
            popupNotice,
          )
        : h('p', { className: 'agy-acp-caption', style: { margin: '6px 0 0', color: theme.textSecondary } }, wizardLogin.message),

      // Step 1: OAuth authorization code paste
      isWaitingCode && wizardLogin.authUrl
        ? h(
            'div',
            { style: { marginTop: '10px', display: 'grid', gap: '10px' } },
            h(
              'div',
              { className: 'agy-acp-wizard-step' },
              h(
                'div',
                { style: { fontSize: '12.5px', fontWeight: 600, marginBottom: '6px' } },
                '在浏览器同意授权后，粘贴授权码（或跳转后的完整网址）：',
              ),
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                h('input', {
                  type: 'text',
                  value: authCodeInput,
                  autoFocus: true,
                  disabled: submittingCode,
                  onChange: (ev: { target: { value: string } }) => setAuthCodeInput(ev.target.value),
                  onKeyDown: (ev: { key: string }) => {
                    if (ev.key === 'Enter') void handleSubmitCode()
                  },
                  placeholder: '粘贴浏览器里给出的授权码，或跳转后的完整网址',
                  'aria-label': 'Google 授权码或回调网址',
                  className: 'agy-acp-input',
                  style: { flex: '1 1 260px', minWidth: '200px' },
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: submittingCode || !authCodeInput.trim(),
                    onClick: () => void handleSubmitCode(),
                    className: 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm',
                  },
                  submittingCode ? '正在验证…' : isBusiness ? '提交并继续下一步' : '提交完成登录',
                ),
              ),
              isBusiness
                ? h(
                    'p',
                    { className: 'agy-acp-caption', style: { margin: '5px 0 0' } },
                    '提交授权码后将进入下一步，由你选择企业订阅或手动填写 Google Cloud 项目 ID。',
                  )
                : isNew
                  ? h(
                      'p',
                      { className: 'agy-acp-caption', style: { margin: '5px 0 0' } },
                      '登录完成后会自动识别 Google 邮箱并命名账号，创建独立隔离目录，无需手动填写表单。',
                    )
                  : null,
            ),

            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
              h(
                'a',
                {
                  href: wizardLogin.authUrl,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  className: 'agy-acp-btn agy-acp-btn--sm',
                  style: { textDecoration: 'none' },
                },
                '打开 Google 登录页 ↗',
              ),
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => void handleCopyAuthUrl(wizardLogin.authUrl!),
                  className: 'agy-acp-btn agy-acp-btn--sm',
                },
                copiedUrl ? '已复制链接' : '复制登录链接（适合无痕窗口）',
              ),
              isNew
                ? h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => setShowNewProxyBox((v: boolean) => !v),
                      className: 'agy-acp-btn agy-acp-btn--sm',
                    },
                    showNewProxyBox ? '收起代理设置' : '为此账号指定专属代理…',
                  )
                : null,
            ),

            isNew && showNewProxyBox
              ? h(
                  'div',
                  { className: 'agy-acp-wizard-step' },
                  h(
                    'div',
                    { style: { fontSize: '12px', fontWeight: 600, marginBottom: '6px' } },
                    '专属代理地址（可选，仅在该账号需走独立网络出口时填写）',
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                    h('input', {
                      type: 'text',
                      value: newAccountProxy,
                      disabled: Boolean(startingTarget),
                      onChange: (ev: { target: { value: string } }) => setNewAccountProxy(ev.target.value),
                      placeholder: '如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080',
                      className: 'agy-acp-input',
                      style: { flex: '1 1 220px', minWidth: '180px' },
                    }),
                    h(
                      'button',
                      {
                        type: 'button',
                        disabled: Boolean(startingTarget),
                        onClick: () =>
                          void launchOAuthFlow({
                            proxyUrl: newAccountProxy.trim() || undefined,
                            authMethod: wizardLogin.authMethod,
                          }),
                        className: 'agy-acp-btn agy-acp-btn--sm',
                      },
                      '使用此代理重新打开登录页',
                    ),
                  ),
                )
              : null,
          )
        : null,

      // Step 2A: Enterprise subscription selection
      isWaitingSub
        ? h(
            'div',
            { className: 'agy-acp-wizard-step', style: { marginTop: '10px', display: 'grid', gap: '8px' } },
            h(
              'div',
              { style: { fontSize: '12.5px', fontWeight: 600 } },
              '请选择要绑定的 Gemini Enterprise 订阅：',
            ),
            wizardLogin.subscriptions && wizardLogin.subscriptions.length > 0
              ? h(
                  'div',
                  { style: { display: 'grid', gap: '6px' } },
                  ...wizardLogin.subscriptions.map(sub => {
                    const detailParts = [
                      sub.projectId ? `项目 ${sub.projectId}` : null,
                      sub.location ? `区域 ${sub.location}` : null,
                      sub.detail || null,
                    ].filter(Boolean)
                    const stepKey = `sub:${sub.id}`
                    return h(
                      'div',
                      { key: sub.id, className: 'agy-acp-sub-option' },
                      h(
                        'div',
                        { style: { minWidth: 0, flex: '1 1 200px' } },
                        h('div', { style: { fontSize: '13px', fontWeight: 600 } }, sub.label),
                        detailParts.length > 0
                          ? h('div', { className: 'agy-acp-caption', style: { marginTop: '2px' } }, detailParts.join(' · '))
                          : null,
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          disabled: Boolean(submittingStep) || wizardLogin.stepVersion == null,
                          onClick: () => {
                            if (wizardLogin.stepVersion == null) return
                            void handleSubmitStep(stepKey, {
                              loginId: wizardLogin.loginId,
                              stepVersion: wizardLogin.stepVersion,
                              action: 'select_subscription',
                              subscriptionId: sub.id,
                            })
                          },
                          className: 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm',
                        },
                        submittingStep === stepKey ? '正在选择…' : '选择此订阅',
                      ),
                    )
                  }),
                )
              : h(
                  'div',
                  { className: 'agy-acp-caption' },
                  '暂未识别到可直接选择的订阅条目，请尝试手动输入 Google Cloud 项目 ID。',
                ),
            wizardLogin.canEnterProjectManually
              ? h(
                  'div',
                  { style: { display: 'flex', justifyContent: 'flex-start', paddingTop: '2px' } },
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: Boolean(submittingStep) || wizardLogin.stepVersion == null,
                      onClick: () => {
                        if (wizardLogin.stepVersion == null) return
                        void handleSubmitStep('manual_project_switch', {
                          loginId: wizardLogin.loginId,
                          stepVersion: wizardLogin.stepVersion,
                          action: 'manual_project',
                        })
                      },
                      className: 'agy-acp-btn agy-acp-btn--sm',
                    },
                    submittingStep === 'manual_project_switch'
                      ? '正在切换…'
                      : '找不到订阅？手动输入 Google Cloud 项目 ID',
                  ),
                )
              : null,
          )
        : null,

      // Step 2B: Manual GCP project ID & region
      isWaitingProject
        ? h(
            'div',
            { className: 'agy-acp-wizard-step', style: { marginTop: '10px', display: 'grid', gap: '8px' } },
            h(
              'div',
              { style: { fontSize: '12.5px', fontWeight: 600 } },
              '手动填写 Google Cloud 项目 ID 与区域：',
            ),
            h(
              'div',
              { className: 'agy-acp-form-grid' },
              h(
                'label',
                { style: { display: 'grid', gap: '4px' } },
                h('span', { className: 'agy-acp-caption', style: { fontWeight: 600, color: theme.textPrimary } }, 'Google Cloud 项目 ID'),
                h('input', {
                  type: 'text',
                  value: gcpProjectInput,
                  disabled: Boolean(submittingStep),
                  onChange: (ev: { target: { value: string } }) => setGcpProjectInput(ev.target.value),
                  onKeyDown: (ev: { key: string }) => {
                    if (ev.key === 'Enter') void handleSubmitManualProject()
                  },
                  placeholder: '例如：my-company-genai-prod',
                  'aria-label': 'Google Cloud 项目 ID',
                  className: 'agy-acp-input',
                }),
              ),
              h(
                'label',
                { style: { display: 'grid', gap: '4px' } },
                h('span', { className: 'agy-acp-caption', style: { fontWeight: 600, color: theme.textPrimary } }, '区域（Location）'),
                h(
                  'select',
                  {
                    value: gcpLocationInput,
                    disabled: Boolean(submittingStep),
                    onChange: (ev: { target: { value: string } }) =>
                      setGcpLocationInput(normalizeGcpLocation(ev.target.value)),
                    'aria-label': 'Google Cloud 区域',
                    className: 'agy-acp-select',
                  },
                  ...GCP_LOCATION_OPTIONS.map(opt => h('option', { key: opt.value, value: opt.value }, opt.label)),
                ),
              ),
            ),
            projectValidation && !projectValidation.ok
              ? h(
                  'div',
                  { className: 'agy-acp-caption', style: { color: theme.stateWarn } },
                  projectValidation.error,
                )
              : h(
                  'div',
                  { className: 'agy-acp-caption' },
                  '仅绑定所填企业项目与区域，6–30 位小写字母、数字或短横线，以字母开头。',
                ),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
              h(
                'button',
                {
                  type: 'button',
                  disabled:
                    Boolean(submittingStep) ||
                    wizardLogin.stepVersion == null ||
                    !gcpProjectInput.trim() ||
                    Boolean(projectValidation && !projectValidation.ok),
                  onClick: () => void handleSubmitManualProject(),
                  className: 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm',
                },
                submittingStep === 'manual_project_submit' ? '正在提交项目…' : '确认项目并继续',
              ),
            ),
          )
        : null,

      // Step 3: Explicit self-assign license confirmation
      isWaitingSelfAssign
        ? h(
            'div',
            {
              className: 'agy-acp-notice agy-acp-notice--warn',
              role: 'alert',
              style: { marginTop: '10px', marginBottom: 0, display: 'grid', gap: '8px' },
            },
            h(
              'div',
              null,
              h('strong', { style: { fontSize: '12.5px', display: 'block', marginBottom: '4px' } }, '需要你手动确认企业许可分配'),
              h(
                'div',
                { style: { fontSize: '12.5px', color: theme.textPrimary } },
                wizardLogin.selfAssignPrompt || '系统检测到需要为当前账号自助分配企业许可，请确认是否继续分配？',
              ),
              h(
                'div',
                { className: 'agy-acp-caption', style: { marginTop: '4px' } },
                '此操作可能占用企业组织的许可配额，不会自动代你同意，请点击下方按钮确认或取消。',
              ),
            ),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
              h(
                'button',
                {
                  type: 'button',
                  disabled: Boolean(submittingStep) || wizardLogin.stepVersion == null,
                  onClick: () => {
                    if (wizardLogin.stepVersion == null) return
                    void handleSubmitStep('self_assign_yes', {
                      loginId: wizardLogin.loginId,
                      stepVersion: wizardLogin.stepVersion,
                      action: 'confirm_self_assign',
                      confirm: true,
                    })
                  },
                  className: 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm',
                },
                submittingStep === 'self_assign_yes' ? '正在分配并验证…' : '确认分配许可',
              ),
              h(
                'button',
                {
                  type: 'button',
                  disabled: Boolean(submittingStep) || wizardLogin.stepVersion == null,
                  onClick: () => {
                    if (wizardLogin.stepVersion == null) return
                    void handleSubmitStep('self_assign_no', {
                      loginId: wizardLogin.loginId,
                      stepVersion: wizardLogin.stepVersion,
                      action: 'confirm_self_assign',
                      confirm: false,
                    })
                  },
                  className: 'agy-acp-btn agy-acp-btn--sm',
                },
                submittingStep === 'self_assign_no' ? '正在取消…' : '取消',
              ),
            ),
          )
        : null,

      // Retry CTA on failure/cancel
      isFailed
        ? h(
            'div',
            { style: { marginTop: '8px', display: 'flex', gap: '8px', flexWrap: 'wrap' } },
            h(
              'button',
              {
                type: 'button',
                disabled: Boolean(startingTarget),
                onClick: () =>
                  void launchOAuthFlow(
                    isNew
                      ? { proxyUrl: newAccountProxy.trim() || undefined, authMethod: wizardLogin.authMethod }
                      : { accountId: wizardLogin.accountId, authMethod: wizardLogin.authMethod },
                  ),
                className: 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm',
              },
              '重新打开 Google 登录页',
            ),
          )
        : null,

      isBusy
        ? h('div', { className: 'agy-acp-caption', style: { marginTop: '8px' } }, busyText)
        : null,

      loginFeedback
        ? h(
            'div',
            {
              role: 'status',
              className: 'agy-acp-caption',
              style: { marginTop: '8px', color: isDone ? theme.stateSuccess : theme.stateWarn, fontWeight: 500 },
            },
            loginFeedback,
          )
        : null,

      // Enterprise SSH terminal manual fallback (highlighted on failure, always available at bottom of business wizard)
      renderEnterpriseFallbackBox(isFailed),
    )
  }

  const renderEditForm = (): unknown => {
    if (!editingAccount) return null
    return h(
      'div',
      { className: 'agy-acp-wizard', role: 'form', 'aria-label': '编辑账号' },
      h(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '10px' } },
        h('strong', { style: { fontSize: '13.5px' } }, `编辑账号 · ${editingAccount.label}`),
        h(
          'button',
          { type: 'button', onClick: closeEditForm, className: 'agy-acp-btn agy-acp-btn--sm' },
          '关闭',
        ),
      ),
      h(
        'div',
        { className: 'agy-acp-form-grid' },
        h(
          'label',
          { style: { display: 'grid', gap: '4px' } },
          h('span', { className: 'agy-acp-caption', style: { fontWeight: 600, color: theme.textPrimary } }, '账号备注名称'),
          h('input', {
            type: 'text',
            value: labelInput,
            disabled: savingEdit,
            onChange: (ev: { target: { value: string } }) => setLabelInput(ev.target.value),
            placeholder: '例如：主力号 (US) / alice@gmail.com',
            className: 'agy-acp-input',
          }),
        ),
        h(
          'label',
          { style: { display: 'grid', gap: '4px' } },
          h('span', { className: 'agy-acp-caption', style: { fontWeight: 600, color: theme.textPrimary } }, '账号 ID'),
          h('input', {
            type: 'text',
            value: editingAccount.id,
            disabled: true,
            className: 'agy-acp-input',
          }),
        ),
        h(
          'label',
          { style: { display: 'grid', gap: '4px', gridColumn: '1 / -1' } },
          h(
            'span',
            { className: 'agy-acp-caption', style: { fontWeight: 600, color: theme.textPrimary } },
            editingAccount.proxyDisplay
              ? `专属代理地址（当前：${editingAccount.proxyDisplay}，留空保持不变）`
              : '专属代理地址（可选，留空走系统默认网络）',
          ),
          h('input', {
            type: 'text',
            value: proxyInput,
            disabled: savingEdit || clearProxy,
            onChange: (ev: { target: { value: string } }) => setProxyInput(ev.target.value),
            placeholder: '例如：http://127.0.0.1:7890 或 socks5://127.0.0.1:1080',
            className: 'agy-acp-input',
          }),
          editingAccount.hasProxy
            ? h(
                'label',
                { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', marginTop: '4px', cursor: 'pointer' } },
                h('input', {
                  type: 'checkbox',
                  checked: clearProxy,
                  disabled: savingEdit,
                  onChange: (ev: { target: { checked: boolean } }) => setClearProxy(ev.target.checked),
                }),
                h('span', { className: 'agy-acp-caption' }, '清除当前专属代理（恢复默认网络）'),
              )
            : null,
        ),
      ),
      editError
        ? h('div', { role: 'alert', className: 'agy-acp-caption', style: { color: theme.stateError, marginTop: '6px' } }, editError)
        : null,
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '10px' } },
        h(
          'button',
          {
            type: 'button',
            disabled: savingEdit,
            onClick: () => void handleSaveEdit(),
            className: 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm',
          },
          savingEdit ? '保存中…' : '保存修改',
        ),
        h(
          'button',
          { type: 'button', disabled: savingEdit, onClick: closeEditForm, className: 'agy-acp-btn agy-acp-btn--sm' },
          '取消',
        ),
      ),
    )
  }

  const accountListCard = h(
    'section',
    { className: 'agy-acp-card' },
    h(
      'div',
      { className: 'agy-acp-section-head' },
      h(
        'div',
        null,
        h('h3', { className: 'agy-acp-section-title' }, `账号状态 (${accounts.length})`),
        h(
          'p',
          { className: 'agy-acp-caption', style: { margin: '3px 0 0' } },
          '支持添加个人 Google 账号与企业号（Google Cloud 项目 / Gemini Enterprise 订阅），均使用独立隔离目录；个人号打开面板自动刷新配额，企业号由对应 GCP 项目管理配额。',
        ),
      ),
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
        h(
          'button',
          {
            type: 'button',
            disabled: Boolean(startingTarget) || !agyFound,
            title: !agyFound ? '请先在顶部一键安装 agy CLI' : '直接打开 Google 登录页添加个人独立账号',
            onClick: () => void launchOAuthFlow({ authMethod: 'oauth-personal' }),
            className: 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm',
          },
          startingTarget === '__new_personal__' ? '正在打开 Google 登录…' : '+ 添加个人号',
        ),
        h(
          'button',
          {
            type: 'button',
            disabled: Boolean(startingTarget) || !agyFound,
            title: !agyFound ? '请先在顶部一键安装 agy CLI' : '通过 Google Cloud 项目 / Gemini Enterprise 订阅添加企业号',
            onClick: () => void launchOAuthFlow({ authMethod: 'oauth-business' }),
            className: 'agy-acp-btn agy-acp-btn--sm',
          },
          startingTarget === '__new_business__' ? '正在打开企业号登录…' : '+ 添加企业号（GCP 项目）',
        ),
        h(
          'button',
          {
            type: 'button',
            disabled: Boolean(preparingManualTarget) || !agyFound,
            title: !agyFound
              ? '请先在顶部一键安装 agy CLI'
              : '无需依赖 PTY 向导，直接在 SSH 终端使用隔离目录登录新企业号（兜底）',
            onClick: () => void handlePrepareManualLogin({}),
            className: 'agy-acp-btn agy-acp-btn--sm',
          },
          preparingManualTarget === '__manual_new__' ? '正在生成终端命令…' : '终端登录企业号',
        ),
        enabledCount > 0
          ? h(
              'button',
              {
                type: 'button',
                disabled: checkingAll,
                className: 'agy-acp-btn agy-acp-btn--sm',
                onClick: () => void handleCheckAllEgress(),
              },
              checkingAll ? '正在检测全部出口…' : '检测全部出口',
            )
          : null,
      ),
    ),

    renderLoginWizard(),
    businessStartFailure
      ? h(BusinessStartFallbackBanner, {
          failure: businessStartFailure,
          preparing: Boolean(preparingManualTarget),
          agyFound,
          onStartManualLogin: () =>
            void handlePrepareManualLogin({
              accountId: businessStartFailure.accountId,
              accountLabel: businessStartFailure.accountLabel,
              proxyUrl: businessStartFailure.proxyUrl,
            }),
          onDismiss: () => setBusinessStartFailure(null),
        })
      : null,
    manualLogin
      ? h(ManualLoginFallbackPanel, {
          manualLogin,
          copiedCommand: copiedManualCmd,
          refreshing: refreshingManualAuth,
          feedback: manualFeedback,
          onCopyCommand: () => void handleCopyManualCommand(manualLogin.manualCommand),
          onRefreshAuth: () => void handleRefreshManualAuth(manualLogin.accountId, manualLogin.accountLabel),
          onClose: () => {
            setManualLogin(null)
            setManualFeedback('')
          },
        })
      : null,
    renderEditForm(),

    batchMsg
      ? h(
          'div',
          { role: 'status', className: 'agy-acp-notice', style: { padding: '8px 11px', marginBottom: '10px' } },
          h('span', { style: { flex: '1 1 200px' } }, batchMsg),
          h(
            'button',
            {
              type: 'button',
              onClick: () => setBatchMsg(''),
              'aria-label': '关闭提示',
              className: 'agy-acp-btn agy-acp-btn--sm',
              style: { padding: '1px 7px', fontSize: '12px' },
            },
            '×',
          ),
        )
      : null,

    accounts.length > 0
      ? h(
          'div',
          { className: 'agy-acp-active-bar', role: 'status' },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px 8px', minWidth: 0 } },
            activeAccount
              ? [
                  h('span', { key: 'dot', className: 'agy-acp-dot', style: { backgroundColor: theme.stateSuccess } }),
                  h(
                    'span',
                    { key: 'label' },
                    '当前使用：',
                    h('strong', null, activeAccount.label),
                  ),
                  h(
                    'span',
                    { key: 'cap', className: 'agy-acp-caption' },
                    preferredAccountId && enabledCount > 1
                      ? '已指定优先 · 限流时自动切备用'
                      : enabledCount === 1
                        ? '唯一启用账号'
                        : '限流时自动切备用',
                  ),
                ]
              : enabledCount > 1
                ? [
                    h('span', { key: 'dot', className: 'agy-acp-dot', style: { backgroundColor: theme.accentBlue } }),
                    h(
                      'span',
                      { key: 'label' },
                      '当前模式：',
                      h('strong', null, `自动轮换（${enabledCount} 个可用账号）`),
                    ),
                    h(
                      'span',
                      { key: 'cap', className: 'agy-acp-caption' },
                      '点击下方任意账号的「使用此账号」可立即手动切换',
                    ),
                  ]
                : [
                    h('span', { key: 'dot', className: 'agy-acp-dot', style: { backgroundColor: theme.stateWarn } }),
                    h('span', { key: 'label', style: { fontWeight: 500 } }, '当前无启用账号'),
                  ],
          ),
          preferredAccountId && enabledCount > 1
            ? h(
                'button',
                {
                  type: 'button',
                  disabled: Boolean(switchingId),
                  onClick: () => void handleSelectAccount(null),
                  className: 'agy-acp-btn agy-acp-btn--sm',
                },
                switchingId === '__auto__' ? '切换中…' : '切为自动轮换',
              )
            : null,
        )
      : null,

    accounts.length > 0
      ? visibleAccounts.map(account => {
          const canSwitch =
            account.enabled &&
            !account.isPreferred &&
            !(enabledCount === 1 && account.isEffectiveActive)
          const isManagedBusiness = account.authMethod === 'oauth-business' && account.source === 'managed'
          return h(AccountCard, {
            key: account.id,
            account,
            geoFenceMode,
            agyFound,
            canToggleEnabled: account.editable || (account.id === DEFAULT_ACCOUNT_ID && hasMultipleAccounts),
            canSwitch,
            switching: switchingId === account.id,
            hasMultipleAccounts,
            startingLogin: startingTarget === account.id,
            preparingManualLogin: preparingManualTarget === account.id,
            autoRefreshing: Boolean(autoRefreshingIds[account.id]),
            autoQuotaError: autoQuotaErrors[account.id] || '',
            applyStatus,
            onSelect: () => void handleSelectAccount(account.id),
            onStartLogin: () =>
              void launchOAuthFlow({
                accountId: account.id,
                authMethod: account.authMethod,
              }),
            onManualLogin: isManagedBusiness
              ? () =>
                  void handlePrepareManualLogin({
                    accountId: account.id,
                    accountLabel: account.label,
                    gcpProjectId: account.gcpProjectId,
                    gcpLocation: normalizeGcpLocation(account.gcpLocation),
                  })
              : undefined,
            onEdit: account.editable ? () => openEditForm(account) : undefined,
            onToggleEnabled: () => void handleToggleEnabled(account),
            onRemove: account.editable ? (purgeData: boolean) => void handleRemoveAccount(account, purgeData) : undefined,
          })
        })
      : h(
          'div',
          { className: 'agy-acp-muted', style: { padding: '12px 0' } },
          '尚未收到账号状态。请检查账号配置及插件是否启用，或点击右上角「+ 添加个人号」/「+ 添加企业号（GCP 项目）」直接登录。',
        ),

    collapsedDefault
      ? h(
          'div',
          { className: 'agy-acp-collapsed-default' },
          h(
            'span',
            { className: 'agy-acp-caption' },
            `已停用：本机默认账号 (${DEFAULT_ACCOUNT_ID}) · 复用终端 agy 登录态`,
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'agy-acp-btn agy-acp-btn--sm',
              onClick: () => void handleToggleEnabled(collapsedDefault),
            },
            '启用',
          ),
        )
      : null,
  )
  return h(
    React.Fragment,
    null,
    h(AccountUsagePanel, { accounts, accountUsage, applyStatus }),
    accountListCard,
    h(ModelRoutingPanel, {
      accounts,
      models,
      routing: modelAccountRouting,
      preferredAccountId,
      refreshingModels,
      onRefreshModels,
      applyStatus,
    }),
  )
})
