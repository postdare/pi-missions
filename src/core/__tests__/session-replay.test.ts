import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
	blockSummary,
	parseSessionJsonl,
	toReplayBlocks,
	type ReplayEntry,
} from "../session-replay.ts";

/** 真实 jsonl 的形状:toolCallId 在**消息层**,不在 content 项上 */
const call = (id: string, name: string, args: unknown): ReplayEntry => ({
	type: "message",
	timestamp: "2026-09-05T16:00:00.000Z",
	message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] },
});
const result = (id: string, name: string, text: string, isError = false): ReplayEntry => ({
	type: "message",
	message: { role: "toolResult", toolCallId: id, toolName: name, content: text, isError },
});

test("工具调用与结果按 toolCallId 配对成一块", () => {
	const blocks = toReplayBlocks([
		call("c1", "read", { path: "a.go" }),
		result("c1", "read", "package a"),
	]);
	assert.equal(blocks.length, 1);
	assert.equal(blocks[0].kind, "tool");
	assert.equal(blocks[0].kind === "tool" && blocks[0].toolName, "read");
	assert.equal(blocks[0].kind === "tool" && blocks[0].result?.isError, false);
});

test("乱序到达也配得上 —— 结果晚于后续调用时不能错配", () => {
	const blocks = toReplayBlocks([
		call("c1", "read", { path: "a.go" }),
		call("c2", "grep", { pattern: "x" }),
		result("c2", "grep", "hit"),
		result("c1", "read", "package a"),
	]);
	const [first, second] = blocks;
	assert.equal(first.kind === "tool" && first.toolCallId, "c1");
	assert.match(String(first.kind === "tool" && (first.result?.content as any[])[0].text), /package a/);
	assert.match(String(second.kind === "tool" && (second.result?.content as any[])[0].text), /hit/);
});

test("配不上的孤儿结果被丢掉,不当成一块渲染", () => {
	// 会话正在写的时候最后一条常是半条;孤儿结果在回放里是纯噪音
	const blocks = toReplayBlocks([result("nope", "read", "x")]);
	assert.deepEqual(blocks, []);
});

test("同一条 assistant 消息里:先出文本块,再按顺序出工具块", () => {
	const blocks = toReplayBlocks([
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "先看两个文件" },
					{ type: "toolCall", id: "c1", name: "read", arguments: {} },
					{ type: "toolCall", id: "c2", name: "ls", arguments: {} },
				],
			},
		},
	]);
	assert.deepEqual(
		blocks.map((b) => b.kind),
		["assistant", "tool", "tool"],
	);
});

test("只有工具调用、没有文本时不产出空的模型回合块", () => {
	const blocks = toReplayBlocks([call("c1", "read", {})]);
	assert.deepEqual(
		blocks.map((b) => b.kind),
		["tool"],
	);
});

test("第一条 user 消息(简报)保留 —— 判读时最常问它被要求做什么", () => {
	const blocks = toReplayBlocks([
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "核验 AC1" }] } },
		call("c1", "read", {}),
	]);
	assert.equal(blocks[0].kind, "user");
	assert.equal(blocks[0].kind === "user" && blocks[0].text, "核验 AC1");
});

test("噪音条目不进回放:session 头 / model_change / thinking_level_change", () => {
	const blocks = toReplayBlocks([
		{ type: "session", version: 3 },
		{ type: "model_change", modelId: "x" },
		{ type: "thinking_level_change", thinkingLevel: "high" },
		call("c1", "read", {}),
	]);
	assert.equal(blocks.length, 1);
});

test("空白 user 消息不占一块", () => {
	const blocks = toReplayBlocks([
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "   " }] } },
	]);
	assert.deepEqual(blocks, []);
});

test("parseSessionJsonl 跳过半行,不整份放弃 —— 会话正在写时最后一行常是半条", () => {
	const raw = ['{"type":"session"}', '{"type":"message","message":{"role":"user","content":"hi"}}', '{"type":"mess'].join(
		"\n",
	);
	const entries = parseSessionJsonl(raw);
	assert.equal(entries.length, 2);
	assert.equal(toReplayBlocks(entries).length, 1);
});

test("失败的工具调用在摘要里可辨认", () => {
	const [ok] = toReplayBlocks([call("c1", "read", {}), result("c1", "read", "x")]);
	const [bad] = toReplayBlocks([call("c2", "read", {}), result("c2", "read", "boom", true)]);
	const [pending] = toReplayBlocks([call("c3", "read", {})]);
	assert.equal(blockSummary(ok), "read ✓");
	assert.equal(blockSummary(bad), "read ✗");
	assert.equal(blockSummary(pending), "read …");
});
