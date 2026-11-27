/**
 * pi-missions · 主题色名合法性
 *
 * pi 的 theme.fg 遇到未知颜色名会 **抛异常**,而渲染发生在 TUI 主循环里 ——
 * 一个编出来的颜色名(比如 "fg")会把整个 pi 进程带崩,而不是掉个色。
 * 这类错误在宽松的 mock 主题下完全测不出来,所以这里用严格主题跑一遍所有渲染。
 *
 * 颜色名单来自 pi 的 docs/themes.md。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { initialState } from "../src/core/machine.ts";
import type { MissionPlan } from "../src/store/mission.ts";
import { acLines, overviewLines, renderAutoCard, renderWidgetCard, taskBlocks, taskLines } from "../src/ui/dashboard.ts";
import { renderAutoDetail } from "../src/ui/auto-detail.ts";
import { modelRows, modelsFooter, pickerRows, type ModelsPageData } from "../src/ui/models-page.ts";
import { renderTaskDetail } from "../src/ui/task-detail.ts";
import { renderStatus } from "../src/ui/status-view.ts";
import { renderPlanReview, SECTION_IDS, type ReviewSection } from "../src/ui/plan-review.ts";
import { renderAskReview } from "../src/ui/ask-review.ts";
import { renderHumanReview } from "../src/ui/human-review.ts";
import { renderScoutCall, renderScoutResult } from "../src/ui/scout-view.ts";
import { renderBoard } from "../src/ui/board.ts";
import { renderBoardDetail } from "../src/ui/board-detail.ts";
import { renderBoardOverlay } from "../src/ui/board-overlay.ts";
import type { ScoutFinding } from "../src/core/scout.ts";

/** docs/themes.md 的前景色名(仅列本项目可能用到的部分) */
const FG = new Set([
	"accent",
	"border",
	"borderAccent",
	"borderMuted",
	"success",
	"error",
	"warning",
	"muted",
	"dim",
	"text",
	"thinkingText",
]);
const BG = new Set(["selectedBg", "userMessageBg", "customMessageBg", "toolPendingBg", "toolSuccessBg", "toolErrorBg"]);

/** 与 pi 同样的行为:未知颜色名直接抛 */
const strictTheme = {
	fg: (color: string, s: string) => {
		if (!FG.has(color)) throw new Error(`Unknown theme color: ${color}`);
		return s;
	},
	bg: (color: string, s: string) => {
		if (!BG.has(color)) throw new Error(`Unknown theme color: ${color}`);
		return s;
	},
	bold: (s: string) => s,
};

const plan: MissionPlan = {
	missionId: "m1",
	tier: "standard",
	goal: "g",
	acceptanceCriteria: [{ id: "AC1", text: "t", verify: "b1", covers: ["DW1"] }],
	milestones: [
		{
			id: "M1",
			title: "m",
			tasks: [
				{ id: "T1", title: "impl", verify: ["b1"] },
				{ id: "T2", title: "探针", kind: "spike", question: "q?", verify: [] },
			],
		},
	],
	verifyScript: "",
	createdAt: Date.now(),
};

function modelsData(): ModelsPageData {
	return {
		config: {
			planner: { provider: "anthropic", model: "opus", thinking: "high" },
			verifier: { provider: "openai", model: "不存在的模型" },
		},
		models: [{ provider: "anthropic", id: "opus" }],
		sessionLabel: "anthropic/opus",
		cost: { planner: 0.5 },
		tokens: {},
		activeRole: "planner",
		dirName: "missions",
	};
}

test("模型页的三种状态都不会用到不存在的颜色名", () => {
	const d = modelsData();
	const width = (s: string) => s.length;
	assert.doesNotThrow(() => modelRows(d, 0, strictTheme, width));
	assert.doesNotThrow(() => modelsFooter(d, strictTheme));
	assert.doesNotThrow(() => pickerRows(d.models, 0, d.config.planner, strictTheme));
	assert.doesNotThrow(() => pickerRows([], 0, undefined, strictTheme));
});

test("auto 评估卡的颜色名合法 —— 它是没有 mission 时唯一会渲染的常驻卡", () => {
	for (const progress of [{ reads: 0, activity: "" }, { reads: 3, activity: "读 src/a.ts" }]) {
		const live = { goal: "检查主题", startedAt: 0, timeoutMs: 180_000, progress };
		assert.doesNotThrow(() => renderAutoCard(strictTheme, live, 12_000, 100));
		assert.doesNotThrow(() => renderAutoDetail(strictTheme, live, 12_000, 80));
	}
});

