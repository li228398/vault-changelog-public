/**
 * @jest-environment jsdom
 */

/**
 * 暂存区视图「一个容器 + 两档切换」的渲染态护栏。
 *
 * 契约要点（防止后续改回到「两棵树硬塞进一个组件」或「按日期档恒空」）：
 *  ① 默认「按增量」，且切档后**不再渲染**增量档专属的导出控件（两档各走各的渲染分支）；
 *  ② 按日期档必须有内容 —— 优先用快照「首次记录」时间，缺失时用 ctime 兜底（不猜、不静默丢弃）；
 *  ③ 拿不到时间的进「未知时间」且恒排最后；
 *  ④ 折叠是真实生效的渲染态变化（不是只改了变量）。
 */

import { polyfillDom } from "./_sim-dom";
import { StagingView } from "../views/staging-view";
import type { ChangeSource } from "../models";
import { swallow } from '../core/swallow'

polyfillDom();

const NOW = Date.now();
const BASELINE_AT = new Date(NOW - 3 * 86400000).toISOString();

function mockApp(vaultFiles: { path: string; ctime: number }[] = []) {
	return {
		vault: {
			getMarkdownFiles: () => vaultFiles.map((f) => ({ path: f.path, stat: { ctime: f.ctime } })),
			getAbstractFileByPath: () => null,
			read: async () => "",
			on: () => ({}),
			adapter: { exists: async () => false, read: async () => "", write: async () => {} },
		},
		workspace: { on: () => ({}), getLeaf: () => ({ openFile: async () => {} }) },
		metadataCache: { getFileCache: () => ({ frontmatter: {} }), on: () => ({}) },
	} as any;
}

interface Entry {
	path: string;
	createdAt?: string;
	deleted?: boolean;
	renamedTo?: string;
}

/** 支持 getAllEntries 的假后端（SnapshotBackend 才有这个方法）。 */
function srcWithIndex(entries: Entry[]): ChangeSource {
	return {
		type: "snapshot",
		getFileChanges: async () => [],
		getAllEntries: async () =>
			entries.map((e) => ({
				path: e.path,
				createdAt: e.createdAt ?? "",
				currentStatus: "modified" as const,
				deleted: !!e.deleted,
				renamedTo: e.renamedTo,
				versions: [],
			})),
	} as unknown as ChangeSource;
}

/** 不支持 getAllEntries 的后端（如 Git 后端）→ 应降级到 ctime 兜底。 */
function srcWithoutIndex(): ChangeSource {
	return { type: "snapshot", getFileChanges: async () => [] } as unknown as ChangeSource;
}

function mockPlugin(app: any, src: ChangeSource | null) {
	return {
		app,
		changeSource: src,
		staging: {
			load: async () => ({ baselineAt: BASELINE_AT, baseline: {}, excluded: [] }),
			save: async () => {},
		},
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
		  swallow('__tests__/sim-staging-date-mode.test:silent', e)
		}
	}
});

async function openView(app: any, src: ChangeSource | null): Promise<StagingView> {
	const plugin = mockPlugin(app, src);
	const view: any = new StagingView({} as any, plugin);
	view.app = app;
	const content = document.createElement("div");
	content.className = "view-content";
	view.containerEl = document.createElement("div");
	view.contentEl = content;
	view.registerEvent = () => {};
	await view.onOpen();
	opened.push(view as StagingView);
	return view as StagingView;
}

async function flush(times = 5): Promise<void> {
	for (let i = 0; i < times; i++) await Promise.resolve();
	await new Promise((r) => setTimeout(r, 0));
}

function content(v: StagingView): HTMLElement {
	return (v as any).contentEl as HTMLElement;
}
function textOf(v: StagingView): string {
	return content(v).textContent ?? "";
}
function q(v: StagingView, sel: string): HTMLElement | null {
	return content(v).querySelector(sel) as HTMLElement | null;
}
function all(v: StagingView, sel: string): HTMLElement[] {
	return Array.from(content(v).querySelectorAll(sel)) as HTMLElement[];
}
async function switchToDate(v: StagingView): Promise<void> {
	const b = q(v, 'button[data-mode="date"]');
	expect(b).toBeTruthy();
	b!.click();
	await flush();
}

