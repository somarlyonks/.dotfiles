/**
 * review-loop
 *
 * `/review [focus]` runs an independent code-review loop in the current session:
 * a fresh reviewer pi process inspects the diff against a fixed baseline, blocking
 * findings are sent back to A to fix, then a new reviewer starts from zero until
 * no blocking findings remain, A makes no changes, the reviewer fails, or the
 * round limit is reached.
 *
 * Flags:
 *   --rounds N     maximum review rounds (default 5)
 *   --model M      reviewer model pattern (default: current model + thinking)
 *   --base REF     baseline ref to review against (default: HEAD at start)
 *   --timeout SEC  per-reviewer timeout in seconds (default 1200)
 *   --cwd DIR      target directory/repository (default: current directory)
 *   --             treat remaining arguments as focus text
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent'
import { formatActivity } from './reviewer-extension.ts'

const STATUS_KEY = 'review-loop'
const DEFAULT_MAX_ROUNDS = 5
const MAX_ROUNDS_LIMIT = 50
const DEFAULT_TIMEOUT_SEC = 20 * 60
const REVIEWER_TOOL_NAME = 'report_review'
const REVIEWER_TOOLS = ['read', 'grep', 'find', 'ls', 'bash', REVIEWER_TOOL_NAME]

interface ReviewFinding {
	file: string
	line?: number
	title: string
	detail: string
	fix: string
}

interface ReviewFindings {
	blocking: ReviewFinding[]
	nonBlocking: ReviewFinding[]
	summary: string
}

interface ReviewOptions {
	maxRounds: number
	timeoutMs: number
	focus: string
	model?: string
	baseRef?: string
	cwd?: string
}

interface ActiveRun {
	stopRequested: boolean
	lastSettledAborted: boolean
	startedCount: number
	settledCount: number
	abortController: AbortController
}

interface ReviewerOutcome {
	findings?: ReviewFindings
	finalText: string
	stderr: string
	error?: string
	aborted: boolean
	costUsd: number
}

interface ReviewerRequest {
	pi: ExtensionAPI
	repoRoot: string
	baseSha: string
	focus: string
	label: string
	useRex: boolean
	provider?: string
	model?: string
	thinkingLevel?: string
	timeoutMs: number
	signal: AbortSignal
	onProgress: (toolName: string) => void
}

interface TabSettled {
	aborted?: boolean
	timed_out?: boolean
	error?: string | null
	cost_usd?: number
	last_text?: string
	last_activity?: string | null
}

function parseReviewArgs(input: string): ReviewOptions | { error: string } {
	const tokens = input.trim() ? input.trim().split(/\s+/) : []
	const focus: string[] = []
	let maxRounds = DEFAULT_MAX_ROUNDS
	let timeoutMs = DEFAULT_TIMEOUT_SEC * 1000
	let model: string | undefined
	let baseRef: string | undefined
	let cwd: string | undefined

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]
		if (token === '--') {
			focus.push(...tokens.slice(i + 1))
			break
		}
		if (!token.startsWith('--')) {
			focus.push(token)
			continue
		}
		const eq = token.indexOf('=')
		const name = eq === -1 ? token : token.slice(0, eq)
		if (!['--rounds', '--timeout', '--model', '--base', '--cwd'].includes(name)) {
			return { error: `Unknown option: ${name}` }
		}
		const value = eq === -1 ? tokens[++i] : token.slice(eq + 1)
		if (!value) return { error: `Missing value for ${name}` }
		if (name === '--rounds') {
			const parsed = Number(value)
			if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_ROUNDS_LIMIT) {
				return { error: `--rounds must be an integer between 1 and ${MAX_ROUNDS_LIMIT}` }
			}
			maxRounds = parsed
		} else if (name === '--timeout') {
			const parsed = Number(value)
			if (!Number.isFinite(parsed) || parsed <= 0) return { error: '--timeout must be a positive number of seconds' }
			timeoutMs = Math.round(parsed * 1000)
		} else if (name === '--model') model = value
		else if (name === '--base') baseRef = value
		else cwd = value
	}
	return { maxRounds, timeoutMs, focus: focus.join(' '), model, baseRef, cwd }
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1]
	const bunVirtual =
		script !== undefined && (script.startsWith('/$bunfs/root/') || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(script))
	if (script && !bunVirtual && fs.existsSync(script)) return { command: process.execPath, args: [script, ...args] }
	if (!/^(node|bun)(\.exe)?$/.test(path.basename(process.execPath).toLowerCase())) return { command: process.execPath, args }
	return { command: 'pi', args }
}

const reviewerExtensionPath = () => path.join(path.dirname(fileURLToPath(import.meta.url)), 'reviewer-extension.ts')
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function parseJson<T>(text: string): T | undefined {
	try {
		return JSON.parse(text) as T
	} catch {
		return undefined
	}
}

function readJsonFile<T>(file: string): T | undefined {
	try {
		return parseJson<T>(fs.readFileSync(file, 'utf8'))
	} catch {
		return undefined
	}
}

function safeSetStatus(ctx: ExtensionCommandContext, text: string | undefined): void {
	try {
		ctx.ui.setStatus(STATUS_KEY, text)
	} catch {
		/* session may already be replaced */
	}
}

