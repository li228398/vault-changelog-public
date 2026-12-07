// 块动作的**纯规划层**：只算"该改哪几行 / 改成什么"，不碰 obsidian、不碰编辑器。
// ------------------------------------------------------------------
// 为什么要单独一层：五个动作里四个要改正文（补锚点 / 包下划线 / 删块），
// 算式一旦混进 UI 就测不了，而它们恰恰是"会毁内容"的部分。
//
// 三条口径（与 B1 的块口径配套）：
//   ① 锚点落在**块末行**（列表项落本行、段落落段末）—— 与 `blockEndLine` 同口径；
//   ② 复制块内容要**去掉行尾锚点**（不该把 `^sb-xxxxxx` 一起复制到剪贴板）；
//   ③ 但**包下划线必须用原文**（含锚点）—— 否则"复制块链接"刚补的锚点会被它吃掉。
//
// 删除区间的三种形态（最容易写错的地方）：
//   后面还有行 → 连末行换行一起吃掉（不留空行）
//   删到文末   → 改吃**前一行**的换行（否则留下一个空行）
//   整篇       → 全清

import { newBlockId } from "./block-lines";

/** 行尾锚点（与 core/block-lines 的判定同口径）。 */
const ANCHOR_END_RE = /\s\^([A-Za-z0-9_-]+)\s*$/;

/** 每行的起始 offset（含末尾空行，长度 = 行数 + 1 时表示正文以换行结尾）。 */
export function lineStarts(content: string): number[] {
	const out: number[] = [0];
	for (let i = 0; i < content.length; i++) {
		if (content.charCodeAt(i) === 10) out.push(i + 1);
	}
	return out;
}

/**
 * 块文本。
 * @param stripAnchor 默认 true（复制用）：去掉块末行的行尾锚点。
 *                    **包下划线必须传 false** —— 否则会把刚补的锚点一起吃掉。
 */
export function blockTextOf(
	lines: string[],
	start: number,
	end: number,
	stripAnchor = true,
): string {
	if (start < 0 || end >= lines.length || start > end) return "";
	const text = lines.slice(start, end + 1).join("\n");
	return stripAnchor ? text.replace(ANCHOR_END_RE, "") : text;
}

/** 块链接：`[[路径#^锚点]]`（与 `core/frag-link.planFragmentLink` 同形态，不带 `!`）。 */
export function blockLinkText(path: string, anchor: string): string {
	const target = path.replace(/\.md$/i, "");
	return `[[${target}#^${anchor}]]`;
}

/**
 * 标题块的链接：`[[笔记#标题]]`（2026-11-01 改）。
 *
 * 标题本身就是锚点，再给它补一个 `^块id` 是双重标注：多改一次正文
 * （那篇笔记会进变动日志）、标题行尾部多出一串 id，而链接一点也没变好用。
 * 只有非标题块才需要 `^id`。
 */
export function headingLinkText(path: string, headingText: string): string {
	const target = path.replace(/\.md$/i, "");
	return `[[${target}#${headingText.replace(/[\[\]|]/g, "").trim()}]]`;
}

/** 锚点规划结果。 */
export interface AnchorPlan {
	/** 锚点 id（不含 `^`） */
	id: string;
	/** true = 这一行本来就有锚点，**复用**它（不改正文） */
	reused: boolean;
	/** 需要写回的行文本（reused 时与原文一致） */
	lineText: string;
	/** 锚点落在哪一行（0-based = 块末行） */
	lineNo: number;
}

/**
 * 算"复制块链接"要用的锚点：**已有就复用，没有才补**。
 *
 * 为什么必须优先复用（报告 §7.1）：补锚点会改正文 → 这篇笔记会立刻出现在
 * 暂存区 / 变动日志 / 总览条里。只为复制个链接就把文件弄"脏"，用户会以为出 bug。
 */
export function planAnchor(lines: string[], start: number, end: number): AnchorPlan | null {
	if (start < 0 || end >= lines.length || start > end) return null;
	const line = lines[end];
	const m = ANCHOR_END_RE.exec(line);
	if (m) return { id: m[1], reused: true, lineText: line, lineNo: end };

	// 新 id 要在**全文**里查重，不是只在当前行
	const used = new Set<string>();
	for (const l of lines) {
		const mm = ANCHOR_END_RE.exec(l);
		if (!mm) continue;
		used.add(mm[1]);
		used.add(mm[1].replace(/^sb-/, ""));
	}
	const id = newBlockId(used);
	return { id, reused: false, lineText: line.replace(/\s*$/, "") + " ^" + id, lineNo: end };
}

/** 一处删除（原文 offset，[from, to)）。 */
export interface DeletePlan {
	from: number;
	to: number;
}

/**
 * 单个块的删除区间。
 * 三种形态见文件头 —— 目标始终是"删完不留空行"。
 */
