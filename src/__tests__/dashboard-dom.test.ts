/** @jest-environment jsdom */
/**
 * 看板 DOM 渲染冒烟（jsdom）。
 *
 * 直接驱动看板各「app-free」卡片构建器（ui/components.ts），用真实数据管线
 * loadMonth 供数，验证 createEl 链式调用不崩、产出真实 DOM 结构。
 *
 * 之所以只测构建器而非整个 ItemView：看板 doRender 耦合 vault / metadataCache /
 * events / changeSource 等一整层 Obsidian（150+ 处调用），完整 mock 成本高且易假阳
 * （见 dashboard-datasource.test.ts 顶部说明）。卡片构建器才是真正产出 DOM、会崩的
 * 一层，且只依赖 createEl + setIcon/setTooltip（shim 已提供），可在 jsdom 下真渲染。
 */
import { loadMonth } from "../ui/loader";
import type { ChangelogState } from "../store";
import { sumNet } from "../utils/agg";
import type { ChangeSource, DayEntry, FileChange, ChangeStatus } from "../models";
import {
	buildCard,
	buildStats,
	buildStatusDist,
	buildTopFiles,
	buildWeekdayDist,
	buildContribCalendar,
	buildTrendChart,
	buildHeatmap,
	buildDailyReportCard,
	buildWritingProfile,
	buildInsightContent,
	buildFilterCapsule,
	buildStatusFilterBar,
} from "../ui/components";

// ── jsdom 下补齐 Obsidian 的 HTMLElement 扩展方法（createEl/createDiv/...）──
function applyOpts(el: HTMLElement, opts: any): void {
	if (!opts) return;
	if (opts.text != null) el.textContent = String(opts.text);
	if (opts.cls) {
		const list = Array.isArray(opts.cls) ? opts.cls : [opts.cls];
		list.forEach((c: string) =>
			c && String(c).split(/\s+/).forEach((t) => t && el.classList.add(t)),
		);
	}
	if (opts.attr) for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, String(v));
	if (opts.href != null) el.setAttribute("href", opts.href);
	if (opts.type != null) el.setAttribute("type", opts.type);
	if (opts.placeholder != null) el.setAttribute("placeholder", opts.placeholder);
	if (opts.title != null) el.setAttribute("title", opts.title);
}
(HTMLElement as any).prototype.createEl = function (tag: string, opts?: any) {
	const el = document.createElement(tag);
	applyOpts(el, opts);
	this.appendChild(el);
	return el;
};
(HTMLElement as any).prototype.createDiv = function (cls?: any, opts?: any) {
	const el = document.createElement("div");
	const o = typeof cls === "object" ? cls : opts;
	if (typeof cls === "string") el.classList.add(cls);
	else if (Array.isArray(cls)) cls.forEach((c: string) => c && el.classList.add(c));
	applyOpts(el, o);
	this.appendChild(el);
	return el;
};
(HTMLElement as any).prototype.createSpan = function (cls?: any, opts?: any) {
	const el = document.createElement("span");
	const o = typeof cls === "object" ? cls : opts;
	if (typeof cls === "string") el.classList.add(cls);
	else if (Array.isArray(cls)) cls.forEach((c: string) => c && el.classList.add(c));
	applyOpts(el, o);
	this.appendChild(el);
	return el;
};
(HTMLElement as any).prototype.empty = function () {
	while (this.firstChild) this.removeChild(this.firstChild);
};
(HTMLElement as any).prototype.setText = function (t: string) {
	this.textContent = t;
};
(HTMLElement as any).prototype.addClass = function (c: string) {
	String(c).split(/\s+/).forEach((t: string) => t && this.classList.add(t));
};
(HTMLElement as any).prototype.removeClass = function (c: string) {
	String(c).split(/\s+/).forEach((t: string) => t && this.classList.remove(t));
};
(HTMLElement as any).prototype.toggleClass = function (c: string, on?: boolean) {
	this.classList.toggle(c, on);
};
(HTMLElement as any).prototype.setAttr = function (n: string, v: any) {
	this.setAttribute(n, String(v));
};

