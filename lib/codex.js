const os = require('os')
const path = require('path')
const fs = require('fs')

const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
const OPENAI_AUTH_CLAIM = 'https://api.openai.com/auth'
const WEEK_SECONDS = 604800
const DAY_SECONDS = 86400
const HOUR_SECONDS = 3600

function codexAuthPath(env = process.env, homedir = os.homedir()) {
  const baseDir = env.CODEX_HOME || path.join(homedir, '.codex')
  return path.join(baseDir, 'auth.json')
}

function readCodexAuth(env = process.env, homedir = os.homedir()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(codexAuthPath(env, homedir), 'utf8').replace(/^\uFEFF/, ''))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length < 2 || !parts[1]) return null
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function codexAuthClaim(auth) {
  const tokens = auth && typeof auth.tokens === 'object' && auth.tokens !== null ? auth.tokens : null
  if (!tokens) return null
  for (const raw of [tokens.access_token, tokens.id_token]) {
    const payload = decodeJwtPayload(raw)
    const claim = payload && payload[OPENAI_AUTH_CLAIM]
    if (claim && typeof claim === 'object') return claim
  }
  return null
}

function codexPlanFromAuth(auth, formatPlanName) {
  const claim = codexAuthClaim(auth)
  return claim ? formatPlanName(claim.chatgpt_plan_type) : null
}

function codexAccountId(auth) {
  const tokens = auth && typeof auth.tokens === 'object' && auth.tokens !== null ? auth.tokens : null
  if (tokens && typeof tokens.account_id === 'string' && tokens.account_id.trim()) {
    return tokens.account_id.trim()
  }
  const claim = codexAuthClaim(auth)
  if (claim && typeof claim.chatgpt_account_id === 'string' && claim.chatgpt_account_id.trim()) {
    return claim.chatgpt_account_id.trim()
  }
  return null
}

function isTokenExpired(accessToken, now) {
  const payload = decodeJwtPayload(accessToken)
  return Boolean(payload && typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp * 1000 <= now)
}

function codexWindowSpan(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null
  if (seconds === WEEK_SECONDS) return 'Weekly'
  if (seconds % DAY_SECONDS === 0) return `${seconds / DAY_SECONDS}d`
  if (seconds % HOUR_SECONDS === 0) return `${seconds / HOUR_SECONDS}h`
  if (seconds >= 60) return `${Math.round(seconds / 60)}m`
  return null
}

function codexWindowLabel(raw, fallbackLabel) {
  const span = codexWindowSpan(raw && raw.limit_window_seconds)
  if (span === 'Weekly') return 'Weekly'
  if (span) return `${fallbackLabel} · ${span}`
  return fallbackLabel
}

function parseCodexWindow(key, kind, label, raw, { clampPercent, resetMs, now }) {
  if (!raw || typeof raw !== 'object') return null
  if (typeof raw.used_percent !== 'number' || !Number.isFinite(raw.used_percent)) return null
  const percent = clampPercent(raw.used_percent)
  let resetsAtMs = resetMs(raw.reset_at)
  if (
    resetsAtMs === null &&
    typeof raw.reset_after_seconds === 'number' &&
    Number.isFinite(raw.reset_after_seconds) &&
    raw.reset_after_seconds > 0
  ) {
    resetsAtMs = now + raw.reset_after_seconds * 1000
  }
  const untouchedWindow =
    typeof raw.limit_window_seconds === 'number' &&
    typeof raw.reset_after_seconds === 'number' &&
    raw.reset_after_seconds >= raw.limit_window_seconds
  const active = kind === 'session' ? percent > 0 || (resetsAtMs !== null && resetsAtMs > now && !untouchedWindow) : true
  return {
    key,
    kind,
    label,
    percent,
    resetsAtMs,
    active,
    severity: 'normal',
  }
}

function parseAdditionalCodexLimits(entries, helpers) {
  if (!Array.isArray(entries)) return []
  const limits = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || !entry.rate_limit) continue
    const name = typeof entry.limit_name === 'string' && entry.limit_name.trim() ? entry.limit_name.trim() : null
    if (!name) continue
    const primary = entry.rate_limit.primary_window
    const secondary = entry.rate_limit.secondary_window
    const hasPrimary = Boolean(primary && typeof primary.used_percent === 'number' && Number.isFinite(primary.used_percent))
    const hasSecondary = Boolean(secondary && typeof secondary.used_percent === 'number' && Number.isFinite(secondary.used_percent))
    if (hasPrimary && hasSecondary) {
      const pSpan = codexWindowSpan(primary.limit_window_seconds) || 'Session'
      const sSpan = codexWindowSpan(secondary.limit_window_seconds) || 'Weekly'
      limits.push(parseCodexWindow(`additional:${name}:primary`, 'scoped', `${name} · ${pSpan}`, primary, helpers))
      limits.push(parseCodexWindow(`additional:${name}:secondary`, 'scoped', `${name} · ${sSpan}`, secondary, helpers))
    } else if (hasPrimary) {
      limits.push(parseCodexWindow(`additional:${name}`, 'scoped', name, primary, helpers))
    } else if (hasSecondary) {
      limits.push(parseCodexWindow(`additional:${name}`, 'scoped', name, secondary, helpers))
    }
  }
  return limits.filter(Boolean)
}

