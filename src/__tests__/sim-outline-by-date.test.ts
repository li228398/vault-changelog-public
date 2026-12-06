/**
 * @jest-environment jsdom
 */

/**
 * 时间跨文档大纲（侧栏）冒烟护栏。
 *
 * 契约要点（方案 + 用户补充约束，2026-10-09）：
 *  ① 日历只切日期，树按「date == 选中日」的 ChangelogEvent 聚合；
 *  ② 叶子 = 大纲条目（不是整文件 FileChange）——同一文件在别天的条目不会混进当天；
 *  ③ 顶层按文件分组，显示条目数与字数；
 *  ④ 概要行显示「共 N 条大纲 · M 字」。
 */

import { polyfillDom } from "./_sim-dom";
import {
	OutlineByDateView,
	OUTLINE_BY_DATE_VIEW_TYPE,
	heatTier,
	heatRange,
} from "../views/outline-by-date-view";
import { dateKey } from "../utils/date";
import { Menu, Modal, TFile } from "obsidian";

polyfillDom();

/**
 * 「⋯」菜单按平台坑（点开要被同一次点击关掉）用 `setTimeout(…, 0)` 弹出，
 * 每例收尾放一拍把定时器跑掉，否则 jsdom 会滞留 pending timer（全量跑时触发 worker 未优雅退出）。
 */
afterEach(async () => {
	await new Promise((r) => setTimeout(r, 0));
});

/** 视图默认选中「今天」，故用例里的事件日期必须按当天动态生成 —— 写死日期一换天就红。 */
const TODAY = dateKey(new Date());
const YESTERDAY = dateKey(new Date(Date.now() - 86400000));

interface Ev {
	id: string;
	date: string;
	paths: string[];
	note?: string;
	/** 大纲收录写进来的标题层级（手动新建的没有） */
	level?: number;
	/** 导入日（整篇文件进库那天；与 date 是两个维度） */
	importDate?: string;
	status?: "pending" | "confirmed" | "ignored";
	source?: "manual" | "auto";
	createdAt?: number;
}

/** 内存版 ChangelogEvent 存储（绕过真实 adapter，专供单测）。 */
function memEvents(initial: Ev[] = []) {
	let store: Ev[] = [...initial];
	return {
		load: async () => [...store],
		add: async (e: Ev) => {
			store.push(e);
		},
		remove: async (id: string) => {
			store = store.filter((x) => x.id !== id);
		},
		update: async (id: string, patch: Partial<Ev>) => {
			const i = store.findIndex((x) => x.id === id);
			if (i >= 0) store[i] = { ...store[i], ...patch };
		},
		_store: () => store,
	};
}

function mockPlugin(
	events: ReturnType<typeof memEvents>,
	/** 库里真实存在的文件 → ctime（清理功能要按"文件创建日"判定可疑条目） */
	files: Record<string, number> = {},
	/** 文件正文（章节字数要读正文才知道每节多长） */
	contents: Record<string, string> = {},
	/** 快照后端（「按写作日重排」用；null = 没有本地快照历史） */
	snapshot: unknown = null,
) {
	const app = {
		vault: {
			adapter: { exists: async () => false, read: async () => "", write: async () => {} },
			getAbstractFileByPath: (p: string) =>
				Object.prototype.hasOwnProperty.call(files, p)
					? Object.assign(new TFile(), {
							path: p,
							extension: "md",
							stat: { ctime: files[p], mtime: files[p] },
						})
					: null,
			cachedRead: async (f: { path: string }) => contents[f.path] ?? "",
		},
		workspace: { getActiveFile: () => null },
		metadataCache: { on: () => ({}) },
	} as any;
	return {
		app,
		changeSource: null, // 后端未就绪也应优雅降级（热力只是锦上添花）
		events,
		settings: { outlineCalCollapsed: false, outlineCollapsedFiles: [], outlineGroupMode: "file" },
		// 折叠态会写进设置（persistCollapsed）；mock 里给个空实现即可
		saveSettings: async () => {},
		snapshot,
	} as any;
}

