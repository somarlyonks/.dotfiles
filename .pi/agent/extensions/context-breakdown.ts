/**
 * context-breakdown
 *
 * `/context` shows where the current context window is spent, modelled on
 * Antigravity's `/context` panel. Categories mirror Antigravity's; Pi has
 * no subagent fraction of its own, so subagent output lands in Tool calls
 * via tool-result messages.
 *
 * Conversation tokens are estimated the way Pi estimates them for
 * compaction (chars/4) over the session projection. chars/4 is off by
 * content type — code and JSON run denser than prose — so the categories are
 * scaled by `provider total / estimated total`, the only ground truth there
 * is. The factor is keyed per model (tokenizers differ), kept in this
 * session's own entries, and reused when no provider total is available
 * (right after compaction, before the next response). System categories come
 * from `getSystemPromptOptions()` — base inputs, without per-turn
 * `before_agent_start` rewrites.
 *
 * The overlay is transient: it never enters the transcript or the model
 * context. Outside the TUI it falls back to a notification or stdout.
 */

import type {ExtensionAPI, ExtensionCommandContext, ExtensionContext, Theme} from '@earendil-works/pi-coding-agent'
import {estimateTokens, formatSkillsForPrompt} from '@earendil-works/pi-coding-agent'
import {Key, matchesKey, truncateToWidth, type Component, type TUI} from '@earendil-works/pi-tui'

const BAR_SEGMENTS = 48

type Marker = '●' | '◆' | '○'

interface CategoryRow {
    label: string
    marker: Marker
    tokens: number
}

interface ContextBreakdown {
    title: string
    window: number
    used: number
    rows: CategoryRow[]
    /** Multiplier applied to the chars/4 categories, and where it came from. */
    calibration: {factor: number, source: 'reported' | 'remembered' | 'none'}
}

/** Custom entry holding this session's last calibration, keyed by model. */
const ENTRY_TYPE = 'context-breakdown'

interface Calibration {
    model: string
    factor: number
}

/** Per-session calibration, restored from the session's own entries. */
interface CalibrationState {
    last?: Calibration
}

function modelKey (model: {provider: string, id: string} | undefined): string {
    return model ? `${model.provider}/${model.id}` : 'unknown'
}

/** The last calibration this session recorded, if any. */
function restoreCalibration (ctx: ExtensionContext): Calibration | undefined {
    let last: Calibration | undefined
    for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type !== 'custom' || entry.customType !== ENTRY_TYPE) continue
        const data = entry.data as Partial<Calibration> | undefined
        if (typeof data?.model === 'string' && typeof data.factor === 'number') {
            last = {model: data.model, factor: data.factor}
        }
    }
    return last
}

function tokensFromChars (chars: number): number {
    return Math.ceil(chars / 4)
}

function formatTokens (tokens: number): string {
    if (tokens < 1000) return `${tokens}`
    if (tokens < 1_000_000) return trimDecimal((tokens / 1000).toFixed(1)) + 'k'
    return trimDecimal((tokens / 1_000_000).toFixed(1)) + 'M'
}

function trimDecimal (text: string): string {
    return text.endsWith('.0') ? text.slice(0, -2) : text
}

function formatPercent (part: number, whole: number): string {
    return whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : '—'
}

function capitalize (text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1)
}

function stringifyTool (tool: {name: string, description?: string, parameters?: unknown}): string {
    try {
        return JSON.stringify({
            name: tool.name,
            description: tool.description ?? '',
            parameters: tool.parameters ?? {},
        })
    } catch {
        return `${tool.name} ${tool.description ?? ''}`
    }
}

