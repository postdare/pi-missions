import { test } from "node:test";
import assert from "node:assert/strict";
import {
	WIDGET_NAV_IDLE,
	classifyWidgetKey,
	decideWidgetNav,
	type WidgetNavInput,
	type WidgetNavState,
} from "../src/ui/widget-keys.ts";
import { boardOverlayNav, renderBoardOverlay } from "../src/ui/board-overlay.ts";
import { customUiOpen, onCustomUiClosed, wrapUiForBoard } from "../src/ui/custom-depth.ts";

const down = "\x1b[B";
const up = "\x1b[A";
const enter = "\r";
const esc = "\x1b";

const CARD: WidgetNavState = { focus: "card", selected: -1, scroll: 0 };

function input(over: Partial<WidgetNavInput> = {}): WidgetNavInput {
	return {
		key: "down",
		editorEmpty: true,
		customUiOpen: false,
		hasCard: true,
		boardActive: true,
		allowEscape: true,
		traceLen: 12,
		state: WIDGET_NAV_IDLE,
		...over,
	};
}

test("classifyWidgetKey 认出方向键和回车/Esc", () => {
	assert.equal(classifyWidgetKey(down), "down");
	assert.equal(classifyWidgetKey(up), "up");
	assert.equal(classifyWidgetKey(enter), "enter");
	assert.equal(classifyWidgetKey(esc), "escape");
	assert.equal(classifyWidgetKey("a"), "other");
	assert.equal(classifyWidgetKey("\t"), "other");
});

// ─────────────────────────── 三层守卫 ───────────────────────────

test("没有活跃 mission 就不介入,并把焦点清掉 —— 卡都不在,焦点无处可落", () => {
	const r = decideWidgetNav(input({ hasCard: false, boardActive: false, state: CARD }));
	assert.equal(r.consume, false);
	assert.deepEqual(r.state, WIDGET_NAV_IDLE);
});

test("custom UI 开着时不截 —— 评审页 / missions 面板的 ↓ 不是 widget 的", () => {
	const r = decideWidgetNav(input({ customUiOpen: true, state: CARD }));
	assert.equal(r.consume, false);
	assert.deepEqual(r.state, CARD, "焦点原样留着,不能被别的页顺手清掉");
});

test("输入框有字就放行 —— 人在打字,↓ 是编辑器的", () => {
	assert.equal(decideWidgetNav(input({ editorEmpty: false })).consume, false);
	assert.equal(
		decideWidgetNav(input({ editorEmpty: false, state: CARD })).consume,
		false,
		"焦点已经落下来也一样:有字就不截",
	);
});

// ─────────────────────────── 焦点链(输入框 ↔ 常驻卡) ───────────────────────────

test("焦点在输入框时只截 ↓ —— ↑ 是历史回溯,截了人就翻不到上一条命令", () => {
	assert.equal(decideWidgetNav(input({ key: "up" })).consume, false);
	assert.equal(decideWidgetNav(input({ key: "enter" })).consume, false, "↵ 是发消息");
	assert.equal(decideWidgetNav(input({ key: "escape" })).consume, false, "Esc 是中断");
	const r = decideWidgetNav(input({ key: "down" }));
	assert.equal(r.consume, true);
	assert.equal(r.state.focus, "card", "第一站是常驻状态卡");
	assert.equal(r.openBoard, false, "第一下 ↓ 只落焦点,不开 overlay");
});

test("焦点在卡上、没有子 agent 在跑时,↓ 停在卡上 —— 但照样吃掉,不许漏给编辑器翻历史", () => {
	const r = decideWidgetNav(input({ key: "down", boardActive: false, state: CARD }));
	assert.equal(r.consume, true);
	assert.equal(r.openBoard, false);
	assert.deepEqual(r.state, CARD);
});

test("卡上再按 ↓ 弹出 overlay 看板 —— 有子 agent 在跑才弹", () => {
	const r = decideWidgetNav(input({ key: "down", state: CARD }));
	assert.equal(r.consume, true);
	assert.equal(r.openBoard, true, "弹出 overlay 看板");
	assert.equal(r.openStatus, false);
	assert.equal(r.state.focus, "card", "焦点留在卡上:overlay 自己收键,关掉后回到卡");
	assert.equal(r.state.selected, -1, "overlay 展开后仍跟随最新一条");

	const idle = decideWidgetNav(input({ key: "down", boardActive: false, state: CARD }));
	assert.equal(idle.openBoard, false, "没有子 agent 在跑就不弹");
});

test("卡上 ↑ 回到输入框,之后 ↑ 必须重新变回历史回溯", () => {
	const toEditor = decideWidgetNav(input({ key: "up", state: CARD }));
	assert.equal(toEditor.consume, true);
	assert.deepEqual(toEditor.state, WIDGET_NAV_IDLE);
	assert.equal(decideWidgetNav(input({ key: "up", state: toEditor.state })).consume, false);
});

