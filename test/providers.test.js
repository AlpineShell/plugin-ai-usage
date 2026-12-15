const { describe, test, expect } = require('bun:test')
const fs = require('fs')
const os = require('os')
const path = require('path')
const {
  clampPercent,
  resetMs,
  fetchJson,
  claudePlanName,
  formatPlanName,
  fetchClaudeUsage,
  parseClaudeUsage,
  fetchCodexUsage,
  parseCodexUsage,
  parseOpencodeUsage,
  resolveOpencodeKey,
  saveOpencodeKey,
  fetchOpencodeUsage,
  selectPrimaryProvider,
} = require('../lib/providers')
const {
  createAntigravityFetcher,
  findAgyExecutable,
  startAntigravityLogin,
  parseAntigravityModels,
  parseCredentialBlob,
  readAntigravityFileToken,
  refreshAntigravitySignIn,
  tokenFromCredential,
} = require('../lib/antigravity')
const { readEnabledProviders, setProviderEnabled } = require('../lib/providerPrefs')
const { createFetchSchedule, nextBackoffMs, RATE_LIMIT_BASE_MS, RATE_LIMIT_MAX_MS } = require('../lib/fetchSchedule')
const { readCachedUsage, writeCachedUsage } = require('../lib/usageCache')
const startBackend = require('../backend')

describe('plugin manifest', () => {
  test('is valid for the alpine-shell organisation', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'plugin.json'), 'utf8'))
    expect(manifest.id).toBe('alpine-shell.ai-usage')
    expect(manifest.apiVersion).toBe(1)
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(manifest.main).toBe('backend.js')
    expect(manifest.renderer).toBe('index.js')
    const keys = manifest.contributes.settings.map((setting) => setting.key)
    expect(keys).toEqual(['pillIcon', 'barSource'])
    const pillOptions = manifest.contributes.settings[0].options.map((option) => option.value)
    const barOptions = manifest.contributes.settings[1].options.map((option) => option.value)
    expect(pillOptions).toContain('codex')
    expect(barOptions).toContain('codex')
  })
})

