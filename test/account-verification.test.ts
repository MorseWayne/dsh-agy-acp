import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
// @ts-expect-error React is supplied without its declaration package
import React from 'react'
// @ts-expect-error ReactDOM is supplied without its declaration package
import { renderToStaticMarkup } from 'react-dom/server'
import { evaluateTurnOutcome } from '../src/acp/turn-outcome.ts'
import {
  AccountVerificationError,
  GOOGLE_ACCOUNT_SECURITY_URL,
  classifyAccountVerificationError,
  isAccountVerificationError,
} from '../src/common/account-verification.ts'
import { resolveConfig } from '../src/common/config.ts'
import type { AccountHealthSnapshot, StatusSnapshot } from '../src/common/types.ts'
import { AcpAdapter } from '../src/provider/adapter.ts'
import {
  MultiAccountPool,
  classifyAccountError,
  isAuthFailureError,
  isQuotaOrRateLimitError,
  isTosViolationError,
} from '../src/runtime/account-pool.ts'
import {
  AccountQuotaError,
  parseQuotaOutput,
  readAccountQuota,
  readDirectAccountQuota,
} from '../src/runtime/account-quota.ts'
import { formatAgyStatusReport } from '../src/runtime/doctor.ts'
import { AcpRunStore } from '../src/provider/run-store.ts'
import { AcpSessionPool } from '../src/runtime/session-pool.ts'
import { AccountCard } from '../src/client/account-card.ts'
import {
  requestAccountAction,
  shouldAutoFetchQuota,
  summarizeAccountLastError,
} from '../src/client/account-display.ts'
import { accountAttention } from '../src/client/runtime-display.ts'
import { fakeHost } from './fixtures/session-policy.ts'

const FAKE_AGY_BIN = path.resolve(import.meta.dirname, 'fixtures/fake-agy.mjs')

test('classifies Google account verification and license errors separately from TOS/quota/auth', () => {
  const verifyCases = [
    'Eligibility check failed: Verify your account to continue (https://accounts.google.com/v3/signin?tok=secret)',
    'HTTP 403 VALIDATION_REQUIRED: Verify your account to continue',
    'Your account is not eligible for Antigravity. Visit https://support.google.com/accounts?p=al_alert',
    'Please verify your account in your browser before retrying.',
  ]
  for (const msg of verifyCases) {
    assert.equal(classifyAccountVerificationError(new Error(msg)), 'verify_account', msg)
    assert.equal(isAccountVerificationError(msg), true, msg)
    assert.equal(classifyAccountError(msg), 'verification', msg)
    assert.equal(isTosViolationError(msg), false, msg)
    assert.equal(isQuotaOrRateLimitError(msg), false, msg)
    assert.equal(isAuthFailureError(msg), false, msg)
  }

  const licenseCases = [
    'You do not have a valid license (#3501). Visit https://cloud.google.com/codeassist/request-license',
    'Your account is not eligible for Antigravity: you do not have a valid license (#3501)',
    'Error 403: ACCOUNT_LICENSE_REQUIRED',
  ]
  for (const msg of licenseCases) {
    assert.equal(classifyAccountVerificationError(new Error(msg)), 'license_required', msg)
    assert.equal(classifyAccountError(msg), 'verification', msg)
    assert.equal(isTosViolationError(msg), false, msg)
  }

  // Hard TOS violations still take strict precedence even if combined with verification wording.
  const hardTos = 'HTTP 403 TOS_VIOLATION: Verify your account to continue'
  assert.equal(isTosViolationError(hardTos), true)
  assert.equal(classifyAccountError(hardTos), 'tos')

  // Bare VALIDATION_REQUIRED without explicit verification context remains conservatively TOS.
  assert.equal(isTosViolationError('HTTP 403 VALIDATION_REQUIRED'), true)
  assert.equal(classifyAccountError('HTTP 403 VALIDATION_REQUIRED'), 'tos')
})

