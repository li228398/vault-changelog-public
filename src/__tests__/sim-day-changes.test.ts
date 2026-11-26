/**
 * @jest-environment jsdom
 */

/**
 * 日历「当日变动」下钻：模态渲染契约 + 小点取色规则
 * ------------------------------------------------------------------
 * 覆盖用户明确要求的行为：
 *   - 条目两行式：上行文档名（可换行）、下行状态 + 总字数 / 当日变动字数 + Vn
 *   - 新增 / 删除文件也要出现
 *   - 点击条目 → 打开该文件「当日那次变动」的版本（联动 initialRef）
 *   - 未提交（ref=WORKING，如今日尚无稳定版本）→ 不提供打开、不显示 Vn
 *   - dominantStatus：小点取当日「最多」的状态，并列时按 删除>新增>变动>改名
 */

import { polyfillDom } from "./_sim-dom";
import { DayChangesModal } from "../ui/day-changes-modal";
import { FileHistoryModal } from "../ui/file-history-modal";
import { dominantStatus } from "../views/calendar-view";
import type { ChangeSource, ChangeStatus, FileChange } from "../models";

polyfillDom();

function ch(over: Partial<FileChange> & { path: string }): FileChange {
	return {
		status: "modified",
		addedLines: 1,
		removedLines: 1,
		netWords: 0,
		timestamp: "2026-09-03T10:00:00",
		ref: "r1",
		versionNo: 1,
		...over,
	};
}

function mockApp() {
	const store = new Map<string, string>();
	return {
		vault: {
			adapter: {
				exists: async () => false,
				read: async (p: string) => store.get(p) ?? "",
				write: async (p: string, c: string) => void store.set(p, c),
				mkdir: async () => {},
				list: async () => ({ files: [], folders: [] }),
				stat: async () => ({ size: 0, ctime: 0, mtime: 0, type: "file" }),
			},
			getAbstractFileByPath: () => null,
			getMarkdownFiles: () => [],
			getFiles: () => [],
			on: () => ({}),
			trigger: () => {},
			process: async () => {},
		},
		workspace: { on: () => ({}), trigger: () => {}, getLeaf: () => ({ openFile: async () => {} }) },
		metadataCache: { getFileCache: () => ({ frontmatter: {} }), on: () => ({}) },
	} as any;
}

/** 打开模态：补齐 Obsidian Modal 注入的运行时字段（shim 的 Modal 是空类）。 */
async function openModal(ModalClass: any, app: any, ...rest: any[]) {
	const m = new ModalClass(app, ...rest);
	const content = document.createElement("div");
	(m as any).contentEl = content;
	(m as any).modalEl = document.createElement("div");
	(m as any).titleEl = document.createElement("div");
	(m as any).close = () => {};
	(m as any).open = () => {};
	await m.onOpen();
	// onOpen 内是 `void this.refresh()`（月 / 上月 / 当日 三次取数），多等几个 tick 让列表渲染出来
	await flush();
	return { modal: m, content };
}

/** 让出若干个 macrotask（refresh 里有 3–4 个 await）。 */
async function flush(times = 5): Promise<void> {
	for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
}

function pluginWith(app: any, changes: FileChange[]) {
	return {
		app,
		store: { refresh: async () => {} },
		changeSource: {
			type: "snapshot",
			getFileChanges: async () => changes,
			getMonthEntries: async () => [],
			// 行内展开差异用：一个前一天的历史版本 + 两段不同内容（保证一定有差异行）
			getFileHistory: async (p: string) => ({
				path: p,
				currentStatus: "modified",
				versions: [
					{ ref: "r0", versionNo: 0, timestamp: "2026-09-01T09:00:00", words: 3 },
					{ ref: "r9", versionNo: 1, timestamp: "2026-09-03T10:00:00", words: 4 },
				],
			}),
			getFileContent: async (ref: string) => (ref === "r9" ? "新的一行" : "旧的一行"),
		} as unknown as ChangeSource,
	} as any;
}

const DAY = "2026-09-03";

describe("当日变动下钻：dominantStatus（小点取色）", () => {
	it("取数量最多的状态", () => {
		expect(dominantStatus(new Map<ChangeStatus, number>([["modified", 3], ["deleted", 1]]))).toBe("modified");
	});

	it("并列时按 删除 > 新增 > 变动 > 改名", () => {
		expect(
			dominantStatus(new Map<ChangeStatus, number>([["added", 2], ["deleted", 2]])),
		).toBe("deleted");
		expect(
			dominantStatus(new Map<ChangeStatus, number>([["modified", 1], ["added", 1]])),
		).toBe("added");
		expect(
			dominantStatus(new Map<ChangeStatus, number>([["renamed", 5], ["modified", 5]])),
		).toBe("modified");
	});

	it("无数据返回 null（不猜颜色）", () => {
		expect(dominantStatus(new Map())).toBeNull();
		expect(dominantStatus(new Map([["added", 0]]))).toBeNull();
	});
});

