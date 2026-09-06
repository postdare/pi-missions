/**
 * 子 agent 会话回放的离线预览。
 *
 * 这一页用的是 pi 自己的消息/工具块组件(见 ui/session-view.ts 的文件头),
 * 所以它进不了快照测试 —— 这个脚本就是它的替代防线:喂一份真会话 jsonl,
 * 把渲染结果打到终端,人眼看一遍。
 *
 *   node --experimental-strip-types scripts/preview-session-replay.ts <session.jsonl> [选中第几块]
 *   COLUMNS=60 node --experimental-strip-types scripts/preview-session-replay.ts <file> 4
 *
 * 不给文件就自动挑最近一次 mission 的子 agent 会话。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AssistantMessageComponent, initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { blockSummary, parseSessionJsonl, toReplayBlocks } from "../src/core/session-replay.ts";

// pi 的消息/工具块组件读的是**全局主题**(theme.js 的单例)。在 pi 里它早就
// 初始化好了 —— 这也正是这一页会自动跟着用户主题走的原因;离线得自己开一次,
// 否则第一块 markdown 就抛 "Theme not initialized"。
initTheme(process.env.PI_THEME, false);

const width = Number(process.env.COLUMNS) || 80;

function newest(dir: string): string | undefined {
	try {
		return fs
			.readdirSync(dir, { recursive: true } as never)
			.map((f) => path.join(dir, String(f)))
			.filter((f) => f.endsWith(".jsonl"))
			.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
	} catch {
		return undefined;
	}
}

const arg = process.argv[2];
const file =
	arg && arg.endsWith(".jsonl")
		? arg.replace(/^~/, os.homedir())
		: [
				path.join(process.cwd(), "missions", "sessions"),
				path.join(os.homedir(), "Projects", "postdare-go", "missions", "sessions"),
				path.join(os.homedir(), "Projects", "todo-list", "missions", "sessions"),
			]
				.map(newest)
				.find(Boolean);

if (!file || !fs.existsSync(file)) {
	console.error("找不到会话 jsonl。用法:preview-session-replay.ts <session.jsonl> [块序号]");
	console.error("(子 agent 会话在 <目标仓库>/missions/sessions/<missionId>/ 下,跑过一次核验或扇出才有)");
	process.exit(1);
}

const selected = Number(process.argv[3] ?? process.argv[2]) || 0;
const blocks = toReplayBlocks(parseSessionJsonl(fs.readFileSync(file, "utf8")));
console.log(`# ${file}`);
console.log(`# ${blocks.length} 块 · 宽度 ${width} · 选中 #${selected}\n`);

// 替身 TUI:ToolExecutionComponent 只用它做重绘请求与终端尺寸
const tui = { requestRender: () => {}, terminal: { rows: 40, columns: width } } as any;

blocks.forEach((block, i) => {
	const mark = i === selected ? "▸" : " ";
	let lines: string[] = [];
	if (block.kind === "user") lines = block.text.split("\n").map((l) => `  ${l}`);
	else if (block.kind === "assistant")
		lines = new AssistantMessageComponent(block.message as never, false).render(width - 2);
	else {
		const c = new ToolExecutionComponent(
			block.toolName,
			block.toolCallId,
			block.args,
			undefined,
			undefined,
			tui,
			process.cwd(),
		);
		if (block.result)
			c.updateResult(
				{ content: block.result.content as never, details: block.result.details, isError: block.result.isError },
				false,
			);
		// 选中的那块按展开态渲染 —— 展开正是这一页存在的理由
		if (i === selected) c.setExpanded(true);
		lines = c.render(width - 2);
	}
	console.log(`${mark} [${String(i).padStart(2)}] ${blockSummary(block)}`);
	for (const l of lines) console.log(`     ${l}`);
});
