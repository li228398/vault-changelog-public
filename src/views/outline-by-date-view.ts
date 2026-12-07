// 时间跨文档大纲（侧栏视图）：日历仅作日期导航，选中某天后展示「那一天」的跨文件大纲树。
//
// 设计铁律（来自 2026-10-09 方案 + 用户补充约束）：
//   - 叶子粒度 = 大纲条目（一条 ChangelogEvent），不是「整个文件的 FileChange」；
//     因此某文件当天被改/新增，不会把它的全部条目塞进那天 —— 只放 date == 选中日 的条目。
//   - 增量、非全量：过滤 `date === D` 天然就是「当日新增的条目」，不回溯、不做 diff。
//   - 新建落点 = 方案 A（最小改动）：新条目 = 一条 ChangelogEvent（date=D、paths=[文件]、note=内容），
//     内容存在插件数据（events.json），**不写进文件正文**——零回环风险。
//   - 显示条目数量与字数（当日合计 / 每文件 / 每条目）。

import { App, ItemView, WorkspaceLeaf, Notice, Menu, Modal, setIcon, TFile, MarkdownView } from "obsidian";
import type VaultChangelog from "../main";
import { EVENT_META, type ChangelogEvent } from "../events";
import { promptText } from "../ui/prop-bulk-actions";
import {
	parseSections,
	mergeSectionRanges,
	countWordsInRanges,
	type CaptureSection,
} from "../core/outline-capture";
import { OutlineWriteHistory, type SnapshotHistoryLike } from "../core/outline-write-history";
import {
	planBackfill,
	groupByDate,
	type BackfillInput,
	type BackfillItem,
} from "../core/outline-backfill";
import { dateKey } from "../utils/date";
import { isMobile } from "../ui/responsive";
import { groupByDateDesc } from "../core/domain-summary";
import { fmtCount } from "../ui/components";
import { buildViewHeader } from "../ui/view-header";
import type { MoreMenuItem } from "../ui/more-menu";
import { swallow } from '../core/swallow'
import { iconBtn, ICON_EXPAND_ALL, ICON_COLLAPSE_ALL } from "../ui/icon-button";
import { ModalShell } from "../ui/modal-shell";

export const OUTLINE_BY_DATE_VIEW_TYPE = "vault-changelog-outline-by-date";

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

// 内联样式助手（驼峰 → kebab，setProperty 只认 kebab）
function vis(el: HTMLElement, props: Record<string, string>): void {
	for (const k in props) el.style.setProperty(k.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase()), props[k], "important");
}
function lay(el: HTMLElement, props: Record<string, string>): void {
	for (const k in props) el.style.setProperty(k.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase()), props[k]);
}
const pad2 = (n: number): string => (n < 10 ? "0" + n : String(n));

/**
 * 「⋯」菜单项（2026-10-23 按钮收敛；2026-10-30 BX-27 起统一走 `MoreMenuItem`）：
 * 一屏只直给高频操作，低频项全收进「⋯」—— 旧版把 5–7 个文字胶囊平铺在白底上，
 * 桌面靠空间大还能看，手机/窄侧栏直接挤成两行。
 */

