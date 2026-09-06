/**
 * pi-missions · core/tier
 *
 * auto 入场分流与三档自动升档规则。升档自动,降档手动 —— 防止 agent 在小任务里死磕,
 * 也防止大任务躲在低档位里绕过验证闸门。
 *
 * 判据必须机械可测(I7):改动文件数、是否触及公开 API、尝试次数、
 * 改方案(L2)次数。绝不让 LLM 自评"这个任务复杂吗"。
 */

import type { TaskState, Tier } from "./types.ts";

const RANK: Record<Tier, number> = { quick: 0, standard: 1, complex: 2 };

export function tierRank(tier: Tier): number {
	return RANK[tier];
}

export interface PromotionSignals {
	tier: Tier;
	/** 当前任务(quick 档用其 attempts 判定) */
	currentTask: TaskState | null;
	/** 本 mission 触碰过的文件数 */
	touchedFiles: number;
	touchedPublicApi: boolean;
	/** 改方案(L2/L3)次数。反复改方案 = 任务边界在漂移 */
	escalations: number;
}

export interface Promotion {
	to: Tier;
	reason: string;
}

/**
 * 纯函数:给定机械可测的信号,决定是否升档。
 * 返回 null 表示维持当前档位。
 */
export function evaluatePromotion(s: PromotionSignals): Promotion | null {
	if (s.tier === "quick") {
		if (s.touchedPublicApi) {
			return { to: "standard", reason: "触及公开 API,升档 standard 补验证闸门" };
		}
		if (s.touchedFiles > 5) {
			return { to: "standard", reason: `改动面达 ${s.touchedFiles} 个文件,超出 quick 范围` };
		}
		if ((s.currentTask?.attempts ?? 0) >= 2) {
			return { to: "standard", reason: "quick 档进入第 2 次尝试,升档 standard 补 PLAN" };
		}
		return null;
	}

	if (s.tier === "standard") {
		// 里程碑漂移的机械代理:同一 mission 内 2 次及以上改方案。
		// 每次 L2 都说明任务分解错了;错两次说明问题定义层面需要里程碑化管理。
		if (s.escalations >= 2) {
			return { to: "complex", reason: "已 2 次改方案(L2),任务边界漂移,升档 complex" };
		}
		return null;
	}

	return null;
}

// ─────────────────────────── 自动入场分流 ───────────────────────────

/** 模型提供事实依据，不提供可生效的档位；未知事实必须显式保留未知。 */
export interface AutoTierAssessment {
	singleTask: boolean | null;
	singleCriterion: boolean | null;
	estimatedWritePaths: string[] | null;
	publicApi: "yes" | "no" | "unknown";
	requiresMilestones: boolean | null;
	milestones: Array<{ deliverable: string; verification: string }>;
	evidence: Array<{ source: "goal" | "repo"; reference: string; finding: string }>;
}

