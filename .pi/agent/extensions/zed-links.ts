/**
 * zed-links
 *
 * Pi already emits OSC 8 `file://` hyperlinks for the titles of the read, edit,
 * write and ls tools, resolving relative paths against the session cwd. This
 * extension fills the remaining gaps:
 *
 *   1. Markdown (assistant and user messages): relative Markdown link targets,
 *      inline-code path references and bare path tokens become
 *      `zed://file/<absolute>:<line>:<column>` links.
 *   2. The grep and find tools: the searched path in the call title and every
 *      `path:line:` / `path:line:column` result line become clickable.
 *
 * Only tokens that resolve to an existing path are rewritten, and fenced code
 * blocks are skipped, so ordinary prose is left alone.
 *
 * Environment:
 *   PI_EDITOR_SCHEME  editor scheme (default `zed`; also `vscode`, `cursor`, `file`)
 *   PI_EDITOR_LINKS   set to `0` to disable the extension
 */

import {homedir} from 'node:os'
import {isAbsolute, resolve as resolvePath} from 'node:path'
import {pathToFileURL} from 'node:url'
import {statSync} from 'node:fs'

import type {ExtensionAPI, Theme} from '@earendil-works/pi-coding-agent'
import {keyHint} from '@earendil-works/pi-coding-agent'
import {getCapabilities, hyperlink, Text} from '@earendil-works/pi-tui'

const SCHEME = process.env.PI_EDITOR_SCHEME || 'zed'
const ENABLED = process.env.PI_EDITOR_LINKS !== '0'

const LINK_RE = /\[([^\]\n]*)\]\(\s*([^)\s]+?)(?:\s+"[^"]*")?\s*\)/
const CODE_RE = /`([^`\n]+)`/
const BARE_RE = /(^|[\s(])((?:\.{1,2}\/|~\/|\/)?(?:[\w.@+-]+\/)*[\w.@+-]+\.[A-Za-z][A-Za-z0-9]*)(?::(\d+))?(?::(\d+))?/
const INLINE_RE = new RegExp([LINK_RE.source, CODE_RE.source, BARE_RE.source].join('|'), 'g')

const GREP_PREVIEW_LINES = 15
const FIND_PREVIEW_LINES = 20

let baseDir = process.cwd()

type PathRef = {
    absolute: string
    line?: string
    column?: string
}

function expandHome (path: string): string {
    return path === '~' || path.startsWith('~/') ? homedir() + path.slice(1) : path
}

/** True for anything that could plausibly be a file path rather than prose. */
function looksLikePath (path: string): boolean {
    if (!path) return false
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(path)) return false
    if (path.startsWith('/') || path.startsWith('./') || path.startsWith('../') || path.startsWith('~/')) return true
    return path.includes('/') || /\.[A-Za-z][A-Za-z0-9]*$/.test(path)
}

/** Parse `path`, `path:line` or `path:line:column` into a resolved, existing ref. */
function resolveExisting (raw: string): PathRef | null {
    const match = /^(.+?)(?::(\d+))?(?::(\d+))?$/.exec(raw)
    if (!match) return null
    const path = match[1]
    if (!path) return null
    const expanded = expandHome(path)
    const absolute = isAbsolute(expanded) ? expanded : resolvePath(baseDir, expanded)
    try {
        statSync(absolute)
    } catch {
        return null
    }
    return {absolute, line: match[2], column: match[3]}
}

/** Like {@link resolveExisting}, but only for tokens that look like a path. */
function resolveRef (raw: string): PathRef | null {
    const path = /^(.+?)(?::\d+)?(?::\d+)?$/.exec(raw)?.[1]
    return path && looksLikePath(path) ? resolveExisting(raw) : null
}

function encodePath (absolute: string): string {
    return absolute.split('/').map(encodeURIComponent).join('/')
}

function editorUrl (ref: PathRef): string {
    const base = SCHEME === 'file'
        ? pathToFileURL(ref.absolute).href
        : `${SCHEME}://file${encodePath(ref.absolute)}`
    if (!ref.line) return base
    return `${base}:${ref.line}${ref.column ? `:${ref.column}` : ''}`
}

function link (text: string, url: string): string {
    return getCapabilities().hyperlinks ? hyperlink(text, url) : text
}