/** Mirrors Pi's buildRules rendering, without the section tags. */
function rulesSectionChars (ctx: ExtensionCommandContext): number {
    const options = ctx.getSystemPromptOptions()
    if (options.customPrompt) return 0

    const selectedTools = options.selectedTools ?? ['read', 'bash', 'edit', 'write']
    const hiddenTools = options.hiddenTools ?? []
    const declaredTools = selectedTools.filter(name => !hiddenTools.includes(name))
    const toolGuidelines = options.toolGuidelines ?? {}
    const promptGuidelines = options.promptGuidelines ?? []

    const rules: string[] = []
    const seen = new Set<string>()
    const addRule = (rule: string): void => {
        const normalized = rule.trim()
        if (!normalized || seen.has(normalized)) return
        seen.add(normalized)
        rules.push(normalized)
    }

    const hasBash = declaredTools.includes('bash')
    const hasPowerShell = declaredTools.includes('powershell')
    const hasGrep = declaredTools.includes('grep')
    const hasFind = declaredTools.includes('find')
    const hasLs = declaredTools.includes('ls')
    if ((hasBash || hasPowerShell) && !hasGrep && !hasFind && !hasLs) {
        if (hasBash && hasPowerShell) addRule('Use bash or PowerShell for file operations like listing, searching, and finding files')
        else if (hasPowerShell) addRule('Use PowerShell for file operations like listing, searching, and finding files')
        else addRule('Use bash for file operations like ls, rg, find')
    }
    for (const name of declaredTools) {
        for (const rule of toolGuidelines[name] ?? []) addRule(rule)
    }
    for (const rule of promptGuidelines) addRule(rule)
    addRule('Be concise in your responses')
    addRule('Show file paths clearly when working with files')

    return rules.map(rule => `- ${rule}`).join('\n').length
}

function toolsSectionChars (ctx: ExtensionCommandContext): number {
    const options = ctx.getSystemPromptOptions()
    if (options.customPrompt) return 0

    const selectedTools = options.selectedTools ?? ['read', 'bash', 'edit', 'write']
    const hiddenTools = options.hiddenTools ?? []
    const toolSnippets = options.toolSnippets ?? {}
    const visibleTools = selectedTools.filter(name => !hiddenTools.includes(name) && !!toolSnippets[name])
    const tools = visibleTools.length > 0
        ? visibleTools.map(name => `- ${name}: ${toolSnippets[name]}`).join('\n')
        : '(none)'
    return `${tools}\n\nAdditional tools may be available.`.length
}

function projectContextChars (ctx: ExtensionCommandContext): number {
    const contextFiles = ctx.getSystemPromptOptions().contextFiles ?? []
    if (contextFiles.length === 0) return 0
    return [
        'Project-specific instructions and guidelines:',
        ...contextFiles.map(file => `<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>`),
    ].join('\n\n').length
}

function skillsSectionChars (ctx: ExtensionCommandContext): number {
    const options = ctx.getSystemPromptOptions()
    const skills = options.skills ?? []
    if (skills.length === 0) return 0

    const selectedTools = options.selectedTools ?? ['read', 'bash', 'edit', 'write']
    const hiddenTools = options.hiddenTools ?? []
    const declaredTools = selectedTools.filter(name => !hiddenTools.includes(name))
    // Same reader choice Pi makes when rendering the section.
    const reader = (['read', 'bash'] as const).find(name => declaredTools.includes(name))
        ?? (selectedTools.some(name => name === 'read' || name === 'bash') ? 'indirect' as const : undefined)
    if (!reader) return 0

    return formatSkillsForPrompt(skills, reader).trim().length
}

/** Assistant messages split per content block; other roles use Pi's estimator whole. */
function conversationBreakdown (ctx: ExtensionCommandContext): {
    userMessages: number
    agentResponses: number
    toolCalls: number
    compactionSummary: number
    customMessages: number
} {
    const messages = ctx.sessionManager.buildSessionProjection().messages

    let userMessages = 0
    let toolResults = 0
    let compactionSummary = 0
    let customMessages = 0
    let agentChars = 0
    let toolCallChars = 0

    for (const message of messages) {
        switch (message.role) {
            case 'system':
                // Accounted separately from the current prompt options below.
                break
            case 'user':
            case 'bashExecution':
                userMessages += estimateTokens(message)
                break
            case 'assistant':
                for (const block of message.content) {
                    if (block.type === 'text') agentChars += block.text.length
                    else if (block.type === 'thinking') agentChars += block.thinking.length
                    else if (block.type === 'toolCall') toolCallChars += block.name.length + JSON.stringify(block.arguments ?? {}).length
                }
                break
            case 'toolResult':
                toolResults += estimateTokens(message)
                break
            case 'compactionSummary':
            case 'branchSummary':
                compactionSummary += estimateTokens(message)
                break
            case 'custom':
                customMessages += estimateTokens(message)
                break
        }
    }

    return {
        userMessages,
        agentResponses: tokensFromChars(agentChars),
        toolCalls: tokensFromChars(toolCallChars) + toolResults,
        compactionSummary,
        customMessages,
    }
}

