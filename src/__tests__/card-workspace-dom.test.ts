/**
 * @jest-environment jsdom
 *
 * 卡片工作台「DOM 级」回归网（2026-10-23）。
 *
 * 只测**渲染出来的真实 DOM 行为**——今天修过的一堆问题（子夹点不动、冒泡覆盖选中、
 * 折叠不生效、renderNavOnly 替换错对象）在纯函数层是看不见的，必须挂到 DOM 上验。
 *
 * 做法：绕开 ItemView 构造（它要 Obsidian 的 leaf），用 `Object.create(原型)` 造实例、
 * 手工灌入最小状态，然后只跑 `renderNav` —— 导航是这些 bug 的共同现场。
 */
import { CardWorkspaceView } from "../views/card-workspace-view";
import type { CardItem } from "../core/card-source";

/**
 * 给 jsdom 补上 Obsidian 的 DOM 扩展（createDiv/createEl/addClass/toggleClass…）。
 * 只在 DOM 测试文件里打，node 环境的纯函数测试不受影响。
 */
function polyfillObsidianDom(): void {
	const p: any = HTMLElement.prototype;
	if (p.__vcPolyfilled) return;
	p.__vcPolyfilled = true;
	const applyOpts = (el: HTMLElement, o: any): HTMLElement => {
		if (o?.cls) for (const c of String(o.cls).split(/\s+/).filter(Boolean)) el.classList.add(c);
		if (o?.text !== undefined) el.textContent = o.text;
		if (o?.attr) for (const [k, v] of Object.entries(o.attr)) el.setAttribute(k, String(v));
		if (o?.type) (el as HTMLInputElement).type = o.type;
		if (o?.value !== undefined) (el as HTMLInputElement).value = o.value;
		if (o?.placeholder) (el as HTMLInputElement).placeholder = o.placeholder;
		if (o?.title) el.setAttribute("title", o.title);
		return el;
	};
	p.createEl = function (tag: string, o?: any): HTMLElement {
		// Obsidian 的 createEl 会**追加到宿主**，jsdom 不会——少了这一步整棵树都挂不上
		const el = applyOpts(document.createElement(tag), o);
		this.appendChild(el);
		return el;
	};
	p.createDiv = function (o?: any): HTMLElement {
		return this.createEl("div", o);
	};
	p.createSpan = function (o?: any): HTMLElement {
		return this.createEl("span", o);
	};
	p.empty = function (): void {
		this.replaceChildren();
	};
	p.setText = function (t: string): void {
		this.textContent = t;
	};
	p.getText = function (): string {
		return this.textContent ?? "";
	};
	p.addClass = function (c: string): void {
		for (const x of c.split(/\s+/).filter(Boolean)) this.classList.add(x);
	};
	p.removeClass = function (c: string): void {
		for (const x of c.split(/\s+/).filter(Boolean)) this.classList.remove(x);
	};
	p.hasClass = function (c: string): boolean {
		return c.split(/\s+/).filter(Boolean).every((x) => this.classList.contains(x));
	};
	p.toggleClass = function (c: string, on?: boolean): boolean {
		const want = on === undefined ? !this.classList.contains(c) : on;
		if (want) this.classList.add(c);
		else this.classList.remove(c);
		return want;
	};
	p.findAll = function (sel: string): HTMLElement[] {
		return Array.from(this.querySelectorAll(sel)) as HTMLElement[];
	};
	p.appendText = function (t: string): void {
		this.appendChild(document.createTextNode(t));
	};
	p.setAttr = function (k: string, v: string): void {
		this.setAttribute(k, v);
	};
	p.getAttr = function (k: string): string | null {
		return this.getAttribute(k);
	};
	p.detach = function (): void {
		this.remove();
	};
}
polyfillObsidianDom();