function safeNotify(ctx: ExtensionCommandContext, message: string, type: 'info' | 'warning' | 'error'): void {
	try {
		ctx.ui.notify(message, type)
	} catch {
		/* session may already be replaced */
	}
}

async function git(pi: ExtensionAPI, cwd: string, args: string[], timeout = 30_000) {
	return pi.exec('git', args, { cwd, timeout })
}

async function resolveRepoRoot(pi: ExtensionAPI, cwd: string): Promise<string> {
	const result = await git(pi, cwd, ['rev-parse', '--show-toplevel'], 10_000)
	const root = result.stdout.trim()
	if (result.code !== 0 || !root) throw new Error(`Not a git repository: ${result.stderr.trim() || cwd}`)
	return root
}

async function resolveCommit(pi: ExtensionAPI, repoRoot: string, ref: string): Promise<string> {
	const result = await git(pi, repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`], 10_000)
	const sha = result.stdout.trim()
	if (result.code !== 0 || !sha) {
		throw new Error(`Cannot resolve baseline "${ref}": ${result.stderr.trim() || `exit ${result.code}`}`)
	}
	return sha
}

function resolveTargetDir(sessionCwd: string, input: string): string {
	const resolved = path.resolve(sessionCwd, input.replace(/^~(?=$|\/)/, os.homedir()))
	const stat = fs.statSync(resolved, { throwIfNoEntry: false })
	if (!stat) throw new Error(`Target directory does not exist: ${resolved}`)
	if (!stat.isDirectory()) throw new Error(`Target path is not a directory: ${resolved}`)
	return resolved
}

function buildReviewerPrompt(params: { repoRoot: string; baseSha: string; focus: string }): string {
	const focus = params.focus
		? `\nRequester focus (additional scope, not a substitute for judging the whole change):\n${params.focus}\n`
		: ''
	return `You are a fresh, independent senior code reviewer. You have no prior context about this change: review it from scratch and judge the current repository state only.

Repository root: ${params.repoRoot}
Baseline commit: ${params.baseSha}
Review all changes in the working tree relative to the baseline commit, including committed, staged, unstaged, and untracked files. Inspect the repository yourself with git and the file tools (for example \`git diff ${params.baseSha}\`, \`git status --short --untracked-files=all\`, \`git log ${params.baseSha}..HEAD\`). Read the changed files and callers needed to verify behavior, and follow the repository's AGENTS.md/project instructions when present.
${focus}
Rules:
- Do not change the code or the repository: never edit or write source files, run formatters or code generation, or change git state (no add, commit, checkout, reset, stash, clean). You may run read-only inspection commands and tests, type-check, or build commands to verify behavior; report what you find instead of fixing it.
- Be efficient: stay within the reviewed repository, use targeted reads/searches rather than broad recursive scans of node_modules, installed packages, or home directories, and do not start long-lived servers or watchers. Call report_review once the findings are verified.
- Review the change as a whole. BLOCKING means the change must not be accepted as-is: a correctness bug, crash, data loss/corruption risk, security or privacy issue, broken build/typecheck/tests, regression in existing behavior, missing error handling required for correctness, or a direct violation of repository instructions. Style, naming, docs, optional tests, refactors, speculative hardening, and "could be nicer" comments are NON-BLOCKING.
- Verify each finding against the actual code or test behavior. Do not invent issues to look thorough; if the change is sound, return an empty blocking list. Do not report pre-existing problems unrelated to the change.
- Merge duplicates: one finding per root cause. Give the concrete file path (repository-relative), line when possible, what is wrong, the evidence, and the fix.

When your review is complete, call the \`${REVIEWER_TOOL_NAME}\` tool exactly once as your final action with the blocking findings, nonBlocking findings, and a 1-3 sentence summary. Do not call any other tool after it.
If the \`${REVIEWER_TOOL_NAME}\` tool is somehow unavailable, end your final message with a single JSON object {"blocking":[...],"nonBlocking":[...],"summary":"..."} using objects with keys file, line, title, detail, fix.
`
}

function coerceFinding(value: unknown): ReviewFinding | undefined {
	if (!value || typeof value !== 'object') return undefined
	const raw = value as Record<string, unknown>
	if (typeof raw.file !== 'string' || typeof raw.title !== 'string' || typeof raw.detail !== 'string') return undefined
	const line = typeof raw.line === 'number' && Number.isFinite(raw.line) ? Math.trunc(raw.line) : 0
	return {
		file: raw.file,
		title: raw.title,
		detail: raw.detail,
		fix: typeof raw.fix === 'string' ? raw.fix : '',
		...(line > 0 ? { line } : {}),
	}
}

function coerceFindings(value: unknown): ReviewFindings | undefined {
	if (!value || typeof value !== 'object') return undefined
	const raw = value as Record<string, unknown>
	if (!Array.isArray(raw.blocking) || !Array.isArray(raw.nonBlocking)) return undefined
	const blocking = raw.blocking.map(coerceFinding)
	const nonBlocking = raw.nonBlocking.map(coerceFinding)
	if (blocking.includes(undefined) || nonBlocking.includes(undefined)) return undefined
	return {
		blocking: blocking as ReviewFinding[],
		nonBlocking: nonBlocking as ReviewFinding[],
		summary: typeof raw.summary === 'string' ? raw.summary : '',
	}
}

function parseFindingsFromText(text: string): ReviewFindings | undefined {
	const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].reverse().map((m) => m[1].trim())
	for (const candidate of [text.trim(), ...fenced]) {
		if (!candidate) continue
		const start = candidate.indexOf('{')
		const end = candidate.lastIndexOf('}')
		const chunks = start >= 0 && end > start ? [candidate, candidate.slice(start, end + 1)] : [candidate]
		for (const chunk of chunks) {
			const parsed = coerceFindings(parseJson<unknown>(chunk))
			if (parsed) return parsed
		}
	}
	return undefined
}

function signalChildTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): boolean {
	if (!child.pid) return false
	if (process.platform !== 'win32') {
		try {
			process.kill(-child.pid, signal)
			return true
		} catch {
			/* fall back to the child itself */
		}
	}
	try {
		return child.kill(signal)
	} catch {
		return false
	}
}

