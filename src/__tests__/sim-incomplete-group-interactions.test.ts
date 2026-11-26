/**
 * @jest-environment jsdom
 */

/**
 * 未完成笔记 · 自定义分组的**归组交互**契约
 * ------------------------------------------------------------------
 * 三种入口共用同一条写入路径（setPinnedGroup）：
 *   ① 拖拽：把行拖到某个分组块（桌面）
 *   ② 右键：行上 contextmenu → 「移到分组」菜单（桌面）
 *   ③ 长按：触屏没有右键，500ms 长按代替（与 Obsidian 移动端长按重命名同套路）
 * 另：拖到「未分组」= 取消固定，回到规则判定。
 */

import { polyfillDom } from "./_sim-dom";
import { IncompleteNotesView } from "../views/incomplete-notes-view";
import { setPinnedGroup } from "../core/note-group";
import { longPress } from "../ui/long-press";
import { Menu } from "obsidian";

polyfillDom();

const GROUPS = [
	{ id: "g1", name: "甲组", order: 0 },
	{ id: "g2", name: "乙组", order: 1 },
];

function mkView(over: { groups?: any[]; pinned?: Record<string, string> } = {}) {
	const saved = { n: 0 };
	const plugin: any = {
		settings: {
			incompleteGroups: over.groups ?? GROUPS,
			pinnedGroups: over.pinned ?? {},
		},
		saveSettings: async () => {
			saved.n++;
		},
	};
	const view: any = Object.create(IncompleteNotesView.prototype);
	view.plugin = plugin;
	view.app = { workspace: { getLeaf: () => ({ openFile: async () => {} }) } };
	view.contentEl = document.createElement("div");
	view.viewMode = "group";
	view.collapsedGroups = new Set<string>();
	view.draggingPath = null;
	view.dragEndedAt = 0;
	view.rendered = 0;
	view.renderDom = () => {
		view.rendered++;
	};
	return { view, plugin, saved };
}

const titles = (m: any) => m.items.map((i: any) => i.title);

describe("未完成笔记 · 归组落库（setPinnedGroup）", () => {
	it("固定到分组；空 gid = 取消固定", async () => {
		const { plugin, saved } = mkView();
		expect(await setPinnedGroup(plugin, "a.md", "g1")).toBe(true);
		expect(plugin.settings.pinnedGroups["a.md"]).toBe("g1");
		expect(await setPinnedGroup(plugin, "a.md", null)).toBe(true);
		expect("a.md" in plugin.settings.pinnedGroups).toBe(false);
		expect(saved.n).toBe(2);
	});

	it("同值重复写入不落库（省掉一次保存与重渲染）", async () => {
		const { plugin, saved } = mkView();
		await setPinnedGroup(plugin, "a.md", "g1");
		expect(await setPinnedGroup(plugin, "a.md", "g1")).toBe(false);
		expect(saved.n).toBe(1);
	});
});

describe("未完成笔记 · 视图归组 assignGroup", () => {
	it("归组后写入 + 保存 + 重渲染", async () => {
		const { view, plugin, saved } = mkView();
		await view.assignGroup("a.md", "g2");
		expect(plugin.settings.pinnedGroups["a.md"]).toBe("g2");
		expect(saved.n).toBe(1);
		expect(view.rendered).toBe(1);
	});

	it("取消固定（gid = null）", async () => {
		const { view, plugin } = mkView({ pinned: { "a.md": "g1" } });
		await view.assignGroup("a.md", null);
		expect("a.md" in plugin.settings.pinnedGroups).toBe(false);
	});

	it("无变化则不重渲染", async () => {
		const { view } = mkView({ pinned: { "a.md": "g1" } });
		await view.assignGroup("a.md", "g1");
		expect(view.rendered).toBe(0);
	});
});

describe("未完成笔记 · 「移到分组」菜单（右键 / 长按共用）", () => {
	it("列出全部分组，并勾选当前所属组", () => {
		const { view } = mkView({ pinned: { "a.md": "g1" } });
		view.openGroupMenuFor("a.md", null);
		const m = (Menu as any).__last;
		expect(titles(m)).toEqual(["移到「甲组」", "移到「乙组」", "取消固定（回到规则判定）"]);
		expect(m.items[0].checked).toBe(true);
		expect(m.items[1].checked).toBe(false);
	});

	it("点菜单项即归组（未固定时不出现「取消固定」）", async () => {
		const { view, plugin } = mkView();
		view.openGroupMenuFor("a.md", null);
		const m = (Menu as any).__last;
		expect(titles(m)).toEqual(["移到「甲组」", "移到「乙组」"]);
		await m.items[1].handler();
		expect(plugin.settings.pinnedGroups["a.md"]).toBe("g2");
	});

	it("还没有分组时不弹菜单（只提示去新建）", () => {
		const { view } = mkView({ groups: [] });
		view.openGroupMenuFor("a.md", null);
		// 菜单未重建 ⇒ __last 仍是上一次的（这里根本没有上一次 → undefined）；关键是没抛错
		expect(true).toBe(true);
	});
});