async function openView(
	events: ReturnType<typeof memEvents>,
	files: Record<string, number> = {},
	contents: Record<string, string> = {},
	snapshot: unknown = null,
): Promise<OutlineByDateView> {
	const plugin = mockPlugin(events, files, contents, snapshot);
	const view: any = new OutlineByDateView({} as any, plugin);
	view.app = plugin.app;
	const content = document.createElement("div");
	content.className = "view-content";
	view.containerEl = document.createElement("div");
	view.contentEl = content;
	view.registerEvent = () => {};
	await view.onOpen();
	for (let i = 0; i < 5; i++) await Promise.resolve();
	await new Promise((r) => setTimeout(r, 0));
	return view as OutlineByDateView;
}

function text(v: OutlineByDateView): string {
	return ((v as any).contentEl as HTMLElement).textContent ?? "";
}

/**
 * 头部（2026-10-30 BX-27）：概要 + 操作 + 「⋯」**同处一行**。
 * 概要元素 `.vc-obd-sum` 仍在，但里面只有一句话，全部操作都在头部的操作区。
 */
function headOf(v: OutlineByDateView): HTMLElement {
	return (v as any).contentEl.querySelector(".vc-obd-head") as HTMLElement;
}

/** 概要元素（日期 / 条数 / 字数那一句）。 */
function sumOf(v: OutlineByDateView): HTMLElement {
	return (v as any).contentEl.querySelector(".vc-obd-sum") as HTMLElement;
}

/**
 * 打开某个「⋯」并返回它的菜单项（2026-10-23 按钮收敛：低频操作不再是一排胶囊）。
 * Menu 桩把最近一次实例挂在 `__last`，`items[].handler` 就是 onClick。
 */
function openMore(host: HTMLElement): { titles: string[]; click: (label: string) => void } {
	const more = host.querySelector(".vc-obd-more") as HTMLElement | null;
	expect(more).toBeTruthy();
	more!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
	const menu = (Menu as any).__last;
	const items: any[] = menu?.items ?? [];
	return {
		titles: items.map((i) => String(i.title)),
		click: (label: string) => {
			const item = items.find((i) => String(i.title).includes(label));
			expect(item).toBeTruthy();
			item.handler?.(new MouseEvent("click"));
		},
	};
}

