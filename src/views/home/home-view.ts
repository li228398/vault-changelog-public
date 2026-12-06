// 首页（Homepage）· 插件01 的开机落点。
//
// 定位（见 打包交付/04_首页homepage构想）：一个能当普通首页用的 Obsidian 首页，
// 再往下接三插件联动的入口。**一期只做能对得上真实数据的部分**：
//   A 顶栏（问候 / 日期 / 刷新）
//   B 启动条（本地模糊搜笔记，回车跳转；右侧三个高频动作）
//   C 脉搏（笔记总数 / 近 7 天有改动 / 收件箱待分流 / 在读）
//   F 最近文件
//   F2 快捷入口（从视图目录取，不手写第二份清单）
//
// 刻意没做（有据，不留假数字）：
//   · 三插件泳道 / 阅读×高亮矩阵 / 整理进度：要全库遍历 + 另一个插件的 blocks，
//     属于重活，按方案应「先骨架后填充」，留到二期，不在首页里塞同步扫描。
//   · 「今日行动」清单：依赖任务中心的四类聚合（todo / 阅读 / 收件箱 / 计划），
//     直接搬会复制一套扫描逻辑，等把任务中心 collect() 抽成公共函数后再接。
import { ItemView, TFile, WorkspaceLeaf, setIcon } from "obsidian";
import type VaultChangelog from "../../main";
import { iconBtn } from "../../ui/icon-button";
import { collectCaptureItems, ensureCaptureSettings, normCaptureRoot } from "../../capture-inbox";
import { getReadingStatus } from "../../reading-status";
import { VIEW_CATALOG } from "../catalog";
import { buildMatrix, openHighlightCross, readHighlight, readOutline, readVaultLane, type HighlightData } from "../../ui/hub-overview";
import { collectTaskItems, type TaskItem } from "../../core/task-collect";
import { swallow } from "../../core/swallow";
import { dateKey, monthKey } from "../../utils/date";
import { gatherWeekTrendData, type WeekTrendData } from "../../ui/change-trend";
import type { FileChange } from "../../models";
import {
	buildActionItems,
	filterSnoozedItems,
	parseSnoozed,
	snoozeStorageKey,
	type HubPriorityItem,
	type HubTaskLane,
} from "../../core/hub-stats";

export const HOME_VIEW_TYPE = "vault-changelog-home";
/** 「稍后」名单存 localStorage（按天重置）；容器不可用时静默降级。 */
function readSnooze(key: string): string | null {
	try {
		return window.localStorage.getItem(key);
	} catch {
		return null;
	}
}
function writeSnooze(key: string, set: Set<string>): void {
	try {
		window.localStorage.setItem(key, JSON.stringify([...set]));
	} catch (e) {
		swallow("views/home:write-snooze", e);
	}
}

/** 首页快捷入口只放 main 侧的大屏视图，侧栏小工具不进首页。 */
const ENTRY_TYPES = [
	"vault-changelog-dashboard",
	"vault-changelog-bookshelf",
	"vault-changelog-reading-profile",
	"vault-changelog-ai-search",
	"vault-changelog-card-workspace",
	"vault-changelog-knowledge-map",
	"vault-changelog-calendar",
	"vault-changelog-staging",
];