export function planDeletion(content: string, startLine: number, endLine: number): DeletePlan | null {
	const starts = lineStarts(content);
	const n = starts.length;
	if (startLine < 0 || endLine >= n || startLine > endLine) return null;

	if (endLine + 1 < n) {
		// 后面还有行 → 连末行的换行一起吃掉
		return { from: starts[startLine], to: starts[endLine + 1] };
	}
	if (startLine > 0) {
		// 删到文末 → 吃掉前一行的换行（CRLF 要吃两个字符，否则留下一个裸 \r）
		const at = starts[startLine];
		const back = content.charCodeAt(at - 2) === 13 ? 2 : 1;
		return { from: Math.max(0, at - back), to: content.length };
	}
	// 整篇
	return { from: 0, to: content.length };
}

/**
 * 批量删除（多选）：块互不相交 → **按 from 升序**返回。
 *
 * 为什么这里是升序而 `applyFragEdits` 是降序：CM6 单次事务里的多个 change
 * 全部以**改动前的原文**坐标为基准（它内部自己映射），所以必须升序、互不重叠；
 * 降序那套是给"直接改字符串"用的。
 */
export function planBatchDeletion(
	content: string,
	blocks: { start: number; end: number }[],
): DeletePlan[] {
	const out: DeletePlan[] = [];
	// 先并「首尾相接」的块：文末那一块删的时候要吃掉**前一行的换行**，
	// 若不先并，相邻两块的 plan 会在那个换行处重叠 → 后一条被当成"重叠"丢掉，
	// 于是用户选了两块、只删掉一块（2026-12-07 实测："甲段\n乙段" 两块一起删，乙段还在）。
	// 只并 start === prev.end + 1 的真相邻块；真正重叠的非法输入仍按原规则丢弃。
	const merged: { start: number; end: number }[] = [];
	for (const b of [...blocks].sort((x, y) => x.start - y.start)) {
		const last = merged[merged.length - 1];
		if (last && b.start === last.end + 1) last.end = b.end;
		else merged.push({ start: b.start, end: b.end });
	}
	for (const b of merged) {
		const p = planDeletion(content, b.start, b.end);
		if (p) out.push(p);
	}
	out.sort((a, b) => a.from - b.from);
	// 理论上块不会重叠；真重叠就丢掉后一个 —— 重叠会让 CM6 直接抛异常
	const clean: DeletePlan[] = [];
	for (const p of out) {
		const last = clean[clean.length - 1];
		if (last && p.from < last.to) continue;
		clean.push(p);
	}
	return clean;
}

// ───────────────────── 首行缩进（2026-10-20 加）─────────────────────
// 中文排版的惯例是段首空两格。Obsidian 没有原生首行缩进，CSS 方案在 Live Preview
// 下也不成立（内容型排版只能落进正文），所以用**全角空格**落地。
//
// 为什么是全角空格而不是半角/HTML：
//   · 半角空格在 markdown 里有别的意义（列表 / 代码块缩进），且会被各种 trim 洗掉；
//   · 全角空格 U+3000 只有"排版空格"这一个用途。本插件自己的「格式校正」也明确不碰它：
//     `text-normalize` 的 FW_SPACE_RE 只删**汉字之间**的全角空格，collapseSpaces 明确
//     "保留行首缩进"。所以行首这两格能稳定活下来（外部 Linter 若开了"去行首空白"则会洗掉，
//     这是该方案的固有代价，已写进设置说明）。
//
// 与块手柄的咬合：移动端手柄画在行首，若这一行有全角空格缩进，手柄会**借最后一格站进去**
// （正文零位移，见 ui/block-handle 的 handleIndentOffset）；没有缩进时手柄把首行推右约 18px，
// 读起来也像首行缩进 —— 两条路都指向"段首留白"，视觉语言统一。

/** 一个全角空格 = 中文排版的一格。 */
export const INDENT_UNIT = "\u3000";
/** 缩进几格（2 = 段首空两格，中文正文惯例）。 */
export const INDENT_WIDTH = 2;

/**
 * 列表标记前缀（`- ` / `1. ` 等，含其后的空白）。缩进要落在**标记之后**：
 * `- 　　text`，而不是 `　　- text`（后者会把整个列表项推右，破坏列表缩进层级）。
 *
 * 注意这里只能用 `[ \t]`，**不能用 `\s`**：JS 的 `\s` 把全角空格 U+3000 也算空白，
 * 用 `\s` 会把"标记后面的缩进"一起吞进前缀，取消缩进时匹配不到那两格（单测锁过）。
 */
const LIST_PREFIX_RE = /^([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]*)/;
/** 行首（已剥掉列表标记的）全角空格。 */
const LEAD_INDENT_RE = /^\u3000*/;

