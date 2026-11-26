/**
 * @jest-environment jsdom
 */

/**
 * 阶段 3：三个 ItemView 的「取数层」冒烟
 * ------------------------------------------------------------------
 * 书架 / 阅读画像 / 标签树 都依赖 app.vault + metadataCache + plugin.store/changeSource，
 * 且各自的 onOpen 内部都带 try/catch 降级（失败时渲染「加载失败」卡片而不是抛错）。
 * 因此断言不能只看「没抛异常」——必须检查降级文案是否出现，否则真实 bug 会被静默吞掉。
 *
 * 覆盖：
 *   ① VIEW_TYPE 常量与 registry / 功能菜单目录一致（视图能被打开）
 *   ② getViewType / getDisplayText / getIcon 契约
 *   ③ onOpen 在有数据下渲染成功（无「加载失败」）
 *   ④ onOpen 在 changeSource=null（后端未就绪）下优雅降级，不出现「加载失败」
 */

import { polyfillDom } from "./_sim-dom";
import { BookshelfView, BOOKSHELF_VIEW_TYPE } from "../views/bookshelf-view";
import { ReadingProfileView, READING_PROFILE_VIEW_TYPE } from "../views/reading-profile-view";
import { TagTreeView, TAG_TREE_VIEW_TYPE } from "../views/tag-tree-view";
import * as fs from "fs";
import * as path from "path";
import { VIEW_CATALOG } from "../views/catalog";
import type { ChangeSource, DayEntry, FileChange } from "../models";

polyfillDom();

// ── 合成 vault ──
function rng(seed: number) {
	let s = seed;
	return () => {
		s = (s * 1103515245 + 12345) % 2147483648;
		return s / 2147483648;
	};
}

/** 造带阅读 frontmatter 的假 TFile（__fm 供 metadataCache 桩返回）。 */
function mkFiles(n = 24) {
	const r = rng(77);
	const states = ["未读", "在读", "已读"];
	const out: any[] = [];
	for (let i = 0; i < n; i++) {
		const st = states[Math.floor(r() * states.length)];
		const fm: Record<string, unknown> = { 阅读状态: st, 评分: 1 + Math.floor(r() * 6) };
		if (st === "在读") {
			fm["开始日期"] = "2026-09-01";
			fm["添加时间"] = "2026-09-01 10:00";
		}
		if (st === "已读") {
			fm["已读日期"] = "2026-09-10";
			fm["开始日期"] = "2026-08-20";
		}
		fm["阅读进度"] = Math.floor(r() * 100);
		if (i % 3 === 0) fm["标签"] = ["读书/技术", "项目/A"];
		out.push({
			path: `书架/层${i % 4}/note-${i}.md`,
			basename: `note-${i}`,
			extension: "md",
			name: `note-${i}.md`,
			stat: { mtime: Date.now() - i * 86400000, ctime: 0, size: 100 },
			__fm: fm,
			__text: `正文 ${i}\n第二行`,
		});
	}
	return out;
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
			detachLeavesOfType: () => {},
		},
		metadataCache: {
			getFileCache: (f: any) => ({ frontmatter: f?.__fm ?? {} }),
			on: () => ({}),
		},
		fileManager: { processFrontMatter: async () => {} },
	} as any;
}

function mockPlugin(app: any, src: ChangeSource | null) {
	return {
		app,
		store: {
			subscribe: () => () => {},
			refresh: async () => {},
			getState: () => ({}),
		},
		changeSource: src,
		settings: {
			readingPlans: [],
			activePlanId: "",
			tagTreeRowSeparator: "/",
			tagTreeOtherTags: false,
			storageDir: ".repo-dashboard",
		},
		activateView: async () => {},
		readingProfileRefresh: () => {},
		focusBookshelfNote: () => {},
		openModal: () => {},
	} as any;
}

/** 造一个 duck-typed ChangeSource（按需返回变更/条目）。 */
function fakeSrc(changes: FileChange[]): ChangeSource {
	const byMonth = new Map<string, FileChange[]>();
	for (const c of changes) {
		const m = c.timestamp.slice(0, 7);
		if (!byMonth.has(m)) byMonth.set(m, []);
		byMonth.get(m)!.push(c);
	}
	return {
		type: "snapshot",
		getFileChanges: async (o: { month: string }) => byMonth.get(o.month) ?? [],
		getMonthEntries: async (m: string): Promise<DayEntry[]> => {
			const cs = byMonth.get(m) ?? [];
			const byDay = new Map<string, DayEntry>();
			for (const c of cs) {
				const d = c.timestamp.slice(0, 10);
				const cur =
					byDay.get(d) ??
					({ date: d, totalChanges: 0, added: 0, modified: 0, deleted: 0, renamed: 0 } as DayEntry);
				cur.totalChanges += 1;
				(byDay as any).set(d, cur);
			}
			return [...byDay.values()];
		},
		getFileHistory: async (p: string) => ({ path: p, currentStatus: "modified", versions: [] }),
		getStreak: async () => ({ current: 1, best: 3, activeDays: 5 }),
		getAllEntries: async () => [],
	} as unknown as ChangeSource;
}

function mkChanges(): FileChange[] {
	const r = rng(31);
	return Array.from({ length: 40 }, (_, i) => ({
		path: `书架/层${i % 4}/note-${i}.md`,
		status: "modified" as const,
		addedLines: Math.floor(r() * 50),
		removedLines: Math.floor(r() * 20),
		netWords: Math.floor(r() * 800) - 200,
		words: Math.floor(r() * 5000),
		timestamp: `2026-09-${String(1 + (i % 15)).padStart(2, "0")}T10:00:00`,
		ref: `r${i}`,
	}));
}

