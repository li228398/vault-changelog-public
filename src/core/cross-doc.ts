// 跨文档重复：**纯逻辑层**（不碰 obsidian / vault，可在 node 里直接单测）。
// ------------------------------------------------------------------
// 设计前提（用户 2026-10-06 拍板）：
//   · **不主动探查** —— 不在后台/编辑时扫全库（用户的库量级一大就会卡）；
//     只在用户「手动标记一段为基准」时跑一次扫描，扫完只存结果。
//   · 基准由**用户发现后手动标记**，不做两两互比。
//   · 关系只有一种：「我标的这段」 ↔ 「全库里同文的其它位置」。
//
// 判定口径：忽略空白与标点、全半角、大小写（与本文档内判重同一思路），
// 但**独立实现**而不复用 doc-dup 的归一化 —— 那套是为"最长重复子串"设计的，
// 跨文档要的是"与基准同文"，口径更简单也更可预测。
//
// 存储/扫描/UI 在 ui/cross-doc.ts；本文件只放能被单测的纯函数。

// 双链屏蔽表与 doc-dup 同源（SSOT：正则只写一份，见 doc-dup.linkMaskOf 的「不切段」说明）
import { headingMaskOf, linkMaskOf } from "./doc-dup";

/** 判重下限：低于这个字数的基准没有意义（4 字在中文里几乎处处相同）。 */
export const CROSS_MIN_CHARS = 12;

/** 基准上限（防止把整篇塞进去当基准）。 */
export const CROSS_MAX_CHARS = 500;

/** 基准清单上限（设置里存，超出丢最早的一条）。 */
export const CROSS_MAX_BASELINES = 50;

/** 一处命中（原文区间 + 行号，1 起）。 */
export interface CrossHit {
	/** 0-based 起点（含） */
	from: number;
	/** 0-based 终点（不含） */
	to: number;
	/** 1 起行号 */
	line: number;
}

/** 用户手动标记的一条基准。 */
export interface CrossBaseline {
	id: string;
	/**
	 * 旧口径兼容标记：2026-10-13 起 normText 按「剔除双链」口径计算。
	 * 缺省 = 旧数据 → 管理器 save 时按 rawText 重算一次并置位（见 ui/cross-doc.ts 的迁移）。
	 */
	linksStripped?: boolean;
	/** 原文（用户当时选中的那段，展示用） */
	rawText: string;
	/** 归一化文本（比对的唯一依据，避免每次都重新归一化） */
	normText: string;
	/** 基准所在文件（软锚点：文件被改名/移动时要能找回） */
	path: string;
	/** 基准所在标题链（面包屑），标题改了更好认 */
	headingTrail: string;
	/** 基准所在行（1 起，仅用于找回与展示） */
	line: number;
	createdAt: string;
	/** 上次扫描时间（ISO）；undefined = 从未扫过 */
	scannedAt?: string;
	/** 上次扫描的命中文件数（不含基准自身所在文件） */
	hitFiles?: number;
}

