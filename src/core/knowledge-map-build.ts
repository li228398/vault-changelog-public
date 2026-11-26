// 知识地图 · 纯函数核心（不依赖 Obsidian，可在 node/jest 下单测）。
// 分类骨架：以 `关键词/` 开头的标签（防标签污染）；其下第 1 段 = 领域，第 2 段 = 关键词。
// 领域生命周期 5 阶段互斥；趋势线用月度聚合 + 线性回归斜率符号。
//
// 设计来源：文档储存/2026-10-08/知识地图视图-设计方案.md (v3.1)。

/** 生命周期阶段（互斥，单篇只归一个）。 */
export type Stage = 1 | 2 | 3 | 4 | 5;

export const STAGE_NAMES: Record<Stage, string> = {
	1: "采集",
	2: "归类",
	3: "消化",
	4: "产出",
	5: "陈旧",
};

/** 单篇笔记输入的精简视图（由视图层从 Obsidian 提取，纯函数不碰 obsidian）。 */
export interface KmNote {
	path: string;
	/** 原始标签（已去 # 前缀，如 `关键词/联邦/制宪会议`）。 */
	tags: string[];
	/** 入链（被其它笔记引用）数量。 */
	inbound: number;
	/** 阅读状态=已读。 */
	read: boolean;
	/** frontmatter 含评分（数值 > 0）。 */
	hasRating: boolean;
	/** frontmatter 含划线/摘录/annotation 类字段。 */
	hasHighlight: boolean;
	/** 字数。 */
	wordCount: number;
	/** 创建时间戳（ms），用于趋势月度聚合。 */
	createdTs: number;
	/**
	 * 最后修改时间戳（ms，可选）。
	 *
	 * 为什么需要它：`stat.ctime` 在「文件被拷贝/同步进库」时会被刷成导入那一刻，
	 * 整个库的 ctime 全会挤在同一两个月 —— 「仓库全历史变化」的累计曲线就退化成一条竖线
	 * （2026-10-30 用户实测：606 篇全在 2026-08~10，图上只有一个点）。
	 * 而 mtime 在拷贝时通常保留原值（用户库里铺开到 2024-04 起），
	 * 所以该模块用 `min(ctime, mtime)` 当「最早可见时间」。**其它模块仍用 createdTs，不受影响。**
	 */
	mtimeTs?: number;
	/** 是否陈旧（> N 天未改 且无产出）。 */
	stale: boolean;
}

/** 默认标签根（向后兼容旧数据/旧测试）。视图层用设置项 kmTagRoots 传多根覆盖。 */
export const DEFAULT_KM_ROOTS = ["关键词"];

/** 归一化根列表：trim、去尾部斜杠、去空；为空时回退默认根。 */
function normRoots(roots?: string[]): string[] {
	const list = (roots && roots.length ? roots : DEFAULT_KM_ROOTS)
		.map((r) => r.trim().replace(/\/+$/, ""))
		.filter(Boolean);
	return list.length ? list : DEFAULT_KM_ROOTS;
}

/**
 * 匹配任一根：返回 `{ root, rest }`（rest = 根之后的剩余路径，可能为空串）。
 * 例：根 ["文章","关键词"] 命中 `文章/政治/宪法` → `{ root:"文章", rest:"政治/宪法" }`。
 * 不匹配任何根（含仅有普通标签）→ null。
 */
export function matchRoot(tag: string, roots?: string[]): { root: string; rest: string } | null {
	const t = tag.trim();
	for (const r of normRoots(roots)) {
		if (t === r) return { root: r, rest: "" };
		if (t.startsWith(r + "/")) return { root: r, rest: t.slice(r.length + 1) };
	}
	return null;
}

/** 比对键：trim + 转小写（中文不受影响），用于合并 `联邦`/`Federal` 这类变体防碎图。 */
export function kwKey(s: string): string {
	return s.trim().toLowerCase();
}

