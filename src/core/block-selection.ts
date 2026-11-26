// 块选中集（多选的状态层，同样不 import obsidian）。
// ------------------------------------------------------------------
// 为什么不用 CM6 原生多光标（报告 §八）：
//   ① 多光标下"删除块"要把操作映射到多个 selection range，容易和用户真正的文本选区打架；
//   ② 原生选区一滚动就看不见选了哪些，没有"已选 N 块"的反馈；
//   ③ 桌面（shift+点手柄）和移动端（多选模式）要**共用同一套状态与同一套批量编辑代码**。
//
// 范式照 `views/ai-search-view.ts` 的"模式位 + 例外集"（折叠全部的血案）：
//   **模式位决定默认值，例外集覆盖默认值 —— 显式选择优先于模式位。**
//   早前"折叠全部"只枚举当时已显示的文件，之后加载出来的就漏了折叠态。
//   同理，全选若只枚举"当时可见/当时已算出的块"，后来才知道的块就会漏。
//   所以全选=模式位（天然覆盖全部块，不必物化几千个行号），取消的几行进例外集。
//
// 行号漂移（本文件最关键的取舍）：
//   正文被编辑后行号会整体漂移。**v1 一律清空，不做行号重映射** ——
//   重映射一旦算错，会静默选中（甚至删掉）用户根本没选的块，比清空危险得多。
//   B5 的批量动作因此必须先取 `lines(index)` 快照，再一次 dispatch，中间不接受新的编辑。

import { blockStartOf, type BlockIndex } from "./block-ops";

/** 默认多选上限：一次批量改动的安全线（报告 §4.6：超了要给进度提示并建议分批）。 */
export const DEFAULT_SELECT_LIMIT = 200;

/** `toggle` 的结果：rejected = 撞到上限（调用方要给出提示，不能静默）。 */
export type ToggleResult = "added" | "removed" | "rejected";

export class BlockSelection {
	/** allMode 关时的真相：显式选中的块起点行。 */
	private picked = new Set<number>();
	/** allMode 开时的例外：被单独取消的块起点行。 */
	private skipped = new Set<number>();
	private all = false;
	private multi = false;
	private anchor: number | null = null;
	private readonly max: number;

	constructor(limit: number = DEFAULT_SELECT_LIMIT) {
		this.max = Math.max(1, limit);
	}

	// --- 只读 ---------------------------------------------------------

	get limit(): number {
		return this.max;
	}

	/** 全选模式位：开 = 所有块默认选中（除例外集）。 */
	get allMode(): boolean {
		return this.all;
	}

	/** 多选模式位：UI 是否处于多选态（与"有没有选中"是两件事）。 */
	get multiSelectMode(): boolean {
		return this.multi;
	}

	/** 连选锚点：shift+点的起点行。 */
	get anchorLine(): number | null {
		return this.anchor;
	}

	/** 显式选中行（升序）；全部模式下**不是**真相，仅供调试 / 测试。 */
	get pickedLines(): number[] {
		return [...this.picked].sort((a, b) => a - b);
	}

	/** 全部模式下的例外行（升序）；非全部模式下恒为空。 */
	get skippedLines(): number[] {
		return [...this.skipped].sort((a, b) => a - b);
	}

	/** 非全选模式下是否已满。 */
	get isFull(): boolean {
		return !this.all && this.picked.size >= this.max;
	}

	/** 显式选择优先于模式位。 */
	isSelected(line: number): boolean {
		return this.all ? !this.skipped.has(line) : this.picked.has(line);
	}

	/** 已选块数（全选模式下必须知道块总数，故要传索引）。 */
	count(index: BlockIndex): number {
		let n = 0;
		for (const start of index.keys()) {
			if (this.isSelected(start)) n++;
		}
		return n;
	}

	/** 已选的块起点行（升序，索引键本就是升序，无需再排）。 */
	lines(index: BlockIndex): number[] {
		const out: number[] = [];
		for (const start of index.keys()) {
			if (this.isSelected(start)) out.push(start);
		}
		return out;
	}

	/** 是否超出上限（全选模式下由调用方在开启前问一句，别等到动作时才炸）。 */
	exceedsLimit(index: BlockIndex): boolean {
		return this.count(index) > this.max;
	}

	// --- 改动 ---------------------------------------------------------

	/**
	 * 选中一行（幂等）。传 index 时会把"块中间的行"归一到块起点 ——
	 * 用户点在块中间，语义上选的是整块。
	 * 返回 false = 撞到上限，什么都没改。
	 */
	select(line: number, index?: BlockIndex): boolean {
		const l = this.norm(line, index);
		if (this.isSelected(l)) return true;
		if (this.all) {
			this.skipped.delete(l);
			if (index && this.count(index) > this.max) {
				this.skipped.add(l); // 回滚：不能让总数悄悄越过上限
				return false;
			}
			this.anchor = l;
			return true;
		}
		if (this.picked.size >= this.max) return false;
		this.picked.add(l);
		this.anchor = l;
		return true;
	}

	/** 取消一行（幂等）。全选模式下写进例外集，不是"从全量里删"。 */
	deselect(line: number, index?: BlockIndex): boolean {
		const l = this.norm(line, index);
		if (this.all) this.skipped.add(l);
		else this.picked.delete(l);
		return true;
	}

	/** 点一下行首带：选中 ↔ 取消。rejected 时调用方必须给提示（常见原因：到上限）。 */
	toggle(line: number, index?: BlockIndex): ToggleResult {
		const l = this.norm(line, index);
		if (this.isSelected(l)) {
			this.deselect(l);
			return "removed";
		}
		return this.select(l, index) ? "added" : "rejected";
	}

	/**
	 * shift 连选：选中 [fromLine, toLine] 区间内的**块起点**（不是区间内所有行）。
	 * 返回真正新增的数量；撞到上限就停（不会静默丢掉后面的）。
	 */
	selectRange(index: BlockIndex, fromLine: number, toLine: number): number {
		const lo = Math.min(fromLine, toLine);
		const hi = Math.max(fromLine, toLine);
		let added = 0;
		for (const start of index.keys()) {
			if (start < lo) continue;
			if (start > hi) break;
			const before = this.isSelected(start);
			if (!this.select(start, index)) break; // 到上限
			if (!before) added++;
		}
		this.anchor = lo;
		return added;
	}

	/** 全选 / 取消全选：模式位切换时清掉另一侧集合，否则两套语义打架。 */
	setAllMode(on: boolean): void {
		if (on === this.all) return;
		this.all = on;
		if (on) this.picked.clear();
		else this.skipped.clear();
		this.anchor = null;
	}

	/** 进出多选模式。退出即清空 —— 不留下"看不见但还在"的选中。 */
	setMultiSelectMode(on: boolean): void {
		if (on === this.multi) return;
		this.multi = on;
		if (!on) this.clear();
	}

	clear(): void {
		this.picked.clear();
		this.skipped.clear();
		this.all = false;
		this.anchor = null;
	}

	/** 正文被改动后调用：行号会漂移，v1 直接清空（不做重映射，见文件头）。 */
	onDocChanged(): void {
		this.clear();
	}

	// --- 内部 ---------------------------------------------------------

	private norm(line: number, index?: BlockIndex): number {
		if (!index) return line;
		return blockStartOf(index, line) ?? line;
	}
}