test('evaluateTurnOutcome detects account verification & license rejections from trajectory steps', () => {
  const verifyStep = {
    type: 17,
    payload: Buffer.from('VALIDATION_REQUIRED: Verify your account to continue https://accounts.google.com/signin?tok=abc'),
    reachedModel: false,
  }
  const verifyOutcome = evaluateTurnOutcome('end_turn', verifyStep)
  assert.equal(verifyOutcome?.kind, 'account_verification')
  assert.equal(verifyOutcome?.code, 'ACCOUNT_VERIFICATION_REQUIRED')
  assert.equal(verifyOutcome?.retryable, true)
  assert.doesNotMatch(verifyOutcome?.message ?? '', /accounts\.google\.com|tok=abc/)

  const licenseStep = {
    type: 17,
    payload: Buffer.from('Error 403, Message: You do not have a valid license (#3501), Status: PERMISSION_DENIED'),
    reachedModel: false,
  }
  const licenseOutcome = evaluateTurnOutcome('end_turn', licenseStep)
  assert.equal(licenseOutcome?.kind, 'account_verification')
  assert.equal(licenseOutcome?.code, 'ACCOUNT_LICENSE_REQUIRED')
  assert.match(licenseOutcome?.message ?? '', /#3501/)
})

test('MultiAccountPool pauses only the verification-required account, keeps healthy accounts rotating, and recovers cleanly', async () => {
  const pool = new MultiAccountPool({
    accounts: [
      { id: 'acc-a', label: 'Account A' },
      { id: 'acc-b', label: 'Account B' },
    ],
  })

  try {
    pool.reportFailure(
      'acc-a',
      'gemini-4-neon',
      new Error('Eligibility check failed: Verify your account to continue https://accounts.google.com/signin?secret=123'),
    )

    const snapA = pool.getHealthSnapshots().find(a => a.id === 'acc-a')
    assert.equal(snapA?.verificationRequired, true)
    assert.equal(snapA?.verificationKind, 'verify_account')
    assert.ok(snapA?.verificationBlockedAt)
    assert.equal(snapA?.tosBlocked, undefined)
    assert.doesNotMatch(snapA?.lastError ?? '', /secret=123|accounts\.google\.com/)

    // Healthy account B continues serving requests seamlessly.
    const lease = await pool.acquire('conv-1', 'gemini-4-neon')
    assert.equal(lease.accountId, 'acc-b')
    lease.release()

    // If all enabled accounts require verification, acquire fails with a clear verification diagnostic.
    pool.reportFailure('acc-b', 'gemini-4-neon', new Error('You do not have a valid license (#3501)'))
    await assert.rejects(
      pool.acquire('conv-2', 'gemini-4-neon'),
      /require Google account verification or license eligibility/,
    )

    // Successful verification/quota check automatically restores acc-a.
    pool.markAuthVerified('acc-a')
    const recoveredA = pool.getHealthSnapshots().find(a => a.id === 'acc-a')
    assert.equal(recoveredA?.verificationRequired, undefined)
    assert.equal(recoveredA?.lastError, null)
    const leaseAfterRecover = await pool.acquire('conv-3', 'gemini-4-neon')
    assert.equal(leaseAfterRecover.accountId, 'acc-a')
    leaseAfterRecover.release()

    // Manual clearCooldown restores acc-b.
    pool.clearCooldown('acc-b')
    const recoveredB = pool.getHealthSnapshots().find(a => a.id === 'acc-b')
    assert.equal(recoveredB?.verificationRequired, undefined)
  } finally {
    pool.dispose()
  }
})

test('quota parsing, CLI stderr, direct quota probe, and session-pool refresh classify verification errors safely', async () => {
  // 1. parseQuotaOutput
  assert.throws(
    () => parseQuotaOutput('{"event":"error","message":"Verify your account to continue https://accounts.google.com/?secret=1"}'),
    (err: unknown) => {
      assert.ok(err instanceof AccountQuotaError)
      assert.equal(err.status, 403)
      assert.equal(err.verificationKind, 'verify_account')
      assert.doesNotMatch(err.message, /secret=1|accounts\.google\.com/)
      return true
    },
  )

  // 2. readAccountQuota when subprocess exits non-zero with verification message on stderr
  const script = `console.error("Eligibility check failed: You do not have a valid license (#3501) https://accounts.google.com/?tok=leak"); process.exit(1)`
  await assert.rejects(
    readAccountQuota([process.execPath, '-e', script], process.env, process.cwd(), new AbortController().signal),
    (err: unknown) => {
      assert.ok(err instanceof AccountQuotaError)
      assert.equal(err.status, 403)
      assert.equal(err.verificationKind, 'license_required')
      assert.doesNotMatch(err.message, /tok=leak|accounts\.google\.com/)
      return true
    },
  )

  // 3. readDirectAccountQuota when upstream returns HTTP 403 verification/license payload
  if (process.getuid !== undefined) {
    const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'agy-verify-quota-'))
    try {
      const storeDir = path.join(tmpHome, '.gemini', 'antigravity-acp')
      mkdirSync(storeDir, { recursive: true, mode: 0o700 })
      const tokenPath = path.join(storeDir, 'antigravity-oauth-token')
      writeFileSync(
        tokenPath,
        JSON.stringify({
          access_token: 'ya29.test-token-value',
          expiry: new Date(Date.now() + 30 * 60_000).toISOString(),
        }),
        { mode: 0o600 },
      )
      const env: NodeJS.ProcessEnv = {
        HOME: tmpHome,
        GEMINI_HOME: path.join(tmpHome, '.gemini'),
        SSH_CONNECTION: '127.0.0.1 1 127.0.0.1 22',
      }
      await assert.rejects(
        readDirectAccountQuota(env, new AbortController().signal, {
          accountHome: tmpHome,
          fetcher: async () => ({
            statusCode: 403,
            body: JSON.stringify({ error: { message: 'Verify your account to continue' } }),
          }),
        }),
        (err: unknown) => {
          assert.ok(err instanceof AccountQuotaError)
          assert.equal(err.status, 403)
          assert.equal(err.verificationKind, 'verify_account')
          return true
        },
      )
    } finally {
      rmSync(tmpHome, { recursive: true, force: true })
    }
  }

  // 4. AcpSessionPool.refreshAccountQuota marks the account verificationRequired on failure
  const accountPool = new MultiAccountPool({
    accounts: [{ id: 'single', label: 'Single Account' }],
  })
  const pool = new AcpSessionPool({
    ...fakeHost,
    getConfig: () => resolveConfig({ enabled: true, accounts: [{ id: 'single', label: 'Single Account' }] }),
    resolveBin: () => process.execPath,
    prepareArgv: async () => [process.execPath, '-e', `console.error("Verify your account to continue"); process.exit(1)`],
    accountProvider: accountPool,
  })
  try {
    await assert.rejects(pool.refreshAccountQuota('single'), (err: unknown) => {
      assert.ok(err instanceof AccountQuotaError)
      assert.equal(err.status, 403)
      assert.equal(err.verificationKind, 'verify_account')
      return true
    })
    const health = pool.getAccountHealthSnapshots().find(a => a.id === 'single')
    assert.equal(health?.verificationRequired, true)
    assert.equal(health?.verificationKind, 'verify_account')
  } finally {
    pool.dispose()
    accountPool.dispose()
  }
})

