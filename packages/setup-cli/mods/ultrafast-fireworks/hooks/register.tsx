import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { Run } from '../types'
import {
  BANNER_MS,
  bannerFrame,
  bannerRows,
  COLORS,
  MAX_ROWS,
  showsBanner,
} from './frames.mjs'
import {
  FEEDBACK_BANNER_HEADLINE,
  formatFeedbackRatedNotice,
  formatFeedbackSubmitError,
  resolveFeedbackActionHint,
} from './feedback.mjs'
import { createFeedbackHooks } from './feedback-hooks.mjs'
import type { FeedbackHost } from './feedback-hooks.mjs'
import { currentHelperKey, fetchBoostStatus, fireworksKeyFromEnv, hasConflictingApiKeyHelper, helperNodeCandidates, keyFingerprint, keyFromNexusHelper, mockOrigin, nexusKeyHelperArgv, sameHelperArgv, storedKeyHelperArgvCandidates, trustedWindowsDir } from './rewards.mjs'
import type { BoostStatus, HelperKeyCache } from './rewards.mjs'
import { abandonPlay, afterBoostCheck, confirmAutoModel, conversationSeen, frameDrawn, loadMarker, newSession, nextCheck, saveFailed, modelStatsLine, sessionEnded, sessionModel, startPlay, stopForModel, takeSave } from './session.mjs'
import type { SessionState } from './session.mjs'

const COMMAND = 'ultrafast-demo'
const RATE_COMMAND = 'rate'
// run-3: `rows` is back, for the sky above the banner.
const run = atom({ plugin: 'nexus-ultrafast', key: 'run' } as const, null, { shape: 'run-3' })
// Bumped on every frame; the band hook reads it, so each bump redraws it.
const tick = atom({ plugin: 'nexus-ultrafast', key: 'tick' } as const, 0)
// The activation this conversation has shown. In $.state rather than module
// memory, so a hot reload of the mod doesn't replay it; a /clear resets it.
const played = atom({ plugin: 'nexus-ultrafast', key: 'played' } as const, '')
// Dim prompt-footer tail hint when Feedback Mode is active on Nexus Auto.
const feedbackHint = atom({ plugin: 'nexus-ultrafast', key: 'feedbackHint' } as const, '')
const feedbackPrompt = atom(
  { plugin: 'nexus-ultrafast', key: 'feedbackPrompt' } as const,
  null,
  { shape: 'feedback-prompt-3' },
)

const DEFAULT_FPS = 20
const MAX_FPS = 60
const DEMO_STATUS = { reason: 'You sent 5M tokens!', hours: 5 }
// Ask the account's Ultra-fast status at most this often; a window lasts hours. Against
// a local mock, every few seconds, so trying the banner doesn't wait.
const BOOST_CHECK_MS = 2 * 60_000
const POLICY_CHECK_MS = 2 * 60_000
const MOCK_CHECK_MS = 5_000
// After the status route answers 404 (the account's gateway doesn't serve it
// yet), check far less often, so sessions don't keep asking for a route that
// isn't there.
const ROUTE_MISSING_CHECK_MS = 30 * 60_000
// Where the boost window is recorded for the Nexus status line's
// "ϟ Ultra-fast 100%, 5h 00m left" badge, relative to HOME.
const BOOST_FILE = '.nexus/ultrafast-boost.json'

type Stats = {
  fps: number
  ticks: number
  renders: number
  renderGaps: number[]
  lastRenderAt: number
  maxRows: number
  bodyColumns: number
  startedAt: number
}

type HelperReadEntry = {
  argv: string[]
  readOnly: boolean
  boundedTimeout: boolean
  result: ReturnType<typeof keyFromNexusHelper>
}

// The module's own variables start over on a hot reload; `run` in $.state
// does not, so a reload mid-play leaves at most one stale frame, which
// bannerFrame ends by itself once BANNER_MS has passed.
const local: {
  timer: Timer | null
  guard: Timer | null
  stats: Stats | null
  lastReport: string
  // How the last boost check ended, for `/ultrafast-demo stats`.
  lastCheck: string
  // The model the last check read ("" when Claude Code couldn't say) and
  // why, for `/ultrafast-demo stats`.
  lastModel: { model: string, why: string } | null
  // Whether the play running now was asked for with /ultrafast-demo: only
  // those end with the timing toast.
  demo: boolean
  lastBoostCheck: number
  // The wait before the next check: BOOST_CHECK_MS, or longer after a 404.
  checkInterval: number
  // The key's account ID, kept in memory only (never written), keyed by a
  // fingerprint of the key, so a check skips /verifyApiKey.
  account: { fingerprint?: string, accountId?: string }
  checking: boolean
  poll: Timer | null
  policyPoll: Timer | null
  // An activation that starts playing is recorded as played only once a
  // frame has actually been drawn, so one hidden behind a survey, or stopped
  // for leaving Auto before a frame drew, plays again.
  // This conversation's played marker (see session.mjs). `playedKey` is
  // loaded from, and saved to, the `played` atom.
  session: SessionState
  // The last status a check fetched, reused until the next one is due.
  lastStatus: { status: BoostStatus, fetchedAt: number, keyPrint: string } | null
  // The key Nexus's apiKeyHelper last printed, in memory only, with the
  // command that printed it, when, and why it printed none.
  helperKey: HelperKeyCache | null
  lastHelperKey: { argv: string[], key: string } | null
  helperRead: HelperReadEntry | null
} = {
  timer: null,
  guard: null,
  stats: null,
  lastReport: 'No play yet. Run /ultrafast-demo first.',
  lastCheck: 'No boost check yet.',
  lastModel: null,
  demo: false,
  lastBoostCheck: 0,
  checkInterval: BOOST_CHECK_MS,
  account: {},
  checking: false,
  poll: null,
  policyPoll: null,
  session: newSession(),
  lastStatus: null,
  helperKey: null,
  lastHelperKey: null,
  helperRead: null,
}

