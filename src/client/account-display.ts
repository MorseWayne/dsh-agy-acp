import {
  formatAccountVerificationQuotaError,
} from '../common/account-verification.ts'
import {
  LOW_QUOTA_THRESHOLD,
  type AccountAuthMethod,
  type AccountEgressSnapshot,
  type AccountHealthSnapshot,
  type AccountQuotaSample,
  type GeoFenceMode,
  type QuotaBucketState,
  type StatusSnapshot,
} from '../common/types.ts'

export function sessionAccountLabel(accountId: string, accounts: Pick<AccountHealthSnapshot, 'id' | 'label'>[]): string {
  const label = accounts.find(account => account.id === accountId)?.label
  return label && label !== accountId ? `${label} (${accountId})` : accountId || '归属未知'
}

export function activeCooldowns(families: AccountHealthSnapshot['families'], now: number) {
  return Object.entries(families).flatMap(([family, state]) => {
    const until = state?.cooldownUntil
    return until != null && Number.isFinite(until) && until > now ? [{ family, until }] : []
  })
}

export function bucketDisplay(bucket: QuotaBucketState | undefined, now: number): string {
  if (!bucket) return '未获取'
  if (bucket.resetAt != null && bucket.resetAt <= now) return '已过期，待刷新'
  const fraction = bucket.remainingFraction
  if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) return '未获取'
  if (fraction > 0 && fraction < 0.001) return '<0.1%'
  if (fraction < 1 && fraction > 0.999) return '>99.9%'
  return `${Number((fraction * 100).toFixed(1))}%`
}

/** Only local rendering wakes at expiry; timers never request upstream data. */
export function nextAccountExpiry(account: AccountHealthSnapshot, now: number): number | undefined {
  const deadlines = activeCooldowns(account.families, now).map(item => item.until)
  for (const group of account.quota?.groups ?? []) {
    for (const bucket of [group.fiveHour, group.sevenDay]) {
      if (bucket?.resetAt != null && Number.isFinite(bucket.resetAt) && bucket.resetAt > now) deadlines.push(bucket.resetAt)
    }
  }
  return deadlines.length ? Math.min(...deadlines) : undefined
}

const refreshFailureByStatus: Record<number, string> = {
  403: formatAccountVerificationQuotaError('verify_account'),
  404: '账号不存在，请检查账号配置。',
  409: '该账号的查询环境不可用，请检查启用状态与凭据隔离设置。',
  451: '当前网络出口位于受限地区，已在本地拦截配额查询以防触发风控。',
  502: 'agy CLI 未能读取配额，请检查该账号的登录状态和 CLI 版本。',
  503: '无法启动只读配额查询，请检查 agy CLI 和账号环境。',
}

const egressFailureByStatus: Record<number, string> = {
  404: '账号不存在，请检查账号配置。',
  409: 'ACP 插件当前未启用，无法执行出口检测。',
}

export type AccountActionKind = 'refresh' | 'clear' | 'egress'

export interface EgressBadgeDisplay {
  label: string
  tone: 'success' | 'error' | 'warn' | 'idle'
}

export interface LowQuotaWarningItem {
  group: string
  windowLabel: '5 小时' | '7 天'
  remainingFraction: number
  exhausted: boolean
}

export function lowQuotaWarnings(
  quota: AccountQuotaSample | undefined,
  now: number,
  threshold = LOW_QUOTA_THRESHOLD,
): LowQuotaWarningItem[] {
  const out: LowQuotaWarningItem[] = []
  for (const group of quota?.groups ?? []) {
    for (const [windowLabel, bucket] of [['5 小时', group.fiveHour], ['7 天', group.sevenDay]] as const) {
      if (!bucket) continue
      if (bucket.resetAt != null && bucket.resetAt <= now) continue
      if (!Number.isFinite(bucket.remainingFraction) || bucket.remainingFraction < 0 || bucket.remainingFraction > threshold) {
        continue
      }
      out.push({
        group: group.name,
        windowLabel,
        remainingFraction: bucket.remainingFraction,
        exhausted: bucket.remainingFraction <= 0,
      })
    }
  }
  return out
}

export function formatEgressProbeSource(probeSource: string | null | undefined): string | null {
  if (probeSource === 'google-aistudio') return 'Google 匿名预检'
  if (probeSource === 'google-cloudcode') return 'Google API 连通检查'
  if (probeSource === 'runtime-400') return '运行时 400 熔断'
  return null
}

