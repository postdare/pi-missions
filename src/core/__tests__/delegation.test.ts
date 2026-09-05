import { test } from "node:test";
import assert from "node:assert/strict";
import { initialState, transition } from "../machine.ts";
import { validateDelegation, publicationState, delegationPathError, type DelegationBatch } from "../delegation.ts";

function fixture() {
	const s = initialState({ missionId: "m", tier: "standard", taskOrder: ["T1"] });
	s.phase = "do";
	s.currentTask = "T1";
	s.tasks.T1.attempts = 1;
	const b: DelegationBatch = { id: "b1", taskId: "T1", attempt: 1, generation: 1, ownerToken: "owner", baselineDigest: "hash", reason: "独立实现", status: "running", receipts: [], startedAt: 1, items: [{ id: "one", task: "完成模块", writePaths: ["src/a.ts"], acIds: ["AC1"] }] };
	return { s, b };
}
test("委派准入：相位、spike、路径与额度", () => {
	const { s, b } = fixture();
	const check = () => validateDelegation(s, b, ["AC1"], "missions");
	assert.equal(check(), null);
	for (const p of ["../x", "/x", "missions/state/x", ".git/config", ".env", "src/*.ts"]) {
		b.items[0].writePaths = [p]; assert.ok(check());
	}
	b.items[0].writePaths = ["src/a.ts"];
	b.items.push({ ...b.items[0], id: "two", writePaths: ["src/A.ts"] }); assert.ok(check()); b.items.pop();
	s.phase = "plan"; assert.ok(check()); s.phase = "do";
	s.tasks.T1.kind = "spike"; assert.ok(check()); s.tasks.T1.kind = "impl";
	s.delegations = Array.from({ length: 6 }, (_, i) => ({ ...b, id: `old${i}`, status: "settled" })); assert.ok(check());
});
test("未结批次拦截提交/换脑，回执幂等记账，丢弃不产生 PASS", () => {
	const { s, b } = fixture();
	let r = transition(s, { type: "DELEGATION_STARTED", batch: b, allowedAcIds: ["AC1"], missionsDir: "missions", at: 2 });
	assert.equal(r.error, undefined);
	assert.ok(transition(r.state, { type: "SUBMIT", at: 3 }).error);
	assert.ok(transition(r.state, { type: "HANDOFF_REQUEST", at: 3, reason: "换脑" }).error);
	const receipt = { id: "one", status: "produced" as const, summary: "已生成", files: ["src/a.ts"], model: "test", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0 } };
	const event = { type: "DELEGATION_COLLECTED" as const, batchId: b.id, ownerToken: b.ownerToken, receipts: [receipt], at: 3 };
	r = transition(r.state, event); assert.equal(r.state.tokens.worker?.input, 10);
	assert.ok(transition(r.state, event).error);
	r = transition(r.state, { type: "DELEGATION_SETTLED", batchId: b.id, accept: [], files: [], at: 4 });
	assert.equal(r.state.phase, "do"); assert.equal(r.state.tasks.T1.attempts, 1);
	assert.equal(transition(r.state, { type: "SUBMIT", at: 5 }).state.phase, "check");
});
test("恢复不猜未知内容", () => {
	assert.equal(publicationState("old", "old", "new"), "pending");
	assert.equal(publicationState("new", "old", "new"), "applied");
	assert.equal(publicationState("foreign", "old", "new"), "conflict");
});
test("路径策略：动态路由与嵌套 dist 是源码，顶层产物目录与凭据不是", () => {
	// 拦得太宽和拦不住一样危险：把 app/[slug]/ 或 src/dist/ 判成非法，
	// worker 拿到的就是一份凭空少了文件的副本（而且它不知道少了什么）。
	for (const p of ["app/[slug]/page.tsx", "app/[...all]/route.ts", "src/dist/keep.ts", "packages/build/tool.ts", "test/foo{1}.ts", "src/main.ts"]) {
		assert.equal(delegationPathError(p, "missions"), null, p);
	}
	for (const p of ["dist/out.js", "build/out.js", "a/node_modules/x.js", "a/.git/config", ".pi/x.json", "src/*.ts", "src/a?.ts", "src/a:b.ts", "../x", "/x", "missions/state/x", ".env.local", "auth.json"]) {
		assert.ok(delegationPathError(p, "missions"), p);
	}
});
