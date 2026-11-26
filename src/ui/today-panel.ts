/**
 * 「今天」总入口 · 渲染（2026-11-18 初版 / 2026-11-20 增灵魂层）
 *
 * 同一个 renderTodayPanel() 同时给 Modal（全局命令唤起）和仪表盘首屏卡用，
 * 保证"入口长一个样"。
 *
 * 版式自上而下就是一天的推演，而不是一堆清单：
 *   封面（今天是谁）→ 今日一题（只做这一件，可换）→ 体温（写字/阅读/连续）
 *   → 清单（降级为备选）→ 出口（今天到此为止，看日报）。
 */
import { Notice, TFile, setIcon } from "obsidian";
import { fmtDuration } from "../core/reading-session";
import {
	aggregateToday,
	type TodayResult,
	type TodayEntry,
	type TodayFocus,
	type TodayVitals,
} from "../core/today-aggregate";
import { loadTodayInput, type TodayPlugin } from "./today-data";

/** 面板可注入的出口（测试不传就不渲染对应按钮）。 */
export interface TodayPanelOpts {
	/** 「今天到此为止」→ 打开当日日报明细。 */
	onOpenReport?: () => void;
	/** 无正文可跳的条目（阅读计划 / 收件箱）→ 打开对应视图。 */
	onOpenView?: (viewType: string) => void;
}

/** 千分位。 */
function fmtNum(n: number): string {
	const v = Math.round(n);
	return Math.abs(v) >= 1000 ? v.toLocaleString("zh-CN") : String(v);
}

/** 打开一条结果（跳转到位：有行号就带行号）。 */
function openEntry(app: any, e: TodayEntry): void {
	if (!e.path) return;
	const f = app.vault.getAbstractFileByPath(e.path);
	if (!(f instanceof TFile)) {
		new Notice("这篇笔记已不存在");
		return;
	}
	void app.workspace.getLeaf("tab").openFile(f, {
		active: true,
		eState: e.line >= 0 ? { line: e.line, ch: 0, scroll: true } : undefined,
	});
}

/** 一个动作：有正文就跳正文，没有就落到视图。 */
function activateFocus(app: any, focus: TodayFocus, opts: TodayPanelOpts): void {
	if (focus.entry.path) {
		openEntry(app, focus.entry);
		return;
	}
	if (focus.viewType && opts.onOpenView) {
		opts.onOpenView(focus.viewType);
		return;
	}
	new Notice("这个入口需要在插件视图里查看");
}

/** 封面：日期 / 星期 / 时段问候 / 一句开场。 */
function renderCover(result: TodayResult): HTMLElement {
	const box = document.createElement("div");
	box.className = "vc-today-cover";
	box.dataset.slot = result.cover.slot;

	const top = box.createDiv({ cls: "vc-today-cover-top" });
	setIcon(top.createSpan({ cls: "vc-today-cover-icon" }), result.cover.slot === "night" ? "moon" : "sun");
	top.createSpan({ cls: "vc-today-cover-date", text: result.cover.date });
	if (result.cover.weekday) top.createSpan({ cls: "vc-today-cover-weekday", text: result.cover.weekday });
	top.createSpan({ cls: "vc-today-cover-greeting", text: result.cover.greeting });

	box.createDiv({ cls: "vc-today-cover-line", text: result.cover.line });
	return box;
}

/** 今日一题：一个判断 + 依据 + 下一步；多候选时可「换一件」。 */
function renderFocus(result: TodayResult, app: any, opts: TodayPanelOpts): HTMLElement | null {
	const list = result.focusCandidates;
	if (!list.length) return null;
	let index = 0;

	const box = document.createElement("div");
	box.className = "vc-today-focus";

	const paint = () => {
		const f = list[index];
		box.empty();
		box.dataset.kind = f.kind;

		const kicker = box.createDiv({ cls: "vc-today-focus-kicker" });
		kicker.createSpan({ cls: "vc-today-focus-kicker-text", text: "今天就做这一件" });
		if (list.length > 1) {
			const swap = kicker.createEl("button", { cls: "vc-today-focus-swap", text: "换一件" });
			swap.setAttribute("aria-label", "换一件要做的事");
			swap.addEventListener("click", (ev) => {
				ev.stopPropagation();
				index = (index + 1) % list.length;
				paint();
			});
		}

		const body = box.createDiv({ cls: "vc-today-focus-body" });
		body.setAttribute("role", "button");
		body.tabIndex = 0;
		body.title = f.entry.path ? `${f.entry.path}（点击打开）` : f.entry.title;
		const main = body.createDiv({ cls: "vc-today-focus-main" });
		main.createDiv({ cls: "vc-today-focus-title", text: f.entry.title });
		main.createDiv({ cls: "vc-today-focus-reason", text: f.reason });
		body.createSpan({ cls: "vc-today-focus-cta", text: f.cta });

		const go = () => activateFocus(app, f, opts);
		body.addEventListener("click", go);
		body.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter" || ev.key === " ") {
				ev.preventDefault();
				go();
			}
		});
	};

	paint();
	return box;
}

