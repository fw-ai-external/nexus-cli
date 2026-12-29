export type FeedbackSettings = {
  enabled: boolean | null;
  cooldownMinutes: number;
};

export type FeedbackSessionRecord = {
  nudgedAt: number;
  ratedAt: number;
  grade: "" | "good" | "bad";
};

export type FeedbackState = {
  ratedTimestamps: number[];
  consecutiveIgnored: number;
  backoffUntil: number;
  lastNudgedAt: number;
  sessions: Record<string, FeedbackSessionRecord>;
};

export type FeedbackSessionState = {
  conversationId: string;
  autoTurns: number;
  turnsSinceSurvey: number;
  nextSurveyTurns: number;
};

export type PendingFeedbackNudge = {
  generation: number;
  claimRevision?: number;
  home: string;
  env: Record<string, string | undefined>;
  conversation: string;
  checkStartedAt: number;
  settingsEnabledAtStart: boolean;
  claim?: FeedbackNudgeClaimSnapshot;
};

export type FeedbackLifecycleState = {
  generation: number;
  abovePromptSeen: boolean;
  hasSurvey: boolean;
  isCollapsed: boolean;
  isWorking: boolean;
  bannerShowing: boolean;
  activePromptId: number;
  renderedPromptId: number;
  pendingNudge: PendingFeedbackNudge | null;
  customRateOverride: boolean;
};

export type FeedbackPolicyEntry = {
  fingerprint: string;
  mode: "UNSPECIFIED" | "DEFAULT_ON" | "FORCE_OFF";
  fetchedAt: number;
  requestedAt?: number;
};

export type ModFs = {
  read: (path: string) => Promise<string>;
  write: (path: string, data: string, options?: { ifVersion?: number }) => Promise<{ isSet?: boolean; version?: number } | void>;
  stat?: (path: string) => Promise<{ kind: string; size: number; mtimeMs: number; isLink: boolean } | null>;
  rename?: (from: string, to: string) => Promise<void>;
  remove?: (path: string, options?: { ifVersion?: number }) => Promise<unknown>;
  exists?: (path: string) => Promise<boolean>;
};

export const FEEDBACK_CONFIG_FILE: string;
export const MINTED_KEY_STATE_FILE: string;
export const MAX_FEEDBACK_CONFIG_BYTES: number;
export const FEEDBACK_STATE_FILE: string;
export const FEEDBACK_STATE_LOCK_FILE: string;
export const FEEDBACK_STATE_LOCK_STALE_MS: number;
export const FEEDBACK_STATE_LOCK_WAIT_MS: number;
export const FEEDBACK_STATE_LOCK_RETRY_MS: number;
export const RATE_COMMAND_MARKER: string;
export const FEEDBACK_BANNER_HEADLINE: string;
export const FEEDBACK_PROMPT_HINT: string;
export const RATE_USAGE_MESSAGE: string;
export const FEEDBACK_RATED_FLASH_MS: number;
export const FEEDBACK_ERROR_FLASH_MS: number;
export const FEEDBACK_HOTKEY_PAUSE_MS: number;
export const FEEDBACK_SUBMIT_TIMEOUT_MS: number;
export const FEEDBACK_WATCH_INTERVAL_MS: number;
export const FEEDBACK_WATCH_MAX_MS: number;

export function formatFeedbackRatedNotice(grade: unknown): string;
export function resolveFeedbackActionHint(input?: {
  status?: unknown;
  maxRows?: unknown;
  columns?: unknown;
  hasDraft?: boolean;
}): string;
export function parseFeedbackHotkeyAction(
  text: unknown,
  status: unknown,
): "good" | "bad" | "dismiss" | null;
export function formatFeedbackSubmitError(
  result: { reason?: string } | null | undefined,
  options?: { allowRateCommand?: boolean },
): string;
export function showsFeedbackPrompt(entrypoint: unknown): boolean;
export function normalizeFeedbackGatewayUrl(rawUrl: unknown, opts?: { allowLoopback?: boolean }): string;
export function normalizeFeedbackPolicyGatewayUrl(gatewayUrl: string): string;
export function isRatePromptText(text: unknown): boolean;
export function parseRateArgs(
  rawArgs: unknown,
): { ok: true; grade: "good" | "bad"; reason: string } | { ok: false; usageError: true };
export function isValidRateSessionId(sessionId: unknown): boolean;
export function formatRateCommandKeyError(helperOutcome: unknown): string;
export function formatRateCommandSubmitMessage(
  result:
    | {
      ok?: boolean;
      status?: number;
      reason?: string;
      stage?: "verify" | "submit";
      reasonRecorded?: boolean;
      reasonUnsupported?: boolean;
    }
    | null
    | undefined,
): string;
export function isCountableFeedbackTurn(event: unknown): boolean;

