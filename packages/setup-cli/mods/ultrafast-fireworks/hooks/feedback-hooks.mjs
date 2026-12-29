import {
  FEEDBACK_CONFIG_FILE,
  FEEDBACK_ERROR_FLASH_MS,
  FEEDBACK_HOTKEY_PAUSE_MS,
  FEEDBACK_PROMPT_HINT,
  FEEDBACK_RATED_FLASH_MS,
  FEEDBACK_STATE_FILE,
  FEEDBACK_SUBMIT_TIMEOUT_MS,
  FEEDBACK_WATCH_INTERVAL_MS,
  FEEDBACK_WATCH_MAX_MS,
  RATE_USAGE_MESSAGE,
  bumpFeedbackGeneration,
  claimAndPersistFeedbackPrompt,
  evaluateActiveFeedbackNudge,
  feedbackConversationSeen,
  feedbackSessionEnded,
  formatFeedbackSubmitError,
  formatRateCommandKeyError,
  formatRateCommandSubmitMessage,
  isCountableFeedbackTurn,
  isFeedbackBannerSuppressed,
  isFeedbackSilencedByEnv,
  isNexusRateCommandActive,
  isValidRateSessionId,
  markFsRenameSupported,
  newFeedbackLifecycle,
  newFeedbackSession,
  normalizeFeedbackGatewayUrl,
  normalizeFeedbackPolicyGatewayUrl,
  parseFeedbackHotkeyAction,
  parseRateArgs,
  persistModFeedbackDismissed,
  persistModFeedbackRated,
  readModFeedbackPolicy,
  readModFeedbackSettings,
  readModFeedbackSettingsSnapshot,
  readModFeedbackState,
  readModStoredFeedbackPolicy,
  recordAbovePromptRender,
  refreshModFeedbackNudgePublishedAt,
  refreshModFeedbackPolicy,
  resetFeedbackSurveyCounter,
  resolveFeedbackModelIsAuto,
  revertModFeedbackNudgeClaim,
  samePolicyEntry,
  shouldClearBannerOnPromptSubmit,
  shouldKeepFeedbackPolicy,
  showsFeedbackPrompt,
  submitFeedbackRating,
} from './feedback.mjs'
import { feedbackPolicyScope } from './feedback-policy.mjs'
import {
  FIREWORKS_GATEWAY_URL,
  MOCK_API_KEY,
  fireworksKeyFromEnv,
  mockOrigin,
  nexusKeyHelperArgv,
} from './rewards.mjs'
import { isMissingApiCallError } from './session.mjs'

function safeAsync(fn, fallback) {
  try {
    return Promise.resolve(fn()).catch(() => fallback)
  } catch {
    return Promise.resolve(fallback)
  }
}

function findOwnEnvKey(env, name) {
  if (!env || typeof env !== 'object') return null
  if (Object.hasOwn(env, name) && env[name] !== undefined) return name
  const target = name.toLowerCase()
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === target && env[key] !== undefined) return key
  }
  return null
}

function hasOwnEnvKey(env, name) {
  return findOwnEnvKey(env, name) !== null
}

function readOwnEnvString(env, name) {
  const key = findOwnEnvKey(env, name)
  return key !== null && typeof env[key] === 'string' ? env[key] : ''
}

const FEEDBACK_DISMISS_PERSIST_TIMEOUT_MS = 2_500

function sleepWithClock(host, ms) {
  return new Promise(resolve => {
    try {
      host.clock.after(ms, resolve)
    } catch {
      resolve()
    }
  })
}

function runWithClockTimeout(host, ms, fn) {
  return new Promise(resolve => {
    let settled = false
    let timedOut = false
    let timer
    const finish = result => {
      if (settled) return
      settled = true
      try {
        timer?.cancel?.()
      } catch {}
      resolve(result)
    }
    try {
      if (typeof host?.clock?.after !== 'function') {
        finish({ ok: false, timedOut: false, error: new Error('timer unavailable') })
        return
      }
      timer = host.clock.after(ms, () => {
        timedOut = true
        finish({ ok: false, timedOut: true })
      })
    } catch (error) {
      finish({ ok: false, timedOut: false, error })
      return
    }
    Promise.resolve()
      .then(() => fn(() => timedOut))
      .then(
        value => finish({ ok: true, timedOut: false, value }),
        error => finish({ ok: false, timedOut: false, error }),
      )
  })
}

async function readSessionId(host) {
  try {
    return String((await host.session.id()) ?? '').trim()
  } catch {
    return ''
  }
}

function formatLogError(error, secret = '') {
  const code = typeof error?.code === 'string' ? error.code : ''
  const message = error instanceof Error ? error.message : String(error ?? '')
  let formatted = [code, message]
    .map(part => String(part).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim())
    .filter(Boolean)
    .join(': ') || 'unknown error'
  const trimmedSecret = typeof secret === 'string' ? secret.trim() : ''
  if (trimmedSecret) {
    formatted = formatted.replaceAll(trimmedSecret, '[redacted]')
  }
  return formatted
}

function logDebug(host, message) {
  if (!host) return
  try {
    host.log?.(message)
  } catch {}
}

function parseResolvedRatingKey(resolved) {
  if (typeof resolved === 'string') {
    return { key: resolved.trim(), helperOutcome: '' }
  }
  return {
    key: String(resolved?.key ?? '').trim(),
    helperOutcome: String(resolved?.helperOutcome ?? ''),
  }
}

// Resolve rating keys strictly from loopback mock, a pre-validated trusted key,
// or user/trusted settings via host.userKey — never from untrusted $.env.
async function resolveRatingKey(
  host,
  {
    now,
    mock = null,
    gatewayUrl = FIREWORKS_GATEWAY_URL,
    user,
    directKey = '',
    deadline,
    readOnly = true,
    cache = true,
    home,
  },
) {
  if (mock) {
    return { key: MOCK_API_KEY, gatewayUrl: mock, helperOutcome: '', timedOut: false }
  }
  if (directKey) {
    return { key: directKey, gatewayUrl, helperOutcome: '', timedOut: false }
  }
  const settings = user === undefined
    ? await safeAsync(() => host.settings.readUser(), null)
    : user
  if (deadline === undefined) {
    const resolved = await host.userKey(settings, now, 'rating')
    return { ...parseResolvedRatingKey(resolved), gatewayUrl, timedOut: false }
  }
  const keyBudget = deadline - (await host.clock.now())
  if (keyBudget <= 0) {
    return { key: '', gatewayUrl, helperOutcome: '', timedOut: true }
  }
  const keyRace = await runWithClockTimeout(
    host,
    keyBudget,
    () => host.userKey(settings, now, 'rating', {
      timeoutMs: keyBudget,
      readOnly,
      cache,
      ...(home !== undefined ? { home } : {}),
    }),
  )
  if (keyRace.timedOut) {
    return { key: '', gatewayUrl, helperOutcome: '', timedOut: true }
  }
  if (!keyRace.ok) {
    return { key: '', gatewayUrl, helperOutcome: "Nexus's key helper didn't finish", timedOut: false }
  }
  return { ...parseResolvedRatingKey(keyRace.value), gatewayUrl, timedOut: false }
}

