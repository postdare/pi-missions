/** 宿主独占的源码副本、候选封存与可恢复发布。没有 git checkout/stash，也不执行模型命令。 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { delegationPathError, publicationState, type DelegationBatch, type WorkItem } from "../core/delegation.ts";

const FILE_LIMIT = 1024 * 1024;
const TOTAL_LIMIT = 20 * FILE_LIMIT;
const COUNT_LIMIT = 5000;
export const digest = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
interface SourceFile { content: string; mode: number }
interface Manifest { files: Record<string, SourceFile>; omitted: string[] }
interface Change { path: string; before: string | null; content: string; mode: number }
interface Journal { batchId: string; baselineDigest: string; accept: string[]; changes: Change[] }

/** 不跟随任何路径段的链接；根目录由宿主分配，不接收模型指定的根。 */
export function confinedPath(root: string, relative: string): string {
	if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).some((s) => !s || s === "." || s === "..") || /[\\\x00-\x1f]/.test(relative)) throw new Error(`非法相对路径:${relative}`);
	const base = fs.realpathSync(root);
	let cursor = base;
	for (const part of relative.split("/")) {
		cursor = path.join(cursor, part);
		try {
			const stat = fs.lstatSync(cursor);
			if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new Error(`不支持链接或特殊文件:${relative}`);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
		}
	}
	return cursor;
}
function textFile(file: string): SourceFile | null {
	if (!fs.existsSync(file)) return null;
	const stat = fs.lstatSync(file);
	if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1 || stat.size > FILE_LIMIT) throw new Error(`不是受支持的普通文本文件:${file}`);
	const bytes = fs.readFileSync(file);
	if (bytes.includes(0)) throw new Error(`二进制文件不可委派:${file}`);
	const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	return { content, mode: stat.mode & 0o777 };
}
function fileHash(value: SourceFile | null): string | null {
	return value ? digest(`${value.mode}\0${value.content}`) : null;
}
function atomic(file: string, content: string, mode = 0o600): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = path.join(path.dirname(file), `.mission-publish-${randomUUID()}`);
	const fd = fs.openSync(tmp, "wx", mode);
	try { fs.writeFileSync(fd, content, "utf8"); fs.fchmodSync(fd, mode); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
	fs.renameSync(tmp, file);
}

