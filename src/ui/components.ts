import { setEmojiIcon } from "./emoji-icon-map";
// 共享 UI 组件：统计卡片、月度日历热力图、按日变更日志、过滤胶囊、状态图标。
// 纯 DOM 构建，被三个视图（panel / dashboard / explorer）复用，不依赖具体后端。
// 数据来自 ChangeSource（getMonthEntries / getFileChanges），过滤来自 ChangelogState。

import type {
	ChangeStatus,
	DayEntry,
	FileChange,
} from "../models";
import type { ChangelogState } from "../store";
import type { KeywordDrift } from "../core/keyword-drift";
import { setTooltip, setIcon } from "obsidian";
import { ChangelogEventType, eventBadge } from "../events";
import { changeCapsule, isMajorChange } from "./classify";
import { svgEl, drawHGrid } from "./svg";
import { dateKey } from "../utils/date";
import { sumNet } from "../utils/agg";
import { buildEmptyState } from "./empty-state";

// 热力图配色模式
export type HeatColorMode = "spectral" | "obsidian";

// 蓝绿黄橙红（用户原配色，色相不变，仅按强度叠加透明度分级：
// 越低活跃越透、越高活跃越实，图例与色块共用同一函数自动同步）。
const SPECTRAL_LEVELS: string[] = [
	"var(--background-modifier-border)", // 0 无变动（保持中性灰，不染色）
	"color-mix(in srgb, #3b82f6 40%, transparent)", // 1 轻 蓝
	"color-mix(in srgb, #10b981 55%, transparent)", // 2 中 绿
	"color-mix(in srgb, #eab308 70%, transparent)", // 3 较多 黄
	"color-mix(in srgb, #f97316 85%, transparent)", // 4 多 橙
	"color-mix(in srgb, #ef4444 100%, transparent)", // 5 极多 红（满不透明）
];

// 跟随 Obsidian 主题强调色：同一色相按强度做透明度分级（color-mix 与 accent 混合）
const OBSIDIAN_PCT = [0, 38, 54, 70, 86, 100];
function obsidianLevelColor(level: number): string {
	const pct = OBSIDIAN_PCT[level] ?? 100;
	if (pct <= 0) return "var(--background-modifier-border)";
	return `color-mix(in srgb, var(--interactive-accent) ${pct}%, transparent)`;
}

/** 取某档位的颜色（mode=obsidian 时用 Obsidian 强调色做透明度分级）。 */
export function heatLevelColor(
	level: number,
	mode: HeatColorMode = "spectral",
): string {
	if (mode === "obsidian") return obsidianLevelColor(level);
	return SPECTRAL_LEVELS[level] ?? SPECTRAL_LEVELS[SPECTRAL_LEVELS.length - 1];
}

/**
 * 热力图颜色：根据 total 与 bounds 定位档位，返回对应颜色。
 * - spectral：蓝绿黄橙红五档纯色（用户原配色）。
 * - obsidian：跟随 Obsidian 主题强调色，按强度做透明度分级（单一色相，随主题切换）。
 * bounds 默认 [4, 9, 19, 49]，可在设置中调整。
 */
export function heatColor(
	total: number,
	bounds: number[] = [4, 9, 19, 49],
	mode: HeatColorMode = "spectral",
): string {
	if (total <= 0) return heatLevelColor(0, mode);
	let level = bounds.length + 1;
	for (let i = 0; i < bounds.length; i++) {
		if (total <= bounds[i]) {
			level = i + 1;
			break;
		}
	}
	return heatLevelColor(level, mode);
}

const STATUS_SYMBOL: Record<ChangeStatus, string> = {
	added: "+",
	modified: "~",
	deleted: "×",
	renamed: "⇄",
};
const STATUS_COLOR: Record<ChangeStatus, string> = {
	added: "var(--vc-green)",
	modified: "var(--text-warning)",
	deleted: "var(--vc-red)",
	// 重命名：用主题强调色（蓝/青系），与「增=绿 / 改=黄 / 删=红」三者明确区分
	renamed: "var(--text-accent)",
};
export function statusSymbol(s: ChangeStatus): string {
	return STATUS_SYMBOL[s];
}
export function statusColor(s: ChangeStatus): string {
	return STATUS_COLOR[s];
}

// 卡片内小节标题：小图标（lucide）+ 文字，用于写作画像等分节
function subHead(icon: string, text: string): HTMLElement {
	const el = document.createElement("div");
	el.className = "vc-subhead";
	const ico = el.createSpan({ cls: "vc-subhead-ico" });
	setIcon(ico, icon);
	el.createSpan({ cls: "vc-subhead-text", text });
	return el;
}

/**
 * 字数自适应缩写：
 *  - < 1000：原样（如 999）
 *  - [1000, 1w)：X.XXk（两位小数，去尾零），如 2560 → 2.56k
 *  - >= 1w：X.XXw（两位小数，去尾零），如 10000 → 1w
 * 负数保留负号。
 */
export function fmtCount(n: number): string {
	const sign = n < 0 ? "-" : "";
	const abs = Math.abs(n);
	if (abs < 1000) return sign + String(abs);
	if (abs < 10000) {
		const v = (abs / 1000).toFixed(2).replace(/\.?0+$/, "");
		return sign + v + "k";
	}
	const v = (abs / 10000).toFixed(2).replace(/\.?0+$/, "");
	return sign + v + "w";
}

export interface StatsData {
	entries: DayEntry[];
	workingCount?: number;
	netWordsTotal?: number;
	changedFiles?: number;
	addedWords?: number;
	reducedWords?: number;
	/** 环比上月净字数变化文案（如 "▲ 32% 环比上月"），空则不展示 */
	momText?: string;
}

/** 统计卡的条目键（供调用方接线跳转；不给回调就是纯展示）。 */
export type StatsItemKey =
	| "added"
	| "deleted"
	| "changed"
	| "netChange"
	| "avg"
	| "addedWords"
	| "reducedWords"
	| "netWords";

export interface StatsOptions {
	hideZero?: boolean;
	/**
	 * 口径说明（悬停 title）。默认开：这些数字此前没有任何解释，
	 * 「净字和增字减字对不上」「变动数是什么的口径」是反复被问的问题。
	 */
	tooltips?: boolean;
	/**
	 * 点卡回调：只有能落到具体列表的键才可点（新增/删除/变动/增字/减字/净字）。
	 * 净变与日均是派生值，没有对应列表，保持不可点 —— 点了没反应比不可点更糟。
	 */
	onItemClick?: (key: StatsItemKey) => void;
}

/**
 * 统计卡片：新增 / 删除 / 变动文件数 / 净变 / 日均 / 增字 / 减字 / 净字 + （可选）待提交徽章。
 *
 * 2026-11-17（2.0 批 1）：数字可点 + 口径 tooltip。
 * 可点靠 `onItemClick` 决定，不改变任何数字的算法；`title` 是纯增量，不动布局。
 */
export function buildStats(
	d: StatsData,
	opts: StatsOptions = {},
): HTMLElement {
	const hideZero = opts.hideZero ?? false;
	const tooltips = opts.tooltips !== false;
	const {
		entries,
		workingCount = 0,
		netWordsTotal,
		changedFiles,
		addedWords,
		reducedWords,
		momText,
	} = d;
	const wrap = document.createElement("div");
	wrap.className = "vc-stats";
	let added = 0;
	let deleted = 0;
	let total = 0;
	for (const e of entries) {
		added += Number.isFinite(e.added) ? e.added : 0;
		deleted += Number.isFinite(e.deleted) ? e.deleted : 0;
		total += Number.isFinite(e.totalChanges) ? e.totalChanges : 0;
	}
	const net = added - deleted;
	const days = entries.length || 1;
	const avg = (total / days).toFixed(1);

	const card = (
		label: string,
		value: string,
		cls?: string,
		meta?: { key?: StatsItemKey; hint?: string },
	) => {
		const c = document.createElement("div");
		c.className = "vc-stat" + (cls ? " " + cls : "");
		if (tooltips && meta?.hint) c.title = meta.hint;
		const valueEl = c.createSpan({ text: value, cls: "vc-stat-value" });
		c.createSpan({ text: label, cls: "vc-stat-label" });
		const key = meta?.key;
		if (key && opts.onItemClick) {
			c.classList.add("is-clickable");
			c.setAttribute("role", "button");
			c.tabIndex = 0;
			c.style.setProperty("cursor", "pointer");
			// 可点提示走「点状下划线」，不加底色：这是读数区，不该比卡片标题更抢眼。
			valueEl.style.setProperty("text-decoration", "underline dotted");
			valueEl.style.setProperty("text-underline-offset", "3px");
			valueEl.style.setProperty("text-decoration-thickness", "1px");
			const go = () => opts.onItemClick!(key);
			c.addEventListener("click", go);
			c.addEventListener("keydown", (e: KeyboardEvent) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					go();
				}
			});
		}
		return c;
	};
	// 看板（非右侧栏）传 hideZero:true —— 增加/减少/增字/减字 为 0 时省略对应卡。
	// 变动/净变/日均/净字为汇总值，始终保留。
	if (!(hideZero && added === 0)) {
		wrap.appendChild(
			card("新增", String(added), "vc-added", {
				key: "added",
				hint: "本月「新增」变更条数（文件级，与字数无关）· 点开去变动浏览器",
			}),
		);
	}
	if (!(hideZero && deleted === 0)) {
		wrap.appendChild(
			card("删除", String(deleted), "vc-deleted", {
				key: "deleted",
				hint: "本月「删除」变更条数（文件级）· 点开去变动浏览器",
			}),
		);
	}
	wrap.appendChild(
		card(
			"变动",
			changedFiles !== undefined ? String(changedFiles) : String(total),
			"vc-changed",
			{
				key: "changed",
				hint:
					changedFiles !== undefined
						? "本月有变动的文件数（按路径去重）· 点开去变动浏览器"
						: "本月变更条数（新增+修改+删除+改名）· 点开去变动浏览器",
			},
		),
	);
	wrap.appendChild(
		card("净变", (net >= 0 ? "+" : "") + String(net), undefined, {
			hint: "新增条数 − 删除条数（按文件级变更条目计，不是字数）",
		}),
	);
	wrap.appendChild(card("日均", avg, undefined, { hint: "本月变更条数 ÷ 有记录的天数" }));
	if (addedWords !== undefined && !(hideZero && addedWords === 0)) {
		wrap.appendChild(
			card("增字", "+" + fmtCount(addedWords) + " 字", "words-plus", {
				key: "addedWords",
				hint: "本月所有变更的正向净字数之和 · 点开看逐条明细",
			}),
		);
	}
	if (reducedWords !== undefined && !(hideZero && reducedWords === 0)) {
		wrap.appendChild(
			card("减字", "-" + fmtCount(reducedWords) + " 字", "words-minus", {
				key: "reducedWords",
				hint: "本月所有变更的负向净字数绝对值之和 · 点开看逐条明细",
			}),
		);
	}
	if (netWordsTotal !== undefined) {
		wrap.appendChild(
			card(
				"净字",
				(netWordsTotal > 0 ? "+" : "") + fmtCount(netWordsTotal) + " 字",
				"vc-networds",
				{
					key: "netWords",
					hint: "本月净字数 = 增字 − 减字（与月度目标、环比同源）· 点开看逐条明细",
				},
			),
		);
	}
	// 环比上月箭头：紧接净字卡后，带升/降配色
	if (momText) {
		const m = document.createElement("div");
		m.className = "vc-stat vc-mom";
		const up = momText.includes("▲");
		m.classList.add(up ? "is-up" : "is-down");
		m.createSpan({ text: momText, cls: "vc-mom-text" });
		wrap.appendChild(m);
	}
	if (workingCount > 0) {
		const badge = document.createElement("div");
		badge.className = "vc-stat vc-pending";
		badge.createSpan({ text: String(workingCount), cls: "vc-stat-value" });
		badge.createSpan({ text: "待提交", cls: "vc-stat-label" });
		wrap.appendChild(badge);
	}
	return wrap;
}

/**
 * 字数增减统计内容：增加（绿）/ 减少（红）/ 净变（按符号着色）。
 * 用于右侧栏「本月 / 本周 / 今日 字数」三卡片。
 */
export function buildWordDelta(plus: number, minus: number): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-word-delta";
	const item = (value: string, label: string, cls: string) => {
		const c = document.createElement("div");
		c.className = "vc-wd-item";
		c.createSpan({ text: value, cls: "vc-wd-value " + cls });
		c.createSpan({ text: label, cls: "vc-wd-label" });
		return c;
	};
	const net = plus - minus;
	wrap.appendChild(item("+" + fmtCount(plus), "增加", "vc-wd-plus"));
	wrap.appendChild(item("-" + fmtCount(minus), "减少", "vc-wd-minus"));
	wrap.appendChild(
		item(
			(net >= 0 ? "+" : "") + fmtCount(net),
			"净变",
			net > 0 ? "vc-wd-plus" : net < 0 ? "vc-wd-minus" : "vc-wd-zero",
		),
	);
	return wrap;
}