function terminateChild(child: ReturnType<typeof spawn> | undefined): void {
	if (!child?.pid) return
	if (child.exitCode !== null || child.signalCode !== null) {
		if (process.platform === 'win32') return
	}
	if (!signalChildTree(child, 'SIGTERM')) return
	const timer = setTimeout(() => signalChildTree(child, 'SIGKILL'), 5_000)
	timer.unref?.()
}

function buildReviewerArgs(config: Pick<ReviewerRequest, 'provider' | 'model' | 'thinkingLevel'>, extra: string[] = []) {
	const args = [...extra, '--no-session', '--no-mcp', '--tools', REVIEWER_TOOLS.join(','), '-e', reviewerExtensionPath()]
	if (config.provider) args.push('--provider', config.provider)
	if (config.model) args.push('--model', config.model)
	if (config.thinkingLevel) args.push('--thinking', config.thinkingLevel)
	return args
}

const timeoutMessage = (timeoutMs: number, lastActivity?: string | null) =>
	`Reviewer timed out after ${Math.round(timeoutMs / 1000)}s${lastActivity ? ` (last activity: ${lastActivity})` : ''}`

const emptyOutcome = (): ReviewerOutcome => ({ finalText: '', stderr: '', aborted: false, costUsd: 0 })

function finishReviewerOutcome(state: {
	outcome: ReviewerOutcome
	findings?: ReviewFindings
	aborted: boolean
	abortedBeforeFindings?: boolean
	timedOut?: boolean
	timeoutMs: number
	lastActivity?: string | null
	exitSignal?: NodeJS.Signals | null
	exitCode?: number | null
	stopReason?: string
	modelError?: string
	settledError?: string | null
	spawnError?: Error
	parseTextAtEnd?: boolean
}): ReviewerOutcome {
	const { outcome } = state
	let { findings } = state
	const append = (text: string) => {
		outcome.stderr += text
	}
	if (state.spawnError) {
		outcome.error = `Failed to spawn reviewer: ${state.spawnError.message}`
	} else if (state.aborted && state.abortedBeforeFindings) {
		outcome.aborted = true
	} else if (findings) {
		if (state.timedOut) append('\n[reviewer timed out after findings were returned]')
		if (state.exitSignal) append(`\n[reviewer exited with signal ${state.exitSignal}]`)
		else if (state.exitCode !== null && state.exitCode !== undefined && state.exitCode !== 0) {
			append(`\n[reviewer exited with code ${state.exitCode}]`)
		}
		if (state.settledError) append(`\n[reviewer error: ${state.settledError}]`)
	} else if (state.timedOut) {
		outcome.error = timeoutMessage(state.timeoutMs, state.lastActivity)
	} else if (state.aborted) {
		outcome.aborted = true
	} else if (state.exitSignal) {
		outcome.error = `Reviewer terminated by signal ${state.exitSignal}`
	} else if (state.exitCode !== undefined && state.exitCode !== 0) {
		outcome.error = `Reviewer exited with code ${state.exitCode ?? 'unknown'}`
	} else if (state.stopReason === 'error') {
		outcome.error = `Reviewer failed: ${state.modelError ?? 'model error'}`
	} else if (state.settledError) {
		outcome.error = `Reviewer failed: ${state.settledError}`
	} else {
		if (state.parseTextAtEnd) findings = parseFindingsFromText(outcome.finalText)
		if (!findings) outcome.error = 'Reviewer finished without returning a structured review'
	}
	outcome.findings = findings
	return outcome
}