export class HomeView extends ItemView {
	private plugin: VaultChangelog;
	private query = "";
	private searchResultsEl: HTMLElement | null = null;
	private searchInput: HTMLInputElement | null = null;
	/** 一次渲染内只扫一遍库：今日行动与三插件泳道共用同一份结果 */
	private daily: Promise<{ lane: HubTaskLane; items: TaskItem[]; hl: HighlightData }> | null = null;
	/** 本周脉络：只读变动记录，与扫库无关，单独缓存 */
	private week: Promise<WeekTrendData | null> | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return HOME_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "首页";
	}

	getIcon(): string {
		return "house";
	}

	async onOpen(): Promise<void> {
		this.render();
	}

	async onClose(): Promise<void> {
		this.contentEl.empty();
	}

	private render(): void {
		const root = this.contentEl;
		root.empty();
		root.addClass("vc-home");
		this.daily = null;
		this.week = null;

		const files = this.app.vault.getMarkdownFiles();
		this.renderTopBar(root);
		this.renderLaunchBar(root, files);
		this.renderPulse(root, files);
		this.renderActions(root);
		this.renderLanes(root);
		this.renderCuration(root);
		this.renderWeek(root);
		this.renderRecent(root, files);
		this.renderEntries(root);
	}

	// ——— A 顶栏 ———
	private renderTopBar(root: HTMLElement): void {
		const bar = root.createDiv({ cls: "vc-home-top" });
		const left = bar.createDiv({ cls: "vc-home-greetwrap" });
		left.createDiv({ cls: "vc-home-greet", text: greetText() });
		left.createDiv({ cls: "vc-home-date", text: dateText() });

		const acts = bar.createDiv({ cls: "vc-home-topacts" });
		iconBtn(acts, "refresh-cw", "重新读取首页数据", "vc-home-refresh", () => this.render());
	}

	// ——— B 启动条 ———
	private renderLaunchBar(root: HTMLElement, files: TFile[]): void {
		const card = root.createDiv({ cls: "vc-home-searchcard" });
		const box = card.createDiv({ cls: "vc-home-searchbox" });
		const ico = box.createSpan({ cls: "vc-home-searchico" });
		setIcon(ico, "search");
		const input = box.createEl("input", {
			type: "text",
			cls: "vc-home-search",
			attr: {
				placeholder: "搜索笔记名，回车打开第一条",
				"aria-label": "搜索笔记",
				spellcheck: "false",
			},
		});
		this.searchInput = input;
		input.value = this.query;

		const results = card.createDiv({ cls: "vc-home-results is-empty" });
		this.searchResultsEl = results;

		const paint = (): void => {
			this.query = input.value.trim();
			this.paintResults(results, files);
		};
		input.addEventListener("input", paint);
		input.addEventListener("keydown", (ev) => {
			if (ev.key !== "Enter") return;
			ev.preventDefault();
			const first = this.matchFiles(files)[0];
			if (first) void this.openFile(first);
		});

		const acts = card.createDiv({ cls: "vc-home-launchacts" });
		this.actionButton(acts, "file-plus", "新建笔记", () => void this.newNote());
		this.actionButton(acts, "calendar-days", "今日日记", () => void this.openDailyNote());
		this.actionButton(acts, "inbox", "收件箱", () => this.openView("vault-changelog-capture-inbox"));
		this.actionButton(acts, "sliders-horizontal", "高级搜索", () => this.openView("vault-changelog-ai-search"));

		this.paintResults(results, files);
	}

	private paintResults(host: HTMLElement, files: TFile[]): void {
		host.empty();
		const q = this.query.toLowerCase();
		host.toggleClass("is-empty", q.length === 0);
		if (!q) return;
		const list = this.matchFiles(files).slice(0, 8);
		if (!list.length) {
			host.createDiv({ cls: "vc-home-searchnone", text: "没有匹配的笔记" });
			return;
		}
		for (const f of list) {
			const row = host.createDiv({ cls: "vc-home-searchrow" });
			row.setAttribute("role", "button");
			row.setAttribute("tabindex", "0");
			const fi = row.createSpan({ cls: "vc-home-searchrow-ico" });
			setIcon(fi, "file-text");
			row.createSpan({ cls: "vc-home-searchrow-name", text: f.basename });
			row.createSpan({ cls: "vc-home-searchrow-path", text: parentLabel(f.path) });
			row.addEventListener("click", () => void this.openFile(f));
			row.addEventListener("keydown", (ev) => {
				if (ev.key !== "Enter" && ev.key !== " ") return;
				ev.preventDefault();
				void this.openFile(f);
			});
		}
	}

	private matchFiles(files: TFile[]): TFile[] {
		const q = this.query.toLowerCase();
		if (!q) return [];
		return files
			.filter((f) => f.basename.toLowerCase().includes(q))
			.sort((a, b) => {
				// 前缀命中的排前面，再按修改时间新→旧
				const ap = a.basename.toLowerCase().startsWith(q) ? 0 : 1;
				const bp = b.basename.toLowerCase().startsWith(q) ? 0 : 1;
				return ap - bp || b.stat.mtime - a.stat.mtime;
			});
	}

	// ——— C 脉搏 ———
	private renderPulse(root: HTMLElement, files: TFile[]): void {
		const wrap = root.createDiv({ cls: "vc-home-pulse" });
		const weekAgo = Date.now() - 7 * 86400_000;
		const recent = files.filter((f) => f.stat.mtime >= weekAgo).length;
		let inbox: number | null = null;
		try {
			const cfg = ensureCaptureSettings(this.plugin.settings);
			inbox = collectCaptureItems(this.app, normCaptureRoot(cfg.root)).length;
		} catch {
			inbox = null; // 收件箱未配置 → 显示 —，不伪造 0
		}
		let reading: number | null = null;
		try {
			reading = files.filter((f) => getReadingStatus(this.app, f) === "在读").length;
		} catch {
			reading = null;
		}

		const tile = (icon: string, val: string, lbl: string, tip: string, onClick?: () => void): void => {
			const el = wrap.createDiv({ cls: "vc-home-tile" + (onClick ? " is-clickable" : "") });
			el.title = tip;
			const head = el.createDiv({ cls: "vc-home-tile-head" });
			const ico = head.createSpan({ cls: "vc-home-tile-ico" });
			setIcon(ico, icon);
			head.createSpan({ cls: "vc-home-tile-lbl", text: lbl });
			el.createDiv({ cls: "vc-home-tile-val", text: val });
			if (onClick) {
				el.setAttribute("role", "button");
				el.setAttribute("tabindex", "0");
				el.addEventListener("click", onClick);
				el.addEventListener("keydown", (ev) => {
					if (ev.key !== "Enter" && ev.key !== " ") return;
					ev.preventDefault();
					onClick();
				});
			}
		};

		tile("library", String(files.length), "笔记总数", "全库 Markdown 笔记数");
		tile("pencil", String(recent), "近 7 天有改动", "按文件修改时间统计，不是版本记录");
		tile("inbox", inbox === null ? "—" : String(inbox), "收件箱待分流", "收件箱根目录下未处理的条目", () =>
			this.openView("vault-changelog-capture-inbox"),
		);
		tile("book-open", reading === null ? "—" : String(reading), "在读", "阅读状态为「在读」的笔记", () =>
			this.openView("vault-changelog-bookshelf"),
		);
	}

	// ——— C 今日行动（全局中枢的行动清单迁来）———
	// 取数：core/task-collect 聚合四类事项 → readVaultLane/readOutline/readHighlight 拼泳道
	//      → buildActionItems 排序 → 当天「稍后」过滤。全链路复用中枢原有纯函数。
	private renderActions(root: HTMLElement): void {
		const card = root.createDiv({ cls: "vc-home-card vc-home-actions" });
		const head = card.createDiv({ cls: "vc-home-cardhead" });
		const ico = head.createSpan({ cls: "vc-home-cardico" });
		setIcon(ico, "target");
		head.createSpan({ cls: "vc-home-cardtitle", text: "今日行动" });
		const sum = head.createSpan({ cls: "vc-home-cardsub", text: "读取中…" });
		const body = card.createDiv({ cls: "vc-home-actbody is-loading" });
		body.createDiv({ cls: "vc-home-actload", text: "正在聚合待办、阅读与收件箱…" });
		void this.fillActions(body, sum);
	}

	private async fillActions(body: HTMLElement, sum: HTMLElement): Promise<void> {
		try {
			const { lane } = await this.loadDaily();
			if (!body.isConnected) return;

			const today = new Date();
			const p2 = (n: number): string => String(n).padStart(2, "0");
			const todayISO = `${today.getFullYear()}-${p2(today.getMonth() + 1)}-${p2(today.getDate())}`;
			const key = snoozeStorageKey(todayISO);
			const snoozed = parseSnoozed(readSnooze(key));
			const actions = filterSnoozedItems(buildActionItems(lane), snoozed);

			body.empty();
			body.removeClass("is-loading");
			if (!actions.length) {
				sum.setText("今天没有阻塞项");
				const ok = body.createDiv({ cls: "vc-home-actempty" });
				const oi = ok.createSpan({ cls: "vc-home-actempty-ico" });
				setIcon(oi, "check-circle-2");
				ok.createSpan({ text: "今天没有需要优先处理的事项，保持节奏就好" });
				return;
			}

			sum.setText(`今天 ${actions.length} 件 · 最要紧的是「${actions[0].title}」`);
			actions.forEach((a) => body.appendChild(this.actionRow(a, key)));
		} catch (e) {
			body.empty();
			body.removeClass("is-loading");
			const err = body.createDiv({ cls: "vc-home-curnote is-error", text: "今日行动读取失败 · 点右上刷新重试" });
			err.title = e instanceof Error ? e.message : String(e);
			sum.setText("读取失败");
		}
	}

	private actionRow(a: HubPriorityItem, storageKey: string): HTMLElement {
		const r = document.createElement("div");
		r.className = "vc-home-actrow";
		const main = r.createDiv({ cls: "vc-home-actmain" });
		main.createDiv({ cls: "vc-home-acttitle", text: a.title });
		main.createDiv({ cls: "vc-home-actdetail", text: a.detail });

		const acts = r.createDiv({ cls: "vc-home-actbtns" });
		const go = acts.createEl("button", { cls: "vc-home-actgo", text: "去做" });
		go.addEventListener("click", () => this.runTarget(a));
		const later = acts.createEl("button", { cls: "vc-home-actlater", text: "稍后" });
		later.title = "今天先不显示，明天会重新出现";
		later.addEventListener("click", () => {
			const set = parseSnoozed(readSnooze(storageKey));
			set.add(a.id);
			writeSnooze(storageKey, set);
			r.remove();
			const left = r.parentElement?.querySelectorAll(".vc-home-actrow").length ?? 0;
			if (left === 0) {
				const host = r.parentElement;
				host?.createDiv({ cls: "vc-home-actempty", text: "今天没有需要优先处理的事项，保持节奏就好" });
			}
		});
		return r;
	}

	private runTarget(a: HubPriorityItem): void {
		const t = a.target;
		if (t.type) {
			this.openView(t.type);
			return;
		}
		if (t.command) {
			const cmd = (this.app as unknown as { commands: { executeCommandById: (id: string) => boolean } }).commands;
			cmd.executeCommandById(t.command);
			return;
		}
		if (t.filePath) void this.app.workspace.openLinkText(t.filePath, "", false);
	}
	// ——— C1b 三插件泳道（全局中枢的泳道卡迁来）———
	// 三个插件各一列，只放「今天要动」的数：仓库的待办/逾期/收件箱、
	// 记忆森林的待消化/今日复习/未解问题、大纲的重复标题待办。
	// 未装的插件不伪造 0，直接写「未检测到」。
	private renderLanes(root: HTMLElement): void {
		const card = root.createDiv({ cls: "vc-home-card vc-home-lanes" });
		const head = card.createDiv({ cls: "vc-home-cardhead" });
		const ico = head.createSpan({ cls: "vc-home-cardico" });
		setIcon(ico, "workflow");
		head.createSpan({ cls: "vc-home-cardtitle", text: "三插件泳道" });
		head.createSpan({ cls: "vc-home-cardsub", text: "各自主线，只看今天要动的数" });

		const body = card.createDiv({ cls: "vc-home-lanebody is-loading" });
		body.createDiv({ cls: "vc-home-actload", text: "正在汇总三个插件的待办…" });
		void this.fillLanes(body);
	}

	private async fillLanes(body: HTMLElement): Promise<void> {
		try {
			const { lane } = await this.loadDaily();
			if (!body.isConnected) return;
			body.empty();
			body.removeClass("is-loading");

			const col = (
				icon: string,
				name: string,
				installed: boolean,
				rows: Array<[string, number | null, (() => void)?]>,
				openRun?: () => void
			): void => {
				const c = body.createDiv({ cls: "vc-home-lanecol" });
				if (openRun) {
					c.addClass("is-link");
					c.setAttribute("role", "button");
					c.setAttribute("tabindex", "0");
					c.addEventListener("click", () => openRun());
					c.addEventListener("keydown", (ev) => {
						if (ev.key === "Enter" || ev.key === " ") {
							ev.preventDefault();
							openRun();
						}
					});
				}
				const h = c.createDiv({ cls: "vc-home-lanehead" });
				const ic = h.createSpan({ cls: "vc-home-laneico" });
				setIcon(ic, icon);
				h.createSpan({ cls: "vc-home-lanename", text: name });
				h.createSpan({
					cls: installed ? "vc-home-lanedot" : "vc-home-lanedot is-off",
					text: installed ? "已连" : "未装",
				});
				if (!installed) {
					c.createDiv({ cls: "vc-home-laneoff", text: "未检测到该插件，数字留空" });
					return;
				}
				const list = c.createDiv({ cls: "vc-home-lanelist" });
				for (const [k, v, run] of rows) {
					const r = list.createDiv({ cls: "vc-home-lanerow" });
					if (run) {
						r.addClass("is-link");
						r.setAttribute("role", "button");
						r.setAttribute("tabindex", "0");
						r.title = `${k} → 在记忆森林里打开`;
						r.addEventListener("click", (ev) => {
							// 行自己处理，别让整列再跳一次（否则永远落在收件箱）
							ev.stopPropagation();
							run();
						});
						r.addEventListener("keydown", (ev) => {
							if (ev.key === "Enter" || ev.key === " ") {
								ev.preventDefault();
								ev.stopPropagation();
								run();
							}
						});
					}
					r.createSpan({ cls: "vc-home-lanek", text: k });
					const val = r.createSpan({ cls: "vc-home-lanev", text: v === null ? "—" : String(v) });
					if (typeof v === "number" && v > 0) val.addClass("is-live");
				}
			};

			col("library", "更好的仓库", true, [
				["待办", lane.vault.todo],
				["逾期待办", lane.vault.overdueTodo ?? 0],
				["阅读逾期", lane.vault.overdueReading],
				["收件箱", lane.vault.inbox],
			], () => this.openView("vault-changelog-task-center"));

			// 记忆森林：列头进收件箱，三行各自落到对应视图（2026-12-05 P1-1）
			const forestOn = lane.highlight.installed;
			col("highlighter", "记忆森林", forestOn, [
				["待消化", lane.highlight.inbox, forestOn ? () => openHighlightCross(this.app, "inbox") : undefined],
				["今日复习", lane.highlight.dueReview, forestOn ? () => openHighlightCross(this.app, "review") : undefined],
				["未解问题", lane.highlight.openQuestions, forestOn ? () => openHighlightCross(this.app, "questions") : undefined],
			], forestOn ? () => openHighlightCross(this.app, "inbox") : undefined);

			col("list-tree", "三体大纲", lane.outline.installed, [["重复标题待办", lane.outline.pending]], () =>
				this.openView("duplicate-task-board")
			);
		} catch (e) {
			body.empty();
			body.removeClass("is-loading");
			const err = body.createDiv({ cls: "vc-home-curnote is-error", text: "泳道读取失败 · 点右上刷新重试" });
			err.title = e instanceof Error ? e.message : String(e);
		}
	}

	/** 一次渲染只扫一遍库：两个卡共用同一个 Promise，刷新时作废。 */
	private loadDaily(): Promise<{ lane: HubTaskLane; items: TaskItem[]; hl: HighlightData }> {
		if (!this.daily) {
			this.daily = (async () => {
				const items = await collectTaskItems(this.app, this.plugin);
				const hl = await readHighlight(this.app);
				const lane: HubTaskLane = {
					vault: readVaultLane(items),
					outline: readOutline(this.app),
					highlight: {
						installed: hl.installed,
						inbox: hl.inbox,
						dueReview: hl.dueReview,
						openQuestions: hl.openQuestions,
					},
				};
				return { lane, items, hl };
			})();
		}
		return this.daily;
	}
	// ——— C3 本周脉络（全局中枢「本周 vs 上周」的落地版）———
	// 数据源是插件已有的变动记录（只读 API，两月覆盖两个自然周），不新增存储。
	// 七根柱子 = 周一…周日当天有改动的去重文件数，今天那根用苔绿实心。
	private renderWeek(root: HTMLElement): void {
		const card = root.createDiv({ cls: "vc-home-card vc-home-week" });
		const head = card.createDiv({ cls: "vc-home-cardhead" });
		const ico = head.createSpan({ cls: "vc-home-cardico" });
		setIcon(ico, "activity");
		head.createSpan({ cls: "vc-home-cardtitle", text: "本周脉络" });
		const sub = head.createSpan({ cls: "vc-home-cardsub", text: "读取变动记录…" });
		const body = card.createDiv({ cls: "vc-home-weekbody is-loading" });
		body.createDiv({ cls: "vc-home-actload", text: "正在汇总本周与上周的改动…" });
		void this.fillWeek(body, sub);
	}

	private async fillWeek(body: HTMLElement, sub: HTMLElement): Promise<void> {
		try {
			const data = await this.loadWeek();
			if (!body.isConnected) return;
			body.empty();
			body.removeClass("is-loading");
			if (!data) {
				sub.setText("暂无变动记录");
				body.createDiv({ cls: "vc-home-weekempty", text: "还没读到变动记录，改几篇笔记再回来看" });
				return;
			}
			const diff = data.thisWeekFiles - data.lastWeekFiles;
			const diffTxt = diff === 0 ? "与上周持平" : diff > 0 ? `比上周多 ${diff} 个` : `比上周少 ${-diff} 个`;
			sub.setText(`本周 ${data.thisWeekFiles} 个文件有改动 · ${diffTxt}`);

			const max = Math.max(1, ...data.thisSeries, ...data.lastSeries);
			const dow = (new Date().getDay() + 6) % 7; // 0 = 周一
			const labels = ["一", "二", "三", "四", "五", "六", "日"];
			const chart = body.createDiv({ cls: "vc-home-weekchart" });
			data.thisSeries.forEach((v, i) => {
				const col = chart.createDiv({ cls: "vc-home-weekcol" });
				const stack = col.createDiv({ cls: "vc-home-weekstack" });
				const ghost = stack.createDiv({ cls: "vc-home-weekbar is-last" });
				ghost.style.height = `${Math.round((data.lastSeries[i] / max) * 100)}%`;
				ghost.title = `上周${labels[i]} ${data.lastSeries[i]} 个文件`;
				const bar = stack.createDiv({ cls: "vc-home-weekbar" });
				bar.style.height = `${Math.round((v / max) * 100)}%`;
				bar.title = `本周${labels[i]} ${v} 个文件`;
				if (i === dow) {
					bar.addClass("is-today");
					col.addClass("is-today");
				}
				if (v > 0) bar.addClass("is-live");
				col.createDiv({ cls: "vc-home-weeklbl", text: labels[i] });
			});
			body.createDiv({
				cls: "vc-home-weeknote",
				text: `上周同期 ${data.lastWeekFiles} 个文件 · 本周新增 ${data.thisAdded} 行、删减 ${data.thisRemoved ?? 0} 行`,
			});

			// 高亮摘录脚注（P1-4）：同一次 loadDaily 缓存，不额外扫库；没有数据就整行不出现
			const { hl } = await this.loadDaily();
			if (hl.installed && hl.excerpts7d.length === 7) {
				const week = hl.excerpts7d.reduce((a, b) => a + b, 0);
				const today = hl.excerpts7d[6] ?? 0;
				body.createDiv({
					cls: "vc-home-weeknote vc-home-weekhl",
					text: week > 0 ? `高亮摘录 本周 ${week} 条 · 今天 ${today} 条` : "高亮摘录 本周还没有新摘录",
				});
			}
		} catch (e) {
			body.empty();
			body.removeClass("is-loading");
			const err = body.createDiv({ cls: "vc-home-curnote is-error", text: "本周脉络读取失败 · 点右上刷新重试" });
			err.title = e instanceof Error ? e.message : String(e);
			sub.setText("读取失败");
		}
	}

	/** 只读变动记录：取本月与上月，覆盖两个自然周；无 API / 无数据返回 null，不伪造 0。 */
	private loadWeek(): Promise<WeekTrendData | null> {
		if (!this.week) {
			this.week = (async () => {
				const api = (this.plugin as unknown as { getApi?: () => { getFileChanges?: (q: { month: string }) => FileChange[] } })
					.getApi?.();
				if (!api?.getFileChanges) return null;
				try {
					const now = new Date();
					const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
					const cur = api.getFileChanges({ month: monthKey(now) }) ?? [];
					const old = api.getFileChanges({ month: monthKey(prev) }) ?? [];
					const changes = [...old, ...cur];
					if (!changes.length) return null;
					return gatherWeekTrendData(changes, dateKey(now));
				} catch (e) {
					swallow("views/home:week-trend", e);
					return null;
				}
			})();
		}
		return this.week;
	}
	// ——— C2 整理概况（阅读 × 高亮块 · 从全局中枢迁来）———
	// 口径不另写：直接用 hub-overview 现有的 readHighlight / buildMatrix，
	// 保证首页与任务中心旧中枢、以及将来的任何入口数字完全一致。
	private renderCuration(root: HTMLElement): void {
		const card = root.createDiv({ cls: "vc-home-card vc-home-curation" });
		const head = card.createDiv({ cls: "vc-home-cardhead" });
		const ico = head.createSpan({ cls: "vc-home-cardico" });
		setIcon(ico, "layers");
		head.createSpan({ cls: "vc-home-cardtitle", text: "整理概况" });
		head.createSpan({ cls: "vc-home-cardsub", text: "已读 / 总数 · 高亮块覆盖（只读）" });

		const body = card.createDiv({ cls: "vc-home-curbody is-loading" });
		body.createDiv({ cls: "vc-home-curload", text: "读取阅读情况与高亮块…" });
		void this.fillCuration(body);
	}

	private async fillCuration(body: HTMLElement): Promise<void> {
		try {
			const { hl } = await this.loadDaily();
			const m = await buildMatrix(this.app, hl.blockCountByFile);
			if (!body.isConnected) return; // 已重绘，丢弃这次结果
			body.empty();
			body.removeClass("is-loading");

			const readTotal = m.readWithBlock + m.readNoBlock;
			const pct = (a: number, b: number): string => (b > 0 ? `${Math.round((a / b) * 100)}%` : "—");

			const top = body.createDiv({ cls: "vc-home-curtop" });
			const big = top.createDiv({ cls: "vc-home-curnum" });
			big.createSpan({ cls: "vc-home-curnum-main", text: String(readTotal) });
			big.createSpan({ cls: "vc-home-curnum-sep", text: " / " });
			big.createSpan({ cls: "vc-home-curnum-sub", text: String(m.total) });
			top.createDiv({ cls: "vc-home-curlabel", text: `已读 / 总计 · 读完率 ${pct(readTotal, m.total)}` });

			const bar = body.createDiv({ cls: "vc-home-curbar" });
			const fill = bar.createDiv({ cls: "vc-home-curbar-fill" });
			fill.style.width = m.total > 0 ? `${Math.round((readTotal / m.total) * 100)}%` : "0%";

			const grid = body.createDiv({ cls: "vc-home-curstats" });
			const cell = (icon: string, val: string, lbl: string, tip: string, sub?: string, run?: () => void): void => {
				const el = grid.createDiv({ cls: "vc-home-curcell" });
				el.title = tip;
				if (run) {
					el.addClass("is-link");
					el.setAttribute("role", "button");
					el.setAttribute("tabindex", "0");
					el.addEventListener("click", () => run());
					el.addEventListener("keydown", (ev) => {
						if (ev.key === "Enter" || ev.key === " ") {
							ev.preventDefault();
							run();
						}
					});
				}
				const h = el.createDiv({ cls: "vc-home-curcell-head" });
				const i2 = h.createSpan({ cls: "vc-home-curcell-ico" });
				setIcon(i2, icon);
				h.createSpan({ cls: "vc-home-curcell-lbl", text: lbl });
				el.createDiv({ cls: "vc-home-curcell-val", text: val });
				if (sub) el.createDiv({ cls: "vc-home-curcell-sub", text: sub });
			};
			cell(
				"check-circle-2",
				hl.installed ? `${m.readWithBlock}` : "—",
				"已读有块",
				hl.installed ? `已读且含高亮块的笔记 ${m.readWithBlock} 篇 · 占已读 ${pct(m.readWithBlock, readTotal)}` : "未检测到高亮块插件",
				hl.installed ? `占已读 ${pct(m.readWithBlock, readTotal)}` : "",
			);
			cell("file-text", String(m.readNoBlock), "已读无块", `已读但没有任何高亮块 ${m.readNoBlock} 篇`);
			cell(
				"book",
				hl.installed ? String(m.unreadWithBlock) : "—",
				"未读有块",
				hl.installed ? `未读但已经划了高亮块 ${m.unreadWithBlock} 篇 · 占未读 ${pct(m.unreadWithBlock, m.unreadWithBlock + m.unreadNoBlock)}` : "未检测到高亮块插件",
				hl.installed ? `占未读 ${pct(m.unreadWithBlock, m.unreadWithBlock + m.unreadNoBlock)}` : "",
				hl.installed
					? () => {
							void (this.plugin as unknown as {
								openBookshelfWithFilter?: (p: { read?: "未读"; hasBlock?: boolean }) => Promise<void>;
							}).openBookshelfWithFilter?.({ read: "未读", hasBlock: true });
						}
					: undefined,
			);

			if (hl.installed) {
				const note = body.createDiv({ cls: "vc-home-curnote" });
				note.setText(`高亮块覆盖：已读 ${pct(m.readWithBlock, readTotal)} · 未读有块 ${m.unreadWithBlock} 篇待回看`);
			} else {
				body.createDiv({
					cls: "vc-home-curnote",
					text: "未检测到「高亮块」插件：块数显示 —，阅读状态仍按本插件统计，不伪造 0。",
				});
			}
		} catch (e) {
			body.empty();
			body.removeClass("is-loading");
			const err = body.createDiv({ cls: "vc-home-curnote is-error" });
			err.setText("读取失败 · 点右上刷新重试");
			err.title = e instanceof Error ? e.message : String(e);
		}
	}
	// ——— F 最近文件 ———
	private renderRecent(root: HTMLElement, files: TFile[]): void {
		const card = root.createDiv({ cls: "vc-home-card" });
		const head = card.createDiv({ cls: "vc-home-cardhead" });
		const ico = head.createSpan({ cls: "vc-home-cardico" });
		setIcon(ico, "history");
		head.createSpan({ cls: "vc-home-cardtitle", text: "最近文件" });
		head.createSpan({ cls: "vc-home-cardsub", text: "按修改时间，取前 6 篇" });

		const list = card.createDiv({ cls: "vc-home-recent" });
		const top = [...files].sort((a, b) => b.stat.mtime - a.stat.mtime).slice(0, 6);
		if (!top.length) {
			list.createDiv({ cls: "vc-home-empty", text: "这个库里还没有 Markdown 笔记" });
			return;
		}
		for (const f of top) {
			const row = list.createDiv({ cls: "vc-home-recentrow" });
			row.setAttribute("role", "button");
			row.setAttribute("tabindex", "0");
			const fi = row.createSpan({ cls: "vc-home-recentico" });
			setIcon(fi, "file-text");
			row.createSpan({ cls: "vc-home-recentname", text: f.basename });
			row.createSpan({ cls: "vc-home-recentpath", text: parentLabel(f.path) });
			row.createSpan({ cls: "vc-home-recenttime", text: relTime(f.stat.mtime) });
			row.addEventListener("click", () => void this.openFile(f));
			row.addEventListener("keydown", (ev) => {
				if (ev.key !== "Enter" && ev.key !== " ") return;
				ev.preventDefault();
				void this.openFile(f);
			});
		}
	}

	// ——— F2 快捷入口 ———
	private renderEntries(root: HTMLElement): void {
		const card = root.createDiv({ cls: "vc-home-card" });
		const head = card.createDiv({ cls: "vc-home-cardhead" });
		const ico = head.createSpan({ cls: "vc-home-cardico" });
		setIcon(ico, "layout-grid");
		head.createSpan({ cls: "vc-home-cardtitle", text: "快捷入口" });
		head.createSpan({ cls: "vc-home-cardsub", text: "常用视图，点了直接在标签页打开" });

		const grid = card.createDiv({ cls: "vc-home-entries" });
		for (const type of ENTRY_TYPES) {
			const meta = VIEW_CATALOG.find((m) => m.type === type);
			if (!meta) continue;
			const b = grid.createEl("button", { cls: "vc-home-entry" });
			b.title = meta.desc;
			const bi = b.createSpan({ cls: "vc-home-entry-ico" });
			setIcon(bi, meta.icon);
			b.createSpan({ cls: "vc-home-entry-name", text: meta.name });
			b.addEventListener("click", () => this.openView(type));
		}
	}

	// ——— 动作 ———
	private actionButton(host: HTMLElement, icon: string, label: string, run: () => void): void {
		const b = host.createEl("button", { cls: "vc-home-action" });
		b.title = label;
		const bi = b.createSpan({ cls: "vc-home-action-ico" });
		setIcon(bi, icon);
		b.createSpan({ text: label });
		b.addEventListener("click", run);
	}

	private openView(type: string): void {
		void this.plugin.activateView(type).catch(() => {});
	}

	private async openFile(f: TFile): Promise<void> {
		await this.app.workspace.getLeaf(false).openFile(f);
	}

	private async newNote(): Promise<void> {
		const path = await uniquePath(this.app, "未命名");
		const f = await this.app.vault.create(path, "");
		await this.openFile(f);
	}

	private async openDailyNote(): Promise<void> {
		const cmd = (this.app as unknown as { commands: { executeCommandById: (id: string) => boolean } }).commands;
		const ok = cmd.executeCommandById("daily-notes");
		if (!ok) cmd.executeCommandById("periodic-notes:open-daily-note");
	}
}

// ——— 纯函数 ———
function greetText(): string {
	const h = new Date().getHours();
	if (h < 6) return "夜深了";
	if (h < 11) return "早上好";
	if (h < 14) return "中午好";
	if (h < 18) return "下午好";
	return "晚上好";
}

function dateText(): string {
	const d = new Date();
	const wd = ["日", "一", "二", "三", "四", "五", "六"][d.getDay()];
	return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日 · 星期${wd}`;
}

function parentLabel(path: string): string {
	const i = path.lastIndexOf("/");
	return i > 0 ? path.slice(0, i) : "库根目录";
}

function relTime(ms: number): string {
	const diff = Date.now() - ms;
	if (diff < 60_000) return "刚刚";
	if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
	if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
	if (diff < 30 * 86400_000) return `${Math.floor(diff / 86400_000)} 天前`;
	const d = new Date(ms);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

async function uniquePath(app: { vault: { getAbstractFileByPath: (p: string) => unknown } }, base: string): Promise<string> {
	let i = 0;
	for (;;) {
		const name = i === 0 ? base : `${base} ${i}`;
		const p = `${name}.md`;
		if (!app.vault.getAbstractFileByPath(p)) return p;
		i++;
	}
}