/**
 * 月度日历热力图（周日→周六 7 列）。点击色块设 dayFilter。
 * 悬浮色块弹出当日文件清单预览。changes 用于按日分组生成预览内容。
 */
export function buildHeatmap(
	month: string,
	entries: DayEntry[],
	changes: FileChange[],
	state: ChangelogState,
	onDayClick: (day?: string) => void,
	bounds: number[] = [4, 9, 19, 49],
	mode: HeatColorMode = "spectral",
): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-heatmap";

	const byDate = new Map(entries.map((e) => [e.date, e]));
	const byDay = new Map<string, FileChange[]>();
	for (const c of changes) {
		const d = c.timestamp.slice(0, 10);
		if (!byDay.has(d)) byDay.set(d, []);
		byDay.get(d)!.push(c);
	}
	// 状态筛选：热力图按当前选中的状态计数（如「仅新增」只统计 added），
	// 与状态筛选条 / 按日变更口径一致，避免切到「新增」时仍显示全部变动。
	// DayEntry.totalChanges = added+modified+deleted+renamed，故按状态求和即可。
	const statuses = state.statusFilter;
	const dayCount = (entry?: DayEntry): number => {
		if (!entry) return 0;
		if (!statuses || statuses.length === 0) return entry.totalChanges;
		let n = 0;
		for (const s of statuses) n += entry[s] ?? 0;
		return n;
	};

	// 标题行（星期）
	const head = document.createElement("div");
	head.className = "vc-heat-head";
	for (const w of ["日", "一", "二", "三", "四", "五", "六"]) {
		const c = document.createElement("span");
		c.textContent = w;
		head.appendChild(c);
	}
	wrap.appendChild(head);

	// 悬浮预览（fixed 定位，随 wrap 移除而销毁）
	const tip = document.createElement("div");
	tip.className = "vc-heat-tip";
	tip.style.display = "none";
	wrap.appendChild(tip);

	const [y, m] = month.split("-").map(Number);
	const first = new Date(y, m - 1, 1);
	const startWeekday = first.getDay();
	const daysInMonth = new Date(y, m, 0).getDate();

	const grid = document.createElement("div");
	grid.className = "vc-heat-grid";
	for (let i = 0; i < startWeekday; i++) {
		const blank = document.createElement("span");
		blank.className = "vc-heat-cell vc-heat-blank";
		grid.appendChild(blank);
	}
	for (let d = 1; d <= daysInMonth; d++) {
		const dateStr = `${month}-${String(d).padStart(2, "0")}`;
		const entry = byDate.get(dateStr);
		const cell = document.createElement("span");
		cell.className = "vc-heat-cell";
		const total = dayCount(entry);
		cell.style.background = heatColor(total, bounds, mode);
		if (state.dayFilter === dateStr) cell.classList.add("vc-heat-selected");
		else if (state.weekFilter && dateStr >= state.weekFilter)
			cell.classList.add("vc-heat-week");
		cell.title = `${dateStr}：${total} 个变更`;
		if (entry) cell.textContent = String(d);
		cell.addEventListener("click", () => {
			onDayClick(state.dayFilter === dateStr ? undefined : dateStr);
		});
		cell.addEventListener("mouseenter", (e) => {
			showTip(dateStr);
			moveTip(e as MouseEvent);
		});
		cell.addEventListener("mousemove", (e) => moveTip(e as MouseEvent));
		cell.addEventListener("mouseleave", () => {
			tip.style.display = "none";
		});
		grid.appendChild(cell);
	}
	wrap.appendChild(grid);

	// 图例：固定分级阈值（来自设置的 bounds），蓝色 ≤a、绿 ≤b、黄 ≤c、橙 ≤d、红 >d
	const legend = document.createElement("div");
	legend.className = "vc-heat-legend";
	const leg = (color: string, text: string) => {
		const s = document.createElement("span");
		s.className = "vc-heat-leg-item";
		const dot = document.createElement("span");
		dot.className = "vc-heat-leg-dot";
		dot.style.background = color;
		s.appendChild(dot);
		s.appendChild(document.createTextNode(text));
		return s;
	};
	legend.appendChild(leg("var(--background-modifier-border)", "无"));
	legend.appendChild(leg(heatLevelColor(1, mode), `≤${bounds[0]}`));
	legend.appendChild(leg(heatLevelColor(2, mode), `≤${bounds[1]}`));
	legend.appendChild(leg(heatLevelColor(3, mode), `≤${bounds[2]}`));
	legend.appendChild(leg(heatLevelColor(4, mode), `≤${bounds[3]}`));
	legend.appendChild(leg(heatLevelColor(5, mode), `>${bounds[3]}`));
	wrap.appendChild(legend);

	function showTip(dateStr: string): void {
		while (tip.firstChild) tip.removeChild(tip.firstChild);
		const list = byDay.get(dateStr) || [];
		const headEl = document.createElement("div");
		headEl.className = "vc-heat-tip-head";
		headEl.textContent = `${dateStr} · ${list.length} 个文件`;
		tip.appendChild(headEl);
		if (list.length === 0) {
			const empty = document.createElement("div");
			empty.className = "vc-heat-tip-empty";
			empty.textContent = "无变动";
			tip.appendChild(empty);
			return;
		}
		const limit = 12;
		for (const c of list.slice(0, limit)) {
			const r = document.createElement("div");
			r.className = "vc-heat-tip-row";
			const sym = document.createElement("span");
			sym.textContent = statusSymbol(c.status);
			sym.style.color = statusColor(c.status);
			const p = document.createElement("span");
			p.textContent = c.path;
			p.className = "vc-heat-tip-path";
			r.appendChild(sym);
			r.appendChild(p);
			tip.appendChild(r);
		}
		if (list.length > limit) {
			const more = document.createElement("div");
			more.className = "vc-heat-tip-more";
			more.textContent = `…还有 ${list.length - limit} 个`;
			tip.appendChild(more);
		}
	}
	function moveTip(e: MouseEvent): void {
		tip.style.display = "block";
		const x = e.clientX + 14;
		const yp = e.clientY + 14;
		tip.style.left = Math.min(x, window.innerWidth - tip.offsetWidth - 12) + "px";
		tip.style.top = Math.min(yp, window.innerHeight - tip.offsetHeight - 12) + "px";
	}
	return wrap;
}

/** 过滤/月份胶囊条（clearFilters 时隐藏）。 */
export function buildFilterCapsule(
	state: ChangelogState,
	onClear: () => void,
): HTMLElement | null {
	const parts: string[] = [];
	if (state.dayFilter) parts.push(state.dayFilter);
	if (state.weekFilter) {
		const endStr = dateKey(new Date());
		parts.push(`本周 ${state.weekFilter.slice(5)}~${endStr.slice(5)}`);
	}
	if (state.statusFilter && state.statusFilter.length) {
		const label: Record<ChangeStatus, string> = {
			added: "仅新增",
			modified: "仅修改",
			deleted: "仅删除",
			renamed: "仅重命名",
		};
		parts.push(state.statusFilter.map((s) => label[s]).join("·"));
	}
	if (state.sinceOpen) parts.push("自打开以来");
	if (parts.length === 0) return null;
	const cap = document.createElement("div");
	cap.className = "vc-filter-capsule vc-clickable";
	cap.title = "点击清除当前选中";
	cap.textContent = parts.join(" · ");
	const x = cap.createSpan({ text: " ✕", cls: "vc-filter-clear" });
	x.addEventListener("click", onClear);
	cap.addEventListener("click", onClear);
	return cap;
}

/**
 * 将同一文件的多次变更（多个版本 / 多次提交）合并为单条「文件统计」。
 * 合并规则：累计 addedLines / removedLines / netWords；状态与时间取最新一条。
 * 用于「按日变更日志」「变动文件树」等按文件聚合展示，避免同一文件被拆成多行。
 */
