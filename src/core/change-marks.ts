// 编辑器「变更总览条」的纯计算部分：由「基线全文 vs 当前全文」算出新增 / 修改行的连续区间。
//
// 刻意不依赖 obsidian / @codemirror/*（只依赖同样纯净的 backends/diff.ts），
// 这样可以在 node 环境里直接单测，不必 mock 编辑器。

import { diffLinesStructured, type DiffHunk } from "../backends/diff";
import { CHANGE_MARKS_MAX_LINES, countLines } from "../backends/diff-guards";

/** 一段连续的新增 / 修改行（0-based 行号，含端点）。 */
export interface MarkRange {
	start: number;
	end: number;
	/**
	 * 该块是否为「从同篇搬 / 复制来的重复内容」：其逐行文本已完整出现在基线里。
	 * true → 用琥珀黄标记（区别于真·新增的绿色）；undefined/false → 新增 / 修改（绿）。
	 * 覆盖两类场景：复制（原位置保留 + 新位置出现副本）、移动（旧位置删 + 新位置加，
	 * 新位置那段能在基线里找到）。
	 */
	dup?: boolean;
	/**
	 * 该段的新增行数（2026-10-29，供「本文变更清单」显示 `+12 / −3`）。
	 * 恒等于 `end - start + 1`，写出来只是为了让调用方不必自己算、也不至于算错。
	 */
	added?: number;
	/**
	 * 该段在基线里被替换 / 删掉的行数。
	 * 纯删除的 hunk 在新文档侧**没有行位置**，所以它被挂到「紧跟着的那个变更段」上
	 * （若后面再没有变更段则丢弃 —— 与「总览条不画删除」的既有口径一致）。
	 */
	removed?: number;
	/**
	 * 行被改写（2026-11-24）：该 hunk 旧行数 = 新行数（逐行替换），例如加 `==` / `<u>` 下划线。
	 * true → 标黄「修改」，不再按整行「新增」统计；与 `dup`（搬/复制）互斥显示。
	 */
	mod?: boolean;
}

/**
 * 判断这个 hunk 是「行被改写」还是「整块新增」。
 *
 * 口径：**旧行数与新行数相等** = 逐行替换 → 修改（黄）。
 * 为什么不用词级占比：加一对 `==` / `<u>` 只多 4~8 个字符，短行占比很容易超过阈值；
 * 而「行数没变」本身就说明不是插入新行，用户看到的就是「原来这几行被改了」。
 * 行数不等（例如 2 行变 3 行）仍按新增（绿）处理。
 */
function isLineReplaced(h: DiffHunk): boolean {
	if (!h.old || !h.new) return false;
	const oldLines = h.old.split("\n").length;
	const newLines = h.new.split("\n").length;
	return oldLines > 0 && oldLines === newLines;
}

/** 单行重复块的短行阈值：短于该长度的单行不判为重复，避免「---」「## 标题」等常见短行误染。 */
const MIN_DUP_LINE_LEN = 20;

/**
 * 判断 block（连续若干行）是否作为连续子序列出现在 baselineLines 中。
 * 用于识别「新增块其实是同篇已有的内容」（搬 / 复制），以便用不同颜色区分。
 */
function isDuplicateBlock(block: string[], baselineLines: string[]): boolean {
	if (block.length === 0) return false;
	// 单行且很短 → 太常见，宁可漏判也别误染
	if (block.length === 1 && block[0].trim().length < MIN_DUP_LINE_LEN) return false;
	const n = block.length;
	for (let i = 0; i + n <= baselineLines.length; i++) {
		let ok = true;
		for (let k = 0; k < n; k++) {
			if (baselineLines[i + k] !== block[k]) {
				ok = false;
				break;
			}
		}
		if (ok) return true;
	}
	return false;
}

