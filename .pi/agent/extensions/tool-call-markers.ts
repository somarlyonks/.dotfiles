/* eslint-disable no-control-regex -- control-byte/escape patterns below are intentional */

import {homedir} from 'node:os'
import {resolve} from 'node:path'
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent'
import {ToolExecutionComponent} from '@earendil-works/pi-coding-agent'
import {
    Container,
    sliceByColumn,
    truncateToWidth,
    visibleWidth,
    wrapTextWithAnsi,
} from '@earendil-works/pi-tui'

// --- Core primitives, ANSI & theme helpers ---

const INLINE_CONTROL_RE = /[\x00-\x1f\x7f]/g
const ANSI_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g

const COLLAPSED_RAIL = '▏'
const DEFAULT_TOKEN = 'dim'
const PALETTE_TOKENS = [DEFAULT_TOKEN, 'muted', 'toolOutput', 'warning', 'error'] as const

const PRESENTATION_PATCHED = Symbol.for('kg.pi.toolPresentation.v3')
const GROUPING_PATCHED = Symbol.for('kg.pi.toolGrouping.v1')

type AnyFn = (...args: any[]) => any

type Theme = {
    fg(color: string, text: string): string
    bold?(text: string): string
    getFgAnsi?(color: string): string
}

type ComponentLike = {render(width: number): string[]}
type ComponentContainer = ComponentLike & {children?: unknown[]}

type ToolExecutionRow = {
    toolName?: string
    args?: unknown
    expanded?: boolean
    isPartial?: boolean
    result?: {
        isError?: boolean
        content?: Array<{type?: unknown, text?: unknown}>
        details?: Record<string, unknown>
    }
    rendererState?: {startedAt?: unknown, endedAt?: unknown, compactTitle?: unknown}
    contentBox?: ComponentContainer
    callRendererComponent?: ComponentLike
    imageComponents?: unknown[]
    imageSpacers?: unknown[]
    getRenderShell?(): 'default' | 'self'
    getTextOutput?(): string
    setExpanded?(expanded: boolean): void
    handleMouse?(event: unknown): unknown
}

type RuntimeState = {
    theme?: Theme
    cwd: string
    promptPaths: ReadonlySet<string>
    groupCache: WeakMap<ToolExecutionRow, {key: string, rows: ToolExecutionRow[], lines: string[]}>
    collapsedCache: WeakMap<ToolExecutionRow, {key: string, lines: string[]}>
    rowVersions: WeakMap<ToolExecutionRow, number>
}

const stripAnsi = (text: string) => text.replace(ANSI_RE, '')
const sanitizeInline = (text: string) => stripAnsi(text).replace(INLINE_CONTROL_RE, ' ')
const hasVisibleContent = (line: string) => stripAnsi(line).trim().length > 0
const formatDuration = (ms: number) => `${(ms / 1000).toFixed(1)}s`
const counted = (n: number, singular: string) => `${n} ${singular}${n === 1 ? '' : 's'}`
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const textLineCount = (text: string) => (text ? text.replace(/\n$/, '').split('\n').length : 0)

// Cosmetic decoration fails open: a throwing pass must never break rendering.
function tryOr<T> (run: () => T, fallback: T): T {
    try {
        return run()
    } catch {
        return fallback
    }
}

function resourcePath (path: string, cwd: string): string {
    const local = path.startsWith('@') ? path.slice(1) : path
    return resolve(cwd, local.startsWith('~/') ? `${homedir()}/${local.slice(2)}` : local)
}

// Probed live, never cached: Pi swaps colors behind a stable theme Proxy.
const tokenAnsi = (theme: Theme, token: string): string => tryOr(() => {
    const resolved = theme.getFgAnsi?.(token)
    return typeof resolved === 'string' ? resolved : ''
}, '')

const paletteSample = (theme: Theme) => PALETTE_TOKENS.map(t => tokenAnsi(theme, t)).join(',')

function fgCollapsed (theme: Theme, color: string, text: string, bold = false): string {
    if (color !== 'error') {
        const ansi = tokenAnsi(theme, DEFAULT_TOKEN)
        if (ansi) return bold ? `${ansi}\x1b[1m${text}\x1b[22m\x1b[39m` : `${ansi}${text}\x1b[39m`
    }
    return theme.fg(color, bold && theme.bold ? theme.bold(text) : text)
}

