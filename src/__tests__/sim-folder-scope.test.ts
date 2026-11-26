/** @jest-environment jsdom */
/**
 * 文件夹范围点选 UI（`ui/folder-scope.ts`）
 * ------------------------------------------------------------------
 * 契约：设置页里凡是「选文件夹」的地方都不再手打路径（手打易输错成库里不存在的目录 → 静默失效）。
 *   · 两组：仅这些文件夹（白名单）/ 排除这些文件夹（黑名单）
 *   · 点选 = `FolderInputSuggest` → chip；chip ✕ 移除
 *   · 增删改都回调 onChange（保存 + 刷新）
 */

import { polyfillDom } from "./_sim-dom";
import {
	applyFolderPick,
	removeFolder,
	renderFolderScope,
	type FolderScopeInput,
} from "../ui/folder-scope";

polyfillDom();

const app = {
	vault: { getAllLoadedFiles: () => [] },
} as any;

const scope = (): FolderScopeInput => ({ includeFolders: [], excludeFolders: [] });

describe("文件夹范围 · 纯函数", () => {
	it("点选加入：去重 + 规整 ./ 与结尾 /", () => {
		const s = scope();
		expect(applyFolderPick(s, "includeFolders", "./读书/")).toBe(true);
		expect(s.includeFolders).toEqual(["读书"]);
		expect(applyFolderPick(s, "includeFolders", "读书")).toBe(false); // 重复不加
		expect(applyFolderPick(s, "includeFolders", "  ")).toBe(false); // 空不加
	});

	it("移除：命中才返回 true", () => {
		const s = scope();
		expect(removeFolder(s, "excludeFolders", "日记")).toBe(false);
		s.excludeFolders = ["日记"];
		expect(removeFolder(s, "excludeFolders", "日记")).toBe(true);
		expect(s.excludeFolders).toEqual([]);
	});
});

describe("文件夹范围 · 渲染", () => {
	const mount = (s: FolderScopeInput = scope()) => {
		const box = document.createElement("div");
		let changes = 0;
		renderFolderScope(box, app, s, {
			includeName: "仅统计这些文件夹",
			includeDesc: "白名单说明",
			excludeName: "排除这些文件夹",
			excludeDesc: "黑名单说明",
			onChange: () => {
				changes++;
			},
		});
		return { box, s, getChanges: () => changes };
	};

	it("渲染两组（白名单 / 黑名单）+ 名称与说明", () => {
		const { box } = mount();
		expect(box.querySelectorAll(".vc-scope-item").length).toBe(2);
		const names = Array.from(box.querySelectorAll(".setting-item-name")).map(
			(e) => e.textContent ?? "",
		);
		expect(names.some((t) => t.includes("仅统计这些文件夹"))).toBe(true);
		expect(names.some((t) => t.includes("排除这些文件夹"))).toBe(true);
		// 每组一个输入框（点选，不是手打 textarea）
		expect(box.querySelectorAll(".vc-scope-input").length).toBe(2);
		expect(box.querySelectorAll("textarea").length).toBe(0);
	});

	it("空范围显示各自空态文案（不限 / 不排除）", () => {
		const { box } = mount();
		const empties = Array.from(box.querySelectorAll(".vc-scope-empty")).map(
			(e) => e.textContent ?? "",
		);
		expect(empties).toEqual(["不限（全库）", "不排除"]);
	});

	it("已配置范围渲染为 chip", () => {
		const { box } = mount({ includeFolders: ["读书"], excludeFolders: ["日记", "素材"] });
		const chips = Array.from(box.querySelectorAll(".vc-scope-chip")).map((c) => c.textContent ?? "");
		expect(chips.length).toBe(3);
		expect(chips.some((t) => t.includes("读书"))).toBe(true);
		expect(chips.some((t) => t.includes("日记"))).toBe(true);
	});

	it("点 ✕ 移除该项、回调 onChange 并重绘", () => {
		const { box, s, getChanges } = mount({
			includeFolders: [],
			excludeFolders: ["日记", "素材"],
		});
		(box.querySelector(".vc-scope-chip-x") as HTMLElement).click();
		expect(s.excludeFolders).toEqual(["素材"]);
		expect(getChanges()).toBe(1);
		expect(box.querySelectorAll(".vc-scope-chip").length).toBe(1);
	});
});
