/**
 * 任意属性筛选（kind="prop"）—— 2026-11-22 频道视图的数据层增量。
 *
 * 重点守护方案 §5.3 的三个坑：
 *   ① 数组值被 `str()` 吃掉 → 条件恒 false 且不报错；
 *   ② 键名大小写 / 尾空格 → 比较前后要归一；
 *   ③ 嵌套对象不展开（视为空），不递归。
 * 另外锁死「原有 13 种 kind 行为不变」。
 */

import { TFile, type App } from "obsidian";
import {
	buildDocMeta,
	collectPropKeys,
	describeChip,
	passesFilters,
	type DocMeta,
	type FilterChip,
} from "../core/search-filter";

function meta(patch: Partial<DocMeta> = {}): DocMeta {
	return {
		path: "文章/政治/a.md",
		ctime: Date.parse("2026-01-01T10:00:00"),
		mtime: Date.parse("2026-06-01T10:00:00"),
		tags: ["关键词/政治/联邦"],
		status: "在读",
		rating: 4,
		progress: 60,
		start: "2026-02-01",
		done: undefined,
		plan: "2020-01-01",
		idle: false,
		overdue: true,
		...patch,
	};
}

function propChip(
	propKey: string,
	propOp: FilterChip["propOp"],
	value = "",
	extra: Partial<FilterChip> = {},
): FilterChip {
	return { id: `p-${propKey}-${propOp}-${Math.random()}`, kind: "prop", propKey, propOp, value, ...extra };
}

describe("属性条件：数组与「属于任一」", () => {
	const m = meta({ props: { 类关键词: ["联邦", "州际贸易"] } });

	it("数组值 + 属于任一：命中任一元素即通过（str() 吃数组的坑）", () => {
		expect(passesFilters([propChip("类关键词", "anyOf", "联邦|州际贸易")], m)).toBe(true);
		expect(passesFilters([propChip("类关键词", "anyOf", "联邦")], m)).toBe(true);
		expect(passesFilters([propChip("类关键词", "anyOf", "关税")], m)).toBe(false);
	});

	it("数组值 + 包含：任一元素子串命中即可", () => {
		expect(passesFilters([propChip("类关键词", "contains", "州际")], m)).toBe(true);
		expect(passesFilters([propChip("类关键词", "contains", "联邦")], m)).toBe(true);
		expect(passesFilters([propChip("类关键词", "contains", "宪法")], m)).toBe(false);
	});

	it("数组值 + 等于：任一元素完全相等", () => {
		expect(passesFilters([propChip("类关键词", "eq", "联邦")], m)).toBe(true);
		expect(passesFilters([propChip("类关键词", "eq", "联")], m)).toBe(false);
	});

	it("排除（negate）按整组语义剔除", () => {
		const chips = [
			propChip("类关键词", "anyOf", "联邦"),
			propChip("类关键词", "anyOf", "州际贸易", { negate: true }),
		];
		expect(passesFilters(chips, m)).toBe(false);
	});
});

describe("属性条件：数值 / 日期 / 空值", () => {
	it("数值区间复用 compareNum", () => {
		const m = meta({ props: { 评分: 4 } });
		expect(passesFilters([propChip("评分", "num", ">=4")], m)).toBe(true);
		expect(passesFilters([propChip("评分", "num", "3~5")], m)).toBe(true);
		expect(passesFilters([propChip("评分", "num", "<4")], m)).toBe(false);
	});

	it("字符串形式的数字也认（frontmatter 常见 \"4\"）", () => {
		const m = meta({ props: { 评分: "4" } });
		expect(passesFilters([propChip("评分", "num", ">=4")], m)).toBe(true);
	});

	it("日期区间复用 compareDate", () => {
		const m = meta({ props: { 日期: "2026-03-15" } });
		expect(passesFilters([propChip("日期", "date", "2026-01-01~2026-06-30")], m)).toBe(true);
		expect(passesFilters([propChip("日期", "date", ">=2026-04-01")], m)).toBe(false);
	});

	it("为空：属性缺失 / 空串 / 空数组 / 对象都算空", () => {
		for (const raw of [undefined, "", "   ", [], {}, null]) {
			const m = meta({ props: raw === undefined ? {} : { 备注: raw } });
			expect(passesFilters([propChip("备注", "empty")], m)).toBe(true);
			expect(passesFilters([propChip("备注", "notEmpty")], m)).toBe(false);
		}
	});

	it("非空：有值即通过", () => {
		const m = meta({ props: { 备注: "有的" } });
		expect(passesFilters([propChip("备注", "notEmpty")], m)).toBe(true);
		expect(passesFilters([propChip("备注", "empty")], m)).toBe(false);
	});
});