// --- Trampoline prototype patcher ---
// Installed wrappers delegate through `proto[key]`, so hot reloads swap implementations
// in place even when buried under foreign wrappers.

type PatchRecord = {
    owner: object
    active: boolean
    orig: Record<string, AnyFn | undefined>
    own: Record<string, boolean>
    wrappers: Record<string, AnyFn>
    impl: Record<string, AnyFn | undefined>
}

function patchProto (
    component: {prototype?: unknown},
    key: symbol,
    methods: readonly string[], // suffix `?` marks optional methods
    buildImpl: (orig: Record<string, AnyFn | undefined>) => Record<string, AnyFn | undefined>,
): (() => void) | undefined {
    return tryOr(() => {
        const proto = component?.prototype as Record<string | symbol, any> | undefined
        if (!proto) return undefined

        const existing = Object.hasOwn(proto, key) ? proto[key] as PatchRecord : undefined
        const orig: Record<string, AnyFn | undefined> = existing?.orig ?? {}
        const own: Record<string, boolean> = existing?.own ?? {}
        for (const raw of methods) {
            const name = raw.replace(/\?$/, '')
            if (!(name in orig)) {
                orig[name] = proto[name] as AnyFn | undefined
                own[name] = Object.hasOwn(proto, name)
            }
            if (!raw.endsWith('?') && typeof orig[name] !== 'function') return undefined
        }

        const owner = {}
        const impl = buildImpl(orig)
        const record: PatchRecord = existing ?? {owner, active: true, orig, own, wrappers: {}, impl}
        Object.assign(record, {owner, active: true, impl})

        const restore = (name: string) => {
            if (proto[name] !== record.wrappers[name]) return
            if (record.own[name]) proto[name] = record.orig[name]
            else delete proto[name]
        }

        if (!existing) {
            try {
                for (const [name, fn] of Object.entries(impl)) {
                    if (!fn) continue
                    const wrapper = function (this: unknown, ...args: unknown[]) {
                        return ((record.active ? record.impl[name] : undefined) ?? record.orig[name])?.apply(this, args)
                    }
                    record.wrappers[name] = wrapper
                    proto[name] = wrapper
                }
                Object.defineProperty(proto, key, {configurable: true, value: record})
            } catch {
                Object.keys(record.wrappers).forEach(restore)
                return undefined
            }
        }

        return () => {
            if (record.owner !== owner) return
            record.active = false
            if (!Object.hasOwn(proto, key) || proto[key] !== record) return
            const names = Object.keys(record.wrappers)
            if (!names.every(name => proto[name] === record.wrappers[name])) return
            names.forEach(restore)
            delete proto[key]
        }
    }, undefined)
}

// --- Tool call presentation, summaries, MCP proxy & codemode ---

const TOOL_GLYPHS: Record<string, string> = {
    bash: '$', write: '+', edit: '±', ls: '≡', codemode: '¢',
    grep: '⌿', ffgrep: '⌿', find: '∇', fffind: '∇',
    web_fetch: '↗', web_search: '↗',
}

const MCP_FAILURE_ERROR_CODES: ReadonlySet<string> = new Set([
    'tool_error', 'call_failed', 'tool_not_found', 'tool_not_found_after_reconnect',
    'connect_failed', 'not_found', 'server_not_found', 'server_disabled', 'server_backoff',
    'server_not_connected', 'init_failed', 'init_timeout', 'not_initialized',
    'server_unavailable', 'not_connected', 'timeout', 'script_error',
    'missing_server', 'missing_input', 'oauth_not_supported', 'auth_start_failed',
    'not_authenticated', 'auth_complete_failed', 'query_too_long', 'unsafe_pattern',
    'invalid_pattern', 'empty_query',
])

const MCP_MODE_KEYS = ['tool', 'connect', 'describe', 'instructions', 'action'] as const
const MCP_ACTIONS = new Set(['ui-messages', 'auth-start', 'auth-complete'])
const CODEMODE_OPTIONS_PREFIX = '// @options:'

