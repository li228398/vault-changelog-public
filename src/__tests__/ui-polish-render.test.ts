/**
 * @jest-environment jsdom
 */

/**
 * 打磨项的「渲染态」结构契约
 * ------------------------------------------------------------------
 * 96b3b63 / 74c3a83 那几处打磨此前只有「常量 / 源码引用」级测试，
 * 而它们的缺陷全都出在**渲染出来的结构**上：
 *   · 书架右侧控件散落 → 窄屏各占一行，工具栏被拉成竖排（应整组收进 .vc-bs-toolbar-actions）
 *   · 筛选胶囊选中类是 .is-active，旧 CSS 却判定 .active → 选中无高亮
 *   · 日历 7 列被 grid-auto-flow:column 压成「一行 31 格」，且曾整段被吞进 @media
 *   · 变动浏览器徽标紧贴文件名、随名称长短漂移（应统一收进 .vc-tree-badges）
 * jsdom 测不出「看起来歪了」，但能断言**导致歪的结构契约**——本文件就是这些契约。
 */

import { polyfillDom } from "./_sim-dom";
import { TFile } from "obsidian";
import { BookshelfView, idleInfo, recentMonths } from "../views/bookshelf-view";
import { TagTreeView } from "../views/tag-tree-view";
import { CalendarView } from "../views/calendar-view";
import { ChangelogExplorerView } from "../views/changelog-explorer-view";
import * as fs from "fs";
import * as path from "path";
import type { ChangeSource } from "../models";
import { swallow } from '../core/swallow'

polyfillDom();

// ── 合成 vault（沿用 sim-views 的 mock 口径，这里只保留渲染所需字段）──

function mkFiles(n = 12) {
	const states = ["未读", "在读", "已读"];
	return Array.from({ length: n }, (_, i) => ({
		path: `书架/层${i % 3}/note-${i}.md`,
		basename: `note-${i}`,
		extension: "md",
		name: `note-${i}.md`,
		stat: { mtime: Date.now() - i * 86400000, ctime: 0, size: 100 },
		__fm: {
			阅读状态: states[i % 3],
			评分: (i % 6) + 1,
			阅读进度: i * 7,
			// 标签树只读 frontmatter 的 `tags`（英文键），中文「标签」不参与
			tags: i % 2 === 0 ? ["读书/技术", "项目/A"] : ["读书/散文", "项目/B"],
		},
		__text: `正文 ${i}`,
	}));
}

function mockApp(files: any[]) {
	return {
		vault: {
			getMarkdownFiles: () => files,
			getAbstractFileByPath: (p: string) => files.find((f) => f.path === p) ?? null,
			cachedRead: async (f: any) => f?.__text ?? "",
			on: () => ({}),
			trigger: () => {},
			adapter: { exists: async () => false, read: async () => "", write: async () => {} },
		},
		workspace: {
			on: () => ({}),
			trigger: () => {},
			getLeaf: () => ({ openFile: async () => {} }),
			detachLeavesOfType: () => {},
		},
		metadataCache: { getFileCache: (f: any) => ({ frontmatter: f?.__fm ?? {} }), on: () => ({}) },
		fileManager: { processFrontMatter: async () => {} },
	} as any;
}

function mockPlugin(app: any, src: ChangeSource | null, extra?: Record<string, any>) {
	return {
		app,
		store: { subscribe: () => () => {}, refresh: async () => {}, getState: () => ({}) },
		changeSource: src,
		settings: {
			readingPlans: [],
			activePlanId: "",
			tagTreeRowSeparator: "/",
			tagTreeOtherTags: false,
			storageDir: ".repo-dashboard",
			dailyReadGoal: 0,
			...(extra ?? {}),
		},
		activateView: async () => {},
		readingProfileRefresh: () => {},
		focusBookshelfNote: () => {},
		openModal: () => {},
	} as any;
}

const emptySrc = {
	type: "snapshot",
	getFileChanges: async () => [],
	getMonthEntries: async () => [],
	getFileHistory: async (p: string) => ({ path: p, currentStatus: "modified", versions: [] }),
	getStreak: async () => ({ current: 0, best: 0, activeDays: 0 }),
	getAllEntries: async () => [],
} as unknown as ChangeSource;

const opened: any[] = [];
afterEach(() => {
	// 视图可能注册了轮询定时器，不关会让 jest 报 worker 泄漏
	while (opened.length) {
		const v = opened.pop();
		try {
			v?.onClose?.();
		} catch (e) {
		  /* 忽略：只关心清定时器 */
		  swallow('__tests__/ui-polish-render.test:silent', e)
		}
	}
});

/** 构造 ItemView 并补齐 Obsidian 运行时注入的字段（shim 的 ItemView 是空壳）。 */
async function open(
	ViewClass: any,
	files?: any[],
	extraSettings?: Record<string, any>,
): Promise<HTMLElement> {
	const app = mockApp(files ?? mkFiles());
	const plugin = mockPlugin(app, emptySrc, extraSettings);
	const view = new ViewClass({} as any, plugin);
	(view as any).app = app;
	const container = document.createElement("div");
	const header = document.createElement("div");
	header.className = "view-header";
	const content = document.createElement("div");
	content.className = "view-content";
	container.appendChild(header);
	container.appendChild(content);
	(view as any).containerEl = container;
	(view as any).contentEl = content;
	(view as any).registerEvent = () => {};
	opened.push(view);
	await view.onOpen();
	// TagTreeView.refresh() 用 setTimeout(220ms) 防抖渲染，onOpen 只排程不等待；
	// 不 flush 的话断言时 DOM 还是空的。书架是同步渲染、不受影响，多等一次无副作用。
	await new Promise((r) => setTimeout(r, 300));
	return container;
}

