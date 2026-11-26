// GitBackend：桌面端基于 git 命令的真实变更后端，实现 ChangeSource 接口。
// 取数零存储：全部来自 git log/status/show；未提交工作区变更并入「今天」。
// 仅桌面端（FileSystemAdapter）可用；无 git 或非仓库时由 main.ts 降级为 SnapshotBackend。

import { App, TFile, normalizePath } from "obsidian";
import type {
	ChangeSource,
	ChangeStatus,
	DayEntry,
	FileChange,
	FileHistory,
	FileVersion,
	StaleNote,
	StaleResult,
	StreakInfo,
	VaultFileState,
	VaultStateAtDate,
} from "../models";
import type { VaultChangelogSettings } from "../settings";
import { countWords } from "./diff";
import { GitRunner } from "./git-runner";
import { stampNewFileIfNeeded } from "./stamp";
import { periodSpan as periodSpanOf, type Period } from "../utils/period";
import { mergeSameDayFileChanges } from "../utils/agg";
import { swallow } from '../core/swallow'
import { buildCochangeIndexFromLog } from "../core/doc-neighborhood-build";

interface RawChange {
	path: string; // vault 相对
	status: ChangeStatus;
	addedLines: number;
	removedLines: number;
	timestamp: string;
	ref: string;
	author?: string;
}

/** 本地时区 ISO 时间戳（与 snapshot 后端 toDateKey 一致，避免跨午夜 UTC 边界同日划分偏差）。 */
function localNowISO(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}

