/**
 * 搜索结果的主观反馈与排序权重（纯计算核心，**不 import obsidian**）。
 *
 * 为什么要单独一个文件：这个文件全是零依赖纯函数，能直接进单测。排序权重是
 * 「用户能不能把噪音排出去」的唯一保障，而权重表一旦写错肉眼完全看不出来
 * （结果顺序看起来只是"随机"），必须能被测试钉死。
 *
 * ── 五种反馈，两种作用域 ──
 *   全局（不带 queryHash）：置顶 pin / 收藏 star / 稍后处理 later
 *     语义是「我要留着这篇笔记」—— 与查什么关键词无关。
 *   限定本次检索（带 queryHash）：相关 related / 不相关 unrelated
 *     语义是「这次检索准不准」。同一篇笔记在「明朝经济」下相关、在「明朝政治」下
 *     未必相关 —— 所以**必须**归因到查询，否则一篇好文档会被永久误伤。
 *
 * ── 为什么「不相关」沉底但不隐藏 ──
 *   用户会判错。直接隐藏的话，判错的东西永远看不见、也没机会纠正。
 *   负权重只降序，且带时间衰减（半衰期 UNRELATED_HALFLIFE_DAYS）：
 *   一年前判过「不相关」不该永久压制一篇后来写得很好的笔记。
 */

/** 五种反馈。 */
export type SearchFeedbackVerdict = "pin" | "star" | "later" | "related" | "unrelated";

/** 一条反馈。`queryHash` 有无 = 作用域（见文件头）。 */
export interface SearchFeedback {
	/** 笔记路径 */
	path: string;
	/** 有值 = 只对这一次检索生效；无值 = 全局。 */
	queryHash?: string;
	verdict: SearchFeedbackVerdict;
	/** ISO 时间戳：负权重衰减与 LRU 淘汰都靠它。 */
	at: string;
}

/** 反馈条目上限（超出按时间淘汰最旧的），防止 data.json 变成垃圾场。 */
export const FEEDBACK_MAX = 2000;

/** 「不相关」负权重的半衰期（天）：每过这么多天，打个对折。 */
export const UNRELATED_HALFLIFE_DAYS = 30;

/** 沉底的基准权重：比任何"未被评价"的条目都低，但不为 0（不隐藏）。 */
const UNRELATED_BASE = -1_000_000;

/**
 * 各 verdict 的排序权重。数值间距刻意拉开（×10 递进），便于将来插入新档位。
 * 取「最强的一个」而非累加 —— 理由见 computeWeight 的注释。
 */
export const VERDICT_WEIGHT: Record<SearchFeedbackVerdict, number> = {
	/** 置顶：用户明确要求它排最前，任何其他信号都压不过 */
	pin: 5_000_000,
	/** 收藏：内容偏好，跨查询生效 */
	star: 4_000_000,
	/** 相关：这次检索命中了要点（限定本次查询） */
	related: 3_000_000,
	/** 稍后处理：明确表示"要回来处理"，但不如上面三类急迫 */
	later: 2_000_000,
	/** 不相关：沉底（经时间衰减后仍为负，见 computeWeight） */
	unrelated: UNRELATED_BASE,
};

/** 反馈的展示顺序（菜单分组与统计都按这个序，不另立标准）。 */
export const VERDICT_ORDER: SearchFeedbackVerdict[] = [
	"pin",
	"star",
	"later",
	"related",
	"unrelated",
];

/** 反馈项的中文文案（菜单、统计、tooltip 共用一份，避免各处写法漂移）。 */
export const VERDICT_LABEL: Record<SearchFeedbackVerdict, string> = {
	pin: "置顶",
	star: "收藏",
	later: "稍后处理",
	related: "相关",
	unrelated: "不相关",
};

/** 是否为「限定本次检索」的评价（其余是全局的）。 */
export function isQueryScoped(v: SearchFeedbackVerdict): boolean {
	return v === "related" || v === "unrelated";
}

/**
 * 条目唯一键（**含 verdict**）：精确定位一条反馈，用于查找 / 覆盖 / 取消。
 * ⚠️ 必须含 verdict —— 否则 ★ 与置顶的键都是 path，会互相覆盖
 *   （2026-10-06 单测当场抓到：写入 ★ 后再写置顶，★ 直接消失）。
 */
