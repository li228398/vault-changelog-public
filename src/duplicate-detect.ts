import { App, TFile, normalizePath } from "obsidian";
import { swallow } from './core/swallow'
import { writeJsonAtomic } from "./core/atomic-write";
import { countTextWords } from "./utils/word-count-core";

/** 一个重复/近似重复组内的文件条目。 */
export interface DuplicateItem {
	path: string;
	words: number;
	lines: number;
	mtime: number;
	/** 幽灵项：该笔记当前已删除，内容取自快照历史的「最后一个有内容」版本。 */
	ghost?: boolean;
	/** 幽灵项对应的历史版本 ref（供 getFileContent 取回正文 / 恢复为新笔记）。 */
	ref?: string;
}

/** 重复文件组：exact=内容完全一致（hash 相同）；approximate=行级相似度超阈值。 */
export interface DuplicateCluster {
	hash: string;
	exact: boolean;
	similarity?: number; // 仅 approximate 组有，0~1
	items: DuplicateItem[];
	/** 组内是否含幽灵项（已删除笔记）。含幽灵项时禁用合并——不能把已删除的文件当保留份。 */
	hasGhost?: boolean;
}

/**
 * 幽灵项（已删除笔记）历史内容来源的最小契约：结构兼容 ChangeSource 的对应方法，
 * 直接传 `plugin.changeSource` 即可；Git 后端没有 getAllEntries，会自动降级为只扫现有文件。
 */
export interface GhostHistorySource {
	getAllEntries?(): Promise<
		Array<{ path: string; deleted?: boolean; currentStatus?: string }>
	>;
	getFileHistory(
		path: string,
	): Promise<{
		versions: Array<{
			ref: string;
			timestamp?: string;
			words?: number;
			hasContent?: boolean;
		}>;
	}>;
	getFileContent(ref: string, path: string): Promise<string>;
}

/** 幽灵项扫描统计：原地写入调用方传入的对象（避免改动 detectDuplicates 的返回签名）。 */
export interface DuplicateDetectStats {
	/** 后端是否支持历史枚举（快照后端专属，Git 后端为 false）。 */
	historyAvailable: boolean;
	/** 索引中「已删除」状态的笔记总数。 */
	deletedTotal: number;
	/** 实际取到历史内容、参与比对的幽灵项数。 */
	deletedScanned: number;
	/**
	 * 未能比对的已删除笔记数：历史内容已被回收（blob 被容量上限 / 保留策略裁剪）。
	 * 这是设计内的正常损耗，必须在 UI 提示，否则会被误认为漏检。
	 */
	deletedUnreadable: number;
}

export interface DuplicateDetectOptions {
	/** 近似重复的 Jaccard 相似度阈值（0~1）。默认 0.92。仅当 includeApproximate=true 生效。 */
	similarityThreshold?: number;
	/** 是否纳入"近似重复"（行级相似但未完全一致）。默认 true。 */
	includeApproximate?: boolean;
	/** 仅扫描这些文件夹（不含前缀斜杠），为空表示全库。 */
	restrictFolders?: string[];
	/** 进度回调（已扫描/总数）。 */
	onProgress?: (done: number, total: number) => void;
	/** 近似比较阶段单次让出主线程的时间预算（毫秒），默认 4000。用于避免长时间冻结 UI。 */
	timeBudgetMs?: number;
	/** 结果落盘缓存目录（vault 相对），默认 .repo-dashboard；签名（文件数+最大mtime）一致则跳过全库重扫。 */
	cacheDir?: string;
	/** 结果落盘缓存开关（3.1b）。默认 true；false 则每次全量重扫，不读写 _vc_dup_cache.json。 */
	cacheEnabled?: boolean;
	/**
	 * 是否纳入「已删除笔记」的最后一个历史版本（幽灵项），默认 false。
	 * 需同时传 history；后端无 getAllEntries（Git 后端）时静默降级为只扫现有文件。
	 */
	includeDeleted?: boolean;
	/** 幽灵项的历史来源，传 `plugin.changeSource` 即可。 */
	history?: GhostHistorySource;
	/** 幽灵项扫描统计（原地写入）。 */
	stats?: DuplicateDetectStats;
}

// ---- 内容归一化：剥离 frontmatter、折叠空白、去首尾空白 ----
const FRONTMATTER_RE = /^---\n[\s\S]*?\n---\n?/;
const FRONTMATTER_RE2 = /^---\r\n[\s\S]*?\r\n---\r?\n?/;