/**
 * 计算「新增 / 修改」行的连续区间，供总览条按高度比例画色块。
 *
 * 只统计**新文档侧**出现的行：被删除的行在当前文档里已不存在，没有对应的行位置，
 * 因此不画（避免位置歧义，也让总览条保持轻量）。
 * 每个区间额外标注 `dup`：若其逐行文本已完整存在于基线，则为同篇搬 / 复制来的重复内容。
 *
 * @param baseline 上次被记录的版本全文
 * @param current  当前编辑器全文
 * @param lines    当前文档总行数（用于夹紧越界行号）
 */
export function computeAddedRanges(
	baseline: string,
	current: string,
	lines: number,
): MarkRange[] {
	// E-2b（2026-12-06）：这条路径每次编辑器输入都会跑（change-ruler / editor-diff 共用），
	// 超大文档上做全量行 diff 会直接卡输入。超过护栏就按「没有基线」处理：不画标记、返回空。
	// 用 countLines 而不是 split 再取 length，避免为了判规模先分配一遍整篇行数组。
	if (Math.max(lines, countLines(baseline), countLines(current)) > CHANGE_MARKS_MAX_LINES) return [];
	const hunks = diffLinesStructured(baseline, current);
	const baselineLines = baseline.replace(/\r\n/g, "\n").split("\n");
	// 每行 → 是否重复块（移动 / 复制自同篇）
	const dupOf = new Map<number, boolean>();
	// 每行 → 是否行内小改动（旧行还在，只加了少量字符）
	const modOf = new Map<number, boolean>();
	// 每段首个新行号 → 该段的被删行数（2026-10-29：变更清单要显示 +N / −N）
	const removedAt = new Map<number, number>();
	let pendingRemoved = 0; // 纯删除 hunk 在新文档侧没有位置，先攒着挂到下一段
	let cur = 0; // 当前文档中的 0-based 行号
	for (const h of hunks) {
		if (h.type === "equal") {
			cur++;
			continue;
		}
		// change：新文档侧对应的行（old 侧为空表示纯删除，此时 newCount=0，cur 不前进）
		const newCount = h.new ? h.new.split("\n").length : 0;
		const oldCount = h.old ? h.old.split("\n").length : 0;
		if (newCount === 0) {
			pendingRemoved += oldCount;
			continue;
		}
		const block = (h.new as string).split("\n");
		const dup = isDuplicateBlock(block, baselineLines);
		const mod = !dup && isLineReplaced(h);
		if (cur >= 0 && cur < lines) {
			removedAt.set(cur, (removedAt.get(cur) ?? 0) + oldCount + pendingRemoved);
		}
		pendingRemoved = 0;
		for (let k = 0; k < newCount; k++) {
			if (cur >= 0 && cur < lines) {
				dupOf.set(cur, dup);
				modOf.set(cur, mod);
			}
			cur++;
		}
	}
	// 合并连续且 dup 标记相同的行 → 减少 DOM 节点，并保证同块同色。
	// dup 仅在为 true（重复 / 移动）时写入对象，保持与旧调用方（不关心 dup）的兼容。
	const ranges: MarkRange[] = [];
	for (const n of [...dupOf.keys()].sort((a, b) => a - b)) {
		const dup = dupOf.get(n)!;
		const mod = modOf.get(n) === true;
		const last = ranges[ranges.length - 1];
		const removed = removedAt.get(n) ?? 0;
		// 把 undefined / false 都归一为 false，避免两者之间无法合并
		if (
			last &&
			n === last.end + 1 &&
			(last.dup === true) === (dup === true) &&
			(last.mod === true) === mod
		) {
			last.end = n;
			last.added = last.end - last.start + 1;
			last.removed = (last.removed ?? 0) + removed;
		} else {
			ranges.push({
				start: n,
				end: n,
				...(dup ? { dup } : {}),
				...(mod ? { mod } : {}),
				added: 1,
				...(removed ? { removed } : {}),
			});
		}
	}
	return ranges;
}