async function runFreshReviewerHeadless(params: ReviewerRequest): Promise<ReviewerOutcome> {
	const invocation = getPiInvocation(buildReviewerArgs(params, ['--mode', 'json', '-p']))
	const outcome = emptyOutcome()
	let done = false
	let timedOut = false
	let aborted = false
	let findings: ReviewFindings | undefined
	let exitCode: number | null = null
	let exitSignal: NodeJS.Signals | null = null
	let stopReason: string | undefined
	let modelError: string | undefined
	let lastActivity: string | undefined
	let buffer = ''
	let exitGrace: NodeJS.Timeout | undefined
	let proc: ReturnType<typeof spawn>

	return await new Promise<ReviewerOutcome>((resolve) => {
		let timeoutTimer: NodeJS.Timeout
		const finish = (spawnError?: Error) => {
			if (done) return
			done = true
			clearTimeout(timeoutTimer)
			if (exitGrace) clearTimeout(exitGrace)
			params.signal.removeEventListener('abort', onAbort)
			resolve(
				finishReviewerOutcome({
					outcome,
					findings,
					aborted,
					abortedBeforeFindings: true,
					timedOut,
					timeoutMs: params.timeoutMs,
					lastActivity,
					exitSignal,
					exitCode,
					stopReason,
					modelError,
					spawnError,
					parseTextAtEnd: true,
				}),
			)
		}

		const processLine = (line: string) => {
			const clean = line.replace(/\r$/, '')
			if (!clean.trim()) return
			const event = parseJson<any>(clean)
			if (!event) return
			const message = event.message
			if (event.type === 'message_end' && message?.role === 'assistant') {
				const parts = Array.isArray(message.content)
					? message.content.filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
					: []
				if (parts.length > 0) outcome.finalText = parts.map((part: any) => part.text).join('\n')
				const cost = message.usage?.cost?.total
				if (typeof cost === 'number' && Number.isFinite(cost)) outcome.costUsd += cost
				stopReason = message.stopReason
				modelError = message.errorMessage
			} else if (event.type === 'tool_execution_start') {
				if (typeof event.toolName === 'string') {
					lastActivity = formatActivity(event.toolName, event.args)
					params.onProgress(event.toolName)
				}
			} else if (event.type === 'tool_execution_end') {
				if (event.toolName === REVIEWER_TOOL_NAME && !event.isError) {
					const parsed = coerceFindings(event.result?.details)
					if (parsed) findings = parsed
				}
			} else if (event.type === 'agent_settled' && event.aborted) {
				aborted = true
			}
		}

		const onAbort = () => {
			aborted = true
			terminateChild(proc)
			finish()
		}

		timeoutTimer = setTimeout(() => {
			timedOut = true
			terminateChild(proc)
			finish()
		}, params.timeoutMs)

		try {
			proc = spawn(invocation.command, invocation.args, {
				cwd: params.repoRoot,
				shell: false,
				detached: process.platform !== 'win32',
				stdio: ['pipe', 'pipe', 'pipe'],
			})
		} catch (error) {
			finish(error instanceof Error ? error : new Error(String(error)))
			return
		}

		proc.stdout?.setEncoding('utf8')
		proc.stderr?.setEncoding('utf8')
		proc.stdin?.on('error', () => {})
		proc.stdout?.on('data', (data: string) => {
			const lines = data.split('\n')
			lines[0] = buffer + lines[0]
			buffer = lines.pop() || ''
			lines.forEach(processLine)
		})
		proc.stderr?.on('data', (data: string) => {
			outcome.stderr += data
		})
		proc.on('exit', (code, signal) => {
			exitCode = code
			exitSignal = signal
			if (done || exitGrace) return
			exitGrace = setTimeout(() => {
				if (buffer.trim()) processLine(buffer)
				finish()
			}, 1_000)
			exitGrace.unref?.()
		})
		proc.on('close', (code, signal) => {
			if (exitCode === null) exitCode = code
			if (exitSignal === null) exitSignal = signal
			if (buffer.trim()) processLine(buffer)
			finish()
		})
		proc.on('error', (error) => finish(error))

		if (params.signal.aborted) onAbort()
		else params.signal.addEventListener('abort', onAbort, { once: true })
		try {
			proc.stdin?.end(buildReviewerPrompt(params), 'utf8')
		} catch {
			/* stdin may already be closed */
		}
	})
}

