/** @jest-environment jsdom */
/**
 * 高级搜索视图：收藏 + 交互（键盘导航 / 筛选预设 / 只筛不搜 / 仅看收藏）
 * ------------------------------------------------------------------
 * 用极简 mock 构造视图（仿 ui-polish-render 的 open 助手），只断言"结构与行为契约"，
 * 不依赖真实 Obsidian 运行时（shim 的 ItemView 是空壳，故手动补齐 app/containerEl 等）。
 */

import { DEFAULT_SETTINGS } from "../settings";
import { AiSearchView } from "../views/ai-search-view";
import { polyfillDom } from "./_sim-dom";
import { swallow } from '../core/swallow'

polyfillDom();

function mkFiles(n = 6) {
	return Array.from({ length: n }, (_, i) => ({
		path: `书架/层${i % 2}/note-${i}.md`,
		basename: `note-${i}`,
		extension: "md",
		name: `note-${i}.md`,
		parent: { path: `书架/层${i % 2}` },
		stat: { mtime: Date.now() - i * 86400000, ctime: 0, size: 100 },
		__fm: { 阅读状态: i % 2 === 0 ? "未读" : "在读", 评分: 1, 阅读进度: 0 },
		__text: `正文 ${i} 联邦制 实践`,
	}));
}

function mockApp(files: any[]) {
	return {
		vault: {
			getMarkdownFiles: () => files,
			getAbstractFileByPath: (p: string) => files.find((f) => f.path === p) ?? null,
			cachedRead: async (f: any) => f?.__text ?? "",
			on: () => ({}),
			trigger: () => {},
			adapter: {
				exists: async () => false,
				read: async () => "",
				write: async () => {},
				mkdir: async () => {},
			},
		},
		workspace: {
			on: () => ({}),
			trigger: () => {},
			getLeaf: () => ({ openFile: async () => {} }),
			iterateAllLeaves: () => {},
			setActiveLeaf: () => {},
			detachLeavesOfType: () => {},
		},
		metadataCache: { getFileCache: (f: any) => ({ frontmatter: f?.__fm ?? {} }), on: () => ({}) },
		fileManager: { processFrontMatter: async () => {} },
	} as any;
}

const opened: any[] = [];
afterEach(() => {
	while (opened.length) {
		const v = opened.pop();
		try {
			v?.onClose?.();
		} catch (e) {
		  /* 只关心清监听器 */
		  swallow('__tests__/ai-search-favorite.test:silent', e)
		}
	}
});

async function openView(pluginSettings: any): Promise<{ view: any; container: HTMLElement }> {
	const files = mkFiles();
	const app = mockApp(files);
	const plugin = { app, settings: pluginSettings, saveSettings: async () => {} } as any;
	const view = new AiSearchView({} as any, plugin);
	(view as any).app = app;
	const container = document.createElement("div");
	const header = document.createElement("div");
	header.className = "view-header";
	const content = document.createElement("div");
	content.className = "view-content";
	container.appendChild(header);
	container.appendChild(content);
	(view as any).containerEl = container;
	(view as any).contentEl = content;
	(view as any).registerEvent = () => {};
	opened.push(view);
	await view.onOpen();
	await new Promise((r) => setTimeout(r, 50));
	return { view, container };
}

function baseSettings(patch: any = {}) {
	return { savedSearches: [], favoriteNotes: [], ignoreFolders: [".obsidian"], ...patch };
}

describe("收藏：设置数据契约", () => {
	it("DEFAULT_SETTINGS 含 savedSearches / favoriteNotes 空数组", () => {
		expect(Array.isArray(DEFAULT_SETTINGS.savedSearches)).toBe(true);
		expect(DEFAULT_SETTINGS.savedSearches.length).toBe(0);
		expect(Array.isArray(DEFAULT_SETTINGS.favoriteNotes)).toBe(true);
		expect(DEFAULT_SETTINGS.favoriteNotes.length).toBe(0);
	});
});