describe("时间跨文档大纲：渲染聚合", () => {
	it("按文件分组、显示条目数与字数，且只收当日条目（不混别的日期）", async () => {
		const events = memEvents([
			{ id: "1", date: TODAY, paths: ["健康日志.md"], note: "散步三十分钟", source: "manual", createdAt: 1 },
			{ id: "2", date: TODAY, paths: ["健康日志.md"], note: "冥想打卡", source: "manual", createdAt: 2 },
			{ id: "3", date: TODAY, paths: ["昆仑山设定.md"], note: "地理草稿更新", source: "manual", createdAt: 3 },
			// 同一文件、不同日期：不应出现在今天
			{ id: "4", date: YESTERDAY, paths: ["健康日志.md"], note: "昨天写的，今天不该出现", source: "manual", createdAt: 4 },
			// 被忽略的事件不计入
			{ id: "5", date: TODAY, paths: ["噪音.md"], note: "忽略我", status: "ignored", source: "auto", createdAt: 5 },
		]);
		const v = await openView(events);
		const t = text(v);
		// 概要：3 条（忽略的那条不算）+ 字数合计（BX-27 后概要走短格式「10-30 · 共 3 条 · … 字」）
		expect(t).toContain("共 3 条");
		expect(t).toContain("字");
		// 两个文件分组都出现
		expect(t).toContain("健康日志.md");
		expect(t).toContain("昆仑山设定.md");
		// 别天 / 忽略项都不出现
		expect(t).not.toContain("昨天写的");
		expect(t).not.toContain("噪音.md");
	});

	it("空日期：显示空态、不报错", async () => {
		const v = await openView(memEvents());
		const t = text(v);
		// 打磨（2026-10-15）：空态文案改为更主动的引导，并附「收录这天的导入」按钮
		expect(t).toContain("这一天还没有大纲条目。");
		// 2026-10-23：口径改成「文件创建时间」，按钮文案随之改为「收这天创建的」
		expect(t).toContain("收这天创建的");
	});

	it("打磨（2026-10-15）：头部不再竖排 —— 不放视图标题，按钮自带文案，窄栏也不挤压", async () => {
		const v = await openView(memEvents());
		const head = headOf(v);
		expect(head).not.toBeNull();
		// 视图名交给侧栏 tab；头部里再写一遍会在窄栏被压成 1 字宽（竖排元凶）
		expect(head.textContent).not.toContain("时间跨文档大纲");
		expect(head.textContent).toContain("今天");
		expect(head.textContent).toContain("日历");
		// 2026-10-30 BX-27：「收录」从直给降级到 ⋯（低频，空态里另有入口）
		expect(openMore(head).titles.some((t) => t.includes("收录"))).toBe(true);
	});

	it("2026-10-23 按钮收敛 + 2026-10-30 BX-27：一行内 3 颗直给 + 主 CTA + 「⋯」，低频项进菜单且都带 aria-label", async () => {
		const v = await openView(memEvents());
		const head = headOf(v);
		const btns = [...head.querySelectorAll("button")] as HTMLElement[];
		// VC-22（2026-11-13 拍板）：新建收进「⋯」，直给 = 今天 / 日历 + ⋯。
		// 收录 / 全部收起 / 补录 / 清理 / 重排仍在「⋯」（360px 侧栏里才放得下"共 N 条"）
		expect(btns.map((b) => b.getAttribute("aria-label"))).toEqual([
			"今天",
			"日历",
			expect.stringContaining("更多"),
		]);
		// 手机/窄栏靠 aria-label 说清动作，每颗都必须有
		for (const b of btns) expect(b.getAttribute("aria-label")).toBeTruthy();
		// 头部不再留实心主 CTA（新建已收进 ⋯，一屏一颗都不留）
		expect(head.querySelectorAll("button.is-primary").length).toBe(0);
		// 形态切换 / 补录条目不再各占一个胶囊；新建条目必须在 ⋯ 第一项
		const more = openMore(head);
		expect(more.titles[0]).toContain("新建条目");
		expect(more.titles.some((t) => t.includes("时间轴"))).toBe(true);
		expect(more.titles.some((t) => t.includes("补录条目"))).toBe(true);
	});

	it("BX-27：第一行内部保持一行 —— 概要与操作同处 .vc-obd-head，概要不含任何按钮（VC-23 的筛选在第二行，用户允许最多两行）", async () => {
		const v = await openView(
			memEvents([
				{ id: "1", date: TODAY, paths: ["a.md"], note: "甲", source: "manual", createdAt: 1 },
				{ id: "2", date: TODAY, paths: ["b.md"], note: "乙", source: "manual", createdAt: 2 },
			]),
		);
		const head = headOf(v);
		// 概要挂在头部内部（不再是兄弟行）
		const sum = sumOf(v);
		expect(head.contains(sum)).toBe(true);
		expect(sum.querySelectorAll("button").length).toBe(0);
		// 头部之后紧跟日历/列表，没有第二个工具条行
		expect((v as any).contentEl.querySelectorAll(".vc-obd-head").length).toBe(1);
		expect((v as any).contentEl.querySelectorAll(".vc-obd-sum").length).toBe(1);
		// 2026-12-02 任务③：全局折叠从「⋯」移到第二行右端（两颗纯图标）；⋯ 里不再重复同一动作
		const more = openMore(head);
		expect(more.titles.some((t) => t.includes("全部收起") || t.includes("全部展开"))).toBe(
			false,
		);
		const acts = (v as any).contentEl.querySelector(".vc-obd-scope-act") as HTMLElement;
		expect(acts).toBeTruthy();
		expect(acts.querySelectorAll("button").length).toBe(2);
		// 纯图标必须有说明（手机没有 hover）
		for (const b of [...acts.querySelectorAll("button")] as HTMLElement[]) {
			expect(b.getAttribute("aria-label")).toBeTruthy();
			expect(b.getAttribute("title")).toBeTruthy();
		}
	});

	it("后端未就绪（changeSource=null）也能渲染，不报「加载失败」", async () => {
		const v = await openView(memEvents([
			{ id: "1", date: TODAY, paths: ["a.md"], note: "hi", source: "manual", createdAt: 1 },
		]));
		expect(text(v)).not.toContain("加载失败");
		expect(text(v)).toContain("共 1 条");
	});

	it("打磨（2026-10-15）：文件分组可折叠 —— 点组头收起/展开该文件的条目，并写进设置", async () => {
		const events = memEvents([
			{ id: "1", date: TODAY, paths: ["健康日志.md"], note: "散步三十分钟", source: "manual", createdAt: 1 },
			{ id: "2", date: TODAY, paths: ["昆仑山设定.md"], note: "地理草稿更新", source: "manual", createdAt: 2 },
		]);
		const v = await openView(events);
		const head = (v as any).contentEl.querySelector(".vc-obd-group-head") as HTMLElement;
		expect(head).not.toBeNull();
		// 组体紧跟在组头之后：折叠 = 给它挂 is-collapsed（CSS 里 display:none）
		const body = head.nextElementSibling as HTMLElement;
		expect(body).not.toBeNull();
		expect(body.classList.contains("is-collapsed")).toBe(false);
		// 组头有箭头图标（折叠提示），且带了本组条目数
		expect(head.querySelector(".vc-obd-caret")).not.toBeNull();
		expect(head.textContent).toContain("1 条");

		head.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(body.classList.contains("is-collapsed")).toBe(true);
		expect((v as any).plugin.settings.outlineCollapsedFiles).toContain("健康日志.md");
		// 折叠后组头文案提示「已折叠」，避免用户以为条目丢了
		expect(head.textContent).toContain("已折叠");

		head.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(body.classList.contains("is-collapsed")).toBe(false);
		expect((v as any).plugin.settings.outlineCollapsedFiles).not.toContain("健康日志.md");
	});

	it("视图类型常量非空", () => {
		expect(OUTLINE_BY_DATE_VIEW_TYPE).toMatch(/^vault-changelog-/);
	});
});