async function runFreshReviewerInRex(params: ReviewerRequest): Promise<ReviewerOutcome> {
	const outcome = emptyOutcome()
	const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-review-tab-'))
	const tabDir = path.join(runDir, 'tab')
	let blockId: string | undefined
	let keepSplit = false
	const fail = (message: string): ReviewerOutcome => {
		keepSplit = Boolean(blockId)
		outcome.error = blockId
			? `${message}\n\nThe reviewer split was left open for inspection (label "${params.label}"). Files: ${runDir}`
			: message
		return outcome
	}

	try {
		fs.mkdirSync(tabDir, { recursive: true })
		const promptPath = path.join(runDir, 'prompt.md')
		const resultPath = path.join(runDir, 'result.json')
		fs.writeFileSync(promptPath, buildReviewerPrompt(params))
		const innerArgs = buildReviewerArgs(params)
		innerArgs.push(`@${promptPath}`)
		const invocation = getPiInvocation(innerArgs)
		const anchor = process.env.REX_BLOCK
		if (!anchor) {
			outcome.error = 'REX_BLOCK is not set; cannot open reviewer split'
			return outcome
		}
		const created = await params.pi.exec(
			'rex',
			[
				'split', '-b', anchor, '--split=below', '--ratio', '30', '--label', params.label,
				'-c', params.repoRoot, '--focus=false', '--json', '--',
				'env',
				`PATH=${process.env.PATH ?? ''}`,
				`PI_REVIEW_RESULT_PATH=${resultPath}`,
				`PI_REVIEW_TAB_DIR=${tabDir}`,
				`PI_REVIEW_TIMEOUT_MS=${Math.round(params.timeoutMs)}`,
				invocation.command,
				...invocation.args,
			],
			{ cwd: params.repoRoot, timeout: 30_000 },
		)
		if (created.code !== 0) {
			return fail(`Failed to open reviewer Rex split: ${created.stderr.trim() || `exit ${created.code}`}`)
		}
		const opened = parseJson<{ block_ids?: string[] }>(created.stdout)
		if (!opened) {
			return fail(`Failed to parse Rex split output: ${created.stdout.trim().slice(0, 500)}`)
		}
		blockId = opened.block_ids?.[0]

		const startedPath = path.join(tabDir, 'started.json')
		const settledPath = path.join(tabDir, 'settled.json')
		const spawnedAt = Date.now()
		const hardDeadline = spawnedAt + params.timeoutMs + 60_000
		let settled: TabSettled | undefined
		while (!settled) {
			if (params.signal.aborted) {
				outcome.aborted = true
				return outcome
			}
			settled = readJsonFile<TabSettled>(settledPath)
			if (settled) break
			const now = Date.now()
			if (!fs.existsSync(startedPath) && now - spawnedAt > 120_000) {
				return fail('Reviewer Rex split did not start in time (no started marker after 120s)')
			}
			if (now > hardDeadline) {
				return fail(timeoutMessage(params.timeoutMs))
			}
			await sleep(250)
		}

		outcome.finalText = typeof settled.last_text === 'string' ? settled.last_text : ''
		outcome.costUsd = typeof settled.cost_usd === 'number' && Number.isFinite(settled.cost_usd) ? settled.cost_usd : 0
		const findings = coerceFindings(readJsonFile<unknown>(resultPath)) ?? parseFindingsFromText(outcome.finalText)
		const finished = finishReviewerOutcome({
			outcome,
			findings,
			aborted: Boolean(settled.aborted),
			timedOut: Boolean(settled.timed_out),
			timeoutMs: params.timeoutMs,
			lastActivity: settled.last_activity,
			settledError: settled.error,
		})
		if (finished.error && blockId) {
			finished.error += `\n\nThe reviewer split was left open for inspection (label "${params.label}"). Files: ${runDir}`
			keepSplit = true
		}
		return finished
	} finally {
		if (blockId && !keepSplit) {
			try {
				await params.pi.exec('rex', ['block', 'close', blockId], { timeout: 5_000 })
			} catch {
				/* ignore */
			}
		}
		if (!keepSplit) {
			try {
				fs.rmSync(runDir, { recursive: true, force: true })
			} catch {
				/* ignore */
			}
		}
	}
}

const runFreshReviewer = (params: ReviewerRequest) =>
	params.useRex ? runFreshReviewerInRex(params) : runFreshReviewerHeadless(params)