/** 构造视图并补齐 Obsidian 运行时注入的字段（shim 的 ItemView 是空壳）。 */
async function openView(
	ViewClass: any,
	app: any,
	plugin: any,
): Promise<{ view: any; container: HTMLElement }> {
	const view = new ViewClass({} as any, plugin);
	(view as any).app = app;
	// 还原 Obsidian ItemView 的真实结构：containerEl.children[0]=视图头、children[1]=.view-content。
	// 书架 render 直接取 containerEl.children[1]，结构不符会在 .empty() 处抛错（非源码缺陷）。
	const container = document.createElement("div");
	const header = document.createElement("div");
	header.className = "view-header";
	const content = document.createElement("div");
	content.className = "view-content";
	container.appendChild(header);
	container.appendChild(content);
	(view as any).containerEl = container;
	(view as any).contentEl = content;
	// Component.registerEvent 由 Obsidian 提供，shim 没有 → 补空实现
	(view as any).registerEvent = () => {};
	await view.onOpen();
	return { view, container };
}

describe("阶段3 视图契约：类型常量与目录一致", () => {
	it("三个 VIEW_TYPE 常量非空且互不相同", () => {
		const types = [BOOKSHELF_VIEW_TYPE, READING_PROFILE_VIEW_TYPE, TAG_TREE_VIEW_TYPE];
		for (const t of types) expect(typeof t).toBe("string");
		expect(new Set(types).size).toBe(3);
	});

	it("三个视图类型都在 registry 中注册、且能在功能菜单目录中找到（保证可被打开）", () => {
		// 数据驱动：不直接 import registry（会拖入全部视图类，依赖面过大且脆弱），改查源码引用。
		const regSrc = fs.readFileSync(path.join(__dirname, "../views/registry.ts"), "utf8");
		const catalogTypes = new Set(VIEW_CATALOG.map((v) => v.type));
		const pairs: [string, string][] = [
			[BOOKSHELF_VIEW_TYPE, "BOOKSHELF_VIEW_TYPE"],
			[READING_PROFILE_VIEW_TYPE, "READING_PROFILE_VIEW_TYPE"],
			[TAG_TREE_VIEW_TYPE, "TAG_TREE_VIEW_TYPE"],
		];
		for (const [t, ident] of pairs) {
			expect(regSrc).toContain(ident);
			expect(catalogTypes.has(t)).toBe(true);
		}
	});
});

describe("阶段3 视图冒烟：onOpen 渲染（有数据 / 后端未就绪）", () => {
	const files = mkFiles();
	const app = mockApp(files);

	it("书架：有后端数据 → onOpen 不出现「加载失败」", async () => {
		const plugin = mockPlugin(app, fakeSrc(mkChanges()));
		const { view, container } = await openView(BookshelfView, app, plugin);
		expect(view.getViewType()).toBe(BOOKSHELF_VIEW_TYPE);
		expect(view.getDisplayText()).toBe("仓库书架");
		expect(view.getIcon()).toBe("books");
		expect(container.textContent ?? "").not.toContain("加载失败");
		await view.onClose();
	});

	it("书架：changeSource=null（后端未就绪）→ 优雅降级，不得出现「加载失败」", async () => {
		const plugin = mockPlugin(app, null);
		const { view, container } = await openView(BookshelfView, app, plugin);
		expect(container.textContent ?? "").not.toContain("加载失败");
		await view.onClose();
	});

	it("阅读画像：有数据 → onOpen 不出现「加载失败」", async () => {
		const plugin = mockPlugin(app, fakeSrc(mkChanges()));
		const { view, container } = await openView(ReadingProfileView, app, plugin);
		expect(view.getViewType()).toBe(READING_PROFILE_VIEW_TYPE);
		expect(view.getDisplayText()).toBe("阅读画像");
		expect(view.getIcon()).toBe("book-open");
		expect(container.textContent ?? "").not.toContain("加载失败");
		await view.onClose();
	});

	it("阅读画像：changeSource=null → 优雅降级，不得出现「加载失败」", async () => {
		const plugin = mockPlugin(app, null);
		const { view, container } = await openView(ReadingProfileView, app, plugin);
		expect(container.textContent ?? "").not.toContain("加载失败");
		await view.onClose();
	});

	it("标签树：有数据 → onOpen 不抛且渲染出根节点", async () => {
		const plugin = mockPlugin(app, fakeSrc(mkChanges()));
		const { view, container } = await openView(TagTreeView, app, plugin);
		expect(view.getViewType()).toBe(TAG_TREE_VIEW_TYPE);
		expect(view.getDisplayText()).toBe("标签树浏览器");
		expect(view.getIcon()).toBe("list-tree");
		expect(container.querySelector(".vc-tag-tree")).toBeTruthy();
		await view.onClose();
	});

	it("标签树：空 vault（无文件）→ onOpen 不抛", async () => {
		const emptyApp = mockApp([]);
		const plugin = mockPlugin(emptyApp, fakeSrc([]));
		const { view, container } = await openView(TagTreeView, emptyApp, plugin);
		expect(container.querySelector(".vc-tag-tree")).toBeTruthy();
		await view.onClose();
	});
});
