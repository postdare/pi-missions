import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { layout } from "../src/store/paths.ts";
import { openMissionsPanel, renderPanel } from "../src/ui/panel.ts";
import { applyTierIndicator, wrapGoal } from "../src/ui/tier-indicator.ts";
import { renderAutoCard } from "../src/ui/dashboard.ts";
import { renderAutoDetail } from "../src/ui/auto-detail.ts";

const colors = new Set(["accent", "border", "borderAccent", "borderMuted", "success", "error", "warning", "muted", "dim", "text"]);
const backgrounds = new Set(["selectedBg"]);
const strictTheme = {
	fg(color: string, text: string) { if (!colors.has(color)) throw new Error(`未知前景色:${color}`); return text; },
	bg(color: string, text: string) { if (!backgrounds.has(color)) throw new Error(`未知背景色:${color}`); return text; },
	bold: (text: string) => text,
};
const base = {
	theme: strictTheme, rows: 24, now: 0, page: "missions" as const, missions: [], filter: "", selected: 0,
	detail: false, roleIdx: 0, listScroll: 0, picking: null, models: null, logTail: [],
};

test("面板四个入口在严格主题和多宽度下均不越界，默认项是 auto", () => {
	for (const width of [40, 56, 80, 120]) {
		for (let tierIdx = 0; tierIdx < 4; tierIdx++) {
			const lines = renderPanel({ ...base, width, tierIdx }).lines;
			for (const line of lines) assert.ok(visibleWidth(line) <= Math.max(40, width));
			if (tierIdx === 0) assert.ok(lines.some((line) => stripTerminalSequences(line).includes("auto")));
		}
	}
});

async function selectAfter(rotations: number): Promise<string> {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-auto-panel-"));
	let selected = "";
	const ctx = {
		hasUI: true,
		ui: {
			notify: () => {},
			custom: async (factory: any) => {
				const tui = { terminal: { rows: 24 }, requestRender: () => {} };
				const component = factory(tui, strictTheme, {}, () => {});
				for (let i = 0; i < rotations; i++) component.handleInput("\x0c");
				component.handleInput("\r");
			},
		},
	};
	await openMissionsPanel(ctx, layout(cwd, "missions"), {
		onSelectTier: (tier) => { selected = tier; },
		onDetail: () => {},
	});
	return selected;
}

test("真实面板初始 Enter 选择 auto，Ctrl+L 可依次轮换四个入口", async () => {
	assert.deepEqual(await Promise.all([0, 1, 2, 3, 4].map(selectAfter)), ["auto", "quick", "standard", "complex", "auto"]);
});

test("auto 编辑器使用严格主题，标题、取消和输入包裹行为完整", () => {
	let factory: any;
	let cancelled = 0;
	const ctx = {
		hasUI: true,
		ui: {
			setEditorComponent: (value?: any) => { factory = value; }, setEditorText: () => {}, notify: () => {},
			theme: strictTheme,
		},
	};
	applyTierIndicator(ctx, "auto", () => { cancelled++; });
	const editor = factory({ terminal: { rows: 24 } }, { borderColor: (x: string) => x, selectList: {} }, { matches: () => false });
	for (const width of [40, 60, 100]) {
		const lines = editor.render(width);
		assert.ok(stripTerminalSequences(lines[0]).includes(" auto "));
		for (const line of lines) assert.equal(visibleWidth(line), width);
	}
	assert.equal(wrapGoal("修复问题", "auto"), "/mission new 修复问题");
	assert.equal(wrapGoal("普通聊天", null), "普通聊天");
	editor.handleInput("\x1b");
	assert.equal(cancelled, 1);
	assert.equal(factory, undefined);
});

const SNAPSHOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "__snapshots__", "auto-ui.txt");
test("auto 面板四种入口的文本观感与快照一致", () => {
	const current = Array.from({ length: 4 }, (_, tierIdx) => {
		const lines = renderPanel({ ...base, width: 76, tierIdx }).lines.map(stripTerminalSequences);
		return `── tierIdx=${tierIdx} ──\n${lines.join("\n")}`;
	}).join("\n\n") + "\n";
	if (process.env.UPDATE_SNAPSHOTS === "1") {
		fs.mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
		fs.writeFileSync(SNAPSHOT, current);
		return;
	}
	assert.equal(current, fs.readFileSync(SNAPSHOT, "utf8"), "auto UI 观感变化；确认后用 UPDATE_SNAPSHOTS=1 重生成");
});

test("auto 详情页完整显示目标、进度与取消入口，盒行不越界", () => {
	const live = {
		goal: "修复 auto 评估期间 slash 命令无响应并允许从常驻卡查看详情",
		startedAt: 0,
		timeoutMs: 180_000,
		progress: { reads: 7, activity: "读取 src/runtime.ts 的 auto 入场逻辑" },
	};
	for (const width of [40, 56, 80, 120]) {
		const lines = renderAutoDetail(strictTheme, live, 42_000, width);
		for (const line of lines) assert.ok(visibleWidth(line) <= width, `w=${width} 详情页越界`);
		for (const line of lines.slice(0, -1)) assert.equal(visibleWidth(line), width, `w=${width} 盒行没有对齐`);
		const text = stripTerminalSequences(lines.join("\n"));
		assert.match(text, /auto 选档详情/);
		assert.match(text, /目标/);
		assert.match(text, /7 次只读工具调用/);
		assert.match(text, /上限 3m0s/);
		assert.match(text, /mission abort/);
	}
});

test("auto 常驻卡:严格主题、任意宽度都是不越界的单行，锚永远留住", () => {
	const live = { goal: "修复 auto 交互", startedAt: 0, timeoutMs: 180_000, progress: { reads: 7, activity: "读 src/ui/board.ts" } };
	for (const width of [24, 40, 56, 80, 120, 200]) {
		const lines = renderAutoCard(strictTheme, live, 42_000, width);
		assert.equal(lines.length, 1, `w=${width} 不止一行 —— 常驻 chrome 的高度是永久成本`);
		assert.ok(visibleWidth(lines[0]) <= width, `w=${width} 越界会炸 TUI`);
		// 锚要回答"还活着吗 / 走了多久 / 上限多少",窄到 24 列也不能丢
		assert.match(stripTerminalSequences(lines[0]), /auto 选档 42s\/3m0s/, `w=${width} 丢了锚`);
	}
	// 宽度够时依次让出:在读哪儿 → 读了几次 → 怎么取消
	const wide = stripTerminalSequences(renderAutoCard(strictTheme, live, 42_000, 120)[0]);
	assert.match(wide, /读 src\/ui\/board\.ts/);
	assert.match(wide, /7 次读取/);
	assert.match(wide, /\/mission abort 取消/, "评估期间能中止这件事没有别的地方说");
	// 刚起步(还没读到东西)时不印 0 次读取,也不留空档
	const fresh = stripTerminalSequences(renderAutoCard(strictTheme, { ...live, progress: { reads: 0, activity: "" } }, 0, 120)[0]);
	assert.doesNotMatch(fresh, /0 次读取/);
	assert.match(fresh, /auto 选档 0ms\/3m0s/);
	// 常驻卡收不了按键 —— 别用选中光标去邀请一次按不动的上下键(renderWidgetCard 同一条规矩)
	assert.doesNotMatch(wide, /▸/);
});