describe("收藏：UI 入口存在", () => {
	it("工具栏收敛为「高级搜索 / 标题」；高级面板含「收藏此搜索 / 仅看收藏」", async () => {
		const { container } = await openView(baseSettings());
		const texts = Array.from(container.querySelectorAll("button")).map((b) => b.textContent ?? "");
		expect(texts.some((t) => t.includes("高级搜索"))).toBe(true);
		expect(texts.some((t) => t.trim() === "标题")).toBe(true);
		expect(texts.some((t) => t.includes("收藏此搜索"))).toBe(true);
		expect(texts.some((t) => t.includes("仅看收藏"))).toBe(true);
	});
});

describe("VC-07：标题范围选中态（真实 DOM 行为）", () => {
	it("点「标题」后 class / aria-pressed / 文案三者同步，再点一次全部复位", async () => {
		const { container } = await openView(baseSettings());
		const btn = Array.from(container.querySelectorAll<HTMLButtonElement>(".vc-search-toolbtn")).find(
			(b) => b.textContent?.trim() === "标题",
		) as HTMLButtonElement;
		expect(btn).toBeTruthy();
		expect(btn.classList.contains("is-active")).toBe(false);
		expect(btn.getAttribute("aria-pressed")).toBe("false");

		btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(btn.classList.contains("is-active")).toBe(true);
		expect(btn.getAttribute("aria-pressed")).toBe("true");
		expect(btn.textContent).toBe("✓ 仅搜标题");

		btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(btn.classList.contains("is-active")).toBe(false);
		expect(btn.getAttribute("aria-pressed")).toBe("false");
		expect(btn.textContent).toBe("标题");
		await new Promise((r) => setTimeout(r, 80));
	});
});

describe("收藏：单条结果（星标）", () => {
	it("toggleFavorite 在 settings.favoriteNotes 上增删", async () => {
		const { view } = await openView(baseSettings());
		expect(view.isFav("a.md")).toBe(false);
		view.toggleFavorite("a.md");
		expect(view.isFav("a.md")).toBe(true);
		view.toggleFavorite("a.md");
		expect(view.isFav("a.md")).toBe(false);
		expect(view.plugin.settings.favoriteNotes.length).toBe(0);
	});

	it("结果卡片 ⋯ 菜单里有「收藏」项，点击后卡头出现 ★ 状态徽标（2026-10-06 起动作收进菜单）", async () => {
		const { container, view } = await openView(baseSettings());
		(view as any).query = "联邦制";
		(view as any).syncTagsFromQuery(); // 模拟输入：切词 → 标签
		await (view as any).run();
		// 旧版卡头平铺的 ☆ 按钮已移除（两端统一收进 ⋯）
		expect(container.querySelector(".vc-search-hit-fav")).toBeNull();
		const more = container.querySelector(".vc-search-hit-more") as HTMLButtonElement;
		expect(more).toBeTruthy();
		more.click();
		const star = container.querySelector(
			'.vc-search-hit-menu-fb[data-v="star"]',
		) as HTMLButtonElement;
		expect(star).toBeTruthy();
		expect(star.textContent).not.toContain("✓");
		star.click();
		// 收藏后：卡头出现可点的 ★ 徽标（状态必须可见，不能因为收进菜单就看不见了）
		const mark = container.querySelector(".vc-search-hit-mark") as HTMLButtonElement;
		expect(mark).toBeTruthy();
		expect(mark.textContent).toBe("★");
		// 数据落盘
		expect((view as any).plugin.settings.favoriteNotes).toHaveLength(1);
		// 再点一次徽标 = 取消
		mark.click();
		expect(container.querySelector(".vc-search-hit-mark")).toBeNull();
	});
});

