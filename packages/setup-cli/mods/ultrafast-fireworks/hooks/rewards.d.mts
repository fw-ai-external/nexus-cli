export type BoostStatus = {
  active: boolean
  activationId: string
  activatedAt: number | null
  expiresAt: number | null
  reason: string
}

export type BoostFetch = (
  url: string,
  init: { headers: Record<string, string> },
) => Promise<{ status: number, ok: boolean, headers: Record<string, string>, text: string }>

export const FIREWORKS_GATEWAY_URL: string
export const POWERUP_SOURCE: string
export const MOCK_API_KEY: string
export const MAX_RESPONSE_CHARS: number
export const REQUEST_TIMEOUT_MS: number
export const INACTIVE: Readonly<BoostStatus>
export function fireworksKeyFromEnv(env: unknown): string
export function nexusKeyHelperArgv(settings: unknown): string[] | null
export function hasConflictingApiKeyHelper(settings: unknown): boolean
export function trustedWindowsDir(value: unknown): string
export function storedKeyExportScript(pluginRoot: unknown): string
export function storedKeyHelperArgvCandidates(options?: {
  pluginRoot?: unknown
  home?: unknown
  settings?: unknown
}): string[][]
export function storedKeyHelperArgv(options?: {
  pluginRoot?: unknown
  home?: unknown
  settings?: unknown
}): string[] | null
export function helperNodeCandidates(
  argv: string[],
  options?: {
    nvmVersions?: string[]
    programFiles?: string[]
    localAppData?: string
    appData?: string
    localNvmVersions?: string[]
    roamingNvmVersions?: string[]
  },
): string[]
export function keyFromHelperOutput(stdout: unknown): string
export const HELPER_KEY_MS: number
export const HELPER_TIMEOUT_MS: number
export const HELPER_MAX_NODES: number
export const WINDOWS_NODE_ENV_CLEAR: string
export const WINDOWS_BARE: RegExp
export const HELPER_BLANK_ENV: Readonly<Record<string, string>>
export type HelperKeyCache = { argv: string[], key: string, at: number, outcome: string }
export function sameHelperArgv(a: string[] | null, b: string[] | null): boolean
export function currentHelperKey(cache: HelperKeyCache | null, argv: string[] | null, now: number, maxAgeMs?: number): HelperKeyCache | null
export function keyFromNexusHelper(options: {
  run: (argv: string[], init: { timeoutMs: number, env: Record<string, string> }) => Promise<{ exitCode: number, stdout: string, stderr?: string }>,
  argv: string[],
  nodes?: string[] | (() => Promise<string[]>),
  now: number,
  cache?: HelperKeyCache | null,
  timeoutMs?: number,
  maxAgeMs?: number,
  readOnly?: boolean,
  clock?: (() => number | Promise<number>) | null,
  after?: ((ms: number, fn: () => void) => { cancel?: () => void }) | null,
}): Promise<{ key: string, outcome: string, cache: HelperKeyCache }>
export function mockOrigin(value: unknown): string | null
export function sanitizeReason(value: unknown): string
export function runningWindow(
  response: unknown,
  now: number,
): { id: string, source: string, sourceId: string, start: number | null, serverStart: number | null, end: number | null } | null
export function windowRewardReason(
  response: unknown,
  window: { source: string, sourceId: string } | null,
): string
export function fetchBoostStatus(options: {
  fetch: BoostFetch
  key: string
  mockUrl?: unknown
  now: number
  outcome?: { text?: string, status?: number }
  cache?: { fingerprint?: string, accountId?: string }
  timeoutMs?: number
  after?: (ms: number, fn: () => void) => { cancel(): void }
}): Promise<BoostStatus | null>
export function keyFingerprint(key: string, mockUrl?: unknown): string
