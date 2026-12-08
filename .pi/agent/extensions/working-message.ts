/**
 * working-message
 *
 * Shows a live working message while the agent runs, for every model. The
 * wording comes from the matching entry in `shared/model-profiles.ts`:
 * "Deep diving"/"Deep dived" for DeepSeek, "Aligning"/"Aligned" for Gemini,
 * and "Working"/"Worked" otherwise.
 *
 * TPS MEASUREMENT
 * Pi only exposes extension statuses (like pi-token-speed's `tokenSpeed`) to a
 * footer component, so an extension without a footer cannot read that value.
 * This extension therefore measures TPS itself: one token per streamed text,
 * thinking and tool-call delta over a 1s sliding window — pi-token-speed's
 * `direct` counting and window defaults — and colors it with pi-token-speed's
 * default tier colors, so it looks like the footer's. The last value is held
 * while the window empties during decoding, and the rate is hidden entirely
 * while a tool executes: the model is not decoding, and that time is paused
 * out of the persisted average as well. That same pause clock is what the
 * message reports as `and waiting for Ns`, so a long tool call, an approval
 * prompt or the prompt processing after a tool result all show how long
 * nothing has been generated.
 *
 * Mirrored from pi-token-speed@bb9894e; changes there are not picked up
 * automatically:
 * - window + stall handling: src/core/sliding-window.ts, getTps()
 *   https://github.com/gsanhueza/pi-token-speed/blob/bb9894e/src/core/sliding-window.ts
 * - tool-call counting: every `toolcall_delta` counts, not just `edit`/`write`
 *   https://github.com/gsanhueza/pi-token-speed/commit/bb9894e
 * - tier thresholds: src/settings/items/thresholds/threshold.ts
 * - tier colors: src/settings/items/colors/color.ts
 * - final average over model work time (paused while a tool executes):
 *   src/core/engine.ts, `tpsAvg()`, `pause()`/`resume()`/`stop()`
 *   https://github.com/gsanhueza/pi-token-speed/blob/bb9894e/src/core/engine.ts
 *
 * The persisted TPS is that average, while the duration in the same entry is
 * wall clock for the whole run, so the two numbers describe different things
 * (they do not multiply back to a token count). The live value stays the last
 * sliding-window measurement.
 *
 * The message is refreshed on an interval while the agent runs so the duration
 * keeps ticking even between tokens. `turnStart` is the agent run start, so the
 * duration covers prompt processing and tool calls too. Before the first token
 * there is no measurement yet, so it is just the present-tense wording (with
 * the elapsed time once it passes a second). While nothing is being generated
 * (a tool executing, an approval prompt, the prompt processing after a tool
 * result) the line reads `Working for 3s and waiting for 2s` instead. When the
 * run ends, the final measurement is frozen, then appended to the transcript
 * at `agent_settled` as a past-tense custom entry (`pi.appendEntry`). That
 * event is the last point in the lifecycle, so the note stays below entries
 * other extensions append at `agent_end` or `agent_before_settle` (such as
 * english-coach's feedback).
 */

import type {AgentEndEvent, ExtensionAPI, ExtensionContext, Theme} from '@earendil-works/pi-coding-agent'
import {Text, foregroundAnsi, parseColor} from '@earendil-works/pi-tui'
import {matchModelProfile, type WorkingLabels} from './shared/model-profiles.ts'

/** Wording for models without a profile. */
const DEFAULT_WORKING: WorkingLabels = {
    present: 'Working',
    past: 'Worked',
}
/** How often the working message is refreshed while the agent runs. */
const REFRESH_MS = 250
/** Sliding window for the TPS, matching pi-token-speed's default. */
const WINDOW_MS = 1000
const MIN_WINDOW_MS = 100
/** Drop the consumed prefix of the token window once it grows this large. */
const COMPACT_THRESHOLD = 5000
const RESET_FG = '\x1b[39m'

/** Custom entry type that persists the final measurement in the transcript. */
const ENTRY_TYPE = 'working-message'

interface WorkingResult {
    /** Seconds the run took (fractional; formatted on render). */
    seconds: number
    /** Final TPS measurement. */
    tps: number
    /** Past-tense wording for the profile that ran; absent on older entries. */
    label?: string
}

type ColorMode = ReturnType<Theme['getColorMode']>

const TPS_TIERS: Array<{min: number, color: string}> = [
    {min: 60, color: '#44ddff'},
    {min: 30, color: '#00ff88'},
    {min: 15, color: '#ffaa00'},
    {min: 0, color: '#ff4444'},
]

/**
 * Format whole seconds, e.g. `5s`, `45s`, `1m 5s`, `2h 5m`, `1d 3h`.
 */