export function feedbackKey(
	path: string,
	queryHash: string | undefined,
	v: SearchFeedbackVerdict,
): string {
	return isQueryScoped(v)
		? `${v}:${queryHash ?? ""}|${path}`
		: `${v}:${path}`;
}

/**
 * 「这篇在这个查询下的相关性评价」键（**不含 verdict**）：related 与 unrelated
 * 共用它 —— 同一篇笔记在同一查询下两者**互斥**（改判就是覆盖）。
 * pin/star/later 不参与互斥，可与它们并存（那是刻意的，见 computeWeight）。
 */
function pairKey(path: string, queryHash: string | undefined): string {
	return `${queryHash ?? ""}|${path}`;
}

/**
 * 把一条反馈写进列表：同 verdict 精确覆盖 + 相关性互斥清理 + 超限淘汰最旧。
 * 互斥是显式做的，不依赖键的设计 —— 这样"键唯一"与"语义互斥"两件事各自独立、
 * 改其中一件不会连累另一件。
 */
export function upsertFeedback(
	list: SearchFeedback[],
	item: SearchFeedback,
): SearchFeedback[] {
	const out: SearchFeedback[] = [];
	for (const f of list) {
		// 相关性互斥：写入 related 时清掉同 (path, queryHash) 的 unrelated，反之亦然
		if (
			isQueryScoped(item.verdict) &&
			f.path === item.path &&
			f.queryHash === item.queryHash &&
			isQueryScoped(f.verdict)
		) {
			continue;
		}
		// 同 verdict 覆盖（更新 at，用于衰减与 LRU）
		if (feedbackKey(f.path, f.queryHash, f.verdict) === feedbackKey(item.path, item.queryHash, item.verdict)) {
			continue;
		}
		out.push(f);
	}
	out.push({ ...item });
	if (out.length <= FEEDBACK_MAX) return out;
	// 超限：按时间升序砍掉最旧的（保留最近的 FEEDBACK_MAX 条）
	out.sort((a, b) => String(a.at).localeCompare(String(b.at)));
	return out.slice(out.length - FEEDBACK_MAX);
}

/** 移除一条反馈（再次点击同一项 = 取消）。精确定位，不波及其他项。 */
export function removeFeedback(
	list: SearchFeedback[],
	path: string,
	queryHash: string | undefined,
	verdict: SearchFeedbackVerdict,
): SearchFeedback[] {
	const key = feedbackKey(path, queryHash, verdict);
	return list.filter((f) => feedbackKey(f.path, f.queryHash, f.verdict) !== key);
}

/** 某篇笔记在某查询下某项反馈是否已设置（菜单要显示「取消收藏」还是「收藏」）。 */
export function hasFeedback(
	list: SearchFeedback[],
	path: string,
	queryHash: string | undefined,
	verdict: SearchFeedbackVerdict,
): boolean {
	const key = feedbackKey(path, queryHash, verdict);
	return list.some((f) => feedbackKey(f.path, f.queryHash, f.verdict) === key);
}

/** 取某篇笔记在某查询下**所有**已设置的查询内反馈（跨 verdict，用于菜单状态）。 */
export function feedbackFor(
	list: SearchFeedback[],
	path: string,
	queryHash: string | undefined,
): SearchFeedback[] {
	const key = pairKey(path, queryHash);
	return list.filter(
		(f) =>
			isQueryScoped(f.verdict) &&
			`${f.queryHash ?? ""}|${f.path}` === key,
	);
}

/** 指数衰减：半衰期 halfDays，返回 (0,1]。时间戳无法解析时按"不衰减"处理。 */
function decayFactor(at: string, halfDays: number, now: number): number {
	const t = Date.parse(at);
	if (!Number.isFinite(t)) return 1;
	const days = (now - t) / 86_400_000;
	if (days <= 0) return 1;
	return Math.pow(0.5, days / halfDays);
}

