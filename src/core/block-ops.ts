// 块口径的**纯逻辑**（刻意不 import obsidian，全部可单测）。
// ------------------------------------------------------------------
// 为什么先写这一层：手柄出现在哪、删掉哪几行、复制哪几行、下划线包住哪段，
// 全都取决于"什么算一个块"。口径不先钉死，UI 做出来必然这里一致那里不一致（报告 §5.3）。
//
// 口径（与报告 §5.3 逐条对齐）：
//   段落          一个块（到空行 / 下一个块起点为止）
//   列表项        一项一个块（子项各自独立，不算父项的延续）
//   标题          一个块（**只取本行**，见下方"刻意偏离"）
//   引用 `>`      连续引用行 = 一个块
//   callout       整个 callout 一个块（内部不切）
//   代码块 ```    整个围栏一个块（内部绝不切块）
//   表格          整张表一个块
//   frontmatter / 空行 / 分隔线   不是块（手柄不出现）
//
// 刻意偏离 `blockEndLine`：**标题只取本行**。
//   原因：metadataCache 的 heading section 一直延伸到下一个标题或文末，
//   照它切，"删除标题"会连带删掉整节正文 —— 一次误操作就丢一大片。
//   Notion 的标题块也只含标题本身。锚点 / 复制链接用不到 section 语义，故偏离是安全的。
//
// 性能契约（报告 §4 硬护栏，调用方必须守）：
//   ① 不带 index 的单次调用是 **O(全文行数)** —— 点击 / 命令面板这类"一次一件事"的场景可以接受；
//   ② hover / 批量（多选几百块）**必须**先 `buildBlockIndex` 一次，之后全走 **O(1) 查表**
//      （单测用 Proxy 数"读了几行"来锁这个契约：查表路径对正文 0 次行读取）；
//   ③ index 由调用方按文档版本缓存（StateField），**不要每次 hover 重建**；
//   ④ index 必须由**同一份 lines** 构建，跨版本复用会得到错行号。

/** 块的形态。 */
export type BlockKind =
	| "paragraph"
	| "list"
	| "heading"
	| "quote"
	| "callout"
	| "code"
	| "table";

export interface BlockInfo {
	kind: BlockKind;
	/** 0-based 起始行 */
	start: number;
	/** 0-based 末行（含） */
	end: number;
}

/**
 * 行号 → 块信息。**只含"块起点"行**，所以 `index.has(lineNo)` 就是 isBlockStart。
 * 键按升序插入（扫描顺序），可依赖其迭代顺序。
 */
export type BlockIndex = Map<number, BlockInfo>;

/** 动作作用范围：有选区作用于选区，无选区作用于整块（报告 §5.4 关键语义）。 */
export interface ActionScope {
	/** 文档 offset，[from, to) */
	from: number;
	to: number;
	scope: "selection" | "block";
	/** 块形态；选区作用域下为 null */
	kind: BlockKind | null;
	startLine: number;
	endLine: number;
}

// --- 行型判定 -----------------------------------------------------------
// 全部按"行首形态"判定，不做 markdown 全解析：解析越全，越容易和
// metadataCache / @ 行索引 / 引用化三处口径打架。