describe("属性条件：键名与脏数据", () => {
	it("键名大小写不敏感、容忍尾空格", () => {
		const m = meta({ props: { "Class Keyword ": ["Federal"] } });
		expect(passesFilters([propChip("class keyword", "anyOf", "federal")], m)).toBe(true);
	});

	it("没取到 props（视图忘了传 propNames）时不命中，也不抛错", () => {
		expect(passesFilters([propChip("类关键词", "anyOf", "联邦")], meta())).toBe(false);
	});

	it("未填属性名 = 永不命中（而不是误命中全部）", () => {
		expect(passesFilters([propChip("", "contains", "x")], meta({ props: { x: "x" } }))).toBe(false);
	});

	it("嵌套对象视为空，不递归成 [object Object]", () => {
		const m = meta({ props: { aliases: { a: "b" } } });
		expect(passesFilters([propChip("aliases", "contains", "object")], m)).toBe(false);
		expect(passesFilters([propChip("aliases", "empty")], m)).toBe(true);
	});
});

describe("原有 13 种条件行为不变", () => {
	it("标签 + 评分 + 状态混合仍是 AND", () => {
		const chips: FilterChip[] = [
			{ id: "1", kind: "tag", value: "关键词" },
			{ id: "2", kind: "rating", value: ">=4" },
			{ id: "3", kind: "status", value: "在读" },
		];
		expect(passesFilters(chips, meta())).toBe(true);
		expect(passesFilters(chips, meta({ rating: 2 }))).toBe(false);
	});
});

describe("辅助函数", () => {
	it("collectPropKeys 去重、去空", () => {
		const chips: FilterChip[] = [
			propChip("类关键词", "contains", "x"),
			propChip(" 类关键词 ", "anyOf", "y"),
			propChip("评分", "num", ">=4"),
			propChip("", "contains", "z"),
			{ id: "t", kind: "tag", value: "读书" },
		];
		const keys = collectPropKeys(chips);
		expect(keys).toHaveLength(2);
		expect(new Set(keys)).toEqual(new Set(["评分", "类关键词"]));
	});

	it("describeChip 说清「哪个属性 + 怎么判断」", () => {
		expect(describeChip(propChip("类关键词", "anyOf", "联邦|州际贸易"))).toBe(
			"类关键词 属于任一 联邦|州际贸易",
		);
		expect(describeChip(propChip("备注", "empty"))).toBe("备注 为空");
		expect(describeChip(propChip("备注", "contains", "x", { negate: true }))).toBe(
			"⊘ 备注 包含 x",
		);
	});

	it("buildDocMeta 只装请求过的属性，不整份拷 frontmatter", () => {
		const app = {
			metadataCache: {
				getFileCache: () => ({
					frontmatter: { 类关键词: ["联邦"], 评分: 4, 无关字段: "别拷进来" },
					tags: [{ tag: "#关键词/政治" }],
				}),
			},
		} as unknown as App;
		const file = {
			path: "a.md",
			stat: { ctime: 1, mtime: 2 },
		} as unknown as TFile;
		const m = buildDocMeta(app, file, Date.parse("2026-06-01T00:00:00"), ["类关键词"]);
		expect(m.props).toEqual({ 类关键词: ["联邦"] });
		expect(m.props && "评分" in m.props).toBe(false);
		expect(m.tags).toEqual(["关键词/政治"]);
	});

	it("不传 propNames 时不产生 props 字段（省内存）", () => {
		const app = {
			metadataCache: { getFileCache: () => ({ frontmatter: { 类关键词: "联邦" }, tags: [] }) },
		} as unknown as App;
		const file = { path: "a.md", stat: { ctime: 1, mtime: 2 } } as unknown as TFile;
		expect(buildDocMeta(app, file).props).toBeUndefined();
	});
});