/** 仅保留以任一根开头的标签（默认 `关键词/`）。 */
export function filterKeywordTags(tags: string[], roots?: string[]): string[] {
	return tags.filter((t) => matchRoot(t, roots) !== null);
}

/** 取 `<根>/<领域>/...` 的「领域」（第 1 段）。非根标签返回 null。 */
export function domainOf(tag: string, roots?: string[]): string | null {
	const m = matchRoot(tag, roots);
	if (!m) return null;
	const seg = m.rest.split("/")[0]?.trim();
	return seg ? seg : null;
}

/** 取「下一层级关键词」（第 2 段）。无则返回 null。 */
export function keywordOf(tag: string, roots?: string[]): string | null {
	const m = matchRoot(tag, roots);
	if (!m) return null;
	const segs = m.rest.split("/").map((s) => s.trim());
	return segs[1] ? segs[1] : null;
}

export interface ClassifyOpts {
	/** 入链达此数即判为「产出」。默认 2（被 ≥2 篇引用才算真正被引用）。 */
	inboundThreshold?: number;
	/** 标签根（默认 `关键词`）；视图层可传多根（如 ["文章","关键词"]）。 */
	roots?: string[];
}

/**
 * 分类生命周期阶段（互斥判定）。
 * ④ 产出：入链 ≥ 阈值（默认 2）。
 * ③ 消化：已读 / 有评分 / 有摘录划线（任一）。
 * ② 归类：有 ≥1 个 `关键词/` 标签。
 * ① 采集：无 `关键词/` 标签（待分流）。
 * ⑤ 陈旧：仅当「未产出且未消化」且陈旧时生效（采集/归类期被冷落 → 归档）。
 *       已消化(③)或已产出(④)的笔记不判陈旧（视为已产生价值）。
 */
export function classifyStage(note: KmNote, opts: ClassifyOpts = {}): Stage {
	const thr = opts.inboundThreshold ?? 2;
	if (note.inbound >= thr) return 4;
	if (note.read || note.hasRating || note.hasHighlight) return 3;
	const base: Stage = filterKeywordTags(note.tags, opts.roots).length > 0 ? 2 : 1;
	if (note.stale) return 5;
	return base;
}

/** 下一层级关键词节点（用于领域卡内展开）。 */
export interface KeywordNode {
	keyword: string;
	display: string;
	docCount: number;
	wordCount: number;
	stageCounts: Record<Stage, number>;
	dominantStage: Stage;
	/**
	 * 月度聚合（YYYY-MM → 篇数，按**创建时间**，升序）。
	 * 用户 2026-10-14：想知道每个子分类「是上升还是衰退」—— 与领域卡同一套趋势口径。
	 */
	monthly: Array<{ month: string; count: number }>;
	trend: "up" | "down" | "flat";
}

/** 领域卡。 */
export interface DomainCard {
	/** 比对键（小写归一）。 */
	key: string;
	/** 展示名（取首次出现的原始写法）。 */
	display: string;
	/** true = 无领域（未挂任何 `关键词/` 标签）。 */
	untagged: boolean;
	docCount: number;
	wordCount: number;
	/** 该领域下出现过的「关键词（第 2 层）」去重数。 */
	keywordCount: number;
	stageCounts: Record<Stage, number>;
	dominantStage: Stage;
	/** 占比分母见调用方（默认全库文档数）。 */
	pct: number;
	keywords: KeywordNode[];
	/** 月度聚合（YYYY-MM → 计数），按月份升序。 */
	monthly: Array<{ month: string; count: number }>;
	trend: "up" | "down" | "flat";
}

export interface KmOverview {
	totalDocs: number;
	totalWords: number;
	totalKeywordTags: number; // 去重后的 `关键词/` 标签数
	untaggedCount: number;
	untaggedPct: number; // 占全库文档数
}

export interface BuildResult {
	overview: KmOverview;
	/** 领域卡（含「无领域」），按 docCount 降序。 */
	cards: DomainCard[];
}