describe("书架工具栏：动作收敛 + 胶囊选中态", () => {
	it("折叠/排序/日志统一进头部卡 ⋯，工具栏行里不散落裸按钮", async () => {
		// 2026-11-02 头部卡片化：以前是「排序 ▾ + 更多 ▾」两颗带框按钮并排在工具行右侧
		// （.vc-bs-toolbar-actions）；现在头部卡自带「刷新 / 收起 / ⋯」，这堆低频动作全进 ⋯，
		// 同一个能力不留两个入口。
		const container = await open(BookshelfView);
		const card = container.querySelector(".vc-hcard.vc-bs-headcard") as HTMLElement;
		expect(card).toBeTruthy();
		expect(card.querySelector(".vc-hcard-title")?.textContent).toBe("书架");
		const more = card.querySelector(".vc-vh-more") as HTMLElement;
		expect(more).toBeTruthy();
		expect(more.getAttribute("aria-label")).toBe("更多操作");
		expect(container.querySelector(".vc-bs-toolbar-actions")).toBeNull();
		// 行内没有裸 button：筛选胶囊在 .vc-bs-chips 里。
		// 一旦有人把控件直接挂到行上，窄屏就会各占一行、把工具栏拉成竖排。
		expect(container.querySelectorAll(".vc-bs-toolbar-row > button").length).toBe(0);
	});

	it("筛选胶囊恰好一个选中，且选中类是 .is-active（不是死规则 .active）", async () => {
		const container = await open(BookshelfView);
		const chips = Array.from(container.querySelectorAll(".vc-bs-chip"));
		expect(chips.length).toBeGreaterThanOrEqual(5); // 全部 / 未读 / 在读 / 已读 / 优先
		const active = chips.filter((c) => c.classList.contains("is-active"));
		expect(active.length).toBe(1);
		expect(active[0].textContent ?? "").toContain("全部"); // 默认筛选
		for (const c of chips) expect(c.classList.contains("active")).toBe(false);
	});

	it("styles.css 不再有 .vc-bs-chip.active / :not(.active) 死规则", () => {
		// 血案：`:not(.active)` 恒匹配全部胶囊（JS 打的是 is-active），会把选中态底色覆盖掉。
		const css = fs.readFileSync(path.join(__dirname, "../styles.css"), "utf8");
		expect(css).not.toMatch(/\.vc-bs-chip\.active\b/);
		expect(css).not.toMatch(/\.vc-bs-chip:not\(\.active\)/);
	});
});

describe("标签树：层级弱标签", () => {
	it("标签行带 .vc-tag-level（标签图标 + 1/2… 或 0 无标签分组），附层级说明", async () => {
		const container = await open(TagTreeView);
		const levels = Array.from(container.querySelectorAll(".vc-tag-level"));
		expect(levels.length).toBeGreaterThanOrEqual(1);
		for (const el of levels) {
			expect(el.textContent ?? "").toMatch(/^\d+$/);
			expect(el.querySelector(".vc-tag-level-ico")).toBeTruthy();
			expect(el.getAttribute("title") ?? "").toMatch(/层级|无标签/);
		}
	});
});

describe("标签树：文件夹旁的子标签数与行间分隔线", () => {
	it("有子标签的节点把下一层级数量放在文件夹图标旁，名称后不再重复", async () => {
		const container = await open(TagTreeView);
		const toggles = Array.from(
			container.querySelectorAll<HTMLElement>(".vc-tag-toggle[data-child-count]"),
		);
		expect(toggles.length).toBeGreaterThanOrEqual(1);
		expect(toggles[0].dataset.childCount).toMatch(/^\d+$/);
		expect(toggles[0].getAttribute("title") ?? "").toMatch(/直接子标签/);
		const parentNames = Array.from(
			container.querySelectorAll<HTMLElement>(".vc-tag-has-children > .vc-tag-head > .vc-tag-name"),
		);
		expect(parentNames.length).toBeGreaterThanOrEqual(1);
		for (const el of parentNames) expect(el.textContent ?? "").not.toContain("(");
	});

	it("行间分隔线不贴边：CSS 用 ::after + 左右内缩，末行不加", () => {
		const css = fs.readFileSync(path.join(__dirname, "../styles.css"), "utf8");
		expect(css).toMatch(/\.vc-tag-tag:not\(:last-child\)::after/);
		expect(css).toMatch(/inset-inline-start: calc\(var\(--vc-space-10\) \* 3\)/);
		expect(css).toMatch(/inset-inline-end: calc\(var\(--vc-space-20\) \* 3\)/);
	});
});

describe("标签树：文档条「文件名 + 状态胶囊」结构（胶囊被拉满整行的根因契约）", () => {
	it("文件名是显式元素 .vc-tag-file-title，且为 .vc-tag-file-name 的首个元素子元素", async () => {
		const container = await open(TagTreeView);
		const nameEls = Array.from(container.querySelectorAll(".vc-tag-file-name"));
		expect(nameEls.length).toBeGreaterThanOrEqual(1);
		for (const nameEl of nameEls) {
			const first = nameEl.firstElementChild;
			expect(first).toBeTruthy();
			// 关键契约：CSS 的 `:first-child` 只认元素——一旦文件名退化成文本节点，
			// 首元素就变成状态胶囊，省略号规则（flex:1 1 auto）会命中胶囊并把它拉满整行。
			expect(first!.classList.contains("vc-tag-file-title")).toBe(true);
			expect((first!.textContent ?? "").trim().length).toBeGreaterThan(0);
		}
	});

	it("状态胶囊不是首个元素子元素（否则会被 :first-child 的 flex 拉满整行）", async () => {
		// 只有 `file instanceof TFile` 为真才会读取阅读状态并渲染胶囊，
		// 故把合成文件的原型挂到 TFile.prototype（shim 里 TFile 是空类）。
		const files = mkFiles().map((f) => Object.setPrototypeOf(f, TFile.prototype));
		const container = await open(TagTreeView, files);
		const pills = Array.from(container.querySelectorAll(".vc-tag-pill"));
		// 未读不显示胶囊，故只断言「渲染出来的那些」都挂在文件名行内且不在首位
		expect(pills.length).toBeGreaterThanOrEqual(1);
		for (const pill of pills) {
			const parent = pill.parentElement!;
			expect(parent.classList.contains("vc-tag-file-name")).toBe(true);
			expect(parent.firstElementChild).not.toBe(pill);
		}
	});

	it("styles.css 不再用 .vc-tag-file-name > :first-child（它会命中胶囊而非文件名）", () => {
		const css = fs.readFileSync(path.join(__dirname, "../styles.css"), "utf8");
		expect(css).not.toMatch(/\.vc-tag-file-name\s*>\s*:first-child/);
		expect(css).toMatch(/\.vc-tag-file-title/);
	});
});