// The collapsed label of a tool call is the argument the call is *about*, never the whole args JSON.
const OPERAND_ARG_FIELDS: Readonly<Record<string, readonly string[]>> = {
    bash: ['command'],
    read: ['path', 'file_path'],
    write: ['path', 'file_path'],
    edit: ['path', 'file_path'],
    grep: ['pattern'],
    ffgrep: ['pattern'],
    find: ['pattern'],
    fffind: ['pattern'],
    web_fetch: ['url'],
    web_search: ['query'],
}

const isToolRow = (c: unknown): c is ToolExecutionRow & ComponentLike => c instanceof ToolExecutionComponent
const isPendingRow = (row: ToolExecutionRow) => row.isPartial !== false || !row.result
const hasImageResult = (row: ToolExecutionRow) =>
    row.result?.content?.some(c => c.type === 'image') === true
    || (row.imageComponents?.length ?? 0) > 0
    || (row.imageSpacers?.length ?? 0) > 0
const drawsNoRowLines = (row: ToolExecutionRow, lines: string[]) => lines.length === 0 && (row.imageComponents?.length ?? 0) === 0
const renderComponent = (c: unknown, width: number): string[] =>
    typeof (c as ComponentLike | undefined)?.render === 'function' ? (c as ComponentLike).render(width) : []

// Pi 1.11's ScrollView expects a real ChildLines (height, joinLines, anchorAt, rowOf),
// while its Container hit-tests entries. Borrow the prototype from a probe render,
// since ChildLines is not exported from @earendil-works/pi-tui.
function childLinesPrototype (): object | undefined {
    return tryOr(() => {
        const probe = new Container()
        probe.render(1)
        const childLines = (probe as unknown as {childLines?: unknown}).childLines
        if (typeof childLines !== 'object' || childLines === null) return undefined
        const proto = Object.getPrototypeOf(childLines) as Record<string, unknown> | null
        return proto
            && typeof proto.joinLines === 'function'
            && typeof proto.anchorAt === 'function'
            && typeof proto.rowOf === 'function'
            ? proto
            : undefined
    }, undefined)
}

function renderInsetBlock (width: number, build: (contentWidth: number) => string[]): string[] {
    const max = Math.max(1, width)
    const decoration = Math.min(3, Math.max(0, max - 8))
    const contentWidth = Math.max(1, max - decoration)
    const prefix = decoration > 0 ? ' ' : ''
    return ['', ...build(contentWidth).map(line => prefix + truncateToWidth(line, contentWidth, '', false))]
}

function truncateStyled (text: string, width: number, suffix = '…'): string {
    const max = Math.max(0, width)
    if (visibleWidth(text) <= max) return text
    return visibleWidth(suffix) >= max
        ? sliceByColumn(text, 0, max, true)
        : truncateToWidth(text, max, suffix, false)
}

function fitSummaryTail (head: string, tail: string, width: number, suffix = '…'): string {
    const max = Math.max(1, width)
    const headWidth = visibleWidth(head)
    const tailWidth = visibleWidth(tail)
    if (headWidth + 1 + tailWidth <= max) return `${head.trimEnd()} ${tail}`
    if (!tailWidth) return truncateStyled(head, max, suffix)
    if (!headWidth) return truncateStyled(tail, max, suffix)

    const headBudget = Math.min(headWidth, Math.max(1, max - tailWidth - 1))
    const tailBudget = Math.min(tailWidth, Math.max(0, max - headBudget - 1))
    if (!tailBudget) return truncateStyled(head, max, suffix)
    return `${truncateStyled(head, headBudget, suffix)} ${truncateStyled(tail, tailBudget, suffix)}`
}

function rowHasFailed (row: ToolExecutionRow): boolean {
    if (row.result?.isError) return true
    const code = row.result?.details?.error
    return typeof code === 'string' && MCP_FAILURE_ERROR_CODES.has(code)
}

function finiteTimestamp (row: ToolExecutionRow, key: 'startedAt' | 'endedAt'): number | undefined {
    const value = row.rendererState?.[key]
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function compactArgs (args: unknown): string {
    if (args == null) return ''
    return tryOr(() => {
        const text = JSON.stringify(args)
        return text && text !== '{}' ? text : ''
    }, String(args))
}

function squashJsonish (value: unknown): string {
    if (typeof value !== 'string') return compactArgs(value)
    const trimmed = value.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        return tryOr(() => compactArgs(JSON.parse(trimmed)), trimmed.replace(/[\r\n]+/g, ' '))
    }
    return value.replace(/[\r\n]+/g, ' ')
}