function formatDuration (seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) seconds = 0

    const total = Math.floor(seconds)
    if (total < 60) return `${total}s`
    if (total < 3600) return `${Math.floor(total / 60)}m ${total % 60}s`
    if (total < 86400) return `${Math.floor(total / 3600)}h ${Math.floor(total / 60) % 60}m`
    return `${Math.floor(total / 86400)}d ${Math.floor(total / 3600) % 24}h`
}

/** Colored measurement, e.g. a green `46.3 tok/s`. */
function formatTps (tps: number, mode: ColorMode): string {
    const tier = TPS_TIERS.find(candidate => tps >= candidate.min) ?? TPS_TIERS[TPS_TIERS.length - 1]
    return `${foregroundAnsi(parseColor(tier.color), mode)}${tps.toFixed(1)} tok/s${RESET_FG}`
}

/** `" for 12s"`, or empty until the first whole second has elapsed. */
function elapsedSuffix (seconds: number): string {
    return seconds < 1 ? '' : ` for ${formatDuration(seconds)}`
}

/** Colored message for the live working indicator. */
function formatMessage (label: string, seconds: number, tps: number, mode: ColorMode): string {
    return `${label}${elapsedSuffix(seconds)} at ${formatTps(tps, mode)}`
}

/** Uncolored message, for the dim persisted result entry. */
function formatPlainMessage (label: string, seconds: number, tps: number): string {
    return `${label}${elapsedSuffix(seconds)} at ${tps.toFixed(1)} tok/s`
}

/** Paused form, e.g. `Working for 3s and waiting for 2s`. */
function formatWaiting (label: string, seconds: number, waiting: number): string {
    return `${label}${elapsedSuffix(seconds)} and waiting${elapsedSuffix(waiting)}`
}

interface TokenEvent {
    time: number
    tokens: number
}

/**
 * Output tokens the run reported for its assistant messages; 0 when the
 * provider reported none. Tool-result usage is left out: it comes from nested
 * calls whose execution time is paused out of the average's denominator.
 */
function runOutputTokens (messages: AgentEndEvent['messages']): number {
    return messages.reduce(
        (total, message) => total + (message.role === 'assistant' ? message.usage.output : 0),
        0,
    )
}