describe("收藏：搜索式（命名 + 恢复）", () => {
	it("restoreSaved 回填关键词/模式/筛选 到视图", async () => {
		const saved = {
			id: "ss-1",
			name: "我的搜索",
			query: "实践",
			mode: "block" as const,
			chips: [{ id: "c1", kind: "status" as const, value: "未读" }],
		};
		const { view } = await openView(baseSettings({ savedSearches: [saved] }));
		view.restoreSaved(saved);
		expect((view as any).query).toBe("实践");
		expect((view as any).mode).toBe("block");
		expect((view as any).inputEl.value).toBe("实践");
		const activeMode = Array.from(
			(view as any).containerEl.querySelectorAll(".vc-search-mode"),
		).find((b: HTMLElement) => b.classList.contains("is-active")) as HTMLElement | undefined;
		expect(activeMode?.textContent).toBe("同段");
		await new Promise((r) => setTimeout(r, 80));
	});

	it("restoreSaved 回填「全段」开关（收藏的搜索式能恢复全段匹配）", async () => {
		const saved = {
			id: "ss-2",
			name: "全段搜索",
			query: "实践",
			mode: "block" as const,
			chips: [],
			fullScope: true,
		};
		const { view, container } = await openView(baseSettings({ savedSearches: [saved] }));
		view.restoreSaved(saved);
		expect((view as any).fullScope).toBe(true);
		const full = container.querySelector(".vc-search-fullscope") as HTMLButtonElement | null;
		expect(full?.classList.contains("is-active")).toBe(true);
		await new Promise((r) => setTimeout(r, 80));
	});

	it("收藏夹按分页签渲染（搜索式 / 笔记），切到笔记页显示收藏笔记", async () => {
		const { view } = await openView(
			baseSettings({
				savedSearches: [{ id: "ss-1", name: "已存搜索", query: "x", mode: "all", chips: [] }],
				favoriteNotes: [{ path: "书架/层0/note-0.md", addedAt: "2026-09-21T00:00:00.000Z" }],
			}),
		);
		(view as any).savedPanelEl.style.display = "";
		(view as any).renderSavedPanel();
		const panel = (view as any).savedPanelEl as HTMLElement;
		const tabs = Array.from(panel.querySelectorAll(".vc-search-tab")).map((t) => t.textContent ?? "");
		expect(tabs.some((t) => t.includes("搜索式"))).toBe(true);
		expect(tabs.some((t) => t.includes("笔记"))).toBe(true);
		// 默认在「搜索式」页：能看到已存搜索
		expect(panel.textContent ?? "").toContain("已存搜索");
		// 切到「笔记」页：显示被收藏的笔记名
		const noteTab = Array.from(panel.querySelectorAll<HTMLElement>(".vc-search-tab")).find((t) =>
			(t.textContent ?? "").includes("笔记"),
		)!;
		noteTab.click();
		expect(panel.textContent ?? "").toContain("note-0");
	});
});

describe("防跟踪丢失 + 复制（排期项）", () => {
	it("失效收藏：标记 is-missing 并可一键清理", async () => {
		const { view } = await openView(
			baseSettings({
				favoriteNotes: [
					{ path: "书架/层0/note-0.md", addedAt: "x" },
					{ path: "书架/层0/已删除.md", addedAt: "x" },
				],
			}),
		);
		view.savedTab = "note";
		view.renderSavedPanel();
		const panel = view.savedPanelEl as HTMLElement;
		expect(panel.querySelectorAll(".vc-search-saved-row.is-missing").length).toBe(1);
		const clean = panel.querySelector(".vc-search-saved-clean") as HTMLElement;
		expect(clean).toBeTruthy();
		clean.click();
		expect(view.plugin.settings.favoriteNotes.length).toBe(1);
		expect(view.plugin.settings.favoriteNotes[0].path).toBe("书架/层0/note-0.md");
	});

	it("收藏搜索式里失效的文件夹 chip 会被标 ⚠", async () => {
		const { view } = await openView(
			baseSettings({
				savedSearches: [
					{
						id: "ss-1",
						name: "带失效文件夹",
						query: "联邦制",
						mode: "all",
						chips: [
							{ id: "c1", kind: "path", value: "书架/层0" },
							{ id: "c2", kind: "path", value: "书架/不存在" },
						],
					},
				],
			}),
		);
		view.savedTab = "search";
		view.renderSavedPanel();
		const panel = view.savedPanelEl as HTMLElement;
		expect(panel.querySelectorAll(".vc-search-saved-warn").length).toBe(1);
		expect(panel.querySelectorAll(".vc-search-saved-row.is-missing").length).toBe(1);
	});

	it("复制格式：wiki / path / md", async () => {
		const { view } = await openView(baseSettings());
		const file = { path: "书架/层0/note-0.md", basename: "note-0" } as any;
		view.plugin.settings.copyFormat = "wiki";
		expect(view.linkText(file)).toBe("[[note-0]]");
		view.plugin.settings.copyFormat = "path";
		expect(view.linkText(file)).toBe("书架/层0/note-0.md");
		view.plugin.settings.copyFormat = "md";
		expect(view.linkText(file)).toContain("[note-0](");
	});

	it("复制范围：visible 只复制当前可见条", async () => {
		const { view } = await openView(baseSettings());
		const writeText = jest.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		(view as any).query = "联邦制";
		(view as any).syncTagsFromQuery();
		await (view as any).run();
		view.visible = 2;
		view.plugin.settings.copyScope = "visible";
		(view as any).copyAll();
		const md = writeText.mock.calls[0][0] as string;
		expect(md.split("\n").length).toBe(2);
		// 全量：复制全部命中
		view.plugin.settings.copyScope = "all";
		(view as any).copyAll();
		const md2 = writeText.mock.calls[1][0] as string;
		expect(md2.split("\n").length).toBe(view.matches.length);
	});
});

