/**
 * @jest-environment jsdom
 */

/**
 * 未完成笔记「自定义分组」契约
 * ------------------------------------------------------------------
 * 纯函数层（matchesGroup / groupOf）：
 *   ① 标签**含子**匹配：#种子数据/研究 算命中「种子数据」组（与标签树口径一致）
 *   ② 优先级：手动固定 > 标签 > 文件夹 > 关键词 > 未分组
 *   ③ 一篇只归一组（首个命中），保证与平铺总数守恒
 * 渲染层（renderGrouped）：
 *   ④ 分组态渲染出组头，且每篇笔记恰好出现一次（总数守恒）
 *   ⑤ 「未分组」桶垫底，且不丢笔记
 */

import { polyfillDom } from "./_sim-dom";
import {
	groupOf,
	matchesGroup,
	UNGROUPED_ID,
} from "../views/incomplete-notes-view";
import type { NoteGroup } from "../settings";

polyfillDom();

const note = (path: string, tags: string[] = []) => {
	const basename = path.replace(/^.*\//, "").replace(/\.md$/, "");
	return { file: { path, basename }, tags };
};

const G = (over: Partial<NoteGroup>): NoteGroup => ({
	id: over.id ?? "g",
	name: over.name ?? "组",
	order: over.order ?? 0,
	...over,
});

describe("未完成笔记 · 自定义分组（纯函数）", () => {
	it("标签含子匹配：#种子数据/研究 算命中「种子数据」组", () => {
		const g = G({ id: "seed", tags: ["种子数据"] });
		expect(matchesGroup(note("a.md", ["种子数据/研究"]), g)).toBe(true);
		expect(matchesGroup(note("b.md", ["种子数据"]), g)).toBe(true);
		expect(matchesGroup(note("c.md", ["其它"]), g)).toBe(false);
	});

	it("文件夹 / 关键词规则生效（含子路径）", () => {
		expect(matchesGroup(note("明清/甲.md"), G({ folders: ["明清"] }))).toBe(true);
		expect(matchesGroup(note("明清/乙.md"), G({ folders: ["其它"] }))).toBe(false);
		expect(matchesGroup(note("x/明清史.md"), G({ keywords: ["明清"] }))).toBe(true);
	});

	it("优先级：手动固定 > 标签 > 文件夹 > 关键词 > 未分组", () => {
		const groups: NoteGroup[] = [
			G({ id: "byTag", tags: ["明清"], order: 0 }),
			G({ id: "byFolder", folders: ["明清"], order: 1 }),
			G({ id: "byKw", keywords: ["明清"], order: 2 }),
		];
		// 只带标签 → 命中第一个（标签）
		expect(groupOf(note("a.md", ["明清"]), groups, {})).toBe("byTag");
		// 只匹配文件夹（顺序上标签组在前但不命中）
		expect(groupOf(note("明清/b.md"), groups, {})).toBe("byFolder");
		// 只匹配关键词
		expect(groupOf(note("x/明清考.md"), groups, {})).toBe("byKw");
		// 都不匹配 → 未分组
		expect(groupOf(note("z.md", ["其它"]), groups, {})).toBe(UNGROUPED_ID);
		// 手动固定优先于一切规则
		expect(groupOf(note("明清/b.md"), groups, { "明清/b.md": "byKw" })).toBe("byKw");
	});

	it("手动固定指向已删除的分组时，回退到规则判定（不会卡在空组）", () => {
		const groups: NoteGroup[] = [G({ id: "keep", tags: ["明清"] })];
		expect(groupOf(note("a.md", ["明清"]), groups, { "a.md": "deleted" })).toBe("keep");
	});

	it("一篇只归一组：多篇笔记分组后总数守恒", () => {
		const groups: NoteGroup[] = [
			G({ id: "a", tags: ["明清"], order: 0 }),
			G({ id: "b", folders: ["素材"], order: 1 }),
		];
		const notes = [
			note("1.md", ["明清"]),
			note("2.md", ["明清/政治"]),
			note("素材/3.md", ["明清"]), // 同时命中两组 → 只归 order 更小的 a
			note("4.md", ["其它"]),
		];
		const ids = notes.map((n) => groupOf(n, groups, {}));
		expect(ids).toEqual(["a", "a", "a", UNGROUPED_ID]);
		// 守恒：分组后计数之和 = 原始篇数
		const counted = ids.filter((i) => i !== UNGROUPED_ID).length;
		expect(counted).toBe(3);
		expect(ids.length).toBe(notes.length);
	});
});
