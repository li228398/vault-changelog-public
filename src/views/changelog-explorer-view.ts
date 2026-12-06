// 六·二 左侧变动浏览器：彩虹文件夹树（本月状态着色 + 字数统计）。
// 数据来自 ChangeSource.getFileChanges（本月）；字数来自单文件历史的末版本（懒加载）。

import { ItemView, WorkspaceLeaf, setIcon, TFile } from "obsidian";
import type VaultChangelog from "../main";
import type { ChangeStatus, FileChange } from "../models";
import { ChangelogStore } from "../store";
import { dateKey } from "../utils/date";
import {
	aggregateFileChanges,
	buildCard,
	buildStatusFilterBar,
	fmtCount,
	statusColor,
	statusSymbol,
} from "../ui/components";
import { changeCapsule } from "../ui/classify";
import { FileHistoryModal } from "../ui/file-history-modal";
import { ScopeDiffModal } from "../ui/scope-diff-modal";
import { ChangelogLogModal } from "../ui/changelog-log-modal";
import {
	buildPathEventMap,
	ChangelogEventType,
	eventBadge,
} from "../events";
import { loadMonth, monthLabel, shiftMonth } from "../ui/loader";
import { buildEmptyState } from "../ui/empty-state";
import { errorBanner } from "../ui/dom";
import { logError } from "../ui/error-log-panel";
import { openMoreMenu } from "../ui/more-menu";
import { isDayVisible } from "../core/explorer-day-filter";
import { swallow } from '../core/swallow'
import { iconBtn, ICON_EXPAND_ALL, ICON_COLLAPSE_ALL } from "../ui/icon-button";

/** loadMonth 的解析结果类型，用于月份数据缓存。 */
type LoadedMonth = Awaited<ReturnType<typeof loadMonth>>;

/** 把 YYYY-MM-DD 格式化为「MM-DD 周X」便于按日导航显示。 */
function prettyDay(d: string): string {
	const dt = new Date(d + "T00:00:00");
	const wd = ["日", "一", "二", "三", "四", "五", "六"][dt.getDay()];
	return `${d.slice(5)} 周${wd}`;
}

export const EXPLORER_VIEW_TYPE = "vault-changelog-explorer";

interface TreeNode {
	name: string;
	path: string;
	children: Map<string, TreeNode>;
	file?: FileChange;
	// 该节点（文件节点）的毛增加/毛减少字数（按各次版本 netWords 正负累加）；
	// 文件夹节点不在此存，统一用 agg 聚合。
	added?: number;
	reduced?: number;
	// 文件节点：本区间首次变动所对比的上一版本 ISO 时间戳；无则表示首次创建
	baseline?: string;
	// 仓库全量模式下：该节点在本区间内无任何变动（仅用于置灰，不参与统计）
	unchanged?: boolean;
	agg?: { files: number; words: number; net: number; added: number; reduced: number }; // 子树聚合
	// X/Y 徽标：X = 本区间变动文件数（= agg.files），Y = 仓库内该文件夹下**全部**文件数。
	// Y 在 mergeVaultSkeleton 之后一次性缓存（纯内存元数据），避免每行渲染反复数全库。
	totalFiles?: number;
}

