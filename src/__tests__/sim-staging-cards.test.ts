/**
 * @jest-environment jsdom
 */

/**
 * 暂存区「卡片化」结构护栏（2026-10-21）。
 *
 * 背景：这个视图此前是七段 `border-bottom` 排队 —— 裸控件平铺、没有容器，
 * 用户连续三张截图都在说同一件事。改造后是「5 张布局卡 + 卡内控件」。
 *
 * jsdom 没有真实排版，测不出"好不好看"，但能测出**最容易回退的结构**：
 *  ① 卡片数量是 4 张（头部卡[状态+概览] / 时间轴 / 筛选 / 列表；2026-11-02 前是 5 张）；
 *  ② 口径切换是 segmented（一个容器 + 2 个按钮 + 1 个选中），不是两个散装胶囊；
 *  ③ 类型 chips 恰好 5 个，且**标签里没有解释性括号**（那是"三长两短"的直接成因）；
 *  ④ 排序与批量操作在同一行容器里，与 chips 分行；
 *  ⑤ 列表卡头「共 N 项」与卡脚「已勾选」都在列表卡内部（不随列表滚走）。
 */

import { polyfillDom } from "./_sim-dom";
import { StagingView } from "../views/staging-view";
import type { ChangeSource, FileChange } from "../models";
import { swallow } from '../core/swallow'

polyfillDom();

const DAY = 86400000;
const NOW = Date.now();
const BASELINE_AT = new Date(NOW - 3 * DAY).toISOString();
const CHANGE_TS = new Date(NOW - 1 * DAY).toISOString();

function mockApp() {
	return {
		vault: {
			getAbstractFileByPath: () => null,
			read: async () => "",
			cachedRead: async () => "",
			on: () => ({}),
			adapter: { exists: async () => false, read: async () => "", write: async () => {} },
		},
		workspace: { on: () => ({}), getLeaf: () => ({ openFile: async () => {} }) },
		metadataCache: { getFileCache: () => ({ frontmatter: {} }), on: () => ({}) },
	} as any;
}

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
		getFileHistory: async (p: string) => ({ path: p, currentStatus: "modified", versions: [] }),
	} as unknown as ChangeSource;
}

function mockPlugin(src: ChangeSource) {
	return {
		app: mockApp(),
		changeSource: src,
		staging: { load: async () => ({ baselineAt: BASELINE_AT, baseline: {}, excluded: [] }), save: async () => {} },
		settings: { exportDir: "测试导出", maxExportZips: 5, logExportToLog: false, logDeletedFiles: false },
		recordExport: async () => {},
	} as any;
}

const opened: StagingView[] = [];
afterEach(() => {
	for (const v of opened.splice(0)) {
		try {
			void v.onClose();
		} catch (e) {
		  /* 清理失败不影响断言 */
		  swallow('__tests__/sim-staging-cards.test:silent', e)
		}
	}
});

const CHANGES: FileChange[] = [
	{ path: "甲/新增一.md", status: "added", addedLines: 10, removedLines: 0, netWords: 100, timestamp: CHANGE_TS, ref: "r1" },
	{ path: "甲/改一.md", status: "modified", addedLines: 3, removedLines: 2, netWords: 20, timestamp: CHANGE_TS, ref: "r2" },
	{ path: "甲/删一.md", status: "deleted", addedLines: 0, removedLines: 8, netWords: -60, timestamp: CHANGE_TS, ref: "r3" },
] as FileChange[];

async function openView(): Promise<{ view: StagingView; root: HTMLElement }> {
	const plugin = mockPlugin(fakeSrc(CHANGES));
	const view: any = new StagingView({} as any, plugin);
	view.app = plugin.app;
	const container = document.createElement("div");
	const content = document.createElement("div");
	content.className = "view-content";
	container.appendChild(content);
	view.containerEl = container;
	view.contentEl = content;
	view.registerEvent = () => {};
	await view.onOpen();
	opened.push(view as StagingView);
	return { view: view as StagingView, root: content };
}