// ── Obsidian 全局工具函数（运行时由 Obsidian 提供，jsdom 下须补齐）──
(globalThis as any).createEl = function (tag: string, opts?: any) {
	const el = document.createElement(tag);
	applyOpts(el, opts);
	return el;
};
(globalThis as any).createDiv = function (cls?: any, opts?: any) {
	const el = document.createElement("div");
	const o = typeof cls === "object" ? cls : opts;
	if (typeof cls === "string") String(cls).split(/\s+/).forEach((t: string) => t && el.classList.add(t));
	else if (Array.isArray(cls)) cls.forEach((c: string) => c && el.classList.add(c));
	applyOpts(el, o);
	return el;
};
(globalThis as any).createSpan = function (cls?: any, opts?: any) {
	const el = document.createElement("span");
	const o = typeof cls === "object" ? cls : opts;
	if (typeof cls === "string") String(cls).split(/\s+/).forEach((t: string) => t && el.classList.add(t));
	else if (Array.isArray(cls)) cls.forEach((c: string) => c && el.classList.add(c));
	applyOpts(el, o);
	return el;
};

// ── 样本数据（覆盖多状态 / 多日 / 正负净字）──
const MONTH = "2026-07";
function makeData() {
	const entries: DayEntry[] = [
		{ date: "2026-07-01", added: 3, modified: 2, deleted: 1, totalChanges: 6, words: 1200, addedWords: 800, removedWords: 200, versions: [] },
		{ date: "2026-07-02", added: 1, modified: 5, deleted: 0, totalChanges: 6, words: 800, addedWords: 500, removedWords: 100, versions: [] },
		{ date: "2026-07-03", added: 2, modified: 1, deleted: 1, totalChanges: 4, words: 600, addedWords: 300, removedWords: 300, versions: [] },
		{ date: "2026-07-05", added: 0, modified: 3, deleted: 0, totalChanges: 3, words: 200, addedWords: 0, removedWords: 50, versions: [] },
		{ date: "2026-07-08", added: 4, modified: 0, deleted: 2, totalChanges: 6, words: 1500, addedWords: 1000, removedWords: 400, versions: [] },
	];
	const mk = (path: string, status: ChangeStatus, day: string, net: number): FileChange => ({
		date: day,
		path,
		status,
		timestamp: `${day}T09:00:00`,
		ref: "r",
		addedLines: 5,
		removedLines: 2,
		words: 100,
		netWords: net,
		message: "",
		versionRef: "r",
		firstRef: "",
		firstStatus: "modified",
		firstTs: "",
	});
	const changes: FileChange[] = [
		mk("a.md", "added", "2026-07-01", 500),
		mk("b.md", "modified", "2026-07-01", 300),
		mk("c.md", "deleted", "2026-07-01", -200),
		mk("a.md", "modified", "2026-07-02", 200),
		mk("d.md", "added", "2026-07-03", 300),
		mk("b.md", "modified", "2026-07-05", -50),
		mk("e.md", "added", "2026-07-08", 1000),
		mk("f.md", "deleted", "2026-07-08", -400),
	];
	return { entries, changes };
}

const noop = () => {};

