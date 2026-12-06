import { setEmojiIcon } from "../ui/emoji-icon-map";
// 六·〇 右侧边栏视图：统计卡片 + 月度热力图 + 按日变更日志（紧凑常驻面板）。
// 订阅中央 store；月份/刷新/过滤变化即重算。文件项 → 打开文件或历史 Modal。

import { ItemView, WorkspaceLeaf, setIcon } from "obsidian";
import type VaultChangelog from "../main";
import type { ChangeSource, DayEntry, FileChange } from "../models";
import { ChangelogStore } from "../store";
import {
	buildCard,
	buildDailyLog,
	buildFilterCapsule,
	buildHeatmap,
	buildStats,
	buildStatusFilterBar,
	buildWordDelta,
	fmtCount,
} from "../ui/components";
import { DailyReportModal } from "../ui/daily-report-modal";
import { FileHistoryModal } from "../ui/file-history-modal";
import { loadMonth, monthLabel, shiftMonth } from "../ui/loader";
import { computeHotDocs } from "../ui/smart";
import { dateKey } from "../utils/date";
import { buildEmptyState } from "../ui/empty-state";
import { iconBtn, ICON_EXPAND_ALL, ICON_COLLAPSE_ALL } from "../ui/icon-button";
import { buildHeaderCard } from "../ui/header-card";
import { isHeadCollapsed, setHeadCollapsed } from "../ui/head-collapse";
import { errorBanner } from "../ui/dom";
import { logError } from "../ui/error-log-panel";
import { repoSummary, sumNet } from "../utils/agg";
import { weekStartOf, type Period } from "../utils/period";
import { swallow } from '../core/swallow'

export const PANEL_VIEW_TYPE = "vault-changelog-panel";