export function normalizeFeedbackSettings(raw: unknown): FeedbackSettings;
export function resolveFeedbackCooldownMinutes(
  settings: unknown,
  env?: Record<string, string | undefined>,
): number;
export function computeFeedbackMinGapMs(input?: {
  windowMs?: number;
  answersPerWindow?: number;
}): number;
export function lastFeedbackActivityAt(state: unknown, now?: number): number;
export function activeMinGapRemainingMs(
  state: unknown,
  input?: { now?: number; minGapMs?: number },
): number;
export function normalizeFeedbackState(raw: unknown): FeedbackState;
export function isFeedbackSilencedByEnv(env?: Record<string, string | undefined>): boolean;
export function pickFeedbackTurnTarget(input?: {
  minTurns?: number;
  maxTurns?: number;
  random?: () => number;
}): number;
export function evaluateActiveFeedbackNudge(input: {
  settings: unknown;
  state: unknown;
  sessionId: string;
  isAutoSession: boolean;
  completedTurns: number;
  now?: number;
  env?: Record<string, string | undefined>;
  minTurns?: number;
  answersPerWindow?: number;
}): { shouldNudge: boolean; reason: string; remainingMs: number };

export function applyActiveFeedbackNudge(
  state: unknown,
  input: {
    sessionId: string;
    now?: number;
    cooldownMinutes?: number;
    ignoreBackoffStreak?: number;
  },
): FeedbackState;

export function applyFeedbackDismissed(
  state: unknown,
  input?: { now?: number },
): FeedbackState;

export function applyFeedbackRated(
  state: unknown,
  input: { sessionId: string; grade?: "" | "good" | "bad"; now?: number },
): FeedbackState;

export function readModSavedAccountId(fs: ModFs, home: string, key: string): Promise<string>;
export function submitFeedbackRating(input: {
  fetch: (url: string, init?: Record<string, unknown>) => Promise<{ ok?: boolean; status?: number; headers?: unknown; text?: string }>;
  key: string;
  sessionId: string;
  grade: "good" | "bad";
  reason?: string;
  gatewayUrl?: string;
  allowLoopback?: boolean;
  fs?: ModFs | null;
  home?: string;
  now?: number;
  clock?: () => number | Promise<number>;
  cache?: { fingerprint?: string; accountId?: string } | null;
  timeoutMs?: number;
  after?: (ms: number, fn: () => void) => { cancel?: () => void };
  eventId?: string;
  includeDetails?: boolean;
}): Promise<{
  ok: boolean;
  status: number;
  reason?: string;
  stage?: "verify" | "submit";
  reasonRecorded?: boolean;
  reasonUnsupported?: boolean;
}>;

export function newFeedbackSession(random?: () => number): FeedbackSessionState;
export function resetFeedbackSurveyCounter(session: FeedbackSessionState, random?: () => number): void;
export function feedbackConversationSeen(session: FeedbackSessionState, id: unknown, random?: () => number): boolean;
export function feedbackSessionEnded(session: FeedbackSessionState, reason: unknown, random?: () => number): boolean;
export function resolveFeedbackModelIsAuto(input?: {
  model?: string;
  why?: string;
  userSettingsModel?: string;
  envModel?: string;
}): boolean;

export function isModFsNotFoundError(error: unknown): boolean;
export function hasNexusRateHook(settings: unknown): boolean;
export function hasExternalRateHook(settings: unknown): boolean;
export function hasCustomRateCommandFile(
  fs: ModFs,
  rateCommandPath: string,
  options?: { allowManagedMarker?: boolean },
): Promise<boolean>;
export function isNexusRateCommandActive(input?: {
  fs?: ModFs;
  userSettings?: unknown;
  projectSettings?: unknown;
  localSettings?: unknown;
  flagSettings?: unknown;
  policySettings?: unknown;
  home?: string;
  claudeConfigDir?: string;
  cwd?: string;
  root?: string;
}): Promise<boolean>;

export function newFeedbackLifecycle(): FeedbackLifecycleState;
export function bumpFeedbackGeneration(lifecycle: FeedbackLifecycleState): number;
export function isFeedbackBannerSuppressed(
  lifecycle: FeedbackLifecycleState,
  options?: { timerActive?: boolean },
): boolean;
export function recordAbovePromptRender(
  lifecycle: FeedbackLifecycleState,
  input?: {
    hasSurvey?: boolean;
    isCollapsed?: boolean;
    isWorking?: boolean;
    bannerShowing?: boolean;
    promptStatus?: string | null;
  },
): { canDisplayFeedback: boolean; shouldCommitPending: boolean };
export function shouldClearBannerOnPromptSubmit(
  lifecycle: FeedbackLifecycleState,
  input?: {
    text?: unknown;
    promptStatus?: string | null;
    allowRateCommand?: boolean;
  },
): boolean;

export type FeedbackNudgeClaimSnapshot = {
  sessionId: string;
  claimedAt: number;
  previousState: FeedbackState;
  persistedState: FeedbackState;
};