describe("变动日历：7 列网格（曾被压成一行 / 被吞进 @media）", () => {
	function makeView(mode: "month" | "year", over: { year?: number; month?: number } = {}): any {
		const v = Object.create(CalendarView.prototype) as any;
		v.app = { vault: { adapter: {} } };
		v.plugin = {
			changeSource: {
				// 每月注入 1 天变动：BX-07 之后整月零变动会折叠成一行，测缩略月历必须有数据
				getMonthEntries: async (y: number, m: number) => [
					{
						date: `${y}-${String(m).padStart(2, "0")}-01`,
						totalChanges: 2,
						added: 1,
						modified: 1,
						deleted: 0,
					},
				],
				getFileChanges: async () => [],
			},
			settings: { chronicleEnabled: true },
			saveSettings: async () => {},
		};
		const now = new Date();
		v.year = over.year ?? now.getFullYear();
		v.month = over.month ?? now.getMonth() + 1;
		v.mode = mode;
		v.calendarCollapsed = false;
		v.closed = false;
		v.renderSeq = 0;
		v.renderRunning = false;
		v.yearCache = new Map();
		v.doRender = () => {}; // 规避重渲染，测试只看当前帧 DOM
		return v;
	}

	it("月视图 .vc-cal-month 是 7 列 minmax(0,1fr) 网格", async () => {
		const v = makeView("month", { year: 2026, month: 9 });
		const root = document.createElement("div");
		await v.renderMonth(root);
		const grid = root.querySelector(".vc-cal-month") as HTMLElement;
		expect(grid).toBeTruthy();
		expect(grid.style.getPropertyValue("display")).toBe("grid");
		// minmax(0,1fr) 而非 1fr：后者下限是 auto，会被内容撑住导致窄屏横向溢出
		expect(grid.style.getPropertyValue("grid-template-columns")).toContain("repeat(7");
		expect(grid.style.getPropertyValue("grid-template-columns")).toContain("minmax(0");
	});

	it("年视图缩略月历 12 个月、7 列且按行排布（不是一行 31 格）", async () => {
		const v = makeView("year", { year: 2026 });
		const root = document.createElement("div");
		await v.renderYear(root);
		const minis = Array.from(root.querySelectorAll(".vc-cal-month-mini")) as HTMLElement[];
		expect(minis.length).toBe(12);
		for (const m of minis) {
			expect(m.style.getPropertyValue("grid-template-columns")).toContain("repeat(7");
			// 旧规则是 grid-auto-flow:column，把整月压成一行
			expect(m.style.getPropertyValue("grid-auto-flow")).toBe("row");
		}
	});
});

describe("变动浏览器文件行：徽标收进 .vc-tree-badges", () => {
	it("文件名在徽标容器之外，徽标恒钉在行尾", () => {
		const v = Object.create(ChangelogExplorerView.prototype) as any;
		v.plugin = { app: {}, settings: {}, openModal: () => {} };
		const child = {
			name: "note-1.md",
			added: 9,
			reduced: 21,
			file: {
				path: "书架/note-1.md",
				status: "modified",
				addedLines: 3,
				removedLines: 1,
				netWords: 10,
				words: 100,
				timestamp: "2026-09-10T10:00:00",
				ref: "r1",
			},
		};
		const row = v.buildTreeNodeRow(child, undefined, new Map()) as HTMLElement;
		const name = row.querySelector(".vc-tree-name");
		const badges = row.querySelector(".vc-tree-badges");
		expect(name).toBeTruthy();
		expect(badges).toBeTruthy();
		expect(badges!.querySelector(".vc-tree-name")).toBeNull(); // 名称不进徽标容器
		// BX-11（2026-10-29）：卡片压成 2 行 —— 徽标从主行下沉到第二行小字，
		// 主行只留「文件名 + 增删数字 + 历史入口」，故不再断言「徽标是标题行最后一个元素」。
		const head = row.querySelector(".vc-tree-file-head") as HTMLElement;
		expect(head).toBeTruthy();
		expect(head.querySelector(".vc-tree-badges")).toBeNull(); // 徽标不在主行
		expect(head.querySelector(".vc-tree-delta-inline")).toBeTruthy(); // 主行行尾有增删数字
		const stats = row.querySelector(".vc-tree-stats") as HTMLElement;
		expect(stats).toBeTruthy();
		expect(stats.querySelector(".vc-tree-badges")).toBe(badges); // 徽标在第二行
	});
});

describe("变动浏览器按日月历：标题即「收起/展开」开关", () => {
	function makeView(collapsed: boolean): any {
		const v = Object.create(ChangelogExplorerView.prototype) as any;
		v.plugin = {
			app: {},
			settings: {},
			store: { setMonth: () => {} },
			openModal: () => {},
		};
		v.calendarCollapsed = collapsed;
		v.doRender = () => {};
		return v;
	}
	const DAYS = ["2026-09-10", "2026-09-12"];

	it("展开态：标题是 .vc-cal-title-toggle（chevron-down），网格 display=grid", () => {
		const root = document.createElement("div");
		makeView(false).buildDayCalendar(root, DAYS, "2026-09-10", "2026-09");
		expect(root.querySelector(".vc-cal-title-toggle")).toBeTruthy();
		const caret = root.querySelector(".vc-cal-caret") as HTMLElement;
		expect(caret?.getAttribute("data-icon")).toBe("chevron-down");
		const grid = root.querySelector(".vc-cal-grid") as HTMLElement;
		expect(grid.style.getPropertyValue("display")).toBe("grid");
	});

	it("收起态：网格 display=none，标题 chevron-right（仍可再点开）", () => {
		const root = document.createElement("div");
		makeView(true).buildDayCalendar(root, DAYS, "2026-09-10", "2026-09");
		const grid = root.querySelector(".vc-cal-grid") as HTMLElement;
		expect(grid.style.getPropertyValue("display")).toBe("none");
		const caret = root.querySelector(".vc-cal-caret") as HTMLElement;
		expect(caret?.getAttribute("data-icon")).toBe("chevron-right");
	});

	it("点击标题切换折叠态并触发重渲染", () => {
		const v = makeView(false);
		let rendered = 0;
		v.doRender = () => {
			rendered++;
		};
		const root = document.createElement("div");
		v.buildDayCalendar(root, DAYS, "2026-09-10", "2026-09");
		(root.querySelector(".vc-cal-title-toggle") as HTMLElement).dispatchEvent(
			new MouseEvent("click", { bubbles: true }),
		);
		expect(v.calendarCollapsed).toBe(true);
		expect(rendered).toBe(1);
	});

	it("空日期不可交互（pointer-events:none + title「无变动」）；选中日有强调环", () => {
		const root = document.createElement("div");
		makeView(false).buildDayCalendar(root, DAYS, "2026-09-10", "2026-09");
		const cells = Array.from(root.querySelectorAll(".vc-cal-cell")) as HTMLElement[];
		// 11 号不在 DAYS（无变动）→ 空日期：不可交互
		const emptyCell = cells.find((c) => c.textContent === "11") as HTMLElement;
		expect(emptyCell.classList.contains("off")).toBe(true);
		expect(emptyCell.style.getPropertyValue("pointer-events")).toBe("none");
		expect(emptyCell.getAttribute("title")).toBe("无变动");
		// 选中日 10 号：加强调环，用户一眼能看出当前看的是哪天
		const selCell = cells.find((c) => c.textContent === "10") as HTMLElement;
		expect(selCell.style.getPropertyValue("box-shadow")).toContain("var(--interactive-accent)");
	});
});

