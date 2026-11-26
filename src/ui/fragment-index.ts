// 跨文档「片段级」重复索引的管理器（IO + 调度）。纯算法在 `core/fragment-index.ts`。
// ------------------------------------------------------------------
// v5 性能与体积纪律（用户核心诉求）：
//   ① **不存正文**：索引里只有「指纹 + 位置」，原文按需从源文件截取并缓存（只缓存真正成组的）。
//   ② **只分组一次**：分组是 O(片段总数)，原先每扫完一批就重建一次 → 近似平方级；现在只在最后做一次。
//   ③ **落盘紧凑索引**：重启后直接读盘，只重算 mtime 变过的文件（首次全量、之后增量）。
//   ④ **早退**：原文长度不够就不做归一化（归一化是最贵的一步）。
//   ⑤ **上限护栏**：单文件 >300KB 跳过；总片段数超 MAX_TOTAL_ITEMS 就停止收录并标记 truncated。
// 只读：不改动任何笔记。
import { Notice, TFile } from "obsidian";
import type VaultChangelog from "../main";
import {
	extractFileFragments,
	groupFragments,
	type FragFileIndex,
	type FragGroup,
	type FragItem,
	type FragLoc,
} from "../core/fragment-index";
import { anchorAtEndOf } from "../core/block-ref";
import {
	applyFragEdits,
	locStillMatches,
	makeAnchorId,
	planFragmentLink,
	type FragLinkEdit,
	type FragLinkPlan,
} from "../core/frag-link";
import { confirmAction } from "./confirm";
import { refreshBlockRefFiles, saveBlockRefSnapshot } from "./block-ref-inline";
import {
	extractNearFrags,
	findNearGroups,
	type FragNearGroup,
	type NearFrag,
} from "../core/frag-near";
import { swallow } from '../core/swallow'

import { withFileWriteLock } from '../core/fileLock'
/** 并发读文件数（再高会挤占主线程，大库反而更卡）。 */
const CONCURRENCY = 8;
/** 单文件体积上限：超过就整篇跳过（与「本文重复」同口径）。 */
const MAX_BYTES = 300 * 1024;
/** 索引总片段数上限：防超大库把内存 / 磁盘吃满。 */
const MAX_TOTAL_ITEMS = 200_000;
/** 「相似」结果最多返回多少组（用户明确不要天量；配合"每段只留最佳搭档"双重限流）。 */
const FRAG_NEAR_MAX_GROUPS = 200;
/** 落盘位置（沿用插件既有缓存目录）。 */
const INDEX_PATH = ".repo-dashboard/fragment-index.json";
/**
 * 落盘格式版本：结构 / 口径一变就作废旧缓存，避免读到错位数据。
 * v2 = 口径变化（2026-10-13 双链不再参与判重）——旧索引的 hash 按旧口径算，
 * 不升版本会让「增量更新」永远识别不出口径差异，用户关了开关也看不到变化。
 * v3 = 口径变化（2026-10-16 标题行不参与判重，默认开）——同理，
 * 老用户磁盘上的索引仍按旧口径含标题，必须作废一次重建，否则"避让大纲"要等到下次全量重建才生效。
 */
const INDEX_VERSION = 3;
/** 预览缓存上限（只缓存"真正成组"的片段，量不大）。 */
const MAX_PREVIEWS = 500;
/** 预览最长多少字（列表一行，超了就省略号）。 */
const PREVIEW_CHARS = 120;

/** 落盘形态：紧凑数组 [hash, from, to, line]，不用对象键名展开（省体积）。 */
type StoredFrag = [string, number, number, number];
interface StoredFile {
	m: number;
	f: StoredFrag[];
}
interface Stored {
	version: number;
	files: Record<string, StoredFile>;
}

export interface FragProgress {
	done: number;
	total: number;
}

export class FragmentIndexManager {
	private files = new Map<string, FragFileIndex>();
	private groups: FragGroup[] | null = null;
	private previews = new Map<string, string>();
	private itemCount = 0;
	private gen = 0;
	private busy = false;
	private built = false;
	private loaded = false;
	private truncated = false;
	/** 引用化正在跑（防重入，见 applyFragmentLink）。 */
	private linking = false;

	constructor(private plugin: VaultChangelog) {}