/** 本地时区日期键（YYYY-MM-DD），与 snapshot 后端 toDateKey 一致。 */
function localDateKey(d: Date = new Date()): string {
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 把 git 字面日期（%aI 带时区）按 Obsidian 运行机器的本地时区归一化，使 committed 归日与 working/snapshot 一致。 */
function toLocalISO(iso: string): string {
	const d = new Date(iso);
	if (isNaN(d.getTime())) return iso;
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}

export class GitBackend implements ChangeSource {
	readonly type = "git" as const;

	private app: App;
	private settings: VaultChangelogSettings;
	private runner: GitRunner;

	// 缓存：commit 后失效。键为 month / `${month}|${day}|${statuses}` 等。
	private cache = new Map<string, unknown>();
	private cacheValid = false;
	// 字数缓存：键为 `<ref>:<repoPath>`（ref=WORKING/HEAD/<hash>），避免重复 git show
	private wordCache = new Map<string, number>();

	constructor(app: App, settings: VaultChangelogSettings, runner: GitRunner) {
		this.app = app;
		this.settings = settings;
		this.runner = runner;
	}

	async init(): Promise<void> {
		// runner.resolveRepo() 已由 main.ts 在实例化前完成；此处确认可用。
		if (!(await this.runner.resolveRepo())) {
			throw new Error("GitBackend 初始化失败：非 git 仓库");
		}
		this.cacheValid = true;
	}

	private invalidate(): void {
		this.cacheValid = false;
		this.cache.clear();
		this.wordCache.clear();
	}
	/** 失效全部取数缓存（working/committed/字数）。文件事件后由 main.ts 调用，
	 *  使未提交工作区变动（新建/编辑/删除）能实时反映到看板，而不必等到 commit。 */
	invalidateCache(): void {
		this.invalidate();
	}

	/** 新增文件自动可见时间戳（Step1.5）：Git 后端无 handleCreate 钩子，由 main.ts
	 *  在 vault「create」事件里调用。受「新建文件时写入可见日期标记」开关控制，且仅对受追踪扩展名生效。 */
	async stampNewFile(path: string): Promise<void> {
		if (!this.settings.stampNewFileMarker) return;
		if (!this.shouldTrack(path)) return;
		await stampNewFileIfNeeded(this.app, path);
	}

	private cached<T>(key: string, compute: () => Promise<T>): Promise<T> {
		if (this.cacheValid && this.cache.has(key)) {
			return Promise.resolve(this.cache.get(key) as T);
		}
		return compute().then((v) => {
			if (this.cacheValid) this.cache.set(key, v);
			return v;
		});
	}

	// ==================== 取数核心 ====================

	/** 读取某月的全部已提交变更（RawChange[]），按天聚合前统一计算。 */
	private async getCommittedChanges(month: string): Promise<RawChange[]> {
		const m = month.slice(0, 7); // YYYY-MM
		return this.cached(`committed:${m}`, () => this.fetchCommitted(m));
	}

	/** 归一化 git 重命名路径（"old => new" / "old -> new" → 新路径），并去除引号。 */
	private normalizePath(raw: string): string {
		let p = raw.trim();
		const i1 = p.indexOf(" => ");
		if (i1 >= 0) p = p.slice(i1 + 4);
		else {
			const i2 = p.indexOf(" -> ");
			if (i2 >= 0) p = p.slice(i2 + 4);
		}
		return p.replace(/^"|"$/g, "");
	}

	private async fetchCommitted(monthPrefix: string): Promise<RawChange[]> {
		// 两遍取数：name-status（状态/路径）+ numstat（行数），按 commit hash 关联。
		const scope = this.runner.scopePathspec;
		const ns = await this.runner.exec([
			"log",
			`--since=${monthPrefix}-01`,
			"--until",
			this.nextMonth(monthPrefix),
			"--name-status",
			"--pretty=format:__C__%H%x1f%aI%x1f%an",
			"--",
			scope,
		]);
		const num = await this.runner.exec([
			"log",
			`--since=${monthPrefix}-01`,
			"--until",
			this.nextMonth(monthPrefix),
			"--numstat",
			"--pretty=format:__C__%H",
			"--",
			scope,
		]);

		// 解析 name-status：commit -> 文件状态
		const statusByCommit = new Map<string, { path: string; status: ChangeStatus }[]>();
		let curHash = "";
		for (const raw of ns.stdout.split("\n")) {
			const line = raw.trimEnd();
			if (line.startsWith("__C__")) {
				curHash = line.slice(5);
				statusByCommit.set(curHash, []);
				continue;
			}
			if (!line) continue;
			const sp = line.indexOf("\t");
			if (sp < 0) continue;
			const code = line.slice(0, sp);
			const repoPath = line.slice(sp + 1);
			const vaultPath = this.runner.toVaultPath(repoPath);
			if (vaultPath === null) continue;
			let status: ChangeStatus;
			if (code.startsWith("A")) status = "added";
			else if (code.startsWith("D")) status = "deleted";
			else if (code.startsWith("R") || code.startsWith("C"))
				status = "renamed"; // 重命名 / 复制：文件级事件，不计字数增减
			else status = "modified";
			statusByCommit.get(curHash)!.push({ path: vaultPath, status });
		}

		// 解析 numstat：commit -> (path -> 行数)
		const numByCommit = new Map<string, Map<string, { add: number; del: number }>>();
		curHash = "";
		for (const raw of num.stdout.split("\n")) {
			const line = raw.trimEnd();
			if (line.startsWith("__C__")) {
				curHash = line.slice(5);
				numByCommit.set(curHash, new Map());
				continue;
			}
			if (!line) continue;
			const parts = line.split("\t");
			if (parts.length < 2) continue;
			const addRaw = parts[0];
			const delRaw = parts[1];
			const repoPath = parts.slice(2).join("\t");
			const vaultPath = this.runner.toVaultPath(repoPath);
			if (vaultPath === null) continue;
			const add = addRaw === "-" ? 0 : Number(addRaw) || 0;
			const del = delRaw === "-" ? 0 : Number(delRaw) || 0;
			numByCommit.get(curHash)!.set(vaultPath, { add, del });
		}

		// 合并 + 取 commit 元信息（author/date）
		const meta = await this.runner.exec([
			"log",
			`--since=${monthPrefix}-01`,
			"--until",
			this.nextMonth(monthPrefix),
			"--pretty=format:%H%x1f%aI%x1f%an",
			"--",
			scope,
		]);
		const metaMap = new Map<string, { date: string; author: string }>();
		for (const raw of meta.stdout.split("\n")) {
			const line = raw.trimEnd();
			if (!line) continue;
			const sp1 = line.indexOf("\x1f");
			const sp2 = line.indexOf("\x1f", sp1 + 1);
			if (sp1 < 0 || sp2 < 0) continue;
			const hash = line.slice(0, sp1);
		metaMap.set(hash, {
			date: toLocalISO(line.slice(sp1 + 1, sp2)),
			author: line.slice(sp2 + 1),
		});
		}

		const out: RawChange[] = [];
		for (const [hash, files] of statusByCommit) {
			const info = metaMap.get(hash);
			if (!info) continue;
			const nums = numByCommit.get(hash) ?? new Map();
			for (const f of files) {
				const n = nums.get(f.path) ?? { add: 0, del: 0 };
				out.push({
					path: this.normalizePath(f.path),
					status: f.status,
					addedLines: n.add,
					removedLines: n.del,
					timestamp: info.date,
					ref: hash,
					author: info.author,
				});
			}
		}
		return out;
	}

	/** 未提交工作区变更（含未追踪）。 */
	private async getWorkingChanges(): Promise<RawChange[]> {
		return this.cached("working", () => this.fetchWorking());
	}

	private async fetchWorking(): Promise<RawChange[]> {
		const scope = this.runner.scopePathspec;
		const status = await this.runner.exec(["status", "--porcelain", "--", scope]);
		const now = localNowISO();
		const out: RawChange[] = [];
		for (const raw of status.stdout.split("\n")) {
			const line = raw.trimEnd();
			if (line.length < 3) continue;
			const xy = line.slice(0, 2);
			// 工作区重命名（porcelain 用 " -> "）取新路径；否则取首个路径段
			const pathPart = line.slice(3).split("\t")[0];
			const repoPath = this.normalizePath(pathPart.trim());
			const vaultPath = this.runner.toVaultPath(repoPath);
			if (vaultPath === null || !this.shouldTrack(vaultPath)) continue;

			// 状态归类
			let status: ChangeStatus;
			if (xy[0] === "?" || xy[1] === "?") status = "added";
			else if (xy[0] === "A" || xy[1] === "A") status = "added";
			else if (xy[0] === "D" || xy[1] === "D") status = "deleted";
			else if (xy[0] === "R" || xy[1] === "R") status = "renamed"; // 工作区重命名
			else status = "modified";

			let addedLines = 0;
			let removedLines = 0;
			if (status === "deleted") {
				removedLines = await this.countDeletedLines(vaultPath);
			} else if (status === "added") {
				addedLines = await this.countCurrentLines(vaultPath);
			} else {
				const d = await this.runner.exec([
					"diff",
					"--numstat",
					"HEAD",
					"--",
					repoPath,
				]);
				for (const dl of d.stdout.split("\n")) {
					const parts = dl.split("\t");
					if (parts.length < 2) continue;
					addedLines += parts[0] === "-" ? 0 : Number(parts[0]) || 0;
					removedLines += parts[1] === "-" ? 0 : Number(parts[1]) || 0;
				}
			}
			out.push({
				path: vaultPath,
				status,
				addedLines,
				removedLines,
				timestamp: now,
				ref: "WORKING",
			});
		}
		return out;
	}

	private async countCurrentLines(vaultPath: string): Promise<number> {
		try {
			const content = await this.app.vault.adapter.read(normalizePath(vaultPath));
			return content.split("\n").length;
		} catch {
			return 0;
		}
	}

	private async countDeletedLines(vaultPath: string): Promise<number> {
		const repoPath = this.runner.toRepoPath(vaultPath);
		const r = await this.runner.exec(["show", `HEAD:${repoPath}`]);
		if (r.code !== 0) return 0;
		return r.stdout.split("\n").length;
	}

	/** 单文件某次变动的相对字数净变化（新增=+全文数；删除=-全文数；其余=本版-父版）。 */
	private async computeNetWords(c: RawChange): Promise<number> {
		// 重命名/复制是路径迁移，内容未变 → 净字数为 0，避免被误计为增/减
		if (c.status === "renamed") return 0;
		const cur = await this.wordsAtRef(c.ref, c.path);
		let prev = 0;
		if (c.ref === "WORKING") {
			prev = await this.wordsAtRef("HEAD", c.path);
		} else {
			const parent = await this.parentRef(c.ref);
			if (parent) prev = await this.wordsAtRef(parent, c.path);
		}
		return cur - prev;
	}

	/** 取某引用下某文件的字数；WORKING=当前工作区文件，HEAD=最近提交，hash=该提交版本。 */
	private async wordsAtRef(ref: string, vaultPath: string): Promise<number> {
		const repoPath = this.runner.toRepoPath(vaultPath);
		const key = `${ref}:${repoPath}`;
		if (this.wordCache.has(key)) return this.wordCache.get(key)!;
		let w = 0;
		if (ref === "WORKING") {
			try {
				w = countWords(
					await this.app.vault.adapter.read(normalizePath(vaultPath)),
				);
			} catch {
				w = 0;
			}
		} else if (ref === "HEAD" || ref === "") {
			const r = await this.runner.exec(["show", `HEAD:${repoPath}`]);
			if (r.code === 0) w = countWords(r.stdout);
		} else {
			const r = await this.runner.exec(["show", `${ref}:${repoPath}`]);
			if (r.code === 0) w = countWords(r.stdout);
		}
		this.wordCache.set(key, w);
		return w;
	}

	/** 取提交的父引用（无父则返回空串，视为「全文新增」）。 */
	private async parentRef(hash: string): Promise<string> {
		const r = await this.runner.exec(["rev-parse", `${hash}^`]);
		return r.code === 0 ? r.stdout.trim() : "";
	}

	// ==================== ChangeSource 读取接口 ====================

	async getMonthEntries(month: string): Promise<DayEntry[]> {
		return this.cached(`me:${month}`, () => this.computeMonthEntries(month));
	}

	private async computeMonthEntries(month: string): Promise<DayEntry[]> {
		const committed = await this.getCommittedChanges(month);
		const working = await this.getWorkingChanges();
		const map = new Map<string, DayEntry>();

		const ensure = (date: string): DayEntry => {
			let e = map.get(date);
			if (!e) {
				e = { date, totalChanges: 0, added: 0, modified: 0, deleted: 0, renamed: 0 };
				map.set(date, e);
			}
			return e;
		};

		for (const c of committed) {
			if (!this.shouldTrack(c.path)) continue;
			const date = c.timestamp.slice(0, 10);
			if (!date.startsWith(month)) continue;
			const e = ensure(date);
			e[c.status] += 1;
			e.totalChanges += 1;
		}
		for (const c of working) {
			if (!this.shouldTrack(c.path)) continue;
			const date = localDateKey();
			if (!date.startsWith(month)) continue;
			const e = ensure(date);
			e[c.status] += 1;
			e.totalChanges += 1;
		}

		return Array.from(map.values()).sort((a, b) => a.date.localeCompare(b.date));
	}

	async getFileChanges(opts: {
		month: string;
		day?: string;
		statuses?: ChangeStatus[];
	}): Promise<FileChange[]> {
		const key = `fc:${opts.month}|${opts.day ?? ""}|${(opts.statuses ?? []).join(",")}`;
		return this.cached(key, () => this.computeFileChanges(opts));
	}

	async queryChanges(
		period: Period,
		opts?: { statuses?: ChangeStatus[] },
	): Promise<FileChange[]> {
		// 统一周期查询：复用 getFileChanges 扫描覆盖的月份桶（带缓存），再按日期边界内存过滤。
		const span = periodSpanOf(period);
		const merged: FileChange[] = [];
		for (const m of span.months) {
			const part = await this.getFileChanges({ month: m, statuses: opts?.statuses });
			for (const c of part) {
				if (span.from && c.timestamp.slice(0, 10) < span.from) continue;
				if (span.to && c.timestamp.slice(0, 10) > span.to) continue;
				merged.push(c);
			}
		}
		merged.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
		return merged;
	}

	private async computeFileChanges(opts: {
		month: string;
		day?: string;
		statuses?: ChangeStatus[];
	}): Promise<FileChange[]> {
		const committed = await this.getCommittedChanges(opts.month);
		const working = await this.getWorkingChanges();
		const all = [...committed, ...working];
		// 为每条变更附带「单调递增版本号 Vn」（第几次改动），与快照后端 versionNo 对齐：
		// 通过 getFileHistory 取各文件完整版本链（已按 ref 缓存），按 ref 反查版本号。
		const verNoByPath = new Map<string, Map<string, number>>();
		const distinctPaths = [...new Set(all.map((c) => c.path))];
		const BATCH = 16;
		for (let i = 0; i < distinctPaths.length; i += BATCH) {
			const slice = distinctPaths.slice(i, i + BATCH);
			await Promise.all(
				slice.map(async (p) => {
					try {
						const h = await this.getFileHistory(p);
						if (h && h.versions.length) {
							const m = new Map<string, number>();
							for (const v of h.versions) {
								if (v.versionNo !== undefined) m.set(v.ref, v.versionNo);
							}
							verNoByPath.set(p, m);
						}
					} catch (e) {
					  /* 个别文件取历史失败则跳过，不阻断整体取数 */
					  swallow('backends/git-backend:silent', e)
					}
				}),
			);
		}
		const verNoOf = (path: string, ref: string): number | undefined =>
			verNoByPath.get(path)?.get(ref);
		const out: FileChange[] = [];
		for (const c of all) {
			if (!this.shouldTrack(c.path)) continue;
			const date = c.timestamp.slice(0, 10);
			if (!date.startsWith(opts.month)) continue;
			if (opts.day && date !== opts.day) continue;
			if (opts.statuses && !opts.statuses.includes(c.status)) continue;
		const fc: FileChange = {
			path: c.path,
			status: c.status,
			addedLines: c.addedLines,
			removedLines: c.removedLines,
			netWords: await this.computeNetWords(c),
			words: await this.wordsAtRef(c.ref, c.path),
			timestamp: c.timestamp,
			ref: c.ref,
			versionNo: verNoOf(c.path, c.ref),
		};
			if (c.author) fc.author = c.author;
			out.push(fc);
		}
		out.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
		// 同一文件同一天可能既有「重命名」又有「内容变动」→ 合并成一行，避免文档条重复 & 热力图重复计数
		return mergeSameDayFileChanges(out);
	}

	/**
	 * 局部关系·共变索引（3.0「局部关系」P2）：一次 git log 扫近 N 个月，
	 * 给出「同一次提交涉及哪些 vault 文件」。噪音过滤交给纯函数 buildCochangeIndexFromLog。
	 * 不复用按月 fetchCommitted——那会漏跨月共变且要拉 12 次全库 log（规格 §5.1）。
	 */
	async getCochangeIndex(opts?: {
		months?: number;
		maxFilesPerCommit?: number;
		minShared?: number;
	}): Promise<import("../core/doc-neighborhood-build").CochangeIndex | null> {
		if (!this.runner.isAvailable) return null;
		const months = opts?.months ?? 12;
		const maxFilesPerCommit = opts?.maxFilesPerCommit ?? 20;
		const key = `cochange:${months}:${maxFilesPerCommit}`;
		return this.cached(key, async () => {
			const since = new Date();
			since.setMonth(since.getMonth() - months);
			const sinceKey = `${since.getFullYear()}-${String(since.getMonth() + 1).padStart(2, "0")}-${String(since.getDate()).padStart(2, "0")}`;
			const scope = this.runner.scopePathspec;
			// 一次取全窗口：hash + 提交信息 + name-status；__C__ 分隔沿用 fetchCommitted 范式
			const r = await this.runner.exec([
				"log",
				`--since=${sinceKey}`,
				"--name-status",
				"--pretty=format:__C__%H%x1f%s",
				"--",
				scope,
			]);
			const headR = await this.runner.exec(["rev-parse", "HEAD"]);
			const head = headR.stdout.trim();

			const raw: Array<{ hash: string; paths: string[]; message: string }> = [];
			let cur: { hash: string; paths: string[]; message: string } | null = null;
			for (const rawLine of r.stdout.split("\n")) {
				const line = rawLine.trimEnd();
				if (line.startsWith("__C__")) {
					const body = line.slice(5);
					const sp = body.indexOf("\x1f");
					const hash = sp >= 0 ? body.slice(0, sp) : body;
					const message = sp >= 0 ? body.slice(sp + 1) : "";
					cur = { hash, paths: [], message };
					raw.push(cur);
					continue;
				}
				if (!line || !cur) continue;
				const tab = line.indexOf("\t");
				if (tab < 0) continue;
				const code = line.slice(0, tab);
				const rest = line.slice(tab + 1).trim();
				// 重命名 R100 old new：两段都记，前后路径都能连上（规格 §5.2）
				const fields = rest.split("\t").map((s) => s.trim()).filter(Boolean);
				for (const repoPath of fields) {
					const vaultPath = this.runner.toVaultPath(repoPath);
					if (vaultPath !== null && this.shouldTrack(vaultPath)) cur.paths.push(vaultPath);
				}
				void code; // 状态位不影响共变（删/增/改都算"同批出现"）
			}
			return buildCochangeIndexFromLog(raw, {
				maxFilesPerCommit,
				minShared: opts?.minShared,
				head,
				since: sinceKey,
			});
		});
	}

	async getFileHistory(path: string): Promise<FileHistory> {
		if (!this.shouldTrack(path)) {
			return { path, currentStatus: "modified", versions: [] };
		}
		const cacheKey = `hist:${path}`;
		if (this.cacheValid && this.cache.has(cacheKey)) {
			return this.cache.get(cacheKey) as FileHistory;
		}
		const history = await this.computeHistory(path);
		if (this.cacheValid) this.cache.set(cacheKey, history);
		return history;
	}

	private async computeHistory(path: string): Promise<FileHistory> {
		const repoPath = this.runner.toRepoPath(path);
		const scope = this.runner.scopePathspec;
		const log = await this.runner.exec([
			"log",
			"--follow",
			"--numstat",
			"--pretty=format:%H%x1f%aI%x1f%an%x1f%s",
			"--",
			repoPath,
		]);

		const versions: FileVersion[] = [];
		let curHash = "";
		let curMeta: { date: string; author: string; message: string } | null = null;
		let curPath = repoPath;
		for (const raw of log.stdout.split("\n")) {
			const line = raw.trimEnd();
			if (line.includes("\x1f")) {
				const [hash, date, author, message] = line.split("\x1f");
				curHash = hash;
				curMeta = { date, author, message };
				curPath = repoPath;
				continue;
			}
			if (!line) continue;
			// numstat 行：add\tdel\tpath（可能 rename:"old" => "new"）
			let p = line;
			if (p.includes(" => ")) {
				p = p.slice(p.lastIndexOf("=>") + 2).replace(/^\s*"?|"?\s*$/g, "");
			}
			const parts = p.split("\t");
			if (parts.length < 2) continue;
			const add = parts[0] === "-" ? 0 : Number(parts[0]) || 0;
			const del = parts[1] === "-" ? 0 : Number(parts[1]) || 0;
			if (!curMeta) continue;
			const content = await this.showContent(curHash, curPath);
			versions.push({
				ref: curHash,
				timestamp: curMeta.date,
				addedLines: add,
				removedLines: del,
				words: countWords(content),
				message: curMeta.message,
				author: curMeta.author,
			});
			curMeta = null;
		}

		// 未提交变更：WORKING 版本置于最前
		const working = await this.getWorkingChanges();
		const w = working.find((x) => x.path === path);
		if (w) {
			let words = 0;
			try {
				words = countWords(
					await this.app.vault.adapter.read(normalizePath(path)),
				);
			} catch {
				words = 0;
			}
			versions.unshift({
				ref: "WORKING",
				timestamp: w.timestamp,
				addedLines: w.addedLines,
				removedLines: w.removedLines,
				words,
				message: "未提交的工作区变更",
			});
		}

		// 当前状态：工作区有变更取 working.status，否则 modified
		const currentStatus: ChangeStatus = w ? w.status : "modified";
		// 最新在前：WORKING（若有）置顶，其余按提交时间倒序。
		// 与快照后端一致，供历史弹窗 diff 的 prev 取「相邻旧版本」。
		versions.sort((a, b) => {
			if (a.ref === "WORKING") return -1;
			if (b.ref === "WORKING") return 1;
			return b.timestamp.localeCompare(a.timestamp);
		});
		// 为每个真实提交分配单调递增版本号（最旧=1），语义=「第几次改动」，
		// 与快照后端的 maxVersionNo 对齐；WORKING（未提交工作区）不参与编号。
		let vn = 0;
		for (const v of [...versions].reverse()) {
			if (v.ref === "WORKING") continue;
			v.versionNo = ++vn;
		}
		return { path, currentStatus, versions };
	}

	async getFileContent(ref: string, path: string): Promise<string> {
		if (ref === "WORKING") {
			try {
				return await this.app.vault.adapter.read(normalizePath(path));
			} catch {
				return "";
			}
		}
		return this.showContent(ref, this.runner.toRepoPath(path));
	}

	async restoreVersion(ref: string, path: string): Promise<void> {
		if (ref === "WORKING") return;
		const content = await this.showContent(ref, this.runner.toRepoPath(path));
		const abs = normalizePath(path);
		const file = this.app.vault.getAbstractFileByPath(abs);
		if (file instanceof TFile) {
			await this.app.vault.modify(file, content);
		} else {
			await this.app.vault.adapter.write(abs, content);
		}
	}

	async commit(message: string): Promise<void> {
		if (!this.runner.isAvailable) return;
		// 只暂存本次实际有改动的文件，避免 `git add -- .` 把 .obsidian / .repo-dashboard 等无关目录一并提交、污染正式仓库。
		const working = await this.getWorkingChanges();
		const repoPaths = new Set<string>();
		for (const c of working) {
			const rp = this.runner.toRepoPath(c.path);
			if (rp) repoPaths.add(rp);
		}
		if (repoPaths.size > 0) {
			await this.runner.exec(["add", "--", ...repoPaths]);
		}
		const r = await this.runner.exec(["commit", "-m", message]);
		if (r.code !== 0 && !r.stderr.includes("nothing to commit")) {
			throw new Error("提交失败：" + r.stderr.trim());
		}
		this.invalidate();
	}

	async getWorkingCount(): Promise<number> {
		if (!this.runner.isAvailable) return 0;
		const w = await this.getWorkingChanges();
		// 去重：同一文件多状态只计一次
		return new Set(w.map((c) => c.path)).size;
	}

	/** 未提交文件预览（供发布流六·五展示暂存清单）。 */
	async getWorkingFiles(): Promise<RawChange[]> {
		return this.getWorkingChanges();
	}

	async push(): Promise<void> {
		if (!this.runner.isAvailable) return;
		const r = await this.runner.exec(["push"]);
		if (r.code !== 0) {
			// 无上游 / 无远端等情况，抛出供 UI 提示
			throw new Error(r.stderr.trim() || "推送失败");
		}
		this.invalidate();
	}

	// ==================== 工具方法 ====================

	private async showContent(ref: string, repoPath: string): Promise<string> {
		const r = await this.runner.exec(["show", `${ref}:${repoPath}`]);
		if (r.code !== 0) return "";
		return r.stdout;
	}

	private async safeRead(path: string): Promise<string> {
		try {
			return await this.app.vault.adapter.read(normalizePath(path));
		} catch {
			return "";
		}
	}

	private nextMonth(monthPrefix: string): string {
		const [y, m] = monthPrefix.split("-").map(Number);
		const ny = m === 12 ? y + 1 : y;
		const nm = m === 12 ? 1 : m + 1;
		return `${ny}-${String(nm).padStart(2, "0")}-01`;
	}

	private shouldTrack(path: string): boolean {
		const p = path.replace(/\\/g, "/");
		for (const folder of this.settings.ignoreFolders) {
			const f = folder.replace(/\\/g, "/").replace(/\/$/, "");
			if (p === f || p.startsWith(f + "/")) return false;
		}
		const ext = p.includes(".") ? p.split(".").pop()!.toLowerCase() : "";
		return this.settings.trackExtensions.map((e) => e.toLowerCase()).includes(ext);
	}

	// ==================== 时间旅行 / 陈旧提醒 / 写作打卡 ====================

	/** 时间旅行：取某日期（YYYY-MM-DD）结束时整个 vault 的文件状态。 */
	async getVaultStateAt(dateKey: string): Promise<VaultStateAtDate> {
		const scope = this.runner.scopePathspec;
		const r = await this.runner.exec([
			"log",
			`--before=${dateKey} 23:59:59`,
			"--name-status",
			// 显式开启重命名检测，不依赖用户本机的 diff.renames 配置；
			// 与快照后端「旧路径让位给新路径」的口径保持一致。
			"--find-renames",
			"--pretty=format:__C__%H",
			"--",
			scope,
		]);
		// git log 默认时间倒序：每个文件首次出现即「最接近该日的最新状态」
		const latest = new Map<string, { status: ChangeStatus; ref: string }>();
		let curHash = "";
		for (const raw of r.stdout.split("\n")) {
			const line = raw.trimEnd();
			if (line.startsWith("__C__")) {
				curHash = line.slice(5);
				continue;
			}
			if (!line) continue;
			const sp = line.indexOf("\t");
			if (sp < 0) continue;
			const code = line.slice(0, sp);
			// R/C 输出是「R100\t旧路径\t新路径」双路径，取最后一段才是当前（新）路径；
			// 只按第一个 tab 切会拿到「旧\t新」这种畸形串。
			const lastTab = line.lastIndexOf("\t");
			const repoPath = this.normalizePath(line.slice(lastTab + 1));
			const vaultPath = this.runner.toVaultPath(repoPath);
			if (vaultPath === null || !this.shouldTrack(vaultPath)) continue;
			let status: ChangeStatus;
			if (code.startsWith("A")) status = "added";
			else if (code.startsWith("D")) status = "deleted";
			else if (code.startsWith("R") || code.startsWith("C")) status = "renamed";
			else status = "modified";
			if (!latest.has(vaultPath)) latest.set(vaultPath, { status, ref: curHash });
		}
		const states: VaultFileState[] = [];
		for (const [path, v] of latest) {
			const existed = v.status !== "deleted";
			states.push({
				path,
				status: v.status,
				ref: existed ? v.ref : undefined,
				existedAtDate: existed,
			});
		}
		states.sort((a, b) => a.path.localeCompare(b.path));
		return { date: dateKey, states };
	}

	/** 扫描超过阈值天数未变动的笔记（基于 vault 文件 mtime）。 */
	async getStaleNotes(thresholdDays: number): Promise<StaleResult> {
		return this.cached(`sn:${thresholdDays}`, () => this.computeStaleNotes(thresholdDays));
	}

	private async computeStaleNotes(thresholdDays: number): Promise<StaleResult> {
		const now = Date.now();
		const notes: StaleNote[] = [];
		const files = this.app.vault.getFiles().filter((f) => this.shouldTrack(f.path));
		for (const f of files) {
			const stat = await this.app.vault.adapter.stat(normalizePath(f.path));
			if (!stat || !stat.mtime) continue;
			const daysSince = Math.floor((now - stat.mtime) / 86400000);
			if (daysSince > thresholdDays) {
				let words = 0;
				try {
					words = countWords(
						await this.app.vault.adapter.read(normalizePath(f.path)),
					);
				} catch (e) {
				  /* 忽略 */
				  swallow('backends/git-backend:silent', e)
				}
				notes.push({
					path: f.path,
					lastChange: new Date(stat.mtime).toISOString(),
					daysSince,
					words,
				});
			}
		}
		notes.sort((a, b) => b.daysSince - a.daysSince);
		return { thresholdDays, notes };
	}

	/** 写作打卡：从 git 提交历史按天去重计算连续/最长写作天数。 */
	async getStreak(): Promise<StreakInfo> {
		const scope = this.runner.scopePathspec;
		const r = await this.runner.exec([
			"log",
			"--pretty=%ad",
			"--date=short",
			"--",
			scope,
		]);
		const active = new Set<string>();
		for (const raw of r.stdout.split("\n")) {
			const d = raw.trim();
			if (d) active.add(d);
		}
		const sorted = Array.from(active).sort();
		let best = 0;
		let run = 0;
		let prev: string | null = null;
		for (const d of sorted) {
			if (prev && isNextDay(prev, d)) run++;
			else run = 1;
			best = Math.max(best, run);
			prev = d;
		}
		let current = 0;
		let cursor = todayKeyLocal();
		while (active.has(cursor)) {
			current++;
			cursor = prevDayKey(cursor);
		}
		return { current, best, activeDays: active.size };
	}
}

function isNextDay(prevKey: string, key: string): boolean {
	return prevDayKey(key) === prevKey;
}

function prevDayKey(key: string): string {
	const d = new Date(key + "T00:00:00");
	d.setDate(d.getDate() - 1);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

function todayKeyLocal(): string {
	const d = new Date();
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}
