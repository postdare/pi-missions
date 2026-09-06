import { test } from "node:test";
import assert from "node:assert/strict";
import { autoAdmissionGate, IDLE_AUTO_ADMISSION, transitionAutoAdmission } from "../admission.ts";

test("auto 入场按请求身份串行，取消后拒绝迟到结果", () => {
	const started = transitionAutoAdmission(IDLE_AUTO_ADMISSION, { type: "AUTO_ADMISSION_STARTED", requestId: "r1" });
	assert.equal(started.error, undefined);
	assert.equal(transitionAutoAdmission(started.state, { type: "AUTO_ADMISSION_STARTED", requestId: "r2" }).error, "已有 auto 评估正在进行");
	assert.match(transitionAutoAdmission(started.state, { type: "AUTO_ADMISSION_FINISHED", requestId: "old" }).error!, /过期/);
	const cancelled = transitionAutoAdmission(started.state, { type: "AUTO_ADMISSION_CANCELLED", requestId: "r1" });
	assert.equal(cancelled.state.status, "idle");
	assert.match(transitionAutoAdmission(cancelled.state, { type: "AUTO_ADMISSION_FINISHED", requestId: "r1" }).error!, /过期/);
});

test("auto 评估期宿主只读", () => {
	const state = { status: "evaluating", requestId: "r" } as const;
	for (const tool of ["read", "grep", "find", "ls"]) assert.equal(autoAdmissionGate(state, tool), null);
	for (const tool of ["bash", "powershell", "edit", "write", "mission_submit", "third_party"]) assert.match(autoAdmissionGate(state, tool)!, /只读/);
	assert.equal(autoAdmissionGate(IDLE_AUTO_ADMISSION, "write"), null);
});
