/**
 * pi-missions · roles/session-store
 *
 * 子 agent 会话的落盘开关。三个 role(verifier / scout / worker)共用。
 *
 * ── 为什么要落盘 ──
 *
 * 以前一律 `SessionManager.inMemory()`:会话跑完就蒸发,人能看到的只有
 * `describeTool()` 压出来的一句中文(而且 trace 只留最后 30 条,一次核验
 * 24–40 次调用,开头直接被挤掉)。两个真实代价:
 *
 * 1. **看不见**。真机原话「我现在完全看不到独立核验的进展」,后来又是
 *    「弹框太简陋」—— 因为能弹的就只有那一句摘要。
 * 2. **证据留不住**。E7 那轮最值钱的一份核验结论(hard 绿 / verifier 红,
 *    253 秒查出 `TestEditKeepsColumn` 是空转通过)被后一轮同名覆盖,
 *    事后只剩 LOG 里截断的一行。
 *
 * 落盘之后这两件一起解决:**格式与主会话完全一致** —— pi 的 `AgentSession`
 * 内部就在 `sessionManager.appendMessage()`,换个 SessionManager 就行,
 * 于是 `SessionManager.open()` 读得回来,UI 直接用 pi 自己的
 * `AssistantMessageComponent` / `ToolExecutionComponent` 回放,和主 agent 一模一样。
 *
 * ── 为什么失败要静默回落 ──
 *
 * 会话记录是**观测设施**,不是判定装置。目录建不出来(只读挂载、权限、磁盘满)
 * 时正确的行为是照常核验、只是没得回放,而不是让一次核验失败 ——
 * 那会把"看不到日志"升级成"这一轮判不了"。
 */
import { SessionManager } from "@earendil-works/pi-coding-agent";

export interface AgentSessionRecord {
	manager: SessionManager;
	/** 会话 jsonl 的绝对路径;未落盘(内存态或建目录失败)时为 undefined */
	file?: string;
}

/**
 * 建一个会话记录器。`dir` 为空就退回内存态 —— 单测与替身 pi 走这条,
 * 不会在临时仓库里到处撒 jsonl。
 */
export function createAgentSessionRecord(cwd: string, dir?: string): AgentSessionRecord {
	if (!dir) return { manager: SessionManager.inMemory(cwd) };
	try {
		const manager = SessionManager.create(cwd, dir);
		return { manager, file: manager.getSessionFile() };
	} catch {
		return { manager: SessionManager.inMemory(cwd) };
	}
}
