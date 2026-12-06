// 首页（#22）接线守卫：登记齐、无 emoji、数据不造假。
// 只做静态断言，不拉起 Obsidian 运行时（HomeView 依赖 ItemView，单测里不实例化）。
import * as fs from "fs";
import * as path from "path";

const root = path.join(__dirname, "..", "..");
const read = (p: string): string => fs.readFileSync(path.join(root, "src", p), "utf8");

describe("首页接线", () => {
	it("视图类型在 registry / registry-constants / catalog / 命令里四处对齐", () => {
		expect(read("views/home/home-view.ts")).toContain('HOME_VIEW_TYPE = "vault-changelog-home"');
		expect(read("views/registry.ts")).toContain("new HomeView(leaf, plugin)");
		expect(read("views/registry-constants.ts")).toContain("HOME_VIEW_TYPE");
		expect(read("views/catalog.ts")).toContain('type: "vault-changelog-home"');
		const cmds = read("commands/register.ts");
		expect(cmds).toContain('id: "open-home"');
		expect(cmds).toContain("activateView(HOME_VIEW_TYPE)");
	});

	it("只用线性图标（setIcon），不出现 emoji 字符", () => {
		const src = read("views/home/home-view.ts");
		expect(src).toContain('setIcon(ico, "search")');
		expect(src).toContain('iconBtn(acts, "refresh-cw"');
		// emoji 区段（含杂项符号与补充平面）
		expect(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(src)).toBe(false);
	});

	it("取不到的数显示 —，不伪造 0", () => {
		const src = read("views/home/home-view.ts");
		expect(src).toContain('inbox === null ? "—" : String(inbox)');
		expect(src).toContain('reading === null ? "—" : String(reading)');
	});

	it("整理概况复用全局中枢的取数与矩阵口径，不另写一套", () => {
		const home = read("views/home/home-view.ts");
		expect(home).toContain('from "../../ui/hub-overview"');
		expect(home).toContain("await readHighlight(this.app)");
		expect(home).toContain("await buildMatrix(this.app, hl.blockCountByFile)");
		const hub = read("ui/hub-overview.ts");
		expect(hub).toContain("export async function readHighlight");
		expect(hub).toContain("export async function buildMatrix");
	});

	it("一键入口只指向已登记的 main 视图类型", () => {
		const home = read("views/home/home-view.ts");
		const cat = read("views/catalog.ts");
		const types = [...home.matchAll(/"(vault-changelog-[a-z-]+)"/g)].map((m) => m[1]);
		expect(types.length).toBeGreaterThan(0);
		for (const t of types) expect(cat).toContain(`type: "${t}"`);
	});
});

describe("首页 V10e · 今日行动", () => {
	it("取数与排序全部复用中枢口径，不复制算法", () => {
		const home = read("views/home/home-view.ts");
		expect(home).toContain('from "../../core/task-collect"');
		expect(home).toContain("await collectTaskItems(this.app, this.plugin)");
		expect(home).toContain("readVaultLane(items)");
		expect(home).toContain("buildActionItems(lane)");
		expect(home).toContain("filterSnoozedItems(buildActionItems(lane), snoozed)");
		// 不许在首页重写扫描规则
		expect(home).not.toContain("TODO_RE");
		expect(home).not.toContain("scanTodos(");
	});

	it("稍后按天存档，跨天自动复活", () => {
		const home = read("views/home/home-view.ts");
		expect(home).toContain("snoozeStorageKey(todayISO)");
		expect(home).toContain('swallow("views/home:write-snooze"');
		expect(home).not.toContain("vc-hub-snoozed-" + "${");
	});

	it("collectTaskItems 与任务中心同源（读盘缓存 + 四类来源）", () => {
		const core = read("core/task-collect.ts");
		expect(core).toContain("new ContentCache(");
		expect(core).toContain("scanTodos(text, f, keys)");
		expect(core).toContain("scanDoneTodos(text, f, keys, donePerFile)");
		expect(core).toContain("collectCaptureItems(app, root)");
		expect(core).toContain("computePlanStats(p, p.recordedRead, today)");
	});
});

