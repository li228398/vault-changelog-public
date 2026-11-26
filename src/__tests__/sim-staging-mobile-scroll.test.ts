/**
 * @jest-environment jsdom
 */

/**
 * 暂存区「移动端不能下滑」的护栏。
 *
 * 契约：桌面用「固定高 + 内层列表滚动 + 固定底栏」（git-index 语义）；
 * 但窄屏下这套会把顶部汇总/筛选占满高度，根容器 height:100% + overflow:hidden
 * 让内层列表只剩一条高度 → 滑不动也看不全。
 * 移动端必须让整列随 Obsidian 的 .view-content 流式滚动（对齐 .vc-search-view 范式）。
 *
 * jsdom 没有真实排版/滚动，测不出「能不能滑」，故用
 * 「布局容器的类名契约 + styles.css 移动端覆写存在且在 @media 内」双重断言锁死结构：
 * 一旦有人删掉类名或把覆写挪出 @media，这里立刻红。
 */

import * as fs from "fs";
import * as path from "path";
import { polyfillDom } from "./_sim-dom";
import { StagingView } from "../views/staging-view";
import type { ChangeSource } from "../models";
import { swallow } from '../core/swallow'

polyfillDom();

const NOW = Date.now();

function mockApp() {
	return {
		vault: {
			getMarkdownFiles: () => [],
			getAbstractFileByPath: () => null,
			read: async () => "",
			on: () => ({}),
			adapter: { exists: async () => false, read: async () => "", write: async () => {} },
		},
		workspace: { on: () => ({}), getLeaf: () => ({ openFile: async () => {} }) },
		metadataCache: { getFileCache: () => ({ frontmatter: {} }), on: () => ({}) },
	} as any;
}

function mockPlugin(app: any, src: ChangeSource | null) {
	return {
		app,
		changeSource: src,
		staging: {
			load: async () => ({
				baselineAt: new Date(NOW - 86400000).toISOString(),
				baseline: {},
				excluded: [],
			}),
			save: async () => {},
		},
		settings: { exportDir: "测试导出", maxExportZips: 5, logExportToLog: false, logDeletedFiles: false },
		recordExport: async () => {},
	} as any;
}

/** 支持 getAllEntries 的假后端（按日期档走索引分支）。 */
function srcWithIndex(): ChangeSource {
	return {
		type: "snapshot",
		getFileChanges: async () => [],
		getAllEntries: async () => [],
	} as unknown as ChangeSource;
}

const opened: StagingView[] = [];
afterEach(() => {
	for (const v of opened.splice(0)) {
		try {
			void v.onClose();
		} catch (e) {
		  /* 清理失败不影响断言 */
		  swallow('__tests__/sim-staging-mobile-scroll.test:silent', e)
		}
	}
});

async function openView(src: ChangeSource | null): Promise<StagingView> {
	const app = mockApp();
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

function contentOf(v: StagingView): HTMLElement {
	return (v as any).contentEl as HTMLElement;
}

describe("暂存区：移动端整列流式滚动", () => {
	it("按增量档：布局容器都带可被 @media 覆写的类名", async () => {
		const v = await openView(srcWithIndex());
		const c = contentOf(v);
		expect(c.querySelector(".vc-staging-root")).toBeTruthy();
		expect(c.querySelector(".vc-staging-scroll")).toBeTruthy(); // 内层列表
		expect(c.querySelector(".vc-staging-summary")).toBeTruthy();
		expect(c.querySelector(".vc-staging-toolbar")).toBeTruthy();
		expect(c.querySelector(".vc-staging-foot")).toBeTruthy();
	});

	it("按日期档：滚动区同样带 vc-staging-scroll", async () => {
		const v = await openView(srcWithIndex());
		const c = contentOf(v);
		const dateBtn = c.querySelector('button[data-mode="date"]') as HTMLElement;
		expect(dateBtn).toBeTruthy();
		dateBtn.click();
		await flush();
		expect(c.querySelector(".vc-staging-root")).toBeTruthy();
		expect(c.querySelector(".vc-staging-scroll")).toBeTruthy();
	});

	it("styles.css 在 ≤640px 让暂存区整列滚动（!important 压过内联布局）", () => {
		const css = fs.readFileSync(path.join(__dirname, "../styles.css"), "utf8");
		expect(css).toMatch(/\.vc-staging-root\s*\{[^}]*height:\s*auto\s*!important/);
		expect(css).toMatch(/\.vc-staging-root\s*\{[^}]*overflow:\s*visible\s*!important/);
		expect(css).toMatch(/\.vc-staging-scroll\s*\{[^}]*flex:\s*0 0 auto\s*!important/);
		expect(css).toMatch(/\.vc-staging-scroll\s*\{[^}]*overflow-y:\s*visible\s*!important/);
		// 覆写必须落在 @media(max-width:640px) 内，否则会污染桌面端布局
		const idx = css.indexOf(".vc-staging-root");
		expect(idx).toBeGreaterThan(-1);
		expect(css.lastIndexOf("@media (max-width: 640px)", idx)).toBeGreaterThan(-1);
	});
});