describe("暂存区：一个容器 + 两档切换", () => {
	it("默认按增量：两档按钮都在，且渲染的是增量档控件", async () => {
		const v = await openView(mockApp(), srcWithIndex([]));
		expect(q(v, 'button[data-mode="incremental"]')).toBeTruthy();
		expect(q(v, 'button[data-mode="date"]')).toBeTruthy();
		// 2026-11-02：主 CTA 文案从「导出 ▾」变为「导出」（在头部卡里）
		expect(textOf(v)).toContain("导出");
		expect(all(v, "[data-node-key]")).toHaveLength(0); // 增量档不混进时间树节点
	});

	it("切到按日期：出年月分组，且不再渲染增量档的导出控件", async () => {
		const v = await openView(
			mockApp(),
			srcWithIndex([
				{ path: "笔记/秋.md", createdAt: "2026-09-02T10:00:00.000Z" },
				{ path: "笔记/夏.md", createdAt: "2026-08-15T10:00:00.000Z" },
				{ path: "归档/旧.md", createdAt: "2025-12-30T10:00:00.000Z" },
			]),
		);
		await switchToDate(v);

		expect(textOf(v)).toContain("2026 年");
		expect(textOf(v)).toContain("2025 年");
		expect(textOf(v)).not.toContain("导出 ZIP 增量"); // 两档各走各的分支，状态机不混
		expect(textOf(v)).not.toContain("清空暂存");
	});

	it("默认展开最近一年：其下的月份与文件直接可见，其余年份折叠", async () => {
		const v = await openView(
			mockApp(),
			srcWithIndex([
				{ path: "笔记/秋.md", createdAt: "2026-09-02T10:00:00.000Z" },
				{ path: "归档/旧.md", createdAt: "2025-12-30T10:00:00.000Z" },
			]),
		);
		await switchToDate(v);

		// 2026（首年）展开 → 月份 + 文件都在
		expect(q(v, '[data-node-key="m:2026-09"]')).toBeTruthy();
		expect(q(v, '[data-file-path="笔记/秋.md"]')).toBeTruthy();
		// 2025 折叠 → 只有年份头，没有月份节点，也没有它的文件
		expect(q(v, '[data-node-key="y:2025"]')).toBeTruthy();
		expect(q(v, '[data-node-key="m:2025-12"]')).toBeNull();
		expect(q(v, '[data-file-path="归档/旧.md"]')).toBeNull();
	});

	it("时间来源兜底：没有 getAllEntries 时用 ctime，首次打开就有东西", async () => {
		const v = await openView(
			mockApp([{ path: "新库/甲.md", ctime: NOW - 10 * 86400000 }]),
			srcWithoutIndex(),
		);
		await switchToDate(v);

		expect(textOf(v)).toContain("ctime"); // 口径说明必须摆出来，别让用户以为是空的
		expect(all(v, "[data-node-key^='y:']").length).toBeGreaterThan(0);
		expect(q(v, '[data-file-path="新库/甲.md"]')).toBeTruthy();
	});

	it("快照「首次记录」时间优先于 ctime（同一文件不被重复计入两个来源）", async () => {
		const v = await openView(
			mockApp([{ path: "笔记/乙.md", ctime: NOW }]), // ctime = 今年
			srcWithIndex([{ path: "笔记/乙.md", createdAt: "2025-01-05T10:00:00.000Z" }]), // 索引 = 2025
		);
		await switchToDate(v);

		expect(q(v, '[data-node-key="y:2025"]')).toBeTruthy();
		expect(q(v, '[data-node-key="y:2025"]')!.textContent).toContain("2025");
		expect(all(v, '[data-file-path="笔记/乙.md"]')).toHaveLength(1); // 只出现一次
	});

	it("已删除 / 旧路径不进浏览树", async () => {
		const v = await openView(
			mockApp(),
			srcWithIndex([
				{ path: "已删.md", createdAt: "2026-09-02T10:00:00.000Z", deleted: true },
				{ path: "旧名.md", createdAt: "2026-09-02T10:00:00.000Z", renamedTo: "新名.md" },
				{ path: "新名.md", createdAt: "2026-09-02T10:00:00.000Z" },
			]),
		);
		await switchToDate(v);

		expect(q(v, '[data-file-path="已删.md"]')).toBeNull();
		expect(q(v, '[data-file-path="旧名.md"]')).toBeNull();
		expect(q(v, '[data-file-path="新名.md"]')).toBeTruthy();
	});

	it("拿不到时间的进「未知时间」且恒排最后", async () => {
		const v = await openView(
			mockApp(),
			srcWithIndex([
				{ path: "没有一个日期.md", createdAt: "" },
				{ path: "笔记/秋.md", createdAt: "2026-09-02T10:00:00.000Z" },
			]),
		);
		await switchToDate(v);

		const yearRows = all(v, "[data-node-key^='y:']");
		expect(yearRows.length).toBeGreaterThan(0);
		expect(yearRows[yearRows.length - 1].dataset.nodeKey).toBe("y:未知时间");
		expect(yearRows[yearRows.length - 1].textContent).toContain("未知时间");
	});

	it("按日期档有「日」层级：同日多篇聚在日节点下，默认展开可见", async () => {
		const v = await openView(
			mockApp(),
			srcWithIndex([
				{ path: "a.md", createdAt: "2026-09-02T10:00:00" },
				{ path: "b.md", createdAt: "2026-09-02T12:00:00" },
				{ path: "c.md", createdAt: "2026-09-15T10:00:00" },
			]),
		);
		await switchToDate(v);

		// 9-02 与 9-15 两个日节点（a、b 同日 → 聚到同一日节点）
		const days = all(v, "[data-node-key^='d:']");
		expect(days.length).toBe(2);
		expect(q(v, '[data-node-key="d:2026-09-02"]')).toBeTruthy();
		expect(q(v, '[data-node-key="d:2026-09-15"]')).toBeTruthy();
		// 文件仍默认展开可见（嵌套在日节点下，不是被压平成长条）
		expect(q(v, '[data-file-path="a.md"]')).toBeTruthy();
		expect(q(v, '[data-file-path="b.md"]')).toBeTruthy();
		expect(q(v, '[data-file-path="c.md"]')).toBeTruthy();
	});

	it("点文档条标记当前打开（is-active + 冷热档位 data-heat），与增量档 active 一致", async () => {
		const v = await openView(
			mockApp(),
			srcWithIndex([{ path: "a.md", createdAt: "2026-09-02T10:00:00.000Z" }]),
		);
		await switchToDate(v);
		const row = q(v, '[data-file-path="a.md"]');
		expect(row).toBeTruthy();
		// 每篇文档条都带冷热档位属性（具体档位由真实 mtime 决定，mock 下不可控，只验存在）
		expect(row!.getAttribute("data-heat")).toBeTruthy();
		// 点击前不应是 active
		expect(row!.classList.contains("is-active")).toBe(false);
		row!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		// 重渲后该条带 is-active（当前打开高亮）
		const after = q(v, '[data-file-path="a.md"]');
		expect(after?.classList.contains("is-active")).toBe(true);
	});

	it("点年份真的折叠 / 再点恢复（渲染态变化，不是只改变量）", async () => {
		const v = await openView(
			mockApp(),
			srcWithIndex([{ path: "笔记/秋.md", createdAt: "2026-09-02T10:00:00.000Z" }]),
		);
		await switchToDate(v);
		expect(q(v, '[data-node-key="m:2026-09"]')).toBeTruthy();

		q(v, '[data-node-key="y:2026"]')!.click();
		await flush();
		expect(q(v, '[data-node-key="m:2026-09"]')).toBeNull();
		expect(q(v, '[data-file-path="笔记/秋.md"]')).toBeNull();

		q(v, '[data-node-key="y:2026"]')!.click();
		await flush();
		expect(q(v, '[data-node-key="m:2026-09"]')).toBeTruthy();
		expect(q(v, '[data-file-path="笔记/秋.md"]')).toBeTruthy();
	});
});