describe('Claude usage parser', () => {
  test('maps session, weekly, scoped, and extra limits', () => {
    const parsed = parseClaudeUsage(
      {
        five_hour: { utilization: 42, resets_at: '2026-11-19T14:00:00Z' },
        limits: [
          { kind: 'session', percent: 42, resets_at: '2026-11-19T14:00:00Z', is_active: true },
          { kind: 'weekly_all', percent: 18, resets_at: '2026-11-24T00:00:00Z' },
          { kind: 'weekly_scoped', percent: 65, resets_at: '2026-11-24T00:00:00Z', scope: { model: { display_name: 'Opus' } } },
        ],
        extra_usage: { is_enabled: true, utilization: 12 },
      },
      'max',
      1700000000000,
    )
    expect(parsed.status).toBe('ok')
    expect(parsed.plan).toBe('Max')
    expect(parsed.barKind).toBe('session')
    expect(parsed.barPercent).toBe(42)
    expect(parsed.limits.map((l) => [l.label, l.percent])).toEqual([
      ['Session · 5h', 42],
      ['Weekly', 18],
      ['Weekly · Opus', 65],
      ['Extra usage', 12],
    ])
  })

  test('names the plan with its usage multiplier when the login has one', () => {
    expect(claudePlanName({ subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' })).toBe('Max 20x')
    expect(claudePlanName({ subscriptionType: 'pro', rateLimitTier: 'default_claude_pro' })).toBe('Pro')
    expect(claudePlanName({})).toBeNull()
  })

  test('falls back to weekly limit when plan has no session limit', () => {
    const parsed = parseClaudeUsage(
      {
        five_hour: null,
        seven_day: { utilization: 33, resets_at: '2026-11-24T00:00:00Z' },
      },
      'max_20x',
      1700000000000,
    )
    expect(parsed.barKind).toBe('weekly')
    expect(parsed.barPercent).toBe(33)
    expect(parsed.limits).toHaveLength(1)
    expect(parsed.limits[0].label).toBe('Weekly')
  })
})

describe('Codex usage parser and fetcher', () => {
  const helpers = { clampPercent, resetMs, formatPlanName }

  function makeJwt(payload) {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
    return `${header}.${body}.sig`
  }

  test('maps session, weekly, code review, and additional limits', () => {
    const now = 1797336404000
    const parsed = parseCodexUsage(
      {
        plan_type: 'plus',
        rate_limit: {
          primary_window: { used_percent: 58, limit_window_seconds: 18000, reset_after_seconds: 15715, reset_at: 1797352119 },
          secondary_window: { used_percent: 9, limit_window_seconds: 604800, reset_after_seconds: 602515, reset_at: 1797938919 },
        },
        code_review_rate_limit: {
          primary_window: { used_percent: 25, limit_window_seconds: 604800, reset_at: 1797938919 },
        },
        additional_rate_limits: [
          {
            limit_name: 'GPT-5.3-Codex-Spark',
            rate_limit: {
              primary_window: { used_percent: 14, limit_window_seconds: 18000, reset_at: 1797352119 },
            },
          },
        ],
      },
      null,
      { ...helpers, now },
    )
    expect(parsed.id).toBe('codex')
    expect(parsed.status).toBe('ok')
    expect(parsed.plan).toBe('Plus')
    expect(parsed.barKind).toBe('session')
    expect(parsed.barPercent).toBe(58)
    expect(parsed.barResetsAtMs).toBe(1797352119000)
    expect(parsed.limits.map((l) => [l.label, l.percent, l.active])).toEqual([
      ['Session · 5h', 58, true],
      ['Weekly', 9, true],
      ['Code review', 25, true],
      ['GPT-5.3-Codex-Spark', 14, true],
    ])
  })

  test('marks an untouched session window idle and falls back to weekly when primary is absent', () => {
    const now = 1797336404000
    const idle = parseCodexUsage(
      {
        plan_type: 'pro',
        rate_limit: {
          primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_after_seconds: 18000, reset_at: 1797354404 },
          secondary_window: { used_percent: 4, limit_window_seconds: 604800, reset_after_seconds: 500000, reset_at: 1797836404 },
        },
      },
      null,
      { ...helpers, now },
    )
    expect(idle.limits[0].active).toBe(false)
    expect(idle.limits[1].active).toBe(true)

    const weeklyOnly = parseCodexUsage(
      {
        rate_limit: {
          primary_window: null,
          secondary_window: { used_percent: 31, limit_window_seconds: 604800, reset_after_seconds: 300000 },
        },
      },
      'Team',
      { ...helpers, now },
    )
    expect(weeklyOnly.plan).toBe('Team')
    expect(weeklyOnly.barKind).toBe('weekly')
    expect(weeklyOnly.barPercent).toBe(31)
    expect(weeklyOnly.barResetsAtMs).toBe(now + 300000000)
  })

  test('reads auth.json from CODEX_HOME, sends bearer and account headers, and handles auth and rate limit states', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-codex-'))
    const now = 1797336404000
    try {
      expect((await fetchCodexUsage({ env: { CODEX_HOME: tmpDir }, homedir: tmpDir, now: () => now })).status).toBe('no_credentials')

      fs.writeFileSync(path.join(tmpDir, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test' }))
      const apiKeyRes = await fetchCodexUsage({ env: { CODEX_HOME: tmpDir }, homedir: tmpDir, now: () => now })
      expect(apiKeyRes.status).toBe('no_subscription')
      expect(apiKeyRes.plan).toBe('API key')

      const expiredJwt = makeJwt({
        exp: Math.floor(now / 1000) - 60,
        'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_account_id: 'acc-1' },
      })
      fs.writeFileSync(path.join(tmpDir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: expiredJwt } }))
      let networkCalled = false
      const expiredRes = await fetchCodexUsage({
        env: { CODEX_HOME: tmpDir },
        homedir: tmpDir,
        now: () => now,
        fetchImpl: async () => {
          networkCalled = true
          return { ok: true, status: 200, text: async () => '{}' }
        },
      })
      expect(expiredRes.status).toBe('expired')
      expect(expiredRes.plan).toBe('Plus')
      expect(networkCalled).toBe(false)

      const validJwt = makeJwt({
        exp: Math.floor(now / 1000) + 3600,
        'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_account_id: 'acc-jwt' },
      })
      fs.writeFileSync(
        path.join(tmpDir, 'auth.json'),
        JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: validJwt, account_id: 'acc-explicit' } }),
      )

      let seenHeaders = null
      const okRes = await fetchCodexUsage({
        env: { CODEX_HOME: tmpDir },
        homedir: tmpDir,
        now: () => now,
        fetchImpl: async (_url, opts) => {
          seenHeaders = opts.headers
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                plan_type: 'plus',
                rate_limit: {
                  primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_at: Math.floor(now / 1000) + 7200 },
                },
              }),
          }
        },
      })
      expect(seenHeaders.Authorization).toBe('Bearer ' + validJwt)
      expect(seenHeaders['ChatGPT-Account-Id']).toBe('acc-explicit')
      expect(okRes.status).toBe('ok')
      expect(okRes.barPercent).toBe(42)

      const rateLimited = await fetchCodexUsage({
        env: { CODEX_HOME: tmpDir },
        homedir: tmpDir,
        now: () => now,
        fetchImpl: async () => ({
          ok: false,
          status: 429,
          headers: { get: (name) => (name === 'retry-after' ? '120' : null) },
          text: async () => '{}',
        }),
      })
      expect(rateLimited.status).toBe('rate_limited')
      expect(rateLimited.retryAfterMs).toBe(120000)

      const unauthorized = await fetchCodexUsage({
        env: { CODEX_HOME: tmpDir },
        homedir: tmpDir,
        now: () => now,
        fetchImpl: async () => ({ ok: false, status: 401, text: async () => '{}' }),
      })
      expect(unauthorized.status).toBe('expired')
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('Antigravity usage parser and fetcher', () => {
  const helpers = { clampPercent, resetMs }

  test('groups models into the Gemini pool and the Claude and GPT-OSS pool', () => {
    const quota = (remainingFraction, resetTime) => ({ remainingFraction, resetTime })
    const parsed = parseAntigravityModels(
      {
        models: {
          'claude-opus-5-5-low': { displayName: 'Claude Opus 5.5 (Low)', modelProvider: 'MODEL_PROVIDER_ANTHROPIC', quotaInfo: quota(0.763, '2026-11-19T17:33:38Z') },
          'claude-sonnet-5-5-high': { displayName: 'Claude Sonnet 5.5 (High)', modelProvider: 'MODEL_PROVIDER_ANTHROPIC', quotaInfo: quota(0.763, '2026-11-19T17:33:38Z') },
          'gpt-oss-120b-medium': { displayName: 'GPT-OSS 120B (Medium)', modelProvider: 'MODEL_PROVIDER_OPENAI', quotaInfo: quota(0.763, '2026-11-19T17:33:38Z') },
          'gemini-3.8-flash-tiered': { modelProvider: 'MODEL_PROVIDER_GOOGLE', quotaInfo: { resetTime: '2026-11-19T15:24:47Z' } },
          'gemini-3-flash': { displayName: 'Gemini 3 Flash', modelProvider: 'MODEL_PROVIDER_GOOGLE', quotaInfo: { resetTime: '2026-11-19T15:24:47Z' } },
          tab_flash_lite_preview: { modelProvider: 'MODEL_PROVIDER_GOOGLE', quotaInfo: { remainingFraction: 1 } },
          chat_20706: { modelProvider: 'MODEL_PROVIDER_GOOGLE', isInternal: true, quotaInfo: quota(1, '2026-11-19T18:00:00Z') },
        },
      },
      'Google AI Pro',
      { ...helpers, now: 1700000000000 },
    )
    expect(parsed.status).toBe('ok')
    expect(parsed.plan).toBe('Google AI Pro')
    expect(parsed.limits.map((l) => [l.label, Math.round(l.percent), l.active])).toEqual([
      ['Gemini', 100, true],
      ['Claude & GPT-OSS', 24, true],
    ])
    expect(parsed.barPercent).toBe(100)
    expect(parsed.barResetsAtMs).toBe(Date.parse('2026-11-19T15:24:47Z'))
  })

  test('marks an untouched pool idle', () => {
    const parsed = parseAntigravityModels(
      { models: { flash: { modelProvider: 'MODEL_PROVIDER_GOOGLE', quotaInfo: { remainingFraction: 1, resetTime: '2026-11-19T18:00:00Z' } } } },
      null,
      { ...helpers, now: 1700000000000 },
    )
    expect(parsed.limits).toEqual([expect.objectContaining({ label: 'Gemini', percent: 0, active: false })])
  })


  test('reads the credential once, loads the plan and project, then fetches the models', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-antigravity-'))
    try {
      fs.mkdirSync(path.join(tmpHome, '.gemini', 'antigravity-cli', 'cache'), { recursive: true })
      fs.writeFileSync(path.join(tmpHome, '.gemini', 'antigravity-cli', 'cache', 'default_project_id.txt'), 'cached-project\n')
      let credentialReads = 0
      const readCredential = async () => {
        credentialReads += 1
        return { token: { access_token: 'ya29.test', expiry: new Date(Date.now() + 3600000).toISOString() } }
      }
      const calls = []
      const fakeFetch = async (url, opts) => {
        calls.push({ url, body: JSON.parse(opts.body), auth: opts.headers.Authorization })
        if (url.includes('loadCodeAssist')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ paidTier: { name: 'Google AI Pro' }, currentTier: { name: 'Antigravity' } }) }
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ models: { pro: { displayName: 'Gemini 2.5 Pro', quotaInfo: { remainingFraction: 0.25, resetTime: '2026-11-20T00:00:00Z' } } } }),
        }
      }
      const fetchUsage = createAntigravityFetcher({ fetchJson, clampPercent, resetMs, readCredential, homedir: tmpHome })
      const first = await fetchUsage({ fetchImpl: fakeFetch })
      const second = await fetchUsage({ fetchImpl: fakeFetch })
      expect(first.status).toBe('ok')
      expect(first.plan).toBe('Google AI Pro')
      expect(first.barPercent).toBeCloseTo(75, 5)
      expect(second.status).toBe('ok')
      expect(credentialReads).toBe(1)
      expect(calls.filter((call) => call.url.includes('loadCodeAssist'))).toHaveLength(1)
      expect(calls[1].body).toEqual({ project: 'cached-project' })
      expect(calls[1].auth).toBe('Bearer ya29.test')
      expect(calls[1].url).toBe('https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels')
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  test('reports a missing sign-in and an expired one without calling Google', async () => {
    let fetched = false
    const fakeFetch = async () => {
      fetched = true
      return { ok: true, status: 200, text: async () => '{}' }
    }
    let signInRefreshes = 0
    const refreshSignIn = async () => {
      signInRefreshes += 1
      return false
    }
    const missing = createAntigravityFetcher({
      fetchJson,
      clampPercent,
      resetMs,
      readCredential: async () => null,
      readFileToken: () => null,
      refreshSignIn,
    })
    expect((await missing({ fetchImpl: fakeFetch })).status).toBe('no_credentials')
    expect(signInRefreshes).toBe(0)
    const expired = createAntigravityFetcher({
      fetchJson,
      clampPercent,
      resetMs,
      readCredential: async () => ({ token: { access_token: 'ya29.old', expiry: new Date(Date.now() - 1000).toISOString() } }),
      readFileToken: () => null,
      refreshSignIn,
    })
    expect((await expired({ fetchImpl: fakeFetch })).status).toBe('expired')
    expect(signInRefreshes).toBe(1)
    expect(fetched).toBe(false)
  })

  test('lets the Antigravity CLI refresh an expired sign-in, then reads the new token', async () => {
    let clock = Date.parse('2026-12-01T10:31:00Z')
    let storedExpiry = clock - 60000
    let storedAccessToken = 'ya29.expired'
    let signInRefreshes = 0
    const seenAuth = []
    const fetchUsage = createAntigravityFetcher({
      fetchJson,
      clampPercent,
      resetMs,
      homedir: os.tmpdir(),
      now: () => clock,
      readActivityMs: () => 0,
      readFileToken: () => null,
      readCredential: async () => ({ token: { access_token: storedAccessToken, expiry: new Date(storedExpiry).toISOString() } }),
      refreshSignIn: async () => {
        signInRefreshes += 1
        storedAccessToken = 'ya29.refreshed'
        storedExpiry = clock + 3600000
        return true
      },
    })
    const result = await fetchUsage({
      fetchImpl: async (url, opts) => {
        seenAuth.push(opts.headers.Authorization)
        return {
          ok: true,
          status: 200,
          text: async () =>
            url.includes('loadCodeAssist')
              ? '{}'
              : JSON.stringify({ models: { flash: { modelProvider: 'MODEL_PROVIDER_GOOGLE', quotaInfo: { remainingFraction: 0.5, resetTime: '2026-12-01T18:00:00Z' } } } }),
        }
      },
    })
    expect(result.status).toBe('ok')
    expect(signInRefreshes).toBe(1)
    expect(seenAuth.every((auth) => auth === 'Bearer ya29.refreshed')).toBe(true)
  })

  test('waits fifteen minutes before asking the Antigravity CLI to refresh again after it could not', async () => {
    let clock = Date.parse('2026-12-01T10:31:00Z')
    let signInRefreshes = 0
    const fetchUsage = createAntigravityFetcher({
      fetchJson,
      clampPercent,
      resetMs,
      homedir: os.tmpdir(),
      now: () => clock,
      readActivityMs: () => 0,
      readFileToken: () => null,
      readCredential: async () => ({ token: { access_token: 'ya29.revoked', expiry: new Date(clock - 3600000).toISOString() } }),
      refreshSignIn: async () => {
        signInRefreshes += 1
        return false
      },
    })
    const fakeFetch = async () => ({ ok: true, status: 200, text: async () => '{}' })
    expect((await fetchUsage({ fetchImpl: fakeFetch })).status).toBe('expired')
    clock += 60000
    expect((await fetchUsage({ fetchImpl: fakeFetch })).status).toBe('expired')
    expect(signInRefreshes).toBe(1)
    clock += 900000
    expect((await fetchUsage({ fetchImpl: fakeFetch })).status).toBe('expired')
    expect(signInRefreshes).toBe(2)
  })

  test('refreshes the sign-in by running agy models hidden, and only on Windows', async () => {
    const calls = []
    const execFileImpl = (file, args, options, callback) => {
      calls.push({ file, args, options })
      callback(null, '', '')
    }
    const refreshed = await refreshAntigravitySignIn({
      platform: 'win32',
      execFileImpl,
      env: { LOCALAPPDATA: path.join(path.sep, 'local') },
      existsSync: () => true,
    })
    expect(refreshed).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0].file).toBe(path.join(path.sep, 'local', 'agy', 'bin', 'agy.exe'))
    expect(calls[0].args).toEqual(['models'])
    expect(calls[0].options.windowsHide).toBe(true)
    const failing = (file, args, options, callback) => callback(new Error('not logged in'))
    expect(await refreshAntigravitySignIn({ platform: 'win32', execFileImpl: failing, env: {}, existsSync: () => false })).toBe(false)
    expect(await refreshAntigravitySignIn({ platform: 'linux', execFileImpl })).toBe(false)
    expect(calls).toHaveLength(1)
  })

  test('picks up a fresh T3 Code antigravity-oauth-token file without calling Windows Credential Manager', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-t3-ag-'))
    try {
      const acpDir = path.join(tmpHome, '.t3', 'userdata', 'providers', 'antigravity', 'profile1', 'antigravity-acp')
      fs.mkdirSync(path.join(acpDir, 'cache'), { recursive: true })
      fs.writeFileSync(
        path.join(acpDir, 'antigravity-oauth-token'),
        JSON.stringify({ token: { access_token: 'ya29.t3-fresh', expiry: new Date(Date.now() + 3600000).toISOString() } }),
      )
      fs.writeFileSync(path.join(acpDir, 'cache', 'default_project_id.txt'), 't3-project-42\n')

      expect(readAntigravityFileToken(tmpHome).accessToken).toBe('ya29.t3-fresh')

      let credReads = 0
      let seenAuth = null
      let seenBody = null
      const fetchUsage = createAntigravityFetcher({
        fetchJson,
        clampPercent,
        resetMs,
        homedir: tmpHome,
        readCredential: async () => {
          credReads += 1
          return { token: { access_token: 'ya29.expired', expiry: new Date(Date.now() - 3600000).toISOString() } }
        },
      })
      const result = await fetchUsage({
        fetchImpl: async (url, opts) => {
          seenAuth = opts.headers.Authorization
          if (url.includes('fetchAvailableModels')) seenBody = JSON.parse(opts.body)
          return {
            ok: true,
            status: 200,
            text: async () =>
              url.includes('loadCodeAssist')
                ? JSON.stringify({ paidTier: { name: 'Google AI Pro' } })
                : JSON.stringify({ models: { flash: { modelProvider: 'MODEL_PROVIDER_GOOGLE', quotaInfo: { remainingFraction: 0.8, resetTime: '2026-11-20T22:00:00Z' } } } }),
          }
        },
      })
      expect(result.status).toBe('ok')
      expect(result.plan).toBe('Google AI Pro')
      expect(result.barPercent).toBeCloseTo(20, 5)
      expect(seenAuth).toBe('Bearer ya29.t3-fresh')
      expect(seenBody).toEqual({ project: 't3-project-42' })
      expect(credReads).toBe(0)
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  test('reads the sign-in again as soon as Antigravity has been used', async () => {
    let clock = Date.parse('2026-11-19T15:23:00Z')
    let activityMs = clock - 3600000
    let credentialReads = 0
    let expiry = clock - 60000
    const readCredential = async () => {
      credentialReads += 1
      return { token: { access_token: 'ya29.current', expiry: new Date(expiry).toISOString() } }
    }
    const fakeFetch = async (url) => ({
      ok: true,
      status: 200,
      text: async () =>
        url.includes('loadCodeAssist')
          ? '{}'
          : JSON.stringify({ models: { flash: { modelProvider: 'MODEL_PROVIDER_GOOGLE', quotaInfo: { remainingFraction: 0.5, resetTime: '2026-11-19T18:00:00Z' } } } }),
    })
    const fetchUsage = createAntigravityFetcher({
      fetchJson,
      clampPercent,
      resetMs,
      readCredential,
      homedir: os.tmpdir(),
      now: () => clock,
      readActivityMs: () => activityMs,
      readFileToken: () => null,
      refreshSignIn: async () => false,
    })
    expect((await fetchUsage({ fetchImpl: fakeFetch })).status).toBe('expired')
    clock += 60000
    expect((await fetchUsage({ fetchImpl: fakeFetch })).status).toBe('expired')
    expect(credentialReads).toBe(1)
    expiry = clock + 3600000
    activityMs = clock + 1000
    clock += 60000
    expect((await fetchUsage({ fetchImpl: fakeFetch })).status).toBe('ok')
    expect(credentialReads).toBe(2)
  })

  test('decodes the credential blob Windows hands back', () => {
    const blob = Buffer.from(JSON.stringify({ token: { access_token: 'ya29.a', expiry: '2026-11-19T14:18:14+01:00' } })).toString('base64')
    const token = tokenFromCredential(parseCredentialBlob(blob))
    expect(token.accessToken).toBe('ya29.a')
    expect(token.expiresAtMs).toBe(Date.parse('2026-11-19T14:18:14+01:00'))
    expect(parseCredentialBlob('')).toBeNull()
    expect(tokenFromCredential({})).toBeNull()
  })

  test('starts agy acp --login, returns the Google auth URL, submits the code, and refreshes Antigravity', async () => {
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-login-'))
    setProviderEnabled(tmpData, 'claude', false)
    setProviderEnabled(tmpData, 'codex', false)
    setProviderEnabled(tmpData, 'opencode', false)
    try {
      expect(findAgyExecutable({ env: { LOCALAPPDATA: 'C:\\Local' }, existsSync: (p) => p.endsWith('agy.exe') })).toBe(
        path.join('C:\\Local', 'agy', 'bin', 'agy.exe'),
      )
      expect(findAgyExecutable({ env: {}, existsSync: () => false })).toBe('agy')

      const { EventEmitter } = require('events')
      let writtenCode = null
      let spawned = null
      const session = await startAntigravityLogin({
        env: {},
        existsSync: () => false,
        spawnImpl: (exe, args) => {
          spawned = { exe, args }
          const child = new EventEmitter()
          child.stdout = new EventEmitter()
          child.stderr = new EventEmitter()
          child.stdin = {
            write: (data) => {
              writtenCode = data
            },
            end: () => {
              setTimeout(() => child.emit('exit', 0), 5)
            },
          }
          child.kill = () => {}
          setTimeout(() => {
            child.stdout.emit('data', 'Open this link:\n\n  https://accounts.google.com/o/oauth2/auth?client_id=test&state=abc\n')
          }, 5)
          return child
        },
      })
      expect(spawned).toEqual({ exe: 'agy', args: ['acp', '--login'] })
      expect(session.authUrl).toBe('https://accounts.google.com/o/oauth2/auth?client_id=test&state=abc')
      await expect(session.submit('my-code')).resolves.toEqual({ ok: true })
      expect(writtenCode).toBe('my-code\n')

      const published = []
      let commandHandler = null
      let signedIn = false
      let sawForceRead = false
      let submittedToBackend = null
      const stop = startBackend(
        {
          id: 'alpine-shell.ai-usage',
          dataDir: tmpData,
          settings: { get: () => undefined, onChange: () => () => {} },
          publish: (channel, data) => published.push({ channel, data }),
          log: () => {},
          onCommand: (fn) => {
            commandHandler = fn
          },
        },
        {
          fetchers: {
            claude: async () => ({ id: 'claude', status: 'no_credentials', plan: null, barPercent: 0, limits: [] }),
            codex: async () => ({ id: 'codex', status: 'no_credentials', plan: null, barPercent: 0, limits: [] }),
            antigravity: async (opts) => {
              if (opts && opts.forceCredentialRead) sawForceRead = true
              if (!signedIn) return { id: 'antigravity', status: 'expired', plan: 'Google AI Pro', barPercent: 0, limits: [] }
              return {
                id: 'antigravity',
                status: 'ok',
                plan: 'Google AI Pro',
                barPercent: 15,
                limits: [{ key: 'gemini', kind: 'pool', label: 'Gemini', percent: 15, resetsAtMs: null, active: true }],
                updatedAtMs: Date.now(),
              }
            },
            opencode: async () => ({ id: 'opencode', status: 'no_credentials', plan: null, barPercent: 0, limits: [] }),
          },
          startLogin: async () => ({
            authUrl: 'https://accounts.google.com/o/oauth2/auth?state=xyz',
            submit: async (code) => {
              submittedToBackend = code
              signedIn = true
              return { ok: true }
            },
            cancel: () => {},
          }),
        },
      )
      try {
        await new Promise((resolve) => setTimeout(resolve, 25))
        expect(published[published.length - 1].data.providers.antigravity.status).toBe('expired')
        const started = await commandHandler('start-antigravity-signin')
        expect(started.authUrl).toBe('https://accounts.google.com/o/oauth2/auth?state=xyz')
        await commandHandler('complete-antigravity-signin', { code: 'paste-code-123' })
        expect(submittedToBackend).toBe('paste-code-123')
        expect(sawForceRead).toBe(true)
        expect(published[published.length - 1].data.providers.antigravity).toMatchObject({ status: 'ok', barPercent: 15 })
      } finally {
        stop()
      }
    } finally {
      fs.rmSync(tmpData, { recursive: true, force: true })
    }
  })
})