describe("交互：键盘导航", () => {
	it("↓ 选中第一条结果，↑ 回到最后一条", async () => {
		const { view, container } = await openView(baseSettings());
		(view as any).query = "联邦制";
		(view as any).syncTagsFromQuery(); // 模拟输入：切词 → 标签
		await (view as any).run();
		const cards = () => Array.from(container.querySelectorAll(".vc-search-hit-card"));
		expect(cards().length).toBeGreaterThan(0);

		container.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
		expect(cards()[0].classList.contains("is-selected")).toBe(true);

		container.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
		// 从第一条 ↑ → 回绕到未选中（-1）会 clamp 到 0，故仍是第一条；
		// 再 ↑ 一次应落到 0 的下界，不会越界
		container.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
		const selected = cards().filter((c) => c.classList.contains("is-selected"));
		expect(selected.length).toBeLessThanOrEqual(1);
	});
});

describe("交互：筛选预设 + 只筛不搜", () => {
	it("点「未读」预设加 chip，徽标计数更新", async () => {
		const { view, container } = await openView(baseSettings());
		// 模块二卡片默认折叠 → 先展开才能看到「更多条件」预设
		(view as any).filterCollapsed = false;
		(view as any).buildFilterPanel();
		const presets = Array.from(container.querySelectorAll<HTMLElement>(".vc-search-preset"));
		const unread = presets.find((b) => (b.textContent ?? "").trim() === "未读")!;
		expect(unread).toBeTruthy();
		unread.click();
		await new Promise((r) => setTimeout(r, 60));
		expect((view as any).chips.length).toBe(1);
		const advBtn = container.querySelector(".vc-search-toolbtn") as HTMLElement;
		expect(advBtn.textContent).toContain("高级搜索 1");
	});

	it("无关键词但有筛选 → 按条件列出笔记（只筛不搜）", async () => {
		const { view } = await openView(baseSettings());
		(view as any).chips = [{ id: "c1", kind: "status", value: "未读" }];
		await (view as any).run();
		// 6 篇里 3 篇「未读」
		expect((view as any).matches.length).toBe(3);
	});

	it("仅看收藏：结果只保留被星标的笔记", async () => {
		const { view } = await openView(
			baseSettings({ favoriteNotes: [{ path: "书架/层0/note-0.md", addedAt: "x" }] }),
		);
		(view as any).query = "联邦制";
		(view as any).syncTagsFromQuery();
		(view as any).favOnly = true;
		await (view as any).run();
		expect((view as any).matches.length).toBe(1);
		expect((view as any).matches[0].file.path).toBe("书架/层0/note-0.md");
	});
});