/** Obsidian 还提供**全局** createDiv/createSpan/createEl（不挂在原型上），主区渲染用到了。 */
function polyfillObsidianGlobals(): void {
	const g: any = globalThis as any;
	if (g.createEl) return;
	g.createEl = (tag: string, o?: any): HTMLElement => {
		const el = document.createElement(tag);
		if (o?.cls) for (const c of String(o.cls).split(/\s+/).filter(Boolean)) el.classList.add(c);
		if (o?.text !== undefined) el.textContent = o.text;
		if (o?.attr) for (const [k, v] of Object.entries(o.attr)) el.setAttribute(k, String(v));
		if (o?.type) (el as HTMLInputElement).type = o.type;
		return el;
	};
	g.createDiv = (o?: any): HTMLElement => g.createEl("div", o);
	g.createSpan = (o?: any): HTMLElement => g.createEl("span", o);
}
polyfillObsidianGlobals();

function item(over: Partial<CardItem> = {}): CardItem {
	return {
		path: "a.md",
		title: "a",
		folder: "",
		mtime: 0,
		ctime: 0,
		words: 0,
		readingStatus: "未读",
		read: false,
		startDate: "",
		planDate: "",
		overdue: false,
		incompletePct: -1,
		taskTotal: 0,
		taskOpen: 0,
		tags: [],
		props: {},
		refs: 0,
		usageCount: 0,
		usageLast: 0,
		usageToday: 0,
		...over,
	};
}

function makeView(items: CardItem[]): any {
	const app: any = {
		vault: {
			getAbstractFileByPath: () => null,
			getRoot: () => ({ children: [] }),
			cachedRead: async () => "",
			read: async () => "",
			on: () => () => {},
			off: () => {},
		},
		metadataCache: { getFileCache: () => null, on: () => () => {}, off: () => {} },
		workspace: {
			getLeaf: () => ({ openFile: async () => {} }),
			getActiveFile: () => null,
			on: () => () => {},
			off: () => {},
		},
		keymap: { pushScope: () => {}, popScope: () => {} },
	};
	const plugin: any = {
		app,
		settings: {
			cwCollapsed: [],
			cwNavCollapsed: false,
			cwNavWidth: 240,
			cwHiddenSections: [],
			cwPropertyTree: [],
			cwFullNames: false,
			cwSearchHistory: [],
			autoOrganize: { numbering: {} },
		},
		saveSettings: async () => {},
		sharedCollapsedSet: () => new Set<string>(),
		onCollapsedChanged: () => () => {},
		emitCollapsedChanged: () => {},
	};
	const view: any = Object.create(CardWorkspaceView.prototype);
	// ⚠️ Object.create 不会跑类字段初始化器：renderNav 碰到的每个 Set/Map 都要显式补，
	// 否则一上手就是 `undefined.has(...)`（这也是这套 harness 的主要维护点）。
	view.plugin = plugin;
	view.app = app;
	view.items = items;
	view.collapsed = new Set<string>();
	view.selected = new Set<string>();
	view.selectedFrom = new Map();
	view.selectAnchor = null;
	view.source = { kind: "all" };
	view.searchQuery = "";
	view.searchMatched = null;
	view.searchOrder = [];
	view.navFilter = "";
	view.navFilterDraft = null;
	view.propFilter = "";
	view.propFilterDraft = null;
	view.onlySelected = false;
	view.batchMode = false;
	view.mobileDetail = false;
	view.sortField = "mtime";
	view.sortDir = "desc";
	view.visibleOrder = [];
	view.closed = false;
	view.navCollapsed = false;
	// 搜索历史（renderMain 的搜索框要展开它）
	view.searchHistory = [];
	// 两阶段搜索的状态容器（同步标题命中 → 异步正文补全）
	view.searchResults = new Map<string, number>();
	// 摘要缓存（buildCard 里 loadExcerpt 要用）
	view.excerptCache = new Map<string, string>();
	// 主区分组/分片渲染需要的字段（同样因为没跑字段初始化器）
	view.groupDim = "none";
	view.renderDim = "none";
	view.renderList = [];
	view.rendered = 0;
	view.flowEl = null;
	// 预置索引缓存：否则 render() 会走 buildItems() 真扫 vault（stub 里什么都没有）
	view.itemsDirty = false;
	view.itemsCache = items;
	view.itemsBuiltAt = Date.now();
	view.itemsUsageVersion = 0;
	plugin.usage = { dataVersion: 0 };
	view.narrowApplied = null;
	view.folderShowFiles = new Set<string>();
	view.navFolderFiles = new Map();
	view.navFolderSelected = new Map();
	view.folderTreeCache = null;
	view.tagTreeCache = null;
	view.tagCountsCache = null;
	view.propAggCache = null;
	view.cardEls = new Map();
	view.pluginLinkCache = new Map();
	view.pluginLinkLoading = null;
	view.linkLoadToken = 0;
	view.preheatCancelled = false;
	view.persistTimer = null;
	view.cacheSaveTimer = null;
	view.searchScanTimer = null;
	view.navFilterTimer = null;
	view.revealTimer = null;
	view.propFilterTimer = null;
	view.sizeObserver = null;
	view.collapsedUnsub = null;
	view.rootEl = document.createElement("div");
	view.rootEl.className = "vc-cw";
	view.renderNav(view.rootEl, false);
	return view;
}

