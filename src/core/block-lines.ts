// 行级索引的**纯逻辑**（刻意不 import obsidian，全部可单测）。
// ------------------------------------------------------------------
// 这是"任意一段话都能被 @ 搜到"的关键（补齐与 a-outline 最后也是最大的差距）：
//   以前的索引只收**已经带 `^id` 的块**（高亮块 / 引用化补过的段落），
//   所以想引用随手一段话时，候选里根本没有它。
//   a-outline 的做法是**全库每一行都进索引**，选中时再给那一行补一个 id 写回目标笔记。
//
// 规模护栏（照抄 a-outline 的取值，再补一条总量上限）：
//   ① 单文件 >500KB 跳过；
//   ② 行内容 <2 字符、或以 `---` 开头（frontmatter 围栏）跳过；
//   ③ 全库总行数上限 —— 超过就停止收集，绝不让它把内存吃穿（手机上更要紧）。

export interface LineEntry {
	/** 原始行文本（含缩进与列表符号，渲染时再清洗） */
	text: string;
	/** 0-based 行号 */
	lineNo: number;
}

export interface FileLines {
	mtime: number;
	entries: LineEntry[];
}

/** 命中一条行。 */
export interface LineHit {
	path: string;
	lineNo: number;
	text: string;
	score: number;
}

/** 单文件体积上限（字节）。 */
export const LINE_FILE_MAX = 500_000;
/** 全库收集上限（行）。 */
export const LINE_TOTAL_MAX = 200_000;

/** 单篇正文 → 可引用的行。 */
export function parseLines(content: string): LineEntry[] {
	const out: LineEntry[] = [];
	if (!content) return out;
	const arr = content.split("\n");
	for (let i = 0; i < arr.length; i++) {
		const t = arr[i].trim();
		if (t.length < 2) continue; // 空行 / 单字符行没有引用价值
		if (t.startsWith("---")) continue; // frontmatter 围栏与分隔线
		out.push({ text: arr[i], lineNo: i });
	}
	return out;
}

/** 候选显示文本：去掉列表符号 / 待办框 / 引用块前缀 / 行尾已有锚点（照 a-outline 的清洗口径）。 */
export function displayLine(text: string, max = 80): string {
	const clean = text
		.trim()
		.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[^\]]\]\s+)?/, "")
		.replace(/^\s*>\s?/, "") // 引用块行：把 `>` 也清掉，否则候选里会看到一根刺
		.replace(/\s*\^[A-Za-z0-9_-]+\s*$/, "");
	return clean.length > max ? clean.slice(0, max) + "…" : clean;
}

/**
 * 行级匹配：按调用方注入的打分函数排序取前 limit 条。
 *
 * 打分函数由 UI 层注入（Obsidian 的 `prepareFuzzySearch`）—— 纯逻辑层不依赖 obsidian，
 * 也就不必在单测里模拟它。
 */
export function pickLines(
	files: Iterable<[string, FileLines]>,
	limit: number,
	scoreOf: (text: string) => number | null,
): LineHit[] {
	const out: LineHit[] = [];
	for (const [path, fl] of files) {
		for (const e of fl.entries) {
			const score = scoreOf(e.text);
			if (score === null) continue;
			out.push({ path, lineNo: e.lineNo, text: e.text, score });
		}
	}
	out.sort((a, b) => b.score - a.score);
	return out.slice(0, Math.max(1, limit));
}

/** 块 id 字符集（与 a-outline 一致：小写字母 + 数字，6 位）。 */
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/**
 * 生成一个新块 id：`sb-` + 6 位随机。
 *
 * 为什么带 `sb-` 前缀：库里已有两类锚点 —— 高亮块的 `hl-`、引用化补的 `sb-`，
 * 沿用同一个前缀能让「这个锚点是插件补的」一眼可辨，也避免与用户手写的 id 撞车。
 */
export function newBlockId(used: Set<string>): string {
	for (let attempt = 0; attempt < 50; attempt++) {
		let tail = "";
		for (let i = 0; i < 6; i++) {
			tail += ID_ALPHABET[Math.floor(Math.random() * ID_ALPHABET.length)];
		}
		const id = `sb-${tail}`;
		if (!used.has(id) && !used.has(tail)) return id;
	}
	// 兜底：50 次都撞车的概率趋近于零，但**绝不能死循环**（随机源被固定时就会）
	return `sb-${Date.now().toString(36).slice(-6)}`;
}

/**
 * 把 id 追加到指定行末尾（纯函数：先把新正文算好，再由调用方落盘）。
 *
 * 返回 null = 不该写（行号越界，或这一行**已经有**锚点了 —— 此时应该复用，不重复加）。
 */
export function appendBlockId(content: string, lineNo: number, id: string): string | null {
	const arr = content.split("\n");
	if (lineNo < 0 || lineNo >= arr.length) return null;
	if (/\s\^[A-Za-z0-9_-]+\s*$/.test(arr[lineNo])) return null;
	arr[lineNo] = arr[lineNo].replace(/\s*$/, "") + " ^" + id;
	return arr.join("\n");
}

/**
 * 摘掉指定锚点（补锚点的撤销用，G-2 必修①）。
 *
 * 只认「行尾真是这枚 id」的那一行：找到第一处并去掉 ` ^id`，其余行原样返回。
 * 返回 null = 这枚锚点已经不在（被用户改掉/删掉），调用方应提示而不是写空。
 */
export function removeBlockId(content: string, id: string): string | null {
	if (!id) return null;
	const arr = content.split("\n");
	const suffix = " ^" + id;
	for (let i = 0; i < arr.length; i++) {
		if (arr[i].endsWith(suffix)) {
			arr[i] = arr[i].slice(0, arr[i].length - suffix.length).replace(/\s+$/, "");
			return arr.join("\n");
		}
	}
	return null;
}

/**
 * 目标行所属块的**末行**（块 id 必须落在块末，否则 Obsidian 不认）。
 * 列表项落在本行，段落落在段末行 —— 与 a-outline 的 ensureBlockId 同口径。
 */
export function blockEndLine(
	sections: { type?: string; position: { start: { line: number }; end: { line: number } } }[],
	lineNo: number,
): number {
	for (const sec of sections ?? []) {
		if (sec.position.start.line <= lineNo && lineNo <= sec.position.end.line) {
			return sec.type === "list" ? lineNo : sec.position.end.line;
		}
	}
	return lineNo;
}

/**
 * 候选行是否**还**指向当初搜到的那段文本（行号漂移防护）。
 *
 * 行级索引存的是「行号 + 原文」，但选中时可能已经过去很久，或者文件在别的窗口 /
 * 手机上被改过。行号一旦失效，后补的 `^id` 会被追加到一段完全无关的正文上 ——
 * 引用看起来有效、实际指向错的段落，比不写更糟。
 *
 * 比对前先抹掉行尾锚点与多余空白：同一行被补过一次 `^sb-xxx` 不该算「变了」。
 */
export function lineStillMatches(content: string, lineNo: number, expectText: string): boolean {
	const now = (content ?? "").split("\n")[lineNo];
	if (now === undefined) return false;
	return normalizeLineForCompare(now) === normalizeLineForCompare(expectText);
}

/** 比对用的行归一化：去行尾锚点、折叠空白、去首尾空白。 */
export function normalizeLineForCompare(line: string): string {
	return (line ?? "")
		.replace(/\s*\^[A-Za-z0-9_-]+\s*$/, "")
		.replace(/\s+/g, " ")
		.trim();
}