export class DelegationStore {
	readonly cwd: string;
	readonly root: string;
	readonly missionsDir: string;
	constructor(cwd: string, root: string, missionsDir: string) {
		this.cwd = cwd;
		this.root = root;
		this.missionsDir = missionsDir;
	}
	private directory(id: string): string {
		if (!/^[a-zA-Z0-9-]{1,80}$/.test(id)) throw new Error("非法批次 id");
		fs.mkdirSync(this.root, { recursive: true });
		return confinedPath(this.root, id);
	}
	workspace(id: string, item: string): string {
		if (!/^[a-zA-Z0-9_-]{1,40}$/.test(item)) throw new Error("非法工作项 id");
		return confinedPath(this.directory(id), `work/${item}`);
	}
	private inventory(): Manifest {
		const names = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: this.cwd, maxBuffer: 8 * 1024 * 1024, timeout: 10000 }).toString().split("\0").filter(Boolean);
		const files: Record<string, SourceFile> = Object.create(null);
		const omitted: string[] = [];
		const aliases = new Set<string>();
		const mission = this.missionsDir.toLowerCase().replace(/\\/g, "/").replace(/\/$/, "");
		let bytes = 0;
		for (const name of [...new Set(names)].sort()) {
			if (delegationPathError(name, this.missionsDir)) {
				// 被策略排除的文件必须让 worker 知道。静默跳过等于给它一个凭空少了文件的
				// 仓库副本,它会以为那些代码不存在。运行件除外 —— 那是宿主自己的东西。
				const lower = name.toLowerCase();
				if (lower !== mission && !lower.startsWith(`${mission}/`)) omitted.push(name);
				continue;
			}
			if (aliases.has(name.toLowerCase())) throw new Error(`大小写路径冲突:${name}`);
			aliases.add(name.toLowerCase());
			try {
				const value = textFile(confinedPath(this.cwd, name));
				if (!value) continue;
				files[name] = value;
				bytes += Buffer.byteLength(value.content);
			} catch { omitted.push(name); }
			if (bytes > TOTAL_LIMIT || Object.keys(files).length > COUNT_LIMIT) throw new Error("源码快照超过 20MB/5000 文件上限，请缩小任务或自行执行");
		}
		return { files, omitted };
	}
	prepare(id: string, items: WorkItem[]): string {
		const dir = this.directory(id);
		if (fs.existsSync(dir)) throw new Error("委派产物目录已存在");
		const manifest = this.inventory();
		if (digest(JSON.stringify(this.inventory())) !== digest(JSON.stringify(manifest))) throw new Error("捕获期间工作区变化，请重试");
		for (const item of items) for (const p of item.writePaths) {
			if (delegationPathError(p, this.missionsDir)) throw new Error(`禁止的写路径:${p}`);
			// ignored 文件即使未进快照也不能当作不存在覆盖。
			const current = textFile(confinedPath(this.cwd, p));
			if (current && !manifest.files[p]) throw new Error(`写路径未纳入基准:${p}`);
		}
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const serialized = JSON.stringify(manifest);
		atomic(path.join(dir, "baseline.json"), serialized);
		for (const item of items) {
			const work = this.workspace(id, item.id);
			fs.mkdirSync(work, { recursive: true });
			for (const [p, value] of Object.entries(manifest.files)) atomic(confinedPath(work, p), value.content, value.mode);
		}
		return digest(serialized);
	}
	private manifest(batch: DelegationBatch): Manifest {
		const raw = fs.readFileSync(confinedPath(this.directory(batch.id), "baseline.json"), "utf8");
		if (digest(raw) !== batch.baselineDigest) throw new Error("委派基准 hash 不一致");
		return JSON.parse(raw);
	}
	omitted(batch: DelegationBatch): string[] { return this.manifest(batch).omitted; }
	seal(batch: DelegationBatch, item: WorkItem): { files: string[]; artifactHash: string } {
		const manifest = this.manifest(batch);
		const changes: Change[] = [];
		for (const p of item.writePaths) {
			const value = textFile(confinedPath(this.workspace(batch.id, item.id), p));
			const before = manifest.files[p] ?? null;
			if (!value && before) throw new Error("worker 不支持删除文件");
			if (!value || fileHash(value) === fileHash(before)) continue;
			if (before && value.mode !== before.mode) throw new Error("worker 不支持修改文件 mode");
			changes.push({ path: p, before: fileHash(before), content: value.content, mode: before?.mode ?? 0o644 });
		}
		const raw = JSON.stringify(changes);
		atomic(confinedPath(this.directory(batch.id), `${item.id}.json`), raw);
		return { files: changes.map((c) => c.path), artifactHash: digest(raw) };
	}
	private changes(batch: DelegationBatch, accept: string[]): Change[] {
		return accept.flatMap((id) => {
			const r = batch.receipts.find((r) => r.id === id && r.status === "produced");
			if (!r?.artifactHash) throw new Error("缺少封存产物");
			const raw = fs.readFileSync(confinedPath(this.directory(batch.id), `${id}.json`), "utf8");
			if (digest(raw) !== r.artifactHash) throw new Error("候选产物 hash 不一致");
			const changes: Change[] = JSON.parse(raw);
			if (JSON.stringify(changes.map((c) => c.path)) !== JSON.stringify(r.files)) throw new Error("产物文件清单不一致");
			return changes;
		});
	}
	/** 先写 journal，随后状态机进入 integrating；尚未发布时失败也能安全重试。 */
	stage(batch: DelegationBatch, accept: string[]): void {
		// 只校验真正要覆盖的那几个目标。拿"全仓逐字节相等"当放行条件，一次外部编辑器
		// 保存、一份没 ignore 的构建产物就能作废整批候选，而 attempt 的 worker 额度已经烧掉了；
		// 无关文件的漂移是接缝问题，归主执行者集成后自测，不是发布安全问题。
		this.manifest(batch); // 基准件自身未被篡改
		const changes = this.changes(batch, accept);
		for (const c of changes) {
			if (fileHash(textFile(confinedPath(this.cwd, c.path))) !== c.before) throw new Error(`发布目标已变化:${c.path}`);
		}
		atomic(confinedPath(this.directory(batch.id), "journal.json"), JSON.stringify({ batchId: batch.id, baselineDigest: batch.baselineDigest, accept, changes } satisfies Journal));
	}
	/** 可重放；fault 接缝用于模拟每个 rename 后突然断电。 */
	publish(batch: DelegationBatch, fault?: (index: number) => void): string[] {
		const raw = fs.readFileSync(confinedPath(this.directory(batch.id), "journal.json"), "utf8");
		const journal: Journal = JSON.parse(raw);
		const changes = this.changes(batch, batch.accepted ?? []);
		if (journal.batchId !== batch.id || journal.baselineDigest !== batch.baselineDigest || JSON.stringify(journal.accept) !== JSON.stringify(batch.accepted) || JSON.stringify(journal.changes) !== JSON.stringify(changes)) throw new Error("发布 journal 与已批准产物不匹配");
		// 任一目标未知，整次恢复不再写入其他文件。
		for (const c of changes) {
			const actual = fileHash(textFile(confinedPath(this.cwd, c.path)));
			if (publicationState(actual, c.before, fileHash(c)!) === "conflict") throw new Error(`发布恢复遇到未知修改:${c.path}，保留 journal 等待人工处理`);
		}
		changes.forEach((c, i) => {
			const target = confinedPath(this.cwd, c.path);
			if (fileHash(textFile(target)) !== fileHash(c)) atomic(target, c.content, c.mode);
			fault?.(i);
		});
		return changes.map((c) => c.path);
	}
}