export function aggregateFileChanges(changes: FileChange[]): FileChange[] {
	const byPath = new Map<string, FileChange>();
	for (const c of changes) {
		const ex = byPath.get(c.path);
		if (!ex) {
			byPath.set(c.path, { ...c });
			continue;
		}
		ex.addedLines += c.addedLines;
		ex.removedLines += c.removedLines;
		ex.netWords = (ex.netWords ?? 0) + (c.netWords ?? 0);
		if (c.timestamp >= ex.timestamp) {
			ex.status = c.status;
			ex.timestamp = c.timestamp;
			ex.ref = c.ref;
			if (c.author) ex.author = c.author;
		}
	}
	return Array.from(byPath.values()).sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

/** 状态过滤分段控件：全部 / 新增 / 变动 / 删除。 */
export function buildStatusFilterBar(
	active: ChangeStatus[] | undefined,
	onSelect: (s: ChangeStatus[] | undefined) => void,
): HTMLElement {
	const bar = document.createElement("div");
	bar.className = "vc-seg";
	const opts: { label: string; val?: ChangeStatus[] }[] = [
		{ label: "全部", val: undefined },
		{ label: "新增", val: ["added"] },
		{ label: "变动", val: ["modified"] },
		{ label: "删除", val: ["deleted"] },
	];
	for (const o of opts) {
		const btn = document.createElement("button");
		btn.className = "vc-seg-btn";
		btn.textContent = o.label;
		const isActive =
			(o.val === undefined && !active) ||
			(!!o.val &&
				!!active &&
				o.val.length === active.length &&
				o.val.every((s) => active.includes(s)));
		if (isActive) btn.classList.add("is-active");
		btn.addEventListener("click", () => onSelect(o.val));
		bar.appendChild(btn);
	}
	return bar;
}

/** 首次打开 / 空仓库引导态：在没有变动记录时给出友好上手指引。 */
function buildOnboarding(): HTMLElement {
	const el = document.createElement("div");
	el.className = "vc-onboarding";
	const h = el.createDiv({ cls: "vc-onboard-title" });
	h.textContent = "✨ 开始记录你的写作变动";
	const tips = el.createDiv({ cls: "vc-onboard-tips" });
	const items = [
		"在任意笔记里打字、新建或删除文件，插件会自动记录每一次变动。",
		"左侧「变动文件」树可按文件夹查看净字数；右侧热力图按月呈现活跃度。",
		"桌面端若仓库已启用 Git，还会额外跟踪未提交的工作区改动（标「未提交」）。",
	];
	for (const t of items) tips.createDiv({ cls: "vc-onboard-tip", text: "· " + t });
	const foot = el.createDiv({ cls: "vc-onboard-foot" });
	foot.textContent = "下笔之后，这里就会长出你的第一篇小结 🌱";
	return el;
}

/**
 * 按日分组变更日志（倒序）。同一文件多次变更已通过 aggregateFileChanges 聚合为单行，
 * 直接渲染全部行（不做虚拟化），以便长文档名可自由换行、行高可变。
 */
export function buildDailyLog(
	changes: FileChange[],
	onFileClick: (path: string, ref?: string) => void,
	isExpanded: (day: string) => boolean,
	onToggleDay: (day: string) => void,
	netWordsByDay?: Map<string, number>,
	onboarding?: boolean,
	/** 热点文档路径集合（活跃分高）：这些文档在该日列表中置顶并加 🔥 徽标 */
	hotPaths?: Set<string>,
): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-daily-log";
	const byDay = new Map<string, FileChange[]>();
	for (const c of changes) {
		const day = c.timestamp.slice(0, 10);
		if (!byDay.has(day)) byDay.set(day, []);
		byDay.get(day)!.push(c);
	}
	const days = Array.from(new Set(byDay.keys())).sort((a, b) => b.localeCompare(a));
	if (days.length === 0) {
		if (onboarding) {
			wrap.appendChild(buildOnboarding());
		} else {
			wrap.appendChild(buildEmptyState({ icon: "layers", text: "本月暂无变更", sub: "这个月还没有记录到笔记变动；编辑笔记后会自动出现在这里。", compact: true }));
		}
		return wrap;
	}

	const fmtWords = (n: number): string => (n > 0 ? "+" : "") + fmtCount(n);

	// 浮顶条：始终吸顶在列表顶部，展示当前滚到的日期，点击折叠/展开当前日期。
	// 取代原先每个日期标题各自 sticky 的方案，避免多 sticky 互相覆盖、与文档条视觉/交互重叠。
	const floatHeader = document.createElement("div");
	floatHeader.className = "vc-day-float";
	const fChevron = document.createElement("span");
	fChevron.className = "vc-day-chevron";
	fChevron.textContent = "▾";
	const fLabel = document.createElement("span");
	fLabel.className = "vc-day-label";
	floatHeader.appendChild(fChevron);
	floatHeader.appendChild(fLabel);
	// 仅看大改动：切换后隐藏小改动行（本地 DOM 过滤，无需外部状态）
	const fFilter = document.createElement("span");
	fFilter.className = "vc-day-filter";
	fFilter.textContent = "仅大改";
	fFilter.title = "只显示大改动（增删≥30行或净字数≥500）";
	fFilter.addEventListener("click", (e) => {
		e.stopPropagation();
		const on = wrap.classList.toggle("vc-only-major");
		fFilter.classList.toggle("is-active", on);
	});
	floatHeader.appendChild(fFilter);
	wrap.appendChild(floatHeader); // wrap 第一个子元素（flex:0 0 auto），固定在顶部不随滚动
	// 真正的滚动容器：所有 day-group 放进 .vc-daily-list，浮顶条脱离滚动上下文
	const list = document.createElement("div");
	list.className = "vc-daily-list";
	wrap.appendChild(list);
	let currentDay = "";
	floatHeader.addEventListener("click", () => {
		if (currentDay) onToggleDay(currentDay);
	});
	const groupEls: HTMLElement[] = [];
	const updateFloat = (): void => {
		if (!groupEls.length) return;
		// 用视口坐标（getBoundingClientRect）判断，避免 offsetParent 变化（如容器被设为
		// position:relative）导致 offsetTop 参照系漂移、浮顶条在大量内容滚动时误隐藏/错位。
		const fr = floatHeader.getBoundingClientRect();
		if (fr.height === 0) return; // 尚未布局（如未插入 DOM），保留初始文本
		// 找最后一个"标题底边已滚到浮顶条底边之上/之下边界"的组：即当前滚到的日期
		let cur = groupEls[0];
		for (const g of groupEls) {
			if (g.getBoundingClientRect().top <= fr.bottom + 1) cur = g;
			else break;
		}
		const curRect = cur.getBoundingClientRect();
		// 当前组标题正好停在浮顶条正下方（列表最顶端 / 刚滚到该日顶部）时，
		// 浮顶条会与分组标题重复显示同一天。此时隐藏浮顶条，只保留分组自身标题，消除重复。
		if (curRect.top >= fr.bottom - 1) {
			floatHeader.classList.add("vc-hidden");
			return;
		}
		floatHeader.classList.remove("vc-hidden");
		const day = cur.dataset.day!;
		const cnt = cur.dataset.count ?? "0";
		const wRaw = cur.dataset.words;
		const wNum = wRaw === undefined || wRaw === "" ? undefined : Number(wRaw);
		currentDay = day;
		fLabel.textContent =
			`${day.slice(5)}（共${cnt}` +
			(wNum !== undefined ? ` · 净${fmtWords(wNum)}字` : "") +
			"）";
		floatHeader.classList.toggle("vc-collapsed", !isExpanded(day));
		floatHeader.classList.toggle("vc-day-plus", wNum !== undefined && wNum >= 0);
		floatHeader.classList.toggle("vc-day-minus", wNum !== undefined && wNum < 0);
	};

	for (const day of days) {
		const agg = aggregateFileChanges(byDay.get(day)!);
		if (hotPaths && hotPaths.size) {
			// 热点文档置顶展示（稳定排序：保持其余顺序）
			agg.sort((x, y) => Number(hotPaths.has(y.path)) - Number(hotPaths && hotPaths.has(x.path)));
		}
		const group = document.createElement("div");
		group.className = "vc-day-group";
		group.dataset.day = day;
		group.dataset.count = String(agg.length);
		const words0 = netWordsByDay?.get(day);
		if (words0 !== undefined) group.dataset.words = String(words0);
		const title = document.createElement("div");
		title.className = "vc-day-title" + (isExpanded(day) ? "" : " vc-collapsed");
		const chevron = document.createElement("span");
		chevron.className = "vc-day-chevron";
		chevron.textContent = "▾"; // ▾
		title.appendChild(chevron);
		const label = document.createElement("span");
		label.className = "vc-day-label";
		const words = netWordsByDay?.get(day);
		label.textContent =
			`${day.slice(5)}（共${agg.length}` +
			(words !== undefined ? ` · 净${fmtWords(words)}字` : "") +
			"）";
		title.appendChild(label);
		if (words !== undefined)
			title.classList.add(words >= 0 ? "vc-day-plus" : "vc-day-minus");
		if (words !== undefined)
			group.classList.add(words >= 0 ? "vc-day-plus" : "vc-day-minus");
		title.addEventListener("click", () => onToggleDay(day));
		group.appendChild(title);
		if (isExpanded(day)) {
			const list = document.createElement("ul");
			list.className = "vc-day-list";
			for (const c of agg) {
				const major = isMajorChange(c);
				const li = document.createElement("li");
				// 状态类驱动左侧颜色条：绿=新增 / 黄=变动 / 红=删除
				li.className =
					"vc-file-row fl-row fl-row--md is-" +
					c.status +
					(major ? " vc-major" : " vc-minor");
				// 上下排布：标题行（状态图标 + 名称）在上，统计数字在下
				const head = document.createElement("div");
				head.className = "vc-file-head";
			const sym = document.createElement("span");
			sym.textContent = statusSymbol(c.status);
			sym.className = "vc-file-status";
			sym.style.color = statusColor(c.status);
			// 文件名优先：窄屏（移动端）只显示「文档名」，文件夹路径弱化到统计行；title 仍是完整路径
			const slash = c.path.lastIndexOf("/");
			const p = document.createElement("span");
				p.textContent = slash >= 0 ? c.path.slice(slash + 1) : c.path;
				p.className = "vc-file-name";
				p.title = c.path; // 单行省略后，悬停看完整路径
			head.appendChild(sym);
			head.appendChild(p);
			// 右侧徽标竖排（版本号在上、状态胶囊在下），窄屏不再横向挤占文件名
			const badges = document.createElement("span");
			badges.className = "vc-file-badges";
			head.appendChild(badges);
			// 版本号 Vn（第几次改动）：仅在后端提供 versionNo 时显示，弱化为辅助徽标
			if (c.versionNo !== undefined) {
				const vp = document.createElement("span");
				vp.className = "vc-ver-pill";
				vp.textContent = "V" + c.versionNo;
				vp.title = c.ref ? `版本号 V${c.versionNo}（ref：${c.ref}）` : `版本号 V${c.versionNo}`;
				badges.appendChild(vp);
			}
			// 未提交的工作区改动（ref=WORKING）加「未提交」徽标，区别于已提交历史
			if (c.ref === "WORKING") {
				const wb = document.createElement("span");
				wb.className = "vc-wd-working-pill";
				wb.textContent = "未提交";
				badges.appendChild(wb);
			}
		// 统一状态胶囊：新增 / 删除 / 重命名（文件级）· 润色 / 大改（内容级）
		const cap = changeCapsule(c);
		const tp = document.createElement("span");
		tp.className = "vc-type-pill " + cap.cls;
		tp.textContent = cap.label;
		badges.appendChild(tp);
		// 当天该文件若还发生过重命名（已并入本行），补一枚极小的「⇄ 改名」标记
		if (c.renamed && cap.cls !== "is-rename") {
			const rg = document.createElement("span");
			rg.className = "vc-rename-glyph";
			rg.textContent = "⇄";
			rg.title = "当天该文件还发生过重命名 / 移动";
			badges.appendChild(rg);
		}
		const lines = document.createElement("span");
			lines.className = "vc-file-lines";
			// 弱化的文件夹前缀：主名只显示文件名，路径放这里兜底（无路径的单文件不显示）
			if (slash >= 0) {
				const fd = document.createElement("span");
				fd.className = "vc-file-folder";
				fd.textContent = c.path.slice(0, slash + 1);
				lines.appendChild(fd);
			}
			const nw = c.netWords;
			if (c.status === "deleted") {
				lines.textContent = "（已删除）";
			} else if (c.status === "renamed") {
				// 重命名是路径迁移，不是字数增减 → 不显示行/字数差
				lines.textContent = "（重命名）";
			} else {
			// + 增加（绿）/ - 减少（红）分别着色；净变化保留原色
			// 注意：增/减按"行"计，净按"字"计，单位不同，避免与净字数混淆
			const plus = document.createElement("span");
			plus.className = "vc-wd-plus";
			plus.textContent = ` +${c.addedLines}行`;
			const minus = document.createElement("span");
			minus.className = "vc-wd-minus";
			minus.textContent = ` -${c.removedLines}行`;
			lines.appendChild(plus);
			lines.appendChild(minus);
			if (nw !== undefined && nw !== 0) {
				const netSpan = document.createElement("span");
				netSpan.className =
					"vc-wd-" + (nw > 0 ? "plus" : "minus");
				netSpan.textContent = ` 净${fmtWords(nw)}字`;
				lines.appendChild(netSpan);
			}
			}
				li.appendChild(head);
				li.appendChild(lines);
				li.addEventListener("click", () => onFileClick(c.path, c.ref));
				list.appendChild(li);
			}
			group.appendChild(list);
		}
		list.appendChild(group);
		groupEls.push(group);
	}
	// 初始浮顶：第一个日期（wrap 尚未插入 DOM，offsetTop 不可靠，直接用第一个日期）
	if (groupEls.length) {
		const g = groupEls[0];
		currentDay = g.dataset.day!;
		fLabel.textContent =
			`${currentDay.slice(5)}（共${g.dataset.count}` +
			(g.dataset.words !== undefined && g.dataset.words !== ""
				? ` · 净${fmtWords(Number(g.dataset.words))}字`
				: "") +
			"）";
		floatHeader.classList.toggle("vc-collapsed", !isExpanded(currentDay));
		const w0 =
			g.dataset.words !== undefined && g.dataset.words !== ""
				? Number(g.dataset.words)
				: undefined;
		floatHeader.classList.toggle("vc-day-plus", w0 !== undefined && w0 >= 0);
		floatHeader.classList.toggle("vc-day-minus", w0 !== undefined && w0 < 0);
	}
	wrap.addEventListener("scroll", updateFloat, { passive: true });
	// 渲染后立即校正一次：列表停在顶部时浮顶条会与首个日期分组标题重复，需隐藏浮顶条
	requestAnimationFrame(() => updateFloat());
	return wrap;
}

/** 发布流（六·五）：未提交清单 + 提交信息 + 暂存/提交/推送。仅 git 后端有效。 */
export function buildPublishSection(opts: {
	workingFiles: FileChange[];
	onCommit: (message: string) => Promise<void>;
	onPush: () => Promise<void>;
	canPush: boolean;
	/**
	 * 提交 / 推送前的**二次确认**（v2026.11.03，P1-3）。
	 *
	 * 为什么必须加：git commit / push 以前是「单击即执行」，没有确认、没有清单。
	 * 在真实库里工作区常有大量未提交改动，一次误点就把它们一起提交了；
	 * push 更会把这批内容上传到远端。确认框里必须写清「提交几个文件 / 提交信息 /
	 * 是否推送」，让用户看见自己将要做什么。
	 *
	 * 返回 false → 中止，不执行任何 git 命令。
	 */
	confirm?: (message: string, willPush: boolean) => Promise<boolean>;
}): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-publish";

	const title = document.createElement("h4");
	title.className = "vc-section-title";
	title.textContent = "发布（提交到 Git）";
	wrap.appendChild(title);

	if (opts.workingFiles.length === 0) {
		wrap.appendChild(buildEmptyState({ icon: "layers", text: "工作区无待提交变更", sub: "当前改动都已提交；有新编辑后再回来看。", compact: true }));
		return wrap;
	}

	const list = document.createElement("div");
	list.className = "vc-publish-list";
	for (const f of opts.workingFiles) {
		const row = document.createElement("div");
		// 状态类驱动左侧颜色条：绿=新增 / 黄=变动 / 红=删除
		row.className = "vc-file-row is-" + f.status;
		// 上下排布：标题行（状态图标 + 名称）在上，统计数字在下
		const head = row.createDiv({ cls: "vc-file-head" });
		const sym = head.createSpan({ text: statusSymbol(f.status), cls: "vc-file-status" });
		sym.style.color = statusColor(f.status);
		head.createSpan({ text: f.path, cls: "vc-file-path" });
		const lines = row.createDiv({ cls: "vc-file-lines" });
		lines.textContent =
			f.status === "deleted" ? "（已删除）" : ` +${f.addedLines} -${f.removedLines}`;
		list.appendChild(row);
	}
	wrap.appendChild(list);

	const ta = document.createElement("textarea");
	ta.className = "vc-publish-msg";
	ta.placeholder = "提交信息（如：docs: 更新周报）";
	wrap.appendChild(ta);

	const actions = document.createElement("div");
	actions.className = "vc-publish-actions";
	const commitBtn = document.createElement("button");
	commitBtn.textContent = "仅提交";
	commitBtn.addEventListener("click", async () => {
		commitBtn.disabled = true;
		try {
			const msg = ta.value.trim() || "chore: update vault";
			// 二次确认（v2026.11.03）：git 提交单击即执行 → 未经确认直接改写用户的 git 历史
			if (opts.confirm && !(await opts.confirm(msg, false))) return;
			await opts.onCommit(msg);
		} finally {
			commitBtn.disabled = false;
		}
	});
	const pushBtn = document.createElement("button");
	pushBtn.textContent = "提交并推送";
	pushBtn.addEventListener("click", async () => {
		pushBtn.disabled = true;
		try {
			const msg = ta.value.trim() || "chore: update vault";
			// 推送的确认要单独说明「会上传到远端」
			if (opts.confirm && !(await opts.confirm(msg, true))) return;
			await opts.onCommit(msg);
			if (opts.canPush) await opts.onPush();
		} finally {
			pushBtn.disabled = false;
		}
	});
	actions.appendChild(commitBtn);
	if (opts.canPush) actions.appendChild(pushBtn);
	wrap.appendChild(actions);
	return wrap;
}

