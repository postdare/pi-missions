import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { Runtime } from "../src/runtime.ts";
import { openBatch } from "../src/core/delegation.ts";
import { registerExecutionTools } from "../src/hooks/execution-tools.ts";
import type { WorkerFactory } from "../src/roles/worker.ts";

async function fixture(t: any) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mission-delegate-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	spawnSync("git", ["init", "-q"], { cwd });
	const pi = {
		exec: async (cmd: string, args: string[], opts: any) => { const r = spawnSync(cmd, args, { ...opts, encoding: "utf8" }); return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", killed: false }; },
		setActiveTools: () => {}, getActiveTools: () => ["read", "write", "bash"], setThinkingLevel: () => {}, getThinkingLevel: () => "off", setModel: async () => true,
		sendUserMessage: () => {}, sendMessage: () => {}, appendEntry: () => {},
	};
	const ctx = { cwd, hasUI: false, mode: "print", model: { provider: "fake", id: "worker" }, modelRegistry: { find: () => undefined }, ui: { notify: () => {}, setWidget: () => {} }, sessionManager: { getSessionFile: () => "test-session", getEntries: () => [] }, getContextUsage: () => ({ percent: 0 }) };
	const rt = new Runtime(pi, cwd);
	await rt.startNew(ctx, "生成 hello", "standard");
	await rt.define(ctx, { goal: "生成 hello", doneWhen: [{ id: "DW1", text: "hello.txt 包含 hello" }], constraints: [], nonGoals: [] });
	const r = await rt.writePlan(ctx, { goal: "生成 hello", acceptanceCriteria: [{ id: "AC1", text: "hello.txt 包含 hello", verify: "hello", covers: ["DW1"] }], milestones: [{ id: "M1", title: "实现", tasks: [{ id: "T1", title: "实现 hello", verify: ["hello"] }] }], verifyScript: '#!/bin/bash\ncase "$1" in\nhello) test -f hello.txt && grep -q hello hello.txt ;;\n*) exit 2 ;;\nesac\n' });
	assert.ok("ok" in r, JSON.stringify(r));
	fs.writeFileSync(path.join(cwd, "missions/models.json"), JSON.stringify({ verifier: { provider: "missing", model: "missing" } }));
	return { cwd, ctx, pi, rt };
}
const items = [
	{ id: "one", task: "生成 hello", writePaths: ["hello.txt"], acIds: ["AC1"] },
	{ id: "two", task: "补充说明", writePaths: ["notes.txt"], acIds: ["AC1"] },
];
function writer(onStart: () => Promise<void> = async () => {}): WorkerFactory {
	return async (o, tools) => ({
		subscribe: () => () => {}, abort: async () => {}, dispose: () => {},
		async prompt() {
			await onStart();
			await tools.find((x) => x.name === "write").execute("write", { path: o.item.writePaths[0], content: "hello" });
			await tools.find((x) => x.name === "mission_worker_result").execute("result", { status: "produced", summary: "候选已生成" });
		},
	});
}
test("两路真实文件工具重叠运行；主区集成后记账，原 CHECK 决定 PASS", async (t) => {
	const { rt, ctx, cwd } = await fixture(t);
	let running = 0; let release!: () => void;
	const barrier = new Promise<void>((r) => { release = r; });
	rt.delegation.factory = writer(async () => { if (++running === 2) release(); await barrier; });
	const b = await rt.delegation.delegate(ctx, "互不重叠的实现", items);
	assert.equal(running, 2); assert.equal(b.status, "ready");
	assert.equal(fs.existsSync(path.join(cwd, "hello.txt")), false);
	assert.equal(rt.active!.state.phase, "do");
	assert.ok((await rt.applyEvent({ type: "SUBMIT", at: Date.now() }, ctx)).error);
	fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(cwd, ".pi/pi-missions.json"), JSON.stringify({ publicApiGlobs: ["hello.txt"] }));
	await rt.delegation.integrate(ctx, b.id, ["one", "two"]);
	assert.deepEqual(rt.active!.state.metrics.touchedFiles.sort(), ["hello.txt", "notes.txt"]);
	assert.equal(rt.active!.state.metrics.touchedPublicApi, true);
	await rt.delegation.integrate(ctx, b.id, ["one", "two"]);
	await rt.applyEvent({ type: "SUBMIT", at: Date.now() }, ctx);
	await rt.runCheck(ctx);
	assert.equal(rt.active!.state.phase, "done");
});
test("同轮 delegate/write/submit 在执行时重新准入，而且是立刻拒不是排队等", async (t) => {
	const { rt, ctx, cwd } = await fixture(t);
	let release!: () => void;
	const barrier = new Promise<void>((r) => { release = r; });
	rt.delegation.factory = writer(() => barrier);
	const delegated = rt.delegation.delegate(ctx, "独立实现", [items[0]]);
	// 委派还卡在 barrier 上就要拿到拒绝。排进执行屏障的话这两条要等整批 worker
	// 收束(默认每路 15 分钟)才回来 —— 那不是屏障,那是挂死。
	await assert.rejects(rt.executeMutation("write", { path: "foreign.txt" }, async () => fs.writeFileSync(path.join(cwd, "foreign.txt"), "不该写")), /主工作区只读/);
	assert.match((await rt.applyEvent({ type: "SUBMIT", at: Date.now() }, ctx)).error!, /主工作区只读/);
	await assert.rejects(rt.delegation.delegate(ctx, "再来一批", [items[1]]), /主工作区只读/);
	release();
	const b = await delegated;
	assert.equal(fs.existsSync(path.join(cwd, "foreign.txt")), false);
	// 批次已结算(丢弃)之后恢复普通 DO
	await rt.delegation.integrate(ctx, b.id, []);
	await rt.executeMutation("write", { path: "foreign.txt" }, async () => fs.writeFileSync(path.join(cwd, "foreign.txt"), "现在可写"));
});
test("ready 批次跨 Runtime 恢复，费用不重记；running 批次不自动续跑", async (t) => {
	const { rt, ctx, pi } = await fixture(t);
	rt.delegation.factory = writer();
	const b = await rt.delegation.delegate(ctx, "独立实现", [items[0]]);
	rt.onSessionShutdown();
	const next = new Runtime(pi, ctx.cwd);
	assert.ok("ok" in await next.resume(ctx, rt.active!.state.missionId));
	assert.equal(openBatch(next.active!.state)?.id, b.id);
	await next.delegation.integrate(ctx, b.id, ["one"]);
	assert.equal(openBatch(next.active!.state), undefined);
});
test("一路失败保留另一路候选；取消不能将半成品封存为 produced", async (t) => {
	const { rt, ctx } = await fixture(t);
	const normal = writer();
	rt.delegation.factory = async (o, tools, loader) => { if (o.item.id === "two") throw new Error("模型初始化失败"); return normal(o, tools, loader); };
	const b = await rt.delegation.delegate(ctx, "独立实现", items);
	assert.deepEqual(b.receipts.map((r) => r.status), ["produced", "failed"]);
	await rt.delegation.integrate(ctx, b.id, []);
	const control = new AbortController();
	rt.delegation.factory = async () => ({ subscribe: () => () => {}, prompt: async () => { control.abort(); }, abort: async () => {}, dispose: () => {} });
	const stopped = await rt.delegation.delegate(ctx, "重新实现", [items[0]], control.signal);
	assert.equal(stopped.receipts[0].status, "cancelled");
});
test("写工具的接管只在活动 mission 内：无 mission 不排队，有 mission 按 toolCallId 认领记账", async (t) => {
	const { rt, ctx, pi, cwd } = await fixture(t);
	const registered = new Map<string, any>();
	const idle = new Runtime(pi, cwd);
	let target = idle;
	registerExecutionTools({ registerTool: (d: any) => registered.set(d.name, d) }, () => target);
	const write = registered.get("write")!;

	// 没有活动 mission：执行队列被占住时普通写也必须立刻完成 —— 这个扩展装在仓库里，
	// 路过的普通会话不该因为它丢掉 pi 原本的并行写。
	let release!: () => void;
	const held = idle.executionAccess.run(() => new Promise<void>((r) => { release = r; }));
	// 排到队里就再也回不来了,所以用超时把"退化成排队"报成失败而不是挂死整个套件。
	const deadline = new Promise((_, reject) => setTimeout(() => reject(new Error("无 mission 的写被排进了执行队列")), 2000).unref());
	await Promise.race([write.execute("call-1", { path: "free.txt", content: "无 mission" }, undefined, undefined, ctx), deadline]);
	assert.equal(fs.readFileSync(path.join(cwd, "free.txt"), "utf8"), "无 mission");
	release(); await held;

	// 有活动 mission：走屏障并在释放前记账，tool_result 钩子据 toolCallId 认领，不重复记。
	target = rt;
	await write.execute("call-2", { path: "owned.txt", content: "hello" }, undefined, undefined, ctx);
	assert.ok(rt.active!.state.metrics.touchedFiles.includes("owned.txt"));
	assert.equal(rt.consumeAccounted("call-2"), true);
	assert.equal(rt.consumeAccounted("call-2"), false, "认领一次即摘掉");
	assert.equal(rt.consumeAccounted("call-1"), false, "没接管的那条要落回 tool_result 钩子");
});