	get isBuilt(): boolean {
		return this.built;
	}
	get isBusy(): boolean {
		return this.busy;
	}
	/** 是否因规模上限而停止收录（结果仍有效，只是不全）。 */
	get isTruncated(): boolean {
		return this.truncated;
	}
	/** 索引里收录的片段总数（用于展示规模，不是磁盘体积）。 */
	get size(): number {
		return this.itemCount;
	}

	private minLength(): number {
		const v = this.plugin.settings.docDupMinLength;
		return Number.isFinite(v) && v > 0 ? Math.floor(v) : 20;
	}

	/** 双链是否不参与判重（默认 true；设置里可关）。 */
	private ignoreLinks(): boolean {
		return this.plugin.settings.docDupIgnoreLinks !== false;
	}

	/** 标题行是否不参与判重（默认 true，用户 2026-10-16「忽略大纲」）。 */
	private ignoreHeadings(): boolean {
		return this.plugin.settings.docDupIgnoreHeadings !== false;
	}

	/** 相似判定的相似度阈值（默认 0.92）。 */
	nearThreshold(): number {
		const v = this.plugin.settings.fragNearThreshold;
		return typeof v === "number" && v >= 0.8 && v <= 0.99 ? v : 0.92;
	}

	/** 相似判定的最小长度（默认 40）。 */
	nearMinLength(): number {
		const v = this.plugin.settings.fragNearMinLength;
		return typeof v === "number" && v >= 20 && v <= 400 ? Math.floor(v) : 40;
	}

	private targets(): TFile[] {
		return this.plugin.app.vault.getMarkdownFiles().filter((f) => f.stat.size <= MAX_BYTES);
	}

	// ───────────────────── 落盘（紧凑索引）─────────────────────

	/** 载入磁盘索引；版本不符 / 损坏 / 读不到 → 静默退回重算。 */
	async load(): Promise<void> {
		if (this.loaded) return;
		this.loaded = true;
		try {
			const ad = this.plugin.app.vault.adapter;
			if (!(await ad.exists(INDEX_PATH))) return;
			const data = JSON.parse(await ad.read(INDEX_PATH)) as Stored;
			if (!data || data.version !== INDEX_VERSION || !data.files) return;
			for (const [path, f] of Object.entries(data.files)) {
				if (!f || typeof f.m !== "number" || !Array.isArray(f.f)) continue;
				const items: FragItem[] = [];
				for (const t of f.f) {
					if (!Array.isArray(t) || t.length < 4) continue;
					items.push({
						hash: String(t[0]),
						from: Number(t[1]),
						to: Number(t[2]),
						line: Number(t[3]),
					});
				}
				this.setFile(path, f.m, items);
			}
		} catch (e) {
		  /* 坏缓存不致命：清空后由 ensureBuilt 重算 */
		  swallow('ui/fragment-index:silent', e)
		}
	}

	private async persist(): Promise<void> {
		try {
			const ad = this.plugin.app.vault.adapter;
			const out: Record<string, StoredFile> = {};
			for (const [path, f] of this.files) {
				out[path] = { m: f.mtime, f: f.items.map((i) => [i.hash, i.from, i.to, i.line]) };
			}
			await ad.mkdir(".repo-dashboard").catch(() => undefined);
			await ad.write(INDEX_PATH, JSON.stringify({ version: INDEX_VERSION, files: out } as Stored));
		} catch (e) {
		  /* 落盘失败不影响内存里的索引 */
		  swallow('ui/fragment-index:silent', e)
		}
	}

	/** 写一条文件索引，并让分组缓存失效。 */
	private setFile(path: string, mtime: number, items: FragItem[]): void {
		const old = this.files.get(path);
		this.itemCount -= old?.items.length ?? 0;
		this.files.set(path, { path, mtime, items });
		this.itemCount += items.length;
		this.groups = null; // 脏标记：下次 all() 才真正重算
	}

	private drop(path: string): void {
		const old = this.files.get(path);
		if (!old) return;
		this.files.delete(path);
		this.itemCount -= old.items.length;
		this.groups = null;
	}

	// ───────────────────── 建索引（首次全量 / 之后增量）─────────────────────