/**
 * 通用卡片容器：标题栏（图标 + 名称 + 右侧操作区）+ 内容区。
 * 统一 Obsidian 原生观感：圆角、secondary 底、描边、轻投影。
 */
export interface CardOptions {
	icon?: string;
	title: string;
	/** 标题下一行小字说明（2026-12-05 · p5 定稿档）：不传则 DOM 与原来完全一致。 */
	sub?: string;
	content: HTMLElement;
	actions?: HTMLElement[];
	onClick?: () => void; // 可点击下钻（如字数卡片）
	active?: boolean; // 当前是否处于该筛选态，高亮
	cls?: string; // 附加到卡片容器的类（如 vc-card-noclip，用于让内部 sticky 吸顶到面板）
}
export function buildCard(opts: CardOptions): HTMLElement {
	const card = document.createElement("div");
	card.className =
		"vc-card" +
		(opts.active ? " is-active" : "") +
		(opts.onClick ? " vc-card-clickable" : "") +
		(opts.cls ? " " + opts.cls : "");

	const head = card.createEl("div", { cls: "vc-card-head" });
	if (opts.icon) {
		const ico = head.createEl("span", { cls: "vc-card-icon" });
		setIcon(ico, opts.icon);
		// 2026-11-23：多处卡片传的是 emoji（📁/🏷️），而 setIcon 只认 lucide 图标名，
		// 静默失败后 .vc-card-icon 变成一颗"什么都没有的灰色圆按钮"（用户实测截图）。
		// 没画出 SVG 就把原字符串当文字显示，emoji 本身就是图标。
		const svg = ico.querySelector("svg");
		if (!svg || svg.children.length === 0) ico.textContent = opts.icon;
	}
	if (opts.sub) {
		// 有副标题时把「标题 + 小字」收进一个纵向块，标题本身的 class 不变（既有选择器照旧命中）
		const titles = head.createEl("div", { cls: "vc-card-titles" });
		titles.createEl("span", { cls: "vc-card-title", text: opts.title });
		titles.createEl("span", { cls: "vc-card-sub", text: opts.sub });
	} else {
		head.createEl("span", { cls: "vc-card-title", text: opts.title });
	}
	if (opts.actions && opts.actions.length) {
		const actions = head.createEl("div", { cls: "vc-card-actions" });
		opts.actions.forEach((a) => actions.appendChild(a));
	}

	const body = card.createEl("div", { cls: "vc-card-body" });
	// 空态占位：content 无实质内容时给一个带最小高度的「暂无数据」提示，
	// 避免多个空卡标题堆叠挤在一起（如阅读画像依赖借阅日期的模块在缺日期时显空白）。
	const hasContent =
		opts.content.childElementCount > 0 || (opts.content.textContent ?? "").trim().length > 0;
	if (hasContent) {
		body.appendChild(opts.content);
	} else {
		const empty = document.createElement("div");
		empty.textContent = "暂无数据";
		empty.style.setProperty("padding", "16px");
		empty.style.setProperty("text-align", "center", "important");
		empty.style.setProperty("color", "var(--text-muted)", "important");
		empty.style.setProperty("font-size", "13px", "important");
		empty.style.setProperty("min-height", "48px");
		empty.style.setProperty("display", "flex");
		empty.style.setProperty("align-items", "center");
		empty.style.setProperty("justify-content", "center");
		body.appendChild(empty);
	}

	if (opts.onClick) card.addEventListener("click", opts.onClick);

	return card;
}

/**
 * 本月双折线趋势图（纯 SVG 手绘，不依赖外部图表库）。
 * 🟢 增长线 = 当日新增文件数 / 净增字数
 * 🔴 减少线 = 当日删除文件数 / 净减字数
 * 两线之间填充「净变化面积」带；悬浮显示当日 新增/删除/净；点击某天下钻日报表。
 * 数据完全派生自现有 entries（added/deleted 或净字数），无需改后端。
 */
export function buildTrendChart(
	entries: DayEntry[],
	changes: FileChange[],
	month: string,
	mode: "count" | "words",
	onDayClick: (day: string) => void,
	// 日均目标（仅字数模式绘制）：月目标 ÷ 当月天数，画一条虚线参考线，
	// 直观看出哪些天"跑赢日均目标"。无 AI 智能化功能之一。
	goalPerDay?: number,
): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-trend-chart";

	const [year, m] = month.split("-").map(Number);
	const daysInMonth = new Date(year, m, 0).getDate();

	const byDate = new Map<string, DayEntry>();
	for (const e of entries) byDate.set(e.date, e);

	// 字数模式：按日聚合变更文件净字数（新增为正、删除为负取绝对值）
	const wordsByDay = new Map<string, { grow: number; drop: number }>();
	for (const c of changes) {
		const day = c.timestamp.slice(0, 10);
		const nw = c.netWords ?? 0;
		const o = wordsByDay.get(day) ?? { grow: 0, drop: 0 };
		if (nw >= 0) o.grow += nw;
		else o.drop += -nw;
		wordsByDay.set(day, o);
	}

	const growth: number[] = [];
	const decrease: number[] = [];
	const net: number[] = [];
	for (let d = 1; d <= daysInMonth; d++) {
		const key = `${month}-${String(d).padStart(2, "0")}`;
		const e = byDate.get(key);
		let g = 0;
		let dec = 0;
		if (e) {
			if (mode === "count") {
				g = e.added;
				dec = e.deleted;
			} else {
				const w = wordsByDay.get(key);
				g = w?.grow ?? 0;
				dec = w?.drop ?? 0;
			}
		}
		growth.push(g);
		decrease.push(dec);
		net.push(g - dec);
	}

	// 视口尺寸：桌面 680×220（宽扁，细节丰富）；窄屏改用 340×160 的「贴近容器宽高比」视口。
	// 血案：窄屏原先沿用 680×220 + preserveAspectRatio="slice"，会把左右两侧**直接裁掉**
	// （移动端只看到月中十几天，1 号与月末全丢，X 轴刻度从 6 开始而不是 1）；再叠加
	// 「纵轴量程 maxV 取全月最大值」，被裁掉的正是有数据的日子 → 可见区间折线全贴着基线，
	// 卡片中间就出现一大片空白。改为按容器宽高比设视口 + meet：全月完整可见，文字也几乎不缩放。
	const isNarrow = window.innerWidth <= 640;
	const W = isNarrow ? 340 : 680;
	const H = isNarrow ? 160 : 220;
	const padL = 34;
	const padR = 10;
	// 移动端检测：窄屏时减少上下留白，让图表内容更饱满
	const padT = isNarrow ? 8 : 12;
	const padB = isNarrow ? 18 : 24;
	const plotW = W - padL - padR;
	const plotH = H - padT - padB;
	const dayW = plotW / daysInMonth;
	// 字数模式下把日均目标纳入纵轴量程，确保目标线始终可见
	const goalV = mode === "words" && goalPerDay && goalPerDay > 0 ? goalPerDay : 0;
	const maxV = Math.max(1, ...growth, ...decrease, goalV);
	const yOf = (v: number) => padT + plotH * (1 - v / maxV);
	const xOf = (i: number) => padL + dayW * (i + 0.5);

	const svg = svgEl("svg", {
		viewBox: `0 0 ${W} ${H}`,
		class: "vc-trend-svg",
		// 视口已按容器宽高比设定 → 一律 meet 等比缩放，不做任何裁剪
		preserveAspectRatio: "xMidYMid meet",
	});
	// 锁住宽高比：内联高度 = 视口高度。CSS 里移动端那两条固定 height 是旧方案的遗留，
	// 内联（无 important）优先级更高，且不会阻断 @media 里其它属性的覆写。
	if (isNarrow) svg.style.height = `${H}px`;

	// 渐变定义：净变化面积带用纵向渐变（上浓下淡），线条更柔和立体
	const defs = svgEl("defs");
	const bandGrad = svgEl("linearGradient", { id: "vcTrendBand", x1: 0, y1: 0, x2: 0, y2: 1 });
	const sTop = svgEl("stop", {
		offset: "0%",
		"stop-color": "var(--interactive-accent)",
		"stop-opacity": 0.32,
	});
	const sBot = svgEl("stop", {
		offset: "100%",
		"stop-color": "var(--interactive-accent)",
		"stop-opacity": 0.02,
	});
	bandGrad.append(sTop, sBot);
	defs.append(bandGrad);
	svg.append(defs);

	// 横向网格 + Y 轴刻度
	drawHGrid(svg, { maxV, x1: padL, x2: W - padR, yOf });

	// 日均目标虚线（仅字数模式）：月目标 ÷ 当月天数，跑赢它的日子达标
	if (goalV > 0) {
		const gy = yOf(goalV);
		svg.appendChild(
			svgEl("line", { x1: padL, x2: W - padR, y1: gy, y2: gy, class: "vc-trend-goal" }),
		);
		svg.appendChild(
			svgEl(
				"text",
				{ x: W - padR - 2, y: gy - 4, class: "vc-trend-goal-lbl", "text-anchor": "end" },
				`日均目标 ${fmtCount(Math.round(goalV))}`,
			),
		);
	}

	// 净变化面积带（两折线之间的区域）
	const gp = growth.map((v, i) => `${xOf(i)},${yOf(v)}`);
	const dp = decrease.map((v, i) => `${xOf(i)},${yOf(v)}`).reverse();
	svg.appendChild(
		svgEl("polygon", { points: [...gp, ...dp].join(" "), class: "vc-trend-band" }),
	);

	// 增长线 / 减少线
	const pts = (arr: number[]) => arr.map((v, i) => `${xOf(i)},${yOf(v)}`).join(" ");
	svg.appendChild(
		svgEl("polyline", { points: pts(growth), class: "vc-trend-line vc-trend-grow" }),
	);
	svg.appendChild(
		svgEl("polyline", { points: pts(decrease), class: "vc-trend-line vc-trend-drop" }),
	);

	// 每日命中区 + 数据点 + 悬浮提示
	for (let i = 0; i < daysInMonth; i++) {
		const d = i + 1;
		const key = `${month}-${String(d).padStart(2, "0")}`;
		const x = xOf(i);
		const rect = svgEl("rect", {
			x: x - dayW / 2,
			y: padT,
			width: dayW,
			height: plotH,
			class: "vc-trend-hit",
		});
		rect.addEventListener("click", () => {
			// 高亮当前被下钻的日期点（琥珀脉冲），清除上一次选中
			svg.querySelectorAll(".vc-trend-dot.is-picked")
				.forEach((n) => n.classList.remove("is-picked"));
			if (growth[i] > 0)
				svg.querySelector(`.vc-trend-grow[data-d="${i}"]`)?.classList.add("is-picked");
			if (decrease[i] > 0)
				svg.querySelector(`.vc-trend-drop[data-d="${i}"]`)?.classList.add("is-picked");
			onDayClick(key);
		});
		setTooltip(rect as unknown as HTMLElement, `${d}日\n新增 ${growth[i]} · 删除 ${decrease[i]} · 净 ${net[i]}`);
		svg.appendChild(rect);
		if (growth[i] > 0) {
			svg.appendChild(
				svgEl("circle", { cx: x, cy: yOf(growth[i]), r: 2.5, class: "vc-trend-dot vc-trend-grow", "data-d": i }),
			);
		}
		if (decrease[i] > 0) {
			svg.appendChild(
				svgEl("circle", { cx: x, cy: yOf(decrease[i]), r: 2.5, class: "vc-trend-dot vc-trend-drop", "data-d": i }),
			);
		}
	}

	// X 轴标签（约每 5 天）
	for (let d = 1; d <= daysInMonth; d++) {
		if (d % 5 === 1 || d === daysInMonth) {
			svg.appendChild(
				svgEl(
					"text",
					{ x: xOf(d - 1), y: H - 8, class: "vc-trend-axis", "text-anchor": "middle" },
					String(d),
				),
			);
		}
	}

	wrap.appendChild(svg);

	const legend = document.createElement("div");
	legend.className = "vc-trend-legend";
	const leg = (cls: string, label: string) => {
		const s = document.createElement("span");
		s.className = cls;
		s.textContent = label;
		legend.appendChild(s);
	};
	leg("vc-leg-grow", "● 增长");
	leg("vc-leg-drop", "● 减少");
	leg("vc-leg-net", "■ 净变化");
	wrap.appendChild(legend);

	return wrap;
}