describe("暂存区卡片化：结构契约", () => {
	it("整屏 4 张卡：头部卡（状态+概览合一）/ 时间轴 / 筛选 / 列表", async () => {
		// 2026-11-02 第二批：原来的「状态卡 + 概览卡」合成一张头部卡（.vc-hcard），
		// 所以 .vc-panel 从 5 张降到 3 张，根下直接子元素从 5 个降到 4 个。
		const { root } = await openView();
		const panels = root.querySelectorAll(".vc-panel");
		expect(panels.length).toBe(3);
		// 卡片必须挂在根容器下（不是塞进彼此内部，否则 padding/gap 会叠加）
		const rootEl = root.querySelector(".vc-staging-root") as HTMLElement;
		// 2026-11-10 批次 5：根下另加一行「基线口径常驻说明」，它不是卡，排除后仍应是 4 张。
		const cards = Array.from(rootEl.children).filter(
			(c) => !c.classList.contains("vc-stg-baseline-note"),
		);
		expect(cards.length).toBe(4);
		expect(rootEl.querySelector(".vc-stg-baseline-note")?.textContent).toContain("基线");
		// 头部卡在最上面，且六格统计在它的卡体里（不再是独立一张卡）
		const first = cards[0] as HTMLElement;
		expect(first.classList.contains("vc-hcard")).toBe(true);
		expect(first.querySelector(".vc-hcard-body .vc-stg-stat")).toBeTruthy();
	});

	it("筛选区可整块收起：收起后仍在同一张卡内，列表获得全部剩余高度", async () => {
		const { view, root } = await openView();
		const filter = root.querySelector(".vc-staging-filter") as HTMLElement;
		const toggle = filter.querySelector(".vc-stg-filter-toggle") as HTMLButtonElement;
		expect(toggle).toBeTruthy();
		expect(toggle.textContent).toBe("收起筛选");
		expect(filter.querySelector(".vc-staging-toolbar")).toBeTruthy();

		toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		// renderDom 重建了 DOM：重新取一次节点
		const filter2 = root.querySelector(".vc-staging-filter") as HTMLElement;
		const toggle2 = filter2.querySelector(".vc-stg-filter-toggle") as HTMLButtonElement;
		expect(toggle2.textContent).toBe("显示筛选");
		expect(filter2.querySelector(".vc-staging-toolbar")).toBeNull();
		// 卡片总数与口径切换都不能因收起而丢失
		expect(root.querySelectorAll(".vc-panel").length).toBe(3);
		expect(filter2.querySelectorAll(".vc-stg-seg-btn").length).toBe(2);
		expect((view as any).filterCollapsed).toBe(true);

		toggle2.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(root.querySelector(".vc-staging-filter .vc-staging-toolbar")).toBeTruthy();
	});

	it("口径切换是 segmented：一个容器 + 2 段 + 仅 1 段选中", async () => {
		const { root } = await openView();
		const seg = root.querySelector(".vc-stg-seg") as HTMLElement;
		expect(seg).toBeTruthy();
		const btns = [...seg.querySelectorAll("button")];
		expect(btns.length).toBe(2);
		expect(btns.filter((b) => b.classList.contains("is-on")).length).toBe(1);
		expect(btns[0].dataset.mode).toBe("incremental");
		expect(btns[1].dataset.mode).toBe("date");
	});

	it("类型 chips 恰好 5 个，且标签里没有解释性括号", async () => {
		const { root } = await openView();
		const chips = [...root.querySelectorAll(".vc-stg-chips .vc-stg-chip")];
		expect(chips.length).toBe(5);
		expect(chips.map((c) => c.textContent)).toEqual(["全部", "新增", "修改", "改名", "已删除"]);
		for (const c of chips) expect(c.textContent).not.toContain("（");
		// 「不进导出包」的语义不能丢：应挂在 title 上
		const del = chips[4] as HTMLElement;
		expect(del.getAttribute("title")).toContain("不会进导出包");
	});

	it("排序与批量操作在同一行容器里，与 chips 分行", async () => {
		const { root } = await openView();
		const chips = root.querySelector(".vc-stg-chips") as HTMLElement;
		const row = root.querySelector(".vc-stg-sortrow") as HTMLElement;
		expect(chips).toBeTruthy();
		expect(row).toBeTruthy();
		expect(chips.contains(row)).toBe(false);
		expect(row.querySelectorAll("select").length).toBe(1);
		const bulk = row.querySelector(".vc-stg-bulk") as HTMLElement;
		expect([...bulk.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["全选", "全不选"]);
	});

	it("列表卡：卡头「共 N 项」与卡脚「已勾选」都在列表卡内（不随列表滚走）", async () => {
		const { root } = await openView();
		const card = root.querySelector(".vc-staging-listcard") as HTMLElement;
		expect(card).toBeTruthy();
		expect(card.querySelector(".vc-staging-listhead")?.textContent).toContain("共 3 项");
		expect(card.querySelector(".vc-staging-foot")?.textContent).toContain("已勾选");
		// 卡头/卡脚不得位于滚动体内部
		const scroll = card.querySelector(".vc-staging-scroll") as HTMLElement;
		expect(scroll.contains(card.querySelector(".vc-staging-listhead"))).toBe(false);
		expect(scroll.contains(card.querySelector(".vc-staging-foot"))).toBe(false);
	});

	it("预览头提供「差异 / 全文」切换，默认差异", async () => {
		const { root } = await openView();
		const row = root.querySelector(".vc-staging-row") as HTMLElement;
		row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		// loadPreview 是异步的：等几个 tick
		for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
		const seg = root.querySelector(".vc-preview-head .vc-stg-seg-sm") as HTMLElement;
		expect(seg).toBeTruthy();
		const btns = [...seg.querySelectorAll("button")];
		expect(btns.map((b) => b.textContent)).toEqual(["差异", "全文"]);
		expect(btns[0].classList.contains("is-on")).toBe(true);
	});

	it("概览「已勾选」与卡脚「已勾选」是两个独立元素（防字段抢占导致不刷新）", async () => {
		const { view, root } = await openView();
		const pairs = root.querySelectorAll(".vc-stg-stat");
		// 6 个统计格：新增/修改/改名/已删除/净字数/已勾选
		expect(pairs.length).toBe(6);
		const v: any = view;
		expect(v.pickedNumEl).toBeTruthy();
		expect(v.footPickedEl).toBeTruthy();
		expect(v.pickedNumEl).not.toBe(v.footPickedEl);
	});
});
