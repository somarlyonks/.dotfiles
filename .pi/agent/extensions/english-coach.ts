/**
 * english-coach
 *
 * Reviews the user's English while they practise it. When an input looks like
 * English prose, the active model (falling back to the configured default
 * model) checks grammar, tense, articles, word choice, and collocations in the
 * background. If the review finds real problems, a short teaching note is
 * appended at the end of the assistant message as a dim custom entry wrapped
 * in full-width parentheses, matching working-message's trailing note.
 *
 * The review starts on `input` and races the agent run. `agent_before_settle`
 * never waits: a review that has already finished is appended in the same
 * boundary as the run's own entries, and one that is still running when the
 * turn ends is cancelled and dropped. Messages containing CJK text, slash
 * commands, code-only text, or fewer than three words are ignored.
 */

import type {ExtensionAPI, ExtensionContext} from '@earendil-works/pi-coding-agent'
import type {AssistantMessage, Message, Model, Api} from '@earendil-works/pi-ai'
import {Text} from '@earendil-works/pi-tui'

/** Custom entry type for the persisted teaching note. */
const ENTRY_TYPE = 'english-coach'
/** Abort a background review that takes longer than this. */
const REVIEW_TIMEOUT_MS = 30_000
/** Hard cap so a verbose model cannot flood the transcript. */
const MAX_FEEDBACK_LENGTH = 240

const REVIEW_SYSTEM_PROMPT = `You are an English writing coach for a Chinese learner. Review one message the learner wrote in English.

Check grammar, tense and aspect, articles, prepositions, word choice, collocation, and unnatural phrasing. Ignore code, commands, file paths, URLs, and proper nouns inside the message.

Step 1: decide whether the message needs any correction. Most messages are already correct, and their answer is NONE.
Step 2: only when something breaks a rule of English or is clearly not how a native speaker would say it, report it as: wrong words → fixed words — reason in Chinese

Rules:
- Never report a stylistic preference, and never change a word whose meaning is already right.
- Never write a change whose left side equals its right side. Both sides must show the actual change.
- Point only at the words that must change, never the whole sentence.
- Reply in one line with at most two problems, separated by "；".
- If nothing needs correction, reply with exactly NONE and nothing else.
- No preamble, no markdown, no quotes, no parentheses.
- Keep the whole reply under 70 characters.

Examples:
go → went — yesterday 表示过去时
store → the store — 特指某一处用 the
have went → went — 过去时间状语用一般过去时
suggest you to → suggest that you — suggest 后接 that 从句
can helps → can help — 情态动词后用动词原形
The parser fails on empty input. → NONE`

const CODE_FENCE = /```[\s\S]*?```/g
const INLINE_CODE = /`[^`\n]*`/g
const CJK_PATTERN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const LATIN_WORD = /[A-Za-z][A-Za-z'’-]*/g
const NO_ISSUE = /^none[.!。]?$/i
const WRAPPING_MARKDOWN = /^[*_`"“”'‘’]+|[*_`"“”'‘’]+$/g

interface FeedbackData {
    feedback: string
}

type ReviewResult
    = | {kind: 'feedback', text: string}
        | {kind: 'clean'}
        | {kind: 'failed'}

interface PendingReview {
    /** The result once the review settled; undefined while it is still running. */
    result: () => ReviewResult | undefined
    cancel: () => void
}

/** Drop code blocks and inline code before deciding whether the text is prose. */
function stripCode (text: string): string {
    return text.replace(CODE_FENCE, ' ').replace(INLINE_CODE, ' ')
}

/**
 * True when the message reads as English prose: no CJK characters, at least
 * three words, and not a slash command or bash escape.
 */
function isEnglishProse (text: string): boolean {
    const trimmed = text.trim()
    if (trimmed.startsWith('/') || trimmed.startsWith('!')) return false

    const prose = stripCode(trimmed)
    if (CJK_PATTERN.test(prose)) return false

    const words = prose.match(LATIN_WORD) ?? []
    return words.filter(word => word.length >= 2).length >= 3
}