/**
 * 记账台账式「日报表」：月份 → 日均增加/减少 → 逐日行（日期 / 增加 / 减少 / 结余）→ 汇总。
 * 三列数值（增加 / 减少 / 结余）均同时给出「文件数量」与「字数」两项：
 *   - 增加：当日新增文件数 + 新增字数（绿色）
 *   - 减少：当日删除文件数 + 删除字数（红色）
 *   - 结余：本月累计净文件数 + 累计净字数（台账式 running balance，按正负取绿/红）
 * 仅列出有变动的日，按日期升序；汇总行为全月合计。字数一律斜体以便与文件数区分。
 * 行可点击下钻 dayFilter（再次点击取消）；dayFilter 命中的行高亮。
 *
 * @param dayAddedWords   按天累计的「新增字数」（调用方按 netWords>=0 聚合）
 * @param dayDeletedWords 按天累计的「删除字数」（调用方按 netWords<0 聚合）
 */
export function buildDailyReportCard(
	entries: DayEntry[],
	dayAddedWords: Map<string, number>,
	dayDeletedWords: Map<string, number>,
	month: string,
	dayFilter?: string,
	onDayClick?: (day?: string) => void,
): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-report";

	const [y, m] = month.split("-").map(Number);
	wrap.createEl("div", { cls: "vc-report-month", text: `${y} 年 ${m} 月` });

	const days = entries
		.filter(
			(e) =>
				e.totalChanges > 0 ||
				(dayAddedWords.get(e.date) ?? 0) > 0 ||
				(dayDeletedWords.get(e.date) ?? 0) > 0,
		)
		.sort((a, b) => a.date.localeCompare(b.date));

	let totalAdded = 0;
	let totalDeleted = 0;
	let totalAddedWords = 0;
	let totalDeletedWords = 0;
	for (const e of days) {
		totalAdded += Number.isFinite(e.added) ? e.added : 0;
		totalDeleted += Number.isFinite(e.deleted) ? e.deleted : 0;
		totalAddedWords += dayAddedWords.get(e.date) ?? 0;
		totalDeletedWords += dayDeletedWords.get(e.date) ?? 0;
	}
	const activeDays = days.length || 1;
	const avg = (n: number) => (n / activeDays).toFixed(1);
	const signed = (n: number) => (n >= 0 ? `+${n}` : `${n}`);

	// 日均增加 / 日均减少 概览
	const avgRow = wrap.createEl("div", { cls: "vc-report-avg" });
	const addB = createEl("b", { cls: "vc-rep-add", text: `+${avg(totalAdded)}` });
	const delB = createEl("b", { cls: "vc-rep-del", text: `-${avg(totalDeleted)}` });
	avgRow.append("日均增加 ", addB, " 文件 · 日均减少 ", delB, " 文件");

	if (days.length === 0) {
		wrap.appendChild(buildEmptyState({ icon: "layers", text: "本月暂无变更" }));
		return wrap;
	}

	// 单元格：文件数 + 斜体字数，整格统一着色（kind 决定配色）
	const cell = (
		tr: HTMLElement,
		files: number,
		words: number,
		kind: "add" | "del" | "bal",
	) => {
		const td = tr.createEl("td");
		// 增加 / 减少：文件数与字数都为 0 时整格留空（保留列结构、不删列，避免行错位）。
		// 例如「增加1、减少0」→ 减少列空白，只显示增加。结余为累计余额，始终显示。
		if ((kind === "add" || kind === "del") && files === 0 && words === 0) {
			return;
		}
		const colorCls =
			kind === "add"
				? "vc-rep-add"
				: kind === "del"
					? "vc-rep-del"
					: (files >= 0 ? "vc-rep-add" : "vc-rep-del");
		td.addClass(colorCls);
		const cellBox = td.createEl("div", { cls: "vc-rep-cell" });
		// 增加/减少列：文件数为 0（如当天仅已有文件字数变动、无新增/删除文件）时
		// 不再显示「+0」，只显示字数；字数为 0 时同理只显示文件数。结余列始终双显。
		const showFiles = kind === "bal" || files !== 0;
		const showWords = kind === "bal" || words !== 0;
		if (showFiles) {
			cellBox.createSpan({ cls: "vc-rep-files", text: signed(files) });
		}
		if (showWords) {
			const wText = words >= 0 ? `+${fmtCount(words)}` : fmtCount(words);
			cellBox.createSpan({
				cls: "vc-rep-words",
				text: wText,
			});
		}
	};

	const table = wrap.createEl("table", { cls: "vc-report-table" });
	const thead = table.createEl("thead");
	const htr = thead.createEl("tr");
	for (const h of ["日期", "增加", "减少", "结余"]) {
		thead.createEl("th", { text: h });
	}

	const tbody = table.createEl("tbody");
	let runFiles = 0;
	let runWords = 0;
	for (const e of days) {
		const tr = tbody.createEl("tr");
		if (dayFilter === e.date) tr.addClass("vc-report-active");
		if (onDayClick) {
			tr.addClass("vc-report-row-clickable");
			tr.addEventListener("click", () =>
				onDayClick(dayFilter === e.date ? undefined : e.date),
			);
		}
		const aw = dayAddedWords.get(e.date) ?? 0;
		const dw = dayDeletedWords.get(e.date) ?? 0;
		runFiles += e.added - e.deleted;
		runWords += aw - dw;

		const d = tr.createEl("td", { cls: "vc-report-date" });
		d.textContent = e.date.slice(5);
		cell(tr, e.added, aw, "add");
		cell(tr, -e.deleted, -dw, "del");
		cell(tr, runFiles, runWords, "bal");
	}

	const tfoot = table.createEl("tfoot");
	const ftr = tfoot.createEl("tr");
	const f0 = ftr.createEl("td", { cls: "vc-report-sum-label" });
	f0.textContent = "汇总";
	cell(ftr, totalAdded, totalAddedWords, "add");
	cell(ftr, -totalDeleted, -totalDeletedWords, "del");
	cell(ftr, totalAdded - totalDeleted, totalAddedWords - totalDeletedWords, "bal");

	return wrap;
}

// ——— 写作画像卡（2.0 看板新增）———
// 左：画像指标（净字数 / 活跃天数 / 最长连续 / 增删）+ 时段分布 + 文件类型分布
// 右：目标进度环（纯 SVG，stroke-dasharray 实现，不引图表库）

function fmtInt(n: number): string {
	return n.toLocaleString("en-US");
}
function fmtShort(n: number): string {
	if (Math.abs(n) >= 10000) return (n / 10000).toFixed(1) + "w";
	return fmtInt(n);
}

export function buildWritingProfile(
	entries: DayEntry[],
	changes: FileChange[],
	month: string,
	goalWord: number,
	goalFile = 0,
	prevChanges: FileChange[] = [],
	prev2Changes: FileChange[] = [],
	keywordDrift: KeywordDrift | null = null,
): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-wprofile";

	const netWords = sumNet(changes);
	const addedFiles = changes.filter((c) => c.status === "added").length;
	const delFiles = changes.filter((c) => c.status === "deleted").length;

	const activeDays = entries.filter((e) => e.totalChanges > 0).length;
	const [yy, mm] = month.split("-").map(Number);
	const daysInMonth = new Date(yy, mm, 0).getDate();
	const activePct = daysInMonth ? Math.round((activeDays / daysInMonth) * 100) : 0;

	// 本月内最长连续写作天数
	const activeSet = new Set(
		entries.filter((e) => e.totalChanges > 0).map((e) => e.date),
	);
	let streak = 0;
	let maxStreak = 0;
	for (let d = 1; d <= daysInMonth; d++) {
		const date = `${month}-${String(d).padStart(2, "0")}`;
		if (activeSet.has(date)) {
			streak++;
			maxStreak = Math.max(maxStreak, streak);
		} else {
			streak = 0;
		}
	}

	// 时段分布（夜 0-5 / 早 6-11 / 中 12-17 / 晚 18-23）
	const buckets = [0, 0, 0, 0];
	// 小时级直方图：用于最佳写作时段预测（峰值小时）
	const hourHist = new Array(24).fill(0);
	for (const c of changes) {
		const ts = c.timestamp.includes("T")
			? c.timestamp
			: c.timestamp.replace(" ", "T");
		const h = new Date(ts).getHours();
		if (h < 6) buckets[0]++;
		else if (h < 12) buckets[1]++;
		else if (h < 18) buckets[2]++;
		else buckets[3]++;
		if (h >= 0 && h < 24) hourHist[h]++;
	}
	const bucketMax = Math.max(1, ...buckets);
	const bucketLabels = ["夜", "早", "中", "晚"];

	// 文件类型分布（Markdown / 其他）
	let md = 0;
	let other = 0;
	for (const c of changes) {
		if (c.path.toLowerCase().endsWith(".md")) md++;
		else other++;
	}
	const typeTotal = Math.max(1, md + other);

	// —— 左：画像指标 ——
	const left = document.createElement("div");
	left.className = "vc-wprofile-left";

	const metrics = left.createDiv({ cls: "vc-wprofile-metrics" });
	const metric = (value: string, label: string, cls = "") => {
		const m = metrics.createDiv({ cls: "vc-wmetric" + (cls ? " " + cls : "") });
		m.createDiv({ cls: "vc-wmetric-val", text: value });
		m.createDiv({ cls: "vc-wmetric-lbl", text: label });
	};
	metric(fmtInt(netWords), "净字数", netWords < 0 ? "is-del" : "is-add");
	metric(`${activeDays}/${daysInMonth}`, "活跃天数");
	metric(`${maxStreak}`, "最长连续");
	// 增/删文件：仅展示非 0 的一侧，例如只增不删 → 「新5」，只删不增 → 「删3」
	const fileParts: string[] = [];
	if (addedFiles > 0) fileParts.push(`新${addedFiles}`);
	if (delFiles > 0) fileParts.push(`删${delFiles}`);
	metric(fileParts.length ? fileParts.join("·") : "0", "增/删文件");
	// 活跃占比小注
	const pctNote = left.createDiv({ cls: "vc-wprofile-pct" });
	pctNote.textContent = `本月活跃 ${activePct}%`;

	// 时段分布
	left.appendChild(subHead("clock", "时段分布"));
	const timeRow = left.createDiv({ cls: "vc-wprofile-bars" });
	buckets.forEach((b, i) => {
		const col = timeRow.createDiv({ cls: "vc-wbar-col" });
		col.createDiv({ cls: "vc-wbar-val", text: String(b) });
		const track = col.createDiv({ cls: "vc-wbar-track" });
		const bar = track.createDiv({ cls: "vc-wbar" });
		bar.style.height = `${Math.round((b / bucketMax) * 100)}%`;
		bar.title = `${bucketLabels[i]}：${b} 次变更`;
		col.createDiv({ cls: "vc-wbar-lbl", text: bucketLabels[i] });
	});
	// 最佳写作时段预测（基于小时级峰值）
	left.appendChild(buildPeakTimeHint(hourHist, changes.length));

	// 类型分布
	left.appendChild(subHead("file-type-2", "文件类型"));
	// BX-04：只有**一类**文件时，条形图恒为满格单色 —— 等于没有信息，只会让人以为「是不是画错了」。
	// 这种情况直接降级成一句文字（Markdown 全是 / 其他全是），只有两类并存时才画分段条。
	if (other === 0 || md === 0) {
		left.createDiv({
			cls: "vc-wprofile-type-single",
			text:
				other === 0
					? `全部为 Markdown（${md} 个）`
					: `全部为其他格式（${other} 个）`,
		});
	} else {
		const typeRow = left.createDiv({ cls: "vc-wprofile-type" });
		const mdSeg = typeRow.createDiv({ cls: "vc-wtype-seg is-md" });
		mdSeg.style.width = `${(md / typeTotal) * 100}%`;
		mdSeg.title = `Markdown：${md}`;
		const otherSeg = typeRow.createDiv({ cls: "vc-wtype-seg is-other" });
		otherSeg.style.width = `${(other / typeTotal) * 100}%`;
		otherSeg.title = `其他：${other}`;
		left.createDiv({
			cls: "vc-wprofile-type-cap",
			text: `Markdown ${md} · 其他 ${other}`,
		});
	}

	// 主题漂移检测（本月 vs 上月文件夹重心变化）
	left.appendChild(
		buildDriftHint(changes, prevChanges, prev2Changes, keywordDrift),
	);

	wrap.appendChild(left);

	// —— 右：月度目标（BH-04：删掉「达成」进度环，改为纯文本）——
	// 原实现是一个 SVG 目标进度环：比例只有几个百分点时弧细到看不见、被当成一整圈灰环；
	// 未设目标时 goalVal 兜底成 1 还会把 pct 顶到 1 误显示「达成」（见 BX-02）。
	// 用户 2026-10-27 验收明确要求删环（BH-04）。这里改成一行纯文本进度：
	// 信息还在（当前 / 目标 / 百分比），但不再占一整块、也不会误导。
	const useFileGoal = goalFile > 0 && goalWord <= 0;
	const hasGoal = useFileGoal || goalWord > 0;
	const goalVal = useFileGoal ? goalFile : Math.max(1, goalWord);
	const ringMetric = useFileGoal ? addedFiles : netWords;
	const pct = hasGoal ? Math.max(0, Math.min(1, ringMetric / goalVal)) : 0;
	const goalWrap = document.createElement("div");
	goalWrap.className = "vc-wprofile-right vc-wprofile-goal";
	goalWrap.appendChild(subHead("target", "月度目标"));
	if (!hasGoal) {
		goalWrap.createDiv({
			cls: "vc-wprofile-goal-note",
			text: "未设目标 · 可在设置里填月度目标",
		});
	} else {
		goalWrap.createDiv({
			cls: "vc-wprofile-goal-val",
			text: useFileGoal
				? `${addedFiles} / ${goalFile} 个新增文件`
				: `${fmtShort(netWords)} / ${fmtShort(goalWord)} 字`,
		});
		goalWrap.createDiv({
			cls: "vc-wprofile-goal-pct",
			text: `${Math.round(pct * 100)}%`,
		});
	}
	wrap.appendChild(goalWrap);

	return wrap;
}

