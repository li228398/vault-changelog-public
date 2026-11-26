// 书架范围裁剪纯逻辑单测：include 白名单 / exclude 黑名单 / 全局忽略 / 优先级。
// 不依赖 Obsidian，纯 Node 跑。

import { inBookshelfScope, applyBookshelfScope, GLOBAL_IGNORE_FOLDERS } from "../core/bookshelf-scope";

const f = (path: string) => ({ path });

describe("inBookshelfScope", () => {
	it("全局忽略文件夹永远排除（即便被 include）", () => {
		const scope = { includeFolders: ["笔记"], excludeFolders: [] };
		expect(inBookshelfScope(".obsidian/theme.md", scope)).toBe(false);
		expect(inBookshelfScope(".trash/old.md", scope)).toBe(false);
		expect(inBookshelfScope(".repo-dashboard/x.md", scope)).toBe(false);
	});

	it("空范围 = 整库全部计入", () => {
		const scope = { includeFolders: [], excludeFolders: [] };
		expect(inBookshelfScope("任意/笔记.md", scope)).toBe(true);
		expect(inBookshelfScope("日记/2026-09-19.md", scope)).toBe(true);
	});

	it("仅排除：命中 exclude 即排除，其余保留", () => {
		const scope = { includeFolders: [], excludeFolders: ["临时", "日记"] };
		expect(inBookshelfScope("临时/草稿.md", scope)).toBe(false);
		expect(inBookshelfScope("日记/2026-09-19.md", scope)).toBe(false);
		expect(inBookshelfScope("笔记/正文.md", scope)).toBe(true);
	});

	it("仅包含：白名单外一律排除", () => {
		const scope = { includeFolders: ["知识库"], excludeFolders: [] };
		expect(inBookshelfScope("知识库/概念.md", scope)).toBe(true);
		expect(inBookshelfScope("知识库/子/深层/笔记.md", scope)).toBe(true);
		expect(inBookshelfScope("其它/杂项.md", scope)).toBe(false);
	});

	it("包含 + 排除子目录：include 优先级更高，命中白名单的仍保留", () => {
		const scope = {
			includeFolders: ["知识库"],
			excludeFolders: ["知识库/临时"],
		};
		expect(inBookshelfScope("知识库/临时/草稿.md", scope)).toBe(true); // include 赢
		expect(inBookshelfScope("知识库/正文.md", scope)).toBe(true);
		expect(inBookshelfScope("其它/杂项.md", scope)).toBe(false);
	});

	it("包含与排除同一文件夹：include 优先级更高，仍保留", () => {
		const scope = { includeFolders: ["A"], excludeFolders: ["A"] };
		expect(inBookshelfScope("A/x.md", scope)).toBe(true);
	});

	it("文件夹名做路径归一化（去掉 ./ 前缀与尾部 /）", () => {
		const scope = { includeFolders: ["./知识库/"], excludeFolders: ["临时/"] };
		expect(inBookshelfScope("知识库/x.md", scope)).toBe(true);
		expect(inBookshelfScope("临时/x.md", scope)).toBe(false);
	});
});

describe("applyBookshelfScope", () => {
	it("按范围过滤文件集（泛型仅要求含 path 字段）", () => {
		const scope = { includeFolders: [], excludeFolders: ["临时", "日记"] };
		const files = [
			f("笔记/正文.md"),
			f("临时/草稿.md"),
			f("日记/2026-09-19.md"),
		];
		// 传空 globalIgnore，仅验证 exclude 过滤本身（全局忽略在另一用例单独测）
		const out = applyBookshelfScope(files, scope, []);
		expect(out.map((x) => x.path)).toEqual(["笔记/正文.md"]);
	});

	it("传递空 globalIgnore 可关闭全局忽略（测试用）", () => {
		const scope = { includeFolders: [], excludeFolders: [] };
		expect(applyBookshelfScope([f(".obsidian/x.md")], scope, [])).toHaveLength(1);
		// 默认仍走全局忽略
		expect(applyBookshelfScope([f(".obsidian/x.md")], scope)).toHaveLength(0);
		expect(GLOBAL_IGNORE_FOLDERS).toEqual([".obsidian", ".trash", ".repo-dashboard"]);
	});
});
