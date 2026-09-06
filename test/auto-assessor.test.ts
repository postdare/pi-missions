import { test } from "node:test";
import assert from "node:assert/strict";
import { AUTO_ASSESSOR_TOOLS, autoAssessorSystemPrompt, runAutoAssessment, type CreateAutoAssessorSession } from "../src/roles/auto-assessor.ts";

const assessment = {
	singleTask: true, singleCriterion: true, estimatedWritePaths: ["src/a.ts"], publicApi: "no" as const,
	requiresMilestones: false, milestones: [],
	evidence: [{ source: "repo" as const, reference: "src/a.ts", finding: "局部实现" }],
};
function fake(opts: { read?: boolean; submit?: boolean; fail?: string; waitAbort?: boolean } = {}): { create: CreateAutoAssessorSession; stats: Record<string, number> } {
	const stats = { abort: 0, dispose: 0, unsubscribe: 0, prompt: 0 };
	const create: CreateAutoAssessorSession = async ({ onSubmit }) => {
		let listener: ((event: any) => void) | null = null;
		let release: (() => void) | null = null;
		return {
			subscribe(fn) { listener = fn; return () => { stats.unsubscribe++; }; },
			async prompt() {
				stats.prompt++;
				if (opts.fail) throw new Error(opts.fail);
				if (opts.read) listener?.({ type: "tool_execution_end", toolName: "read", isError: false });
				if (opts.submit) onSubmit(assessment);
				if (opts.waitAbort) await new Promise<void>((resolve) => { release = resolve; });
			},
			async abort() { stats.abort++; release?.(); },
			dispose() { stats.dispose++; },
		};
	};
	return { create, stats };
}
const options = (patch: Record<string, unknown> = {}) => ({ cwd: process.cwd(), goal: "改局部实现", model: {}, thinkingLevel: "low", timeoutMs: 50, ...patch });

test("auto assessor 工具集机械只读且提示词不授予选档权", () => {
	assert.deepEqual(AUTO_ASSESSOR_TOOLS, ["read", "grep", "find", "ls", "mission_auto_assessment"]);
	for (const forbidden of ["bash", "powershell", "edit", "write"]) assert.ok(!AUTO_ASSESSOR_TOOLS.includes(forbidden as never));
	assert.match(autoAssessorSystemPrompt(), /没有选档权/);
});

test("只有成功读取仓库且提交结构化依据才返回评估", async () => {
	const ok = fake({ read: true, submit: true });
	assert.deepEqual(await runAutoAssessment(options(), ok.create), { assessment });
	assert.deepEqual(ok.stats, { abort: 0, dispose: 1, unsubscribe: 1, prompt: 1 });
	for (const spec of [{ submit: true }, { read: true }]) {
		const f = fake(spec);
		const result = await runAutoAssessment(options(), f.create);
		assert.equal(result.assessment, null);
		assert.ok(result.failure);
		assert.equal(f.stats.dispose, 1);
		assert.equal(f.stats.unsubscribe, 1);
	}
});

test("异常、外部取消和超时都清理会话", async () => {
	const failed = fake({ fail: "模型失败" });
	assert.match((await runAutoAssessment(options(), failed.create)).failure!, /模型失败/);
	assert.equal(failed.stats.dispose, 1);
	const controller = new AbortController();
	controller.abort();
	const before = fake();
	assert.match((await runAutoAssessment(options({ signal: controller.signal }), before.create)).failure!, /取消/);
	assert.equal(before.stats.prompt, 0);
	const slow = fake({ waitAbort: true });
	assert.match((await runAutoAssessment(options({ timeoutMs: 5 }), slow.create)).failure!, /超过/);
	assert.equal(slow.stats.abort, 1);
	assert.equal(slow.stats.dispose, 1);
});

test("prompt 与 abort 都不合作时 deadline 仍硬返回", async () => {
	let disposed = 0;
	const create: CreateAutoAssessorSession = async () => ({
		subscribe: () => () => {},
		prompt: () => new Promise<void>(() => {}),
		abort: () => new Promise<void>(() => {}),
		dispose: () => { disposed++; },
	});
	const started = Date.now();
	assert.match((await runAutoAssessment(options({ timeoutMs: 5 }), create)).failure!, /超过/);
	assert.ok(Date.now() - started < 200, "不能等待不合作的 prompt/abort");
	assert.equal(disposed, 1);
});

test("createSession 不合作时先硬返回，迟到创建的会话随后被回收", async () => {
	let release!: (session: any) => void;
	let aborted = 0;
	let disposed = 0;
	const create: CreateAutoAssessorSession = () => new Promise((resolve) => { release = resolve; });
	assert.match((await runAutoAssessment(options({ timeoutMs: 5 }), create)).failure!, /超过/);
	release({
		subscribe: () => () => {}, prompt: async () => {},
		abort: async () => { aborted++; }, dispose: () => { disposed++; },
	});
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(aborted, 1);
	assert.equal(disposed, 1);
});
