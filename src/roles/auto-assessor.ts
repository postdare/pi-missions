/** auto 入场的只读评估 AgentSession：只采事实，最终档位由 core/tier.ts 裁定。 */
import {
	createAgentSession,
	createExtensionRuntime,
	defineTool,
	type AgentSessionEvent,
	type ResourceLoader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AutoAssessmentProgress } from "../core/admission.ts";
import type { AutoTierAssessment } from "../core/tier.ts";
import { describeTool } from "./tool-label.ts";

export const AUTO_ASSESSOR_TOOLS = ["read", "grep", "find", "ls", "mission_auto_assessment"] as const;

/** 只读白名单。判"读到没有"与报进度共用同一份名单,别再各写一遍字面量 */
const READ_TOOLS: readonly string[] = ["read", "grep", "find", "ls"];

interface AutoAssessorSession {
	subscribe(listener: (event: AgentSessionEvent) => void): () => void;
	prompt(text: string): Promise<void>;
	abort(): Promise<void>;
	dispose(): void;
}

export interface AutoAssessmentOptions {
	cwd: string;
	goal: string;
	model: any;
	thinkingLevel: string;
	timeoutMs: number;
	signal?: AbortSignal;
	/**
	 * 进度回调。**这是 auto 唯一的活口**:评估跑在 slash 命令的 await 里,
	 * 没有工具块也没有流式回合,不往外报进度屏幕上就是一分钟以上的全静止
	 * (真机上人会当成命令没反应,直接退出 pi —— 而退出会取消评估)。
	 * 与 runScouts 的 onProgress 同形:每次都给完整快照,调用方不必自己累计。
	 */
	onProgress?: (p: AutoAssessmentProgress) => void;
}

interface CreateInput {
	options: AutoAssessmentOptions;
	systemPrompt: string;
	onSubmit(value: unknown): void;
}
export type CreateAutoAssessorSession = (input: CreateInput) => Promise<AutoAssessorSession>;

export interface AutoAssessmentRun {
	assessment: AutoTierAssessment | null;
	failure?: string;
}

function emptyResourceLoader(systemPrompt: string): ResourceLoader {
	return {
		getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => systemPrompt,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
}

const createSdkSession: CreateAutoAssessorSession = async ({ options, systemPrompt, onSubmit }) => {
	// JSON Schema enum，避免 Type.Union/Type.Literal 在 Google 工具协议中的兼容问题。
	const tri = Type.String({ enum: ["yes", "no", "unknown"] });
	const tool = defineTool({
		name: "mission_auto_assessment",
		label: "提交 auto 评估依据",
		description: "提交从目标与仓库中查得的结构化事实。不要提交或推荐档位。",
		parameters: Type.Object({
			singleTask: tri,
			singleCriterion: tri,
			estimatedWritePaths: Type.Array(Type.String()),
			writePathsKnown: Type.Boolean(),
			publicApi: tri,
			requiresMilestones: tri,
			milestones: Type.Array(Type.Object({ deliverable: Type.String(), verification: Type.String() })),
			evidence: Type.Array(Type.Object({
				source: Type.String({ enum: ["goal", "repo"] }),
				reference: Type.String(),
				finding: Type.String(),
			})),
		}) as any,
		async execute(_id, params: any) {
			onSubmit({
				singleTask: params.singleTask === "unknown" ? null : params.singleTask === "yes",
				singleCriterion: params.singleCriterion === "unknown" ? null : params.singleCriterion === "yes",
				estimatedWritePaths: params.writePathsKnown ? params.estimatedWritePaths : null,
				publicApi: params.publicApi,
				requiresMilestones: params.requiresMilestones === "unknown" ? null : params.requiresMilestones === "yes",
				milestones: params.milestones,
				evidence: params.evidence,
			});
			return { content: [{ type: "text", text: "评估依据已提交。" }], details: {}, terminate: true };
		},
	});
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 1 } });
	const { session } = await createAgentSession({
		cwd: options.cwd,
		model: options.model,
		thinkingLevel: options.thinkingLevel as never,
		tools: [...AUTO_ASSESSOR_TOOLS],
		customTools: [tool],
		resourceLoader: emptyResourceLoader(systemPrompt),
		sessionManager: SessionManager.inMemory(options.cwd),
		settingsManager,
	});
	return {
		subscribe: (listener) => session.subscribe(listener as never),
		prompt: (text) => session.prompt(text),
		abort: () => session.abort(),
		dispose: () => session.dispose(),
	};
};

export function autoAssessorSystemPrompt(): string {
	return [
		"你是 auto 入场的只读评估员。先用只读工具查看仓库，再调用 mission_auto_assessment 提交事实。",
		"你没有选档权，不要输出 quick、standard 或 complex 建议；代码会按事实机械判定。",
		"只有能列出精确仓库相对路径时才把 writePathsKnown 填 true。不能确认的字段填 unknown。",
		"里程碑只记录目标明确要求的独立交付物及各自验证方式，不能把普通步骤包装成里程碑。",
		"evidence 必须同时引用用户目标；仓库事实引用实际读取的文件路径。只读工具没有 bash/edit/write。",
		"repo 的 reference 一条只指一个文件，写仓库相对路径，可选带行号：src/a.ts 或 src/a.ts:12-30。",
		"不要把多个文件、分号或说明文字塞进同一条 reference —— 认不出路径的条目不计入依据。",
	].join("\n");
}

