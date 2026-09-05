/** 协作工具块：纯渲染；状态为执行回执，不使用验收 PASS 文案。 */
import { wrap, type ChromeTheme } from "./chrome.ts";
import type { DelegationBatch } from "../core/delegation.ts";

export function delegationText(batch: DelegationBatch): string {
	return [
		`批次 ${batch.id} · ${batch.taskId} #${batch.attempt} · ${batch.status}`,
		...batch.receipts.map((r) => `${r.id} · ${r.status} · ${r.model} · ${r.files.join(", ") || "无文件"}\n${r.summary}`),
		batch.error ?? "",
		batch.status === "settled" ? `已结算，集成：${batch.accepted?.join(", ") || "无（全部丢弃）"}。仍需主执行者自测并 mission_submit。` : `主工作区尚未结算。调用 mission_integrate({batchId: "${batch.id}", accept: [工作项id]})；accept: [] 丢弃。produced 不代表验收通过。`,
	].filter(Boolean).join("\n");
}
export function renderDelegation(text: string, theme: ChromeTheme, width: number): string[] {
	return wrap(text, Math.max(1, width)).map((line) => theme.fg("muted", line));
}
export function delegationComponent(text: string, theme: ChromeTheme) {
	return { render: (width: number) => renderDelegation(text, theme, width), invalidate() {} };
}
