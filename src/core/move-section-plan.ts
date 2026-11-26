/**
 * 「移动本节（含子树）」的纯计划计算（零 obsidian 依赖，可单测）。
 *
 * ## 为什么叫「本节」而不是「本块」
 * 标题块本身只有一行，真正要搬的是「这个标题 + 它下面所有子标题与正文」——
 * 到下一个**同级或更高级**标题之前为止。所以不能复用按空行/段落切块的逻辑。
 *
 * ## 为什么返回 changes 而不是直接改字符串
 * 改正文必须走 **CM6 单次事务**（本仓库铁律，见 `ui/block-actions.ts` 头注释）：
 * 只有一次 dispatch，Ctrl+Z 才能一步撤销。这里只算坐标，不碰编辑器。
 *
 * 坐标全部基于**改动前**的原文，两段 changes 互不重叠，CM6 会自行映射。
 */

export interface MoveChange {
	from: number;
	to: number;
	insert: string;
}

export interface MovePlan {
	changes: MoveChange[];
	/** 本节行范围（0 基，含首不含尾） */
	sectionStart: number;
	sectionEnd: number;
	/** 插入行号：插在该行之前；等于总行数表示文末 */
	insertLine: number;
	/** 搬完之后这一节在**新文档**里的起始 offset（给光标 / 滚动定位用） */
	movedStart: number;
}

/** 标题层级；不是标题返回 0。 */
export function headingLevelOf(line: string): number {
	const m = /^(#{1,6})\s+/.exec(line ?? "");
	return m ? m[1].length : 0;
}

/** 本节结束行（不含）：下一个同级或更高级标题，找不到则文末 */
export function sectionEndLine(lines: string[], fromLine: number): number {
	const level = headingLevelOf(lines[fromLine] ?? "");
	if (!level) return fromLine + 1;
	for (let i = fromLine + 1; i < lines.length; i++) {
		const l = headingLevelOf(lines[i]);
		if (l > 0 && l <= level) return i;
	}
	return lines.length;
}

/** 某标题的子树结束行（不含）：它下面所有更深层级内容的末尾 */
export function subtreeEndLine(lines: string[], line: number): number {
	const level = headingLevelOf(lines[line] ?? "");
	if (!level) return line + 1;
	for (let i = line + 1; i < lines.length; i++) {
		const l = headingLevelOf(lines[i]);
		if (l > 0 && l <= level) return i;
	}
	return lines.length;
}

/** 每行起始 offset（末行之后不补哨兵：文末用 doc.length 表示）。 */
function lineStartOffsets(doc: string): number[] {
	const out: number[] = [0];
	for (let i = 0; i < doc.length; i++) {
		if (doc.charCodeAt(i) === 10) out.push(i + 1);
	}
	return out;
}

/**
 * 计算把 `fromLine` 处的本节搬到 `targetLine` 标题**子树末尾**的改动。
 *
 * 拒绝的情况（返回 null，调用方给出提示而不是静默失败）：
 * - 任一行不是标题；
 * - 目标就在本节自己内部（含本节标题行）——否则会把自己搬进自己；
 * - 插入位置与剪切起点重合（目标正好在本节正上方且子树到本节为止，等于原地不动）；
 * - 本节没有正文（只有标题行也算有内容，只有整段空白才拒绝）。
 */
export function buildMovePlan(doc: string, fromLine: number, targetLine: number): MovePlan | null {
	if (fromLine === targetLine || fromLine < 0 || targetLine < 0) return null;
	const lines = doc.split("\n");
	if (headingLevelOf(lines[fromLine] ?? "") === 0) return null;
	if (headingLevelOf(lines[targetLine] ?? "") === 0) return null;

	const sectionEnd = sectionEndLine(lines, fromLine);
	// 目标落在本节子树里 → 会把自己搬进自己内部，直接拒绝
	if (targetLine >= fromLine && targetLine < sectionEnd) return null;

	const insertLine = subtreeEndLine(lines, targetLine);
	const starts = lineStartOffsets(doc);
	const from = starts[fromLine];
	const to = sectionEnd < lines.length ? starts[sectionEnd] : doc.length;
	const at = insertLine < lines.length ? starts[insertLine] : doc.length;
	if (at === from) return null;

	const block = lines.slice(fromLine, sectionEnd).join("\n");
	if (!block.trim()) return null;

	// 插到文末且原文末尾没换行时补一个，否则会与上一行粘连
	const atEnd = at === doc.length;
	const needsLeadingNewline = atEnd && doc.length > 0 && !doc.endsWith("\n");
	// 尾部换行：
	//   文档中间 → 块自己没换行就补一个，否则会和下一行粘连；
	//   文档末尾 → 跟着原文的结尾风格（原文有结尾换行才补，无则不补），
	//              块本身已带换行（本节尾部本来就有空行）时一律不再补，免得搬一次多一条空行。
	const tailNewline = block.endsWith("\n") ? "" : !atEnd || doc.endsWith("\n") ? "\n" : "";
	const insert = (needsLeadingNewline ? "\n" : "") + block + tailNewline;

	const changes: MoveChange[] = [
		{ from: at, to: at, insert },
		{ from, to, insert: "" },
	].sort((a, b) => a.from - b.from);

	// 搬到新文档后的起点：先按"剪切在它前面"折算位移，再跳过补的那个换行
	const shiftedAt = at < from ? at : at - (to - from);
	const movedStart = shiftedAt + (needsLeadingNewline ? 1 : 0);

	return { changes, sectionStart: fromLine, sectionEnd, insertLine, movedStart };
}
