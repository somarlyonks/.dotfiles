/**
 * stream-output
 *
 * Decrypt transition for streamed assistant text and visible thinking text.
 * Tool calls and tool output are untouched. Rendered Markdown lines are
 * post-processed (never the Markdown source): newly visible characters appear
 * as same-width random glyphs, resolve left to right at a steady cadence, and
 * keep wrapping, tables and Markdown parsing unchanged. Glyph colors sweep
 * between the theme accent and a highlight, restoring each character's original
 * foreground color while preserving surrounding styles.
 *
 * `AssistantMessageComponent` is not replaceable through the extension API,
 * so its `render` method is wrapped. A hidden empty widget provides the TUI
 * instance used for animation ticks.
 */

import {
    AssistantMessageComponent,
    type ExtensionAPI,
    type ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import {
    colorToRgb,
    foregroundAnsi,
    rgbColor,
    visibleWidth,
    type TerminalColorMode,
    type TUI,
} from '@earendil-works/pi-tui'

const PATCH_KEY = Symbol.for('pi.stream-output.patch.v1')
const WIDGET_KEY = 'stream-output'

// Frames tick at ~30 fps; a char reveals every REVEAL_STEP_MS and stays
// scrambled for SCRAMBLE_MS.
const FRAME_MS = 33
const SCRAMBLE_FRAME_MS = 55
const SCRAMBLE_MS = 180
const REVEAL_STEP_MS = 34
// Cap how far ahead characters may wait so a fast stream stays responsive.
const MAX_QUEUE_LAG_MS = 400

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u
const CJK_PUNCTUATION = new Set([...'，。、：；！？（）「」『』【】《》〈〉…'])
const NARROW_GLYPHS = [...'0123456789abcdefghijklmnopqrstuvwxyz']
const WIDE_GLYPHS = [...'解密转换全息幻影加密文字流式渲染乱码密钥']
const ANSI_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g
const ANSI_SPLIT_RE = new RegExp(`(${ANSI_RE.source})`, 'g')

const segmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'})

type OrigRender = (this: any, width: number) => string[]
type Rgb = ReturnType<typeof colorToRgb>
type Glyph = {ch: string; width: number}
type AnimatedGlyph = Glyph & {startAt: number}
type Palette = {accent: Rgb; shimmer: Rgb; mode: TerminalColorMode}
type Frame = {now: number; tick: number; palette: Palette}
type RenderState = {
    entries: AnimatedGlyph[]
    nextStartAt: number
    lineStarts: number[]
    pending: boolean
    source?: {lines: readonly string[]; label: string}
}
type PatchRecord = {origRender: OrigRender; wrapper: OrigRender; runtime?: StreamOutputRuntime}

const DEFAULT_PALETTE: Palette = {
    accent: {r: 215, g: 119, b: 87},
    shimmer: {r: 255, g: 227, b: 214},
    mode: 'truecolor',
}

function hashUnit(value: number): number {
    let n = value | 0
    n = Math.imul(n ^ (n >>> 15), 2246822519)
    n = Math.imul(n ^ (n >>> 13), 3266489917)
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296
}

function scrambleGlyph(width: number, seed: number): string {
    const pool = width === 2 ? WIDE_GLYPHS : NARROW_GLYPHS
    return pool[Math.floor(hashUnit(seed) * pool.length)]
}

function mixRgb(first: Rgb, second: Rgb, amount: number): Rgb {
    const t = Math.min(1, Math.max(0, amount))
    return {
        r: Math.round(first.r + (second.r - first.r) * t),
        g: Math.round(first.g + (second.g - first.g) * t),
        b: Math.round(first.b + (second.b - first.b) * t),
    }
}

const fgAnsi = (rgb: Rgb, mode: TerminalColorMode): string =>
    foregroundAnsi(rgbColor(rgb.r, rgb.g, rgb.b), mode)

/** Track the active foreground while scanning SGR sequences. */
function applySgr(sequence: string, restore: string): string {
    if (!sequence.startsWith('\x1b[') || !sequence.endsWith('m')) return restore
    const params = sequence.slice(2, -1).split(';')
    let next = restore
    for (let i = 0; i < params.length; i++) {
        const raw = params[i]
        const code = raw === '' ? 0 : Number(raw)
        if (!Number.isFinite(code)) continue
        if (code === 0 || code === 39) {
            next = '\x1b[39m'
        } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
            next = `\x1b[${code}m`
        } else if (code === 38 || code === 48) {
            const mode = params[i + 1]
            const valueCount = mode === '2' ? 3 : mode === '5' ? 1 : 0
            if (!valueCount || i + 1 + valueCount >= params.length) continue
            if (code === 38) next = `\x1b[38;${mode};${params.slice(i + 2, i + 2 + valueCount).join(';')}m`
            i += 1 + valueCount
        }
    }
    return next
}

