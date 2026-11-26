/**
 * @jest-environment jsdom
 */
/**
 * 未完成笔记 · 顶部两个「清理」分区（2026-11-01 用户新增诉求）
 * ---------------------------------------------------------------
 * ③ 待废弃：frontmatter 里标了「待废弃 / 废弃 / 待删除」（任意属性名）
 * ④ 空文件：0 字节或无正文
 *
 * 锁的契约（都是"会导致用错"的点）：
 *  - 有内容才渲染；0 篇时不留空标题（否则每次都要读一遍空分区）
 *  - 默认折叠（侧栏高度要留给写作），点组头能展开
 *  - 一篇只进一个分区（既空又标待废弃 → 只进「待废弃」，不重复出现）
 *  - 不受筛选下拉影响（筛选是写作视角，这两个是清理视角）
 */

import { polyfillDom } from "./_sim-dom";
import {
	IncompleteNotesView,
	SECTION_DEPRECATED,
	SECTION_EMPTY_FILES,
} from "../views/incomplete-notes-view";

polyfillDom();

const EMPTY_SUMMARY = {
	total: 0, done: 0, recentDone: 0, incomplete: 0,
	excluded: 0, ignored: 0, avgProgress: 0, pendingWords: 0,
};

interface StatOver {
	words?: number;
	deprecated?: boolean;
	empty?: boolean;
	excluded?: boolean;
	ignored?: boolean;
	size?: number;
}

function stat(path: string, over: StatOver = {}) {
	const basename = path.replace(/^.*\//, "").replace(/\.md$/, "");
	return {
		file: { path, basename, stat: { size: over.size ?? 200, mtime: Date.now() } },
		words: over.words ?? 800,
		tags: [],
		excluded: over.excluded ?? false,
		excludeReason: "",
		ignored: over.ignored ?? false,
		deprecated: over.deprecated ?? false,
		empty: over.empty ?? false,
	};
}

/** 只注入 renderDom 需要的字段（不起 ItemView 构造，避免真实 app / 事件注册）。 */
function mkView(stats: ReturnType<typeof stat>[], filter = "incomplete") {
	const plugin: any = {
		settings: {
			incompleteNotes: {
				targetWords: 20000,
				excludeFolders: [],
				excludeTags: [],
				ignoredPaths: [],
				cardsCollapsed: false,
			},
			incompleteGroups: [],
			pinnedGroups: {},
		},
		saveSettings: async () => {},
	};
	const view: any = Object.create(IncompleteNotesView.prototype);
	view.plugin = plugin;
	view.app = {};
	view.contentEl = document.createElement("div");
	view.stats = stats;
	view.summary = { ...EMPTY_SUMMARY, total: stats.length, incomplete: stats.length };
	view.filter = filter;
	view.sort = "progress-asc";
	view.query = "";
	view.viewMode = "flat";
	view.cardsCollapsed = false;
	view.collapsedGroups = new Set<string>();
	view.expandedSections = new Set<string>();
	view.draggingPath = null;
	view.dragEndedAt = 0;
	view.useExact = false;
	view.renderDom();
	return view;
}

const section = (view: any, id: string): HTMLElement | null =>
	view.contentEl.querySelector(`.vc-inc-group[data-section="${id}"]`);
const headOf = (sec: HTMLElement): HTMLElement => sec.querySelector(".vc-inc-group-head") as HTMLElement;
const bodyOf = (sec: HTMLElement): HTMLElement => sec.querySelector(".vc-inc-group-body") as HTMLElement;
const rowsOf = (sec: HTMLElement): NodeListOf<HTMLElement> =>
	sec.querySelectorAll(".vc-inc-row") as unknown as NodeListOf<HTMLElement>;

describe("未完成笔记 · 待废弃 / 空文件分区", () => {
	it("待废弃分区：frontmatter 标记的笔记被单独列出，组头给出篇数", () => {
		const v = mkView([
			stat("甲.md", { deprecated: true }),
			stat("乙.md", { deprecated: true }),
			stat("丙.md"),
		]);
		const sec = section(v, SECTION_DEPRECATED);
		expect(sec).toBeTruthy();
		expect(headOf(sec!).textContent ?? "").toContain("待废弃");
		expect(headOf(sec!).textContent ?? "").toContain("2 篇");
		expect(rowsOf(sec!).length).toBe(2);
	});

	it("空文件分区：0 字笔记进「空文件」，用简版行（没有进度条 / 没有「还需」）", () => {
		const v = mkView([stat("空.md", { words: 0, empty: true, size: 0 }), stat("实.md")]);
		const sec = section(v, SECTION_EMPTY_FILES);
		expect(sec).toBeTruthy();
		expect(headOf(sec!).textContent ?? "").toContain("空文件");
		const row = rowsOf(sec!)[0];
		expect(row).toBeTruthy();
		expect(row.textContent ?? "").not.toContain("还需");
		expect(row.textContent ?? "").toContain("0 字");
	});

	it("默认折叠：进视图只看到组头，点一下才展开", () => {
		const v = mkView([stat("甲.md", { deprecated: true })]);
		const sec = section(v, SECTION_DEPRECATED)!;
		expect(bodyOf(sec).style.display).toBe("none");
		headOf(sec).dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(bodyOf(sec).style.display).toBe("");
		expect(v.expandedSections.has(SECTION_DEPRECATED)).toBe(true);
	});

	it("零篇时不渲染分区（不留空标题）", () => {
		const v = mkView([stat("正常.md")]);
		expect(section(v, SECTION_DEPRECATED)).toBeNull();
		expect(section(v, SECTION_EMPTY_FILES)).toBeNull();
	});

	it("一篇既空又标了待废弃：只进「待废弃」，不在两个分区里重复出现", () => {
		const v = mkView([stat("双标.md", { words: 0, empty: true, deprecated: true, size: 0 })]);
		expect(rowsOf(section(v, SECTION_DEPRECATED)!).length).toBe(1);
		expect(section(v, SECTION_EMPTY_FILES)).toBeNull();
	});

	it("不受筛选影响：筛「已达标」时两个分区照样在（清理视角与写作视角分开）", () => {
		const v = mkView(
			[stat("甲.md", { deprecated: true }), stat("空.md", { words: 0, empty: true, size: 0 })],
			"done",
		);
		expect(section(v, SECTION_DEPRECATED)).toBeTruthy();
		expect(section(v, SECTION_EMPTY_FILES)).toBeTruthy();
	});

	it("搜索会过滤分区（搜索是明确的查找动作，别留不相干的行）", () => {
		const v: any = mkView([
			stat("甲.md", { deprecated: true }),
			stat("乙.md", { deprecated: true }),
		]);
		v.query = "乙";
		v.renderDom();
		expect(rowsOf(section(v, SECTION_DEPRECATED)!).length).toBe(1);
	});
});