describe("当日变动下钻：模态渲染与跳转契约", () => {
	it("混合状态：新增/删除/变动都出现，汇总含计数", async () => {
		const app = mockApp();
		const changes = [
			ch({ path: "a.md", status: "modified", netWords: 120, words: 900 }),
			ch({ path: "b.md", status: "added", netWords: 300, words: 300 }),
			ch({ path: "c.md", status: "deleted", netWords: -80, words: 80 }),
		];
		const { content } = await openModal(DayChangesModal, app, pluginWith(app, changes), DAY);
		const text = content.textContent ?? "";
		expect(text).toContain("a.md");
		expect(text).toContain("b.md");
		expect(text).toContain("c.md");
		expect(text).toContain("共 3 个文件");
		expect(text).toContain("新增 1");
		expect(text).toContain("删除 1");
		// 无 NaN / undefined 泄漏
		expect(text).not.toContain("NaN");
		expect(text).not.toContain("undefined");
		expect(content.querySelectorAll(".vc-daychg-row").length).toBe(3);
	});

	it("同组内相邻文档之间加分割线；组边界与末尾不留悬空线", async () => {
		const app = mockApp();
		const changes = [
			ch({ path: "a.md", status: "added", netWords: 300, words: 300 }),
			ch({ path: "b.md", status: "added", netWords: 200, words: 200 }),
			ch({ path: "c.md", status: "added", netWords: 100, words: 100 }),
			ch({ path: "d.md", status: "deleted", netWords: -10, words: 10 }),
		];
		const { content } = await openModal(DayChangesModal, app, pluginWith(app, changes), DAY);
		expect(content.querySelectorAll(".vc-daychg-row").length).toBe(4);
		// 新增组 3 条 → 2 条线；删除组只有 1 条 → 0 条；组间由「删除」小标题分隔
		expect(content.querySelectorAll(".vc-daychg-divider").length).toBe(2);

		const dv = content.querySelector(".vc-daychg-divider") as HTMLElement;
		expect(dv.className).toBe("vc-daychg-divider");
		expect(dv.style.height).toBe("1px");
		expect(dv.style.margin).toBe("5px 2px");
		// 装饰性元素，不该被读屏念出来
		expect(dv.getAttribute("aria-hidden")).toBe("true");
		// 行本身不再自带下边距：间距交给分割线 / 分组小标题，否则线两侧空隙偏心
		// 注：cssstyle 会把 "0" 归一化成 "0px"，断言以归一化结果为准
		expect((content.querySelector(".vc-daychg-row") as HTMLElement).style.margin).toBe("0px");
		// 注：线的颜色走 var(--background-modifier-border)，jsdom 的 CSSOM 会拒收
		// 「内联声明里的 var()」，无法在此断言；颜色由 styles.css 的 .vc-daychg-divider 兜底。
	});

	it("稳定版本条目：点行只展开差异，跳转是独立的「↗」按钮", async () => {
		const app = mockApp();
		const changes = [ch({ path: "a.md", status: "modified", ref: "r9", versionNo: 9 })];
		const { content } = await openModal(DayChangesModal, app, pluginWith(app, changes), DAY);
		const row = content.querySelector(".vc-daychg-row") as HTMLElement;
		expect(row.classList.contains("is-openable")).toBe(true);
		expect(content.textContent).toContain("V9");

		const spy = jest.spyOn(FileHistoryModal.prototype as any, "open").mockImplementation(() => {});

		// ① 点行 = 原地展开，不跳走
		row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		await flush();
		expect(spy).not.toHaveBeenCalled();
		const detail = content.querySelector(".vc-daychg-detail") as HTMLElement;
		expect(detail).toBeTruthy();
		expect(detail.style.display).toBe("block");
		// 行内是「仅差异」：出现过 + / - 行
		expect(detail.querySelectorAll(".vc-diff-line").length).toBeGreaterThan(0);
		// 必须写明「拿谁和谁比」：用户看不到 ref，只能靠版本号 + 时间认
		expect(detail.querySelector(".vc-diff-note")?.textContent).toContain("对比：");
		expect(detail.querySelector(".vc-diff-note")?.textContent).toContain("V0");

		// ② 再点一次 = 收起
		row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		await flush();
		expect(detail.style.display).toBe("none");

		// ③ 点「↗」才跳转，并带上当日 ref（联动定位，而不是打开最新版）
		const open = content.querySelector(".vc-daychg-open") as HTMLElement;
		expect(open).toBeTruthy();
		open.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(spy).toHaveBeenCalledTimes(1);
		expect((spy.mock.instances[0] as any).initialRef).toBe("r9");
		spy.mockRestore();
	});

	it("同日同文件多条记录：按「当天累计」口径对比，并标明改动次数", async () => {
		const app = mockApp();
		const changes = [
			ch({ path: "a.md", status: "modified", ref: "r9", versionNo: 9, timestamp: "2026-09-03T09:00:00" }),
			ch({ path: "a.md", status: "modified", ref: "r9", versionNo: 9, timestamp: "2026-09-03T10:00:00" }),
		];
		const { content } = await openModal(DayChangesModal, app, pluginWith(app, changes), DAY);
		// 合并成一行
		expect(content.querySelectorAll(".vc-daychg-row").length).toBe(1);
		(content.querySelector(".vc-daychg-row") as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
		await flush();
		const note = content.querySelector(".vc-daychg-detail .vc-diff-note")?.textContent ?? "";
		expect(note).toContain("对比：");
		expect(note).toContain("当天累计 2 次改动");
	});

	it("顶部内联当日日报（不再是「查看当日日报」按钮）", async () => {
		const app = mockApp();
		const changes = [ch({ path: "a.md", status: "modified", ref: "r9", versionNo: 9 })];
		const { content } = await openModal(DayChangesModal, app, pluginWith(app, changes), DAY);
		expect(content.querySelector(".vc-daychg-report")).toBeTruthy();
		expect(content.querySelector(".vc-report-headline")).toBeTruthy();
		expect(content.textContent).not.toContain("查看当日日报");
	});

	it("未提交条目（如今日尚无稳定版本）：不可打开、不显示 Vn、标注未提交", async () => {
		const app = mockApp();
		const changes = [ch({ path: "w.md", status: "modified", ref: "WORKING", versionNo: 12 })];
		const { content } = await openModal(DayChangesModal, app, pluginWith(app, changes), DAY);
		const row = content.querySelector(".vc-daychg-row") as HTMLElement;
		expect(row.classList.contains("is-openable")).toBe(false);
		expect(content.textContent).toContain("未提交");
		expect(content.textContent).not.toContain("V12"); // 无稳定版本 → 不展示版本号
		// 未提交没有稳定 ref，不给「↗」跳转按钮（但行仍可展开看差异）
		expect(content.querySelector(".vc-daychg-open")).toBeNull();

		const spy = jest.spyOn(FileHistoryModal.prototype as any, "open").mockImplementation(() => {});
		row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(spy).not.toHaveBeenCalled();
		spy.mockRestore();
	});

	it("两行式结构：上行名可换行、下行含总数与当日变动字数", async () => {
		const app = mockApp();
		const changes = [ch({ path: "很长的目录名/很长的文档名（含空格）x.md", netWords: 120, words: 1234 })];
		const { content } = await openModal(DayChangesModal, app, pluginWith(app, changes), DAY);
		const name = content.querySelector(".vc-daychg-name") as HTMLElement;
		expect(name).toBeTruthy();
		// 允许换行：不能是单行省略
		expect(name.style.whiteSpace).toBe("normal");
		expect(name.textContent).toBe("很长的目录名/很长的文档名（含空格）x.md");
		const stats = content.querySelector(".vc-daychg-stats") as HTMLElement;
		// 总字数走 fmtCount（>1000 会缩写成 1.23k），断言用其真实输出格式
		expect(stats.textContent).toContain("总 1.23k 字");
		expect(stats.textContent).toContain("当日 +120 字");
	});

	it("空日：不崩，给出空态", async () => {
		const app = mockApp();
		const { content } = await openModal(DayChangesModal, app, pluginWith(app, []), DAY);
		expect(content.textContent).toContain("这一天没有变动记录");
	});

	it("后端未就绪：优雅降级不崩", async () => {
		const app = mockApp();
		const { content } = await openModal(DayChangesModal, app, { store: {}, changeSource: null }, DAY);
		expect(content.textContent).toContain("后端未就绪");
	});
});
