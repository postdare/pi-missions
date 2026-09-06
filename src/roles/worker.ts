/** 受控实现 worker：只能读写私有源码副本，永远不能提交 Mission。 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
	createAgentSession, createExtensionRuntime, SettingsManager,
	createReadToolDefinition, createEditToolDefinition, createWriteToolDefinition,
	createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition,
	defineTool, type ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import { createAgentSessionRecord } from "./session-store.ts";
import { Type } from "typebox";
import { confinedPath } from "../store/delegation.ts";
import { delegationPathError, type WorkItem, type WorkerReceipt } from "../core/delegation.ts";

export const WORKER_TOOLS = ["read", "grep", "find", "ls", "edit", "write", "mission_worker_result"] as const;
export interface WorkerSession {
	prompt(text: string): Promise<void>;
	subscribe(listener: (event: any) => void): () => void;
	abort(): Promise<void>;
	dispose(): void;
}
export interface WorkerOptions {
	cwd: string;
	missionsDir: string;
	item: WorkItem;
	brief: string;
	model: any;
	thinking: string;
	timeoutMs: number;
	signal?: AbortSignal;
	/** 会话 jsonl 的落盘目录。不给就走内存态(单测与替身走这条) */
	sessionDir?: string;
	onProgress?: (activity: string) => void;
}
export type WorkerFactory = (options: WorkerOptions, tools: any[], loader: ResourceLoader) => Promise<WorkerSession>;
const sdkFactory: WorkerFactory = async (o, tools, resourceLoader) => (await createAgentSession({
	cwd: o.cwd, model: o.model, thinkingLevel: o.thinking as never,
	tools: [...WORKER_TOOLS], customTools: tools, resourceLoader,
	sessionManager: createAgentSessionRecord(o.cwd, o.sessionDir).manager,
	settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 1 } }),
})).session;

function workerResources(): ResourceLoader {
	return {
		getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
		getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => "你是实现 worker，只修改授权文件。你看到的是私有源码副本，没有 shell、测试执行能力或委派工具。按给定接口实现，缺决策就交 blocked，不猜测扩大范围。完成后调用 mission_worker_result，不能宣布 AC 通过。",
		getSystemPromptSource: () => undefined, getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
		extendResources: () => {}, reload: async () => {},
	};
}

/** operations 中再次核对能力，避免取消发生在 execute 检查之后、真正写盘之前。 */
export function workerTools(o: WorkerOptions, assertLive: () => void, submit: (value: { status: string; summary: string }) => void): any[] {
	const root = fs.realpathSync(o.cwd);
	const resolve = (input: string, write = false): string => {
		assertLive();
		const absolute = path.resolve(root, input.replace(/^@/, ""));
		const rel = path.relative(root, absolute).replace(/\\/g, "/");
		if (!rel && !write) return fs.realpathSync(o.cwd);
		const error = delegationPathError(rel, o.missionsDir);
		if (error || (write && !o.item.writePaths.includes(rel))) throw new Error(`worker 路径未授权:${input} ${error ?? ""}`);
		return confinedPath(o.cwd, rel);
	};
	const writeFile = async (p: string, content: string) => {
		const target = resolve(p, true);
		if (Buffer.byteLength(content) > 1024 * 1024 || content.includes("\0")) throw new Error("worker 文件必须是 1MB 内的文本");
		fs.writeFileSync(target, content, "utf8");
	};
	const definitions: any[] = [
		createReadToolDefinition(root), createGrepToolDefinition(root), createFindToolDefinition(root), createLsToolDefinition(root),
		createEditToolDefinition(root, { operations: {
			readFile: async (p) => fs.readFileSync(resolve(p)), access: async (p) => { fs.accessSync(resolve(p, true)); },
			writeFile,
		} }),
		createWriteToolDefinition(root, { operations: { writeFile, mkdir: async (p) => { fs.mkdirSync(resolve(p), { recursive: true }); } } }),
	];
	let calls = 0;
	return [...definitions.map((tool) => ({
		...tool,
		async execute(id: string, params: any, signal: any, update: any, ctx: any) {
			assertLive();
			if (++calls > 80) throw new Error("worker 已达到 80 次文件工具调用上限，请交回结果");
			const target = resolve(params.path ?? ".", tool.name === "edit" || tool.name === "write");
			o.onProgress?.(`${tool.name} ${params.path ?? "."}`);
			return tool.execute(id, { ...params, path: target }, signal, update, ctx);
		},
	})), defineTool({
		name: "mission_worker_result", label: "交回实现候选", description: "仅报告 produced 或 blocked；不是验收结论。",
		parameters: Type.Object({ status: Type.String({ enum: ["produced", "blocked"] }), summary: Type.String({ minLength: 1, maxLength: 4000 }) }),
		async execute(_id, value) { assertLive(); submit(value); return { content: [{ type: "text", text: "候选已交回，等待宿主收束。" }], details: {}, terminate: true }; },
	})];
}

export async function runWorker(o: WorkerOptions, factory: WorkerFactory = sdkFactory): Promise<WorkerReceipt> {
	let live = true;
	let submitted: { status: string; summary: string } | undefined;
	let session: WorkerSession | undefined;
	let unsub: (() => void) | undefined;
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	const base = { id: o.item.id, files: [] as string[], model: `${o.model?.provider}/${o.model?.id}`, usage };
	const assertLive = () => { if (!live || o.signal?.aborted || submitted) throw new Error("worker 写权限已撤销"); };
	let rejectStop!: (error: Error) => void;
	const stopped = new Promise<never>((_, reject) => { rejectStop = reject; });
	const stop = (reason: string) => {
		live = false;
		rejectStop(new Error(reason));
		void session?.abort().catch(() => {});
	};
	const abort = () => stop("worker 已取消");
	const timer = setTimeout(() => stop("worker 超过总时长上限"), o.timeoutMs);
	timer.unref();
	o.signal?.addEventListener("abort", abort, { once: true });
	try {
		if (o.signal?.aborted) throw new Error("worker 已取消");
		if (!o.model) throw new Error("worker 模型不可用");
		const creating = factory(o, workerTools(o, assertLive, (value) => { submitted = value; }), workerResources());
		// 初始化也在期限内；晚到的会话只清理，不能开始 prompt。
		void creating.then((s) => { if (!live) { void s.abort().catch(() => {}); s.dispose(); } }, () => {});
		session = await Promise.race([creating, stopped]);
		unsub = session.subscribe((event) => {
			if (!live || event.type !== "message_end" || event.message?.role !== "assistant") return;
			const u = event.message.usage;
			for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) usage[k] += Math.max(0, Number(u?.[k]) || 0);
			usage.cost += Math.max(0, Number(u?.cost?.total) || 0);
		});
		await Promise.race([session.prompt(o.brief), stopped]);
		if (!submitted || !["produced", "blocked"].includes(submitted.status) || !submitted.summary.trim()) throw new Error("worker 未交有效结构化结果");
		return { ...base, status: submitted.status as "produced" | "blocked", summary: submitted.summary.slice(0, 4000) };
	} catch (e) {
		return { ...base, status: o.signal?.aborted ? "cancelled" : "failed", summary: (e instanceof Error ? e.message : String(e)).slice(0, 4000) };
	} finally {
		live = false;
		clearTimeout(timer);
		o.signal?.removeEventListener("abort", abort);
		try { unsub?.(); } catch { /* 关闭过程中不再传播进度错误 */ }
		try { session?.dispose(); } catch { /* 结果仍回到宿主 */ }
	}
}
