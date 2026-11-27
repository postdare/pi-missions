import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Runtime } from "../src/runtime.ts";
import { registerCommands } from "../src/commands.ts";
import type { AutoTierAssessment } from "../src/core/tier.ts";

const small: AutoTierAssessment = {
	singleTask: true, singleCriterion: true, estimatedWritePaths: ["src/a.ts"], publicApi: "no",
	requiresMilestones: false, milestones: [], evidence: [{ source: "repo", reference: "src/a.ts", finding: "局部实现" }],
};
const complex: AutoTierAssessment = {
	singleTask: false, singleCriterion: false, estimatedWritePaths: null, publicApi: "unknown", requiresMilestones: true,
	milestones: [{ deliverable: "兼容层", verification: "契约测试" }, { deliverable: "迁移", verification: "回归测试" }],
	evidence: [{ source: "repo", reference: "src/a.ts", finding: "两套调用" }, { source: "goal", reference: "用户目标", finding: "明确分阶段交付" }],
};
function setup(
	runner: ConstructorParameters<typeof Runtime>[2],
	exec: () => Promise<{ code: number; stdout: string; stderr: string; killed: boolean }> = async () => ({ code: 1, stdout: "", stderr: "", killed: false }),
) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auto-runtime-"));
	fs.writeFileSync(path.join(cwd, "package.json"), "{}");
	let activeTools = ["read", "bash", "edit", "write", "grep", "find", "ls"];
	const calls: string[][] = [];
	const notifications: string[] = [];
	const pi = {
		exec,
		getActiveTools: () => [...activeTools],
		setActiveTools: (tools: string[]) => { activeTools = [...tools]; calls.push(tools); },
		getThinkingLevel: () => "medium", setThinkingLevel: () => {}, setModel: async () => true,
		appendEntry: () => {}, sendMessage: () => {}, sendUserMessage: () => {},
	};
	const ctx = {
		cwd, model: {}, modelRegistry: { find: () => undefined }, mode: "tui", hasUI: false,
		ui: { notify: (message: string) => { notifications.push(message); }, setWidget: () => {} },
		getContextUsage: () => ({ tokens: 0, contextWindow: 100_000, percent: 0 }),
		sessionManager: { getSessionFile: () => undefined, getEntries: () => [] },
	};
	return { cwd, pi, ctx, calls, notifications, rt: new Runtime(pi, cwd, runner) };
}

test("auto 评估完成前无 mission、宿主只读，重复启动与恢复被拒绝", async () => {
	let resolve!: (value: { assessment: AutoTierAssessment }) => void;
	const pending = new Promise<{ assessment: AutoTierAssessment }>((r) => { resolve = r; });
	const h = setup(async () => pending);
	const starting = h.rt.startAuto(h.ctx, "局部修改");
	await new Promise((r) => setImmediate(r));
	assert.equal(h.rt.active, null);
	assert.match(h.rt.gate("write", { path: "src/a.ts" })!, /只读/);
	assert.equal(h.rt.gate("read", { path: "src/a.ts" }), null);
	assert.ok(h.calls.some((tools) => tools.join() === "read,grep,find,ls"));
	assert.ok("error" in await h.rt.startNew(h.ctx, "另一个", "standard"));
	assert.ok("error" in await h.rt.startQuick(h.ctx, "另一个"));
	assert.ok("error" in await h.rt.resume(h.ctx, "missing"));
	resolve({ assessment: small });
	const result = await starting;
	assert.deepEqual("error" in result ? result : { tier: result.tier, phase: result.phase }, { tier: "quick", phase: "plan" });
	assert.equal(h.rt.active?.inMemory, true);
	assert.equal(h.rt.active?.quickCriterion, undefined, "auto 的预测不能代替 quick 判据冻结");
	assert.match(h.rt.gate("write", { path: "src/a.ts" })!, /plan/);
});

test("无依据或评估异常保守进入持久化 standard DEFINE", async () => {
	for (const runner of [async () => ({ assessment: null, failure: "未读取仓库" }), async () => { throw new Error("模型异常"); }]) {
		const h = setup(runner);
		const result = await h.rt.startAuto(h.ctx, "需要澄清");
		assert.equal("error" in result ? "error" : result.tier, "standard");
		assert.equal(h.rt.active?.state.phase, "define");
		assert.equal(h.rt.active?.inMemory, false);
		assert.ok(fs.existsSync(path.join(h.cwd, "missions", "state", h.rt.active!.state.missionId, "SNAPSHOT.json")));
	}
});

test("启动预检异常返回错误并解除入场闸门", async () => {
	const h = setup(async () => ({ assessment: small }), async () => { throw new Error("git 探测失败"); });
	const result = await h.rt.startAuto(h.ctx, "预检失败");
	assert.match("error" in result ? result.error : "", /git 探测失败/);
	assert.equal(h.rt.active, null);
	assert.equal(h.rt.gate("write", { path: "src/a" }), null);
});

