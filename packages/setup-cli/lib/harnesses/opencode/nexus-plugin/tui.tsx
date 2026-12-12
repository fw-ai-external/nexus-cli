/** @jsxImportSource @opentui/solid */
/**
 * Fireworks Nexus for OpenCode: a card in the session sidebar (the Fireworks
 * symbol and one line on what Nexus is), and the Ultra-fast celebration.
 *
 * Ultra-fast: while the account's Ultra-fast boost runs, a 5-second fireworks
 * banner plays along the bottom of the screen (the `app` slot) once per
 * session, as the Claude Code mod plays it: when OpenCode starts, on `/new`,
 * and on opening a session that hasn't played it yet (switching back to one
 * that has doesn't replay it); a boost that starts mid-session plays it then. The prompt footer shows "ϟ Ultra-fast 100%, 5h 00m left". The banner's frames are the Claude Code mod's (frames.mjs), and the
 * boost check is its rewards.mjs; `nexus opencode on` copies both here.
 *
 * The logo is the same mark the Nexus CLI prints (lib/ui/brand-logo.mjs): the
 * symbol as Braille dots, each column colored along the CLI's logo gradient,
 * transparent background. It renders in every terminal, no image support needed.
 *
 * Installed by `nexus opencode` into ~/.config/opencode/plugins/fireworks-nexus/
 * (OpenCode auto-discovers plugin folders there) and removed by `off`. No
 * build step: OpenCode compiles .tsx plugins itself and provides solid-js and
 * @opentui/*. Needs OpenCode 2.x; 1.x ignores the folder.
 *
 * It runs inside OpenCode, so it must never be what breaks OpenCode:
 * - no import of @opencode/plugin: the module is a plain `{ id, setup }`
 *   object (what Plugin.define returns), so a 2.x release that moves or renames
 *   that package can't fail the import;
 * - setup is wrapped in try/catch, in case the slot API changes;
 * - the card renders inside an ErrorBoundary, and theme colors are read with
 *   fallbacks, so a render error shows nothing instead of crashing the TUI.
 */
import { ErrorBoundary, Show, createEffect, createRoot, createSignal } from "solid-js"
import { fileURLToPath } from "node:url"

// Same art as lib/ui/brand-logo.mjs LOGO_CELLS_SMALL.
const LOGO_CELLS = [
  "⠀⣠⡀⢻⣀⡟⢀⣄⠀",
  "⢠⣬⣹⡎⠛⢱⣏⣥⡄",
]
// lib/ui/tokens.mjs LOGO_GRADIENT, interpolated per column like the CLI does.
const GRADIENT = ["#D97547", "#DE4A7D", "#D361AD", "#D494BB"]
const WIDTH = [...LOGO_CELLS[0]].length

function gradientAt(position: number) {
  const t = Math.min(1, Math.max(0, position)) * (GRADIENT.length - 1)
  const index = Math.min(GRADIENT.length - 2, Math.floor(t))
  const local = t - index
  const [from, to] = [GRADIENT[index], GRADIENT[index + 1]].map((hex) => {
    const value = Number.parseInt(hex.slice(1), 16)
    return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
  })
  const channels = from.map((channel, i) => Math.round(channel + (to[i] - channel) * local))
  return `#${channels.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`
}

const COLUMN_COLORS = [...Array(WIDTH).keys()].map((column) => gradientAt(column / (WIDTH - 1)))

/** A theme text color, or `fallback` if this OpenCode's theme lacks it. */
function themeText(context: any, key: string, fallback: string) {
  try {
    return context?.theme?.text?.[key] ?? fallback
  } catch {
    return fallback
  }
}

function NexusCard(props: { context: any }) {
  return (
    <box flexShrink={0} flexDirection="row" gap={1}>
      <box flexShrink={0}>
        {LOGO_CELLS.map((row) => (
          <text>
            {[...row].map((char, column) => <span style={{ fg: COLUMN_COLORS[column] }}>{char}</span>)}
          </text>
        ))}
      </box>
      <box flexDirection="column" justifyContent="center">
        <text fg={themeText(props.context, "base", "#E6E6E6")}><b>Fireworks Nexus</b></text>
        <text fg={themeText(props.context, "muted", "#8A8A8A")}>Hosted on Fireworks</text>
      </box>
    </box>
  )
}


