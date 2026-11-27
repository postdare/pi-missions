/**
 * auto 入场请求的纯状态机。它不是第四种 MissionState，也不落盘；
 * 只负责让异步只读评估具备身份、互斥和迟到结果保护。
 */

export type AutoAdmissionState =
	| { status: "idle"; requestId: null }
	| { status: "evaluating"; requestId: string };

export type AutoAdmissionEvent =
	| { type: "AUTO_ADMISSION_STARTED"; requestId: string }
	| { type: "AUTO_ADMISSION_FINISHED"; requestId: string }
	| { type: "AUTO_ADMISSION_CANCELLED"; requestId: string };

export interface AutoAdmissionResult {
	state: AutoAdmissionState;
	error?: string;
}

export const IDLE_AUTO_ADMISSION: AutoAdmissionState = { status: "idle", requestId: null };

export function transitionAutoAdmission(
	state: AutoAdmissionState,
	event: AutoAdmissionEvent,
): AutoAdmissionResult {
	if (event.type === "AUTO_ADMISSION_STARTED") {
		if (state.status !== "idle") return { state, error: "已有 auto 评估正在进行" };
		if (!event.requestId.trim()) return { state, error: "auto 评估请求缺少身份" };
		return { state: { status: "evaluating", requestId: event.requestId } };
	}
	if (state.status !== "evaluating" || state.requestId !== event.requestId) {
		return { state, error: "auto 评估结果已过期" };
	}
	return { state: IDLE_AUTO_ADMISSION };
}

/** auto 评估期间，宿主会话也只能使用只读工具。 */
export function autoAdmissionGate(state: AutoAdmissionState, toolName: string): string | null {
	if (state.status !== "evaluating") return null;
	return ["read", "grep", "find", "ls"].includes(toolName)
		? null
		: "auto 正在只读评估任务范围，选档完成前不允许写入或启动其他流程";
}

/**
 * auto 只读评估的实时进度。**放 core 而不是 roles** —— 与 `ScoutFanoutProgress`
 * 同一个理由:它是纯数据形状,而 ui/ 要拿它渲染,让渲染层去 import roles/
 * 等于把 pi SDK 拖进 UI 的依赖图。
 */
export interface AutoAssessmentProgress {
	/** 已发起的只读工具调用次数。用来回答「它到底动了没有」 */
	reads: number;
	/** 最近一次在干什么(`读 src/a.ts`)。空串表示会话刚建好还没读 */
	activity: string;
}

/** widget 渲染 auto 评估所需的全部东西。timeoutMs 用来显示硬上限,不是装饰 —— 人要知道它不会永远转下去 */
export interface LiveAutoState {
	/** 经 sanitizeGoal 清理后的原始目标；详情页需要它解释“正在替哪个任务选档” */
	goal: string;
	startedAt: number;
	timeoutMs: number;
	progress: AutoAssessmentProgress;
}
