/**
 * 变更总览条 · 「标记层」的**纯函数**与类型（零 Obsidian / DOM 依赖，可直接单测）。
 *
 * 分工：本文件只做「算」——搜索命中、书签归位、TODO、章节、密度、点空白翻页的判定；
 * 真正的 DOM 渲染在 change-ruler.ts。抽出来是为了让这些规则能被 `npm test` 保护。
 */

/** 标记种类：搜索命中 / 书签 / 待办 / 光标。 */
export type RulerMarkKind = "search" | "bookmark" | "todo" | "cursor";

/** 总览条上的一条标记 */
export interface RulerMark {
	/** 1-based 行号（光标标记允许带 endLine 表示选区） */
	line: number;
	kind: RulerMarkKind;
	/** 悬停 / 跳转提示文案（如书签备注、搜索词），可空 */
	label?: string;
}

/** 章节色带的起点（某个标题所在行） */
export interface RulerSection {
	/** 1-based 行号 */
	line: number;
	/** 标题层级 1~6 */
	level: number;
}

/** 书签锚点：行号 + 该行文本（文本用于在行号漂移后重新归位） */
export interface RulerBookmark {
	line: number;
	/** 书签所在行的原文（trim 后比较） */
	text: string;
}

/** 各标记种类的颜色（与 change-ruler.ts 的绿/琥珀并列；色相区分明显）。 */
export const MARK_COLORS: Record<RulerMarkKind, string> = {
	search: "rgb(64, 132, 214)", // 蓝：搜索命中
	bookmark: "rgb(150, 92, 214)", // 紫：书签
	todo: "rgb(226, 130, 40)", // 橙：未勾选任务 / TODO
	cursor: "rgba(128, 128, 128, 0.9)", // 灰：光标
};

/** 标记种类的中文名（提示文案用）。 */
export const MARK_LABELS: Record<RulerMarkKind, string> = {
	search: "搜索命中",
	bookmark: "书签",
	todo: "待办",
	cursor: "光标",
};

/** 默认单次最多收集多少条标记（防超长文档把 DOM 撑爆）。 */
export const MARK_LIMIT = 400;

/**
 * 文档行文本 → 包含 query（忽略大小写、去首尾空白）的 1-based 行号。
 * 用于「把选中内容标为搜索命中」。
 */
export function findOccurrenceLines(
	lines: readonly string[],
	query: string,
	limit = MARK_LIMIT,
): number[] {
	const q = String(query ?? "").trim().toLowerCase();
	if (!q) return [];
	const out: number[] = [];
	for (let i = 0; i < lines.length && out.length < limit; i++) {
		if (String(lines[i] ?? "").toLowerCase().includes(q)) out.push(i + 1);
	}
	return out;
}

/**
 * 书签归位：在文档里找与 `bm.text`（trim 后）完全相同的行，取**离原行号最近**的一条。
 * 行号漂移（上方增删行）后仍能贴回原内容；内容被删/改则返回 null（该条不显示）。
 */
export function resolveBookmarkLine(
	lines: readonly string[],
	bm: RulerBookmark,
): number | null {
	const t = String(bm?.text ?? "").trim();
	if (!t) return null;
	let best: number | null = null;
	let bestD = Number.POSITIVE_INFINITY;
	for (let i = 0; i < lines.length; i++) {
		if (String(lines[i] ?? "").trim() !== t) continue;
		const d = Math.abs(i + 1 - (bm.line || 1));
		if (d < bestD) {
			bestD = d;
			best = i + 1;
		}
	}
	return best;
}

/** TODO / FIXME / XXX 关键字（词边界，避免误伤 `TODOS` 之类的普通词）。 */
const TODO_KEYWORD_RE = /\b(TODO|FIXME|XXX)\b/i;
/** 未勾选任务：`- [ ]` / `* [ ]` / `+ [ ]`（勾选 `[x]` 不算）。 */
const TODO_BOX_RE = /^\s*[-*+]\s*\[[ \t]\]/;

