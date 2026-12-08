// @ts-expect-error runtime React is supplied by the DSH web host
import React from 'react'
import { GOOGLE_ACCOUNT_SECURITY_URL } from '../common/account-verification.ts'
import { LOW_QUOTA_THRESHOLD, type AccountHealthSnapshot, type GeoFenceMode, type QuotaBucketState, type StatusSnapshot } from '../common/types.ts'
import {
  activeCooldowns,
  bucketDisplay,
  formatAccountAuthOutcome,
  formatAuthMethodBadge,
  formatAuthVerificationBadge,
  formatEgressBadge,
  formatEgressProbeSource,
  formatEnterpriseMetaParts,
  isBusinessAccount,
  lowQuotaWarnings,
  nextAccountExpiry,
  requestAccountAction,
  summarizeAccountLastError,
  type AccountActionKind,
} from './account-display.ts'
import { refreshAccountAuth } from './panel-actions.ts'
import { accountAttention } from './runtime-display.ts'
import { theme } from './theme.ts'
import { ProgressBar } from './ui-primitives.ts'

const h = React.createElement

function localTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

function quotaColor(bucket: QuotaBucketState | undefined, now: number): string {
  if (!bucket || (bucket.resetAt != null && bucket.resetAt <= now)) return theme.stateIdle
  const f = bucket.remainingFraction
  if (!Number.isFinite(f) || f < 0) return theme.stateIdle
  if (f <= 0) return theme.stateError
  if (f <= LOW_QUOTA_THRESHOLD) return theme.stateWarn
  return theme.stateSuccess
}

function quotaWindow(title: string, bucket: QuotaBucketState | undefined, now: number): unknown {
  const expired = bucket?.resetAt != null && bucket.resetAt <= now
  const hasValidPct =
    bucket != null &&
    !expired &&
    Number.isFinite(bucket.remainingFraction) &&
    bucket.remainingFraction >= 0 &&
    bucket.remainingFraction <= 1
  const pct = hasValidPct ? bucket.remainingFraction * 100 : 0
  const color = quotaColor(bucket, now)

  return h(
    'div',
    { style: { minWidth: 0 } },
    h(
      'div',
      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '6px' } },
      h('dt', { className: 'agy-acp-caption' }, title),
      h(
        'dd',
        {
          style: {
            margin: 0,
            fontSize: '12px',
            fontWeight: 600,
            fontVariantNumeric: 'tabular-nums',
            color: hasValidPct && bucket.remainingFraction <= LOW_QUOTA_THRESHOLD ? color : theme.textPrimary,
          },
        },
        bucketDisplay(bucket, now),
      ),
    ),
    hasValidPct
      ? h(ProgressBar, {
          valuePct: pct,
          ariaLabel: `${title}剩余配额`,
          color,
          height: 4,
          style: { marginTop: '4px' },
        })
      : null,
    bucket?.resetAt != null && bucket.resetAt > now
      ? h('dd', { className: 'agy-acp-caption', style: { margin: '3px 0 0' } }, `重置于 ${localTime(bucket.resetAt)}`)
      : null,
  )
}

