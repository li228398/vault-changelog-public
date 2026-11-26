/**
 * @jest-environment jsdom
 */

/**
 * 视图头部卡片化 · 第二批（2026-11-02）：书架 / 标签树 / 属性浏览器。
 *
 * 这批改的是**结构**，而结构正是最容易被下一次改动悄悄回退的东西，所以锁三条：
 *  ① 每个视图顶部恰好一张 `.vc-hcard`，且带视图专属类（`vc-bs-/vc-tag-/vc-pt-headcard`）；
 *  ② 原来的裸工具条（`.vc-toolbar` / `.vc-tag-toolbar` 独自成条、`.vc-pt-cards` 两张统计卡）
 *     不再平铺在根上 —— 统计数字进了卡头摘要，筛选入口进了卡头按钮；
 *  ③ 收起点一下写 `settings.headCollapsed["<视图短名>"]`（统一落盘位）。
 *
 * 暂存区那两处（状态卡 + 概览卡合一）已有 sim-staging-summary-collapse / sim-staging-cards 覆盖。
 */

import { polyfillDom } from "./_sim-dom";
import { BookshelfView } from "../views/bookshelf-view";
import { TagTreeView } from "../views/tag-tree-view";
import { PropertyTreeView } from "../views/property-tree-view";
import type { ChangeSource } from "../models";
import { swallow } from '../core/swallow'

polyfillDom();

