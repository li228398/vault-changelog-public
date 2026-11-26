/**
 * 属性索引构建 + 登记表合并（P1 数据层）。
 *
 * 关键口径（设计 §17.2）：
 *  - 同值合并（`7` 与 `"7"`、日期三写法 → 同一个值）；
 *  - 空值单独进 emptyFiles（不混进值序）；
 *  - 孤儿属性 = 登记表里有、但 0 篇在用；总属性数 = 实际使用 ∪ 登记表。
 */
import {
	buildPropertyIndex,
	mergeRegistry,
	type NoteFm,
} from "../core/property-index";

function note(path: string, fm: Record<string, unknown>): NoteFm {
	return { path, frontmatter: fm };
}

describe("buildPropertyIndex", () => {
	it("同值合并：7 与 \"7\" 算一个值；文件数按篇计", () => {
		const idx = buildPropertyIndex([
			note("a.md", { 评分: 7 }),
			note("b.md", { 评分: "7" }),
			note("c.md", { 评分: 5 }),
		]);
		const u = idx.get("评分")!;
		expect(u.files.length).toBe(3);
		expect(u.cardinality).toBe(2);
		// 数值序：5 在 7 之前（不是字典序 7 < 5）
		expect(u.values.map((v) => v.display)).toEqual(["5", "7"]);
		expect(u.values.find((v) => v.display === "7")!.files).toEqual(["a.md", "b.md"]);
	});

	it("空值单独进 emptyFiles，不进值序", () => {
		const idx = buildPropertyIndex([
			note("a.md", { 备注: "" }),
			note("b.md", { 备注: "有内容" }),
		]);
		const u = idx.get("备注")!;
		expect(u.emptyFiles).toEqual(["a.md"]);
		expect(u.cardinality).toBe(1);
		expect(u.values[0].display).toBe("有内容");
	});

	it("列表属性：元素才是值（tags: [a,b] → 值 a、b）", () => {
		const idx = buildPropertyIndex([note("a.md", { tags: ["a", "b"] }), note("b.md", { tags: ["a"] })]);
		const u = idx.get("tags")!;
		expect(u.cardinality).toBe(2);
		expect(u.values.find((v) => v.display === "a")!.files).toEqual(["a.md", "b.md"]);
		expect(u.isSystem).toBe(true);
	});

	it("position 是内部字段，不算属性", () => {
		const idx = buildPropertyIndex([note("a.md", { position: {}, 标题: "x" })]);
		expect(idx.has("position")).toBe(false);
		expect(idx.has("标题")).toBe(true);
	});

	it("受管字段打标（由调用方传入名单）", () => {
		const idx = buildPropertyIndex([note("a.md", { 阅读状态: "在读", 评分: 5 })], {
			managedFields: ["阅读状态", "开始日期"],
		});
		expect(idx.get("阅读状态")!.isManaged).toBe(true);
		expect(idx.get("评分")!.isManaged).toBe(false);
	});
});

describe("mergeRegistry（孤儿属性）", () => {
	it("登记表里有、0 篇在用 = 孤儿；总属性数 = 并集", () => {
		const idx = buildPropertyIndex([note("a.md", { 评分: 5, tags: ["x"] })]);
		const u = mergeRegistry(idx, ["评分", "已弃用字段", "aliases"]);
		// 两边同用默认 sort（UTF-16 码元序），与 locale 无关，避免环境差异
		expect(u.orphans.slice().sort()).toEqual(["aliases", "已弃用字段"].slice().sort());
		expect(u.allKeys.slice().sort()).toEqual(["aliases", "tags", "已弃用字段", "评分"].slice().sort());
	});

	it("登记表为空时孤儿为空，不误报", () => {
		const idx = buildPropertyIndex([note("a.md", { 评分: 5 })]);
		const u = mergeRegistry(idx, []);
		expect(u.orphans).toEqual([]);
		expect(u.allKeys).toEqual(["评分"]);
	});
});