/** 需要被忽略的字符：空白 + 常见标点（中英）+ 零宽字符。 */
const IGNORED_RE = /[\s　-〿＀-￯!-/:-@[-`{-~·—…、。，；：？！“”‘’（）《》【】]/g;

/**
 * 跨文档比对用的归一化：去空白与标点、转小写、全角转半角（ASCII 区）。
 * 保留汉字与字母数字 —— 基准与候选只要这些一致就算同文。
 *
 * @param ignoreLinks 双链 / 嵌入整段剔除（默认 true，用户 2026-10-13 要求忽略双链）；
 *  链接文字（别名）也一并去掉——否则「同一段话在不同文件里指向不同链接」会被误判成不同。
 */
export function normalizeForMatch(text: string, ignoreLinks = true): string {
	if (!text) return "";
	const src = ignoreLinks ? text.replace(/!?\[\[[^\[\]\n]*\]\]/g, "") : text;
	return src
		.replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)) // 全角→半角
		.toLowerCase()
		.replace(IGNORED_RE, "");
}

/**
 * 在正文里找出所有与基准同文的位置。
 * 做法与 doc-dup 一致但更简单：归一化时**同时记下每个字符在原文的下标**，
 * 命中位置再映射回原文区间（不映射就会拿归一化下标去切原文，切出乱码）。
 *
 * @param content 候选文件全文
 * @param normBaseline 基准的归一化文本
 * @param minLength 基准长度下限（低于则直接判定"不可作基准"，返回空）
 *
 * 注：命中区间**不含首尾标点** —— 标点本就不参与比对，也不该被染色 / 删除。
 */
export function findBaselineMatches(
	content: string,
	normBaseline: string,
	minLength = CROSS_MIN_CHARS,
	ignoreLinks = true,
	ignoreHeadings = true,
): CrossHit[] {
	if (!content || !normBaseline || normBaseline.length < minLength) return [];
	// 基准本身太短 → 全库必然"命中一片"，宁可不报
	const needle = normBaseline;

	// 双链 / 嵌入：字符不进归一化（用户 2026-10-13 要求忽略双链）。
	// 与 doc-dup 同口径：**不切内容**，只是这些字符不参与比对（位置映射天然跳过它们）。
	const lm = ignoreLinks ? linkMaskOf(content) : null;
	// 标题行：**切段**（不参与比对，也不与正文桥接）—— 用户 2026-10-16「忽略大纲」，
	// 免得和「超级大纲」的标题标记在同一行叠样式。
	const hm = ignoreHeadings ? headingMaskOf(content) : null;

	const hits: CrossHit[] = [];
	/** 在 [from,to) 这一段里做归一化 + 下标映射 + 查找（段间绝不桥接）。 */
	const scan = (from: number, to: number): void => {
		const norm: string[] = [];
		const map: number[] = [];
		for (let i = from; i < to; i++) {
			if (lm?.[i]) continue;
			const n = normalizeForMatch(content[i]);
			if (!n) continue;
			norm.push(n);
			map.push(i);
		}
		const hay = norm.join("");
		if (!hay) return;
		let at = hay.indexOf(needle);
		while (at >= 0) {
			const f = map[at];
			hits.push({ from: f, to: map[at + needle.length - 1] + 1, line: content.slice(0, f).split("\n").length });
			at = hay.indexOf(needle, at + needle.length); // 不重叠命中
		}
	};

	if (!hm) {
		scan(0, content.length);
	} else {
		// hm 覆盖标题行 → 按它的补集切段
		let segStart = 0;
		for (let i = 0; i < content.length; i++) {
			if (!hm[i]) continue;
			if (segStart < i) scan(segStart, i);
			segStart = i + 1;
		}
		if (segStart < content.length) scan(segStart, content.length);
	}
	return hits;
}

/** 归一化基准：不足下限或超上限时返回 null（调用方据此拒绝建基准并给出原因）。 */
export function makeBaselineText(raw: string): { normText: string } | { error: string } {
	const text = (raw ?? "").trim();
	if (!text) return { error: "选中的内容是空的" };
	const normText = normalizeForMatch(text);
	if (normText.length < CROSS_MIN_CHARS) {
		return { error: `这段只有 ${normText.length} 字（不足 ${CROSS_MIN_CHARS} 字）—— 太短的片段在库里几乎必然"处处相同"` };
	}
	if (normText.length > CROSS_MAX_CHARS) {
		return { error: `这段有 ${normText.length} 字，超过上限 ${CROSS_MAX_CHARS} 字 —— 请选更聚焦的一段` };
	}
	return { normText };
}

/** 软锚点找回的结果。 */
export type AnchorResolution =
	| { status: "ok"; path: string }
	/** 文件没了（且找不到同名）→ 标 lost，让用户决定重新锚定还是删基准 */
	| { status: "lost" }
	/** 多个候选同名 → 不许瞎猜，交给用户选 */
	| { status: "ambiguous"; candidates: string[] };

/**
 * 软锚点找回（用户 2026-10-06 定）：与收藏同款判据，**禁止瞎猜**。
 *  0 命中 → lost；1 命中 → 静默跟随；≥2 → ambiguous。
 *
 * @param storedPath 基准创建时的路径
 * @param existingPaths 库里现存的 md 路径
 */
export function resolveSoftAnchor(storedPath: string, existingPaths: string[]): AnchorResolution {
	if (!storedPath || !existingPaths?.length) return { status: "lost" };
	if (existingPaths.includes(storedPath)) return { status: "ok", path: storedPath };
	const base = storedPath.split("/").pop() ?? storedPath;
	const cands = existingPaths.filter((p) => (p.split("/").pop() ?? p) === base);
	if (cands.length === 1) return { status: "ok", path: cands[0] };
	if (cands.length > 1) return { status: "ambiguous", candidates: cands };
	return { status: "lost" };
}
