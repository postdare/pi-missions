/**
 * pi-missions · ui/widget-keys
 *
 * 输入框**下方**常驻状态卡的焦点模型。子 agent 看板不再是常驻 widget
 * (改走 `ui/board-overlay.ts` 的 ↓ 弹出 / Esc 收起),这一层的职责只剩:
 *
 *   1. 守住「卡在不在、该不该截键」的三层守卫(没有 mission / 有 custom UI
 *      盖着 / 输入框有字,都放行 —— 拦错了就是输入框方向键失灵,和 ctrl+m
 *      劫持回车同级,CLAUDE.md「UI 层的四个坑」第四条);
 *   2. 焦点 none ↔ card 两层:↓ 落到卡(卡上有子 agent 在跑时再按 ↓ 弹
 *      overlay 看板)、↵ 开状态页、Esc/↑ 收回输入框。
 *
 * 按键只能靠 `onTerminalInput` 在编辑器之前截,焦点链的判定全在这个
 * 纯函数里,有单测;`runtime.ts` 只负责采输入、执行结果。
 *
 * **↑ 只在焦点已经落下来之后才截。** 空输入框按 ↑ 是 pi 的历史回溯,焦点还在
 * none 时截了它,人就再也翻不到上一条命令 —— 这条有单测卡着,别为了"对称"去掉。
 * 同理 Esc:宿主正忙时(扇出堵在工具调用上)Esc 是中断,不能截。
 */
import { Key, matchesKey } from "@earendil-works/pi-tui";
import { boardScrollFor } from "./board.ts";

export type WidgetNavKey = "up" | "down" | "enter" | "escape" | "other";

/** 焦点落在哪一层。none = 还在输入框,widget 不接管任何键 */
export type WidgetFocus = "none" | "card";

export interface WidgetNavState {
	focus: WidgetFocus;
	/** overlay 看板展开时选中第几条轨迹(0 基);-1 = 跟随最新一条 */
	selected: number;
	/** overlay 看板的滚动偏移 */
	scroll: number;
}

export const WIDGET_NAV_IDLE: WidgetNavState = { focus: "none", selected: -1, scroll: 0 };

export interface WidgetNavInput {
	key: WidgetNavKey;
	editorEmpty: boolean;
	customUiOpen: boolean;
	/** 有活跃 mission —— 常驻卡在,焦点可以落到它上面 */
	hasCard: boolean;
	/** 有子 agent 在跑 —— ↓ 能从卡上弹 overlay 看板 */
	boardActive: boolean;
	/** 宿主正忙时(scout 堵在工具调用里)不截 Esc —— 那是中断 */
	allowEscape: boolean;
	traceLen: number;
	state: WidgetNavState;
}

export interface WidgetNavResult {
	consume: boolean;
	state: WidgetNavState;
	/** 打开 overlay 看板(↓ 从常驻卡上再按一下) */
	openBoard: boolean;
	/** 打开 /mission status */
	openStatus: boolean;
}

export function classifyWidgetKey(data: string): WidgetNavKey {
	if (matchesKey(data, Key.down)) return "down";
	if (matchesKey(data, Key.up)) return "up";
	if (matchesKey(data, Key.enter) || matchesKey(data, Key.return)) return "enter";
	if (matchesKey(data, Key.escape) || matchesKey(data, Key.esc)) return "escape";
	return "other";
}

export function decideWidgetNav(i: WidgetNavInput): WidgetNavResult {
	const at = (state: WidgetNavState, consume = true): WidgetNavResult => ({
		consume,
		state,
		openBoard: false,
		openStatus: false,
	});
	const card: WidgetNavState = { ...WIDGET_NAV_IDLE, focus: "card" };

	// ① 卡都不在了(mission 跑完/没有活跃 mission):焦点无处可落,清掉
	if (!i.hasCard) return at(WIDGET_NAV_IDLE, false);

	// ② / ③
	if (i.customUiOpen) return at(i.state, false);
	if (!i.editorEmpty) return at(i.state, false);
	if (i.key === "other") return at(i.state, false);

	// 焦点还在输入框:只认 ↓。↑ 是历史回溯,↵ 是发消息,Esc 是中断 —— 都不是我们的。
	if (i.state.focus === "none") return i.key === "down" ? at(card) : at(i.state, false);

	// focus === "card"
	switch (i.key) {
		case "down":
			// 有子 agent 在跑就弹 overlay 看板;没有就停在卡上 —— 照样吃掉这一下,
			// 不然 ↓ 会漏给编辑器,人会看到焦点还在卡上却翻了历史。
			if (i.boardActive) {
				return {
					consume: true,
					state: { focus: "card", selected: -1, scroll: boardScrollFor(i.traceLen, -1, 0) },
					openBoard: true,
					openStatus: false,
				};
			}
			return at(i.state);
		case "up":
			return at(WIDGET_NAV_IDLE);
		case "enter":
			return { consume: true, state: i.state, openBoard: false, openStatus: true };
		case "escape":
			return i.allowEscape ? at(WIDGET_NAV_IDLE) : at(i.state, false);
	}
	return at(i.state, false);
}
