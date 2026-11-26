/**
 * @jest-environment jsdom
 */

/**
 * S5 · 增量导出两条护栏（2026-10-29）
 *
 *  BH-27「时间线看不到导出了哪些文件」：导出记录行现在可就地展开文件明细
 *        （数据来自记录里的 files 快照，不解压归档、不怕归档被清理）。
 *        旧记录没有 files 时给明确提示，而不是静默无反应。
 *  BH-26 导出记录详情页：有 files 时直接渲染快照清单（不弹「读取归档内容…」、不等 15s 超时）。
 */

import { polyfillDom } from "./_sim-dom";
import { StagingView } from "../views/staging-view";
import { ExportRecordsModal } from "../ui/export-records-modal";
import type { ExportRecord } from "../ui/export-zip";
import type { ChangeSource } from "../models";
import { swallow } from '../core/swallow'

polyfillDom();

const DAY = 86400000;
const NOW = Date.now();
const BASELINE_AT = new Date(NOW - 3 * DAY).toISOString();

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

const emptySrc = {
	type: "snapshot",
	getFileChanges: async () => [],
	getFileHistory: async (p: string) => ({ path: p, currentStatus: "modified", versions: [] }),
} as unknown as ChangeSource;

const opened: StagingView[] = [];
afterEach(() => {
	for (const v of opened.splice(0)) {
		try {
			void v.onClose();
		} catch (e) {
		  /* 清理失败不影响断言 */
		  swallow('__tests__/s5-export-timeline.test:silent', e)
		}
	}
});

async function openView(records: ExportRecord[]): Promise<any> {
	const plugin: any = {
		app: mockApp(),
		changeSource: emptySrc,
		staging: { load: async () => ({ baselineAt: BASELINE_AT, baseline: {}, excluded: [] }), save: async () => {} },
		settings: { exportDir: "测试导出", maxExportZips: 5, logExportToLog: false, logDeletedFiles: false },
		exportHistory: { getAll: () => records },
		recordExport: async () => {},
	};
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
	opened.push(view);
	return view;
}

const today = (() => {
	const d = new Date();
	const p = (x: number): string => String(x).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
})();

const recWithFiles: ExportRecord = {
	at: new Date(NOW).toISOString(),
	from: "2026-10-01",
	to: today,
	count: 2,
	operator: "手动",
	format: "zip",
	archivePath: "测试导出/2026-10-29.zip",
	files: [
		{ path: "笔记/甲.md", versionNo: 3 },
		{ path: "笔记/乙.md", versionNo: 1 },
	],
} as ExportRecord;

const recWithoutFiles: ExportRecord = {
	at: new Date(NOW - DAY).toISOString(),
	from: "2026-09-01",
	to: "2026-09-30",
	count: 5,
	operator: "手动",
	format: "zip",
	archivePath: "测试导出/2026-09-30.zip",
} as ExportRecord;

/** 时间轴若默认收起，先点开（按钮文案含「时间轴」或直接找组头）。 */
function expandTimelineIfNeeded(v: any): void {
	if (v.contentEl.querySelector(".vc-staging-tl-row")) return;
	const btn = Array.from(v.contentEl.querySelectorAll<HTMLElement>("button")).find((b) =>
		/时间轴|展开/.test(b.textContent ?? ""),
	);
	btn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

describe("S5 · 增量导出时间线", () => {
	it("BH-27 点导出记录行就地展开文件明细，再点收起", async () => {
		const v = await openView([recWithFiles]);
		expandTimelineIfNeeded(v);
		const row = v.contentEl.querySelector<HTMLElement>(".vc-staging-tl-row");
		expect(row).toBeTruthy();
		// 默认不展示明细
		expect(v.contentEl.textContent).not.toContain("笔记/甲.md");

		row!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(v.contentEl.textContent).toContain("笔记/甲.md");
		expect(v.contentEl.textContent).toContain("v3");

		// 再点一次收起
		v.contentEl
			.querySelector<HTMLElement>(".vc-staging-tl-row")!
			.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(v.contentEl.textContent).not.toContain("笔记/甲.md");
	});

	it("BH-27 旧记录（无 files）展开时给明确提示，而不是静默无反应", async () => {
		const v = await openView([recWithoutFiles]);
		expandTimelineIfNeeded(v);
		const row = v.contentEl.querySelector<HTMLElement>(".vc-staging-tl-row");
		expect(row).toBeTruthy();
		row!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(v.contentEl.textContent).toContain("没有文件明细");
	});

	it("BH-26 详情页优先用记录快照（不出现「读取归档内容…」）", async () => {
		const modal: any = Object.create(ExportRecordsModal.prototype);
		modal.app = mockApp();
		modal.records = [recWithFiles];
		modal.closed = false;
		modal.bodyEl = document.createElement("div");
		await modal.openDetail(recWithFiles);

		expect(modal.bodyEl.textContent).toContain("记录快照");
		expect(modal.bodyEl.textContent).toContain("笔记/乙.md");
		expect(modal.bodyEl.querySelector(".vc-er-loading")).toBeNull();
		expect(modal.bodyEl.querySelectorAll(".vc-er-file-row")).toHaveLength(2);
	});
});