function normalizeContent(raw: string): string {
	let s = raw;
	if (FRONTMATTER_RE.test(s)) s = s.replace(FRONTMATTER_RE, "");
	else if (FRONTMATTER_RE2.test(s)) s = s.replace(FRONTMATTER_RE2, "");
	// 折叠连续空行与多余空白
	s = s
		.split("\n")
		.map((l) => l.trim())
		.filter((l, i, arr) => l.length > 0 || (i > 0 && arr[i - 1].length > 0))
		.join("\n")
		.trim();
	return s;
}

// FNV-1a 32 位哈希 → 16 进制字符串
function hashStr(s: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(16).padStart(8, "0");
}

// 字数：口径统一走三插件共享件 `utils/word-count-core`（2026-11-17）。
// 原来这里有一份本地实现（CJK 含假名韩文逐字 + 空白切词），与「净字数」算出来的数不同源。
// 注意：words 同时用于长度分桶 `bucketOf()` 与「浪费字数」统计，口径统一后分桶边界附近
// 的片段可能换桶 —— 这是期望行为（本来就是同一份字数），不是回归。

// 字符级 2-gram 集合：对中英文混合内容都稳健，少量词差异时相似度仍很高。
function bigrams(norm: string): Set<string> {
	const s = norm.replace(/\s+/g, "");
	const set = new Set<string>();
	if (s.length <= 1) {
		if (s.length === 1) set.add(s);
		return set;
	}
	for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
	return set;
}

// 重叠系数 = 交集 / min(|A|,|B|)：对「两篇高度相似、仅个别词差异」的中文笔记更稳健，
// 比 Jaccard 更适合衡量「较短文本的被覆盖比例」。
function overlapCoef(a: Set<string>, b: Set<string>): number {
	const min = Math.min(a.size, b.size);
	if (min === 0) return 0;
	let inter = 0;
	for (const x of a) if (b.has(x)) inter++;
	return inter / min;
}

// ---- 结果落盘缓存（5.4）：避免重开插件后全库重扫（最长 15s） ----
// 签名 = 文件数 + 最大 mtime + 扫描选项；任一变化即失效重扫。落盘 best-effort，失败不影响业务。
const DUP_CACHE_NAME = "_vc_dup_cache.json";

interface DupCacheSig {
	fileCount: number;
	maxMtime: number;
	restrict: string;
	includeApprox: boolean;
	threshold: number;
	/** 是否纳入已删除笔记（幽灵项）——开关切换必须让旧缓存失效。 */
	includeDeleted: boolean;
}
interface DupCacheEnvelope {
	sig: DupCacheSig;
	clusters: DuplicateCluster[];
}

type DupAdapter = {
	read: (p: string) => Promise<string>;
	write: (p: string, c: string) => Promise<void>;
};

async function readDupCache(
	adapter: DupAdapter,
	cachePath: string,
): Promise<DupCacheEnvelope | null> {
	try {
		const env = JSON.parse(await adapter.read(cachePath)) as DupCacheEnvelope;
		if (env && Array.isArray(env.clusters) && env.sig) return env;
	} catch (e) {
	  /* 缓存缺失/损坏：忽略，走全量重扫 */
	  swallow('duplicate-detect:silent', e)
	}
	return null;
}

async function writeDupCache(
	adapter: DupAdapter,
	cachePath: string,
	env: DupCacheEnvelope,
): Promise<void> {
	try {
		// 原子写（2026-12-06，B-3）：半截 JSON 会让下次读取回 null → 全量重扫（可接受），
		// 但用 tmp+rename 更省一次白扫，也避免半截文件被外部工具误读。
		await writeJsonAtomic(adapter, cachePath, env);
	} catch (e) {
	  /* 落盘失败不影响本次结果 */
	  swallow('duplicate-detect:silent', e)
	}
}

/**
 * 扫描仓库中的重复/近似重复 Markdown 文件。
 * 精确重复按内容归一化 hash 聚类；近似重复按行级 Jaccard 相似度聚类。
 * 返回按"组大小降序、组内首个 mtime 降序"排列的簇列表（仅含 ≥2 文件的组）。
 */
