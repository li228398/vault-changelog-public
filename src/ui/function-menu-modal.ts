// 中心化「功能菜单 / 引导」：可搜索的命令面板式弹窗。
// 按展示位置分区（主视图 / 侧边栏 / 模态页面 / 模态工具），点击视图切换、点击模态打开；顶部含「插件介绍 / 新手引导」入口。
// 目录从 VIEW_CATALOG / MODAL_CATALOG 自动派生，新增功能即自动同步，不会漏。
import { Modal, setIcon, Platform } from "obsidian";
import type VaultChangelog from "../main";
import { VIEW_CATALOG, type ViewGroup, type ViewMeta, type ViewSide } from "../views/catalog";
import { MODAL_CATALOG, openModal, type ModalMeta, type ModalGroup } from "./modal-catalog";
import { DEFAULT_PINNED } from "../settings";
import { getReadingStatus } from "../reading-status";
import { ErrorLogManager } from "../core/log";
import { ErrorLogPanel } from "./error-log-panel";
import { swallow } from '../core/swallow'

const MOSS = "var(--vc-moss)";

/** 首页 Tab：常用入口 + 数据卡片 + 错误日志（三插件统一的信息架构）。 */
const HOME_TAB = "首页";

/** 首页数据卡片的状态；null = 还在算（异步取数），UI 显示「…」。 */
interface MenuStats {
	today: number | null;
	week: number | null;
	reading: number | null;
	unread: number | null;
}