// Saves a play the render hook counted: $.state refuses writes while a
// render draws, so frameDrawn only marks it and this writes it afterwards.
async function savePlayed($: EngineInterface): Promise<void> {
  const key = takeSave(local.session)
  if (key === null) return
  try {
    await update($, played, () => key)
  } catch {
    // Try again next time; until then the in-memory marker stands.
    saveFailed(local.session)
  }
}

// Whether the boost check is off: the kill switch, or the CLI's test runs.
async function checkOff($: EngineInterface): Promise<boolean> {
  return (await $.env.get('NEXUS_ULTRAFAST_STATUS')) === '0' || (await $.env.get('NEXUS_TEST')) === '1'
}

// A new conversation in the same process (/clear, resume): stop any banner
// still running from the old one (a demo too, without its timing toast) and
// forget what it played. The cooldown stays: the next check replays a running
// boost from the last status fetched (see nextCheck), not a new request.
async function startOver($: EngineInterface): Promise<void> {
  if (local.timer || local.guard) await stop($, true)
  try {
    if (await read($, played)) await update($, played, () => '')
  } catch {
    // Keep the cleared marker due, so the next check neither reads back the
    // old conversation's key nor skips retrying the write.
    saveFailed(local.session)
  }
}

async function stop($: EngineInterface, quiet = false): Promise<void> {
  await savePlayed($)
  local.timer?.cancel()
  local.guard?.cancel()
  local.timer = null
  local.guard = null
  try {
    await update($, run, () => null)
  } catch {}
  const stats = local.stats
  if (stats) {
    local.stats = null
    local.lastReport = report(stats, await $.clock.now())
    // Timing numbers are for whoever ran the demo; a real activation ends quietly.
    if (local.demo && !quiet) $.ui.toast(local.lastReport, { timeoutMs: 8000 })
  }
}

async function play($: EngineInterface, status: Run['status'], fps: number, rows: number, demo = false, key = '', confirm?: () => Promise<boolean>): Promise<void> {
  await stop($)
  // The last word on an automatic play, as close to publishing it as it can
  // be: a switch away from Auto after this is a switch mid-banner, which the
  // next check stops.
  if (confirm && !(await confirm())) return
  local.demo = demo
  startPlay(local.session, key, demo)
  const startedAt = await $.clock.now()
  local.stats = {
    fps, ticks: 0, renders: 0, renderGaps: [], lastRenderAt: 0,
    maxRows: 0, bodyColumns: 0, startedAt,
  }
  await update($, run, () => ({ startedAt, fps, rows, status }))
  // Bounded twice over: the interval stops itself after the banner's frames,
  // and a one-shot guard stops it in any case shortly after.
  const maxTicks = Math.ceil((BANNER_MS / 1000) * fps) + 2
  let ticks = 0
  local.timer = $.clock.every(Math.max(1, Math.round(1000 / fps)), () => {
    ticks += 1
    if (local.stats) local.stats.ticks = ticks
    if (ticks > maxTicks) {
      stop($).catch(() => {})
      return
    }
    update($, tick, n => n + 1).catch(() => {})
    savePlayed($).catch(() => {})
  })
  local.guard = $.clock.after(BANNER_MS + 250, () => {
    stop($).catch(() => {})
  })
}

async function readSessionModel($: EngineInterface) {
  const modelRead: { why?: string } = {}
  const model = await sessionModel(() => $.session.model(), {
    after: (ms, fn) => $.clock.after(ms, fn),
    outcome: modelRead,
  })
  const result = { model, why: modelRead.why ?? '' }
  local.lastModel = result
  return result
}

// Asks the account's Ultra-fast status whether a window is running, and plays the banner for
// an activation this session has not played yet. One request chain at a
// time, at most once per BOOST_CHECK_MS (ROUTE_MISSING_CHECK_MS after a 404); called from hooks without being
// awaited, and never throws.
async function checkBoost($: EngineInterface): Promise<void> {
  if (local.checking) return
  // Set before the first await, so overlapping hooks never start a second
  // chain; the finally below clears it on every return.
  local.checking = true
  try {
    if (await checkOff($)) return
    // Another conversation in this process, seen by its session id: the
    // fallback for a /clear or resume whose session.end this mod didn't see.
    let conversation = ''
    try {
      conversation = await $.session.id()
    } catch {}
    if (conversationSeen(local.session, conversation)) await startOver($)
    // The main loop's model, read on every check whether or not a boost is
    // on (the person can switch it with /model or Desktop's picker): only
    // Nexus Auto plays. A Claude Code that can't say counts as no model, so
    // no banner. Bounded like the boost fetch: a read that never answers
    // must not hold `checking` and stop every later check.
    const { model, why } = await readSessionModel($)
    // Left Auto while the banner runs: end it now rather than finish the play.
    if (stopForModel({ playing: Boolean(local.timer), demo: local.demo, model, why })) {
      abandonPlay(local.session)
      await stop($, true)
    }
    const mockUrl = await $.env.get('NEXUS_ULTRAFAST_MOCK_URL')
    const interval = mockOrigin(mockUrl) ? MOCK_CHECK_MS : local.checkInterval
    const now = await $.clock.now()
    // The key `nexus claude on` wrote into the user's own settings, or the
    // one Nexus's apiKeyHelper there prints: never a project's, so a
    // repository can't swap in a key of its own. Read on every check, so a
    // cached status is only reused for the key that fetched it.
    const user = await $.settings.read({ source: 'user' })
    const { key, helperOutcome } = await userKey($, user, now)
    const keyPrint = keyFingerprint(key, mockUrl)
    // Another key, or none: the last account's boost is never replayed.
    if (local.lastStatus && local.lastStatus.keyPrint !== keyPrint) local.lastStatus = null
    const due = nextCheck({ now, lastCheck: local.lastBoostCheck, interval, keyPrint, last: local.lastStatus })
    if (!due.fetch) {
      if (due.status) await decideAndPlay($, due.status, model, now, due.fetchedAt, false)
      return
    }
    local.lastBoostCheck = now
    const outcome: { text?: string, status?: number } = {}
    const status = await fetchBoostStatus({
      fetch: (url, init) => $.http.fetch(url, init),
      key,
      mockUrl,
      now,
      outcome,
      cache: local.account,
      // $.http.fetch has no deadline of its own: without this, one request
      // that never answers would hold `checking` forever and stop every
      // later check.
      after: (ms, fn) => $.clock.after(ms, fn),
    })
    local.checkInterval = outcome.status === 404 ? ROUTE_MISSING_CHECK_MS : BOOST_CHECK_MS
    // A helper that broke reads differently from no key at all.
    const checkText = !key && helperOutcome ? helperOutcome : outcome.text
    local.lastCheck = `${new Date(now).toISOString()}: ${checkText ?? 'no answer'}`
    if (!status) return
    local.lastStatus = { status, fetchedAt: now, keyPrint }
    await decideAndPlay($, status, model, now, now, true)
  } catch {
    // No answer: the next check tries again.
  } finally {
    local.checking = false
  }
}

