/**
 * model-theme
 *
 * Model-matched UI: selecting a model that matches a shared model profile
 * swaps the theme to that profile's accent and runs its animation above the
 * editor while the agent works. Identity, accent, animation art, and
 * working-message wording all live in `shared/model-profiles.ts`. Models with
 * no match keep the base theme and show the default Pi logo animation.
 *
 * A widget is used because Pi's working indicator is single-line and cannot
 * render a multi-line animation; `placement: "aboveEditor"` puts it between
 * the status line and the input box. The working message lives in the separate
 * `working-message` extension.
 *
 * `ctx.ui.setTheme(name)` persists to settings.json, so a Theme *instance* is
 * passed instead — in-memory only. Restoring in-memory disables Pi's
 * custom-theme watcher and the `system` theme's live terminal colour
 * re-evaluation until Pi is reloaded. During session replacement Pi applies
 * the settings theme after `session_start`, so the swap is re-asserted over a
 * short window (see THEME_REASSERT_DELAYS_MS).
 *
 * Animation provenance: the default is Pi's installer logo (pi.dev/install.sh
 * `pi_logo_animation`, compactly re-rendered), the DeepSeek profile uses
 * braille encodings of deepseek-harness' running-whale@2x.png, and the Gemini
 * profile is a spinning braille four-point sparkle with a gradient sweep.
 */

import {Theme, type ExtensionAPI, type ExtensionContext} from '@earendil-works/pi-coding-agent'
import {colorToHex, foregroundAnsi, mixColors, parseColor, visibleWidth} from '@earendil-works/pi-tui'
import type {Color, Component, TUI} from '@earendil-works/pi-tui'
import {matchModelProfile, type ModelProfile, type ProfileAnimation} from './shared/model-profiles.ts'

const RESET = '\x1b[0m'
const RESET_FG = '\x1b[39m'

interface AnimationFrame {
    lines: string[]
    ms: number
}

const PI_LOGO_ANIMATION = createPiLogoAnimation()

const WIDGET_KEY = 'model-theme'

/** Pi applies the settings theme a few ticks after session replacement. */
const THEME_REASSERT_DELAYS_MS = [0, 60, 200, 500, 1000, 2000]

/** Everything else in theme.colors is a foreground token. */
const BG_TOKENS = new Set([
    'selectedBg',
    'searchMatchBg',
    'userMessageBg',
    'customMessageBg',
    'toolPendingBg',
    'toolSuccessBg',
    'toolErrorBg',
])

type ColorMode = ReturnType<Theme['getColorMode']>
type Appearance = Theme['appearance']

interface ThemeSnapshot {
    fg: Record<string, string>
    bg: Record<string, string>
    mode: ColorMode
    name?: string
    appearance: Appearance
}

/**
 * `ctx.ui.theme` is a live Proxy, so identity checks never match the instance
 * we install; the profile id is tagged on the instance and read back through
 * the proxy instead.
 */
interface ModelTheme extends Theme {
    __modelThemeProfile?: string
}

function installedProfileId (ctx: ExtensionContext): string | undefined {
    const id = (ctx.ui.theme as ModelTheme).__modelThemeProfile
    return typeof id === 'string' ? id : undefined
}

class AnimationWidget implements Component {
    private readonly tui: TUI
    private readonly animation: AnimationFrame[]
    private frame = 0
    private timer: ReturnType<typeof setTimeout> | undefined

    constructor (
        tui: TUI,
        animation: AnimationFrame[],
    ) {
        this.tui = tui
        this.animation = animation
        this.schedule()
    }

    dispose (): void {
        if (this.timer) {
            clearTimeout(this.timer)
            this.timer = undefined
        }
    }

    invalidate (): void {}

    render (width: number): string[] {
        return this.animation[this.frame].lines.map((line) => {
            const text = ` ${line}`
            const pad = Math.max(0, width - visibleWidth(text))
            return text + ' '.repeat(pad)
        })
    }