export function formatEgressBadge(egress: AccountEgressSnapshot | undefined, mode: GeoFenceMode = 'block'): EgressBadgeDisplay {
  if (mode === 'off') {
    const result = !egress ? '' : ` · 上次检测：${{ supported: '通过', unsupported: '受限', unknown: '未确认', error: '失败' }[egress.status]}${egress.country ? `（${egress.country}）` : ''}`
    return { label: `本地检查已关闭${result}`, tone: 'idle' }
  }
  if (!egress) {
    return { label: '出口：待检测', tone: 'idle' }
  }
  const modeLabel = egress.proxyMode === 'proxy' ? '代理' : '直连'
  if (egress.status === 'supported') {
    return {
      label: `出口：${egress.country ?? 'Google 可用'}（${modeLabel}）· 合规`,
      tone: 'success',
    }
  }
  if (egress.status === 'unsupported') {
    const region = egress.country ?? (egress.probeSource === 'runtime-400' ? '上游 400' : 'Google 受限区')
    return {
      label: `出口：${region}（${modeLabel}）· 不支持 Gemini（${mode === 'warn' ? '仅告警' : '策略拦截'}）`,
      tone: 'error',
    }
  }
  return {
    label: egress.status === 'unknown' ? `出口：地域待确认（${modeLabel}）` : `出口：探测异常（${modeLabel}）`,
    tone: 'warn',
  }
}

export function isBusinessAccount(account: Pick<AccountHealthSnapshot, 'authMethod'>): boolean {
  return account.authMethod === 'oauth-business'
}

export interface AccountBadgeDisplay {
  label: string
  tone: 'info' | 'neutral' | 'success' | 'warn'
  title?: string
}

export function formatAuthMethodBadge(
  account: Pick<AccountHealthSnapshot, 'authMethod'>,
): AccountBadgeDisplay | null {
  if (account.authMethod === 'oauth-business') {
    return { label: '企业号 · GCP', tone: 'info' }
  }
  if (account.authMethod === 'oauth-personal') {
    return { label: '个人号', tone: 'neutral' }
  }
  return null
}

export function formatAuthVerificationBadge(
  account: Pick<AccountHealthSnapshot, 'authMethod' | 'authVerification'>,
): AccountBadgeDisplay | null {
  if (account.authMethod !== 'oauth-business') return null
  if (account.authVerification === 'verified') {
    return {
      label: '已在线验证',
      tone: 'success',
      title: '已完成 Google 在线身份核验并同步可用模型列表',
    }
  }
  if (account.authVerification === 'local_only') {
    return {
      label: '已保存 · 待在线验证',
      tone: 'warn',
      title: '本地凭据已保存，但在线验证待完成；可点击「刷新状态」重试',
    }
  }
  return null
}

export function formatEnterpriseMetaParts(
  account: Pick<AccountHealthSnapshot, 'gcpProjectId' | 'gcpLocation' | 'tierDisplayName' | 'userTier'>,
): string[] {
  const parts: string[] = []
  if (account.gcpProjectId?.trim()) parts.push(`项目 ${account.gcpProjectId.trim()}`)
  if (account.gcpLocation?.trim()) parts.push(`区域 ${account.gcpLocation.trim()}`)
  const plan = account.tierDisplayName?.trim() || account.userTier?.trim()
  if (plan) parts.push(`计划 ${plan}`)
  return parts
}

export function formatAccountAuthOutcome(
  account: AccountHealthSnapshot | undefined,
  fallbackLabel: string,
  opts?: { isNewAccount?: boolean; authMethod?: AccountAuthMethod; isRefresh?: boolean },
): string {
  const label = account?.label || fallbackLabel
  const isBiz = (opts?.authMethod ?? account?.authMethod) === 'oauth-business'
  if (isBiz) {
    if (account?.authVerification === 'verified' && account.authStatus === 'logged_in') {
      if (opts?.isRefresh) {
        return `企业号「${label}」已在线验证并刷新模型列表。`
      }
      return opts?.isNewAccount
        ? `企业号「${label}」已在线验证并刷新模型列表，已设为当前使用账号。`
        : `企业号「${label}」已在线验证并刷新模型列表。`
    }
    if (account?.authVerification === 'local_only') {
      return `企业号「${label}」凭据已保存，在线验证待完成，可在卡片点击「刷新认证状态」重试。`
    }
    if (opts?.isRefresh) {
      return `企业号「${label}」尚未通过在线验证，请在终端完成登录后再刷新认证状态。`
    }
    return opts?.isNewAccount
      ? `企业号「${label}」已完成登录并设为当前使用账号。`
      : `企业号「${label}」已完成登录。`
  }
  if (opts?.isRefresh) {
    return `账号「${label}」认证状态已刷新。`
  }
  return opts?.isNewAccount
    ? `已成功登录账号「${label}」并设为当前使用账号。`
    : `账号「${label}」已完成 Google 登录！`
}

/**
 * Maps an account's last error into a safe, locally authored Chinese summary.
 * Never echoes arbitrary upstream error strings into the DOM.
 */