// ——— 写作画像升级：最佳时段预测 + 主题漂移 ———

/** 取文件顶层文件夹（用于主题漂移检测）。无目录则返回「(根)」。导出供看板下钻复用。 */
export function topFolder(path: string): string {
	const norm = path.replace(/\\/g, "/");
	const i = norm.lastIndexOf("/");
	return i >= 0 ? norm.slice(0, i) : "(根)";
}

/** 统计各顶层文件夹的变更占比（返回 folder→count）。 */
function folderShare(changes: FileChange[]): Map<string, number> {
	const m = new Map<string, number>();
	for (const c of changes) {
		const f = topFolder(c.path);
		m.set(f, (m.get(f) ?? 0) + 1);
	}
	return m;
}

/** 最佳写作时段预测：从小时级直方图找峰值区间，给出建议文本。 */
function buildPeakTimeHint(hourHist: number[], total: number): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-wprofile-peak";
	if (total === 0) {
		wrap.textContent = "尚无足够数据预测写作时段";
		return wrap;
	}
	// 找峰值小时
	let peak = 0;
	for (let h = 1; h < 24; h++) if (hourHist[h] > hourHist[peak]) peak = h;
	// 以峰值小时为中心，取 ±2 小时为高产窗口
	const winStart = Math.max(0, peak - 2);
	const winEnd = Math.min(23, peak + 2);
	let winCount = 0;
	for (let h = winStart; h <= winEnd; h++) winCount += hourHist[h];
	const winPct = Math.round((winCount / total) * 100);
	const pad = (h: number) => String(h).padStart(2, "0");
	wrap.innerHTML =
		`<span class="vc-peak-dot"></span>` +
		`最佳时段 <b>${pad(winStart)}:00–${pad(winEnd + 1)}:00</b>` +
		` · 占 <b>${winPct}%</b> 变更`;
	const tip = document.createElement("div");
	tip.className = "vc-wprofile-peak-tip";
	tip.textContent = `建议在 ${pad(winStart)}:00 前后固定写作，高产时段更易进入心流`;
	wrap.appendChild(tip);
	return wrap;
}

/** VC-R3 关键词维度：一句话补在文件夹漂移下方；无数据显示「—」不伪造。 */
function appendKeywordDrift(wrap: HTMLElement, drift: KeywordDrift | null): void {
	const line = wrap.createDiv({ cls: "vc-drift-keywords" });
	if (!drift || (!drift.up && !drift.down)) {
		line.textContent = "关键词重心 —（暂无足够的标签数据）";
		return;
	}
	const parts: string[] = ["关键词重心"];
	if (drift.up) parts.push(`↑ ${drift.up.key} +${drift.up.pp}%`);
	if (drift.down) parts.push(`↓ ${drift.down.key} ${drift.down.pp}%`);
	parts.push(`（${drift.keywordCount} 个关键词）`);
	line.textContent = parts.join(" · ");
}

/**
 * 主题漂移检测：比较本月与上月（及上上月）顶层文件夹重心变化。
 * 找出占比上升最大 / 下降最大的文件夹，生成一句漂移描述。
 */
function buildDriftHint(
	cur: FileChange[],
	prev: FileChange[],
	prev2: FileChange[],
	keywordDrift: KeywordDrift | null = null,
): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-wprofile-drift";
	wrap.appendChild(subHead("compass", "主题漂移"));

	const curShare = folderShare(cur);
	const prevShare = prev.length ? folderShare(prev) : null;
	const prev2Share = prev2.length ? folderShare(prev2) : null;

	if (!prevShare) {
		const note = wrap.createDiv({ cls: "vc-drift-note" });
		note.textContent = "暂无上月数据，积累一个月后可检测主题重心变化";
		appendKeywordDrift(wrap, keywordDrift);
		return wrap;
	}

	const curTotal = cur.length || 1;
	const prevTotal = prev.length || 1;
	// 各文件夹本月/上月占比差值
	const folders = new Set([...curShare.keys(), ...prevShare.keys()]);
	let upF = "";
	let upD = -1;
	let downF = "";
	let downD = 1;
	for (const f of folders) {
		const curP = ((curShare.get(f) ?? 0) / curTotal) * 100;
		const prevP = ((prevShare.get(f) ?? 0) / prevTotal) * 100;
		const d = curP - prevP;
		if (d > upD) {
			upD = d;
			upF = f;
		}
		if (d < downD) {
			downD = d;
			downF = f;
		}
	}
	// 与上上月对比，判断漂移方向是否持续
	let trend = "";
	if (prev2Share && prev2Share.size) {
		const p2Total = prev2.length || 1;
		const p2P = ((prev2Share.get(upF) ?? 0) / p2Total) * 100;
		const curP = ((curShare.get(upF) ?? 0) / curTotal) * 100;
		if (curP > p2P) trend = "（持续）";
		else if (curP < p2P) trend = "（回落）";
	}

	const driftBody = wrap.createDiv({ cls: "vc-drift-body" });
	if (upD <= 1 && downD >= -1) {
		const stable = driftBody.createDiv({ cls: "vc-drift-stable" });
		stable.textContent = "主题重心稳定，无明显漂移";
		appendKeywordDrift(wrap, keywordDrift);
		return wrap;
	}
	const parts: HTMLElement[] = [];
	if (upF && upD > 1) {
		const span = driftBody.createSpan({ cls: "vc-drift-up" });
		span.append(`↑ ${upF} +${upD.toFixed(0)}%`, trend);
		parts.push(span);
	}
	if (downF && downD < -1) {
		const span = driftBody.createSpan({ cls: "vc-drift-down" });
		span.textContent = `↓ ${downF} ${downD.toFixed(0)}%`;
		parts.push(span);
	}
	// 用 textContent/createSpan 拼接，避免 innerHTML 注入用户文件夹名（XSS 红线）

	// 本月文件夹占比迷你条形图（直观展示当前主题重心）
	const bars = wrap.createDiv({ cls: "vc-drift-bars" });
	const sorted = [...curShare.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
	for (const [f, n] of sorted) {
		const row = bars.createDiv({ cls: "vc-drift-bar-row" });
		row.dataset.folder = f; // 供看板层点击下钻到该文件夹变动列表
		const lbl = row.createDiv({ cls: "vc-drift-bar-lbl", text: f });
		// BX-03：文件夹名过长会被两行截断，title 保证悬停仍能看全名
		lbl.title = f;
		const track = row.createDiv({ cls: "vc-drift-bar-track" });
		const bar = track.createDiv({ cls: "vc-drift-bar" });
		bar.style.width = `${Math.round((n / cur.length) * 100)}%`;
		bar.title = `${f}：${n} 次变更`;
		row.createDiv({ cls: "vc-drift-bar-val", text: String(n) });
	}
	appendKeywordDrift(wrap, keywordDrift);
	return wrap;
}

// ——— 看板额外模块：状态分布 / 最活跃文件 / 周活跃分布 ———

const STATUS_LABEL: Record<ChangeStatus, string> = {
	added: "新增",
	modified: "修改",
	deleted: "删除",
	renamed: "重命名",
};

/** 状态分布：新增/修改/删除/重命名 占比分段条 + 图例。点击可下钻筛选。 */
export function buildStatusDist(
	changes: FileChange[],
	onPick?: (s: ChangeStatus) => void,
): HTMLElement {
	const counts: Record<ChangeStatus, number> = {
		added: 0,
		modified: 0,
		deleted: 0,
		renamed: 0,
	};
	for (const c of changes) counts[c.status]++;
	const total =
		counts.added + counts.modified + counts.deleted + counts.renamed || 1;
	const wrap = document.createElement("div");
	wrap.className = "vc-statusdist";
	const bar = wrap.createDiv({ cls: "vc-sd-bar" });
	const seg = (s: ChangeStatus) => {
		const segEl = bar.createDiv({ cls: `vc-sd-seg is-${s}` });
		segEl.style.width = `${(counts[s] / total) * 100}%`;
		segEl.title = `${STATUS_LABEL[s]}：${counts[s]}`;
		if (onPick) {
			segEl.addClass("vc-clickable");
			segEl.addEventListener("click", () => onPick(s));
		}
	};
	seg("added");
	seg("modified");
	seg("deleted");
	seg("renamed");
	const legend = wrap.createDiv({ cls: "vc-sd-legend" });
	const item = (s: ChangeStatus) => {
		const it = legend.createEl("span", { cls: "vc-sd-item" });
		const dot = it.createSpan({ cls: "vc-sd-dot" });
		dot.style.background = STATUS_COLOR[s];
		const pct = Math.round((counts[s] / total) * 100);
		it.createSpan({ text: ` ${STATUS_LABEL[s]} ${counts[s]}（${pct}%）` });
		if (onPick) {
			it.addClass("vc-clickable");
			it.addEventListener("click", () => onPick(s));
		}
	};
	item("added");
	item("modified");
	item("deleted");
	item("renamed");
	return wrap;
}

/** 最活跃文件 Top N：按本月变更次数排序。点击打开该文件历史。 */
export function buildTopFiles(
	changes: FileChange[],
	onOpen: (path: string) => void,
	limit = 10,
	pathEvents?: Map<string, ChangelogEventType>,
	onHistory?: (path: string) => void,
): HTMLElement {
	const byPath = new Map<string, number>();
	for (const c of changes) byPath.set(c.path, (byPath.get(c.path) ?? 0) + 1);
	const ranked = Array.from(byPath.entries())
		.sort((a, b) => b[1] - a[1])
		.slice(0, limit);
	const wrap = document.createElement("div");
	wrap.className = "vc-topfiles";
	if (ranked.length === 0) {
		wrap.appendChild(buildEmptyState({ icon: "layers", text: "本月暂无变更" }));
		return wrap;
	}
	ranked.forEach(([path, count], i) => {
		const row = wrap.createEl("div", { cls: "vc-tf-row vc-clickable" });
		// 上下排布：标题行（排名 + 名称）在上，变更次数在下
		const head = row.createDiv({ cls: "vc-tf-head" });
		head.createSpan({ cls: "vc-tf-rank", text: String(i + 1) });
		// 合并 / 拆分 / 重组 徽章（若有）
		if (pathEvents?.has(path)) {
			head.appendChild(eventBadge(pathEvents.get(path)!));
		}
		const name = head.createSpan({ cls: "vc-tf-name" });
		name.textContent = path.split("/").pop() ?? path;
		name.title = path;
		const countEl = row.createDiv({ cls: "vc-tf-count" });
		countEl.textContent = `${count} 次变更`;
		row.addEventListener("click", () => onOpen(path));
		// A·版本 hover 快捷：历史对比（回滚/查看 diff），hover 行尾浮现
		if (onHistory) {
			const acts = row.createDiv({ cls: "vc-tf-actions" });
			const histBtn = acts.createEl("button", { cls: "vc-tf-hist", text: "历史" });
			histBtn.title = "查看版本历史 / 对比回滚";
			histBtn.addEventListener("click", (e) => {
				e.stopPropagation();
				onHistory(path);
			});
		}
	});
	return wrap;
}

/** 周活跃分布：按星期（日~六）统计变更次数，竖向柱状。 */
export function buildWeekdayDist(changes: FileChange[]): HTMLElement {
	const buckets = [0, 0, 0, 0, 0, 0, 0];
	for (const c of changes) {
		const ts = c.timestamp.includes("T") ? c.timestamp : c.timestamp.replace(" ", "T");
		buckets[new Date(ts).getDay()]++;
	}
	const max = Math.max(1, ...buckets);
	const labels = ["日", "一", "二", "三", "四", "五", "六"];
	const wrap = document.createElement("div");
	wrap.className = "vc-weekday";
	buckets.forEach((b, i) => {
		const col = wrap.createDiv({ cls: "vc-wd-col" });
		col.createDiv({ cls: "vc-wd-val", text: String(b) });
		const track = col.createDiv({ cls: "vc-wd-track" });
		const bar = track.createDiv({ cls: "vc-wd-bar" });
		bar.style.height = `${Math.round((b / max) * 100)}%`;
		bar.title = `周${labels[i]}：${b} 次`;
		col.createDiv({ cls: "vc-wd-lbl", text: labels[i] });
	});
	return wrap;
}

// ——— 贡献日历（2.0 升级）：GitHub 式近 12 个月贡献图 ———
// days: Map<YYYY-MM-DD, 当日变更数>；onPickDay 点击某天；selectedDay 高亮（dayFilter）