// ---------------------------------------------------------------------------
// Ultra-fast
//
// frames.mjs, rewards.mjs and ultrafast.mjs are imported dynamically, so a
// folder missing one of them (or a module that fails to load) costs only the
// Ultra-fast parts; the card above still shows. Every timer is cleared by
// setup's cleanup, so a plugin reload never leaves one running.

const BANNER_FRAME_MS = 50 // 20 fps, as the Claude Code mod plays it
const BADGE_REFRESH_MS = 15_000
const BADGE_COLOR = "#F2A866" // the Claude Code status line badge's orange
const DEMO_REASON = "You sent 5M tokens!"
const DEMO_HOURS = 5
const HOME_VIEW = "home" // ultrafast.mjs's HOME_VIEW; that module loads later

type Status = { reason?: string; expiresAt?: number | null }
type Modules = { frames: any; rewards: any; ultrafast: any }
type Playing = { startedAt: number; rows: number; status: Status }

/** A named tone's color, or the tone itself when it is a hex color (the logo's gradient). */
function toneColor(colors: Record<string, string | null>, tone: string | null) {
  if (!tone) return undefined
  if (tone.startsWith("#")) return tone
  return colors[tone] ?? undefined
}

function Banner(props: { context: any; modules: Modules; playing: Playing; now: number }) {
  const frame = () => {
    try {
      const width = Number(props.context?.renderer?.width) || 80
      return props.modules.frames.bannerFrame({
        elapsedMs: props.now - props.playing.startedAt,
        // frames.mjs adds the 5 columns Claude Code keeps at the band's edge,
        // so the banner centers on the whole terminal row.
        columns: Math.max(1, width - 5),
        rows: props.playing.rows,
        status: props.playing.status,
        now: props.now,
      })
    } catch {
      return null
    }
  }
  return (
    <Show when={frame()}>
      {(rows) => (
        <box flexShrink={0} flexDirection="column">
          {rows().map((runs: any[]) => (
            <text>
              {runs.length === 0
                ? " "
                : runs.map((run) => (
                    <span style={{ fg: toneColor(props.modules.frames.COLORS, run.tone) }}>
                      {run.bold ? <b>{run.text}</b> : run.text}
                    </span>
                  ))}
            </text>
          ))}
        </box>
      )}
    </Show>
  )
}

function Badge(props: { modules: Modules; boost: any; now: number }) {
  const parts = () => {
    try {
      return props.modules.ultrafast.badgeParts(props.boost, props.now)
    } catch {
      return null
    }
  }
  return (
    <Show when={parts()}>
      {(p) => (
        <text flexShrink={0}>
          <span style={{ fg: BADGE_COLOR }}><b>ϟ Ultra-fast</b></span>
          {` ${[p().share, `${p().left} left`].filter(Boolean).join(", ")}`}
        </text>
      )}
    </Show>
  )
}

function debugPlugin(message: string, error: unknown, env?: Record<string, string | undefined>) {
  const proc = (globalThis as any).process
  if ((env?.NEXUS_DEBUG ?? proc?.env?.NEXUS_DEBUG) === "1") {
    proc?.stderr?.write?.(`[nexus] ${message}: ${(error as any)?.message ?? error}\n`)
  }
}