export const AccountCard = React.memo(function AccountCard({
  account,
  applyStatus,
  geoFenceMode = 'block',
  agyFound = true,
  canToggleEnabled = false,
  canSwitch = false,
  switching = false,
  startingLogin = false,
  preparingManualLogin = false,
  manualLoginDisabled = false,
  autoRefreshing = false,
  autoQuotaError = '',
  onSelect,
  onStartLogin,
  onManualLogin,
  onRefreshAuth,
  onEdit,
  onToggleEnabled,
  onRemove,
}: {
  account: AccountHealthSnapshot
  geoFenceMode?: GeoFenceMode
  agyFound?: boolean
  canToggleEnabled?: boolean
  canSwitch?: boolean
  switching?: boolean
  startingLogin?: boolean
  preparingManualLogin?: boolean
  manualLoginDisabled?: boolean
  autoRefreshing?: boolean
  autoQuotaError?: string
  applyStatus: (value: StatusSnapshot) => void
  onSelect?: () => void
  onStartLogin?: () => void
  onManualLogin?: () => void
  onRefreshAuth?: () => Promise<void> | void
  onEdit?: () => void
  onToggleEnabled?: () => void
  onRemove?: (purgeData: boolean) => void
}): unknown {
  const [pending, setPending] = React.useState(null as (AccountActionKind | 'refresh-auth') | null)
  const [feedback, setFeedback] = React.useState('')
  const [confirmDelete, setConfirmDelete] = React.useState(false)
  const [purgeOnDelete, setPurgeOnDelete] = React.useState(true)
  const locked = React.useRef(false)
  const [, redraw] = React.useReducer((n: number) => n + 1, 0)
  const now = Date.now()
  const deadline = nextAccountExpiry(account, now)

  // Only re-arm when the next actual expiry timestamp changes (never depend on ephemeral `now`).
  React.useEffect(() => {
    if (deadline == null) return
    const timer = setTimeout(redraw, Math.min(2_147_483_647, Math.max(1, deadline - Date.now())))
    return () => clearTimeout(timer)
  }, [deadline])

  const cooldowns = activeCooldowns(account.families, now)
  const { quota, egress } = account
  const lowWarnings = lowQuotaWarnings(quota, now)
  const flag = accountAttention(account, now, geoFenceMode)
  const lastErrorSummary = summarizeAccountLastError(account)
  const isBusiness = isBusinessAccount(account)
  const isManagedBusiness = isBusiness && account.source === 'managed'
  const authMethodBadge = formatAuthMethodBadge(account)
  const verificationBadge = formatAuthVerificationBadge(account)
  const enterpriseMetaParts = formatEnterpriseMetaParts(account)
  const egressBadge = formatEgressBadge(egress, geoFenceMode)
  const egressColor =
    egressBadge.tone === 'success'
      ? theme.stateSuccess
      : egressBadge.tone === 'error'
        ? theme.stateError
        : egressBadge.tone === 'warn'
          ? theme.stateWarn
          : theme.stateIdle
  const unavailable =
    account.quotaRefreshUnavailable ||
    (isBusiness ? '企业号不适用个人配额轮询，配额由对应 Google Cloud 项目管理。' : undefined) ||
    (!account.enabled ? '账号已停用。' : undefined)
  const isRefreshingQuota = pending === 'refresh' || autoRefreshing

  const handleRefreshAuth = async (): Promise<void> => {
    if (locked.current) return
    locked.current = true
    setPending('refresh-auth')
    setFeedback('')
    try {
      if (onRefreshAuth) {
        await onRefreshAuth()
      } else {
        const res = await refreshAccountAuth(account.id, 'current')
        if (res.status) applyStatus(res.status)
        if (res.ok) {
          const updated = res.status?.accounts.find(a => a.id === account.id)
          setFeedback(formatAccountAuthOutcome(updated, account.label, { authMethod: account.authMethod, isRefresh: true }))
        } else {
          setFeedback(res.error || '刷新认证状态失败，请稍后重试。')
        }
      }
    } catch {
      setFeedback('刷新认证状态失败，请稍后重试。')
    } finally {
      locked.current = false
      setPending(null)
    }
  }

  const act = async (action: AccountActionKind): Promise<void> => {
    if (locked.current || (action === 'refresh' && unavailable) || (action === 'egress' && !account.enabled)) return
    locked.current = true
    setPending(action)
    setFeedback('')
    try {
      const nextStatus = await requestAccountAction(action, account.id)
      applyStatus(nextStatus)
      if (action === 'refresh') {
        setFeedback('配额已刷新。')
      } else if (action === 'egress') {
        const updatedEgress = nextStatus.accounts.find(a => a.id === account.id)?.egress
        setFeedback(
          updatedEgress?.status === 'supported'
            ? `出口检测通过（${updatedEgress.country ?? 'Google 可用'}）。`
            : updatedEgress?.status === 'unsupported'
              ? formatEgressBadge(updatedEgress, nextStatus.config?.geoFenceMode).label
              : '出口检测已完成。',
        )
      } else if (account.verificationRequired) {
        setFeedback('已解除暂停，账号将重新参与自动轮换。')
      } else if (account.tosBlocked) {
        setFeedback('已解除隔离与本地冷却。')
      } else {
        setFeedback('已清除本地冷却，上游配额不变。')
      }
    } catch (error) {
      if (error && typeof error === 'object' && 'status' in error) {
        const nextStatus = (error as { status?: StatusSnapshot }).status
        if (nextStatus && Number.isFinite(nextStatus.updatedAt) && Array.isArray(nextStatus.accounts)) {
          applyStatus(nextStatus)
        }
      }
      // requestAccountAction emits only locally authored messages.
      const failure = error instanceof Error ? error.message : '操作未完成，请重试。'
      setFeedback(action === 'refresh' && quota ? `${failure} 当前显示上次成功查询的结果。` : failure)
    } finally {
      locked.current = false
      setPending(null)
    }
  }

  const statusPillClass = !account.enabled
    ? 'agy-acp-pill agy-acp-pill--sm'
    : flag
      ? account.tosBlocked || account.egress?.status === 'unsupported'
        ? 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--error'
        : 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--warn'
      : 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--success'

  const sourceLabel =
    account.source === 'managed'
      ? '控制台托管'
      : account.source === 'host'
        ? '配置文件'
        : null

  const panelLabel = account.label
  const isActive = Boolean(account.enabled && (account.isPreferred || account.isEffectiveActive))
  const labelLower = account.label.toLowerCase()
  const idLower = account.id.toLowerCase()
  const emailSub =
    account.email && account.email.toLowerCase() !== labelLower ? account.email : null
  const idSub =
    !emailSub && account.id !== account.label && !labelLower.startsWith(`${idLower}@`) ? account.id : null
  const titleSub = emailSub ?? idSub

  return h(
    'article',
    { className: isActive ? 'agy-acp-account-card agy-acp-account-card--active' : 'agy-acp-account-card' },
    // Header row: label + status pill + quick actions
    h(
      'div',
      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' } },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px', minWidth: 0 } },
        h(
          'h4',
          { style: { margin: 0, fontSize: '14px', fontWeight: 600 } },
          panelLabel,
          titleSub
            ? h('small', { className: 'agy-acp-muted', style: { fontWeight: 400 } }, ` · ${titleSub}`)
            : null,
        ),
        isActive
          ? h('span', { className: 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--info' }, '当前使用')
          : null,
        authMethodBadge
          ? h(
              'span',
              {
                className:
                  authMethodBadge.tone === 'info'
                    ? 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--info'
                    : 'agy-acp-pill agy-acp-pill--sm',
              },
              authMethodBadge.label,
            )
          : null,
        h(
          'span',
          { className: statusPillClass },
          flag ? `已启用 · ${flag}` : account.enabled ? '已启用' : '已停用',
        ),
        sourceLabel
          ? h('span', { className: 'agy-acp-pill agy-acp-pill--sm' }, sourceLabel)
          : null,
        account.authStatus === 'logged_in'
          ? h('span', { className: 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--success' }, '已登录')
          : account.authStatus === 'not_logged_in'
            ? h('span', { className: 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--warn' }, '待登录')
            : null,
        verificationBadge
          ? h(
              'span',
              {
                className:
                  verificationBadge.tone === 'success'
                    ? 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--success'
                    : 'agy-acp-pill agy-acp-pill--sm agy-acp-pill--warn',
                title: verificationBadge.title,
              },
              verificationBadge.label,
            )
          : null,
      ),
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px' } },
        canSwitch && onSelect
          ? h(
              'button',
              {
                type: 'button',
                disabled: !!pending || switching,
                className: 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm',
                onClick: onSelect,
                'aria-label': `切换到账号 ${panelLabel}`,
              },
              switching ? '切换中…' : '使用此账号',
            )
          : null,
        !isBusiness && account.canInteractiveLogin && onStartLogin
          ? h(
              'button',
              {
                type: 'button',
                disabled: !account.enabled || !!pending || startingLogin || !agyFound,
                title: !account.enabled ? '请先启用账号' : !agyFound ? '请先在顶部安装 agy CLI' : undefined,
                className:
                  account.authStatus === 'not_logged_in'
                    ? 'agy-acp-btn agy-acp-btn--primary agy-acp-btn--sm'
                    : 'agy-acp-btn agy-acp-btn--sm',
                onClick: onStartLogin,
                'aria-label': `引导登录 ${panelLabel}`,
              },
              startingLogin
                ? '正在生成链接…'
                : account.authStatus === 'logged_in'
                  ? '重新登录'
                  : '登录账号',
            )
          : null,
        isManagedBusiness
          ? h(
              'button',
              {
                type: 'button',
                disabled: !account.enabled || !!pending || !agyFound,
                title: !account.enabled ? '请先启用账号' : !agyFound ? '请先在顶部安装 agy CLI' : '核验当前账号的凭据；若刚在终端完成登录，请使用命令面板中的「刷新接管」',
                className: 'agy-acp-btn agy-acp-btn--sm',
                onClick: () => void handleRefreshAuth(),
                'aria-label': `刷新 ${panelLabel} 的认证状态`,
              },
              pending === 'refresh-auth' ? '核验中…' : '刷新认证状态',
            )
          : null,
        isManagedBusiness && onManualLogin
          ? h(
              'button',
              {
                type: 'button',
                disabled: !account.enabled || !!pending || manualLoginDisabled || preparingManualLogin || !agyFound,
                title: !account.enabled ? '请先启用账号' : !agyFound ? '请先在顶部安装 agy CLI' : '在运行 DSH 的机器上使用隔离目录登录',
                className: 'agy-acp-btn agy-acp-btn--sm',
                onClick: onManualLogin,
                'aria-label': `终端登录 ${panelLabel}`,
              },
              preparingManualLogin ? '准备中…' : account.authStatus === 'logged_in' ? '在终端重新登录' : '在终端登录',
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            disabled: !!pending || !account.enabled,
            className: 'agy-acp-btn agy-acp-btn--sm',
            onClick: () => void act('egress'),
            'aria-label': `检测 ${panelLabel} 的网络出口`,
          },
          pending === 'egress' ? '检测中…' : '检测出口',
        ),
        h(
          'button',
          {
            type: 'button',
            disabled: !!pending || autoRefreshing || !!unavailable,
            className: 'agy-acp-btn agy-acp-btn--sm',
            title: unavailable || undefined,
            onClick: () => void act('refresh'),
            'aria-label': `刷新 ${panelLabel} 的配额`,
          },
          isRefreshingQuota ? '刷新中…' : '刷新配额',
        ),
        onEdit
          ? h(
              'button',
              {
                type: 'button',
                disabled: !!pending,
                className: 'agy-acp-btn agy-acp-btn--sm',
                onClick: onEdit,
              },
              '编辑',
            )
          : null,
        canToggleEnabled && onToggleEnabled
          ? h(
              'button',
              {
                type: 'button',
                disabled: !!pending,
                className: 'agy-acp-btn agy-acp-btn--sm',
                onClick: onToggleEnabled,
              },
              account.enabled ? '停用' : '启用',
            )
          : null,
        onRemove
          ? h(
              'button',
              {
                type: 'button',
                disabled: !!pending,
                className: 'agy-acp-btn agy-acp-btn--sm agy-acp-btn--danger',
                onClick: () => setConfirmDelete((v: boolean) => !v),
              },
              '删除',
            )
          : null,
        cooldowns.length > 0 || account.tosBlocked || account.verificationRequired
          ? h(
              'button',
              {
                type: 'button',
                disabled: !!pending,
                className:
                  account.tosBlocked || cooldowns.length > 0
                    ? 'agy-acp-btn agy-acp-btn--sm agy-acp-btn--danger'
                    : 'agy-acp-btn agy-acp-btn--sm',
                onClick: () => void act('clear'),
                'aria-label': account.verificationRequired
                  ? `解除 ${panelLabel} 的暂停状态`
                  : `清除 ${panelLabel} 的本地冷却`,
              },
              pending === 'clear'
                ? '处理中…'
                : account.tosBlocked
                  ? '解除隔离与冷却'
                  : account.verificationRequired
                    ? cooldowns.length > 0
                      ? '解除暂停与冷却'
                      : '解除暂停'
                    : '清除本地冷却',
            )
          : null,
      ),
    ),

    // Inline delete confirmation bar
    confirmDelete && onRemove
      ? h(
          'div',
          {
            className: 'agy-acp-notice agy-acp-notice--error',
            style: { marginTop: '8px', marginBottom: 0, padding: '8px 10px' },
          },
          h(
            'div',
            { style: { display: 'grid', gap: '4px' } },
            h('strong', { style: { fontSize: '12.5px' } }, `确认删除账号「${panelLabel}」？`),
            h(
              'label',
              { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: purgeOnDelete,
                onChange: (ev: { target: { checked: boolean } }) => setPurgeOnDelete(ev.target.checked),
              }),
              h('span', { className: 'agy-acp-caption' }, '同时清理该账号的本地登录凭证目录'),
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
            h(
              'button',
              {
                type: 'button',
                className: 'agy-acp-btn agy-acp-btn--sm agy-acp-btn--danger',
                onClick: () => {
                  setConfirmDelete(false)
                  onRemove(purgeOnDelete)
                },
              },
              '确认删除',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'agy-acp-btn agy-acp-btn--sm',
                onClick: () => setConfirmDelete(false),
              },
              '取消',
            ),
          ),
        )
      : null,

    // Meta line
    h(
      'div',
      {
        className: 'agy-acp-caption',
        style: { marginTop: '5px' },
        title: '最近分配指最近一次租约分配（包括模型探测），不是最近一轮对话。',
      },
      [
        `活跃租约 ${account.activeLeases}`,
        `最近分配：${account.lastUsedAt != null ? localTime(account.lastUsedAt) : '暂无记录'}`,
        account.hasSandboxHome && '独立 HOME',
        account.proxyDisplay && `代理 ${account.proxyDisplay}`,
        account.lastError && '最近请求出现错误',
      ].filter(Boolean).join(' · '),
    ),

    enterpriseMetaParts.length > 0
      ? h(
          'div',
          {
            className: 'agy-acp-caption',
            style: { marginTop: '4px', color: theme.textSecondary },
          },
          enterpriseMetaParts.join(' · '),
        )
      : null,

    h('hr', { className: 'agy-acp-divider', style: { margin: '10px 0' } }),

    // Network egress compliance row
    h(
      'div',
      { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '4px 10px' } },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' } },
        h('span', { className: 'agy-acp-muted', style: { fontWeight: 500 } }, '网络出口合规'),
        h(
          'span',
          {
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              fontSize: '12px',
              fontWeight: 500,
              color: egressBadge.tone === 'idle' ? theme.textSecondary : egressColor,
            },
          },
          h('span', { className: 'agy-acp-dot', style: { backgroundColor: egressColor } }),
          egressBadge.label,
        ),
      ),
      egress
        ? h(
            'span',
            { className: 'agy-acp-caption' },
            [
              egress.ipMasked ? `IP ${egress.ipMasked}` : formatEgressProbeSource(egress.probeSource),
              `检测于 ${localTime(egress.checkedAt)}`,
            ].filter(Boolean).join(' · '),
          )
        : h('span', { className: 'agy-acp-caption' }, geoFenceMode === 'off' ? '可点击「检测出口」手动检查，不影响请求' : '首次请求前自动预检，也可点击「检测出口」手动检查'),
    ),
    geoFenceMode !== 'off' && egress?.reason && egress.status !== 'supported'
      ? h(
          'div',
          {
            className: 'agy-acp-caption',
            style: {
              color: egressBadge.tone === 'error' ? theme.stateError : theme.stateWarn,
              marginTop: '4px',
            },
          },
          egress.reason,
        )
      : null,

    // Local routing cooldown, TOS & account verification alerts
    account.tosBlocked
      ? h(
          'div',
          {
            role: 'alert',
            className: 'agy-acp-notice agy-acp-notice--error',
            style: { marginTop: '10px', marginBottom: 0, padding: '8px 10px', fontSize: '12px' },
          },
          '风控/TOS 隔离中：已停止调度与自动切号，以防连坐封禁；核查后可点击「解除隔离与冷却」。',
        )
      : account.verificationRequired
        ? h(
            'div',
            {
              role: 'alert',
              className: 'agy-acp-notice agy-acp-notice--warn',
              style: {
                marginTop: '10px',
                marginBottom: 0,
                padding: '9px 11px',
                fontSize: '12px',
                display: 'grid',
                gap: '6px',
              },
            },
            h(
              'strong',
              { style: { fontSize: '12.5px' } },
              account.verificationKind === 'license_required'
                ? '账号无有效使用许可（#3501 · 已暂停自动轮换，不影响其他正常账号）'
                : '需要验证 Google 账号（已暂停自动轮换，不影响其他正常账号）',
            ),
            h(
              'div',
              null,
              account.verificationKind === 'license_required'
                ? 'Google 返回此账号暂无有效的 Antigravity 使用许可或资格。请核查账号许可后，点击「刷新配额」「重新登录」或「解除暂停」恢复。'
                : 'Google 要求先完成账号身份/安全验证才能继续使用。请在浏览器登录该 Google 账号完成验证后，回来点击「刷新配额」或「重新登录」自动恢复。',
            ),
            h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' } },
              h(
                'a',
                {
                  href: GOOGLE_ACCOUNT_SECURITY_URL,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  className: 'agy-acp-btn agy-acp-btn--sm',
                  style: { textDecoration: 'none' },
                },
                '前往 Google 账号安全页验证',
              ),
            ),
          )
        : lastErrorSummary
          ? h(
              'div',
              {
                role: 'status',
                className: 'agy-acp-notice agy-acp-notice--warn',
                style: { marginTop: '10px', marginBottom: 0, padding: '7px 10px', fontSize: '12px' },
              },
              lastErrorSummary,
            )
          : null,
    cooldowns.length > 0
      ? h(
          'div',
          { style: { marginTop: '8px' } },
          h('div', { className: 'agy-acp-muted', style: { fontWeight: 500 } }, '本地路由冷却'),
          h(
            'ul',
            { className: 'agy-acp-caption', style: { paddingInlineStart: '18px', margin: '4px 0 0' } },
            ...cooldowns.map(({ family, until }) => h('li', { key: family }, `${family} · 冷却至 ${localTime(until)}`)),
          ),
        )
      : !account.tosBlocked && !account.verificationRequired
        ? h(
            'div',
            { className: 'agy-acp-caption', style: { marginTop: '6px' } },
            '本地路由冷却：无进行中的冷却',
          )
        : null,

    // Upstream quota section
    h(
      'div',
      { style: { marginTop: '10px' } },
      h(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap', gap: '4px 10px' } },
        h('span', { className: 'agy-acp-muted', style: { fontWeight: 500 } }, '上游剩余配额'),
        quota
          ? h(
              'span',
              { className: 'agy-acp-caption' },
              `上次成功更新：${localTime(quota.sampledAt)} · 来源：${quota.source === 'direct' ? '上游接口' : quota.source === 'cli' ? 'agy CLI /usage' : '未上报'}`,
            )
          : null,
      ),
      unavailable ? h('div', { className: 'agy-acp-caption', style: { marginTop: '4px' } }, unavailable) : null,
      lowWarnings.length > 0
        ? h(
            'div',
            {
              role: 'alert',
              style: {
                fontSize: '12px',
                fontWeight: 500,
                color: lowWarnings.some(w => w.exhausted) ? theme.stateError : theme.stateWarn,
                marginTop: '6px',
              },
            },
            `低配额预警：${lowWarnings.map(w => `${w.group} · ${w.windowLabel}${w.exhausted ? '已耗尽' : `仅剩 ${bucketDisplay({ remainingFraction: w.remainingFraction }, now)}`}`).join('；')}`,
          )
        : null,
      quota?.groups.length
        ? h(
            'div',
            { className: 'agy-acp-quota-grid' },
            ...quota.groups.map(group =>
              h(
                'div',
                { key: group.name, className: 'agy-acp-quota-card' },
                h('div', { style: { fontWeight: 600, fontSize: '12.5px', marginBottom: '6px' } }, group.name),
                h(
                  'dl',
                  { style: { display: 'grid', gridTemplateColumns: '1fr', gap: '7px', margin: 0 } },
                  quotaWindow('5 小时', group.fiveHour, now),
                  quotaWindow('7 天', group.sevenDay, now),
                ),
              ),
            ),
          )
        : isBusiness && !quota
          ? null
          : h(
              'div',
              { className: 'agy-acp-caption', style: { marginTop: '4px' } },
              quota
                ? '本次查询没有返回配额窗口。'
                : isRefreshingQuota
                  ? '正在自动获取配额…'
                  : '暂无配额样本。' + (unavailable ? '' : '点击「刷新配额」查询此账号的余量。'),
            ),
    ),

    feedback || (!quota && !account.verificationRequired && autoQuotaError)
      ? h(
          'div',
          { role: 'status', 'aria-live': 'polite', className: 'agy-acp-caption', style: { marginTop: '8px' } },
          feedback || autoQuotaError,
        )
      : null,
  )
})
