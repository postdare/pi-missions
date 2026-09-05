import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createAgentSession, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { runWorker, workerTools, WORKER_TOOLS, type WorkerOptions } from "../src/roles/worker.ts";

function options(t: any): WorkerOptions {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "worker-tools-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	return { cwd, missionsDir: "missions", item: { id: "w1", task: "实现", writePaths: ["src/a.ts"], acIds: ["AC1"] }, brief: "实现", model: { provider: "fake", id: "model" }, thinking: "off", timeoutMs: 1000 };
}
test("worker 使用真实 edit/write 逻辑且不能越权；结果后撤销写权限", async (t) => {
	const o = options(t);
	let submitted = false;
	const tools = workerTools(o, () => { if (submitted) throw new Error("撤销"); }, () => { submitted = true; });
	assert.deepEqual(tools.map((x) => x.name).sort(), [...WORKER_TOOLS].sort());
	const call = (name: string, args: any) => tools.find((x) => x.name === name).execute("id", args, undefined, undefined, {});
	await call("write", { path: "src/a.ts", content: "const a = 1;" });
	await call("edit", { path: "src/a.ts", edits: [{ oldText: "1", newText: "2" }] });
	assert.equal(fs.readFileSync(path.join(o.cwd, "src/a.ts"), "utf8"), "const a = 2;");
	for (const p of ["../outside.txt", "/tmp/outside.txt", "missions/state/x", "src/other.ts"]) await assert.rejects(call("write", { path: p, content: "越界" }));
	fs.symlinkSync(os.tmpdir(), path.join(o.cwd, "escape"));
	await assert.rejects(call("read", { path: "escape/file" }));
	await call("mission_worker_result", { status: "produced", summary: "已实现" });
	await assert.rejects(call("write", { path: "src/a.ts", content: "晚到写入" }), /撤销/);
});
test("worker 正常交回结构化结果；资源为空、统计 usage 并释放会话", async (t) => {
	const o = options(t); let disposed = 0;
	const r = await runWorker(o, async (_o, tools, loader) => {
		assert.equal(loader.getExtensions().extensions.length, 0);
		assert.equal(loader.getAgentsFiles().agentsFiles.length, 0);
		let listener: any;
		return {
			subscribe(fn) { listener = fn; return () => {}; },
			async prompt() {
				listener({ type: "message_end", message: { role: "assistant", usage: { input: 4, output: 2 } } });
				await tools.find((x) => x.name === "mission_worker_result").execute("result", { status: "produced", summary: "候选" });
			}, abort: async () => {}, dispose: () => { disposed++; },
		};
	});
	assert.equal(r.status, "produced"); assert.equal(r.usage.input, 4); assert.equal(disposed, 1);
});
test("创建期间取消也立即结束，晚到会话只销毁", async (t) => {
	const o = options(t); const controller = new AbortController(); o.signal = controller.signal;
	let resolve!: (s: any) => void; let dispose = 0; let prompted = 0;
	const run = runWorker(o, () => new Promise((r) => { resolve = r; }));
	controller.abort();
	assert.equal((await run).status, "cancelled");
	resolve({ abort: async () => {}, dispose: () => { dispose++; }, prompt: async () => { prompted++; } });
	await new Promise((r) => setImmediate(r));
	assert.equal(dispose, 1); assert.equal(prompted, 0);
});
test("真实 SDK registry 使用受控覆盖而非原生写工具", async (t) => {
	const o = options(t);
	const r = await runWorker(o, async (_o, tools, resourceLoader) => {
		const { session } = await createAgentSession({ cwd: o.cwd, model: o.model, tools: [...WORKER_TOOLS], customTools: tools, resourceLoader, sessionManager: SessionManager.inMemory(o.cwd), settingsManager: SettingsManager.inMemory() });
		const registry = session.agent.state.tools;
		assert.deepEqual(registry.map((x) => x.name).sort(), [...WORKER_TOOLS].sort());
		return {
			subscribe: (fn) => session.subscribe(fn), abort: () => session.abort(), dispose: () => session.dispose(),
			async prompt() {
				const tool = registry.find((x) => x.name === "write")!;
				await assert.rejects(tool.execute("bad", { path: "unauthorized.txt", content: "不准写" }), /未授权/);
				await tool.execute("ok", { path: "src/a.ts", content: "受控写入" });
				await registry.find((x) => x.name === "mission_worker_result")!.execute("result", { status: "produced", summary: "确认 SDK 覆盖生效" });
			},
		};
	});
	assert.equal(r.status, "produced", r.summary);
});

test("缺结构化结果不伪装成功", async (t) => {
	const o = options(t);
	const r = await runWorker(o, async () => ({ subscribe: () => () => {}, prompt: async () => {}, abort: async () => {}, dispose: () => {} }));
	assert.equal(r.status, "failed");
});