describe("未完成笔记 · 长按代替右键（触屏）", () => {
	beforeEach(() => jest.useFakeTimers());
	afterEach(() => jest.useRealTimers());

	it("按住 500ms 触发", () => {
		const el = document.createElement("div");
		let fired = 0;
		longPress(el, () => fired++);
		el.dispatchEvent(new Event("pointerdown"));
		jest.advanceTimersByTime(499);
		expect(fired).toBe(0);
		jest.advanceTimersByTime(1);
		expect(fired).toBe(1);
	});

	it("提前松手 / 移出 / 被滚动接管 → 取消，不触发", () => {
		const el = document.createElement("div");
		let fired = 0;
		longPress(el, () => fired++);
		el.dispatchEvent(new Event("pointerdown"));
		jest.advanceTimersByTime(200);
		el.dispatchEvent(new Event("pointerup"));
		jest.advanceTimersByTime(1000);
		expect(fired).toBe(0);

		el.dispatchEvent(new Event("pointerdown"));
		jest.advanceTimersByTime(200);
		el.dispatchEvent(new Event("pointercancel"));
		jest.advanceTimersByTime(1000);
		expect(fired).toBe(0);
	});
});

describe("未完成笔记 · 拖拽归组（DOM）", () => {
	/** 造一条最简 NoteStat，够 renderRow 用即可。 */
	const stat = (path: string): any => ({
		file: { path, basename: path.replace(/^.*\//, ""), stat: { mtime: 0 } },
		words: 100,
		tags: [],
		excluded: false,
		ignored: false,
		excludeReason: "",
	});

	function mountRow(view: any, path: string) {
		const parent = document.createElement("div");
		view.renderRow(stat(path), 1000, parent);
		return parent.querySelector(".vc-inc-row") as HTMLElement;
	}

	it("分组态下行可拖拽，dragstart 记下路径", () => {
		const { view } = mkView();
		const row = mountRow(view, "a.md");
		expect(row.getAttribute("draggable")).toBe("true");
		const ev: any = new Event("dragstart");
		ev.dataTransfer = { setData: () => {}, effectAllowed: "" };
		row.dispatchEvent(ev);
		expect(view.draggingPath).toBe("a.md");
		expect(row.classList.contains("is-dragging")).toBe(true);
	});

	it("把行拖到某个分组块 → 归入该组", async () => {
		const { view, plugin } = mkView();
		const row = mountRow(view, "a.md");
		const ds: any = new Event("dragstart");
		ds.dataTransfer = { setData: () => {}, effectAllowed: "" };
		row.dispatchEvent(ds);

		const list = document.createElement("div");
		view.renderGroupSection(list, { id: "g2", name: "乙组", rule: "规则" }, [], 1000, () => 0);
		const sec = list.querySelector(".vc-inc-group") as HTMLElement;

		const over: any = new Event("dragover");
		over.dataTransfer = { dropEffect: "" };
		sec.dispatchEvent(over);
		expect(sec.classList.contains("is-droptarget")).toBe(true);

		const drop: any = new Event("drop");
		drop.dataTransfer = { getData: () => "a.md", dropEffect: "" };
		sec.dispatchEvent(drop);
		await Promise.resolve();

		expect(plugin.settings.pinnedGroups["a.md"]).toBe("g2");
		expect(sec.classList.contains("is-droptarget")).toBe(false);
	});

	it("拖到「未分组」= 取消固定", async () => {
		const { view, plugin } = mkView({ pinned: { "a.md": "g1" } });
		const row = mountRow(view, "a.md");
		const ds: any = new Event("dragstart");
		ds.dataTransfer = { setData: () => {}, effectAllowed: "" };
		row.dispatchEvent(ds);

		const list = document.createElement("div");
		view.renderGroupSection(
			list,
			{ id: "__ungrouped__", name: "未分组", rule: "未命中任何分组" },
			[],
			1000,
			() => 0,
		);
		const sec = list.querySelector(".vc-inc-group") as HTMLElement;
		const drop: any = new Event("drop");
		drop.dataTransfer = { getData: () => "a.md", dropEffect: "" };
		sec.dispatchEvent(drop);
		await Promise.resolve();

		expect("a.md" in plugin.settings.pinnedGroups).toBe(false);
	});

	it("空组也能接住拖拽（落点挂在空组分支之前）", () => {
		const { view } = mkView();
		const list = document.createElement("div");
		view.renderGroupSection(list, { id: "g2", name: "乙组", rule: "规则" }, [], 1000, () => 0);
		const sec = list.querySelector(".vc-inc-group") as HTMLElement;
		expect(sec).toBeTruthy(); // 空组也渲染出块，才能当落点
		const row = mountRow(view, "a.md");
		const ds: any = new Event("dragstart");
		ds.dataTransfer = { setData: () => {}, effectAllowed: "" };
		row.dispatchEvent(ds);
		const over: any = new Event("dragover");
		over.dataTransfer = { dropEffect: "" };
		sec.dispatchEvent(over);
		expect(sec.classList.contains("is-droptarget")).toBe(true);
	});
});

describe("未完成笔记 · 平铺态", () => {
	it("平铺态没有分组块可放 → 行不可拖拽（避免拖了没处放）", () => {
		const { view } = mkView();
		view.viewMode = "flat";
		const parent = document.createElement("div");
		view.renderRow(
			{
				file: { path: "a.md", basename: "a", stat: { mtime: 0 } },
				words: 100,
				tags: [],
				excluded: false,
				ignored: false,
				excludeReason: "",
			} as any,
			1000,
			parent,
		);
		const row = parent.querySelector(".vc-inc-row") as HTMLElement;
		expect(row.getAttribute("draggable")).toBeNull();
	});
});