// ──────────────────────────────────────────────────────────────────────────
// 书架仪表盘（P1/P2）：卡片位置、阅读完成度三段、每月已读零月、默认折叠
// 全部断言的是「会导致视觉错乱的结构契约」，不是像素。
// ──────────────────────────────────────────────────────────────────────────

describe("书架仪表盘：阅读完成度 / 每月已读 上移到顶部区", () => {
	it("两张卡都在 .vc-bs-dash-body 顶部区，且不在 .vc-bs-shelf-body 书架区", async () => {
		const container = await open(BookshelfView);
		const dash = container.querySelector(".vc-bs-dash-body");
		const shelf = container.querySelector(".vc-bs-shelf-body");
		expect(dash).toBeTruthy();
		expect(shelf).toBeTruthy();
		// 上移后：顶部区必须有这两张卡
		expect(dash!.querySelector(".vc-bs-readprog-card")).toBeTruthy();
		expect(dash!.querySelector(".vc-bs-monthly-card")).toBeTruthy();
		// 反契约：书架区里再出现就是「没上移成功」（此前它俩挂在书架底部）
		expect(shelf!.querySelector(".vc-bs-readprog-card")).toBeNull();
		expect(shelf!.querySelector(".vc-bs-monthly-card")).toBeNull();
	});

	it("阅读完成度是「未读/在读/已读」三段分布，不是单条已读进度", async () => {
		const container = await open(BookshelfView);
		const card = container.querySelector(".vc-bs-readprog-card")!;
		const segs = Array.from(card.querySelectorAll(".vc-bs-readprog-seg"));
		// 12 篇 = 未读 4 / 在读 4 / 已读 4 → 三段都 >0
		expect(segs.length).toBe(3);
		const tones = segs
			.map((s) => Array.from(s.classList).find((c) => c.startsWith("is-")) ?? "")
			.sort();
		expect(tones).toEqual(["is-read", "is-reading", "is-unread"]);
		// 图例三项齐（未读 / 在读 / 已读），取代原先只有一条「已读」的进度条
		const legend = Array.from(card.querySelectorAll(".vc-bs-readprog-legend-item")).map(
			(e) => e.textContent ?? "",
		);
		expect(legend.length).toBe(3);
		expect(legend.join(" | ")).toMatch(/未读 4/);
		expect(legend.join(" | ")).toMatch(/在读 4/);
		expect(legend.join(" | ")).toMatch(/已读 4/);
	});
});

describe("书架仪表盘：每月已读（月份数据卡 + 明细列表 + 默认收起）", () => {
	it("月份改为数据卡（恒 6 张，含零月），不再用柱状图", async () => {
		const container = await open(BookshelfView);
		const card = container.querySelector(".vc-bs-monthly-card")!;
		// 反契约：柱状图节点必须彻底消失（其填充曾因嵌套 color-mix 透明 → 只剩悬空数字）
		expect(card.querySelectorAll(".vc-bs-monthly-col").length).toBe(0);
		expect(card.querySelectorAll(".vc-bs-monthly-bar").length).toBe(0);
		// 正契约：6 张月份数据卡（含零月 → 月份连续不跳月）
		const stats = card.querySelector(".vc-bs-monthly-stats");
		expect(stats).toBeTruthy();
		expect(stats!.querySelectorAll(".vc-bs-stat").length).toBe(6);
	});

	it("明细是扁平列表，不是 <details> 手风琴", async () => {
		const container = await open(BookshelfView);
		const card = container.querySelector(".vc-bs-monthly-card")!;
		expect(card.querySelectorAll("details").length).toBe(0);
		expect(card.querySelectorAll(".vc-bs-monthly-item").length).toBeGreaterThanOrEqual(1);
		expect(card.querySelectorAll(".vc-bs-monthly-row").length).toBeGreaterThanOrEqual(1);
	});

	it("默认收起（vc-card-collapsed）", async () => {
		const container = await open(BookshelfView);
		const card = container.querySelector(".vc-bs-monthly-card")!;
		expect(card.classList.contains("vc-card-collapsed")).toBe(true);
	});
});

describe("书架仪表盘：补充卡默认折叠 + 长说明可折叠", () => {
	it("待整理 / 借阅历史 / 高频访问榜 三张补充卡都默认收起", async () => {
		const container = await open(BookshelfView);
		for (const cls of [".vc-bs-queue-card", ".vc-bs-hist-card", ".vc-bs-hot-card"]) {
			const card = container.querySelector(cls);
			expect(card).toBeTruthy();
			expect(card!.classList.contains("vc-card-collapsed")).toBe(true);
		}
	});

	it("每张收起卡都带 .vc-card-collapse 开关（否则收起了打不开）", async () => {
		const container = await open(BookshelfView);
		for (const cls of [".vc-bs-queue-card", ".vc-bs-hist-card", ".vc-bs-hot-card", ".vc-bs-monthly-card"]) {
			expect(container.querySelector(cls + " .vc-card-collapse")).toBeTruthy();
		}
	});

	it("书架说明长文默认收起，点击后展开", async () => {
		const container = await open(BookshelfView);
		const body = container.querySelector(".vc-bs-libnote-body") as HTMLElement;
		expect(body).toBeTruthy();
		expect(body.style.display).toBe("none"); // 默认不占纵向空间
		(container.querySelector(".vc-bs-libnote-toggle") as HTMLElement).click();
		expect(body.style.display).toBe("");
	});
});

