/** 委派事件 reducer：只结算执行回执，不生成 Verdict。 */
import { integrationError, openBatch, validateDelegation, type DelegationBatch, type DelegationEvent } from "./delegation.ts";
import type { MissionState, TransitionResult } from "./types.ts";

export function transitionDelegation(state: MissionState, event: DelegationEvent): TransitionResult {
	const reject = (error: string): TransitionResult => ({ state, effects: [], error });
	const batches = state.delegations ?? [];
	if (event.type === "DELEGATION_STARTED") {
		const error = validateDelegation(state, event.batch, event.allowedAcIds, event.missionsDir);
		if (error) return reject(error);
		return { state: { ...state, delegations: [...batches, event.batch], updatedAt: event.at }, effects: [{ type: "LOG", line: `DELEGATE ${event.batch.id} ${event.batch.items.length} worker · ${event.batch.reason}` }] };
	}
	const b = batches.find((b) => b.id === event.batchId);
	if (!b || b.taskId !== state.currentTask || b.attempt !== state.tasks[b.taskId]?.attempts) return reject("陈旧或未知的委派批次");
	let next: DelegationBatch = { ...b };
	let updated = state;
	switch (event.type) {
		case "DELEGATION_COLLECTED": {
			if (state.phase !== "do" || state.pendingHandoff || b.status !== "running" || b.ownerToken !== event.ownerToken) return reject("委派所有权已失效，拒收旧结果");
			if (event.receipts.length !== b.items.length || event.receipts.some((r, i) => r.id !== b.items[i].id || !["produced", "blocked", "failed", "cancelled"].includes(r.status) || !r.usage || Object.values(r.usage).some((n) => typeof n !== "number" || !Number.isFinite(n) || n < 0) || r.files.some((p) => !b.items[i].writePaths.includes(p)))) return reject("委派回执不完整或非法");
			next = { ...b, status: "ready", receipts: event.receipts };
			const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...state.tokens.worker };
			let amount = 0;
			for (const r of event.receipts) {
				amount += r.usage.cost;
				for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) tokens[k] += r.usage[k];
			}
			updated = { ...state, cost: { ...state.cost, worker: (state.cost.worker ?? 0) + amount }, tokens: { ...state.tokens, worker: tokens } };
			break;
		}
		case "DELEGATION_INTEGRATING": {
			if (state.phase !== "do" || state.pendingHandoff) return reject("当前不能发布候选");
			const error = integrationError(b, event.accept);
			if (error) return reject(error);
			if (b.status === "settled") return { state, effects: [] };
			next = { ...b, status: "integrating", accepted: event.accept };
			break;
		}
		case "DELEGATION_SETTLED": {
			const error = integrationError(b, event.accept);
			if (error) return reject(error);
			if (b.status === "settled") return { state, effects: [] };
			if (event.accept.length && b.status !== "integrating") return reject("尚未进入发布事务");
			const allowed = b.receipts.filter((r) => event.accept.includes(r.id)).flatMap((r) => r.files);
			if (event.files.some((f) => !allowed.includes(f.path))) return reject("发布文件不属于所选产物");
			next = { ...b, status: "settled", accepted: event.accept };
			updated = { ...state, metrics: { touchedFiles: [...new Set([...state.metrics.touchedFiles, ...event.files.map((f) => f.path)])], touchedPublicApi: state.metrics.touchedPublicApi || event.files.some((f) => f.publicApi) } };
			break;
		}
		case "DELEGATION_INTERRUPTED":
			if (b.status === "settled") return { state, effects: [] };
			next = { ...b, status: b.status === "integrating" ? "integrating" : "interrupted", error: event.reason };
			break;
	}
	return { state: { ...updated, delegations: batches.map((x) => x.id === b.id ? next : x), updatedAt: event.at }, effects: [{ type: "LOG", line: `${event.type} ${b.id} → ${next.status}` }] };
}

export function unsettledDelegationError(state: MissionState): string | null {
	const batch = openBatch(state);
	return batch ? `委派 ${batch.id} 尚未结算（${batch.status}），先集成/丢弃或恢复发布` : null;
}