describe("热力图分级（2026-10-22）：复用变动日历阈值，不再写死 1/2/3/4", () => {
	const TH = [4, 9, 19, 49];

	it("按阈值分 5 档：0 条不染色，> 第 1 档上界才升档", () => {
		expect(heatTier(0, TH)).toBe(0);
		expect(heatTier(1, TH)).toBe(1);
		expect(heatTier(4, TH)).toBe(1);
		expect(heatTier(5, TH)).toBe(2);
		expect(heatTier(9, TH)).toBe(2);
		expect(heatTier(19, TH)).toBe(3);
		expect(heatTier(20, TH)).toBe(4);
		expect(heatTier(49, TH)).toBe(4);
		expect(heatTier(50, TH)).toBe(5);
		expect(heatTier(999, TH)).toBe(5);
	});

	it("图例区间文案与实际分档一致（不会再出现「只到 4 条」的误导）", () => {
		expect(heatRange(1, TH)).toBe("1–4");
		expect(heatRange(2, TH)).toBe("5–9");
		expect(heatRange(3, TH)).toBe("10–19");
		expect(heatRange(4, TH)).toBe("20–49");
		expect(heatRange(5, TH)).toBe("50+");
	});

	it("阈值取自设置 settings.heatThresholds（视图里没有第二套写死的分级）", async () => {
		const v = await openView(memEvents([
			{ id: "1", date: TODAY, paths: ["a.md"], note: "hi", source: "manual", createdAt: 1 },
		]));
		(v as any).plugin.settings.heatThresholds = [1, 2, 3, 4];
		await (v as any).render();
		const titles = [...((v as any).contentEl as HTMLElement).querySelectorAll(".vc-obd-legend-swatch")].map(
			(s) => (s as HTMLElement).title,
		);
		expect(titles).toEqual(["1–1 条", "2–2 条", "3–3 条", "4–4 条", "5+ 条"]);
	});
});

