export type AccountVerificationKind = 'verify_account' | 'license_required'

export const GOOGLE_ACCOUNT_SECURITY_URL = 'https://myaccount.google.com/security'

const EXPLICIT_VERIFY_PATTERNS: readonly RegExp[] = [
  /\bverify\s+your\s+account\s+to\s+continue\b/i,
  /\bplease\s+verify\s+your\s+account\s+in\s+your\s+browser\b/i,
  /support\.google\.com\/accounts\?p=al_alert\b/i,
  /\b(?:ACP_)?ACCOUNT_VERIFICATION_REQUIRED\b/,
]

const LICENSE_REQUIRED_PATTERNS: readonly RegExp[] = [
  /\bdo\s+not\s+have\s+a\s+valid\s+license\b/i,
  /codeassist\/request-license\b/i,
  /\(#3501\)/,
  /\b(?:ACP_)?ACCOUNT_LICENSE_REQUIRED\b/,
]

const ELIGIBILITY_VERIFY_PATTERNS: readonly RegExp[] = [
  /\beligibility\s+check\s+failed\b/i,
  /\bnot\s+eligible\s+for\s+antigravity\b/i,
]

function extractErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return ''
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : ''
}

function extractVerificationKindProp(error: unknown): AccountVerificationKind | null {
  if (!error || typeof error !== 'object') return null
  const kind = (error as { verificationKind?: unknown }).verificationKind
  if (kind === 'verify_account' || kind === 'license_required') return kind
  return null
}

/**
 * Classifies upstream Google account verification or eligibility/license rejections.
 * Distinct from TOS_VIOLATION: these are per-account gates that pause only the
 * affected account rather than halting failover across healthy accounts.
 */
export function classifyAccountVerificationError(error: unknown): AccountVerificationKind | null {
  const propKind = extractVerificationKindProp(error)
  if (propKind) return propKind

  const code = extractErrorCode(error)
  if (code === 'ACCOUNT_LICENSE_REQUIRED' || code === 'ACP_ACCOUNT_LICENSE_REQUIRED') {
    return 'license_required'
  }
  if (code === 'ACCOUNT_VERIFICATION_REQUIRED' || code === 'ACP_ACCOUNT_VERIFICATION_REQUIRED') {
    return 'verify_account'
  }

  const msg = error instanceof Error ? error.message : String(error ?? '')
  if (!msg) return null
  if (EXPLICIT_VERIFY_PATTERNS.some((re) => re.test(msg))) return 'verify_account'
  if (LICENSE_REQUIRED_PATTERNS.some((re) => re.test(msg))) return 'license_required'
  if (ELIGIBILITY_VERIFY_PATTERNS.some((re) => re.test(msg))) return 'verify_account'
  return null
}

export function isAccountVerificationError(error: unknown): boolean {
  return classifyAccountVerificationError(error) !== null
}

export function formatAccountVerificationReason(kind: AccountVerificationKind): string {
  if (kind === 'license_required') {
    return 'Google 返回该账号暂无有效产品许可或使用资格（#3501），请先核查账号资格或完成验证'
  }
  return 'Google 要求先在浏览器完成此账号的身份/安全验证，才能继续使用 Antigravity'
}

export function formatAccountVerificationQuotaError(kind: AccountVerificationKind): string {
  if (kind === 'license_required') {
    return '该账号暂无有效的 Antigravity 使用许可（#3501），已暂停自动轮换；请核查账号资格后再试。'
  }
  return 'Google 要求先完成该账号的身份/安全验证，已暂停自动轮换；请在浏览器完成验证后点击「刷新配额」或「重新登录」。'
}

export function accountVerificationErrorCode(
  kind: AccountVerificationKind,
): 'ACCOUNT_VERIFICATION_REQUIRED' | 'ACCOUNT_LICENSE_REQUIRED' {
  return kind === 'license_required' ? 'ACCOUNT_LICENSE_REQUIRED' : 'ACCOUNT_VERIFICATION_REQUIRED'
}

export class AccountVerificationError extends Error {
  readonly code: 'ACCOUNT_VERIFICATION_REQUIRED' | 'ACCOUNT_LICENSE_REQUIRED'

  constructor(
    readonly accountId: string,
    readonly verificationKind: AccountVerificationKind,
    message = formatAccountVerificationReason(verificationKind),
  ) {
    super(message)
    this.name = 'AccountVerificationError'
    this.code = accountVerificationErrorCode(verificationKind)
  }
}
