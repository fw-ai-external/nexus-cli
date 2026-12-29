import type { Timer } from 'claude-code'
import type { FeedbackPrompt } from '../types'
import type { FeedbackLifecycleState, FeedbackSessionState } from './feedback.mjs'

export type FeedbackHost = {
  readHint: () => Promise<string>
  writeHint: (value: string) => Promise<unknown>
  readPrompt: () => Promise<FeedbackPrompt | null>
  writePrompt: (value: FeedbackPrompt | null) => Promise<unknown>
  readSessionModel: () => Promise<{ model: string; why: string }>
  userKey: (
    user: { env?: unknown; apiKeyHelper?: unknown; hooks?: unknown } | null | undefined,
    now: number,
    purpose: 'policy' | 'rating',
    options?: { timeoutMs?: number; readOnly?: boolean; cache?: boolean; storedFallback?: boolean; home?: string },
  ) => Promise<{ key: string; helperOutcome: string }>
  cachedHelperKey: (user: unknown, now: number) => string
  env: {
    nexusTest: () => Promise<string | undefined>
    entrypoint: () => Promise<string | undefined>
    ratings: () => Promise<string | undefined>
    rateReminder: () => Promise<string | undefined>
    cooldownMin: () => Promise<string | undefined>
    anthropicModel: () => Promise<string | undefined>
    anthropicCustomHeaders?: () => Promise<string | undefined>
    anthropicApiKey?: () => Promise<string | undefined>
    anthropicAuthToken?: () => Promise<string | undefined>
    gatewayUrl?: () => Promise<string | undefined>
    home: () => Promise<string | undefined>
    userProfile: () => Promise<string | undefined>
    claudeConfigDir: () => Promise<string | undefined>
    mockUrl: () => Promise<string | undefined>
  }
  fs: {
    read: (path: string) => Promise<string>
    write: (path: string, data: string, options?: { ifVersion?: number }) => Promise<unknown>
    stat?: (path: string) => Promise<unknown>
    rename?: (from: string, to: string) => Promise<unknown>
    remove?: (path: string, options?: { ifVersion?: number }) => Promise<unknown>
    exists?: (path: string) => Promise<boolean>
  }
  session: {
    id: () => Promise<string | undefined>
    cwd: () => Promise<string | undefined>
    root: () => Promise<string | undefined>
  }
  settings: {
    readUser: () => Promise<{ model?: unknown; env?: unknown; apiKeyHelper?: unknown; hooks?: unknown } | null | undefined>
    readProject: () => Promise<{ env?: unknown; hooks?: unknown } | null | undefined>
    readLocal: () => Promise<{ env?: unknown; hooks?: unknown } | null | undefined>
    readFlag?: () => Promise<{ env?: unknown; apiKeyHelper?: unknown; hooks?: unknown } | null | undefined>
    readPolicy?: () => Promise<{ env?: unknown; apiKeyHelper?: unknown; hooks?: unknown } | null | undefined>
  }
  clock: {
    now: () => Promise<number>
    after: (ms: number, fn: () => void) => Timer
    every: (ms: number, fn: () => void) => Timer
  }
  http: {
    fetch: (
      url: string,
      init?: {
        method?: string
        headers?: Record<string, string>
        body?: string
        redirect?: 'follow' | 'manual'
      },
    ) => Promise<{ status: number; ok?: boolean; headers?: Record<string, string>; text?: string }>
  }
  prompt?: {
    fill: (text: string) => Promise<unknown>
  }
  ui?: {
    invalidateRender: () => void
  }
  log?: (message: string) => void
}

export type FeedbackHooksDeps = {
  isBannerTimerActive?: () => boolean
  random?: () => number
}

export type FeedbackHooksController = {
  state: {
    feedback: FeedbackSessionState
    lifecycle: FeedbackLifecycleState
    checking: boolean
    submitting: boolean
    dismissing: boolean
    account: { fingerprint?: string; accountId?: string }
    watch: Timer | null
    watchPending: Promise<void> | null
    clear: Timer | null
    pendingTimer: Timer | null
    pendingCommit: Promise<void> | null
    hotkeyTimer: Timer | null
    renderedPrompt: FeedbackPrompt | null
    draftText: string
    draftTyped: boolean
    watchStartedAt: number
  }
  stopTimers: () => void
  clearBanner: (host: FeedbackHost) => Promise<void>
  refreshHint: (host: FeedbackHost) => Promise<void>
  refreshPolicy: (host: FeedbackHost) => Promise<void>
  handleAction: (host: FeedbackHost, sessionId: string, action: 'good' | 'bad' | 'dismiss') => Promise<void>
  maybeNudge: (host: FeedbackHost, event?: unknown) => Promise<void>
  flushPending: (host: FeedbackHost) => Promise<void>
  onSessionStart: (host: FeedbackHost, options?: { waitForHint?: boolean }) => Promise<void>
  onSessionEnd: (host: FeedbackHost, e: { reason?: unknown }) => Promise<void>
  onPromptEdit: <TEvent extends { text: string; start: number; end: number; inputText: string; key?: unknown }, TResult>(
    host: FeedbackHost,
    e: TEvent,
    next: (e: TEvent) => TResult,
  ) => TResult
  onPromptChange: <TEvent extends { text: string }, TResult>(
    host: FeedbackHost,
    e: TEvent,
    next: (e: TEvent) => TResult,
  ) => TResult
  onPromptSubmitKey: <TEvent extends { action?: string }, TResult>(
    host: FeedbackHost,
    e: TEvent,
    next: (e: TEvent) => TResult,
  ) => TResult | Record<string, never>
  onPromptSubmit: (
    host: FeedbackHost,
    e?: { text?: unknown; isMeta?: boolean; origin?: { kind?: string } },
  ) => Promise<void>
  onRateCommand: <TEvent extends { command?: string; args?: string }, TResult>(
    host: FeedbackHost,
    e: TEvent,
    next: (e: TEvent) => TResult,
  ) => Promise<Awaited<TResult> | { text: string; isTextDisplayOnly: true }>
  onTurnComplete: (host: FeedbackHost, event?: unknown) => Promise<void>
  onAbovePromptRender: (
    host: FeedbackHost,
    input: {
      hasSurvey: boolean
      isCollapsed?: boolean
      isWorking: boolean
      bannerShowing: boolean
      promptStatus: string | null
      prompt?: FeedbackPrompt | null
    },
  ) => {
    canDisplayFeedback: boolean
    shouldCommitPending: boolean
    collapsedPending: boolean
    customRateOverride: boolean
    hasDraft: boolean
  }
  onPromptHintRender: <TEvent extends { props: { isWorking?: boolean; isDraft?: boolean; tail?: string } }, TResult>(
    host: Pick<FeedbackHost, 'readHint'>,
    e: TEvent,
    next: (e: TEvent) => TResult,
  ) => Promise<Awaited<TResult>>
}

export function createFeedbackHooks(
  deps?: FeedbackHooksDeps,
): FeedbackHooksController