export class ChangelogExplorerView extends ItemView {
	plugin: VaultChangelog;
	private unsub: (() => void) | null = null;
	private collapsed = new Set<string>(); // 已折叠的文件夹路径
	private viewCleanups: Array<() => void> = []; // 视图卸载时需清理的监听器
	private filterText = ""; // 变动文件搜索关键字（路径/文件名，小写）
	private filterRaw = ""; // 搜索框原始文本（保留大小写，用于回填输入框）
	// BUG-04：搜索输入触发整页重建，输入框被替换。保存光标偏移以便重建后还原，
	// 并用 searchCollapseCleared 保证「展开全部」只在开始搜索那一刻做一次，
	// 后续每敲一字不再清掉用户手动展开的文件夹。
	private searchSelStart: number | null = null;
	private searchCollapseCleared = false;
	// 观看颗粒度：按月（保留原行为）/ 按日（下钻到单日，导航跳过无变动日）
	private granularity: "month" | "day" = "month";
	// 虚拟滚动状态：按路径缓存实测行高，仅挂载可视区行
	private virtualHeights = new Map<string, number>();
	private virtualMounted = new Map<string, HTMLElement>();
	// 虚拟滚动局部重渲函数（仅在 renderTreeVirtual 内赋值）：折叠切换时只重算可见窗口、
	// 保留 scroll 容器与 scrollTop，避免整页重建回到顶部。非虚拟模式为 undefined。
	private treeRerender: (() => void) | undefined = undefined;
	// 按月视图默认折叠文件夹（仅首次进入时应用一次，用户手动展开后不再强制）
	private defaultCollapsedApplied = false;
	private readonly EST_FOLDER = 50;
	private readonly EST_FILE = 76;
	// 261202：虚拟滚动下行走 absolute，fl-row 的 margin-bottom 不产生间距 → 按月视图行贴行。
	// 在 offsets 累加时显式加这个 gap，与 .fl-row 的 --fl-row-gap(8px) 对齐。
	private readonly ROW_GAP = 8;
	private selectedDay: string | undefined = undefined;
	// 按日模式的月历是否收起（点击标题切换；跨重渲染保留用户选择）
	private calendarCollapsed = false;
	// 当前月份数据缓存：按日切换时复用已加载数据，避免重复 loadMonth，提升切换速度
	// 缓存键 = 月份 + 刷新序号 + 状态筛选；按日筛选在本地 buildTree 完成，不进缓存键
	private cacheKey: string | null = null;
	private cacheData: LoadedMonth | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return EXPLORER_VIEW_TYPE;
	}
	getDisplayText(): string {
		return "变动浏览器";
	}
	getIcon(): string {
		return "folder-tree";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		this.unsub = this.plugin.store.subscribe(() => this.scheduleRender());
		this.render();
	}

	/** 防抖 + 指纹跳过：store 高频广播时只在实际数据变化才重建，
	 * 避免每次 store.emit 都整体重渲染导致滚动位置丢失（"点一下回头部"）。
	 * 指纹必须涵盖所有影响渲染的状态（月份 / 日筛 / 状态筛 / 刷新序号），
	 * 否则 setMonth / setStatusFilter 等「不改 refreshSignal」的调用会被误判为「数据无变化」而整页不重渲。 */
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
		for (const fn of this.viewCleanups) fn();
		this.viewCleanups = [];
		if (this.renderTimer !== null) {
			clearTimeout(this.renderTimer);
			this.renderTimer = null;
		}
		this.contentEl.empty();
	}

	private get src() {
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
			logError("[Vault Changelog] 浏览器渲染失败", e instanceof Error ? e.message : String(e));
			this.contentEl.empty();
			errorBanner(this.contentEl, {
				message: "浏览器渲染出错：" + (e instanceof Error ? e.message : String(e)),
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
		const month = state.selectedMonth;

		// 数据加载 + 月份级缓存：同月、未刷新、状态筛选不变时复用；
		// 加载时剥离 dayFilter，让月份数据保持「全月」，按日筛选在本地 buildTree 完成。
		const sig = state.refreshSignal;
		const cacheKey = `${month}|${sig}|${state.statusFilter?.join(",") ?? ""}`;
		let data = this.cacheKey === cacheKey ? this.cacheData : null;
		if (!data) {
			data = await loadMonth(this.src, { ...state, dayFilter: undefined });
			this.cacheKey = cacheKey;
			this.cacheData = data;
		}

		this.contentEl.empty();
		const root = this.contentEl.createDiv({ cls: "vc-explorer" });

		// 本月有变动的日期（升序去重），供按日导航跳过无变动日
		const daysWithChanges = Array.from(
			new Set(data.changes.map((c) => c.timestamp.slice(0, 10))),
		).sort();

		// 按日模式：确定当前选中日（默认本月最近一个有变动的日期，今天若在则优先）
		let effectiveDay: string | undefined = undefined;
		if (this.granularity === "day") {
			if (this.selectedDay && daysWithChanges.includes(this.selectedDay)) {
				effectiveDay = this.selectedDay;
			} else if (daysWithChanges.length) {
				effectiveDay = daysWithChanges[daysWithChanges.length - 1];
				this.selectedDay = effectiveDay;
			}
		}
		const dayArg = this.granularity === "day" ? effectiveDay : undefined;

		// BH-21（2026-10-29）：头部三行重排 —— 按用户原始人工批注
		// 「按月按日收敛为一个 / 第二行 2026年10月移到第一行 / 全部变动新增删除收敛为一个，
		//   展开折叠 / 日志则和仓库diff收进更多菜单 / 搜索栏单独组成第三行」。
		//   第一行 = 月份/日期导航 + 「按月 / 按日」合一开关
		//   第二行 = 状态筛选（4 颗 → 1 颗可展开）+ 更多菜单（展开全部 / 日志 / 仓库 Diff）
		//   第三行 = 搜索栏（独立一行）
		// 导航栏：按月=月份前后；按日=前后有变动的日期（跳过无变动日）
		const header = root.createDiv({ cls: "vc-panel-header vc-explorer-head" });
		const prev = header.createEl("button", { cls: "vc-nav" });
		setIcon(prev, "chevron-left");
		const title = header.createEl("span", { cls: "vc-month-title" });
		const next = header.createEl("button", { cls: "vc-nav" });
		setIcon(next, "chevron-right");
		if (this.granularity === "month") {
			title.textContent = monthLabel(month);
			prev.addEventListener("click", () => {
				this.defaultCollapsedApplied = false;
				store.setMonth(shiftMonth(month, -1));
			});
			next.addEventListener("click", () => {
				this.defaultCollapsedApplied = false;
				store.setMonth(shiftMonth(month, 1));
			});
		} else {
			const idx = effectiveDay ? daysWithChanges.indexOf(effectiveDay) : -1;
			title.textContent = effectiveDay ? prettyDay(effectiveDay) : monthLabel(month);
			const prevDay = idx > 0 ? daysWithChanges[idx - 1] : undefined;
			const nextDay =
				idx >= 0 && idx < daysWithChanges.length - 1
					? daysWithChanges[idx + 1]
					: undefined;
			prev.disabled = !prevDay;
			next.disabled = !nextDay;
			prev.addEventListener("click", () => {
				if (prevDay) {
					this.selectedDay = prevDay;
					void this.doRender();
				}
			});
			next.addEventListener("click", () => {
				if (nextDay) {
					this.selectedDay = nextDay;
					void this.doRender();
				}
			});
			// 返回本月视图
			const back = header.createEl("button", {
				cls: "vc-nav vc-today",
				text: "本月",
			});
			back.addEventListener("click", () => {
				this.granularity = "month";
				this.selectedDay = undefined;
				void this.doRender();
			});
		}

		// 「按月 / 按日」收敛成一个开关：点一下在两种颗粒度间切换（不再占一整行）
		const modeBtn = header.createEl("button", {
			cls: "vc-tool-btn vc-mode-btn",
			text: this.granularity === "month" ? "按月" : "按日",
			title: "切换「按月 / 按日」视图",
		});
		modeBtn.setAttribute("aria-label", "切换按月 / 按日视图");
		modeBtn.addEventListener("click", () => {
			this.granularity = this.granularity === "month" ? "day" : "month";
			this.selectedDay = undefined;
			this.defaultCollapsedApplied = false; // 切换颗粒度后重新应用默认折叠
			void this.doRender();
		});

		// 按日模式：简单月历，点击有变动的日期即可快速切换
		if (this.granularity === "day") {
			this.buildDayCalendar(root, daysWithChanges, effectiveDay ?? "", month);
		}

		let changes = data.changes;
		if (this.filterText) {
			changes = changes.filter((c) =>
				c.path.toLowerCase().includes(this.filterText),
			);
			// BUG-04：只在「开始搜索」那一刻展开全部，后续输入保留用户手动展开的文件夹。
			if (!this.searchCollapseCleared) {
				this.collapsed.clear();
				this.searchCollapseCleared = true;
			}
		} else {
			this.searchCollapseCleared = false;
		}
		const tree = this.buildTree(changes, dayArg);
		// 按月全仓库模式：补全仓库全部文件/文件夹骨架，未变动的节点标灰（变暗+透明），
		// 让「本月变动」与「仓库全貌」一目了然；按日 / 搜索模式仍只展示变动节点。
		// 骨架合并用 app.vault.getFiles()（内存元数据，零 IO），虚拟滚动只渲染可视区，无卡顿。
		if (this.granularity === "month" && !dayArg && !this.filterText) {
			this.mergeVaultSkeleton(tree);
		}
		this.computeAgg(tree, dayArg);
		// 默认折叠全部文件夹（仅首次进入应用一次，用户手动展开后保留其选择）。
		// 按月全仓库模式不自动折叠：虚拟滚动只渲染可视区，扛得住全量展开，
		// 且用户期望进入即看到完整仓库结构（未变动节点已置灰区分）。
		if (!this.filterText && !this.defaultCollapsedApplied && this.granularity !== "month") {
			const allFolders: string[] = [];
			const collect = (n: TreeNode) => {
				for (const c of n.children.values()) {
					if (!c.file) {
						allFolders.push(c.path);
						collect(c);
					}
				}
			};
			collect(tree);
			this.collapsed = new Set(allFolders);
			this.defaultCollapsedApplied = true;
		}

		// 已确认的合并/拆分/重组事件 → 文件树徽章（受设置 explorerEventBadges 控制）
		let pathEvents = new Map<string, ChangelogEventType>();
		if (this.plugin.settings.explorerEventBadges) {
			try {
				const events = await this.plugin.events.load();
				pathEvents = buildPathEventMap(events);
			} catch (e) {
			  /* 事件读取失败则徽章不显示 */
			  swallow('views/changelog-explorer-view:silent', e)
			}
		}

		// —— 第二行：状态筛选（4 颗收敛成 1 颗可展开）+ 更多菜单 ——
		const allFolders: string[] = [];
		this.collectFolders(tree, allFolders);
		const tools = root.createDiv({ cls: "vc-explorer-tools" });

		// 状态筛选：全部 / 新增 / 变动 / 删除 → 一颗按钮，点开展开这 4 项
		const filterBtn = tools.createEl("button", {
			cls: "vc-tool-btn vc-filter-toggle",
		});
		const statusLabel = (): string => {
			const f = state.statusFilter;
			if (!f || f.length === 0) return "全部";
			if (f.length === 1) {
				return f[0] === "added" ? "新增" : f[0] === "deleted" ? "删除" : "变动";
			}
			return `${f.length} 项`;
		};
		const statusBar = buildStatusFilterBar(state.statusFilter, (s) => {
			store.setStatusFilter(s);
			// 单选语义：选完即走，顺手收起面板
			statusBar.classList.add("is-hidden");
			filterBtn.classList.remove("is-open");
		});
		statusBar.classList.add("vc-status-seg", "is-hidden");
		const syncFilterLabel = (): void => {
			filterBtn.textContent = `筛选：${statusLabel()}`;
			filterBtn.setAttribute(
				"aria-expanded",
				String(!statusBar.classList.contains("is-hidden")),
			);
		};
		filterBtn.addEventListener("click", () => {
			const open = statusBar.classList.contains("is-hidden");
			statusBar.classList.toggle("is-hidden", !open);
			filterBtn.classList.toggle("is-open", open);
			syncFilterLabel();
		});
		syncFilterLabel();
		tools.appendChild(filterBtn);

		// 展开/折叠全部：高频批量操作，留在外面（用户原批注里它是第二行的一颗）
		// 2026-12-05：文字二态钮 → 两颗固定语义图标钮。
		// 一颗钮既管展开又管折叠，图标/文案随状态翻转，点之前猜不到会发生什么；文字版在 360px 卡头还要吃掉 ~120px。
		// 当前没意义的那颗置灰，不换语义。
		const canExpand = this.collapsed.size > 0;
		const canCollapse = this.collapsed.size < allFolders.length;
		const foldExpand = iconBtn(tools, ICON_EXPAND_ALL, "全部展开 · 文件夹", "vc-tool-iconbtn vc-fold-all-btn", () => {
			this.collapsed.clear();
			this.render();
		});
		foldExpand.disabled = !canExpand;
		const foldCollapse = iconBtn(tools, ICON_COLLAPSE_ALL, "全部折叠 · 文件夹", "vc-tool-iconbtn vc-fold-all-collapse", () => {
			this.collapsed = new Set(allFolders);
			this.render();
		});
		foldCollapse.disabled = !canCollapse;

		// 更多：每日变动日志 + 仓库 Diff
		const moreBtn = tools.createEl("button", {
			cls: "vc-tool-btn vc-explorer-more",
			text: "⋯",
		});
		moreBtn.setAttribute("aria-label", "更多操作");
		moreBtn.setAttribute("aria-haspopup", "menu");
		moreBtn.addEventListener("click", (evt) => {
			openMoreMenu(
				[
					{
						label: "每日变动日志",
						icon: "notebook-pen",
						onClick: () => {
							new ChangelogLogModal(
								this.app,
								this.src!,
								this.plugin.store,
								data.changes,
								effectiveDay,
								month,
							).open();
						},
					},
					{
						label: "仓库 Diff",
						icon: "git-compare",
						onClick: () => {
							new ScopeDiffModal(
								this.app,
								this.src!,
								this.plugin.store,
								"",
								this.granularity === "day" ? effectiveDay : undefined,
							).open();
						},
					},
				],
				{ evt },
			);
		});
		tools.appendChild(moreBtn);
		root.appendChild(tools);
		// 状态面板挂在工具行下方（不是工具行的 flex item）—— 否则它会把「更多」挤到第三行
		root.appendChild(statusBar);

		// —— 第三行：搜索栏（独立一行）——
		const searchRow = root.createDiv({ cls: "vc-explorer-searchrow" });
		const search = searchRow.createEl("input", {
			cls: "vc-explorer-search",
			type: "text",
		});
		search.placeholder = "搜索文件 / 路径…";
		search.value = this.filterRaw;
		search.addEventListener("input", () => {
			// BUG-04：整页重建会替换 input，先记下光标偏移，重建后还原，避免光标跳到末尾。
			this.searchSelStart = search.selectionStart;
			this.filterRaw = search.value.trim();
			this.filterText = this.filterRaw.toLowerCase();
			this.render();
		});
		// 重建后把焦点还回搜索框，并还原光标位置（含中间插入字符的场景）。
		if (this.filterText) {
			search.focus({ preventScroll: true });
			const pos = this.searchSelStart ?? search.value.length;
			search.setSelectionRange(pos, pos);
			this.searchSelStart = null;
		}

		const treeCard = buildCard({
			icon: "folder",
			title: "变动文件",
			content: (() => {
				const body = document.createElement("div");
				body.className = "vc-tree";
				if (tree.children.size === 0) {
					let msg = "此范围内暂无变动文件";
					let icon = "folder-search";
					if (this.filterText) {
						msg = `无匹配「${this.filterText}」的变动文件`;
						icon = "search";
					} else if (this.granularity === "day" && effectiveDay) {
						msg = `${prettyDay(effectiveDay)} 当天没有变动`;
						icon = "calendar-off";
					} else if (this.granularity === "day") {
						msg = "本月暂无任何变动记录";
						icon = "calendar-off";
					}
					// 空态补一个「下一步」：搜不到就清搜索；确实没变动就记录一次版本。
					// 原来这里是纯文字，用户唯一能做的是自己猜该去哪个视图（2.0 批 1-③）。
					const action = this.filterText
						? {
								label: "清空搜索",
								onClick: () => {
									this.filterText = "";
									this.render();
								},
							}
						: {
								label: "记录一次版本（本地快照）",
								primary: false,
								onClick: () => {
									void this.plugin
										.recordCheckpoint()
										.then(() => this.plugin.store.refresh());
								},
							};
					body.appendChild(buildEmptyState({ icon, text: msg, action }));
				} else {
					// 按月全仓库模式：用虚拟滚动只渲染可视区，防止数千文件卡顿；
					// 按日 / 搜索模式：嵌套递归渲染（保留竖直从属导引线，量级小无需虚拟化）。
					if (this.granularity === "month") {
						this.renderTreeVirtual(body, tree, dayArg, pathEvents);
					} else {
						this.treeRerender = undefined;
						this.renderNode(body, tree, 0, dayArg, pathEvents);
					}
				}
				return body;
			})(),
		});
		root.appendChild(treeCard);
	}

	/** 按日模式下的简易月历：展示当前月，标记有变动的日期（圆点），点击即可跳转。 */
	private buildDayCalendar(
		root: HTMLElement,
		daysWithChanges: string[],
		effectiveDay: string,
		month: string,
	): void {
		const cal = root.createDiv({ cls: "vc-day-calendar" });
		// 头部：上一月 / 标题 / 下一月
		const head = cal.createDiv({ cls: "vc-cal-head" });
		const prevM = head.createEl("button", { cls: "vc-cal-nav" });
		setIcon(prevM, "chevron-left");
		const [yy, mm] = month.split("-").map(Number);
		// 标题即折叠开关（chevron 指示状态）：点击可收起/展开整块月历，左右切月不受影响。
		const title = head.createEl("button", {
			cls: "vc-cal-title vc-cal-title-toggle",
		});
		setIcon(
			title.createSpan({ cls: "vc-cal-caret" }),
			this.calendarCollapsed ? "chevron-right" : "chevron-down",
		);
		title.createSpan({ text: `${yy}年${mm}月` });
		title.setAttribute("aria-label", this.calendarCollapsed ? "展开日历" : "收起日历");
		title.addEventListener("click", () => {
			this.calendarCollapsed = !this.calendarCollapsed;
			void this.doRender();
		});
		const nextM = head.createEl("button", { cls: "vc-cal-nav" });
		setIcon(nextM, "chevron-right");
		prevM.addEventListener("click", () =>
			this.plugin.store.setMonth(shiftMonth(month, -1)),
		);
		nextM.addEventListener("click", () =>
			this.plugin.store.setMonth(shiftMonth(month, 1)),
		);

		// 星期表头（周日起始·单字「日 一 二 … 六」，提供「今天是周几」锚点）+ 日期格
		const weekdays = ["日", "一", "二", "三", "四", "五", "六"];
		const grid = cal.createDiv({ cls: "vc-cal-grid" });
		grid.style.setProperty("display", this.calendarCollapsed ? "none" : "grid");
		// minmax(0,1fr)：1fr=minmax(auto,1fr) 的 auto 下限会被单元格内容撑住，
		// 轨道无法收缩到视口宽 → 窄屏 7 列月历横向溢出（与读书日历同源）。
		grid.style.setProperty("grid-template-columns", "repeat(7, minmax(0, 1fr))");
		grid.style.setProperty("width", "100%");
		grid.style.setProperty("box-sizing", "border-box");
		grid.style.setProperty("gap", "3px");
		for (const w of weekdays) {
			const wd = grid.createSpan({ cls: "vc-cal-wd", text: w });
			wd.style.setProperty("text-align", "center", "important");
			wd.style.setProperty("font-size", "10px", "important");
			wd.style.setProperty(
				"color",
				"var(--text-muted)",
				"important",
			);
			wd.style.setProperty("font-weight", "600", "important");
			wd.style.setProperty("padding", "2px 0");
		}
		const startW = new Date(yy, mm - 1, 1).getDay(); // 0=周日
		const daysInMonth = new Date(yy, mm, 0).getDate();
		const hasSet = new Set(daysWithChanges);
		const pad = (n: number) => String(n).padStart(2, "0");
		for (let i = 0; i < startW; i++) {
			const e = grid.createSpan({ cls: "vc-cal-cell empty" });
			// 留白格：纯 CSS 可能被主题压制，内联兜底保证不可见且不占位
			e.style.setProperty("visibility", "hidden", "important");
		}
		for (let d = 1; d <= daysInMonth; d++) {
			const dateStr = dateKey(new Date(yy, mm - 1, d));
			const has = hasSet.has(dateStr);
			const isSel = dateStr === effectiveDay;
			const cell = grid.createSpan({
				cls:
					"vc-cal-cell" +
					(has ? " has" : " off") +
					(isSel ? " sel" : ""),
			});
			// 内联兜底：保证单元格尺寸/字色/圆点/选中态在任意主题下可靠显示
			cell.style.setProperty("position", "relative", "important");
			cell.style.setProperty("aspect-ratio", "1 / 1");
			cell.style.setProperty(
				"display",
				"flex",
				"important",
			);
			cell.style.setProperty("align-items", "center");
			cell.style.setProperty("justify-content", "center");
			cell.style.setProperty("border-radius", "var(--radius-s)", "important");
			cell.style.setProperty("font-size", "12px", "important");
			cell.style.setProperty("font-weight", "600", "important");
			if (has) {
				cell.style.setProperty("color", "var(--text-normal)", "important");
				cell.style.setProperty(
					"background",
					"color-mix(in srgb, var(--vc-amber) 12%, transparent)",
					"important",
				);
				cell.style.setProperty(
					"border",
					"1px solid color-mix(in srgb, var(--vc-amber) 22%, transparent)",
					"important",
				);
			} else if (isSel) {
				cell.style.setProperty("background", "var(--interactive-accent)", "important");
				cell.style.setProperty("color", "var(--text-on-accent)", "important");
			} else {
				// 空日期（当天无变动）：明确不可交互——禁掉指针事件与手型，减少"点空日期以为有数据"的困惑
				cell.style.setProperty("color", "var(--text-faint)", "important");
				cell.style.setProperty("opacity", "0.4", "important");
				cell.style.setProperty("pointer-events", "none", "important");
				cell.style.setProperty("cursor", "default", "important");
				cell.setAttribute("title", "无变动");
			}
			cell.textContent = String(d);
			// 选中日加一圈强调环：即使该日"有变动"（琥珀底）也能一眼看出当前看的是哪天
			if (isSel) {
				cell.style.setProperty("box-shadow", "inset 0 0 0 2px var(--interactive-accent)", "important");
				cell.style.setProperty("font-weight", "700", "important");
			}
			// 仅「有变动」的日期可点击跳转；空日期不挂监听（与上方 pointer-events:none 双重保证）
			if (has) {
				cell.addEventListener("click", () => {
					this.selectedDay = dateStr;
					void this.doRender();
				});
			}
		}
	}

	private buildTree(changes: FileChange[], dayFilter?: string): TreeNode {
		// 按日下钻时先按当天过滤再聚合：避免同一文件跨多天变动被 aggregateFileChanges
		// 合并到「最新一天」的 timestamp，导致较早变动日在日历有点、下钻却整页「当天无变动」。
		const scoped =
			dayFilter
				? changes.filter((c) => c.timestamp.slice(0, 10) === dayFilter)
				: changes;
		// 同一文件多次变更合并为单条统计（累计净字数，状态取最新）
		const latest = new Map<string, FileChange>();
		for (const c of aggregateFileChanges(scoped)) latest.set(c.path, c);
		// 毛增加/毛减少字数：按各次版本 netWords 的正负分别累加（同一文件可能既有增又有减）
		const wordDelta = new Map<string, { added: number; reduced: number }>();
		for (const c of scoped) {
			const nw = c.netWords ?? 0;
			const e = wordDelta.get(c.path) ?? { added: 0, reduced: 0 };
			if (nw > 0) e.added += nw;
			else if (nw < 0) e.reduced += -nw;
			wordDelta.set(c.path, e);
		}
		// 基线日期 = 本区间内「最早一次变动」所对比的上一版本时间戳。
		// aggregateFileChanges 会把多次变动并成最新一条，故这里单独按最早变动取 prevTimestamp。
		const baseline = new Map<string, string>();
		{
			const earliest = new Map<string, FileChange>();
			for (const c of scoped) {
				const cur = earliest.get(c.path);
				if (!cur || c.timestamp < cur.timestamp) earliest.set(c.path, c);
			}
			for (const [p, c] of earliest) {
				if (c.prevTimestamp) baseline.set(p, c.prevTimestamp);
			}
		}
		const rootNode: TreeNode = { name: "", path: "", children: new Map() };
		for (const c of latest.values()) {
			const parts = c.path.split("/");
			let cur = rootNode;
			let acc = "";
			for (let i = 0; i < parts.length; i++) {
				const part = parts[i];
				acc = acc ? acc + "/" + part : part;
				const isFile = i === parts.length - 1;
				if (!cur.children.has(part)) {
					const wd = isFile ? wordDelta.get(acc) : undefined;
					cur.children.set(part, {
						name: part,
						path: acc,
						children: new Map(),
						file: isFile ? c : undefined,
						added: isFile ? wd?.added ?? 0 : undefined,
						reduced: isFile ? wd?.reduced ?? 0 : undefined,
						baseline: isFile ? baseline.get(acc) : undefined,
					});
				}
				cur = cur.children.get(part)!;
				if (isFile) {
					cur.file = c;
					const wd = wordDelta.get(acc);
					cur.added = wd?.added ?? 0;
					cur.reduced = wd?.reduced ?? 0;
					cur.baseline = baseline.get(acc);
				}
			}
		}
		// 子树聚合（文件数 / 总字数 / 净字数 / 毛增 / 毛减），全部来自 change 数据，零额外 IO
		this.computeAgg(rootNode, dayFilter);
		return rootNode;
	}

	/**
	 * 把仓库全量文件/文件夹骨架合并进已有的变动树：vault 中存在但本区间无变动的
	 * 节点补为 unchanged（标记置灰），已存在的变动节点保持不变。
	 * 用 app.vault.getFiles() 纯内存元数据，零 IO；结构会同 computeAgg 一起参与统计，
	 * 但 unchanged 节点不计入文件夹/字数聚合（见 computeAgg 的 unchanged 跳过）。
	 */
	private mergeVaultSkeleton(root: TreeNode): void {
		const all = this.app.vault.getFiles();
		for (const f of all) {
			const parts = f.path.split("/");
			let cur = root;
			let acc = "";
			for (let i = 0; i < parts.length; i++) {
				const part = parts[i];
				acc = acc ? acc + "/" + part : part;
				const isFile = i === parts.length - 1;
				let child = cur.children.get(part);
				if (!child) {
					child = {
						name: part,
						path: acc,
						children: new Map(),
						unchanged: true,
						file: isFile
							? ({
									path: acc,
									status: "modified",
									addedLines: 0,
									removedLines: 0,
									timestamp: "",
									ref: "",
							  } as FileChange)
							: undefined,
					};
					cur.children.set(part, child);
				}
				// X/Y 的 Y：沿路径给每个祖先 +1，得到「该文件夹下全部文件数」（含无变动）。
				// 一次遍历缓存到节点上，渲染时零计算。
				child.totalFiles = (child.totalFiles ?? 0) + 1;
				cur = child;
			}
		}
	}

	/** 后序聚合：文件夹统计 = 直接子节点之和；文件计入自身 words/netWords/added/reduced。 */
	private computeAgg(node: TreeNode, dayFilter?: string): void {
		let files = 0;
		let words = 0;
		let net = 0;
		let added = 0;
		let reduced = 0;
		for (const child of node.children.values()) {
			if (child.file) {
				if (child.unchanged) continue; // 仓库骨架补齐的无变动文件不计入统计
				if (!dayFilter || child.file.timestamp.slice(0, 10) === dayFilter) {
					files++;
					words += child.file.words ?? 0;
					net += child.file.netWords ?? 0;
					added += child.added ?? 0;
					reduced += child.reduced ?? 0;
				}
			} else {
				this.computeAgg(child, dayFilter);
				const a = child.agg!;
				files += a.files;
				words += a.words;
				net += a.net;
				added += a.added;
				reduced += a.reduced;
			}
		}
		node.agg = { files, words, net, added, reduced };
	}

	/** 子节点排序：文件夹在前，再按名称排序。 */
	private sortChildren(node: TreeNode): TreeNode[] {
		return Array.from(node.children.values()).sort((a, b) => {
			const af = a.file ? 1 : 0;
			const bf = b.file ? 1 : 0;
			if (af !== bf) return af - bf; // 文件夹在前
			return a.name.localeCompare(b.name);
		});
	}

	/**
	 * 构建单个树节点对应的「行」元素（不含子节点）。
	 * 抽取出来供两种渲染共用：① 嵌套递归（按日/搜索模式）；② 虚拟滚动（按月全仓库）。
	 * 文件夹行不在此方法内渲染子节点——虚拟模式由 flatten 处理，嵌套模式由 renderNode 处理。
	 */
	private buildTreeNodeRow(
		child: TreeNode,
		dayFilter: string | undefined,
		pathEvents: Map<string, ChangelogEventType>,
	): HTMLElement {
		const isFile = !!child.file;
		// 无变动：① 仓库骨架补齐的文件；② 文件夹子树内无任何变动文件
		const isUnchanged = isFile
			? !!child.unchanged
			: (child.agg?.files ?? 0) === 0;
		// 当天有无变动：文件看自身时间戳，文件夹看子树当日文件数
		const changedToday =
			!isUnchanged &&
			(!dayFilter ||
				(isFile
					? child.file!.timestamp.slice(0, 10) === dayFilter
					: (child.agg?.files ?? 0) > 0));
		const row = document.createElement("div");
		row.className =
			"vc-tree-row fl-row " +
			(isFile ? "file fl-row--md" : "folder fl-row--sm") +
			(changedToday ? "" : " vc-tree-muted");
		if (child.file) {
			const c = child.file;
			// 状态类驱动左侧颜色条：绿=新增 / 黄=变动 / 红=删除（仅当日有变动时着色）
			if (changedToday) row.addClass("is-" + c.status);
			// BX-11（2026-10-29）：卡片由 3 行压到 2 行 —— 用户反馈 7 个信息点
			//（文件名 / V4 / 调色 / 总121k / 基线 / +9字 / -21字）挤在约 60px 高的小卡里、
			// 字号还小，扫读困难。主行只留「文件名 + 增删数字」，
			// 版本号 / 状态胶囊 / 改名 / 事件 / 未提交 全部下沉到第二行小字。
			const head = row.createDiv({ cls: "vc-tree-file-head" });
			// 无变动文件用中性圆点，避免误读为「已修改」
			const dot = head.createSpan({
				cls: "vc-tree-dot",
				text: child.unchanged ? "·" : statusSymbol(c.status),
			});
			if (!child.unchanged) dot.style.color = statusColor(c.status as ChangeStatus);
			// 261201：版本号是这条记录的身份，放在文件名前面（V2 / V9），不再埋在第二行徽标簇里。
			if (c.versionNo !== undefined) {
				const vp = head.createSpan({ cls: "vc-tree-ver vc-tree-ver-head", text: "V" + c.versionNo });
				vp.title = c.ref ? `版本号 V${c.versionNo}（ref：${c.ref}）` : `版本号 V${c.versionNo}`;
			}
			const nameSpan = head.createSpan({ text: child.name, cls: "vc-tree-name" });
			// 搜索命中：高亮文件名（仅当搜索关键字非空且命中该路径）
			if (this.filterText && child.path.toLowerCase().includes(this.filterText)) {
				nameSpan.addClass("vc-tree-hit");
			}
			// 主行行尾：增 +A字 · 减 -B字（零项自动省略）
			if (changedToday) {
				const addedN = child.added ?? 0;
				const reducedN = child.reduced ?? 0;
				if (addedN > 0 || reducedN > 0) {
					const delta = head.createSpan({ cls: "vc-tree-delta-inline" });
					if (addedN > 0) {
						delta.createSpan({ cls: "vc-wd-plus", text: `+${fmtCount(addedN)}字` });
					}
					if (addedN > 0 && reducedN > 0) {
						delta.createSpan({ cls: "vc-tree-delta-sep", text: " · " });
					}
					if (reducedN > 0) {
						delta.createSpan({ cls: "vc-wd-minus", text: `-${fmtCount(reducedN)}字` });
					}
				}
			}
			// 单文件「历史」入口：始终可见，移动端无 hover/右键也能打开版本历史
			const histBtn = head.createSpan({ cls: "vc-tree-hist-btn" });
			setIcon(histBtn, "history");
			histBtn.setAttribute("aria-label", "查看版本历史");
			histBtn.addEventListener("click", (e) => {
				e.stopPropagation();
				new FileHistoryModal(this.app, this.src!, c.path, this.plugin.store).open();
			});
			if (c.status === "deleted") row.addClass("vc-tree-deleted");

			// 第二行：辅助信息小字 —— 徽标簇（版本号 / 状态胶囊 / 改名 / 事件 / 未提交）+ 总字数 · 基线
			const stats = row.createDiv({ cls: "vc-tree-stats" });
			if (changedToday) {
				const badges = stats.createSpan({ cls: "vc-tree-badges vc-tree-badges-inline" });
				// 状态胶囊：新增 / 删除 / 重命名（文件级）· 润色 / 大改（内容级）
				const cap = changeCapsule(c);
				badges.createSpan({
					cls: "vc-type-pill " + cap.cls,
					text: cap.label,
				});
				// 当天该文件若还发生过重命名（已并入本行），补一枚极小的「⇄ 改名」标记
				if (c.renamed && cap.cls !== "is-rename") {
					const rg = badges.createSpan({
						cls: "vc-rename-glyph",
						text: "⇄",
					});
					rg.title = "当天该文件还发生过重命名 / 移动";
				}
				// 已确认的合并/拆分/重组事件徽章
				if (pathEvents.has(c.path)) {
					const badge = eventBadge(pathEvents.get(c.path)!);
					badge.addClass("vc-tree-event-badge");
					badges.appendChild(badge);
				}
				// 未提交的工作区改动（ref=WORKING）加「未提交」徽标，区别于已提交历史
				if (c.ref === "WORKING") {
					badges.createSpan({ cls: "vc-tree-working-pill", text: "未提交" });
				}
				// 统计：总字数 + 上一版本基线日期
				const meta = stats.createSpan({ cls: "vc-tree-meta" });
				meta.textContent = `总 ${fmtCount(c.words ?? 0)}`;
				const baseSpan = document.createElement("span");
				baseSpan.className = "vc-tree-baseline";
				if (child.baseline) {
					baseSpan.textContent = ` · 基线 ${child.baseline.slice(0, 10)}`;
					baseSpan.setAttribute(
						"aria-label",
						`上一版本时间：${child.baseline.slice(0, 16).replace("T", " ")}`,
					);
				} else {
					baseSpan.textContent = " · 首个版本";
					baseSpan.addClass("is-first");
				}
				meta.appendChild(baseSpan);
			} else {
				// 无变动：淡化显示，标注文案而非具体字数统计
				stats.textContent = child.unchanged ? "本月无变动" : "当天无变动";
				stats.addClass("vc-tree-muted-note");
			}
			row.addEventListener("click", () => this.openFileOrHistory(c.path));
		} else {
			const isCollapsed = this.collapsed.has(child.path);
			// 上下排布：标题行（图标 + 名称 + Diff 按钮）在上，统计数字在下
			const head = row.createDiv({ cls: "vc-tree-folder-head" });
			const folderIcon = head.createSpan({ cls: "vc-tree-folder-icon" });
			setIcon(folderIcon, isCollapsed ? "folder" : "folder-open");
			const folder = head.createSpan({
				cls: "vc-tree-folder vc-tree-folder-name",
				text: (isCollapsed ? "▸ " : "▾ ") + child.name,
			});
			if (isCollapsed) folder.addClass("vc-tree-folder-collapsed");
			// 261202 X/Y：X=本区间变动文件数（accent 着色），Y=该文件夹下全部文件数（含无变动）。
			// 只在全仓库模式（骨架已合并，totalFiles 有值）显示；按日/搜索模式 Y 未知则只显 X。
			const aggForCount = child.agg ?? { files: 0, words: 0, net: 0, added: 0, reduced: 0 };
			if (aggForCount.files > 0 || (child.totalFiles ?? 0) > 0) {
				const count = head.createSpan({ cls: "vc-tree-folder-count" });
				count.createSpan({ cls: "vc-tree-folder-count-x", text: String(aggForCount.files) });
				if (child.totalFiles !== undefined) {
					count.createSpan({ cls: "vc-tree-folder-count-sep", text: "/" });
					count.createSpan({ cls: "vc-tree-folder-count-y", text: String(child.totalFiles) });
				}
				count.setAttribute(
					"aria-label",
					`本区间变动 ${aggForCount.files} 个 / 共 ${child.totalFiles ?? aggForCount.files} 个文件`,
				);
				count.title = `变动 ${aggForCount.files} 个 / 共 ${child.totalFiles ?? aggForCount.files} 个文件`;
			}
			// 261202 V-04：文件夹行右侧不再挂 ± diff 按钮，避免与 X/Y 徽标挤在一起。
			const agg = child.agg ?? { files: 0, words: 0, net: 0, added: 0, reduced: 0 };
			const stats = row.createDiv({ cls: "vc-tree-stats" });
			if (isUnchanged) {
				// 子树内无任何变动：不展示 0 值统计，直接标注
				stats.textContent = dayFilter ? "当天无变动" : "本月无变动";
				stats.addClass("vc-tree-muted-note");
			} else {
				// 261202：文件数已上移到标题行右侧的 X/Y 徽标，这里只留字数，避免同一数字出现两次
				stats.textContent = `总 ${fmtCount(agg.words)}`;
				const net = agg.net;
				if (net !== 0) {
					const netSpan = document.createElement("span");
					netSpan.className = "vc-wd-" + (net >= 0 ? "plus" : "minus");
					netSpan.textContent = ` · 净${net >= 0 ? "+" : ""}${fmtCount(net)}`;
					stats.appendChild(netSpan);
				}
				// 第三行「增 +A字 · 减 -B字」始终显示；appendDeltaRow 内部已做零省略
				this.appendDeltaRow(row, agg.added, agg.reduced);
			}
			row.addEventListener("click", () => {
				if (this.collapsed.has(child.path)) this.collapsed.delete(child.path);
				else this.collapsed.add(child.path);
				// 虚拟滚动模式：只重算可见窗口、保留 scrollTop，避免整页重建回到顶部；
				// 非虚拟模式（renderNode 路径）回退到整页重渲。
				if (this.treeRerender) this.treeRerender();
				else this.render();
			});
		}
		return row;
	}

	/** 嵌套递归渲染（按日 / 搜索模式沿用，保留竖直从属导引线）。 */
	private renderNode(
		parent: HTMLElement,
		node: TreeNode,
		depth: number,
		dayFilter: string | undefined,
		pathEvents: Map<string, ChangelogEventType>,
	): void {
		for (const child of this.sortChildren(node)) {
			// VC-14：按日模式只渲染当天有变动的节点，展开全部也不会带出全库骨架 / 别的日期。
			if (dayFilter && !isDayVisible(child, dayFilter)) continue;
			const row = this.buildTreeNodeRow(child, dayFilter, pathEvents);
			parent.appendChild(row);
			// 文件夹：未折叠时递归渲染子节点，放进带竖直连接导引线的容器
			if (!child.file && !this.collapsed.has(child.path)) {
				const childrenWrap = parent.createDiv({ cls: "vc-tree-children" });
				this.renderNode(childrenWrap, child, depth + 1, dayFilter, pathEvents);
			}
		}
	}

	/**
	 * 虚拟滚动渲染：仅渲染可视区内的行，应对按月全仓库（数千文件）卡顿。
	 * 把树按折叠状态扁平化为有序行列表，用「估算高度 + 实测修正」做绝对定位窗口，
	 * 滚动时只挂载可视区 + 缓冲区的行，其余以占位高度撑出总滚动范围。
	 *
	 * 健壮版要点：
	 *  - 每次重渲染清空挂载缓存，避免旧 index→DOM 引用错位（空白/闪烁根因）。
	 *  - 已挂载行每帧都重新定位 top，offset 因实测高度变化后立即同步（防错位）。
	 *  - 挂载后用真实高度回写并发生偏差时整体重排 offsets，再统一刷新所有行位置。
	 *  - 空树 / 全部折叠后只剩顶层文件夹时也能正确显示（不整片空白）。
	 */
	private renderTreeVirtual(
		container: HTMLElement,
		root: TreeNode,
		dayFilter: string | undefined,
		pathEvents: Map<string, ChangelogEventType>,
	): void {
		const scroll = container.createDiv({ cls: "vc-tree-scroll" });
		// 仅保留仍在树中的路径高度缓存，过期路径清掉，避免 stale 高度污染重排
		const livePaths = new Set<string>();
		{
			const mark = (n: TreeNode) => {
				livePaths.add(n.path);
				for (const c of n.children.values()) mark(c);
			};
			mark(root);
		}
		for (const p of Array.from(this.virtualHeights.keys())) {
			if (!livePaths.has(p)) this.virtualHeights.delete(p);
		}
		const spacer = scroll.createDiv({ cls: "vc-tree-spacer" });

		const estHeight = (n: TreeNode) => (n.file ? this.EST_FILE : this.EST_FOLDER);

		let raf = 0;
		// 已挂载行的「索引 → 元素」由 virtualMounted 记录，但折叠/展开会改变 flat 顺序，
		// 因此不能按索引缓存元素，必须按路径定位。这里用 path 缓存已挂载元素。
		const mountedByPath = new Map<string, HTMLElement>();

		const render = () => {
			// 1) 扁平化可见行（尊重折叠状态）
			const flat: { node: TreeNode; depth: number }[] = [];
			{
				const walk = (node: TreeNode, depth: number) => {
					for (const child of this.sortChildren(node)) {
						flat.push({ node: child, depth });
						if (!child.file && !this.collapsed.has(child.path)) {
							walk(child, depth + 1);
						}
					}
				};
				walk(root, 0);
			}

			// 2) 计算每行偏移（用估算或已实测高度）
			const offsets = new Array<number>(flat.length);
			let total = 0;
			for (let i = 0; i < flat.length; i++) {
				offsets[i] = total;
				total += (this.virtualHeights.get(flat[i].node.path) ?? estHeight(flat[i].node)) + this.ROW_GAP;
			}

			// 3) 求可视窗口 [start, end]
			const vh = scroll.clientHeight;
			const top = scroll.scrollTop;
			const buffer = 240;
			// 首帧防护：容器尚未完成布局（抽屉延迟展开 / clientHeight 仍为 0）时，
			// 不裁剪窗口，直接挂载全部可见行，避免「刚打开显示不全、滚动一下才全」的问题。
			// 等 ResizeObserver 侦测到真实高度后会再次重渲并正常虚拟化。
			const ready = vh > 0;
			let start = 0;
			let end = flat.length - 1;
			if (ready) {
				while (
					start < flat.length &&
					offsets[start] +
						(this.virtualHeights.get(flat[start].node.path) ??
							estHeight(flat[start].node)) <
						top - buffer
				) {
					start++;
				}
				end = start;
				while (end < flat.length && offsets[end] < top + vh + buffer) end++;
			}

			// 4) 增量挂载：复用已挂载（同路径）的行，只卸载窗口外、挂载窗口内。
			//    不全清重建——避免滚动时整片消失再出现造成的闪烁。
			const needed = new Set<string>();
			for (let i = start; i <= end && i < flat.length; i++) needed.add(flat[i].node.path);
			// 卸载窗口外
			for (const [p, el] of mountedByPath) {
				if (!needed.has(p)) {
					el.remove();
					mountedByPath.delete(p);
					this.virtualMounted.delete(p);
				}
			}
			// 挂载窗口内（已存在则复用并刷新位置）
			const toMeasure: { i: number; el: HTMLElement }[] = [];
			for (let i = start; i <= end && i < flat.length; i++) {
				const { node, depth } = flat[i];
				const path = node.path;
				let row = mountedByPath.get(path);
				if (!row) {
					row = this.buildTreeNodeRow(node, dayFilter, pathEvents);
					row.style.position = "absolute";
					row.style.left = "0";
					row.style.right = "0";
					// ⚠️ 2026-10-28 修 BH-15「展开文件夹后所有行叠在一起」：
					//   新挂载的行原来**没有在这里设 top**，只有下面 `if (drift)` 分支才补；
					//   一旦估算高度恰好等于实测（drift=false），这些行就一直是 `top:auto`，
					//   绝对定位全部堆在 0 点 → 互相压住（截图里文字重叠就是这个）。
					//   新建时立刻按当前 offsets 落位，drift 分支再按实测高度精细校正。
					row.style.top = offsets[i] + "px";
					if (depth > 0) row.style.marginLeft = `${depth * 14}px`;
					spacer.appendChild(row);
					mountedByPath.set(path, row);
					this.virtualMounted.set(path, row);
					toMeasure.push({ i, el: row });
				} else {
					row.style.top = offsets[i] + "px";
				}
			}

			// 5) 实测新挂载行真实高度；若有偏差，整体重排 offsets 并同步所有行位置。
			//    重排 spacer 总高度可能改变，需在修改前锚定当前视口顶部内容位置，
			//    修改后补偿 scrollTop，防止内容变矮导致浏览器把滚动条夹紧回顶部。
			let drift = false;
			for (const { i, el } of toMeasure) {
				const h = el.getBoundingClientRect().height;
				if (h > 0) {
					const prev = this.virtualHeights.get(flat[i].node.path) ?? -1;
					if (Math.abs(prev - h) > 1) {
						this.virtualHeights.set(flat[i].node.path, h);
						drift = true;
					}
				}
			}
			if (drift) {
				// 锚定：重排前视口顶对应的内容偏移
				const anchorOffsetBefore = start < flat.length ? offsets[start] : 0;
				const scrollAnchorBefore = top - anchorOffsetBefore; // 视口顶相对首行的偏移
				// 重新累计偏移并刷新已挂载行 top
				let acc = 0;
				for (let i = 0; i < flat.length; i++) {
					offsets[i] = acc;
					acc += (this.virtualHeights.get(flat[i].node.path) ?? estHeight(flat[i].node)) + this.ROW_GAP;
				}
				spacer.style.height = acc + "px";
				for (let i = start; i <= end && i < flat.length; i++) {
					const row = mountedByPath.get(flat[i].node.path);
					if (row) row.style.top = offsets[i] + "px";
				}
				// 补偿 scrollTop：保持视口顶对应的内容位置不变
				const anchorOffsetAfter = start < flat.length ? offsets[start] : 0;
				const newTop = anchorOffsetAfter + scrollAnchorBefore;
				if (Math.abs(newTop - scroll.scrollTop) > 0.5) {
					scroll.scrollTop = newTop;
				}
			} else {
				// 无漂移也要确保 spacer 高度与当前估算一致（首帧后稳定）
				spacer.style.height = total + "px";
				}
				};
				// 暴露局部重渲：折叠切换时只重算可见窗口（保留 scroll 容器与 scrollTop），不整页重建回到顶部
				this.treeRerender = render;

		scroll.addEventListener("scroll", () => {
			if (raf) cancelAnimationFrame(raf);
			raf = requestAnimationFrame(render);
		});
		// 容器尺寸观测：抽屉延迟展开 / 窗口 resize 导致 clientHeight 从 0 变为真实值时，
		// 自动重渲并切换回正常虚拟化，根治「首屏显示不全、滚动一下才全」。
		let ro: ResizeObserver | undefined;
		if (typeof ResizeObserver !== "undefined") {
			ro = new ResizeObserver(() => {
				if (raf) cancelAnimationFrame(raf);
				raf = requestAnimationFrame(render);
			});
			ro.observe(scroll);
		}
		// 保险：窗口尺寸变化也重渲（部分环境 ResizeObserver 不触发）
		const onResize = () => {
			if (raf) cancelAnimationFrame(raf);
			raf = requestAnimationFrame(render);
		};
		window.addEventListener("resize", onResize);
		// 注册清理函数，视图 onClose 时解绑，避免监听器泄漏
		this.viewCleanups.push(() => {
			ro?.disconnect();
			window.removeEventListener("resize", onResize);
		});
		// 首帧渲染：等布局稳定后测真实行高，确保初始偏移准确（防顶部行错位/空白）
		requestAnimationFrame(render);
	}

	/** 收集树中所有文件夹路径（用于「折叠全部」）。 */
	private collectFolders(node: TreeNode, acc: string[]): void {
		for (const child of node.children.values()) {
			if (!child.file) {
				acc.push(child.path);
				this.collectFolders(child, acc);
			}
		}
	}

	/** 追加第三行：毛增加 / 毛减少字数（增绿、减红，靠 +/- 号区分方向，不写「增/减」汉字）。
	 *  优化：任一项为 0 时直接省略该项（如增 100、减 0 → 只显示「+100字」）。 */
	private appendDeltaRow(row: HTMLElement, added: number, reduced: number): void {
		if (added <= 0 && reduced <= 0) return;
		const delta = row.createDiv({ cls: "vc-tree-delta" });
		if (added > 0) {
			delta.createSpan({ cls: "vc-wd-plus", text: `+${fmtCount(added)}字` });
		}
		if (added > 0 && reduced > 0) {
			delta.createSpan({ cls: "vc-tree-delta-sep", text: " · " });
		}
		if (reduced > 0) {
			delta.createSpan({ cls: "vc-wd-minus", text: `-${fmtCount(reduced)}字` });
		}
	}

	private openFileOrHistory(path: string): void {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (file instanceof TFile) {
			void this.app.workspace.getLeaf(false).openFile(file);
		} else {
			new FileHistoryModal(this.app, this.src!, path, this.plugin.store).open();
		}
	}
}
