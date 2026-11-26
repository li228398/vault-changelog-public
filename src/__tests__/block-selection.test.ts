import { buildBlockIndex, type BlockIndex } from "../core/block-ops";
import { BlockSelection, DEFAULT_SELECT_LIMIT } from "../core/block-selection";

// 起点行：0 标题 / 1 段落(1-2) / 4 列表 / 5 列表 / 7 引用 / 8 代码块(8-10)
const LINES = [
	"# 标题",
	"正文一",
	"正文二",
	"",
	"- 甲",
	"- 乙",
	"",
	"> 引用",
	"```",
	"code",
	"```",
];
const STARTS = [0, 1, 4, 5, 7, 8];

const fresh = (limit?: number): { sel: BlockSelection; idx: BlockIndex } => ({
	sel: new BlockSelection(limit),
	idx: buildBlockIndex(LINES),
});

describe("基本增删查", () => {
	it("初始为空：不选中任何行", () => {
		const { sel, idx } = fresh();
		expect(sel.count(idx)).toBe(0);
		expect(sel.lines(idx)).toEqual([]);
		expect(sel.isSelected(0)).toBe(false);
		expect(sel.allMode).toBe(false);
		expect(sel.multiSelectMode).toBe(false);
	});

	it("select / isSelected / count / lines 互相一致", () => {
		const { sel, idx } = fresh();
		expect(sel.select(4)).toBe(true);
		expect(sel.select(0)).toBe(true);
		expect(sel.isSelected(4)).toBe(true);
		expect(sel.isSelected(5)).toBe(false);
		expect(sel.count(idx)).toBe(2);
		expect(sel.lines(idx)).toEqual([0, 4]);
	});

	it("select 幂等：重复选同一行不会变大", () => {
		const { sel, idx } = fresh();
		sel.select(1);
		sel.select(1);
		expect(sel.count(idx)).toBe(1);
	});

	it("toggle：选中 → 取消 → 再选中", () => {
		const { sel, idx } = fresh();
		expect(sel.toggle(4)).toBe("added");
		expect(sel.toggle(4)).toBe("removed");
		expect(sel.count(idx)).toBe(0);
		expect(sel.toggle(4)).toBe("added");
		expect(sel.count(idx)).toBe(1);
	});

	it("clear 清空一切（含全选模式位与锚点）", () => {
		const { sel, idx } = fresh();
		sel.setAllMode(true);
		sel.deselect(0);
		sel.clear();
		expect(sel.count(idx)).toBe(0);
		expect(sel.allMode).toBe(false);
		expect(sel.anchorLine).toBeNull();
	});
});

describe("选中粒度：整块，不是光标所在行", () => {
	it("点在块中间 → 归一到块起点", () => {
		const { sel, idx } = fresh();
		sel.select(2, idx); // 正文二，属于起点为 1 的段落
		expect(sel.pickedLines).toEqual([1]);
		expect(sel.isSelected(1)).toBe(true);
	});

	it("代码块内部行归一到围栏首行", () => {
		const { sel, idx } = fresh();
		sel.select(9, idx);
		expect(sel.pickedLines).toEqual([8]);
	});

	it("不传索引时按原样记（调用方保证传的是起点行）", () => {
		const { sel } = fresh();
		sel.select(2);
		expect(sel.pickedLines).toEqual([2]);
	});

	it("非块行（空行）归一失败时原样记下，不会误选到上一个块", () => {
		const { sel, idx } = fresh();
		sel.select(3, idx); // 空行不属于任何块
		expect(sel.isSelected(3)).toBe(true); // 只记了自己
		expect(sel.lines(idx)).toEqual([]); // 但枚举不出来 —— 动作层不会误伤
	});
});

describe("上限（报告 §4.6：超了要给提示，不能静默）", () => {
	it("默认上限是 200", () => {
		expect(DEFAULT_SELECT_LIMIT).toBe(200);
		expect(new BlockSelection().limit).toBe(200);
	});

	it("到上限后 select 返回 false，已选不变", () => {
		const { sel, idx } = fresh(2);
		expect(sel.select(0)).toBe(true);
		expect(sel.select(1)).toBe(true);
		expect(sel.select(4)).toBe(false);
		expect(sel.count(idx)).toBe(2);
		expect(sel.isFull).toBe(true);
	});

	it("到上限后 toggle 返回 rejected", () => {
		const { sel } = fresh(1);
		sel.toggle(0);
		expect(sel.toggle(1)).toBe("rejected");
	});

	it("连选撞上限就停：不静默丢后面，也不越过上限", () => {
		const { sel, idx } = fresh(3);
		const added = sel.selectRange(idx, 0, 8);
		expect(added).toBe(3);
		expect(sel.lines(idx)).toEqual([0, 1, 4]);
	});

	it("全选模式下越过上限会回滚（不是悄悄超）", () => {
		const { sel, idx } = fresh(3);
		sel.setAllMode(true);
		expect(sel.exceedsLimit(idx)).toBe(true); // 6 块 > 上限 3
		for (const l of [0, 1, 4, 5]) sel.deselect(l);
		expect(sel.count(idx)).toBe(2);
		expect(sel.select(0, idx)).toBe(true); // 2 → 3，刚好
		expect(sel.select(1, idx)).toBe(false); // 3 → 4，越界，回滚
		expect(sel.count(idx)).toBe(3);
		expect(sel.skippedLines).toEqual([1, 4, 5]);
	});
});