describe("章节字数（2026-10-22）：显示这一节的篇幅，不是标题本身的字数", () => {
	it("条目右侧 = 这一节的正文字数（含子节）；组头与当日合计同步回填", async () => {
		const body = [
			"# 读书-08",
			"",
			"今天读了一本讲联邦制的书，记了三段笔记，每段都挺长，一共写了不少字，值得回看。",
			"",
			"## 摘录一",
			"联邦制的前提是自治与共治之间的平衡。",
		].join("\n");
		const v = await openView(
			memEvents([
				{ id: "1", date: TODAY, paths: ["读书.md"], note: "读书-08", level: 1, source: "manual", createdAt: 1 },
			]),
			{ "读书.md": Date.now() },
			{ "读书.md": body },
		);
		for (let i = 0; i < 20; i++) await Promise.resolve();
		const el = (v as any).contentEl as HTMLElement;

		const wc = el.querySelector(".vc-obd-item-wc") as HTMLElement;
		const num = Number((wc.textContent ?? "").replace(/[^\d]/g, ""));
		// 只数标题「读书-08」是 4 个字；这一节实际有几十字 —— 这就是用户报的那个 bug
		expect(num).toBeGreaterThan(30);

		expect((el.querySelector("[data-wc-file]") as HTMLElement).textContent).toContain("字");
		const total = el.querySelector("[data-wc-total]") as HTMLElement;
		expect(total.textContent).toContain("共 1 条");
		expect(total.textContent).not.toContain("…");
	});

	it("文件里找不到这个标题（被改名/删除）→ 显示可处理的「已失效」入口（VC-20）", async () => {
		const v = await openView(
			memEvents([
				{ id: "1", date: TODAY, paths: ["读书.md"], note: "已删掉的小节", level: 2, source: "manual", createdAt: 1 },
			]),
			{ "读书.md": Date.now() },
			{ "读书.md": "# 读书-08\n只有这一节" },
		);
		for (let i = 0; i < 20; i++) await Promise.resolve();
		const wc = ((v as any).contentEl as HTMLElement).querySelector(".vc-obd-item-wc") as HTMLElement;
		expect(wc.textContent).toBe("已失效 · ?");
		expect(wc.classList.contains("is-stale")).toBe(true);
		expect(wc.getAttribute("role")).toBe("button");
		expect(wc.getAttribute("title")).toContain("重新扫描");

		// VC-20 补强（2026-11-14）：只有一个 role 是假可达 ——
		// 必须真进 Tab 序列、真能回车唤起、菜单三件事齐全。
		expect(wc.getAttribute("tabindex")).toBe("0");
		expect(wc.getAttribute("aria-label")).toContain("按回车可处理");

		wc.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await new Promise((r) => setTimeout(r, 0));
		const titles = (
			((Menu as any).__last?.items ?? []) as Array<{ title: string }>
		).map((i) => i.title);
		expect(titles).toEqual(["为什么已失效", "重新扫描这篇", "从大纲移除这一条…"]);
	});
});