describe("书架四层：默认折叠（只展开在读）+ 已筛选回显条", () => {
	it("未读/已读/绝版三层默认收起，在读（含拆分子层）默认展开", async () => {
		const container = await open(BookshelfView);
		const layers = Array.from(container.querySelectorAll(".vc-shelf-layer"));
		expect(layers.length).toBeGreaterThanOrEqual(4); // 至少 未读/在读/已读/绝版
		const titleOf = (el: Element) => el.querySelector(".vc-card-title")?.textContent ?? "";
		const unread = layers.find((l) => titleOf(l).includes("未读"));
		const read = layers.find((l) => titleOf(l).includes("已读"));
		const gone = layers.find((l) => titleOf(l).includes("绝版"));
		expect(unread).toBeTruthy();
		expect(read).toBeTruthy();
		expect(gone).toBeTruthy();
		// 收起态：classList 含 vc-card-collapsed（CSS 隐藏 .vc-card-body）
		expect(unread!.classList.contains("vc-card-collapsed")).toBe(true);
		expect(read!.classList.contains("vc-card-collapsed")).toBe(true);
		expect(gone!.classList.contains("vc-card-collapsed")).toBe(true);
		// 在读层（含「优先在读」「在读中」等拆分子层）至少一层展开
		const readingLayers = layers.filter((l) => titleOf(l).includes("在读"));
		expect(readingLayers.length).toBeGreaterThanOrEqual(1);
		expect(readingLayers.some((l) => !l.classList.contains("vc-card-collapsed"))).toBe(true);
		// 每层都带折叠开关（否则收起的层打不开）
		for (const l of layers) {
			expect(l.querySelector(".vc-card-collapse")).toBeTruthy();
		}
	});

	it("无筛选时不出回显条；点「未读」后出现「已筛选 N 篇」，点清除后消失", async () => {
		const container = await open(BookshelfView);
		expect(container.querySelector(".vc-bs-filterbar")).toBeNull();

		const chip = Array.from(container.querySelectorAll(".vc-bs-chip")).find((c) =>
			(c.textContent ?? "").includes("未读"),
		)!;
		expect(chip).toBeTruthy();
		chip.click();
		await new Promise((r) => setTimeout(r, 80)); // 等 refresh 异步重渲书架区

		const bar = container.querySelector(".vc-bs-filterbar");
		expect(bar).toBeTruthy();
		expect(bar!.textContent ?? "").toContain("已筛选");
		expect(bar!.textContent ?? "").toMatch(/篇/);

		const clear = bar!.querySelector(".vc-bs-filterbar-clear") as HTMLElement;
		expect(clear).toBeTruthy();
		clear.click();
		await new Promise((r) => setTimeout(r, 80));

		expect(container.querySelector(".vc-bs-filterbar")).toBeNull();
	});
});

describe("每月已读：零月补齐纯函数 recentMonths", () => {
	it("空缺月份补 count=0，连续 6 个月、新→旧", () => {
		const out = recentMonths(
			[
				{ key: "2026-09", count: 3, files: ["a"] },
				{ key: "2026-06", count: 2, files: ["b"] },
			],
			6,
		);
		expect(out.map((m) => m.key)).toEqual([
			"2026-09",
			"2026-08",
			"2026-07",
			"2026-06",
			"2026-05",
			"2026-04",
		]);
		expect(out.map((m) => m.count)).toEqual([3, 0, 0, 2, 0, 0]);
	});

	it("跨年回退正确（1 月锚点 → 上一年 8–12 月）", () => {
		const out = recentMonths([{ key: "2026-01", count: 1, files: [] }], 6);
		expect(out.map((m) => m.key)).toEqual([
			"2026-01",
			"2025-12",
			"2025-11",
			"2025-10",
			"2025-09",
			"2025-08",
		]);
	});

	it("无任何统计时以当前月为锚点（全零）", () => {
		const out = recentMonths([], 3, new Date(2026, 8, 19)); // 2026-09
		expect(out.map((m) => m.key)).toEqual(["2026-09", "2026-08", "2026-07"]);
		expect(out.every((m) => m.count === 0)).toBe(true);
	});
});

// ──────────────────────────────────────────────────────────────────────────
// 书架「久未动」派生标记：未读/在读 且距上次编辑 ≥ IDLE_DAYS(90) 天
// → 书卡徽标 .vc-book-idle + 分组维度「久未动」+ 顶部统计卡 .vc-bs-stat-idle
// ──────────────────────────────────────────────────────────────────────────

describe("书架：久未动纯函数 idleInfo", () => {
	it("未读/在读超过阈值 → 久未动；已读不算（已读完无需再催）", () => {
		const now = Date.now();
		const old = now - 200 * 86400000;
		expect(idleInfo("未读", old, now)).toEqual({ idleDays: 200, idle: true });
		expect(idleInfo("在读", now - 120 * 86400000, now).idle).toBe(true);
		expect(idleInfo("已读", old, now).idle).toBe(false);
	});

	it("未达阈值 / 时间未知 → 不算久未动", () => {
		const now = Date.now();
		expect(idleInfo("未读", now - 10 * 86400000, now).idle).toBe(false);
		expect(idleInfo("未读", 0, now)).toEqual({ idleDays: -1, idle: false });
	});
});

describe("书架：久未动渲染契约（徽标 / 分组维度 / 统计卡）", () => {
	/** 一篇「未读且 200 天没动」+ 一篇「已读同样老」：前者打标，后者不打。 */
	function idleFiles() {
		const old = Date.now() - 200 * 86400000;
		const mk = (name: string, status: string) => ({
			path: `书架/${name}.md`,
			basename: name,
			extension: "md",
			name: `${name}.md`,
			stat: { mtime: old, ctime: 0, size: 100 },
			__fm: { 阅读状态: status, tags: [] },
			__text: "正文",
		});
		return [mk("老未读", "未读"), mk("老已读", "已读")];
	}

	it("久未动的未读笔记书卡带 .vc-book-idle（已读的同样老但不带标）", async () => {
		const container = await open(BookshelfView, idleFiles());
		const unreadRow = container.querySelector(
			'.vc-book-row[data-path="书架/老未读.md"]',
		) as HTMLElement;
		const readRow = container.querySelector(
			'.vc-book-row[data-path="书架/老已读.md"]',
		) as HTMLElement;
		expect(unreadRow).toBeTruthy();
		expect(readRow).toBeTruthy();
		expect(unreadRow.querySelector(".vc-book-idle")).toBeTruthy();
		expect(readRow.querySelector(".vc-book-idle")).toBeNull();
	});

	it("分组维度含「久未动」按钮，顶部统计含「久未动」卡", async () => {
		const container = await open(BookshelfView, idleFiles());
		const labels = Array.from(container.querySelectorAll(".vc-bs-group-btn")).map(
			(b) => b.textContent ?? "",
		);
		expect(labels).toContain("久未动");
		const stat = container.querySelector(".vc-bs-stat-idle");
		expect(stat).toBeTruthy();
		expect(stat!.textContent ?? "").toContain("久未动");
	});
});

// ──────────────────────────────────────────────────────────────────────────
// 已读统计卡：口径回归护栏（2026-09-20 修回归时补）
// 关键契约：
//   ① 今日/本月「严格」按已读日期判定 —— mtime 是今天也不能虚高；
//   ② 缺「已读日期」的已读笔记，仍要出现在「每月已读」（回退 mtime），不能凭空消失；
//   ③ 缺口必须显式提示，否则「总已读大、今日/本月小」会被当成统计错误。
// ──────────────────────────────────────────────────────────────────────────

