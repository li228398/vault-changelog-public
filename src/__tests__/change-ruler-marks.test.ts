/**
 * 变更总览条 · 标记层纯函数契约（搜索命中 / 书签归位 / 待办 / 章节 / 翻页判定 / 密度聚合）。
 */
import {
	MARK_COLORS,
	MARK_LABELS,
	collectTodoLines,
	computeSections,
	densityAlpha,
	findOccurrenceLines,
	isOnEmptyTrack,
	resolveBookmarkLine,
	segmentIndexAt,
	uniqSorted,
	type RulerMarkKind,
} from "../ui/change-ruler-marks";

describe("标记层：搜索命中行", () => {
	const doc = ["清朝的海禁政策", "海禁与白银", "无关的一行", "海 禁 分隔"];

	it("忽略大小写、去首尾空白，返回 1-based 行号", () => {
		expect(findOccurrenceLines(doc, "海禁")).toEqual([1, 2]);
		expect(findOccurrenceLines(doc, "  海禁 ")).toEqual([1, 2]);
	});

	it("英文大小写不敏感", () => {
		expect(findOccurrenceLines(["Hello World"], "hello")).toEqual([1]);
	});

	it("空查询 → 空；上限生效", () => {
		expect(findOccurrenceLines(doc, "   ")).toEqual([]);
		expect(findOccurrenceLines(["a", "a", "a"], "a", 2)).toEqual([1, 2]);
	});
});

describe("标记层：书签归位", () => {
	const doc = ["开头", "目标行", "中间", "目标行", "结尾"];

	it("按行文本命中最接近原行号的那一行", () => {
		// 原在第 2 行 → 命中第 2 行
		expect(resolveBookmarkLine(doc, { line: 2, text: "目标行" })).toBe(2);
		// 原在第 5 行附近（行号漂移后）→ 命中第 4 行
		expect(resolveBookmarkLine(doc, { line: 5, text: "目标行" })).toBe(4);
	});

	it("trim 后比较（前后空格不影响）", () => {
		expect(resolveBookmarkLine(["   目标行   "], { line: 1, text: "目标行" })).toBe(1);
	});

	it("内容被删 / 空文本 → null（该条不显示，不瞎指）", () => {
		expect(resolveBookmarkLine(doc, { line: 2, text: "已经不存在了" })).toBeNull();
		expect(resolveBookmarkLine(doc, { line: 2, text: "  " })).toBeNull();
	});
});

describe("标记层：待办行", () => {
	it("未勾选任务计入，已勾选不计入", () => {
		const doc = ["- [ ] 待办甲", "- [x] 已完成", "* [ ] 星号待办", "+ [x] 完成"];
		expect(collectTodoLines(doc)).toEqual([1, 3]);
	});

	it("TODO / FIXME / XXX 关键字计入；同前缀的普通词不计入", () => {
		const doc = ["TODO: 补写", "FIXME 修一下", "XXX 待定", "这是 TODOS 不是关键字", "todo 小写也算"];
		expect(collectTodoLines(doc)).toEqual([1, 2, 3, 5]);
	});

	it("上限生效", () => {
		expect(collectTodoLines(["- [ ] a", "- [ ] b", "- [ ] c"], 2)).toEqual([1, 2]);
	});
});

describe("标记层：章节起点", () => {
	it("H1~H3 计入，H4+ 不计入；`#` 后无空格不算标题", () => {
		const doc = ["# 一级", "正文", "## 二级", "### 三级", "#### 四级不算", "#没空格不算"];
		expect(computeSections(doc)).toEqual([
			{ line: 1, level: 1 },
			{ line: 3, level: 2 },
			{ line: 4, level: 3 },
		]);
	});

	it("maxLevel 可调 + 上限生效", () => {
		const doc = ["# a", "## b", "### c"];
		expect(computeSections(doc, 1)).toEqual([{ line: 1, level: 1 }]);
		expect(computeSections(doc, 3, 2)).toHaveLength(2);
	});
});

describe("标记层：点空白轨道判定（需求 ⑨）", () => {
	const segs = [
		{ top: 10, h: 10 },
		{ top: 100, h: 20 },
	];

	it("落在色块范围内 → 非空白（走「跳改动」）", () => {
		expect(isOnEmptyTrack(15, segs)).toBe(false);
		expect(isOnEmptyTrack(110, segs)).toBe(false);
	});

	it("色块之外 → 空白（走「翻页」）", () => {
		expect(isOnEmptyTrack(50, segs)).toBe(true);
		expect(isOnEmptyTrack(300, segs)).toBe(true);
	});

	it("margin 内仍算「贴着色块」，不算空白", () => {
		expect(isOnEmptyTrack(7, segs, 4)).toBe(false); // 段 [6, 24] 内
		expect(isOnEmptyTrack(6, segs, 4)).toBe(false); // 边界内
		expect(isOnEmptyTrack(5, segs, 4)).toBe(true); // 边界外
	});

	it("无任何色块 → 全是空白", () => {
		expect(isOnEmptyTrack(50, [])).toBe(true);
	});
});

describe("标记层：密度聚合透明度", () => {
	it("单段 = 1（保持实心，不改变既有观感）", () => {
		expect(densityAlpha(1)).toBe(1);
		expect(densityAlpha(0)).toBe(1);
	});

	it("叠得越多越深，且封顶 1", () => {
		const a2 = densityAlpha(2);
		const a3 = densityAlpha(3);
		expect(a2).toBeGreaterThan(0);
		expect(a3).toBeGreaterThan(a2);
		expect(densityAlpha(100)).toBe(1);
	});
});

describe("导航浮条：当前第几处改动", () => {
	// 第 2 段是「视觉合并」出来的：真实改动只有第 10、12 行，第 11 行是空隙
	const segs = [
		{ start: 3, end: 4, parts: [{ start: 3, end: 4 }] },
		{ start: 10, end: 12, parts: [{ start: 10, end: 10 }, { start: 12, end: 12 }] },
	];

	it("落在真实改动行上 → 返回 0-based 下标（含端点）", () => {
		expect(segmentIndexAt(segs, 3)).toBe(0);
		expect(segmentIndexAt(segs, 4)).toBe(0);
		expect(segmentIndexAt(segs, 10)).toBe(1);
		expect(segmentIndexAt(segs, 12)).toBe(1);
	});

	it("视觉合并出来的空隙行不算「在某处改动里」→ -1（显示「— / n」而不是瞎指一处）", () => {
		expect(segmentIndexAt(segs, 11)).toBe(-1);
	});

	it("不在任何改动 / 空序列 / 非法行号 → -1", () => {
		expect(segmentIndexAt(segs, 1)).toBe(-1);
		expect(segmentIndexAt(segs, 99)).toBe(-1);
		expect(segmentIndexAt([], 5)).toBe(-1);
		expect(segmentIndexAt(segs, Number.NaN)).toBe(-1);
	});

	it("没有 parts 的段按 start..end 整段算（手搓段对象也能用）", () => {
		expect(segmentIndexAt([{ start: 2, end: 5 }], 4)).toBe(0);
	});
});

describe("标记层：工具函数与配色", () => {
	it("uniqSorted 去重且升序", () => {
		expect(uniqSorted([3, 1, 3, 2, 1])).toEqual([1, 2, 3]);
		expect(uniqSorted([])).toEqual([]);
	});

	it("每种标记都有颜色与中文名", () => {
		const kinds: RulerMarkKind[] = ["search", "bookmark", "todo", "cursor"];
		for (const k of kinds) {
			expect(MARK_COLORS[k]).toBeTruthy();
			expect(MARK_LABELS[k]).toBeTruthy();
		}
	});
});