export interface AutoTierDecision {
	tier: Tier;
	reason: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasText(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/** 只接受精确的仓库相对路径，不猜测 glob、绝对路径或未知范围。 */
function isExactRepoPath(value: unknown): value is string {
	if (!hasText(value) || value !== value.trim()) return false;
	if (/[\\\\:*?\[\]{}\x00-\x1f\x7f]/u.test(value)) return false;
	return value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * 仓库证据的引用。比 `estimatedWritePaths` 宽一档：允许尾部带行号定位
 * (`src/a.ts:12`、`src/a.ts:12-30`、`src/a.ts:12-30, 44`)。
 *
 * 这不是"放松校验"，是把两种东西分开：写入路径要能拿去开文件，必须精确；
 * 证据引用是给人复核"它究竟读了哪儿"的出处，而 `文件:行` 正是本仓库
 * scout 一直在用的引用形态(见 LOG 里的 SCOUT 出处行)。原先两者共用
 * isExactRepoPath，`:` 在黑名单里 —— 真机上模型给的每一条 repo 出处都带行号，
 * 于是**整份证据被判无效、auto 永远回落 standard**，理由还印成"缺少依据"。
 */
function isRepoEvidenceRef(value: unknown): value is string {
	if (!hasText(value) || value !== value.trim()) return false;
	const at = value.indexOf(":");
	if (at < 0) return isExactRepoPath(value);
	return isExactRepoPath(value.slice(0, at)) && /^\d+(-\d+)?(\s*,\s*\d+(-\d+)?)*$/.test(value.slice(at + 1));
}

/**
 * 不可信的结构化输出仍须由 L0 校验。证据只能支持预测，不能证明模型判断正确；
 * 实际改动继续由 evaluatePromotion 兜底，预测的单判据也不代替冻结判据。
 * 不读取环境，不修改输入，不采信夹带的 tier/置信分数；无效或矛盾时保守回落。
 */
export function evaluateAutoTier(input: unknown): AutoTierDecision {
	const standard = (reason: string): AutoTierDecision => ({ tier: "standard", reason });
	if (!isRecord(input)) return standard("评估依据不足，使用 standard 澄清需求");
	const { singleTask, singleCriterion, estimatedWritePaths, publicApi, requiresMilestones, milestones, evidence } = input;
	const nullableBoolean = (value: unknown) => value === true || value === false || value === null;
	if (!nullableBoolean(singleTask) || !nullableBoolean(singleCriterion) || !nullableBoolean(requiresMilestones)
		|| !["yes", "no", "unknown"].includes(publicApi as string)) {
		return standard("评估字段缺失或无效，使用 standard");
	}
	// 逐条筛而不是一条坏就整份作废。坏引用证明不了任何事，所以它不计数；
	// 但它也不该把同一份里格式良好的出处一起拖下水 —— 那让选档结果取决于
	// 模型的排版习惯，而不是它究竟读没读仓库(真机上就是这么全线回落的)。
	// 筛选只会**减少**支持，永远不会凭空造出依据，保守方向不变。
	// Array.from 使稀疏数组中的空洞也参与筛选，不能用 filter 跳过未知项。
	const facts = Array.isArray(evidence)
		? Array.from(evidence).filter((item): item is { source: "goal" | "repo"; reference: string; finding: string } =>
			isRecord(item) && (item.source === "goal" || item.source === "repo")
			&& hasText(item.reference) && hasText(item.finding)
			&& (item.source !== "repo" || isRepoEvidenceRef(item.reference)))
		: [];
	if (facts.length === 0) {
		return standard("缺少有效的目标或仓库依据，使用 standard");
	}
	if (!facts.some((item) => item.source === "repo")) {
		return standard("缺少仓库依据，不能仅凭目标选档，使用 standard");
	}
	if (estimatedWritePaths !== null && (!Array.isArray(estimatedWritePaths)
		|| !Array.from(estimatedWritePaths).every(isExactRepoPath))) {
		return standard("预计改动路径缺失或范围不明确，使用 standard");
	}
	if (!Array.isArray(milestones) || !Array.from(milestones).every((item) =>
		isRecord(item) && hasText(item.deliverable) && hasText(item.verification))) {
		return standard("里程碑交付物或逐阶段验证不完整，使用 standard");
	}
	if (requiresMilestones === true) {
		if (singleTask !== false || singleCriterion !== false) {
			return standard("里程碑与单任务、单判据依据矛盾或不明确，使用 standard");
		}
		if (milestones.length < 2 || new Set(milestones.map((item) => item.deliverable.trim())).size !== milestones.length
			|| !facts.some((item) => item.source === "goal")) {
			return standard("分阶段需求依据或独立里程碑不足，使用 standard");
		}
		return { tier: "complex", reason: "目标与仓库依据明确要求分阶段交付，且各里程碑有独立验证，选择 complex" };
	}
	if (requiresMilestones !== false || milestones.length !== 0) {
		return standard("里程碑需求未知或依据矛盾，使用 standard");
	}
	if (singleTask !== true || singleCriterion !== true) {
		return standard("尚未明确为单任务、单条完成判据，使用 standard");
	}
	if (publicApi !== "no") return standard("涉及公开 API 或影响未知，使用 standard");
	if (estimatedWritePaths === null) return standard("预计改动范围未知，使用 standard");
	const files = new Set(estimatedWritePaths as string[]).size;
	if (files > 5) return standard(`预计改动 ${files} 个文件，超过 quick 的 5 文件边界，使用 standard`);
	return { tier: "quick", reason: `仓库依据支持单任务、单判据，预计改动 ${files} 个文件且不触及公开 API，选择 quick` };
}

// ─────────────────────────── 关于准入判定 ───────────────────────────
//
// 这里原来有一个 evaluateAdmission():quick 没给 --verify 就升 standard。
// 它已经被 core/criterion.ts 取代 —— 门槛从"入口要求一条命令"挪到了
// "PLAN 相位要求一条判据",位置严格更好:
//
//   · 判据由 AI **看过代码之后**才提出,不是让人在敲命令时凭空写;
//   · 闸门是工具集(PLAN 相位只有只读工具),写代码前冻结是物理保证的,
//     不再依赖入口参数;
//   · "写不出 shell 断言"不再等同于"任务没想清楚" —— 前者只说明这次判定
//     该换个裁判(独立 verifier 或人),而 I3 要的是判定权在执行者之外,
//     从来不是判定必须可执行。
//
// 保留这段注释而不是静默删除:准入守卫消失是个显眼的变化,值得留下去向。
