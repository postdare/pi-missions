/**
 * pi-missions · core/session-replay
 *
 * 子 agent 会话回放的**判定部分**:一条 jsonl 里哪些条目该出现在回放页上、
 * 按什么顺序、光标停在哪。渲染交给 pi 自己的消息/工具块组件(见 ui/session-view.ts),
 * 但"显示什么"必须留在纯函数里 —— 那是能单测的那一半。
 *
 * 与 core/ 其余模块同一条纪律:不 import pi、不读文件。喂进来的是已经
 * 解析好的 entry 数组,谁去读盘是调用方的事。
 */

/** 会话 jsonl 里一条 entry 的最小形状。字段名跟着 pi 的 SessionEntry 走 */
export interface ReplayEntry {
	type?: string;
	timestamp?: string;
	message?: {
		role?: string;
		content?: unknown;
		[k: string]: unknown;
	};
	[k: string]: unknown;
}

/** 回放页上的一块。工具调用与它的结果合成一块 —— 主会话就是这么显示的 */
export type ReplayBlock =
	| { kind: "assistant"; at?: string; message: Record<string, unknown> }
	| { kind: "user"; at?: string; text: string }
	| {
			kind: "tool";
			at?: string;
			toolCallId: string;
			toolName: string;
			args: unknown;
			result?: { content: unknown[]; details?: unknown; isError: boolean };
	  };

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((c: any) => c && c.type === "text" && typeof c.text === "string")
		.map((c: any) => c.text)
		.join("\n");
}

/**
 * 把 jsonl 的 entry 序列压成回放块。
 *
 * 三件事在这里定死,所以能测:
 * 1. **工具调用与结果配对**(靠 toolCallId)。pi 的会话里两者是分开的条目,
 *    分开显示就再也看不出"这次 read 到底读到了什么"。
 * 2. **丢掉噪音条目**:session 头、model_change、thinking_level_change ——
 *    子 agent 的这些是固定的,占地方且没人看。
 * 3. **第一条 user 消息就是简报**,保留 —— 判读时最常问的是
 *    「它到底被要求做什么」,而那只在这一条里。
 */
export function toReplayBlocks(entries: readonly ReplayEntry[]): ReplayBlock[] {
	const blocks: ReplayBlock[] = [];
	const byCallId = new Map<string, Extract<ReplayBlock, { kind: "tool" }>>();
	for (const e of entries) {
		if (e.type !== "message") continue;
		const msg = e.message;
		if (!msg) continue;
		const at = typeof e.timestamp === "string" ? e.timestamp : undefined;
		if (msg.role === "user") {
			const text = textOf(msg.content);
			if (text.trim()) blocks.push({ kind: "user", at, text });
			continue;
		}
		if (msg.role === "toolResult" || msg.role === "tool") {
			// pi 把工具结果作为一条独立消息落盘,而 **toolCallId 在消息层**,
			// 不在 content 项上(真实 jsonl:{role,toolCallId,toolName,content,isError})。
			// 配对不上就丢 —— 一个没有调用的结果在回放里是纯噪音,
			// 多半意味着 jsonl 被截断了(会话正在写时最后一条常常如此)。
			const target = byCallId.get(String(msg.toolCallId ?? ""));
			if (!target) continue;
			const content = msg.content;
			target.result = {
				content: Array.isArray(content) ? content : [{ type: "text", text: textOf(content) }],
				details: (msg as any).details,
				isError: Boolean((msg as any).isError),
			};
			continue;
		}
		if (msg.role !== "assistant") continue;
		const content = Array.isArray(msg.content) ? msg.content : [];
		const calls = (content as any[]).filter((c) => c?.type === "toolCall" || c?.type === "tool_use");
		// 有文本或思考就先出一块 assistant —— 顺序要和主会话一致:先说话,后调工具。
		const hasProse = (content as any[]).some((c) => c?.type === "text" || c?.type === "thinking");
		if (hasProse) blocks.push({ kind: "assistant", at, message: msg as Record<string, unknown> });
		for (const c of calls) {
			const block: Extract<ReplayBlock, { kind: "tool" }> = {
				kind: "tool",
				at,
				toolCallId: String(c.toolCallId ?? c.id ?? `${blocks.length}`),
				toolName: String(c.name ?? c.toolName ?? "tool"),
				args: c.arguments ?? c.args ?? c.input ?? {},
			};
			byCallId.set(block.toolCallId, block);
			blocks.push(block);
		}
	}
	return blocks;
}

/** 一行摘要,给回放页的目录列与看板收起态复用 */
export function blockSummary(b: ReplayBlock): string {
	if (b.kind === "user") return `简报 ${b.text.replace(/\s+/g, " ").slice(0, 60)}`;
	if (b.kind === "assistant") return "模型回合";
	const ok = b.result ? (b.result.isError ? " ✗" : " ✓") : " …";
	return `${b.toolName}${ok}`;
}

/**
 * 解析 jsonl 文本。坏行跳过而不是整份放弃 —— 会话**正在写**的时候最后一行
 * 常是半条,而"正在跑"恰恰是最想看回放的时刻。
 */
export function parseSessionJsonl(raw: string): ReplayEntry[] {
	const out: ReplayEntry[] = [];
	for (const line of raw.split("\n")) {
		const s = line.trim();
		if (!s) continue;
		try {
			out.push(JSON.parse(s) as ReplayEntry);
		} catch {
			/* 半行/坏行跳过 */
		}
	}
	return out;
}