describe('OpenCode usage parser and key resolution', () => {
  test('parses the response the Go usage endpoint sends today', () => {
    const parsed = parseOpencodeUsage(
      {
        usage: {
          rolling: { status: 'ok', percent: 12, resetsAt: '2026-11-19T18:00:00.000Z' },
          weekly: { status: 'ok', percent: 40, resetsAt: '2026-11-23T00:00:00.000Z' },
          monthly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-01T00:00:00.000Z' },
        },
      },
      1700000000000,
    )
    expect(parsed.limits.map((l) => [l.label, l.percent])).toEqual([
      ['Rolling · 5h', 12],
      ['Weekly', 40],
      ['Monthly', 100],
    ])
    expect(parsed.barPercent).toBe(12)
    expect(parsed.limits[0].resetsAtMs).toBe(Date.parse('2026-11-19T18:00:00.000Z'))
  })

  test('tells a key without a Go plan apart from a rejected key', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-oc-status-'))
    try {
      const respond = (status) => async () => ({ ok: false, status, text: async () => '{"type":"error"}' })
      const env = { OPENCODE_API_KEY: 'oc_sk_test' }
      const forbidden = await fetchOpencodeUsage({ dataDir: tmpDir, env, homedir: tmpDir, fetchImpl: respond(403) })
      const unauthorized = await fetchOpencodeUsage({ dataDir: tmpDir, env, homedir: tmpDir, fetchImpl: respond(401) })
      expect(forbidden.status).toBe('no_subscription')
      expect(forbidden.plan).toBe('Zen')
      expect(unauthorized.plan).toBeNull()
      expect(unauthorized.status).toBe('auth_error')
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('parses top-level rolling5h, weekly, and monthly windows', () => {
    const now = 1700000000000
    const parsed = parseOpencodeUsage(
      {
        rolling5h: { usageDollars: 2.34, limitDollars: 12, usagePercent: 19.5, resetInSec: 7200 },
        weekly: { usageDollars: 8.91, limitDollars: 30, usagePercent: 29.7, resetInSec: 345600 },
        monthly: { usageDollars: 15, limitDollars: 60, usagePercent: 25, resetInSec: 1414800 },
      },
      now,
    )
    expect(parsed.status).toBe('ok')
    expect(parsed.plan).toBe('Go')
    expect(parsed.barPercent).toBe(19.5)
    expect(parsed.limits.map((l) => [l.label, l.percent, l.detail])).toEqual([
      ['Rolling · 5h', 19.5, '$2.34 / $12'],
      ['Weekly', 29.7, '$8.91 / $30'],
      ['Monthly', 25, '$15 / $60'],
    ])
    expect(parsed.limits[0].resetsAtMs).toBe(now + 7200000)
  })

  test('parses nested usage object with rolling key', () => {
    const parsed = parseOpencodeUsage(
      {
        usage: {
          rolling: { percent: 55, resetsAt: '2026-11-19T15:00:00Z' },
          weekly: { percent: 20, resetsAt: '2026-11-23T00:00:00Z' },
        },
      },
      1700000000000,
    )
    expect(parsed.barPercent).toBe(55)
    expect(parsed.limits).toHaveLength(2)
  })

  test('resolves key in priority order: saved settings > auth.json > env', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-oc-'))
    const dataDir = path.join(tmpDir, 'data')
    const homeDir = path.join(tmpDir, 'home')
    try {
      expect(resolveOpencodeKey({ dataDir, env: {}, homedir: homeDir })).toEqual({ key: null, source: null })
      expect(resolveOpencodeKey({ dataDir, env: { OPENCODE_API_KEY: 'env-key' }, homedir: homeDir })).toEqual({
        key: 'env-key',
        source: 'env',
      })
      fs.mkdirSync(path.join(homeDir, '.local', 'share', 'opencode'), { recursive: true })
      fs.writeFileSync(
        path.join(homeDir, '.local', 'share', 'opencode', 'auth.json'),
        JSON.stringify({ 'opencode-go': { type: 'api', key: 'auth-key' } }),
      )
      expect(resolveOpencodeKey({ dataDir, env: { OPENCODE_API_KEY: 'env-key' }, homedir: homeDir })).toEqual({
        key: 'auth-key',
        source: 'auth.json',
      })
      saveOpencodeKey(dataDir, 'saved-key')
      expect(resolveOpencodeKey({ dataDir, env: { OPENCODE_API_KEY: 'env-key' }, homedir: homeDir })).toEqual({
        key: 'saved-key',
        source: 'settings',
      })
      let seenAuth = null
      const res = await fetchOpencodeUsage({
        dataDir,
        env: {},
        homedir: homeDir,
        fetchImpl: async (_url, opts) => {
          seenAuth = opts.headers.Authorization
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ rolling5h: { usagePercent: 40, resetInSec: 1800 } }),
          }
        },
      })
      expect(seenAuth).toBe('Bearer saved-key')
      expect(res.barPercent).toBe(40)
      saveOpencodeKey(dataDir, '')
      expect(resolveOpencodeKey({ dataDir, env: {}, homedir: homeDir })).toEqual({ key: 'auth-key', source: 'auth.json' })
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('selectPrimaryProvider', () => {
  const providers = {
    claude: { id: 'claude', status: 'ok', barPercent: 30 },
    antigravity: { id: 'antigravity', status: 'ok', barPercent: 80 },
    opencode: { id: 'opencode', status: 'no_credentials', barPercent: 0 },
  }

  test('picks highest enabled provider when barSource is highest', () => {
    expect(selectPrimaryProvider(providers, ['claude', 'antigravity', 'opencode'], 'highest').id).toBe('antigravity')
    expect(selectPrimaryProvider(providers, ['claude'], 'highest').id).toBe('claude')
  })

  test('pins to chosen provider and falls back to highest when chosen is unavailable', () => {
    expect(selectPrimaryProvider(providers, ['claude', 'antigravity'], 'claude').id).toBe('claude')
    expect(selectPrimaryProvider(providers, ['claude', 'antigravity', 'opencode'], 'opencode').id).toBe('antigravity')
  })
})

describe('Claude rate limits', () => {
  test('reports a 429 as rate limited with the wait Anthropic asks for', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-claude-'))
    try {
      fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true })
      fs.writeFileSync(
        path.join(tmpHome, '.claude', '.credentials.json'),
        JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat-test', subscriptionType: 'max' } }),
      )
      const fakeFetch = async () => ({
        ok: false,
        status: 429,
        headers: { get: (name) => (name === 'retry-after' ? '600' : null) },
        text: async () => '{"error":{"type":"rate_limit_error"}}',
      })
      const result = await fetchClaudeUsage({ env: {}, homedir: tmpHome, fetchImpl: fakeFetch })
      expect(result.status).toBe('rate_limited')
      expect(result.retryAfterMs).toBe(600000)
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  test('asks Claude every five minutes and backs off further after each refusal', () => {
    let clock = 0
    const schedule = createFetchSchedule(() => clock)
    expect(schedule.isDue('claude')).toBe(true)
    schedule.record('claude', { status: 'ok' })
    clock = 60000
    expect(schedule.isDue('claude')).toBe(false)
    clock = 300000
    expect(schedule.isDue('claude')).toBe(true)
    schedule.record('claude', { status: 'rate_limited', retryAfterMs: null })
    clock += RATE_LIMIT_BASE_MS - 60000
    expect(schedule.isDue('claude')).toBe(false)
    expect(nextBackoffMs(RATE_LIMIT_BASE_MS, null)).toBe(RATE_LIMIT_BASE_MS * 2)
    expect(nextBackoffMs(RATE_LIMIT_MAX_MS, null)).toBe(RATE_LIMIT_MAX_MS)
    expect(nextBackoffMs(0, RATE_LIMIT_MAX_MS * 2)).toBe(RATE_LIMIT_MAX_MS * 2)
    schedule.record('antigravity', { status: 'ok' })
    clock += 60000
    expect(schedule.isDue('antigravity')).toBe(true)
  })
})

describe('provider preferences', () => {
  test('turns every provider on until one is switched off', () => {
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-prefs-'))
    try {
      expect(readEnabledProviders(tmpData)).toEqual({ claude: true, codex: true, antigravity: true, opencode: true })
      expect(setProviderEnabled(tmpData, 'antigravity', false)).toEqual({
        claude: true,
        codex: true,
        antigravity: false,
        opencode: true,
      })
      expect(readEnabledProviders(tmpData)).toEqual({ claude: true, codex: true, antigravity: false, opencode: true })
      expect(() => setProviderEnabled(tmpData, 'gemini', true)).toThrow('unknown provider')
    } finally {
      fs.rmSync(tmpData, { recursive: true, force: true })
    }
  })
})

describe('backend lifecycle', () => {
  test('publishes only the providers switched on and answers the settings commands', async () => {
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-backend-'))
    for (const id of ['claude', 'codex', 'antigravity', 'opencode']) setProviderEnabled(tmpData, id, false)
    const published = []
    let commandHandler = null
    const ctx = {
      id: 'alpine-shell.ai-usage',
      dataDir: tmpData,
      settings: { get: () => undefined, onChange: () => () => {} },
      publish: (channel, data) => published.push({ channel, data }),
      log: () => {},
      onCommand: (fn) => {
        commandHandler = fn
      },
    }
    const stop = startBackend(ctx)
    try {
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(published.length).toBeGreaterThanOrEqual(1)
      expect(published[0].channel).toBe('alpine-shell.ai-usage/usage')
      expect(published[0].data.providers).toEqual({})
      expect(published[0].data.enabled).toEqual({ claude: false, codex: false, antigravity: false, opencode: false })
      const status = await commandHandler('provider-status')
      expect(status.enabled.claude).toBe(false)
      expect(typeof status.opencodeKey.configured).toBe('boolean')
      const saved = await commandHandler('set-opencode-key', { apiKey: 'oc_sk_saved' })
      expect(saved.opencodeKey).toEqual({ configured: true, source: 'settings' })
    } finally {
      stop()
      fs.rmSync(tmpData, { recursive: true, force: true })
    }
  })

  test('persists the last known usage across restarts when rate limited or expired', async () => {
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-cache-'))
    setProviderEnabled(tmpData, 'codex', false)
    setProviderEnabled(tmpData, 'opencode', false)
    const claudeOk = {
      id: 'claude',
      status: 'ok',
      plan: 'Max 20x',
      barKind: 'session',
      barPercent: 48,
      barResetsAtMs: Date.now() + 3600000,
      limits: [{ key: 'session', kind: 'session', label: 'Session · 5h', percent: 48, resetsAtMs: Date.now() + 3600000, active: true }],
      updatedAtMs: Date.now(),
    }
    const antigravityOk = {
      id: 'antigravity',
      status: 'ok',
      plan: 'Google AI Pro',
      barKind: 'quota',
      barPercent: 24,
      barResetsAtMs: Date.now() + 7200000,
      limits: [{ key: 'gemini', kind: 'pool', label: 'Gemini', percent: 24, resetsAtMs: Date.now() + 7200000, active: true }],
      updatedAtMs: Date.now(),
    }
    const makeCtx = (published) => ({
      id: 'alpine-shell.ai-usage',
      dataDir: tmpData,
      settings: { get: () => undefined, onChange: () => () => {} },
      publish: (channel, data) => published.push({ channel, data }),
      log: () => {},
      onCommand: () => {},
    })
    try {
      const firstPublished = []
      const stopFirst = startBackend(makeCtx(firstPublished), {
        fetchers: {
          claude: async () => claudeOk,
          codex: async () => ({ id: 'codex', status: 'no_credentials', plan: null, barPercent: 0, limits: [] }),
          antigravity: async () => antigravityOk,
          opencode: async () => ({ id: 'opencode', status: 'no_credentials', plan: null, barPercent: 0, limits: [] }),
        },
      })
      await new Promise((resolve) => setTimeout(resolve, 25))
      stopFirst()

      expect(Object.keys(readCachedUsage(tmpData)).sort()).toEqual(['antigravity', 'claude'])

      const secondPublished = []
      const stopSecond = startBackend(makeCtx(secondPublished), {
        fetchers: {
          claude: async () => ({ id: 'claude', status: 'rate_limited', retryAfterMs: 300000, plan: 'Max 20x', barPercent: 0, limits: [] }),
          codex: async () => ({ id: 'codex', status: 'no_credentials', plan: null, barPercent: 0, limits: [] }),
          antigravity: async () => ({ id: 'antigravity', status: 'expired', plan: 'Google AI Pro', barPercent: 0, limits: [] }),
          opencode: async () => ({ id: 'opencode', status: 'no_credentials', plan: null, barPercent: 0, limits: [] }),
        },
      })
      await new Promise((resolve) => setTimeout(resolve, 25))
      stopSecond()

      expect(secondPublished.length).toBeGreaterThanOrEqual(2)
      const latest = secondPublished[secondPublished.length - 1].data.providers
      expect(latest.claude).toMatchObject({ status: 'ok', barPercent: 48, stale: true, staleReason: 'rate_limited' })
      expect(latest.antigravity).toMatchObject({ status: 'ok', barPercent: 24, stale: true, staleReason: 'expired' })

      const thirdPublished = []
      const stopThird = startBackend(makeCtx(thirdPublished), {
        fetchers: {
          claude: async () => ({ id: 'claude', status: 'no_credentials', plan: null, barPercent: 0, limits: [] }),
          codex: async () => ({ id: 'codex', status: 'no_credentials', plan: null, barPercent: 0, limits: [] }),
          antigravity: async () => antigravityOk,
          opencode: async () => ({ id: 'opencode', status: 'no_credentials', plan: null, barPercent: 0, limits: [] }),
        },
      })
      await new Promise((resolve) => setTimeout(resolve, 25))
      stopThird()

      expect(thirdPublished[thirdPublished.length - 1].data.providers.claude.status).toBe('no_credentials')
      expect(readCachedUsage(tmpData).claude).toBeUndefined()
    } finally {
      fs.rmSync(tmpData, { recursive: true, force: true })
    }
  })

  test('ignores malformed or non-ok entries in usageCache', () => {
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-cache-unit-'))
    try {
      writeCachedUsage(tmpData, {
        claude: { status: 'rate_limited', limits: [] },
        antigravity: { status: 'ok', barPercent: 10, limits: [] },
      })
      expect(Object.keys(readCachedUsage(tmpData))).toEqual(['antigravity'])
    } finally {
      fs.rmSync(tmpData, { recursive: true, force: true })
    }
  })
})
