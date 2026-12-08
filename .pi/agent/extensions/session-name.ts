/**
 * session-name
 *
 * Names a new session from its first prompt. When the first user prompt of a
 * session starts a run, the extension asks Pi's default model for a short
 * title and applies it with `pi.setSessionName()`, so the session selector
 * (`/resume`) shows the title instead of the first line of the prompt.
 *
 * - Only an empty session is named. Resumed or forked sessions, sessions
 *   started with `--name`, and sessions the user already renamed are left
 *   alone.
 * - The naming request runs beside the run: it never delays, blocks, or fails
 *   the answer, and its result is dropped if the session changes before the
 *   request finishes.
 * - The model is the configured default (`defaultProvider`/`defaultModel`),
 *   falling back to the session model, so no provider or model is hardcoded.
 * - `/session-name [name]` renames the session by hand.
 */

import type {Api, Model} from '@earendil-works/pi-ai'
import type {ExtensionAPI, ExtensionContext} from '@earendil-works/pi-coding-agent'

const SYSTEM_PROMPT = `You name coding sessions. Given the first message of a session, reply with a short title.

Rules:
- 2 to 5 words, at most 50 characters.
- Use the same language as the message.
- Title Case for English; keep code identifiers as written.
- No quotes, no trailing period, and no prefix such as "Session:".
- Reply with the title only.`

/** Do not send huge first prompts (pasted files, long logs) to the naming request. */
const MAX_PROMPT_CHARS = 4000
const MAX_NAME_CHARS = 50
const MAX_NAME_TOKENS = 512

/** Reset per session; guards against naming twice when the first run is retried. */
let attempted = false

/** Reduce the model's reply to one short, label-safe line. */
function sanitizeName (raw: string): string | undefined {
    const line = raw.split('\n').map(part => part.trim()).find(Boolean)
    if (!line) return undefined

    let name = line

    // Drop wrapping quotes, markdown emphasis, headings, and a "Session:" prefix,
    // in either order (`"Session: Foo"` and `Session: "Foo"`).
    for (let pass = 0; pass < 2; pass++) {
        name = name
            .replace(/^[\s"'`*_#]+|[\s"'`*_#]+$/g, '')
            .replace(/^(?:session\s*(?:name|title)?\s*[:–—-]\s*)/i, '')
            .trim()
    }

    name = name
        .replace(/\s+/g, ' ')
        .replace(/[.:;,!?]+$/, '')
        .trim()

    if (name.length > MAX_NAME_CHARS) {
        name = name.slice(0, MAX_NAME_CHARS)
        const lastSpace = name.lastIndexOf(' ')
        if (lastSpace > MAX_NAME_CHARS * 0.6) name = name.slice(0, lastSpace)
        name = name.trim()
    }

    return name || undefined
}

/** Pi's configured default model, falling back to the model of this session. */
function resolveModel (pi: ExtensionAPI, ctx: ExtensionContext): Model<Api> | undefined {
    const {defaultProvider, defaultModel} = pi.getSettings()
    if (defaultProvider && defaultModel) {
        const model = ctx.modelRegistry.find(defaultProvider, defaultModel)
        if (model && ctx.modelRegistry.hasConfiguredAuth(model)) return model
    }
    return ctx.model
}

/** Skill prompts expand to the whole skill body; keep only what the user typed. */
function promptForNaming (prompt: string): string {
    const withoutSkills = prompt.replace(/<skill\b[\s\S]*?<\/skill>\s*/g, '').trim()
    return (withoutSkills || prompt).slice(0, MAX_PROMPT_CHARS)
}

function hasUserMessage (ctx: ExtensionContext): boolean {
    return ctx.sessionManager.getBranch().some(entry =>
        entry.type === 'message' && entry.message.role === 'user')
}

async function nameFromPrompt (pi: ExtensionAPI, ctx: ExtensionContext, prompt: string): Promise<void> {
    const sessionId = ctx.sessionManager.getSessionId()
    const model = resolveModel(pi, ctx)
    if (!model) return

    const response = await ctx.modelRegistry.complete(model, {
        systemPrompt: SYSTEM_PROMPT,
        messages: [{
            role: 'user',
            content: [{type: 'text', text: promptForNaming(prompt)}],
            timestamp: Date.now(),
        }],
    }, {
        // A title is cheap; leave room for models that think before answering, and
        // keep this one-off request out of the prompt cache.
        maxTokens: MAX_NAME_TOKENS,
        cacheRetention: 'none',
    })

    if (response.stopReason === 'aborted' || response.stopReason === 'error') return

    const name = sanitizeName(response.content
        .filter((block): block is {type: 'text', text: string} => block.type === 'text')
        .map(block => block.text)
        .join('\n'))
    if (!name) return

    // The user may have switched sessions or named this one by hand while the
    // request was in flight.
    if (ctx.sessionManager.getSessionId() !== sessionId) return
    if (pi.getSessionName()) return
    pi.setSessionName(name)
}

export default function (pi: ExtensionAPI) {
    pi.on('session_start', () => {
        attempted = false
    })

    pi.on('before_agent_start', (event, ctx) => {
        if (event.messageType !== 'user') return
        if (attempted || pi.getSessionName() || hasUserMessage(ctx)) return

        // Mark before the async work so retries and queued prompts cannot start
        // a second request. `before_agent_start` runs before the user message is
        // added to the branch, so an empty branch means this is the first prompt.
        attempted = true
        void nameFromPrompt(pi, ctx, event.prompt).catch((error: unknown) => {
            if (!ctx.hasUI) return
            const message = error instanceof Error ? error.message : String(error)
            ctx.ui.notify(`Session naming failed: ${message}`, 'warning')
        })
    })

    pi.registerCommand('session-name', {
        description: 'Set or show the session name (usage: /session-name [name])',
        handler: async (args, ctx) => {
            const name = args.trim()

            if (name) {
                pi.setSessionName(name)
                if (ctx.hasUI) ctx.ui.notify(`Session named: ${name}`, 'info')
                return
            }

            const current = pi.getSessionName()
            if (ctx.hasUI) {
                ctx.ui.notify(current ? `Session: ${current}` : 'No session name set', 'info')
            }
        },
    })
}