	/**
	 * 建索引：只补「没建过 / mtime 变了 / 已不存在」的文件 —— 首次即全量，之后即增量。
	 * `onProgress` 返回 `false` 可取消。**分组只在最后做一次**。
	 */
	async ensureBuilt(onProgress?: (p: FragProgress) => boolean | void): Promise<boolean> {
		if (this.busy) return false;
		await this.load();
		const myGen = ++this.gen;
		this.busy = true;
		try {
			const targets = this.targets();
			const alive = new Set(targets.map((f) => f.path));
			for (const p of Array.from(this.files.keys())) {
				if (!alive.has(p)) this.drop(p);
			}
			const todo = targets.filter((f) => {
				const cur = this.files.get(f.path);
				return !cur || cur.mtime !== f.stat.mtime;
			});
			this.truncated = false;
			for (let i = 0; i < todo.length; i += CONCURRENCY) {
				if (myGen !== this.gen) return false; // 被更新的任务取代
				const slice = todo.slice(i, i + CONCURRENCY);
				const contents = await Promise.all(
					slice.map((f) => this.plugin.app.vault.cachedRead(f).catch(() => null)),
				);
				if (myGen !== this.gen) return false;
				for (let j = 0; j < slice.length; j++) {
					const c = contents[j];
					if (c == null) continue;
					const items = extractFileFragments(
						c,
						slice[j].path,
						this.minLength(),
						this.ignoreLinks(),
						this.ignoreHeadings(),
					);
					if (this.itemCount + items.length > MAX_TOTAL_ITEMS) {
						this.truncated = true;
						break;
					}
					this.setFile(slice[j].path, slice[j].stat.mtime, items);
				}
				if (this.truncated) break;
				if (
					onProgress &&
					onProgress({ done: Math.min(i + CONCURRENCY, todo.length), total: todo.length }) === false
				) {
					return false;
				}
				await new Promise((r) => window.setTimeout(r, 0)); // 让出主线程
			}
			this.built = true;
			await this.persist();
			return true;
		} finally {
			this.busy = false;
		}
	}

	/** 单个文件改动后重算它（增量）。 */
	/**
	 * 口径 / 设置变化（如「双链忽略」开关）：作废内存索引与落盘缓存，
	 * 下次 ensureBuilt 全量重建。不删文件也能自愈（INDEX_VERSION 会挡住旧数据），
	 * 但主动删掉更干净，也省一次「读入→发现版本不符→丢弃」的往返。
	 */
	async invalidate(): Promise<void> {
		this.files.clear();
		this.groups = null;
		this.previews.clear();
		this.itemCount = 0;
		this.built = false;
		try {
			await this.plugin.app.vault.adapter.remove(INDEX_PATH);
		} catch (e) {
		  /* 没落过盘就算了 */
		  swallow('ui/fragment-index:silent', e)
		}
	}

	async refreshPath(path: string): Promise<void> {
		const f = this.plugin.app.vault.getAbstractFileByPath(path);
		if (!(f instanceof TFile) || f.extension !== "md" || f.stat.size > MAX_BYTES) {
			this.drop(path);
			return;
		}
		const c = await this.plugin.app.vault.cachedRead(f).catch(() => null);
		if (c == null) return;
		this.setFile(
			path,
			f.stat.mtime,
			extractFileFragments(c, path, this.minLength(), this.ignoreLinks(), this.ignoreHeadings()),
		);
		await this.persist();
	}

	/** 中断进行中的建索引（下次 ensureBuilt 会重新排程）。 */	cancel(): void {
		this.gen++;
	}

	// ───────────────────── 查询 ─────────────────────

	/** 全部跨文档重复组（必要时才重算，只算一次）。 */
	all(): FragGroup[] {
		if (!this.groups) this.groups = groupFragments(this.files.values());
		return this.groups;
	}

	/** 某篇里参与「跨文档重复」的出现位置（供编辑器角标用）。 */
	locsIn(path: string): { loc: FragLoc; group: FragGroup }[] {
		const out: { loc: FragLoc; group: FragGroup }[] = [];
		for (const g of this.all()) {
			for (const l of g.locs) {
				if (l.path === path) out.push({ loc: l, group: g });
			}
		}
		return out.sort((a, b) => a.loc.from - b.loc.from);
	}

