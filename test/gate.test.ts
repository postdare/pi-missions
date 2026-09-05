/**
 * 闸门的相位能力矩阵。
 *
 * setActiveTools 是同一条规则的粗粒度实现,但它只决定模型看不看得见;
 * 这里是「看见了也不许调」那一层,而且必须只依赖 STATE(并行工具执行时序不保证)。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { gateCheck, type GateInput } from "../src/hooks/gate.ts";
import type { Phase, Tier } from "../src/core/types.ts";

function gate(phase: Phase, toolName: string, over: Partial<GateInput> = {}, tier: Tier = "standard"): string | null {
	return gateCheck({ phase, tier, pendingHandoff: null, toolName, input: {}, missionsDirName: "missions", spikeReportPath: null, ...over });
}

test("相位矩阵:DO 给写工具与委派,PLAN/CHECK/ACT 不给", () => {
	for (const t of ["write", "edit", "bash", "read", "mission_submit", "mission_delegate", "mission_integrate"]) {
		assert.equal(gate("do", t), null, t);
	}
	for (const t of ["write", "bash", "mission_submit", "mission_delegate"]) {
		assert.match(gate("plan", t)!, /当前相位\(plan\)不允许/, t);
		assert.match(gate("check", t)!, /当前相位\(check\)不允许/, t);
		assert.match(gate("act", t)!, /当前相位\(act\)不允许/, t);
	}
	assert.equal(gate("plan", "mission_write_plan"), null);
	assert.equal(gate("act", "mission_escalate"), null);
});

test("quick 的 DO 不给委派工具 —— 它的额度和判定装置都撑不起来", () => {
	assert.match(gate("do", "mission_delegate", {}, "quick")!, /不允许/);
	assert.match(gate("do", "mission_integrate", {}, "quick")!, /不允许/);
	assert.equal(gate("do", "write", {}, "quick"), null);
	assert.match(gate("plan", "mission_scout", {}, "quick")!, /不允许/, "quick 的 scout 额度是 0");
	assert.equal(gate("plan", "mission_criterion", {}, "quick"), null);
});

test("矩阵外的工具(第三方扩展 / MCP)在活跃 mission 里一律拦住", () => {
	// 白名单不是提示:能力矩阵之外的执行能力没有经过 I2 的任何一道锁。
	for (const phase of ["define", "plan", "do", "check", "act"] as Phase[]) {
		assert.match(gate(phase, "subagent")!, /不允许/, phase);
		assert.match(gate(phase, "mcp__shell__run")!, /不允许/, phase);
	}
});

test("mission 结束后不再扣住会话 —— done/halted 放行矩阵外的工具", () => {
	assert.equal(gate("done", "subagent"), null);
	assert.equal(gate("halted", "mcp__shell__run"), null);
	assert.equal(gate("done", "write"), null);
});

test("未结委派期间主工作区只读,唯一写出口是 mission_integrate", () => {
	const pending = { delegationPending: true };
	assert.match(gate("do", "write", pending)!, /主工作区只读/);
	assert.match(gate("do", "bash", pending)!, /主工作区只读/);
	assert.match(gate("do", "mission_submit", pending)!, /主工作区只读/);
	assert.match(gate("do", "mission_delegate", pending)!, /主工作区只读/, "不能在未结批次上再叠一批");
	assert.equal(gate("do", "mission_integrate", pending), null);
	assert.equal(gate("do", "read", pending), null);
});

test("换脑挂起压过其余判定,但仍在矩阵之内说话", () => {
	const handoff = { pendingHandoff: "上下文超载" };
	assert.match(gate("do", "write", handoff)!, /换脑挂起中/);
	assert.equal(gate("do", "read", handoff), null);
	// 矩阵先说话:CHECK 相位本来就没有 write,理由要指向相位而不是换脑
	assert.match(gate("check", "write", handoff)!, /当前相位\(check\)不允许/);
});