describe("全选模式位 + 例外集（照 ai-search 折叠全部的范式）", () => {
	it("开 = 所有块默认选中（不必物化行号）", () => {
		const { sel, idx } = fresh();
		sel.setAllMode(true);
		expect(sel.count(idx)).toBe(STARTS.length);
		expect(sel.lines(idx)).toEqual(STARTS);
		expect(sel.pickedLines).toEqual([]); // 真的没有物化
	});

	it("例外集覆盖模式位：单独取消的行不被选中", () => {
		const { sel, idx } = fresh();
		sel.setAllMode(true);
		sel.deselect(4);
		expect(sel.isSelected(4)).toBe(false);
		expect(sel.isSelected(5)).toBe(true);
		expect(sel.count(idx)).toBe(STARTS.length - 1);
		expect(sel.skippedLines).toEqual([4]);
	});

	it("在全选模式下再点回来 = 删掉例外，不是加进 picked", () => {
		const { sel, idx } = fresh();
		sel.setAllMode(true);
		sel.deselect(4);
		sel.select(4);
		expect(sel.pickedLines).toEqual([]);
		expect(sel.skippedLines).toEqual([]);
		expect(sel.count(idx)).toBe(STARTS.length);
	});

	it("切回非全选 → 全清（不会留下半套状态）", () => {
		const { sel, idx } = fresh();
		sel.setAllMode(true);
		sel.deselect(4);
		sel.setAllMode(false);
		expect(sel.count(idx)).toBe(0);
		expect(sel.skippedLines).toEqual([]);
		expect(sel.isSelected(4)).toBe(false);
	});

	it("先手选再全选 → 全选为准，切回后不残留", () => {
		const { sel, idx } = fresh();
		sel.select(0);
		sel.setAllMode(true);
		expect(sel.count(idx)).toBe(STARTS.length);
		sel.setAllMode(false);
		expect(sel.count(idx)).toBe(0);
	});
});

describe("连选（shift+点）", () => {
	it("只选区间内的块起点，不是区间内所有行", () => {
		const { sel, idx } = fresh();
		expect(sel.selectRange(idx, 1, 5)).toBe(3); // 1、4、5（2 是段落内部行）
		expect(sel.lines(idx)).toEqual([1, 4, 5]);
	});

	it("反向拖（from > to）结果一样", () => {
		const { sel, idx } = fresh();
		expect(sel.selectRange(idx, 5, 1)).toBe(3);
		expect(sel.lines(idx)).toEqual([1, 4, 5]);
	});

	it("重复连选同一区间不会重复计数", () => {
		const { sel, idx } = fresh();
		sel.selectRange(idx, 1, 5);
		expect(sel.selectRange(idx, 1, 5)).toBe(0);
	});

	it("锚点落在区间起点", () => {
		const { sel, idx } = fresh();
		sel.selectRange(idx, 5, 1);
		expect(sel.anchorLine).toBe(1);
	});
});

describe("模式位与生命周期", () => {
	it("多选模式位 ≠ 已有选中：进模式但一个都没选时 count 仍是 0", () => {
		const { sel, idx } = fresh();
		sel.setMultiSelectMode(true);
		expect(sel.multiSelectMode).toBe(true);
		expect(sel.count(idx)).toBe(0);
	});

	it("退出多选模式即清空（不留看不见的选中）", () => {
		const { sel, idx } = fresh();
		sel.setMultiSelectMode(true);
		sel.select(0);
		sel.setAllMode(true);
		sel.setMultiSelectMode(false);
		expect(sel.count(idx)).toBe(0);
		expect(sel.allMode).toBe(false);
	});

	it("正文改动后清空：行号会漂移，v1 不做重映射", () => {
		const { sel, idx } = fresh();
		sel.select(0);
		sel.setAllMode(true);
		sel.onDocChanged();
		expect(sel.count(idx)).toBe(0);
		expect(sel.allMode).toBe(false);
	});

	it("正文改动不会退出多选模式（模式是 UI 开关，选中才是数据）", () => {
		const { sel } = fresh();
		sel.setMultiSelectMode(true);
		sel.onDocChanged();
		expect(sel.multiSelectMode).toBe(true);
	});
});

describe("边界", () => {
	it("空索引：一切都算 0，不抛", () => {
		const sel = new BlockSelection();
		const empty = buildBlockIndex([]);
		expect(sel.count(empty)).toBe(0);
		expect(sel.lines(empty)).toEqual([]);
		expect(sel.exceedsLimit(empty)).toBe(false);
	});

	it("上限被写成 0 / 负数时兜底成 1（不会出现永远选不中）", () => {
		const sel = new BlockSelection(0);
		expect(sel.limit).toBe(1);
		expect(sel.select(0)).toBe(true);
		expect(sel.select(1)).toBe(false);
	});

	it("lines 恒为升序（批量 apply 依赖这个顺序做从后往前）", () => {
		const { sel, idx } = fresh();
		for (const l of [...STARTS].reverse()) sel.select(l);
		expect(sel.lines(idx)).toEqual(STARTS);
	});
});