export function samePolicyEntry(
  a: FeedbackPolicyEntry | null | undefined,
  b: FeedbackPolicyEntry | null | undefined,
): boolean;
export function shouldKeepFeedbackPolicy(
  previous: FeedbackPolicyEntry | null | undefined,
  next: FeedbackPolicyEntry | null | undefined,
  now: number,
): boolean;
export function readModStoredFeedbackPolicy(
  fs: ModFs, scope: { file: string, fingerprint: string } | null,
): Promise<FeedbackPolicyEntry | null>;
export function readModFeedbackPolicy(
  fs: ModFs, scope: { file: string, fingerprint: string } | null, now?: number,
): Promise<FeedbackPolicyEntry | null>;
export function readModFeedbackSettingsSnapshot(
  fs: ModFs,
  configPath: string,
  scope?: { file: string, fingerprint: string } | null,
  now?: number,
  blockScope?: { file: string, fingerprint: string } | null,
): Promise<{
  settings: FeedbackSettings & { enabled: boolean };
  policy: FeedbackPolicyEntry | null;
  blockPolicy: FeedbackPolicyEntry | null;
}>;
export function readModFeedbackSettings(
  fs: ModFs,
  configPath: string,
  scope?: { file: string, fingerprint: string } | null,
  now?: number,
  blockScope?: { file: string, fingerprint: string } | null,
): Promise<FeedbackSettings & { enabled: boolean }>;
export function refreshModFeedbackPolicy(
  host: {
    fs: ModFs;
    http: {
      fetch: (
        url: string,
        init?: {
          method?: string;
          headers?: Record<string, string>;
          body?: string;
          redirect?: "follow" | "manual";
        },
      ) => Promise<{ status: number; ok?: boolean; headers?: Record<string, string>; text?: string }>;
    };
    clock: {
      now: () => number | Promise<number>;
      after: (ms: number, fn: () => void) => { cancel?: () => void } | void;
    };
    log?: (message: string) => void;
  },
  options: {
    gatewayUrl: string;
    key: string;
    scope: { file: string; fingerprint: string };
    mock?: string | boolean | null;
    account: { fingerprint?: string; id?: string };
    home?: string;
  },
): Promise<FeedbackPolicyEntry | null>;
export function readModFeedbackState(fs: ModFs, statePath: string): Promise<FeedbackState>;
export function writeModFeedbackStateAtomic(
  fs: ModFs,
  statePath: string,
  nextState: unknown,
  token?: string,
  options?: { rootDir?: string },
): Promise<boolean>;
export function withModFeedbackStateLock<T>(
  fs: ModFs,
  options: {
    lockPath: string;
    rootDir?: string;
    clock?: () => number | Promise<number>;
    sleep?: (ms: number) => Promise<void>;
    staleMs?: number;
    waitMs?: number;
    retryMs?: number;
    token?: string;
  },
  fn: () => Promise<T>,
): Promise<{ ok: boolean; acquired: boolean; value?: T; timedOut?: boolean; error?: unknown }>;
export function markFsRenameSupported(fs: ModFs | null | undefined, supported: boolean): void;
export function persistModFeedbackRated(input?: {
  fs?: ModFs;
  home?: string;
  sessionId?: string;
  grade?: "" | "good" | "bad";
  now?: number;
  clock?: () => number | Promise<number>;
  sleep?: (ms: number) => Promise<void>;
  lockOptions?: { staleMs?: number; waitMs?: number; retryMs?: number };
}): Promise<boolean>;
export function refreshModFeedbackNudgePublishedAt(input?: {
  fs?: ModFs;
  home?: string;
  sessionId?: string;
  claimedAt?: number;
  publishedAt?: number;
  clock?: () => number | Promise<number>;
  sleep?: (ms: number) => Promise<void>;
  lockOptions?: { staleMs?: number; waitMs?: number; retryMs?: number };
}): Promise<boolean>;
export function persistModFeedbackDismissed(input?: {
  fs?: ModFs;
  home?: string;
  now?: number;
  clock?: () => number | Promise<number>;
  sleep?: (ms: number) => Promise<void>;
  lockOptions?: { staleMs?: number; waitMs?: number; retryMs?: number };
}): Promise<boolean>;
export function revertModFeedbackNudgeClaim(input?: {
  fs?: ModFs;
  home?: string;
  claim?: FeedbackNudgeClaimSnapshot | null;
  clock?: () => number | Promise<number>;
  sleep?: (ms: number) => Promise<void>;
  lockOptions?: { staleMs?: number; waitMs?: number; retryMs?: number };
}): Promise<boolean>;
export function claimAndPersistFeedbackPrompt(input?: {
  fs?: ModFs;
  home?: string;
  env?: Record<string, string | undefined>;
  conversation?: string;
  generation?: number;
  lifecycle?: FeedbackLifecycleState;
  session?: FeedbackSessionState;
  checkStartedAt?: number;
  settingsEnabledAtStart?: boolean;
  readSessionId?: () => Promise<string>;
  readSettings?: () => Promise<FeedbackSettings & { enabled: boolean }>;
  isBannerTimerActive?: () => boolean;
  now?: () => number | Promise<number>;
  clock?: () => number | Promise<number>;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  resetSession?: boolean;
  lockOptions?: { staleMs?: number; waitMs?: number; retryMs?: number };
}): Promise<{
  kind: "none" | "remind";
  persisted: boolean;
  suppressed?: boolean;
  revertFailed?: boolean;
  settingsEnabled: boolean;
  now: number;
  claim?: FeedbackNudgeClaimSnapshot;
}>;