/**
 * 一篇笔记在当前查询下的**排序权重**。
 *
 * 取所有生效反馈里**最强的那一个**（不是累加）：pin 与 unrelated 同时存在时
 * （用户先判不相关、后来又置顶）应取 pin；若相加，「同时点了相关和稍后处理」
 * 会把条目顶到不合理的位置。
 * 全局反馈与查询内反馈**同时**参与比较 —— 全局是"我要这篇"，查询内是"这次准"，
 * 两者都是真信号。
 *
 * @param now 注入当前时间（测试固定它，避免时间漂移导致假失败）。
 */
export function computeWeight(
	list: SearchFeedback[],
	path: string,
	queryHash: string | undefined,
	now: number,
): number {
	// 两种作用域都要看：查询内的 related/unrelated + 全局的 pin/star/later
	const globals = list.filter((f) => f.path === path && !isQueryScoped(f.verdict));
	const scoped = feedbackFor(list, path, queryHash);
	// ⚠️ best 必须是 null 而不是 0：「不相关」是**负权重**，若拿 0 当初值，
	//   `w > best` 永远不成立 → 负权重被当成"没评价"丢弃，沉底功能整个失效
	//   （2026-10-06 单测当场抓到：判了不相关，排序毫无变化）。
	let best: number | null = null;
	for (const f of [...globals, ...scoped]) {
		let w = VERDICT_WEIGHT[f.verdict];
		// 只有「不相关」随时间变淡；正向信号永不衰减
		if (f.verdict === "unrelated") w *= decayFactor(f.at, UNRELATED_HALFLIFE_DAYS, now);
		if (best === null || w > best) best = w;
	}
	// null = 完全未被评价 → 走基准排序（标题命中 / mtime）
	return best ?? 0;
}

/**
 * 反馈统计（收藏夹「你的判断」页用）。
 *
 * 关键指标是 `laterStarred`：**你判过「不相关」、后来却收藏了它**的篇数。
 * 这个数字越高说明当次检索噪音越大（第一次根本没搜到你真正要的东西）。
 */
export interface FeedbackStats {
	/** 已评价过的笔记数（去重） */
	judged: number;
	starred: number;
	pinned: number;
	later: number;
	/** 判过相关的篇数（同一篇在多个查询下多次评价只算一次） */
	related: number;
	/** 判过不相关的篇数 */
	unrelated: number;
	/** 其中后来又收藏了的篇数（判断偏差的信号） */
	laterStarred: number;
}

/** 汇总反馈统计。纯函数。 */
export function feedbackStats(list: SearchFeedback[]): FeedbackStats {
	const star = new Set<string>();
	const pin = new Set<string>();
	const later = new Set<string>();
	const rel = new Set<string>();
	const unrel = new Set<string>();
	const all = new Set<string>();
	for (const f of list) {
		all.add(f.path);
		switch (f.verdict) {
			case "star": star.add(f.path); break;
			case "pin": pin.add(f.path); break;
			case "later": later.add(f.path); break;
			case "related": rel.add(f.path); break;
			case "unrelated": unrel.add(f.path); break;
		}
	}
	let laterStarred = 0;
	for (const p of unrel) if (star.has(p)) laterStarred++;
	return {
		judged: all.size,
		starred: star.size,
		pinned: pin.size,
		later: later.size,
		related: rel.size,
		unrelated: unrel.size,
		laterStarred,
	};
}

/**
 * 当前查询的归因哈希。
 *
 * 只取**检索意图**（关键词 + 匹配模式 + 布尔结构），**刻意不含筛选 chip**：
 * 筛选是"临时收窄范围"，不是"换了我要找的东西"。若把 chip 算进哈希，
 * 用户加一个标签筛选就会让之前的相关/不相关评价全部失效。
 */
export function queryFingerprint(input: {
	query: string;
	mode: string;
	any?: string[];
	none?: string[];
}): string {
	const parts = [
		input.mode ?? "",
		(input.query ?? "").trim().toLowerCase(),
		...(input.any ?? []).map((s) => s.trim().toLowerCase()).sort(),
		...(input.none ?? []).map((s) => s.trim().toLowerCase()).sort(),
	];
	// FNV-1a 32bit：够短（存进 data.json 不臃肿）、够稳（同串必同值）
	let h = 0x811c9dc5;
	const s = parts.join("");
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(36);
}