/**
 * VC-32 补强（2026-11-14）：旧护栏只断言「按钮 class 存在 + 源码里有遍历」，
 * 这里改成真实行为 —— 点一次折叠必须覆盖年 / 月 / 日全部节点并让文档条消失，
 * 再点一次必须全部复原。数字用 dateTree 实际节点数算，不写死。
 */
describe("按日期档「折叠全部 / 展开全部」是真实总控", () => {
	it("一次折叠覆盖年 / 月 / 日全部节点，再点一次全部复原", async () => {
		const v = await openView(
			mockApp(),
			srcWithIndex([
				{ path: "笔记/秋.md", createdAt: "2026-09-02T10:00:00.000Z" },
				{ path: "笔记/冬.md", createdAt: "2026-11-05T10:00:00.000Z" },
			]),
		);
		await switchToDate(v);
		const anyV = v as any;

		expect(q(v, '[data-node-key="y:2026"]')).toBeTruthy();
		expect(q(v, '[data-node-key="m:2026-09"]')).toBeTruthy();
		expect(q(v, '[data-file-path="笔记/秋.md"]')).toBeTruthy();

		// 期望值按真实日期树算：每年 + 每月 + 每个日节点
		const totalNodes = anyV.dateTree.reduce(
			(n: number, y: any) =>
				n + 1 + y.months.reduce((m: number, mo: any) => m + 1 + (mo.days?.length ?? 0), 0),
			0,
		);
		expect(totalNodes).toBeGreaterThan(0);

		anyV.toggleDateAll();
		await flush();
		expect(anyV.dateAllCollapsed()).toBe(true);
		expect(anyV.dateCollapsed.size).toBe(totalNodes);
		expect(q(v, '[data-file-path="笔记/秋.md"]')).toBeNull();
		expect(q(v, '[data-node-key="m:2026-09"]')).toBeNull();

		anyV.toggleDateAll();
		await flush();
		expect(anyV.dateAllCollapsed()).toBe(false);
		expect(anyV.dateCollapsed.size).toBe(0);
		expect(q(v, '[data-file-path="笔记/秋.md"]')).toBeTruthy();
	});
});