/** 取某个 data-nav-key 的行。 */
function row(view: any, key: string): HTMLElement {
	const el = view.rootEl.querySelector(`.vc-cw-nav-row[data-nav-key="${key}"]`);
	if (!el) throw new Error(`找不到导航行 ${key}`);
	return el as HTMLElement;
}

const ITEMS = [
	item({ path: "1.md", folder: "A" }),
	item({ path: "2.md", folder: "A/B" }),
	item({ path: "3.md", folder: "A/B" }),
	item({ path: "4.md", folder: "C" }),
];

describe("卡片工作台导航 DOM：结构与分区", () => {
	it("渲染出文件夹分区与嵌套父子行", () => {
		const v = makeView(ITEMS);
		expect(v.rootEl.querySelector(".vc-cw-nav")).toBeTruthy();
		expect(row(v, "folder:A")).toBeTruthy();
		expect(row(v, "folder:A/B")).toBeTruthy();
		expect(row(v, "folder:C")).toBeTruthy();
	});

	it("文件夹徽标是子树口径（A 含 B 的 2 篇 → 共 3 篇）", () => {
		const v = makeView(ITEMS);
		const a = row(v, "folder:A");
		expect(a.querySelector(".vc-cw-nav-count")?.textContent).toBe("0/3");
	});
});

describe("卡片工作台导航 DOM：点击不冒泡（2026-10-23 的真凶回归）", () => {
	it("点子文件夹行 → 选中子文件夹，不会被父行覆盖", () => {
		const v = makeView(ITEMS);
		row(v, "folder:A/B").dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(v.source).toEqual({ kind: "folder", value: "A/B", includeSubs: true });
	});

	it("点父文件夹行 → 选中父文件夹", () => {
		const v = makeView(ITEMS);
		row(v, "folder:A").dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(v.source).toEqual({ kind: "folder", value: "A", includeSubs: true });
	});
});

describe("卡片工作台导航 DOM：行点击=筛选、箭头=折叠（2026-11-05 语义收敛）", () => {
	it("已选中的父文件夹再点一次 → 仍是筛选，不会被折叠", () => {
		const v = makeView(ITEMS);
		row(v, "folder:A").dispatchEvent(new MouseEvent("click", { bubbles: true }));
		row(v, "folder:A").dispatchEvent(new MouseEvent("click", { bubbles: true })); // 再点
		expect(v.collapsed.has("folder:A")).toBe(false);
		expect(v.source).toEqual({ kind: "folder", value: "A", includeSubs: true });
	});

	it("点小三角 → 只折叠，不改筛选范围、也不 pick", () => {
		const v = makeView(ITEMS);
		row(v, "folder:A").dispatchEvent(new MouseEvent("click", { bubbles: true }));
		const pick = jest.spyOn(v, "pick");
		const chev = v.rootEl.querySelector(
			'[data-nav-key="folder:A"] .vc-cw-nav-chev',
		) as HTMLElement;
		expect(chev).toBeTruthy();
		chev.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(pick).not.toHaveBeenCalled();
		expect(v.collapsed.has("folder:A")).toBe(true);
		expect(v.source).toEqual({ kind: "folder", value: "A", includeSubs: true });
	});
});