    private schedule (): void {
        const current = this.animation[this.frame]
        this.timer = setTimeout(() => {
            this.frame = (this.frame + 1) % this.animation.length
            this.tui.requestRender()
            this.schedule()
        }, current.ms)
    }
}

export default function (pi: ExtensionAPI) {
    let currentProfile: ModelProfile | undefined
    let agentRunning = false
    let themeSnapshot: ThemeSnapshot | undefined
    let reapplyTimers: Array<ReturnType<typeof setTimeout>> = []

    const animationFor = (profile: ModelProfile | undefined): AnimationFrame[] => {
        if (!profile?.animation) return PI_LOGO_ANIMATION
        return profile.animation.gradient && profile.animation.gradient.length > 1
            ? gradientFrames(profile.animation)
            : tintedFrames(profile.accent, profile.animation)

        function tintedFrames (accent: string, {frames, ms}: ProfileAnimation): AnimationFrame[] {
            const color = foregroundAnsi(parseColor(accent), 'truecolor')
            return frames.map(lines => ({
                lines: lines.map(line => `${color}${line}${RESET_FG}`),
                ms,
            }))
        }

        function gradientFrames ({frames, ms, gradient}: ProfileAnimation): AnimationFrame[] {
            const stops = (gradient ?? []).map(parseColor)
            const total = frames.length * stops.length
            return Array.from({length: total}, (_, index) => {
                const phase = index / total
                const lines = frames[index % frames.length].map((line, row) =>
                    colorizeLine(line, row, phase, stops),
                )
                return {lines, ms}
            })
        }

        function colorizeLine (line: string, row: number, phase: number, stops: Color[]): string {
            let out = ''
            let colored = false
            let col = 0
            for (const char of line) {
                if (char === ' ' || char === '⠀') {
                    out += char
                } else {
                    const color = sampleGradient(stops, phase + col * 0.065 + row * 0.11)
                    out += `${foregroundAnsi(color, 'truecolor')}${char}`
                    colored = true
                }
                col += 1
            }
            return colored ? `${out}${RESET_FG}` : out
        }

        function sampleGradient (stops: Color[], t: number): Color {
            const wrapped = ((t % 1) + 1) % 1
            const scaled = wrapped * stops.length
            const index = Math.floor(scaled)
            const fraction = scaled - index
            return mixColors(stops[index], stops[(index + 1) % stops.length], fraction, 'srgb')
        }
    }

    const showWidget = (ctx: ExtensionContext, animation: AnimationFrame[]): void => {
        ctx.ui.setWidget(WIDGET_KEY, tui => new AnimationWidget(tui, animation), {
            placement: 'aboveEditor',
        })
    }

    const hideWidget = (ctx: ExtensionContext): void => {
        ctx.ui.setWidget(WIDGET_KEY, undefined)
    }

    const applyProfileTheme = (ctx: ExtensionContext, profile: ModelProfile | undefined): void => {
        if (profile) {
            if (!installedProfileId(ctx)) {
                themeSnapshot = snapshotTheme(ctx.ui.theme)
            } else if (!themeSnapshot) {
                themeSnapshot = recoverBaseSnapshot(ctx)
            }
            if (!themeSnapshot) return
            const next = buildTheme(
                themeSnapshot,
                deriveThemeOverrides(profile.accent),
            ) as ModelTheme
            next.__modelThemeProfile = profile.id
            ctx.ui.setTheme(next)
        } else if (themeSnapshot) {
            ctx.ui.setTheme(buildTheme(themeSnapshot))
            themeSnapshot = undefined
        }

        /** Recover the base after a reload that dropped the original snapshot. */
        function recoverBaseSnapshot (
            ctx: ExtensionContext,
        ): ThemeSnapshot | undefined {
            const name = ctx.ui.theme.name
            const base = name ? ctx.ui.getTheme(name) : undefined
            return base ? snapshotTheme(base) : undefined
        }

        function snapshotTheme (base: Theme): ThemeSnapshot {
            const fg: Record<string, string> = {}
            const bg: Record<string, string> = {}
            for (const [token, color] of Object.entries(base.colors) as [string, Color][]) {
                (BG_TOKENS.has(token) ? bg : fg)[token] = colorToHex(color)
            }
            return {
                fg,
                bg,
                mode: base.getColorMode(),
                name: base.name,
                appearance: base.appearance,
            }
        }

        function buildTheme (
            snapshot: ThemeSnapshot,
            overrides?: Record<string, string>,
        ): Theme {
            const fg = {...snapshot.fg, ...(overrides ?? {})}
            // The constructor's token record is stricter than a plain string map.
            return new Theme(fg as never, snapshot.bg as never, snapshot.mode, {
                name: snapshot.name,
                appearance: snapshot.appearance,
            })
        }

        /**
         * Pi themes are flat token -> color maps with no cascading `accent`,
         * and the prompt border comes from the thinking* tokens / `bashMode`.
         */
        function deriveThemeOverrides (accent: string): Record<string, string> {
            const base = parseColor(accent)
            const black = parseColor('#000000')
            const shade = (amount: number): string =>
                colorToHex(mixColors(base, black, amount, 'srgb'))

            return {
                accent,
                border: accent,
                borderAccent: accent,
                bashMode: accent,
                mdHeading: accent,
                thinkingOff: shade(0.45),
                thinkingMinimal: accent,
                thinkingLow: accent,
                thinkingMedium: accent,
                thinkingHigh: accent,
                thinkingXhigh: accent,
                thinkingMax: accent,
            }
        }
    }

    const clearReapplyTimers = (): void => {
        for (const timer of reapplyTimers) clearTimeout(timer)
        reapplyTimers = []
    }

    /** Re-assert over a bounded window; a no-op once our theme is active. */
    const scheduleThemeReapply = (ctx: ExtensionContext): void => {
        clearReapplyTimers()
        for (const delay of THEME_REASSERT_DELAYS_MS) {
            reapplyTimers.push(
                setTimeout(() => {
                    if (currentProfile && !installedProfileId(ctx)) {
                        applyProfileTheme(ctx, currentProfile)
                    }
                }, delay),
            )
        }
    }

    const setModelProfile = (ctx: ExtensionContext, profile: ModelProfile | undefined): void => {
        currentProfile = profile
        applyProfileTheme(ctx, profile)
        if (agentRunning) showWidget(ctx, animationFor(profile))
    }

    pi.on('session_start', (_event, ctx) => {
        setModelProfile(ctx, matchModelProfile(ctx.model))
        scheduleThemeReapply(ctx)
    })

    // themeSnapshot survives teardown so a later session_start can rebuild it.
    pi.on('session_shutdown', () => {
        clearReapplyTimers()
    })

    pi.on('model_select', (event, ctx) => {
        setModelProfile(ctx, matchModelProfile(event.model ?? ctx.model))
    })

    // Re-assert in case something reset the theme since the last change.
    pi.on('agent_start', (_event, ctx) => {
        agentRunning = true
        if (currentProfile && !installedProfileId(ctx)) {
            applyProfileTheme(ctx, currentProfile)
        }
        showWidget(ctx, animationFor(currentProfile))
    })

    pi.on('agent_end', (_event, ctx) => {
        agentRunning = false
        hideWidget(ctx)
    })
}