test('AcpAdapter fails over to healthy account when primary hits verification rejection on session/new or session/prompt', async () => {
  for (const mode of ['session_new', 'prompt'] as const) {
    const primaryEnv =
      mode === 'session_new'
        ? { FAKE_FORCE_VERIFY_SESSION_NEW: '1', FAKE_ACCOUNT_TAG: 'primary' }
        : { FAKE_FORCE_VERIFY_PROMPT: '1', FAKE_ACCOUNT_TAG: 'primary' }
    const cfg = resolveConfig({
      enabled: true,
      requestTimeoutMs: 10_000,
      accounts: [
        { id: 'primary', env: primaryEnv },
        { id: 'backup', env: { FAKE_ACCOUNT_TAG: 'backup' } },
      ],
    })

    const accountPool = new MultiAccountPool({ accounts: cfg.accounts })
    const runs = new AcpRunStore()
    const pool = new AcpSessionPool({
      ...fakeHost,
      getConfig: () => cfg,
      resolveBin: () => FAKE_AGY_BIN,
      accountProvider: accountPool,
    })
    const adapter = new AcpAdapter({
      getConfig: () => cfg,
      pool,
      runs,
    })

    try {
      const chunks: Array<{ type: string; text?: string; reason?: { kind: string } }> = []
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        sessionId: `verify-failover-${mode}` as never,
        model: 'gemini-4-neon',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      })) {
        chunks.push(chunk as { type: string; text?: string; reason?: { kind: string } })
      }

      const finish = chunks.find(c => c.type === 'finish')
      assert.equal(finish?.reason?.kind, 'stop', `expected failover to succeed in ${mode} mode`)
      const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text ?? '').join('')
      assert.ok(text.length > 0, `expected non-empty reply from backup in ${mode} mode`)

      const primaryHealth = pool.getAccountHealthSnapshots().find(a => a.id === 'primary')
      const backupHealth = pool.getAccountHealthSnapshots().find(a => a.id === 'backup')
      assert.equal(primaryHealth?.verificationRequired, true)
      assert.equal(primaryHealth?.tosBlocked, undefined)
      assert.equal(backupHealth?.verificationRequired, undefined)
    } finally {
      pool.dispose()
      accountPool.dispose()
    }
  }
})