export class ChangelogPanelView extends ItemView {
	plugin: VaultChangelog;
	private unsub: (() => void) | null = null;
	private expandedDays = new Set<string>([
		new Date().toISOString().slice(0, 10),
	]);
	// 2026-11-02：原 `overviewCollapsed` 已删 —— 「概览」折叠块并进头部卡，
	// 收起状态统一存 `settings.headCollapsed.changelogPanel`，不再各留一个字段。

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return PANEL_VIEW_TYPE;
	}
	getDisplayText(): string {
		return "变动面板";
	}
	getIcon(): string {
		return "git-pull-request";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		this.unsub = this.plugin.store.subscribe(() => this.scheduleRender());
		this.render();
	}

	/** 防抖 + 指纹跳过：store 高频广播时只在实际数据变化才重建，
	 * 避免每次 store.emit 都整体重渲染导致滚动位置丢失（"点一下回头部"）。
	 * 指纹必须涵盖所有影响渲染的状态（月份 / 日筛 / 周筛 / 状态筛 / 自打开以来 / 刷新序号），
	 * 否则 setDayFilter / setMonth 等「不改 refreshSignal」的调用会被误判为「数据无变化」
	 * 而整页不重渲（表现为点热力图格子无反应、随后被旧的 dayFilter 锁死）。 */
	private renderTimer: number | null = null;
	private lastRenderFp = "";
	private closed = false;
	private stateFp(): string {
		const s = this.plugin.store.getState();
		return `${s.selectedMonth}|${s.refreshSignal}|${s.dayFilter ?? ""}|${s.weekFilter ?? ""}|${s.statusFilter?.join(",") ?? ""}|${s.sinceOpen ?? ""}`;
	}
	private scheduleRender(): void {
		const fp = this.stateFp();
		if (fp === this.lastRenderFp) return; // 数据无变化，跳过全量重建（保留滚动位置）
		if (this.isRendering) {
			if (this.renderTimer !== null) return;
			this.renderTimer = window.setTimeout(() => {
				this.renderTimer = null;
				void this.render();
			}, 400);
			return;
		}
		if (this.renderTimer !== null) return;
		this.renderTimer = window.setTimeout(() => {
			this.renderTimer = null;
			void this.render();
		}, 400);
	}

	async onClose(): Promise<void> {
		this.closed = true;
		this.unsub?.();
		this.unsub = null;
		if (this.renderTimer !== null) {
			clearTimeout(this.renderTimer);
			this.renderTimer = null;
		}
		this.contentEl.empty();
	}

	private get src(): ChangeSource | null {
		return this.plugin.changeSource;
	}

	private isRendering = false;
	private async render(): Promise<void> {
		// 重入熔断：防止 store 订阅回调在渲染进行中再次同步触发 render 导致递归死循环
		if (this.closed) return; // 视图已关闭，放弃渲染，避免写入已卸载 DOM
		if (this.isRendering) return;
		this.isRendering = true;
		try {
			await this.doRender();
		} catch (e) {
			logError("[Vault Changelog] 面板渲染失败", e instanceof Error ? e.message : String(e));
			this.contentEl.empty();
			errorBanner(this.contentEl, {
				message: "视图渲染出错：" + (e instanceof Error ? e.message : String(e)),
				retry: () => this.render(),
			});
			} finally {
			this.isRendering = false;
			// 记录已渲染的数据指纹，供 scheduleRender 判断「数据无变化则跳过」
			this.lastRenderFp = this.stateFp();
		}
	}

	private async doRender(): Promise<void> {
		const store: ChangelogStore = this.plugin.store;
		const state = store.getState();
		const data = await loadMonth(this.src, state);

		// 自然时间基准：今日 / 本周一 / 本月（驱动字数卡下钻与过滤）
		const now = new Date();
		const todayStr = dateKey(now);
		const curMonth = todayStr.slice(0, 7);
		const weekStartStr = weekStartOf(todayStr);

		// 261201：点日期条展开/折叠会整块重建 DOM；把滚动位置带过去，否则视图回到顶部。
		const prevScroll = this.contentEl.scrollTop;
		const prevRootScroll = this.contentEl.querySelector<HTMLElement>(".vc-panel")?.scrollTop ?? 0;
		this.contentEl.empty();
		const root = this.contentEl.createDiv({ cls: "vc-panel" });

		// 顶栏：月份切换 + 刷新
		const header = root.createDiv({ cls: "vc-panel-header" });
		const prev = header.createEl("button", { cls: "vc-nav" });
		setIcon(prev, "chevron-left");
		prev.addEventListener("click", () => store.setMonth(shiftMonth(state.selectedMonth, -1)));
		header.createSpan({ text: monthLabel(state.selectedMonth), cls: "vc-month-title" });
		const next = header.createEl("button", { cls: "vc-nav" });
		setIcon(next, "chevron-right");
		next.addEventListener("click", () => store.setMonth(shiftMonth(state.selectedMonth, 1)));
		const refresh = header.createEl("button", { cls: "vc-nav vc-refresh" });
		setIcon(refresh, "refresh-cw");
		// 巡检（2026-10-30）：纯图标按钮必须自带说明 —— 手机上没有 hover，
		// 一个没有任何文字的 ↻ 用户无从判断它干什么。
		refresh.setAttribute("title", "重新读取（刷新数据）");
		refresh.setAttribute("aria-label", "重新读取（刷新数据）");
		refresh.addEventListener("click", () => store.refresh());

		// 操作工具栏：全部展开 / 全部折叠
		const allDays = Array.from(
			new Set(data.changes.map((c) => c.timestamp.slice(0, 10))),
		);
		const toolbar = root.createDiv({ cls: "vc-panel-toolbar" });
		// 2026-12-02 任务③：原来是一颗在「展开全部 / 折叠全部」之间反复改文案的切换钮 ——
		// 文案一变宽度就跳（侧栏里很晃），而且一次只能做一半的事。拆成两颗纯图标：
		// 展开（双箭头向外）/ 折叠（双箭头向内），各自永远做同一件事，肌肉记忆才成立。
		iconBtn(toolbar, ICON_EXPAND_ALL, "全部展开 · 日期分组", "vc-tool-iconbtn vc-expand-all", () => {
			this.expandedDays = new Set(allDays);
			this.render();
		});
		iconBtn(toolbar, ICON_COLLAPSE_ALL, "全部收起 · 日期分组", "vc-tool-iconbtn vc-collapse-all", () => {
			this.expandedDays = new Set();
			this.render();
		});

		// 日报：把当天（或当前下钻日）的变动讲成人话，纯规则模板无 AI
		const reportBtn = toolbar.createEl("button", { cls: "vc-tool-btn vc-report-btn" });
		setIcon(reportBtn.createSpan({ cls: "vc-tool-ico" }), "notebook-text");
		reportBtn.createSpan({ text: "日报" });
		reportBtn.setAttribute("aria-label", "生成当日变动日报");
		reportBtn.addEventListener("click", () => {
			new DailyReportModal(this.app, this.plugin, state.dayFilter ?? todayStr).open();
		});

		// 自打开以来：一键着陆到上次打开后的所有变动（仅当有新变动时显示）
		const sinceBase = this.plugin.lastSessionAt;
		const sinceCount = sinceBase
			? data.changes.filter((c) => c.timestamp >= sinceBase).length
			: 0;
		if (sinceCount > 0) {
			const sinceBtn = toolbar.createEl("button", {
				cls:
					"vc-tool-btn vc-since-btn" +
					(state.sinceOpen ? " vc-active" : ""),
				text: `自打开以来 ${sinceCount}`,
			});
			sinceBtn.addEventListener("click", () => {
				store.setSinceOpen(state.sinceOpen ? undefined : sinceBase);
			});
		}

		// 当日净变化字数（按日聚合 + 月度合计）
		const netByDay = new Map<string, number>();
		let netWordsTotal = 0;
		const changedFiles = new Set<string>();
		let addedWords = 0;
		let reducedWords = 0;
		for (const c of data.changes) {
			const n = c.netWords ?? 0;
			const d = c.timestamp.slice(0, 10);
			netByDay.set(d, (netByDay.get(d) ?? 0) + n);
			netWordsTotal += n;
			changedFiles.add(c.path);
			if (n > 0) addedWords += n;
			else if (n < 0) reducedWords += -n;
		}

		// 空月份（无任何变动且未施加任何筛选）→ 日报表显示首次打开引导态
		const isEmptyMonth =
			data.changes.length === 0 &&
			!state.dayFilter &&
			!state.weekFilter &&
			!state.sinceOpen &&
			!(state.statusFilter && state.statusFilter.length);

		// 状态筛选：全部 / 新增 / 变动 / 删除
		root.appendChild(
			buildStatusFilterBar(state.statusFilter, (s) => store.setStatusFilter(s)),
		);

		// —— 头部卡（2026-11-02 统一到 buildHeaderCard）——
		//
		// 以前这里是两套东西：「本月仓库级汇总条」平铺一行 chips + 一个自带 chevron 的
		// 「概览」折叠块，两个折叠入口各管一半，用户要收两次。现在合成一张卡：
		//   卡头 = 标题「变动」· 「9月 · 新增12 · 修改30 · 删除2」· 收起
		//   body = 本月汇总 chips（含文件数 / 净字数）+ 今日小结 + 统计概览 + 本月/本周/今日字数
		// 月份导航与状态筛选是「操作」，仍留在卡外，收起后一样能切月、筛状态。
		//
		// 口径：chips = 当前选中月（跟随 store.selectedMonth），「统计概览」是累计口径，
		// 两者不重复（设计文档 #19：让用户看到"这是仓库的版本管理"而非单文件工具）。
		const rs = repoSummary(data.changes);
		const card = buildHeaderCard(root, {
			cls: "vc-panel-headcard",
			icon: "history",
			title: "变动",
			summary: {
				text: `${state.selectedMonth.replace("-", "年")}月 · 新增 ${rs.added} · 修改 ${rs.modified} · 删除 ${rs.deleted}`,
				title: `本月 ${rs.files} 个文件有变动，净${rs.netWords >= 0 ? "+" : ""}${fmtCount(rs.netWords)} 字`,
			},
			collapsed: isHeadCollapsed(this.plugin, "changelogPanel"),
			onToggleCollapsed: (c) => setHeadCollapsed(this.plugin, "changelogPanel", c),
			bodyCls: "vc-overview-body",
			buildBody: (body) => {
				const repoBar = body.createDiv({ cls: "vc-repo-bar" });
				repoBar.setAttribute("aria-label", "本月仓库级汇总");
				repoBar.createSpan({ cls: "vc-repo-bar-label", text: "本月" });
				repoBar.createSpan({ cls: "vc-repo-chip vc-repo-add", text: `新增 ${rs.added}` });
				repoBar.createSpan({ cls: "vc-repo-chip vc-repo-mod", text: `修改 ${rs.modified}` });
				repoBar.createSpan({ cls: "vc-repo-chip vc-repo-del", text: `删除 ${rs.deleted}` });
				if (rs.moved > 0) {
					repoBar.createSpan({ cls: "vc-repo-chip vc-repo-move", text: `移动 ${rs.moved}` });
				}
				const repoFiles = repoBar.createSpan({
					cls: "vc-repo-chip vc-repo-files",
					text: `${rs.files} 个文件`,
				});
				repoFiles.setAttribute("title", "本月有变动的文件数（同一文件多次变动只算一次）");
				const repoNet = repoBar.createSpan({
					cls: "vc-repo-chip " + (rs.netWords >= 0 ? "vc-wd-plus" : "vc-wd-minus"),
					text: `净${rs.netWords >= 0 ? "+" : ""}${fmtCount(rs.netWords)} 字`,
				});
				repoNet.setAttribute("title", "本月净字数（增 - 减）");
			},
		});
		const oBody = card.body ?? card.el;
		const oSummary = card.el.querySelector<HTMLElement>(".vc-hcard-sum");

		// —— 今日小结（右侧栏常驻）：今日工作日志 + 状态提醒 + 行动建议 ——
		const streak = this.src?.getStreak ? await this.src.getStreak() : undefined;
		const goal = this.plugin.settings.monthlyWordGoal;
		const goalFile = this.plugin.settings.monthlyFileGoal;
		let monthAddedFiles = 0;

		// 今日数据：独立于选中月，始终反映「今天」
		let curMonthChanges: FileChange[] = [];
		if (this.src) {
			try {
				curMonthChanges = await this.src.getFileChanges({ month: curMonth });
			} catch (e) {
			  /* 当前月无数据则今日小结显示引导态 */
			  swallow('views/changelog-panel-view:silent', e)
			}
		}
		monthAddedFiles = curMonthChanges.filter((c) => c.status === "added").length;

		const todayChanges = curMonthChanges.filter(
			(c) => c.timestamp.slice(0, 10) === todayStr,
		);
		// 距上次动笔天数（基于当月数据，排除今天）
		let gap = 0;
		const activeDaysSet = new Set(curMonthChanges.map((c) => c.timestamp.slice(0, 10)));
		for (let i = 1; i <= 31; i++) {
			const d = new Date(now);
			d.setDate(d.getDate() - i);
			if (activeDaysSet.has(d.toISOString().slice(0, 10))) {
				gap = i;
				break;
			}
		}
		// 追加而非 prepend：卡头 body 里 chips 在最前（原来 chips 就在概览之上），
		// 用 append 顺序天然正确；prepend 会把今日小结顶到 chips 上面。
		oBody.appendChild(
			buildCard({
				icon: "pin",
				title: "今日小结",
				content: this.buildTodaySummary({
					todayChanges,
					streakCurrent: streak?.current ?? 0,
					streakBest: streak?.best ?? 0,
					workingCount: data.workingCount,
					sinceCount,
					goal,
					goalFile,
					monthAddedFiles,
					gap,
				}),
			}),
		);

		oBody.appendChild(
			buildCard({
				icon: "bar-chart-3",
				title: "统计概览",
				content: buildStats({
					entries: data.entries,
					workingCount: data.workingCount,
					netWordsTotal,
					changedFiles: changedFiles.size,
					addedWords,
					reducedWords,
				}),
			}),
		);

		// —— 本月 / 本周 / 今日 字数增减（按自然时间，不受选中月/筛选影响）——
		const wd = await this.computeWordDeltas();
		// 概览头部一行速览：本月净字数
		const monthNet = wd.month.plus - wd.month.minus;
		// 卡头摘要原本只有「新增/修改/删除」，这里补上净字数（与 chips 同一个数）。
		// 注意用 addClass 而不是改 className —— 后者会把 .vc-hcard-sum 一起抹掉（布局塌）。
		if (oSummary) {
			oSummary.setText(`本月 ${monthNet >= 0 ? "+" : ""}${fmtCount(monthNet)} 字`);
			oSummary.addClass(monthNet >= 0 ? "vc-wd-plus" : "vc-wd-minus");
		}
		const isMonthActive =
			!state.dayFilter && !state.weekFilter && state.selectedMonth === curMonth;
		const isWeekActive = state.weekFilter === weekStartStr;
		const isDayActive = state.dayFilter === todayStr;
		const wdRow = oBody.createDiv({ cls: "vc-wd-row vc-wd-stack" });
		wdRow.appendChild(
			buildCard({
				icon: "calendar",
				title: "本月字数",
				content: buildWordDelta(wd.month.plus, wd.month.minus),
				active: isMonthActive,
				onClick: () => {
					store.setMonth(curMonth);
					store.setDayFilter(undefined);
					store.setWeekFilter(undefined);
				},
			}),
		);
		wdRow.appendChild(
			buildCard({
				icon: "calendar-days",
				title: "本周字数",
				content: buildWordDelta(wd.week.plus, wd.week.minus),
				active: isWeekActive,
				onClick: () => {
					store.setMonth(weekStartStr.slice(0, 7));
					store.setWeekFilter(weekStartStr);
					store.setDayFilter(undefined);
				},
			}),
		);
		wdRow.appendChild(
			buildCard({
				icon: "pencil",
				title: "今日字数",
				content: buildWordDelta(wd.day.plus, wd.day.minus),
				active: isDayActive,
				onClick: () => {
					store.setMonth(curMonth);
					store.setDayFilter(todayStr);
					store.setWeekFilter(undefined);
				},
			}),
		);

		const capsule = buildFilterCapsule(state, () => store.clearFilters());
		if (capsule) {
			root.appendChild(capsule);
			// 选中数据后给出明确提示：点击此处即可取消选中
			const hint = root.createEl("div", {
				cls: "vc-filter-hint vc-clickable",
				text: "已选中筛选条件 · 点击此处取消选中",
			});
			hint.addEventListener("click", () => store.clearFilters());
		}

		// 热力图卡片：标题栏内置月份切换（与顶栏/全局 store 联动）
		const heatPrev = document.createElement("button");
		heatPrev.className = "vc-nav";
		setIcon(heatPrev, "chevron-left");
		heatPrev.addEventListener("click", () =>
			store.setMonth(shiftMonth(state.selectedMonth, -1)),
		);
		const heatLabel = document.createElement("span");
		heatLabel.className = "vc-heat-month";
		heatLabel.textContent = monthLabel(state.selectedMonth);
		const heatNext = document.createElement("button");
		heatNext.className = "vc-nav";
		setIcon(heatNext, "chevron-right");
		heatNext.addEventListener("click", () =>
			store.setMonth(shiftMonth(state.selectedMonth, 1)),
		);

		// 热力图兜底：当后端 dailyStats 缺失（entries 全为空）但按日变更有数据时，
		// 直接由 changes 聚合出 DayEntry，使热力图与按日变更复用同一数据源，避免「有数据却空」。
		const entriesHaveData = (data.entries ?? []).some((e) => e.totalChanges > 0);
		const heatEntries: DayEntry[] = entriesHaveData
			? data.entries
			: aggregateEntriesFromChanges(data.changes);

		root.appendChild(
			buildCard({
				icon: "flame",
				title: "活跃热力图",
				actions: [heatPrev, heatLabel, heatNext],
				content: buildHeatmap(
					state.selectedMonth,
					heatEntries,
					data.changes,
				state,
				(day) => store.setDayFilter(day),
				this.plugin.settings.heatThresholds,
				this.plugin.settings.heatColorMode,
			),
			}),
		);

		// 按日变更：受「今日/本周」下钻筛选影响（本月卡=回到当前月全量）
		let logChanges = data.changes;
		if (state.dayFilter) {
			logChanges = logChanges.filter(
				(c) => c.timestamp.slice(0, 10) === state.dayFilter,
			);
		} else if (state.weekFilter) {
			logChanges = logChanges.filter((c) => {
				const d = c.timestamp.slice(0, 10);
				return d >= state.weekFilter! && d <= todayStr;
			});
		}
		if (state.sinceOpen) {
			const base = state.sinceOpen;
			logChanges = logChanges.filter((c) => c.timestamp >= base);
		}

		// 热点文档（活跃分 Top）：在按日变更列表中置顶展示并加 🔥 徽标
		const hotPaths = new Set(computeHotDocs(curMonthChanges, todayStr).map((h) => h.path));
		root.appendChild(
			buildCard({
				icon: "file-pen",
				title: "按日变更",
				cls: "vc-card-noclip", // 不裁剪，使日期标题可吸附到面板顶部
				content: buildDailyLog(
					logChanges,
					(p, ref) => this.openHistory(p, ref),
					(day) => this.expandedDays.has(day),
					(day) => {
						if (this.expandedDays.has(day)) this.expandedDays.delete(day);
						else this.expandedDays.add(day);
						this.render();
					},
					netByDay,
					isEmptyMonth,
					hotPaths,
				),
			}),
		);
		// 新 DOM 已建完，恢复滚动位置（内容高度此时才稳定）
		if (prevRootScroll > 0) root.scrollTop = prevRootScroll;
		if (prevScroll > 0) this.contentEl.scrollTop = prevScroll;
	}

	/**
	 * 计算本月 / 本周 / 今日 字数增减（自然时间，今天为基准）。
	 * 拆分口径：单文件 netWords>0 计入「增加」，<0 计入「减少」（取绝对值）。
	 * 本周以周一为起点；若跨月则额外拉取上月数据。不受选中月与状态筛选影响。
	 */
	private async computeWordDeltas(): Promise<{
		month: { plus: number; minus: number };
		week: { plus: number; minus: number };
		day: { plus: number; minus: number };
	}> {
		const zero = { plus: 0, minus: 0 };
		if (!this.src) return { month: { ...zero }, week: { ...zero }, day: { ...zero } };

		const now = new Date();
		const todayStr = dateKey(now);
		const curMonth = todayStr.slice(0, 7);
		const weekStartStr = weekStartOf(todayStr);

		// 本月仍按 month 维度取数（面板聚焦当月，语义不变）。
		const all: FileChange[] = [];
		try {
			all.push(...(await this.src.getFileChanges({ month: curMonth })));
		} catch (e) {
		  // 后端取数失败时忽略，卡片显示 0
		  swallow('views/changelog-panel-view:silent', e)
		}

		// 本周 / 今日 改用统一 Period 取数：跨月周也能完整覆盖，不再依赖前端按字符串区间拼日期。
		let weekChanges: FileChange[] = [];
		let dayChanges: FileChange[] = [];
		try {
			weekChanges = await this.src.queryChanges(
				{ kind: "week", start: weekStartStr },
				{ statuses: ["added", "modified", "deleted", "renamed"] },
			);
			dayChanges = await this.src.queryChanges(
				{ kind: "day", day: todayStr },
				{ statuses: ["added", "modified", "deleted", "renamed"] },
			);
		} catch (e) {
		  // 后端取数失败时忽略，卡片显示 0
		  swallow('views/changelog-panel-view:silent', e)
		}

		const sumAll = () => {
			let plus = 0, minus = 0;
			for (const c of all) {
				const n = c.netWords ?? 0;
				if (n > 0) plus += n;
				else if (n < 0) minus += -n;
			}
			return { plus, minus };
		};
		const sumChanges = (cs: FileChange[]) => {
			let plus = 0, minus = 0;
			for (const c of cs) {
				const n = c.netWords ?? 0;
				if (n > 0) plus += n;
				else if (n < 0) minus += -n;
			}
			return { plus, minus };
		};
		return {
			month: sumAll(),
			week: sumChanges(weekChanges),
			day: sumChanges(dayChanges),
		};
	}

	/** 由当月每日变更聚合出最活跃的星期几（中文）。 */
	private topActiveWeekday(
		entries: { date: string; totalChanges: number }[],
	): string {
		const cnt = [0, 0, 0, 0, 0, 0, 0];
		for (const e of entries) {
			if (e.totalChanges > 0) {
				const wd = new Date(e.date + "T00:00:00").getDay();
				cnt[wd]++;
			}
		}
		const names = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
		let best = 0;
		let bi = 1;
		for (let i = 0; i < 7; i++) {
			if (cnt[i] > best) {
				best = cnt[i];
				bi = i;
			}
		}
		return best > 0 ? names[bi] : "—";
	}

	/** 构建「今日小结」：今日工作日志 + 状态提醒 + 行动建议（始终反映今天，与选中月无关）。 */
	private buildTodaySummary(opts: {
		todayChanges: FileChange[];
		streakCurrent: number;
		streakBest: number;
		workingCount: number;
		sinceCount: number;
		goal: number;
		goalFile: number;
		monthAddedFiles: number;
		gap: number;
	}): HTMLElement {
		const el = document.createElement("div");
		el.className = "vc-today-summary";

		// 日期标头（不含年份，面板较窄）
		const now = new Date();
		const wdNames = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
		const dateLine = el.createDiv({ cls: "vc-today-date" });
		dateLine.textContent = `${now.getMonth() + 1}月${now.getDate()}日 · ${wdNames[now.getDay()]}`;

		// —— 今日工作日志 ——
		el.createDiv({ cls: "vc-today-subhead", text: "今日工作日志" });
		if (opts.todayChanges.length === 0) {
			el.appendChild(
				buildEmptyState({ icon: "pen-line", text: "今天还没动笔", sub: "先写 100 字热热身～" }),
			);
		} else {
			const net = sumNet(opts.todayChanges);
			const files = new Set(opts.todayChanges.map((c) => c.path)).size;
			const stat = el.createDiv({ cls: "vc-today-stats" });
			stat.createSpan({ cls: "vc-today-stat", text: `${opts.todayChanges.length} 次变更` });
			stat.createSpan({ cls: "vc-today-stat", text: `${files} 个文件` });
			stat.createSpan({
				cls: "vc-today-stat vc-wd-" + (net >= 0 ? "plus" : "minus"),
				text: `净 ${net >= 0 ? "+" : ""}${fmtCount(net)} 字`,
			});
			const list = el.createDiv({ cls: "vc-today-list" });
			for (const c of opts.todayChanges.slice(0, 5)) {
				const row = list.createDiv({ cls: "vc-today-row" });
				const ico = c.status === "added" ? "➕" : c.status === "deleted" ? "➖" : "✏️";
				row.createSpan({ cls: "vc-today-row-ico", text: ico });
				row.createSpan({
					cls: "vc-today-row-name",
					text: c.path.split("/").pop() ?? c.path,
				});
				const nw = c.netWords ?? 0;
				if (nw !== 0) {
					row.createSpan({
						cls: "vc-today-row-net vc-wd-" + (nw >= 0 ? "plus" : "minus"),
						text: `${nw >= 0 ? "+" : ""}${fmtCount(nw)}`,
					});
				}
			}
			if (opts.todayChanges.length > 5) {
				el.createDiv({ cls: "vc-today-more", text: `还有 ${opts.todayChanges.length - 5} 条…` });
			}
		}

		// —— 状态提醒 ——
		el.createDiv({ cls: "vc-today-subhead", text: "状态提醒" });
		const remind = el.createDiv({ cls: "vc-today-remind" });
		if (opts.streakCurrent > 0) {
			const c = remind.createSpan({ cls: "vc-today-chip" });
			setIcon(c.createSpan({ cls: "vc-today-chip-ico vc-ico--warm" }), "flame");
			c.createSpan({ text: `连续 ${opts.streakCurrent} 天` });
		} else if (opts.streakBest > 0) {
			const c = remind.createSpan({ cls: "vc-today-chip" });
			setIcon(c.createSpan({ cls: "vc-today-chip-ico vc-ico--grow" }), "sprout");
			c.createSpan({ text: "今天动笔重建连续记录" });
		} else {
			const c = remind.createSpan({ cls: "vc-today-chip" });
			setIcon(c.createSpan({ cls: "vc-today-chip-ico vc-ico--grow" }), "sprout");
			c.createSpan({ text: "开启你的第一篇" });
		}
		if (opts.workingCount > 0) {
			const c = remind.createSpan({ cls: "vc-today-chip vc-today-warn" });
			setIcon(c.createSpan({ cls: "vc-today-chip-ico vc-ico--warm" }), "package");
			c.createSpan({ text: `${opts.workingCount} 个待提交` });
		}
		if (opts.sinceCount > 0) {
			const c = remind.createSpan({ cls: "vc-today-chip" });
			setIcon(c.createSpan({ cls: "vc-today-chip-ico vc-ico--grow" }), "sparkles");
			c.createSpan({ text: `自打开 ${opts.sinceCount} 条新变动` });
		}
		if (opts.gap >= 2 && opts.todayChanges.length === 0) {
			remind.createSpan({ cls: "vc-today-chip vc-today-warn", text: `⏳ 已 ${opts.gap} 天没动笔` });
		}

		// —— 行动建议 ——
		el.createDiv({ cls: "vc-today-subhead", text: "行动建议" });
		const sugList = el.createDiv({ cls: "vc-today-suggest" });
		for (const s of this.buildTodaySuggestions({
			...opts,
			goalFile: opts.goalFile,
			monthAddedFiles: opts.monthAddedFiles,
		})) {
			const it = sugList.createDiv({ cls: "vc-today-sug-item" });
			it.createSpan({ cls: "vc-today-sug-ico" }); setEmojiIcon(it.lastElementChild as HTMLElement, s.icon);
			it.createSpan({ cls: "vc-today-sug-txt", text: s.text });
		}
		return el;
	}

	/** 「今日小结」行动建议：完全基于今日数据动态推导，绝不写死固定文案。返回至多 3 条。 */
	private buildTodaySuggestions(opts: {
		todayChanges: FileChange[];
		streakCurrent: number;
		workingCount: number;
		goal: number;
		goalFile: number;
		monthAddedFiles: number;
		gap: number;
	}): { icon: string; text: string }[] {
		const out: { icon: string; text: string }[] = [];
		const hasToday = opts.todayChanges.length > 0;
		const net = sumNet(opts.todayChanges);

		if (!hasToday) {
			out.push({ icon: "sprout", text: "今天还没动笔，先写 100 字热热身" });
			if (opts.gap >= 2) {
				out.push({ icon: "hourglass", text: `已 ${opts.gap} 天没动笔，今天开个头重建节奏` });
			}
		} else {
			out.push({
				icon: "check-circle",
				text: `今天已 ${net >= 0 ? "+" : ""}${fmtCount(net)} 字，保持手感`,
			});
			if (opts.streakCurrent >= 3) {
				out.push({ icon: "flame", text: `已连续 ${opts.streakCurrent} 天，今天别断` });
			}
		}
		if (opts.workingCount > 0) {
			out.push({ icon: "package", text: `有 ${opts.workingCount} 个文件待提交，记得 commit` });
		}
		if (opts.goal > 0 && hasToday) {
			const remain = Math.max(opts.goal - net, 0);
			if (remain > 0) {
				const dt = new Date();
				const daysLeft =
					new Date(dt.getFullYear(), dt.getMonth() + 1, 0).getDate() -
					dt.getDate() +
					1;
				const perDay = daysLeft > 0 ? Math.ceil(remain / daysLeft) : remain;
				out.push({
					icon: "target",
					text: `月目标还差 ${fmtCount(remain)} 字，建议每天 ${fmtCount(perDay)} 字`,
				});
			} else {
				out.push({ icon: "trophy", text: "月度字数目标已达成，了不起！" });
			}
		}
		if (opts.goalFile > 0) {
			const remain = opts.goalFile - opts.monthAddedFiles;
			if (remain > 0) {
				out.push({
					icon: "file-text",
					text: `月度新增文件还差 ${remain} 篇，多开几个新主题试试`,
				});
			} else {
				out.push({ icon: "book-open", text: "月度新增文件目标已达成，多产的一月！" });
			}
		}
		return out.slice(0, 3);
	}

	/** 点击按日日志里的文档条 → 打开版本历史 Modal（并联动定位到所点中的那次变更）。 */
	private openHistory(path: string, ref?: string): void {
		new FileHistoryModal(
			this.app,
			this.src!,
			path,
			this.plugin.store,
			ref,
		).open();
	}
}

/**
 * 热力图兜底：后端 dailyStats 缺失时，由按日变更（FileChange[]）重新聚合成 DayEntry[]。
 * 与按日变更共用同一数据源，确保「有变更数据就有热力图着色」。
 */
function aggregateEntriesFromChanges(changes: FileChange[]): DayEntry[] {
	const byDay = new Map<string, DayEntry>();
	for (const c of changes) {
		const day = c.timestamp.slice(0, 10);
		if (!day) continue;
		let e = byDay.get(day);
		if (!e) {
			e = { date: day, totalChanges: 0, added: 0, modified: 0, deleted: 0, renamed: 0 };
			byDay.set(day, e);
		}
		e.totalChanges += 1;
		if (c.status === "added") e.added += 1;
		else if (c.status === "deleted") e.deleted += 1;
		else if (c.status === "renamed") e.renamed += 1;
		else e.modified += 1;
	}
	return [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
}