/** 体温：今日写字 / 今日阅读 / 连续天数（无数据的格自动不出现）。 */
function renderVitals(v: TodayVitals): HTMLElement | null {
	const cells: Array<{ label: string; value: string; delta?: string; tone?: string }> = [];

	if (v.netWords > 0) {
		let delta: string | undefined;
		if (typeof v.prevNetWords === "number") {
			const d = v.netWords - v.prevNetWords;
			if (Math.abs(d) >= 20) delta = d > 0 ? `比昨天多 ${fmtNum(d)}` : `比昨天少 ${fmtNum(-d)}`;
			else delta = "和昨天差不多";
		}
		cells.push({ label: "今天写了", value: `${fmtNum(v.netWords)} 字`, delta });
	} else {
		cells.push({ label: "今天写了", value: "还没动笔", tone: "muted" });
	}

	if (v.readingSecs > 0) {
		const notes = v.readingNotes > 1 ? ` · ${v.readingNotes} 篇` : "";
		cells.push({ label: "今天读了", value: fmtDuration(v.readingSecs), delta: notes.trim() || undefined });
	} else {
		cells.push({ label: "今天读了", value: "还没读", tone: "muted" });
	}

	if (v.streak > 0) {
		cells.push({
			label: "连续写作",
			value: `${v.streak} 天`,
			delta: v.best > v.streak ? `最长 ${v.best} 天` : "正在刷新纪录",
		});
	}

	if (!cells.length) return null;
	const box = document.createElement("div");
	box.className = "vc-today-vitals";
	for (const c of cells) {
		const cell = box.createDiv({ cls: `vc-today-vital${c.tone === "muted" ? " is-muted" : ""}` });
		cell.createDiv({ cls: "vc-today-vital-value", text: c.value });
		cell.createDiv({ cls: "vc-today-vital-label", text: c.label });
		if (c.delta) cell.createDiv({ cls: "vc-today-vital-delta", text: c.delta });
	}
	return box;
}

/** 「近来」：14 天走势 + 全库坐标（第五层，把视角从此刻拉远）。 */
function renderRecent(result: TodayResult): HTMLElement | null {
	const r = result.recent;
	if (!r || !r.days.length) return null;

	const box = document.createElement("div");
	box.className = "vc-today-recent";

	const head = box.createDiv({ cls: "vc-today-recent-head" });
	setIcon(head.createSpan({ cls: "vc-today-recent-icon" }), "activity");
	head.createSpan({ cls: "vc-today-recent-title", text: "近来" });
	head.createSpan({ cls: "vc-today-recent-sub", text: r.sub });

	const body = box.createDiv({ cls: "vc-today-recent-body" });
	const spark = body.createDiv({ cls: "vc-today-spark" });
	spark.setAttribute("role", "img");
	spark.setAttribute("aria-label", `近 ${r.days.length} 天写作走势`);
	const peak = Math.max(1, ...r.days.map((d) => Math.abs(d.netWords)));
	const lastIndex = r.days.length - 1;
	r.days.forEach((d, i) => {
		const bar = spark.createDiv({ cls: "vc-today-spark-bar" });
		if (d.netWords < 0) bar.addClass("is-neg");
		if (d.netWords === 0) bar.addClass("is-flat");
		if (i === lastIndex) bar.addClass("is-today");
		bar.style.height = `${Math.max(8, Math.round((Math.abs(d.netWords) / peak) * 100))}%`;
		const dayLabel = d.day.slice(5);
		bar.title = `${dayLabel} · ${d.netWords >= 0 ? "+" : ""}${fmtNum(d.netWords)} 字${
			d.changes ? ` · ${d.changes} 处变动` : ""
		}`;
	});

	body.createDiv({ cls: "vc-today-recent-line", text: r.line });
	return box;
}