export async function detectDuplicates(
	app: App,
	opts: DuplicateDetectOptions = {},
): Promise<DuplicateCluster[]> {
	const threshold = opts.similarityThreshold ?? 0.92;
	const includeApprox = opts.includeApproximate ?? true;
	const includeDeleted = opts.includeDeleted === true;
	const restrict = (opts.restrictFolders ?? []).map((f) =>
		normalizePath(f).replace(/^\//, "").replace(/\/$/, ""),
	);

	const files = app.vault.getMarkdownFiles().filter((f: TFile) => {
		if (restrict.length === 0) return true;
		const p = normalizePath(f.path);
		return restrict.some((rf) => p === rf || p.startsWith(rf + "/"));
	});

	// 5.4 结果落盘缓存：文件数 + 最大 mtime 签名一致则跳过全库重扫（重开不再重扫）。
	const adapter = app.vault.adapter as DupAdapter;
	const cachePath = normalizePath(`${opts.cacheDir ?? ".repo-dashboard"}/${DUP_CACHE_NAME}`);
	// 3.1b：结果落盘缓存开关（默认开启）；关闭则跳过读写 _vc_dup_cache.json，每次全量重扫。
	// 纳入幽灵项时**一律不走缓存**：缓存签名只覆盖「现有文件」，无法反映历史 blob 的
	// 回收状态（同一批文件、历史内容可能已被裁剪），复用会得到过期的幽灵统计。
	const useCache = opts.cacheEnabled !== false && !includeDeleted;
	const maxMtime = files.reduce(
		(m, f) => (f.stat.mtime > m ? f.stat.mtime : m),
		0,
	);
	const sig: DupCacheSig = {
		fileCount: files.length,
		maxMtime,
		restrict: restrict.join("|"),
		includeApprox,
		threshold,
		includeDeleted,
	};
	const cached = useCache ? await readDupCache(adapter, cachePath) : null;
	if (
		cached &&
		cached.sig.fileCount === sig.fileCount &&
		cached.sig.maxMtime === sig.maxMtime &&
		cached.sig.restrict === sig.restrict &&
		cached.sig.includeApprox === sig.includeApprox &&
		cached.sig.threshold === sig.threshold &&
		cached.sig.includeDeleted === sig.includeDeleted
	) {
		return cached.clusters;
	}

	// ── 幽灵项候选：已删除笔记的「最后一个有内容」版本 ──
	// 仅在 includeDeleted 且后端支持历史枚举时执行（快照后端专属；Git 后端降级为只扫现有文件）。
	const stats: DuplicateDetectStats = {
		historyAvailable: false,
		deletedTotal: 0,
		deletedScanned: 0,
		deletedUnreadable: 0,
	};
	interface GhostCand {
		path: string;
		refs: string[];
		ref?: string;
		mtime: number;
	}
	const ghostCands: GhostCand[] = [];
	const history = opts.history;
	if (includeDeleted && history?.getAllEntries) {
		try {
			const entries = await history.getAllEntries();
			stats.historyAvailable = true;
			const live = new Set(files.map((f) => normalizePath(f.path)));
			for (const e of entries ?? []) {
				if (!e?.path) continue;
				if (!e.deleted && e.currentStatus !== "deleted") continue;
				stats.deletedTotal++;
				if (live.has(normalizePath(e.path))) continue; // 防御：磁盘上其实还在
				try {
					const h = await history.getFileHistory(e.path);
					// getFileHistory 返回时间倒序（最新在前）。**删除版本的内容为空**（只是删除标记），
					// 所以这里取前几个「仍有内容」的候选版本，稍后读取时遇到第一个非空即采用。
					const vs = (h?.versions ?? []).filter(
						(v) => v && v.ref && v.hasContent !== false,
					);
					const refs = vs.slice(0, 3).map((v) => v.ref);
					if (refs.length === 0) {
						stats.deletedUnreadable++;
						continue;
					}
					const ts = vs[0]?.timestamp ? Date.parse(vs[0].timestamp) : NaN;
					ghostCands.push({
						path: e.path,
						refs,
						mtime: Number.isFinite(ts) ? ts : 0,
					});
				} catch {
					stats.deletedUnreadable++;
				}
			}
		} catch {
			stats.historyAvailable = false;
		}
	}
	const total = files.length + ghostCands.length;

	// 第一遍：精确聚类（按归一化 hash）
	const exactMap = new Map<string, DuplicateItem[]>();
	const normCache = new Map<string, string>(); // path -> normalized
	const bigramCache = new Map<string, Set<string>>();

	const pushItem = (h: string, item: DuplicateItem): void => {
		const arr = exactMap.get(h);
		if (arr) arr.push(item);
		else exactMap.set(h, [item]);
	};

	let done = 0;
	for (const f of files) {
		let raw = "";
		try {
			raw = await app.vault.adapter.read(normalizePath(f.path));
		} catch {
			done++;
			opts.onProgress?.(done, total);
			continue;
		}
		const norm = normalizeContent(raw);
		normCache.set(f.path, norm);
		bigramCache.set(f.path, bigrams(norm));
		pushItem(hashStr(norm), {
			path: f.path,
			words: countTextWords(raw),
			lines: raw.split("\n").length,
			mtime: f.stat.mtime,
		});
		done++;
		opts.onProgress?.(done, total);
	}

	// 幽灵项正文：逐个读历史 blob，跳过内容为空的删除标记，取第一个非空版本。
	if (includeDeleted && history) {
		for (const g of ghostCands) {
			let raw = "";
			let norm = "";
			for (const ref of g.refs) {
				try {
					const c = await history.getFileContent(ref, g.path);
					if (!c) continue;
					const n = normalizeContent(c);
					if (n.length > 0) {
						raw = c;
						norm = n;
						g.ref = ref;
						break;
					}
				} catch (e) {
				  /* 该版本不可读，试下一个候选 */
				  swallow('duplicate-detect:silent', e)
				}
			}
			if (!norm) {
				stats.deletedUnreadable++;
				done++;
				opts.onProgress?.(done, total);
				continue;
			}
			stats.deletedScanned++;
			normCache.set(g.path, norm);
			bigramCache.set(g.path, bigrams(norm));
			pushItem(hashStr(norm), {
				path: g.path,
				words: countTextWords(raw),
				lines: raw.split("\n").length,
				mtime: g.mtime,
				ghost: true,
				ref: g.ref,
			});
			done++;
			opts.onProgress?.(done, total);
			// 定期让出主线程，避免大量 blob 读取冻屏
			if (stats.deletedScanned % 20 === 0) {
				await new Promise<void>((r) => setTimeout(r, 0));
			}
		}
	}

	if (opts.stats) {
		opts.stats.historyAvailable = stats.historyAvailable;
		opts.stats.deletedTotal = stats.deletedTotal;
		opts.stats.deletedScanned = stats.deletedScanned;
		opts.stats.deletedUnreadable = stats.deletedUnreadable;
	}

	const clusters: DuplicateCluster[] = [];
	const exactHashes = new Set<string>();
	// 组内排序：现有笔记在前、幽灵项在后。保证 items[0]（UI 的「保留份」）永远是真实存在的文件。
	const orderItems = (items: DuplicateItem[]): DuplicateItem[] =>
		items.slice().sort((a, b) => (a.ghost ? 1 : 0) - (b.ghost ? 1 : 0));
	for (const [h, items] of exactMap) {
		if (items.length >= 2) {
			const ordered = orderItems(items);
			clusters.push({
				hash: h,
				exact: true,
				items: ordered,
				hasGhost: ordered.some((i) => i.ghost),
			});
			exactHashes.add(h);
		}
	}

	// 第二遍：近似重复（仅当开启，且排除已精确重复的文件）
	// 优化：两文档只有「字数接近」时才可能是近似重复（overlapCoef 对字数差异大的必然低）。
	// 因此先按字数区间分桶，只在同桶内做 O(k²) 比较，整体复杂度从 O(n²) 降到接近 O(n)，
	// 大仓库等待大幅缩短。辅以分片让出主线程 + 超时降级，避免冻屏。
	const timeBudgetMs = opts.timeBudgetMs ?? 15000;
	if (includeApprox) {
		const candidates: DuplicateItem[] = [];
		for (const items of exactMap.values()) {
			// 单文件（非精确重复）才进入近似比较；精确组内的不重复比较
			if (items.length === 1) candidates.push(items[0]);
		}

		// 字数分桶：相邻桶也互相比对（容忍 1 档边界），避免漏掉字数跨界的近似对
		const bucketOf = (w: number): number => {
			if (w < 100) return 0;
			if (w < 300) return 1;
			if (w < 800) return 2;
			if (w < 2000) return 3;
			if (w < 5000) return 4;
			return 5;
		};
		const buckets = new Map<number, DuplicateItem[]>();
		for (const c of candidates) {
			const b = bucketOf(c.words);
			const arr = buckets.get(b);
			if (arr) arr.push(c);
			else buckets.set(b, [c]);
		}

		const approxGroups: DuplicateItem[][] = [];
		const used = new Set<string>();
		const approxStart = Date.now();
		let sliceStart = Date.now();

		// 遍历每个桶，与其自身及「相邻 1 档」的桶做比较（桶内排序后两两）
		const bucketKeys = [...buckets.keys()].sort((a, b) => a - b);
		for (let bi = 0; bi < bucketKeys.length; bi++) {
			if (Date.now() - approxStart > timeBudgetMs) break; // 超时降级
			const bk = bucketKeys[bi];
			const nearKeys = [bk, bk + 1].filter((k) => buckets.has(k));
			const groupPool = nearKeys.map((k) => buckets.get(k)!).flat();
			// 在该池里以「未被使用」的成员为种子，收集近似组
			for (const a of groupPool) {
				if (used.has(a.path)) continue;
				if (Date.now() - approxStart > timeBudgetMs) break;
				const la = bigramCache.get(a.path)!;
				const group: DuplicateItem[] = [a];
				used.add(a.path);
				for (const b of groupPool) {
					if (used.has(b.path) || b.path === a.path) continue;
					const lb = bigramCache.get(b.path)!;
					const sim = overlapCoef(la, lb);
					if (sim >= threshold) {
						group.push(b);
						used.add(b.path);
					}
				}
				if (group.length >= 2) approxGroups.push(group);
			}
			// 让出主线程
			if (Date.now() - sliceStart > 200) {
				await new Promise<void>((r) => setTimeout(r, 0));
				sliceStart = Date.now();
			}
		}

		for (const g of approxGroups) {
			// 同样把幽灵项排到末尾，代表 hash 取组内第一个现有笔记
			const ordered = orderItems(g);
			// 以组内首个文件的归一化 hash 作为代表（前缀 ~ 区分近似）
			const rep = hashStr(normCache.get(ordered[0].path)!);
			const sims = ordered.map(
				(_, idx) =>
					idx === 0
						? 1
						: overlapCoef(
								bigramCache.get(ordered[0].path)!,
								bigramCache.get(ordered[idx].path)!,
							),
			);
			const minSim = Math.min(...sims);
			clusters.push({
				hash: "~" + rep,
				exact: false,
				similarity: minSim,
				items: ordered,
				hasGhost: ordered.some((i) => i.ghost),
			});
		}
	}

	clusters.sort((x, y) => {
		if (y.items.length !== x.items.length)
			return y.items.length - x.items.length;
		const mx = Math.max(...x.items.map((i) => i.mtime));
		const my = Math.max(...y.items.map((i) => i.mtime));
		return my - mx;
	});
	// 5.4：落盘缓存（best-effort，失败不影响本次结果），下次打开签名命中即免重扫
	if (useCache) void writeDupCache(adapter, cachePath, { sig, clusters });
	return clusters;
}

/** 统计：重复组数、涉及文件数、可节省的字数（每组仅计除保留首份外的字数）。 */
export function summarizeDuplicates(clusters: DuplicateCluster[]): {
	groups: number;
	files: number;
	wastedWords: number;
	exactGroups: number;
	approxGroups: number;
} {
	let files = 0;
	let wasted = 0;
	let exactGroups = 0;
	let approxGroups = 0;
	for (const c of clusters) {
		files += c.items.length;
		// 保留每组首份，其余视为冗余；幽灵项（已删除笔记）不计入「可节省字数」——它已经不在库里了
		for (let i = 1; i < c.items.length; i++)
			if (!c.items[i].ghost) wasted += c.items[i].words;
		if (c.exact) exactGroups++;
		else approxGroups++;
	}
	return {
		groups: clusters.length,
		files,
		wastedWords: wasted,
		exactGroups,
		approxGroups,
	};
}

export type MergeStrategy = "merge-to-keep" | "keep-only";

/**
 * 合并去重核心（纯函数，便于测试）：给定组内各文件路径→内容，产出"合并后内容"。
 * - keep-only：直接返回保留份内容（其余将由调用方移入回收站）。
 * - merge-to-keep：保留份为基底，将每份冗余内容的「与保留份不完全相同」的行追加到末尾，
 *   并加 `> 来自 <path>` 标记头部，便于追溯来源。相同行（去空白后一致）不重复追加。
 */
export function mergeClusterContent(
	contents: Record<string, string>,
	paths: string[],
	keepPath: string,
	strategy: MergeStrategy,
): string {
	const keep = contents[keepPath] ?? "";
	if (strategy === "keep-only" || paths.length <= 1) return keep;
	const keepLines = new Set(
		keep
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean),
	);
	const base = keep.replace(/\s+$/, "");
	const parts: string[] = [base];
	for (const p of paths) {
		if (p === keepPath) continue;
		const content = contents[p] ?? "";
		const uniqueLines = content
			.split("\n")
			.filter((l) => {
				const t = l.trim();
				return t.length > 0 && !keepLines.has(t);
			});
		if (uniqueLines.length > 0) {
			parts.push(`\n---\n> 来自 ${p}\n\n` + uniqueLines.join("\n"));
			// 已追加的行记入 keepLines：多份冗余之间的相同行不重复追加
			for (const l of uniqueLines) keepLines.add(l.trim());
		}
	}
	return parts.join("\n");
}