describe("导入日口径已退役（2026-10-23 用户反馈：一直有 bug）", () => {
	it("一律按条目日期（大纲实际写入日）：老文章今天导入 → 今天这页看不到，也没有「看导入日」按钮", async () => {
		const events = memEvents([
			{
				id: "1",
				date: "2024-05-01",
				importDate: TODAY,
				paths: ["老文章.md"],
				note: "甲",
				level: 1,
				source: "manual",
				createdAt: 1,
			},
		]);
		const v = await openView(events);
		expect(text(v)).toContain("这一天还没有大纲条目");
		// 按钮已移除：不再提供导入日口径
		const btn = [...((v as any).contentEl as HTMLElement).querySelectorAll(".vc-obd-head button")].find(
			(b) => (b.textContent ?? "").includes("看导入日"),
		);
		expect(btn).toBeFalsy();
		expect((v as any).plugin.settings.outlineDateBasis).not.toBe("import");
	});
});

describe("按真实写作日重排（2026-10-23）", () => {
	/** 假快照后端：版本链倒序给，内容按 ref 查（与真实 SnapshotBackend 同形状）。 */
	function fakeSnapshot(
		versions: Array<{ ref: string; ts: string; text: string; hasContent?: boolean }>,
	) {
		return {
			getFileHistory: async () =>
				[...versions]
					.reverse()
					.map((v) => ({ ref: v.ref, timestamp: new Date(v.ts).getTime(), hasContent: v.hasContent ?? true })),
			getFileContent: async (ref: string) => versions.find((v) => v.ref === ref)?.text ?? "",
		};
	}

	const OLD_DAY = dateKey(new Date(Date.now() - 18 * 86400000));
	const MID_DAY = dateKey(new Date(Date.now() - 16 * 86400000));

	it("有快照后端才出现入口；没有就不占版面", async () => {
		const events = memEvents([
			{ id: "1", date: TODAY, paths: ["读书.md"], note: "甲", level: 1, source: "manual", createdAt: 1 },
		]);
		const withSnap = await openView(events, {}, {}, fakeSnapshot([{ ref: "r1", ts: "2026-10-05T10:00:00", text: "# 甲" }]));
		expect(openMore(headOf(withSnap)).titles.some((t) => t.includes("按写作日重排"))).toBe(true);

		const noSnap = await openView(events);
		// 没有快照后端 → 菜单里不出现「按写作日重排」（不占版面、也不给点了没用的入口）
		expect(openMore(headOf(noSnap)).titles.some((t) => t.includes("按写作日重排"))).toBe(false);
	});

	it("条目记在「收录这天」但快照里是更早写的 → 弹出重排预览（默认全选，可取消）", async () => {
		const events = memEvents([
			{ id: "1", date: TODAY, paths: ["读书.md"], note: "甲", level: 1, source: "manual", createdAt: 1 },
			{ id: "2", date: TODAY, paths: ["读书.md"], note: "乙", level: 1, source: "manual", createdAt: 2 },
		]);
		const snapshot = fakeSnapshot([
			{ ref: "r1", ts: `${OLD_DAY}T10:00:00`, text: "# 甲\n甲的正文" },
			{ ref: "r2", ts: `${MID_DAY}T21:00:00`, text: "# 甲\n甲的正文\n# 乙\n乙的第一版" },
		]);
		const v = await openView(events, {}, {}, snapshot);
		const spy = jest.spyOn(Modal.prototype, "open");
		openMore(headOf(v)).click("按写作日重排");
		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(spy).toHaveBeenCalled(); // 有可重排的条目 → 弹预览
		spy.mockRestore();
	});

	it("执行重排只改 date，note / paths / createdAt 一律不动", async () => {
		const events = memEvents([
			{ id: "1", date: TODAY, paths: ["读书.md"], note: "甲", level: 1, source: "manual", createdAt: 7 },
		]);
		const v = await openView(
			events,
			{},
			{},
			fakeSnapshot([{ ref: "r1", ts: `${OLD_DAY}T10:00:00`, text: "# 甲" }]),
		);
		await (v as any).applyRedate([{ ev: { id: "1" }, to: OLD_DAY }]);
		const e = (await events.load()).find((x: any) => x.id === "1") as any;
		expect(e.date).toBe(OLD_DAY);
		expect(e.note).toBe("甲");
		expect(e.paths).toEqual(["读书.md"]);
		expect(e.createdAt).toBe(7);
	});

	it("条目本来就写在今天 → 不弹窗（不该制造无意义的改动）", async () => {
		const events = memEvents([
			{ id: "1", date: TODAY, paths: ["读书.md"], note: "甲", level: 1, source: "manual", createdAt: 1 },
		]);
		const v = await openView(
			events,
			{},
			{},
			fakeSnapshot([{ ref: "r1", ts: `${TODAY}T10:00:00`, text: "# 甲\n今天刚写" }]),
		);
		const spy = jest.spyOn(Modal.prototype, "open");
		openMore(headOf(v)).click("按写作日重排");
		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(spy).not.toHaveBeenCalled();
		spy.mockRestore();
	});
});