function _pad2(n: number): string {
	return String(n).padStart(2, "0");
}
function _localKey(d: Date): string {
	return `${d.getFullYear()}-${_pad2(d.getMonth() + 1)}-${_pad2(d.getDate())}`;
}
/** 构造已读笔记：done = 已读日期（可缺），mtimeDaysAgo 控制最近编辑时间。 */
function _doneFiles(specs: Array<{ name: string; done?: string; mtimeDaysAgo: number }>) {
	return specs.map((s) => ({
		path: `书架/${s.name}.md`,
		basename: s.name,
		extension: "md",
		name: `${s.name}.md`,
		stat: { mtime: Date.now() - s.mtimeDaysAgo * 86400000, ctime: 0, size: 100 },
		__fm: {
			阅读状态: "已读",
			...(s.done ? { 已读日期: s.done } : {}),
		},
	}));
}

describe("已读统计卡：今日/本月按「已读日期」，无日期笔记不消失", () => {
	const now = new Date();
	const todayKey = _localKey(now);
	const thisMonthKey = todayKey.slice(0, 7);
	const prev = new Date(now.getFullYear(), now.getMonth() - 1, 15);
	// ⚠️ 时间炸弹修复（2026-11-02）：原来写死 `-02` 当「本月读完」的日期，
	// 一旦今天正好是 2 号，它就和「今日读完」是同一天 → 今日变成 2，期望的 ["1","2","3"] 必红
	// （只有每月 2 号会挂，平时看不出来）。改成"本月的另一天"。
	const otherDayKey = `${thisMonthKey}-${String(now.getDate() === 1 ? 3 : 1).padStart(2, "0")}`;

	it("严格按已读日期：mtime 落在今天也不虚高今日/本月", async () => {
		const files = _doneFiles([
			{ name: "今日读完", done: todayKey, mtimeDaysAgo: 0 },
			{ name: "本月读完", done: otherDayKey, mtimeDaysAgo: 0 },
			{ name: "上月读完", done: _localKey(prev), mtimeDaysAgo: 0 },
		]);
		const container = await open(BookshelfView, files);
		const card = container.querySelector(".vc-bs-readcount-card");
		expect(card).toBeTruthy();
		// 卡片数值顺序：今日已读 / 本月已读 / 总已读
		const vals = Array.from(card!.querySelectorAll(".vc-bs-stat-val")).map(
			(e) => e.textContent,
		);
		expect(vals).toEqual(["1", "2", "3"]);
		// 日期齐全 → 不应出现缺口提示
		expect(card!.querySelector(".vc-bs-readcount-note")).toBeNull();
	});

	it("缺「已读日期」的已读笔记：仍进每月已读 + 卡片显式提示缺口", async () => {
		const files = _doneFiles([{ name: "无日期旧已读", mtimeDaysAgo: 40 }]);
		const container = await open(BookshelfView, files);
		const card = container.querySelector(".vc-bs-readcount-card");
		expect(card).toBeTruthy();
		const vals = Array.from(card!.querySelectorAll(".vc-bs-stat-val")).map(
			(e) => e.textContent,
		);
		// 今日/本月严格为 0（没日期就不算），但总已读仍计入
		expect(vals).toEqual(["0", "0", "1"]);
		const note = card!.querySelector(".vc-bs-readcount-note");
		expect(note).toBeTruthy();
		expect(note!.textContent ?? "").toContain("1 篇");
		// 回退到 mtime → 每月已读仍要有明细行，历史笔记不能凭空消失
		expect(container.querySelectorAll(".vc-bs-monthly-row").length).toBeGreaterThanOrEqual(1);
	});
});