	/**
	 * 跨文档**相似**片段（第 3 步）：按需扫一遍全库，找出"归一化后不完全相等、但高度相似"的段。
	 *
	 * ⚠️ **不落盘、不进常驻索引**：相似度必须比正文，而正文不入索引（v5 体积纪律），
	 * 所以每次切到「相似」都要读一遍全库（Obsidian 的 cachedRead 有缓存，二次很快）。
	 * 有进度、可中断；只读，不改任何文件。
	 */
	async scanNear(onProgress?: (p: FragProgress) => boolean | void): Promise<FragNearGroup[]> {
		const s = this.plugin.settings;
		const threshold =
			typeof s.fragNearThreshold === "number" ? s.fragNearThreshold : 0.92;
		const minLen =
			typeof s.fragNearMinLength === "number" ? s.fragNearMinLength : 40;
		const files = this.targets();
		const frags: NearFrag[] = [];
		for (let i = 0; i < files.length; i += CONCURRENCY) {
			const slice = files.slice(i, i + CONCURRENCY);
			const contents = await Promise.all(
				slice.map((f) => this.plugin.app.vault.cachedRead(f).catch(() => null)),
			);
			for (let j = 0; j < slice.length; j++) {
				const c = contents[j];
				if (c == null) continue;
				for (const nf of extractNearFrags(
					c,
					slice[j].path,
					minLen,
					this.ignoreLinks(),
					this.ignoreHeadings(),
				))
					frags.push(nf);
			}
			if (
				onProgress &&
				onProgress({ done: Math.min(i + CONCURRENCY, files.length), total: files.length }) === false
			) {
				return []; // 被取消
			}
			await new Promise((r) => window.setTimeout(r, 0));
		}
		return findNearGroups(frags, { threshold, maxGroups: FRAG_NEAR_MAX_GROUPS });
	}

	/**
	 * **引用化**：保留一处当基准（补锚点），其余各处换成 `[[基准#^锚点]]`（**不带 `!`**，见 frag-link）
	 * —— 同步块第一形态。
	 * 会**改动文件**：先校验偏移（`staleLoc`）→ 再确认（写清改哪几个文件）→ 按文件逐个 `vault.process`；
	 * 同时记下基准当前原文作为**失链兜底快照**（基准以后被删，引用仍显示这段）。
	 */
	async applyFragmentLink(group: FragGroup, baselineIndex = 0): Promise<boolean> {
		// 防重入（2026-10-16）：移动端"点两下"会同时发两次 —— 第二次拿着**已经过期**的偏移
		// 再写一遍，正好落在第一次新写入的链接文本中间，正文就被改花。
		// （用户报的"引用化后每个位置都重复显示两次"最像这一类事故，写入前校验见 staleLoc。）
		if (this.linking) {
			new Notice("引用化：上一次还在写，稍等一下再点");
			return false;
		}
		this.linking = true;
		try {
			return await this.applyFragmentLinkInner(group, baselineIndex);
		} finally {
			this.linking = false;
		}
	}

