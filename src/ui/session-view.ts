/**
 * pi-missions · ui/session-view —— 子 agent 会话回放
 *
 * # 为什么不自己画
 *
 * 这一页是唯一一处**不遵守**"UI 全部是纯函数"的地方,而且是故意的。
 *
 * 用户的原话是「不能和主 agent 一样的会话流吗」。自己照着画 markdown、
 * thinking 折叠、工具块展开态、diff —— 第一天能画得像,第三次 pi 升级就不像了,
 * 而"不像"这件事没有测试能替你发现。所以这里直接用 pi 自己的
 * `AssistantMessageComponent` / `ToolExecutionComponent`:**它就是主会话那两个组件**,
 * 不是仿制品。
 *
 * 代价说清楚:这一页进不了 `test/plan-review.snapshot.test.ts` 的快照,
 * 也进不了 `test/render.test.ts` 的宽度不变式(pi 的组件是有状态的类,
 * 而且宽度由它们自己保证)。所以判定那一半被**抽了出去**:
 * 「哪些条目该出现、怎么配对、光标停在哪」在 `core/session-replay.ts`,
 * 有单测;这里只剩装配。
 *
 * # 数据从哪来
 *
 * `missions/sessions/<missionId>/*.jsonl` —— 子 agent 的会话由 pi 的
 * SessionManager 直接写,格式与主会话一字不差(见 roles/session-store.ts)。
 */