function emptyStageCounts(): Record<Stage, number> {
	return { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
}

function dominantOf(counts: Record<Stage, number>): Stage {
	let best: Stage = 1;
	let bestN = -1;
	for (const s of [1, 2, 3, 4, 5] as Stage[]) {
		if (counts[s] > bestN) {
			bestN = counts[s];
			best = s;
		}
	}
	return best;
}

function monthKey(ts: number): string {
	const d = new Date(ts);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	return `${y}-${m}`;
}

// ── 各领域笔记增长（多重折线图的数据层，2026-10-14）──

/** 增长口径：月增量（当月新建篇数）/ 累计（至今存量）。 */
export type GrowthMode = "monthly" | "cumulative";

/** 一条折线（一个领域；「其他」是调用方合并出来的伪领域）。 */
export interface DomainGrowthSeries {
	key: string;
	display: string;
	/** 颜色由调用方分配（core 不碰颜色，保持纯函数） */
	color: string;
	/** 与 months **等长且已对齐补零**；cumulative 模式下为前缀和 */
	values: number[];
	/** 该领域总篇数（图例悬停用） */
	total: number;
}

export interface DomainGrowthResult {
	/** 对齐后的月份轴（升序，YYYY-MM） */
	months: string[];
	series: DomainGrowthSeries[];
	mode: GrowthMode;
}

/**
 * 把领域卡的月度聚合对齐成可画多重折线的序列。
 *
 * 关键：月份轴取**所有领域的并集再补零**。各领域 `monthly` 只含有数据的月份，
 * 直接画会得到错位的线（这是 bug 不是特性，用户 2026-10-14）。
 * `monthly` 模式给增量、`cumulative` 给前缀和——调用方（图表）自己就能在两种
 * 模式间切换，不必回到这里重算（视图每次 refresh 都全库扫，能不碰就不碰）。
 */
/** "YYYY-MM" → 连续月份索引（年*12+月），用于补空洞。 */
function monthIdx(key: string): number {
	const [y, m] = key.split("-").map(Number);
	return y * 12 + (m - 1);
}

function idxMonth(idx: number): string {
	const y = Math.floor(idx / 12);
	const m = (idx % 12) + 1;
	return `${y}-${String(m).padStart(2, "0")}`;
}

/**
 * 把月份轴补成**连续**区间（上限 60 个月，防脏数据把轴拉成 300 个月）。
 *
 * 2026-10-28 · 验收 BH-41「折线图为空但数值不是空的」：
 * 全库笔记若集中创建在同一个月（本库大量文件是 2026-07-28 一次性导入的），
 * 月份轴只剩 **1 个点**，polyline 一条坐标画不出线 → 图看着是空的，图例数字却非空。
 * 补成连续区间后至少两端有 0 值锚点，再加「不足 2 个月就向前补 1 个月」，线必然可见。
 */
function fillMonthGaps(from: string, to: string): string[] {
	const a = monthIdx(from);
	const b = monthIdx(to);
	if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return [from];
	const start = Math.max(a, b - 59);
	const out: string[] = [];
	for (let i = start; i <= b; i++) out.push(idxMonth(i));
	return out;
}

export function buildDomainGrowthSeries(
	cards: Array<Pick<DomainCard, "key" | "display" | "docCount" | "monthly">>,
	mode: GrowthMode = "monthly",
): DomainGrowthResult {
	const raw = [...new Set(cards.flatMap((c) => c.monthly.map((m) => m.month)))].sort();
	let months = raw.length ? fillMonthGaps(raw[0], raw[raw.length - 1]) : [];
	// 单月数据 → 向前补一个月，保证折线至少有两点可画（见 fillMonthGaps 注释）
	if (months.length === 1) months = [idxMonth(monthIdx(months[0]) - 1), months[0]];
	const series: DomainGrowthSeries[] = cards.map((c) => {
		const byMonth = new Map(c.monthly.map((m) => [m.month, m.count]));
		let acc = 0;
		const values = months.map((m) => {
			acc += byMonth.get(m) ?? 0;
			return mode === "cumulative" ? acc : byMonth.get(m) ?? 0;
		});
		return { key: c.key, display: c.display, color: "", values, total: c.docCount };
	});
	return { months, series, mode };
}

/**
 * 月度聚合 + 趋势线（线性最小二乘斜率符号）。
 * flat 阈值：|slope| < 总篇数/月数的一个小数，避免极小波动误判。
 */
export function computeTrend(monthly: Array<{ month: string; count: number }>): "up" | "down" | "flat" {
	const ys = monthly.map((m) => m.count);
	const n = ys.length;
	if (n < 2) return "flat";
	const xs = ys.map((_, i) => i);
	const meanX = xs.reduce((a, b) => a + b, 0) / n;
	const meanY = ys.reduce((a, b) => a + b, 0) / n;
	let num = 0;
	let den = 0;
	for (let i = 0; i < n; i++) {
		num += (xs[i] - meanX) * (ys[i] - meanY);
		den += (xs[i] - meanX) ** 2;
	}
	if (den === 0) return "flat";
	const slope = num / den;
	// flat 阈值：斜率绝对值 < 0.05 × 平均月增量 且 整体波动小
	const tol = Math.max(0.05, Math.abs(meanY) * 0.05);
	if (Math.abs(slope) < tol) return "flat";
	return slope > 0 ? "up" : "down";
}

/**
 * 把一篇笔记挂到其每条「领域」路径下（多领域 → 多次计数，符合标签重叠语义）。
 * 同一领域内对某篇只计一次（按 path 去重）。
 */
export function buildDomainCards(notes: KmNote[], opts: ClassifyOpts = {}): BuildResult {
	const totalDocs = notes.length;
	const totalWords = notes.reduce((s, n) => s + n.wordCount, 0);

	// 收集全部去重 `关键词/` 标签
	const kwTagSet = new Set<string>();
	// 领域维度聚合
	const byDomain = new Map<
		string,
		{
			display: string;
			paths: Set<string>;
			words: number;
			keywordSeen: Set<string>;
			stage: Record<Stage, number>;
			monthPath: Map<string, Set<string>>; // month -> 篇集合（去重）
			keywordNodes: Map<
				string,
				{ display: string; paths: Set<string>; words: number; stage: Record<Stage, number>; monthPath: Map<string, Set<string>> }
			>;
		}
	>();

	let untaggedCount = 0;

	for (const note of notes) {
		const kwTags = filterKeywordTags(note.tags, opts.roots);
		for (const t of kwTags) kwTagSet.add(t);

		const stage = classifyStage(note, opts);

		if (kwTags.length === 0) {
			untaggedCount++;
			continue;
		}

		// 按「领域」分组（同篇可属于多个领域）
		const domains = new Set<string>();
		const kwMap = new Map<string, string>(); // domain -> keyword(第2层)
		for (const t of kwTags) {
			const d = domainOf(t, opts.roots);
			if (!d) continue;
			domains.add(d);
			const k = keywordOf(t, opts.roots);
			if (k) kwMap.set(d, k);
		}
		const mk = monthKey(note.createdTs);

		for (const d of domains) {
			const key = kwKey(d);
			let agg = byDomain.get(key);
			if (!agg) {
				agg = {
					display: d,
					paths: new Set(),
					words: 0,
					keywordSeen: new Set(),
					stage: emptyStageCounts(),
					monthPath: new Map(),
					keywordNodes: new Map(),
				};
				byDomain.set(key, agg);
			}
			if (!agg.paths.has(note.path)) {
				agg.paths.add(note.path);
				agg.words += note.wordCount;
				agg.stage[stage]++;
			}
			// 月度聚合（按篇去重，避免同篇多标签重复计月）
			let mp = agg.monthPath.get(mk);
			if (!mp) {
				mp = new Set();
				agg.monthPath.set(mk, mp);
			}
			mp.add(note.path);

			// 下一层级关键词
			const k = kwMap.get(d);
			if (k) {
				agg.keywordSeen.add(k);
				const kkey = kwKey(k);
				let kn = agg.keywordNodes.get(kkey);
				if (!kn) {
					kn = { display: k, paths: new Set(), words: 0, stage: emptyStageCounts(), monthPath: new Map() };
					agg.keywordNodes.set(kkey, kn);
				}
				if (!kn.paths.has(note.path)) {
					kn.paths.add(note.path);
					kn.words += note.wordCount;
					kn.stage[stage]++;
				}
				// 子分类也要能看趋势（用户 2026-10-14）：月度按篇去重，与领域同口径
				let kmp = kn.monthPath.get(mk);
				if (!kmp) {
					kmp = new Set();
					kn.monthPath.set(mk, kmp);
				}
				kmp.add(note.path);
			}
		}
	}

	const cards: DomainCard[] = [];
	for (const [key, agg] of byDomain) {
		const monthly = Array.from(agg.monthPath.entries())
			.sort((a, b) => a[0].localeCompare(b[0]))
			.map(([month, set]) => ({ month, count: set.size }));
		const keywords: KeywordNode[] = Array.from(agg.keywordNodes.entries())
			.map(([kkey, kn]) => {
				const kwMonthly = Array.from(kn.monthPath.entries())
					.sort((a, b) => a[0].localeCompare(b[0]))
					.map(([month, set]) => ({ month, count: set.size }));
				return {
					keyword: kkey,
					display: kn.display,
					docCount: kn.paths.size,
					wordCount: kn.words,
					stageCounts: kn.stage,
					dominantStage: dominantOf(kn.stage),
					monthly: kwMonthly,
					trend: computeTrend(kwMonthly),
				};
			})
			.sort((a, b) => b.docCount - a.docCount);
		cards.push({
			key,
			display: agg.display,
			untagged: false,
			docCount: agg.paths.size,
			wordCount: agg.words,
			keywordCount: agg.keywordSeen.size,
			stageCounts: agg.stage,
			dominantStage: dominantOf(agg.stage),
			pct: totalDocs > 0 ? agg.paths.size / totalDocs : 0,
			keywords,
			monthly,
			trend: computeTrend(monthly),
		});
	}
	cards.sort((a, b) => b.docCount - a.docCount);

	// 「无领域」卡（始终存在）
	const untaggedCard: DomainCard = {
		key: "__untagged__",
		display: "无领域",
		untagged: true,
		docCount: untaggedCount,
		wordCount: notes
			.filter((n) => filterKeywordTags(n.tags, opts.roots).length === 0)
			.reduce((s, n) => s + n.wordCount, 0),
		keywordCount: 0,
		stageCounts: emptyStageCounts(),
		dominantStage: 1,
		pct: totalDocs > 0 ? untaggedCount / totalDocs : 0,
		keywords: [],
		monthly: [],
		trend: "flat",
	};
	// 计算「无领域」生命周期分布
	const untaggedStage = emptyStageCounts();
	for (const n of notes) {
		if (filterKeywordTags(n.tags, opts.roots).length === 0) untaggedStage[classifyStage(n, opts)]++;
	}
	untaggedCard.stageCounts = untaggedStage;
	untaggedCard.dominantStage = dominantOf(untaggedStage);

	const overview: KmOverview = {
		totalDocs,
		totalWords,
		totalKeywordTags: kwTagSet.size,
		untaggedCount,
		untaggedPct: totalDocs > 0 ? untaggedCount / totalDocs : 0,
	};

	return { overview, cards: [...cards, untaggedCard] };
}

// ── 知识矩形树图（2026-10-16）──
// 把领域卡转成「领域 → 关键词」两层树图数据：面积度量二选一（篇数/字数），
// 超出展示上限的层合并为「其他」伪节点（不可点击，避免碎块不可读）。
// 数据零额外成本：全部字段都已在 DomainCard / KeywordNode 里算好。

/** 树图最多直接画多少个领域（超出合并「其他 N 个领域」；与占比图同阈值）。 */
export const KM_TREEMAP_MAX_DOMAINS = 12;
/** 每个领域最多直接画多少个关键词（超出合并「其他 N 个」）。 */
export const KM_TREEMAP_MAX_KEYWORDS = 8;

/** 矩形树图节点：领域（第 1 层）或其下关键词（第 2 层）。 */
export interface KmTreemapNode {
	/** 稳定 key（领域 key / `领域key/关键词key` / 合并伪节点 key）。 */
	key: string;
	/** 展示名。 */
	display: string;
	/** 文档数（面积度量之一）。 */
	docCount: number;
	/** 总字数（面积度量之一）。 */
	wordCount: number;
	/** 子节点（仅领域节点有关键词；合并/无领域节点为空）。 */
	children: KmTreemapNode[];
	/** 所属领域 key（弹窗按它过滤文件；`__untagged__` = 无领域；合并节点为 null）。 */
	domainKey: string | null;
	/** 所属领域展示名（弹窗标题用）。 */
	domainDisplay: string | null;
	/** 关键词 key（弹窗按它过滤文件；领域/合并节点为 null）。 */
	keywordKey: string | null;
	/** true = 「无领域」节点（中性灰）。 */
	untagged: boolean;
	/** true = 「其他」合并块（不可点击）。 */
	merged: boolean;
	/**
	 * true = 树图里的**聚合分组块**（2026-11-06 两级下钻）：
	 * 目前只有「有领域」一个 —— 把所有具名领域并成一块，点它才进入各领域。
	 * 无领域占比过高时（真实库 585/622），直接铺领域会让具名领域被挤成肉眼看不见的细线。
	 */
	isGroup?: boolean;
}

export interface KmTreemapOpts {
	/** 最多展示多少个领域，默认 KM_TREEMAP_MAX_DOMAINS。 */
	maxDomains?: number;
	/** 每个领域最多展示多少个关键词，默认 KM_TREEMAP_MAX_KEYWORDS。 */
	maxKeywords?: number;
}

function sumNodes(nodes: Array<{ docCount: number; wordCount: number }>): { docCount: number; wordCount: number } {
	return {
		docCount: nodes.reduce((s, n) => s + n.docCount, 0),
		wordCount: nodes.reduce((s, n) => s + n.wordCount, 0),
	};
}

/**
 * 由领域卡构建矩形树图数据（领域 → 关键词两层）。
 * 0 篇的领域不进树图；「无领域」作为末尾中性灰节点（它常常是不小的一块，藏起来会误导）。
 */
export function buildKmTreemap(cards: DomainCard[], opts: KmTreemapOpts = {}): KmTreemapNode[] {
	const maxD = Math.max(1, opts.maxDomains ?? KM_TREEMAP_MAX_DOMAINS);
	const maxK = Math.max(1, opts.maxKeywords ?? KM_TREEMAP_MAX_KEYWORDS);

	const named = cards
		.filter((c) => !c.untagged && c.docCount > 0)
		.sort((a, b) => b.docCount - a.docCount || a.display.localeCompare(b.display, "zh"));
	const untagged = cards.find((c) => c.untagged && c.docCount > 0);

	const out: KmTreemapNode[] = [];
	for (const c of named.slice(0, maxD)) {
		const kws = c.keywords.filter((k) => k.docCount > 0);
		const children: KmTreemapNode[] = kws.slice(0, maxK).map((k) => ({
			key: `${c.key}/${k.keyword}`,
			display: k.display,
			docCount: k.docCount,
			wordCount: k.wordCount,
			children: [],
			domainKey: c.key,
			domainDisplay: c.display,
			keywordKey: k.keyword,
			untagged: false,
			merged: false,
		}));
		const rest = kws.slice(maxK);
		if (rest.length > 0) {
			const s = sumNodes(rest);
			children.push({
				key: `${c.key}/__other__`,
				display: `其他 ${rest.length} 个`,
				docCount: s.docCount,
				wordCount: s.wordCount,
				children: [],
				domainKey: c.key,
				domainDisplay: c.display,
				keywordKey: null,
				untagged: false,
				merged: true,
			});
		}
		out.push({
			key: c.key,
			display: c.display,
			docCount: c.docCount,
			wordCount: c.wordCount,
			children,
			domainKey: c.key,
			domainDisplay: c.display,
			keywordKey: null,
			untagged: false,
			merged: false,
		});
	}

	const restDomains = named.slice(maxD);
	if (restDomains.length > 0) {
		const s = sumNodes(restDomains);
		out.push({
			key: "__other_domains__",
			display: `其他 ${restDomains.length} 个领域`,
			docCount: s.docCount,
			wordCount: s.wordCount,
			children: [],
			domainKey: null,
			domainDisplay: null,
			keywordKey: null,
			untagged: false,
			merged: true,
		});
	}

	if (untagged) {
		out.push({
			key: "__untagged__",
			display: "无领域",
			docCount: untagged.docCount,
			wordCount: untagged.wordCount,
			children: [],
			domainKey: "__untagged__",
			domainDisplay: "无领域",
			keywordKey: null,
			untagged: true,
			merged: false,
		});
	}
	return out;
}

/** 关键词共现对（⑤）。 */
export interface KeywordCoPair {
	/** 关键词 A 展示名（第 2 层）。 */
	a: string;
	/** 关键词 B 展示名（第 2 层）。 */
	b: string;
	/** 共现篇数（同一篇同时含 A、B）。 */
	count: number;
	/** A 所属领域（若可判定）。 */
	domainA: string | null;
	/** B 所属领域（若可判定）。 */
	domainB: string | null;
}

/**
 * 关键词共现 TOP N（⑤）：同一篇笔记里同时出现的关键词（第 2 层）对，
 * 揭示未被标签直接表达的隐含关联（含跨领域桥梁）。
 * - 仅计 `关键词/` 标签的第 2 层关键词；
 * - 同篇内对关键词去重（一篇里重复同一个关键词只算一次）；
 * - 仅返回共现 ≥ minCount 的对，按 count 降序取前 topN；
 * - 跨领域对（domainA !== domainB）在视图里额外标注「跨域」。
 */
export function computeKeywordCooccurrence(notes: KmNote[], topN = 10, minCount = 2, roots?: string[]): KeywordCoPair[] {
	// 全局「关键词展示名 → 所属领域」映射（取首次出现的原始领域写法）。
	const kwDomain = new Map<string, string>();
	// 共现计数：key = 排序后的两关键词键拼接（用 \0 分隔避免交叉误拼）。
	const counts = new Map<
		string,
		{ a: string; b: string; n: number; dA: string | null; dB: string | null }
	>();

	for (const note of notes) {
		const seen = new Set<string>();
		const pairs: Array<{ kw: string; dom: string | null }> = [];
		for (const t of note.tags) {
			if (matchRoot(t, roots) === null) continue;
			const kw = keywordOf(t, roots);
			const dom = domainOf(t, roots);
			if (!kw) continue;
			const k = kwKey(kw);
			if (seen.has(k)) continue;
			seen.add(k);
			if (dom && !kwDomain.has(k)) kwDomain.set(k, dom);
			pairs.push({ kw, dom });
		}
		for (let i = 0; i < pairs.length; i++) {
			for (let j = i + 1; j < pairs.length; j++) {
				const x = pairs[i];
				const y = pairs[j];
				const ka = kwKey(x.kw);
				const kb = kwKey(y.kw);
				const lo = ka < kb ? x : y;
				const hi = ka < kb ? y : x;
				const key = ka + " " + kb;
				let rec = counts.get(key);
				if (!rec) {
					rec = { a: lo.kw, b: hi.kw, n: 0, dA: lo.dom, dB: hi.dom };
					counts.set(key, rec);
				}
				rec.n++;
			}
		}
	}

	return Array.from(counts.values())
		.filter((c) => c.n >= minCount)
		.sort((c1, c2) => c2.n - c1.n)
		.slice(0, topN)
		.map((c) => ({ a: c.a, b: c.b, count: c.n, domainA: c.dA, domainB: c.dB }));
}

/**
 * 找出「同一篇里同时含关键词 a 与 b」的笔记路径（供 ⑤ 共现对下钻到具体笔记）。
 * 关键词按 kwKey 归一匹配；返回路径按字典序稳定排序。
 */
export function notesCooccurring(notes: KmNote[], a: string, b: string, roots?: string[]): string[] {
	const ka = kwKey(a);
	const kb = kwKey(b);
	const out: string[] = [];
	for (const note of notes) {
		const set = new Set<string>();
		for (const t of note.tags) {
			if (matchRoot(t, roots) === null) continue;
			const kw = keywordOf(t, roots);
			if (kw) set.add(kwKey(kw));
		}
		if (set.has(ka) && set.has(kb)) out.push(note.path);
	}
	return out.sort((x, y) => x.localeCompare(y));
}

/** 词云条目（⑥）：第 2 层关键词在某月份（或全部）的聚合。 */
export interface KeywordCloudItem {
	/** kwKey 归一键。 */
	keyword: string;
	/** 展示名（首次出现的原始写法）。 */
	display: string;
	/** 完整标签（首次出现的那条，如 `关键词/联邦/制宪会议`），供点击跳转搜索。 */
	tag: string;
	/** 涉及文档数（决定字号）。 */
	docCount: number;
	/** 字数合计。 */
	wordCount: number;
	/** 所属领域展示名（取首次出现；纯 `关键词/领域` 无第 2 层的不进词云）。 */
	domain: string | null;
}

/**
 * 词云时间轴的月份列表（YYYY-MM 升序）。
 * 只统计「带 `关键词/` 标签的笔记」的创建月份——空月份没有词云意义。
 */
export function keywordMonths(notes: KmNote[], roots?: string[]): string[] {
	const set = new Set<string>();
	for (const n of notes) {
		if (filterKeywordTags(n.tags, roots).length === 0) continue;
		set.add(monthKey(n.createdTs));
	}
	return Array.from(set).sort((a, b) => a.localeCompare(b));
}

/**
 * 关键词词云（⑥）：领域下第 2 层关键词的文档数聚合。
 * month=null → 全部月份；否则只统计创建于该月的笔记。
 * 同一篇内同一关键词去重；跨领域同名关键词合并为一条（领域取首次出现的写法）。
 */
export function computeKeywordCloud(notes: KmNote[], month: string | null, roots?: string[]): KeywordCloudItem[] {
	const agg = new Map<
		string,
		{ display: string; tag: string; paths: Set<string>; words: number; domain: string | null }
	>();
	for (const note of notes) {
		if (month !== null && monthKey(note.createdTs) !== month) continue;
		const seen = new Set<string>();
		for (const t of filterKeywordTags(note.tags, roots)) {
			const kw = keywordOf(t, roots);
			if (!kw) continue;
			const k = kwKey(kw);
			if (seen.has(k)) continue;
			seen.add(k);
			let rec = agg.get(k);
			if (!rec) {
				rec = { display: kw, tag: t, paths: new Set(), words: 0, domain: domainOf(t, roots) };
				agg.set(k, rec);
			}
			if (!rec.paths.has(note.path)) {
				rec.paths.add(note.path);
				rec.words += note.wordCount;
			}
		}
	}
	return Array.from(agg.entries())
		.map(([keyword, r]) => ({
			keyword,
			display: r.display,
			tag: r.tag,
			docCount: r.paths.size,
			wordCount: r.words,
			domain: r.domain,
		}))
		.sort((a, b) => b.docCount - a.docCount || a.keyword.localeCompare(b.keyword));
}
