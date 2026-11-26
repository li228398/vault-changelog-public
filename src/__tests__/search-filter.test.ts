/**
 * 搜索筛选（纯函数）
 * 重点守护三条语义：
 *   ① 多条 chip 默认 AND；
 *   ② 标记「或」的 chip 进任一满足组；
 *   ③ **排除永远按 AND 语义最后剔除，不得参与 OR**（否则 `A 或 非B` 会反直觉）。
 */

import {
	compareDate,
	compareNum,
	describeChip,
	passesFilters,
	type DocMeta,
	type FilterChip,
} from "../core/search-filter";

function meta(patch: Partial<DocMeta> = {}): DocMeta {
	return {
		path: "读书/技术/a.md",
		ctime: Date.parse("2026-01-01T10:00:00"),
		mtime: Date.parse("2026-06-01T10:00:00"),
		tags: ["读书/技术", "项目/A"],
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

function chip(kind: FilterChip["kind"], value: string, opts: Partial<FilterChip> = {}): FilterChip {
	return { id: `${kind}-${value}-${Math.random()}`, kind, value, ...opts };
}

describe("筛选：基本语义", () => {
	it("无条件时全部通过", () => {
		expect(passesFilters([], meta())).toBe(true);
	});

	it("多条默认 AND：都命中才通过", () => {
		const chips = [chip("status", "在读"), chip("rating", ">=4")];
		expect(passesFilters(chips, meta())).toBe(true);
		expect(passesFilters(chips, meta({ rating: 2 }))).toBe(false);
	});

	it("标签支持子标签：#读书 命中 #读书/技术", () => {
		expect(passesFilters([chip("tag", "读书")], meta())).toBe(true);
		expect(passesFilters([chip("tag", "不存在")], meta())).toBe(false);
	});

	it("路径按前缀匹配", () => {
		expect(passesFilters([chip("path", "读书")], meta())).toBe(true);
		expect(passesFilters([chip("path", "工作")], meta())).toBe(false);
	});
});

describe("筛选：或(OR) 与 排除(NOT)", () => {
	it("标记「或」的 chip 只需任一命中", () => {
		const chips = [chip("status", "已读", { or: true }), chip("status", "在读", { or: true })];
		expect(passesFilters(chips, meta({ status: "在读" }))).toBe(true);
		expect(passesFilters(chips, meta({ status: "已读" }))).toBe(true);
		expect(passesFilters(chips, meta({ status: "未读" }))).toBe(false);
	});

	it("★ 排除永远按 AND 剔除，不参与 OR 计算", () => {
		// OR 组里「已读」命中，但被排除的「超期」也命中 → 仍应被剔除
		const chips = [
			chip("status", "在读", { or: true }),
			chip("status", "已读", { or: true }),
			chip("overdue", "是", { negate: true }),
		];
		expect(passesFilters(chips, meta({ status: "在读", overdue: true }))).toBe(false);
		// 排除项不命中时，OR 成立即可通过
		expect(passesFilters(chips, meta({ status: "在读", overdue: false }))).toBe(true);
	});

	it("AND 组 + 排除组合", () => {
		const chips = [chip("status", "在读"), chip("tag", "不存在", { negate: true })];
		expect(passesFilters(chips, meta())).toBe(true);
	});
});

describe("筛选：比较表达式", () => {
	it("数值：>=、<=、区间", () => {
		expect(compareNum(4, ">=4")).toBe(true);
		expect(compareNum(3, ">=4")).toBe(false);
		expect(compareNum(3, "<=3")).toBe(true);
		expect(compareNum(2, "1~6")).toBe(true);
		expect(compareNum(9, "1~6")).toBe(false);
	});

	it("日期：>=、区间，且缺日期不命中", () => {
		expect(compareDate("2026-06-01", ">=2026-01-01")).toBe(true);
		expect(compareDate("2025-06-01", ">=2026-01-01")).toBe(false);
		expect(compareDate("2026-03-01", "2026-01-01~2026-06-30")).toBe(true);
		expect(compareDate(undefined, ">=2026-01-01")).toBe(false);
	});
});

describe("筛选：chip 文案", () => {
	it("排除带 ⊘，或带「或」", () => {
		expect(describeChip(chip("tag", "读书"))).toBe("标签：读书");
		expect(describeChip(chip("tag", "读书", { negate: true }))).toContain("⊘");
		expect(describeChip(chip("tag", "读书", { or: true }))).toContain("或");
	});

	it("布尔型条件不显示取值", () => {
		expect(describeChip(chip("overdue", "是"))).toBe("超期未读完");
	});
});