export default function (pi: ExtensionAPI) {
    pi.registerEntryRenderer<WorkingResult>(ENTRY_TYPE, (entry, _options, theme) => {
        const data = entry.data
        if (!data) return undefined
        const label = data.label ?? DEFAULT_WORKING.past
        const text = theme.fg('dim', ` (${formatPlainMessage(label, data.seconds, data.tps)})`)
        return new Text(text, 0, 0)
    })

    /** Token events inside the sliding window, with a compacted dead prefix. */
    const events: TokenEvent[] = []
    let windowStartIndex = 0
    /** Last measured TPS; only `record()` recomputes it, so it holds between deltas. */
    let tps = 0
    /** Delta-counted tokens of the current run; also "has generated" flag. */
    let countedTokens = 0
    /** Start of the run's model work (first content block); 0 before that. */
    let generationStart = 0
    /** Start of the current non-decoding wait; 0 while the model works. */
    let pauseStart = 0
    /** Time paused in tool calls since `generationStart`. */
    let pausedMs = 0
    let turnStart = 0
    /** Measurement to persist once the run actually settles. */
    let finalResult: WorkingResult | undefined
    /** Wording for the active model. */
    let labels: WorkingLabels = DEFAULT_WORKING
    let refreshTimer: ReturnType<typeof setInterval> | undefined
    let currentCtx: ExtensionContext | undefined

    const useModel = (model: ExtensionContext['model']): void => {
        labels = matchModelProfile(model)?.working ?? DEFAULT_WORKING
    }

    const reset = (): void => {
        events.length = 0
        windowStartIndex = 0
        tps = 0
        countedTokens = 0
        generationStart = 0
        pauseStart = 0
        pausedMs = 0
    }

    const startGeneration = (now: number): void => {
        if (generationStart === 0) generationStart = now
    }

    const pauseGeneration = (now: number): void => {
        if (pauseStart === 0) pauseStart = now
    }

    const resumeGeneration = (now: number): void => {
        if (pauseStart === 0) return
        pausedMs += now - pauseStart
        pauseStart = 0
    }

    /**
     * Seconds of model work, pi-token-speed's `elapsedMs`: from the first
     * content block to now, minus the time spent executing tools.
     */
    const generationSeconds = (now: number): number => {
        if (generationStart === 0) return 0
        const trailingPause = pauseStart === 0 ? 0 : now - pauseStart
        return Math.max(now - generationStart - pausedMs - trailingPause, 0) / 1000
    }

    /**
     * Time-based sliding-window TPS, pi-token-speed's `SlidingWindow.getTps()`
     * (see module header for the source link) without its empty-window guards:
     * `record()` is the only caller and pushes first, so the window always
     * holds at least that event.
     */
    const measure = (now: number): number => {
        const windowStart = now - WINDOW_MS
        while (
            windowStartIndex < events.length
            && events[windowStartIndex].time < windowStart
        ) {
            windowStartIndex++
        }

        let windowTokens = 0
        for (let i = windowStartIndex; i < events.length; i++) {
            windowTokens += events[i].tokens
        }

        let spanStart = events[windowStartIndex].time
        // A burst sharing one timestamp (provider buffering after a stall) would
        // make the span artificially short; include the preceding event's time.
        const first = events[windowStartIndex].time
        const last = events[events.length - 1].time
        if (first === last && windowStartIndex > 0) {
            spanStart = events[windowStartIndex - 1].time
        }

        return (1000 * windowTokens) / Math.max(now - spanStart, MIN_WINDOW_MS)
    }

    const record = (tokens: number): void => {
        if (tokens <= 0) return
        const now = Date.now()
        resumeGeneration(now)
        countedTokens += tokens
        events.push({time: now, tokens})
        tps = measure(now)
        if (windowStartIndex >= COMPACT_THRESHOLD) {
            events.splice(0, windowStartIndex)
            windowStartIndex = 0
        }
    }

    const buildMessage = (now: number): string => {
        const seconds = turnStart === 0 ? 0 : (now - turnStart) / 1000
        const waiting = pauseStart === 0 ? 0 : (now - pauseStart) / 1000
        // No rate while the model is not decoding: it would be a stale value
        // from before the tool call, not the speed of anything happening now.
        if (waiting >= 1) return formatWaiting(labels.present, seconds, waiting)
        if (countedTokens === 0 || pauseStart !== 0) return `${labels.present}${elapsedSuffix(seconds)}`
        const mode = currentCtx?.ui.theme.getColorMode() ?? 'truecolor'
        return formatMessage(labels.present, seconds, tps, mode)
    }

    const refresh = (): void => {
        if (!currentCtx) return
        try {
            currentCtx.ui.setWorkingMessage(buildMessage(Date.now()))
        } catch {
            // The context went stale (session replaced): stop touching it.
            stopRefresh()
        }
    }

    const stopRefresh = (): void => {
        if (refreshTimer) {
            clearInterval(refreshTimer)
            refreshTimer = undefined
        }
    }

    pi.on('session_start', (_event, ctx) => {
        currentCtx = ctx
        useModel(ctx.model)
        stopRefresh()
        reset()
        turnStart = 0
        finalResult = undefined
    })

    pi.on('model_select', (event, ctx) => {
        currentCtx = ctx
        useModel(event.model)
    })

    pi.on('agent_start', (_event, ctx) => {
        currentCtx = ctx
        useModel(ctx.model)
        reset()
        turnStart = Date.now()
        stopRefresh()
        refresh()
        refreshTimer = setInterval(refresh, REFRESH_MS)
        refreshTimer.unref?.()
    })

    pi.on('message_update', (event, ctx) => {
        currentCtx = ctx
        const assistantEvent = event.assistantMessageEvent
        switch (assistantEvent.type) {
            case 'text_start':
            case 'thinking_start':
            case 'toolcall_start':
                startGeneration(Date.now())
                break
            case 'text_delta':
            case 'thinking_delta':
                record(1)
                break
            case 'toolcall_delta': {
                const block = assistantEvent.partial.content[assistantEvent.contentIndex]
                if (block?.type === 'toolCall') record(1)
                break
            }
            case 'toolcall_end':
                pauseGeneration(Date.now())
                break
        }
    })

    pi.on('agent_end', (event, ctx) => {
        currentCtx = ctx
        stopRefresh()
        refresh() // freeze the final duration/TPS; the next run resets it
        if (countedTokens > 0 && turnStart !== 0) {
            const now = Date.now()
            const tokens = runOutputTokens(event.messages) || countedTokens
            const workSeconds = generationSeconds(now)
            finalResult = {
                seconds: (now - turnStart) / 1000,
                tps: workSeconds > 0 ? tokens / workSeconds : tps,
                label: labels.past,
            }
        }
    })

    pi.on('agent_settled', () => {
        if (!finalResult) return
        pi.appendEntry<WorkingResult>(ENTRY_TYPE, finalResult)
        finalResult = undefined
    })

    pi.on('session_shutdown', () => {
        stopRefresh()
        finalResult = undefined
    })
}