function hasOwnEnvKeyIgnoreCase(obj: unknown, key: string): boolean {
  if (!obj || typeof obj !== 'object') return false
  const record = obj as Record<string, unknown>
  if (Object.hasOwn(record, key) && record[key] !== undefined) return true
  const target = key.toLowerCase()
  for (const ownKey of Object.keys(record)) {
    if (ownKey.toLowerCase() === target && record[ownKey] !== undefined) return true
  }
  return false
}

function readOwnEnvStringIgnoreCase(obj: unknown, key: string): string {
  if (!obj || typeof obj !== 'object') return ''
  const record = obj as Record<string, unknown>
  if (Object.hasOwn(record, key) && typeof record[key] === 'string') {
    return record[key].trim()
  }
  const target = key.toLowerCase()
  for (const ownKey of Object.keys(record)) {
    if (ownKey.toLowerCase() === target && typeof record[ownKey] === 'string') {
      return (record[ownKey] as string).trim()
    }
  }
  return ''
}

async function readUntrustedSettings($: EngineInterface): Promise<{
  project: { env?: unknown } | null
  localSettings: { env?: unknown } | null
  untrustedFailed: boolean
}> {
  let untrustedFailed = false
  const [project, localSettings] = await Promise.all([
    Promise.resolve()
      .then(() => $.settings.read({ source: 'project' }))
      .then(value => value ?? null)
      .catch(() => {
        untrustedFailed = true
        return null
      }),
    Promise.resolve()
      .then(() => $.settings.read({ source: 'local' }))
      .then(value => value ?? null)
      .catch(() => {
        untrustedFailed = true
        return null
      }),
  ])
  return { project, localSettings, untrustedFailed }
}

async function readTrustedFallbackHome($: EngineInterface, user: { env?: unknown } | null | undefined): Promise<string> {
  const { project, localSettings, untrustedFailed } = await readUntrustedSettings($)
  const untainted = (key: string) => (
    !untrustedFailed
    && !hasOwnEnvKeyIgnoreCase(project?.env, key)
    && !hasOwnEnvKeyIgnoreCase(localSettings?.env, key)
  )
  if (untainted('HOME')) {
    try {
      const value = (await $.env.get('HOME'))?.trim() ?? ''
      if (value) return value
    } catch {}
  }
  const userHome = readOwnEnvStringIgnoreCase(user?.env, 'HOME')
  if (userHome) return userHome
  if (untainted('USERPROFILE')) {
    try {
      const value = (await $.env.get('USERPROFILE'))?.trim() ?? ''
      if (value) return value
    } catch {}
  }
  return readOwnEnvStringIgnoreCase(user?.env, 'USERPROFILE')
}

type HelperReadWait = {
  timedOut: boolean
  failed: boolean
  value: Awaited<ReturnType<typeof keyFromNexusHelper>> | null
}

async function awaitHelperRead(
  $: EngineInterface,
  pending: HelperReadEntry,
  timeoutMs: number | undefined,
): Promise<HelperReadWait> {
  if (timeoutMs === undefined) {
    try {
      return { timedOut: false, failed: false, value: await pending.result }
    } catch {
      return { timedOut: false, failed: true, value: null }
    }
  }
  if (!(timeoutMs > 0)) {
    return { timedOut: true, failed: false, value: null }
  }
  return new Promise((resolve) => {
    let settled = false
    let timer: Timer | null = null
    const finish = (outcome: HelperReadWait) => {
      if (settled) return
      settled = true
      try {
        timer?.cancel()
      } catch {}
      resolve(outcome)
    }
    try {
      timer = $.clock.after(timeoutMs, () => finish({ timedOut: true, failed: false, value: null }))
    } catch {
      finish({ timedOut: true, failed: false, value: null })
      return
    }
    pending.result.then(
      (value) => finish({ timedOut: false, failed: false, value }),
      () => finish({ timedOut: false, failed: true, value: null }),
    )
  })
}