/** Map the model's raw reply to a review outcome. */
function parseReview (raw: string): ReviewResult {
    const compact = raw.replace(/\s+/g, ' ').trim()
    if (!compact) return {kind: 'failed'}

    const unwrapped = compact.replace(WRAPPING_MARKDOWN, '')
    if (NO_ISSUE.test(unwrapped)) return {kind: 'clean'}

    const text = compact.length > MAX_FEEDBACK_LENGTH
        ? `${compact.slice(0, MAX_FEEDBACK_LENGTH)}…`
        : compact
    return {kind: 'feedback', text}
}

/** The configured default model, used when no model is active or the active one fails. */
function findDefaultModel (pi: ExtensionAPI, ctx: ExtensionContext): Model<Api> | undefined {
    const settings = pi.getSettings()
    const {defaultProvider, defaultModel} = settings
    if (!defaultProvider || !defaultModel) return undefined
    return ctx.modelRegistry.find(defaultProvider, defaultModel)
}

function uniqueModels (models: Array<Model<Api> | undefined>): Model<Api>[] {
    const seen = new Set<string>()
    return models.filter((model): model is Model<Api> => {
        if (!model) return false
        const key = `${model.provider}/${model.id}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
    })
}

function readResponseText (content: AssistantMessage['content']): string {
    return content
        .filter(part => part.type === 'text')
        .map(part => part.text)
        .join(' ')
}

async function requestFeedback (
    ctx: ExtensionContext,
    model: Model<Api>,
    text: string,
    signal: AbortSignal,
): Promise<ReviewResult> {
    const message: Message = {
        role: 'user',
        content: [{type: 'text', text: `<message>\n${text}\n</message>`}],
        timestamp: Date.now(),
    }

    try {
        const response = await ctx.modelRegistry.complete(
            model,
            {systemPrompt: REVIEW_SYSTEM_PROMPT, messages: [message]},
            {signal},
        )
        if (response.stopReason === 'error' || response.stopReason === 'aborted') {
            return {kind: 'failed'}
        }
        return parseReview(readResponseText(response.content))
    } catch {
        return {kind: 'failed'}
    }
}

/** Try the active model first, then the configured default model. */
async function reviewMessage (
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    text: string,
    signal: AbortSignal,
): Promise<ReviewResult> {
    const models = uniqueModels([ctx.model, findDefaultModel(pi, ctx)])

    let result: ReviewResult = {kind: 'failed'}
    for (const model of models) {
        if (signal.aborted) return result
        result = await requestFeedback(ctx, model, text, signal)
        if (result.kind !== 'failed') return result
    }
    return result
}

function startReview (pi: ExtensionAPI, ctx: ExtensionContext, text: string): PendingReview {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REVIEW_TIMEOUT_MS)
    timer.unref?.()

    let settled: ReviewResult | undefined
    reviewMessage(pi, ctx, text, controller.signal)
        .catch((): ReviewResult => ({kind: 'failed'}))
        .then((result) => {
            settled = result
        })
        .finally(() => clearTimeout(timer))

    return {
        result: () => settled,
        cancel: () => {
            clearTimeout(timer)
            controller.abort()
        },
    }
}

export default function (pi: ExtensionAPI) {
    let pending: PendingReview | undefined

    pi.registerEntryRenderer<FeedbackData>(ENTRY_TYPE, (entry, _options, theme) => {
        const feedback = entry.data?.feedback
        if (!feedback) return undefined
        return new Text(theme.fg('dim', `（${feedback}）`), 0, 0)
    })

    pi.on('input', (event, ctx) => {
        if (event.source === 'extension') return {action: 'continue'}
        if (!ctx.hasUI) return {action: 'continue'}
        if (!isEnglishProse(event.text)) return {action: 'continue'}

        pending?.cancel()
        pending = startReview(pi, ctx, event.text)
        return {action: 'continue'}
    })

    pi.on('agent_before_settle', (event) => {
        const review = pending
        pending = undefined
        if (!review) return

        const result = review.result()
        if (result === undefined) {
            review.cancel()
            return
        }
        if (result.kind !== 'feedback') return

        return {
            entries: [
                ...event.entries,
                {
                    type: 'custom' as const,
                    customType: ENTRY_TYPE,
                    data: {feedback: result.text},
                },
            ],
        }
    })

    pi.on('agent_settled', () => {
        pending?.cancel()
        pending = undefined
    })

    pi.on('session_start', () => {
        pending?.cancel()
        pending = undefined
    })

    pi.on('session_shutdown', () => {
        pending?.cancel()
        pending = undefined
    })
}