describe("当日时间轴（2026-10-22）：按收录时刻分簇，形态可切换并持久化", () => {
	/** 今天某时某刻的毫秒时间戳（本地时区，与 hhmm() 口径一致）。 */
	function at(h: number, m: number): number {
		const d = new Date();
		d.setHours(h, m, 0, 0);
		return d.getTime();
	}

	it("点「时间轴」→ 按 HH:mm 分簇；同刻批量收录合成一组；形态写进设置", async () => {
		const events = memEvents([
			{ id: "1", date: TODAY, paths: ["a.md"], note: "甲", source: "auto", createdAt: at(9, 5) },
			{ id: "2", date: TODAY, paths: ["a.md"], note: "乙", source: "auto", createdAt: at(9, 5) },
			{ id: "3", date: TODAY, paths: ["b.md"], note: "丙", source: "auto", createdAt: at(9, 5) },
			{ id: "4", date: TODAY, paths: ["b.md"], note: "丁", source: "auto", createdAt: at(14, 30) },
			{ id: "5", date: TODAY, paths: ["b.md"], note: "戊", source: "auto", createdAt: at(14, 30) },
			{ id: "6", date: TODAY, paths: ["b.md"], note: "己", source: "auto", createdAt: at(14, 30) },
			{ id: "7", date: TODAY, paths: ["b.md"], note: "庚", source: "auto", createdAt: at(14, 30) },
		]);
		const v = await openView(events);
		const content = (v as any).contentEl as HTMLElement;

		// 默认按文件：时间轴节点一个都没有
		expect(content.querySelectorAll(".vc-obd-tl-row").length).toBe(0);

		// 2026-10-23：形态切换收进头部「⋯」，不再单独占一颗胶囊
		openMore(content.querySelector(".vc-obd-head") as HTMLElement).click("时间轴");
		for (let i = 0; i < 5; i++) await Promise.resolve();

		const rows = [...content.querySelectorAll(".vc-obd-tl-row")];
		expect(rows.length).toBe(2);
		expect(rows.map((r) => r.querySelector(".vc-obd-tl-time")?.textContent)).toEqual(["09:05", "14:30"]);
		// 3 条那簇展开；4 条那簇默认折叠（批量收录不摊一屏）
		expect(rows[0].querySelector(".vc-obd-tl-list")?.classList.contains("is-collapsed")).toBe(false);
		expect(rows[1].querySelector(".vc-obd-tl-list")?.classList.contains("is-collapsed")).toBe(true);
		// 2026-11-29：时间轴也有来源分组头了，条目不再重复标文件名。
		expect(rows[0].querySelector(".vc-obd-item-file")).toBeNull();
		const srcs = [...rows[0].querySelectorAll(".vc-obd-tl-src-name")].map((n) => n.textContent);
		expect(srcs).toEqual(["a.md", "b.md"]);
		expect(rows[0].querySelector(".vc-obd-tl-count")?.textContent).toBe("3 条 · 2 个文档");
		// 形态持久化：视图重建后仍是时间轴
		expect((v as any).plugin.settings.outlineGroupMode).toBe("timeline");
	});

	it("无 createdAt 的老条目归到「未知」簇，排在最后", async () => {
		const events = memEvents([
			{ id: "1", date: TODAY, paths: ["a.md"], note: "有时刻", source: "auto", createdAt: at(8, 0) },
			{ id: "2", date: TODAY, paths: ["a.md"], note: "老数据", source: "auto" },
		]);
		const v = await openView(events);
		const content = (v as any).contentEl as HTMLElement;
		(v as any).groupMode = "timeline";
		(v as any).plugin.settings.outlineGroupMode = "timeline";
		await (v as any).render();
		const times = [...content.querySelectorAll(".vc-obd-tl-time")].map((t) => t.textContent);
		expect(times).toEqual(["08:00", "未知"]);
	});
});