function parseCodexUsage(data, fallbackPlan, { clampPercent, resetMs, formatPlanName, now = Date.now() }) {
  const source = data && typeof data === 'object' ? data : {}
  const rateLimit = source.rate_limit && typeof source.rate_limit === 'object' ? source.rate_limit : {}
  const helpers = { clampPercent, resetMs, now }
  const limits = []

  const primary = parseCodexWindow(
    'session',
    'session',
    codexWindowLabel(rateLimit.primary_window, 'Session'),
    rateLimit.primary_window,
    helpers,
  )
  if (primary) limits.push(primary)

  const secondary = parseCodexWindow(
    'weekly',
    'weekly',
    codexWindowLabel(rateLimit.secondary_window, 'Weekly'),
    rateLimit.secondary_window,
    helpers,
  )
  if (secondary) limits.push(secondary)

  const codeReviewWindow = source.code_review_rate_limit && source.code_review_rate_limit.primary_window
  if (codeReviewWindow && typeof codeReviewWindow.used_percent === 'number' && codeReviewWindow.used_percent > 0) {
    const codeReview = parseCodexWindow('code_review', 'code_review', 'Code review', codeReviewWindow, helpers)
    if (codeReview) limits.push(codeReview)
  }

  for (const extra of parseAdditionalCodexLimits(source.additional_rate_limits, helpers)) {
    limits.push(extra)
  }

  const barLimit =
    limits.find((limit) => limit.kind === 'session') ||
    limits.find((limit) => limit.kind === 'weekly') ||
    limits[0] ||
    null

  return {
    id: 'codex',
    status: 'ok',
    plan: formatPlanName(source.plan_type) || fallbackPlan || null,
    barKind: barLimit ? barLimit.kind : 'session',
    barPercent: barLimit ? barLimit.percent : 0,
    barResetsAtMs: barLimit ? barLimit.resetsAtMs : null,
    limits,
    updatedAtMs: now,
  }
}

function createCodexFetcher({ fetchJson, clampPercent, resetMs, formatPlanName }) {
  return async function fetchCodexUsage({
    env = process.env,
    homedir = os.homedir(),
    fetchImpl = globalThis.fetch,
    now = Date.now,
  } = {}) {
    const auth = readCodexAuth(env, homedir)
    if (!auth) {
      return { id: 'codex', status: 'no_credentials', plan: null, barPercent: 0, limits: [], updatedAtMs: now() }
    }
    const accessToken =
      auth.tokens && typeof auth.tokens.access_token === 'string' && auth.tokens.access_token.trim()
        ? auth.tokens.access_token.trim()
        : null
    if (!accessToken) {
      const hasApiKey =
        auth.auth_mode === 'apikey' || (typeof auth.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY.trim().length > 0)
      return {
        id: 'codex',
        status: hasApiKey ? 'no_subscription' : 'no_credentials',
        plan: hasApiKey ? 'API key' : null,
        barPercent: 0,
        limits: [],
        updatedAtMs: now(),
      }
    }
    const plan = codexPlanFromAuth(auth, formatPlanName)
    if (isTokenExpired(accessToken, now())) {
      return { id: 'codex', status: 'expired', plan, barPercent: 0, limits: [], updatedAtMs: now() }
    }
    const headers = {
      Authorization: 'Bearer ' + accessToken,
      Accept: 'application/json',
      'User-Agent': 'alpine-shell',
    }
    const accountId = codexAccountId(auth)
    if (accountId) headers['ChatGPT-Account-Id'] = accountId

    const res = await fetchJson(CODEX_USAGE_URL, { headers }, fetchImpl)
    if (res.status === 429) {
      return {
        id: 'codex',
        status: 'rate_limited',
        retryAfterMs: res.retryAfterMs,
        plan,
        barPercent: 0,
        limits: [],
        updatedAtMs: now(),
      }
    }
    if (res.status === 401) {
      return { id: 'codex', status: 'expired', plan, barPercent: 0, limits: [], updatedAtMs: now() }
    }
    if (!res.ok || !res.data) {
      return {
        id: 'codex',
        status: res.status === 403 ? 'auth_error' : 'error',
        plan,
        barPercent: 0,
        limits: [],
        updatedAtMs: now(),
      }
    }
    return parseCodexUsage(res.data, plan, { clampPercent, resetMs, formatPlanName, now: now() })
  }
}

module.exports = {
  CODEX_USAGE_URL,
  codexAuthPath,
  readCodexAuth,
  decodeJwtPayload,
  codexPlanFromAuth,
  codexAccountId,
  parseCodexUsage,
  createCodexFetcher,
}
