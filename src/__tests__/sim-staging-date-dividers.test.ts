/**
 * @jest-environment jsdom
 */

/**
 * 暂存区增量档：模糊日期分割线护栏（用户 2026-10-09）。
 *
 * 契约要点：
 *  ① 分桶口径：按**本地**日历日切 —— 今天 / 昨天 / 一周内（2~6 天）/ 一个月内（7~29 天）/ 一个月前；
 *  ② 解析失败的时间沉底「一个月前」，未来的时间归「今天」（容钟差）；
 *  ③ 仅「最新优先」排序插分割线；组内第一条也要有（每组开头都有，不只是跨桶时）；
 *  ④ 分割线带桶内计数（如「一周内（3）」）。
 */

import { polyfillDom } from "./_sim-dom";
import { StagingView, stagingDateBucket, STAGING_DATE_BUCKETS } from "../views/staging-view";
import type { ChangeSource } from "../models";

polyfillDom();

const NOW = Date.now();
const DAY = 86400000;
const iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString();

describe("stagingDateBucket：模糊日期分桶", () => {
	// 用固定 now，避免零点附近跑测试时翻转
	const now = new Date(2026, 9, 9, 15, 0, 0).getTime(); // 2026-10-09 15:00 本地

	it("今天 / 昨天 / 一周内 / 一个月内 / 一个月前 各归各桶", () => {
		expect(stagingDateBucket(new Date(2026, 9, 9, 0, 0, 30).toISOString(), now)).toBe("today");
		expect(stagingDateBucket(new Date(2026, 9, 8, 23, 0, 0).toISOString(), now)).toBe("yesterday");
		expect(stagingDateBucket(new Date(2026, 9, 4, 12, 0, 0).toISOString(), now)).toBe("week"); // 5 天前
		expect(stagingDateBucket(new Date(2026, 8, 30).toISOString(), now)).toBe("month"); // 9 天前
		expect(stagingDateBucket(new Date(2026, 8, 15).toISOString(), now)).toBe("month"); // 24 天前
		expect(stagingDateBucket(new Date(2026, 7, 1).toISOString(), now)).toBe("older"); // 两个多月前
	});

	it("非法时间沉底、未来时间归今天（容钟差）", () => {
		expect(stagingDateBucket("not-a-date", now)).toBe("older");
		expect(stagingDateBucket(new Date(now + 60_000).toISOString(), now)).toBe("today");
	});

	it("桶顺序：新 → 旧，labels 齐全", () => {
		expect(STAGING_DATE_BUCKETS.map((b) => b.label)).toEqual([
			"今天", "昨天", "一周内", "一个月内", "一个月前",
		]);
	});
});

// ── 渲染层：分割线真的插进列表 ─────────────────────────────────

interface Row {
	path: string;
	timestamp: string;
}

/** 假后端：按月份前缀过滤返回变动（status 必须给，分组按状态过滤）。 */
function srcWithRows(rows: Row[]): ChangeSource {
	return {
		type: "snapshot",
		getFileChanges: async ({ month }: { month: string }) =>
			rows
				.filter((r) => r.timestamp.startsWith(month))
				.map((r) => ({
					path: r.path,
					status: "modified" as const,
					addedLines: 0,
					removedLines: 0,
					timestamp: r.timestamp,
					ref: "test",
				})),
	} as unknown as ChangeSource;
}

function mockApp() {
	return {
		vault: {
			getMarkdownFiles: () => [],
			getAbstractFileByPath: () => null,
			on: () => ({}),
		},
		workspace: { on: () => ({}), getLeaf: () => ({ openFile: async () => {} }) },
		metadataCache: { on: () => ({}) },
	} as any;
}

function mockPlugin(src: ChangeSource) {
	return {
		app: mockApp(),
		changeSource: src,
		staging: {
			// 基线 40 天前：让「一个月前」桶的变动也能进暂存区
			load: async () => ({ baselineAt: iso(40 * DAY), baseline: {}, excluded: [] }),
			save: async () => {},
		},
		settings: { exportDir: "测试导出", maxExportZips: 5, logExportToLog: false, logDeletedFiles: false },
		recordExport: async () => {},
	} as any;
}

async function openView(rows: Row[]): Promise<StagingView> {
	const plugin = mockPlugin(srcWithRows(rows));
	const view: any = new StagingView({} as any, plugin);
	view.app = plugin.app;
	const content = document.createElement("div");
	content.className = "view-content";
	view.containerEl = document.createElement("div");
	view.contentEl = content;
	view.registerEvent = () => {};
	await view.onOpen();
	// 等异步 loadData + 渲染完成
	for (let i = 0; i < 5; i++) await Promise.resolve();
	await new Promise((r) => setTimeout(r, 0));
	return view as StagingView;
}

function text(v: StagingView): string {
	return ((v as any).contentEl as HTMLElement).textContent ?? "";
}

describe("暂存区增量档：模糊日期分割线", () => {
	it("最新优先排序：五个桶各出一条分割线，且带计数", async () => {
		const v = await openView([
			{ path: "a.md", timestamp: iso(0) }, // 今天
			{ path: "b.md", timestamp: iso(1 * DAY) }, // 昨天
			{ path: "c.md", timestamp: iso(3 * DAY) }, // 一周内
			{ path: "d1.md", timestamp: iso(10 * DAY) }, // 一个月内
			{ path: "d2.md", timestamp: iso(20 * DAY) }, // 一个月内
			{ path: "e.md", timestamp: iso(35 * DAY) }, // 一个月前
		]);
		const t = text(v);
		expect(t).toContain("今天（1）");
		expect(t).toContain("昨天（1）");
		expect(t).toContain("一周内（1）");
		expect(t).toContain("一个月内（2）");
		expect(t).toContain("一个月前（1）");
	});

	it("非时间排序（按路径）：不插分割线，避免时间乱序时反复回跳", async () => {
		const v = await openView([
			{ path: "a.md", timestamp: iso(0) },
			{ path: "b.md", timestamp: iso(10 * DAY) },
		]);
		(v as any).sort = "path-asc";
		(v as any).renderListInner();
		const t = text(v);
		expect(t).not.toContain("今天（");
		expect(t).not.toContain("一个月内（");
	});
});