/** 收录时刻 → HH:mm（时间轴分簇用）。 */
function hhmm(ms: number): string {
	const d = new Date(ms);
	return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 文件短名（时间轴里每条都要标来源，长路径只留末段）。 */
function shortName(p: string): string {
	const seg = p.split("/");
	return seg[seg.length - 1] || p;
}

// 打磨（2026-10-15）：文件 → 稳定色。同一天里靠这条左侧色条一眼区分「来自哪个文件」。
const FILE_COLORS = [
	"var(--vc-moss)",
	"var(--vc-sediment)",
	"var(--vc-clay)",
	"var(--vc-xdup)",
	"var(--interactive-accent)",
];
function fileColor(p: string): string {
	let h = 0;
		for (let i = 0; i < p.length; i++) h = (h * 31 + p.charCodeAt(i)) | 0;
	return FILE_COLORS[Math.abs(h) % FILE_COLORS.length];
}
// 柔雾热力：单色相只做透明度递进（与变动日历同口径，不强抢状态色）
// 2026-10-22 修（用户：「怎么是 1234 这种分级过小」）：原先写死「1 / 2 / 3 / 4+ 条」四档，
// 而实际一天动辄 20+ 条 → 几乎每天都落在最高档，热力图彻底没有区分度。
// 现在复用「变动日历」那套**可配置**阈值 settings.heatThresholds（默认 4 / 9 / 19 / 49），
// 同一组数字在两边含义一致，用户改一处两处都跟着变（SSOT，不新造第二套分级）。
const HEAT_TINT: string[] = [12, 24, 38, 52, 68].map(
	(p) => `color-mix(in srgb, var(--vc-moss) ${p}%, transparent)`,
);
const DEFAULT_HEAT_THRESHOLDS = [4, 9, 19, 49];

/** 当日条目数 → 色阶（0 = 不染色；1..5 由浅到深）。语义与变动日历一致：> t1 才进第 2 档。 */
export function heatTier(n: number, thresholds: number[]): number {
	if (!(n > 0)) return 0;
	let tier = 1;
	for (const t of thresholds) if (n > t) tier++;
	return Math.min(tier, HEAT_TINT.length);
}

/** 某档对应的条目数区间文案（图例 tooltip）：1–4 / 5–9 / 10–19 / 20–49 / 50+ */
export function heatRange(tier: number, thresholds: number[]): string {
	const lo = tier <= 1 ? 1 : (thresholds[tier - 2] ?? 0) + 1;
	const hi = thresholds[tier - 1];
	return hi === undefined ? `${lo}+` : `${lo}–${hi}`;
}

export class OutlineByDateView extends ItemView {
	private plugin: VaultChangelog;
	private selected: string; // YYYY-MM-DD
	private year: number;
	private month: number; // 1–12
	private calCollapsed = false;
	/** 被折叠的文件分组（vault 相对路径）。点组头切换，持久化在设置里。 */
	private collapsedFiles = new Set<string>();
	/** 展示形态（2026-10-22）：按文件分组 / 按收录时刻的时间轴。 */
	private groupMode: "file" | "timeline" = "file";
	/** S3：看全部文档（按选中日期）/ 只看当前文档（按日期分组）。 */
	private docScope: "all" | "current" = "all";
	/** 时间轴口径（2026-10-23）：收录时刻 / 真实写作日（只读，快照证据）。 */
	private timelineBasis: "recorded" | "written" = "recorded";
	/**
	 * 章节字数缓存（2026-10-22）：`path → {mtime, sections, lines}`。
	 * 字数不写盘（写盘会跟着正文变动而失真、还会涨体积），只在本视图内存里按 mtime 缓存；
	 * 一个文件一次 cachedRead + 一次线性扫描，当天通常只涉及几个文件。
	 */
	private wordsCache = new Map<string, { mtime: number; sections: CaptureSection[]; lines: string[] }>();
	/** 渲染序号：异步补字数时若已重绘，丢弃旧结果（防止把旧数字写回新 DOM）。 */
	private renderSeq = 0;
	private closed = false;

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		const now = new Date();
		this.plugin = plugin;
		this.selected = dateKey(now);
		this.year = now.getFullYear();
		this.month = now.getMonth() + 1;
		// 折叠态来自设置（视图重建后仍保持用户上次的选择）
		this.calCollapsed = plugin?.settings?.outlineCalCollapsed === true;
		this.collapsedFiles = new Set(plugin?.settings?.outlineCollapsedFiles ?? []);
		this.groupMode = plugin?.settings?.outlineGroupMode === "timeline" ? "timeline" : "file";
		this.timelineBasis =
			(plugin?.settings as { outlineTimelineBasis?: "recorded" | "written" } | undefined)
				?.outlineTimelineBasis === "written"
				? "written"
				: "recorded";
	}

	getViewType(): string {
		return OUTLINE_BY_DATE_VIEW_TYPE;
	}
	getDisplayText(): string {
		return "时间跨文档大纲";
	}
	getIcon(): string {
		return "calendar-days";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		this.containerEl.addClass("vc-outline-by-date-view");
		void this.render();
	}
	async onClose(): Promise<void> {
		this.closed = true;
	}

	/** 供外部跳到某天（如书卡联动）。 */
	public focusDate(date: string): void {
		this.selected = date;
		const d = new Date(date + "T00:00:00");
		if (!Number.isNaN(d.getTime())) {
			this.year = d.getFullYear();
			this.month = d.getMonth() + 1;
		}
		void this.render();
	}

	private async render(): Promise<void> {
		if (this.closed) return;
		const content = this.contentEl;

		// 打磨（2026-10-15）：**先取数、再清空**。原实现是 empty() 在前、两次 await 在后，
		// 切日期时会先白屏、再等读盘 —— 用户看到几秒全白，以为视图坏了。
		// 现在旧内容一直保留到新内容画出来的那一刻；配合 events 内存缓存，切换基本无感。
		let events: ChangelogEvent[] = [];
		try {
			events = await this.plugin.events.load();
		} catch (e) {
		  /* 事件读取失败则日历无标记、树为空 */
		  swallow('views/outline-by-date-view:silent', e)
		}
		const live = events.filter((e) => e.status !== "ignored");
		const currentPath = this.docScope === "current"
			? this.plugin.app.workspace.getActiveFile()?.path
			: undefined;
		const scoped = currentPath
			? live.filter((e) => (e.paths ?? []).includes(currentPath))
			: live;
		// S3 转置：「只看当前文档」不受 selected 约束，把同一份 events.json 从
		// 「选一天 → 看这天有哪些文档」翻成「选文档 → 看 1 号 10 篇 / 3 号 2 篇 / 5 号 5 篇」。
		const dayEvents = this.docScope === "current"
			? scoped
			: scoped.filter((e) => this.dateOf(e) === this.selected);
		// 日历底色 = 当天的**真实大纲条目数**（非仓库变动量）：有条目才变色，
		// 避免"那天有文件变动但没有大纲条目"也被染色的幽灵高亮（用户 2026-10-15 反馈）。
		// 热力也跟随日期口径：切到"导入日"时，日历反映的是哪天导入得多。
		const countByDate = new Map<string, number>();
		for (const e of scoped) {
			const d = this.dateOf(e);
			countByDate.set(d, (countByDate.get(d) ?? 0) + 1);
		}
		if (this.closed) return;

		// 261201：按文档 / 时间轴模式每次都重建滚动容器；先记滚动位置，画完再还回去，
		// 否则反复重绘会闪烁并弹回顶部。
		const prevScroll = content.scrollTop;
		const prevInner = content.querySelector<HTMLElement>(".vc-obd-scroll")?.scrollTop ?? 0;
		content.empty();
		this.renderSeq += 1; // 新一轮渲染：之前挂起的异步补字数立刻作废
		const root = content.createDiv({ cls: "vc-obd-root" });
		// 2026-12-03 修「列表离底部很远就截断」：只用 height:100% 时，高度取决于 .view-content
		// 的 content box（移动端还叠了底部安全区 padding），列表容器 flex:1 就提前收口。
		// 改成同时给 flex:1 + min-height:0 —— 让这一层去填满父级剩余高度，再由内层滚动区自己滚。
		lay(root, {
			display: "flex",
			flexDirection: "column",
			flex: "1 1 auto",
			minHeight: "0",
			height: "100%",
		});

		// 2026-12-05（V5c）：头部 / 范围 / 日历 / 形态切换收进一张顶卡。
		// 原来四块各自裸铺在主题底色上，看起来像「一行字 + 一排按钮」的工具条；
		// 合成一张白卡后才有卡片式视图的层级（用户对照参考图提的）。
		const topcard = root.createDiv({ cls: "vc-obd-topcard" });
		this.renderHeader(topcard, dayEvents);
		if (!this.calCollapsed) this.renderCalendar(topcard, countByDate);
		this.renderModeSwitch(topcard, dayEvents);
		if (this.docScope === "current") this.renderDocByDate(root, dayEvents, currentPath ?? "");
		else await this.renderTree(root, dayEvents);

		// 滚动位置复位要等新 DOM 建完；优先恢复内部滚动容器（按文档模式）
		if (prevInner > 0) {
			const inner = content.querySelector<HTMLElement>(".vc-obd-scroll");
			if (inner) inner.scrollTop = prevInner;
		}
		if (prevScroll > 0) content.scrollTop = prevScroll;
	}

	/** 一条条目在**当前口径**下的日期：创建日（默认）或导入日（没有导入日的条目回落创建日）。 */
	private dateOf(e: ChangelogEvent): string {
		// 条目日期 = 大纲实际写入的那天；缺失时回落文件创建时间（**不是**导入时间）
		return e.date || (e.importDate ?? "");
	}

	/** 热力阈值：与变动日历共用 settings.heatThresholds（4 个升序上界）；缺失/异常时用默认。 */
	private heatThresholds(): number[] {
		const raw = (this.plugin.settings as { heatThresholds?: number[] }).heatThresholds;
		const list = Array.isArray(raw) ? raw.filter((n) => Number.isFinite(n) && n > 0) : [];
		return list.length === 4 ? list : DEFAULT_HEAT_THRESHOLDS;
	}

	/**
	 * 头部：**一行**（2026-10-30 · BX-27 统一视图头部）。
	 *
	 * 旧版是两行 ——「今天/日历/收录/⋯」一行（≈38px）+「日期 · 共 N 条 · M 字 + 收起/新建/⋯」
	 * 一行（≈32px），侧栏 300–400px 宽时头部吃掉 1/5 屏。现在合并成一行：
	 * `[日期 · N 条 · M 字] [今天] [日历] [⋯]`，约 34px。
	 *
	 * VC-22（2026-11-13 用户拍板）：原「新建」主 CTA 收进「⋯」第一项，直给只剩
	 * 今天 / 日历 + ⋯。代价由分组头的「＋」兜住 —— 按篇新建仍是一步。
	 *
	 * 取舍（写进 BX-27 结论）：概率最低的两颗（收起全部 / 清理可疑 / 按写作日重排）都进「⋯」，
	 * 概要让位优先于操作 —— 窄栏里概要自动省略，操作永不被挤到第二行。
	 * 仍不放视图标题（侧栏 tab 已有），窄栏不会再被压成竖排。
	 */
	private renderHeader(root: HTMLElement, dayEvents: ChangelogEvent[]): void {
		const dateObj = new Date(this.selected + "T00:00:00");
		const wd = Number.isNaN(dateObj.getTime()) ? "" : WEEKDAYS[dateObj.getDay()];
		// 概要必须极短：360px 侧栏里要和 3 颗直给 + 主 CTA + ⋯ 同行。
		// 完整口径（年份 / 星期 / 「新增条目而非全部大纲」）全部写进 title，正文只留三个数：
		// 日期 → 条数 → 字数（放不下时从尾部省略，正好按这个优先级丢）。
		// 篇数 = 当天事件里不同文件数（同一篇多个标题只算一篇），回答「新收录了多少文章」。
		const fileCount = new Set(
			dayEvents.map((e) => e.paths?.[0]).filter((p): p is string => !!p),
		).size;
		const headPrefix = this.docScope === "current"
			? `本文档 · 共 ${dayEvents.length} 条 · `
			: `${this.selected.slice(5)} · ${fileCount} 篇 · 共 ${dayEvents.length} 条 · `;

			// 空日不要显示「0 篇 · 共 0 条 · … 字」——三个零比一句话还长，还留着没算完的省略号。
			const summaryText = !dayEvents.length
				? this.docScope === "current"
					? "本文档 · 暂无条目"
					: `${this.selected.slice(5)} · 暂无条目`
				: this.docScope === "current"
					? headPrefix.replace(/ · $/, "")
					: `${headPrefix}… 字`;

		buildViewHeader(root, {
			// 迁移期叠加旧类名：测试与既有 CSS 都还认 .vc-obd-head / .vc-obd-sum / .vc-obd-btn
			cls: "vc-obd-head",
			summaryCls: "vc-obd-sum",
			buttonCls: "vc-obd-btn",
			labelCls: "vc-obd-btn-label",
			moreCls: "vc-obd-more",
			summary: {
				// 字数先占位，等下面的 section 扫描补上（要读当天涉及的文件正文，不能阻塞首屏）
				text: summaryText,
				// 口径写进 title：正文必须单行，否则窄栏会把头部又撑成两行
				title: this.docScope === "current"
					? `当前文档的全部大纲条目，按写入日分组；共 ${dayEvents.length} 条。`
					: `${this.selected}${wd ? "（周" + wd + "）" : ""} · 共 ${dayEvents.length} 条大纲。` +
						"只显示这一天**新增**的大纲条目（不是这些文件的全部大纲）；" +
						"字数是这些章节的篇幅合计（每节含其子节、已去重；不是笔记全文，也不是标题那几个字）",
				dataset: { wcTotal: "1", wcHead: headPrefix },
			},
			buttons: [
				{
					icon: "calendar-check",
					label: "今天",
					title: "跳到今天",
					dataset: { vcHead: "today" },
					onClick: () => {
						const d = new Date();
						this.selected = dateKey(d);
						this.year = d.getFullYear();
						this.month = d.getMonth() + 1;
						void this.render();
					},
				},
				// 日历折叠：用 `is-on` 表达「当前展开中」，动作写进 title。
				// 旧版按状态改文案（显示日历 / 隐藏日历），一开一合宽度就跳，窄栏里很难受。
				{
					icon: "calendar-days",
					label: "日历",
					title: this.calCollapsed ? "展开日历" : "收起日历（腾出竖向空间，只看当天大纲）",
					on: !this.calCollapsed,
					onClick: () => {
						this.calCollapsed = !this.calCollapsed;
						// 折叠状态写进设置：侧栏视图会被反复重建，不持久化就每次都弹回展开
						this.plugin.settings.outlineCalCollapsed = this.calCollapsed;
						void this.plugin.saveSettings();
						void this.render();
					},
				},

			],
			more: this.headerMoreItems(dayEvents),
			moreTitle: "更多：新建条目、收录、视图形态、补录条目、清理与重排",
			});

			// VC-23（2026-11-12）：把「只看当前文档」从 ⋯ 放出来，落到头部第二行的分段控件。
			// 不塞进 .vc-obd-head —— BX-27 的「一行内 3 颗直给 + 主 CTA + ⋯」被仿真测试精确
			// 锁死，往里加按钮会挤掉概要；用户允许头部最多两行，故独立成行、宽窄屏同构。
			const scopeRow = root.createDiv({ cls: "vc-obd-scope-row" });
			const seg = scopeRow.createDiv({ cls: "vc-obd-scope-seg" });
			const addScope = (label: string, scope: "all" | "current", title: string): void => {
			const b = seg.createEl("button", { cls: "vc-obd-scope-btn", text: label });
			b.type = "button";
			b.title = title;
			b.setAttribute("aria-pressed", String(this.docScope === scope));
			b.toggleClass("is-active", this.docScope === scope);
			b.addEventListener("click", () => this.setDocScope(scope));
			};
			addScope("全库", "all", "按选中日期显示全部文档里新增的大纲条目");
			addScope("本文档", "current", "只看当前文档的大纲条目，按日期分组");

			// 2026-12-02 任务③：「全部展开 / 收起当天分组」原来藏在 ⋯ 里（要开两层菜单），
			// 移出来做成两颗纯图标放在本行右端 —— 不占头部第一行的宽度（BX-27 只锁第一行）。
			// 只在真有多篇文件分组的日子才出现：单篇日子的"分组"只有 1 个，点了等于让整棵树消失。
			const foldKeys = [...new Set(dayEvents.map((e) => e.paths[0] ?? "(未指定文件)"))];
			if (foldKeys.length > 1) {
				const acts = scopeRow.createDiv({ cls: "vc-obd-scope-act" });
				iconBtn(acts, ICON_EXPAND_ALL, "全部展开 · 当天文件分组", "vc-obd-expand-all", () => {
					this.collapsedFiles.clear();
					this.persistCollapsed();
					void this.render();
				});
				iconBtn(acts, ICON_COLLAPSE_ALL, "全部收起 · 当天文件分组", "vc-obd-collapse-all", () => {
					for (const f of foldKeys) this.collapsedFiles.add(f);
					this.persistCollapsed();
					void this.render();
				});
			}
			}

	/**
	 * 头部的「⋯」低频项（2026-10-30 合并了两处「⋯」）。
	 *
	 * 旧版头部与概要行各有一颗「⋯」：前者放形态/口径/补录，后者放清理可疑/按写作日重排。
	 * 同一个心智模型（低频操作）分两处，用户得先猜"我要的那项在哪颗 ⋯ 里"。合并后一组一分隔。
	 */
	private headerMoreItems(dayEvents: ChangelogEvent[]): MoreMenuItem[] {
		const out: MoreMenuItem[] = [];

		// VC-22（2026-11-13 用户拍板）：新建从头部主 CTA 收进「⋯」第一项。
		// 头部少一颗按钮，360px 侧栏里「共 N 条」多出约 50px；每篇文件分组头仍保留
		// 「＋」一步新建，日常按篇新建不必开菜单，全局新建才走这里。
		out.push({
			label: "新建条目…",
			icon: "plus",
			group: "build",
			onClick: () => void this.addItemFlow(),
		});

		// 手动兜底收录（2026-10-30 从直给降级到「⋯」）：关着 Obsidian 时导入的文件没有 create
		// 事件，只能靠手动收；但它不属于「每天都点」的高频动作（空态里另有一颗「＋ 收这天创建的」），
		// 为了给概要留出显示「共 N 条」的宽度，收进这里。
		out.push({
			label: "收录这天的标题…",
			icon: "import",
			group: "capture",
			onClick: () => void this.plugin.outlineCapture?.captureImportedOn(this.selected),
		});

		// 全局折叠：2026-12-02 任务③ 已从 ⋯ 移到头部第二行（纯图标两颗），
		// 这里不再重复放一份 —— 同一动作两个入口，用户只会更迷惑。

		out.push(
			{
				label: "按文件分组",
				icon: "list-tree",
				group: "shape",
				checked: this.groupMode === "file",
				onClick: () => this.setGroupMode("file"),
			},
			{
				label: "时间轴（按收录时刻排列）",
				icon: "clock",
				group: "shape",
				checked: this.groupMode === "timeline",
				onClick: () => this.setGroupMode("timeline"),
			},
		);

		// S3：视图形态再加一档「只看当前文档」，默认仍是全部文档（不改老行为）。
		out.push(
			{
				label: "看全部文档（按选中日期）",
				icon: "library",
				group: "shape",
				checked: this.docScope === "all",
				onClick: () => this.setDocScope("all"),
			},
			{
				label: "只看当前文档 · 按日期分组",
				icon: "file-clock",
				group: "shape",
				checked: this.docScope === "current",
				onClick: () => this.setDocScope("current"),
			},
		);

		// 口径只在时间轴下有意义：按文件分组时藏起来，别在菜单里放无效项
		if (this.groupMode === "timeline") {
			out.push(
				{
					label: "时间轴口径：按收录时刻",
					icon: "clock",
					group: "basis",
					checked: this.timelineBasis === "recorded",
					onClick: () => this.setTimelineBasis("recorded"),
				},
				{
					label: "时间轴口径：按写作日",
					icon: "history",
					group: "basis",
					checked: this.timelineBasis === "written",
					onClick: () => this.setTimelineBasis("written"),
				},
			);
		}

		// 补录条目（2026-10-23）：按快照链找「真实写作日」，把窗口内没有条目的标题补上。
		// 只读扫描 → 预览逐条确认 → 才写；规范见 文档储存/2026-10-23/大纲补录与写作时间轴-实施规范.md
		out.push({
			label: "补录条目…",
			icon: "list-plus",
			group: "backfill",
			onClick: () => void this.openBackfill(),
		});

		// 清理失效（2026-10-31 用户拍板）：正文里已找不到标题的条目（改名/删除后的残影）。
		// 当天有条目才给入口；点了才去读正文判定，没失效的直接说「没有」。
		if (dayEvents.length > 0) {
			out.push({
				label: "清理失效条目…",
				icon: "eraser",
				group: "clean",
				onClick: () => void this.openStaleCleanup(dayEvents),
			});
		}

		// 清理可疑（2026-10-22）：只在这一天真的存在「文件创建日 ≠ 该天」的收录条目时才出现 ——
		// 那正是「旧文档被整篇标题收录到某天」的特征。
		const suspects = this.misdatedEntries(dayEvents);
		if (suspects.length > 0) {
			out.push({
				label: `清理可疑 ${suspects.length}`,
				icon: "eraser",
				group: "clean",
				onClick: () => void this.openCleanup(suspects),
			});
		}
		if (this.writeHistoryOf().available) {
			// 条目日期长期是"收录那天"，快照里才有真实的写作日；只在有本地快照后端时给入口，
			// 点了才去查（查不到会 Notice 说明，不白占版面）。
			out.push({
				label: "按写作日重排",
				icon: "history",
				group: "clean",
				onClick: () => void this.openRedate(dayEvents),
			});
		}

		return out;
	}

	/** S3：切到「只看当前文档」——只改内存态、不写设置，视图重建后回默认全部文档。 */
	private setDocScope(scope: "all" | "current"): void {
		if (this.docScope === scope) return;
		this.docScope = scope;
		void this.render();
	}

	/** S3：当前文档的条目按写入日分组（日期降序），点条目跳到正文对应标题行。 */
	private renderDocByDate(root: HTMLElement, events: ChangelogEvent[], path: string): void {
		const sec = root.createDiv();
		lay(sec, { flex: "1", display: "flex", flexDirection: "column", minHeight: "0", padding: "4px 10px 10px" });
		const scroll = sec.createDiv({ cls: "vc-obd-scroll" });
		lay(scroll, { flex: "1", overflowY: "auto", minHeight: "0", marginTop: "4px" });
		if (!path) {
			scroll.createDiv({ cls: "vc-obd-empty", text: "请先打开一篇 Markdown 笔记，再切到「只看当前文档」。" });
			return;
		}
		if (!events.length) {
			scroll.createDiv({ cls: "vc-obd-empty", text: "这篇文档还没有收录到任何大纲条目。" });
			return;
		}
		for (const g of groupByDateDesc(events, (e) => this.dateOf(e))) {
			const head = scroll.createDiv({ cls: "vc-obd-group-head vc-obd-date-head" });
			lay(head, { display: "flex", alignItems: "center", gap: "6px", padding: "4px 2px" });
			head.createSpan({ text: `${g.date}`, cls: "vc-obd-date-label" });
			head.createSpan({ text: `${g.items.length} 条`, cls: "vc-obd-group-meta" });
			for (const e of g.items) {
				const row = scroll.createDiv({ cls: "vc-obd-entry vc-obd-doc-entry" });
				const label = (e.note ?? "").trim() || "（无标题）";
				// 2026-12-07：字符「›」换成线性图标 —— 与折叠箭头同源，且不再随长标题一起被省略
				const ico = row.createSpan({ cls: "vc-obd-doc-entry-ico" });
				setIcon(ico, "chevron-right");
				row.createSpan({ text: label, cls: "vc-obd-doc-entry-label" });
				row.title = `跳到 ${path} 里的「${label}」`;
				row.addEventListener("click", () => void this.jumpToHeading(path, label));
			}
		}
	}

	/** 事件里没有行号：按标题在正文里现找（同名取第一处），跳过去不写正文。 */
	private async jumpToHeading(path: string, title: string): Promise<void> {
		const f = this.plugin.app.vault.getAbstractFileByPath(path);
		if (!(f instanceof TFile)) return;
		const leaf = this.plugin.app.workspace.getLeaf(true);
		await leaf.openFile(f);
		let text = "";
		try { text = await this.plugin.app.vault.cachedRead(f); } catch { return; }
		const lines = text.split(/\r?\n/);
		const idx = lines.findIndex((l) =>
			/^#{1,6}[ \t]+/.test(l) && l.replace(/^#{1,6}[ \t]+/, "").trim() === title);
		const view = leaf.view as MarkdownView;
		if (idx >= 0 && view?.editor) view.editor.setCursor({ line: idx, ch: 0 });
	}

	/** 视图形态切换（2026-10-23 收进「⋯」）。 */
	/**
	 * 「按文件 / 按时间」一级切换（2026-12-03 视图重构）。
	 *
	 * 用户要的两个看法：按来源文件 = 看「今天哪些文件有增量大纲」，
	 * 按时间轴 = 看「今天哪些时刻进来了大纲」。同一批数据、两个切面，
	 * 所以切换必须摆在正文里（原来只能从 ⋯ 菜单换，等于没有）。
	 */
	private renderModeSwitch(root: HTMLElement, dayEvents: ChangelogEvent[]): void {
		if (this.docScope === "current") return; // 本文档模式自带按日期分组，不掺和
		const bar = root.createDiv({ cls: "vc-obd-mode" });
		const seg = bar.createDiv({ cls: "vc-obd-seg" });
		const modes = [
			{ k: "file" as const, icon: "files", label: "按文件" },
			{ k: "timeline" as const, icon: "clock", label: "按时间" },
		];
		for (const m of modes) {
			const btn = seg.createEl("button", { cls: "vc-obd-seg-btn" });
			const on = this.groupMode === m.k;
			btn.toggleClass("is-active", on);
			btn.setAttribute("aria-pressed", on ? "true" : "false");
			const ico = btn.createSpan({ cls: "vc-obd-seg-ico" });
			setIcon(ico, m.icon);
			btn.createSpan({ text: m.label });
			btn.addEventListener("click", () => this.setGroupMode(m.k));
		}
		const files = new Set(dayEvents.map((e) => e.paths?.[0] ?? ""));
		bar.createSpan({
			cls: "vc-obd-mode-count",
			text: `当日 ${dayEvents.length} 条 · ${files.size} 篇`,
		});
	}

	private setGroupMode(mode: "file" | "timeline"): void {
		if (this.groupMode === mode) return;
		this.groupMode = mode;
		this.plugin.settings.outlineGroupMode = mode;
		void this.plugin.saveSettings();
		void this.render();
	}

	/** 时间轴口径切换（2026-10-23 收进「⋯」）：只读，不改条目日期。 */
	private setTimelineBasis(basis: "recorded" | "written"): void {
		if (this.timelineBasis === basis) return;
		this.timelineBasis = basis;
		this.plugin.settings.outlineTimelineBasis = basis;
		void this.plugin.saveSettings();
		void this.render();
	}

	private renderCalendar(root: HTMLElement, countByDate: Map<string, number>): void {
		const th = this.heatThresholds();
		const wrap = root.createDiv({ cls: "vc-obd-cal-card" });
		lay(wrap, { padding: "6px 10px 2px" });

		// 月导航
		const nav = wrap.createDiv({ cls: "vc-obd-cal-nav" });
		lay(nav, { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "4px" });
		const prev = iconBtn(nav, "chevron-left", "上个月", "vc-obd-cal-nav-btn", () => this.shiftMonth(-1));
		const label = nav.createSpan({ text: `${this.year} 年 ${this.month} 月` });
		vis(label, { fontSize: "12px", fontWeight: "600", color: "var(--text-normal)" });
		const next = iconBtn(nav, "chevron-right", "下个月", "vc-obd-cal-nav-btn", () => this.shiftMonth(1));

		// 星期表头
		const head = wrap.createDiv({ cls: "vc-obd-cal-head" });
		lay(head, { display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: "2px" });
		for (const w of WEEKDAYS) {
			const c = head.createDiv({ text: w });
			vis(c, {
				textAlign: "center", fontSize: "10px", color: "var(--text-faint)",
				padding: "2px 0",
			});
		}

		// 日期格
		const grid = wrap.createDiv({ cls: "vc-obd-cal-grid" });
		lay(grid, { display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: "2px" });
		const first = new Date(this.year, this.month - 1, 1);
		const lead = first.getDay(); // 周日为 0
		const days = new Date(this.year, this.month, 0).getDate();
		for (let i = 0; i < lead; i++) grid.createDiv();
		const todayKeyStr = dateKey(new Date());
		for (let d = 1; d <= days; d++) {
			const key = `${this.year}-${pad2(this.month)}-${pad2(d)}`;
			const cell = grid.createDiv({ cls: "vc-obd-cal-cell" });
			lay(cell, {
				position: "relative", textAlign: "center", fontSize: "12px", cursor: "pointer",
				padding: "6px 0", borderRadius: "8px", color: "var(--text-normal)",
			});
			// 2026-12-03 视觉重做：不再把整格染成色块（用户："日历看起来有些丑"）。
			// 改成「日期数字 + 下面的小圆点」：圆点深浅表示当天条目量，日期本身保持干净；
			// 选中日 = 实心圆角底（白字），今天 = 描边环。两种状态一眼能分开，也不会和热力混淆。
			const n = countByDate.get(key) ?? 0;
			const tier = heatTier(n, th);
			// 2026-12-03 用户回退：小圆点在手机上太细看不出来（"不知道对应日期是否有"）。
			// 改成热力格底 —— 但不用原来那种绿块，用 moss 的低透明度叠加，深浅仍然好分辨。
			if (tier > 0) cell.setAttribute("data-heat", String(tier));
			cell.createSpan({ cls: "vc-obd-cal-num", text: String(d) });
			cell.toggleClass("is-today", key === todayKeyStr);
			cell.toggleClass("is-selected", key === this.selected);
			cell.setAttribute("aria-selected", key === this.selected ? "true" : "false");
			cell.setAttribute("role", "gridcell");
			cell.title =
				n > 0
					? `${key} · ${n} 条大纲条目（色阶 ${tier}/${HEAT_TINT.length}：${heatRange(tier, th)} 条档）`
					: `${key} · 无大纲条目`;
			cell.addEventListener("click", () => {
				this.selected = key;
				void this.render();
			});
		}
		// 图例：底色只反映"当天有多少真实大纲条目"，与仓库变动量无关（避免幽灵高亮）。
		// 4 档色块把「越多越深」的映射直接摆出来（用户 2026-10-15：要的是真热力图，不是装饰性渐变）。
		// 2026-10-22：图例不再写「1 2 3 4」这种计数（一天动辄 20+ 条，看着像"只到 4 就封顶"）。
		// 改成「少 → 多」五级色带，具体区间放进 tooltip —— 窄侧栏里一行放得下，也不误导量级。
		// 图例跟格子同构：五个色块由浅到深（用户要能一眼对上"这天到底有没有"）。
		const legends = wrap.createDiv({ cls: "vc-obd-legend" });
		legends.createSpan({ text: "少", cls: "vc-obd-legend-end" });
		for (let i = 0; i < HEAT_TINT.length; i++) {
			const sw = legends.createSpan({ cls: "vc-obd-legend-swatch" });
			sw.setAttribute("data-heat", String(i + 1));
			sw.title = `${heatRange(i + 1, th)} 条`;
		}
		legends.createSpan({ text: "多", cls: "vc-obd-legend-end" });
		legends.createSpan({ text: "无色块 = 无条目", cls: "vc-obd-legend-hint" });
	}


	private shiftMonth(delta: number): void {
		let m = this.month + delta;
		let y = this.year;
		if (m < 1) {
			m = 12;
			y--;
		} else if (m > 12) {
			m = 1;
			y++;
		}
		this.month = m;
		this.year = y;
		void this.render();
	}

	private async renderTree(root: HTMLElement, dayEvents: ChangelogEvent[]): Promise<void> {
		const sec = root.createDiv();
		lay(sec, { flex: "1", display: "flex", flexDirection: "column", minHeight: "0", padding: "4px 10px 10px" });

		// 概要 / 常用操作 / 「⋯」已统一收进 renderHeader 的单行头部（BX-27）：
		// 这一层只剩滚动列表，头部不再占两行。
		const scroll = sec.createDiv({ cls: "vc-obd-scroll" });
		lay(scroll, { flex: "1", overflowY: "auto", minHeight: "0", marginTop: "4px" });

		if (!dayEvents.length) {
			// 2026-12-05（V5b）：空态从「三行裸文字 + 一颗默认按钮」改成一张虚线占位卡。
			// 原来 hint 里写了 Markdown 的 `**…**`，setText 不解析，屏幕上直接显示星号。
			const empty = scroll.createDiv({ cls: "vc-obd-empty" });
			const card = empty.createDiv({ cls: "vc-obd-empty-card" });
			const ico = card.createSpan({ cls: "vc-obd-empty-ico" });
			setIcon(ico, "inbox");
			card.createDiv({ cls: "vc-obd-empty-title", text: "这一天还没有大纲条目。" });
			card.createDiv({
				cls: "vc-obd-empty-hint",
				text: "创建于这一天的文档，可以一键收录其中的标题；老文件请切到它自己的创建日。",
			});
			const cap = card.createEl("button", { cls: "vc-obd-empty-btn" });
			const capIco = cap.createSpan({ cls: "vc-obd-empty-btn-ico" });
			setIcon(capIco, "plus");
			cap.createSpan({ text: "收这天创建的" });
			cap.setAttribute("aria-label", "收录这一天创建的文档里的标题");
			cap.title = "按文件的创建时间找这一天的文档（带最初创建时间的导入文件算它自己的那天）";
			cap.addEventListener("click", () => void this.plugin.outlineCapture?.captureImportedOn(this.selected));
			return;
		}

		// 时间轴形态：直接交给专用渲染，不走文件分组
		if (this.groupMode === "timeline") {
			await this.renderTimeline(scroll, dayEvents);
			await this.fillSectionWords(dayEvents);
			return;
		}

		// 按文件分组（顶层 = 文件）；组内保持创建顺序
		const byFile = new Map<string, ChangelogEvent[]>();
		for (const e of dayEvents) {
			const p = e.paths[0] ?? "(未指定文件)";
			if (!byFile.has(p)) byFile.set(p, []);
			byFile.get(p)!.push(e);
		}
		for (const [file, items] of byFile) {
			const collapsed = this.collapsedFiles.has(file);
			const gHead = scroll.createDiv({ cls: "vc-obd-group-head" });
			lay(gHead, {
				// 2026-10-29 BX-22：`wrap` → `nowrap`（原来名字 100% basis 独占一行、
				// meta 再撑满一行、＋ 被挤到第三行，组头实测 86.8px，比 3 条大纲还高）
				display: "flex", alignItems: "center", gap: "6px", flexWrap: "nowrap",
				padding: "3px 2px", borderTop: "1px solid var(--background-modifier-border)",
			});
			// 折叠（2026-10-15，用户要求）：组头整行可点 → 收起/展开该文件的条目。
			// 箭头 + 左侧色点先给「这是一组、可折叠」的视觉线索，长文件名的日子能一眼收起来。
			const caret = gHead.createSpan({ cls: "vc-obd-caret" });
			setIcon(caret, collapsed ? "chevron-right" : "chevron-down");
			const dot = gHead.createSpan({ cls: "vc-obd-group-dot" });
			vis(dot, { background: fileColor(file) });
			// 单行结构（2026-10-29 BX-22 修订，推翻 2026-10-23 的两行方案）：
			// 箭头 + 色点 + 文档名（占满剩余宽度、**单行省略**）+ 「N 条 · 字数」+「＋」。
			// 两行方案在窄栏确实防挤压，但代价是组头 86.8px —— 一个 28 条的日子，
			// 光组头就吃掉 170px。改成单行 + ellipsis：窄栏只会截断文件名，不会竖排。
			// 完整路径在 title 里，需要看全时悬停即可。
			// 2026-12-03：去掉 "📄" emoji（线性图标铁律），改 setIcon；卡片化由 CSS 的 .is-card-* 接管。
			const fic = gHead.createSpan({ cls: "vc-obd-file-ico" });
			setIcon(fic, "file-text");
			gHead.addClass("is-card-head");
			const name = gHead.createSpan({ text: file, cls: "vc-obd-group-name" });
			name.title = file;
			vis(name, {
				// VC-19（2026-11-12）：vis() 带 !important，CSS 压不过内联字号，只能在 JS 里按端分流。
				fontSize: isMobile() ? "15px" : "13px",
				fontWeight: "600",
				color: "var(--text-normal)",
				flex: "1 1 auto",
				minWidth: "0",
				whiteSpace: "nowrap",
				overflow: "hidden",
				textOverflow: "ellipsis",
			});
			// 字数先占位（章节字数要读正文，异步补），补完再回填
			const meta = gHead.createSpan({
				text: `${items.length} 条 · … 字${collapsed ? " · 已折叠" : ""}`,
				cls: "vc-obd-group-meta",
			});
			meta.dataset.wcFile = file;
			vis(meta, { fontSize: isMobile() ? "12px" : "11px", color: "var(--text-muted)", flexShrink: "0" });
			// 口径：当天该文件这几条**大纲章节**的篇幅合计（按行区间去重，不是整篇笔记）
			meta.title = "当天该文件这几条大纲章节的篇幅合计（每节含子节、已去重；不是整篇笔记）";
			const plus = gHead.createEl("button", { cls: "vc-tool-btn vc-tool-btn-icon" });
			plus.title = `在 ${file} 下新建条目（日期=${this.selected}）`;
			plus.setAttribute("aria-label", `在 ${file} 下新建条目`);
			setIcon(plus, "plus");
			plus.addEventListener("click", (e) => {
				e.stopPropagation(); // 别让「＋新建」顺带把整组折叠了
				void this.addItemFlow(file);
			});

			const gBody = scroll.createDiv({ cls: "vc-obd-group-body is-card-body" });
			if (collapsed) gBody.addClass("is-collapsed");
			for (const ev of items) this.renderItem(gBody, ev);

			// 就地切换（不整篇重绘）：只动这一组的显隐 / 箭头 / 计数，滚动位置也不跳。
			gHead.addEventListener("click", () => {
				const nowCollapsed = !this.collapsedFiles.has(file);
				if (nowCollapsed) this.collapsedFiles.add(file);
				else this.collapsedFiles.delete(file);
				gBody.toggleClass("is-collapsed", nowCollapsed);
				setIcon(caret, nowCollapsed ? "chevron-right" : "chevron-down");
				meta.setText(this.groupMeta(items.length, Number(meta.dataset.words ?? "0"), nowCollapsed));
				this.persistCollapsed();
			});
		}

		// BH-44（2026-10-29）：条目少时下方一大片空白，观感像「没加载完」。
		// 给一行收尾说明，让空白有解释 —— 与文档划线 BX-18 同一策略（空白留着，但说明白）。
		if (dayEvents.length) {
			scroll.createDiv({ cls: "vc-obd-end", text: `共 ${dayEvents.length} 条大纲 · 已到末尾` });
		}

		await this.fillSectionWords(dayEvents);
	}

	/** 组头右侧元信息：条数 · 字数（折叠时补一句「已折叠」，避免用户以为条目丢了）。 */
	private groupMeta(count: number, words: number, collapsed: boolean): string {
		return `${count} 条 · ${fmtCount(words)} 字${collapsed ? " · 已折叠" : ""}`;
	}

	/** 折叠集合写进设置：侧栏视图会被重建，不持久化就会每次弹回展开。 */
	private persistCollapsed(): void {
		this.plugin.settings.outlineCollapsedFiles = [...this.collapsedFiles];
		void this.plugin.saveSettings();
	}

	/**
	 * 当日时间轴（2026-10-22）。
	 *
	 * ⚠️ 数据只能到「收录时刻」：`ChangelogEvent.createdAt` = 写入那一瞬的 `Date.now()`；
	 * 而 `date` 按设计只有年月日、不含时分（`core/outline-capture` 顶部红线）。所以这里明确是
	 * **收录时间轴**，不是写作时间轴 —— 批量收录（导入弹框 / 整篇补收）会让同一批 createdAt
	 * 完全相同，于是合成一个时刻簇；看到「21:59 · 21 条」就说明这批是一起进来的。
	 */
	private async renderTimeline(scroll: HTMLElement, dayEvents: ChangelogEvent[]): Promise<void> {
		const written = this.timelineBasis === "written";
		const hint = scroll.createDiv({ cls: "vc-obd-tl-hint" });
		const buckets = new Map<string, ChangelogEvent[]>();
		/** 桶标签的悬停说明。 */
		let label: (k: string) => string;

		if (written) {
			// 按**真实写作日**分组（2026-10-23）：取自快照证据，没有证据的进「未知」。
			// 只读不写——想把这些条目真的挪到写作日，用「补录条目…」。
			hint.setText("按真实写作日分组（快照证据；没有证据的进「未知」）。想按写作日归档请用「补录条目…」。");
			const hist = this.writeHistoryOf();
			const byPath = new Map<string, Set<string>>();
			for (const e of dayEvents) {
				const p = e.paths?.[0];
				const t = (e.note ?? "").trim();
				if (!p || !t) continue;
				let set = byPath.get(p);
				if (!set) {
					set = new Set<string>();
					byPath.set(p, set);
				}
				set.add(t);
			}
			const firsts = new Map<string, Map<string, string>>();
			if (hist.available) {
				for (const [p, titles] of byPath) firsts.set(p, await hist.firstWriteDates(p, [...titles]));
			}
			for (const e of dayEvents) {
				const p = e.paths?.[0] ?? "";
				const t = (e.note ?? "").trim();
				const d = p && t ? firsts.get(p)?.get(t) : undefined;
				const key = d ?? "未知";
				if (!buckets.has(key)) buckets.set(key, []);
				buckets.get(key)!.push(e);
			}
			label = (k) => (k === "未知" ? "没有快照证据能证明写作日" : `写于 ${k}`);
		} else {
			hint.setText("按收录时刻排列（不是写作时间）；同一分钟的批量收录会合成一组。");
			for (const e of dayEvents) {
				const key = typeof e.createdAt === "number" && e.createdAt > 0 ? hhmm(e.createdAt) : "未知";
				if (!buckets.has(key)) buckets.set(key, []);
				buckets.get(key)!.push(e);
			}
			label = (k) => (k === "未知" ? "这些条目没有记录收录时刻（老数据）" : `收录于 ${k}`);
		}

		const keys = [...buckets.keys()].filter((k) => k !== "未知").sort();
		if (buckets.has("未知")) keys.push("未知");

		for (const key of keys) {
			const items = buckets.get(key)!;
			const row = scroll.createDiv({ cls: "vc-obd-tl-row" });

			const time = row.createDiv({ cls: "vc-obd-tl-time", text: key });
			time.title = label(key);

			const rail = row.createDiv({ cls: "vc-obd-tl-rail" });
			rail.createSpan({ cls: "vc-obd-tl-dot" });

			const body = row.createDiv({ cls: "vc-obd-tl-body" });
			// 2026-11-29 信息层级重排：簇头只报「N 条 · M 个文档」，文件名交给下面的来源分组头
			// （原来簇头列一遍、每条底下再列一遍＝同一文档名出现两次，用户当场指出）。
			const files = [...new Set(items.map((e) => e.paths?.[0] ?? "(未指定文件)"))];
			// 261201：单文件来源不是「分组」，不该占分组的字号和权重
			if (files.length > 1) row.addClass("is-group");
			const collapsible = items.length > 3;
			const head = body.createDiv({ cls: "vc-obd-tl-head" });
			head.createSpan({ cls: "vc-obd-tl-count", text: `${items.length} 条 · ${files.length} 篇` });
			const list = body.createDiv({ cls: "vc-obd-tl-list" });
			if (collapsible) {
				// 一簇 21 条时默认收起：时间轴的作用是"看清什么时候进来了什么"，不是再摊一遍列表
				list.addClass("is-collapsed");
				head.addClass("is-toggle");
				head.title = "点开这一簇";
				head.addEventListener("click", () => {
					const nowOpen = list.classList.contains("is-collapsed");
					list.toggleClass("is-collapsed", !nowOpen);
					head.toggleClass("is-open", nowOpen);
					head.title = nowOpen ? "收起这一簇" : "点开这一簇";
				});
			}
			// 一簇内先按来源文档分组（文件夹层）：组头显示完整文件名（可换行），条目只放内容本身。
			const byPath = new Map<string, ChangelogEvent[]>();
			for (const ev of items) {
				const p = ev.paths?.[0] ?? "(未指定文件)";
				if (!byPath.has(p)) byPath.set(p, []);
				byPath.get(p)!.push(ev);
			}
			for (const [p, groupItems] of byPath) {
				const g = list.createDiv({ cls: "vc-obd-tl-src" });
				// 2026-11-29：文件夹层用底色块 + CSS ::before 的 📁 标识，和「文件=条目」一眼分开。
				// 图标走伪元素（不是 DOM span）——长名换行时不会掉成孤立一行；名字的 textContent 保持纯文件名。
				// 2026-12-01：只显示来源文件名（shortName 早有此函数，这里之前误用了完整路径 p，
				// 长路径换三行、信息挤成一团）；完整路径仍留在 title 悬浮可见。
				const name = g.createDiv({ cls: "vc-obd-tl-src-name", text: shortName(p) });
				name.title = p;
				g.createSpan({ cls: "vc-obd-tl-src-count", text: `${groupItems.length} 条` });
				for (const ev of groupItems) this.renderItem(g, ev);
			}
		}
	}

	/**
	 * 疑似「旧文档被整篇收录到这一天」的条目：文件创建日 ≠ 本视图选中的日期，且带 level
	 * （level 只有「大纲收录」会写，手动新建的条目没有 → 天然排除，不会误伤）。
	 * 只用于**生成预览清单**，删除必须用户在弹窗里逐条勾选确认。
	 */
	private misdatedEntries(events: ChangelogEvent[]): ChangelogEvent[] {
		return events.filter((e) => {
			if (typeof e.level !== "number") return false;
			const p = e.paths?.[0];
			if (!p) return false;
			const f = this.app.vault.getAbstractFileByPath(p);
			if (!(f instanceof TFile)) return false;
			return dateKey(new Date(f.stat.ctime)) !== this.selected;
		});
	}

	/** 读某文件的节（内存缓存，mtime 变了才重读正文）。 */
	private async sectionsOfPath(
		path: string,
	): Promise<{ sections: CaptureSection[]; lines: string[]; mtime: number } | null> {
		const f = this.app.vault.getAbstractFileByPath(path);
		if (!(f instanceof TFile)) return null;
		const hit = this.wordsCache.get(path);
		if (hit && hit.mtime === f.stat.mtime) return hit;
		let text = "";
		try {
			text = await this.app.vault.cachedRead(f);
		} catch {
			return null;
		}
		const maxLevel = this.plugin.settings.outlineCaptureMaxLevel ?? 3;
		const rec = { mtime: f.stat.mtime, sections: parseSections(text, maxLevel), lines: text.split(/\r?\n/) };
		this.wordsCache.set(path, rec);
		return rec;
	}

	/**
	 * 把「每一条目对应章节的篇幅」填进 DOM（2026-10-22 修字数口径）。
	 *
	 * 为什么异步：要读当天涉及的文件正文才知道每节多长，不能卡住首屏。
	 * 为什么按行区间去重：一节包含它的子节，若 H1 和它的 H2 这一天都收了条目，直接相加会把子节算两遍。
	 * 找不到标题时显示「—」而不是 0：文件被改名 / 删掉这一节时，0 字会让人以为那节是空的。
	 */
	private async fillSectionWords(dayEvents: ChangelogEvent[]): Promise<void> {
		const seq = this.renderSeq;
		const byFile = new Map<string, ChangelogEvent[]>();
		for (const e of dayEvents) {
			const p = e.paths?.[0];
			if (!p) continue;
			if (!byFile.has(p)) byFile.set(p, []);
			byFile.get(p)!.push(e);
		}

		const elByEid = new Map<string, HTMLElement>();
		for (const el of Array.from(this.contentEl.querySelectorAll<HTMLElement>(".vc-obd-item-wc"))) {
			const id = el.dataset.eid;
			if (id) elByEid.set(id, el);
		}

		let total = 0;
		let staleCount = 0;
		for (const [path, items] of byFile) {
			const rec = await this.sectionsOfPath(path);
			if (this.closed || seq !== this.renderSeq) return; // 已经重绘过，别把旧数字写回新 DOM
			const used = new Map<string, number>();
			const ranges: Array<{ line: number; end: number }> = [];
			for (const ev of items) {
				const title = (ev.note ?? "").trim();
				const nth = used.get(title) ?? 0;
				used.set(title, nth + 1);
				// 同一文件里两节同名时按出现顺序对号，不会两条都指向第一节
				const same = rec ? rec.sections.filter((s) => s.title === title) : [];
				const sec = same.length > 0 ? same[Math.min(nth, same.length - 1)] : null;
				const el = elByEid.get(ev.id);
				if (!el) continue;
				if (sec) {
					ranges.push({ line: sec.line, end: sec.end });
					el.setText(`${fmtCount(sec.words)} 字`);
				} else {
					staleCount++;
					this.markStaleWordCount(el, ev, path);
				}
			}
			const fileWords = rec && ranges.length > 0 ? countWordsInRanges(rec.lines, mergeSectionRanges(ranges)) : 0;
			total += fileWords;
			const meta = Array.from(this.contentEl.querySelectorAll<HTMLElement>("[data-wc-file]")).find(
				(n) => n.dataset.wcFile === path,
			);
			if (meta) {
				meta.dataset.words = String(fileWords);
				const collapsed = this.collapsedFiles.has(path);
				const staleGroup = !(rec && ranges.length > 0);
				meta.setText(
					!staleGroup
						? this.groupMeta(items.length, fileWords, collapsed)
						: `${items.length} 条 · 已失效 · 点条目处理${collapsed ? " · 已折叠" : ""}`,
				);
				if (staleGroup) {
					meta.title = "这些标题在正文里已找不到，可能是改名或删除。点条目上的「已失效 · ?」可查看原因、重新扫描或从大纲移除。";
				}
			}
		}

		const totalEl = this.contentEl.querySelector<HTMLElement>("[data-wc-total]");
		if (totalEl) {
			const head = totalEl.dataset.wcHead ?? "";
			// 2026-11-19 用户反馈：残影只标右侧小字容易误判「那天真的写过」。概要与整行一起标，
			// 一进视图就知道这天有几条已失效；0 条时不多占一个字。
			totalEl.setText(`${head}${fmtCount(total)} 字${staleCount ? ` · ${staleCount} 条已失效` : ""}`);
			totalEl.toggleClass("is-has-stale", staleCount > 0);
			if (staleCount > 0) {
				totalEl.title =
					`其中 ${staleCount} 条大纲的标题在正文里已找不到（改名/删除后的残影），已用陶土色删除线标出；` +
					`点条目右侧「已失效 · ?」或「⋯ → 清理失效条目…」处理。`;
			}
		}
	}

	/** 真实写作日还原器（懒建：没有快照后端时 available=false，UI 就不出现入口）。 */
	private writeHistory: OutlineWriteHistory | null = null;

	private writeHistoryOf(): OutlineWriteHistory {
		if (!this.writeHistory) {
			const backend = (this.plugin.snapshot ?? null) as unknown as SnapshotHistoryLike | null;
			this.writeHistory = new OutlineWriteHistory(backend, this.plugin.settings.outlineCaptureMaxLevel ?? 3);
		}
		return this.writeHistory;
	}

	/**
	 * 「按写作日重排」：把记错日期的条目改回**快照里那一节真正出现的那天**（2026-10-23）。
	 *
	 * 为什么必须先看再改：判定依据是"标题在某个版本里第一次出现"。若那一节后来被删了、
	 * 或 blob 被保留策略回收，就**没有证据**，此时保持原日期（宁可不改，也不乱挪）。
	 */
	// ── 补录条目（2026-10-23）────────────────────────────────────

	/**
	 * 只读扫描：对「已经有过条目的文件」用快照链取每个标题的真实写作日，
	 * 再挑出窗口内（默认最近 7 天）**没有条目**的那些。
	 *
	 * 候选范围刻意限定为"有条目记录的文件"：补录要解决的是老文件漏收录，
	 * 而不是把全库每个文件都扫一遍（那是整理台的活，且太慢）。
	 */
	private async scanBackfill(): Promise<BackfillItem[]> {
		const hist = this.writeHistoryOf();
		if (!hist.available) {
			new Notice("没有本地快照历史，找不到真实写作日（设置里把「后端策略」改成快照即可）");
			return [];
		}
		const days = Math.max(1, Math.floor(this.plugin.settings.outlineBackfillDays ?? 7));
		const now = new Date();
		const to = dateKey(now);
		const from = dateKey(new Date(now.getTime() - (days - 1) * 86_400_000));
		let events: ChangelogEvent[] = [];
		try {
			events = await this.plugin.events.load();
		} catch {
			new Notice("读取大纲条目失败");
			return [];
		}
		const live = events.filter((e) => e.status !== "ignored");
		const has = new Set<string>();
		const byPath = new Map<string, Set<string>>();
		for (const e of live) {
			const p = e.paths?.[0];
			const title = (e.note ?? "").trim();
			if (!p) continue;
			has.add(`${this.dateOf(e)}|${p}|${title}`);
			let set = byPath.get(p);
			if (!set) {
				set = new Set<string>();
				byPath.set(p, set);
			}
			if (title) set.add(title);
		}
		const inputs: BackfillInput[] = [];
		for (const [path, titles] of byPath) {
			const dates = await hist.firstWriteDates(path, [...titles]);
			if (dates.size > 0) inputs.push({ path, dates });
		}
		return planBackfill(inputs, (d, p, t) => has.has(`${d}|${p}|${t}`), { from, to });
	}

	/** 入口：扫描 → 有缺口才开预览模态；没有就给明确反馈（规范验收标准 5）。 */
	async openBackfill(): Promise<void> {
		const plan = await this.scanBackfill();
		if (plan.length === 0) {
			new Notice("没有可补录的条目（窗口内该有的标题都已收录）");
			return;
		}
		const modal = new OutlineBackfillModal(this.app, plan);
		const picked = modal.waitForChoice();
		modal.open();
		const chosen = await picked;
		if (chosen.length === 0) return;
		await this.applyBackfill(chosen);
	}

	/** 执行：逐条按「收录这天」同款形状写条目，再刷新视图。 */
	private async applyBackfill(items: BackfillItem[]): Promise<void> {
		let done = 0;
		for (const it of items) {
			try {
				const ev: ChangelogEvent = {
					id: (crypto as Crypto & { randomUUID?: () => string }).randomUUID?.() ??
						`ev-${Date.now()}-${Math.random().toString(36).slice(2)}`,
					type: "custom",
					date: it.date,
					paths: [it.path],
					note: it.title,
					createdAt: Date.now(),
					source: "backfill",
				};
				await this.plugin.events.add(ev);
				done++;
			} catch (e) {
			  /* 单条失败不影响其余 */
			  swallow('views/outline-by-date-view:silent', e)
			}
		}
		new Notice(`已补录 ${done} / ${items.length} 条`);
		await this.render();
	}

	private async openRedate(dayEvents: ChangelogEvent[]): Promise<void> {
		const hist = this.writeHistoryOf();
		if (!hist.available) {
			new Notice("没有本地快照历史，还原不了写作日（设置里把「后端策略」改成快照即可）");
			return;
		}
		const byFile = new Map<string, ChangelogEvent[]>();
		for (const e of dayEvents) {
			const p = e.paths?.[0];
			if (!p) continue;
			if (!byFile.has(p)) byFile.set(p, []);
			byFile.get(p)!.push(e);
		}

		const plans: RedatePlan[] = [];
		for (const [path, items] of byFile) {
			const titles = items.map((e) => (e.note ?? "").trim());
			const first = await hist.firstWriteDates(path, titles);
			for (const ev of items) {
				const real = first.get((ev.note ?? "").trim());
				// 只改"有证据且和当前这天不同"的；没证据的保持原样（不猜测）
				if (real && real !== this.selected) plans.push({ ev, to: real });
			}
		}
		if (plans.length === 0) {
			new Notice("这些条目已经在它们的写作日上了（或没有快照证据可还原）");
			return;
		}
		const modal = new OutlineRedateModal(this.app, this.selected, plans);
		const choice = modal.waitForChoice();
		modal.open();
		const picked = await choice;
		if (picked.length > 0) await this.applyRedate(picked);
	}

	/** 执行重排：只改 `date`，其它字段（note / paths / createdAt）一律不动。 */
	private async applyRedate(plans: RedatePlan[]): Promise<void> {
		let done = 0;
		for (const p of plans) {
			try {
				await this.plugin.events.update(p.ev.id, { date: p.to });
				done++;
			} catch (e) {
			  /* 单条失败不阻断其余 */
			  swallow('views/outline-by-date-view:silent', e)
			}
		}
		new Notice(`已把 ${done} 条条目改到真实写作日`);
		await this.render();
	}

	/** 打开清理预览框；用户确认后逐条删除（只删 events.json 里的条目，绝不碰笔记正文）。 */
	private async openCleanup(
		suspects: ChangelogEvent[],
		copy?: { title: string; tip: string },
	): Promise<void> {
		const modal = new OutlineCleanupModal(this.app, this.selected, suspects, copy);
		const choice = modal.waitForChoice();
		modal.open();
		const ids = await choice;
		if (!ids.length) return;
		let done = 0;
		for (const id of ids) {
			try {
				await this.plugin.events.remove(id);
				done++;
			} catch (e) {
			  /* 单条失败不阻断其余（与「撤销上次收录」同策略） */
			  swallow('views/outline-by-date-view:silent', e)
			}
		}
		new Notice(`已删除 ${done} 条条目`);
		await this.render();
	}

	/**
	 * 「清理失效条目」：挑出当天的条目里，标题在正文中**已找不到**的那些（改名/删除后的残影），
	 * 进预览框逐条确认后删除（2026-10-31 用户拍板：只标记、手动清，不自动删）。
	 *
	 * 判定与 `fillSectionWords` 的「已失效」口径一致：读当前正文，标题精确匹配不到就算失效。
	 * 文件被删 / 被移走也归入失效（条目无从定位）。
	 */
	private async openStaleCleanup(dayEvents: ChangelogEvent[]): Promise<void> {
		const byFile = new Map<string, ChangelogEvent[]>();
		for (const e of dayEvents) {
			const p = e.paths?.[0];
			if (!p) {
				// 没关联文件的条目同样无从定位
				if (!byFile.has("")) byFile.set("", []);
				byFile.get("")!.push(e);
				continue;
			}
			if (!byFile.has(p)) byFile.set(p, []);
			byFile.get(p)!.push(e);
		}

		const stale: ChangelogEvent[] = [];
		for (const [path, items] of byFile) {
			const rec = path ? await this.sectionsOfPath(path) : null;
			const titles = new Set((rec?.sections ?? []).map((s) => s.title));
			for (const ev of items) {
				const title = (ev.note ?? "").trim();
				if (!rec || !title || !titles.has(title)) stale.push(ev);
			}
		}

		if (stale.length === 0) {
			new Notice("这一天没有失效条目：每条都能在正文里找到对应标题");
			return;
		}
		await this.openCleanup(stale, {
			title: `清理 ${this.selected} 的失效条目`,
			tip:
				"这些条目的标题在正文里已经找不到了（被改名或删除），字数没法计算。\n" +
				"想保留「那天写过什么」就不勾它；只删除大纲条目，不会改动任何笔记正文。",
		});
	}

	private renderItem(parent: HTMLElement, ev: ChangelogEvent, showFile = false): void {
		const wrap = parent.createDiv({ cls: "vc-obd-item" });
		// 视觉打磨（2026-10-22，用户：希望「更舒适」）：
		//  ① 去掉整行静态灰底 + 每条目一根 3px 色条 —— 一个文件 21 条时，21 个灰块连成一堵墙，
		//     21 根同色条更是纯噪音（组头已有色点标识来源）。改为只用 hover 出底（CSS）。
		//  ② 按标题层级缩进：H1 起手，每级右移 16px —— 「文档标题 → 小节 → 子项」的结构一眼能读出来。
		//     2026-10-29 BX-21：12px/级在 400px 侧栏里几乎看不出来（用户验收原话「H2/H3 无缩进层级」），
		//     加到 16px/级；实测 H1=6 / H2=22 / H3=38，缩进差在半行以内就能分辨。
		const lvRaw = typeof ev.level === "number" && ev.level >= 1 && ev.level <= 6 ? Math.round(ev.level) : 1;
		wrap.dataset.lv = String(lvRaw);
		lay(wrap, {
			// 2026-11-27 布局重排：标题单独一行（flex-basis:100%），徽标/文件短名/字数落第二行。
			// 原先它们全挤一行，标题被 min-width:0 压到 1 字宽 → 中文逐字竖排（用户截图「阅」）。
			display: "flex", alignItems: "flex-start", flexWrap: "wrap", gap: "4px 6px",
			// 上下 2px：行高已经从 40（按钮 30）压到 33，再压 4px 内距 →
			// 28 条真渲染 1222px → 约 880px，落在用户给的 900px 目标内。
			padding: "5px 6px", borderRadius: "6px",
			paddingLeft: `${6 + Math.min(lvRaw - 1, 3) * 16}px`,
			cursor: "pointer",
		});
		// 整行点击跳转（2026-11-27 用户要求：取消 ↗ 按钮、点整行即跳）。
		// 边界：失效标签 el.onclick / 右键菜单均 stopPropagation，不会误跳。
		wrap.addEventListener("click", () => void this.jumpToEntry(ev));

		// 等级徽标（2026-10-15，用户要求）：H1/H2/H3 一眼看出这条大纲的层级。
		// 只有「大纲收录」写进来的条目带 level；手动新建的没有 → 就不显示，不硬凑。
		if (typeof ev.level === "number" && ev.level >= 1 && ev.level <= 6) {
			const lv = wrap.createSpan({ cls: "vc-obd-lv", text: `H${ev.level}` });
			lv.title = `标题层级 H${ev.level}（收录时的原始层级，不随正文后续改动变化）`;
		}

		const note = wrap.createSpan({ cls: "vc-obd-item-title", text: ev.note ?? "（空条目）" });
		vis(note, {
			// 261201 追加：↗ 按钮已移除、徽标很窄，标题不必独占一行；
			// H1 徽标 + 标题同一行，只有极长标题才由 line-clamp 折到第二行。
			flex: "1 1 auto", minWidth: "0", fontSize: isMobile() ? "15px" : "13px", color: "var(--text-normal)",
			// 最多两行（CSS line-clamp:2 接管 overflow），不再内联 nowrap / ellipsis。
			whiteSpace: "normal",
			lineHeight: "1.5", cursor: "pointer",
		});
		note.title =
			(ev.note ?? "（空条目）") +
			"\n点击跳转到笔记中的位置（编辑内容请右键）" +
			(ev.type !== "custom" ? `（${EVENT_META[ev.type]?.label ?? ev.type}）` : "");

		// 跳转到该条目在笔记中的位置（用户 2026-10-15：跨时间大纲要能跳转，不能只读）
		// 2026-11-29：时间轴也有来源分组头了，条目不再重复标文件名（用户明确要求去掉）。
		// showFile 参数保留以兼容调用签名，但不再渲染 .vc-obd-item-file。

		// 2026-11-27：↗ 跳转按钮已移除——整行点击即跳转（见 wrap.addEventListener("click")）。

		// 字数先占位，等 fillSectionWords() 读完正文算出**这一节**的篇幅再回填。
		// 口径（2026-10-22 修正）：显示的是标题下面这段正文 + 子节的字数，不是标题本身的字数
		// —— 之前显示 "3 字" 就是因为只数了 `读书-08` 这几个字，用户当场发现不对。
		const wc = wrap.createSpan({ text: "…", cls: "vc-obd-item-wc" });
		wc.dataset.eid = ev.id;
		vis(wc, { fontSize: isMobile() ? "12px" : "11px", color: "var(--text-faint)", flexShrink: "0", lineHeight: "1.5" });
		wc.title = "这一节的篇幅（含子节与标题行），不是标题本身的字数，也不是今天新增的字数";

		// 打磨（2026-10-15）：行内不再放「× 删除」——用户不会随手删内容，× 反而碍眼且容易误点。
		// 编辑/删除收进右键菜单：既清掉视觉噪音，又保留「误建条目可清」的退路。
		wrap.addEventListener("contextmenu", (e: MouseEvent) => {
			e.preventDefault();
			e.stopPropagation();
			const menu = new Menu();
			menu.addItem((it) => it.setTitle("编辑内容").setIcon("pencil").onClick(() => void this.editItem(ev)));
			menu.addItem((it) => it.setTitle("删除该条目").setIcon("trash").onClick(() => void this.deleteItem(ev.id)));
			// Menu 在同一 tick 同步弹出会被立刻关掉（已知平台坑），延到下一 tick
			// 用全局 setTimeout（非 window.*）：本文件可能被单测 require，node 环境没有 window（规范 §26）
			setTimeout(() => menu.showAtMouseEvent(e), 0);
		});
	}

	/** 跳转到该条目对应的笔记，并尽量把光标/视口落到匹配的标题行。 */
	private async jumpToEntry(ev: ChangelogEvent): Promise<void> {
		const path = ev.paths[0];
		if (!path) {
			new Notice("该条目未关联文件");
			return;
		}
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			new Notice(`文件不存在或已删除：${path}`);
			return;
		}
		const leaf = this.app.workspace.getLeaf(false);
		await leaf.openFile(file);
		// 条目 note 多是大纲标题原文：据此定位标题行（精确 → 包含 → 放弃，绝不猜错位置硬跳）
		const heading = (ev.note ?? "").replace(/^#+\s*/, "").trim();
		if (!heading) return;
		const hs = this.app.metadataCache.getFileCache(file)?.headings ?? [];
		const hit =
			hs.find((h) => h.heading === heading) ??
			hs.find((h) => h.heading.includes(heading) || heading.includes(h.heading));
		if (!hit) return; // 找不到对应标题（改名/删除）就只打开文件，不硬跳
		const view = leaf.view instanceof MarkdownView ? leaf.view : null;
		const editor = view?.editor;
		if (!editor) return;
		const line = hit.position.start.line;
		editor.setCursor({ line, ch: 0 });
		editor.scrollIntoView({ from: { line, ch: 0 }, to: { line, ch: 0 } }, true);
	}

	// ── 新建 / 编辑 / 删除（方案 A：全走 ChangelogEvent，不碰文件正文）──

	private async addItemFlow(presetFile?: string): Promise<void> {
		let path: string | null = presetFile ?? null;
		if (!path) {
			const def = this.app.workspace.getActiveFile()?.path ?? "";
			path = await promptText(this.plugin, {
				title: "新建大纲条目",
				label: "所属文件（相对 vault 路径，如 日记/2026-10-09.md）",
				placeholder: "path/to/file.md",
				initial: def,
			});
			if (!path) return;
			path = path.trim();
			if (!path) return;
		}
		const note = await promptText(this.plugin, {
			title: "新建大纲条目",
			label: `条目内容（将带上隐藏日期标记 ${this.selected}）`,
			placeholder: "例如：散步 30 分钟",
		});
		if (note == null) return;
		if (!note.trim()) {
			new Notice("条目内容为空，未创建。");
			return;
		}
		const ev: ChangelogEvent = {
			id: (crypto as Crypto & { randomUUID?: () => string }).randomUUID?.() ?? `ev-${Date.now()}-${Math.random().toString(36).slice(2)}`,
			type: "custom",
			date: this.selected,
			paths: [path],
			note: note.trim(),
			createdAt: Date.now(),
			source: "manual",
		};
		await this.plugin.events.add(ev);
		new Notice(`已在 ${this.selected} 记入「${path}」的条目。`);
		await this.render();
	}

	private async editItem(ev: ChangelogEvent): Promise<void> {
		const note = await promptText(this.plugin, {
			title: "编辑大纲条目",
			label: "条目内容",
			initial: ev.note ?? "",
		});
		if (note == null) return;
		if (!note.trim()) {
			// 内容清空 = 删除该条目（用户显式动作，给一次原生确认兜底）
			if (window.confirm("内容已清空，将删除该条目。确认？")) await this.deleteItem(ev.id);
			return;
		}
		await this.plugin.events.update(ev.id, { note: note.trim() });
		await this.render();
	}

	/** VC-20：把「已失效」从纯文字变成可解释、可重扫、可移除的入口。 */
	private markStaleWordCount(el: HTMLElement, ev: ChangelogEvent, path: string): void {
		const why = "正文里找不到这个标题了（可能被改名或删除），没法算这一节的字数。";
		el.setText("已失效 · ?");
		el.addClass("is-stale");
		// 2026-11-19 用户反馈：只在最右侧小字标「已失效」，扫标题列表时仍会被误当成真实大纲。
		// 整行一起标（⚠ + 陶土底色 + 左条 + 标题删除线），一眼可辨「这条正文里已经没有了」。
		el.parentElement?.addClass("is-stale");
		el.setAttribute("role", "button");
		el.tabIndex = 0;
		el.title = `${why}\n点这里：查看原因 / 重新扫描 / 从大纲移除这一条。`;
		el.setAttribute("aria-label", `已失效：${why} 按回车可处理`);
		const open = (x: number, y: number): void => {
			const menu = new Menu();
			menu.addItem((it) =>
				it.setTitle("为什么已失效").setIcon("help-circle").onClick(() => new Notice(why)),
			);
			menu.addItem((it) =>
				it
					.setTitle("重新扫描这篇")
					.setIcon("refresh-cw")
					.onClick(() => {
						this.wordsCache.delete(path);
						void this.render();
					}),
			);
			menu.addItem((it) =>
				it
					.setTitle("从大纲移除这一条…")
					.setIcon("trash")
					.onClick(() =>
						void this.openCleanup([ev], {
							title: "清理这条失效条目",
							tip: "只删除大纲条目，不改动任何笔记正文。想保留「那天写过什么」就取消。",
						}),
					),
			);
			const mouseEv = new MouseEvent("contextmenu", { clientX: x, clientY: y, bubbles: true });
			setTimeout(() => menu.showAtMouseEvent(mouseEv), 0);
		};
		el.onclick = (e) => {
			e.preventDefault();
			e.stopPropagation();
			open(e.clientX, e.clientY);
		};
		el.onkeydown = (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				e.stopPropagation();
				const r = el.getBoundingClientRect();
				open(r.left, r.bottom);
			}
		};
	}

	private async deleteItem(id: string): Promise<void> {
		await this.plugin.events.remove(id);
		await this.render();
	}
}