// ──────────────────────────────────────────────────────────────────────────
// 书架「已读事件流」浏览模式（阶段一）
// 断言的是结构契约：默认不渲染事件流、切换后按月分组、每行带文件名与日期。
// ──────────────────────────────────────────────────────────────────────────
describe("书架浏览模式：四层书架 ↔ 已读事件流", () => {
	const _now = new Date();
	const _todayKey = _localKey(_now);
	const _prev = new Date(_now.getFullYear(), _now.getMonth() - 1, 15);

	it("默认是四层书架，不渲染事件流", async () => {
		const files = _doneFiles([
			{ name: "甲", done: _todayKey, mtimeDaysAgo: 0 },
			{ name: "乙", done: _localKey(_prev), mtimeDaysAgo: 30 },
		]);
		const container = await open(BookshelfView, files);
		expect(container.querySelector(".vc-bs-stream")).toBeNull();
		// 两个模式切换按钮都要在（纯图标按钮易被忽略，这里带文字）
		expect(container.querySelectorAll(".vc-bs-mode-btn").length).toBe(2);
	});

	it("切到事件流：按月分组列出已读笔记，每张卡片有书名与日期", async () => {
		const files = _doneFiles([
			{ name: "甲", done: _todayKey, mtimeDaysAgo: 0 },
			{ name: "乙", done: _localKey(_prev), mtimeDaysAgo: 30 },
			{ name: "丙", done: _todayKey, mtimeDaysAgo: 0 },
		]);
		const container = await open(BookshelfView, files);
		const btns = Array.from(container.querySelectorAll(".vc-bs-mode-btn"));
		const streamBtn = btns.find((b) => (b.textContent ?? "").includes("事件流"));
		expect(streamBtn).toBeTruthy();
		streamBtn!.click();
		await new Promise((r) => setTimeout(r, 400));

		// 选中态切到事件流：否则按钮点了没有任何视觉反馈 → 用户以为「这个按钮没意义」
		expect(streamBtn!.classList.contains("is-active")).toBe(true);
		// 事件流模式必须清空顶部仪表盘，让事件流直接出现在工具栏下方
		// （否则事件流被挤到仪表盘下方，用户看不到变化 = "点了没反应"）
		expect(container.querySelector(".vc-bs-dash-body")?.childElementCount).toBe(0);

		// 卡片式：不再是单行列表，每条已读笔记一张 .vc-bs-scard
		const cards = container.querySelectorAll(".vc-bs-scard");
		expect(cards.length).toBe(3);
		// 本月 + 上月都在「近 3 个月」内 → 两个月份头且默认展开
		expect(
			container.querySelectorAll(".vc-bs-stream-head").length,
		).toBeGreaterThanOrEqual(2);
		expect(container.querySelectorAll(".vc-bs-stream-head.is-folded").length).toBe(0);

		const pairs = Array.from(cards).map((r) => ({
			name: r.querySelector(".vc-bs-scard-title")?.textContent ?? "",
			// 卡片日期只留 MM-DD：年份已在月份头上重复，卡片内再写一遍是噪声
			date: r.querySelector(".vc-bs-scard-date")?.textContent ?? "",
		}));
		// 书名去掉 .md（完整路径在 title 上），与「每月已读」chips 一致
		expect(pairs.map((p) => p.name).sort()).toEqual(
			["丙", "乙", "甲"].sort(),
		);
		expect(pairs.find((p) => p.name === "乙")!.date).toBe(_localKey(_prev).slice(5));
		// 卡片必须可点且键盘可达：div[role=button]（Obsidian 把 <button> 锁死 30px 高会压扁卡片）
		for (const c of Array.from(cards)) {
			expect(c.getAttribute("role")).toBe("button");
			expect(c.getAttribute("tabindex")).toBe("0");
		}
		// 元信息行：所属知识域 + 字数（数据源 makeBookItem 已算好，无需额外读文件）
		expect(
			container.querySelector(".vc-bs-scard-meta")?.textContent ?? "",
		).toContain("📍");
	});

	it("跳转笔记走独立按钮：点它只跳笔记，不顺带弹出阅读详情", async () => {
		const files = _doneFiles([
			{ name: "甲", done: _todayKey, mtimeDaysAgo: 0 },
			{ name: "乙", done: _todayKey, mtimeDaysAgo: 0 },
		]);
		const app = mockApp(files);
		// 探针：记录 openFile 被调用的次数与参数
		const openedFiles: string[] = [];
		(app.workspace as any).getLeaf = () => ({
			openFile: async (f: any) => {
				openedFiles.push(f.path);
			},
		});
		const view = new BookshelfView({} as any, mockPlugin(app, emptySrc));
		(view as any).app = app;
		const container = document.createElement("div");
		// 必须与 open() 同构：视图的 render() 取 containerEl.children[1] 当根，
		// 少塞 header 会让根变成 undefined，onOpen 的 catch 吞掉异常 → 视图全空。
		const header = document.createElement("div");
		header.className = "view-header";
		const content = document.createElement("div");
		content.className = "view-content";
		container.appendChild(header);
		container.appendChild(content);
		(view as any).containerEl = container;
		(view as any).contentEl = content;
		(view as any).registerEvent = () => {};
		opened.push(view);
		await view.onOpen();
		await new Promise((r) => setTimeout(r, 100));

		const btns = Array.from(container.querySelectorAll(".vc-bs-mode-btn"));
		btns.find((b) => (b.textContent ?? "").includes("事件流"))!.click();
		await new Promise((r) => setTimeout(r, 400));

		const cards = Array.from(container.querySelectorAll(".vc-bs-scard"));
		expect(cards.length).toBe(2);
		// 每张卡片一个「跳转」按钮，且在底部行内（不新增一行，卡片高度不变）
		for (const c of cards) {
			const jump = c.querySelector(".vc-bs-scard-jump");
			expect(jump).toBeTruthy();
			expect(jump!.textContent).toBe("跳转");
			expect(jump!.closest(".vc-bs-scard-foot")).toBeTruthy();
			expect(c.querySelector(".vc-bs-scard-foot")).toBeTruthy();
		}

		// 点第一张的「跳转」→ 恰好打开一个文件，且就是它自己的路径
		const firstJump = cards[0].querySelector(".vc-bs-scard-jump") as HTMLElement;
		firstJump.click();
		expect(openedFiles).toEqual([cards[0].getAttribute("data-path")]);
		// 若stopPropagation 失效，卡片的「阅读详情」模态也会被打开 → 这里断言模态没出现
		expect(document.querySelector(".modal")).toBeNull();
	});
});

// ──────────────────────────────────────────────────────────────────────────
// 派生统计必须有出口（2026-09-20）：用户反馈「久未借阅/超期缺少交互，没法查看哪些是逾期」
// 契约：只要有东西可看，数字/行就必须 is-clickable；没有则不要伪装成可点。
// ──────────────────────────────────────────────────────────────────────────
describe("派生统计要有出口：超期 / 久未动 可点击查看是哪些", () => {
	it("「久未动」统计卡可点（数字不再是死的）", async () => {
		const container = await open(BookshelfView);
		const cell = container.querySelector(".vc-bs-stat-idle");
		expect(cell).toBeTruthy();
		expect(cell!.classList.contains("is-clickable")).toBe(true);
	});

	it("「其中超期」：有超期时可点并提示查看，无超期则不可点", async () => {
		const mk = (plan: string) => [
			{
				path: "书架/借阅中.md",
				basename: "借阅中",
				extension: "md",
				name: "借阅中.md",
				stat: { mtime: Date.now(), ctime: 0, size: 100 },
				__fm: { 阅读状态: "在读", 开始日期: "2020-01-01", 计划日期: plan },
			},
		];

		// 有超期：计划日期已过
		const c1 = await open(BookshelfView, mk("2020-02-01"));
		const row1 = c1.querySelector(".vc-bs-borrow-overdue");
		expect(row1).toBeTruthy();
		expect(row1!.classList.contains("is-clickable")).toBe(true);
		expect(row1!.textContent ?? "").toContain("点击查看");

		// 无超期：计划日期在未来 → 不该出现超期行，更不该可点
		const c2 = await open(BookshelfView, mk("2099-01-01"));
		expect(c2.querySelector(".vc-bs-borrow-overdue")).toBeNull();
	});
});

