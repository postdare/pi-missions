/**
 * pi-missions · roles/tool-label
 *
 * 子 agent 的工具调用 → 一句人话。scout 扇出与 auto 入场评估共用一份 ——
 * 两处显示的都是「它现在在读哪儿」,措辞分家只会让同一块常驻 chrome 上
 * 出现两种口径。纯函数,不 import pi。
 *
 * 只覆盖只读白名单(read/grep/find/ls)与两个结构化提交工具;其它一律回落成
 * 工具名本身 —— 编不出好话时说实话,比猜一句像样的强。
 */

/** 参数取值刻意宽松:不同 provider 的入参键名不完全一致(file_path / path) */
export function describeTool(name: string, args: any): string {
	const file = String(args?.file_path ?? args?.path ?? "").trim();
	if (name === "read") return file ? `读 ${file}` : "读文件";
	if (name === "grep") return `搜 ${String(args?.pattern ?? "").slice(0, 40) || "代码"}`;
	if (name === "find") return `找 ${String(args?.pattern ?? "").slice(0, 40) || "文件"}`;
	if (name === "ls") return file ? `列 ${file}` : "列目录";
	if (name === "mission_finding") return "提交结论";
	if (name === "mission_auto_assessment") return "提交依据";
	return name;
}
