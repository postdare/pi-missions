/** 委派编排：采集事实 → core 准入 → SDK → 封存 → 显式发布；不裁决任务。 */
import * as crypto from "node:crypto";
import * as path from "node:path";
import { DELEGATION_RUNNING, integrationError, openBatch, validateDelegation, WORKER_CONCURRENCY, type DelegationBatch, type WorkItem, type WorkerReceipt } from "./core/delegation.ts";
import { DelegationStore } from "./store/delegation.ts";
import { findTask } from "./store/mission.ts";
import { agentSessionDir, statePaths } from "./store/paths.ts";
import { matchGlob } from "./store/config.ts";
import { runWorker, type WorkerFactory } from "./roles/worker.ts";
import type { Runtime } from "./runtime.ts";

export class DelegationRunner {
	private rt: Runtime;
	private control?: AbortController;
	/** 测试通过同一创建 seam 注入可控会话；生产默认走真实 SDK。 */
	factory?: WorkerFactory;
	private pending = false;
	constructor(rt: Runtime) { this.rt = rt; }
	cancel(): void { this.control?.abort(); }
	/**
	 * 委派正占着执行屏障。宿主的写与提交据此**立刻**被拒 —— 排到它后面等,
	 * 同一条消息里的 write 要挂到整批 worker 收束(默认每路 15 分钟)才拿到拒绝。
	 * 集成/丢弃不看这个标志:那是取消一个跑飞批次的唯一出口。
	 */
	get busy(): boolean { return this.pending; }
	private store(): DelegationStore {
		const rt = this.rt;
		return new DelegationStore(rt.cwd, path.join(statePaths(rt.layout, rt.active!.state.missionId).dir, "delegations"), rt.config.missionsDir);
	}
	async delegate(ctx: any, reason: string, items: WorkItem[], signal?: AbortSignal, progress?: (text: string) => void): Promise<DelegationBatch> {
		// 入队前置位:一旦排进屏障就再也不会提前返回,所以判断必须发生在 run() 之外。
		if (this.pending) throw new Error(DELEGATION_RUNNING);
		this.pending = true;
		return this.rt.executionAccess.run(async () => {
			const rt = this.rt;
			const a = rt.active;
			if (!a || !rt.sessionActive || !a.git || rt.config.delegationEnabled === false) throw new Error("协作需要活动 Git Mission，且 delegationEnabled 未关闭");
			const task = findTask(a.plan, a.state.currentTask ?? "");
			const cfg = rt.modelsConfig().worker;
			const model = cfg?.provider && cfg?.model ? ctx.modelRegistry?.find?.(cfg.provider, cfg.model) : ctx.model;
			if (!model) throw new Error("worker 模型不可用；请配置 missions/models.json 或自行完成");
			const b: DelegationBatch = { id: crypto.randomUUID(), ownerToken: crypto.randomUUID(), taskId: a.state.currentTask ?? "", attempt: a.state.tasks[a.state.currentTask ?? ""]?.attempts ?? 0, generation: a.generation, baselineDigest: "", reason, items, status: "running", receipts: [], startedAt: Date.now() };
			const allowedAcIds = a.plan.acceptanceCriteria.filter((ac) => task?.verify.includes(ac.verify)).map((ac) => ac.id);
			const error = validateDelegation(a.state, b, allowedAcIds, rt.config.missionsDir);
			if (error) throw new Error(error);
			if (signal?.aborted) throw new Error("委派已取消");
			const store = this.store();
			b.baselineDigest = store.prepare(b.id, items);
			const start = await rt.applyEvent({ type: "DELEGATION_STARTED", at: Date.now(), batch: b, allowedAcIds, missionsDir: rt.config.missionsDir }, ctx);
			if (start.error) throw new Error(start.error);
			const control = new AbortController();
			this.control = control;
			const abort = () => control.abort();
			signal?.addEventListener("abort", abort, { once: true });
			if (signal?.aborted) control.abort();
			const current = () => rt.sessionActive && rt.active === a && a.generation === b.generation && openBatch(a.state)?.ownerToken === b.ownerToken && a.state.phase === "do";
			const results: WorkerReceipt[] = new Array(items.length);
			let cursor = 0;
			try {
				rt.warn(ctx, `委派 ${items.length} 项，并发 ${Math.min(items.length, WORKER_CONCURRENCY)}，模型 ${model.provider}/${model.id}。worker 不运行 shell，产物尚未集成。`);
				await Promise.all(Array.from({ length: Math.min(WORKER_CONCURRENCY, items.length) }, async () => {
					while (cursor < items.length) {
						const index = cursor++;
						const item = items[index];
						const receipt = await runWorker({
							cwd: store.workspace(b.id, item.id), missionsDir: rt.config.missionsDir, item, model,
							sessionDir: agentSessionDir(rt.layout, a.state.missionId),
							thinking: cfg?.thinking ?? "medium", timeoutMs: rt.config.workerTimeoutMs ?? 900000, signal: control.signal,
							brief: [`目标：${a.plan.goal}`, `当前任务：${task?.title}`, `工作项：${item.task}`, `只许写：${item.writePaths.join(", ")}`, `冻结 AC：${JSON.stringify(a.plan.acceptanceCriteria.filter((ac) => item.acIds.includes(ac.id)))}`, `副本里没有的文件（二进制/链接/受保护路径，需要它们就交 blocked）：${store.omitted(b).slice(0, 30).join(", ") || "无"}`, "需要更多权限或产品决策时交 blocked；不要运行测试或声称验收通过。"].join("\n"),
							onProgress: (activity) => { if (current()) progress?.(`${item.id} · ${activity}`); },
						}, this.factory);
						if (receipt.status === "produced" && current() && !control.signal.aborted) {
							try { Object.assign(receipt, store.seal(b, item)); }
							catch (e) { receipt.status = "failed"; receipt.summary = String(e); }
						} else if (receipt.status === "produced") receipt.status = "cancelled";
						results[index] = receipt;
					}
				}));
				if (!current()) throw new Error("宿主已关闭或委派所有权失效，旧结果已丢弃");
				const collected = await rt.applyEvent({ type: "DELEGATION_COLLECTED", at: Date.now(), batchId: b.id, ownerToken: b.ownerToken, receipts: results }, ctx);
				if (collected.error) throw new Error(collected.error);
				return openBatch(a.state)!;
			} catch (e) {
				if (current()) await rt.applyEvent({ type: "DELEGATION_INTERRUPTED", at: Date.now(), batchId: b.id, reason: String(e) }, ctx);
				throw e;
			} finally {
				signal?.removeEventListener("abort", abort);
				if (this.control === control) this.control = undefined;
			}
		}).finally(() => { this.pending = false; });
	}
	async integrate(ctx: any, batchId: string, accept: string[]): Promise<DelegationBatch> {
		return this.rt.executionAccess.run(async () => {
			const rt = this.rt;
			const a = rt.active;
			const b = a?.state.delegations?.find((b) => b.id === batchId);
			if (!a || !b || !rt.sessionActive || b.generation !== a.generation || b.taskId !== a.state.currentTask || b.attempt !== a.state.tasks[b.taskId]?.attempts) throw new Error("未知或陈旧的批次");
			const error = integrationError(b, accept);
			if (error) throw new Error(error);
			if (b.status === "settled") return b;
			const store = this.store();
			if (b.status !== "integrating" && accept.length) store.stage(b, accept);
			if (accept.length && b.status !== "integrating") {
				const r = await rt.applyEvent({ type: "DELEGATION_INTEGRATING", at: Date.now(), batchId, accept }, ctx);
				if (r.error) throw new Error(r.error);
			}
			const current = a.state.delegations!.find((x) => x.id === batchId)!;
			let paths: string[] = [];
			try {
				if (accept.length) paths = store.publish(current);
				const r = await rt.applyEvent({ type: "DELEGATION_SETTLED", at: Date.now(), batchId, accept, files: paths.map((p) => ({ path: p, publicApi: (rt.config.publicApiGlobs ?? []).some((g) => matchGlob(p, g)) })) }, ctx);
				if (r.error) throw new Error(r.error);
				// 指标已经由结算事件原子记账；此处复用宿主的增量诊断出口。
				if (paths.length) await rt.onToolResult({ toolName: "write", input: { path: paths[0] }, isError: false }, ctx);
				return a.state.delegations!.find((x) => x.id === batchId)!;
			} catch (e) {
				await rt.applyEvent({ type: "DELEGATION_INTERRUPTED", at: Date.now(), batchId, reason: String(e) }, ctx);
				throw e;
			}
		});
	}
	async recover(ctx: any): Promise<void> {
		const b = this.rt.active && openBatch(this.rt.active.state);
		if (!b) return;
		if (b.status === "running") {
			await this.rt.applyEvent({ type: "DELEGATION_INTERRUPTED", at: Date.now(), batchId: b.id, reason: "宿主会话中断；旧 worker 不自动续跑，请丢弃批次再派发" }, ctx);
		} else if (b.status === "integrating") {
			await this.integrate(ctx, b.id, b.accepted ?? []);
		}
	}
}