function mkFiles(n = 8) {
	const states = ["未读", "在读", "已读"];
	return Array.from({ length: n }, (_, i) => ({
		path: `书架/层${i % 3}/note-${i}.md`,
		basename: `note-${i}`,
		extension: "md",
		name: `note-${i}.md`,
		stat: { mtime: Date.now() - i * 86400000, ctime: 0, size: 100 },
		__fm: {
			阅读状态: states[i % 3],
			评分: (i % 6) + 1,
			阅读进度: i * 7,
			作者: i % 2 === 0 ? "甲" : "乙",
			tags: i % 2 === 0 ? ["读书/技术", "项目/A"] : ["读书/散文", "项目/B"],
		},
		__text: `正文 ${i}`,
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
			adapter: { exists: async () => false, read: async () => "", write: async () => {} },
		},
		workspace: {
			on: () => ({}),
			trigger: () => {},
			getLeaf: () => ({ openFile: async () => {} }),
			getActiveFile: () => files[0] ?? null,
			detachLeavesOfType: () => {},
		},
		metadataCache: { getFileCache: (f: any) => ({ frontmatter: f?.__fm ?? {} }), on: () => ({}) },
		fileManager: { processFrontMatter: async () => {} },
	} as any;
}

function mockPlugin(app: any) {
	const saved = { n: 0 };
	const plugin: any = {
		app,
		store: { subscribe: () => () => {}, refresh: async () => {}, getState: () => ({}) },
		changeSource: {
			getFileChanges: async () => [],
			getMonthEntries: async () => [],
			getFileHistory: async (p: string) => ({ path: p, currentStatus: "modified", versions: [] }),
			getStreak: async () => ({ current: 0, best: 0, activeDays: 0 }),
			getAllEntries: async () => [],
		} as unknown as ChangeSource,
		settings: {
			readingPlans: [],
			activePlanId: "",
			tagTreeRowSeparator: "/",
			tagTreeOtherTags: false,
			storageDir: ".repo-dashboard",
			headCollapsed: {},
		},
		saveSettings: async () => {
			saved.n++;
		},
		activateView: async () => {},
		readingProfileRefresh: () => {},
		focusBookshelfNote: () => {},
		openModal: () => {},
	};
	return { plugin, saved };
}

const opened: any[] = [];
afterEach(() => {
	while (opened.length) {
		const v = opened.pop();
		try {
			v?.onClose?.();
		} catch (e) {
		  /* 忽略：只关心清定时器 */
		  swallow('__tests__/sim-headcard-batch2.test:silent', e)
		}
	}
});

async function open(ViewClass: any, plugin: any): Promise<HTMLElement> {
	const view = new ViewClass({} as any, plugin);
	(view as any).app = plugin.app;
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
	// 标签树 / 属性浏览器都走 setTimeout 防抖渲染
	await new Promise((r) => setTimeout(r, 320));
	return container;
}

describe("头部卡片化第二批：结构契约", () => {
	it("书架：一张 vc-bs-headcard，标题「书架」，旧 .vc-toolbar 裸条不再直接挂在根上", async () => {
		const { plugin } = mockPlugin(mockApp(mkFiles()));
		const container = await open(BookshelfView, plugin);
		const cards = container.querySelectorAll(".vc-hcard.vc-bs-headcard");
		expect(cards.length).toBe(1);
		expect(cards[0].querySelector(".vc-hcard-title")?.textContent).toBe("书架");
		// 统计进了摘要（未读 / 在读 / 已读），不再靠一堆命中数卡片表达
		const sum = cards[0].querySelector(".vc-hcard-sum")?.textContent ?? "";
		expect(sum).toContain("未读");
		expect(sum).toContain("已读");
		// 旧工具条容器已经变成卡体内部的一段
		const oldToolbar = container.querySelector(".vc-card.vc-toolbar");
		expect(oldToolbar).toBeNull();
	});

	it("书架：点收起写 settings.headCollapsed.bookshelf 并保存", async () => {
		const { plugin, saved } = mockPlugin(mockApp(mkFiles()));
		const container = await open(BookshelfView, plugin);
		const toggle = container.querySelector(".vc-bs-headcard .vc-hcard-toggle") as HTMLElement;
		expect(toggle).toBeTruthy();
		toggle.click();
		expect(plugin.settings.headCollapsed.bookshelf).toBe(true);
		expect(saved.n).toBeGreaterThan(0);
		expect(container.querySelector(".vc-bs-headcard")?.classList.contains("is-collapsed")).toBe(true);
	});

	it("标签树：一张 vc-tag-headcard，摘要给标签量级，聚焦切在卡头", async () => {
		const { plugin } = mockPlugin(mockApp(mkFiles()));
		const container = await open(TagTreeView, plugin);
		const card = container.querySelector(".vc-hcard.vc-tag-headcard") as HTMLElement;
		expect(card).toBeTruthy();
		expect(card.querySelector(".vc-hcard-title")?.textContent).toBe("标签树");
		const sum = card.querySelector(".vc-hcard-sum")?.textContent ?? "";
		expect(sum).toContain("标签");
		// 聚焦是直给按钮，且文案改为动作式（2026-11-17）：未聚焦时显示「聚焦当前笔记」，
		// 原来显示状态式「全库」反直觉、用户找不到入口。
		const labels = [...card.querySelectorAll(".vc-hcard-acts .vc-vh-btn")].map((b) => b.textContent ?? "");
		expect(labels).toContain("聚焦当前笔记");
		// 折叠 / 展开 / 排序进 ⋯
		expect(card.querySelector(".vc-hcard-acts .vc-vh-more")).toBeTruthy();
	});

	it("属性浏览器：统计在卡片体第一行（2026-11-25 用户确认移出头部），全部/孤儿两个筛选入口仍在卡头", async () => {
		const { plugin } = mockPlugin(mockApp(mkFiles()));
		const container = await open(PropertyTreeView, plugin);
		const card = container.querySelector(".vc-hcard.vc-pt-headcard") as HTMLElement;
		expect(card).toBeTruthy();
		expect(card.querySelector(".vc-hcard-title")?.textContent).toBe("属性浏览器");
		// 窄栏下卡头摘要会被压到 29px 不可读 → 统计移进卡片体，头部不再有摘要。
		expect(card.querySelector(".vc-hcard-sum")).toBeNull();
		const sum = card.querySelector(".vc-pt-statline")?.textContent ?? "";
		expect(sum).toContain("属性");
		expect(sum).toContain("孤儿");
		const labels = [...card.querySelectorAll(".vc-hcard-acts .vc-vh-btn")].map((b) => b.textContent ?? "");
		expect(labels).toContain("全部");
		expect(labels).toContain("孤儿");
		// 原来两张统计卡（.vc-pt-cards）已经不存在：数字进卡片体第一行、筛选进按钮
		expect(container.querySelector(".vc-pt-cards")).toBeNull();
	});
});
