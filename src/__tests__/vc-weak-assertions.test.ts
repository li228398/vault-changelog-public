/**
 * @jest-environment jsdom
 */

/**
 * 机器审查 P1 弱断言补强（2026-11-14 起，逐条把「源码里有字符串」换成真实行为）。
 *
 * 已补：VC-23 时间大纲分段控件严格互斥。
 * 补齐一条删一条 —— 报告 §三 的清单就是本文件的进度表。
 */

import { polyfillDom } from "./_sim-dom";
import { OutlineByDateView } from "../views/outline-by-date-view";
import { dateKey } from "../utils/date";
import { TFile } from "obsidian";
import { isHeadCollapsed, setHeadCollapsed } from "../ui/head-collapse";
import { collectCollapseKeys } from "../views/tag-tree-view";
import { BookshelfView } from "../views/bookshelf-view";
import { ChangelogExplorerView } from "../views/changelog-explorer-view";

polyfillDom();

const TODAY = dateKey(new Date());

const flush = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await Promise.resolve();
	await new Promise((r) => setTimeout(r, 0));
};

function makeOutlineView(events: unknown[]): OutlineByDateView {
	const app = {
		vault: {
			adapter: { exists: async () => false, read: async () => "", write: async () => {} },
			getAbstractFileByPath: (p: string) =>
				Object.assign(new TFile(), {
					path: p,
					extension: "md",
					stat: { ctime: Date.now(), mtime: Date.now() },
				}),
			cachedRead: async () => "## 标题一\n\n正文\n",
		},
		workspace: { getActiveFile: () => null },
		metadataCache: { on: () => ({}) },
	} as any;

	const plugin = {
		app,
		changeSource: null,
		events: {
			load: async () => events,
			add: async () => {},
			remove: async () => {},
			update: async () => {},
		},
		settings: {
			outlineCalCollapsed: false,
			outlineCollapsedFiles: [],
			outlineGroupMode: "file",
		},
		saveSettings: async () => {},
		snapshot: null,
	} as any;

	const view: any = new OutlineByDateView({} as any, plugin);
	view.app = app;
	view.containerEl = document.createElement("div");
	view.contentEl = document.createElement("div");
	view.contentEl.className = "view-content";
	view.registerEvent = () => {};
	return view as OutlineByDateView;
}