// ──────────────────────────────────────────────────────────────────────────
// 回归护栏：已读事件流是「历史浏览视图」，不得用近 N 月窗口截断历史。
// 曾因遍历 recentMonths(...,12) 导致 >1 年前读完的笔记静默消失。
// 2026-10-06 卡片化后补一层：更早的月份**默认折叠**（省纵向空间），
// 但月份头必须仍在、篇数必须正确，且点一下能把卡片展开出来 ——
// 「折叠」可以，「静默丢弃」不行。
// ──────────────────────────────────────────────────────────────────────────
describe("已读事件流：历史不截断", () => {
	it("很久以前（3 年前）读完的笔记：月份仍在、篇数正确、可展开看到卡片", async () => {
		const now = new Date();
		const old = new Date(now.getFullYear() - 3, now.getMonth(), 15);
		const files = _doneFiles([
			{ name: "今年读完", done: _localKey(now), mtimeDaysAgo: 0 },
			{ name: "三年前读完", done: _localKey(old), mtimeDaysAgo: 1100 },
		]);
		const container = await open(BookshelfView, files);
		const btns = Array.from(container.querySelectorAll(".vc-bs-mode-btn"));
		const streamBtn = btns.find((b) => (b.textContent ?? "").includes("事件流"));
		expect(streamBtn).toBeTruthy();
		streamBtn!.click();
		await new Promise((r) => setTimeout(r, 400));

		// 两个不同月份 → 两个月份分组，一个都没丢
		const heads = Array.from(container.querySelectorAll(".vc-bs-stream-head"));
		expect(heads.length).toBe(2);
		const oldKey = _localKey(old).slice(0, 7);
		const oldHead = heads.find((h) => (h.textContent ?? "").includes(oldKey));
		expect(oldHead).toBeTruthy();
		// 折叠时篇数仍要写对，否则用户无从判断「里面还有多少」
		expect(oldHead!.textContent ?? "").toContain("1 篇");
		// 3 年前超出「近 3 个月」默认展开窗口 → 折叠（aria-expanded=false）
		expect(oldHead!.classList.contains("is-folded")).toBe(true);
		expect(oldHead!.getAttribute("aria-expanded")).toBe("false");

		// 点开 → 卡片真的渲染出来（「折叠」不等于「丢数据」）
		const before = container.querySelectorAll(".vc-bs-scard").length;
		(oldHead as HTMLElement).click();
		const names = Array.from(container.querySelectorAll(".vc-bs-scard-title")).map(
			(e) => e.textContent ?? "",
		);
		expect(names).toContain("今年读完");
		expect(names).toContain("三年前读完");
		expect(container.querySelectorAll(".vc-bs-scard").length).toBe(before + 1);
		expect(oldHead!.getAttribute("aria-expanded")).toBe("true");

		// 再点收起 → 卡片移除、状态写回（折叠态必须能来回切，不能一次性）
		(oldHead as HTMLElement).click();
		expect(container.querySelectorAll(".vc-bs-scard").length).toBe(before);
		expect(
			Array.from(container.querySelectorAll(".vc-bs-scard-title")).map(
				(e) => e.textContent ?? "",
			),
		).not.toContain("三年前读完");
	});
});

// ──────────────────────────────────────────────────────────────────────────
// 书架：今日整理进度条（每日目标）+ 总整理进度水位池（2026-11-17 新增）
// 两者都只读既有口径（今日已读 / 已读 ÷ 总数），这里钉死的是「分母从哪来」：
// 目标没设时不得渲染 0/0 的空进度条；水位池是并存读法，不能替换三段条。
// ──────────────────────────────────────────────────────────────────────────
describe("书架：今日整理进度条 + 总整理进度水位池", () => {
	const _now = new Date();
	const _today = _localKey(_now);
	/** 2 篇今天读完 + 3 篇未读（今日 2 / 共 5 → 水位 40%）。 */
	function mixedFiles() {
		return [
			..._doneFiles([
				{ name: "今日甲", done: _today, mtimeDaysAgo: 0 },
				{ name: "今日乙", done: _today, mtimeDaysAgo: 0 },
			]),
			...Array.from({ length: 3 }, (_, i) => ({
				path: `书架/未读${i}.md`,
				basename: `未读${i}`,
				extension: "md",
				name: `未读${i}.md`,
				stat: { mtime: Date.now(), ctime: 0, size: 10 },
				__fm: { 阅读状态: "未读" },
			})),
		];
	}

	it("每日整理目标：渲染「今日已读 / 目标」进度条，宽度按比例", async () => {
		const container = await open(BookshelfView, mixedFiles(), { dailyReadGoal: 4 });
		const card = container.querySelector(".vc-bs-readcount-card")!;
		const bar = card.querySelector(".vc-bs-dailybar") as HTMLElement;
		expect(bar).toBeTruthy();
		expect(bar.classList.contains("is-done")).toBe(false);
		const val = bar.querySelector(".vc-bs-dailybar-val")?.textContent ?? "";
		expect(val).toContain("2 / 4");
		expect(val).toContain("还差 2");
		expect((bar.querySelector(".vc-bs-dailybar-fill") as HTMLElement).style.width).toBe("50%");
		// 挂在「已读统计」卡内部 —— 不新增卡片，避免同一个数字在两张卡里各说一遍
		expect(container.querySelectorAll(".vc-bs-dailybar").length).toBe(1);
	});

	it("达标态：今日已读 ≥ 目标 → is-done + 已达标文案", async () => {
		const container = await open(BookshelfView, mixedFiles(), { dailyReadGoal: 2 });
		const bar = container.querySelector(".vc-bs-dailybar") as HTMLElement;
		expect(bar.classList.contains("is-done")).toBe(true);
		expect(bar.querySelector(".vc-bs-dailybar-val")?.textContent).toContain("已达标");
	});

	it("目标为 0 且没有整理计划 → 不渲染空进度条（不占位、不显示 0/0）", async () => {
		const container = await open(BookshelfView, mixedFiles(), { dailyReadGoal: 0 });
		expect(container.querySelector(".vc-bs-dailybar")).toBeNull();
	});

	it("水位池：水位高度 = 已读 / 总数，与三段条同口径（共用 classify 结果）", async () => {
		const container = await open(BookshelfView, mixedFiles());
		const card = container.querySelector(".vc-bs-readprog-card")!;
		const water = card.querySelector(".vc-bs-pool-water") as HTMLElement;
		expect(water).toBeTruthy();
		// 2 已读 / 共 5 → 40%
		expect(parseFloat(water.style.height)).toBeCloseTo(40, 1);
		expect(card.querySelector(".vc-bs-pool-pct")?.textContent).toBe("40%");
		expect(card.querySelector(".vc-bs-pool-note")?.textContent ?? "").toContain("还剩 3 篇待整理");
		// 三段条仍在：水位池是并存的第二种读法，不是替换（未读 3 / 已读 2；为 0 的在读段不占位）
		expect(card.querySelectorAll(".vc-bs-readprog-seg").length).toBe(2);
	});

	it("全部整理完成：水位 100% + 满池文案", async () => {
		const files = _doneFiles([
			{ name: "甲", done: _today, mtimeDaysAgo: 0 },
			{ name: "乙", done: _today, mtimeDaysAgo: 0 },
		]);
		const container = await open(BookshelfView, files);
		const card = container.querySelector(".vc-bs-readprog-card")!;
		const water = card.querySelector(".vc-bs-pool-water") as HTMLElement;
		expect(parseFloat(water.style.height)).toBeCloseTo(100, 1);
		expect(card.querySelector(".vc-bs-pool-note")?.textContent).toContain("全部整理完成");
	});
});