function startHelperRead(
  $: EngineInterface,
  helperArgv: string[],
  now: number,
  options?: { timeoutMs?: number, readOnly?: boolean },
): HelperReadEntry {
  const readOnly = Boolean(options?.readOnly)
  const boundedTimeout = options?.timeoutMs !== undefined
  const entry: HelperReadEntry = {
    argv: helperArgv,
    readOnly,
    boundedTimeout,
    result: keyFromNexusHelper({
      run: (args, init) => $.process.run(args, init),
      argv: helperArgv,
      nodes: () => existingNodes($, helperArgv),
      now,
      ...(boundedTimeout
        ? {
          timeoutMs: options?.timeoutMs,
          clock: () => $.clock.now(),
          after: (ms, fn) => $.clock.after(ms, fn),
        }
        : {}),
      readOnly,
    }),
  }
  local.helperRead = entry
  entry.result.then(({ key, cache }) => {
    if (local.helperRead !== entry) return
    if (key) {
      local.helperKey = cache
      local.lastHelperKey = { argv: cache.argv, key }
    } else if (!entry.readOnly && !entry.boundedTimeout) {
      local.helperKey = cache
      if (!sameHelperArgv(local.lastHelperKey?.argv ?? null, cache.argv)) {
        local.lastHelperKey = null
      }
    }
    local.helperRead = null
  }, () => {
    if (local.helperRead === entry) local.helperRead = null
  }).catch(() => {
    if (local.helperRead === entry) local.helperRead = null
  })
  return entry
}

// The Fireworks key for a check: the one in the user's settings env, else
// what Nexus's export prints, run from the user's apiKeyHelper with no shell
// (keyFromNexusHelper, reused for five minutes). "" when there is neither,
// with why the helper gave none for `/ultrafast-demo stats`.
async function userKey(
  $: EngineInterface,
  user: { env?: unknown, apiKeyHelper?: unknown, hooks?: unknown } | null | undefined,
  now: number,
  maxAgeMs?: number,
  options?: { timeoutMs?: number, readOnly?: boolean, cache?: boolean, storedFallback?: boolean, home?: string },
): Promise<{ key: string, helperOutcome: string }> {
  const allowCache = options?.cache !== false
  const inSettings = fireworksKeyFromEnv(user?.env)
  if (inSettings) {
    if (allowCache) {
      local.lastHelperKey = null
      local.helperRead = null
    }
    return { key: inSettings, helperOutcome: '' }
  }
  let helperArgv = nexusKeyHelperArgv(user)
  let usingStoredFallback = false
  if (!helperArgv) {
    if (allowCache) {
      local.lastHelperKey = null
      local.helperRead = null
    }
    if (!options?.storedFallback || hasConflictingApiKeyHelper(user)) {
      return { key: '', helperOutcome: '' }
    }
    let pluginRoot = ''
    try {
      const root = $.plugin.root
      if (typeof root === 'string') pluginRoot = root
    } catch {}
    const fallbackHome = options?.home !== undefined
      ? options.home
      : await readTrustedFallbackHome($, user)
    let candidateArgv: string[] | null = null
    let posixScriptFallback: string[] | null = null
    let sawMissingNode = false
    for (const candidate of storedKeyHelperArgvCandidates({
      pluginRoot,
      home: fallbackHome,
      settings: user,
    })) {
      const script = candidate[1] ?? ''
      let scriptExists = false
      try {
        scriptExists = Boolean(script) && await $.fs.exists(script)
      } catch {}
      if (!scriptExists) continue
      const node = candidate[0] ?? ''
      if (!node) {
        candidateArgv = candidate
        break
      }
      let nodeExists = false
      try {
        nodeExists = await $.fs.exists(node)
      } catch {}
      if (nodeExists) {
        candidateArgv = candidate
        break
      }
      sawMissingNode = true
      // On POSIX, helperNodeCandidates still appends nvm/fnm/system Nodes; keep
      // the first fallback to preserve pluginRoot > rate hook > plugin-dir
      // priority if no later candidate has an existing Node. Windows keeps its
      // fixed Node path when candidate[0] is non-empty.
      if (!posixScriptFallback && !/^[A-Za-z]:\\/u.test(node)) {
        posixScriptFallback = candidate
      }
    }
    candidateArgv ??= posixScriptFallback
    if (!candidateArgv) {
      if (sawMissingNode && options?.timeoutMs !== undefined && !(options.timeoutMs > 0)) {
        return { key: '', helperOutcome: "Nexus's key helper didn't finish" }
      }
      return {
        key: '',
        helperOutcome: sawMissingNode ? "no Node.js found to run Nexus's key helper" : '',
      }
    }
    helperArgv = candidateArgv
    usingStoredFallback = true
  }
  if (!usingStoredFallback && allowCache && local.lastHelperKey && !sameHelperArgv(local.lastHelperKey.argv, helperArgv)) {
    local.lastHelperKey = null
  }
  const cached = usingStoredFallback ? null : currentHelperKey(local.helperKey, helperArgv, now, maxAgeMs)
  if (cached) return { key: cached.key, helperOutcome: cached.outcome }
  const wantReadOnly = usingStoredFallback ? true : Boolean(options?.readOnly)
  const timeoutMs = options?.timeoutMs
  if (timeoutMs !== undefined && !(timeoutMs > 0)) {
    return { key: '', helperOutcome: "Nexus's key helper didn't finish" }
  }
  if (usingStoredFallback || !allowCache) {
    const { key, outcome } = await keyFromNexusHelper({
      run: (args, init) => $.process.run(args, init),
      argv: helperArgv,
      nodes: () => existingNodes($, helperArgv, user),
      now,
      ...(timeoutMs !== undefined
        ? {
          timeoutMs,
          clock: () => $.clock.now(),
          after: (ms, fn) => $.clock.after(ms, fn),
        }
        : {}),
      maxAgeMs,
      readOnly: wantReadOnly,
    })
    return { key, helperOutcome: outcome }
  }
  // Policy/boost checks and /rate can start together; share one in-flight run
  // for the same helper while keeping timeoutMs caller-bounded and avoiding
  // caching a read-only/bounded failure over a writable check.
  const existing = local.helperRead
  const reused = Boolean(existing && sameHelperArgv(existing.argv, helperArgv))
  let pending = reused && existing
    ? existing
    : startHelperRead($, helperArgv, now, { timeoutMs, readOnly: wantReadOnly })
  let waited = await awaitHelperRead($, pending, reused ? timeoutMs : undefined)
  if (waited.timedOut) {
    return { key: '', helperOutcome: "Nexus's key helper didn't finish" }
  }
  const helperFailed = { key: '', outcome: "Nexus's key helper failed", cache: null }
  let resolved = waited.failed || !waited.value ? helperFailed : waited.value
  if (!resolved.key && (pending.readOnly || pending.boundedTimeout) && !wantReadOnly && timeoutMs === undefined) {
    const retryExisting = local.helperRead
    if (retryExisting && sameHelperArgv(retryExisting.argv, helperArgv) && !retryExisting.readOnly && !retryExisting.boundedTimeout) {
      waited = await awaitHelperRead($, retryExisting, undefined)
      resolved = waited.failed || !waited.value ? helperFailed : waited.value
    } else if (!retryExisting) {
      pending = startHelperRead($, helperArgv, now, { readOnly: false })
      waited = await awaitHelperRead($, pending, undefined)
      resolved = waited.failed || !waited.value ? helperFailed : waited.value
    }
  }
  return { key: resolved.key, helperOutcome: resolved.outcome }
}