/** 一条重排建议：把 `ev` 的日期改到 `to`（依据 = 快照里这一节在 `to` 这天第一次出现）。 */
interface RedatePlan {
	ev: ChangelogEvent;
	to: string;
}

/**
 * 「按写作日重排」预览框（2026-10-23）。
 *
 * 为什么先看再改：依据是"标题在某版本第一次出现"，属于**推断**。
 * 让用户逐条确认，既能顺手去掉误判，也避免"条目突然不见了"的恐慌（它只是换了一天）。
 * 只改 `date`，`note` / `paths` / `createdAt` 一律不动。
 */
class OutlineRedateModal extends ModalShell {
	private picked = new Set<string>();
	private settled = false;
	private finish: (plans: RedatePlan[]) => void = () => {};

	constructor(
		app: App,
		private readonly from: string,
		private readonly plans: RedatePlan[],
	) {
		super(app);
		for (const p of plans) this.picked.add(p.ev.id); // 默认全选：这批本来就是记错日的
	}

	/** 选中的建议（供调用方执行）。 */
	selection(): RedatePlan[] {
		return this.plans.filter((p) => this.picked.has(p.ev.id));
	}

	/** 等用户决定：确认 → 选中的建议；取消/关闭 → 空数组。 */
	waitForChoice(): Promise<RedatePlan[]> {
		return new Promise((resolve) => {
			this.finish = (picked) => {
				if (this.settled) return;
				this.settled = true;
				resolve(picked);
			};
		});
	}

