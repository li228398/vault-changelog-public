/**
 * 值归并（P2，§5）纯函数单测：日期年/月、数字区间、文本 Top N + 其余、计数不跨兄弟重复。
 */
import { buildValueTree, type PropUsage, type PropValue, type PropKind } from "../core/property-index";

function usage(kind: PropKind, displays: string[]): PropUsage {
	const values: PropValue[] = displays.map((d, i) => ({
		canon: d,
		display: d,
		kind,
		files: [`f${i}.md`],
	}));
	return {
		key: "k",
		files: values.map((v) => v.files[0]),
		values,
		emptyFiles: [],
		kinds: new Set([kind]),
		cardinality: values.length,
		isManaged: false,
		isSystem: false,
	};
}

describe("buildValueTree — 日期/日期时间：年 ▸ 年月 两级桶", () => {
	it("按年、再按年月折叠；叶子是可点开的值；计数不跨兄弟重复", () => {
		const u = usage("date", ["2026-09-25", "2026-09-26", "2026-10-01", "2025-12-31"]);
		const tree = buildValueTree(u);
		expect(tree.map((n) => n.display).sort()).toEqual(["2025", "2026"]);

		const y2026 = tree.find((n) => n.display === "2026")!;
		expect(y2026.kind).toBe("bucket");
		expect(y2026.children!.map((n) => n.display).sort()).toEqual(["2026-09", "2026-10"]);

		const m09 = y2026.children!.find((n) => n.display === "2026-09")!;
		expect(m09.kind).toBe("bucket");
		expect(m09.children!.map((n) => n.display).sort()).toEqual(["2026-09-25", "2026-09-26"]);
		expect(m09.children![0].kind).toBe("value");

		// 计数 = 子节点之和 = 实际文件数（不重复）
		const m10 = y2026.children!.find((n) => n.display === "2026-10")!;
		expect(y2026.count).toBe(m09.count + m10.count);
		expect(y2026.count).toBe(3);
	});

	it("单年单值也折成 年 ▸ 月 ▸ 值 三层", () => {
		const u = usage("date", ["2026-01-01"]);
		const tree = buildValueTree(u);
		expect(tree[0].display).toBe("2026");
		expect(tree[0].children![0].children![0].kind).toBe("value");
	});
});

describe("buildValueTree — 数字：区间分桶（≥13 个才分）", () => {
	it("13 个不同值 → 全部走区间桶，计数总和=13", () => {
		const u = usage("number", Array.from({ length: 13 }, (_, i) => String(i)));
		const tree = buildValueTree(u);
		expect(tree.length).toBeGreaterThan(1);
		expect(tree.every((n) => n.kind === "bucket")).toBe(true);
		const sum = tree.reduce((s, n) => s + n.count, 0);
		expect(sum).toBe(13);
	});

	it("≤12 个值 → 平铺叶子", () => {
		const u = usage("number", ["1", "2", "3"]);
		const tree = buildValueTree(u);
		expect(tree.length).toBe(3);
		expect(tree.every((n) => n.kind === "value")).toBe(true);
	});
});

describe("buildValueTree — 文本/链接：超 20 折 Top N + 其余", () => {
	it("25 个值 → 20 个平铺 + 「其余 5 个」桶", () => {
		const vals = Array.from({ length: 25 }, (_, i) => "tag" + i);
		const u = usage("text", vals);
		const tree = buildValueTree(u);
		expect(tree.length).toBe(21);
		const rest = tree.find((n) => n.nodeKey === "rest")!;
		expect(rest.kind).toBe("bucket");
		expect(rest.display).toBe("其余 5 个");
		expect(rest.children!.length).toBe(5);
		expect(rest.children!.every((n) => n.kind === "value")).toBe(true);
	});

	it("≤20 个值 → 平铺叶子", () => {
		const u = usage("text", ["a", "b", "c"]);
		const tree = buildValueTree(u);
		expect(tree.length).toBe(3);
		expect(tree.every((n) => n.kind === "value")).toBe(true);
	});
});

describe("buildValueTree — 空值", () => {
	it("无值返回空数组（空值桶由视图单独处理）", () => {
		const u = usage("text", []);
		expect(buildValueTree(u)).toEqual([]);
	});
});