/**
 * 文档行文本 → 待办标记行号：未勾选任务 或 含 TODO/FIXME/XXX 关键字。
 * @param limit 上限，防超长文档
 */
export function collectTodoLines(lines: readonly string[], limit = MARK_LIMIT): number[] {
	const out: number[] = [];
	for (let i = 0; i < lines.length && out.length < limit; i++) {
		const s = String(lines[i] ?? "");
		if (TODO_BOX_RE.test(s) || TODO_KEYWORD_RE.test(s)) out.push(i + 1);
	}
	return out;
}

/**
 * 文档行文本 → 章节起点（`#`~`maxLevel` 级标题所在行）。
 * 供总览条画「章节色带」，一眼看出文档分区。
 */
export function computeSections(
	lines: readonly string[],
	maxLevel = 3,
	limit = 300,
): RulerSection[] {
	const out: RulerSection[] = [];
	for (let i = 0; i < lines.length && out.length < limit; i++) {
		const m = /^(#{1,6})\s+\S/.exec(String(lines[i] ?? ""));
		if (!m) continue;
		const level = m[1].length;
		if (level <= maxLevel) out.push({ line: i + 1, level });
	}
	return out;
}

/**
 * 点击是否落在「空白轨道」上（所有色块的纵向范围之外，含 margin 像素容差）。
 * 语义（2026-10-10 需求 ⑨）：点空白轨道 = 翻页；点在/贴着某个色块 = 跳到那处改动。
 * 这样既保留「点色块跳转」的既有契约，又拿到「点空白翻页」。
 */
export function isOnEmptyTrack(
	y: number,
	segs: readonly { top: number; h: number }[],
	margin = 4,
): boolean {
	for (const s of segs) {
		if (y >= s.top - margin && y <= s.top + s.h + margin) return false;
	}
	return true;
}

/**
 * 密度聚合的透明度：同一处叠了 `count` 段改动时越叠越深（VS Code overview ruler 观感）。
 * count ≤ 1 时返回 1（保持原来的实心观感，不改变单块的既有效果）。
 */
export function densityAlpha(count: number, base = 0.45, step = 0.18): number {
	if (!Number.isFinite(count) || count <= 1) return 1;
	return Math.min(1, base + step * (count - 1));
}

/** 一段的行区间（只要 start/end/parts；`RulerSegment` 天然满足此形状）。 */
export interface RulerSpan {
	start: number;
	end: number;
	parts?: { start: number; end: number }[];
}

/**
 * 光标所在行属于「第几处改动」（0-based；不在任何改动上返回 -1）。
 *
 * 口径（2026-10-25，与浮条序号强相关，别乱改）：
 *  - 先用 `parts`（真实子区间）判定 —— 视觉合并出来的**空隙行并没有被改**，
 *    光标停在那里时不该声称"你在第 3 处"；显示 `— / n` 更诚实。
 *  - 下标与 `pickNextSegment` / 点击色块同一坐标系（都是 merge 后的段），
 *    否则会出现"浮条说 3/12、按 ↓ 却跳到第 5 块"。
 */
export function segmentIndexAt(segs: readonly RulerSpan[], line: number): number {
	if (!Number.isFinite(line)) return -1;
	for (let i = 0; i < segs.length; i++) {
		const s = segs[i];
		const parts = s.parts && s.parts.length ? s.parts : [{ start: s.start, end: s.end }];
		for (const p of parts) {
			if (line >= p.start && line <= p.end) return i;
		}
	}
	return -1;
}

/** 给定行号序列 → 相邻重复合并为不重复的顺序数组（保持升序）。 */
export function uniqSorted(lines: readonly number[]): number[] {
	const s = [...lines].sort((a, b) => a - b);
	const out: number[] = [];
	for (const n of s) if (out[out.length - 1] !== n) out.push(n);
	return out;
}