export async function runAutoAssessment(
	opts: AutoAssessmentOptions,
	createSession: CreateAutoAssessorSession = createSdkSession,
): Promise<AutoAssessmentRun> {
	let submitted: AutoTierAssessment | null = null;
	let readSucceeded = false;
	const progress: AutoAssessmentProgress = { reads: 0, activity: "" };
	const report = () => opts.onProgress?.({ ...progress });
	let session: AutoAssessorSession | null = null;
	let unsubscribe: (() => void) | null = null;
	type Stop = "timeout" | "cancelled";
	let stopped: Stop | null = opts.signal?.aborted ? "cancelled" : null;
	let resolveStop!: (reason: Stop) => void;
	const stopPromise = new Promise<Stop>((resolve) => { resolveStop = resolve; });
	const abortedSessions = new WeakSet<object>();
	const requestAbort = (target: AutoAssessorSession | null) => {
		if (!target || abortedSessions.has(target)) return;
		abortedSessions.add(target);
		try { void target.abort().catch(() => {}); } catch { /* 尽力清理，不能反过来卡住 deadline */ }
	};
	const stop = (reason: Stop) => {
		if (stopped) return;
		stopped = reason;
		resolveStop(reason);
		requestAbort(session);
	};
	if (stopped) resolveStop(stopped);
	const onAbort = () => stop("cancelled");
	const timer = setTimeout(() => stop("timeout"), opts.timeoutMs);
	timer.unref();
	const failure = (reason: Stop) => reason === "timeout"
		? `auto 评估超过 ${Math.round(opts.timeoutMs / 1000)}s`
		: "auto 评估已取消";
	try {
		if (!opts.model) throw new Error("auto 评估无可用模型");
		if (stopped) return { assessment: null, failure: failure(stopped) };
		opts.signal?.addEventListener("abort", onAbort, { once: true });

		const creating = createSession({
			options: opts,
			systemPrompt: autoAssessorSystemPrompt(),
			onSubmit: (value) => { submitted = value as AutoTierAssessment; },
		});
		const created = await Promise.race([
			creating.then((value) => ({ kind: "session" as const, value }), (error) => ({ kind: "error" as const, error })),
			stopPromise.then((reason) => ({ kind: "stop" as const, reason })),
		]);
		if (created.kind === "stop") {
			// createAgentSession 本身若不响应取消，不能拖住调用方；它迟到返回时
			// 仍须收走资源，避免一个无人持有的 AgentSession 留在进程里。
			void creating.then((late) => { requestAbort(late); late.dispose(); }, () => {});
			return { assessment: null, failure: failure(created.reason) };
		}
		if (created.kind === "error") throw created.error;
		session = created.value;
		if (stopped) return { assessment: null, failure: failure(stopped) };
		unsubscribe = session.subscribe((event) => {
			// 计数在 start(屏幕上要立刻动),判"读到没有"仍在 end —— 前者是进度,
			// 后者是 readSucceeded 那道"它究竟看没看仓库"的闸门,两件事不能混。
			if (event.type === "tool_execution_start" && READ_TOOLS.includes(event.toolName)) {
				progress.reads += 1;
				progress.activity = describeTool(event.toolName, event.args);
				report();
				return;
			}
			if (event.type === "tool_execution_end" && !event.isError && READ_TOOLS.includes(event.toolName)) readSucceeded = true;
		});
		// 会话建好本身就值得报一次:建会话可能花掉好几秒,那段时间卡上什么都没有。
		progress.activity = "读取仓库";
		report();

		const prompting = Promise.resolve().then(() => session!.prompt(
			`用户目标:${opts.goal}\n\n读取仓库，提交结构化事实。不要选择档位。`,
		));
		const prompted = await Promise.race([
			prompting.then(() => ({ kind: "done" as const }), (error) => ({ kind: "error" as const, error })),
			stopPromise.then((reason) => ({ kind: "stop" as const, reason })),
		]);
		if (prompted.kind === "stop") return { assessment: null, failure: failure(prompted.reason) };
		if (prompted.kind === "error") throw prompted.error;
	} catch (error) {
		return { assessment: null, failure: error instanceof Error ? error.message : String(error) };
	} finally {
		clearTimeout(timer);
		opts.signal?.removeEventListener("abort", onAbort);
		if (stopped) requestAbort(session);
		unsubscribe?.();
		session?.dispose();
	}
	if (!readSucceeded) return { assessment: null, failure: "auto 评估未成功读取仓库" };
	if (!submitted) return { assessment: null, failure: "auto 评估未提交结构化依据" };
	return { assessment: submitted };
}
