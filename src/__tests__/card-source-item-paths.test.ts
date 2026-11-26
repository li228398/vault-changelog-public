// 卡片工作台第 2 批：右键「重命名/删除标签」「删除/改值属性」时，
// 需要先算出「这次动作会影响哪些笔记」。这套口径抽成了纯函数，这里锁死边界。
import {
	itemPathsForTag,
	itemPathsForProp,
	itemPathsForPropValue,
	tagSubtreeCounts,
	selectionNavKeys,
	sortPropValues,
	type CardItem,
} from "../core/card-source";

function item(over: Partial<CardItem> = {}): CardItem {
	return {
		path: "a.md",
		title: "a",
		folder: "",
		mtime: 0,
		ctime: 0,
		words: 0,
		readingStatus: "未读",
		read: false,
		startDate: "",
		planDate: "",
		overdue: false,
		incompletePct: -1,
		taskTotal: 0,
		taskOpen: 0,
		tags: [],
		props: {},
		refs: 0,
		usageCount: 0,
		usageLast: 0,
		usageToday: 0,
		...over,
	};
}

describe("itemPathsForTag：标签动作的影响范围", () => {
	const items = [
		item({ path: "a.md", tags: ["项目"] }),
		item({ path: "b.md", tags: ["项目/二期"] }),
		item({ path: "c.md", tags: ["项目二期"] }),
		item({ path: "d.md", tags: ["#归档"] }),
	];

	it("精确口径只命中完全相等的标签", () => {
		expect(itemPathsForTag(items, "项目", false)).toEqual(["a.md"]);
	});

	it("含子标签按 `tag/` 前缀命中，不吃「项目二期」这种同前缀不同名", () => {
		expect(itemPathsForTag(items, "项目", true)).toEqual(["a.md", "b.md"]);
	});

	it("两边都归一前导 #（frontmatter 带 #、调用方不带）", () => {
		expect(itemPathsForTag(items, "#归档", false)).toEqual(["d.md"]);
		expect(itemPathsForTag(items, "归档", false)).toEqual(["d.md"]);
	});

	it("空标签 → 空结果（不返回全库）", () => {
		expect(itemPathsForTag(items, "", true)).toEqual([]);
		expect(itemPathsForTag(items, "#", true)).toEqual([]);
	});
});

describe("itemPathsForProp：属性动作的影响范围", () => {
	const items = [
		item({ path: "a.md", props: { 评分: ["3.5"] } }),
		item({ path: "b.md", props: { 评分: [] } }),
		item({ path: "c.md", props: { 状态: ["进行中"] } }),
	];

	it("只算「有值」的笔记：空数组视为没有该属性", () => {
		expect(itemPathsForProp(items, "评分")).toEqual(["a.md"]);
	});

	it("没有该属性 / 空名 → 空结果", () => {
		expect(itemPathsForProp(items, "不存在")).toEqual([]);
		expect(itemPathsForProp(items, "  ")).toEqual([]);
	});
});

describe("itemPathsForPropValue：值级动作的影响范围", () => {
	const items = [
		item({ path: "a.md", props: { 评分: ["3"] } }),
		item({ path: "b.md", props: { 评分: ["3", "5"] } }),
		item({ path: "c.md", props: { 评分: ["1"] } }),
		item({ path: "d.md", props: { 评分: [] } }),
	];

	it("列表属性含该元素就算命中（去重、不含无关值）", () => {
		expect(itemPathsForPropValue(items, "评分", "3")).toEqual(["a.md", "b.md"]);
	});

	it("没有该值 / 空属性名 → 空结果", () => {
		expect(itemPathsForPropValue(items, "评分", "9")).toEqual([]);
		expect(itemPathsForPropValue(items, "", "3")).toEqual([]);
	});
});

describe("tagSubtreeCounts：父标签显示子树篇数", () => {
	it("父标签 = 自身 + 子孙（否则父节点显示 0 会被读成空）", () => {
		const items = [
			item({ path: "a.md", tags: ["项目"] }),
			item({ path: "b.md", tags: ["项目/二期"] }),
			item({ path: "c.md", tags: ["项目/二期/细化"] }),
		];
		const m = tagSubtreeCounts(items);
		expect(m.get("项目")).toBe(3);
		expect(m.get("项目/二期")).toBe(2);
		expect(m.get("项目/二期/细化")).toBe(1);
	});

	it("同一篇里重复标签 / 父子标签只算一次", () => {
		const items = [item({ path: "d.md", tags: ["x", "x", "x/y"] })];
		const m = tagSubtreeCounts(items);
		expect(m.get("x")).toBe(1);
		expect(m.get("x/y")).toBe(1);
	});

	it("`#` 前缀归一；空标签不参与", () => {
		const items = [item({ path: "e.md", tags: ["#归档", "  ", "#"] })];
		const m = tagSubtreeCounts(items);
		expect(m.get("归档")).toBe(1);
		expect(m.size).toBe(1);
	});
});

describe("selectionNavKeys：选中后要在导航里展开哪些键", () => {
	it("文件夹覆盖整条祖先链，并带上分区键", () => {
		const items = [item({ path: "a/b/c.md", folder: "A/B/C" })];
		const keys = selectionNavKeys(items, new Set(["a/b/c.md"]));
		expect(keys).toEqual(
			expect.arrayContaining(["folder", "folder:A", "folder:A/B", "folder:A/B/C"]),
		);
	});

	it("标签覆盖整条层级链，并带上 tag 分区键", () => {
		const items = [item({ path: "d.md", tags: ["项目/二期"] })];
		const keys = selectionNavKeys(items, new Set(["d.md"]));
		expect(keys).toEqual(expect.arrayContaining(["tag", "tag:项目", "tag:项目/二期"]));
	});

	it("没被选中的笔记不贡献任何键", () => {
		const items = [
			item({ path: "e.md", folder: "X" }),
			item({ path: "f.md", folder: "Y" }),
		];
		const keys = selectionNavKeys(items, new Set(["e.md"]));
		expect(keys).toContain("folder:X");
		expect(keys).not.toContain("folder:Y");
	});

	it("空选择 → 空数组（不误展开分区）", () => {
		expect(selectionNavKeys([item({ path: "g.md" })], new Set())).toEqual([]);
	});
});

describe("sortPropValues：属性值的展示顺序", () => {
	it("全数字（评分/等级）按数值升序，而不是按篇数", () => {
		const sorted = sortPropValues([
			["3", 9],
			["1", 1],
			["10", 2],
			["2", 4],
		]);
		expect(sorted.map(([v]) => v)).toEqual(["1", "2", "3", "10"]);
	});

	it("非纯数字（状态/分类）保持篇数降序，同篇数按名称", () => {
		const sorted = sortPropValues([
			["已完成", 2],
			["进行中", 5],
			["待办", 2],
		]);
		expect(sorted.map(([v]) => v)).toEqual(["进行中", "待办", "已完成"]);
	});

	it("混有非数字 → 退回篇数降序（不硬按数值排）", () => {
		const sorted = sortPropValues([
			["10", 1],
			["未评分", 3],
		]);
		expect(sorted.map(([v]) => v)).toEqual(["未评分", "10"]);
	});

	it("空值 / 空列表不炸", () => {
		expect(sortPropValues([])).toEqual([]);
		expect(sortPropValues([["", 1]])).toEqual([["", 1]]);
	});
});