const FENCE_RE = /^(\s{0,3})(`{3,}|~{3,})/;
const HEADING_RE = /^\s{0,3}#{1,6}(\s|$)/;
const LIST_RE = /^(\s*)(?:[-*+]|\d{1,9}[.)])(\s|$)/;
const QUOTE_RE = /^\s{0,3}>/;
const CALLOUT_RE = /^\s{0,3}>\s?\[![^\]]*\]/;
const HR_RE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
const TABLE_DELIM_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

function isBlank(t: string): boolean {
	return t.trim().length === 0;
}

/** 表格的延续行：含 `|` 且不是别的块形态（兼容省掉外层竖线的写法）。 */
function isTableContinuation(t: string): boolean {
	const s = t.trim();
	if (!s || HR_RE.test(t)) return false;
	if (HEADING_RE.test(t) || FENCE_RE.test(t) || QUOTE_RE.test(t) || LIST_RE.test(t)) return false;
	return s.includes("|");
}

/**
 * 单行的块形态；null = 这一行不是块起点（空行 / 分隔线 / 代码块内部 / frontmatter）。
 * 只在扫描器已达的位置调用 —— 围栏内部由扫描器整块跳过，不会走到这里。
 */
function kindOfLine(lines: string[], i: number): BlockKind | null {
	const t = lines[i];
	if (isBlank(t) || HR_RE.test(t)) return null;
	if (CALLOUT_RE.test(t)) return "callout";
	if (FENCE_RE.test(t)) return "code";
	if (QUOTE_RE.test(t)) return "quote";
	if (HEADING_RE.test(t)) return "heading";
	if (LIST_RE.test(t)) return "list";
	if (TABLE_ROW_RE.test(t)) return "table";
	const next = lines[i + 1];
	if (t.includes("|") && next !== undefined && TABLE_DELIM_RE.test(next)) return "table";
	return "paragraph";
}

/** 闭口围栏行；没闭合就到文末（绝不越界）。 */
function endOfFence(lines: string[], start: number): number {
	const m = lines[start].match(FENCE_RE);
	const ch = m ? m[2][0] : "`";
	const len = m ? m[2].length : 3;
	for (let j = start + 1; j < lines.length; j++) {
		const fm = lines[j].match(FENCE_RE);
		if (fm && fm[2][0] === ch && fm[2].length >= len) return j;
	}
	return lines.length - 1;
}

/** 块的末行（含）。 */
function endOfBlock(lines: string[], start: number, kind: BlockKind): number {
	const n = lines.length;
	let j = start;
	switch (kind) {
		case "heading":
			return start;
		case "code":
			return endOfFence(lines, start);
		case "callout":
		case "quote":
			while (j + 1 < n && !isBlank(lines[j + 1]) && QUOTE_RE.test(lines[j + 1])) j++;
			return j;
		case "table":
			while (j + 1 < n && isTableContinuation(lines[j + 1])) j++;
			return j;
		case "list": {
			// 子项是独立块，所以遇到**任何**列表项就收尾（缩进更深也不含进来）。
			while (j + 1 < n) {
				const k = kindOfLine(lines, j + 1);
				if (k === null || k !== "paragraph") break;
				j++;
			}
			return j;
		}
		case "paragraph":
		default:
			while (j + 1 < n) {
				if (kindOfLine(lines, j + 1) !== "paragraph") break;
				j++;
			}
			return j;
	}
}

/**
 * frontmatter 的末行；不是 frontmatter 返回 -1。
 * 只在**闭合了**的情况下才算 —— 否则一篇以 `---` 开头的普通笔记会被整篇判成 frontmatter，
 * 手柄全库消失（宁可宽松，不可误杀）。
 */
function frontmatterEnd(lines: string[]): number {
	if (lines.length === 0 || lines[0].trim() !== "---") return -1;
	for (let j = 1; j < lines.length; j++) {
		if (lines[j].trim() === "---") return j;
	}
	return -1;
}

/**
 * 一次正向扫描建好"全部块起点"的索引（O(全文行数)，**只做一次**）。
 * 之后 hover / 批量都靠它做 O(1) 查表 —— 这是报告 §4 三条硬护栏里第一条的实现方式。
 */
export function buildBlockIndex(lines: string[]): BlockIndex {
	const index: BlockIndex = new Map();
	const n = lines.length;
	const fm = frontmatterEnd(lines);
	let i = fm >= 0 ? fm + 1 : 0;
	while (i < n) {
		const t = lines[i];
		if (isBlank(t)) {
			i++;
			continue;
		}
		const kind = kindOfLine(lines, i);
		if (kind === null) {
			i++;
			continue;
		}
		const end = endOfBlock(lines, i, kind);
		index.set(i, { kind, start: i, end });
		i = end + 1;
	}
	return index;
}

/** 块起点行号（升序）。 */
export function blockStarts(lines: string[], index?: BlockIndex): number[] {
	return Array.from((index ?? buildBlockIndex(lines)).keys());
}