	onOpen(): void {
		// P9（2026-12-05）：收进外壳。说明进正文，计数与出口进底栏（原来底栏是自建 div）。
		this.contentEl.addClass("vc-obd-clean");
		const body = this.buildShell(`把 ${this.from} 的条目改回真实写作日`, "calendar-clock", { size: "lg" });
		body.createEl("p", {
			cls: "vc-obd-clean-tip",
			text:
				"依据：快照版本链里，这一节**第一次出现**的那天（不是收录那天）。" +
				"只改日期，其它不动；没有快照证据的条目不会出现在这里。",
		});

		const list = body.createDiv({ cls: "vc-obd-clean-list" });
		for (const p of this.plans) {
			const row = list.createEl("label", { cls: "vc-obd-clean-row" });
			const cb = row.createEl("input", { type: "checkbox" });
			cb.checked = true;
			cb.addEventListener("change", () => {
				if (cb.checked) this.picked.add(p.ev.id);
				else this.picked.delete(p.ev.id);
				refresh();
			});
			const main = row.createSpan({ cls: "vc-obd-clean-main" });
			main.createSpan({ cls: "vc-obd-clean-title", text: p.ev.note ?? "（空条目）" });
			main.createSpan({ cls: "vc-obd-clean-lv", text: `${this.from} → ${p.to}` });
			row.createSpan({ cls: "vc-obd-clean-file", text: shortName(p.ev.paths?.[0] ?? "") });
		}

		const count = this.footEl.createDiv({ cls: "vc-obd-clean-count" });
		const spacer = this.footEl.createDiv({ cls: "vc-obd-clean-fill" });
		spacer.style.flex = "1";
		const cancel = this.footEl.createEl("button", { text: "取消" });
		cancel.addEventListener("click", () => this.close());
		const ok = this.footEl.createEl("button", { cls: "mod-warning" });
		ok.addEventListener("click", () => {
			this.finish(this.plans.filter((p) => this.picked.has(p.ev.id)));
			this.close();
		});

		const refresh = (): void => {
			count.setText(`已选 ${this.picked.size} / ${this.plans.length} 条`);
			ok.setText(`改到写作日（${this.picked.size} 条）`);
			ok.disabled = this.picked.size === 0;
		};
		refresh();
	}