	/** 引用化的实际实现（外层只负责防重入）。 */
	private async applyFragmentLinkInner(group: FragGroup, baselineIndex: number): Promise<boolean> {
		const app = this.plugin.app;
		const base = group.locs[baselineIndex] ?? group.locs[0];
		if (!base) return false;
		const baseFile = app.vault.getAbstractFileByPath(base.path);
		if (!(baseFile instanceof TFile)) return false;
		const baseContent = await app.vault.cachedRead(baseFile).catch(() => null);
		if (baseContent == null) return false;

		const baseText = baseContent.slice(base.from, base.to);
		const existing = anchorAtEndOf(baseText);
		const anchor = existing ?? makeAnchorId();
		// 引用里的路径用 Obsidian 自己的 fileToLinktext（"库根相对"写法）：
		// 自己拼 basename 会在「库里有两篇同名笔记」时引到错的那一篇（2026-10-12 教训）。
		const linkTarget = app.metadataCache.fileToLinktext(baseFile, "");
		const plan = planFragmentLink(group, baselineIndex, anchor, !existing, linkTarget);
		if (!plan.rewrites.length && !plan.anchorEdit) return false;

		// 写入前**逐条校验偏移**（2026-10-16）：loc 的 from/to 是"扫描那一刻"算出来的，
		// 之后正文被改过（用户自己编辑 / 另一个会话 / 上一次引用化留下的位移）就会漂，
		// 照旧偏移硬写 = **改错地方**（正文里会莫名其妙多一段 / 少一段）。
		// 宁可整轮取消并让用户重扫，也不写坏笔记。
		const stale = await this.staleLoc(plan, group.hash);
		if (stale) {
			new Notice(`引用化已取消：${stale} 在扫描之后改过，位置已经不准。请先点「重新扫描」再试。`);
			return false;
		}

		const byFile = new Map<string, FragLinkEdit[]>();
		const push = (e: FragLinkEdit): void => {
			const arr = byFile.get(e.path);
			if (arr) arr.push(e);
			else byFile.set(e.path, [e]);
		};
		if (plan.anchorEdit) push(plan.anchorEdit);
		for (const r of plan.rewrites) push(r);

		const ok = await confirmAction(
			app,
			`把这一组跨文档重复「引用化」：\n` +
				`· 基准：${base.path}（L${base.line}）${existing ? "（已有锚点）" : "（会给它补一个锚点）"}\n` +
				`· 其余 ${plan.rewrites.length} 处 → 换成 [[…#^${anchor}]]（与 @ 插入同形态，行内显示）\n` +
				`· 共改动 ${plan.files} 个文件\n\n` +
				`改完别处会显示基准的同一段内容（只读镜像）；基准以后改了，它们跟着显示新内容。` +
				`可用 Ctrl / Cmd + Z 撤销。`,
			{ confirmText: "引用化", cancelText: "取消" },
		);
		if (!ok) return false;

		// 失链兜底：记下基准此刻的原文（去掉段尾锚点）
		saveBlockRefSnapshot(this.plugin, anchor, baseText.replace(/\s*\^[A-Za-z0-9_-]+\s*$/, "").trim());

		const changed: string[] = [];
		for (const [path, edits] of byFile) {
			const f = app.vault.getAbstractFileByPath(path);
			if (!(f instanceof TFile)) continue;
			// 写锁：一次「引用化」会连改很多篇，期间任一篇被别的入口同时写就会丢改动
			await withFileWriteLock(f.path, () => app.vault.process(f, (c) => applyFragEdits(c, edits)));
			changed.push(path);
		}
		// 改完：① 重算这些文件的片段索引 ② 让新锚点立刻进块引用索引
		for (const p of changed) await this.refreshPath(p);
		await refreshBlockRefFiles(this.plugin, changed);
		// 成功反馈：清单里的这一组会随之消失（不再重复），但"消失了"太隐晦，给一条明确的提示
		new Notice(
			`已引用化：${plan.rewrites.length} 处改为引用「${base.path.split("/").pop() ?? base.path}」` +
				`；基准${existing ? "已有锚点" : "已补锚点"}。改的是基准一处，其余是只读镜像。`,
		);
		return true;
	}

	/**
	 * 校验这一组的所有位置**当前**是否还是同一片段（按组哈希重算再比对，口径见 core/frag-link）。
	 * @returns 第一个对不上的文件路径；全部吻合返回 null
	 */
	private async staleLoc(plan: FragLinkPlan, hash: string): Promise<string | null> {
		const ignoreLinks = this.ignoreLinks();
		const cache = new Map<string, string | null>();
		for (const l of [plan.baseline, ...plan.rewrites]) {
			if (!l.path) return "(未知文件)";
			if (l.to <= l.from) return l.path; // 空 / 反向区间 → 数据本身就不对
			let content = cache.get(l.path);
			if (content === undefined) {
				const f = this.plugin.app.vault.getAbstractFileByPath(l.path);
				content =
					f instanceof TFile ? await this.plugin.app.vault.cachedRead(f).catch(() => null) : null;
				cache.set(l.path, content);
			}
			if (content == null) return l.path;
			if (l.to > content.length) return l.path; // 文档变短了，偏移已越界
			if (!locStillMatches(content.slice(l.from, l.to), hash, ignoreLinks)) return l.path;
		}
		return null;
	}

	/** 同步取缓存里的预览（可能为空；用于不希望 await 的地方）。 */
	peekPreview(hash: string): string | null {
		return this.previews.get(hash) ?? null;
	}

	/**
	 * 按需取一组重复片段的原文（只读第一处），并缓存。
	 * 为什么不存进索引：存了就是"把整个库复制一份"，体积不可接受（v5 纪律）。
	 */
	async previewFor(g: FragGroup): Promise<string> {
		const cached = this.previews.get(g.hash);
		if (cached != null) return cached;
		const first = g.locs[0];
		if (!first) return "";
		let text = "";
		const f = this.plugin.app.vault.getAbstractFileByPath(first.path);
		if (f instanceof TFile) {
			const c = await this.plugin.app.vault.cachedRead(f).catch(() => null);
			if (c != null) {
				text = c.slice(first.from, first.to).replace(/\s+/g, " ").trim();
			}
		}
		if (text.length > PREVIEW_CHARS) text = `${text.slice(0, PREVIEW_CHARS)}…`;
		if (this.previews.size >= MAX_PREVIEWS) this.previews.clear();
		this.previews.set(g.hash, text);
		return text;
	}
}