test("完整里程碑依据进入 complex 并复用既有 DEFINE 生命周期", async () => {
	const h = setup(async () => ({ assessment: complex }));
	const result = await h.rt.startAuto(h.ctx, "分阶段迁移");
	assert.equal("error" in result ? "error" : result.tier, "complex");
	assert.equal(h.rt.active?.state.tier, "complex");
	assert.equal(h.rt.active?.state.phase, "define");
	assert.equal(h.rt.active?.inMemory, false);
});

test("主动取消及 session shutdown 后的迟到评估结果不得创建任务", async () => {
	for (const shutdown of [false, true]) {
		let release!: () => void;
		let signal: AbortSignal | undefined;
		const h = setup(async (options) => {
			signal = options.signal;
			await new Promise<void>((resolve) => { release = resolve; options.signal?.addEventListener("abort", resolve, { once: true }); });
			return { assessment: small };
		});
		const starting = h.rt.startAuto(h.ctx, "迟到结果");
		await new Promise((r) => setImmediate(r));
		if (shutdown) h.rt.onSessionShutdown();
		else assert.equal(await h.rt.cancelAuto(h.ctx), true);
		assert.equal(signal?.aborted, true);
		release();
		const result = await starting;
		assert.ok("error" in result);
		assert.equal(h.rt.active, null);
		assert.equal(h.rt.gate("write", { path: "src/a" }), null, "取消后不能留下幽灵闸门");
	}
});

test("真实 /mission abort 入口优先取消 auto，不会先附着 CURRENT 或放行迟到结果", async () => {
	let release!: () => void;
	const h = setup(async (options) => {
		await new Promise<void>((resolve) => {
			release = resolve;
			options.signal?.addEventListener("abort", resolve, { once: true });
		});
		return { assessment: small };
	});
	const starting = h.rt.startAuto(h.ctx, "从命令取消");
	await new Promise((resolve) => setImmediate(resolve));
	const handlers = new Map<string, (args: string, ctx: any) => Promise<void>>();
	(h.pi as any).registerCommand = (name: string, command: { handler: (args: string, ctx: any) => Promise<void> }) => handlers.set(name, command.handler);
	registerCommands(h.pi, () => h.rt);
	await handlers.get("mission")!("abort", h.ctx);
	release();
	assert.ok("error" in await starting);
	assert.equal(h.rt.active, null);
	assert.equal(fs.existsSync(path.join(h.cwd, "missions", "state", "CURRENT")), false);
	assert.ok(h.notifications.some((message) => message.includes("auto 评估已取消")));
});

test("评估完成后的启动预检竞态：取消先提交时不得创建 quick 或持久化 mission", async () => {
	for (const mode of ["cancel", "shutdown"] as const) {
		for (const assessment of [small, complex]) {
			let execStarted!: () => void;
			const entered = new Promise<void>((resolve) => { execStarted = resolve; });
			let releaseExec!: () => void;
			const blockedExec = () => new Promise<{ code: number; stdout: string; stderr: string; killed: boolean }>((resolve) => {
				execStarted();
				releaseExec = () => resolve({ code: 1, stdout: "", stderr: "", killed: false });
			});
			const h = setup(async () => ({ assessment }), blockedExec);
			const starting = h.rt.startAuto(h.ctx, "预检竞态");
			await entered;
			assert.equal(h.rt.active, null, "异步预检完成前不能创建 mission");
			if (mode === "cancel") assert.equal(await h.rt.cancelAuto(h.ctx), true);
			else h.rt.onSessionShutdown();
			releaseExec();
			const result = await starting;
			assert.ok("error" in result, `${mode} 后的启动必须失效`);
			assert.equal(h.rt.active, null);
			assert.equal(fs.existsSync(path.join(h.cwd, "missions", "state", "CURRENT")), false);
			const stateDir = path.join(h.cwd, "missions", "state");
			const snapshots = fs.existsSync(stateDir)
				? fs.readdirSync(stateDir, { recursive: true }).filter((name) => String(name).endsWith("SNAPSHOT.json"))
				: [];
			assert.deepEqual(snapshots, [], "不得先创建再回滚 snapshot");
		}
	}
});

/** 把 setWidget 收进来:widget 是组件工厂,渲染要靠这个假 tui/theme 触发一次 */
function widgetProbe() {
	const widgets = new Map<string, any>();
	const rendered = () => {
		const factory = widgets.get("missions");
		if (!factory) return null;
		const component = factory({ requestRender: () => {} }, { fg: (_c: string, s: string) => s, bold: (s: string) => s });
		const lines = component.render(120);
		component.dispose?.();
		return lines.join("\n");
	};
	return { setWidget: (key: string, content: any) => { widgets.set(key, content); }, widgets, rendered };
}