/** Display width of an animatable grapheme, or 0 to leave it untouched. */
function animatableWidth(segment: string): number {
    const first = segment.codePointAt(0) ?? 0
    // Box drawing, block elements, geometric shapes and braille are UI
    // decoration (borders, bullets, progress glyphs), not text.
    if (first >= 0x2500 && first <= 0x28ff) return 0
    const asciiPrintable = segment.length === 1 && first >= 0x21 && first <= 0x7e
    if (!asciiPrintable && !LETTER_OR_DIGIT.test(segment) && !CJK_PUNCTUATION.has(segment)) return 0
    const width = visibleWidth(segment)
    return width === 1 || width === 2 ? width : 0
}

function hiddenThinkingLabel(component: any): string {
    const label = component.hideThinkingBlock && component.hiddenThinkingLabel
    return typeof label === 'string' ? label.trim() : ''
}

function extractGlyphs(lines: readonly string[], label: string): {glyphs: Glyph[]; lineStarts: number[]} {
    const glyphs: Glyph[] = []
    const lineStarts = [0]
    for (const line of lines) {
        const plain = line.replace(ANSI_RE, '')
        if (!label || plain.trim() !== label) {
            for (const {segment} of segmenter.segment(plain)) {
                const width = animatableWidth(segment)
                if (width > 0) glyphs.push({ch: segment, width})
            }
        }
        lineStarts.push(glyphs.length)
    }
    return {glyphs, lineStarts}
}

function compressPendingStarts(state: RenderState, now: number): void {
    const {entries} = state
    const limit = now + MAX_QUEUE_LAG_MS
    // Timings stay monotonic, so only the tail can be queued too far ahead.
    if (!entries.length || entries[entries.length - 1].startAt <= limit) return

    const pending = entries.filter(entry => entry.startAt > now)
    pending.sort((a, b) => a.startAt - b.startAt)
    if (pending.length === 1) {
        pending[0].startAt = limit
    } else {
        const spacing = MAX_QUEUE_LAG_MS / (pending.length - 1)
        pending.forEach((entry, order) => {
            entry.startAt = now + order * spacing
        })
    }
    state.nextStartAt = limit + REVEAL_STEP_MS
}

function syncState(state: RenderState, lines: readonly string[], label: string, now: number): void {
    const {glyphs, lineStarts} = extractGlyphs(lines, label)
    const previous = state.entries
    let common = 0
    while (
        common < previous.length && common < glyphs.length
        && previous[common].ch === glyphs[common].ch
        && previous[common].width === glyphs[common].width
    ) {
        common++
    }

    const entries = previous.slice(0, common)
    let cursor = Math.max(now, state.nextStartAt)
    for (const glyph of glyphs.slice(common)) {
        entries.push({...glyph, startAt: cursor})
        cursor += REVEAL_STEP_MS
    }
    Object.assign(state, {entries, nextStartAt: cursor, lineStarts, source: {lines, label}})
    compressPendingStarts(state, now)
}

function renderGlyph(entry: AnimatedGlyph | undefined, index: number, {now, tick, palette}: Frame, restore: string, fallback: string): string {
    if (!entry || now >= entry.startAt + SCRAMBLE_MS) return fallback
    if (now < entry.startAt) return ' '.repeat(entry.width)
    const glyph = scrambleGlyph(entry.width, index * 131 + tick * 17 + 7)
    const shimmerMix = 0.35 + 0.5 * hashUnit(index * 977 + tick * 13 + 3)
    return fgAnsi(mixRgb(palette.accent, palette.shimmer, shimmerMix), palette.mode) + glyph + restore
}

function transformLine(line: string, entries: readonly AnimatedGlyph[], start: number, frame: Frame): string {
    let result = ''
    let entryIndex = start
    let restore = '\x1b[39m'
    const tokens = line.split(ANSI_SPLIT_RE)

    for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex++) {
        const token = tokens[tokenIndex]
        if (tokenIndex % 2 === 1) {
            restore = applySgr(token, restore)
            result += token
            continue
        }
        for (const {segment} of segmenter.segment(token)) {
            const width = animatableWidth(segment)
            if (width === 0) {
                result += segment
                continue
            }
            const index = entryIndex++
            result += renderGlyph(entries[index], index, frame, restore, segment)
        }
    }
    return result
}