function systemBreakdown (pi: ExtensionAPI, ctx: ExtensionCommandContext): {
    systemPrompt: number
    systemTools: number
    rules: number
    skills: number
} {
    const options = ctx.getSystemPromptOptions()
    const prompt = ctx.getSystemPrompt()

    const rulesChars = rulesSectionChars(ctx)
    const projectContext = projectContextChars(ctx)
    const skillsChars = skillsSectionChars(ctx)
    const customSectionsChars = Object.values(options.sections ?? {}).reduce(
        (sum, content) => sum + (content ? content.length : 0), 0,
    )
    const addendumChars = (options.appendSystemPrompt ?? '').length

    // A forced prompt is opaque: no sections to carve out of it.
    let systemPromptChars: number
    if (options.forceSystemPrompt !== undefined) {
        systemPromptChars = prompt.length
    } else {
        // The remainder (preamble, docs, cwd, tags) is the system prompt proper.
        const carvedOut = toolsSectionChars(ctx) + rulesChars + projectContext + skillsChars
            + customSectionsChars + addendumChars
        systemPromptChars = Math.max(prompt.length - carvedOut, 0)
    }

    const declarationsChars = pi.getActiveTools()
        .map(name => pi.getAllTools().find(tool => tool.name === name))
        .filter(tool => tool !== undefined)
        .reduce((sum, tool) => sum + stringifyTool(tool).length, 0)

    return {
        systemPrompt: tokensFromChars(systemPromptChars),
        systemTools: tokensFromChars(toolsSectionChars(ctx) + declarationsChars),
        rules: tokensFromChars(rulesChars + projectContext),
        skills: tokensFromChars(skillsChars),
    }
}

function buildBreakdown (pi: ExtensionAPI, ctx: ExtensionCommandContext, state: CalibrationState): ContextBreakdown {
    const conversation = conversationBreakdown(ctx)
    const system = systemBreakdown(pi, ctx)

    const rows: CategoryRow[] = [
        {label: 'User messages', marker: '●', tokens: conversation.userMessages},
        {label: 'Agent responses', marker: '●', tokens: conversation.agentResponses},
        {label: 'Tool calls', marker: '●', tokens: conversation.toolCalls},
    ]
    if (conversation.compactionSummary > 0) {
        rows.push({label: 'Compaction summary', marker: '●', tokens: conversation.compactionSummary})
    }
    if (conversation.customMessages > 0) {
        rows.push({label: 'Custom messages', marker: '●', tokens: conversation.customMessages})
    }
    rows.push(
        {label: 'System prompt', marker: '◆', tokens: system.systemPrompt},
        {label: 'System tools', marker: '◆', tokens: system.systemTools},
        {label: 'Rules', marker: '◆', tokens: system.rules},
        {label: 'Skills', marker: '◆', tokens: system.skills},
    )

    const usage = ctx.getContextUsage()
    const window = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0
    const estimated = rows.reduce((sum, row) => sum + row.tokens, 0)
    // A fresh session reports 0 before the first provider response; the
    // category estimates are the only total available then.
    const usedReported = usage?.tokens != null && !(usage.tokens === 0 && estimated > 0)
    const key = modelKey(ctx.model)

    const computed = usedReported ? usage!.tokens! / estimated : undefined
    const remembered = state.last?.model === key ? state.last.factor : undefined
    const source = computed !== undefined ? 'reported' : remembered !== undefined ? 'remembered' : 'none'
    const factor = computed ?? remembered ?? 1

    // Drift is expected as the content mix changes; persist only a real shift.
    if (computed !== undefined && (!state.last
        || state.last.model !== key
        || Math.abs(computed - state.last.factor) > state.last.factor * 0.02)) {
        state.last = {model: key, factor: computed}
        pi.appendEntry<Calibration>(ENTRY_TYPE, state.last)
    }

    const used = usedReported ? usage!.tokens! : Math.round(estimated * factor)
    const scaled = scaleRows(rows, factor, used)

    if (window > 0) {
        scaled.push({label: 'Free space', marker: '○', tokens: Math.max(window - used, 0)})
    }

    const model = ctx.model
    const modelName = model ? (model.name ?? model.id) : 'unknown model'
    const thinking = ctx.thinkingLevel && ctx.thinkingLevel !== 'off' ? ` (${capitalize(ctx.thinkingLevel)})` : ''
    const title = window > 0
        ? `${modelName}${thinking} · ${formatTokens(used)}/${formatTokens(window)} tokens (${formatPercent(used, window)})`
        : `${modelName}${thinking} · ${formatTokens(used)} tokens`

    return {title, window, used, rows: scaled, calibration: {factor, source}}
}