/**
 * Pi's installer logo, ported from pi.dev/install.sh (`pi_logo_animation` /
 * `draw_logo_frame`). That grid is 9x8 double-width cells — 2:1 landscape and
 * far too wide for an inline widget — so its grid logic is kept but re-rendered
 * one character per pixel column over three half-block lines: row 2 is the
 * "fall lane" on line 0, and lines 1-2 pack rows 3-4 and 5-6.
 */
function createPiLogoAnimation (): AnimationFrame[] {
    type PiColor = 'coral' | 'blue' | 'gold' | 'turquoise' | 'white' | 'flash' | 'panel'
    type Active = 'left' | 'top' | 'right' | 'none'
    type Cell = [number, number]

    /** `white` is install.sh's `[39m` (default foreground). */
    const FG: Record<Exclude<PiColor, 'panel'>, string> = {
        coral: '\x1b[38;2;240;144;130m',
        blue: '\x1b[38;2;77;154;191m',
        gold: '\x1b[38;2;241;190;88m',
        turquoise: '\x1b[38;2;131;204;210m',
        white: '\x1b[39m',
        flash: '\x1b[38;2;255;255;255m',
    }

    /** For half-block cells whose upper and lower rows differ. */
    const BG: Record<Exclude<PiColor, 'panel'>, string> = {
        coral: '\x1b[48;2;240;144;130m',
        blue: '\x1b[48;2;77;154;191m',
        gold: '\x1b[48;2;241;190;88m',
        turquoise: '\x1b[48;2;131;204;210m',
        white: '\x1b[49m',
        flash: '\x1b[48;2;255;255;255m',
    }

    /** The logo core is columns 2-5; 1 and 6 carry the base row's overhanging ends. */
    const COLUMNS = [1, 2, 3, 4, 5, 6]

    /** [row, col] offsets from the piece origin. */
    const PIECE_LEFT: Cell[] = [[0, 0], [1, 0], [1, 1], [2, 0]]
    const PIECE_TOP: Cell[] = [[0, 0], [0, 1], [0, 2], [1, 2]]
    const PIECE_RIGHT: Cell[] = [[0, 0], [1, 0], [2, 0], [2, 1]]

    const PHASE3_TURQUOISE: Cell[] = [[6, 1], [6, 2], [6, 3], [6, 4]]
    const PHASE4_CORAL: Cell[] = [[2, 2], [2, 3], [2, 4], [3, 4]]
    const PHASE4_BLUE: Cell[] = [[3, 2], [4, 2], [4, 3], [5, 2]]
    const PHASE4_GOLD: Cell[] = [[4, 5], [5, 5]]
    const PHASE5_CORAL: Cell[] = [[3, 2], [3, 3], [3, 4], [4, 4]]
    const PHASE5_BLUE: Cell[] = [[4, 2], [5, 2], [5, 3], [6, 2]]
    const PHASE5_GOLD: Cell[] = [[5, 5], [6, 5]]
    const PHASE3_GOLD: Cell[] = [[4, 5], [5, 5], [6, 5], [6, 6]]
    const WHITE_FLASH: Cell[] = [
        [3, 2], [3, 3], [3, 4], [4, 2], [4, 4],
        [5, 2], [5, 3], [5, 5], [6, 2], [6, 5],
    ]

    interface Frame {
        phase: number
        active: Active
        ax: number
        ay: number
        flash: number
        white: number
        ms: number
    }

    /** install.sh's frame order and delays. */
    const sequence: Frame[] = [
        ...[0, 1, 2, 3].map(ay => ({phase: 0, active: 'left' as const, ax: 2, ay, flash: 0, white: 0, ms: 75})),
        ...[0, 1, 2].map(ay => ({phase: 1, active: 'top' as const, ax: 2, ay, flash: 0, white: 0, ms: 75})),
        ...[0, 1, 2, 3, 4].map(ay => ({phase: 2, active: 'right' as const, ax: 5, ay, flash: 0, white: 0, ms: 75})),
        {phase: 3, active: 'none', ax: 0, ay: 0, flash: 0, white: 0, ms: 250},
        {phase: 3, active: 'none', ax: 0, ay: 0, flash: 1, white: 0, ms: 80},
        {phase: 3, active: 'none', ax: 0, ay: 0, flash: 0, white: 0, ms: 80},
        {phase: 3, active: 'none', ax: 0, ay: 0, flash: 1, white: 0, ms: 80},
        {phase: 4, active: 'none', ax: 0, ay: 0, flash: 0, white: 0, ms: 100},
        {phase: 5, active: 'none', ax: 0, ay: 0, flash: 0, white: 0, ms: 450},
        {phase: 5, active: 'none', ax: 0, ay: 0, flash: 0, white: 1, ms: 120},
        {phase: 5, active: 'none', ax: 0, ay: 0, flash: 0, white: 0, ms: 120},
        {phase: 5, active: 'none', ax: 0, ay: 0, flash: 0, white: 1, ms: 450},
    ]

    return sequence.map(spec => ({lines: renderFrame(spec), ms: spec.ms}))

    function renderFrame (spec: Frame): string[] {
        const at = (y: number, x: number): PiColor => logoCellColor(
            spec.phase, spec.active, spec.ax, spec.ay, spec.flash, spec.white, y, x,
        )
        const lane = COLUMNS.map(x => laneCell(at(2, x))).join('')
        const upper = COLUMNS.map(x => cell(at(3, x), at(4, x))).join('')
        const lower = COLUMNS.map(x => cell(at(5, x), at(6, x))).join('')
        return [lane, upper, lower]

        function cell (upper: PiColor, lower: PiColor): string {
            if (upper === 'panel') {
                return lower === 'panel' ? ' ' : `${FG[lower]}▄${RESET}`
            }
            if (lower === 'panel') {
                return `${FG[upper]}▀${RESET}`
            }
            return upper === lower
                ? `${FG[upper]}█${RESET}`
                : `${FG[upper]}${BG[lower]}▀${RESET}`
        }

        function laneCell (color: PiColor): string {
            return color === 'panel' ? ' ' : `${FG[color]}▄${RESET}`
        }

        /** Port of install.sh `set_logo_cell_color`. */
        function logoCellColor (
            phase: number,
            active: Active,
            ax: number,
            ay: number,
            flash: number,
            white: number,
            y: number,
            x: number,
        ): PiColor {
            if (white === 1) {
                return inCells(y, x, WHITE_FLASH) ? 'white' : 'panel'
            }
            if (flash === 1 && y === 6 && x >= 1 && x <= 6) return 'flash'

            if (active === 'left' && inPiece(y, x, ay, ax, PIECE_LEFT)) return 'blue'
            if (active === 'top' && inPiece(y, x, ay, ax, PIECE_TOP)) return 'coral'
            if (active === 'right' && inPiece(y, x, ay, ax, PIECE_RIGHT)) return 'gold'

            if (phase === 4) {
                if (inCells(y, x, PHASE4_CORAL)) return 'coral'
                if (inCells(y, x, PHASE4_BLUE)) return 'blue'
                if (inCells(y, x, PHASE4_GOLD)) return 'gold'
                return 'panel'
            }

            if (phase >= 5) {
                if (inCells(y, x, PHASE5_CORAL)) return 'coral'
                if (inCells(y, x, PHASE5_BLUE)) return 'blue'
                if (inCells(y, x, PHASE5_GOLD)) return 'gold'
                return 'panel'
            }

            if (phase <= 3 && inCells(y, x, PHASE3_TURQUOISE)) return 'turquoise'
            if (phase >= 2 && inCells(y, x, PHASE4_CORAL)) return 'coral'
            if (phase >= 1 && inCells(y, x, PHASE4_BLUE)) return 'blue'
            if (phase >= 3 && inCells(y, x, PHASE3_GOLD)) return 'gold'

            return 'panel'

            function inCells (y: number, x: number, cells: Cell[]): boolean {
                return cells.some(([cy, cx]) => cy === y && cx === x)
            }

            function inPiece (
                y: number,
                x: number,
                py: number,
                px: number,
                offsets: Cell[],
            ): boolean {
                return offsets.some(([dy, dx]) => y === py + dy && x === px + dx)
            }
        }
    }
}
