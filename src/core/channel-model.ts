// 频道视图 · 数据模型（2026-11-22，纯函数、可测、不碰 DOM / 不读正文）
// ------------------------------------------------------------------
// 上游方案：WorkBuddy产出/新仓库变动插件设计/频道视图-方案探讨/
//
// 三条设计约束（改之前先读）：
//   1. **两种来源同源**：领域派生与自由组合最终都落成 `FilterChip[]`，
//      求值只有 `passesFilters` 一条路 —— 否则迟早出现"频道说 12 篇、属性树说 15 篇"。
//   2. **计数就是 feed 长度**：不另写一套 count，口径不会分裂。
//   3. **判定只用 metadataCache + stat**（不读正文），摘要由视图层单独懒读。

import {
	collectPropKeys,
	passesFilters,
	type DocMeta,
	type FilterChip,
} from "./search-filter";
import { domainOf, kwKey, matchRoot } from "./knowledge-map-build";

/** 频道来源：领域派生 / 自由组合 / Obsidian 原生书签。 */
export type ChannelSource = "domain" | "custom" | "bookmark";

/** 流的排序方式。bookmark = 按书签栏里的先后顺序（不按修改时间）。 */
export type ChannelSort = "recent" | "unreadFirst" | "idle" | "shuffle" | "bookmark";

/** 领域派生频道记住来源，副标题与"再派生一次"都用得上。 */
export interface ChannelDomainRef {
	/** 命中的标签根（可能多个，见 deriveDomainChannels）。 */
	roots: string[];
	/** 领域名（第 1 层）。 */
	name: string;
}

export interface ChannelDef {
	id: string;
	name: string;
	source: ChannelSource;
	/** source=domain 时记录派生来源，便于"标签变了自动跟上"与副标题回显。 */
	domain?: ChannelDomainRef;
	/** 两种来源最终都落成 chips —— 求值只有一条路。 */
	chips: FilterChip[];
	/** source=bookmark 时记住书签路径（有序）；官方书签数据仍是权威源，这里只是视图快照。 */
	paths?: string[];
	sort: ChannelSort;
	/** shuffle 用的锚点：当天日期，保证当天顺序稳定。 */
	shuffleSeed?: string;
	/** 单次加载条数，默认 30。 */
	batchSize?: number;
}

/** 一条"不再推荐"记录：到 `until` 之前不再出现在该频道。 */
export interface ChannelMute {
	path: string;
	/** 毫秒时间戳；`<= now` 即自动恢复。 */
	until: number;
}

/** channelId -> 排除表。 */
export type ChannelMutedMap = Record<string, ChannelMute[]>;

/** 领域频道默认门槛：低于它的进「更多领域」折叠（领域数随标签增长，全铺开就是第二个标签树）。 */
export const DOMAIN_MIN_COUNT = 3;

/** 「不再推荐」默认保留天数。 */
export const MUTE_DAYS = 30;

/** 默认批次大小。 */
export const DEFAULT_BATCH = 30;

/** 派生用的最小输入：一篇笔记的路径 + 标签（来自 metadataCache，不读正文）。 */
export interface ChannelFileTags {
	path: string;
	tags: readonly string[];
}

export interface DerivedChannel {
	def: ChannelDef;
	/** 该频道当前命中篇数（= buildFeed 的长度）。 */
	count: number;
}

// ── 日期 / 哈希 ─────────────────────────────────────────────────────

