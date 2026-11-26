/** @jest-environment jsdom */
/**
 * 四个「零测试引用」视图的冒烟（机器审查第 3 轮补，2026-10-25）
 * ------------------------------------------------------------------
 * 视图覆盖守卫（`view-coverage.test.ts`）报出 4 个从没被任何测试碰过的视图：
 *   变动面板 / 知识地图 / 属性浏览器 / 同步块管理。
 * 这些是侧栏/独立视图，冷门但**用户点开就会渲染** —— 一个未定义变量就得等点开才炸。
 *
 * 本文件做的是**最小可用冒烟**（不是把功能测全）：
 *   · 视图类型常量存在且与清单口径一致；
 *   · 类可实例化、带 Obsidian ItemView 生命周期方法；
 *   · 用 jsdom 容器真跑一次 `onOpen()`（渲染路径），断言不抛且不产出 undefined 文本。
 */
import { PANEL_VIEW_TYPE, ChangelogPanelView } from "../views/changelog-panel-view";
import { KNOWLEDGE_MAP_VIEW_TYPE, KnowledgeMapView } from "../views/knowledge-map-view";
import { PROPERTY_TREE_VIEW_TYPE, PropertyTreeView } from "../views/property-tree-view";
import { SYNC_REFS_VIEW_TYPE, SyncRefsView } from "../views/sync-refs-view";
import { polyfillDom } from "./_sim-dom";

polyfillDom();

function mkApp() {
	return {
		vault: {
			getMarkdownFiles: () => [],
			getFiles: () => [],
			cachedRead: async () => "",
			on: () => ({}),
			offref: () => {},
			getAbstractFileByPath: () => null,
			adapter: { exists: async () => false, read: async () => "", write: async () => {}, list: async () => ({ files: [], folders: [] }), mkdir: async () => {}, remove: async () => {}, stat: async () => null },
			getName: () => "vault",
		},
		workspace: {
			getActiveFile: () => null,
			getActiveViewOfType: () => null,
			getLeavesOfType: () => [],
			on: () => ({}),
			offref: () => {},
			getLeaf: () => ({ open: async () => {} }),
			requestSaveLayout: async () => {},
		},
		metadataCache: { getFileCache: () => null, getTags: () => ({}), on: () => ({}), offref: () => {} },
		fileManager: { generateMarkdownLink: async () => "" },
		keymap: {},
	} as any;
}

function mkPlugin() {
	return {
		app: mkApp(),
		settings: {},
		manifest: { id: "vault-changelog", version: "2026.10.25" },
		// 视图普遍订阅 store：真机一定存在，桩缺失会误报判空缺陷
		store: {
			subscribe: () => () => {},
			getState: () => ({}) as any,
			refresh: () => {},
			getFileChanges: async () => [],
		},
		registerEvent: () => {},
		addCommand: () => ({}),
		saveData: async () => {},
		loadData: async () => ({}),
	} as any;
}

/** 用原型构造实例（不经过 Obsidian 的插件加载流程），再挂上最小容器 */
function instanceOf(ViewCls: any) {
	const view: any = Object.create(ViewCls.prototype);
	view.app = mkApp();
	view.plugin = mkPlugin();
	// Obsidian 的 ItemView：containerEl.children[1] 才是正文容器（视图里普遍写 containerEl.children[1]）
	const containerEl = document.createElement("div");
	const header = document.createElement("div");
	header.className = "view-header";
	const contentEl = document.createElement("div");
	containerEl.appendChild(header);
	containerEl.appendChild(contentEl);
	view.containerEl = containerEl;
	view.contentEl = contentEl;
	// Component / ItemView 基类的常用成员（原型构造拿不到，需补桩）
	view.registerEvent = () => {};
	view.registerDomEvent = () => {};
	view.registerInterval = () => 0;
	view.register = () => {};
	view.addChild = () => {};
	view.addAction = () => ({});
	view.requestSaveLayout = () => {};
	view.leaf = { setPinned: () => {}, openFile: async () => {}, getViewState: () => ({}) };
	return view;
}

describe("零测试引用视图 · 冒烟", () => {
	const cases: Array<[string, string, any, string]> = [
		["变动面板", PANEL_VIEW_TYPE, ChangelogPanelView, "vault-changelog-panel"],
		["知识地图", KNOWLEDGE_MAP_VIEW_TYPE, KnowledgeMapView, "vault-changelog-knowledge-map"],
		["属性浏览器", PROPERTY_TREE_VIEW_TYPE, PropertyTreeView, "vault-changelog-property-tree"],
		["同步块管理", SYNC_REFS_VIEW_TYPE, SyncRefsView, "vault-changelog-sync-refs"],
	];

	it.each(cases)("%s：视图类型常量与清单口径一致", (_name, actual, _cls, expected) => {
		expect(actual).toBe(expected);
	});

	it.each(cases)("%s：是 ItemView 子类，带生命周期方法", (_name, _type, cls) => {
		expect(typeof cls).toBe("function");
		const proto = cls.prototype;
		expect(typeof proto.onOpen).toBe("function");
		expect(typeof proto.onClose).toBe("function");
	});

	it.each(cases)("%s：onOpen() 真渲染一次不抛异常，且不产出 undefined 文本", (_name, _type, cls) => {
		const view = instanceOf(cls);
		expect(() => view.onOpen()).not.toThrow();
		// 「用户看到 undefined」是这类视图最常见的低级事故
		expect(view.contentEl.innerHTML).not.toContain("undefined");
	});
});