function resultText (row: ToolExecutionRow): string {
    const block = row.result?.content?.find((c): c is {type: string, text: string} => c.type === 'text' && typeof c.text === 'string')
    return block ? block.text : (row.getTextOutput?.() ?? '')
}

function diffCounts (diff: string): {added: number, removed: number} {
    let added = 0
    let removed = 0
    for (const line of diff.split('\n')) {
        if (line.startsWith('+') && !line.startsWith('+++')) added++
        else if (line.startsWith('-') && !line.startsWith('---')) removed++
    }
    return {added, removed}
}

function resultCount (row: ToolExecutionRow, text: string): number {
    const totalMatched = row.result?.details?.totalMatched
    if (typeof totalMatched === 'number' && Number.isFinite(totalMatched)) return Math.max(0, totalMatched)

    const trimmed = text.trim()
    if (!trimmed || /^(?:No matches found|No files found|\(empty directory\))/i.test(trimmed)) return 0
    const lines = trimmed.split('\n')
    if (row.toolName === 'grep' || row.toolName === 'ffgrep') {
        const matches = lines.filter(line => /^.+:\d+:/.test(line) || /^\s+\d+:/.test(line)).length
        if (matches > 0) return matches
    }
    return lines.filter(line => line.trim() && !/^\s*\[.*\]\s*$/.test(line)).length
}

function mcpProxyCallLabel (record: Record<string, unknown>): string | undefined {
    const selectors: string[] = record.search !== undefined ? ['search'] : []
    for (const key of MCP_MODE_KEYS) {
        if (record[key] === undefined) continue
        if (typeof record[key] !== 'string' || !record[key]) return undefined
        selectors.push(key)
    }
    if (selectors.length > 1) return undefined

    const server = typeof record.server === 'string' && record.server ? record.server : undefined
    const serverSuffix = server ? ` @ ${server}` : ''
    const rest: Record<string, unknown> = {...record}
    if (server) delete rest.server
    const withRest = (label: string, extra = rest) => {
        const tail = squashJsonish(extra)
        return tail ? `${label} ${tail}` : label
    }

    const key = selectors[0]
    if (!key) return withRest(server ? `mcp list ${server}` : 'mcp status')
    delete rest[key]

    if (key === 'tool') return [String(record.tool) + serverSuffix, squashJsonish(record.args)].filter(Boolean).join(' ')
    if (key === 'search') return withRest(`mcp search ${String(record.search)}`.trimEnd() + serverSuffix)
    if (key === 'action') {
        const name = String(record.action)
        if (!MCP_ACTIONS.has(name)) return undefined
        const input = name === 'auth-complete' ? (delete rest.args, squashJsonish(record.args)) : ''
        return withRest([`mcp ${name}${serverSuffix}`, input].filter(Boolean).join(' '))
    }
    return withRest(`mcp ${key} ${String(record[key])}`, server ? {...rest, server} : rest)
}

function selfRenderedCallLabel (row: ToolExecutionRow): string {
    const token = row.toolName ?? 'tool'
    const {args} = row
    if (isRecord(args)) {
        if (token === 'mcp') {
            const label = mcpProxyCallLabel(args)
            if (label) return label
            const json = squashJsonish(args)
            return json ? `mcp ${json}` : 'mcp status'
        }
    }
    const rawTitle = row.rendererState?.compactTitle
    const title = typeof rawTitle === 'string' ? rawTitle.trim() : ''
    if (title && title !== token) return title
    const json = squashJsonish(args)
    return json ? `${token} ${json}` : (title || token)
}