	onClose(): void {
		this.contentEl.empty();
		this.finish([]);
	}
}

/**
 * 「清理可疑条目」预览框（2026-10-22）。
 *
 * 为什么一定要预览 + 逐条勾选：判定依据是「文件创建日 ≠ 该天」，这能抓住"旧文档被整篇收录"，
 * 但**也可能误伤**「今天确实在老笔记里新增了一节」。所以默认全选、允许取消，且不提供"一键静默删"。
 * 只删 `events.json` 里的条目，绝不触碰笔记正文。
 */
class OutlineCleanupModal extends ModalShell {
	private picked = new Set<string>();
	private settled = false;
	private finish: (ids: string[]) => void = () => {};

	constructor(
		app: App,
		private readonly date: string,
		private readonly items: ChangelogEvent[],
		/** 文案可换（2026-10-31）：同一个预览框既用于「日期可疑」，也用于「标题已失效」。 */
		private readonly copy?: { title: string; tip: string },
	) {
		super(app);
		for (const it of items) this.picked.add(it.id);
	}

	/** 等用户做出选择：确认 → 返回选中的 id；取消/关闭 → 空数组。 */
	waitForChoice(): Promise<string[]> {
		return new Promise((resolve) => {
			this.finish = (ids) => {
				if (this.settled) return;
				this.settled = true;
				resolve(ids);
			};
		});
	}