async function listDirNames($: EngineInterface, dir: string): Promise<string[]> {
  try {
    const entries: unknown = await $.fs.list(dir)
    return (Array.isArray(entries) ? entries : [])
      .map((entry) => (typeof entry === 'string' ? entry : String((entry as { name?: unknown })?.name ?? '')))
      .filter(Boolean)
  } catch {
    return []
  }
}

// The helper's own Node, then the other Nodes in places only the user writes
// (helperNodeCandidates), that exist, in that order; keyFromNexusHelper tries
// them in turn. Empty when none is there.
async function existingNodes(
  $: EngineInterface,
  helperArgv: string[],
  user?: { env?: unknown } | null,
): Promise<string[]> {
  const homeAt = helperArgv.indexOf('--home')
  const home = homeAt > 0 ? helperArgv[homeAt + 1] ?? '' : ''
  const isWindowsFallback = !helperArgv[0] && /^[A-Za-z]:\\/u.test(helperArgv[1] ?? '')
  let candidates: string[]
  if (isWindowsFallback) {
    const { project, localSettings, untrustedFailed } = await readUntrustedSettings($)
    const untainted = (key: string) => (
      !untrustedFailed
      && !hasOwnEnvKeyIgnoreCase(project?.env, key)
      && !hasOwnEnvKeyIgnoreCase(localSettings?.env, key)
    )
    const readWinEnv = async (key: string, readVar: () => Promise<string | undefined>): Promise<string> => {
      if (untainted(key)) {
        try {
          const value = (await readVar())?.trim() ?? ''
          if (value) return value
        } catch {}
      }
      return readOwnEnvStringIgnoreCase(user?.env, key)
    }
    const [programW6432, programFiles, programFilesX86, localAppData, appData] = await Promise.all([
      readWinEnv('ProgramW6432', () => $.env.get('ProgramW6432')),
      readWinEnv('ProgramFiles', () => $.env.get('ProgramFiles')),
      readWinEnv('ProgramFiles(x86)', () => $.env.get('ProgramFiles(x86)')),
      readWinEnv('LOCALAPPDATA', () => $.env.get('LOCALAPPDATA')),
      readWinEnv('APPDATA', () => $.env.get('APPDATA')),
    ])
    const winHome = trustedWindowsDir(home)
    const nvmLocalDir = trustedWindowsDir(localAppData) || (winHome ? `${winHome}\\AppData\\Local` : '')
    const nvmRoamingDir = trustedWindowsDir(appData) || (winHome ? `${winHome}\\AppData\\Roaming` : '')
    const [localNvmVersions, roamingNvmVersions] = await Promise.all([
      nvmLocalDir ? listDirNames($, `${nvmLocalDir}\\nvm`) : Promise.resolve([]),
      nvmRoamingDir && nvmRoamingDir.toLowerCase() !== nvmLocalDir.toLowerCase()
        ? listDirNames($, `${nvmRoamingDir}\\nvm`)
        : Promise.resolve([]),
    ])
    candidates = helperNodeCandidates(helperArgv, {
      programFiles: [programW6432, programFiles, programFilesX86],
      localAppData,
      appData,
      localNvmVersions,
      roamingNvmVersions,
    })
  } else {
    const nvmVersions = home && !/^[A-Za-z]:\\/u.test(home)
      ? await listDirNames($, `${home}/.nvm/versions/node`)
      : []
    candidates = helperNodeCandidates(helperArgv, { nvmVersions })
  }
  const found: string[] = []
  for (const candidate of candidates) {
    try {
      if (await $.fs.exists(candidate)) found.push(candidate)
    } catch {}
  }
  return found
}

