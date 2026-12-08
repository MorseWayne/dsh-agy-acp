// @ts-expect-error runtime React is supplied by the DSH web host
import React from 'react'
import type {
  AccountAuthStatus,
  AccountHealthSnapshot,
  AcpModelOption,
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
  createPrivateLoginSyncController,
  isVerifiedBusinessAccount,
  loginStatePillMeta,
  mergePrivateLoginSnapshot,
  resolveLoginStartOutcome,
  resolveRehydratedLoginResponse,
  resolveSubmissionWithConflictSync,
  resolveWizardDisplay,
  shouldSyncPrivateLoginOnSseChange,
  windowLoginOwnerStore,
  type LoginSessionSnapshot,
  type LoginTransitionResult,
  type ManualEnterpriseLoginState,
  type PrivateLoginSyncController,
  type VolatileLoginOwnerSnapshot,
} from './enterprise-login-state.ts'
import {
  cancelAccountLogin,
  copyToClipboard,
  fetchAccountLoginState,
  prepareManualEnterpriseLogin,
  refreshAccountAuth,
  removeManagedAccount,
  selectActiveAccount,
  startPersonalAccountLogin,
  submitAccountLoginCode,
  updateManagedAccount,
} from './panel-actions.ts'
import { ModelRoutingPanel } from './model-routing-panel.ts'
import { theme } from './theme.ts'

const h = React.createElement
const autoQuotaAttempted = new Map<string, { at: number; authStatus?: AccountAuthStatus }>()

export const WINDOWS_ENTERPRISE_NOTICE = '原生 Windows 宿主暂不支持企业号终端登录，无法生成登录命令。建议在 Linux 上运行 DSH；个人网页登录尚未在原生 Windows 完整验证。'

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
  serverPlatform?: string
  activeLogin?: LoginSessionSnapshot | null
  applyStatus: (next: StatusSnapshot) => void
}

export interface ManualEnterpriseLoginPanelProps {
  manualLogin: ManualEnterpriseLoginState
  copiedCommand: boolean
  refreshing: boolean
  feedback: string
  onCopyCommand: () => void
  onRefreshAuth: () => void
  onClose: () => void
}