export function createFeedbackHooks({
  isBannerTimerActive = () => false,
  random = Math.random,
} = {}) {
  const state = {
    feedback: newFeedbackSession(random),
    lifecycle: newFeedbackLifecycle(),
    checking: false,
    submitting: false,
    dismissing: false,
    account: {},
    watch: null,
    watchPending: null,
    clear: null,
    pendingTimer: null,
    pendingCommit: null,
    hotkeyTimer: null,
    renderedPrompt: null,
    draftText: '',
    draftTyped: false,
    watchStartedAt: 0,
  }
  let fsRenameSupport = null
  let refreshing = false
  let refreshPromise = null
  let pendingRefresh = false
  let pendingRefreshHost = null
  let hintRevision = 0
  let claimRevision = 0
  let promptWriteRevision = 0
  let promptWriteChain = Promise.resolve()
  let draftTypedPrompt = null
  const USER_PROMPT_ORIGINS = new Set(['composer', 'sdk', 'bridge'])
  const policyAccount = {}
  const MAX_FORCE_OFF_SCOPES = 32
  const MAX_SUPERSEDED_DISK_ENTRIES = 8
  const forceOffByScope = new Map()

  function rememberForceOff(fingerprint, entry, supersededCandidates = []) {
    if (!fingerprint || !entry) return
    const previous = forceOffByScope.get(fingerprint)
    const superseded = previous?.superseded ? [...previous.superseded] : []
    for (const candidate of supersededCandidates) {
      if (!candidate || candidate.mode === 'FORCE_OFF') continue
      if (!superseded.some(item => samePolicyEntry(item, candidate))) {
        superseded.push(candidate)
      }
    }
    while (superseded.length > MAX_SUPERSEDED_DISK_ENTRIES) {
      superseded.shift()
    }
    forceOffByScope.delete(fingerprint)
    forceOffByScope.set(fingerprint, { entry, superseded })
    while (forceOffByScope.size > MAX_FORCE_OFF_SCOPES) {
      const oldest = forceOffByScope.keys().next().value
      if (oldest === undefined) break
      forceOffByScope.delete(oldest)
    }
  }

  function isSupersededDiskEntry(floor, policy) {
    return Boolean(
      floor?.superseded?.some(entry => samePolicyEntry(entry, policy)),
    )
  }

  function canLiftScopeFloor(floor, policy, now) {
    return Boolean(
      floor?.entry
      && policy
      && policy.mode !== 'FORCE_OFF'
      && policy.fetchedAt <= now
      && !shouldKeepFeedbackPolicy(floor.entry, policy, now)
      && !isSupersededDiskEntry(floor, policy),
    )
  }

  function resolveScopeFloor(scope, policy, now) {
    if (!scope) return false
    const floor = forceOffByScope.get(scope.fingerprint)
    if (!floor) return false
    if (policy?.mode === 'FORCE_OFF') {
      if (!shouldKeepFeedbackPolicy(floor.entry, policy, now)) {
        rememberForceOff(scope.fingerprint, policy)
      }
      return true
    }
    if (canLiftScopeFloor(floor, policy, now)) {
      forceOffByScope.delete(scope.fingerprint)
      return false
    }
    if (policy && shouldKeepFeedbackPolicy(floor.entry, policy, now) && !isSupersededDiskEntry(floor, policy)) {
      rememberForceOff(scope.fingerprint, floor.entry, [policy])
    }
    return true
  }

  function feedbackFs(host) {
    const fs = host.fs
    if (!fs || typeof fs !== 'object') return fs
    if (fsRenameSupport === false) {
      return { ...fs, rename: undefined }
    }
    if (fsRenameSupport === true) {
      markFsRenameSupported(fs, true)
      return fs
    }
    if (typeof fs.rename !== 'function') return fs
    return {
      ...fs,
      async rename(from, to) {
        try {
          const result = await fs.rename(from, to)
          fsRenameSupport = true
          return result
        } catch (error) {
          fsRenameSupport = !isMissingApiCallError(error, 'rename')
          throw error
        }
      },
    }
  }

  function stopTimers() {
    state.watch?.cancel()
    state.watch = null
    state.watchPending = null
    state.clear?.cancel()
    state.clear = null
    state.pendingTimer?.cancel()
    state.pendingTimer = null
    state.hotkeyTimer?.cancel()
    state.hotkeyTimer = null
    state.watchStartedAt = 0
  }

  function setPendingNudge(host, next) {
    const hadPending = Boolean(state.lifecycle.pendingNudge)
    const hasPending = Boolean(next)
    state.lifecycle.pendingNudge = next
    if (state.lifecycle.isCollapsed && hadPending !== hasPending) {
      invalidateRender(host)
    }
  }

  function bumpGeneration(host) {
    const hadPending = Boolean(state.lifecycle.pendingNudge)
    const nextGeneration = bumpFeedbackGeneration(state.lifecycle)
    if (state.lifecycle.isCollapsed && hadPending) {
      invalidateRender(host)
    }
    return nextGeneration
  }

  function writePrompt(host, value) {
    const rev = ++promptWriteRevision
    const run = promptWriteChain.then(async () => {
      if (rev !== promptWriteRevision) return
      await host.writePrompt(value)
    })
    promptWriteChain = run.catch(() => {})
    return run
  }

  function clearDraftTyped() {
    state.draftTyped = false
    draftTypedPrompt = null
  }

  async function clearBanner(host) {
    const rev = ++promptWriteRevision
    stopTimers()
    state.renderedPrompt = null
    clearDraftTyped()
    state.lifecycle.activePromptId = 0
    state.lifecycle.renderedPromptId = 0
    try {
      await promptWriteChain
      if (rev !== promptWriteRevision) return
      if (!(await host.readPrompt()) || rev !== promptWriteRevision) return
      const run = promptWriteChain.then(async () => {
        if (rev !== promptWriteRevision) return
        await host.writePrompt(null)
      })
      promptWriteChain = run.catch(() => {})
      await run
    } catch {}
  }

  async function setHint(host, nextHint) {
    try {
      if ((await host.readHint()) !== nextHint) {
        await host.writeHint(nextHint)
      }
    } catch {}
  }

  // Reuse the current helper result without spawning a process or keeping a second, stale key cache.
  async function effectiveSettings(
    host,
    home,
    user,
    { userReadFailed = false, gatewayUrl = FIREWORKS_GATEWAY_URL, key, allowMock = true } = {},
  ) {
    if (user === undefined) {
      try {
        user = await host.settings.readUser()
      } catch {
        user = null
        userReadFailed = true
      }
    }
    const mock = allowMock ? mockOrigin(await safeAsync(() => host.env.mockUrl(), '')) : null
    const now = await host.clock.now()
    const explicitKey = typeof key === 'string' ? key.trim() : ''
    const envKey = explicitKey || fireworksKeyFromEnv(user?.env)
    const hasHelper = !envKey && Boolean(nexusKeyHelperArgv(user))
    const realKey = envKey || (hasHelper ? (host.cachedHelperKey?.(user, now) || '') : '')
    const failClosed = async () => {
      const settings = await readModFeedbackSettings(host.fs, `${home}/${FEEDBACK_CONFIG_FILE}`, null, now)
      return { ...settings, enabled: false }
    }
    if ((hasHelper && !realKey) || userReadFailed) return failClosed()
    const policyGateway = normalizeFeedbackPolicyGatewayUrl(gatewayUrl)
    const realScope = realKey
      ? await safeAsync(() => feedbackPolicyScope(home, policyGateway, realKey), null)
      : null
    if (realKey && !realScope) return failClosed()
    if (mock) {
      const mockScope = await safeAsync(() => feedbackPolicyScope(home, mock, MOCK_API_KEY), null)
      if (!mockScope) return failClosed()
      const {
        settings,
        policy: mockDiskPolicy,
        blockPolicy: realDiskPolicy,
      } = await readModFeedbackSettingsSnapshot(
        host.fs,
        `${home}/${FEEDBACK_CONFIG_FILE}`,
        mockScope,
        now,
        realScope,
      )
      const realBlocked = resolveScopeFloor(realScope, realDiskPolicy, now)
      const mockBlocked = resolveScopeFloor(mockScope, mockDiskPolicy, now)
      if (realBlocked || mockBlocked) {
        return { ...settings, enabled: false }
      }
      return settings
    }
    const {
      settings,
      policy: realDiskPolicy,
    } = await readModFeedbackSettingsSnapshot(
      host.fs,
      `${home}/${FEEDBACK_CONFIG_FILE}`,
      realScope,
      now,
    )
    if (resolveScopeFloor(realScope, realDiskPolicy, now)) {
      return { ...settings, enabled: false }
    }
    return settings
  }

  async function runRefreshPolicyOnce(host) {
    if ((await host.env.nexusTest()) === '1' || !showsFeedbackPrompt(await host.env.entrypoint())) return
    if (isFeedbackSilencedByEnv({
      NEXUS_RATINGS: await host.env.ratings(),
      NEXUS_RATE_REMINDER: await host.env.rateReminder(),
    })) return
    const home = (await host.env.home()) || (await host.env.userProfile())
    if (!home) return
    const mock = mockOrigin(await host.env.mockUrl())
    const gatewayUrl = mock || FIREWORKS_GATEWAY_URL
    const user = await host.settings.readUser()
    const now = await host.clock.now()
    let key = ''
    if (mock) {
      const envKey = fireworksKeyFromEnv(user?.env)
      const hasHelper = !envKey && Boolean(nexusKeyHelperArgv(user))
      const realKey = envKey || (
        hasHelper
          ? (await safeAsync(() => host.userKey(user, now, 'policy'), null))?.key?.trim() || ''
          : ''
      )
      if (hasHelper && !realKey) {
        await refreshHint(host)
        return
      }
      const realScope = realKey
        ? await safeAsync(() => feedbackPolicyScope(home, FIREWORKS_GATEWAY_URL, realKey), null)
        : null
      if (realKey && !realScope) {
        await refreshHint(host)
        return
      }
      const realPolicy = realScope ? await readModFeedbackPolicy(host.fs, realScope, now) : null
      const realBlocked = resolveScopeFloor(realScope, realPolicy, now)
      if (realPolicy?.mode === 'FORCE_OFF' || realBlocked) {
        await refreshHint(host)
        return
      }
      key = MOCK_API_KEY
    } else {
      key = (await host.userKey(user, now, 'policy')).key.trim()
    }
    const scope = await feedbackPolicyScope(home, gatewayUrl, key)
    if (!scope) {
      await refreshHint(host)
      return
    }
    const preDiskPolicy = await readModStoredFeedbackPolicy(host.fs, scope)
    const refreshed = await refreshModFeedbackPolicy(
      { ...host, fs: feedbackFs(host) },
      {
        gatewayUrl,
        key,
        scope,
        mock,
        account: policyAccount,
        home,
      },
    )
    const postRefreshNow = await safeAsync(() => host.clock.now(), refreshed?.fetchedAt ?? now)
    if (refreshed?.mode === 'FORCE_OFF') {
      const postDiskPolicy = await readModStoredFeedbackPolicy(host.fs, scope)
      const superseded = []
      if (preDiskPolicy && preDiskPolicy.mode !== 'FORCE_OFF') {
        superseded.push(preDiskPolicy)
      }
      if (
        postDiskPolicy
        && postDiskPolicy.mode !== 'FORCE_OFF'
        && (
          samePolicyEntry(preDiskPolicy, postDiskPolicy)
          || shouldKeepFeedbackPolicy(refreshed, postDiskPolicy, postRefreshNow)
        )
      ) {
        superseded.push(postDiskPolicy)
      }
      const existingFloor = forceOffByScope.get(scope.fingerprint)
      if (!existingFloor || !shouldKeepFeedbackPolicy(existingFloor.entry, refreshed, postRefreshNow)) {
        rememberForceOff(scope.fingerprint, refreshed, superseded)
      } else if (superseded.length > 0) {
        rememberForceOff(scope.fingerprint, existingFloor.entry, superseded)
      }
    } else if (refreshed) {
      resolveScopeFloor(scope, refreshed, postRefreshNow)
    }
    await refreshHint(host)
  }

  function refreshPolicy(host) {
    if (refreshing) {
      pendingRefresh = true
      pendingRefreshHost = host
      return refreshPromise
    }
    refreshing = true
    let currentHost = host
    refreshPromise = (async () => {
      try {
        do {
          pendingRefresh = false
          pendingRefreshHost = null
          try {
            await runRefreshPolicyOnce(currentHost)
          } catch (error) {
            // A later poll retries without blocking the session or changing the local choice.
            logDebug(currentHost, `feedback policy refresh failed: ${formatLogError(error)}`)
          }
          currentHost = pendingRefreshHost
        } while (pendingRefresh)
      } finally {
        refreshing = false
        refreshPromise = null
        pendingRefresh = false
        pendingRefreshHost = null
      }
    })()
    return refreshPromise
  }

  async function resolveEligibility(host) {
    if ((await host.env.nexusTest()) === '1') return null
    const entrypoint = await host.env.entrypoint()
    if (!showsFeedbackPrompt(entrypoint)) return null
    const env = {
      NEXUS_RATINGS: await host.env.ratings(),
      NEXUS_RATE_REMINDER: await host.env.rateReminder(),
      NEXUS_FEEDBACK_COOLDOWN_MIN: await host.env.cooldownMin(),
      ANTHROPIC_MODEL: await host.env.anthropicModel(),
    }
    if (isFeedbackSilencedByEnv(env)) return null
    const home = (await host.env.home()) || (await host.env.userProfile())
    if (!home) return null
    const { model, why } = await host.readSessionModel()
    let userReadFailed = false
    const [user, project, localSettings, claudeConfigDir, cwd, root] = await Promise.all([
      Promise.resolve()
        .then(() => host.settings.readUser())
        .then(value => value ?? null)
        .catch(() => {
          userReadFailed = true
          return null
        }),
      safeAsync(() => host.settings.readProject(), null),
      safeAsync(() => host.settings.readLocal(), null),
      safeAsync(() => host.env.claudeConfigDir(), ''),
      safeAsync(() => host.session.cwd(), ''),
      safeAsync(() => host.session.root(), ''),
    ])
    const settings = await effectiveSettings(host, home, user, { userReadFailed })
    const userSettingsModel = typeof user?.model === 'string' ? user.model : ''
    const userEnv = user?.env
    const userEnvModel = typeof userEnv?.ANTHROPIC_MODEL === 'string' ? userEnv.ANTHROPIC_MODEL : ''
    const isAuto = resolveFeedbackModelIsAuto({
      model,
      why,
      userSettingsModel,
      envModel: env.ANTHROPIC_MODEL || userEnvModel,
    })
    const allowRateCommand = await isNexusRateCommandActive({
      fs: host.fs,
      userSettings: user,
      projectSettings: project,
      localSettings,
      home,
      claudeConfigDir: claudeConfigDir ?? '',
      cwd: typeof cwd === 'string' ? cwd : '',
      root: typeof root === 'string' ? root : '',
    })
    return { home, env, settings, isAuto, allowRateCommand }
  }

  async function refreshHint(host) {
    const generation = state.lifecycle.generation
    const revision = ++hintRevision
    try {
      const eligible = await resolveEligibility(host)
      if (state.lifecycle.generation !== generation || revision !== hintRevision) return
      state.lifecycle.customRateOverride = eligible ? !eligible.allowRateCommand : false
      if (!eligible?.settings.enabled) {
        const abandoned = state.lifecycle.pendingNudge
        setPendingNudge(host, null)
        state.pendingTimer?.cancel()
        state.pendingTimer = null
        await abandonPendingClaim(host, abandoned)
        const active = await safeAsync(() => host.readPrompt(), null)
        if (state.lifecycle.generation !== generation || revision !== hintRevision) return
        if (
          state.watch
          || state.renderedPrompt
          || active?.status === 'remind'
          || (!active && state.lifecycle.activePromptId > 0)
        ) {
          await clearBanner(host)
          if (state.lifecycle.generation !== generation || revision !== hintRevision) return
        }
      }
      await setHint(
        host,
        eligible?.isAuto && eligible.settings.enabled && eligible.allowRateCommand ? FEEDBACK_PROMPT_HINT : '',
      )
    } catch {}
  }

  function watchPrompt(
    host,
    home,
    sessionId,
    startedAt,
    generation,
    { ratedSince = startedAt } = {},
  ) {
    stopTimers()
    state.watchStartedAt = startedAt

    let timer
    timer = host.clock.every(FEEDBACK_WATCH_INTERVAL_MS, () => {
      if (state.watch !== timer || state.watchPending) return
      const tick = (async () => {
        try {
          if (state.lifecycle.generation !== generation || state.watch !== timer) {
            timer.cancel()
            return
          }
          const now = await host.clock.now()
          if (state.lifecycle.generation !== generation || state.watch !== timer) {
            timer.cancel()
            return
          }
          if (now - state.watchStartedAt >= FEEDBACK_WATCH_MAX_MS) {
            stopTimers()
            return
          }
          const cfg = await effectiveSettings(host, home)
          if (state.lifecycle.generation !== generation || state.watch !== timer) {
            timer.cancel()
            return
          }
          if (!cfg.enabled) {
            await clearBanner(host)
            if (state.lifecycle.generation === generation) {
              await setHint(host, '')
            }
            return
          }
          const feedbackState = await readModFeedbackState(host.fs, `${home}/${FEEDBACK_STATE_FILE}`)
          if (state.lifecycle.generation !== generation || state.watch !== timer) {
            timer.cancel()
            return
          }
          const entry = feedbackState.sessions[sessionId]
          if (entry && entry.ratedAt >= ratedSince) {
            stopTimers()
            const active = await host.readPrompt()
            if (active?.sessionId !== sessionId || state.lifecycle.generation !== generation) return
            const rated = { sessionId, status: 'rated', grade: entry.grade }
            await writePrompt(host, rated)
            state.clear = host.clock.after(FEEDBACK_RATED_FLASH_MS, () => {
              void clearBanner(host)
            })
          }
        } catch {}
      })().finally(() => {
        if (state.watchPending === tick) state.watchPending = null
      })
      state.watchPending = tick
    })
    state.watch = timer
  }

  async function handleAction(host, sessionId, action) {
    if (action === 'dismiss') {
      if (state.submitting || state.dismissing) return
      state.dismissing = true
      try {
        bumpGeneration(host)
        await clearBanner(host)
        const result = await runWithClockTimeout(host, FEEDBACK_DISMISS_PERSIST_TIMEOUT_MS, async isTimedOut => {
          if ((await host.env.nexusTest()) === '1' || isTimedOut()) return true
          if (!showsFeedbackPrompt(await host.env.entrypoint()) || isTimedOut()) return true
          if (isFeedbackSilencedByEnv({
            NEXUS_RATINGS: await host.env.ratings(),
            NEXUS_RATE_REMINDER: await host.env.rateReminder(),
          }) || isTimedOut()) return true
          const home = (await host.env.home()) || (await host.env.userProfile())
          if (!home || isTimedOut()) return true
          const settings = await effectiveSettings(host, home)
          if (!settings.enabled || isTimedOut()) return true
          const now = await host.clock.now()
          if (isTimedOut()) return true
          return persistModFeedbackDismissed({
            fs: feedbackFs(host),
            home,
            now,
            clock: () => host.clock.now(),
            sleep: ms => sleepWithClock(host, ms),
          })
        })
        if (result.timedOut) {
          logDebug(host, 'feedback dismiss persistence timed out')
        } else if (!result.ok) {
          logDebug(host, `feedback dismiss persistence failed: ${formatLogError(result.error)}`)
        } else if (!result.value) {
          logDebug(host, 'feedback dismiss persistence failed: state not updated')
        }
      } finally {
        state.dismissing = false
      }
      return
    }
    if (state.submitting || state.dismissing) return
    const generation = state.lifecycle.generation
    state.submitting = true
    state.renderedPrompt = null
    stopTimers()
    try {
      const submitting = { sessionId, status: 'submitting', grade: action }
      await writePrompt(host, submitting)
      const now = await host.clock.now()
      const home = (await host.env.home()) || (await host.env.userProfile())
      const mock = mockOrigin(await host.env.mockUrl())
      const { key, gatewayUrl } = await resolveRatingKey(host, { now, mock })
      const result = await submitFeedbackRating({
        fetch: (url, init) => host.http.fetch(url, init),
        key,
        sessionId,
        grade: action,
        gatewayUrl,
        allowLoopback: Boolean(mock),
        now,
        clock: () => host.clock.now(),
        cache: state.account,
        after: (ms, fn) => host.clock.after(ms, fn),
      })
      if (result.ok) {
        if (home) {
          try {
            await persistModFeedbackRated({
              fs: feedbackFs(host),
              home,
              sessionId,
              grade: action,
              now,
              clock: () => host.clock.now(),
              sleep: ms => sleepWithClock(host, ms),
            })
          } catch {}
        }
        if (state.lifecycle.generation !== generation) return
        const active = await host.readPrompt()
        if (active?.sessionId !== sessionId) return
        const rated = { sessionId, status: 'rated', grade: action }
        await writePrompt(host, rated)
        state.clear = host.clock.after(FEEDBACK_RATED_FLASH_MS, () => {
          void clearBanner(host)
        })
        return
      }
      if (state.lifecycle.generation !== generation) return
      const active = await host.readPrompt()
      if (active?.sessionId !== sessionId) return
      const failed = {
        sessionId,
        status: 'error',
        message: formatFeedbackSubmitError(result, {
          allowRateCommand: !state.lifecycle.customRateOverride,
        }),
      }
      await writePrompt(host, failed)
      state.clear = host.clock.after(FEEDBACK_ERROR_FLASH_MS, () => {
        void clearBanner(host)
      })
    } catch {
      try {
        if (state.lifecycle.generation !== generation) return
        const active = await host.readPrompt()
        if (active?.sessionId !== sessionId) return
        const failed = {
          sessionId,
          status: 'error',
          message: formatFeedbackSubmitError(null, {
            allowRateCommand: !state.lifecycle.customRateOverride,
          }),
        }
        await writePrompt(host, failed)
        state.clear = host.clock.after(FEEDBACK_ERROR_FLASH_MS, () => {
          void clearBanner(host)
        })
      } catch {}
    } finally {
      state.submitting = false
    }
  }

  function isPendingValid(pending) {
    if (!pending || state.dismissing) return false
    if (state.lifecycle.generation !== pending.generation) return false
    if (pending.claimRevision !== undefined && pending.claimRevision !== claimRevision) return false
    return true
  }

  function stateWithoutUnrevertedClaim(feedbackState, claim) {
    if (!claim?.claimedAt || !claim.previousState || !claim.persistedState) {
      return feedbackState
    }
    if (feedbackState.lastNudgedAt !== claim.claimedAt) {
      return feedbackState
    }
    const prev = claim.previousState
    const persisted = claim.persistedState
    const sessionId = typeof claim.sessionId === 'string' ? claim.sessionId : ''
    const sessions = { ...feedbackState.sessions }
    if (
      sessionId
      && Object.hasOwn(sessions, sessionId)
      && sessions[sessionId].nudgedAt === claim.claimedAt
    ) {
      const prevSession = Object.hasOwn(prev.sessions, sessionId) ? prev.sessions[sessionId] : null
      if (prevSession) {
        sessions[sessionId] = { ...sessions[sessionId], nudgedAt: prevSession.nudgedAt }
      } else if (sessions[sessionId].ratedAt === 0 && !sessions[sessionId].grade) {
        delete sessions[sessionId]
      } else {
        sessions[sessionId] = { ...sessions[sessionId], nudgedAt: 0 }
      }
    }
    const samePacing = feedbackState.consecutiveIgnored === persisted.consecutiveIgnored
      && feedbackState.backoffUntil === persisted.backoffUntil
    return {
      ratedTimestamps: feedbackState.ratedTimestamps,
      consecutiveIgnored: samePacing ? prev.consecutiveIgnored : feedbackState.consecutiveIgnored,
      backoffUntil: samePacing ? prev.backoffUntil : feedbackState.backoffUntil,
      lastNudgedAt: prev.lastNudgedAt,
      sessions,
    }
  }

  async function revertClaimRecord(host, home, claim, { lockOptions, quiet = false } = {}) {
    if (!claim || !home) return true
    const reverted = await revertModFeedbackNudgeClaim({
      fs: feedbackFs(host),
      home,
      claim,
      clock: () => host.clock.now(),
      sleep: ms => sleepWithClock(host, ms),
      lockOptions,
    })
    if (!reverted && !quiet) {
      logDebug(host, 'feedback reminder claim rollback failed: state not reverted')
    }
    return reverted
  }

  function abandonPendingClaim(host, pending) {
    if (!pending?.claim || state.dismissing) return Promise.resolve()
    return revertClaimRecord(host, pending.home, pending.claim, {
      lockOptions: { waitMs: 0 },
      quiet: true,
    }).then(() => undefined, () => {})
  }

  async function canStashPendingNudge(host, pending, preloadedSettings = null) {
    if (!isPendingValid(pending)) return false
    const settings = preloadedSettings ?? await effectiveSettings(host, pending.home)
    if (!settings?.enabled) return false
    const feedbackState = await readModFeedbackState(host.fs, `${pending.home}/${FEEDBACK_STATE_FILE}`)
    const evalNow = await host.clock.now()
    if (!isPendingValid(pending)) return false
    const existingEntry = feedbackState.sessions[pending.conversation]
    if (existingEntry && pending.checkStartedAt > 0 && existingEntry.ratedAt >= pending.checkStartedAt) {
      return false
    }
    const effectiveState = pending.claim
      ? stateWithoutUnrevertedClaim(feedbackState, pending.claim)
      : feedbackState
    const decision = evaluateActiveFeedbackNudge({
      settings,
      state: effectiveState,
      sessionId: pending.conversation,
      isAutoSession: true,
      completedTurns: state.feedback.turnsSinceSurvey,
      minTurns: state.feedback.nextSurveyTurns,
      now: evalNow,
      env: pending.env,
    })
    return Boolean(decision.shouldNudge)
  }

  async function requeueSuppressedPending(host, pending) {
    if (!isPendingValid(pending) || state.lifecycle.pendingNudge) {
      if (pending?.claim && state.lifecycle.pendingNudge !== pending) {
        await abandonPendingClaim(host, pending)
      }
      return false
    }
    const eligible = await canStashPendingNudge(host, pending)
    if (!eligible || !isPendingValid(pending) || state.lifecycle.pendingNudge) {
      if (pending?.claim && state.lifecycle.pendingNudge !== pending) {
        await abandonPendingClaim(host, pending)
      }
      return false
    }
    setPendingNudge(host, pending)
    if (!isFeedbackBannerSuppressed(state.lifecycle, { timerActive: isBannerTimerActive() })) {
      schedulePendingCommit(host)
    }
    return true
  }

  async function publishClaimed(host, rawPending) {
    const pending = rawPending.claimRevision === undefined
      ? { ...rawPending, claimRevision }
      : rawPending
    const revertClaim = async (claim) => {
      if (!claim) return true
      return revertClaimRecord(host, pending.home, claim)
    }
    const deferPendingWithRollback = async (claim) => {
      if (!isPendingValid(pending)) {
        if (!state.dismissing && claim) await revertClaim(claim)
        return
      }
      const reverted = await revertClaim(claim)
      if (!isPendingValid(pending)) return
      const nextPending = reverted
        ? { ...pending, claim: undefined }
        : { ...pending, claim }
      await requeueSuppressedPending(host, nextPending)
    }

    if (!isPendingValid(pending)) {
      if (!state.dismissing && pending.claim) await revertClaim(pending.claim)
      return
    }
    if (isFeedbackBannerSuppressed(state.lifecycle, { timerActive: isBannerTimerActive() })) {
      await requeueSuppressedPending(host, pending)
      return
    }
    try {
      const currentStatus = (await host.readPrompt())?.status
      if (currentStatus === 'remind') {
        if (!state.dismissing && pending.claim) await revertClaim(pending.claim)
        return
      }
    } catch {}
    if (!isPendingValid(pending)) {
      if (!state.dismissing && pending.claim) await revertClaim(pending.claim)
      return
    }
    if (isFeedbackBannerSuppressed(state.lifecycle, { timerActive: isBannerTimerActive() })) {
      await requeueSuppressedPending(host, pending)
      return
    }

    let outcome = null
    if (pending.claim) {
      const liveSessionId = await readSessionId(host)
      if (!isPendingValid(pending)) {
        if (!state.dismissing) await revertClaim(pending.claim)
        return
      }
      if (!liveSessionId || liveSessionId !== pending.conversation) {
        await revertClaim(pending.claim)
        return
      }
      const freshSettings = await effectiveSettings(host, pending.home)
      const freshState = await readModFeedbackState(host.fs, `${pending.home}/${FEEDBACK_STATE_FILE}`)
      const currentNow = await host.clock.now()
      if (!isPendingValid(pending)) {
        if (!state.dismissing) await revertClaim(pending.claim)
        return
      }
      if (!freshSettings.enabled) {
        if (pending.settingsEnabledAtStart) await setHint(host, '')
        await revertClaim(pending.claim)
        return
      }
      const existingEntry = freshState.sessions[pending.conversation]
      if (existingEntry && pending.checkStartedAt > 0 && existingEntry.ratedAt >= pending.checkStartedAt) {
        await revertClaim(pending.claim)
        return
      }
      if (freshState.lastNudgedAt === pending.claim.claimedAt) {
        const decision = evaluateActiveFeedbackNudge({
          settings: freshSettings,
          state: stateWithoutUnrevertedClaim(freshState, pending.claim),
          sessionId: pending.conversation,
          isAutoSession: true,
          completedTurns: state.feedback.turnsSinceSurvey,
          minTurns: state.feedback.nextSurveyTurns,
          now: currentNow,
          env: pending.env,
        })
        if (!decision.shouldNudge) {
          await revertClaim(pending.claim)
          return
        }
        outcome = {
          kind: 'remind',
          persisted: true,
          settingsEnabled: freshSettings.enabled,
          now: pending.claim.claimedAt,
          claim: pending.claim,
        }
      }
    }

    if (!outcome) {
      outcome = await claimAndPersistFeedbackPrompt({
        fs: feedbackFs(host),
        home: pending.home,
        env: pending.env,
        conversation: pending.conversation,
        generation: pending.generation,
        lifecycle: state.lifecycle,
        session: state.feedback,
        checkStartedAt: pending.checkStartedAt,
        settingsEnabledAtStart: pending.settingsEnabledAtStart,
        readSessionId: () => readSessionId(host),
        readSettings: () => effectiveSettings(host, pending.home),
        isBannerTimerActive,
        now: () => host.clock.now(),
        clock: () => host.clock.now(),
        sleep: ms => sleepWithClock(host, ms),
        random,
        resetSession: false,
      })
    }

    if (outcome.revertFailed && !state.dismissing) {
      logDebug(host, 'feedback reminder claim rollback failed: state not reverted')
    }
    if (!isPendingValid(pending)) {
      if (!state.dismissing && outcome.claim && !outcome.revertFailed) {
        await revertClaim(outcome.claim)
      }
      return
    }
    if (!outcome.settingsEnabled && pending.settingsEnabledAtStart) {
      await setHint(host, '')
    }
    if (!outcome.persisted || outcome.kind === 'none') {
      if (outcome.suppressed) {
        const nextPending = outcome.revertFailed && outcome.claim
          ? { ...pending, claim: outcome.claim }
          : { ...pending, claim: undefined }
        await requeueSuppressedPending(host, nextPending)
      }
      return
    }
    if (isFeedbackBannerSuppressed(state.lifecycle, { timerActive: isBannerTimerActive() })) {
      await deferPendingWithRollback(outcome.claim)
      return
    }

    const liveSessionId = await readSessionId(host)
    if (!liveSessionId || liveSessionId !== pending.conversation) {
      await revertClaim(outcome.claim)
      return
    }
    if (!isPendingValid(pending)) {
      if (!state.dismissing) await revertClaim(outcome.claim)
      return
    }
    if (isFeedbackBannerSuppressed(state.lifecycle, { timerActive: isBannerTimerActive() })) {
      await deferPendingWithRollback(outcome.claim)
      return
    }

    resetFeedbackSurveyCounter(state.feedback, random)
    state.clear?.cancel()
    state.clear = null
    state.lifecycle.activePromptId += 1
    state.lifecycle.renderedPromptId = 0
    const prompt = { sessionId: pending.conversation, status: outcome.kind }
    await writePrompt(host, prompt)
    if (outcome.kind === 'remind' && !state.dismissing && state.lifecycle.generation === pending.generation) {
      const claimedAt = Math.max(0, Math.floor(outcome.now))
      let watchStartedAt = outcome.now
      let postWriteNow = null
      try {
        const sampled = await host.clock.now()
        if (typeof sampled === 'number' && Number.isFinite(sampled)) {
          postWriteNow = Math.max(0, Math.floor(sampled))
        }
      } catch {}
      if (postWriteNow !== null && postWriteNow > claimedAt) {
        watchStartedAt = postWriteNow
        await refreshModFeedbackNudgePublishedAt({
          fs: feedbackFs(host),
          home: pending.home,
          sessionId: pending.conversation,
          claimedAt,
          publishedAt: postWriteNow,
          clock: () => host.clock.now(),
          sleep: ms => sleepWithClock(host, ms),
        })
      }
      if (state.lifecycle.generation === pending.generation) {
        watchPrompt(host, pending.home, pending.conversation, watchStartedAt, pending.generation, {
          ratedSince: outcome.now,
        })
      }
    }
  }

  function schedulePendingCommit(host) {
    if (state.pendingTimer || !state.lifecycle.pendingNudge) return
    state.pendingTimer = host.clock.after(0, () => {
      state.pendingTimer = null
      const commit = flushPending(host).finally(() => {
        if (state.pendingCommit === commit) state.pendingCommit = null
      })
      state.pendingCommit = commit
    })
  }

  async function flushPending(host) {
    if (state.checking || state.dismissing) return
    const pending = state.lifecycle.pendingNudge
    if (!pending) return
    if (isFeedbackBannerSuppressed(state.lifecycle, { timerActive: isBannerTimerActive() })) return
    setPendingNudge(host, null)
    state.checking = true
    try {
      await publishClaimed(host, pending)
    } catch {
      // Keep UI responsive if deferred feedback commit fails.
    } finally {
      state.checking = false
    }
  }

  async function maybeNudge(host, event) {
    if (state.checking || state.dismissing) return
    if (!isCountableFeedbackTurn(event)) return
    let generation = state.lifecycle.generation
    const startClaimRevision = claimRevision
    state.checking = true
    try {
      const checkStartedAt = await host.clock.now()
      const eligible = await resolveEligibility(host)
      if (state.lifecycle.generation !== generation) return
      if (!eligible || !eligible.isAuto) {
        const abandoned = state.lifecycle.pendingNudge
        setPendingNudge(host, null)
        state.lifecycle.customRateOverride = eligible ? !eligible.allowRateCommand : false
        await clearBanner(host)
        await setHint(host, '')
        await abandonPendingClaim(host, abandoned)
        return
      }
      const { home, env, settings, allowRateCommand } = eligible
      state.lifecycle.customRateOverride = !allowRateCommand
      await setHint(host, settings.enabled && allowRateCommand ? FEEDBACK_PROMPT_HINT : '')

      const conversation = await readSessionId(host)
      if (state.lifecycle.generation !== generation) return
      let cleared = false
      if (conversation) {
        if (feedbackConversationSeen(state.feedback, conversation, random)) {
          const abandoned = state.lifecycle.pendingNudge
          generation = bumpGeneration(host)
          await clearBanner(host)
          await abandonPendingClaim(host, abandoned)
          cleared = true
          if (state.lifecycle.generation !== generation) return
        }

        state.feedback.autoTurns += 1
        state.feedback.turnsSinceSurvey += 1
      }

      if (!settings.enabled) {
        const abandoned = state.lifecycle.pendingNudge
        setPendingNudge(host, null)
        if (!cleared) await clearBanner(host)
        await abandonPendingClaim(host, abandoned)
        return
      }
      if (!conversation) return

      try {
        const currentStatus = (await host.readPrompt())?.status
        if (currentStatus === 'remind') return
      } catch {}

      if (state.feedback.turnsSinceSurvey < state.feedback.nextSurveyTurns) return
      if (state.dismissing || state.lifecycle.generation !== generation || claimRevision !== startClaimRevision) return

      const existingPending = state.lifecycle.pendingNudge
      const reusableClaim = existingPending?.claim
        && existingPending.generation === generation
        && existingPending.conversation === conversation
        && (existingPending.claimRevision === undefined || existingPending.claimRevision === startClaimRevision)
        ? existingPending.claim
        : undefined
      const pending = {
        generation,
        claimRevision: startClaimRevision,
        home,
        env,
        conversation,
        checkStartedAt,
        settingsEnabledAtStart: settings.enabled,
        ...(reusableClaim ? { claim: reusableClaim } : {}),
      }
      if (isFeedbackBannerSuppressed(state.lifecycle, { timerActive: isBannerTimerActive() })) {
        const eligibleToStash = await canStashPendingNudge(host, pending, settings)
        if (state.dismissing || state.lifecycle.generation !== generation || claimRevision !== startClaimRevision) return
        if (!eligibleToStash) {
          const abandoned = state.lifecycle.pendingNudge
          setPendingNudge(host, null)
          await abandonPendingClaim(host, abandoned)
          return
        }
        if (isFeedbackBannerSuppressed(state.lifecycle, { timerActive: isBannerTimerActive() })) {
          setPendingNudge(host, pending)
          return
        }
      }
      setPendingNudge(host, null)
      await publishClaimed(host, pending)
    } catch {
      // Keep turns uninterrupted if feedback state is unreadable or unwritable.
    } finally {
      state.checking = false
    }
  }

  async function onSessionStart(host, { waitForHint = false } = {}) {
    state.feedback = newFeedbackSession(random)
    const abandoned = state.lifecycle.pendingNudge
    bumpGeneration(host)
    await clearBanner(host)
    await abandonPendingClaim(host, abandoned)
    const hint = refreshHint(host).catch(() => {})
    if (waitForHint) await hint
  }

  function onSessionEnd(host, e) {
    if (!feedbackSessionEnded(state.feedback, e?.reason, random)) {
      return Promise.resolve()
    }
    const abandoned = state.lifecycle.pendingNudge
    bumpGeneration(host)
    return Promise.all([
      clearBanner(host).catch(() => {}),
      refreshHint(host).catch(() => {}),
      abandonPendingClaim(host, abandoned),
    ]).then(() => undefined)
  }

  function hasBlockingDraft(status) {
    if (!state.draftText) return false
    return !(state.draftTyped && parseFeedbackHotkeyAction(state.draftText, status))
  }

  function invalidateRender(host) {
    if (typeof host?.ui?.invalidateRender !== 'function') return
    try {
      host.ui.invalidateRender()
    } catch {}
  }

  function activeHotkeyAction(text) {
    if (state.submitting || state.dismissing) return null
    const prompt = state.renderedPrompt
    if (!prompt?.sessionId) return null
    if (isFeedbackBannerSuppressed(state.lifecycle, { timerActive: isBannerTimerActive() })) {
      return null
    }
    return parseFeedbackHotkeyAction(text, prompt.status)
  }

  function triggerHotkeyAction(host, sessionId, action) {
    state.hotkeyTimer?.cancel()
    state.hotkeyTimer = null
    state.draftText = ''
    clearDraftTyped()
    state.renderedPrompt = null
    if (typeof host.prompt?.fill === 'function') {
      void safeAsync(() => host.prompt.fill(''), null)
    }
    void handleAction(host, sessionId, action)
  }

  function onPromptEdit(host, e, next) {
    const renderedStatus = state.renderedPrompt?.status ?? null
    const prevHasDraft = renderedStatus ? hasBlockingDraft(renderedStatus) : false
    state.hotkeyTimer?.cancel()
    state.hotkeyTimer = null
    const base = typeof e?.text === 'string' ? e.text : ''
    const start = Number.isInteger(e?.start) ? e.start : base.length
    const end = Number.isInteger(e?.end) ? e.end : start
    const inserted = typeof e?.inputText === 'string' ? e.inputText : ''
    const nextText = base.slice(0, start) + inserted + base.slice(end)
    state.draftText = nextText

    const isDirectHotkeyKey = Boolean(
      e?.key
      && typeof e.key === 'object'
      && !e.key.ctrl
      && !e.key.meta
      && base === ''
      && start === 0
      && end === 0
      && inserted.length === 1
      && e.key.key === inserted,
    )
    const action = isDirectHotkeyKey ? activeHotkeyAction(nextText) : null
    const sessionId = action ? state.renderedPrompt?.sessionId : null
    state.draftTyped = Boolean(action && sessionId)
    draftTypedPrompt = state.draftTyped
      ? { sessionId, activePromptId: state.lifecycle.activePromptId }
      : null

    if (state.draftTyped && action && sessionId) {
      const generation = state.lifecycle.generation
      let timer
      timer = host.clock.after(FEEDBACK_HOTKEY_PAUSE_MS, () => {
        if (state.hotkeyTimer !== timer) return
        state.hotkeyTimer = null
        if (state.lifecycle.generation !== generation) return
        if (!state.draftTyped || state.draftText !== nextText) return
        const liveAction = activeHotkeyAction(nextText)
        const liveSessionId = state.renderedPrompt?.sessionId
        if (liveAction !== action || liveSessionId !== sessionId) return
        triggerHotkeyAction(host, liveSessionId, liveAction)
      })
      state.hotkeyTimer = timer
    }
    if (renderedStatus && hasBlockingDraft(renderedStatus) !== prevHasDraft) {
      invalidateRender(host)
    }
    return typeof next === 'function' ? next(e) : undefined
  }

  function onPromptChange(host, e, next) {
    const renderedStatus = state.renderedPrompt?.status ?? null
    const prevHasDraft = renderedStatus ? hasBlockingDraft(renderedStatus) : false
    state.hotkeyTimer?.cancel()
    state.hotkeyTimer = null
    state.draftText = typeof e?.text === 'string' ? e.text : ''
    clearDraftTyped()
    if (renderedStatus && hasBlockingDraft(renderedStatus) !== prevHasDraft) {
      invalidateRender(host)
    }
    return typeof next === 'function' ? next(e) : undefined
  }

  function onPromptSubmitKey(host, e, next) {
    if (e?.action === 'chat:submit') {
      if (state.draftTyped) {
        const action = activeHotkeyAction(state.draftText)
        const sessionId = state.renderedPrompt?.sessionId
        if (action && sessionId) {
          triggerHotkeyAction(host, sessionId, action)
          return {}
        }
      }
      return typeof next === 'function' ? next(e) : undefined
    }
    if (state.hotkeyTimer || state.draftTyped) {
      const renderedStatus = state.renderedPrompt?.status ?? null
      const prevHasDraft = renderedStatus ? hasBlockingDraft(renderedStatus) : false
      state.hotkeyTimer?.cancel()
      state.hotkeyTimer = null
      clearDraftTyped()
      if (renderedStatus && hasBlockingDraft(renderedStatus) !== prevHasDraft) {
        invalidateRender(host)
      }
    }
    return typeof next === 'function' ? next(e) : undefined
  }

  function onPromptSubmit(host, e) {
    if (e?.isMeta === true) return Promise.resolve()
    const originKind = e?.origin?.kind
    if (typeof originKind === 'string' && !USER_PROMPT_ORIGINS.has(originKind)) {
      return Promise.resolve()
    }
    const isLocalComposer = originKind === undefined || originKind === 'composer'
    const renderedStatus = state.renderedPrompt?.status ?? null
    const prevHasDraft = renderedStatus ? hasBlockingDraft(renderedStatus) : false
    state.hotkeyTimer?.cancel()
    state.hotkeyTimer = null
    if (isLocalComposer) state.draftText = ''
    clearDraftTyped()
    claimRevision += 1
    const abandoned = state.lifecycle.pendingNudge
    setPendingNudge(host, null)
    state.pendingTimer?.cancel()
    state.pendingTimer = null
    if (renderedStatus && hasBlockingDraft(renderedStatus) !== prevHasDraft) {
      invalidateRender(host)
    }
    const cleanup = abandonPendingClaim(host, abandoned)
    if (state.submitting) {
      return cleanup
    }
    return Promise.all([
      cleanup,
      safeAsync(() => host.readPrompt(), null)
        .then(current => {
          if (shouldClearBannerOnPromptSubmit(state.lifecycle, {
            text: e?.text,
            promptStatus: current?.status ?? null,
            allowRateCommand: !state.lifecycle.customRateOverride,
          })) {
            return clearBanner(host)
          }
          return undefined
        })
        .catch(() => {}),
    ]).then(() => undefined)
  }

  function onAbovePromptRender(
    host,
    { hasSurvey, isCollapsed = false, isWorking, bannerShowing, promptStatus, prompt = null },
  ) {
    const status = promptStatus ?? prompt?.status ?? null
    const result = recordAbovePromptRender(state.lifecycle, {
      hasSurvey,
      isCollapsed,
      isWorking,
      bannerShowing,
      promptStatus: status,
    })
    const isRemindPrompt = Boolean(
      prompt
      && status === 'remind'
      && prompt.status === 'remind'
      && typeof prompt.sessionId === 'string'
      && prompt.sessionId,
    )
    const sameArmedPrompt = Boolean(
      isRemindPrompt
      && draftTypedPrompt
      && draftTypedPrompt.sessionId === prompt.sessionId
      && draftTypedPrompt.activePromptId === state.lifecycle.activePromptId,
    )
    if (result.canDisplayFeedback && isRemindPrompt) {
      if (state.draftTyped && !sameArmedPrompt) {
        clearDraftTyped()
      }
      state.renderedPrompt = prompt
    } else {
      state.renderedPrompt = null
      state.hotkeyTimer?.cancel()
      state.hotkeyTimer = null
      if (isCollapsed || !isRemindPrompt || (state.draftTyped && !sameArmedPrompt)) {
        clearDraftTyped()
      }
    }
    if (result.shouldCommitPending) {
      schedulePendingCommit(host)
    }
    const collapsedPending = Boolean(
      isCollapsed
      && !hasSurvey
      && !isWorking
      && !bannerShowing
      && !status
      && state.lifecycle.pendingNudge,
    )
    return {
      ...result,
      collapsedPending,
      customRateOverride: state.lifecycle.customRateOverride,
      hasDraft: hasBlockingDraft(status),
    }
  }

  async function onPromptHintRender(host, e, next) {
    try {
      const hint = await host.readHint()
      if (!hint || !e?.props || e.props.isWorking || e.props.isDraft) return next(e)
      const existing = e.props.tail
      if (existing != null && typeof existing !== 'string') return next(e)
      const trimmed = typeof existing === 'string' ? existing.trim() : ''
      if (trimmed && trimmed.includes(hint)) return next(e)
      const tail = trimmed ? `${trimmed} · ${hint}` : hint
      return next({ ...e, props: { ...e.props, tail } })
    } catch {
      return next(e)
    }
  }

  async function onRateCommand(host, e, next) {
    if ((await safeAsync(() => host.env.ratings(), '')) === '0') {
      return typeof next === 'function' ? next(e) : undefined
    }
    let userReadFailed = false
    let untrustedSettingsReadFailed = false
    const [user, project, localSettings, flagSettings, policySettings, claudeConfigDir, cwd, root] = await Promise.all([
      Promise.resolve()
        .then(() => host.settings.readUser())
        .then(value => value ?? null)
        .catch(() => {
          userReadFailed = true
          return null
        }),
      Promise.resolve()
        .then(() => host.settings.readProject())
        .then(value => value ?? null)
        .catch(() => {
          untrustedSettingsReadFailed = true
          return null
        }),
      Promise.resolve()
        .then(() => host.settings.readLocal())
        .then(value => value ?? null)
        .catch(() => {
          untrustedSettingsReadFailed = true
          return null
        }),
      safeAsync(() => host.settings.readFlag?.(), null),
      safeAsync(() => host.settings.readPolicy?.(), null),
      safeAsync(() => host.env.claudeConfigDir(), ''),
      safeAsync(() => host.session.cwd(), ''),
      safeAsync(() => host.session.root(), ''),
    ])
    if (userReadFailed) {
      return typeof next === 'function' ? next(e) : undefined
    }

    // $.env merges repository-controlled project/local settings on top of
    // launch-time env; only trust a variable from $.env when neither project
    // nor local settings define it and both scopes were readable.
    const isUntaintedEnvVar = name => (
      !untrustedSettingsReadFailed
      && !hasOwnEnvKey(project?.env, name)
      && !hasOwnEnvKey(localSettings?.env, name)
    )
    const readTrustedSessionEnvVar = async (name, readSessionVar) => {
      if (!isUntaintedEnvVar(name) || typeof readSessionVar !== 'function') return ''
      const value = await safeAsync(() => readSessionVar(), '')
      return typeof value === 'string' ? value : ''
    }
    const readTrustedEnvValue = async (name, readSessionVar) => {
      if (hasOwnEnvKey(policySettings?.env, name)) {
        return readOwnEnvString(policySettings?.env, name).trim()
      }
      if (hasOwnEnvKey(flagSettings?.env, name)) {
        return readOwnEnvString(flagSettings?.env, name).trim()
      }
      const fromSession = (await readTrustedSessionEnvVar(name, readSessionVar)).trim()
      if (fromSession) return fromSession
      return readOwnEnvString(user?.env, name).trim()
    }

    const home = (await readTrustedEnvValue('HOME', () => host.env.home()))
      || (await readTrustedEnvValue('USERPROFILE', () => host.env.userProfile()))
    const allowRateCommand = await safeAsync(
      () => isNexusRateCommandActive({
        fs: host.fs,
        userSettings: user,
        projectSettings: project,
        localSettings,
        flagSettings,
        policySettings,
        home,
        claudeConfigDir: claudeConfigDir ?? '',
        cwd: typeof cwd === 'string' ? cwd : '',
        root: typeof root === 'string' ? root : '',
      }),
      false,
    )
    state.lifecycle.customRateOverride = !allowRateCommand
    if (!allowRateCommand) {
      return typeof next === 'function' ? next(e) : undefined
    }

    const trustedHelperOverride = (
      typeof policySettings?.apiKeyHelper === 'string' && policySettings.apiKeyHelper.trim()
        ? policySettings
        : typeof flagSettings?.apiKeyHelper === 'string' && flagSettings.apiKeyHelper.trim()
          ? flagSettings
          : null
    )
    const resolveTrustedAuthEnvVar = (name, sessionValue) => {
      if (hasOwnEnvKey(policySettings?.env, name)) {
        return readOwnEnvString(policySettings?.env, name)
      }
      if (hasOwnEnvKey(flagSettings?.env, name)) {
        return readOwnEnvString(flagSettings?.env, name)
      }
      const userValue = readOwnEnvString(user?.env, name)
      if (trustedHelperOverride) {
        return sessionValue && sessionValue !== userValue ? sessionValue : ''
      }
      return sessionValue || userValue
    }
    const [sessionHeaders, sessionApiKey, sessionAuthToken] = await Promise.all([
      readTrustedSessionEnvVar('ANTHROPIC_CUSTOM_HEADERS', () => host.env.anthropicCustomHeaders?.()),
      readTrustedSessionEnvVar('ANTHROPIC_API_KEY', () => host.env.anthropicApiKey?.()),
      readTrustedSessionEnvVar('ANTHROPIC_AUTH_TOKEN', () => host.env.anthropicAuthToken?.()),
    ])
    const mergedAuthEnv = {
      ANTHROPIC_CUSTOM_HEADERS: resolveTrustedAuthEnvVar('ANTHROPIC_CUSTOM_HEADERS', sessionHeaders),
      ANTHROPIC_API_KEY: resolveTrustedAuthEnvVar('ANTHROPIC_API_KEY', sessionApiKey),
      ANTHROPIC_AUTH_TOKEN: resolveTrustedAuthEnvVar('ANTHROPIC_AUTH_TOKEN', sessionAuthToken),
    }
    const directKey = fireworksKeyFromEnv(mergedAuthEnv)
    const trustedIsTest = (await readTrustedEnvValue('NEXUS_TEST', () => host.env.nexusTest())) === '1'
    const isTest = trustedIsTest
    const mock = trustedIsTest
      ? mockOrigin(await readTrustedEnvValue('NEXUS_ULTRAFAST_MOCK_URL', () => host.env.mockUrl()))
      : null
    if (!mock && !directKey && trustedHelperOverride && !nexusKeyHelperArgv(trustedHelperOverride)) {
      return typeof next === 'function' ? next(e) : undefined
    }

    // Nexus owns /rate here; never throw so Claude Code does not fall through
    // to executing commands/rate.md as a model prompt.
    let activeKey = directKey
    try {
      const renderedStatus = state.renderedPrompt?.status ?? null
      const prevHasDraft = renderedStatus ? hasBlockingDraft(renderedStatus) : false
      state.hotkeyTimer?.cancel()
      state.hotkeyTimer = null
      state.draftText = ''
      clearDraftTyped()
      claimRevision += 1
      const abandoned = state.lifecycle.pendingNudge
      setPendingNudge(host, null)
      state.pendingTimer?.cancel()
      state.pendingTimer = null
      if (renderedStatus && hasBlockingDraft(renderedStatus) !== prevHasDraft) {
        invalidateRender(host)
      }
      await abandonPendingClaim(host, abandoned)

      const parsed = parseRateArgs(e?.args)
      if (!parsed.ok) {
        return { text: RATE_USAGE_MESSAGE, isTextDisplayOnly: true }
      }
      const sessionId = await readSessionId(host)
      if (!isValidRateSessionId(sessionId)) {
        return { text: 'Could not record rating: missing session id.', isTextDisplayOnly: true }
      }
      const now = await host.clock.now()
      const deadline = now + FEEDBACK_SUBMIT_TIMEOUT_MS
      if (isTest && !mock) {
        return { text: formatRateCommandSubmitMessage(null), isTextDisplayOnly: true }
      }
      let resolvedGatewayUrl = FIREWORKS_GATEWAY_URL
      if (!mock) {
        const hasTrustedGatewayOverride = hasOwnEnvKey(policySettings?.env, 'NEXUS_GATEWAY_URL')
          || hasOwnEnvKey(flagSettings?.env, 'NEXUS_GATEWAY_URL')
        if (!hasTrustedGatewayOverride && !isUntaintedEnvVar('NEXUS_GATEWAY_URL')) {
          return {
            text: formatRateCommandSubmitMessage({ ok: false, reason: 'invalid-gateway', status: 0 }),
            isTextDisplayOnly: true,
          }
        }
        const rawGatewayUrl = await readTrustedEnvValue('NEXUS_GATEWAY_URL', () => host.env.gatewayUrl?.())
        resolvedGatewayUrl = normalizeFeedbackGatewayUrl(rawGatewayUrl, { allowLoopback: false })
        if (!resolvedGatewayUrl) {
          return {
            text: formatRateCommandSubmitMessage({ ok: false, reason: 'invalid-gateway', status: 0 }),
            isTextDisplayOnly: true,
          }
        }
      }
      const helperSettingsSource = trustedHelperOverride ?? user
      const userPluginDirs = helperSettingsSource === user
        ? readOwnEnvString(user?.env, 'CLAUDE_CODE_PLUGIN_DIRS')
        : ''
      const helperSettings = helperSettingsSource
        ? {
          ...helperSettingsSource,
          env: {
            ...mergedAuthEnv,
            ...(userPluginDirs ? { CLAUDE_CODE_PLUGIN_DIRS: userPluginDirs } : {}),
          },
        }
        : null
      const {
        key,
        helperOutcome,
        gatewayUrl,
        timedOut: keyTimedOut,
      } = await resolveRatingKey(host, {
        now,
        mock,
        gatewayUrl: resolvedGatewayUrl,
        user: helperSettings,
        directKey,
        deadline,
        readOnly: true,
        cache: helperSettingsSource === user,
        home: !mock && !directKey ? home : undefined,
      })
      if (!mock && key) activeKey = key
      if (keyTimedOut) {
        return {
          text: formatRateCommandSubmitMessage({ ok: false, reason: 'timeout', status: 0 }),
          isTextDisplayOnly: true,
        }
      }
      if (!key) {
        return { text: formatRateCommandKeyError(helperOutcome), isTextDisplayOnly: true }
      }
      const submitBudget = deadline - (await host.clock.now())
      if (submitBudget <= 0) {
        return {
          text: formatRateCommandSubmitMessage({ ok: false, reason: 'timeout', status: 0 }),
          isTextDisplayOnly: true,
        }
      }
      const result = await submitFeedbackRating({
        fetch: (url, init) => host.http.fetch(url, init),
        key,
        sessionId,
        grade: parsed.grade,
        reason: parsed.reason,
        gatewayUrl,
        allowLoopback: Boolean(mock),
        fs: mock ? null : host.fs,
        home: mock ? '' : home,
        now,
        clock: () => host.clock.now(),
        cache: state.account,
        timeoutMs: submitBudget,
        after: (ms, fn) => host.clock.after(ms, fn),
        includeDetails: true,
      })
      let feedbackStateWarning = ''
      if (result.ok) {
        const active = await safeAsync(() => host.readPrompt(), null)
        if (active?.sessionId === sessionId && active.status === 'remind') {
          bumpGeneration(host)
          await clearBanner(host)
        }
        if (home && !isTest) {
          const persisted = await persistModFeedbackRated({
            fs: feedbackFs(host),
            home,
            sessionId,
            grade: parsed.grade,
            now,
            clock: () => host.clock.now(),
            sleep: ms => sleepWithClock(host, ms),
          }).catch(() => false)
          if (!persisted && !isFeedbackSilencedByEnv({
            NEXUS_RATINGS: await safeAsync(() => host.env.ratings(), ''),
            NEXUS_RATE_REMINDER: await safeAsync(() => host.env.rateReminder(), ''),
          })) {
            const cfg = await safeAsync(
              () => effectiveSettings(host, home, user, {
                gatewayUrl: resolvedGatewayUrl,
                key,
                allowMock: false,
              }),
              null,
            )
            if (cfg?.enabled) {
              feedbackStateWarning = ' Warning: could not update local feedback state.'
            }
          }
        }
      }
      return {
        text: `${formatRateCommandSubmitMessage(result)}${feedbackStateWarning}`,
        isTextDisplayOnly: true,
      }
    } catch (error) {
      logDebug(host, `rate command failed: ${formatLogError(error, activeKey)}`)
      return { text: formatRateCommandSubmitMessage(null), isTextDisplayOnly: true }
    }
  }

  return {
    state,
    stopTimers,
    clearBanner,
    refreshHint,
    refreshPolicy,
    handleAction,
    maybeNudge,
    flushPending,
    onSessionStart,
    onSessionEnd,
    onPromptEdit,
    onPromptChange,
    onPromptSubmitKey,
    onPromptSubmit,
    onRateCommand,
    onTurnComplete: maybeNudge,
    onAbovePromptRender,
    onPromptHintRender,
  }
}
