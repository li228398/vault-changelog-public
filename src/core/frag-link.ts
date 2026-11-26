// 引用化：**保留一处为基准，其余各处换成对基准的引用**（第 2 步）。
// ------------------------------------------------------------------
// 与「去重」的区别（这是本功能的价值）：
//   · 去重 = 保留一处、**删掉**其余 → 内容只剩一份，别处什么都不剩
//   · 引用化 = 保留一处、把其余**换成 `[[基准#^锚点]]`**（与 `@` 补全插入的行内块引用同形态）
//     → 别处仍显示同一段内容，且基准以后改了，别处跟着显示新内容（只读镜像 = 同步块第一形态）
//     ⚠️ 刻意**不带 `!`**：带 `!` 在渲染没被接管时会被 Obsidian 撑成块级 embed、破坏段落。
//
// 本文件只做**规划与文本替换**，全是纯函数（不碰 obsidian、不落盘），便于单测。
// 真正的写文件由 `ui/fragment-index.ts` 的 applyFragmentLink 执行（走确认 + 可撤销 + 快照兜底）。
import type { FragGroup, FragLoc } from "./fragment-index";
import { hashNormText, normalizeForDup, stripLinks } from "./doc-dup";

/** 一处文本编辑（原文 offset，[from, to) 被替换成 text）。 */
export interface FragLinkEdit {
	path: string;
	from: number;
	to: number;
	text: string;
}

export interface FragLinkPlan {
	/** 基准所在位置（保留原文，只在末尾补锚点） */
	baseline: FragLoc;
	anchor: string;
	/** 基准需要补锚点时的编辑（已有锚点则为 null） */
	anchorEdit: FragLinkEdit | null;
	/** 其余各处：整段替换为引用链接 */
	rewrites: FragLinkEdit[];
	/** 涉及改动的文件数 */
	files: number;
}

/** 同步块锚点前缀（与高亮块的 `hl-` 区分，避免两类锚点撞语义）。 */
export const SYNC_ANCHOR_PREFIX = "sb-";

/** 生成一个锚点 id（`sb-` 前缀）。 */
export function makeAnchorId(now = Date.now(), rand = Math.random()): string {
	return `${SYNC_ANCHOR_PREFIX}${now.toString(36)}${rand.toString(36).slice(2, 6)}`;
}

/**
 * 规划一次「引用化」。
 *
 * @param baselineIndex 组内哪一处当基准（默认 0 = 第一处）
 * @param anchor        锚点 id（由调用方决定：优先复用段尾已有锚点）
 * @param baselineNeedsAnchor 基准段尾是否还没有锚点（true → 多一条"补锚点"的编辑）
 */
export function planFragmentLink(
	group: FragGroup,
	baselineIndex: number,
	anchor: string,
	baselineNeedsAnchor: boolean,
	/** 引用里写什么路径（应由调用方用 `fileToLinktext` 算好）；不传则退化为「文件全路径去 .md」。 */
	targetPath?: string,
): FragLinkPlan {
	const locs = group.locs ?? [];
	const idx = Math.max(0, Math.min(baselineIndex, locs.length - 1));
	const base = locs[idx];
	if (!base) {
		return { baseline: { path: "", from: 0, to: 0, line: 0 }, anchor, anchorEdit: null, rewrites: [], files: 0 };
	}
	// 引用形态：**不带 `!`** —— 与「更好的嵌入 @」补全插入的 `blockRefText()` 完全同口径。
	// 为什么不带：带 `!` 时一旦本插件的阅读模式后处理器没接管（渲染开关关掉 / 索引未就绪 /
	// 悬停预览的嵌套时机），Obsidian 会把它渲染成**块级 embed**，撑成一整块、破坏段落结构
	// —— 正是用户 2026-10-14 明确要避免的。不带 `!` 的最坏情况只是退化成一个普通链接，
	// 段落不受影响。两种写法本插件都认（`BLOCK_REF_RE` 是 `!?\[\[`）。
	const target = targetPath && targetPath.trim() ? targetPath : base.path.replace(/\.md$/i, "");
	const link = `[[${target}#^${anchor}]]`;

	const anchorEdit: FragLinkEdit | null = baselineNeedsAnchor
		? { path: base.path, from: base.to, to: base.to, text: ` ^${anchor}` }
		: null;

	const rewrites: FragLinkEdit[] = [];
	for (const l of locs) {
		if (l === base) continue; // 基准自己保留原文
		rewrites.push({ path: l.path, from: l.from, to: l.to, text: link });
	}

	const paths = new Set<string>(rewrites.map((r) => r.path));
	if (anchorEdit) paths.add(anchorEdit.path);
	return { baseline: base, anchor, anchorEdit, rewrites, files: paths.size };
}

/**
 * 把一批编辑应用到一段正文上。
 * **必须从后往前改**（按 from 降序）：这样每次只影响后方 offset，前方待改区间仍然有效。
 */
export function applyFragEdits(content: string, edits: FragLinkEdit[]): string {
	const sorted = [...edits].sort((a, b) => b.from - a.from);
	let out = content;
	for (const e of sorted) {
		out = out.slice(0, e.from) + e.text + out.slice(e.to);
	}
	return out;
}

/**
 * 写入前校验：某个偏移区间**当前**切出来的原文是否仍是同一片段。
 *
 * 为什么需要（2026-10-16 用户报"引用化后每个位置都重复显示两次"）：loc 的 from/to 是
 * **扫描那一刻**算出来的，之后正文被改过（用户自己编辑 / 另一个会话 / 上一次引用化留下的位移）
 * 就会漂；照旧偏移硬写 = **改错地方**（正文里凭空多一段或少一段）。
 * 调用方拿到 false 就该整轮取消并让用户重扫，不能"先写坏了再说"。
 *
 * 口径必须与索引同源：`hashNormText(normalizeForDup(stripLinks(段原文)))`
 * —— 与 `core/fragment-index.extractFileFragments` 完全一致，所以"只改了标点 / 空白 / 大小写"
 * 不会被误判成不准。
 */
export function locStillMatches(raw: string, hash: string, ignoreLinks = true): boolean {
	return hashNormText(normalizeForDup(ignoreLinks ? stripLinks(raw) : raw)) === hash;
}