/** 清单：焦点已单独占位，这里只放"备选"。 */
function renderSections(result: TodayResult, app: any, opts: TodayPanelOpts): HTMLElement | null {
	if (!result.sections.length) return null;
	const wrap = document.createElement("div");
	wrap.className = "vc-today-sections";

	for (const sec of result.sections) {
		const box = wrap.createDiv({ cls: `vc-today-section vc-today-section-${sec.id}` });
		const h = box.createDiv({ cls: "vc-today-section-head" });
		setIcon(h.createSpan({ cls: "vc-today-section-icon" }), sec.icon);
		h.createSpan({ cls: "vc-today-section-label", text: sec.label });
		h.createSpan({ cls: "vc-today-section-count", text: String(sec.entries.length) });
		const list = box.createDiv({ cls: "vc-today-list" });
		for (const e of sec.entries) {
			const row = list.createDiv({ cls: `vc-today-row${e.urgent ? " is-urgent" : ""}` });
			row.setAttribute("role", "button");
			row.tabIndex = 0;
			row.title = e.path ? `${e.path}${e.line >= 0 ? ` 第 ${e.line + 1} 行` : ""}（点击打开）` : e.title;
			row.createSpan({ cls: `vc-today-kind vc-today-kind-${e.kind}`, text: kindIcon(e.kind) });
			const main = row.createDiv({ cls: "vc-today-row-main" });
			main.createSpan({ cls: "vc-today-row-title", text: e.title });
			main.createSpan({ cls: "vc-today-row-sub", text: e.sub });
			row.createSpan({ cls: "vc-today-badge", text: e.badge });
			const activate = () => openEntry(app, e);
			row.addEventListener("click", activate);
			row.addEventListener("keydown", (ev) => {
				if (ev.key === "Enter" || ev.key === " ") {
					ev.preventDefault();
					activate();
				}
			});
		}
	}
	return wrap;
}

/** 空态：什么都不欠的时候，别再塞清单。 */
function renderBlank(result: TodayResult): HTMLElement {
	const box = document.createElement("div");
	box.className = "vc-today-blank";
	setIcon(box.createSpan({ cls: "vc-today-blank-icon" }), "check-circle-2");
	box.createSpan({
		cls: "vc-today-blank-text",
		text: "没有逾期、没有到期，今天也没有新变动。想写就写，不想写就合上。",
	});
	return box;
}

/** 把聚合结果渲染成一个面板容器（Modal 与仪表盘共用）。 */
export function renderTodayPanel(result: TodayResult, app: any, opts: TodayPanelOpts = {}): HTMLElement {
	const root = document.createElement("div");
	root.className = "vc-today-panel";
	root.dataset.slot = result.cover.slot;

	root.appendChild(renderCover(result));

	const focusEl = renderFocus(result, app, opts);
	if (focusEl) root.appendChild(focusEl);

	const vitalsEl = renderVitals(result.vitals);
	if (vitalsEl) root.appendChild(vitalsEl);

	const recentEl = renderRecent(result);
	if (recentEl) root.appendChild(recentEl);

	if (result.empty) {
		root.appendChild(renderBlank(result));
	} else {
		const sectionsEl = renderSections(result, app, opts);
		if (sectionsEl) root.appendChild(sectionsEl);
	}

	if (opts.onOpenReport) {
		const foot = root.createDiv({ cls: "vc-today-foot" });
		const btn = foot.createEl("button", { cls: "vc-today-foot-btn", text: "今天到此为止 →" });
		btn.title = "看今天动了哪些笔记、生成今天的日报";
		btn.addEventListener("click", () => opts.onOpenReport?.());
	}

	return root;
}

function kindIcon(kind: string): string {
	switch (kind) {
		case "todo": return "☐";
		case "reading": return "◷";
		case "capture": return "↥";
		case "plan": return "◇";
		case "change": return "✎";
		case "star": return "★";
		case "bookmark": return "🔖";
		case "waypoint": return "⚑";
		default: return "·";
	}
}

/** 异步取数 + 渲染（Modal 与仪表盘都调这个）。 */
export async function buildTodayPanel(plugin: TodayPlugin, opts: TodayPanelOpts = {}): Promise<HTMLElement> {
	const input = await loadTodayInput(plugin);
	const result = aggregateToday(input, { perSection: 8 });
	return renderTodayPanel(result, plugin.app, opts);
}