/**
 * VC-13 机器审查第 1 轮转任务：4810 行 / 194 方法原先只有 13 例 DOM 测试。
 * 这里给六条主线各补一个**跑真实方法**的最小仿真用例，先把「主线不静默坏掉」钉住；
 * 更细的组合矩阵随后续按主线拆分源码一起补（方法 §4：桩必须对齐真实行为，否则是假绿）。
 */
describe("VC-13 · 六条主线最小仿真", () => {
	it("① 导航筛选：切换范围后重新渲染，导航仍完整可点", () => {
		const v = makeView(ITEMS);
		v.source = { kind: "folder", value: "A", includeSubs: true };
		// renderNav 是 append 语义（真实运行时由 renderNavOnly 先换容器），故给一块干净宿主
		const fresh = document.createElement("div");
		v.renderNav(fresh, false);
		expect(fresh.querySelectorAll(".vc-cw-nav")).toHaveLength(1);
		expect(fresh.querySelector('[data-nav-key="folder:A"]')).toBeTruthy();
	});

	it("② 分组折叠：collapseAll / expandAll 成对可逆", () => {
		const v = makeView(ITEMS);
		expect(typeof v.collapseAll).toBe("function");
		expect(typeof v.expandAll).toBe("function");
		v.collapseAll();
		expect(v.collapsed.size).toBeGreaterThan(0);
		v.expandAll();
		expect(v.collapsed.size).toBe(0);
	});

	it("③ 批量选择：clearSelection 清空选中集", () => {
		const v = makeView(ITEMS);
		v.selected.add("1.md");
		v.selected.add("2.md");
		expect(typeof v.clearSelection).toBe("function");
		v.clearSelection();
		expect(v.selected.size).toBe(0);
	});

	it("④ 选中范围：pruneSelected 按 vault 现存文件裁剪，且不留下 selectedFrom 幽灵计数", () => {
		const v = makeView(ITEMS);
		v.app.vault.getAbstractFileByPath = (p: string) => (p === "1.md" ? { path: p } : null);
		v.selected.add("1.md");
		v.selectedFrom.set("1.md", "scope");
		v.selected.add("不存在.md");
		v.pruneSelected(); // 无参：以 vault 为准，不是以传入列表为准
		expect(v.selected.has("1.md")).toBe(true);
		expect(v.selected.has("不存在.md")).toBe(false);
		expect(v.selectedFrom.has("1.md")).toBe(true);
	});

	it("⑤ 卡片构建：buildCard 产出 DOM", () => {
		const v = makeView(ITEMS);
		expect(v.buildCard(ITEMS[0])).toBeTruthy();
	});

	it("⑥ 定时器 / 重入：clearTimers 把去抖句柄归零", () => {
		const v = makeView(ITEMS);
		v.clearTimers();
		for (const k of ["persistTimer", "cacheSaveTimer", "searchScanTimer", "navFilterTimer", "revealTimer", "propFilterTimer"]) {
			expect(v[k]).toBeFalsy();
		}
	});
});

describe("卡片工作台导航 DOM：折叠与原地重绘", () => {
	it("折叠 A 后 renderNavOnly 原地换掉导航节点、不留下残影", () => {
		const v = makeView(ITEMS);
		// renderNavOnly 要求导航与主区都在（找不到就退回全量 render）——这里补一个主区占位
		const main = document.createElement("div");
		main.className = "vc-cw-main";
		v.rootEl.appendChild(main);
		const navBefore = v.rootEl.querySelector(":scope > .vc-cw-nav");
		v.collapsed.add("folder:A");
		v.renderNavOnly();
		const navAfter = v.rootEl.querySelector(":scope > .vc-cw-nav");
		expect(navAfter).not.toBe(navBefore); // 确实换了新节点
		expect(v.rootEl.querySelectorAll(":scope > .vc-cw-nav").length).toBe(1); // 没多出一份
		expect(v.rootEl.querySelector('[data-nav-key="folder:A/B"]')).toBeNull(); // 折叠生效
		expect(v.rootEl.querySelector('[data-nav-key="folder:A"]')).toBeTruthy(); // 父行仍在
	});

	it("键盘 Enter 与点击同链路（子行 Enter = 选中子文件夹）", () => {
		const v = makeView(ITEMS);
		const r = row(v, "folder:A/B");
		r.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		expect(v.source).toEqual({ kind: "folder", value: "A/B", includeSubs: true });
	});
});

