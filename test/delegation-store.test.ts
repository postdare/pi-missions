import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { DelegationStore, confinedPath } from "../src/store/delegation.ts";
import type { DelegationBatch } from "../src/core/delegation.ts";

function fixture(t: any) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mission-worker-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	execFileSync("git", ["init", "-q"], { cwd });
	fs.writeFileSync(path.join(cwd, "a.txt"), "已有未提交内容");
	const store = new DelegationStore(cwd, path.join(cwd, "missions/state/m/delegations"), "missions");
	const b: DelegationBatch = { id: "b1", taskId: "T1", attempt: 1, generation: 1, ownerToken: "owner", baselineDigest: "", reason: "测试", status: "running", receipts: [], startedAt: 1, items: [{ id: "w1", task: "实现", writePaths: ["a.txt", "b.txt"], acIds: ["AC1"] }] };
	b.baselineDigest = store.prepare(b.id, b.items);
	return { cwd, store, b };
}
function seal(store: DelegationStore, b: DelegationBatch) {
	const artifact = store.seal(b, b.items[0]);
	b.status = "ready";
	b.receipts = [{ id: "w1", status: "produced", summary: "实现", model: "fake", ...artifact, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } }];
}
test("副本包含 untracked 内容；候选不会写主区，发布中断可幂等恢复", (t) => {
	const { cwd, store, b } = fixture(t);
	const work = store.workspace(b.id, "w1");
	assert.equal(fs.readFileSync(path.join(work, "a.txt"), "utf8"), "已有未提交内容");
	fs.writeFileSync(path.join(work, "a.txt"), "worker 修改");
	fs.writeFileSync(path.join(work, "b.txt"), "新增文件");
	seal(store, b);
	assert.equal(fs.readFileSync(path.join(cwd, "a.txt"), "utf8"), "已有未提交内容");
	store.stage(b, ["w1"]); b.status = "integrating"; b.accepted = ["w1"];
	assert.throws(() => store.publish(b, () => { throw new Error("断电"); }), /断电/);
	assert.deepEqual(store.publish(b), ["a.txt", "b.txt"]);
	assert.deepEqual(store.publish(b), ["a.txt", "b.txt"]);
	assert.equal(fs.readFileSync(path.join(cwd, "b.txt"), "utf8"), "新增文件");
	assert.equal(execFileSync("git", ["ls-files"], { cwd }).toString(), "", "不改 index");
});
test("发布目标漂移、候选篡改、恢复目标未知均拒绝；无关文件变动不作废候选", (t) => {
	const { cwd, store, b } = fixture(t);
	fs.writeFileSync(path.join(store.workspace(b.id, "w1"), "a.txt"), "实现"); seal(store, b);
	fs.writeFileSync(path.join(cwd, "a.txt"), "用户修改");
	assert.throws(() => store.stage(b, ["w1"]), /发布目标已变化/);
	fs.writeFileSync(path.join(cwd, "a.txt"), "已有未提交内容");
	// 没被这批产物覆盖的文件动了不算发布风险 —— 那是接缝,归主执行者集成后自测。
	// 拿全仓相等当闸,一次外部保存就能作废整批候选,而 worker 额度已经花掉了。
	fs.writeFileSync(path.join(cwd, "unrelated.txt"), "别处的改动");
	store.stage(b, ["w1"]); b.accepted = ["w1"]; b.status = "integrating";
	fs.writeFileSync(path.join(cwd, "a.txt"), "未知修改");
	assert.throws(() => store.publish(b), /未知修改/);
	fs.writeFileSync(path.join(store.root, b.id, "w1.json"), "[]");
	assert.throws(() => store.publish(b), /hash 不一致/);
});
test("相对逃逸和符号链接不能写入主目录", (t) => {
	const { cwd, store, b } = fixture(t);
	const work = store.workspace(b.id, "w1");
	assert.throws(() => confinedPath(work, "../a.txt"));
	fs.symlinkSync(cwd, path.join(work, "escape"));
	assert.throws(() => confinedPath(work, "escape/a.txt"), /链接/);
});
test("受保护路径进 omitted 而不是静默消失；动态路由与嵌套 dist 照常进副本", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mission-worker-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	execFileSync("git", ["init", "-q"], { cwd });
	const seed: [string, string][] = [
		["app/[slug]/page.tsx", "路由"], ["src/dist/keep.ts", "真源码"],
		["dist/out.js", "构建产物"], [".env.local", "SECRET=1"], ["missions/state/m/SNAPSHOT.json", "{}"],
	];
	for (const [p, body] of seed) {
		fs.mkdirSync(path.join(cwd, path.dirname(p)), { recursive: true });
		fs.writeFileSync(path.join(cwd, p), body);
	}
	const store = new DelegationStore(cwd, path.join(cwd, "missions/state/m/delegations"), "missions");
	const b: DelegationBatch = { id: "b1", taskId: "T1", attempt: 1, generation: 1, ownerToken: "owner", baselineDigest: "", reason: "测试", status: "running", receipts: [], startedAt: 1, items: [{ id: "w1", task: "改路由", writePaths: ["app/[slug]/page.tsx"], acIds: ["AC1"] }] };
	b.baselineDigest = store.prepare(b.id, b.items);
	const work = store.workspace(b.id, "w1");
	assert.equal(fs.readFileSync(path.join(work, "app/[slug]/page.tsx"), "utf8"), "路由", "动态路由文件是源码,不是别名");
	assert.equal(fs.readFileSync(path.join(work, "src/dist/keep.ts"), "utf8"), "真源码", "dist 只在顶层是产物");
	assert.equal(fs.existsSync(path.join(work, "dist/out.js")), false);
	const omitted = store.omitted(b);
	assert.ok(omitted.includes("dist/out.js") && omitted.includes(".env.local"), `被策略排除的文件要报给 worker:${omitted.join(",")}`);
	assert.ok(!omitted.some((p) => p.startsWith("missions/")), "运行件是宿主自己的东西,不算漏给 worker");
});