/**
 * Apply the calibration factor and put the rounding remainder on the largest
 * row, so the categories add up to the provider total exactly.
 */
function scaleRows (rows: CategoryRow[], factor: number, target: number): CategoryRow[] {
    const scaled = rows.map(row => ({...row, tokens: Math.max(0, Math.round(row.tokens * factor))}))
    const remainder = target - scaled.reduce((sum, row) => sum + row.tokens, 0)
    if (remainder === 0 || scaled.length === 0) return scaled

    const largest = scaled.reduce((best, row, index) => row.tokens > scaled[best].tokens ? index : best, 0)
    scaled[largest] = {...scaled[largest], tokens: Math.max(0, scaled[largest].tokens + remainder)}
    return scaled
}

function plainLines (breakdown: ContextBreakdown): string[] {
    const lines = [
        'Context Usage',
        breakdown.title,
        '',
        'Token usage by category',
        ...breakdown.rows.map(row =>
            `${row.marker} ${row.label}: ${formatTokens(row.tokens)} tokens (${formatPercent(row.tokens, breakdown.window)})`),
    ]
    if (breakdown.calibration.source !== 'reported') {
        lines.push('', calibrationNote(breakdown))
    }
    return lines
}

/**
 * Segment counts for the category bar, one per colour group. A group that is
 * present keeps at least one segment when the bar has room for every group,
 * because a small group (the system prompt at a fraction of a percent) would
 * otherwise round away and its colour would never appear.
 */
function barParts (
    rows: CategoryRow[],
    used: number,
    segments: number,
): {color: 'accent' | 'success', count: number}[] {
    if (used <= 0 || segments <= 0) return []

    const groups = (['accent', 'success'] as const)
        .map(color => ({
            color,
            tokens: rows
                .filter(row => row.marker === (color === 'accent' ? '●' : '◆'))
                .reduce((sum, row) => sum + row.tokens, 0),
        }))
        .filter(group => group.tokens > 0)
    if (groups.length === 0) return []

    const counted = allocateSegments(groups.map(group => group.tokens), segments)
    return groups
        .map((group, index) => ({color: group.color, count: counted[index]}))
        .filter(part => part.count > 0)
}

/** Largest-remainder allocation of `total` segments over `weights`. */
function allocateSegments (weights: number[], total: number): number[] {
    const sum = weights.reduce((acc, weight) => acc + weight, 0)
    if (sum <= 0 || total <= 0) return weights.map(() => 0)

    const exact = weights.map(weight => (weight / sum) * total)
    const counts = exact.map(value => Math.floor(value))
    let remaining = total - counts.reduce((acc, count) => acc + count, 0)

    const byFraction = exact
        .map((value, index) => ({index, fraction: value - Math.floor(value), weight: weights[index]}))
        .sort((a, b) => b.fraction - a.fraction || b.weight - a.weight)
    for (const {index} of byFraction) {
        if (remaining <= 0) break
        counts[index] += 1
        remaining -= 1
    }

    if (total >= weights.length) {
        for (const [index, count] of counts.entries()) {
            if (count > 0) continue
            const widest = counts.indexOf(Math.max(...counts))
            if (counts[widest] <= 1) break
            counts[widest] -= 1
            counts[index] = 1
        }
    }

    return counts
}

class ContextBreakdownComponent implements Component {
    private readonly tui: TUI
    private readonly theme: Theme
    private readonly breakdown: ContextBreakdown
    private readonly onDone: () => void
    private scrollOffset = 0