test("状态面板与 widget 的颜色名都合法(含 spike / define 相位)", () => {
	for (const phase of ["define", "plan", "do", "check", "act", "done", "halted"] as const) {
		const s = initialState({ missionId: "m1", tier: "standard", taskOrder: ["T1", "T2"] });
		s.phase = phase;
		s.currentTask = phase === "done" ? null : "T2";
		s.tasks.T2 = { ...s.tasks.T2, kind: "spike", status: "running", attempts: 1 };
		assert.doesNotThrow(() => renderWidgetCard(strictTheme, plan, s, Date.now(), 100), `widget @${phase}`);
		// 选中态走 bg("selectedBg") —— 背景色名写错和前景一样是整个 pi 进程崩掉
		assert.doesNotThrow(
			() => renderWidgetCard(strictTheme, plan, s, Date.now(), 100, null, null, true),
			`widget(选中) @${phase}`,
		);
		assert.doesNotThrow(
			() => renderWidgetCard({ ...strictTheme, bg: undefined }, plan, s, Date.now(), 100, null, null, true),
			`widget(选中·无 bg 的退化路径) @${phase}`,
		);
		assert.doesNotThrow(
			() =>
				renderWidgetCard(strictTheme, plan, s, Date.now(), 100, null, {
					startedAt: Date.now() - 5000,
					progress: { done: 1, total: 3, activity: { S1: "已交回结论", S2: "读 a.ts", S3: "排队中" }, running: ["S2", "S3"] },
				}),
			`widget+scout @${phase}`,
		);
		assert.doesNotThrow(() => overviewLines(plan, s), `overview @${phase}`);
		assert.doesNotThrow(() => taskLines(plan, s), `tasks @${phase}`);
		assert.doesNotThrow(() => taskBlocks(plan, s, strictTheme, 100), `taskBlocks @${phase}`);
	}
	assert.doesNotThrow(() => acLines(plan, { latest: {} }, "missions"));
});

test("任务详情页与状态视图在 strictTheme 下颜色名均合法", () => {
	const s = initialState({ missionId: "m1", tier: "standard", taskOrder: ["T1", "T2"] });
	s.phase = "do";
	s.currentTask = "T1";
	s.tasks.T1 = { ...s.tasks.T1, status: "failed", attempts: 2, sameSignatureCount: 1, lastFailureReason: "断言失败" };
	s.tasks.T2 = { ...s.tasks.T2, kind: "spike", status: "done", attempts: 1 };

	const detailDataT1 = {
		tier: "standard",
		task: plan.milestones[0].tasks[0],
		taskState: s.tasks.T1,
		milestone: plan.milestones[0],
		criteria: plan.acceptanceCriteria,
		attempts: [
			{
				taskId: "T1",
				attempt: 1,
				at: Date.now() - 30000,
				evidences: [
					{
						level: "hard" as const,
						acId: "AC1",
						result: "fail" as const,
						raw: "Error on auth",
						exitCode: 1,
						durationMs: 120,
						command: "npm test",
						stdout: "output",
						stderr: "error",
					},
				],
			},
		],
	};
	assert.doesNotThrow(() => renderTaskDetail(detailDataT1, strictTheme, 80));

	const detailDataSpike = {
		tier: "standard",
		task: plan.milestones[0].tasks[1],
		taskState: s.tasks.T2,
		milestone: plan.milestones[0],
		criteria: plan.acceptanceCriteria,
		attempts: [],
		spikeReport: "# Spike 结论\n可行性确认完毕。",
	};
	assert.doesNotThrow(() => renderTaskDetail(detailDataSpike, strictTheme, 80));

	const statusData = {
		plan,
		state: s,
		evidence: { latest: {} },
		taskEvidence: { T1: detailDataT1.attempts },
		spikeReports: { T2: detailDataSpike.spikeReport },
		checkState: {
			taskId: "T1",
			attempt: 2,
			startedAt: Date.now() - 2000,
			updatedAt: Date.now(),
			stage: "running_scripts" as const,
			currentBranch: "AC1",
			completedBranches: [{ acId: "lint", status: "pass" as const, durationMs: 100 }],
			// 跑着的 verifier 才走「轮数/调用数/当前动作」那几行 —— pending 会把
			// 那整段跳过,而严格主题测试的全部意义就是让每条渲染路径都被走一遍。
			verifier: {
				status: "running" as const,
				startedAt: Date.now() - 88_000,
				turns: 11,
				toolCalls: 22,
				activity: "读取 /Users/kim/Projects/todo-list/internal/keymap/keymap.go",
			},
		},
		logLines: ["10:00 start", "10:01 fail"],
		dirName: "missions",
	};

	// 测试 mission 模式（含任务选中）
	assert.doesNotThrow(() =>
		renderStatus({
			theme: strictTheme,
			width: 80,
			rows: 30,
			now: Date.now(),
			data: statusData,
			focus: 1,
			scroll: [0, 0, 0],
			canResume: true,
			canAbort: true,
			mode: "mission",
			selectedTask: 0,
		}),
	);

	// 测试 task-detail 模式
	assert.doesNotThrow(() =>
		renderStatus({
			theme: strictTheme,
			width: 80,
			rows: 30,
			now: Date.now(),
			data: statusData,
			focus: 1,
			scroll: [0, 0, 0],
			canResume: true,
			mode: "task-detail",
			selectedTask: 0,
			taskDetailScroll: 0,
		}),
	);
});

