/**
 * 「该清理的笔记」判定（core/note-cleanup）。
 *
 * 口径是用户 2026-11-01 拍板的：**任意** frontmatter 属性，键名或值里出现
 * 「待废弃 / 废弃 / 待删 / 待删除 / deprecated / obsolete」就算待废弃。
 * 这里锁两类容易写错的反例：`废弃: false`（显式否认）与 `不废弃: true`（否定写法）。
 */

import { isEmptyNote, isDeprecatedFrontmatter } from "../core/note-cleanup";

describe("待废弃：frontmatter 判定", () => {
	it("值是「待废弃 / 废弃 / 待删除」都算（键名随意）", () => {
		expect(isDeprecatedFrontmatter({ 状态: "待废弃" })).toBe(true);
		expect(isDeprecatedFrontmatter({ 状态: "废弃" })).toBe(true);
		expect(isDeprecatedFrontmatter({ 备注: "这篇待删除" })).toBe(true);
	});

	it("键名命中就算（开关式写法）", () => {
		expect(isDeprecatedFrontmatter({ 待废弃: true })).toBe(true);
		expect(isDeprecatedFrontmatter({ 待删除: "是" })).toBe(true);
		// 英文键名 + 布尔
		expect(isDeprecatedFrontmatter({ deprecated: true })).toBe(true);
	});

	it("`废弃: false` 这类显式否认不算（否则「我明确说不要废弃」也会被列出来）", () => {
		expect(isDeprecatedFrontmatter({ 废弃: false })).toBe(false);
		expect(isDeprecatedFrontmatter({ 待废弃: "否" })).toBe(false);
		expect(isDeprecatedFrontmatter({ deprecated: 0 })).toBe(false);
		expect(isDeprecatedFrontmatter({ 废弃: "" })).toBe(false);
	});

	it("否定写法不算：`不废弃: true` / `not deprecated`", () => {
		expect(isDeprecatedFrontmatter({ 不废弃: true })).toBe(false);
		expect(isDeprecatedFrontmatter({ 备注: "not deprecated" })).toBe(false);
	});

	it("数组 / 嵌套对象里的命中同样有效", () => {
		expect(isDeprecatedFrontmatter({ tags: ["草稿", "废弃"] })).toBe(true);
		expect(isDeprecatedFrontmatter({ 清理: { 状态: "待删除" } })).toBe(true);
	});

	it("普通笔记不算（别把「进行中 / 已完成」误判）", () => {
		expect(isDeprecatedFrontmatter({ 状态: "进行中" })).toBe(false);
		expect(isDeprecatedFrontmatter({ 状态: "已完成" })).toBe(false);
		expect(isDeprecatedFrontmatter({ 日期: "2026-11-01" })).toBe(false);
	});

	it("没有 frontmatter / 传 null 不算", () => {
		expect(isDeprecatedFrontmatter(null)).toBe(false);
		expect(isDeprecatedFrontmatter(undefined)).toBe(false);
		expect(isDeprecatedFrontmatter({})).toBe(false);
	});
});

describe("空文件：口径与仪表盘一致（0 字节或无正文）", () => {
	it("0 字节算空（哪怕字数缓存说非 0）", () => {
		expect(isEmptyNote(0, 0)).toBe(true);
		expect(isEmptyNote(0, 12)).toBe(true);
	});

	it("有字节但正文 0 字也算空（只有 frontmatter 的笔记）", () => {
		expect(isEmptyNote(80, 0)).toBe(true);
	});

	it("有正文就不算空", () => {
		expect(isEmptyNote(120, 5)).toBe(false);
	});

	it("size 拿不到（移动端 stat 不全）时只看字数", () => {
		expect(isEmptyNote(undefined, 3)).toBe(false);
		expect(isEmptyNote(undefined, 0)).toBe(true);
	});
});
