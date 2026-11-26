/**
 * @jest-environment jsdom
 */

/**
 * 变更详情弹窗（文件历史 / 版本差）· 按钮收敛护栏（2026-10-29 · BH-06）
 * ------------------------------------------------------------------
 * 用户原话：「按钮需要收敛，看起来这是个通用的模态页面，似乎是文件 diff 的
 * 按钮太多了需要收敛」。
 * 原来操作区一次排 10 颗按钮：内联/并排/仅差异/上一处/下一处/对比当前文件/
 * 查看全文/打开笔记/恢复此版本/忽略此变更。
 * 现在可见 6 个：视图下拉 + 导航 2 + 查看全文 + 打开笔记 + 「⋯」。
 * 这里钉死：
 *   ① 可见按钮 ≤ 6（收敛的量化线，防回潮）
 *   ② 低频/危险动作不在可见区，只在「⋯」菜单里
 *   ③ 视图切换合成一个下拉，菜单里 3 项且当前项 checked
 */
import { Menu } from "obsidian";
import { polyfillDom } from "./_sim-dom";
import { FileHistoryModal } from "../ui/file-history-modal";
import type { ChangeSource, FileVersion } from "../models";

polyfillDom();

function mockApp(): any {
	const files: any[] = [
		{ path: "库/note-0.md", basename: "note-0", extension: "md", __text: "内容" },
	];
	const byPath = new Map(files.map((f) => [f.path, f]));
	return {
		vault: {
			getMarkdownFiles: () => files,
			getAbstractFileByPath: (p: string) => byPath.get(p) ?? null,
			cachedRead: async (f: any) => f?.__text ?? "",
			getFiles: () => files,
			adapter: { exists: async () => false, read: async () => "", write: async () => {} },
			on: () => ({}),
			trigger: () => {},
		},
		workspace: { on: () => ({}), trigger: () => {}, getLeaf: () => ({ openFile: async () => {} }) },
		metadataCache: { getFileCache: () => ({ frontmatter: {} }), on: () => ({}) },
	} as any;
}

const VERSIONS: FileVersion[] = [
	{
		ref: "abcdef1234",
		versionNo: 3,
		timestamp: "2026-09-15T10:00:00",
		addedLines: 39,
		removedLines: 2,
		words: 19526,
	},
] as FileVersion[];

function mkSrc(): ChangeSource {
	return {
		type: "snapshot",
		getFileHistory: async (p: string) => ({
			path: p,
			currentStatus: "modified" as const,
			versions: VERSIONS,
		}),
		getFileContent: async () => "内容",
		ignoreVersion: async () => {},
	} as unknown as ChangeSource;
}

async function openHistory(): Promise<HTMLElement> {
	const app = mockApp();
	const m: any = new (FileHistoryModal as any)(
		app,
		mkSrc(),
		"库/note-0.md",
		{ subscribe: () => () => {}, refresh: async () => {} } as any,
		undefined,
		{ app, settings: {} } as any,
	);
	m.contentEl = document.createElement("div");
	m.modalEl = document.createElement("div");
	m.titleEl = document.createElement("div");
	m.app = app;
	m.close = () => {};
	m.open = () => {};
	await m.onOpen();
	return m.contentEl as HTMLElement;
}

function menuTitles(): string[] {
	const menu: any = (Menu as any).__last;
	return (menu?.items ?? []).map((i: any) => String(i.title));
}

describe("变更详情弹窗 · 按钮收敛（BH-06）", () => {
	it("可见按钮 ≤ 6，低频/危险动作已收进「⋯」", async () => {
		const content = await openHistory();
		const actions = content.querySelector(".vc-version-actions") as HTMLElement;
		expect(actions).toBeTruthy();

		const visible = Array.from(actions.querySelectorAll("button")).map(
			(b) => (b.textContent ?? "").trim(),
		);
		// ① 收敛的量化线
		expect(visible.length).toBeLessThanOrEqual(6);
		// ② 低频/危险动作不在可见区
		expect(visible.join("|")).not.toContain("对比当前文件");
		expect(visible.join("|")).not.toContain("恢复此版本");
		expect(visible.join("|")).not.toContain("忽略此变更");
		// 高频与导航仍在可见区
		expect(visible.join("|")).toContain("查看全文");
		expect(visible.join("|")).toContain("打开笔记");
		expect(visible.join("|")).toContain("上一处");
		expect(visible.join("|")).toContain("下一处");
		// 「⋯」存在且有无障碍标签
		const more = actions.querySelector(".vc-more-btn") as HTMLElement;
		expect(more).toBeTruthy();
		expect(more.getAttribute("aria-label")).toBe("更多操作");
	});

	it("「⋯」菜单里装着对比当前文件 / 忽略此变更 / 恢复此版本", async () => {
		const content = await openHistory();
		const more = content.querySelector(".vc-more-btn") as HTMLElement;
		(Menu as any).__last = undefined;

		more.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 10, clientY: 20 }));

		const titles = menuTitles();
		expect(titles.join("|")).toContain("对比当前文件");
		expect(titles.join("|")).toContain("忽略此变更");
		expect(titles.join("|")).toContain("恢复此版本");
	});

	it("视图切换合成为一个下拉，菜单 3 项且当前项 checked", async () => {
		const content = await openHistory();
		const viewBtn = content.querySelector(".vc-view-mode-btn") as HTMLElement;
		expect(viewBtn).toBeTruthy();
		expect((viewBtn.textContent ?? "").trim()).toBe("视图：仅差异");

		(Menu as any).__last = undefined;
		viewBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 10, clientY: 20 }));

		const menu: any = (Menu as any).__last;
		expect(menu.items.map((i: any) => i.title)).toEqual(["内联", "并排", "仅差异"]);
		expect(menu.items.map((i: any) => i.checked)).toEqual([false, false, true]);
	});
});