test("计划评审页的五段在 strictTheme 下颜色名均合法", () => {
	const s = initialState({ missionId: "m1", tier: "complex", taskOrder: ["T1", "T2"] });
	s.phase = "plan";
	s.planReview = { rejections: 2, notes: ["AC2 不会红", "任务粒度太粗"] };

	const full: MissionPlan = {
		...plan,
		tier: "complex",
		definition: {
			constraints: ["不动 schema"],
			nonGoals: ["刷新令牌轮换"],
			doneWhen: [{ id: "DW1", text: "旧中间件不再被引用" }],
			verifySeam: "已有集成测试",
			resolved: [{ q: "问", a: "答" }],
			at: Date.now(),
		},
		approach: {
			summary: "引入 JwtProvider",
			decisions: [
				{ id: "D1", text: "不动 User 表", why: "爆炸半径", rejected: "建 token 表", sticky: true },
				{ id: "D2", text: "沿用中间件顺序", why: "限流" },
			],
		},
		acceptanceCriteria: [
			{ id: "AC1", text: "t", verify: "b1", covers: ["DW1"] },
			{ id: "AC2", text: "回归", verify: "b2", baseline: "green", covers: ["DW1"] },
		],
		verifyScript: '#!/usr/bin/env bash\ncase "$1" in\n  b1) exit 1 ;;\nesac\n',
	};

	for (const section of SECTION_IDS as ReviewSection[]) {
		for (const readOnly of [false, true]) {
			assert.doesNotThrow(
				() =>
					renderPlanReview({
						theme: strictTheme,
						width: 88,
						rows: 24,
						data: { plan: full, state: s },
						section,
						scroll: 0,
						readOnly,
					}),
				`renderPlanReview @${section} readOnly=${readOnly}`,
			);
		}
	}

	// 空数据路径(quick 档没有 definition、standard 可以没有 approach)也走一遍 —— 它们有各自的着色分支
	for (const section of SECTION_IDS as ReviewSection[]) {
		assert.doesNotThrow(
			() =>
				renderPlanReview({
					theme: strictTheme,
					width: 44,
					rows: 24,
					data: { plan, state: s },
					section,
					scroll: 0,
				}),
			`renderPlanReview 空数据 @${section}`,
		);
	}
});

test("DEFINE 问答页在 strictTheme 下颜色名均合法(含编辑态)", () => {
	const questions = [
		{ id: "Q1", text: "『快』指首屏还是接口?", options: ["首屏加载", "接口 p95"], recommend: "接口 p95", impact: "决定 DW1 口径" },
		{ id: "Q2", text: "允许改 schema 吗?", recommend: "不允许", impact: "决定方案分支" },
	];
	for (const qi of [0, 1]) {
		for (const editing of [false, true]) {
			assert.doesNotThrow(
				() =>
					renderAskReview({
						theme: strictTheme,
						width: 88,
						rows: 24,
						questions,
						qi,
						sel: [1, 0],
						draft: ["", "草稿"],
						editing,
						scroll: 0,
					}),
				`renderAskReview qi=${qi} editing=${editing}`,
			);
		}
	}
});

