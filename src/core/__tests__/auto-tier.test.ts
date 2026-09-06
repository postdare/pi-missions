import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateAutoTier, type AutoTierAssessment } from "../tier.ts";
import type { EntryTier, Tier } from "../types.ts";

const small: AutoTierAssessment = {
	singleTask: true, singleCriterion: true, publicApi: "no",
	estimatedWritePaths: ["src/example.ts"], requiresMilestones: false, milestones: [],
	evidence: [{ source: "repo", reference: "src/example.ts", finding: "已读取局部实现，不改变公开接口" }],
};
const large: AutoTierAssessment = {
	...small, singleTask: false, singleCriterion: false, publicApi: "unknown", estimatedWritePaths: null,
	requiresMilestones: true,
	milestones: [
		{ deliverable: "兼容层", verification: "旧协议契约验证" },
		{ deliverable: "调用方迁移", verification: "逐阶段回归及旧引用清零" },
	],
	evidence: [...small.evidence, { source: "goal", reference: "用户目标", finding: "分阶段交付并逐里程碑验证" }],
};
function expectTier(input: unknown, tier: Tier): void {
	const before = structuredClone(input);
	const result = evaluateAutoTier(input);
	assert.equal(result.tier, tier);
	assert.ok(result.reason.trim());
	assert.deepEqual(input, before, "不改变调用方依据");
	assert.deepEqual(evaluateAutoTier(input), result, "判定不依赖环境");
}

test("auto 只扩展入口选择，不进入执行档位", () => {
	const entry: EntryTier = "auto";
	assert.equal(entry, "auto");
	// @ts-expect-error 执行状态只能保存已有三档
	const tier: Tier = entry;
	void tier;
});

test("明确的小任务按精确路径去重，零到五个文件可选 quick，六个文件回落", () => {
	for (const n of [0, 1, 5, 6]) {
		expectTier({ ...small, estimatedWritePaths: Array.from({ length: n }, (_, i) => `src/${i}.ts`) }, n <= 5 ? "quick" : "standard");
	}
	expectTier({ ...small, estimatedWritePaths: Array(6).fill("src/example.ts") }, "quick");
	expectTier({ ...small, estimatedWritePaths: ["目录/实现.ts"] }, "quick");
});

test("quick 的每项必要条件缺失、未知或否定都回落 standard", () => {
	for (const field of Object.keys(small)) {
		const input = { ...small } as Record<string, unknown>;
		delete input[field];
		expectTier(input, "standard");
	}
	for (const patch of [
		{ singleTask: false }, { singleTask: null }, { singleTask: "true" },
		{ singleCriterion: false }, { singleCriterion: null }, { singleCriterion: 1 },
		{ publicApi: "yes" }, { publicApi: "unknown" }, { publicApi: null },
		{ requiresMilestones: null }, { estimatedWritePaths: null },
		{ evidence: [] }, { evidence: [{ source: "goal", reference: "目标", finding: "看起来简单" }] },
	]) expectTier({ ...small, ...patch }, "standard");
});

test("路径必须精确且相对仓库，不能用未知范围伪装小改动", () => {
	for (const path of ["", " ", "/tmp/file", "../file", "src/../file", "./file", "src//file", "src/", "C:/file", "src\\file", "src/*.ts", "src/[ab].ts", "src/{a,b}.ts", "src/?.ts", "src/\nfile", "src/file\0", " src/file", "src/file ", null, 5]) {
		expectTier({ ...small, estimatedWritePaths: [path] }, "standard");
	}
	expectTier({ ...small, estimatedWritePaths: Array(2) }, "standard");
});

test("缺失或格式无效的结构化依据一律回落，额外 tier 字段无判定权", () => {
	for (const input of [null, undefined, false, 42, "quick", [], {}, { tier: "quick" }]) expectTier(input, "standard");
	for (const evidence of [Array(1), [null], [{}], [{ source: "model", reference: "自评", finding: "简单" }], [{ source: "repo", reference: "../outside", finding: "局部" }], [{ source: "repo", reference: "src/a", finding: " " }]]) {
		expectTier({ ...small, evidence }, "standard");
	}
	expectTier({ ...small, tier: "complex", confidence: 1 }, "quick");
	expectTier({ ...large, tier: "quick" }, "complex");
});

test("complex 需要明确分阶段需求、仓库依据及独立交付物和逐里程碑验证", () => {
	expectTier(large, "complex");
	for (const patch of [
		{ requiresMilestones: false }, { requiresMilestones: null },
		{ singleTask: true }, { singleTask: null }, { singleCriterion: true }, { singleCriterion: null },
		{ milestones: [] }, { milestones: [large.milestones[0]] },
		{ milestones: [large.milestones[0], { deliverable: "迁移", verification: " " }] },
		{ milestones: [large.milestones[0], { deliverable: " ", verification: "回归" }] },
		{ milestones: [large.milestones[0], { ...large.milestones[0], deliverable: " 兼容层 " }] },
		{ milestones: Array(2) }, { milestones: [null, null] },
		{ evidence: small.evidence }, { evidence: large.evidence.filter((e) => e.source === "goal") },
		{ estimatedWritePaths: ["../outside"] },
	]) expectTier({ ...large, ...patch }, "standard");
});

test("多任务或大改动本身不能升 complex，矛盾的里程碑也不能降 quick", () => {
	expectTier({ ...small, singleTask: false, singleCriterion: false, estimatedWritePaths: Array.from({ length: 100 }, (_, i) => `src/${i}`) }, "standard");
	expectTier({ ...small, milestones: large.milestones }, "standard");
	expectTier({ ...small, requiresMilestones: true, milestones: large.milestones, evidence: large.evidence }, "standard");
});

test("仓库出处允许带行号，坏引用只作废自己而不作废整份依据", () => {
	// 真机回归:模型给的每条 repo 出处都是 `文件:行`，原先 `:` 在路径黑名单里，
	// 整份证据被判无效 → auto 永远回落 standard，理由还印成"缺少依据"。
	for (const reference of ["src/example.ts:12", "src/example.ts:12-30", "src/example.ts:12-30, 44", "src/example.ts:12-30,44-45"]) {
		expectTier({ ...small, evidence: [{ source: "repo", reference, finding: "已读取局部实现" }] }, "quick");
	}
	// 认不出路径的引用仍然不计数，但同一份里格式良好的出处照常成立。
	const junk = [
		{ source: "repo", reference: "src/a.ts:12; src/b.ts:9", finding: "两个文件挤一条" },
		{ source: "repo", reference: "../a.ts:12", finding: "路径逃出仓库" },
		{ source: "repo", reference: "src/a.ts:x-9", finding: "行号不是数字" },
		{ source: "repo", reference: "src/a.ts:", finding: "空定位" },
	];
	for (const bad of junk) expectTier({ ...small, evidence: [bad] }, "standard");
	expectTier({ ...small, evidence: [...junk, ...small.evidence] }, "quick");
	// 但筛选只减不增:全是坏引用时没有仓库依据，仍旧保守。
	expectTier({ ...small, evidence: [...junk, { source: "goal", reference: "用户目标", finding: "局部改动" }] }, "standard");
	// complex 那条路同样只认筛过的依据 —— 坏引用不能顶替"目标明确要求分阶段"。
	expectTier({ ...large, evidence: [small.evidence[0], { source: "goal", reference: " ", finding: "分阶段" }] }, "standard");
});