	onOpen(): void {
		// P9（2026-12-05）：收进外壳。删条目是破坏性动作 → 壳头走危险档（红收边），
		// 「删除选中的 N 条」仍在底栏最右，计数实时更。
		this.contentEl.addClass("vc-obd-clean");
		const body = this.buildShell(this.copy?.title ?? `清理 ${this.date} 的可疑条目`, "eraser", {
			size: "lg",
			danger: true,
		});
		body.createEl("p", {
			cls: "vc-obd-clean-tip",
			text:
				this.copy?.tip ??
				"这些条目的**文件创建日不是这一天**，多半是「旧文档被整篇标题收录」。若你今天确实在该文档里新增了某个标题，请取消勾选它。" +
					"（只删除大纲条目，不会改动任何笔记正文）",
		});

		const list = body.createDiv({ cls: "vc-obd-clean-list" });
		for (const it of this.items) {
			const row = list.createEl("label", { cls: "vc-obd-clean-row" });
			const cb = row.createEl("input", { type: "checkbox" });
			cb.checked = true;
			cb.addEventListener("change", () => {
				if (cb.checked) this.picked.add(it.id);
				else this.picked.delete(it.id);
				refresh();
			});
			const main = row.createSpan({ cls: "vc-obd-clean-main" });
			if (typeof it.level === "number") {
				main.createSpan({ cls: "vc-obd-clean-lv", text: `H${it.level}` });
			}
			main.createSpan({ cls: "vc-obd-clean-title", text: it.note ?? "（空条目）" });
			row.createSpan({ cls: "vc-obd-clean-file", text: shortName(it.paths?.[0] ?? "") });
		}

		const count = this.footEl.createDiv({ cls: "vc-obd-clean-count" });
		const spacer = this.footEl.createDiv({ cls: "vc-obd-clean-fill" });
		spacer.style.flex = "1";
		const cancel = this.footEl.createEl("button", { text: "取消" });
		cancel.addEventListener("click", () => this.close());
		const ok = this.footEl.createEl("button", { cls: "mod-warning" });
		ok.addEventListener("click", () => {
			this.finish([...this.picked]);
			this.close();
		});

		const refresh = (): void => {
			count.setText(`已选 ${this.picked.size} / ${this.items.length} 条`);
			ok.setText(`删除选中的 ${this.picked.size} 条`);
			ok.disabled = this.picked.size === 0;
		};
		refresh();
	}