/** Rewrite paths in a single Markdown line. Runs outside fenced code blocks. */
function transformInline (line: string): string {
    return line.replace(INLINE_RE, (match, label, target, code, boundary, barePath, bareLine, bareColumn) => {
        if (target !== undefined) {
            if (/^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/\/|#)/.test(target)) return match
            const ref = resolveRef(target)
            return ref ? `[${label}](${editorUrl(ref)})` : match
        }
        if (code !== undefined) {
            const ref = resolveRef(code)
            return ref ? `[\`${code}\`](${editorUrl(ref)})` : match
        }
        if (barePath !== undefined) {
            const text = `${barePath}${bareLine ? `:${bareLine}` : ''}${bareColumn ? `:${bareColumn}` : ''}`
            const ref = resolveRef(text)
            return ref ? `${boundary}[${text}](${editorUrl(ref)})` : match
        }
        return match
    })
}

function transformMarkdown (markdown: string): string {
    const lines = markdown.split('\n')
    let fence: string | null = null
    return lines
        .map((line) => {
            const match = /^\s*(`{3,}|~{3,})/.exec(line)
            if (match) {
                const marker = match[1][0]
                if (!fence) fence = marker
                else if (fence === marker) fence = null
                return line
            }
            return fence ? line : transformInline(line)
        })
        .join('\n')
}

function textOf (result: {content?: Array<{type: string, text?: string}>}): string {
    return (result.content || [])
        .filter(block => block.type === 'text')
        .map(block => block.text || '')
        .join('\n')
}

/** One grep/find result line: `path:line: text`, `path-line- text`, or a bare path. */
function styleLine (line: string, theme: Theme): string {
    const match = /^(.+?):(\d+):\s?(.*)$/s.exec(line)
    if (match) {
        const ref = resolveExisting(`${match[1]}:${match[2]}`)
        if (ref) {
            const head = link(theme.fg('accent', `${match[1]}:${match[2]}`), editorUrl(ref))
            return head + theme.fg('toolOutput', `:${match[3] ? ` ${match[3]}` : ''}`)
        }
    }

    const context = /^(.+?)-(\d+)- ?(.*)$/s.exec(line)
    if (context) {
        const ref = resolveExisting(`${context[1]}:${context[2]}`)
        if (ref) {
            const head = link(theme.fg('accent', `${context[1]}-${context[2]}`), editorUrl(ref))
            return head + theme.fg('toolOutput', `-${context[3] ? ` ${context[3]}` : ''}`)
        }
    }

    const trimmed = line.trim()
    if (trimmed) {
        const ref = resolveExisting(trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed)
        if (ref) return link(theme.fg('toolOutput', line), editorUrl(ref))
    }

    return theme.fg('toolOutput', line)
}

function formatSearchCall (toolName: string, args: any, theme: Theme): string {
    const pattern = typeof args?.pattern === 'string' ? args.pattern : ''
    const rawPath = typeof args?.path === 'string' && args.path ? args.path : '.'
    const ref = resolveExisting(rawPath)
    const styled = theme.fg('accent', rawPath)

    let text = theme.fg('toolTitle', theme.bold(toolName))
        + ' '
        + theme.fg('accent', toolName === 'grep' ? `/${pattern}/` : pattern)
        + theme.fg('toolOutput', ' in ')
        + (ref ? link(styled, editorUrl(ref)) : styled)

    if (args?.glob) text += theme.fg('toolOutput', ` (${args.glob})`)
    if (typeof args?.limit === 'number') text += theme.fg('toolOutput', ` limit ${args.limit}`)
    return text
}

function formatSearchResult (
    result: any,
    options: {expanded: boolean},
    theme: Theme,
    previewLimit: number,
): string {
    const output = textOf(result).trim()
    if (!output) return ''

    const lines = output.split('\n')
    const shown = lines.slice(0, options.expanded ? lines.length : previewLimit)
    let text = `\n${shown.map(line => styleLine(line, theme)).join('\n')}`

    const hidden = lines.length - shown.length
    if (hidden > 0) {
        text += theme.fg('muted', `\n... (${hidden} more lines,`)
            + ` ${keyHint('app.tools.expand', 'to expand')}`
            + theme.fg('muted', ')')
    }

    const details = result?.details
    if (details?.matchLimitReached || details?.resultLimitReached
        || details?.truncation?.truncated || details?.linesTruncated) {
        text += `\n${theme.fg('warning', '[Truncated]')}`
    }

    return text
}

export default function (pi: ExtensionAPI) {
    if (!ENABLED) return

    pi.on('session_start', (_event, ctx) => {
        if (ctx.cwd) baseDir = ctx.cwd
    })

    pi.registerMarkdownTransformer((markdown) => {
        try {
            return transformMarkdown(markdown)
        } catch {
            return markdown
        }
    })

    pi.registerToolRenderer((toolName) => {
        if (toolName !== 'grep' && toolName !== 'find') return undefined
        const previewLimit = toolName === 'grep' ? GREP_PREVIEW_LINES : FIND_PREVIEW_LINES

        return {
            renderCall (args: any, theme: Theme, context: any) {
                const component = context.lastComponent instanceof Text ? context.lastComponent : new Text('', 0, 0)
                component.setText(formatSearchCall(toolName, args, theme))
                return component
            },
            renderResult (result: any, options: {expanded: boolean}, theme: Theme, context: any) {
                const component = context.lastComponent instanceof Text ? context.lastComponent : new Text('', 0, 0)
                component.setText(formatSearchResult(result, options, theme, previewLimit))
                return component
            },
        }
    })
}