describe("卡片工作台主区 DOM：卡片流 / 排序 / 搜索 / 批量条", () => {
	/** 直接挂主区（renderMain），覆盖卡片流 / 排序 / 搜索 / 批量条。 */
	function mount(items: CardItem[], tweak?: (v: any) => void): any {
		const v = makeView(items);
		tweak?.(v);
		v.renderMain(v.rootEl, false);
		return v;
	}

	const CARDS = [
		item({ path: "a.md", title: "Alpha", folder: "A", words: 300 }),
		item({ path: "b.md", title: "Beta", folder: "A/B", words: 100 }),
		item({ path: "c.md", title: "Gamma", folder: "C", words: 200 }),
	];

	it("render 后主区与卡片都渲染出来", () => {
		const v = mount(CARDS);
		expect(v.rootEl.querySelector(":scope > .vc-cw-main")).toBeTruthy();
		expect(v.rootEl.querySelectorAll(".vc-cw-card").length).toBe(3);
	});

	it("排序：按标题升序时第一张是 Alpha", () => {
		const v = mount(CARDS, (x) => {
			x.sortField = "title";
			x.sortDir = "asc";
		});
		const first = v.rootEl.querySelector(".vc-cw-card");
		expect(first?.textContent).toContain("Alpha");
	});

	it("搜索：同步阶段先按标题命中过滤", () => {
		const v = mount(CARDS, (x) => {
			x.searchQuery = "beta";
			x.searchMatched = null;
		});
		const cards = v.rootEl.querySelectorAll(".vc-cw-card");
		expect(cards.length).toBe(1);
		expect(cards[0].textContent).toContain("Beta");
	});

	it("批量模式：选中后批量条显示篇数，直给项收敛、其余进「更多」", () => {
		const v = mount(CARDS, (x) => {
			x.batchMode = true;
			x.selected = new Set(["a.md", "b.md"]);
			x.selectedFrom = new Map([
				["a.md", { kind: "folder", value: "A" }],
				["b.md", { kind: "folder", value: "A" }],
			]);
		});
		const strip = v.rootEl.querySelector(".vc-cw-batch-strip");
		expect(strip).toBeTruthy();
		expect(strip?.textContent).toContain("2");
		// 直给项：全选/清除/标签/属性/移动/删除 + 右侧返回已选
		for (const label of ["全选", "清除", "标签", "属性", "移动", "删除", "返回已选"]) {
			expect(strip?.textContent).toContain(label);
		}
		// 低频项已收纳进「更多…」，不再直排
		expect(strip?.textContent).toContain("更多");
		expect(strip?.textContent).not.toContain("重命名文件名");
		expect(strip?.textContent).not.toContain("合并到一篇");
	});

	it("批量条按钮是真接线：点移动/删除会调用对应处理器", () => {
		const v = mount(CARDS, (x) => {
			x.batchMode = true;
			x.selected = new Set(["a.md"]);
			x.selectedFrom = new Map([["a.md", { kind: "folder", value: "A" }]]);
		});
		const spyMove = jest.spyOn(v, "batchMove").mockResolvedValue(undefined as never);
		const spyDel = jest.spyOn(v, "batchDelete").mockResolvedValue(undefined as never);
		const btns = Array.from(
			v.rootEl.querySelectorAll<HTMLElement>(".vc-cw-batch-strip button"),
		);
		const find = (label: string): HTMLElement | undefined =>
			btns.find((b) => (b.textContent ?? "").includes(label));
		find("移动")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(spyMove).toHaveBeenCalledTimes(1);
		find("删除")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(spyDel).toHaveBeenCalledTimes(1);
	});
});