// After a check: write the record the status line badge reads (only for a
// status fetched now), and play the banner if this conversation hasn't.
async function decideAndPlay($: EngineInterface, status: BoostStatus, model: string, now: number, fetchedAt: number, fetched: boolean): Promise<void> {
  await savePlayed($)
  loadMarker(local.session, await read($, played))
  const { record, play: toPlay, key } = afterBoostCheck(local.session, {
    status,
    entrypoint: await $.env.get('CLAUDE_CODE_ENTRYPOINT'),
    model,
    now,
    fetchedAt,
    demoRunning: local.demo && Boolean(local.timer),
  })
  if (fetched) {
    // The status line shows the boost's time left from this record; it
    // never asks the network itself. HOME, or USERPROFILE where HOME isn't
    // set (Windows), as the status line reads it.
    const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE'))
    if (home) $.fs.write(`${home}/${BOOST_FILE}`, JSON.stringify(record)).catch(() => {})
  }
  // A demo may have started while this check ran: don't cut it short.
  if (!toPlay || (local.demo && local.timer)) return
  await play(
    $,
    { reason: String(toPlay.reason ?? ''), expiresAt: toPlay.expiresAt ?? null },
    DEFAULT_FPS,
    MAX_ROWS,
    false,
    key,
    // Re-read right before the banner is published, not before setup.
    () => confirmAutoModel(() => readSessionModel($)),
  )
}

// Claude Code's static scanner forbids passing `$` across module boundaries or
// probing `$.noun` as a value; wrap every `$` capability as direct literal
// calls inside this module-local helper before handing them to feedback-hooks.
function feedbackHost($: EngineInterface): FeedbackHost {
  return {
    readHint: () => read($, feedbackHint),
    writeHint: value => update($, feedbackHint, () => value),
    readPrompt: () => read($, feedbackPrompt),
    writePrompt: value => update($, feedbackPrompt, () => value),
    readSessionModel: () => readSessionModel($),
    userKey: (user, now, purpose, options) => userKey(
      $,
      user,
      now,
      purpose === 'policy' ? POLICY_CHECK_MS : 0,
      {
        timeoutMs: options?.timeoutMs,
        readOnly: options?.readOnly ?? (purpose === 'rating'),
        cache: options?.cache,
        storedFallback: options?.storedFallback ?? (purpose === 'rating'),
        home: options?.home,
      },
    ),
    cachedHelperKey: (user, now) => {
      const argv = nexusKeyHelperArgv(user)
      const current = currentHelperKey(local.helperKey, argv, now)
      if (current?.key) return current.key
      const last = local.lastHelperKey
      return last && sameHelperArgv(last.argv, argv) ? last.key : ''
    },
    env: {
      nexusTest: () => $.env.get('NEXUS_TEST'),
      entrypoint: () => $.env.get('CLAUDE_CODE_ENTRYPOINT'),
      ratings: () => $.env.get('NEXUS_RATINGS'),
      rateReminder: () => $.env.get('NEXUS_RATE_REMINDER'),
      cooldownMin: () => $.env.get('NEXUS_FEEDBACK_COOLDOWN_MIN'),
      anthropicModel: () => $.env.get('ANTHROPIC_MODEL'),
      anthropicCustomHeaders: () => $.env.get('ANTHROPIC_CUSTOM_HEADERS'),
      anthropicApiKey: () => $.env.get('ANTHROPIC_API_KEY'),
      anthropicAuthToken: () => $.env.get('ANTHROPIC_AUTH_TOKEN'),
      gatewayUrl: () => $.env.get('NEXUS_GATEWAY_URL'),
      home: () => $.env.get('HOME'),
      userProfile: () => $.env.get('USERPROFILE'),
      claudeConfigDir: () => $.env.get('CLAUDE_CONFIG_DIR'),
      mockUrl: () => $.env.get('NEXUS_ULTRAFAST_MOCK_URL'),
    },
    fs: {
      read: path => $.fs.read(path),
      write: (path, data, options) => (
        options?.ifVersion !== undefined
          ? $.fs.write(path, data, { ifVersion: options.ifVersion })
          : $.fs.write(path, data)
      ),
      stat: path => $.fs.stat(path),
      rename: (from, to) => $.fs.rename(from, to),
      remove: (path, options) => (
        options?.ifVersion !== undefined
          ? $.fs.remove(path, { ifVersion: options.ifVersion })
          : $.fs.remove(path)
      ),
      exists: path => $.fs.exists(path),
    },
    session: {
      id: () => $.session.id(),
      cwd: () => $.session.cwd(),
      root: () => $.session.root(),
    },
    settings: {
      readUser: () => $.settings.read({ source: 'user' }),
      readProject: () => $.settings.read({ source: 'project' }),
      readLocal: () => $.settings.read({ source: 'local' }),
      readFlag: () => $.settings.read({ source: 'flag' }),
      readPolicy: () => $.settings.read({ source: 'policy' }),
    },
    clock: {
      now: () => $.clock.now(),
      after: (ms, fn) => $.clock.after(ms, fn),
      every: (ms, fn) => $.clock.every(ms, fn),
    },
    http: {
      fetch: (url, init) => $.http.fetch(url, init),
    },
    prompt: {
      fill: text => $.prompt.fill({ text, mode: 'replace' }),
    },
    ui: {
      invalidateRender: () => $.ui.invalidate('ui.render'),
    },
    log: message => {
      try {
        $.ui.log(message, { to: 'debug' })
      } catch {}
    },
  }
}

