/**
 * @jest-environment jsdom
 */

/**
 * 增量导出 · 暂存区（StagingView）首版渲染冒烟 —— 此前这个视图**零测试覆盖**。
 *
 * 背景（用户截图反馈的两个问题）：
 *  ① 顶部标题与「基线 … · N 项」字体重叠：标题是 whiteSpace:nowrap + minWidth:0（可被压到
 *    比文字更窄），而右侧 meta 是 flexShrink:0 不让位 → 标题文字溢出自己的盒子画到 meta 上。
 *  ② 底部四个按钮平铺，窄侧栏换行后「清空暂存」孤零零掉到第二行。
 *
 * jsdom 没有真实排版，测不出「视觉重叠」，但能测出**导致重叠的结构契约**：
 *  标题不得同时是「nowrap + 允许收缩到 0」；其父容器必须可换行且自身裁剪。
 * 这是这类 flex 布局事故唯一的前置护栏形态。
 */

import { polyfillDom } from "./_sim-dom";
import { StagingView, STAGING_VIEW_TYPE } from "../views/staging-view";
import { VIEW_CATALOG } from "../views/catalog";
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
			trigger: () => {},
			adapter: { exists: async () => false, read: async () => "", write: async () => {} },
		},
		workspace: { on: () => ({}), getLeaf: () => ({ openFile: async () => {} }) },
		metadataCache: { getFileCache: () => ({ frontmatter: {} }), on: () => ({}) },
	} as any;
}

/** 假 ChangeSource：按 month 桶返回给定变动。 */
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

function mockPlugin(src: ChangeSource | null, baselineAt: string) {
	return {
		app: mockApp(),
		changeSource: src,
		staging: {
			load: async () => ({ baselineAt, baseline: {}, excluded: [] }),
			save: async () => {},
		},
		settings: { exportDir: "测试导出", maxExportZips: 5, logExportToLog: false, logDeletedFiles: false },
		recordExport: async () => {},
	} as any;
}

/** 已打开的视图实例：afterEach 统一 onClose，清掉「后端未就绪」的 1.5s 轮询（否则 jest 报 worker 泄漏）。 */
const opened: StagingView[] = [];
afterEach(() => {
	for (const v of opened.splice(0)) {
		try {
			void v.onClose();
		} catch (e) {
		  /* 测试清理失败不影响断言 */
		  swallow('__tests__/sim-staging-view.test:silent', e)
		}
	}
});

/** 按 ItemView 的真实结构组装容器（同 sim-views.test.ts）。 */
async function openView(src: ChangeSource | null, baselineAt = BASELINE_AT) {
	const plugin = mockPlugin(src, baselineAt);
	const view: any = new StagingView({} as any, plugin);
	view.app = plugin.app;
	const container = document.createElement("div");
	const header = document.createElement("div");
	header.className = "view-header";
	const content = document.createElement("div");
	content.className = "view-content";
	container.appendChild(header);
	container.appendChild(content);
	view.containerEl = container;
	view.contentEl = content;
	view.registerEvent = () => {};
	await view.onOpen();
	opened.push(view as StagingView);
	return view as StagingView;
}

function text(view: StagingView): string {
	return (view as any).contentEl.textContent ?? "";
}
function root(view: StagingView): HTMLElement {
	return (view as any).contentEl as HTMLElement;
}