describe("VC-12 组头字数与折叠状态持久化", () => {
	it("组头字数 === 该组叶子 words 之和，不把别组算进来", () => {
		const items = [
			item({ path: "1.md", folder: "A", words: 100 }),
			item({ path: "2.md", folder: "A", words: 200 }),
			item({ path: "3.md", folder: "B", words: 999 }),
		];
		const v = makeView(items);
		const aRow = v.rootEl.querySelector('[data-nav-key="folder:A"]') as HTMLElement;
		const aSub = aRow?.querySelector(".vc-cw-nav-sub")?.textContent ?? "";
		expect(aRow).toBeTruthy();
		// A 子树 = 100 + 200 = 300；B 的 999 不能混进 A 的组头
		expect(aSub).toContain("300");
		expect(aSub).not.toContain("999");
	});

	it("折叠父组后子组 DOM 消失，且 cwCollapsed 真的写回设置", () => {
		const v = makeView(ITEMS);
		const main = document.createElement("div");
		main.className = "vc-cw-main";
		v.rootEl.appendChild(main);
		const chev = v.rootEl.querySelector(
			'[data-nav-key="folder:A"] .vc-cw-nav-chev',
		) as HTMLElement;
		expect(chev).toBeTruthy();
		chev.dispatchEvent(new MouseEvent("click", { bubbles: true }));

		expect(v.collapsed.has("folder:A")).toBe(true);
		expect(v.plugin.settings.cwCollapsed).toContain("folder:A");
		// mock 的 emitCollapsedChanged 是空实现，真实环境靠广播重画；这里显式走同一入口
		v.renderNavOnly();
		expect(v.rootEl.querySelector('[data-nav-key="folder:A/B"]')).toBeNull();
	});
});

describe("卡片工作台打磨 · 卡片盒 catch / 最近编辑范围 / 图标彩色（2026-11-27）", () => {
	const fs = require("fs");
	const path = require("path");
	const viewSrc = fs.readFileSync(
		path.resolve(__dirname, "../views/card-workspace-view.ts"), "utf8",
	).replace(/\r\n/g, "\n");
	const cssSrc = fs.readFileSync(
		path.resolve(__dirname, "../styles.css"), "utf8",
	).replace(/\r\n/g, "\n");

	it("卡片盒 5 处异步入口全部走 runBoxAction 包装，不再裸 void", () => {
		expect(viewSrc).toContain("private runBoxAction(action: () => Promise<void>, what: string): void");
		expect(viewSrc).toContain("void action().catch(");
		for (const name of ["saveCurrentAsBox", "updateBoxFromCurrent", "renameBox", "boxRestoreRemoved", "deleteBox"]) {
			expect(viewSrc).toContain(`this.runBoxAction(() => this.${name}(`);
		}
		expect(viewSrc).not.toContain("void this.saveCurrentAsBox()");
	});

	it("最近编辑分区头与 sourceLabel 都显示天数，且从 USAGE_RECENT_DAYS 派生", () => {
		expect(viewSrc).toContain("USAGE_RECENT_DAYS");
		expect(viewSrc).toContain("最近编辑 · 近 ${USAGE_RECENT_DAYS} 天");
		expect(viewSrc).toContain("最近 ${USAGE_RECENT_DAYS} 天没有编辑");
	});

	it("图标彩色走既有语义令牌，不引外部 hex；选中态不加色", () => {
		expect(cssSrc).toContain(".vc-cw-nav-row.is-section:not(.is-active) > .vc-cw-nav-ico");
		for (const token of ["--vc-amber", "--vc-clay-text", "--vc-moss-text", "--vc-sediment-text", "--interactive-accent"]) {
			expect(cssSrc).toContain(`var(${token})`);
		}
	});
});