describe("看板 DOM 渲染冒烟（jsdom · app-free 构建器）", () => {
	let data: Awaited<ReturnType<typeof loadMonth>>;
	let state: ChangelogState;
	beforeAll(async () => {
		const { entries, changes } = makeData();
		const src = {
			type: "snapshot",
			getMonthEntries: async () => entries,
			getFileChanges: async () => changes,
			getWorkingCount: async () => 2,
		} as unknown as ChangeSource;
		state = { selectedMonth: MONTH, backend: null, refreshSignal: 0 } as ChangelogState;
		data = await loadMonth(src, state);
	});

	it("loadMonth 用真实数据管线供数（取数层护栏）", () => {
		expect(data.entries.length).toBeGreaterThan(0);
		expect(data.changes.length).toBeGreaterThan(0);
	});

	it("buildCard 核心卡片壳：产出 vc-card 且含标题/内容", () => {
		const content = document.createElement("div");
		content.appendChild(document.createElement("span")); // 非空内容
		const el = buildCard({ title: "本月概览", icon: "star", content, cls: "vc-x" });
		expect(el.className).toContain("vc-card");
		expect(el.querySelector(".vc-card-title")?.textContent).toBe("本月概览");
		expect(el.querySelector(".vc-card-body")?.childElementCount).toBeGreaterThan(0);
	});

	it("buildStats 不崩且含统计卡", () => {
		const stats = {
			entries: data.entries,
			workingCount: data.workingCount,
			netWordsTotal: sumNet(data.changes),
			changedFiles: data.changes.length,
			addedWords: data.entries.reduce((s, e) => s + (e.addedWords || 0), 0),
			reducedWords: data.entries.reduce((s, e) => s + (e.removedWords || 0), 0),
			momText: "▲ 环比 +12%",
		};
		const el = buildStats(stats, { hideZero: true });
		expect(el.className).toContain("vc-stats");
		expect(el.querySelectorAll(".vc-stat").length).toBeGreaterThan(0);
	});

	it("buildStats 数字可点：只有传 onItemClick 才变按钮，点击回传对应键", () => {
		const fixed = {
			entries: [
				{ date: "2026-11-01", totalChanges: 12, added: 3, modified: 6, deleted: 2, renamed: 1 },
			],
			netWordsTotal: 1200,
			changedFiles: 9,
			addedWords: 1500,
			reducedWords: 300,
		};
		const fired: string[] = [];
		const el = buildStats(fixed, { hideZero: true, onItemClick: (k) => fired.push(k) });

		const cards = Array.from(el.querySelectorAll(".vc-stat")) as HTMLElement[];
		const byLabel = (label: string) => cards.find((c) => (c.textContent ?? "").includes(label))!;

		// 可点键 = 能落到列表的四个；净变 / 日均是派生值，必须保持不可点
		expect(byLabel("新增").classList.contains("is-clickable")).toBe(true);
		expect(byLabel("新增").getAttribute("role")).toBe("button");
		expect(byLabel("新增").tabIndex).toBe(0);
		expect(byLabel("净字").classList.contains("is-clickable")).toBe(true);
		expect(byLabel("净变").classList.contains("is-clickable")).toBe(false);
		expect(byLabel("日均").classList.contains("is-clickable")).toBe(false);

		byLabel("新增").click();
		byLabel("净字").click();
		expect(fired).toEqual(["added", "netWords"]);
	});

	it("buildStats 口径 tooltip：默认可解释的卡都带 title，可整体关闭", () => {
		const fixed = {
			entries: [
				{ date: "2026-11-01", totalChanges: 12, added: 3, modified: 6, deleted: 2, renamed: 1 },
			],
			netWordsTotal: 1200,
			changedFiles: 9,
			addedWords: 1500,
			reducedWords: 300,
		};
		const el = buildStats(fixed, { hideZero: true });
		const titled = (Array.from(el.querySelectorAll(".vc-stat")) as HTMLElement[]).filter((c) => c.title);
		// 新增/删除/变动/净变/日均/增字/减字/净字 八张卡都有口径说明
		expect(titled.length).toBe(8);
		// 不传回调时不应有任何可点样式（右侧栏等纯展示调用点不受影响）
		expect(el.querySelector(".vc-stat.is-clickable")).toBeNull();

		const off = buildStats(fixed, { hideZero: true, tooltips: false });
		const offTitled = (Array.from(off.querySelectorAll(".vc-stat")) as HTMLElement[]).filter((c) => c.title);
		expect(offTitled.length).toBe(0);
	});

	it("buildStatusDist 四态分段 + 图例", () => {
		const el = buildStatusDist(data.changes);
		expect(el.className).toContain("vc-statusdist");
		expect(el.querySelectorAll(".vc-sd-seg").length).toBe(4);
		expect(el.querySelectorAll(".vc-sd-item").length).toBe(4);
	});

	it("buildTopFiles 按变更次数排名", () => {
		const el = buildTopFiles(data.changes, noop);
		expect(el.className).toContain("vc-topfiles");
		expect(el.querySelectorAll(".vc-tf-row").length).toBeGreaterThan(0);
	});

	it("buildWeekdayDist 七列柱状", () => {
		const el = buildWeekdayDist(data.changes);
		expect(el.className).toContain("vc-weekday");
		expect(el.querySelectorAll(".vc-wd-col").length).toBe(7);
	});

	it("buildContribCalendar 贡献图（createElementNS 不崩）", () => {
		const days = new Map(data.entries.map((e) => [e.date, e.totalChanges]));
		const el = buildContribCalendar(days, noop, "2026-07-03");
		expect(el.className).toContain("vc-contrib");
		expect(el.childElementCount).toBeGreaterThan(0);
	});

	// 月视图改造（用户反馈「宽卡片右侧空掉一大半」）：
	// 旧实现是 GitHub 式「周为列」，单月只有 4~6 列 × 固定 18px → 卡片越宽越空。
	// 现在改为正统月历网格（7 列 1fr 铺满宽度），这些断言锁住「7 列 + 对齐 + 满行」契约。
	it("buildContribCalendar 月视图改为月历网格：7 列表头 + 格子凑满整行", () => {
		const days = new Map(data.entries.map((e) => [e.date, e.totalChanges]));
		const el = buildContribCalendar(days, noop, undefined, { focusMonth: MONTH });
		expect(el.className).toContain("vc-contrib--month");
		// 星期表头 7 个（日~六）
		expect(el.querySelectorAll(".vc-contrib-head .vc-contrib-wd").length).toBe(7);
		// 不再产出年视图的「周为列」结构
		expect(el.querySelector(".vc-contrib-inner")).toBeNull();
		expect(el.querySelectorAll(".vc-contrib-col").length).toBe(0);

		const grid = el.querySelector(".vc-contrib-grid") as HTMLElement;
		expect(grid).toBeTruthy();
		const all = grid.querySelectorAll(".vc-contrib-cell");
		expect(all.length % 7).toBe(0); // 每行整 7 格
		const [yy, mm] = MONTH.split("-").map(Number);
		// 日期格子数 = 当月天数
		const filled = grid.querySelectorAll(".vc-contrib-cell:not(.is-empty)");
		expect(filled.length).toBe(new Date(yy, mm, 0).getDate());
		// 1 号必须落在正确的星期列（月初留白数 = 1 号的 getDay）
		const offset = new Date(yy, mm - 1, 1).getDay();
		expect(grid.children[offset].className).not.toContain("is-empty");
		expect(grid.children[offset].textContent).toBe("1");
	});

	it("buildContribCalendar 月视图：图例与选中态保留", () => {
		const days = new Map(data.entries.map((e) => [e.date, e.totalChanges]));
		const picked: string[] = [];
		const el = buildContribCalendar(days, (d) => picked.push(d), undefined, {
			focusMonth: MONTH,
		});
		expect(el.querySelectorAll(".vc-contrib-legend .vc-contrib-cell").length).toBe(5);
		// 点格子触发 onPickDay（dayFilter 下钻入口不能因改造断掉）
		const cell = el.querySelector(".vc-contrib-grid .vc-contrib-cell:not(.is-empty)") as HTMLElement;
		cell.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(picked.length).toBe(1);
		expect(picked[0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});

	it("buildContribCalendar 年视图仍是 GitHub 式周为列（不受月视图改造影响）", () => {
		const days = new Map(data.entries.map((e) => [e.date, e.totalChanges]));
		const el = buildContribCalendar(days, noop);
		expect(el.className).not.toContain("vc-contrib--month");
		expect(el.querySelector(".vc-contrib-inner")).toBeTruthy();
		expect(el.querySelectorAll(".vc-contrib-col").length).toBeGreaterThan(0);
	});

	it("buildTrendChart 双折线 SVG 不崩（类名 vc-trend-chart）", () => {
		const el = buildTrendChart(data.entries, data.changes, MONTH, "count", noop);
		expect(el.className).toContain("vc-trend-chart");
		expect(el.childElementCount).toBeGreaterThan(0);
	});

	// 「本月趋势中间一大片空白」根因：窄屏用 680×220 视口 + preserveAspectRatio="slice"，
	// 左右被裁掉约 1/3（X 轴只剩月中十几天），而纵轴量程按全月最大值 → 可见区间折线全贴基线。
	it("buildTrendChart 窄屏：meet + 收窄视口，全月每天都还在图内", () => {
		const prev = (window as any).innerWidth;
		try {
			(window as any).innerWidth = 380;
			const el = buildTrendChart(data.entries, data.changes, MONTH, "count", noop);
			const svg = el.querySelector("svg") as SVGElement;
			expect(svg.getAttribute("preserveAspectRatio")).toBe("xMidYMid meet");
			const vb = (svg.getAttribute("viewBox") ?? "").split(" ").map(Number);
			expect(vb[2]).toBe(340); // 收窄视口（原 680）
			expect(svg.style.height).toBe(`${vb[3]}px`);
			// 每日命中区数量 = 当月天数（裁掉的月份不可能有全量命中区）
			const [yy, mm] = MONTH.split("-").map(Number);
			expect(el.querySelectorAll(".vc-trend-hit").length).toBe(new Date(yy, mm, 0).getDate());
		} finally {
			(window as any).innerWidth = prev;
		}
	});

	it("buildTrendChart 宽屏：保持 680×220（桌面行为不变）", () => {
		const prev = (window as any).innerWidth;
		try {
			(window as any).innerWidth = 1200;
			const el = buildTrendChart(data.entries, data.changes, MONTH, "count", noop);
			const svg = el.querySelector("svg") as SVGElement;
			expect(svg.getAttribute("viewBox")).toBe("0 0 680 220");
			expect(svg.getAttribute("preserveAspectRatio")).toBe("xMidYMid meet");
			expect(svg.style.height).toBe("");
		} finally {
			(window as any).innerWidth = prev;
		}
	});

	it("buildHeatmap 月历热力图不崩", () => {
		const el = buildHeatmap(MONTH, data.entries, data.changes, state, noop);
		expect(el.className).toContain("vc-heatmap");
		expect(el.childElementCount).toBeGreaterThan(0);
	});

	// 用户反馈：切到「新增」热力图仍显示全部变动 → 应按当前状态筛选计数。
	// 标题形如「2026-07-05：N 个变更」，是每格实际计数口径的稳定出口。
	it("buildHeatmap 尊重 statusFilter：切「仅新增」只按 added 计数", () => {
		const titlesOf = (el: HTMLElement) =>
			Array.from(el.querySelectorAll(".vc-heat-cell")).map((c) => c.getAttribute("title"));
		const addedOnly = { ...state, statusFilter: ["added"] } as ChangelogState;
		const filtered = titlesOf(buildHeatmap(MONTH, data.entries, data.changes, addedOnly, noop));
		// 07-05：added=0（当日仅 modified=3）→ 新增口径计 0
		expect(filtered).toContain("2026-07-05：0 个变更");
		// 07-08：added=4（另有 deleted=2）→ 只计新增
		expect(filtered).toContain("2026-07-08：4 个变更");
		// 未筛选时同两日回到「全部变动」口径，证明筛选确实生效
		const all = titlesOf(buildHeatmap(MONTH, data.entries, data.changes, state, noop));
		expect(all).toContain("2026-07-05：3 个变更");
		expect(all).toContain("2026-07-08：6 个变更");
	});

	it("buildDailyReportCard 日报表（含自由 createEl 不崩）", () => {
		const dayAdded = new Map(data.entries.map((e) => [e.date, e.addedWords || 0]));
		const dayDel = new Map(data.entries.map((e) => [e.date, e.removedWords || 0]));
		const el = buildDailyReportCard(data.entries, dayAdded, dayDel, MONTH);
		expect(el.className).toContain("vc-report");
		expect(el.querySelector("table.vc-report-table")).not.toBeNull();
	});

	it("buildWritingProfile 写作画像不崩", () => {
		const el = buildWritingProfile(data.entries, data.changes, MONTH, 10000, 10);
		expect(el.className).toContain("vc-wprofile");
		expect(el.childElementCount).toBeGreaterThan(0);
	});

	// BX-02 护栏：没设任何目标时，goalVal 不能兜底成 1 把 pct 顶到 1 → 误显示「达成」满环
	it("BX-02：没设目标时不写「达成」，提示未设目标", () => {
		const el = buildWritingProfile(data.entries, data.changes, MONTH, 0, 0);
		const text = el.textContent ?? "";
		expect(text).not.toContain("达成");
		expect(text).toContain("未设目标");
	});

	// BH-04 护栏：达成圆环已删（比例失真 + 未设目标误判），改为纯文本目标块
	it("BH-04：写作画像不再渲染 SVG 达成圆环，改为文本目标", () => {
		const el = buildWritingProfile(data.entries, data.changes, MONTH, 10000, 10);
		expect(el.querySelector(".vc-goal-ring")).toBeNull();
		expect(el.innerHTML).not.toContain("vc-goal-ring");
	});

	it("buildInsightContent 洞察卡不崩", () => {
		const el = buildInsightContent({
			momText: "▲ +12%",
			streakCurrent: 5,
			goal: 10000,
			pct: 60,
			net: 6000,
			filesAdded: 6,
			goalFile: 10,
			filePct: 60,
			topWeekday: "周三",
			forecast: "预计月末达 9000 字",
			reminder: "保持节奏",
			suggestions: [{ icon: "🎯", text: "再写 4000 字达标" }],
		});
		expect(el.className).toContain("vc-insight");
		expect(el.childElementCount).toBeGreaterThan(0);
	});

	it("buildFilterCapsule：无筛选返回 null / 有 dayFilter 返回可点胶囊", () => {
		expect(buildFilterCapsule({ selectedMonth: MONTH, backend: null, refreshSignal: 0 } as ChangelogState, noop)).toBeNull();
		const withFilter = buildFilterCapsule(
			{ selectedMonth: MONTH, backend: null, refreshSignal: 0, dayFilter: "2026-07-03" } as ChangelogState,
			noop,
		);
		expect(withFilter).not.toBeNull();
		expect(withFilter!.className).toContain("vc-filter-capsule");
	});

	it("buildStatusFilterBar 四分段按钮", () => {
		const el = buildStatusFilterBar(undefined, noop);
		expect(el.className).toContain("vc-seg");
		expect(el.querySelectorAll("button.vc-seg-btn").length).toBe(4);
	});
});