test('UI helpers, AccountCard, requestAccountAction, and doctor report surface verification guidance safely', async () => {
  const baseAccount: AccountHealthSnapshot = {
    id: 'acc-verify',
    label: 'morse@example.com',
    source: 'managed',
    enabled: true,
    hasSandboxHome: true,
    activeLeases: 0,
    families: {},
    lastError: null,
    lastUsedAt: null,
  }
  const now = 50_000

  // Verify-account state
  const verifyAccount: AccountHealthSnapshot = {
    ...baseAccount,
    verificationRequired: true,
    verificationKind: 'verify_account',
    verificationBlockedAt: now,
    verificationReason: 'Google 要求先在浏览器完成此账号的身份/安全验证，才能继续使用 Antigravity',
    lastError: 'Google 要求先在浏览器完成此账号的身份/安全验证，才能继续使用 Antigravity',
  }
  assert.equal(accountAttention(verifyAccount, now), '需验证账号')
  assert.equal(shouldAutoFetchQuota(verifyAccount, now, true), false)

  const verifyHtml = renderToStaticMarkup(React.createElement(AccountCard, { account: verifyAccount, applyStatus: () => {} }))
  assert.match(verifyHtml, /已启用 · 需验证账号/)
  assert.match(verifyHtml, /需要验证 Google 账号（已暂停自动轮换，不影响其他正常账号）/)
  assert.ok(verifyHtml.includes(GOOGLE_ACCOUNT_SECURITY_URL))
  assert.match(verifyHtml, /前往 Google 账号安全页验证/)
  assert.match(verifyHtml, /解除暂停/)

  // License-required (#3501) state
  const licenseAccount: AccountHealthSnapshot = {
    ...baseAccount,
    verificationRequired: true,
    verificationKind: 'license_required',
    verificationBlockedAt: now,
  }
  assert.equal(accountAttention(licenseAccount, now), '无有效许可')
  const licenseHtml = renderToStaticMarkup(React.createElement(AccountCard, { account: licenseAccount, applyStatus: () => {} }))
  assert.match(licenseHtml, /已启用 · 无有效许可/)
  assert.match(licenseHtml, /账号无有效使用许可（#3501/)

  // Normal lastError shows safe categorized Chinese summary without leaking raw error text
  assert.match(
    summarizeAccountLastError({ ...baseAccount, lastError: 'HTTP 401 unauthenticated token=super-secret' }) ?? '',
    /登录状态已失效/,
  )
  assert.match(
    summarizeAccountLastError({ ...baseAccount, lastError: 'request timed out after 30s' }) ?? '',
    /上游响应超时/,
  )
  const genericErrHtml = renderToStaticMarkup(
    React.createElement(AccountCard, {
      account: { ...baseAccount, lastError: 'raw-untrusted-error-with-secret-xyz' },
      applyStatus: () => {},
    }),
  )
  assert.match(genericErrHtml, /最近请求失败/)
  assert.doesNotMatch(genericErrHtml, /raw-untrusted-error-with-secret-xyz/)

  // HTTP 403 quota refresh maps safe enum codes & attaches updated status without leaking raw body error
  const updatedSnap = { updatedAt: now + 1, accounts: [verifyAccount] } as StatusSnapshot
  await assert.rejects(
    requestAccountAction('refresh', 'acc-verify', async () =>
      Response.json({ error: 'raw-secret-stderr', code: 'ACCOUNT_VERIFICATION_REQUIRED', status: updatedSnap }, { status: 403 }),
    ),
    (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.match(err.message, /身份\/安全验证/)
      assert.doesNotMatch(err.message, /raw-secret-stderr/)
      assert.deepEqual((err as Error & { status?: StatusSnapshot }).status, updatedSnap)
      return true
    },
  )
  await assert.rejects(
    requestAccountAction('refresh', 'acc-verify', async () =>
      Response.json({ error: 'raw-secret-stderr', code: 'ACCOUNT_LICENSE_REQUIRED' }, { status: 403 }),
    ),
    (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.match(err.message, /#3501/)
      assert.doesNotMatch(err.message, /raw-secret-stderr/)
      return true
    },
  )

  // CLI `/agy-acp status` report includes verification status
  const report = formatAgyStatusReport({
    providerId: 'antigravity-acp',
    enabled: true,
    connected: false,
    agentName: null,
    agentVersion: null,
    tierName: null,
    activeSessions: 0,
    sessions: [],
    mcpBridgeActive: false,
    usageTotals: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0 },
    accounts: [verifyAccount, { ...licenseAccount, id: 'acc-lic', label: 'lic@example.com' }],
    models: [],
    config: { agyBin: '', workspaceRoot: '', defaultModel: '', defaultEffort: '', mcpBridge: true, sessionIdleTtlMs: 600_000, requestTimeoutMs: 120_000 },
    hasPersistedConfig: false,
    lastError: null,
    updatedAt: now,
  }, now)
  assert.match(report, /需验证账号\(已暂停轮换\)/)
  assert.match(report, /无有效许可\(#3501·已暂停轮换\)/)
  assert.equal(new AccountVerificationError('acc-verify', 'verify_account').code, 'ACCOUNT_VERIFICATION_REQUIRED')
})