test("人工终审页在 strictTheme 下颜色名均合法", () => {
	for (const width of [56, 96]) {
		for (const stage of ["decide", "reason"] as const) {
			for (const sel of [-1, 0, 1]) {
				assert.doesNotThrow(
					() =>
						renderHumanReview({
							theme: strictTheme,
							width,
							rows: 32,
							missionId: "2026-09-03-mission-mtll5d8t",
							criterionText: "窄屏折叠成汉堡,宽屏不变;并且给出导致副屏空白的具体代码级原因",
							stage,
							sel,
							reason: "还是空白",
							scroll: 0,
						}),
					`human-review @${width} ${stage} sel=${sel}`,
				);
			}
		}
	}
});

// ─────────────────────────── 侦查扇出的工具块 ───────────────────────────

const FINDINGS: ScoutFinding[] = [
	{ id: "S1", question: "q1", assume: "3 处", answer: "11 处", status: "answered", citations: ["a.ts:1"], surprised: true },
	{ id: "S2", question: "q2", assume: "有", answer: "有,test/orm/*", status: "answered", citations: ["test/orm/x.ts"], surprised: false },
	{ id: "S3", question: "q3", assume: "x", answer: "未查明(超时)。沿用假设:x", status: "unanswered", citations: [], surprised: false },
];

test("mission_scout 的工具块在 strictTheme 下颜色名均合法", () => {
	// 这一页是新渲染路径,而且它跑在 TUI 主循环里:编一个颜色名就是整个 pi 崩掉
	assert.doesNotThrow(() =>
		renderScoutCall({ theme: strictTheme, width: 90, questions: [{ id: "S1", text: "旧 ORM 用在几处?" }] }),
	);
	for (const expanded of [false, true]) {
		assert.doesNotThrow(
			() => renderScoutResult({ theme: strictTheme, width: 90, expanded, details: { kind: "done", round: 1, findings: FINDINGS } }),
			`done expanded=${expanded}`,
		);
	}
	assert.doesNotThrow(() =>
		renderScoutResult({
			theme: strictTheme,
			width: 90,
			expanded: false,
			details: { kind: "progress", progress: { done: 1, total: 3, activity: { S1: "已交回结论", S2: "读 a.ts", S3: "排队中" }, running: ["S2", "S3"] } },
		}),
	);
});

// 看板是新的渲染路径,而且它的两个形态(收起/展开)走的是不同分支 ——
// 严格主题必须把两条都走一遍,否则写错颜色名只会在真机主循环里炸。
test("子 agent 看板的所有形态都不会用到不存在的颜色名", () => {
	const now = Date.now();
	const check = {
		taskId: "T1",
		attempt: 1,
		startedAt: now - 94_000,
		updatedAt: now,
		stage: "running_verifier" as const,
		completedBranches: [],
		verifier: {
			status: "running" as const,
			startedAt: now - 88_000,
			turns: 11,
			toolCalls: 22,
			trace: ["初始化独立 AgentSession", "读取 /a/b/c.go", "完成第 5 轮核验"],
		},
	};
	const scout = {
		startedAt: now - 32_000,
		progress: { done: 1, total: 4, running: ["S2"], activity: { S1: "已交回结论", S2: "读 a.go" } },
	};
	for (const width of [40, 56, 96, 200]) {
		for (const expanded of [false, true]) {
			assert.doesNotThrow(
				() => renderBoard({ expanded, selected: -1, scroll: 0, check, now, width }, strictTheme as never),
				`verifier expanded=${expanded} width=${width}`,
			);
			assert.doesNotThrow(
				() =>
					renderBoard(
						{ expanded, selected: 0, scroll: 0, check: null, scout, now, width },
						strictTheme as never,
					),
				`scout expanded=${expanded} width=${width}`,
			);
		}
	}
});

test("看板 overlay 在 strictTheme 下颜色名合法", () => {
	for (const width of [40, 56, 96]) {
		assert.doesNotThrow(
			() =>
				renderBoardOverlay(
					{
						check: {
							taskId: "T1",
							attempt: 1,
							verifier: { status: "running", startedAt: 0, trace: ["读取 a.ts", "完成第 1 轮核验"] },
						},
						scout: null,
						selected: -1,
						scroll: 0,
						now: 0,
						width,
						rows: 24,
					},
					strictTheme,
				),
			`board-overlay width=${width}`,
		);
	}
});

test("动作详情页在 strictTheme 下颜色名合法", () => {
	for (const width of [40, 56, 96]) {
		assert.doesNotThrow(
			() =>
				renderBoardDetail({
					theme: strictTheme,
					width,
					rows: 24,
					line: "读取 /Users/kim/Projects/todo-list/internal/keymap/keymap.go",
				}),
			`board-detail width=${width}`,
		);
	}
});