function renderedCallSummary (row: ToolExecutionRow, width: number): string {
    const component = row.callRendererComponent ?? row.contentBox?.children?.[0]
    const visibleLines = renderComponent(component, Math.max(1, width)).filter(hasVisibleContent)
    const lines = visibleLines.slice(0, 3).map(l => sanitizeInline(l).trim())
    const first = lines[0]
    if (!first) return compactArgs(row.args)

    const [prefix, head] = /^(\S+)\s*/.exec(first)!
    const expected = row.toolName === 'bash' ? '$' : row.toolName
    const stripped = head === expected || (row.toolName === 'read' && head === '[skill]')
        ? first.slice(prefix.length)
        : first
    const summary = stripped.replace(/\s+\([^)]*to expand\)$/i, '').trimEnd()
    const parts = [summary, ...lines.slice(1), ...(visibleLines.length > 3 ? ['…'] : [])]
    return parts.filter(Boolean).join(' · ') || compactArgs(row.args)
}

// Streaming tool arguments arrive as partial JSON text, so one field must be readable from either form.
function jsonStringField (raw: string, field: string): string | undefined {
    const parsed: unknown = tryOr(() => JSON.parse(raw), undefined)
    const value = isRecord(parsed) ? parsed[field] : undefined
    return typeof value === 'string' ? value : truncatedJsonStringField(raw, field)
}

function truncatedJsonStringField (raw: string, field: string): string | undefined {
    if (!raw.endsWith('...')) return undefined
    const prefix = raw.slice(0, -3)
    const match = new RegExp(`^\\{\\s*"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\(?:["\\\\/bfnrt]|u[\\da-fA-F]{4}))*)`).exec(prefix)
    if (!match) return undefined
    const closed = prefix[match[0].length] === '"'
    return tryOr(() => {
        const value: unknown = JSON.parse(`"${match[1]}"`)
        return typeof value === 'string' ? (closed ? value : `${value}…`) : undefined
    }, undefined)
}

function argsStringField (args: unknown, fields: readonly string[]): string | undefined {
    if (typeof args === 'string') {
        for (const field of fields) {
            const value = jsonStringField(args, field)
            if (value) return value
        }
        return undefined
    }
    for (const field of fields) {
        const value = isRecord(args) ? args[field] : undefined
        if (typeof value === 'string' && value) return value
    }
    return undefined
}

function codemodeBashCommand (args: unknown): string | undefined {
    return typeof args === 'string' ? jsonStringField(args, 'command') : undefined
}

function singleLine (text: string): string {
    return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).join(' ')
}

function codemodeCallLabel (row: ToolExecutionRow): string | undefined {
    if (row.toolName !== 'codemode') return undefined
    const parts: string[] = []

    const calls = row.result?.details?.calls
    if (Array.isArray(calls) && calls.length > 0) {
        const counts = new Map<string, number>()
        const labels = new Map<string, {name: string, preview: string}>()
        for (const call of calls) {
            if (!isRecord(call) || typeof call.name !== 'string' || !call.name) continue
            const command = call.name === 'bash' ? codemodeBashCommand(call.args) : undefined
            const preview = command === undefined ? '' : sanitizeInline(command).trim()
            counts.set(call.name, (counts.get(call.name) ?? 0) + 1)
            labels.set(preview ? `${call.name} ${preview}` : call.name, {name: call.name, preview})
        }
        if (counts.size > 0) {
            parts.push([...labels.values()].map(({name, preview}) => {
                const count = counts.get(name)
                counts.delete(name)
                const heading = count ? `${name} ×${count}` : name
                return preview ? `${heading} ${preview}` : heading
            }).join(', '))
        }
    }

    const code = isRecord(row.args) ? row.args.code : undefined
    if (typeof code === 'string') {
        const firstLine = code.split(/\r?\n/, 1)[0]!.trimStart()
        if (firstLine.startsWith(CODEMODE_OPTIONS_PREFIX)) {
            const parsed = tryOr<unknown>(() => JSON.parse(firstLine.slice(CODEMODE_OPTIONS_PREFIX.length)), undefined)
            if (isRecord(parsed)) {
                const params = Object.entries(parsed).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ')
                if (params) parts.push(params)
            }
        }
    }

    return parts.length > 0 ? parts.join(' · ') : undefined
}

function readGlyph (row: ToolExecutionRow, state: RuntimeState): string {
    const path = isRecord(row.args) ? row.args.path : undefined
    if (typeof path !== 'string') return '●'
    const local = path.startsWith('@') ? path.slice(1) : path
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(local)) return '●'
    if (/(?:^|[/\\])SKILL\.md$/.test(local)) return '§'
    return state.promptPaths.has(resourcePath(local, state.cwd)) ? '≡' : '●'
}

