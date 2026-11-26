import { BlockRefIndex } from "../core/block-ref";
import { buildSyncRefData, computeSyncRefStats } from "../core/sync-refs-data";

/** 基础库：甲.md 两个基准（高亮块 hl-budget / 普通段落 sb-note），乙.md 三处引用。 */
function makeIndex(): BlockRefIndex {
	const idx = new BlockRefIndex();
	idx.setFile(
		"甲.md",
		100,
		[
			"> [!highlight-夹地]",
			"> 预算核心结论",
			"> #项目 #决策",
			"> ^hl-budget",
			"",
			"普通段落正文 ^sb-note",
		].join("\n"),
	);
	idx.setFile(
		"乙.md",
		200,
		[
			"引用预算 ![[甲#^hl-budget]]",
			"再引一次 [[甲#^hl-budget]]",
			"引用段落 ![[甲#^sb-note]]",
		].join("\n"),
	);
	return idx;
}

describe("同步块数据层 · 反向索引遍历", () => {
	it("allUses 摊平所有引用；orphanUses 在没有断链时为空", () => {
		const idx = makeIndex();
		expect(idx.allUses().map((u) => u.anchor)).toEqual([
			"hl-budget",
			"hl-budget",
			"sb-note",
		]);
		expect(idx.orphanUses()).toHaveLength(0);
	});

	it("orphanUses 只挑出锚点已不存在的引用", () => {
		const idx = makeIndex();
		idx.setFile("丙.md", 300, "坏引用 [[甲#^missing]]");
		const orphan = idx.orphanUses();
		expect(orphan).toHaveLength(1);
		expect(orphan[0]).toEqual({ anchor: "missing", path: "丙.md", line: 1 });
	});
});

describe("同步块数据层 · 概览统计", () => {
	it("统计为全库口径：基准数 / 有效引用 / 失效 / 覆盖文件", () => {
		const idx = makeIndex();
		expect(computeSyncRefStats(idx)).toEqual({
			total: 2,
			refs: 3,
			broken: 0,
			files: 1,
		});
	});

	it("断链只增加 broken，不污染 total / refs", () => {
		const idx = makeIndex();
		idx.setFile("丙.md", 300, "坏引用 [[甲#^missing]]");
		expect(computeSyncRefStats(idx)).toEqual({
			total: 2,
			refs: 3,
			broken: 1,
			files: 1,
		});
	});
});

describe("同步块数据层 · 过滤与排序", () => {
	it("默认按引用数降序，并附带正文预览", () => {
		const { items } = buildSyncRefData(makeIndex());
		expect(items.map((i) => i.info.anchor)).toEqual(["hl-budget", "sb-note"]);
		expect(items[0].count).toBe(2);
		expect(items[0].summary).toContain("预算核心结论");
	});

	it("按来源类型过滤", () => {
		const idx = makeIndex();
		expect(buildSyncRefData(idx, { kind: "highlight" }).items.map((i) => i.info.anchor)).toEqual([
			"hl-budget",
		]);
		expect(buildSyncRefData(idx, { kind: "generic" }).items.map((i) => i.info.anchor)).toEqual([
			"sb-note",
		]);
	});

	it("搜索命中正文 / 文件名 / 锚点；无匹配返回空", () => {
		const idx = makeIndex();
		expect(buildSyncRefData(idx, { query: "预算" }).items.map((i) => i.info.anchor)).toEqual([
			"hl-budget",
		]);
		expect(buildSyncRefData(idx, { query: "甲" }).items).toHaveLength(2);
		expect(buildSyncRefData(idx, { query: "sb-note" }).items.map((i) => i.info.anchor)).toEqual([
			"sb-note",
		]);
		expect(buildSyncRefData(idx, { query: "不存在" }).items).toHaveLength(0);
	});

	it("按文件排序时同文件内按行号", () => {
		const { items } = buildSyncRefData(makeIndex(), { sort: "file" });
		expect(items.map((i) => i.info.file)).toEqual(["甲.md", "甲.md"]);
		expect(items.map((i) => i.info.line)).toEqual([4, 6]);
	});

	it("按最近更新排序时新的在前", () => {
		const idx = makeIndex();
		idx.setFile("丁.md", 50, "旧段落 ^sb-old");
		const { items } = buildSyncRefData(idx, { sort: "mtime" });
		expect(items[0].info.file).toBe("甲.md");
		expect(items[items.length - 1].info.file).toBe("丁.md");
	});
});

describe("同步块数据层 · 失效清单", () => {
	it("broken 按文件、行号排序，且不受搜索影响", () => {
		const idx = makeIndex();
		idx.setFile("丁.md", 300, "坏一 [[甲#^m1]]\n坏二 [[甲#^m2]]");
		const { broken } = buildSyncRefData(idx, { query: "预算" });
		expect(broken.map((b) => b.anchor)).toEqual(["m1", "m2"]);
		expect(broken.map((b) => b.line)).toEqual([1, 2]);
	});
});