export function summarizeAccountLastError(
  account: Pick<AccountHealthSnapshot, 'enabled' | 'tosBlocked' | 'verificationRequired' | 'lastError'>,
): string | null {
  if (!account.enabled || account.tosBlocked || account.verificationRequired || !account.lastError) {
    return null
  }
  const msg = account.lastError
  if (/\b(?:unauthenticated|not\s+logged\s+in|login\s+required|invalid_grant|401|authentication\s+(?:required|failed|expired))\b/i.test(msg)) {
    return '最近请求失败：账号登录状态已失效或未授权，请点击「重新登录」。'
  }
  if (/\b(?:429|resource_exhausted|quota|rate\s*limit|too\s+many\s+requests|overloaded)\b/i.test(msg)) {
    return '最近请求失败：上游配额不足或触发限流，请稍后重试或等待冷却结束。'
  }
  if (/\b(?:timeout|timed\s*out)\b|超时/i.test(msg)) {
    return '最近请求失败：上游响应超时，请检查网络连接或代理状态。'
  }
  if (/\b(?:econnrefused|enotfound|etimedout|econnreset|socket|proxy|407|fetch\s+failed)\b/i.test(msg)) {
    return '最近请求失败：网络或代理连接异常，请检查代理配置或点击「检测出口」。'
  }
  return '最近请求失败：请点击「刷新配额」或检查账号登录与网络状态。'
}

export const AUTO_QUOTA_TTL_MS = 3 * 60_000
export const AUTO_QUOTA_RETRY_COOLDOWN_MS = 60_000

/** Whether opening the Accounts panel should lazily fetch/refresh this account's quota sample. */
export function shouldAutoFetchQuota(
  account: AccountHealthSnapshot,
  now: number,
  agyFound = true,
  ttlMs = AUTO_QUOTA_TTL_MS,
): boolean {
  if (!agyFound || !account.enabled || account.quotaRefreshUnavailable || isBusinessAccount(account)) return false
  if (
    account.authStatus === 'not_logged_in' ||
    account.tosBlocked ||
    account.verificationRequired ||
    account.egress?.status === 'unsupported'
  ) {
    return false
  }
  const quota = account.quota
  if (!quota) return true
  if (now - quota.sampledAt >= ttlMs) return true
  return quota.groups.some(
    g =>
      (g.fiveHour?.resetAt != null && g.fiveHour.resetAt <= now) ||
      (g.sevenDay?.resetAt != null && g.sevenDay.resetAt <= now),
  )
}

export async function requestAccountAction(
  action: AccountActionKind,
  accountId: string,
  request = fetch,
  opts?: { maxAgeMs?: number },
): Promise<StatusSnapshot> {
  let failure =
    action === 'refresh'
      ? '配额刷新失败，请稍后重试。'
      : action === 'egress'
        ? '出口检测失败，请稍后重试。'
        : '本地冷却未能清除，请重试。'
  let updatedStatus: StatusSnapshot | undefined
  try {
    const endpoint =
      action === 'refresh'
        ? 'quota/refresh'
        : action === 'egress'
          ? 'egress/check'
          : 'cooldown/clear'
    const payload: Record<string, unknown> = { accountId }
    if (action === 'refresh' && typeof opts?.maxAgeMs === 'number' && opts.maxAgeMs > 0) {
      payload.maxAgeMs = opts.maxAgeMs
    }
    const response = await request(`/plugins/agy-acp/accounts/${endpoint}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    })
    // Do not echo upstream stderr, proxy URLs, credentials or arbitrary error bodies.
    if (response.ok) {
      const { status } = await response.json() as { status?: StatusSnapshot }
      if (status && Number.isFinite(status.updatedAt) && Array.isArray(status.accounts)) return status
    } else if (action === 'refresh') {
      if (response.status === 403) {
        let code = ''
        try {
          const body = await response.json() as { code?: unknown; status?: StatusSnapshot }
          if (typeof body?.code === 'string') code = body.code
          if (body?.status && Number.isFinite(body.status.updatedAt) && Array.isArray(body.status.accounts)) {
            updatedStatus = body.status
          }
        } catch { /* keep locally authored 403 message */ }
        failure = formatAccountVerificationQuotaError(
          code === 'ACCOUNT_LICENSE_REQUIRED' ? 'license_required' : 'verify_account',
        )
      } else {
        failure = refreshFailureByStatus[response.status] ?? failure
      }
    } else if (action === 'egress') {
      failure = egressFailureByStatus[response.status] ?? failure
    }
  } catch { /* use the same safe failure for network and malformed replies */ }
  const err = new Error(failure) as Error & { status?: StatusSnapshot }
  if (updatedStatus) err.status = updatedStatus
  throw err
}

export async function requestAllAccountsEgressCheck(request = fetch): Promise<StatusSnapshot> {
  let failure = '全部出口检测失败，请稍后重试。'
  try {
    const response = await request('/plugins/agy-acp/accounts/egress/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    if (response.ok) {
      const { status } = await response.json() as { status?: StatusSnapshot }
      if (status && Number.isFinite(status.updatedAt) && Array.isArray(status.accounts)) return status
    } else {
      failure = egressFailureByStatus[response.status] ?? failure
    }
  } catch { /* keep locally authored safe failure message */ }
  throw new Error(failure)
}