/**
 * 只用索引查"这一行属于哪个块的起点"（**不需要 lines**，O(1) 查表）。
 * null = 这一行不属于任何块（空行 / 分隔线 / frontmatter）。
 *
 * 选中集、手柄状态都该用它：手上只有索引时不必为了查一行再去碰正文。
 */
export function blockStartOf(index: BlockIndex, lineNo: number): number | null {
	if (lineNo < 0) return null;
	for (let i = lineNo; i >= 0; i--) {
		const info = index.get(i);
		if (!info) continue;
		return info.end >= lineNo ? i : null;
	}
	return null;
}

/**
 * 指定行**所属的块**（不是起点行也能查到：往回找最近的起点）。
 * null = 这一行不属于任何块（空行 / 分隔线 / frontmatter）。
 *
 * 传 index 时是 O(1)（严格说是"往回走到最近起点"的步数，通常 1~3 步）；
 * 不传则内部建一次索引（O(n)）—— **批量场景一定要复用 index**。
 */
export function blockRange(lines: string[], lineNo: number, index?: BlockIndex): BlockInfo | null {
	if (lineNo < 0 || lineNo >= lines.length) return null;
	const idx = index ?? buildBlockIndex(lines);
	const start = blockStartOf(idx, lineNo);
	return start === null ? null : idx.get(start) ?? null;
}

/** 该行的块形态；不是块返回 null。 */
export function blockKind(
	lines: string[],
	lineNo: number,
	index?: BlockIndex,
): BlockKind | null {
	return blockRange(lines, lineNo, index)?.kind ?? null;
}

/** 这一行是不是块起点（手柄该不该出现）。 */
export function isBlockStart(lines: string[], lineNo: number, index?: BlockIndex): boolean {
	const info = blockRange(lines, lineNo, index);
	return !!info && info.start === lineNo;
}

// --- 作用范围：选区优先，其次整块 ---------------------------------------

function lineOffsets(content: string): number[] {
	const out: number[] = [0];
	for (let i = 0; i < content.length; i++) {
		if (content.charCodeAt(i) === 10) out.push(i + 1);
	}
	return out;
}

function lineOfOffset(offsets: number[], pos: number): number {
	let lo = 0;
	let hi = offsets.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (offsets[mid] <= pos) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

/** 某行的结束 offset（不含换行符；CRLF 下也不含 `\r`）。 */
function lineEndOffset(content: string, offsets: number[], lineNo: number): number {
	if (lineNo + 1 < offsets.length) {
		let end = offsets[lineNo + 1] - 1;
		if (content.charCodeAt(end - 1) === 13) end--;
		return end;
	}
	return content.length;
}

/**
 * 决定一次动作作用于哪段：
 * - **有文本选区** → 选区（`scope: "selection"`）—— 沿用现有划线行为，
 *   否则用户想标一句，会被整段包住（报告 §5.4）。
 * - **无选区** → 光标所在的整块（`scope: "block"`）。
 * - 光标行不属于任何块（空行 / frontmatter / 分隔线）→ 返回 null，调用方应**不给入口**。
 *
 * 返回的 `to` 是块末行的行尾，**不含换行符**：删除块要额外吃掉换行（那是删除命令的语义，
 * 不混进纯函数里）。
 */
export function resolveActionScope(
	content: string,
	cursorLine: number,
	selection: { from: number; to: number } | null,
	index?: BlockIndex,
): ActionScope | null {
	const offsets = lineOffsets(content);
	if (selection && selection.from !== selection.to) {
		const from = Math.min(selection.from, selection.to);
		const to = Math.max(selection.from, selection.to);
		return {
			from,
			to,
			scope: "selection",
			kind: null,
			startLine: lineOfOffset(offsets, from),
			endLine: lineOfOffset(offsets, Math.max(from, to - 1)),
		};
	}
	const info = blockRange(content.split("\n"), cursorLine, index);
	if (!info) return null;
	return {
		from: offsets[info.start] ?? 0,
		to: lineEndOffset(content, offsets, info.end),
		scope: "block",
		kind: info.kind,
		startLine: info.start,
		endLine: info.end,
	};
}