function setupUltrafast(context: any): () => void {
  const env: Record<string, string | undefined> = (globalThis as any).process?.env ?? {}
  const [modules, setModules] = createSignal<Modules | null>(null)
  const [playing, setPlaying] = createSignal<Playing | null>(null)
  const [boost, setBoost] = createSignal<any>(null)
  const [rateNotice, setRateNotice] = createSignal<string | null>(null)
  const [now, setNow] = createSignal(Date.now())
  let frameTimer: ReturnType<typeof setInterval> | null = null
  let stopTimer: ReturnType<typeof setTimeout> | null = null
  let noticeTimer: ReturnType<typeof setTimeout> | null = null
  let poll: ReturnType<typeof setInterval> | null = null
  let disposed = false
  const rateAccountCache: Record<string, any> = {}

  const showRateFeedback = (message: string, variant: "success" | "warning" | "info") => {
    if (disposed) return
    try {
      if (typeof context?.ui?.toast?.show === "function") {
        context.ui.toast.show({ message, variant })
        return
      }
    } catch {}
    setRateNotice(message)
    if (noticeTimer) clearTimeout(noticeTimer)
    noticeTimer = setTimeout(() => {
      if (!disposed) setRateNotice(null)
    }, 5_000)
  }

  const runRate = (opts: { grade?: string; reason?: string; args?: string }) => {
    if (env?.NEXUS_RATINGS === "0") {
      showRateFeedback("Session ratings are disabled (NEXUS_RATINGS=0).", "warning")
      return
    }
    const routeSessionId = (() => {
      try {
        const route = context?.ui?.router?.current?.()
        return route?.type === "session" && route.sessionID ? String(route.sessionID) : ""
      } catch {
        return ""
      }
    })()
    if (!routeSessionId) {
      showRateFeedback("Open a session first, then run /rate good [reason] or /rate bad [reason].", "warning")
      return
    }
    const messages = (() => {
      try {
        return context?.data?.session?.message?.list?.(routeSessionId)
      } catch {
        return null
      }
    })()
    const revertMessageId = (() => {
      try {
        const revertId = context?.data?.session?.get?.(routeSessionId)?.revert?.messageID
        return typeof revertId === "string" ? revertId : ""
      } catch {
        return ""
      }
    })()
    const currentProviderId = (() => {
      try {
        const current = context?.ui?.model?.current?.()
        return typeof current?.providerID === "string" ? current.providerID : ""
      } catch {
        return ""
      }
    })()
    const pluginDir = fileURLToPath(new URL(".", import.meta.url))
    import("./rate.mjs")
      .then(
        (rateModule) => {
          const { activeSessionProviderId, runtimeProviderBaseURLs, submitOpencodeRating } = rateModule ?? {}
          if (typeof submitOpencodeRating !== "function") {
            debugPlugin("could not load OpenCode rating module", "missing submitOpencodeRating export", env)
            showRateFeedback("Could not load the rating module — re-run `nexus opencode on`.", "warning")
            return
          }
          Promise.resolve()
            .then(() => {
              const providerId = activeSessionProviderId({ messages, revertMessageId, currentProviderId })
              return submitOpencodeRating({
                ...opts,
                sessionId: routeSessionId,
                providerId,
                runtimeBaseURLs: runtimeProviderBaseURLs(context, providerId),
                pluginDir,
                env,
                fetchFn: globalThis.fetch,
                cache: rateAccountCache,
              })
            })
            .then((res) => showRateFeedback(res.message, res.ok ? "success" : "warning"))
            .catch(() => showRateFeedback("Could not send rating right now — please try /rate good [reason] or /rate bad [reason] again.", "warning"))
        },
        (error) => {
          debugPlugin("could not load OpenCode rating module", error, env)
          showRateFeedback("Could not load the rating module — re-run `nexus opencode on`.", "warning")
        },
      )
  }

  // ultrafast.mjs's createVisitTracker, once the modules load: which
  // activation each session played, in memory only.
  let visits: any = null
  let latest: { status: any; arrived: number } | null = null

  // The screen OpenCode shows: a session's ID, or HOME_VIEW for the new-session
  // screen. "" when this OpenCode has no router, so views never change.
  const currentView = () => {
    try {
      const route = context?.ui?.router?.current?.()
      if (route?.type === "session" && route.sessionID) return String(route.sessionID)
      return route?.type === "home" ? HOME_VIEW : ""
    } catch {
      return ""
    }
  }
  // When a session was created, or undefined if OpenCode hasn't loaded it.
  const sessionCreatedAt = (sessionID: string) => {
    try {
      return context?.data?.session?.get?.(sessionID)?.time?.created
    } catch {
      return undefined
    }
  }

  const stop = () => {
    if (frameTimer) clearInterval(frameTimer)
    if (stopTimer) clearTimeout(stopTimer)
    frameTimer = null
    stopTimer = null
    setPlaying(null)
  }
  const play = (status: Status) => {
    const loaded = modules()
    if (!loaded || disposed) return
    stop()
    const startedAt = Date.now()
    setNow(startedAt)
    setPlaying({
      startedAt,
      rows: loaded.ultrafast.bannerRowsFor(context?.renderer?.height, loaded.frames.MAX_ROWS),
      status,
    })
    frameTimer = setInterval(() => setNow(Date.now()), BANNER_FRAME_MS)
    // The banner ends itself at BANNER_MS; this ends the timer in any case.
    stopTimer = setTimeout(stop, loaded.frames.BANNER_MS + 250)
  }

  // Plays the latest status's banner unless this session already played that
  // activation. Uses the time the answer arrived, not when the check started:
  // a boost that ended while the check waited must not play its banner.
  const consider = () => {
    const loaded = modules()
    if (!loaded || !visits || !latest || disposed) return
    const decision = loaded.frames.activationToPlay({ fetchedAt: latest.arrived, status: latest.status }, visits.lastPlayed(), Date.now())
    if (!decision.play || !decision.status) return
    visits.markPlayed(decision.key)
    play({ reason: String(decision.status.reason ?? ""), expiresAt: decision.status.expiresAt ?? null })
  }

  // `/new` and a session not seen yet play a running boost. The effect reacts
  // as OpenCode's router changes; the boost poll below checks the view too,
  // in case a later OpenCode's router isn't reactive.
  const onView = () => {
    try {
      const next = currentView()
      if (visits?.enter(next, sessionCreatedAt(next), Date.now())) consider()
    } catch {}
  }
  let disposeView: (() => void) | null = null
  try {
    createRoot((dispose) => {
      disposeView = dispose
      createEffect(onView)
    })
  } catch {}

  const clock = setInterval(() => {
    if (!frameTimer) setNow(Date.now())
  }, BADGE_REFRESH_MS)

  Promise.all([import("./frames.mjs"), import("./rewards.mjs"), import("./ultrafast.mjs")])
    .then(([frames, rewards, ultrafast]) => {
      if (disposed) return
      visits = ultrafast.createVisitTracker(currentView(), Date.now())
      setModules({ frames, rewards, ultrafast })
      const pluginDir = fileURLToPath(new URL(".", import.meta.url))
      const fetchStatus = ultrafast.boundedFetch(globalThis.fetch)
      // rewards.mjs's account cache: the key's account is looked up once per key.
      const accountCache = {}
      const checker = ultrafast.createBoostChecker({
        env,
        isMock: (url: unknown) => Boolean(rewards.mockOrigin(url)),
        check: ({ mockUrl }: { mockUrl: unknown }) =>
          ultrafast.checkBoost({
            fetchBoostStatus: rewards.fetchBoostStatus,
            mockOrigin: rewards.mockOrigin,
            fetch: fetchStatus,
            pluginDir,
            mockUrl,
            cache: accountCache,
          }),
        onStatus: (status: any) => {
          if (disposed) return
          setBoost(status.active ? status : null)
          latest = { status, arrived: Date.now() }
          consider()
        },
      })
      checker.tick()
      // The checker keeps its own pace (minutes, or seconds against a mock).
      poll = setInterval(() => {
        checker.tick()
        onView()
      }, ultrafast.MOCK_CHECK_MS)
    })
    .catch(() => {})

  // `/ultrafast-demo` and stateless `/rate` commands. Each layer is made inside a
  // rendered component, as OpenCode's own plugins do: the keymap ties it to
  // that component's lifetime.
  function DemoCommand() {
    try {
      context?.keymap?.layer?.(() => ({
        // Reachable from the prompt and everywhere else, as OpenCode's own /stats is.
        mode: "global",
        commands: [
          {
            id: "fireworks.nexus.ultrafast-demo",
            title: "Play the Ultra-fast banner",
            description: "Preview the banner Nexus shows when an Ultra-fast boost starts",
            group: "Fireworks Nexus",
            slash: { name: "ultrafast-demo" },
            palette: true,
            run: () => {
              play({ reason: DEMO_REASON, expiresAt: Date.now() + DEMO_HOURS * 3_600_000 })
            },
          },
        ],
      }))
    } catch {}
    return null
  }

  function RateCommands() {
    const palette = env?.NEXUS_RATINGS === "0" ? undefined : true
    // Intentionally keep warning-only local interceptors for retired /rate-good
    // and /rate-bad outside autocomplete (and off the palette) so unrecognized
    // submissions with feedback never fall through OpenCode's submitInner to the
    // model as chat prompts.
    const retiredEnabled = () => {
      try {
        return context?.keymap?.mode?.current?.() !== "autocomplete"
      } catch {
        return true
      }
    }
    try {
      context?.keymap?.layer?.(() => ({
        mode: "global",
        commands: [
          {
            id: "fireworks.nexus.rate",
            title: "Rate session (good or bad)",
            description: "Rate the current session ($0 tokens); use /rate good [reason] or /rate bad [reason]",
            group: "Fireworks Nexus",
            slash: { name: "rate", arguments: true },
            palette,
            run: (args?: unknown) => {
              if (env?.NEXUS_RATINGS === "0") {
                showRateFeedback("Session ratings are disabled (NEXUS_RATINGS=0).", "warning")
                return
              }
              if (typeof args === "string" && args.trim()) {
                runRate({ args })
                return
              }
              showRateFeedback("Usage: /rate good [reason] or /rate bad [reason] (handled locally, $0 tokens).", "info")
            },
          },
        ],
      }))
      context?.keymap?.layer?.(() => ({
        mode: "global",
        enabled: retiredEnabled,
        commands: ["rate-good", "rate-bad"].map((name) => ({
          id: `fireworks.nexus.${name}`,
          title: `/${name} (retired)`,
          description: "Replaced by /rate good [reason] or /rate bad [reason]",
          group: "Fireworks Nexus",
          slash: { name, arguments: true },
          palette: undefined,
          run: () => {
            if (env?.NEXUS_RATINGS === "0") {
              showRateFeedback("Session ratings are disabled (NEXUS_RATINGS=0).", "warning")
              return
            }
            showRateFeedback(
              `/${name} was removed — use /rate good [reason] or /rate bad [reason] (handled locally, $0 tokens).`,
              "warning",
            )
          },
        })),
      }))
    } catch (error) {
      debugPlugin("could not register OpenCode rating commands", error, env)
    }
    return null
  }

  try {
    context?.ui?.slot?.({
      append: "app",
      render: () => (
        <ErrorBoundary fallback={() => null}>
          <RateCommands />
          {/* Only once the banner's modules loaded, so the command never does nothing. */}
          <Show when={modules()}>
            <DemoCommand />
          </Show>
          <Show when={modules() && playing()}>
            {(current) => <Banner context={context} modules={modules()!} playing={current()} now={now()} />}
          </Show>
        </ErrorBoundary>
      ),
    })
    context?.ui?.slot?.({
      append: "prompt.footer.status",
      render: () => (
        <ErrorBoundary fallback={() => null}>
          <Show when={rateNotice()}>{(msg) => <text flexShrink={0}>{msg()}</text>}</Show>
          <Show when={modules()}>{(loaded) => <Badge modules={loaded()} boost={boost()} now={now()} />}</Show>
        </ErrorBoundary>
      ),
    })
  } catch {}

  return () => {
    disposed = true
    stop()
    try {
      disposeView?.()
    } catch {}
    clearInterval(clock)
    if (noticeTimer) clearTimeout(noticeTimer)
    if (poll) clearInterval(poll)
  }
}

export default {
  id: "fireworks.nexus",
  setup(context: any) {
    try {
      context?.ui?.slot?.({
        prepend: "sidebar.content",
        render: () => (
          <ErrorBoundary fallback={() => null}>
            <NexusCard context={context} />
          </ErrorBoundary>
        ),
      })
    } catch {
      // An OpenCode without this slot API just doesn't get the card.
    }
    try {
      return setupUltrafast(context)
    } catch {
      // Without Ultra-fast, the card still shows.
    }
  },
}