/** 行首（列表标记之后）的全角空格个数 —— "是否已缩进"与"手柄借位"共用这一个口径。 */
export function lineIndentLead(line: string): number {
	const m = LIST_PREFIX_RE.exec(line);
	const rest = m ? line.slice(m[0].length) : line;
	return LEAD_INDENT_RE.exec(rest)?.[0].length ?? 0;
}

/**
 * 手柄的插入点相对行起点的**字符偏移**：
 *   · 有全角空格缩进 → 插在"标记 + 缩进"之后（借最后一格站，正文零位移）；
 *   · 没有缩进 → 插在行首（把这一行推右约 18px，读起来像首行缩进）。
 * 列表项只有在**自己缩进过**时才借位；没缩进的列表项手柄放行首，
 * 这样同层列表项被推右的距离一致，标记列不会散。
 */
export function handleIndentOffset(line: string): number {
	const m = LIST_PREFIX_RE.exec(line);
	const prefix = m ? m[0].length : 0;
	const lead = lineIndentLead(line);
	return lead > 0 ? prefix + lead : 0;
}

/**
 * 一行文本的首行缩进开 / 关（纯函数）。
 *  - 开：行首（列表标记之后）补足到 `INDENT_WIDTH` 格；
 *  - 关：删掉行首（列表标记之后）的全部全角空格。
 * 已经是目标态 → 原样返回（调用方据此跳过"没变化的块"，不白写一次事务）。
 */
export function indentLineText(line: string, on: boolean): string {
	const m = LIST_PREFIX_RE.exec(line);
	const prefix = m ? m[0].length : 0;
	const head = line.slice(0, prefix);
	const rest = line.slice(prefix);
	if (on) {
		const lead = LEAD_INDENT_RE.exec(rest)?.[0].length ?? 0;
		if (lead >= INDENT_WIDTH) return line;
		return head + INDENT_UNIT.repeat(INDENT_WIDTH - lead) + rest;
	}
	return head + rest.replace(/^\u3000+/, "");
}

/** 一处缩进改动（原文 offset，[from, to)）。 */
export interface IndentPlan {
	from: number;
	to: number;
	insert: string;
}

/**
 * 批量首行缩进（多选 / 区间）：**只改块起点那一行**，按 from 升序返回。
 * 与 `planBatchDeletion` 同口径：CM6 单次事务的多个 change 以改前原文为基准，
 * 故升序、互不重叠（一块只改一行，天然不重叠）。
 * 已是目标态的块直接跳过 —— 不在事务里塞空改动。
 */
export function planIndent(
	content: string,
	blocks: { start: number; end: number }[],
	on: boolean,
): IndentPlan[] {
	const starts = lineStarts(content);
	const lines = content.split("\n");
	const out: IndentPlan[] = [];
	for (const b of blocks) {
		if (b.start < 0 || b.end >= lines.length || b.start > b.end) continue;
		const line = lines[b.start];
		const next = indentLineText(line, on);
		if (next === line) continue;
		out.push({ from: starts[b.start], to: starts[b.start] + line.length, insert: next });
	}
	out.sort((a, b) => a.from - b.from);
	return out;
}

// ───────────────────── 块编辑（2026-10-25 加）─────────────────────
// 起因：移动端手柄画在段落行首，光标很难精准落进"第一个字"（偏一格就开动作条），
// 于是给一条**完全不用在正文里点光标**的编辑路径：把这一块的 Markdown 原文摊进弹窗里改。
//
// 三条口径：
//   ① 区间精确覆盖块的各行，**不含块末那个换行** —— 否则保存后每次都会多出一个空行；
//   ② 摊进去的是**原文**（含列表符号与行尾锚点 `^sb-xxx`），不做任何美化：
//      编辑者看到什么、写回去就是什么，不会被格式转换偷改；
//   ③ 归一化只做两件事：`\r\n` → `\n`、去掉**末尾多余换行**。行尾两个空格 = markdown 硬换行、
//      行首全角空格 = 首行缩进，两者都必须留着。

/** 一个块的可编辑区间（原文 offset，`[from, to)`）与它的原文。 */
export interface EditPlan {
	from: number;
	to: number;
	text: string;
}

/** 算"编辑块"要摊进弹窗的原文与要替换的区间；越界 / 参数颠倒 → null。 */
export function planBlockEdit(content: string, startLine: number, endLine: number): EditPlan | null {
	const lines = content.split("\n");
	const starts = lineStarts(content);
	if (startLine < 0 || endLine >= lines.length || startLine > endLine) return null;
	return {
		from: starts[startLine],
		to: starts[endLine] + lines[endLine].length,
		text: lines.slice(startLine, endLine + 1).join("\n"),
	};
}

/** 保存前归一：统一换行、去掉末尾多余换行（**不 trim 行首行尾空格**，见上面 ③）。 */
export function normalizeBlockEditText(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\n+$/, "");
}