describe("VC-23 大纲分段控件严格互斥", () => {
	it("两颗按钮恒有且仅有一颗 aria-pressed=true，切换后另一颗自动复位", async () => {
		const view = makeOutlineView([
			{ id: "e1", date: TODAY, paths: ["a.md"], level: 2, status: "pending", source: "auto" },
		]);
		await view.onOpen();
		await flush();

		const btns = (): HTMLElement[] =>
			Array.from(
				(view as any).contentEl.querySelectorAll(".vc-obd-scope-btn"),
			) as HTMLElement[];

		// 两档固定存在，默认「全库」
		expect(btns().length).toBe(2);
		const pressed = (): string[] =>
			btns().map((b) => b.getAttribute("aria-pressed") ?? "missing");
		expect(pressed()).toEqual(["true", "false"]);

		btns()[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
		await flush();
		const after = pressed();
		// 严格互斥：不允许两颗都 true，也不允许两颗都 false
		expect(after.filter((x) => x === "true").length).toBe(1);
		expect(after.filter((x) => x === "false").length).toBe(1);

		btns()[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
		await flush();
		expect(pressed()).toEqual(["true", "false"]);
	});
});

describe("VC-09 收件箱头收起是真实落盘", () => {
	it("写入后能从设置读回（= 重开仍收起），并触发一次保存", async () => {
		let saves = 0;
		const plugin: any = { settings: {}, saveSettings: async () => void saves++ };

		expect(isHeadCollapsed(plugin, "captureInbox")).toBe(false);
		setHeadCollapsed(plugin, "captureInbox", true);
		expect(plugin.settings.headCollapsed.captureInbox).toBe(true);
		expect(isHeadCollapsed(plugin, "captureInbox")).toBe(true);

		await flush();
		expect(saves).toBe(1);

		// 重建视图读的就是这个入口，不会串到别的视图键
		expect(isHeadCollapsed(plugin, "otherView")).toBe(false);

		setHeadCollapsed(plugin, "captureInbox", false);
		expect(isHeadCollapsed(plugin, "captureInbox")).toBe(false);
	});

	it("宿主没有 settings 时静默降级：不抛错、记不住也不影响交互", () => {
		const bare: any = {};
		expect(() => setHeadCollapsed(bare, "captureInbox", true)).not.toThrow();
		expect(isHeadCollapsed(bare, "captureInbox")).toBe(false);
	});
});

describe("VC-16 折叠全部覆盖所有组（含无标签）", () => {
	function node(full: string, children: any[] = [], files: any[] = []): any {
		return {
			full,
			name: full,
			level: 1,
			children: new Map(children.map((c) => [c.full, c])),
			files,
		};
	}

	it("多层节点全收，空组不收，且必定包含无标签组", () => {
		const f = { path: "a.md", basename: "a", words: 1, net: 0 };
		const roots = [
			node("#a", [node("#a/b", [node("#a/b/c")], [f])]),
			node("#d", [], [f]),
			node("#empty", [], []),
		];
		const keys = collectCollapseKeys(roots);

		expect(keys.has("#a")).toBe(true);
		expect(keys.has("#a/b")).toBe(true);
		expect(keys.has("#d")).toBe(true);
		// 既无子标签也无文件的空组不必收（含最里层的 #a/b/c）
		expect(keys.has("#a/b/c")).toBe(false);
		expect(keys.has("#empty")).toBe(false);
		// 3 个有内容的节点 + 无标签组
		expect(keys.size).toBe(4);
		expect(keys.has("__untagged__")).toBe(true);
	});
});

describe("VC-05 已读事件流卡片：两行分工与跳转可点", () => {
	it("第一行只有文档名、日期落在第二行，跳转按钮真的打开笔记", async () => {
		const opened: unknown[] = [];
		const v: any = Object.create(BookshelfView.prototype);
		v.plugin = { openModal: () => {} };
		v.app = {
			workspace: {
				getLeaf: () => ({ openFile: async (f: unknown) => void opened.push(f) }),
			},
		};
		const item: any = {
			file: { path: "书架/技术/读书笔记.md" },
			words: 1234,
			dates: { start: "2026-11-01", done: "2026-11-10" },
			rating: 4,
		};
		const card = v.buildStreamCard(item, "2026-11-10") as HTMLElement;

		expect(card.classList.contains("vc-bs-scard")).toBe(true);
		const top = card.querySelector(".vc-bs-scard-top") as HTMLElement;
		expect(top.querySelector(".vc-bs-scard-title")?.textContent).toBe("读书笔记");
		// 第一行只放文档名：日期不能被塞进 top
		expect(top.querySelector(".vc-bs-scard-date")).toBeNull();
		expect(top.children.length).toBe(1);

		const foot = card.querySelector(".vc-bs-scard-foot") as HTMLElement;
		expect(foot.querySelector(".vc-bs-scard-date")?.textContent).toBe("11-10");

		const jump = foot.querySelector(".vc-bs-scard-jump") as HTMLButtonElement;
		expect(jump).toBeTruthy();
		jump.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
		await flush();
		expect(opened).toEqual([item.file]);
	});
});

describe("VC-14 变动浏览器按日展开只出当天文件", () => {
	const DAY = "2026-09-10";

	function mkFile(path: string, timestamp: string, unchanged = false): any {
		return {
			path,
			name: path.split("/").pop(),
			file: { path, timestamp, status: "modified" },
			unchanged,
		};
	}
	function mkFolder(path: string, children: any[], files: number): any {
		return {
			path,
			name: path.split("/").pop(),
			children: new Map(children.map((c) => [c.path, c])),
			agg: { files },
		};
	}

	it("展开全部（collapsed 为空）后渲染集合 === 当天变动 paths，别的日期与骨架都不出现", () => {
		const root = mkFolder(
			"",
			[
				mkFile("a.md", "2026-09-10T10:00:00"), // 当天
				mkFile("b.md", "2026-09-12T10:00:00"), // 别的日期
				mkFile("skel.md", "2026-09-10T10:00:00", true), // 全库骨架
				mkFolder(
					"sub",
					[
						mkFile("sub/c.md", "2026-09-10T10:00:00"),
						mkFile("sub/d.md", "2026-09-11T10:00:00"),
					],
					1,
				),
			],
			3,
		);

		const v: any = Object.create(ChangelogExplorerView.prototype);
		v.collapsed = new Set<string>(); // 「展开全部」
		v.sortChildren = (node: any) => Array.from(node.children.values());
		v.buildTreeNodeRow = (child: any) => {
			const row = document.createElement("div");
			row.className = "vc-tree-row";
			row.dataset.path = child.path;
			const name = document.createElement("span");
			name.className = "vc-tree-name";
			name.textContent = child.name;
			row.appendChild(name);
			return row;
		};

		const parent = document.createElement("div");
		v.renderNode(parent, root, 0, DAY, new Map());

		const paths = Array.from(parent.querySelectorAll(".vc-tree-row")).map((e) =>
			(e as HTMLElement).dataset.path,
		);
		expect(paths).toEqual(["a.md", "sub", "sub/c.md"]);
		expect(paths).not.toContain("b.md"); // 别的日期
		expect(paths).not.toContain("skel.md"); // 全库骨架
		expect(paths).not.toContain("sub/d.md"); // 子目录里的别的日期
	});
});
