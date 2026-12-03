import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { resolveConfig } from '../src/common/config.ts'
import { AcpSessionPool } from '../src/runtime/session-pool.ts'
import { MultiAccountPool } from '../src/runtime/account-pool.ts'
import { fakeHost } from './fixtures/session-policy.ts'

// A fake CLI: no real credentials, network or account files are touched.
const printUsage = `console.log(JSON.stringify({event:'command_result',command:{name:'usage',data:{groups:[{name:process.env.TEST_LABEL || 'machine',buckets:[{window:'5h',remaining_fraction:0.4}]}]}}}))`
const testEnv = { SSH_CONNECTION: 'fixture', GEMINI_CLI_HOME: '', ANTIGRAVITY_APP_DATA_DIR: '', ANTIGRAVITY_GEMINI_DIR: '' }

test('manual refresh targets exactly the requested account, deduplicates, and preserves previous sample on failure', async t => {
  const cfg = resolveConfig({ accounts: ['a', 'b'].map(id => ({ id, homeDir: path.resolve(`fake-${id}`), env: { ...testEnv, TEST_LABEL: id } })) })
  const accounts = new MultiAccountPool({ accounts: cfg.accounts })
  accounts.reportFailure('b', 'claude', 'HTTP 429')
  let launches = 0
  let version = '1.5.16'
  let fail = false
  const pool = new AcpSessionPool({ ...fakeHost, getConfig: () => cfg, resolveBin: () => 'mock-agy', accountProvider: accounts,
    async prepareArgv(argv, policy) {
      assert.equal(policy.mode, 'read-only')
      if (argv[1] === '--version') return [process.execPath, '-e', `console.log('agy ${version}')`]
      launches++
      assert.deepEqual(argv, ['mock-agy', '-p', '/usage', '--output-format', 'stream-json'])
      return [process.execPath, '-e', fail ? 'console.error("private"); process.exit(1)' : printUsage]
    } })
  t.after(() => pool.dispose())
  assert.equal(pool.getStatus().accounts[1]!.quota, undefined)
  await Promise.all([pool.refreshAccountQuota('b'), pool.refreshAccountQuota('b')])
  assert.equal(launches, 1)
  const [a, b] = pool.getStatus().accounts
  assert.equal(b?.quota?.groups[0]?.name, 'b')
  assert.equal(b?.quota?.groups[0]?.fiveHour?.remainingFraction, 0.4)
  assert.ok(b?.quota?.sampledAt)
  assert.ok(b.families.claude?.cooldownUntil)
  assert.equal(b.lastUsedAt, null)
  assert.equal(a?.quota, undefined)
  fail = true
  await assert.rejects(pool.refreshAccountQuota('b'), /查询失败/)
  await assert.rejects(pool.refreshAccountQuota('typo'), /未找到/)
  version = '1.4.99'
  await assert.rejects(pool.refreshAccountQuota('b'), /独立文件凭据模式/)
  pool.clearAccountCooldown('b')
  assert.deepEqual(pool.getStatus().accounts[1]?.quota, b.quota)
  assert.equal(launches, 2)
})

test('ambiguous account environments and disabled accounts cannot invoke the quota helper', async t => {
  const cfg = resolveConfig({ accounts: [{ id: 'proxy-only' }, { id: 'one', homeDir: '/shared', env: testEnv },
    { id: 'two', homeDir: '/shared', env: testEnv }, { id: 'off', enabled: false }] })
  const pool = new AcpSessionPool({ ...fakeHost, getConfig: () => cfg, resolveBin: () => assert.fail('no probe'), accountProvider: new MultiAccountPool({ accounts: cfg.accounts }) })
  t.after(() => pool.dispose())
  for (const a of pool.getStatus().accounts) {
    assert.ok(a.quotaRefreshUnavailable)
    await assert.rejects(pool.refreshAccountQuota(a.id), { message: a.quotaRefreshUnavailable })
  }
})

test('explicit host default appears before connection; reading its quota does not open an ACP session', async t => {
  const profile = { id: 'default', label: 'Configured host', email: 'host@example.invalid', source: 'host' as const }
  const accountProvider = new MultiAccountPool({ accounts: [profile] })
  const pool = new AcpSessionPool({ ...fakeHost, accountProvider, getConfig: () => resolveConfig(), resolveBin: () => 'fake',
    prepareArgv: async () => [process.execPath, '-e', printUsage] })
  t.after(() => pool.dispose())
  const host = pool.getStatus().accounts[0]!
  assert.equal(host.source, 'host')
  assert.equal(host.label, profile.label)
  assert.equal(host.email, profile.email)
  assert.equal(host.quota, undefined)
  await pool.refreshAccountQuota(profile.id)
  assert.equal(pool.getStatus().connected, false)
  assert.equal(pool.getStatus().activeSessions, 0)
  assert.ok(pool.getStatus().accounts[0]?.quota?.groups.length)
})

