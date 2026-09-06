/**
 * 离线台架:不起 pi、不开 mission,直接把实现 worker 子 agent 跑起来看效果。
 *
 * 走的是**生产同一条路**:DelegationStore.prepare 铺私有副本 → runWorker(真 SDK 会话)
 * → DelegationStore.seal 封存候选。只差 Runtime 的状态机与 mission_integrate 发布。
 * 全程不写 --cwd 指向的仓库,产物落在 --out(默认扫进临时目录)。
 *
 *   node --experimental-strip-types scripts/try-worker.ts --list
 *   node --experimental-strip-types scripts/try-worker.ts \
 *     --cwd ~/Projects/todo-list --model postdare/deepseek-v4-flash \
 *     --item t1 --write internal/todo/todo.go \
 *     --task "给 Todo 加 Priority 字段(json:\"priority\"),值域 high/normal/low"
 *
 * 多个工作项重复 --item/--task/--write 三件套即可,按 WORKER_CONCURRENCY 并发。
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { WORKER_CONCURRENCY, type DelegationBatch, type WorkItem, type WorkerReceipt } from "../src/core/delegation.ts";
import { runWorker } from "../src/roles/worker.ts";
import { DelegationStore } from "../src/store/delegation.ts";

interface Args {
	cwd: string;
	model?: string;
	out: string;
	missionsDir: string;
	timeoutMs: number;
	thinking: string;
	list: boolean;
	items: WorkItem[];
}

function parse(argv: string[]): Args {
	const a: Args = {
		cwd: process.cwd(),
		out: path.join(os.tmpdir(), `try-worker-${Date.now()}`),
		missionsDir: "missions",
		timeoutMs: 900000,
		thinking: "medium",
		list: false,
		items: [],
	};
	let current: WorkItem | undefined;
	for (let i = 0; i < argv.length; i++) {
		const [flag, inline] = argv[i].includes("=") ? [argv[i].slice(0, argv[i].indexOf("=")), argv[i].slice(argv[i].indexOf("=") + 1)] : [argv[i], undefined];
		const next = () => inline ?? argv[++i];
		switch (flag) {
			case "--list": a.list = true; break;
			case "--cwd": a.cwd = path.resolve(next().replace(/^~/, os.homedir())); break;
			case "--model": a.model = next(); break;
			case "--out": a.out = path.resolve(next().replace(/^~/, os.homedir())); break;
			case "--missions-dir": a.missionsDir = next(); break;
			case "--timeout": a.timeoutMs = Number(next()) * 1000; break;
			case "--thinking": a.thinking = next(); break;
			case "--item":
				current = { id: next(), task: "", writePaths: [], acIds: [] };
				a.items.push(current);
				break;
			case "--task":
				if (!current) throw new Error("--task 必须跟在 --item 后面");
				current.task = next();
				break;
			case "--write":
				if (!current) throw new Error("--write 必须跟在 --item 后面");
				current.writePaths.push(next());
				break;
			default: throw new Error(`未知参数:${flag}`);
		}
	}
	return a;
}

async function registry(): Promise<ModelRegistry> {
	return new ModelRegistry(await ModelRuntime.create());
}

async function main(): Promise<void> {
	const a = parse(process.argv.slice(2));
	const reg = await registry();

	if (a.list) {
		const all = reg.getAvailable();
		console.log(`可用模型 ${all.length} 个(--model 用 provider/id):`);
		for (const m of all) console.log(`  ${m.provider}/${m.id}`);
		return;
	}

	if (!a.items.length) throw new Error("至少要一个 --item;用 --list 先看模型");
	for (const item of a.items) {
		if (!item.task.trim()) throw new Error(`工作项 ${item.id} 缺 --task`);
		if (!item.writePaths.length) throw new Error(`工作项 ${item.id} 缺 --write`);
	}

	const [provider, ...rest] = (a.model ?? "").split("/");
	const model = a.model ? reg.find(provider, rest.join("/")) : undefined;
	if (!model) throw new Error(`模型不可用:${a.model ?? "(未指定)"};用 --list 看有哪些`);

	const store = new DelegationStore(a.cwd, a.out, a.missionsDir);
	const batch: DelegationBatch = {
		id: crypto.randomUUID(), ownerToken: crypto.randomUUID(), taskId: "TRY", attempt: 0,
		generation: 1, baselineDigest: "", reason: "离线台架", items: a.items,
		status: "running", receipts: [], startedAt: Date.now(),
	};

	console.log(`仓库    ${a.cwd}`);
	console.log(`模型    ${model.provider}/${model.id} · thinking=${a.thinking}`);
	console.log(`产物    ${a.out}`);
	batch.baselineDigest = store.prepare(batch.id, a.items);
	const omitted = store.omitted(batch);
	console.log(`副本    ${a.items.length} 份,基准 ${batch.baselineDigest.slice(0, 12)},剔除 ${omitted.length} 个文件`);
	console.log(`并发    ${Math.min(a.items.length, WORKER_CONCURRENCY)} / ${a.items.length}\n`);

	const started = Date.now();
	const results: WorkerReceipt[] = new Array(a.items.length);
	let cursor = 0;
	await Promise.all(Array.from({ length: Math.min(WORKER_CONCURRENCY, a.items.length) }, async () => {
		while (cursor < a.items.length) {
			const index = cursor++;
			const item = a.items[index];
			const receipt = await runWorker({
				cwd: store.workspace(batch.id, item.id), missionsDir: a.missionsDir, item, model,
				thinking: a.thinking, timeoutMs: a.timeoutMs,
				brief: [
					"目标:离线台架验证委派通道",
					`工作项:${item.task}`,
					`只许写:${item.writePaths.join(", ")}`,
					`副本里没有的文件(二进制/链接/受保护路径,需要它们就交 blocked):${omitted.slice(0, 30).join(", ") || "无"}`,
					"需要更多权限或产品决策时交 blocked;不要运行测试或声称验收通过。",
				].join("\n"),
				onProgress: (activity) => console.log(`  [${item.id}] ${activity}`),
			});
			if (receipt.status === "produced") {
				try { Object.assign(receipt, store.seal(batch, item)); }
				catch (e) { receipt.status = "failed"; receipt.summary = `封存失败:${e}`; }
			}
			results[index] = receipt;
		}
	}));

	console.log(`\n=== 回执(${Math.round((Date.now() - started) / 1000)}s)===`);
	for (const r of results) {
		const u = r.usage;
		console.log(`\n[${r.id}] ${r.status} · ${r.model} · tok ${u.input + u.output}(in ${u.input} / out ${u.output})`);
		console.log(`  改动文件 ${r.files.length ? r.files.join(", ") : "(无)"}${r.artifactHash ? ` · 封存 ${r.artifactHash.slice(0, 12)}` : ""}`);
		console.log(`  ${r.summary.replace(/\n/g, "\n  ")}`);
	}

	console.log("\n=== 私有副本 diff(候选,尚未发布)===");
	for (const item of a.items) {
		const work = store.workspace(batch.id, item.id);
		for (const p of item.writePaths) {
			const before = path.join(a.cwd, p);
			const after = path.join(work, p);
			if (!fs.existsSync(after)) { console.log(`[${item.id}] ${p} 副本里不存在`); continue; }
			console.log(`\n--- [${item.id}] ${p}`);
			const { spawnSync } = await import("node:child_process");
			const d = spawnSync("git", ["diff", "--no-index", "--stat", "--", before, after], { encoding: "utf8" });
			console.log((d.stdout || "(无改动)").trim());
		}
	}
	console.log(`\n完整候选内容:${a.out}/${batch.id}/`);
}

main().catch((e) => { console.error(String(e?.stack ?? e)); process.exit(1); });