const feedback = createFeedbackHooks({
  isBannerTimerActive: () => Boolean(local.timer),
})

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    try {
      await feedback.onSessionStart(feedbackHost($))
      feedback.refreshPolicy(feedbackHost($)).catch(() => {})
      local.policyPoll?.cancel()
      local.policyPoll = null
      let mock: string | null = null
      try {
        mock = mockOrigin(await $.env.get('NEXUS_ULTRAFAST_MOCK_URL'))
      } catch {}
      local.policyPoll = $.clock.every(mock ? MOCK_CHECK_MS : POLICY_CHECK_MS, () => {
        feedback.refreshPolicy(feedbackHost($)).catch(() => {})
      })
    } catch {}
    await $.command.register({
      name: COMMAND,
      description: 'Play the Ultra-fast activation banner',
      argumentHint: '[fps] [rows] | stats | stop',
    })
    checkBoost($).catch(() => {})
    // Idle sessions see a new boost too; checkBoost keeps its own pace.
    try {
      local.poll?.cancel()
      local.poll = null
      local.poll = $.clock.every(MOCK_CHECK_MS, () => {
        checkBoost($).catch(() => {})
      })
    } catch {}
    return next(e)
  })

  // A /clear or a resume ends the conversation but keeps the process, with
  // no session.start after it: start the new one over (see startOver).
  on('session.end', ($, e, next) => {
    try {
      if (sessionEnded(local.session, e.reason)) {
        checkOff($)
          .then(off => (off ? undefined : startOver($)))
          .catch(() => {})
      }
      feedback.onSessionEnd(feedbackHost($), e).catch(() => {})
    } catch {}
    return next(e)
  })

  // Intercept bare 1/2/0 (and Enter on them) before prompt.submit so pressing
  // Enter faster than the 400ms pause never leaks digits into chat or triggers
  // hook-blocked transcript notices.
  on('prompt.edit', ($, e, next) => (
    feedback.onPromptEdit(feedbackHost($), e, next)
  ))

  on('prompt.change', ($, e, next) => (
    feedback.onPromptChange(feedbackHost($), e, next)
  ))

  on('ui.key', { component: 'Prompt', action: 'chat:submit' }, ($, e, next) => (
    feedback.onPromptSubmitKey(feedbackHost($), e, next)
  ))

  // Cancel armed 400ms hotkey timers on navigation/modifier keys without hooking single printable chars.
  on('ui.key', { component: 'Prompt', key: /[\s\S]{2}/ }, ($, e, next) => (
    feedback.onPromptSubmitKey(feedbackHost($), e, next)
  ))
  on('ui.key', { component: 'Prompt', ctrl: true }, ($, e, next) => (
    feedback.onPromptSubmitKey(feedbackHost($), e, next)
  ))
  on('ui.key', { component: 'Prompt', meta: true }, ($, e, next) => (
    feedback.onPromptSubmitKey(feedbackHost($), e, next)
  ))

  on('prompt.submit', ($, e, next) => {
    feedback.onPromptSubmit(feedbackHost($), e).catch(() => {})
    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    feedback.onTurnComplete(feedbackHost($), e).catch(() => {})
    return next(e)
  })

  // Intercept Nexus's /rate ahead of UserPromptSubmit so the composer clears
  // cleanly instead of handing the blocked command back into the input box.
  on('command.run', { command: RATE_COMMAND }, ($, e, next) => (
    feedback.onRateCommand(feedbackHost($), e, next)
  ))

  on('command.run', { command: COMMAND }, async ($, e) => {
    const args = e.args.trim().split(/\s+/).filter(Boolean)
    if (args[0] === 'stats') {
      const model = local.lastModel === null ? 'Session model: not read yet.' : modelStatsLine(local.lastModel.model, local.lastModel.why)
      return { text: `${local.lastReport}\nLast boost check: ${local.lastCheck}\n${model}` }
    }
    if (args[0] === 'stop') {
      await stop($)
      return { text: 'Stopped.' }
    }
    const fps = clampInt(args[0], 1, MAX_FPS, DEFAULT_FPS)
    const rows = clampInt(args[1], 2, MAX_ROWS, MAX_ROWS)
    const now = await $.clock.now()
    await play($, { reason: DEMO_STATUS.reason, expiresAt: now + DEMO_STATUS.hours * 3_600_000 }, fps, rows, true)
    return { text: `Ultra-fast banner: ${fps} fps, up to ${rows} rows.` }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    try {
      const current = await read($, run)
      await read($, tick)
      const prompt = await read($, feedbackPrompt)
      const hasSurvey = Boolean(e.props.hasSurvey)
      const isCollapsed = Boolean(e.props.isCollapsed)
      const isWorking = Boolean(e.props.isWorking)
      let frame: ReturnType<typeof bannerFrame> = null
      let bannerNow = 0
      if (!hasSurvey && current) {
        bannerNow = await $.clock.now()
        const elapsedMs = bannerNow - current.startedAt
        frame = bannerFrame({
          elapsedMs,
          columns: e.props.bodyColumns,
          rows: bannerRows(e.props.maxRows, current.rows),
          status: current.status,
          now: bannerNow,
        })
      }
      const visiblePrompt = prompt
      const { collapsedPending, customRateOverride, hasDraft } = feedback.onAbovePromptRender(feedbackHost($), {
        hasSurvey,
        isCollapsed,
        isWorking,
        bannerShowing: Boolean(frame),
        promptStatus: visiblePrompt?.status ?? null,
        prompt: visiblePrompt,
      })
      if (hasSurvey) return next(e)
      if (frame) {
        // Only marks the play: a render can't write $.state (see savePlayed).
        frameDrawn(local.session, local.demo)
        const stats = local.stats
        if (stats) {
          stats.renders += 1
          if (stats.lastRenderAt) stats.renderGaps.push(bannerNow - stats.lastRenderAt)
          stats.lastRenderAt = bannerNow
          stats.maxRows = e.props.maxRows
          stats.bodyColumns = e.props.bodyColumns
        }
        const { Box, Text } = $.ui.resolve(e)
        return (
          <Box flexDirection="column">
            {frame.map(runs => (
              <Text wrap="truncate-end">
                {runs.length === 0
                  ? ' '
                  : runs.map(r => (
                      <Text
                        color={toneColor(r.tone)}
                        bold={r.bold}
                      >
                        {r.text}
                      </Text>
                    ))}
              </Text>
            ))}
          </Box>
        )
      }
      if (!visiblePrompt && !e.props.isWorking && collapsedPending) {
        const { Box, Text } = $.ui.resolve(e)
        return (
          <Box flexDirection="column">
            <Text wrap="truncate-end" color={COLORS.amber ?? undefined} bold>
              {`  ${FEEDBACK_BANNER_HEADLINE}`}
            </Text>
          </Box>
        )
      }
      if (!visiblePrompt || e.props.isWorking) return next(e)
      const { Box, Text, Button } = $.ui.resolve(e)
      if (visiblePrompt.status === 'submitting') {
        return (
          <Box flexDirection="column">
            <Text wrap="truncate-end" color={COLORS.dim ?? undefined}>
              {'  Saving rating...'}
            </Text>
          </Box>
        )
      }
      if (visiblePrompt.status === 'rated') {
        return (
          <Box flexDirection="column">
            <Text wrap="truncate-end" color="#34d399" bold>
              {`  ${formatFeedbackRatedNotice(visiblePrompt.grade)}`}
            </Text>
          </Box>
        )
      }
      if (visiblePrompt.status === 'error') {
        return (
          <Box flexDirection="column">
            <Text wrap="truncate-end" color={COLORS.amber ?? undefined}>
              {`  ${visiblePrompt.message || formatFeedbackSubmitError(null, { allowRateCommand: !customRateOverride })}`}
            </Text>
          </Box>
        )
      }
      if (visiblePrompt.status !== 'remind') return next(e)
      const press = (action: 'good' | 'bad' | 'dismiss') => () =>
        feedback.handleAction(feedbackHost($), visiblePrompt.sessionId, action)
      const actionHint = resolveFeedbackActionHint({
        status: visiblePrompt.status,
        maxRows: e.props.maxRows,
        columns: e.props.bodyColumns,
        hasDraft,
      })
      if (e.props.maxRows < 2) {
        return (
          <Box flexDirection="row" columnGap={2} paddingLeft={2}>
            <Text color={COLORS.amber ?? undefined} bold>{'✦ Rate Auto:'}</Text>
            <Button key="rate-good" plain label="[1] Good" onPress={press('good')}>
              [<Text color="#afd7ff">1</Text>] Good
            </Button>
            <Button key="rate-bad" plain label="[2] Bad" onPress={press('bad')}>
              [<Text color="#afd7ff">2</Text>] Bad
            </Button>
            <Button key="rate-dismiss" plain role="dismiss" label="[0] Dismiss" onPress={press('dismiss')}>
              [<Text color="#afd7ff">0</Text>] Dismiss
            </Button>
            {actionHint ? (
              <Text wrap="truncate-end" color={COLORS.dim ?? undefined}>{actionHint}</Text>
            ) : null}
          </Box>
        )
      }
      return (
        <Box flexDirection="column">
          <Text wrap="truncate-end" color={COLORS.amber ?? undefined} bold>
            {`  ${FEEDBACK_BANNER_HEADLINE}`}
          </Text>
          <Box flexDirection="row" columnGap={3} paddingLeft={2}>
            <Button key="rate-good" plain label="[1] Good" onPress={press('good')}>
              [<Text color="#afd7ff">1</Text>] Good
            </Button>
            <Button key="rate-bad" plain label="[2] Bad" onPress={press('bad')}>
              [<Text color="#afd7ff">2</Text>] Bad
            </Button>
            <Button key="rate-dismiss" plain role="dismiss" label="[0] Dismiss" onPress={press('dismiss')}>
              [<Text color="#afd7ff">0</Text>] Dismiss
            </Button>
            {actionHint ? (
              <Text wrap="truncate-end" color={COLORS.dim ?? undefined}>{actionHint}</Text>
            ) : null}
          </Box>
        </Box>
      )
    } catch {
      return next(e)
    }
  })

  on('ui.render', { component: 'PromptHint' }, ($, e, next) => (
    feedback.onPromptHintRender({ readHint: () => read($, feedbackHint) }, e, next)
  ))
}

// A named tone's color, or the tone itself when it is already a hex color
// (the logo's gradient columns); null and unknown tones take the terminal's.
function toneColor(tone: string | null): string | undefined {
  if (!tone) return undefined
  if (tone.startsWith('#')) return tone
  return COLORS[tone] ?? undefined
}

function clampInt(raw: string | undefined, min: number, max: number, fallback: number): number {
  const n = Number.parseInt(raw ?? '', 10)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

function report(s: Stats, endedAt: number): string {
  // Rate over the frames actually drawn: first render to last.
  const seconds = Math.max(0.001, ((s.lastRenderAt || endedAt) - s.startedAt) / 1000)
  const gaps = [...s.renderGaps].sort((a, b) => a - b)
  const p95 = gaps.length ? gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * 0.95))] : 0
  const max = gaps.length ? gaps[gaps.length - 1] : 0
  return [
    `asked ${s.fps} fps`,
    `band maxRows ${s.maxRows}, ${s.bodyColumns} cols`,
    `${s.ticks} ticks, ${s.renders} renders in ${seconds.toFixed(1)}s = ${(s.renders / seconds).toFixed(1)} fps`,
    `gap p95 ${p95}ms, max ${max}ms`,
  ].join('; ')
}
