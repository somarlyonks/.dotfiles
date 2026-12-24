/**
 * Helper extension loaded into reviewer pi processes: registers the structured
 * `report_review` tool and, in Rex split mode (PI_REVIEW_TAB_DIR set), writes
 * started.json / settled.json markers with cost and last tool activity.
 */

import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineTool, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

const findingSchema = Type.Object({
	file: Type.String({ description: 'Repository-relative path of the affected file' }),
	line: Type.Optional(Type.Integer({ minimum: 1, description: 'Line number where the issue occurs' })),
	title: Type.String({ description: 'One-line summary of the finding' }),
	detail: Type.String({ description: 'What is wrong, why it matters, and the code evidence' }),
	fix: Type.String({ description: 'Concrete change that resolves the finding' }),
})
const reportSchema = Type.Object({
	blocking: Type.Array(findingSchema, { description: 'Findings that must be fixed before the change is acceptable' }),
	nonBlocking: Type.Array(findingSchema, { description: 'Useful suggestions that do not block acceptance' }),
	summary: Type.String({ description: '1-3 sentence overall assessment of the change' }),
})

const reportReviewTool = defineTool({
	name: 'report_review',
	label: 'Report Review',
	description: 'Emit the final code review findings. Call exactly once as your last action.',
	parameters: reportSchema,
	async execute(_toolCallId, params) {
		const resultPath = process.env.PI_REVIEW_RESULT_PATH
		if (resultPath) {
			writeFileSync(`${resultPath}.tmp`, `${JSON.stringify(params)}\n`)
			renameSync(`${resultPath}.tmp`, resultPath)
		}
		return {
			content: [
				{
					type: 'text',
					text: `Review recorded: ${params.blocking.length} blocking, ${params.nonBlocking.length} non-blocking.`,
				},
			],
			details: params,
			terminate: true,
		}
	},
})

export function formatActivity(toolName: string, args: unknown): string {
	const raw = args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
	const detail = raw.command ?? raw.path ?? raw.file_path ?? raw.pattern ?? ''
	const text = typeof detail === 'string' && detail.trim() ? detail : JSON.stringify(args ?? {})
	const compact = text.replace(/\s+/g, ' ').trim().slice(0, 160)
	return compact ? `${toolName}: ${compact}` : toolName
}

export default function reviewerExtension(pi: ExtensionAPI) {
	pi.registerTool(reportReviewTool)
	const dir = process.env.PI_REVIEW_TAB_DIR
	if (!dir) return

	let ctx: ExtensionContext | undefined
	let timer: NodeJS.Timeout | undefined
	let timedOut = false
	let costUsd = 0
	let lastText = ''
	let errorMessage: string | undefined
	let lastActivity: string | undefined

	const writeJson = (name: string, data: unknown) => {
		mkdirSync(dir, { recursive: true })
		const target = join(dir, name)
		writeFileSync(`${target}.tmp`, `${JSON.stringify(data)}\n`)
		renameSync(`${target}.tmp`, target)
	}

	pi.on('session_start', (_event, startCtx) => {
		ctx = startCtx
		writeJson('started.json', { pid: process.pid, at: Date.now() / 1000 })
	})
	pi.on('agent_start', () => {
		if (timer) return
		timedOut = false
		const timeoutMs = Number(process.env.PI_REVIEW_TIMEOUT_MS || 0)
		if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return
		timer = setTimeout(() => {
			timedOut = true
			try {
				ctx?.abort()
			} catch {
				/* stale context after session replacement */
			}
		}, timeoutMs)
		timer.unref?.()
	})
	pi.on('tool_execution_start', (event) => {
		lastActivity = formatActivity(event.toolName, event.args)
	})
	pi.on('message_end', (event) => {
		const message = event.message
		if (message?.role !== 'assistant') return
		const cost = message.usage?.cost?.total
		if (typeof cost === 'number' && Number.isFinite(cost)) costUsd += cost
		if (message.stopReason === 'error') errorMessage = message.errorMessage ?? 'model call failed'
		else if (message.stopReason) errorMessage = undefined
		const parts = Array.isArray(message.content) ? message.content : []
		const text = parts
			.filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
			.map((part: any) => part.text)
			.join('\n')
		if (text.trim()) lastText = text
	})
	pi.on('agent_settled', (event) => {
		if (timer) clearTimeout(timer)
		timer = undefined
		writeJson('settled.json', {
			pid: process.pid,
			aborted: event.aborted,
			timed_out: timedOut,
			error: errorMessage ?? null,
			cost_usd: costUsd,
			last_text: lastText,
			last_activity: lastActivity ?? null,
			at: Date.now() / 1000,
		})
	})
	pi.on('session_shutdown', () => {
		if (timer) clearTimeout(timer)
		timer = undefined
		ctx = undefined
	})
}