	onClose(): void {
		this.contentEl.empty();
		this.finish([]);
	}
}

/** 补录预览模态：按天分组列出待补条目，默认全选，可逐条取消。 */
class OutlineBackfillModal extends ModalShell {
	private picked = new Set<string>();
	private settled = false;
	private finish: (items: BackfillItem[]) => void = () => {};
	private listEl!: HTMLElement;

	constructor(
		app: App,
		private readonly items: BackfillItem[],
	) {
		super(app);
		// 默认全选：预览的意义是让人**取消**不该补的，而不是逐条去勾
		for (const it of items) this.picked.add(keyOf(it));
	}

	selection(): BackfillItem[] {
		return this.items.filter((it) => this.picked.has(keyOf(it)));
	}

	/** 等用户决定：确认 → 选中的条目；取消/关闭 → 空数组。 */
	waitForChoice(): Promise<BackfillItem[]> {
		return new Promise((resolve) => {
			this.finish = (picked) => {
				if (this.settled) return;
				this.settled = true;
				resolve(picked);
			};
		});
	}

	onOpen(): void {
		// P9（2026-12-05）：收进外壳。全选 / 清空从正文顶部挪到底栏左侧（列表操作贴近列表），
		// 「补录选中的」作为主行动留在右下。
		const body = this.buildShell(`补录条目（${this.items.length} 条待补）`, "clipboard-list", { size: "lg" });
		body.addClass("vc-sm");
		body.createDiv({
			cls: "vc-sm-hint",
			text: "按快照里的真实写作日分组；默认全选，取消不该补的那些。执行后可在对应日期看到条目。",
		});

		this.listEl = body.createDiv({ cls: "vc-sm-outline" });
		for (const group of groupByDate(this.items)) {
			this.listEl.createDiv({ cls: "vc-sm-section", text: group.date });
			for (const it of group.items) {
				const row = this.listEl.createDiv({ cls: "vc-sm-outline-row" });
				const cb = row.createEl("input", { type: "checkbox" }) as HTMLInputElement;
				cb.checked = this.picked.has(keyOf(it));
				cb.addEventListener("change", () => {
					if (cb.checked) this.picked.add(keyOf(it));
					else this.picked.delete(keyOf(it));
					refresh();
				});
				row.createSpan({ cls: "vc-sm-outline-text", text: it.title });
				row.createSpan({ cls: "vc-sm-outline-words", text: it.path });
			}
		}

		const count = this.footEl.createDiv({ cls: "vc-obd-clean-count" });
		const spacer = this.footEl.createDiv({ cls: "vc-obd-clean-fill" });
		spacer.style.flex = "1";
		const all = this.footEl.createEl("button", { text: "全选" });
		all.addEventListener("click", () => {
			this.setAll(true);
			refresh();
		});
		const none = this.footEl.createEl("button", { text: "清空" });
		none.addEventListener("click", () => {
			this.setAll(false);
			refresh();
		});
		const cancel = this.footEl.createEl("button", { text: "取消" });
		cancel.addEventListener("click", () => this.close());
		const ok = this.footEl.createEl("button", { cls: "vc-sm-jump-outline mod-cta" });
		ok.addEventListener("click", () => {
			this.close();
			this.finish(this.selection());
		});

		const refresh = (): void => {
			count.setText(`已选 ${this.picked.size} / ${this.items.length} 条`);
			ok.setText(`补录选中的 ${this.picked.size} 条`);
			ok.disabled = this.picked.size === 0;
		};
		refresh();
	}

	private setAll(on: boolean): void {
		this.picked.clear();
		if (on) for (const it of this.items) this.picked.add(keyOf(it));
		this.listEl
			.findAll("input[type=checkbox]")
			.forEach((cb) => ((cb as HTMLInputElement).checked = on));
	}

	onClose(): void {
		this.contentEl.empty();
		this.finish([]);
	}
}

/** 补录条目的稳定键（同日 + 同文件 + 同标题才算同一条）。 */
function keyOf(it: BackfillItem): string {
	return `${it.date}|${it.path}|${it.title}`;
}