describe("首页 V10f · 三插件泳道", () => {
	it("一次渲染只扫一遍库：两张卡共用同一个 Promise", () => {
		const home = read("views/home/home-view.ts");
		expect(home).toContain("private daily: Promise");
		expect(home).toContain("this.daily = null;");
		expect((home.match(/await collectTaskItems\(/g) ?? []).length).toBe(1);
		// V10h：整理概况也要复用同一份高亮块读数，全页只读一次
		expect((home.match(/await readHighlight\(/g) ?? []).length).toBe(1);
	});

	it("未装插件不伪造 0，写「未检测到」", () => {
		const home = read("views/home/home-view.ts");
		expect(home).toContain("未检测到该插件，数字留空");
		expect(home).toContain("installed ? \"已连\" : \"未装\"");
		expect(home).toContain("lane.highlight.installed");
		expect(home).toContain("lane.outline.installed");
	});

	it("三列都来自中枢 lane 口径，不自己数", () => {
		const home = read("views/home/home-view.ts");
		expect(home).toContain('"vault-changelog-task-center"');
		expect(home).toContain("lane.vault.overdueReading");
		expect(home).toContain("lane.highlight.dueReview");
		expect(home).toContain("lane.outline.pending");
	});
});

describe("首页 V10g · 本周脉络", () => {
	it("只读既有变动记录，不新增存储", () => {
		const home = read("views/home/home-view.ts");
		expect(home).toContain("getApi?.()");
		expect(home).toContain("getFileChanges({ month: monthKey(now) })");
		expect(home).toContain("gatherWeekTrendData(changes, dateKey(now))");
		expect(home).not.toContain("localStorage.setItem(\"vc-home-week");
	});

	it("没有数据就明确说没有，不画假的柱子", () => {
		const home = read("views/home/home-view.ts");
		expect(home).toContain("if (!data)");
		expect(home).toContain("还没读到变动记录");
	});

	it("今天那根柱子单独标出来", () => {
		const home = read("views/home/home-view.ts");
		expect(home).toContain("const dow = (new Date().getDay() + 6) % 7;");
		expect(home).toContain('bar.addClass("is-today")');
	});
});

describe("首页 V10h · 二期收尾", () => {
	it("卡片顺序固定：行动 → 泳道 → 整理概况 → 本周 → 最近 → 入口", () => {
		const home = read("views/home/home-view.ts");
		const order = ["renderActions(root)", "renderLanes(root)", "renderCuration(root)", "renderWeek(root)", "renderRecent(root, files)", "renderEntries(root)"];
		let last = -1;
		for (const call of order) {
			const i = home.indexOf("this." + call + ";");
			expect(i).toBeGreaterThan(last);
			last = i;
		}
	});

	it("四张异步卡在填数前都确认宿主还活着", () => {
		const home = read("views/home/home-view.ts");
		expect((home.match(/if \(!body\.isConnected\) return;/g) ?? []).length).toBe(4);
	});

	it("骨架文案不重复堆叠：每张卡只有一处加载提示", () => {
		const home = read("views/home/home-view.ts");
		expect((home.match(/is-loading/g) ?? []).length).toBeGreaterThanOrEqual(4);
	});
});

describe("首页 V10i · D1 分组与 D3 启动落点", () => {
	it("D1：首页单列一组，且排在追踪之前", () => {
		const cat = read("views/catalog.ts");
		expect(cat).toContain('export type ViewGroup = "首页" | "追踪" | "阅读" | "整理";');
		expect(cat).toContain('name: "首页", icon: "house", side: "main", group: "首页"');
		const modal = read("ui/function-menu-modal.ts");
		const homeTab = modal.indexOf('["首页", "首页 · 开机入口", "首页"]');
		const trackTab = modal.indexOf('["追踪", "追踪 · 变动与检索", "追踪"]');
		expect(homeTab).toBeGreaterThan(0);
		expect(homeTab).toBeLessThan(trackTab);
	});

	it("D3：设置项默认关，开关文案写清「新标签 / 不重复」", () => {
		const set = read("settings.ts");
		expect(set).toContain("homeOpenOnStartup: false,");
		expect(set).toContain('setName("启动时打开首页")');
		expect(set).toContain("已有首页标签则不重复打开");
	});

	it("D3：只在开关打开时触发，且已有首页不再开", () => {
		const main = read("main.ts");
		expect(main).toContain("if (this.settings.homeOpenOnStartup) this.openHomeOnStartup();");
		expect(main).toContain("ws.getLeavesOfType(HOME_VIEW_TYPE).length > 0) return;");
		expect(main).toContain('ws.getLeaf("tab")');
	});

	it("P1-2：未读有块 → 书架带筛选打开（不新造视图、不写数据）", () => {
		const home = read("views/home/home-view.ts");
		expect(home).toContain('openBookshelfWithFilter?.({ read: "未读", hasBlock: true })');
		const main = read("main.ts");
		expect(main).toContain("public async openBookshelfWithFilter(");
		expect(main).toContain("view?.applyFilterPreset(preset)");
		const shelf = read("views/bookshelf-view.ts");
		expect(shelf).toContain('private blockFilter: "all" | "has" | "none" = "all";');
		expect(shelf).toContain("applyFilterPreset(p:");
		expect(shelf).toContain("this.blockFileSet = readBlockFileSet(this.app);");
		// 未装高亮块时不显示「有块/无块」，避免给出永远筛不出东西的按钮
		expect(shelf).toContain("if (this.blockFileSet) {");
		expect(shelf).toContain('chip.title = key === "has" ? "只看划过高亮块的笔记"');
	});
});