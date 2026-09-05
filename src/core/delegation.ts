/** 任务内协作的判据。工作项不是 PlanTask，永远不能产生验收证据。 */
import type { MissionState, RoleTokenUsage } from "./types.ts";

export interface WorkItem {
	id: string;
	task: string;
	writePaths: string[];
	acIds: string[];
}
export interface WorkerReceipt {
	id: string;
	status: "produced" | "blocked" | "failed" | "cancelled";
	summary: string;
	files: string[];
	model: string;
	/** 宿主封存的候选文件清单 hash，不由 worker 填写。 */
	artifactHash?: string;
	usage: RoleTokenUsage & { cost: number };
}
export interface DelegationBatch {
	id: string;
	taskId: string;
	attempt: number;
	generation: number;
	ownerToken: string;
	baselineDigest: string;
	reason: string;
	items: WorkItem[];
	status: "running" | "ready" | "integrating" | "settled" | "interrupted";
	receipts: WorkerReceipt[];
	accepted?: string[];
	error?: string;
	startedAt: number;
}
export type DelegationEvent =
	| { type: "DELEGATION_STARTED"; at: number; batch: DelegationBatch; allowedAcIds: string[]; missionsDir: string }
	| { type: "DELEGATION_COLLECTED"; at: number; batchId: string; ownerToken: string; receipts: WorkerReceipt[] }
	| { type: "DELEGATION_INTEGRATING"; at: number; batchId: string; accept: string[] }
	| { type: "DELEGATION_SETTLED"; at: number; batchId: string; accept: string[]; files: { path: string; publicApi: boolean }[] }
	| { type: "DELEGATION_INTERRUPTED"; at: number; batchId: string; reason: string };

/** 委派占着执行屏障时对宿主写/提交的拒绝理由。含"主工作区只读",与闸门的说法对齐。 */
export const DELEGATION_RUNNING = "委派正在运行，主工作区只读；等本批 worker 收束后再写，或 /mission workers cancel 丢弃";
export const WORKER_CAP = 6;
export const BATCH_CAP = 4;
export const WORKER_CONCURRENCY = 2;
export function openBatch(state: MissionState): DelegationBatch | undefined {
	return state.delegations?.find((b) => b.status !== "settled");
}
/**
 * 精确路径，不接收 glob、平台别名、父目录逃逸或自动执行配置。
 *
 * 字符表只拦真正有歧义的:`*` `?` 是 glob 元字符(工具契约是精确路径),`:` 与 `\`
 * 是平台别名。**`[] {}` 不拦** —— `app/[slug]/page.tsx` 这类动态路由是真实源码,
 * 拦掉等于把整个 app/ 从 worker 的副本里剃掉。
 */
export function delegationPathError(p: string, missionsDir: string): string | null {
	if (!p || p.length > 500 || p !== p.normalize("NFC") || /[\\:*?\x00-\x1f]/.test(p) || p.startsWith("/") || p.startsWith("@") || p.startsWith("~") || p.split("/").some((s) => !s || s === "." || s === ".." || /[. ]$/.test(s))) return "需要无别名的精确仓库相对文件路径";
	const parts = p.toLowerCase().split("/");
	// 构建产物目录只在顶层拦:src/dist/、packages/build/ 是真实源码目录,
	// 按任意层拦会把它们整片排除。点开头的配置目录与 node_modules 仍然任意层都拦 ——
	// 那几个名字不会是源码。
	const rootedOnly = ["dist", "build"];
	const anywhere = [".git", ".pi", ".ssh", ".aws", ".agents", "node_modules"];
	const mission = missionsDir.toLowerCase().replace(/\\/g, "/").replace(/\/$/, "");
	if (p.toLowerCase() === mission || p.toLowerCase().startsWith(`${mission}/`) || rootedOnly.includes(parts[0]) || parts.some((s) => anywhere.includes(s) || /^\.env($|\.)/.test(s) || /^(auth|credentials|secrets?)\.(json|ya?ml|toml)$/.test(s))) return "工作项不能访问运行件、凭据或自动执行配置";
	return null;
}
export function validateDelegation(state: MissionState, batch: DelegationBatch, allowedAcIds: string[], missionsDir: string): string | null {
	if (state.phase !== "do" || state.tier === "quick" || !state.currentTask || state.tasks[state.currentTask]?.kind === "spike" || state.pendingHandoff) return "仅 standard/complex 的 DO impl 可以委派";
	if (openBatch(state)) return "已有未结委派，请先集成或丢弃";
	if (batch.taskId !== state.currentTask || batch.attempt !== state.tasks[state.currentTask].attempts || !/^[a-zA-Z0-9-]{1,80}$/.test(batch.id) || !batch.ownerToken || batch.status !== "running" || batch.receipts.length) return "委派身份或初始状态无效";
	if (state.delegations?.some((b) => b.id === batch.id)) return "批次 id 重复";
	if (!batch.reason.trim() || batch.reason.length > 4000 || !batch.items.length || batch.items.length > BATCH_CAP) return "委派需要说明理由，每批 1–4 项";
	const used = (state.delegations ?? []).filter((b) => b.taskId === batch.taskId && b.attempt === batch.attempt).reduce((n, b) => n + b.items.length, 0);
	if (used + batch.items.length > WORKER_CAP) return "本次 attempt 的 worker 启动额度已用尽（6），请自行完成";
	const ids = new Set<string>();
	const paths: string[] = [];
	for (const item of batch.items) {
		if (!/^[a-zA-Z0-9_-]{1,40}$/.test(item.id) || ids.has(item.id) || !item.task.trim() || item.task.length > 12000) return "工作项 id 重复/非法或任务为空/过长";
		ids.add(item.id);
		if (!item.acIds.length || item.acIds.some((id) => !allowedAcIds.includes(id))) return "工作项只能引用当前任务的冻结 AC";
		if (!item.writePaths.length || item.writePaths.length > 20) return "每项需要 1–20 个精确写路径";
		for (const p of item.writePaths) {
			const error = delegationPathError(p, missionsDir);
			if (error) return `${p}: ${error}`;
			const key = p.toLowerCase();
			if (paths.some((q) => q === key || q.startsWith(`${key}/`) || key.startsWith(`${q}/`))) return "工作项写路径重叠（含大小写别名和父子路径）";
			paths.push(key);
		}
	}
	return null;
}
export function integrationError(batch: DelegationBatch, accept: string[]): string | null {
	if (batch.status === "settled") return JSON.stringify(batch.accepted) === JSON.stringify(accept) ? null : "已结批次不能更换选择";
	if (!accept.length && batch.status !== "integrating") return null;
	if (batch.status !== "ready" && batch.status !== "integrating") return "批次未就绪，只能丢弃";
	if (new Set(accept).size !== accept.length || accept.some((id) => !batch.receipts.some((r) => r.id === id && r.status === "produced"))) return "只能集成已封存的 produced 工作项";
	if (batch.status === "integrating" && JSON.stringify(batch.accepted) !== JSON.stringify(accept)) return "发布已开始，必须先恢复原选择";
	return null;
}
/** 恢复时只认发布前/后内容，不猜测未知修改。 */
export function publicationState(actual: string | null, before: string | null, after: string): "pending" | "applied" | "conflict" {
	return actual === after ? "applied" : actual === before ? "pending" : "conflict";
}
export function delegationSummary(state: MissionState): string[] {
	return (state.delegations ?? []).map((b) => `${b.id} · ${b.taskId} #${b.attempt} · ${b.status} · ${b.items.length} worker${b.error ? ` · ${b.error}` : ""}`);
}