/** YYYY-MM-DD（本地时区；不能用 toISOString，它会按 UTC 把凌晨算成前一天）。 */
function isoDate(d: Date): string {
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${d.getFullYear()}-${m}-${day}`;
}

/** 本周（周一起）7 天的日期串，用于「本周变动」求和。 */
function weekDates(): string[] {
	const now = new Date();
	const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
	const out: string[] = [];
	for (let i = 0; i < 7; i++) {
		out.push(isoDate(new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i)));
	}
	return out;
}

// 「常用 · 快捷入口」置顶项 key：视图 `view:<type>`、模态 `modal:<id>`（持久化在 settings.pinned）。
// 默认集合见 settings.ts 的 DEFAULT_PINNED；用户可在菜单内逐一点击星标固定 / 取消，或一键重置。
const viewKey = (t: string) => `view:${t}`;
const modalKey = (id: string) => `modal:${id}`;

/**
 * 切换视图（修「点两次才生效」，2026-10-10 用户反馈）：
 *   已是**当前活动视图** → 关闭；
 *   存在但不可见（在折叠的侧栏 / 别的标签页里）→ 聚焦展开（revealLeaf）；
 *   不存在 → 按位置打开。
 *
 * 旧写法 `leaves.length > 0 ? detach : open` 在「leaf 存在但看不见」时，
 * 第一次点击只是把它静默 detach —— 屏幕无变化，用户以为没反应、必须再点一次。
 */
function toggleView(plugin: VaultChangelog, type: string, side: ViewSide): void {
	const ws = plugin.app.workspace;
	const leaves = ws.getLeavesOfType(type);
	if (leaves.length === 0) {
		void plugin.activateView(type, side === "main" ? undefined : side);
		return;
	}
	if (leaves.some((l) => l === ws.activeLeaf)) {
		leaves.forEach((l) => l.detach());
		return;
	}
	// 存在但不可见：把它显示 / 聚焦出来（含展开折叠的侧栏）
	void ws.revealLeaf(leaves[0]);
}

interface Section {
	title: string;
	items: Array<{ icon: string; name: string; desc: string; onClick: () => void; pinKey?: string; badge?: string }>;
	/** 常用置顶区：加淡底容器，与下方按位置分组拉开层次。 */
	pinned?: boolean;
	/** 分区内条目全被置顶时的说明句（避免分区整块消失，用户以为功能没了）。 */
	note?: string;
	/**
	 * Tab 上的短标签（默认用 title）。
	 * 「主视图（中央标签页）」这类完整标题当 Tab 太长，一行放不下几个。
	 */
	tab?: string;
}

export class FunctionMenuModal extends Modal {
	private query = "";
	private bodyEl!: HTMLElement;
	private tabsEl!: HTMLElement;
	/** 当前分页：`首页` 或某个分区的 Tab 标签。 */
	private tab: string = HOME_TAB;
	/** 首页数据卡片的状态（异步填充）。 */
	private stats: MenuStats = { today: null, week: null, reading: null, unread: null };
	/** 首页卡片容器：异步取数回来后原地重填，不重建整个弹窗。 */
	private statsEl: HTMLElement | null = null;

	/**
	 * initialTab：打开即落到指定分区（R1-c3 的「⋯ → 模态页面」一步直达）。
	 * 传了不存在的标签时 renderTabs 会回落首页，不会白屏。
	 */
	constructor(private plugin: VaultChangelog, initialTab?: string) {
		super(plugin.app);
		if (initialTab) this.tab = initialTab;
	}

	onOpen(): void {
		this.render();
		// 阅读状态走 metadataCache（纯内存，便宜）→ 同步即可出数；
		// 变动条数要先取月度索引 → 异步，回来后再原地刷新卡片。
		this.computeReadingStats();
		void this.computeChangeStats();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.style.setProperty("padding", "0");

		const shell = contentEl.createDiv({ cls: "vc-fm-shell" });
		shell.style.setProperty("display", "flex");
		shell.style.setProperty("flex-direction", "column");
		shell.style.setProperty("max-height", "84vh");
		shell.style.setProperty("width", Platform.isMobile ? "92vw" : "640px");
		// 640px 是期望宽度，不得超过模态框可用宽度（否则横向溢出 → 滚动条）
		shell.style.setProperty("max-width", "100%", "important");
		shell.style.setProperty("box-sizing", "border-box", "important");
		shell.style.setProperty("border-radius", "12px", "important");
		shell.style.setProperty("overflow", "hidden");
		shell.style.setProperty("background", "var(--background-primary)", "important");
		shell.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");

		// 标题栏
		const head = shell.createDiv({ cls: "vc-fm-head" });
		head.style.setProperty("display", "flex");
		head.style.setProperty("align-items", "center");
		head.style.setProperty("gap", "8px");
		head.style.setProperty("padding", "12px 16px");
		head.style.setProperty("background", `color-mix(in srgb, ${MOSS} 16%, var(--background-primary))`, "important");
		head.style.setProperty("border-bottom", "1px solid var(--background-modifier-border)", "important");
		const titleEl = head.createSpan();
		titleEl.textContent = "仓库与书架：功能菜单";
		titleEl.style.setProperty("font-weight", "700", "important");
		titleEl.style.setProperty("font-size", "15px", "important");
		titleEl.style.setProperty("flex", "1");
		titleEl.style.setProperty("color", "var(--text-normal)", "important");
		// 不自建 ✕：Obsidian Modal 自带 .modal-close-button，重复会出「两个叉」

		// 搜索框
		const searchWrap = shell.createDiv();
		searchWrap.style.setProperty("padding", "10px 16px");
		searchWrap.style.setProperty("border-bottom", "1px solid var(--background-modifier-border)", "important");
		const search = searchWrap.createEl("input", { cls: "vc-fm-search" });
		search.type = "text";
		search.placeholder = "搜索视图 / 模态 / 功能…";
		search.style.setProperty("width", "100%", "important");
		search.style.setProperty("box-sizing", "border-box", "important");
		search.style.setProperty("padding", "8px 10px");
		search.style.setProperty("border-radius", "8px", "important");
		search.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
		search.style.setProperty("background", "var(--background-secondary)", "important");
		search.style.setProperty("color", "var(--text-normal)", "important");
		search.addEventListener("input", () => {
			this.query = search.value.trim().toLowerCase();
			this.renderList();
		});
		setTimeout(() => search.focus(), 0);

		// 分页 Tab（首页 + 各分区）：避免一屏到底、要下翻很久才找得到功能
		this.tabsEl = shell.createDiv({ cls: "vc-fm-tabs" });
		this.tabsEl.style.setProperty("display", "flex", "important");
		this.tabsEl.style.setProperty("flex-wrap", "wrap", "important");
		this.tabsEl.style.setProperty("gap", "6px", "important");
		this.tabsEl.style.setProperty("padding", "8px 12px 0");
		// 换行而不是裁切：限制在容器宽度内，Tab 文案长也只会换行
		this.tabsEl.style.setProperty("max-width", "100%", "important");
		this.tabsEl.style.setProperty("box-sizing", "border-box", "important");
		this.tabsEl.style.setProperty("min-width", "0", "important");

		// 列表主体
		const body = shell.createDiv({ cls: "vc-fm-body" });
		body.style.setProperty("padding", "8px 12px 14px");
		body.style.setProperty("overflow-y", "auto");
		body.style.setProperty("box-sizing", "border-box");
		body.style.setProperty("min-width", "0");
		body.style.setProperty("flex", "1");
		this.bodyEl = body;
		this.renderList();
	}

	private renderList(): void {
		const body = this.bodyEl;
		body.empty();
		this.renderTabs();
		const q = this.query;
		const sections = this.buildSections();
		const match = (s: string) => !q || s.toLowerCase().includes(q);

		// ── 搜索态：跨**全部**分区平铺汇总 ──
		// 必须跨 Tab：否则"当前 Tab 不对"就变成了搜不到功能的假象（用户会以为功能不存在）。
		if (q) {
			let shown = 0;
			for (const sec of sections) {
				const items = sec.items.filter(
					(it) => match(it.name) || match(it.desc) || match(sec.title),
				);
				if (items.length === 0) continue;
				shown += items.length;
				this.renderSectionInto(body, sec, items);
			}
			if (shown === 0) this.renderEmpty(body);
			return;
		}

		// ── 非搜索态：首页 + 每个分区各一个面板，只显示当前 Tab 的面板 ──
		// 面板**预渲染但不显示**（display:none），两个好处：
		//  1) 「每个视图/模态都在 DOM 里」这条护栏（function-menu-render.test.ts）继续成立，分页不会造成漏检；
		//  2) 切 Tab 只是切 display，不必重建 DOM。
		// display:none 的元素不进 Tab 焦点序列，所以隐藏面板里的星标按钮不会被键盘误触。
		for (const sec of sections) {
			const tabLabel = sec.pinned ? HOME_TAB : this.sectionTab(sec);
			const panel = body.createDiv({ cls: "vc-fm-panel" });
			panel.style.setProperty("display", tabLabel === this.tab ? "block" : "none", "important");
			if (sec.pinned) this.renderHomeInto(panel, sec);
			else this.renderSectionInto(panel, sec, sec.items, sec.note);
		}
	}

	/** 当前置顶列表（settings 里没有 / 为空时回退默认）。 */
	private pinnedList(): string[] {
		return this.plugin.settings.pinned ?? DEFAULT_PINNED;
	}

	/** 分区的 Tab 标签（没显式给 tab 就用完整标题）。 */
	private sectionTab(sec: Section): string {
		return sec.tab ?? sec.title;
	}

	/** 分页 Tab：首页 + 各分区。点 Tab 只切面板显示，并把滚动位置拉回顶部。 */
	private renderTabs(): void {
		const bar = this.tabsEl;
		bar.empty();
		const labels: string[] = [HOME_TAB];
		for (const sec of this.buildSections()) {
			if (!sec.pinned) labels.push(this.sectionTab(sec));
		}
		// 置顶项变化等导致当前 Tab 消失时回首页，避免点开一片空白
		if (!labels.includes(this.tab)) this.tab = HOME_TAB;

		for (const label of labels) {
			const on = label === this.tab;
			const chip = bar.createEl("button", { cls: "vc-fm-tab", text: label });
			chip.type = "button";
			// ⚠ Obsidian 原生 button 有写死的最小高度，必须显式压回 auto，否则胶囊会鼓成方块
			chip.style.setProperty("height", "auto", "important");
			chip.style.setProperty("padding", "2px 10px", "important");
			chip.style.setProperty("border-radius", "999px", "important");
			chip.style.setProperty("border", `1px solid ${on ? MOSS : "var(--background-modifier-border)"}`, "important");
			chip.style.setProperty(
				"background",
				on ? `color-mix(in srgb, ${MOSS} 18%, transparent)` : "var(--background-secondary)",
				"important",
			);
			chip.style.setProperty("box-shadow", "none", "important");
			chip.style.setProperty("color", on ? MOSS : "var(--text-normal)", "important");
			chip.style.setProperty("cursor", "pointer", "important");
			chip.style.setProperty("font-size", "11.5px", "important");
			chip.style.setProperty("line-height", "1.7", "important");
			chip.style.setProperty("white-space", "nowrap", "important");
			chip.addEventListener("click", () => {
				this.tab = label;
				this.renderList();
				this.bodyEl.scrollTop = 0;
			});
		}
	}

	/** 汇总全部条目：置顶区 + 视图（按位置）+ 模态页面 + 模态工具（按主题）。 */
	private buildSections(): Section[] {
		const pinned = this.pinnedList();
		const pinnedSet = new Set(pinned);
		const sections: Section[] = [];

		// ── 常用（置顶）：来自设置的可配置置顶项（视图 + 模态）──
		const pinnedItems = pinned
			.map((k) => this.resolvePinned(k))
			.filter((it): it is { icon: string; name: string; desc: string; onClick: () => void; key: string } => !!it)
			.map((it) => ({
				icon: it.icon,
				name: it.name,
				desc: it.desc,
				onClick: it.onClick,
				pinKey: it.key,
			}));
		if (pinnedItems.length) sections.push({ title: "常用 · 快捷入口", items: pinnedItems, pinned: true });

		// 视图按**用途**分三组（2026-11-17，2.0 批 8）：追踪 / 阅读 / 整理。
		// 原先按展示位置分（主视图 / 左侧栏 / 右侧栏），用户得先记住「这个功能在哪个侧栏」才找得到；
		// 分组改成用途后，展示位置仍保留在每行徽标「已开 · 左」里，信息没丢但不再当第一层目录。
		const groupMap: Array<[ViewGroup, string, string]> = [
			["追踪", "追踪 · 变动与检索", "追踪"],
			["阅读", "阅读 · 书架与计划", "阅读"],
			["整理", "整理 · 收件箱与工具", "整理"],
		];
		const sideLabel: Record<string, string> = { main: "主", left: "左", right: "右" };
		for (const [group, title, tab] of groupMap) {
			const all = VIEW_CATALOG.filter((v) => v.group === group);
			const items = all
				.filter((v) => !pinnedSet.has(viewKey(v.type)))
				.map((v: ViewMeta) => {
					const open = this.plugin.app.workspace.getLeavesOfType(v.type).length > 0;
					return {
						icon: v.icon,
						name: v.name,
						desc: v.desc,
						badge: `${open ? "已开" : "已关"} · ${sideLabel[v.side] ?? "主"}`,
						onClick: () => {
							toggleView(this.plugin, v.type, v.side);
							this.close();
						},
						pinKey: viewKey(v.type),
					};
				});
			// 血案（VC-27）：置顶项从原分组消失，用户以为功能没了。全置顶 / 部分置顶都要给去向。
			const pinnedCount = all.length - items.length;
			const note =
				items.length === 0 && all.length > 0
					? `本组 ${all.length} 项已固定到「首页 · 常用入口」，可到那里打开或点星标取消固定。`
					: pinnedCount > 0
						? `另有 ${pinnedCount} 项已固定到「首页 · 常用入口」，切到「首页」Tab 即可看到。`
						: undefined;
			sections.push({ title, items, note, tab });
		}

		// 模态页面：相当于视图但没做成单独视图的「窗口」单独收进一个分区（纯展示/浏览型，如版本历史、变动日志、各类报告）。
		const groupOrder: ModalGroup[] = ["整理", "重组", "时间与历史", "导出与查重", "报告与分析", "阅读"];
		const pageItems: Section["items"] = [];
		for (const g of groupOrder) {
			for (const m of MODAL_CATALOG.filter((x) => x.group === g && x.kind === "page" && !pinnedSet.has(modalKey(x.id)))) {
				pageItems.push({
					icon: m.icon,
					name: m.name,
					desc: m.desc,
					onClick: () => {
						openModal(this.plugin, m);
						this.close();
					},
					pinKey: modalKey(m.id),
				});
			}
		}
		if (pageItems.length) sections.push({ title: "模态页面", items: pageItems, tab: "模态页面" });

		// 模态工具：交互 / 动作型（编辑、导出等），仍按主题分组（跳过已置顶项与「模态页面」条目）。
		for (const g of groupOrder) {
			const items = MODAL_CATALOG
				.filter((m) => m.group === g && m.kind === "tool" && !pinnedSet.has(modalKey(m.id)))
				.map((m: ModalMeta) => ({
					icon: m.icon,
					name: m.name,
					desc: m.desc,
					onClick: () => {
						openModal(this.plugin, m);
						this.close();
					},
					pinKey: modalKey(m.id),
				}));
			if (items.length) sections.push({ title: `模态工具 · ${g}`, items, tab: `工具 · ${g}` });
		}

		return sections;
	}

	/** 渲染一个分区：标题（+常用区的「重置」）+ 行 + 可选说明句。 */
	private renderSectionInto(
		parent: HTMLElement,
		sec: Section,
		items: Section["items"],
		note?: string,
	): void {
		// 常用区：用淡底容器与下方按位置分组拉开层次（搜索命中时同理）
		const container = sec.pinned ? parent.createDiv() : parent;
		if (sec.pinned) {
			container.style.setProperty("background", `color-mix(in srgb, ${MOSS} 8%, var(--background-primary))`, "important");
			container.style.setProperty("border", `1px solid color-mix(in srgb, ${MOSS} 28%, transparent)`, "important");
			container.style.setProperty("border-radius", "10px", "important");
			container.style.setProperty("padding", "4px 6px 6px");
			container.style.setProperty("margin", "2px 2px 4px");
		}

		// 分组标题（常用区额外带「重置」按钮）
		const header = container.createDiv();
		header.style.setProperty("display", "flex");
		header.style.setProperty("align-items", "center");
		header.style.setProperty("gap", "8px");
		header.style.setProperty("margin", sec.pinned ? "6px 4px 6px" : "10px 4px 6px");
		const title = header.createDiv({ cls: "vc-fm-section" });
		title.textContent = sec.title;
		title.style.setProperty("font-size", "12px", "important");
		title.style.setProperty("font-weight", "600", "important");
		title.style.setProperty("letter-spacing", "0.04em", "important");
		title.style.setProperty("color", MOSS, "important");
		title.style.setProperty("text-transform", "uppercase", "important");
		title.style.setProperty("flex", "1");
		if (sec.pinned) {
			const reset = header.createEl("button");
			reset.type = "button";
			reset.textContent = "重置";
			reset.title = "恢复默认常用项";
			reset.style.setProperty("font-size", "11px", "important");
			reset.style.setProperty("padding", "2px 8px", "important");
			reset.style.setProperty("border-radius", "6px", "important");
			reset.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
			reset.style.setProperty("background", "transparent", "important");
			reset.style.setProperty("color", "var(--text-muted)", "important");
			reset.style.setProperty("cursor", "pointer", "important");
			reset.addEventListener("click", (e) => {
				e.stopPropagation();
				void this.resetPins();
			});
		}
		for (const it of items) container.appendChild(this.makeRow(it.icon, it.name, it.desc, it.onClick, it.pinKey, it.badge));
		if (note) {
			const nb = container.createDiv({ cls: "vc-fm-note" });
			nb.textContent = note;
			nb.style.setProperty("font-size", "11.5px", "important");
			nb.style.setProperty("color", "var(--text-faint)", "important");
			nb.style.setProperty("padding", "2px 6px 4px", "important");
			nb.style.setProperty("line-height", "1.5", "important");
		}
	}

	private renderEmpty(body: HTMLElement): void {
		const empty = body.createDiv();
		empty.textContent = "没有匹配的功能";
		empty.style.setProperty("padding", "20px 4px");
		empty.style.setProperty("text-align", "center", "important");
		empty.style.setProperty("color", "var(--text-muted)", "important");
	}

	/** 首页：引导 → 常用入口 → 数据卡片 → 错误日志。 */
	private renderHomeInto(body: HTMLElement, pinnedSection: Section): void {
		// ① 引导（首页专属，不再常驻占普通 Tab 的位置）
		const guide = this.makeRow("compass", "插件介绍 / 新手引导", "三句话看懂本插件能做什么、从哪里开始。", () => {
			new FunctionGuideModal(this.plugin).open();
		});
		body.appendChild(guide);

		// ② 常用 · 快捷入口
		this.renderSectionInto(body, pinnedSection, pinnedSection.items);

		// ③ 数据卡片
		this.renderStats(body);

		// ④ 错误与运行日志
		this.renderLogSummary(body);
	}

	/**
	 * 数据卡片：紧凑小卡（一行放得下 4 个，不占纵向空间）。
	 * 「今日/本周变动」要先取月度索引 → 异步，先渲染「…」占位再原地填充。
	 */
	private renderStats(host: HTMLElement): void {
		const wrap = host.createDiv({ cls: "vc-fm-stats" });
		wrap.style.setProperty("display", "flex", "important");
		wrap.style.setProperty("flex-wrap", "wrap", "important");
		wrap.style.setProperty("gap", "8px", "important");
		wrap.style.setProperty("margin", "0 4px 4px");
		this.statsEl = wrap;
		this.fillStats(wrap);
	}

	private fillStats(wrap: HTMLElement): void {
		wrap.empty();
		const cards: Array<[string, number | null]> = [
			["今日变动", this.stats.today],
			["本周变动", this.stats.week],
			["阅读中", this.stats.reading],
			["未读", this.stats.unread],
		];
		for (const [label, value] of cards) {
			const card = wrap.createDiv({ cls: "vc-fm-card" });
			card.style.setProperty("flex", "1 1 84px", "important");
			card.style.setProperty("min-width", "84px", "important");
			card.style.setProperty("padding", "6px 8px", "important");
			card.style.setProperty("border-radius", "8px", "important");
			card.style.setProperty("background", "var(--background-secondary)", "important");
			card.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
			const v = card.createDiv({ cls: "vc-fm-card-v", text: value === null ? "…" : String(value) });
			v.style.setProperty("font-size", "17px", "important");
			v.style.setProperty("font-weight", "800", "important");
			v.style.setProperty("line-height", "1.15", "important");
			const k = card.createDiv({ cls: "vc-fm-card-k", text: label });
			k.style.setProperty("font-size", "11px", "important");
			k.style.setProperty("color", "var(--text-muted)", "important");
		}
	}

	/** 异步取数回来后原地刷新卡片（只动卡片，不重建整个菜单，避免打断输入）。 */
	private refreshStats(): void {
		if (this.statsEl && this.statsEl.isConnected) this.fillStats(this.statsEl);
	}

	/** 阅读状态计数：只读 metadataCache，无 I/O。 */
	private computeReadingStats(): void {
		let reading = 0;
		let unread = 0;
		try {
			const files = this.plugin.app.vault.getMarkdownFiles();
			for (const f of files) {
				const s = getReadingStatus(this.plugin.app, f);
				if (s === "在读") reading++;
				else if (s === "未读") unread++;
			}
		} catch (e) {
		  // 桩环境 / 元数据未就绪：计数保持 0，绝不让菜单因此打不开
		  swallow('ui/function-menu-modal:silent', e)
		}
		this.stats.reading = reading;
		this.stats.unread = unread;
		this.refreshStats();
	}

	/**
	 * 变动条数：走 changeSource 的月度索引（快照后端是纯内存，git 后端有月缓存），
	 * **不调用 getFileChanges**（那会扫 blob，菜单会卡）。
	 */
	private async computeChangeStats(): Promise<void> {
		const src = (this.plugin as unknown as {
			changeSource?: { getMonthEntries(month: string): Promise<Array<{ date: string; totalChanges: number }>> } | null;
		}).changeSource;
		if (!src?.getMonthEntries) {
			this.stats.today = 0;
			this.stats.week = 0;
			this.refreshStats();
			return;
		}
		try {
			const today = isoDate(new Date());
			const week = weekDates();
			// 本月 + 本周起点所在月（跨月的那一周要查两个月）
			const months: string[] = [];
			for (const d of [today].concat(week)) {
				const m = d.slice(0, 7);
				if (months.indexOf(m) < 0) months.push(m);
			}
			const byDay = new Map<string, number>();
			for (const m of months) {
				const entries = await src.getMonthEntries(m);
				for (const e of entries ?? []) byDay.set(e.date, e.totalChanges);
			}
			this.stats.today = byDay.get(today) ?? 0;
			let sum = 0;
			for (const d of week) sum += byDay.get(d) ?? 0;
			this.stats.week = sum;
		} catch {
			this.stats.today = 0;
			this.stats.week = 0;
		}
		this.refreshStats();
	}

	/** 首页的错误日志：最多列最近 5 条 + 「查看全部」打开完整面板。 */
	private renderLogSummary(body: HTMLElement): void {
		const manager = ErrorLogManager.getInstance();
		const entries = manager.getAll();
		const errCount = entries.filter((e) => e.level === "error").length;

		const header = body.createDiv();
		header.style.setProperty("display", "flex", "important");
		header.style.setProperty("align-items", "center", "important");
		header.style.setProperty("gap", "8px", "important");
		header.style.setProperty("margin", "12px 4px 6px");
		const title = header.createDiv({ cls: "vc-fm-section" });
		title.textContent = "错误与运行日志";
		title.style.setProperty("flex", "1", "important");
		title.style.setProperty("font-size", "12px", "important");
		title.style.setProperty("font-weight", "600", "important");
		title.style.setProperty("letter-spacing", "0.04em", "important");
		title.style.setProperty("color", MOSS, "important");
		title.style.setProperty("text-transform", "uppercase", "important");

		const summary = header.createSpan({ cls: "vc-fm-section-note" });
		summary.textContent = entries.length === 0 ? "暂无" : `${entries.length} 条${errCount ? ` · ${errCount} 个错误` : ""}`;
		summary.style.setProperty("font-size", "11px", "important");
		summary.style.setProperty("color", "var(--text-muted)", "important");

		const openAll = header.createEl("button", { cls: "vc-fm-mini", text: "查看全部" });
		openAll.type = "button";
		openAll.style.setProperty("height", "auto", "important");
		openAll.style.setProperty("padding", "1px 8px", "important");
		openAll.style.setProperty("border-radius", "6px", "important");
		openAll.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
		openAll.style.setProperty("background", "transparent", "important");
		openAll.style.setProperty("box-shadow", "none", "important");
		openAll.style.setProperty("color", MOSS, "important");
		openAll.style.setProperty("cursor", "pointer", "important");
		openAll.style.setProperty("font-size", "11px", "important");
		openAll.style.setProperty("line-height", "1.7", "important");
		openAll.addEventListener("click", (e) => {
			e.stopPropagation();
			new ErrorLogPanel(this.plugin.app).open();
		});

		if (entries.length === 0) {
			const empty = body.createDiv({ cls: "vc-fm-log-empty" });
			empty.textContent = "✅ 暂无日志，一切正常";
			empty.style.setProperty("font-size", "12px", "important");
			empty.style.setProperty("color", "var(--text-faint)", "important");
			empty.style.setProperty("padding", "2px 6px 4px", "important");
			return;
		}

		for (const e of entries.slice(0, 5)) {
			const row = body.createDiv({ cls: "vc-fm-log-row" });
			row.style.setProperty("display", "flex", "important");
			row.style.setProperty("align-items", "flex-start", "important");
			row.style.setProperty("gap", "8px", "important");
			row.style.setProperty("margin", "0 4px 4px", "important");
			row.style.setProperty("padding", "5px 8px", "important");
			row.style.setProperty("border-radius", "6px", "important");
			row.style.setProperty("background", "var(--background-secondary)", "important");

			const icon = row.createSpan({ cls: "vc-fm-log-icon" });
			icon.textContent = e.level === "error" ? "❌" : e.level === "warn" ? "⚠️" : "ℹ️";
			icon.style.setProperty("flex-shrink", "0", "important");
			icon.style.setProperty("font-size", "11px", "important");
			icon.style.setProperty("line-height", "1.5", "important");

			const msg = row.createDiv({ cls: "vc-fm-log-msg" });
			msg.textContent = e.message;
			// 折行而非截断：错误信息被省略号吃掉就等于没记（首页只列 5 条，撑不高）
			msg.style.setProperty("flex", "1", "important");
			msg.style.setProperty("min-width", "0", "important");
			msg.style.setProperty("font-size", "12px", "important");
			msg.style.setProperty("line-height", "1.45", "important");
			msg.style.setProperty("overflow-wrap", "anywhere", "important");

			const time = row.createSpan({ cls: "vc-fm-log-time" });
			time.textContent = e.timestamp;
			time.style.setProperty("flex-shrink", "0", "important");
			time.style.setProperty("font-size", "10.5px", "important");
			time.style.setProperty("color", "var(--text-faint)", "important");
		}
	}

	private makeRow(icon: string, name: string, desc: string, onClick: () => void, pinKey?: string, badge?: string): HTMLElement {
		const row = document.createElement("div");
		row.className = "vc-fm-item";
		row.style.setProperty("display", "flex");
		row.style.setProperty("align-items", "center");
		row.style.setProperty("gap", "10px");
		row.style.setProperty("padding", "8px 10px");
		row.style.setProperty("border-radius", "8px", "important");
		row.style.setProperty("cursor", "pointer", "important");
		row.style.setProperty("border", "1px solid transparent", "important");

		const ico = row.createSpan();
		setIcon(ico, icon);
		ico.style.setProperty("color", MOSS, "important");
		ico.style.setProperty("display", "inline-flex");
		ico.style.setProperty("flex-shrink", "0");

		const text = row.createDiv();
		text.style.setProperty("display", "flex");
		text.style.setProperty("flex-direction", "column");
		text.style.setProperty("min-width", "0");
		// 关键：让文字块吃掉剩余宽度；否则长描述按内容宽度撑开整行 → 横向溢出
		text.style.setProperty("flex", "1");
		const nm = text.createSpan();
		nm.textContent = name;
		nm.style.setProperty("font-weight", "600", "important");
		nm.style.setProperty("color", "var(--text-normal)", "important");
		const ds = text.createSpan();
		ds.textContent = desc;
		ds.style.setProperty("font-size", "12px", "important");
		ds.style.setProperty("opacity", "0.7", "important");
		// 介绍文字**允许折行**（最多 2 行）：强制一行会让长说明被省略号吃掉，用户看不到完整含义。
		// -webkit-line-clamp 限 2 行：既完整展示，又不会让某一行撑得过高。
		ds.style.setProperty("white-space", "normal", "important");
		ds.style.setProperty("overflow-wrap", "anywhere", "important");
		ds.style.setProperty("display", "-webkit-box", "important");
		ds.style.setProperty("-webkit-line-clamp", "2", "important");
		ds.style.setProperty("-webkit-box-orient", "vertical", "important");
		ds.style.setProperty("overflow", "hidden", "important");
		ds.style.setProperty("line-height", "1.45", "important");

		// 已开 / 已关 徽标（视图类）：让菜单一眼看出哪些视图当前已展开
		if (badge) {
			// 徽标带展示位置后缀（「已开 · 左」），判定开关仍只看前缀。
			const open = badge.startsWith("已开");
			const b = text.createEl("span", { text: badge });
			b.style.setProperty("margin-top", "2px", "important");
			b.style.setProperty("align-self", "flex-start", "important");
			b.style.setProperty("font-size", "11px", "important");
			b.style.setProperty("line-height", "1.2", "important");
			b.style.setProperty("padding", "1px 6px", "important");
			b.style.setProperty("border-radius", "999px", "important");
			b.style.setProperty("border", `1px solid ${open ? MOSS : "var(--background-modifier-border)"}`, "important");
			b.style.setProperty("color", open ? MOSS : "var(--text-muted)", "important");
			b.style.setProperty("background", open ? `color-mix(in srgb, ${MOSS} 14%, transparent)` : "transparent", "important");
		}

		row.addEventListener("mouseenter", () => {
			row.style.setProperty("background", `color-mix(in srgb, ${MOSS} 12%, var(--background-primary))`, "important");
			row.style.setProperty("border", `1px solid color-mix(in srgb, ${MOSS} 40%, transparent)`, "important");
		});
		row.addEventListener("mouseleave", () => {
			row.style.setProperty("background", "transparent", "important");
			row.style.setProperty("border", "1px solid transparent", "important");
		});
		if (pinKey) {
			const isOn = this.plugin.settings.pinned?.includes(pinKey) ?? false;
			const pin = row.createEl("button");
			pin.className = "vc-fm-pin"; // VC-01：尺寸交给 CSS（宽高同源），不再让平台 button 规则撑成竖条
			pin.type = "button";
			setIcon(pin, isOn ? "star-filled" : "star");
			pin.title = isOn ? "取消固定到常用" : "固定到常用";
			pin.style.setProperty("margin-left", "auto", "important");
			pin.style.setProperty("flex-shrink", "0");
			pin.style.setProperty("display", "inline-flex", "important");
			pin.style.setProperty("align-items", "center", "important");
			pin.style.setProperty("justify-content", "center", "important");
			pin.style.setProperty("background", "transparent", "important");
			pin.style.setProperty("border", "none", "important");
			pin.style.setProperty("color", isOn ? MOSS : "var(--text-muted)", "important");
			pin.style.setProperty("opacity", isOn ? "1" : "0.5", "important");
			pin.style.setProperty("cursor", "pointer", "important");
			pin.addEventListener("click", (e) => {
				e.stopPropagation();
				void this.togglePin(pinKey);
			});
		}

		row.addEventListener("click", onClick);
		return row;
	}

	// ── 常用置顶项：可配置固定 / 取消 / 重置 ──
	private resolvePinned(key: string): { icon: string; name: string; desc: string; onClick: () => void; key: string } | null {
		if (key.startsWith("view:")) {
			const t = key.slice(5);
			const v = VIEW_CATALOG.find((x) => x.type === t);
			if (!v) return null;
			return { icon: v.icon, name: v.name, desc: v.desc, onClick: () => { toggleView(this.plugin, v.type, v.side); this.close(); }, key };
		}
		if (key.startsWith("modal:")) {
			const id = key.slice(6);
			const m = MODAL_CATALOG.find((x) => x.id === id);
			if (!m) return null;
			return { icon: m.icon, name: m.name, desc: m.desc, onClick: () => { openModal(this.plugin, m); this.close(); }, key };
		}
		return null;
	}

	private async togglePin(key: string): Promise<void> {
		const list = (this.plugin.settings.pinned ?? []).slice();
		const i = list.indexOf(key);
		if (i >= 0) list.splice(i, 1);
		else list.push(key);
		this.plugin.settings.pinned = list;
		await this.plugin.saveSettings();
		this.renderList();
	}

	private async resetPins(): Promise<void> {
		this.plugin.settings.pinned = DEFAULT_PINNED.slice();
		await this.plugin.saveSettings();
		this.renderList();
	}
}

/** 插件介绍 / 新手引导弹窗（自包含静态内容，不依赖其它引导模块）。 */
class FunctionGuideModal extends Modal {
	constructor(private plugin: VaultChangelog) {
		super(plugin.app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.style.setProperty("padding", "0");
		const shell = contentEl.createDiv();
		shell.style.setProperty("display", "flex");
		shell.style.setProperty("flex-direction", "column");
		shell.style.setProperty("max-height", "84vh");
		shell.style.setProperty("width", Platform.isMobile ? "92vw" : "560px");
		shell.style.setProperty("border-radius", "12px", "important");
		shell.style.setProperty("overflow", "hidden");
		shell.style.setProperty("background", "var(--background-primary)", "important");
		shell.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");

		const head = shell.createDiv();
		head.style.setProperty("display", "flex");
		head.style.setProperty("align-items", "center");
		head.style.setProperty("gap", "8px");
		head.style.setProperty("padding", "12px 16px");
		head.style.setProperty("background", `color-mix(in srgb, ${MOSS} 16%, var(--background-primary))`, "important");
		head.style.setProperty("border-bottom", "1px solid var(--background-modifier-border)", "important");
		const title = head.createSpan();
		title.textContent = "插件介绍 / 新手引导";
		title.style.setProperty("font-weight", "700", "important");
		title.style.setProperty("font-size", "15px", "important");
		title.style.setProperty("flex", "1");
		title.style.setProperty("color", "var(--text-normal)", "important");
		// 不自建 ✕（同上：会用原生关闭按钮，避免两个叉）

		const body = shell.createDiv();
		body.style.setProperty("padding", "16px");
		body.style.setProperty("overflow-y", "auto");
		body.style.setProperty("flex", "1");

		const intro = body.createDiv();
		intro.textContent =
			"「更好的仓库」是一套类 git 的本地变动追踪 + 类图书馆的笔记整理工具：记录文件每次变动、按阅读状态管理书库、并帮你自动分类与编号。不需要 git 也能在移动端运行。";
		intro.style.setProperty("margin-bottom", "14px");
		intro.style.setProperty("line-height", "1.6", "important");
		intro.style.setProperty("color", "var(--text-normal)", "important");

		const steps = [
			["① 看变动", "打开「仓库仪表盘/看板」或「变动日历」，先看全库最近发生了什么。"],
			["② 理书库", "用「阅读画像 / 书架 / 读书日历」管理阅读状态与进度。"],
			["③ 自动整理", "用「自动分类与编号」按规则归位笔记，用「批量属性/标签」批量补元数据。"],
		];
		for (const [h, t] of steps) {
			const card = body.createDiv();
			card.style.setProperty("padding", "10px 12px");
			card.style.setProperty("margin", "8px 0");
			card.style.setProperty("border-radius", "8px", "important");
			card.style.setProperty("background", `color-mix(in srgb, ${MOSS} 8%, var(--background-primary))`, "important");
			card.style.setProperty("border", `1px solid color-mix(in srgb, ${MOSS} 30%, transparent)`, "important");
			const hh = card.createDiv();
			hh.textContent = h;
			hh.style.setProperty("font-weight", "700", "important");
			hh.style.setProperty("margin-bottom", "4px");
			hh.style.setProperty("color", "var(--text-normal)", "important");
			const tt = card.createDiv();
			tt.textContent = t;
			tt.style.setProperty("font-size", "13px", "important");
			tt.style.setProperty("line-height", "1.5", "important");
			tt.style.setProperty("opacity", "0.85", "important");
		}

		const tip = body.createDiv();
		tip.textContent =
			"提示：随时从命令面板「更好的仓库：仓库与书架：功能菜单」或左侧 ribbon 图标打开本菜单，按位置快速找到所有视图与模态。";
		tip.style.setProperty("margin-top", "12px");
		tip.style.setProperty("font-size", "12px", "important");
		tip.style.setProperty("opacity", "0.7", "important");
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
