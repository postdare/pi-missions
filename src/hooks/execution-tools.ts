/** 覆盖内置可写工具的执行入口，不改 schema、结果和渲染契约。 */
import { createBashToolDefinition, createPowerShellToolDefinition, createEditToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Runtime } from "../runtime.ts";

export function registerExecutionTools(pi: any, runtime: (ctx: any) => Runtime): void {
	const factories = [createEditToolDefinition, createWriteToolDefinition, createBashToolDefinition, createPowerShellToolDefinition];
	for (const factory of factories) {
		const definition = factory(process.cwd());
		pi.registerTool({
			...definition,
			async execute(id: string, params: any, signal: any, update: any, ctx: any) {
				const rt = runtime(ctx);
				const tool = factory(ctx.cwd) as any;
				// 没有活动 mission 就不接管:这个扩展装在仓库里,普通会话也会走到这里,
				// 而排队只为委派/提交屏障存在 —— 无 mission 时排队等于白白掐掉 pi 的并行写。
				// 闸门本来也只在有 mission 时说话(Runtime.gate 无 active 直接放行),口径一致。
				if (!rt.active) return tool.execute(id, params, signal, update, ctx);
				return rt.executeMutation(definition.name, params, async () => {
					if (signal?.aborted) throw new Error("写操作已取消");
					const result = await tool.execute(id, params, signal, update, ctx);
					// 在释放执行屏障之前记账，避免 SUBMIT 越过尚未入账的 edit。
					await rt.onToolResult({ toolName: definition.name, input: params, isError: !!result?.isError }, ctx);
					rt.markAccounted(id);
					return result;
				});
			},
		});
	}
}