function toolOutcomeSummary (row: ToolExecutionRow): string | undefined {
    if (row.getRenderShell?.() === 'self') {
        const diff = row.toolName === 'edit' ? row.result?.details?.diff : undefined
        if (typeof diff === 'string' && diff) {
            const {added, removed} = diffCounts(diff)
            return added + removed === 0 ? 'applied' : `+${added}/-${removed}`
        }
        return 'done'
    }
    if (row.expanded !== false || hasImageResult(row)) return undefined
    const text = resultText(row)
    switch (row.toolName) {
        case 'bash': {
            const startedAt = finiteTimestamp(row, 'startedAt')
            const endedAt = finiteTimestamp(row, 'endedAt')
            return startedAt === undefined || endedAt === undefined
                ? 'done'
                : `done · ${formatDuration(Math.max(0, endedAt - startedAt))}`
        }
        case 'read': {
            const outputLines = (row.result?.details?.truncation as {outputLines?: unknown} | undefined)?.outputLines
            const count = typeof outputLines === 'number' && Number.isFinite(outputLines)
                ? Math.max(0, outputLines)
                : textLineCount(text.replace(/\n\n\[[^\n]*(?:more lines|showing lines)[^\n]*\]\s*$/i, ''))
            return counted(count, 'line')
        }
        case 'write': {
            const content = isRecord(row.args) ? row.args.content : undefined
            return typeof content === 'string' ? counted(textLineCount(content), 'line') : 'written'
        }
        case 'edit': {
            const diff = row.result?.details?.diff
            if (typeof diff !== 'string') return 'applied'
            const {added, removed} = diffCounts(diff)
            return `+${added}/-${removed}`
        }
        case 'grep':
        case 'ffgrep':
        case 'find':
        case 'fffind':
        case 'ls':
            return counted(resultCount(row, text), 'result')
    }
    return undefined
}

function collapsedOutcome (row: ToolExecutionRow, width: number, theme: Theme): string | undefined {
    if (rowHasFailed(row)) {
        const firstLine = resultText(row).split(/\r\n|[\r\n]/).map(l => sanitizeInline(l).trim()).find(Boolean) ?? 'error'
        const tail = `${theme.fg('error', '→')} ${theme.fg('error', firstLine)}`
        return truncateStyled(tail, Math.max(3, Math.floor(width / 2)), theme.fg('error', '…'))
    }
    if (isPendingRow(row)) {
        const startedAt = row.toolName === 'bash' ? finiteTimestamp(row, 'startedAt') : undefined
        const elapsed = startedAt === undefined ? undefined : formatDuration(Math.max(0, Date.now() - startedAt))
        return theme.fg('warning', elapsed ? `… · ${elapsed}` : '…')
    }
    const summary = toolOutcomeSummary(row)
    return summary ? fgCollapsed(theme, 'toolOutput', `→ ${summary}`) : undefined
}

function callSummary (row: ToolExecutionRow, width: number): string {
    const fields = OPERAND_ARG_FIELDS[row.toolName ?? '']
    const operand = fields ? argsStringField(row.args, fields) : undefined
    if (operand) return singleLine(operand)
    const selfRendered = row.getRenderShell?.() === 'self'
    const source = codemodeCallLabel(row) ?? (selfRendered ? selfRenderedCallLabel(row) : renderedCallSummary(row, width))
    const text = sanitizeInline(source).trim()
    if (selfRendered) {
        const token = row.toolName ?? 'tool'
        if (text.startsWith(token)) {
            const rest = text.slice(token.length)
            if (/^:?\s|^:$/.test(rest)) return rest.replace(/^:?\s*/, '')
        }
    }
    return text
}