export function ManualEnterpriseLoginPanel({
  manualLogin,
  copiedCommand,
  refreshing,
  feedback,
  onCopyCommand,
  onRefreshAuth,
  onClose,
}: ManualEnterpriseLoginPanelProps): unknown {
  return h(
    'div',
    {
      className: 'agy-acp-wizard',
      role: 'region',
      'aria-label': '企业号终端登录',
    },
    h(
      'div',
      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        h('strong', { style: { fontSize: '13.5px' } }, `企业号终端登录 · ${manualLogin.accountLabel}`),
        h('span', { className: 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--info' }, '独立账号目录'),
      ),
      h(
        'button',
        {
          type: 'button',
          disabled: refreshing,
          onClick: onClose,
          className: 'agy-acp-btn agy-acp-btn--sm',
        },
        '关闭',
      ),
    ),
    h(
      'p',
      { className: 'agy-acp-caption', style: { margin: '6px 0 8px', color: theme.textSecondary } },
      '在运行 DSH 的机器上打开终端，粘贴并运行下方命令，按 agy 提示完成企业号登录。若 DSH 在远端，可通过 SSH 连接。此命令使用独立账号目录，不会覆盖默认登录状态。',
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
  activeLogin: reportedLogin,
  serverPlatform,
  applyStatus,
}: AccountsPanelProps): unknown {
  // A stale enterprise SSE snapshot from an older host must not resurrect the web wizard.
  const activeLogin = reportedLogin?.authMethod === 'oauth-business' ? null : reportedLogin
  const enterpriseUnavailable = serverPlatform === 'win32'
  const manualBusy = React.useRef(false)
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
          if (error && typeof error === 'object' && 'status' in error) {
            const nextStatus = (error as { status?: StatusSnapshot }).status
            if (nextStatus && Number.isFinite(nextStatus.updatedAt) && Array.isArray(nextStatus.accounts)) {
              applyStatus(nextStatus)
            }
          }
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

  // Direct OAuth login wizard state (personal accounts only)
  const [ownerSnap, setOwnerSnap] = React.useState(
    () => windowLoginOwnerStore.getSnapshot() as VolatileLoginOwnerSnapshot,
  )
  const [localLogin, setLocalLogin] = React.useState(null as LoginSessionSnapshot | null)
  const [startingTarget, setStartingTarget] = React.useState('') // '__new_personal__' | accountId | ''
  const [rehydrateError, setRehydrateError] = React.useState('')
  const [authCodeInput, setAuthCodeInput] = React.useState('')
  const [submittingCode, setSubmittingCode] = React.useState(false)
  const [loginFeedback, setLoginFeedback] = React.useState('')
  const [popupNotice, setPopupNotice] = React.useState('')
  const [copiedUrl, setCopiedUrl] = React.useState(false)
  const [showNewProxyBox, setShowNewProxyBox] = React.useState(false)
  const [newAccountProxy, setNewAccountProxy] = React.useState('')

  // Enterprise authentication runs in a real terminal, independently of personal OAuth.
  const [manualLogin, setManualLogin] = React.useState(null as ManualEnterpriseLoginState | null)
  const [preparingManualTarget, setPreparingManualTarget] = React.useState('')
  const [copiedManualCmd, setCopiedManualCmd] = React.useState(false)
  const [refreshingManualAuth, setRefreshingManualAuth] = React.useState(false)
  const [manualFeedback, setManualFeedback] = React.useState('')

  const effectiveStartingTarget = startingTarget || ownerSnap.inFlightStart?.targetKey || ''
  const isStartingLocal = Boolean(effectiveStartingTarget)
  const rehydratingLoginId = !localLogin && ownerSnap.ownedLoginId ? ownerSnap.ownedLoginId : null
  const wizardDisplay = resolveWizardDisplay(localLogin, activeLogin, {
    isStartingLocal,
    startingAuthMethod: ownerSnap.inFlightStart?.authMethod,
    rehydratingLoginId,
  })
  const wizardLogin = wizardDisplay.kind === 'interactive' ? wizardDisplay.login : null

  const accountsRef: { current: AccountHealthSnapshot[] } = React.useRef(accounts)
  accountsRef.current = accounts
  const latestActiveLoginRef: { current: LoginSessionSnapshot | null } = React.useRef(activeLogin ?? null)
  latestActiveLoginRef.current = activeLogin ?? null
  const localLoginRef: { current: LoginSessionSnapshot | null } = React.useRef(localLogin)
  const prevActiveLoginRef: { current: LoginSessionSnapshot | null } = React.useRef(activeLogin ?? null)
  const prevAccountsCountRef: { current: number } = React.useRef(accounts.length)
  const codeSubmitSeqRef: { current: number } = React.useRef(0)
  const rehydratingInFlightIdRef: { current: string } = React.useRef('')
  const applyStatusRef: { current: (next: StatusSnapshot) => void } = React.useRef(applyStatus)
  applyStatusRef.current = applyStatus

  React.useEffect(() => {
    setOwnerSnap(windowLoginOwnerStore.getSnapshot())
    return windowLoginOwnerStore.subscribe(() => {
      if (!mountedRef.current) return
      setOwnerSnap(windowLoginOwnerStore.getSnapshot())
    })
  }, [])

  const commitLocalLogin = React.useCallback((next: LoginSessionSnapshot | null): void => {
    localLoginRef.current = next
    if (next?.loginId) {
      windowLoginOwnerStore.setOwnedLoginId(next.loginId)
    }
    setLocalLogin(next)
  }, [])

  const privateSyncControllerRef: { current: PrivateLoginSyncController | null } = React.useRef(null)

  const resetWizardUiAfterDone = React.useCallback((opts?: { clearOwnerId?: string | true }): void => {
    const prevId = localLoginRef.current?.loginId
    codeSubmitSeqRef.current += 1
    privateSyncControllerRef.current?.reset()
    localLoginRef.current = null
    setLocalLogin(null)
    if (opts?.clearOwnerId === true) {
      windowLoginOwnerStore.clearOwnedLoginId()
    } else if (typeof opts?.clearOwnerId === 'string') {
      windowLoginOwnerStore.clearOwnedLoginId(opts.clearOwnerId)
    } else if (prevId) {
      windowLoginOwnerStore.clearOwnedLoginId(prevId)
    }
    setSubmittingCode(false)
    setRehydrateError('')
    setAuthCodeInput('')
    setLoginFeedback('')
    setPopupNotice('')
    setShowNewProxyBox(false)
    setNewAccountProxy('')
  }, [])

  const applyTransitionResult = React.useCallback(
    (transition: LoginTransitionResult, opts?: { clearPopupNotice?: boolean }): void => {
      if (transition.ignored) return
      if (transition.handledLoginId) windowLoginOwnerStore.markHandled(transition.handledLoginId)
      if (transition.completed || transition.nextLocalLogin === null) {
        resetWizardUiAfterDone({ clearOwnerId: transition.handledLoginId || true })
        if (transition.bannerMessage) setBatchMsg(transition.bannerMessage)
        return
      }
      setRehydrateError('')
      commitLocalLogin(transition.nextLocalLogin)
      if (transition.clearCodeInput) setAuthCodeInput('')
      if (opts?.clearPopupNotice) setPopupNotice('')
      if (transition.feedbackMessage !== undefined) setLoginFeedback(transition.feedbackMessage)
    },
    [commitLocalLogin, resetWizardUiAfterDone],
  )

  const applyTransitionRef: {
    current: (transition: LoginTransitionResult, opts?: { clearPopupNotice?: boolean }) => void
  } = React.useRef(applyTransitionResult)
  applyTransitionRef.current = applyTransitionResult

  if (!privateSyncControllerRef.current) {
    privateSyncControllerRef.current = createPrivateLoginSyncController({
      fetchState: id => fetchAccountLoginState(id),
      getActiveLoginId: () => windowLoginOwnerStore.getOwnedLoginId(),
      getCancelledLoginIds: () => windowLoginOwnerStore.getCancelledLoginIds(),
      getCurrentLocalLogin: () => localLoginRef.current,
      getLatestSseActiveLogin: () => latestActiveLoginRef.current,
      getCurrentAccounts: () => accountsRef.current,
      isMounted: () => mountedRef.current,
      onStatus: status => {
        if (mountedRef.current) applyStatusRef.current(status)
      },
      onTransition: transition => {
        if (mountedRef.current) applyTransitionRef.current(transition)
      },
    })
  }

  const triggerRehydrateOwnedLogin = React.useCallback(
    async (loginId: string, opts?: { force?: boolean }): Promise<void> => {
      const cleanId = loginId.trim()
      if (!cleanId) return
      if (!opts?.force && rehydratingInFlightIdRef.current === cleanId) return
      if (windowLoginOwnerStore.isCancelled(cleanId) || windowLoginOwnerStore.getOwnedLoginId() !== cleanId) return
      rehydratingInFlightIdRef.current = cleanId
      setRehydrateError('')
      try {
        const res = await fetchAccountLoginState(cleanId)
        if (!mountedRef.current) return
        const stillOwned =
          windowLoginOwnerStore.getOwnedLoginId() === cleanId &&
          !windowLoginOwnerStore.isCancelled(cleanId)
        if (!stillOwned) return
        if (res.status) applyStatusRef.current(res.status)
        const hydrated = resolveRehydratedLoginResponse(cleanId, res, accountsRef.current, {
          activeLoginId: windowLoginOwnerStore.getOwnedLoginId(),
          cancelledLoginIds: windowLoginOwnerStore.getCancelledLoginIds(),
          requestLoginId: cleanId,
        })
        if (hydrated.ignored) return
        if (hydrated.clearOwnership) {
          if (hydrated.handledLoginId) windowLoginOwnerStore.markHandled(hydrated.handledLoginId)
          resetWizardUiAfterDone({ clearOwnerId: cleanId })
          if (hydrated.bannerMessage) setBatchMsg(hydrated.bannerMessage)
          return
        }
        if (hydrated.nextLocalLogin) {
          setRehydrateError('')
          commitLocalLogin(hydrated.nextLocalLogin)
          if (hydrated.feedbackMessage) setLoginFeedback(hydrated.feedbackMessage)
          return
        }
        if (hydrated.retryableError) {
          setRehydrateError(hydrated.retryableError)
        }
      } finally {
        if (rehydratingInFlightIdRef.current === cleanId) {
          rehydratingInFlightIdRef.current = ''
        }
      }
    },
    [commitLocalLogin, resetWizardUiAfterDone],
  )

  // Rehydrate window-owned loginId after tab/modal unmount & remount (or after a late startPersonalAccountLogin finishes).
  React.useEffect(() => {
    const ownedId = ownerSnap.ownedLoginId
    if (!ownedId) return
    if (localLoginRef.current && localLoginRef.current.loginId === ownedId) return
    if (windowLoginOwnerStore.isCancelled(ownedId)) return
    void triggerRehydrateOwnedLogin(ownedId)
  }, [ownerSnap.ownedLoginId, triggerRehydrateOwnedLogin])

  // Synchronize redacted SSE `activeLogin` updates WITHOUT ever overwriting `localLogin`'s private fields,
  // using bounded catch-up refetch when concurrent SSE ticks arrive while a private fetch is in flight.
  React.useEffect(() => {
    const prev = prevActiveLoginRef.current
    const prevCount = prevAccountsCountRef.current
    prevActiveLoginRef.current = activeLogin ?? null
    prevAccountsCountRef.current = accounts.length

    const currentLocal = localLoginRef.current

    if (currentLocal && currentLocal.loginId) {
      if (
        windowLoginOwnerStore.isCancelled(currentLocal.loginId) ||
        windowLoginOwnerStore.getOwnedLoginId() !== currentLocal.loginId ||
        windowLoginOwnerStore.isHandled(currentLocal.loginId)
      ) {
        return
      }
      if (!shouldSyncPrivateLoginOnSseChange(currentLocal, prev, activeLogin)) {
        return
      }
      void privateSyncControllerRef.current?.trigger({
        loginId: currentLocal.loginId,
        prevAccountsCount: prevCount,
        prevActiveLogin: prev,
      })
      return
    }

    // If this window owns a loginId that is still rehydrating (or failed a transient sync), do not treat
    // redacted SSE snapshots as another window; retry rehydration if a transient error occurred.
    const ownedId = windowLoginOwnerStore.getOwnedLoginId()
    if (ownedId && !windowLoginOwnerStore.isCancelled(ownedId)) {
      if (rehydrateError) {
        void triggerRehydrateOwnedLogin(ownedId)
      }
      return
    }

    // No window-owned `localLogin`: handle non-redacted legacy/complete `activeLogin` completions only.
    if (activeLogin) {
      if (activeLogin.state === 'succeeded') {
        resetWizardUiAfterDone()
        const target = accounts.find(a => a.id === activeLogin.accountId)
        setBatchMsg(formatAccountAuthOutcome(target, activeLogin.accountLabel, { isNewAccount: activeLogin.isNewAccount }))
      } else if (activeLogin.loginId && !windowLoginOwnerStore.isCancelled(activeLogin.loginId)) {
        const merged = mergePrivateLoginSnapshot(localLoginRef.current, activeLogin, {
          activeLoginId: activeLogin.loginId,
          cancelledLoginIds: windowLoginOwnerStore.getCancelledLoginIds(),
        })
        commitLocalLogin(merged)
      }
      return
    }

    if (prev && prev.state === 'succeeded') {
      const target = accounts.find(a => a.id === prev.accountId)
      setBatchMsg(formatAccountAuthOutcome(target, prev.accountLabel, { isNewAccount: prev.isNewAccount }))
    }
  }, [
    activeLogin,
    accounts,
    commitLocalLogin,
    rehydrateError,
    resetWizardUiAfterDone,
    triggerRehydrateOwnedLogin,
  ])

  const enabledAccounts = accounts.filter(a => a.enabled)
  const enabledCount = enabledAccounts.length
  const activeAccount =
    accounts.find(a => a.isEffectiveActive) ??
    (preferredAccountId ? accounts.find(a => a.id === preferredAccountId && a.enabled) : undefined) ??
    (enabledAccounts.length === 1 ? enabledAccounts[0] : undefined)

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
  }): Promise<void> => {
    if (effectiveStartingTarget || windowLoginOwnerStore.getInFlightStart() || !agyFound) return
    const authMethod = 'oauth-personal'
    const targetKey = opts.accountId || '__new_personal__'
    const prevLocalState = localLoginRef.current?.state
    const { seq: reqSeq, previousOwnedLoginId } = windowLoginOwnerStore.beginStart(authMethod, targetKey)
    codeSubmitSeqRef.current += 1
    privateSyncControllerRef.current?.reset()
    localLoginRef.current = null
    setLocalLogin(null)
    if (
      previousOwnedLoginId &&
      prevLocalState !== 'failed' &&
      prevLocalState !== 'cancelled' &&
      prevLocalState !== 'verifying'
    ) {
      void cancelAccountLogin(previousOwnedLoginId)
    }
    setSubmittingCode(false)
    setRehydrateError('')
    setStartingTarget(targetKey)
    setLoginFeedback('')
    setPopupNotice('')
    setAuthCodeInput('')
    setBatchMsg('')

    const popup = openOAuthPopupShell()

    try {
      const res = await startPersonalAccountLogin({
        accountId: opts.accountId,
        proxyUrl: opts.proxyUrl,
      })
      const finish = windowLoginOwnerStore.finishStart(reqSeq, res.login?.loginId)
      if (!finish.accepted) {
        closeOAuthPopup(popup)
        if (finish.staleLoginIdToCancel) {
          void cancelAccountLogin(finish.staleLoginIdToCancel)
        }
        return
      }
      if (!mountedRef.current) {
        closeOAuthPopup(popup)
        return
      }
      if (res.status) applyStatus(res.status)
      const outcome = resolveLoginStartOutcome(
        res,
        {
          isStaleRequest: !windowLoginOwnerStore.isCurrentStart(reqSeq),
          cancelledLoginIds: windowLoginOwnerStore.getCancelledLoginIds(),
        },
      )
      if (!outcome.accepted) {
        closeOAuthPopup(popup)
        return
      }
      if (outcome.nextLocalLogin) {
        commitLocalLogin(outcome.nextLocalLogin)
      }
      if (outcome.openAuthUrl) {
        const navigated = navigateOAuthPopup(popup, outcome.openAuthUrl)
        if (navigated) {
          setPopupNotice('已在新标签页打开 Google 授权页面，完成授权后把授权码贴回下方即可。')
        } else {
          closeOAuthPopup(popup)
          setPopupNotice('浏览器拦截了自动弹出窗口，请点击下方「打开 Google 登录页 ↗」继续。')
        }
      } else {
        closeOAuthPopup(popup)
        if (outcome.loginFeedback) setLoginFeedback(outcome.loginFeedback)
        if (outcome.batchMessage) {
          setBatchMsg(outcome.batchMessage)
        }
      }
    } catch {
      const finish = windowLoginOwnerStore.finishStart(reqSeq, null)
      closeOAuthPopup(popup)
      if (!mountedRef.current || !finish.accepted) return
      setBatchMsg('启动 Google 登录失败，请稍后重试。')
    } finally {
      if (mountedRef.current && windowLoginOwnerStore.isCurrentStart(reqSeq)) {
        setStartingTarget('')
      }
    }
  }

  const handlePrepareManualLogin = async (target?: AccountHealthSnapshot): Promise<void> => {
    if (manualBusy.current || !agyFound || enterpriseUnavailable) return
    if (manualLogin && !target) return
    // Only the host knows which unfinished staging directory belongs to a repeated add.
    manualBusy.current = true
    setPreparingManualTarget(target?.id || '__manual_new__')
    setBatchMsg('')
    setManualFeedback('')
    setCopiedManualCmd(false)
    try {
      const res = await prepareManualEnterpriseLogin({ accountId: target?.id })
      if (!mountedRef.current) return
      if (res.status) applyStatus(res.status)
      if (res.ok && res.accountId && res.manualCommand) {
        const matched = (res.status?.accounts ?? accountsRef.current).find(a => a.id === res.accountId)
        setManualLogin({ accountId: res.accountId, accountLabel: matched?.label || target?.label || res.accountId, manualCommand: res.manualCommand })
      } else {
        setBatchMsg(res.error || '无法生成终端登录命令，请重试。')
      }
    } finally {
      manualBusy.current = false
      if (mountedRef.current) setPreparingManualTarget('')
    }
  }

  const handleRefreshManualAuth = async (targetAccountId: string, fallbackLabel: string): Promise<void> => {
    if (manualBusy.current) return
    manualBusy.current = true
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
      if (isVerifiedBusinessAccount(updated)) {
        setBatchMsg(outcomeMsg)
        setManualLogin(null)
        setManualFeedback('')
      } else if (updated?.authVerification === 'local_only') {
        setManualFeedback(outcomeMsg)
      } else {
        setManualFeedback('已刷新状态，但该账号尚未通过在线校验，请确认终端登录已完成。')
      }
    } finally {
      manualBusy.current = false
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
          const updated = res.status?.accounts.find(a => a.id === accountId) ?? targetAccount
          setBatchMsg(`已将「${updated?.label ?? accountId}」设为优先账号。`)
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
    if (!localLoginRef.current && submittedLoginId) {
      localLoginRef.current = wizardLogin
      windowLoginOwnerStore.setOwnedLoginId(submittedLoginId)
    }
    const submitSeq = ++codeSubmitSeqRef.current
    setSubmittingCode(true)
    setLoginFeedback('')
    try {
      const res = await submitAccountLoginCode(submittedLoginId, code)
      if (!mountedRef.current) return
      const transition = await resolveSubmissionWithConflictSync(res, {
        requestLoginId: submittedLoginId,
        getCurrentLocalLogin: () => localLoginRef.current,
        getActiveLoginId: () => windowLoginOwnerStore.getOwnedLoginId(),
        getCancelledLoginIds: () => windowLoginOwnerStore.getCancelledLoginIds(),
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
      if (mountedRef.current && codeSubmitSeqRef.current === submitSeq) {
        setSubmittingCode(false)
      }
    }
  }

  const handleCancelLogin = async (opts?: { closeOnly?: boolean }): Promise<void> => {
    const { cancelledOwnedLoginId, startSeq } = windowLoginOwnerStore.invalidateAll({ cancelOwned: true })
    const targetLoginId = (cancelledOwnedLoginId ?? localLoginRef.current?.loginId ?? wizardLogin?.loginId ?? '').trim()
    if (targetLoginId) {
      windowLoginOwnerStore.markCancelled(targetLoginId)
    }
    setStartingTarget('')
    resetWizardUiAfterDone({ clearOwnerId: true })
    if (opts?.closeOnly || !targetLoginId) return
    const res = await cancelAccountLogin(targetLoginId)
    if (
      mountedRef.current &&
      res.status &&
      windowLoginOwnerStore.getStartSeq() === startSeq &&
      !windowLoginOwnerStore.getOwnedLoginId()
    ) {
      applyStatus(res.status)
    }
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
    } else {
      setManualFeedback('未能复制命令，请选中上方命令并手动复制。')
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
    if (wizardDisplay.kind === 'starting_local') {
      const isRehydrating = wizardDisplay.reason === 'rehydrating'
      return h(
        'div',
        {
          className: 'agy-acp-wizard',
          role: 'region',
          'aria-label': isRehydrating ? '正在恢复当前窗口登录向导' : '正在启动当前窗口登录向导',
        },
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h(
              'strong',
              { style: { fontSize: '13.5px' } },
              'Google 账号登录',
            ),
            h(
              'span',
              {
                className: rehydrateError
                  ? 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--warn'
                  : 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--info',
              },
              isRehydrating
                ? rehydrateError
                  ? '登录状态同步失败'
                  : '正在恢复当前窗口登录…'
                : '正在启动登录会话…',
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
            isRehydrating && rehydrateError && ownerSnap.ownedLoginId
              ? h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => void triggerRehydrateOwnedLogin(ownerSnap.ownedLoginId!, { force: true }),
                    className: 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm',
                  },
                  '重试同步',
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                onClick: () => void handleCancelLogin(),
                className: 'agy-acp-btn agy-acp-btn--sm',
              },
              isRehydrating ? '取消登录' : '取消启动',
            ),
          ),
        ),
        h(
          'p',
          {
            className: 'agy-acp-caption',
            style: { margin: '6px 0 0', color: rehydrateError ? theme.stateWarn : theme.textSecondary },
          },
          isRehydrating
            ? rehydrateError || '检测到本窗口仍有进行中的登录会话，正在重新拉取官方登录界面与最新状态…'
            : '正在本窗口准备 Google 授权登录，请稍候…',
        ),
      )
    }

    if (wizardDisplay.kind === 'other_window') {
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
            '另一窗口正在进行登录',
          ),
          h(
            'div',
            { className: 'agy-acp-caption', style: { marginTop: '2px', color: theme.textSecondary } },
            '另一窗口正在进行登录，请在该窗口完成或取消；当前窗口仅展示只读提示，不支持跨窗口操作或取消。',
          ),
        ),
      )
    }

    if (!wizardLogin) return null
    const isWaitingCode = wizardLogin.state === 'awaiting_code'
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

    const wizardTitle = isNew && !isDone ? '个人 Google 账号登录 · 添加新账号' : `个人 Google 账号登录 · ${wizardLogin.accountLabel}`
    const busyText = wizardLogin.state === 'starting' ? '正在准备 Google 授权页…' : '正在验证授权并识别账号，请稍候…'

    return h(
      'div',
      {
        className: 'agy-acp-wizard',
        role: 'region',
        'aria-label': 'Google 账号登录向导',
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
        ),
        h(
          'button',
          {
            type: 'button',
            disabled: !(isDone || isFailed) && !wizardLogin.loginId,
            onClick: () => void handleCancelLogin({ closeOnly: isDone || isFailed }),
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

      // Dedicated OAuth link & authorization code step (`awaiting_code`)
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
                  style: { flex: '1 1 240px', minWidth: 'min(100%, 200px)' },
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: submittingCode || !authCodeInput.trim(),
                    onClick: () => void handleSubmitCode(),
                    className: 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm',
                  },
                  submittingCode ? '正在验证…' : '提交完成登录',
                ),
              ),
              isNew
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
                      disabled: Boolean(effectiveStartingTarget),
                      onChange: (ev: { target: { value: string } }) => setNewAccountProxy(ev.target.value),
                      placeholder: '如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080',
                      className: 'agy-acp-input',
                      style: { flex: '1 1 220px', minWidth: 'min(100%, 180px)' },
                    }),
                    h(
                      'button',
                      {
                        type: 'button',
                        disabled: Boolean(effectiveStartingTarget),
                        onClick: () =>
                          void launchOAuthFlow({
                            proxyUrl: newAccountProxy.trim() || undefined,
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

      // Retry CTA on failure/cancel
      isFailed
        ? h(
            'div',
            { style: { marginTop: '8px', display: 'flex', gap: '8px', flexWrap: 'wrap' } },
            h(
              'button',
              {
                type: 'button',
                disabled: Boolean(effectiveStartingTarget),
                onClick: () =>
                  void launchOAuthFlow(
                    isNew
                      ? { proxyUrl: newAccountProxy.trim() || undefined }
                      : { accountId: wizardLogin.accountId },
                  ),
                className: 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm',
              },
              '重新打开 Google 登录页',
            ),
          )
        : null,

      isBusy && busyText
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
    { key: 'accounts', className: 'agy-acp-card' },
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
            disabled: Boolean(effectiveStartingTarget) || !agyFound,
            title: !agyFound ? '请先在顶部一键安装 agy CLI' : '直接打开 Google 登录页添加个人独立账号',
            onClick: () => void launchOAuthFlow({}),
            className: 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm',
          },
          effectiveStartingTarget === '__new_personal__' ? '正在打开 Google 登录…' : '+ 添加个人号',
        ),
        h(
          'button',
          {
            type: 'button',
            disabled: enterpriseUnavailable || !agyFound || Boolean(preparingManualTarget || manualLogin || refreshingManualAuth),
            title: !agyFound ? '请先在顶部安装 agy CLI' : '在 DSH 所在机器的终端完成企业登录',
            onClick: () => void handlePrepareManualLogin(),
            className: 'agy-acp-btn agy-acp-btn--sm',
          },
          preparingManualTarget === '__manual_new__' ? '正在生成终端命令…' : '+ 添加企业号（终端）',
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

    enterpriseUnavailable
      ? h('p', { role: 'note', className: 'agy-acp-notice agy-acp-notice--warn' }, WINDOWS_ENTERPRISE_NOTICE)
      : null,
    renderLoginWizard(),
    manualLogin && !enterpriseUnavailable
      ? h(ManualEnterpriseLoginPanel, {
          manualLogin,
          copiedCommand: copiedManualCmd,
          refreshing: refreshingManualAuth,
          feedback: manualFeedback,
          onCopyCommand: () => void handleCopyManualCommand(manualLogin.manualCommand),
          onRefreshAuth: () => void handleRefreshManualAuth(manualLogin.accountId, manualLogin.accountLabel),
          onClose: () => {
            if (manualBusy.current) return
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
      ? accounts.map(account => {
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
            canToggleEnabled: account.editable,
            canSwitch,
            switching: switchingId === account.id,
            startingLogin: effectiveStartingTarget === account.id,
            preparingManualLogin: preparingManualTarget === account.id,
            manualLoginDisabled: enterpriseUnavailable || Boolean(preparingManualTarget || refreshingManualAuth),
            autoRefreshing: Boolean(autoRefreshingIds[account.id]),
            autoQuotaError: autoQuotaErrors[account.id] || '',
            applyStatus,
            onSelect: () => void handleSelectAccount(account.id),
            onStartLogin: account.authMethod === 'oauth-business' ? undefined : () => void launchOAuthFlow({ accountId: account.id }),
            onManualLogin: isManagedBusiness ? () => void handlePrepareManualLogin(account) : undefined,
            onEdit: account.editable ? () => openEditForm(account) : undefined,
            onToggleEnabled: () => void handleToggleEnabled(account),
            onRemove: account.editable ? (purgeData: boolean) => void handleRemoveAccount(account, purgeData) : undefined,
          })
        })
      : h(
          'div',
          { className: 'agy-acp-muted', style: { padding: '12px 0' } },
          '尚未添加账号。请从上方添加个人号或企业号，或在宿主配置中指定账号。插件不会自动使用终端的登录账号。',
        ),
  )
  const usageCard = h(AccountUsagePanel, { key: 'usage', accounts, accountUsage, applyStatus })
  return h(
    React.Fragment,
    null,
    ...(accounts.length ? [usageCard, accountListCard] : [accountListCard, usageCard]),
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
