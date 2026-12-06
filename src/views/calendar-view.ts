// 日历视图（变动热力图）：以「旬志/变动日历」为基础，提供月/年切换的强日历视图。
// 月视图：包进统一 .vc-card，7 列日历网格，每格按当日变动量上柔雾热力色，
//   点格弹「当日变动」下钻列表（可点条目打开当日那次变动的版本）。
// 年视图：12 张 .vc-card 月块卡，点月块进入该月。数据取自本地变动记录（Git/Snapshot 后端统一）。

import { ItemView, WorkspaceLeaf, setIcon, Notice } from "obsidian";
import type VaultChangelog from "../main";
import type { ChangeSource, ChangeStatus, DayEntry, FileChange } from "../models";
import { DayChangesModal } from "../ui/day-changes-modal";
import { ChangelogLogModal } from "../ui/changelog-log-modal";
import { gatherWeekChangeData, buildWeekChangeCard, weekMonthKeys } from "../ui/week-change-chart";
import { logError } from "../ui/error-log-panel";
import { chronicle } from "../core/chronicle";
import { computeMilestones } from "../core/milestones";
import { computeConcentration, computeFreshness, detectBeats } from "../core/chronicle-story";
import { renderStoryPanels } from "./corridor-story";
import { renderCorridorBadgeWall } from "../ui/corridor-badges";
import { buildCorridorOriginBar } from "../ui/corridor-origin-bar";
import { dateKey } from "../utils/date";
import { swallow } from '../core/swallow'

export const CALENDAR_VIEW_TYPE = "vault-changelog-calendar";

// 星期表头：周日起始（日 一 二 三 四 五 六），与读书日历/按日模式月历对齐，
// 让用户浏览时有清晰「今天是周几」的心理锚点（计划/逾期都依赖时间概念）。
const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

// 第三档「回廊」= 时光回廊。挂在变动日历里而不是新开一个视图：
// 两者都是时间维度，共用同一个入口，不必再占用一个 ribbon 图标与一条命令。
type Mode = "month" | "year" | "corridor";

// 柔雾热力：单一色相（--vc-moss）+ 主题底色做递进。
// 2026-11-17：旧写法混 transparent，在暗色主题里被父层底色吃掉，四档几乎一样；
// 显式混入 --background-primary 后，亮/暗主题都能稳定分辨，且不引入外部色值。
const HEAT_TINT: Record<number, string> = {
	1: "color-mix(in srgb, var(--vc-moss) 12%, var(--background-primary))",
	2: "color-mix(in srgb, var(--vc-moss) 24%, var(--background-primary))",
	3: "color-mix(in srgb, var(--vc-moss) 40%, var(--background-primary))",
	4: "color-mix(in srgb, var(--vc-moss) 58%, var(--background-primary))",
};

// 当日小点取色优先级：数量最多的状态；同数量时按此顺序取前者（删除最关键，优先被看见）。
const DOT_PRIORITY: ChangeStatus[] = ["deleted", "added", "modified", "renamed"];

// 小点/图例的状态中文名
const DOT_LABEL: Record<ChangeStatus, string> = {
	deleted: "删除",
	added: "新增",
	modified: "变动",
	renamed: "改名",
};

/** 当日各状态计数 → 「最多」的那个状态（用于右下角小点取色）。无数据返回 null。 */
export function dominantStatus(counts: Map<ChangeStatus, number>): ChangeStatus | null {
	let best: ChangeStatus | null = null;
	let bestN = 0;
	for (const s of DOT_PRIORITY) {
		const n = counts.get(s) ?? 0;
		if (n > bestN) {
			bestN = n;
			best = s;
		}
	}
	return best;
}

/**
 * 月历左侧「周次」：按当月行序标「第 N 周」（不是 ISO 周号，避免跨年周 53/1 让自用视图更难读）。
 * 行首按周日起始，但下方周图按周一起算，所以选中锚点取该行的「周一」（行首 + 1）。
 * day 可以是 <=0 或 >当月天数，Date 会自动归一到上/下月。
 */
function weekMondayKey(year: number, month: number, rowStartDay: number): string {
	return dateKey(new Date(year, month - 1, rowStartDay + 1));
}

function weekRangeLabel(mondayKey: string): string {
	const m = new Date(mondayKey + "T00:00:00");
	if (Number.isNaN(m.getTime())) return mondayKey;
	const s = new Date(m);
	s.setDate(m.getDate() + 6);
	return `${m.getMonth() + 1}/${m.getDate()} – ${s.getMonth() + 1}/${s.getDate()}`;
}