test("卡上 ↵ 开状态页,不开 overlay", () => {
	const r = decideWidgetNav(input({ key: "enter", state: CARD }));
	assert.equal(r.consume, true);
	assert.equal(r.openStatus, true);
	assert.equal(r.openBoard, false);
	assert.equal(r.state.focus, "card", "开完状态页焦点还在卡上");
});

test("Esc 收回输入框;宿主正忙时不截 Esc —— 那是中断,不是收起", () => {
	const r = decideWidgetNav(input({ key: "escape", state: CARD }));
	assert.equal(r.consume, true);
	assert.deepEqual(r.state, WIDGET_NAV_IDLE);

	const busy = decideWidgetNav(input({ key: "escape", allowEscape: false, state: CARD }));
	assert.equal(busy.consume, false);
	assert.equal(busy.state.focus, "card", "焦点不动");
});

test("对其它键放手 —— 字母要进输入框", () => {
	const r = decideWidgetNav(input({ key: "other", state: CARD }));
	assert.equal(r.consume, false);
	assert.equal(r.state.focus, "card");
});

// ─────────────────────────── overlay 看板(board-overlay) ───────────────────────────

test("overlay 内 ↑↓ 逐条选,边界(顶/底)不再越界,跟随态 ↑ 从最后一条起", () => {
	const d1 = boardOverlayNav("down", 12, { selected: -1 });
	assert.equal(d1.selected, 11, "跟随最新时 ↓ 钉在最后一条");
	const u1 = boardOverlayNav("up", 12, { selected: -1 });
	assert.equal(u1.selected, 10, "跟随最新时 ↑ 从最后一条往上");
	const u2 = boardOverlayNav("up", 12, { selected: 0 });
	assert.equal(u2.selected, 0, "到顶不再往上");
	const d2 = boardOverlayNav("down", 12, { selected: 11 });
	assert.equal(d2.selected, 11, "到底不再往下");
});

test("overlay 内 ↵ 开会话回放,Esc 收起,其它键放手;空轨迹不动作", () => {
	const ent = boardOverlayNav("enter", 12, { selected: 3 });
	assert.equal(ent.openReplay, true);
	assert.equal(ent.consume, true);
	assert.equal(boardOverlayNav("escape", 12, { selected: 3 }).consume, true, "Esc 收起");
	assert.equal(boardOverlayNav("other", 12, { selected: 3 }).consume, false, "字母不截");
	assert.equal(boardOverlayNav("enter", 0, { selected: -1 }).consume, false, "空轨迹 ↵ 不动作");
	assert.equal(boardOverlayNav("down", 0, { selected: -1 }).consume, false, "空轨迹 ↑↓ 不动作");
});

test("overlay 渲染:盒行可见宽度恰好等于 width,轨迹行数多时窗口收敛", () => {
	const t = {
		fg: (_c: string, s: string) => s,
		bg: (_c: string, s: string) => s,
	} as any;
	const view = {
		check: { verifier: { status: "running", trace: Array.from({ length: 20 }, (_, i) => `S${i} 读文件`) } },
		scout: null,
		selected: 18,
		scroll: 0,
		now: Date.now(),
		width: 60,
		rows: 24,
	} as any;
	const r = renderBoardOverlay(view, t);
	assert.ok(r.lines.length <= 24, "overlay 不超过终端高度");
	for (const line of r.lines) {
		const plain = line.replace(/\x1b\[[0-9;]*m/g, "");
		assert.ok(plain.length <= 60, `行宽越界: ${plain}`);
	}
	assert.ok(r.lines[0].includes("╭"), "有盒顶");
	assert.ok(r.lines[r.lines.length - 1].includes("Esc"), "底部提示条带 Esc 收起");
});

// ─────────────────────────── custom-depth(overlay 并存时守卫依然成立) ───────────────────────────

test("wrapUiForBoard 用深度计数标出 custom UI 是否开着", async () => {
	assert.equal(customUiOpen(), false);
	const ui: any = {
		custom: async () => {
			assert.equal(customUiOpen(), true, "await 期间必须算开着");
		},
		select: async () => "x",
		confirm: async () => true,
	};
	wrapUiForBoard(ui);
	wrapUiForBoard(ui);
	await ui.custom();
	assert.equal(customUiOpen(), false, "结束必须归零,包两次也不能泄漏");
	await ui.select();
	assert.equal(customUiOpen(), false);
});

test("onCustomUiClosed:只在最后一层关掉时响,嵌套的里层不算", async () => {
	const fired: string[] = [];
	const off = onCustomUiClosed(() => fired.push("closed"));
	const ui: any = {
		custom: async (inner?: () => Promise<unknown>) => {
			if (inner) await inner();
		},
		confirm: async () => true,
	};
	wrapUiForBoard(ui);

	// 嵌套:overlay 里再弹一个回放页 —— 里层关掉时守卫还该认为有页面开着
	await ui.custom(async () => {
		await ui.confirm();
		assert.deepEqual(fired, [], "里层关掉不算,外层还开着");
	});
	assert.deepEqual(fired, ["closed"], "外层关掉才响,而且只响一次");

	off();
	await ui.confirm();
	assert.deepEqual(fired, ["closed"], "退订之后不该再响");
});