    constructor (tui: TUI, theme: Theme, breakdown: ContextBreakdown, onDone: () => void) {
        this.tui = tui
        this.theme = theme
        this.breakdown = breakdown
        this.onDone = onDone
    }

    invalidate (): void {}

    handleInput (data: string): void {
        if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl('c')) || data.toLowerCase() === 'q') {
            this.onDone()
            return
        }

        if (matchesKey(data, Key.up) || data.toLowerCase() === 'k') this.scrollOffset -= 1
        else if (matchesKey(data, Key.down) || data.toLowerCase() === 'j') this.scrollOffset += 1
        else return

        this.scrollOffset = Math.max(0, this.scrollOffset)
        this.tui.requestRender()
    }

    render (width: number): string[] {
        const theme = this.theme
        const border = theme.fg('accent', '─'.repeat(Math.max(width, 1)))
        const lines = this.bodyLines(width)

        const rows = this.tui.terminal.rows || 24
        const visible = Math.max(1, rows - 3)
        this.scrollOffset = Math.min(this.scrollOffset, Math.max(0, lines.length - visible))
        const windowed = lines.slice(this.scrollOffset, this.scrollOffset + visible)

        return [
            border,
            ...windowed,
            theme.fg('dim', ' ↑/↓ scroll · q to quit'),
            border,
        ]
    }

    private bodyLines (width: number): string[] {
        const theme = this.theme
        const breakdown = this.breakdown
        const labelWidth = Math.max(...breakdown.rows.map(row => row.label.length))
        const segments = Math.max(10, Math.min(BAR_SEGMENTS, width - 2))
        const usedSegments = breakdown.window > 0
            ? breakdown.used > 0
                ? Math.max(1, Math.min(segments, Math.round((breakdown.used / breakdown.window) * segments)))
                : 0
            : segments
        const parts = barParts(breakdown.rows, breakdown.used, usedSegments)
        const filled = parts.reduce((sum, part) => sum + part.count, 0)
        const bar = parts.map(part => theme.fg(part.color, '█'.repeat(part.count))).join('')
            + theme.fg('dim', '░'.repeat(Math.max(segments - filled, 0)))

        return [
            theme.fg('accent', theme.bold(' Context Usage')),
            truncateToWidth(` ${breakdown.title}`, width),
            ` ${bar}`,
            '',
            theme.fg('accent', ' Token usage by category'),
            ...breakdown.rows.map((row) => {
                const label = row.label.padEnd(labelWidth)
                const value = `${formatTokens(row.tokens)} tokens (${formatPercent(row.tokens, breakdown.window)})`
                if (row.marker === '○') return theme.fg('dim', ` ○ ${label}: ${value}`)
                const marker = theme.fg(row.marker === '◆' ? 'success' : 'accent', row.marker)
                return ` ${marker} ${label}: ${value}`
            }),
            '',
            theme.fg('dim', truncateToWidth(` ${calibrationNote(breakdown)}`, width)),
        ]
    }
}

function calibrationNote (breakdown: ContextBreakdown): string {
    const {factor, source} = breakdown.calibration
    if (source === 'none') return 'Chars/4 estimates; no provider total yet.'
    if (source === 'remembered') return `Chars/4 × ${factor.toFixed(2)}, from this session's earlier total.`
    return `Chars/4 × ${factor.toFixed(2)}, scaled to the provider total.`
}

export default function (pi: ExtensionAPI) {
    const state: CalibrationState = {}

    pi.on('session_start', (_event, ctx) => {
        state.last = restoreCalibration(ctx)
    })

    pi.registerCommand('context', {
        description: 'Show where the context window is spent (user/agent/tool/system categories)',
        handler: async (_args, ctx) => {
            const breakdown = buildBreakdown(pi, ctx, state)

            if (ctx.mode === 'tui') {
                await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
                    return new ContextBreakdownComponent(tui, theme, breakdown, () => done(undefined))
                })
                return
            }

            const text = plainLines(breakdown).join('\n')
            if (ctx.hasUI) {
                ctx.ui.notify(text, 'info')
            } else {
                console.log(text)
            }
        },
    })
}