function collapsedRowLine (row: ToolExecutionRow, width: number, theme: Theme, state: RuntimeState): string {
    const color = rowHasFailed(row) ? 'error' : 'muted'
    const glyph = row.toolName === 'read' ? readGlyph(row, state) : (TOOL_GLYPHS[row.toolName ?? ''] ?? '*')
    const anchor = `\x1b[2m${fgCollapsed(theme, 'muted', COLLAPSED_RAIL)}\x1b[22m${fgCollapsed(theme, color, glyph, true)} `
    const budget = Math.max(1, width - visibleWidth(anchor))
    const content = fgCollapsed(theme, color, callSummary(row, budget) || '(no arguments)')
    const outcome = collapsedOutcome(row, budget, theme)
    const suffix = fgCollapsed(theme, color, '…')
    return anchor + (outcome ? fitSummaryTail(content, outcome, budget, suffix) : truncateStyled(content, budget, suffix))
}

function renderCollapsedToolRow (row: ToolExecutionRow, width: number, theme: Theme, state: RuntimeState): string[] {
    return renderInsetBlock(width, (contentWidth) => {
        const body = [collapsedRowLine(row, contentWidth, theme, state)]
        if (!hasImageResult(row)) return body

        const output = row.getTextOutput?.() || resultText(row)
        if (output) {
            const sanitized = output.split('\n').map(sanitizeInline).join('\n')
            body.push('', ...wrapTextWithAnsi(fgCollapsed(theme, 'toolOutput', sanitized), contentWidth))
        }
        for (let i = 0; i < (row.imageComponents?.length ?? 0); i++) {
            body.push(...renderComponent(row.imageSpacers?.[i], contentWidth))
            body.push(...renderComponent(row.imageComponents?.[i], contentWidth))
        }
        return body
    })
}

// --- Grouping logic ---

function renderGroupedToolRows (rows: ToolExecutionRow[], width: number, theme: Theme, state: RuntimeState): string[] {
    const head = rows[0]!
    const hasLive = rows.some(isPendingRow)
    const key = `${width}|${paletteSample(theme)}|${rows.map(r => state.rowVersions.get(r) ?? 0).join(',')}`
    const cached = state.groupCache.get(head)
    if (!hasLive && cached?.key === key && cached.rows.length === rows.length && cached.rows.every((r, i) => r === rows[i])) {
        return cached.lines
    }

    const lines = renderInsetBlock(width, contentWidth => rows.map(r => collapsedRowLine(r, contentWidth, theme, state)))
    if (hasLive) state.groupCache.delete(head)
    else state.groupCache.set(head, {key, rows: [...rows], lines})
    return lines
}

function renderContainerWithToolGroups (children: unknown[], width: number, theme: Theme, state: RuntimeState) {
    const lines: string[] = []
    const parts: string[][] = children.map(() => [])
    const rendered: Array<string[] | undefined> = []
    const renderAt = (i: number): string[] => rendered[i] ?? (rendered[i] = renderComponent(children[i], width))
    const isGroupable = (child: unknown, i: number): child is ToolExecutionRow & ComponentLike =>
        isToolRow(child) && child.expanded === false && !hasImageResult(child) && !drawsNoRowLines(child, renderAt(i))
    const pushUngrouped = (i: number) => {
        const drawn = renderAt(i)
        lines.push(...drawn)
        parts[i] = drawn
    }

    for (let i = 0; i < children.length; i++) {
        const child = children[i]
        if (!isGroupable(child, i)) {
            pushUngrouped(i)
            continue
        }

        const rows: ToolExecutionRow[] = [child]
        const indices: number[] = [i]
        for (let j = i + 1; j < children.length; j++) {
            const candidate = children[j]
            if (isToolRow(candidate)) {
                if (!isGroupable(candidate, j)) break
                rows.push(candidate)
                indices.push(j)
                continue
            }
            if (renderAt(j).some(hasVisibleContent)) break
        }

        if (rows.length === 1) {
            pushUngrouped(i)
            continue
        }

        const blockLines = renderGroupedToolRows(rows, width, theme, state)
        lines.push(...blockLines)
        // First member absorbs the leading blank line; each subsequent member owns one line.
        parts[indices[0]!] = blockLines.slice(0, 2)
        for (let m = 1; m < indices.length; m++) {
            parts[indices[m]!] = [blockLines[m + 1]!]
        }
        i = indices.at(-1)!
    }

    return {lines, parts}
}

// --- Extension entrypoint ---