export class CalendarView extends ItemView {
	private plugin: VaultChangelog;
	private mode: Mode = "month";
	private year: number;
	private month: number; // 1–12
	private root!: HTMLElement;
	// 5.3 渲染互斥 + 同年缓存：避免并发写 DOM 错乱、避免重复全量取数
	private renderSeq = 0;
	private renderRunning = false;
	private closed = false; // 视图关闭标志：防 onClose 后异步渲染写入已卸载 DOM
	private yearCache = new Map<number, (DayEntry[] | null)[]>();
	// 月视图折叠态：只保留「本周」一行格子（用户要求「不是完全折叠，折叠成本周状态」）。
	// 与读书日历的 calendarCollapsed 同构，随手势切换、不落盘（视图重开恢复整月）。
	private calendarCollapsed = false;
	// 2026-11-17：点击月历左侧「周次」选中的周（存该周周一 YYYY-MM-DD）。
	// null = 跟随真实今天；会话内状态，不落盘（与 calendarCollapsed 同构）。
	// 底部周图 + 每日时间轴都读它，实现「点周次 → 下方切到那一周」。
	private selectedWeek: string | null = null;
	// VC-28：从回廊节点跳到月视图时，给一条「来自时光回廊」的来源提示与回路。
	// 只在本次跳转后的月视图显示；切模式 / 翻月 / 点今天就清掉，不落盘。
	private corridorOrigin: string | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
		const now = new Date();
		this.year = now.getFullYear();
		this.month = now.getMonth() + 1;
		// 类名供 styles.css 定位（按 memory 铁律，视觉以 JS 内联兜底为主）。
		this.containerEl.addClass("vc-calendar-view");
	}

	getViewType(): string {
		return CALENDAR_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "变动日历";
	}

	getIcon(): string {
		return "calendar-range";
	}

	/** 供外部（如书卡联动）跳转到指定年/月。 */
	public focusMonth(year: number, month: number): void {
		this.corridorOrigin = null;
		this.year = year;
		this.month = Math.min(12, Math.max(1, month));
		this.mode = "month";
		void this.doRender();
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		void this.doRender();
	}

	async onClose(): Promise<void> {
		this.closed = true;
		// 视图关闭无需特殊清理
	}

	private get src(): ChangeSource | null {
		return this.plugin.changeSource;
	}

	/** 入口（渲染互斥锁）：同一时刻只跑一个渲染帧，期间的新请求作为「最新」触发重跑，避免并发写 DOM 错乱（5.3 护栏）。 */
	private async doRender(): Promise<void> {
		if (this.closed) return; // 视图已关闭，放弃渲染，避免写入已卸载 DOM
		const seq = ++this.renderSeq;
		if (this.renderRunning) return;
		this.renderRunning = true;
		try {
			// 每次迭代重读 renderSeq：若期间有新的渲染请求（seq 已变），旧请求直接放弃，
			// 由最新请求接管重渲染——避免「点了月份切不回来」之类的并发旧帧覆盖新帧。
			while (true) {
				const cur = this.renderSeq;
				await this.renderFrame();
				if (this.renderSeq === cur) break;
			}
		} finally {
			this.renderRunning = false;
		}
	}

	/** 真正的渲染帧（每次都清空并重建 contentEl）。 */
	private async renderFrame(): Promise<void> {
		// 使用 ItemView 的 contentEl（渲染实际内容区），避免 children[1] 在不同主题/布局下选错。
		const root = this.contentEl;
		root.addClass("vc-calendar-root");
		// 滚动兜底：年视图 12 张月块卡远超一屏，而 Obsidian 的 .view-content 会把内容压扁/截断，
		// 表现为「年视图滚不动、看不到 9 月」。
		// 【2026-09-24 修复】只有 flex 三件套并不够：`flex: 1 1 auto` 只在父层是 flex 容器时才生效，
		// 一旦 .view-content 是普通块级（或被主题改过），根容器就退化成「高度 = 内容高度」——
		// 既不滚动，又被父层裁掉，正是用户截图里「9 月被切一半且滚不动」的成因。
		// `height: 100%` 不依赖父层布局模式（.view-body 的 flex 已给出确定高度），
		// 与读书日历根容器（实测可滚）同源，是这里真正生效的那一项。
		root.style.setProperty("height", "100%", "important");
		root.style.setProperty("box-sizing", "border-box", "important");
		root.style.setProperty("flex", "1 1 auto");
		root.style.setProperty("min-height", "0");
		root.style.setProperty("overflow-y", "auto");
		root.style.setProperty("overscroll-behavior", "contain");

		// 2026-10-29 修 BH-01「点『年』每次都闪」：
		// 旧流程 = root.empty() → 插骨架「正在生成…」→ await 取数 → 移除骨架，
		// 于是**每次切模式都先空一帧**再出内容；年视图要并行取 12 个月，空帧更明显。
		// 改为「离屏构建 + 一次性替换」：旧内容一直留在屏上，取完数才整体换掉，中间没有空帧。
		const hadContent = root.childElementCount > 0;
		if (!hadContent) {
			// 只有真·首屏（确实没内容）才给骨架，切换模式不再闪骨架
			const sk = root.createDiv({ cls: "vc-calendar-skeleton" });
			sk.setText("正在生成变动日历…");
		}

		// 离屏容器：渲染函数只往它里面 append，不碰已上屏的 root
		const staging = document.createElement("div");
		staging.className = "vc-calendar-stage";

		try {
			if (this.mode === "month") {
				await this.renderMonth(staging);
			} else if (this.mode === "year") {
				await this.renderYear(staging);
			} else {
				await this.renderCorridor(staging);
			}
			// VC-29：独立图表卡片（固定本周，不受日历范围/模式切换影响）。
			// 取数失败只让图表缺席，不能让整张日历挂掉。
			await this.renderWeekChart(staging);
		} catch (e) {
			root.empty();
			root.createDiv({
				cls: "vc-calendar-error",
				text: "日历生成失败：" + (e instanceof Error ? e.message : String(e)),
			});
			// eslint-disable-next-line no-console
			logError("[Vault Changelog] CalendarView render failed", e instanceof Error ? e.message : String(e));
			return;
		}

		// 一次性替换（单帧完成，无空帧闪烁）
		root.empty();
		while (staging.firstChild) root.appendChild(staging.firstChild);
		root.scrollTop = 0;
	}

	/**
	 * VC-29 / VC-33：日历底部的「本周变动」独立卡片。
	 * 取数窗口 = 真实今天所在自然周实际覆盖到的月份（`weekMonthKeys`，跨月 / 跨年都不漏），
	 * 与 change-trend.ts 的取数策略一致；不读 this.year / this.month，所以切月份图表不变。
	 * 卡片 head 右侧两颗文字入口是 VC-33：两步内直达「当日日志」与「本月月报」，
	 * 都复用现成的 ChangelogLogModal，不新建视图。
	 */
	private async renderWeekChart(staging: HTMLElement): Promise<void> {
		try {
			const src = this.src;
			const today = dateKey(new Date());
			// 2026-11-17：默认仍跟随真实今天；点了月历左侧周次后改读 selectedWeek。
			// 保留 weekMonthKeys(today) 这个默认分支，月末/跨年取月口径不变。
			const anchor = this.selectedWeek ?? today;
			const months = this.selectedWeek ? weekMonthKeys(this.selectedWeek) : weekMonthKeys(today);
			let changes: FileChange[] = [];
			if (src) {
				const lists = await Promise.all(months.map((m) => src.getFileChanges({ month: m })));
				changes = lists.flat();
			}
			const data = gatherWeekChangeData(changes, anchor);
			const card = buildWeekChangeCard(data, { selected: !!this.selectedWeek });
			staging.appendChild(card);
			const actions = card.querySelector(".vc-wcc-actions");
			if (!actions) return;
			const shortcut = (label: string, tip: string, day?: string, title?: string) => {
				const b = document.createElement("button");
				b.className = "vc-wcc-link";
				b.textContent = label;
				b.setAttribute("title", tip);
				b.addEventListener("click", () => void this.openChangelogShortcut(day, title));
				actions.appendChild(b);
			};
			shortcut("当日日志", "按今天的范围打开每日变动日志", today, "当日变动日志");
			shortcut("本月月报", "按月范围打开本月每日变动记录", undefined, "本月变动月报");
		} catch (e) {
		  /* 图表取数失败：静默缺席，日历主体照常可用 */
		  swallow('views/calendar-view:silent', e)
		}
	}

	/** VC-33：复用 ChangelogLogModal，按 day 或整月范围打开，不新建视图。 */
	private async openChangelogShortcut(day?: string, title?: string): Promise<void> {
		const src = this.src;
		if (!src) {
			new Notice("后端未就绪");
			return;
		}
		try {
			const month = (day ?? dateKey(new Date())).slice(0, 7);
			const changes = await src.getFileChanges({ month });
			new ChangelogLogModal(this.app, src, this.plugin.store, changes, day, month, title).open();
		} catch (e) {
			new Notice("读取变动日志失败：" + (e instanceof Error ? e.message : String(e)));
		}
	}

	/** 构造统一 .vc-card 外壳，返回 head 右侧操作区与 body 容器。 */
	private buildCardShell(
		root: HTMLElement,
		opts: { icon: string; title: string },
	): { body: HTMLElement; actions: HTMLElement } {
		const card = root.createDiv({ cls: "vc-card vc-calendar-card" });
		const head = card.createDiv({ cls: "vc-card-head" });
		const ico = head.createEl("span", { cls: "vc-card-icon" });
		setIcon(ico, opts.icon);
		head.createEl("span", { cls: "vc-card-title", text: opts.title });
		const actions = head.createEl("div", { cls: "vc-card-actions" });
		const body = card.createDiv({ cls: "vc-card-body" });
		return { body, actions };
	}

	/** 在 actions 区加一个统一风格的圆形动作按钮（图标或文字）。 */
	private actionBtn(actions: HTMLElement, label: string, icon: string, onClick: () => void, ariaLabel = ""): void {
		// 修：原先 `text: label` 后紧跟 setIcon，setIcon 会清空子节点 → 文字被图标吞掉，
		// 「回到本周」这类按钮直接变成无标签图标。改为「图标 span + 文字 span」并补可访问名。
		const b = actions.createEl("button", { cls: "vc-card-action-btn" });
		b.type = "button";
		if (icon) setIcon(b.createSpan({ cls: "vc-card-action-ico" }), icon);
		if (label) b.createSpan({ cls: "vc-card-action-label", text: label });
		const name = label || ariaLabel;
		if (name) {
		b.setAttribute("aria-label", name);
		b.setAttribute("title", name);
		}
		b.addEventListener("click", onClick);
	}

	/** 月 / 年 / 回廊 三档分段切换。替代原先各自独立的「切到年」「切到月」按钮。 */
	private buildModeBar(actions: HTMLElement): void {
		const seg = actions.createDiv({ cls: "vc-seg" });
		seg.style.setProperty("display", "flex");
		seg.style.setProperty("gap", "2px");
		seg.style.setProperty("flex-shrink", "0", "important");
		const opts: { label: string; mode: Mode }[] = [
			{ label: "按月", mode: "month" },
			{ label: "按年", mode: "year" },
			{ label: "回廊视图", mode: "corridor" },
		];
		for (const o of opts) {
			const b = seg.createEl("button", {
				cls: "vc-seg-btn" + (this.mode === o.mode ? " is-active" : ""),
				text: o.label,
			});
			b.addEventListener("click", () => {
				if (this.mode === o.mode) return;
				this.corridorOrigin = null;
				this.mode = o.mode;
				void this.doRender();
			});
		}
	}

	/** 翻页按钮的可访问名：按月/按年/回廊三档说人话，不写「上一个」。 */
	private shiftAria(delta: number): string {
		const dir = delta < 0 ? "上" : "下";
		const unit = this.mode === "month" ? "月" : this.mode === "year" ? "年" : "段";
		return `${dir}一${unit}`;
	}

	private shift(delta: number): void {
		this.corridorOrigin = null;
		if (this.mode === "month") {
			this.month += delta;
			while (this.month < 1) {
				this.month += 12;
				this.year -= 1;
			}
			while (this.month > 12) {
				this.month -= 12;
				this.year += 1;
			}
		} else {
			this.year += delta;
		}
		void this.doRender();
	}

	/**
	 * 月视图空白补位格（月初前置 / 折叠态行尾）：**保留格子边框**、纯底色、不可点。
	 * 不能用 visibility:hidden——那会把边框一起藏掉，连续细线网格缺角，
	 * 月初/月末看起来像被裁掉一块（用户反馈「格子样式怪」的成因之一）。
	 */
	private buildBlankCell(grid: HTMLElement): void {
		const blank = grid.createDiv({ cls: "vc-cal-cell is-blank" });
		blank.style.setProperty("pointer-events", "none", "important");
		blank.setAttribute("aria-hidden", "true");
	}

	/** 月视图：标准日历网格（周日起始，与读书日历一致），包进 .vc-card。 */
	private async renderMonth(root: HTMLElement): Promise<void> {
		// VC-28：从回廊节点跳来时，在月视图顶部给一条来源提示 + 一键回路。
		if (this.corridorOrigin) {
			const origin = this.corridorOrigin;
			root.appendChild(
				buildCorridorOriginBar(
					origin,
					() => {
						this.corridorOrigin = null;
						this.mode = "corridor";
						void this.doRender();
					},
					() => {
						this.corridorOrigin = null;
						void this.doRender();
					},
				),
			);
		}
		const { body, actions } = this.buildCardShell(root, {
			icon: "calendar-range",
			// 折叠态在标题里点明「本周」，避免只剩一行时误以为日历坏了
			title: this.calendarCollapsed
				? `${this.year} 年 ${this.month} 月 · 本周`
				: `${this.year} 年 ${this.month} 月 · 变动日历`,
		});

		// 工具条按钮（统一卡片 action 风格）
		this.actionBtn(actions, "", "chevron-left", () => this.shift(-1), this.shiftAria(-1));
		this.actionBtn(actions, "今天", "", () => {
			this.corridorOrigin = null;
			const now = new Date();
			this.year = now.getFullYear();
			this.month = now.getMonth() + 1;
			void this.doRender();
		});
		this.buildModeBar(actions);
		this.actionBtn(actions, "", "chevron-right", () => this.shift(1), this.shiftAria(1));
		// 选了历史周后给一条明确的「回到本周」路径；默认态不占按钮位置。
		if (this.selectedWeek) {
			this.actionBtn(actions, "回到本周", "calendar-days", () => {
				this.selectedWeek = null;
				void this.doRender();
			});
		}
		// 折叠开关：折叠＝只留「本周」一行（不是完全隐藏），展开＝整月网格
		this.actionBtn(
			actions,
			this.calendarCollapsed ? "展开" : "收起",
			this.calendarCollapsed ? "chevron-right" : "chevron-down",
			() => {
				this.calendarCollapsed = !this.calendarCollapsed;
				void this.doRender();
			},
		);

		const src = this.src;
		const monthKey = `${this.year}-${pad2(this.month)}`;
		const entries = src ? await src.getMonthEntries(monthKey) : [];
		const byDate = new Map<string, number>();
		for (const e of entries) byDate.set(e.date, e.totalChanges);

		// 当日「最多状态」→ 右下角小点取色：需要各日状态计数，故在热力数据之外再取一次本月文件变动。
		// 取数失败不影响主热力图（小点退化为中性色），故单独 try 包裹。
		const dominantByDate = new Map<string, ChangeStatus>();
		if (src) {
			try {
				const monthChanges = await src.getFileChanges({ month: monthKey });
				const acc = new Map<string, Map<ChangeStatus, number>>();
				for (const c of monthChanges) {
					const d = c.timestamp.slice(0, 10);
					let m = acc.get(d);
					if (!m) {
						m = new Map<ChangeStatus, number>();
						acc.set(d, m);
					}
					m.set(c.status, (m.get(c.status) ?? 0) + 1);
				}
				for (const [d, m] of acc) {
					const ds = dominantStatus(m);
					if (ds) dominantByDate.set(d, ds);
				}
			} catch (e) {
			  /* 小点取色失败：忽略，仍渲染热力格子 */
			  swallow('views/calendar-view:silent', e)
			}
		}

		// 顶部统计卡：与参考稿一致，把「本月总量 / 活跃天数 / 最高单日」从裸文字提为可比对的数字块。
		// 数字全部来自同一份 byDate（与格子热力、条宽同源），不新造统计口径。
		const activeDays = Array.from(byDate.values()).filter((n) => n > 0).length;
		const monthTotal = Array.from(byDate.values()).reduce((n, v) => n + v, 0);
		const peak = Array.from(byDate.entries()).sort((a, b) => b[1] - a[1])[0];
		const stats = body.createDiv({ cls: "vc-cal-stats" });
		const stat = (label: string, value: string, sub?: string) => {
			const box = stats.createDiv({ cls: "vc-cal-stat" });
			box.createSpan({ cls: "vc-cal-stat-value", text: value });
			box.createSpan({ cls: "vc-cal-stat-label", text: label });
			if (sub) box.createSpan({ cls: "vc-cal-stat-sub", text: sub });
		};
		stat("本月变动", `${monthTotal} 处`);
		stat("活跃天数", `${activeDays} 天`, `/ ${new Date(this.year, this.month, 0).getDate()} 天`);
		stat(
			"最高单日",
			peak && peak[1] > 0 ? `${peak[1]} 处` : "—",
			peak && peak[1] > 0 ? peak[0].slice(5).replace("-", "/") : "本月暂无变动",
		);
		const maxCount = Math.max(1, ...Array.from(byDate.values()));

		const grid = body.createDiv({ cls: "vc-cal-month" });
		// JS 内联兜底：防止 Obsidian/主题把 grid 覆成 flex 导致竖排（memory R10）
		grid.style.setProperty("display", "grid");
		// minmax(0,1fr)：1fr=minmax(auto,1fr) 的 auto 下限会被单元格内容撑住，
		// 轨道无法收缩到视口宽 → 窄屏 7 列月历横向溢出（与读书日历同源）。
		// 2026-11-17：最左侧多一条「周次」轨道；7 列日期仍用 minmax(0,1fr)，窄屏由 clamp 收紧周次列。
		grid.style.setProperty("grid-template-columns", "clamp(30px, 4vw, 42px) repeat(7, minmax(0, 1fr))");
		grid.style.setProperty("gap", "0");
		grid.style.setProperty("border-top", "1px solid var(--background-modifier-border)", "important");
		grid.style.setProperty("border-left", "1px solid var(--background-modifier-border)", "important");
		grid.style.setProperty("border-radius", "var(--radius-s)", "important");
		grid.style.setProperty("overflow", "hidden");

		// 周次表头：与左侧轨道同列。窄屏只留「周」字，星期格由 CSS 竖排。
		const weekHead = grid.createDiv({ cls: "vc-cal-weeknum is-head", text: "周" });
		weekHead.setAttribute("aria-hidden", "true");
		// 星期表头：居中字 + 底部细线，提供清晰「今天是周几」锚点
		for (const w of WEEKDAYS) {
			const wd = grid.createDiv({ cls: "vc-cal-wd", text: w });
			wd.style.setProperty("text-align", "center", "important");
			wd.style.setProperty("color", "var(--text-muted)", "important");
			wd.style.setProperty("padding", "5px 0");
			wd.style.setProperty("font-weight", "600", "important");
			wd.style.setProperty("font-size", "11px", "important");
			wd.style.setProperty("border-right", "1px solid color-mix(in srgb, var(--background-modifier-border) 60%, transparent)", "important");
			wd.style.setProperty("border-bottom", "1px solid var(--background-modifier-border)", "important");
		}

		// 计算首格偏移：周日为一周起点（getDay() 0=周日），与读书日历一致
		const first = new Date(this.year, this.month - 1, 1);
		const offset = first.getDay(); // 0=周日
		const daysInMonth = new Date(this.year, this.month, 0).getDate();

		// 折叠态：只渲染一行 —— 当月包含「今天」时取今天所在的那一周（看当日最方便），
		// 否则取 1 号所在的那一周（翻到别的月份仍有稳定的锚点）。
		const now = new Date();
		const isCurMonth = this.year === now.getFullYear() && this.month === now.getMonth() + 1;
		const anchorDay = isCurMonth ? now.getDate() : 1;
		const weekFirst = anchorDay - ((offset + anchorDay - 1) % 7); // 本周周日对应的「日」序号（可能 ≤0）
		const rangeStart = this.calendarCollapsed ? Math.max(1, weekFirst) : 1;
		const rangeEnd = this.calendarCollapsed
			? Math.min(daysInMonth, weekFirst + 6)
			: daysInMonth;

		// 补齐前置空格（折叠态按区间首日的列对齐：周可能被月初截断）
		const leadCount = (offset + rangeStart - 1) % 7;
		// 本地日期键（勿用 toISOString：东八区 00:00–08:00 会把「今天」标到昨天）
		const todayStr = dateKey(new Date());

		/** 单个日期格的渲染主体，行循环里按「真实日期」或「补位空格」调用。 */
		const renderDateCell = (d: number): void => {
			const dayStr = `${monthKey}-${pad2(d)}`;
			const total = byDate.get(dayStr) ?? 0;
			const cell = grid.createDiv({ cls: "vc-cal-cell" });
			// 连续细线网格：直角、靠右侧/底部 hairline 拼成整张表面。
			// 尺寸/布局/边框一律交给 CSS（.vc-cal-month .vc-cal-cell），内联只保留「视觉守卫」。
			const isToday = dayStr === todayStr;
			const todayRing = "inset 0 0 0 1.5px color-mix(in srgb, var(--vc-amber) 60%, transparent)";
			const baseBg = total > 0 ? HEAT_TINT[heatLevel(total)] : "var(--background-primary)";
			cell.style.setProperty("position", "relative", "important");
			cell.style.setProperty("box-sizing", "border-box", "important");
			cell.style.setProperty("border-radius", "0", "important");
			cell.style.setProperty("overflow", "hidden");
			cell.style.setProperty("background", baseBg, "important");
			if (isToday) cell.addClass("is-today");

			// 无变动日数字压暗，让有变动的日子在整张网格里「跳」出来
			const dEl = cell.createDiv({ cls: "vc-cal-cell-d", text: String(d) });
			dEl.style.setProperty("font-size", "13px", "important");
			dEl.style.setProperty("font-weight", "500", "important");
			dEl.style.setProperty("color", "var(--text-faint)", "important");
			dEl.style.setProperty("line-height", "1", "important");
			dEl.style.setProperty("font-variant-numeric", "tabular-nums", "important");

			// 所有日期都可点开「变动日报」：有变动看明细，无变动看空态友好提示。
			// 之前只在 total>0 时绑事件 → 无变动日期点击毫无反应（数据少时绝大多数日期如此）。
			cell.setAttribute(
				"aria-label",
				total > 0 ? `${dayStr}：${total} 处变动` : `${dayStr}：无变动`,
			);
			cell.addEventListener("click", () => {
				new DayChangesModal(this.app, this.plugin, dayStr).open();
			});

			// hover：苔藓描边 + 提亮，明确「整格可点」；离场时按原状态还原（内联样式需自行还原）。
			cell.addEventListener("mouseenter", () => {
				cell.style.setProperty("background", "color-mix(in srgb, var(--vc-moss) 12%, var(--background-primary))", "important");
				cell.style.setProperty("box-shadow", "inset 0 0 0 1.5px color-mix(in srgb, var(--vc-moss) 55%, transparent)", "important");
			});
			cell.addEventListener("mouseleave", () => {
				cell.style.setProperty("background", baseBg, "important");
				cell.style.setProperty("box-shadow", isToday ? todayRing : "none", "important");
			});

			if (total > 0) {
				cell.addClass("vc-has-change");
				const lv = heatLevel(total);
				cell.setAttribute("data-level", String(lv));
				// 数字同色系加深，不再随档位换色相
				dEl.style.setProperty("color", "color-mix(in srgb, var(--vc-moss) 82%, var(--text-normal))", "important");
				dEl.style.setProperty("font-weight", "700", "important");
				// 2026-11-17：状态小点 → 「数字 + 条宽」双编码。
				// 参考稿的关键可读性是「每格直接写出几处变动，条宽相对本月最高日」；
				// 旧版只有 5px 小点 + 半透明底色，在暗色主题里几乎分不出 1 处和 3 处。
				cell.createSpan({ cls: "vc-cal-cell-count", text: `${total} 处` });
				const barStatus = dominantByDate.get(dayStr);
				const bar = cell.createSpan({
					cls: "vc-cal-bar" + (barStatus ? " is-" + barStatus : " is-unknown"),
				});
				bar.style.setProperty("width", `${Math.max(14, Math.round((total / maxCount) * 100))}%`);
				bar.setAttribute(
					"aria-label",
					barStatus
						? `当日以「${DOT_LABEL[barStatus]}」为主，${total} 处变动`
						: `当日 ${total} 处变动`,
				);
			} else {
				cell.addClass("vc-no-change");
			}

			// 今天最后着色，确保在任何状态下都醒目（琥珀内描边 + 琥珀数字）
			if (isToday) {
				cell.style.setProperty("box-shadow", todayRing, "important");
				dEl.style.setProperty("font-weight", "700", "important");
				dEl.style.setProperty("color", "color-mix(in srgb, var(--vc-amber) 88%, var(--text-normal))", "important");
			}
		};

		// 按「周」成行输出：每行先一颗可点的周次按钮，再 7 个日期格（越界用 blank 补位）。
		// 周次不是 ISO 周号，而是当月行序「第 N 周」，自用视图更好读；点它 = 让下方周图切到该周。
		const firstRowStart = 1 - leadCount;
		const rows: Array<{ start: number; label: string }> = this.calendarCollapsed
			? [{ start: weekFirst, label: "本周" }]
			: Array.from(
					{ length: Math.ceil((daysInMonth + leadCount) / 7) },
					(_, i) => ({ start: firstRowStart + i * 7, label: `第${i + 1}周` }),
				);
		const nowD = new Date();
		const currentMonday = dateKey(
			new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate() - ((nowD.getDay() + 6) % 7)),
		);
		for (const row of rows) {
			const monday = weekMondayKey(this.year, this.month, row.start);
			const selected = this.selectedWeek === monday;
			const current = monday === currentMonday;
			const wn = grid.createDiv({
				cls:
					"vc-cal-weeknum" +
					(selected ? " is-selected" : "") +
					(current && !selected ? " is-current" : ""),
				text: row.label,
			});
			wn.setAttribute("role", "button");
			wn.setAttribute("tabindex", "0");
			wn.setAttribute(
				"title",
				selected
					? `当前已选 ${weekRangeLabel(monday)} · 再点回到本周`
					: `查看 ${weekRangeLabel(monday)} 的变动（下方周图与时间轴同步）`,
			);
			const pick = () => {
				this.selectedWeek = selected ? null : monday;
				void this.doRender();
			};
			wn.addEventListener("click", pick);
			wn.addEventListener("keydown", (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					pick();
				}
			});
			for (let d = row.start; d < row.start + 7; d++) {
				// 展开态保留原行为：只补前置空格，月末不补尾格（否则既有「前置 2 格」契约与视觉都会变）。
				// 折叠态仍需补满整行 7 格，保持连续网格。
				if (d < rangeStart || (this.calendarCollapsed && d > rangeEnd)) this.buildBlankCell(grid);
				else if (d <= rangeEnd) renderDateCell(d);
			}
		}

		// 图例：先讲「怎么读数字和条宽」，再讲颜色。底色深浅只作辅助，不再当主编码。
		const legend = body.createDiv({ cls: "vc-cal-legend" });
		const row1 = legend.createDiv({ cls: "vc-cal-legend-row" });
		row1.createSpan({ text: "条宽 = 当日变动数（满宽 = 本月最高）；底色深浅 = 变动强度" });
		const row2 = legend.createDiv({ cls: "vc-cal-legend-row" });
		for (const s of ["added", "modified", "deleted"] as ChangeStatus[]) {
			row2.createSpan({ cls: "vc-cal-legend-swatch is-" + s });
			row2.createSpan({ text: " " + DOT_LABEL[s] });
		}
		row2.createSpan({ text: "　点日期看当日变动" });
	}

	/** 年视图：12 张 .vc-card 月块卡。 */
	private async renderYear(root: HTMLElement): Promise<void> {
		const { body, actions } = this.buildCardShell(root, {
			icon: "calendar-range",
			title: `${this.year} 年 · 变动日历`,
		});

		// 工具条按钮
		this.actionBtn(actions, "", "chevron-left", () => this.shift(-1), this.shiftAria(-1));
		this.buildModeBar(actions);
		this.actionBtn(actions, "", "chevron-right", () => this.shift(1), this.shiftAria(1));

		const src = this.src;
		// 5.3：12 个月并行取数（原串行 12 次 await），并复用同年缓存（命中即免 IO）
		const cached = this.yearCache.get(this.year);
		let monthEntries: (DayEntry[] | null)[];
		if (cached && cached.length === 12 && src) {
			monthEntries = cached;
		} else {
			const keys = Array.from({ length: 12 }, (_, i) => `${this.year}-${pad2(i + 1)}`);
			monthEntries = src
				? await Promise.all(keys.map((k) => src.getMonthEntries(k).catch(() => null)))
				: keys.map(() => [] as DayEntry[]);
			this.yearCache.set(this.year, monthEntries);
		}

		const wrap = body.createDiv({ cls: "vc-cal-year" });
		wrap.style.setProperty("display", "grid");
		wrap.style.setProperty("grid-template-columns", "repeat(3, 1fr)");
		wrap.style.setProperty("gap", "10px");

		for (let m = 1; m <= 12; m++) {
			const monthKey = `${this.year}-${pad2(m)}`;
			const entries = monthEntries[m - 1] ?? [];
			const monthTotal = entries.reduce((s, e) => s + e.totalChanges, 0);

			// 月块也是 .vc-card，统一视觉
			const card = wrap.createDiv({ cls: "vc-card vc-cal-month-card" });
			if (m === this.month) card.addClass("is-current");
			const head = card.createDiv({ cls: "vc-card-head" });
			head.createEl("span", { cls: "vc-card-title", text: `${m} 月` });
			const cardBody = card.createDiv({ cls: "vc-card-body" });

			// BX-07：整月零变动 → 折叠成**一行**。
			// 年视图里空月块照样渲染 7 列 × 5~6 行的缩略月历方格，12 个月里有 8 个是空的，
			// 页面被拉得极长、有效信息却只有「无变动」。折叠后只留标题 + 一行提示。
			if (monthTotal === 0) {
				card.addClass("is-quiet");
				cardBody.createDiv({ cls: "vc-cal-month-quiet", text: "无变动" });
				continue;
			}

			const mini = cardBody.createDiv({ cls: "vc-cal-month-mini" });
			mini.style.setProperty("display", "grid");
			// 7 列（周日起始）× 自动多行，真正的月历方块矩阵（GitHub 式）。
			// 必须显式 grid-auto-flow:row：styles.css 里曾用 grid-auto-flow:column +
			// grid-auto-columns:1fr 把一个月压成「一行 31 格」，这也是「每月只分配一行」的原因。
			mini.style.setProperty("grid-template-columns", "repeat(7, minmax(0, 1fr))");
			mini.style.setProperty("grid-auto-flow", "row");
			mini.style.setProperty("gap", "2px");

			// 缩略热力：按周排列的方格矩阵
			const daysInMonth = new Date(this.year, m, 0).getDate();
			const byDate = new Map<string, number>();
			for (const e of entries) byDate.set(e.date, e.totalChanges);
			const firstW = new Date(this.year, m - 1, 1).getDay(); // 周日起始偏移
			for (let i = 0; i < firstW; i++) {
				const ph = mini.createDiv({ cls: "vc-cal-mini-cell" });
				ph.style.setProperty("visibility", "hidden", "important");
			}
			for (let d = 1; d <= daysInMonth; d++) {
				const dayStr = `${monthKey}-${pad2(d)}`;
				const total = byDate.get(dayStr) ?? 0;
				const cell = mini.createDiv({ cls: "vc-cal-mini-cell" });
				cell.style.setProperty("aspect-ratio", "1 / 1");
				cell.style.setProperty("border-radius", "2px", "important");
				if (total > 0) {
					const lv = heatLevel(total);
					cell.setAttribute("data-level", String(lv));
					cell.style.setProperty("background", HEAT_TINT[lv], "important");
				} else {
					cell.style.setProperty("background", "color-mix(in srgb, var(--background-modifier-border) 55%, transparent)", "important");
				}
			}

			const foot = cardBody.createDiv({ cls: "vc-cal-month-foot" });
			foot.setText(monthTotal > 0 ? `${monthTotal} 处变动` : "无变动");

			card.addEventListener("click", () => {
				this.month = m;
				this.mode = "month";
				void this.doRender();
			});
		}
	}

	/**
	 * 时光回廊：里程碑徽章墙。
	 * 数据源只有编年史账本 —— 快照历史会被裁剪（90 天 / 每文件 50 版），
	 * 只有这份只追加的账本能一直回溯，因此回廊不依赖任何可被裁剪的数据。
	 */
	private async renderCorridor(root: HTMLElement): Promise<void> {
		const { body, actions } = this.buildCardShell(root, {
			icon: "hourglass",
			title: "时光回廊",
		});
		this.buildModeBar(actions);

		const recs = await chronicle.getAll();
		if (!recs.length) {
			// 空态：把「为什么是空的」讲清楚，别让人以为是功能坏了。
			// 两种原因要分开说 —— 开关关着（可直接开启）与「确实还没记到任何事实」。
			const enabled = this.plugin.settings?.chronicleEnabled !== false;
			const empty = body.createDiv({ cls: "vc-corridor-empty" });
			empty.style.setProperty("padding", "18px 4px");
			empty.style.setProperty("font-size", "13px", "important");
			empty.style.setProperty("line-height", "1.8", "important");
			empty.style.setProperty("color", "var(--text-muted)", "important");

			if (!enabled) {
				const warn = empty.createEl("strong", { text: "编年史记录已关闭，所以回廊一直是空的。" });
				warn.style.setProperty("color", "var(--text-normal)", "important");
				empty.createEl("br");
				empty.appendText(
					"开启后，新建 / 编辑 / 删除笔记、改变阅读状态、批量整理与重组都会写进只追加的账本。",
				);
				const btn = document.createElement("button");
				btn.className = "vc-tool-btn";
				btn.textContent = "开启编年史记录";
				btn.style.setProperty("margin-top", "10px");
				btn.addEventListener("click", () => {
					void (async () => {
						this.plugin.settings.chronicleEnabled = true;
						await this.plugin.saveSettings();
						chronicle.configure({ enabled: true });
						new Notice("已开启编年史记录，之后的生命周期事实会开始入账");
						void this.doRender();
					})();
				});
				empty.appendChild(btn);
				return;
			}

			empty.appendText("时光回廊从现在开始记录。");
			empty.createEl("br");
			empty.appendText(
				"新建、编辑、删除笔记，改变阅读状态，或执行批量整理与重组，都会写进只追加的编年史账本。",
			);
			empty.createEl("br");
			empty.appendText("（快照历史会被自动裁剪，90 天后就回溯不到了，只有这份账本会一直留着。）");
			empty.createEl("br");
			empty.appendText("编辑任意笔记后即可看到第一批事实（同一文件 5 分钟内的连续编辑只记一次）。");
			const pathHint = empty.createDiv({
				text: "账本目录：.repo-dashboard/chronicle/（按月分片，只追加不裁剪）",
			});
			pathHint.style.setProperty("margin-top", "8px");
			pathHint.style.setProperty("font-size", "11px", "important");
			pathHint.style.setProperty("color", "var(--text-faint)", "important");
			return;
		}

		const stats = await chronicle.getStats();
		const from = stats.firstAt ? new Date(stats.firstAt).toLocaleDateString() : "-";
		const bar = body.createDiv({ cls: "vc-corridor-bar vc-corridor-overview" });
		bar.createSpan({ cls: "vc-corridor-overview-label", text: "回廊总览" });
		bar.style.setProperty("display", "flex");
		bar.style.setProperty("flex-wrap", "wrap");
		bar.style.setProperty("gap", "6px 14px");
		bar.style.setProperty("margin-bottom", "12px");
		bar.style.setProperty("font-size", "12px", "important");
		bar.style.setProperty("color", "var(--text-muted)", "important");
		for (const t of [
			`账本共 ${stats.total} 条事实`,
			`覆盖 ${stats.monthKeys.length} 个月`,
			`始于 ${from}`,
		]) {
			bar.createSpan({ text: t });
		}

		// ── 史记三件套（2026-11-01）：时间轴 / 集中度 / 休眠带 ──
		// 排序在徽章墙之前：先读「这一年发生了什么」，再看「拿到了哪些成就」。
		// 三块都只读编年史账本（纯函数在 core/chronicle-story.ts，渲染在 views/corridor-story.ts）。
		const story = body.createDiv({ cls: "vc-corridor-story" });
		renderStoryPanels(
			story,
			{
				beats: detectBeats(recs),
				concentration: computeConcentration(recs),
				freshness: computeFreshness(recs),
			},
			(jump) => {
				// 日历只有「月 / 年 / 回廊」三档，没有日视图 —— 点节点统一落到该月热力图
				const key = jump.monthKey ?? jump.dayKey?.slice(0, 7);
				if (!key) return;
				const [y, m] = key.split("-").map(Number);
				if (!y || !m) return;
				this.year = y;
				this.month = m;
				this.mode = "month";
				this.corridorOrigin = jump.label ?? key;
				void this.doRender();
			},
		);

		// VC-28：徽章墙拆成「已点亮 / 待点亮」两组，状态用文字角标而非只靠透明度。
		renderCorridorBadgeWall(body, computeMilestones(recs), (at, label) => {
			const d = new Date(at);
			this.year = d.getFullYear();
			this.month = d.getMonth() + 1;
			this.mode = "month";
			this.corridorOrigin = label;
			void this.doRender();
		});

		const tip = body.createDiv({
			text: "回廊会跟着你的使用继续生长。点时间轴节点或已点亮的徽章，可在变动日历里看那个月。",
		});
		tip.style.setProperty("margin-top", "12px");
		tip.style.setProperty("font-size", "11px", "important");
		tip.style.setProperty("color", "var(--text-faint)", "important");
	}
}

function pad2(n: number): string {
	return n < 10 ? "0" + n : String(n);
}

function heatLevel(total: number): number {
	if (total >= 20) return 4;
	if (total >= 8) return 3;
	if (total >= 3) return 2;
	return 1;
}