/** 本地日期键（与 `utils/date.ts` 的 dateKey 同口径：显示"某一天"绝不用 toISOString）。 */
export function localDayKey(nowMs: number): string {
	const d = new Date(nowMs);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 随机排序的锚点：当天日期（隔天自动换，当天"刷到第几条"不会丢）。 */
export function makeShuffleSeed(nowMs: number = Date.now()): string {
	return localDayKey(nowMs);
}

/**
 * 稳定哈希（FNV-1a + 末端雪崩）。
 *
 * 为什么不用 djb2：djb2 把种子拼在路径**尾部**时，相邻日期（`…-22` → `…-23`）
 * 只让整体哈希平移 1，60 条笔记的**相对顺序完全不变** —— 用户会看到"隔天没换"。
 * 现在种子放最前 + 末端雪崩，改任一位都彻底打散。
 */
export function hashString(s: string): number {
	let h = 2166136261;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	h ^= h >>> 15;
	h = Math.imul(h, 2246822507);
	h ^= h >>> 13;
	h = Math.imul(h, 3266489909);
	h ^= h >>> 16;
	return h >>> 0;
}

// ── 领域派生 ───────────────────────────────────────────────────────

/**
 * 从标签派生领域频道。
 *
 * 口径与知识地图一致：**按领域名（`kwKey`）合并**（多根同名的 `文章/政治` 与 `关键词/政治`
 * 算同一个领域），计数按"去重后的笔记篇数"。
 *
 * 门槛不在这里卡：`minCount` 只是可选的过滤，视图层要拿"全部领域"才能做「更多领域」折叠。
 */
export function deriveDomainChannels(
	files: readonly ChannelFileTags[],
	roots?: readonly string[],
	opts: { minCount?: number; sort?: ChannelSort } = {},
): DerivedChannel[] {
	const minCount = Math.max(0, opts.minCount ?? 0);
	const agg = new Map<
		string,
		{ name: string; roots: Set<string>; paths: Set<string> }
	>();

	for (const f of files) {
		// 单篇内先去重（同一篇挂 3 个 `关键词/政治/*` 只算 1 篇）。
		const seen = new Map<string, { display: string; roots: Set<string> }>();
		for (const tag of f.tags) {
			const d = domainOf(tag, roots as string[] | undefined);
			if (!d) continue;
			const key = kwKey(d);
			let s = seen.get(key);
			if (!s) {
				s = { display: d, roots: new Set<string>() };
				seen.set(key, s);
			}
			const m = matchRoot(tag, roots as string[] | undefined);
			if (m) s.roots.add(m.root);
		}
		for (const [key, s] of seen) {
			let a = agg.get(key);
			if (!a) {
				a = { name: s.display, roots: new Set<string>(), paths: new Set<string>() };
				agg.set(key, a);
			}
			a.paths.add(f.path);
			for (const r of s.roots) a.roots.add(r);
		}
	}

	const out: DerivedChannel[] = [];
	for (const [key, a] of agg) {
		const count = a.paths.size;
		if (count < minCount) continue;
		const rootList = [...a.roots];
		// 多根时**每一颗都要标「或」**：passesFilters 里 AND 组先全命中，OR 组才是"任一"。
		// 只把第 2 颗标成 or 的话，第 1 颗仍在 AND 组 → 只挂 `文章/政治` 的笔记永远不命中。
		const multiRoot = rootList.length > 1;
		const chips: FilterChip[] = rootList.map((root) => ({
			id: `domain-${key}-${root}`,
			kind: "tag",
			value: `${root}/${a.name}`,
			or: multiRoot ? true : undefined,
		}));
		out.push({
			count,
			def: {
				id: `domain:${key}`,
				name: a.name,
				source: "domain",
				domain: { roots: rootList, name: a.name },
				chips,
				sort: opts.sort ?? "recent",
				batchSize: DEFAULT_BATCH,
			},
		});
	}
	out.sort((a, b) => b.count - a.count || a.def.name.localeCompare(b.def.name, "zh"));
	return out;
}

// ── Obsidian 书签派生 ───────────────────────────────────────────────

/**
 * 把 Obsidian 原生书签变成一个频道。
 *
 * 不加任何 FilterChip：书签本身就是筛选结果，再走标签条件只会把收藏漏掉；
 * `buildFeed` 按 `paths` 做路径白名单并保持用户排序（见 sort=bookmark 分支）。
 * 没有书签时返回 null —— 导航里不挂一个永远空着的假频道。
 */
export function deriveBookmarkChannel(paths: readonly string[]): DerivedChannel | null {
	if (!paths.length) return null;
	return {
		count: paths.length,
		def: {
			id: "bookmark",
			name: "书签",
			source: "bookmark",
			paths: [...paths],
			chips: [],
			sort: "bookmark",
			batchSize: DEFAULT_BATCH,
		},
	};
}

// ── 排除表（「不再推荐」）────────────────────────────────────────────

/** 该路径此刻是否被排除（`until <= now` 视为已过期，自动恢复）。 */
export function muteActive(
	list: readonly ChannelMute[] | undefined,
	path: string,
	nowMs: number,
): boolean {
	if (!list || !list.length) return false;
	return list.some((m) => m.path === path && m.until > nowMs);
}

/** 写入一条排除记录（同路径覆盖；顺手清掉已过期项，防止无限增长）。 */
export function addMute(
	list: readonly ChannelMute[] | undefined,
	path: string,
	nowMs: number,
	days: number = MUTE_DAYS,
): ChannelMute[] {
	const keep = (list ?? []).filter((m) => m.until > nowMs && m.path !== path);
	keep.push({ path, until: nowMs + Math.max(1, days) * 86400000 });
	return keep;
}

/** 清理整张表里的过期项（读设置后调一次即可）。 */
export function pruneMutes(map: ChannelMutedMap, nowMs: number): ChannelMutedMap {
	const out: ChannelMutedMap = {};
	for (const [id, list] of Object.entries(map ?? {})) {
		const keep = (list ?? []).filter((m) => m && m.until > nowMs);
		if (keep.length) out[id] = keep;
	}
	return out;
}

// ── 求值 / 排序 ────────────────────────────────────────────────────

/** 阅读状态权重：未读（含未标）优先。 */
function statusWeight(status: string): number {
	if (status === "在读") return 1;
	if (status === "已读") return 2;
	return 0;
}

/**
 * 频道求值：筛选 → 剔除已排除 → 排序。
 *
 * **返回全量有序数组**。「翻页」只是切片 —— metadataCache 全量在内存，
 * 不需要"记住游标再续查"；排序键始终以 `path` 收尾，保证顺序唯一、翻页不重不漏。
 */
export function buildFeed(
	metas: readonly DocMeta[],
	def: ChannelDef,
	opts: { nowMs?: number; muted?: readonly ChannelMute[] } = {},
): DocMeta[] {
	const now = opts.nowMs ?? Date.now();
	const seed = def.shuffleSeed || makeShuffleSeed(now);
	let sorted = metas.filter((m) => passesFilters(def.chips, m));
	const bookmarkRank =
		def.source === "bookmark" && def.paths
			? new Map(def.paths.map((p, i) => [p, i] as const))
			: null;
	if (bookmarkRank) {
		// 只认书签里的路径；排序遵循用户拖拽出来的顺序，而不是 mtime。
		sorted = sorted.filter((m) => bookmarkRank.has(m.path));
		if (def.sort === "bookmark") {
			sorted.sort(
				(a, b) => (bookmarkRank.get(a.path) ?? 0) - (bookmarkRank.get(b.path) ?? 0),
			);
		}
	}
	const live = sorted.filter((m) => !muteActive(opts.muted, m.path, now));

	if (def.sort !== "bookmark") {
		live.sort((a, b) => {
			switch (def.sort) {
				case "unreadFirst": {
					const d = statusWeight(a.status) - statusWeight(b.status);
					if (d) return d;
					return b.mtime - a.mtime || a.path.localeCompare(b.path);
				}
				case "idle":
					return a.mtime - b.mtime || a.path.localeCompare(b.path);
				case "shuffle": {
					// 种子放最前：相邻日期也能彻底换序（见 hashString 注释）。
					const d = hashString(`${seed}|${a.path}`) - hashString(`${seed}|${b.path}`);
					return d || a.path.localeCompare(b.path);
				}
				case "recent":
				default:
					return b.mtime - a.mtime || a.path.localeCompare(b.path);
			}
		});
	}
	return live;
}

/** 切片（`shown` 为已展示条数）。 */
export function visibleSlice<T>(
	items: readonly T[],
	shown: number,
): { items: T[]; hasMore: boolean } {
	const n = Math.max(0, Math.min(shown, items.length));
	return { items: items.slice(0, n), hasMore: n < items.length };
}

/** 该频道需要读出的属性名（构造 DocMeta 时只取这些键）。 */
export function channelPropKeys(def: ChannelDef): string[] {
	return collectPropKeys(def.chips);
}

/** 领域频道的副标题：`42 篇 · 派生自 关键词/政治`。 */
export function channelSubtitle(def: ChannelDef, count: number): string {
	if (def.source === "domain" && def.domain) {
		const src = def.domain.roots.map((r) => `${r}/${def.domain!.name}`).join(" 或 ");
		return `${count} 篇 · 派生自 ${src}`;
	}
	if (def.source === "bookmark") {
		return `${count} 篇 · Obsidian 书签`;
	}
	const n = def.chips.length;
	return `${count} 篇 · ${n} 个条件`;
}

/** 去掉 YAML frontmatter（预览渲染与摘要共用）。 */
export function stripFrontmatter(text: string): string {
	const t = (text ?? "").replace(/^\uFEFF/, "");
	if (!t.startsWith("---")) return t;
	const end = t.indexOf("\n---", 3);
	return end > 0 ? t.slice(end + 4) : t;
}

/** 行内标记清洗：wikilink 取显示名、链接取文字、去标签/内联字段/强调符。 */
function cleanInline(line: string): string {
	return line
		.replace(/!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, a: string, b?: string) => b || a)
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[[^\]]*::[^\]]*\]/g, " ")
		.replace(/(^|\s)#[\w\u4e00-\u9fa5/-]+/g, " ")
		.replace(/(^|\s)#{2,}\s*/g, "$1")
		.replace(/[*_`~]/g, "")
		.replace(/^>\s?/, "")
		.replace(/^[-*+]\s+/, "")
		.replace(/^\d+[.)]\s+/, "")
		.replace(/\^[a-zA-Z0-9-]+$/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * 这一行是不是"元数据"而不是正文。
 *
 * 老版的坑：直接取前两行，结果满屏「归档 / 不漫游 / #归档 [归档时间::2024-12-30]」——
 * 这些是属性与标签行，读者一条内容都没看到。
 */
function looksLikeMetadata(s: string): boolean {
	if (!s) return true;
	if (s.length <= 4) return true;
	if (/^[\d\s:：.,，、\-–—/年月日时分秒()（）]+$/.test(s)) return true;
	if (/^[^。！？!?；;]*::/.test(s)) return true;
	if (/^[A-Za-z][A-Za-z0-9 _-]{0,11}$/.test(s)) return true;
	if (/^[\w\u4e00-\u9fa5]+(\/[\w\u4e00-\u9fa5]+)+$/.test(s)) return true; // 纯标签路径
	const digits = (s.match(/\d/g) ?? []).length;
	if (digits / s.length > 0.35) return true;
	if (s.replace(/[\s\p{P}]/gu, "").length < 3) return true;
	return false;
}

function looksProse(s: string): boolean {
	if (s.length >= 40) return true;
	return s.length >= 18 && /[。！？；，、,.!?;]/.test(s);
}

/**
 * 卡片摘要：从正文里挑**像正文的**一两行（跳过属性行、标签行、日期行、纯路径）。
 * 只有视图层对可见条目调用它 —— 判定绝不读正文。
 */
export function excerptOf(text: string, max = 110): string {
	const body = stripFrontmatter(text);
	const prose: string[] = [];
	const fallback: string[] = [];
	let inFence = false;
	for (const raw of body.split(/\r?\n/)) {
		const line = raw.trim();
		if (/^```/.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence || !line) continue;
		if (/^#{1,6}\s/.test(line)) continue;
		if (/^!\[/.test(line)) continue;
		if (/^\|/.test(line)) continue;
		if (/^---+$/.test(line)) continue;
		const cleaned = cleanInline(line);
		if (!cleaned || looksLikeMetadata(cleaned)) continue;
		if (looksProse(cleaned)) prose.push(cleaned);
		else fallback.push(cleaned);
		if (prose.length >= 2) break;
	}
	const pool = prose.length ? prose : fallback;
	if (!pool.length) return "";
	let out = pool[0];
	if (pool[1] && out.length < max * 0.6) out += ` ${pool[1]}`;
	return out.length > max ? `${out.slice(0, max)}…` : out;
}

/** 预览正文截断（不把整本长文都塞进侧栏；只在段落边界切）。 */
export function clipMarkdown(markdown: string, maxChars = 2600): { text: string; clipped: boolean } {
	const body = stripFrontmatter(markdown);
	if (body.length <= maxChars) return { text: body, clipped: false };
	const cut = body.lastIndexOf("\n", maxChars);
	const end = cut > maxChars * 0.6 ? cut : maxChars;
	return { text: body.slice(0, end), clipped: true };
}

/** 新建频道的默认壳（id 由调用方给，保证可测）。 */
export function makeChannel(
	id: string,
	name: string,
	chips: FilterChip[] = [],
	sort: ChannelSort = "recent",
): ChannelDef {
	return { id, name, source: "custom", chips, sort, batchSize: DEFAULT_BATCH };
}