export default function (pi: ExtensionAPI) {
    const childLinesProto = childLinesPrototype()
    const state: RuntimeState = {
        cwd: process.cwd(),
        promptPaths: new Set(),
        groupCache: new WeakMap(),
        collapsedCache: new WeakMap(),
        rowVersions: new WeakMap(),
    }

    const unpatchPresentation = patchProto(ToolExecutionComponent, PRESENTATION_PATCHED, ['render', 'updateDisplay', 'handleMouse?'], orig => ({
        updateDisplay (this: ToolExecutionRow): void {
            state.rowVersions.set(this, (state.rowVersions.get(this) ?? 0) + 1)
            state.groupCache.delete(this)
            state.collapsedCache.delete(this)
            orig.updateDisplay!.call(this)
        },
        handleMouse: typeof orig.handleMouse === 'function'
            ? function (this: ToolExecutionRow, event: unknown): unknown {
                const e = event as {type?: unknown, button?: unknown}
                if (
                    state.theme && this.expanded === false && this.result
                    && e?.type === 'click' && e.button === 'left' && typeof this.setExpanded === 'function'
                ) {
                    this.setExpanded(true)
                    return {handled: true}
                }
                return orig.handleMouse!.call(this, event)
            }
            : undefined,
        render (this: ToolExecutionRow, width: number): string[] {
            const {theme} = state
            if (typeof this.expanded !== 'boolean' || typeof this.isPartial !== 'boolean' || this.expanded || !theme) {
                return orig.render!.call(this, width) as string[]
            }
            // DO NOT REMOVE this cache: Pi re-renders the transcript per keystroke (~80ms/keystroke without it).
            const cacheKey = this.isPartial
                ? undefined
                : `${width}|${this.result ? 1 : 0}|${this.result?.isError ? 1 : 0}|${state.rowVersions.get(this) ?? 0}|${paletteSample(theme)}`
            if (cacheKey) {
                const cached = state.collapsedCache.get(this)
                if (cached?.key === cacheKey) return cached.lines
            }
            const lines = orig.render!.call(this, width) as string[]
            if (drawsNoRowLines(this, lines)) return lines
            return tryOr(() => {
                const collapsed = renderCollapsedToolRow(this, width, theme, state)
                if (cacheKey) state.collapsedCache.set(this, {key: cacheKey, lines: collapsed})
                return collapsed
            }, lines)
        },
    }))

    const unpatchGrouping = unpatchPresentation
        ? patchProto(Container, GROUPING_PATCHED, ['render'], orig => ({
                render (this: ComponentContainer, width: number): string[] {
                    const {children} = this
                    const {theme} = state
                    if (!theme || !Array.isArray(children) || !children.some(isToolRow)) {
                        return orig.render!.call(this, width) as string[]
                    }
                    try {
                        const drawn = renderContainerWithToolGroups(children, width, theme, state)
                        // Pi 1.11 hit-tests via `ChildLines.entries`; Pi 1.10 used `parts`.
                        const layout = {
                            width,
                            children: [...children],
                            parts: drawn.parts,
                            lines: drawn.lines,
                            entries: drawn.parts.map(lines => ({kind: 'lines', lines})),
                        }
                        ;(this as {childLines?: unknown}).childLines = childLinesProto
                            ? Object.assign(Object.create(childLinesProto), layout, {
                                height: drawn.lines.length,
                                joined: drawn.lines,
                            })
                            : layout
                        return drawn.lines
                    } catch {
                        return orig.render!.call(this, width) as string[]
                    }
                },
            }))
        : undefined

    pi.on('session_start', (_event, ctx) => {
        state.theme = ctx.ui.theme
        state.cwd = ctx.cwd ?? process.cwd()
        state.promptPaths = new Set(
            (pi.getCommands?.() ?? []).flatMap(cmd =>
                cmd.source === 'prompt' && typeof cmd.sourceInfo?.path === 'string'
                    ? [resourcePath(cmd.sourceInfo.path, state.cwd)]
                    : [],
            ),
        )
        state.groupCache = new WeakMap()
        state.collapsedCache = new WeakMap()
        ctx.ui.setToolsExpanded(false)
    })

    pi.on('session_shutdown', () => {
        unpatchGrouping?.()
        unpatchPresentation?.()
    })
}