async function workingTreeFingerprint(pi: ExtensionAPI, repoRoot: string, baseSha: string): Promise<string> {
	const diff = await git(pi, repoRoot, ['diff', baseSha, '--binary'], 60_000)
	if (diff.code !== 0) throw new Error(`git diff failed: ${diff.stderr.trim()}`)
	const untracked = await git(pi, repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'], 30_000)
	if (untracked.code !== 0) throw new Error(`git ls-files failed: ${untracked.stderr.trim()}`)
	const hash = createHash('sha256').update(diff.stdout)
	for (const file of untracked.stdout.split('\0').filter(Boolean).sort()) {
		hash.update(`\0${file}\0`)
		try {
			hash.update(await fs.promises.readFile(path.join(repoRoot, file)))
		} catch {
			hash.update('<unreadable>')
		}
	}
	return hash.digest('hex')
}

async function hasReviewableChanges(pi: ExtensionAPI, repoRoot: string, baseSha: string): Promise<boolean> {
	const status = await git(pi, repoRoot, ['status', '--porcelain'], 30_000)
	if (status.code !== 0) throw new Error(`git status failed: ${status.stderr.trim()}`)
	if (status.stdout.trim()) return true
	const diff = await git(pi, repoRoot, ['diff', '--quiet', baseSha, '--'], 60_000)
	if (diff.code === 1) return true
	if (diff.code !== 0) throw new Error(`git diff failed: ${diff.stderr.trim()}`)
	const commits = await git(pi, repoRoot, ['rev-list', '--count', `${baseSha}..HEAD`], 30_000)
	if (commits.code !== 0) throw new Error(`git rev-list failed: ${commits.stderr.trim()}`)
	return Number.parseInt(commits.stdout.trim(), 10) > 0
}

function formatFindingsSection(findings: ReviewFinding[]): string {
	const indent = (text: string) => text.split('\n').map((line) => `   ${line}`).join('\n')
	return findings
		.map((finding, index) => {
			const location = finding.line ? `${finding.file}:${finding.line}` : finding.file
			const lines = [`${index + 1}. \`${location}\` — **${finding.title}**`, indent(finding.detail)]
			if (finding.fix.trim()) lines.push(indent(`Fix: ${finding.fix.trim()}`))
			return lines.join('\n')
		})
		.join('\n\n')
}

function formatReviewReport(round: number, findings: ReviewFindings): string {
	const lines = [
		`## Fresh review — round ${round}`,
		`Blocking: ${findings.blocking.length} · Non-blocking: ${findings.nonBlocking.length}`,
	]
	if (findings.blocking.length > 0) lines.push('', '### Blocking', '', formatFindingsSection(findings.blocking))
	if (findings.nonBlocking.length > 0) {
		lines.push('', '### Non-blocking', '', formatFindingsSection(findings.nonBlocking))
	}
	if (findings.summary.trim()) lines.push('', `**Summary:** ${findings.summary.trim()}`)
	return lines.join('\n')
}

function formatFixPrompt(
	report: string,
	findings: ReviewFindings,
	round: number,
	maxRounds: number,
	baseSha: string,
	repoRoot: string,
): string {
	return `An independent fresh-context reviewer reviewed the current changes (round ${round}/${maxRounds}) and found ${findings.blocking.length} blocking finding(s). Fix every blocking finding below and commit the fix.

Target repository: ${repoRoot}
All finding paths are relative to this repository root. Your session working directory may differ; perform file edits, git commands, and tests against this repository (use absolute paths or \`git -C ${repoRoot}\`).

Baseline commit (fixed): ${baseSha}
The reviewed change set is everything in the working tree relative to this baseline, including commits in \`git log ${baseSha}..HEAD\`.

Constraints:
- Fix every blocking finding by editing the working tree.
- When a fix corrects or completes an existing commit in the change set (after the baseline), fold it into that commit. For example, use \`git commit --fixup=<sha>\` and \`GIT_SEQUENCE_EDITOR=true git rebase -i --autosquash ${baseSha}\`, or amend the right commit when appropriate.
- Otherwise create a new fix commit.
- Never rewrite or amend the baseline commit ${baseSha} or any earlier history; only rewrite commits after the baseline.
- Stage and commit only the files or hunks you changed for the findings; do not use \`git add -A\` or \`git commit -a\`, and do not sweep unrelated or pre-existing uncommitted changes into a commit.
- Leave the fix committed, not only in the working tree, and leave unrelated changes untouched.
- Address the blocking findings only; do not start unrelated refactors.
- After making and committing the edits, run relevant tests or type checks when practical.
- If a finding is factually incorrect, state why briefly instead of changing code.
- Do not invoke /review yourself; the loop will run the next fresh review after you finish.
- End with a short summary of what you changed and how it was committed.

${report}`
}

function isSessionBusy(ctx: ExtensionCommandContext): boolean {
	try {
		return !ctx.isIdle() || ctx.hasPendingMessages()
	} catch {
		return false
	}
}

async function waitForFixTurn(ctx: ExtensionCommandContext, run: ActiveRun): Promise<'settled' | 'aborted'> {
	const startedBefore = run.startedCount
	const settledBefore = run.settledCount
	const deadline = Date.now() + 15_000
	while (run.startedCount === startedBefore && run.settledCount === settledBefore) {
		if (run.stopRequested) return 'aborted'
		if (isSessionBusy(ctx)) break
		if (Date.now() > deadline) throw new Error('The agent did not start processing the review findings')
		await sleep(20)
	}
	while (run.settledCount === settledBefore) {
		if (run.stopRequested) return 'aborted'
		await sleep(50)
	}
	await ctx.waitForIdle()
	return run.stopRequested || run.lastSettledAborted ? 'aborted' : 'settled'
}

const appendLoopMessage = (pi: ExtensionAPI, content: string) => {
	pi.sendMessage({ customType: 'review-loop', content, display: true }, { triggerTurn: false })
}

function endLoop(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	content: string,
	notice: string,
	type: 'info' | 'warning' | 'error' = 'warning',
): void {
	appendLoopMessage(pi, content)
	safeNotify(ctx, notice, type)
}

const costSummary = (cost: number, rounds: number) =>
	cost > 0 ? `\n\nReviewer cost: $${cost.toFixed(4)} across ${rounds} round(s).` : ''

const loopReport = (title: string, history: string[], report: string, extra?: string) =>
	[`## ${title}`, ...(extra ? ['', extra] : []), '', '### Round history', ...history, '', report].join('\n')

async function runReviewLoop(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	run: ActiveRun,
	options: ReviewOptions,
): Promise<void> {
	const repoRoot = await resolveRepoRoot(pi, options.cwd ? resolveTargetDir(ctx.cwd, options.cwd) : ctx.cwd)
	const baseSha = await resolveCommit(pi, repoRoot, options.baseRef ?? 'HEAD')
	const baselineWasAncestor =
		(await git(pi, repoRoot, ['merge-base', '--is-ancestor', baseSha, 'HEAD'], 10_000)).code === 0
	const useRex = Boolean(process.env.REX_BLOCK)
	const stop = (content: string, notice: string, type?: 'info' | 'warning' | 'error') =>
		endLoop(pi, ctx, content, notice, type)
	const request: Omit<ReviewerRequest, 'label' | 'onProgress'> = {
		pi,
		repoRoot,
		baseSha,
		focus: options.focus,
		useRex,
		provider: options.model ? undefined : ctx.model?.provider,
		model: options.model ?? ctx.model?.id,
		thinkingLevel: options.model ? undefined : ctx.thinkingLevel,
		timeoutMs: options.timeoutMs,
		signal: run.abortController.signal,
	}
	if (!(await hasReviewableChanges(pi, repoRoot, baseSha))) {
		stop(
			`## Review loop stopped — nothing to review\n\nHEAD and the working tree match baseline \`${baseSha.slice(0, 12)}\`. Pass --base <ref> or leave the change uncommitted.`,
			'Review stopped: nothing to review',
		)
		return
	}
	const history: string[] = []
	let totalCost = 0
	safeSetStatus(ctx, `review: starting (base ${baseSha.slice(0, 8)})`)

	for (let round = 1; round <= options.maxRounds; round++) {
		if (run.stopRequested) {
			stop('## Review loop stopped\n\nStopped before the next review round.', 'Review loop stopped')
			return
		}
		const prefix = `review ${round}/${options.maxRounds}`
		safeSetStatus(ctx, `${prefix}: ${useRex ? 'reviewer running in Rex split...' : 'reviewer inspecting changes...'}`)
		const before = await workingTreeFingerprint(pi, repoRoot, baseSha)
		const outcome = await runFreshReviewer({
			...request,
			label: `review r${round}`,
			onProgress: (toolName) => safeSetStatus(ctx, `${prefix}: reviewer running (${toolName})`),
		})
		totalCost += outcome.costUsd
		if (outcome.aborted) {
			stop('## Review loop stopped\n\nStopped while the reviewer was running.', 'Review loop stopped')
			return
		}
		const reviewerAfter = await workingTreeFingerprint(pi, repoRoot, baseSha)
		if (reviewerAfter !== before) {
			stop(
				`## Review loop stopped — reviewer modified the workspace in round ${round}\n\nThe reviewer was instructed not to change code, but the working tree changed during its run. Stopping without handing findings to A.`,
				'Review loop stopped: reviewer modified the workspace',
				'error',
			)
			return
		}
		if (outcome.error || !outcome.findings) {
			const detail = outcome.error ?? 'Reviewer did not return findings'
			const raw = outcome.finalText.trim()
			const extra = raw ? `\n\nReviewer final output:\n${raw.slice(0, 4000)}` : ''
			const stderr = outcome.stderr.trim() ? `\n\nReviewer stderr:\n${outcome.stderr.trim().slice(0, 2000)}` : ''
			stop(
				`## Review loop stopped — reviewer failed in round ${round}\n\n${detail}${extra}${stderr}`,
				`Review loop stopped: ${detail}`,
				'error',
			)
			return
		}
		const { findings } = outcome
		const report = formatReviewReport(round, findings)
		history.push(`- Round ${round}: ${findings.blocking.length} blocking, ${findings.nonBlocking.length} non-blocking`)
		const cost = costSummary(totalCost, round)
		if (findings.blocking.length === 0) {
			stop(
				`${loopReport(`Review loop converged after ${round} round(s)`, history, report, 'No blocking findings remain.')}${cost}`,
				`Review converged after ${round} round(s)`,
				'info',
			)
			return
		}
		if (round === options.maxRounds) {
			const title = `Review loop stopped — ${findings.blocking.length} blocking finding(s) remain after ${round} round(s)`
			stop(
				`${loopReport(title, history, report)}${cost}`,
				`Review stopped after ${round} round(s): ${findings.blocking.length} blocking finding(s) remain`,
			)
			return
		}
		if (run.stopRequested) {
			stop('## Review loop stopped\n\nStopped before handing findings back.', 'Review loop stopped')
			return
		}

		safeSetStatus(ctx, `${prefix}: A fixing ${findings.blocking.length} blocking finding(s)...`)
		run.lastSettledAborted = false
		const fixPrompt = formatFixPrompt(report, findings, round, options.maxRounds, baseSha, repoRoot)
		if (ctx.isIdle()) pi.sendUserMessage(fixPrompt)
		else pi.sendUserMessage(fixPrompt, { deliverAs: 'followUp' })
		if ((await waitForFixTurn(ctx, run)) === 'aborted') {
			stop(`## Review loop stopped after round ${round}\n\nStopped while the fixer was working.`, 'Review loop stopped')
			return
		}
		if (baselineWasAncestor) {
			const check = await git(pi, repoRoot, ['merge-base', '--is-ancestor', baseSha, 'HEAD'], 10_000)
			if (check.code !== 0) {
				throw new Error(
					`Baseline commit ${baseSha.slice(0, 12)} is no longer an ancestor of HEAD; refusing to continue the review loop`,
				)
			}
		}
		if ((await workingTreeFingerprint(pi, repoRoot, baseSha)) === reviewerAfter) {
			const message = loopReport(
				`Review loop stopped after round ${round}`,
				history,
				report,
				'The fixer finished without changing any files, so re-running the same review would not help.',
			)
			stop(message, `Review stopped: no changes after round ${round}`)
			return
		}
	}
}

export default function (pi: ExtensionAPI) {
	let activeRun: ActiveRun | null = null

	pi.on('agent_start', () => {
		if (activeRun) activeRun.startedCount++
	})
	pi.on('agent_settled', (event) => {
		if (!activeRun) return
		activeRun.settledCount++
		activeRun.lastSettledAborted = event.aborted
	})
	pi.on('session_shutdown', () => {
		if (!activeRun) return
		activeRun.stopRequested = true
		activeRun.abortController.abort()
	})

	pi.registerCommand('review', {
		description:
			'Loop: fresh-context reviewer inspects current diff, A fixes blocking findings, repeat until converged',
		handler: async (args, ctx) => {
			if (activeRun) {
				ctx.ui.notify('A review loop is already running', 'warning')
				return
			}
			const options = parseReviewArgs(args)
			if ('error' in options) {
				ctx.ui.notify(
					`Usage: /review [--rounds N] [--model M] [--base REF] [--timeout SEC] [--cwd DIR] [-- focus]\n${options.error}`,
					'warning',
				)
				return
			}
			const run: ActiveRun = {
				stopRequested: false,
				lastSettledAborted: false,
				startedCount: 0,
				settledCount: 0,
				abortController: new AbortController(),
			}
			activeRun = run
			try {
				await runReviewLoop(pi, ctx, run, options)
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error)
				safeSetStatus(ctx, undefined)
				safeNotify(ctx, `Review loop failed: ${message}`, 'error')
				try {
					appendLoopMessage(pi, `## Review loop failed\n\n${message}`)
				} catch {
					/* ignore */
				}
			} finally {
				activeRun = null
				safeSetStatus(ctx, undefined)
			}
		},
	})
}