function contribParse(s: string): Date {
	const [y, m, dd] = s.split("-").map(Number);
	return new Date(y, m - 1, dd);
}
function contribLevel(total: number): number {
	if (total <= 0) return 0;
	if (total <= 2) return 1;
	if (total <= 5) return 2;
	if (total <= 9) return 3;
	return 4;
}

export function buildContribCalendar(
	days: Map<string, number>,
	onPickDay: (day: string) => void,
	selectedDay?: string,
	opts?: { focusMonth?: string; cellSize?: number; palette?: HeatColorMode },
): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-contrib";
	// 配色模式：默认蓝绿黄橙红（spectral），可选跟随 Obsidian 强调色
	wrap.classList.add(opts?.palette === "obsidian" ? "vc-palette-obsidian" : "vc-palette-spectral");

	const monthView = !!opts?.focusMonth;
	const cellSize = monthView ? opts?.cellSize ?? 18 : 11;
	wrap.style.setProperty("--vc-cell", `${cellSize}px`);

	// 月视图走独立的「正统月历」网格（见下），不走 GitHub 式「周为列」：
	// 单月只有 4~6 个周列，每列固定 18px → 宽卡片右侧必然空掉一大半（用户反馈的「浪费空间」）。
	if (monthView && opts?.focusMonth) {
		wrap.classList.add("vc-contrib--month");
		buildContribMonthGrid(wrap, opts.focusMonth, days, onPickDay, selectedDay);
		appendContribLegend(wrap);
		return wrap;
	}

	// —— 年视图：近 12 个月，GitHub 式（周为列、列内 7 天为 日一二三四五六）——
	const keys = Array.from(days.keys()).sort();
	let start: Date;
	let end: Date;
	if (keys.length) {
		start = contribParse(keys[0]);
		end = contribParse(keys[keys.length - 1]);
	} else {
		end = new Date();
		start = new Date(end);
		start.setDate(start.getDate() - 364);
	}
	start = new Date(start);
	start.setDate(start.getDate() - start.getDay()); // 回退到周日

	// 按周（列）切分
	const weeks: Date[][] = [];
	const cur = new Date(start);
	while (cur <= end) {
		const week: Date[] = [];
		for (let i = 0; i < 7; i++) {
			week.push(new Date(cur));
			cur.setDate(cur.getDate() + 1);
		}
		weeks.push(week);
	}

	const inner = document.createElement("div");
	inner.className = "vc-contrib-inner";

	// 左侧星期标签
	const wl = document.createElement("div");
	wl.className = "vc-contrib-wl";
	["日", "一", "二", "三", "四", "五", "六"].forEach((w) => {
		wl.createDiv({ cls: "vc-contrib-wl-cell", text: w });
	});
	inner.appendChild(wl);

	const main = document.createElement("div");
	main.className = "vc-contrib-main";

	// 月份标签：放在每月 1 日所在的列（GitHub 惯例），保证标签与数据列严格对齐
	const labelForCol = new Map<number, string>();
	const yearStartCols = new Set<number>();
	weeks.forEach((week, i) => {
		const d1 = week.find((d) => d.getDate() === 1);
		if (d1) {
			// 跨年：1 月标签带上年份，避免相邻年份的「1月」混淆
			labelForCol.set(
				i,
				d1.getMonth() === 0 ? `${d1.getFullYear()}年1月` : `${d1.getMonth() + 1}月`,
			);
		}
		// 含元旦的列为新年起始列，用于绘制虚线分隔
		if (week.some((d) => d.getMonth() === 0 && d.getDate() === 1)) {
			yearStartCols.add(i);
		}
	});

	const monthRow = document.createElement("div");
	monthRow.className = "vc-contrib-months";
	const cells = document.createElement("div");
	cells.className = "vc-contrib-cells";
	weeks.forEach((week, i) => {
		const mcell = monthRow.createDiv({ cls: "vc-contrib-month" });
		mcell.textContent = labelForCol.get(i) ?? "";
		if (yearStartCols.has(i)) mcell.addClass("is-year-start");

		const col = document.createElement("div");
		col.className = "vc-contrib-col";
		if (yearStartCols.has(i)) col.addClass("is-year-start");
		week.forEach((d) => {
			const key = dateKey(d);
			const total = days.get(key) ?? 0;
			const future = d > end;
			const cell = col.createDiv({ cls: "vc-contrib-cell" });
			const lvl = contribLevel(total);
			if (lvl > 0) cell.addClass(`lvl-${lvl}`);
			if (key === selectedDay) cell.addClass("is-selected");
			if (future) {
				cell.addClass("is-future");
				cell.title = `${key}（未到）`;
			} else {
				cell.title = `${key}：${total} 个变更`;
				cell.addEventListener("click", () => onPickDay(key));
			}
			col.appendChild(cell);
		});
		cells.appendChild(col);
	});
	main.appendChild(monthRow);
	main.appendChild(cells);
	inner.appendChild(main);
	wrap.appendChild(inner);

	appendContribLegend(wrap);

	return wrap;
}

/** 贡献日历图例：少 → 多 五档色块（月/年视图共用）。 */
function appendContribLegend(wrap: HTMLElement): void {
	const legend = document.createElement("div");
	legend.className = "vc-contrib-legend";
	legend.createSpan({ text: "少" });
	for (let i = 0; i <= 4; i++) {
		legend.createDiv({ cls: `vc-contrib-cell lvl-${i}` });
	}
	legend.createSpan({ text: "多" });
	wrap.appendChild(legend);
}

/**
 * 单月贡献日历：正统月历网格（星期为列、周为行，周日为第一列）。
 *
 * 为什么不用年视图那套 GitHub 式「周为列」：单月只有 4~6 个周列 × 固定 18px，
 * 卡片有多宽就空多少（宽卡片右侧直接空掉一大半）。月历网格用
 * `repeat(7, minmax(0,1fr))` 让 7 列平分卡片宽度，横向不再浪费；
 * 行数只有 5~6 行，纵向也不会像「撑满宽度的转置布局」那样暴涨（转置要 7 行）。
 * 与变动日历 / 读书日历的月历同构。
 */
function buildContribMonthGrid(
	wrap: HTMLElement,
	focusMonth: string,
	days: Map<string, number>,
	onPickDay: (day: string) => void,
	selectedDay?: string,
): void {
	const [fy, fm] = focusMonth.split("-").map(Number);

	const head = document.createElement("div");
	head.className = "vc-contrib-head";
	for (const w of ["日", "一", "二", "三", "四", "五", "六"]) {
		head.createDiv({ cls: "vc-contrib-wd", text: w });
	}
	wrap.appendChild(head);

	const grid = document.createElement("div");
	grid.className = "vc-contrib-grid";
	wrap.appendChild(grid);

	const offset = new Date(fy, fm - 1, 1).getDay(); // 周日=0
	const daysInMonth = new Date(fy, fm, 0).getDate();
	// 月初留白：占一格但不显示，保证 1 号落在正确的星期列
	for (let i = 0; i < offset; i++) {
		grid.createDiv({ cls: "vc-contrib-cell is-empty" });
	}

	const todayKey = dateKey(new Date());
	for (let d = 1; d <= daysInMonth; d++) {
		const key = dateKey(new Date(fy, fm - 1, d));
		const total = days.get(key) ?? 0;
		const cell = grid.createDiv({ cls: "vc-contrib-cell" });
		const lvl = contribLevel(total);
		if (lvl > 0) cell.addClass(`lvl-${lvl}`);
		if (key === selectedDay) cell.addClass("is-selected");
		if (key === todayKey) cell.addClass("is-today");
		cell.title = `${key}：${total} 个变更`;
		cell.addEventListener("click", () => onPickDay(key));
		cell.createSpan({ cls: "vc-contrib-num", text: String(d) });
	}

	// 月末补白：让最后一行也凑满 7 格，网格边缘保持整齐
	for (let i = offset + daysInMonth; i % 7 !== 0; i++) {
		grid.createDiv({ cls: "vc-contrib-cell is-empty" });
	}
}

// ---------- 本月小结 / 月度洞察（共享：面板 / 看板复用） ----------

export interface InsightOpts {
	streakCurrent: number;
	streakBest: number;
	net: number;
	goal: number;
	pct: number;
	/** 月度新增文件数目标（0=未设） */
	goalFile?: number;
	/** 本月已新增文件数（用于文件目标口径展示） */
	filesAdded?: number;
	/** 文件目标达成率（0–100+） */
	filePct?: number;
	topWeekday: string;
	momText: string;
	reminder?: string;
	suggestions?: { icon: string; text: string }[];
	/** 月末线性预测文案（无 AI：日均外推 + 同比），空串则不展示 */
	forecast?: string;
}

/** 本月小结卡片正文：环比、连续写作、达标进度、状态提醒、行动建议。 */
export function buildInsightContent(opts: InsightOpts): HTMLElement {
	const c = document.createElement("div");
	c.className = "vc-insight";

	const meta = c.createDiv({ cls: "vc-insight-meta" });
	if (opts.momText) meta.createSpan({ cls: "vc-insight-mom", text: opts.momText });
	meta.createSpan({
		cls: "vc-insight-streak",
		text: opts.streakCurrent > 0 ? `🔥 连续 ${opts.streakCurrent} 天` : "🌱 本周开始记录",
	});
	if (opts.goal > 0) {
		meta.createSpan({
			cls: "vc-insight-goal",
			text: `🎯 达标 ${opts.pct}%（${fmtCount(opts.net)}/${fmtCount(opts.goal)} 字）`,
		});
	}
	if (opts.goalFile && opts.goalFile > 0) {
		const fp = opts.filePct ?? 0;
		meta.createSpan({
			cls: "vc-insight-goal",
			text: `📄 新增 ${opts.filesAdded ?? 0}/${opts.goalFile} 篇（${fp}%）`,
		});
	}

	c.createDiv({
		cls: "vc-insight-line",
		text: opts.topWeekday
			? `本月最活跃的是 ${opts.topWeekday}，保持稳定节奏最重要。`
			: "本月数据还在积累中，保持稳定节奏最重要。",
	});

	// 月末线性预测（无 AI：当月日均 × 当月天数外推）
	if (opts.forecast) {
		c.createDiv({ cls: "vc-insight-line vc-insight-forecast", text: `🔮 ${opts.forecast}` });
	}

	if (opts.reminder) {
		c.createDiv({ cls: "vc-insight-reminder", text: opts.reminder });
	}

	const sugs = opts.suggestions ?? [];
	if (sugs.length) {
		const sl = c.createDiv({ cls: "vc-insight-suggest" });
		for (const s of sugs) {
			const it = sl.createDiv({ cls: "vc-insight-sug" });
			it.createSpan({ cls: "vc-insight-sug-ico" }); setEmojiIcon(it.lastElementChild as HTMLElement, s.icon);
			it.createSpan({ cls: "vc-insight-sug-txt", text: s.text });
		}
	}
	return c;
}

/** 月度状态提醒：跨月中断 / 达标进度 / 连续写作建议。 */
export function computeMonthlyReminder(
	entries: DayEntry[],
	changes: FileChange[],
	prevChanges: FileChange[],
	todayStr: string,
	isCurMonth: boolean,
): string {
	if (!entries.length) return "";
	const totals = entries.map((e) => e.totalChanges);
	const maxTotal = Math.max(...totals);
	const avg = totals.reduce((a, b) => a + b, 0) / totals.length;
	const todayEntry = entries.find((e) => e.date === todayStr);
	const activeDays = entries.filter((e) => e.totalChanges > 0).length;

	if (isCurMonth) {
		if (!todayEntry || todayEntry.totalChanges === 0) {
			if (activeDays === 0) return "这个月还没动笔，今天就从 100 字开始吧。";
			return "今天还没动笔，保持手感别让节奏断掉。";
		}
		if (maxTotal > avg * 2 && avg < 200) {
			return "写作很不均衡，试着把大爆发拆成每天的小步子。";
		}
		return "";
	}
	// 历史月
	const prevActive = prevChanges.filter((c) => (c.netWords ?? 0) !== 0).length;
	if (activeDays === 0) return "整月没有变动记录，检查一下数据是否完整。";
	if (prevActive === 0) return "相比上月这是一个全新的开始，值得回顾一下。";
	return "历史月份已封存，可回看当时的写作节奏。";
}