test("评估期间常驻卡就挂上去了，进度一路走到卡上，结束后收干净", async () => {
	let emit!: (p: { reads: number; activity: string }) => void;
	let release!: () => void;
	const h = setup(async (options) => {
		emit = (p) => options.onProgress?.(p);
		await new Promise<void>((resolve) => { release = resolve; });
		return { assessment: small };
	});
	const probe = widgetProbe();
	h.ctx.ui.setWidget = probe.setWidget;
	const starting = h.rt.startAuto(h.ctx, "看得见进展");
	await new Promise((r) => setImmediate(r));
	// 关键回归:auto 期间没有 active mission,但卡不能是空的 —— 那正是"命令没反应"的现场
	assert.equal(h.rt.active, null);
	assert.match(probe.rendered() ?? "", /auto 选档/, "评估一开始就该有东西在动");
	assert.equal(probe.widgets.get("missions-board"), undefined, "评估期间没有子 agent 看板");
	emit({ reads: 4, activity: "读 src/a.ts" });
	const mid = probe.rendered() ?? "";
	assert.match(mid, /读 src\/a\.ts/);
	assert.match(mid, /4 次读取/);
	release();
	await starting;
	// 建成 mission 之后这张卡让位给正常状态卡,不能两张并存
	assert.equal(h.rt.liveAuto, null);
	assert.doesNotMatch(probe.rendered() ?? "", /auto 选档/);
});

test("auto 卡可从空输入框按 ↓ 聚焦并按 ↵ 打开实时详情", async () => {
	let release!: () => void;
	const h = setup(async () => {
		await new Promise<void>((resolve) => { release = resolve; });
		return { assessment: small };
	});
	const probe = widgetProbe();
	let listener: ((data: string) => { consume?: boolean } | void) | undefined;
	let opened = 0;
	h.ctx.hasUI = true;
	h.ctx.ui = {
		...h.ctx.ui,
		setWidget: probe.setWidget,
		getEditorText: () => "",
		onTerminalInput: (fn: typeof listener) => { listener = fn; return () => { listener = undefined; }; },
		custom: async () => { opened++; },
	};
	const starting = h.rt.startAuto(h.ctx, "检查 auto 交互");
	await new Promise((resolve) => setImmediate(resolve));
	assert.ok(listener, "auto 评估卡必须进入 widget 焦点链");
	assert.equal(listener!("\x1b[B")?.consume, true);
	assert.match(probe.rendered() ?? "", /▸/, "聚焦后常驻卡应显示选中态");
	assert.equal(listener!("\r")?.consume, true);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(opened, 1, "回车应打开 auto 实时详情");
	release();
	await starting;
});

test("评估失败后卡要收掉，保守建成的 standard 接管常驻卡", async () => {
	const h = setup(async () => ({ assessment: null, failure: "模型不可用" }));
	const probe = widgetProbe();
	h.ctx.ui.setWidget = probe.setWidget;
	const result = await h.rt.startAuto(h.ctx, "评估会失败");
	assert.equal("error" in result ? "error" : result.tier, "standard");
	assert.equal(h.rt.liveAuto, null);
	const card = probe.rendered() ?? "";
	assert.doesNotMatch(card, /auto 选档/, "mission 都建好了不能还挂着评估卡");
	assert.match(card, /定义/, "该由正常状态卡接管");
	assert.doesNotMatch(h.rt.gate("write", { path: "src/a.ts" }) ?? "", /只读评估/, "入场闸门不能留残留");
});

test("没建成 mission 时必须把宿主工具集还回去 —— 内存里挂着已完成的旧 mission 也一样", async () => {
	// 恢复条件若写成 !this.active,这一支就永远不还工具:ensureAttached 之后
	// 内存里挂着一个已 done 的 mission 是真机常态,宿主会卡死在只读四件套。
	for (const withStale of [false, true]) {
		// 预检只在 auto 那一轮炸 —— 先让上一个 mission 正常建起来
		let breakGit = false;
		const h = setup(
			async () => ({ assessment: small }),
			async () => {
				if (breakGit) throw new Error("git 探测失败");
				return { code: 1, stdout: "", stderr: "", killed: false };
			},
		);
		const probe = widgetProbe();
		h.ctx.ui.setWidget = probe.setWidget;
		if (withStale) {
			const done = await h.rt.startNew(h.ctx, "上一个任务", "standard");
			assert.ok(!("error" in done));
			h.rt.active!.state.phase = "done" as never;
		}
		breakGit = true;
		const before = h.pi.getActiveTools();
		assert.ok("error" in await h.rt.startAuto(h.ctx, "预检失败"), `stale=${withStale}`);
		assert.deepEqual(h.pi.getActiveTools(), before, `stale=${withStale}:宿主不能停在 read/grep/find/ls`);
		assert.equal(h.rt.liveAuto, null);
		assert.doesNotMatch(probe.rendered() ?? "", /auto 选档/);
	}
});