test('quotaAwareScheduling stays observational when off, routes to high-headroom account when enabled, and clears weights when disabled', async t => {
  let cfg = resolveConfig({
    quotaAwareScheduling: false,
    accounts: [
      { id: 'low-acct', homeDir: path.resolve('fake-low'), env: { ...testEnv, QUOTA_FRAC: '0.05' } },
      { id: 'high-acct', homeDir: path.resolve('fake-high'), env: { ...testEnv, QUOTA_FRAC: '0.92' } },
    ],
  })
  const accountPool = new MultiAccountPool({ accounts: cfg.accounts })
  const usageScript = `console.log(JSON.stringify({event:'command_result',command:{name:'usage',data:{groups:[{name:'Gemini Models',buckets:[{window:'5h',remaining_fraction:Number(process.env.QUOTA_FRAC)}]}]}}}))`

  const pool = new AcpSessionPool({
    ...fakeHost,
    accountProvider: accountPool,
    getConfig: () => cfg,
    resolveBin: () => 'mock-agy',
    onConfigPatch: (patch) => {
      cfg = { ...cfg, ...patch }
    },
    async prepareArgv(argv) {
      if (argv[1] === '--version') return [process.execPath, '-e', "console.log('agy 1.5.17')"]
      return [process.execPath, '-e', usageScript]
    },
  })
  t.after(() => pool.dispose())

  await pool.refreshAccountQuota('low-acct')
  await pool.refreshAccountQuota('high-acct')

  // Default quotaAwareScheduling=false: scheduler has NO quota buckets injected -> picks first candidate `low-acct`
  assert.equal(pool.getStatus().accounts[0]?.families['gemini-pro'], undefined)
  const l1 = await accountPool.acquire('s-obs', 'gemini-4-neon')
  assert.equal(l1.accountId, 'low-acct')
  l1.release()

  // Turn ON quotaAwareScheduling -> syncs existing samples -> new session prefers `high-acct` (92% > 5%)!
  await pool.updateConfig({ quotaAwareScheduling: true })
  assert.equal(pool.getStatus().accounts[0]?.families['gemini-pro']?.fiveHour?.remainingFraction, 0.05)
  assert.equal(pool.getStatus().accounts[1]?.families['gemini-pro']?.fiveHour?.remainingFraction, 0.92)
  const l2 = await accountPool.acquire('s-weighted', 'gemini-4-neon')
  assert.equal(l2.accountId, 'high-acct')
  l2.release()

  // Turn OFF quotaAwareScheduling -> clears scheduler weights while keeping observational quota display
  await pool.updateConfig({ quotaAwareScheduling: false })
  assert.equal(pool.getStatus().accounts[0]?.families['gemini-pro']?.fiveHour, undefined)
  assert.equal(pool.getStatus().accounts[0]?.quota?.groups[0]?.fiveHour?.remainingFraction, 0.05)
})

test('an explicit ambient host can refresh quota alongside isolated managed accounts and respects maxAgeMs cache', async t => {
  const isolatedCfg = resolveConfig({
    accounts: [
      { id: 'default', label: 'Configured host', source: 'host' },
      { id: 'managed-a', homeDir: path.resolve('fake-managed-a'), env: { ...testEnv, TEST_LABEL: 'managed-a' }, source: 'managed' },
    ],
  })
  const accountPool = new MultiAccountPool({ accounts: isolatedCfg.accounts })
  let usageLaunches = 0
  const pool = new AcpSessionPool({
    ...fakeHost,
    accountProvider: accountPool,
    getConfig: () => isolatedCfg,
    resolveBin: () => 'mock-agy',
    async prepareArgv(argv) {
      if (argv[1] === '--version') return [process.execPath, '-e', "console.log('agy 1.5.17')"]
      usageLaunches++
      return [process.execPath, '-e', printUsage]
    },
  })
  t.after(() => pool.dispose())

  const snaps = pool.getStatus().accounts
  assert.equal(snaps.find(a => a.id === 'default')?.quotaRefreshUnavailable, undefined)
  assert.equal(snaps.find(a => a.id === 'managed-a')?.quotaRefreshUnavailable, undefined)

  await pool.refreshAccountQuota('default')
  assert.equal(usageLaunches, 1)
  const firstSample = pool.getStatus().accounts.find(a => a.id === 'default')?.quota
  assert.ok(firstSample?.groups.length)
  assert.equal(firstSample.groups[0]?.name, 'machine')

  // Fresh sample within maxAgeMs skips re-probing completely (0 additional launches)
  await pool.refreshAccountQuota('default', { maxAgeMs: 180_000 })
  assert.equal(usageLaunches, 1)
  assert.equal(pool.getStatus().accounts.find(a => a.id === 'default')?.quota?.sampledAt, firstSample.sampledAt)

  // Manual refresh without maxAgeMs always re-probes
  await pool.refreshAccountQuota('default')
  assert.equal(usageLaunches, 2)

  // Managed account also refreshes independently
  await pool.refreshAccountQuota('managed-a')
  assert.equal(usageLaunches, 3)
  assert.equal(pool.getStatus().accounts.find(a => a.id === 'managed-a')?.quota?.groups[0]?.name, 'managed-a')

  // 显式声明该账号不使用 SSH 文件存储或私有 D-Bus，避免继承测试进程的登录环境。
  const mixedPool = new MultiAccountPool({
    accounts: [
      { id: 'default', label: 'Configured host', source: 'host' },
      { id: 'unisolated-host', homeDir: path.resolve('fake-unisolated'), env: { SSH_CONNECTION: '', DBUS_SESSION_BUS_ADDRESS: '' } },
    ],
  })
  t.after(() => mixedPool.dispose())
  assert.ok(mixedPool.getHealthSnapshots().find(a => a.id === 'default')?.quotaRefreshUnavailable)
})