/** 月度行动建议：根据达标进度 / 连续天数 / 环比生成 1–2 条可执行建议。 */
export function buildMonthlySuggestions(opts: {
	entries: DayEntry[];
	net: number;
	goal: number;
	pct: number;
	goalFile?: number;
	filesAdded?: number;
	filePct?: number;
	streakCurrent: number;
	momText: string;
	todayStr: string;
	isCurMonth: boolean;
}): { icon: string; text: string }[] {
	const out: { icon: string; text: string }[] = [];
	const hasActive = opts.entries.some((e) => e.totalChanges > 0);
	const todayEntry = opts.entries.find((e) => e.date === opts.todayStr);
	const todayActive = !!todayEntry && todayEntry.totalChanges > 0;

	if (opts.isCurMonth) {
		if (!hasActive) {
			out.push({ icon: "sprout", text: "这个月还没动笔，先写 100 字热热身。" });
		} else if (!todayActive) {
			out.push({ icon: "pen-line", text: "今天还没记录，花 10 分钟补上今天的进度。" });
		} else {
			out.push({ icon: "check-circle", text: `今天已 +${fmtCount(opts.net)} 字，保持手感。` });
		}
		if (opts.streakCurrent >= 3) {
			out.push({ icon: "flame", text: `已连续 ${opts.streakCurrent} 天，今天别断。` });
		}
	} else if (hasActive) {
		out.push({ icon: "book-open", text: "历史月份已封存，可回看当时的写作节奏。" });
	} else {
		out.push({ icon: "search", text: "整月无变动，检查数据是否完整。" });
	}

	if (opts.goal > 0) {
		if (opts.pct >= 100) {
			out.push({ icon: "trophy", text: "已达成月度字数目标，了不起！" });
		} else if (opts.pct >= 70) {
			out.push({ icon: "trending-up", text: `达标 ${opts.pct}%，再加把劲就能完成。` });
		} else if (opts.pct < 30 && opts.isCurMonth) {
			out.push({
				icon: "calendar-days",
				text: `按月目标还差 ${fmtCount(opts.goal - opts.net)} 字，分散到每天更轻松。`,
			});
		}
	}
	if (opts.goalFile && opts.goalFile > 0) {
		const fp = opts.filePct ?? 0;
		const added = opts.filesAdded ?? 0;
		if (fp >= 100) {
			out.push({ icon: "book-open", text: "月度新增文件数目标已达成，多产的一月！" });
		} else if (opts.isCurMonth) {
			out.push({
				icon: "file-text",
				text: `新增文件还差 ${opts.goalFile - added} 篇，多开几个新主题试试。`,
			});
		}
	}
	return out.slice(0, 3);
}

/**
 * 运行时注入少量新增样式（变动幅度分布卡片 / 导出记录操作员 / 拆分合并模态框）。
 * 静态样式集中在 src/styles.css，但本文件体积已达数千行，为降低维护风险，
 * 这几个新模块的样式在此一次性注入到 <head>，幂等执行。
 */
export function injectVcFeatureStyles(): void {
	if (document.getElementById("vc-feature-extra-v2")) return;
	const css = `
.vc-mag-grid {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, 1fr));
	gap: 8px;
	margin-top: 4px;
}
.vc-mag-card {
	display: flex;
	flex-direction: column;
	gap: 2px;
	padding: 10px 12px;
	border-radius: var(--radius-m, 8px);
	border: 1px solid var(--background-modifier-border);
	background: var(--background-secondary);
}
.vc-mag-num { font-size: 22px; font-weight: 700; line-height: 1.1; color: var(--text-normal); font-variant-numeric: tabular-nums; }
.vc-mag-label { font-size: 12px; color: var(--text-muted); line-height: 1.3; }
.vc-mag-pct { font-size: 11px; color: var(--text-faint); }
.vc-mag-flat { grid-column: 1 / -1; font-size: 11.5px; color: var(--text-faint); padding-top: 2px; }
.vc-mag-up-big { border-left: 3px solid var(--vc-moss); background: color-mix(in srgb, var(--vc-moss) 10%, var(--background-secondary)); }
.vc-mag-up-small { border-left: 3px solid color-mix(in srgb, var(--vc-moss) 60%, var(--background-modifier-border)); }
.vc-mag-down-small { border-left: 3px solid var(--vc-amber); }
.vc-mag-down-big { border-left: 3px solid var(--vc-clay); background: color-mix(in srgb, var(--vc-clay) 10%, var(--background-secondary)); }
.vc-export-tl-op, .vc-er-op { color: var(--text-faint); }
.vc-sm { display: flex; flex-direction: column; gap: 10px; }
.vc-sm h3 { margin: 0; font-size: 16px; }
.vc-sm-info {
	display: flex; flex-direction: column; gap: 3px;
	font-size: 12.5px; color: var(--text-muted);
	padding: 8px 10px; border-radius: var(--radius-s, 6px);
	background: var(--background-secondary);
}
.vc-sm-ops { display: flex; flex-direction: column; gap: 8px; }
.vc-sm-op {
	display: flex; flex-direction: column; align-items: flex-start; gap: 2px;
	text-align: left; padding: 10px 12px;
	border-radius: var(--radius-m, 8px);
	border: 1px solid var(--background-modifier-border);
	background: var(--background-primary); cursor: pointer;
	transition: all .12s ease;
}
.vc-sm-op:hover:not(.is-disabled) { border-color: var(--vc-moss); background: color-mix(in srgb, var(--vc-moss) 8%, var(--background-primary)); }
.vc-sm-op.is-disabled { opacity: .45; cursor: not-allowed; }
.vc-sm-op-title { font-size: 14px; font-weight: 600; color: var(--text-normal); }
.vc-sm-op-desc { font-size: 11.5px; color: var(--text-muted); line-height: 1.4; }
.vc-sm-row { display: flex; align-items: center; gap: 8px; }
.vc-sm-input {
	flex: 1; padding: 6px 8px; border-radius: var(--radius-s, 4px);
	border: 1px solid var(--background-modifier-border);
	background: var(--background-secondary); color: var(--text-normal); font-size: 13px;
}
.vc-sm-preview {
	font-family: var(--font-monospace); font-size: 11.5px; line-height: 1.5;
	color: var(--text-muted); background: var(--background-secondary);
	border: 1px solid var(--background-modifier-border); border-radius: var(--radius-s, 6px);
	padding: 8px 10px; max-height: 160px; overflow: auto;
	white-space: pre-wrap; word-break: break-word;
}
.vc-sm-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 4px; }
.vc-sm-warn {
	font-size: 13px; color: var(--text-normal); line-height: 1.5;
	padding: 10px 12px; border-radius: var(--radius-s, 6px);
	background: color-mix(in srgb, var(--vc-clay) 12%, transparent);
	border: 1px solid color-mix(in srgb, var(--vc-clay) 40%, transparent);
}
.vc-sm-section {
	margin-top: 8px; font-size: 12px; font-weight: 700;
	color: var(--vc-moss); letter-spacing: .04em;
}
.vc-sm-levels { display: flex; flex-wrap: wrap; gap: 6px; }
.vc-sm-level {
	padding: 6px 14px; border-radius: var(--radius-s, 6px);
	border: 1px solid var(--background-modifier-border);
	background: var(--background-primary); color: var(--text-normal);
	cursor: pointer; font-size: 13px; font-weight: 600;
}
.vc-sm-level:hover { border-color: var(--vc-moss); background: color-mix(in srgb, var(--vc-moss) 8%, var(--background-primary)); }
.vc-sm-level.is-active {
	border-color: var(--vc-moss);
	background: color-mix(in srgb, var(--vc-moss) 16%, var(--background-primary));
}
.vc-sm-hint { font-size: 11.5px; color: var(--text-muted); line-height: 1.5; }
.vc-sm-count { font-weight: 600; color: var(--vc-clay); }
.vc-sm-back { align-self: flex-start; }
/* 「打开大纲视图」按钮：与动作列表视觉区分，强调这是"升级到大纲选择器"的入口 */
.vc-sm-jump-outline {
	align-self: flex-start; padding: 6px 12px;
	border-radius: var(--radius-s, 6px);
	border: 1px dashed color-mix(in srgb, var(--vc-moss) 55%, var(--background-modifier-border));
	background: color-mix(in srgb, var(--vc-moss) 8%, var(--background-primary));
	color: var(--text-normal); font-size: 12.5px; cursor: pointer;
}
.vc-sm-jump-outline:hover { background: color-mix(in srgb, var(--vc-moss) 16%, var(--background-primary)); }
/* ── 笔记重构弹窗：防横向溢出（2026-10-23 用户反馈"强制一行撑出 modal"）──
   弹窗宽度有限，长路径 / 长描述一律允许换行与断词，不允许把 modal 撑宽。 */
.vc-sm, .vc-sm * { min-width: 0; }
.vc-sm-op { max-width: 100%; }
.vc-sm-op-title, .vc-sm-op-desc, .vc-sm-info span, .vc-sm-section {
	white-space: normal; overflow-wrap: anywhere; word-break: break-word;
}
.vc-sm-row { flex-wrap: wrap; }
.vc-sm-input { min-width: 0; }
/* ── 大纲速览（每节字数）── */
.vc-sm-outline-wrap { display: flex; flex-direction: column; gap: 4px; }
.vc-sm-outline {
	display: flex; flex-direction: column; gap: 2px;
	max-height: 220px; overflow: auto;
	padding: 8px 10px; border-radius: var(--radius-s, 6px);
	border: 1px solid var(--background-modifier-border);
	background: var(--background-secondary);
}
.vc-sm-outline-row {
	display: flex; align-items: baseline; gap: 10px;
	font-size: 12.5px; line-height: 1.5;
}
.vc-sm-outline-text { flex: 1 1 auto; overflow-wrap: anywhere; color: var(--text-normal); }
.vc-sm-outline-words {
	flex: 0 0 auto; font-size: 11px; color: var(--text-faint);
	font-variant-numeric: tabular-nums;
}
.vc-sm-body-preview {
	max-height: 180px; overflow: auto;
	padding: 8px 10px; border-radius: var(--radius-s, 6px);
	border: 1px solid var(--background-modifier-border);
	background: var(--background-secondary);
}
.vc-sm-body-line {
	white-space: pre-wrap; overflow-wrap: anywhere;
	font-size: 12px; color: var(--text-muted); line-height: 1.5;
}
/* 看板顶部「情境提示条」：此前无任何样式（裸 div + 默认按钮）显得突兀，补胶囊观感与圆形关闭钮。 */
.vc-context-hint {
	display: flex; align-items: center; gap: 10px;
	margin: 2px 2px 10px;
	padding: 8px 12px;
	border-radius: 10px;
	font-size: 12.5px; line-height: 1.4;
	color: var(--text-normal);
	background: color-mix(in srgb, var(--vc-moss) 10%, var(--background-secondary));
	border: 1px solid color-mix(in srgb, var(--vc-moss) 30%, var(--background-modifier-border));
}
.vc-context-hint-text { flex: 1 1 auto; min-width: 0; }
.vc-context-hint-close {
	flex: 0 0 auto;
	display: inline-flex; align-items: center; justify-content: center;
	width: 22px; height: 22px; padding: 0;
	border: none; border-radius: 50%;
	background: transparent; color: var(--text-muted);
	font-size: 15px; line-height: 1; cursor: pointer;
	box-shadow: none;
}
.vc-context-hint-close:hover { background: var(--background-modifier-hover); color: var(--text-normal); }
/* 仓库笔记分析：阅读状态分布（3 卡） */
.vc-rs-cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.vc-rs-card {
	display: flex; flex-direction: column; align-items: center; gap: 2px;
	padding: 10px 6px; border-radius: 8px;
	border: 1px solid var(--background-modifier-border);
	background: var(--background-secondary);
}
.vc-rs-card.is-clickable { cursor: pointer; transition: border-color .12s ease, background .12s ease; }
.vc-rs-card.is-clickable:hover { border-color: var(--vc-moss); background: color-mix(in srgb, var(--vc-moss) 8%, var(--background-secondary)); }
.vc-rs-num { font-size: 22px; font-weight: 700; line-height: 1.1; font-variant-numeric: tabular-nums; }
.vc-rs-label { font-size: 12px; color: var(--text-muted); }
.vc-rs-card.is-unread .vc-rs-num { color: var(--text-muted); }
.vc-rs-card.is-reading .vc-rs-num { color: var(--vc-amber, var(--text-accent)); }
.vc-rs-card.is-done .vc-rs-num { color: var(--vc-moss); }
/* 仓库笔记分析：评分分布（1–6 六卡） */
.vc-rate-cards { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 6px; }
.vc-rate-card {
	display: flex; flex-direction: column; align-items: center; gap: 1px;
	padding: 8px 4px; border-radius: 8px;
	border: 1px solid var(--background-modifier-border);
	background: var(--background-secondary);
}
.vc-rate-card.is-clickable { cursor: pointer; transition: border-color .12s ease, background .12s ease; }
.vc-rate-card.is-clickable:hover { border-color: var(--vc-moss); background: color-mix(in srgb, var(--vc-moss) 8%, var(--background-secondary)); }
.vc-rate-num { font-size: 18px; font-weight: 700; line-height: 1.1; color: var(--text-normal); font-variant-numeric: tabular-nums; }
.vc-rate-label { font-size: 11px; color: var(--text-muted); }
.vc-rate-hint { font-size: 11px; margin-top: 6px; }
@media (max-width: 500px) {
	.vc-mag-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
	.vc-rate-cards { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
`;
	const el = document.createElement("style");
	el.id = "vc-feature-extra-v2";
	el.textContent = css;
	document.head.appendChild(el);
}