describe("清理可疑条目（2026-10-22）：只对「文件创建日 ≠ 当天」的收录条目出现", () => {
	const OLD = Date.now() - 30 * 86400000;

	it("存在旧文档被整篇收录的条目 → 概要行出现「清理可疑 N」", async () => {
		const v = await openView(
			memEvents([
				{ id: "1", date: TODAY, paths: ["旧笔记.md"], note: "历史标题", level: 2, source: "manual", createdAt: 1 },
				{ id: "2", date: TODAY, paths: ["今日.md"], note: "今天新建", level: 1, source: "manual", createdAt: 2 },
			]),
			{ "旧笔记.md": OLD, "今日.md": Date.now() },
		);
		const more = openMore(headOf(v));
		expect(more.titles.some((t) => t.includes("清理可疑 1"))).toBe(true); // 只有「旧笔记.md」那一条
	});

	it("文件创建日就是当天 → 不出现清理入口（不误伤今天真新增）", async () => {
		const v = await openView(
			memEvents([{ id: "1", date: TODAY, paths: ["今日.md"], note: "今天新建", level: 1, source: "manual", createdAt: 1 }]),
			{ "今日.md": Date.now() },
		);
		// 没有可疑条目 → 菜单里不出现「清理可疑」（常见日子只有 3 颗直给 + ⋯，干净）
		expect(openMore(headOf(v)).titles.some((t) => t.includes("清理可疑"))).toBe(false);
	});
});

describe("条目视觉（2026-10-22 / 2026-10-29 BX-21）：按层级缩进 + 去掉冗余底色/色条", () => {
	it("H1 不缩进、H2 右移 16px（12px 在窄栏里看不出层级）；不再有静态灰底与逐条文件色条", async () => {
		const v = await openView(memEvents([
			{ id: "1", date: TODAY, paths: ["a.md"], note: "文档标题", level: 1, source: "auto", createdAt: 1 },
			{ id: "2", date: TODAY, paths: ["a.md"], note: "二级小节", level: 2, source: "auto", createdAt: 2 },
			{ id: "3", date: TODAY, paths: ["a.md"], note: "三级小节", level: 3, source: "auto", createdAt: 3 },
		]));
		const items = [...((v as any).contentEl as HTMLElement).querySelectorAll(".vc-obd-item")] as HTMLElement[];
		expect(items.length).toBe(3);
		expect(items.map((i) => i.dataset.lv)).toEqual(["1", "2", "3"]);
		expect(items.map((i) => i.style.paddingLeft)).toEqual(["6px", "22px", "38px"]);
		// 静态底色交给 CSS（内联 background 会压住 CSS 的 hover 规则）
		expect(items[0].style.background).toBe("");
		// 逐条 3px 文件色条已去掉：组头色点已经表达「来自哪个文件」
		const bars = [...((v as any).contentEl as HTMLElement).querySelectorAll(".vc-obd-item span")].filter(
			(s) => (s as HTMLElement).style.width === "3px",
		);
		expect(bars.length).toBe(0);
	});
});