import { Key, matchesKey } from "@earendil-works/pi-tui";
import { AssistantMessageComponent, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import {
	blockSummary,
	parseSessionJsonl,
	toReplayBlocks,
	type ReplayBlock,
} from "../core/session-replay.ts";
import { clip, hintBar, wrap } from "./chrome.ts";
import type { LineTheme } from "./dashboard.ts";

export interface SessionReplaySource {
	/** 标签,例如「独立核验 T1 a=1」或「S3」 */
	label: string;
	file: string;
}

/** 一块的渲染器 + 它在回放里的身份 */
interface Rendered {
	block: ReplayBlock;
	render(width: number): string[];
	setExpanded?(on: boolean): void;
}

/**
 * 把回放块接上 pi 的组件。
 *
 * `ToolExecutionComponent` 要一个 TUI 与 cwd(它拿去解相对路径与图片);
 * `toolDefinition` 给 undefined 就走 pi 的兜底渲染 —— 对 read/grep/ls 这些
 * 内置工具,兜底恰恰就是主会话里看到的那个样子。
 */
function build(blocks: readonly ReplayBlock[], tui: any, cwd: string): Rendered[] {
	return blocks.map((block) => {
		if (block.kind === "user") {
			// 必须走 chrome.wrap:简报几乎全是中文,按码位切(`.slice` / 正则 `.{1,n}`)
			// 会差出一倍列宽,然后被 clip 咬成一行行 "…"(CLAUDE.md UI 第二坑)。
			return {
				block,
				render: (w: number) => wrap(block.text, Math.max(8, w - 2)).map((l) => `  ${l}`),
			};
		}
		if (block.kind === "assistant") {
			const c = new AssistantMessageComponent(block.message as never, false);
			return { block, render: (w: number) => c.render(w) };
		}
		const c = new ToolExecutionComponent(
			block.toolName,
			block.toolCallId,
			block.args,
			undefined,
			undefined,
			tui,
			cwd,
		);
		if (block.result) {
			c.updateResult(
				{
					content: block.result.content as never,
					details: block.result.details,
					isError: block.result.isError,
				},
				false,
			);
		}
		return {
			block,
			render: (w: number) => c.render(w),
			setExpanded: (on: boolean) => c.setExpanded(on),
		};
	});
}

/**
 * 打开回放页。
 *
 * 多路来源(scout 4 路)时 ←/→ 切换 —— 每一路自己一个会话文件,
 * 而 4 路扇出时人真正想问的是「S3 到底看了什么才敢这么说」。
 */
export async function openSessionReplay(
	ctx: any,
	sources: SessionReplaySource[],
	cwd: string,
	startIndex = 0,
): Promise<void> {
	const usable = sources.filter((s) => s.file && fs.existsSync(s.file));
	if (usable.length === 0) {
		ctx.ui?.notify?.("这次子 agent 没有留下会话记录(内存态会话或落盘失败)", "info");
		return;
	}
	if (!ctx.hasUI) {
		ctx.ui?.notify?.(`会话记录:${usable.map((s) => s.file).join(" ")}`, "info");
		return;
	}
	let which = Math.min(Math.max(0, startIndex), usable.length - 1);

	await ctx.ui.custom((tui: any, theme: LineTheme, _kb: unknown, done: (r: void) => void) => {
		let scroll = 0;
		let selected = 0;
		let loadedFor = -1;
		let items: Rendered[] = [];
		const expanded = new Set<string>();

		const load = () => {
			if (loadedFor === which) return;
			loadedFor = which;
			scroll = 0;
			selected = 0;
			let raw = "";
			try {
				raw = fs.readFileSync(usable[which].file, "utf8");
			} catch {
				raw = "";
			}
			items = build(toReplayBlocks(parseSessionJsonl(raw)), tui, cwd);
			for (const it of items) it.setExpanded?.(expanded.has(idOf(it)));
		};
		const idOf = (it: Rendered) => (it.block.kind === "tool" ? it.block.toolCallId : "");

		return {
			render: (w: number) => {
				load();
				const rows = Math.max(8, (Number(tui.terminal?.rows) || 24) - 4);
				// 每块先渲染,再按块加一条选中标记 —— 逐行标记会把工具块的
				// 内部缩进撕开(pi 的组件自己管左边距)。
				const out: string[] = [];
				const anchors: number[] = [];
				items.forEach((it, i) => {
					anchors.push(out.length);
					const mark = i === selected ? theme.fg("accent", "▸") : " ";
					const lines = it.render(w - 2);
					if (lines.length === 0) return;
					out.push(clip(`${mark} ${lines[0]}`, w));
					for (const l of lines.slice(1)) out.push(clip(`  ${l}`, w));
				});
				// 选中块的头一行必须留在窗口里,否则按半天上下键屏幕不动
				const anchor = anchors[selected] ?? 0;
				if (anchor < scroll) scroll = anchor;
				if (anchor > scroll + rows - 1) scroll = anchor - rows + 1;
				scroll = Math.max(0, Math.min(scroll, Math.max(0, out.length - rows)));
				const win = out.slice(scroll, scroll + rows);
				const tabs =
					usable.length > 1
						? usable
								.map((s, i) => (i === which ? theme.fg("accent", `[${s.label}]`) : theme.fg("dim", ` ${s.label} `)))
								.join("")
						: theme.fg("accent", usable[0].label);
				const head = clip(`${tabs}  ${theme.fg("dim", `${items.length} 块 · ${blockSummary(items[selected]?.block ?? { kind: "assistant", message: {} })}`)}`, w);
				const keys: [string, string][] = [
					["↑↓", "选块"],
					["↵", "展开"],
					...(usable.length > 1 ? ([["←→", "切路"]] as [string, string][]) : []),
					["Esc", "返回"],
				];
				return [
					head,
					...win,
					...(win.length < rows ? Array.from({ length: rows - win.length }, () => "") : []),
					hintBar(theme as never, w, keys, out.length > rows ? `${scroll + 1}-${Math.min(out.length, scroll + rows)}/${out.length}` : undefined),
				];
			},
			invalidate: () => {},
			handleInput: (data: string) => {
				if (matchesKey(data, Key.up)) {
					selected = Math.max(0, selected - 1);
					return tui.requestRender();
				}
				if (matchesKey(data, Key.down)) {
					selected = Math.min(items.length - 1, selected + 1);
					return tui.requestRender();
				}
				if (matchesKey(data, Key.left) && usable.length > 1) {
					which = (which - 1 + usable.length) % usable.length;
					return tui.requestRender();
				}
				if (matchesKey(data, Key.right) && usable.length > 1) {
					which = (which + 1) % usable.length;
					return tui.requestRender();
				}
				if (matchesKey(data, Key.enter)) {
					const it = items[selected];
					if (it?.setExpanded) {
						const id = idOf(it);
						const on = !expanded.has(id);
						if (on) expanded.add(id);
						else expanded.delete(id);
						it.setExpanded(on);
					}
					return tui.requestRender();
				}
				if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc) || matchesKey(data, "q")) {
					done(undefined);
				}
			},
		};
	});
}

/** 给非 TUI 场合(entry 卡片)用的一行摘要 */
export function replaySummary(file: string): string {
	try {
		const blocks = toReplayBlocks(parseSessionJsonl(fs.readFileSync(file, "utf8")));
		const tools = blocks.filter((b) => b.kind === "tool").length;
		return `${blocks.length} 块 · ${tools} 次工具调用`;
	} catch {
		return "会话记录不可读";
	}
}
