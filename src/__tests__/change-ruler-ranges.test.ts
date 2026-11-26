import {
	MERGE_GAP_LINES,
	dragScrollTop,
	mergeNearbyRanges,
	pickNextSegment,
	type RulerSegment,
} from "../ui/change-ruler";
import { computeAddedRanges } from "../core/change-marks";
import { DEFAULT_SETTINGS } from "../settings";

/** 构造一个最简段（top/h 仅占位，纯函数测试不关心像素位置）。 */
const seg = (start: number, end: number): RulerSegment => ({ start, end, top: 0, h: 1 });

describe("变更总览条：变更间跳转 pickNextSegment", () => {
	const segs = [seg(2, 4), seg(10, 12), seg(20, 25)];

	it("向下：找 start 严格大于当前行的最小段", () => {
		expect(pickNextSegment(segs, 1, 1)).toBe(segs[0]);
		expect(pickNextSegment(segs, 5, 1)).toBe(segs[1]);
		expect(pickNextSegment(segs, 11, 1)).toBe(segs[2]);
	});

	it("向上：找 end 严格小于当前行的最大段", () => {
		expect(pickNextSegment(segs, 30, -1)).toBe(segs[2]);
		expect(pickNextSegment(segs, 13, -1)).toBe(segs[1]);
		expect(pickNextSegment(segs, 5, -1)).toBe(segs[0]);
	});

	it("光标落在段内时跳到段外相邻段", () => {
		expect(pickNextSegment(segs, 11, -1)).toBe(segs[0]); // 在 10-12 内 → 向上到段外上邻 2-4（而非原地）
		expect(pickNextSegment(segs, 11, 1)).toBe(segs[2]); // 在 10-12 内 → 向下到段外下邻 20-25
	});

	it("已到首/尾返回 null", () => {
		expect(pickNextSegment(segs, 1, -1)).toBeNull();
		expect(pickNextSegment(segs, 100, 1)).toBeNull();
	});

	it("空数组返回 null", () => {
		expect(pickNextSegment([], 5, 1)).toBeNull();
		expect(pickNextSegment([], 5, -1)).toBeNull();
	});
});

/**
 * 用户 2026-10-06 反馈：「高亮块去掉格式仅保留正文后，总览条出现了**两个有一定距离的绿条**」。
 * 真因是行级 diff 在"恰好与基线相同"的行上锚定 —— 一次逻辑连续的编辑被切成两段。
 * 这里把用户场景原样固化：callout 里的裸空行（不带 `>`）前后一致 → LCS 断开。
 */
describe("变更总览条：相邻改动视觉合并", () => {
	const CALLOUT_BASE = [
		"# 文档",
		"",
		"> [!note] 标题",
		"> 正文甲",
		"",
		"> 正文乙",
		"",
		"结尾",
	].join("\n");
	const CALLOUT_AFTER = ["# 文档", "", "正文甲", "", "正文乙", "", "结尾"].join("\n");

	it("复现用户场景：diff 本身确实给出两段（中间隔 1 行未变）", () => {
		const raw = computeAddedRanges(CALLOUT_BASE, CALLOUT_AFTER, CALLOUT_AFTER.split("\n").length);
		expect(raw.map((r) => [r.start, r.end])).toEqual([
			[2, 2],
			[4, 4],
		]);
	});

	it("合并后只剩一段，且保留真实子区间（提示 / 联动高亮仍按真实行给）", () => {
		const raw = computeAddedRanges(CALLOUT_BASE, CALLOUT_AFTER, CALLOUT_AFTER.split("\n").length);
		const merged = mergeNearbyRanges(raw);
		expect(merged).toHaveLength(1);
		expect([merged[0].start, merged[0].end]).toEqual([2, 4]);
		expect(merged[0].parts.map((p) => [p.start, p.end])).toEqual([
			[2, 2],
			[4, 4],
		]); // 中间那行（3）不算改动
	});

	it("空隙超过 1 行不合并（真正分开的两处改动要分开显示）", () => {
		const merged = mergeNearbyRanges([
			{ start: 2, end: 2 },
			{ start: 5, end: 5 },
		]);
		expect(merged).toHaveLength(2);
	});

	it("同一处改动里相邻（空隙 0）也合并", () => {
		const merged = mergeNearbyRanges([
			{ start: 2, end: 2 },
			{ start: 3, end: 4 },
		]);
		expect(merged).toHaveLength(1);
		expect([merged[0].start, merged[0].end]).toEqual([2, 4]);
	});

	it("颜色不同（绿 / 琥珀）即便紧邻也不合并 —— 合并会让颜色含义失真", () => {
		const merged = mergeNearbyRanges([
			{ start: 2, end: 2 },
			{ start: 3, end: 3, dup: true },
		]);
		expect(merged).toHaveLength(2);
		expect(merged[0].dup).toBeUndefined();
		expect(merged[1].dup).toBe(true);
	});

	it("空输入 / 单段原样", () => {
		expect(mergeNearbyRanges([])).toEqual([]);
		const one = mergeNearbyRanges([{ start: 7, end: 9 }]);
		expect(one).toHaveLength(1);
		expect(one[0].parts).toHaveLength(1);
	});

	it("阈值为 0（设置项「不合并（照实画）」）→ 相邻也不并", () => {
		const merged = mergeNearbyRanges(
			[
				{ start: 2, end: 2 },
				{ start: 4, end: 4 },
			],
			0,
		);
		expect(merged).toHaveLength(2);
	});

	it("阈值 2 → 隔 2 行的也并（更激进的档位）", () => {
		const merged = mergeNearbyRanges(
			[
				{ start: 2, end: 2 },
				{ start: 5, end: 5 },
			],
			2,
		);
		expect(merged).toHaveLength(1);
	});

	it("默认档位与函数默认值一致（设置页默认 = 1 行）", () => {
		expect(DEFAULT_SETTINGS.changeRulerMergeGap).toBe(1);
		expect(MERGE_GAP_LINES).toBe(1);
	});
});

/** 「拖动总览条 = 滚动文档」的映射（等效拖动滚动条拇指）。 */
describe("变更总览条：拖动滚动映射 dragScrollTop", () => {
	it("位移按「条高 ↔ 可滚动范围」等比换算", () => {
		// 条高 100，可滚动 1000：下移 10px → scrollTop +100
		expect(dragScrollTop(0, 10, 100, 1000)).toBe(100);
		expect(dragScrollTop(500, 10, 100, 1000)).toBe(600);
		// 上移
		expect(dragScrollTop(500, -10, 100, 1000)).toBe(400);
	});

	it("夹在 [0, range]：不越界", () => {
		expect(dragScrollTop(0, -50, 100, 1000)).toBe(0);
		expect(dragScrollTop(950, 50, 100, 1000)).toBe(1000);
	});

	it("不可滚动（range ≤ 0）→ 原地不动", () => {
		expect(dragScrollTop(0, 30, 100, 0)).toBe(0);
		expect(dragScrollTop(0, 30, 100, -5)).toBe(0);
		expect(dragScrollTop(42, 30, 100, 0)).toBe(42);
	});

	it("条高非法（0 / NaN）→ 原地不动（防御，避免除零）", () => {
		expect(dragScrollTop(200, 10, 0, 1000)).toBe(200);
		expect(dragScrollTop(200, 10, Number.NaN, 1000)).toBe(200);
	});

	it("默认「隐藏原生滚动条」为关", () => {
		expect(DEFAULT_SETTINGS.changeRulerHideNativeScrollbar).toBe(false);
	});
});