function transformLines(lines: readonly string[], state: RenderState, frame: Frame): string[] {
    const {entries, lineStarts} = state
    return lines.map((line, lineIndex) => {
        const start = lineStarts[lineIndex] ?? 0
        const end = lineStarts[lineIndex + 1] ?? start
        // Timings are monotonic, so a line is settled when its last entry is.
        return end > start && entries[end - 1].startAt + SCRAMBLE_MS > frame.now
            ? transformLine(line, entries, start, frame)
            : line
    })
}

function readPalette(ctx: ExtensionContext | undefined): Palette {
    try {
        const theme = ctx?.ui.theme
        if (!theme) return DEFAULT_PALETTE
        const dark = theme.appearance === 'dark'
        const accent = colorToRgb(theme.colors.accent)
        const target = dark ? {r: 255, g: 255, b: 255} : {r: 0, g: 0, b: 0}
        return {accent, shimmer: mixRgb(accent, target, dark ? 0.72 : 0.25), mode: theme.getColorMode()}
    } catch {
        return DEFAULT_PALETTE
    }
}

class StreamOutputRuntime {
    private ctx: ExtensionContext | undefined
    private tui: TUI | undefined
    private timer: ReturnType<typeof setInterval> | undefined
    private readonly states = new Map<object, RenderState>()

    constructor(ctx: ExtensionContext) {
        this.ctx = ctx
    }

    setTui(tui: TUI | undefined): void {
        this.tui = tui
    }

    dispose(): void {
        this.stopTimer()
        this.tui = undefined
        this.ctx = undefined
        this.states.clear()
    }

    renderAssistant(component: any, width: number, origRender: OrigRender): string[] {
        const lines = origRender.call(component, width)
        const streaming = Boolean(component.isStreaming)
        const existing = this.states.get(component)
        if (!streaming && !existing) return lines

        const now = Date.now()
        const label = hiddenThinkingLabel(component)
        const state = existing ?? {entries: [], nextStartAt: now, lineStarts: [], pending: false}

        if (state.source?.lines !== lines || state.source?.label !== label) {
            syncState(state, lines, label, now)
        }

        const last = state.entries[state.entries.length - 1]
        const pending = last !== undefined && last.startAt + SCRAMBLE_MS > now
        state.pending = pending
        // Keep the settled baseline while streaming so only the new suffix animates.
        if (pending || streaming) this.states.set(component, state)
        else this.states.delete(component)
        this.syncTimer()

        if (!pending) return lines
        return transformLines(lines, state, {
            now,
            tick: Math.floor(now / SCRAMBLE_FRAME_MS),
            palette: readPalette(this.ctx),
        })
    }

    private syncTimer(): void {
        const pending = [...this.states.values()].some(state => state.pending)
        if (!pending) {
            this.stopTimer()
            return
        }
        if (this.timer) return
        this.timer = setInterval(() => {
            try {
                this.tui?.requestRender()
            } catch {
                this.stopTimer()
            }
        }, FRAME_MS)
        this.timer.unref?.()
    }

    private stopTimer(): void {
        if (!this.timer) return
        clearInterval(this.timer)
        this.timer = undefined
    }
}

function installPatch(runtime: StreamOutputRuntime): void {
    const proto = AssistantMessageComponent.prototype as any
    const existing = proto[PATCH_KEY] as PatchRecord | undefined
    if (existing) {
        if (existing.runtime !== runtime) existing.runtime?.dispose()
        existing.runtime = runtime
        return
    }

    const origRender = proto.render as OrigRender
    const record = {origRender, runtime} as PatchRecord
    record.wrapper = function (this: unknown, width: number): string[] {
        const current = (AssistantMessageComponent.prototype as any)[PATCH_KEY] as PatchRecord | undefined
        const activeRuntime = current?.runtime
        if (activeRuntime) return activeRuntime.renderAssistant(this, width, origRender)
        return origRender.call(this, width)
    }
    proto[PATCH_KEY] = record
    proto.render = record.wrapper
}

function uninstallPatch(): void {
    const proto = AssistantMessageComponent.prototype as any
    const existing = proto[PATCH_KEY] as PatchRecord | undefined
    if (!existing) return
    existing.runtime?.dispose()
    existing.runtime = undefined
    if (proto.render === existing.wrapper) {
        proto.render = existing.origRender
        delete proto[PATCH_KEY]
    }
}

export default function (pi: ExtensionAPI): void {
    pi.on('session_start', (_event, ctx) => {
        uninstallPatch()
        const runtime = new StreamOutputRuntime(ctx)
        installPatch(runtime)

        ctx.ui.setWidget(WIDGET_KEY, (tui) => {
            runtime.setTui(tui)
            return {
                render: () => [],
                invalidate: () => {},
                dispose: () => runtime.setTui(undefined),
            }
        })
    })

    pi.on('session_shutdown', uninstallPatch)
}