describe("StagingView：渲染契约", () => {
	it("视图类型常量与功能菜单目录一致（否则菜单打不开它）", () => {
		expect(VIEW_CATALOG.some((v) => v.type === STAGING_VIEW_TYPE)).toBe(true);
	});

	it("空暂存：渲染空态卡，不出现「出错 / 加载失败」降级文案", async () => {
		const view = await openView(fakeSrc([]));
		expect(text(view)).toContain("暂存区是空的");
		expect(text(view)).not.toContain("暂存区视图出错");
		expect(text(view)).not.toContain("加载失败");
	});

	it("后端未就绪：给出等待提示而不是报错", async () => {
		const view = await openView(null);
		expect(text(view)).toContain("后端未就绪");
		expect(text(view)).not.toContain("暂存区视图出错");
	});

	it("顶部标题结构契约：标题在头部卡里，摘要让位而不是压在标题上", async () => {
		// 2026-11-02 头部卡片化后，原来手工防重叠的 .vc-staging-title/.vc-staging-meta 已经删掉：
		// 现在靠 .vc-hcard-sum 的 flex-basis:0 + ellipsis 先让位（见 styles.css 里的血案注释）。
		const view = await openView(fakeSrc([]));
		const card = root(view).querySelector(".vc-hcard.vc-stg-headcard") as HTMLElement;
		expect(card).toBeTruthy();
		const title = card.querySelector(".vc-hcard-title") as HTMLElement;
		expect(title.textContent).toContain("暂存区");
		const sum = card.querySelector(".vc-hcard-sum") as HTMLElement;
		expect(sum).toBeTruthy();
		expect(sum.textContent).toContain("暂无变动");
		// 摘要与标题是兄弟节点（不在标题内部），叠字的结构性成因已不存在
		expect(sum.parentElement).toBe(title.parentElement);
	});

	it("顶部摘要显示暂存规模（收起后它是唯一信息源）", async () => {
		const view = await openView(fakeSrc([]));
		const sum = root(view).querySelector(".vc-hcard-sum") as HTMLElement;
		expect(sum).toBeTruthy();
		// 空暂存时写「暂无变动」而不是「0 项」——后者读起来像"有 0 个东西"的废话；
		// 展开态摘要只留规模（六格统计就在下面），基线完整值在悬停提示里。
		expect(sum.textContent).toContain("暂无变动");
		expect(sum.getAttribute("title")).toContain("基线");
	});

	it("空暂存：导出按钮置灰（避免点了才被 Notice 教育）", async () => {
		const view = await openView(fakeSrc([]));
		const btns = [...root(view).querySelectorAll("button")].filter((b) =>
			(b.textContent ?? "").startsWith("导出"),
			) as HTMLButtonElement[];
			// 按钮收敛后：ZIP / Markdown 两个按钮合并成顶部一个「导出 ▾」下拉
			expect(btns.length).toBe(1);
			for (const b of btns) expect(b.disabled).toBe(true);
		// 已勾选卡：空暂存显示「—」而不是没有意义的 0/0
		expect(text(view)).toContain("—");
	});

	it("有暂存项：默认全选 → 导出按钮可用、计数卡片正常", async () => {
		const change: FileChange = {
			path: "书架/note-a.md",
			status: "modified",
			addedLines: 12,
			removedLines: 3,
			netWords: 120,
			timestamp: CHANGE_TS,
			ref: "r1",
		} as FileChange;
		const view = await openView(fakeSrc([change]));
		expect(text(view)).toContain("共 1 项");
		expect(text(view)).toContain("1/1");
		const btns = [...root(view).querySelectorAll("button")].filter((b) =>
			(b.textContent ?? "").startsWith("导出"),
		) as HTMLButtonElement[];
		for (const b of btns) expect(b.disabled).toBe(false);
	});

	it("按钮收敛：底部只留状态行，导出与危险操作收进顶部卡头「导出 / ⋯」", async () => {
		const view = await openView(fakeSrc([]));
		const foot = root(view).querySelector(".vc-staging-foot") as HTMLElement;
		expect(foot).toBeTruthy();
		// 底部不再平铺任何按钮，只留「已勾选 N/总数」状态行
		expect(foot.querySelectorAll("button").length).toBe(0);
		const labels = [...root(view).querySelectorAll("button")].map((b) => b.textContent ?? "");
		// 2026-11-02：主 CTA 从「导出 ▾」改成卡头里的「导出」（下拉行为保留，只是不再用 ▾ 占位）
		expect(labels).toContain("导出");
		expect(labels).not.toContain("导出 ▾");
		// 「⋯」是纯图标按钮（读屏靠 aria-label），不再是文字按钮
		const more = root(view).querySelector(".vc-hcard-acts .vc-vh-more") as HTMLElement;
		expect(more).toBeTruthy();
		expect(more.getAttribute("aria-label")).toBe("更多操作");
		// 危险操作不再常驻，改由「⋯」菜单承载
		expect(labels).not.toContain("清空暂存");
	});
});

describe("批次 5 · 基线口径常驻", () => {
	it("增量档头部下方常驻显示基线，且写明未勾选项会保留", async () => {
		const view = await openView(fakeSrc([]), BASELINE_AT);
		const note = root(view).querySelector(".vc-stg-baseline-note");
		expect(note).not.toBeNull();
		expect(note!.textContent ?? "").toContain("基线");
		expect(note!.textContent ?? "").toContain("仍留在暂存区");
	});
});
