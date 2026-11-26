/**
 * 变动日历 · 本周独立图表卡片（VC-29 / VC-33，2026-11-17 重绘）
 *
 * 与日历的月/年/回廊切换解耦：数据窗口永远取「真实今天所在的自然周」，
 * 不读 CalendarView.year / month，所以切月份时图表内容不变。
 *
 * 指标口径（不新造数字，全部复用仓库既有聚合）：
 *  - 增加 / 减少字数：FileChange.netWords >= 0 归增加，< 0 取绝对值归减少；
 *    与 buildDailyReportCard 的 dayAddedWords / dayDeletedWords 完全一致。
 *  - 文件数：当日去重 path，与 change-trend.ts 的「变动文件数」一致。
 *
 * 2026-11-17 重绘原因：旧版把「增加字数」画成跨天折线，单日尖峰会形成一条巨大三角，
 * 且没有 Y 轴刻度、摘要是一行裸文字。现在改为**分组柱状 + 双 Y 轴 + 顶部统计卡**：
 * 字数走左轴（绿=增加 / 红=减少），文件数走右轴（紫=文件），每天一组三根柱，
 * 不再用跨天连线制造不存在的「趋势」暗示。
 */

import type { FileChange } from "../models";

const NS = "http://www.w3.org/2000/svg";
const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];

export interface WeekChartPoint {
	date: string; // YYYY-MM-DD
	weekday: string; // 一..日
	added: number;
	removed: number;
	files: number;
	/** 当日原始变更（供下方每日时间轴展示文件级明细；聚合口径不变）。 */
	entries: FileChange[];
}

export interface WeekChartData {
	points: WeekChartPoint[]; // 恒长 7
	rangeLabel: string; // 如 "11/9 – 11/15"
	totalAdded: number;
	totalRemoved: number;
	totalFiles: number;
	isEmpty: boolean;
}

function addDays(d: Date, n: number): Date {
	const r = new Date(d.getTime());
	r.setDate(r.getDate() + n);
	return r;
}

function dayStr(d: Date): string {
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function fmt(n: number): string {
	return Math.round(n).toLocaleString("zh-CN");
}

/**
 * 把任意变更数组折叠成本周 7 天序列。todayStr 为 YYYY-MM-DD。
 * 纯函数：不读 DOM、不读当前时间，便于护栏测试。
 */
export function gatherWeekChangeData(changes: FileChange[], todayStr: string): WeekChartData {
	const today = new Date(todayStr + "T00:00:00");
	const dow = (today.getDay() + 6) % 7; // 0 = 周一
	const mon = addDays(today, -dow);
	const dates = Array.from({ length: 7 }, (_, i) => addDays(mon, i));
	const keys = dates.map(dayStr);
	const idxOf = new Map(keys.map((k, i) => [k, i]));

	const points: WeekChartPoint[] = keys.map((date, i) => ({
		date,
		weekday: WEEKDAYS[i],
		added: 0,
		removed: 0,
		files: 0,
		entries: [],
	}));
	const pathsByDay: Set<string>[] = Array.from({ length: 7 }, () => new Set<string>());
	const weekPaths = new Set<string>();

	for (const c of changes ?? []) {
		const i = idxOf.get(String(c.timestamp ?? "").slice(0, 10));
		if (i === undefined) continue;
		const nw = c.netWords ?? 0;
		if (nw >= 0) points[i].added += nw;
		else points[i].removed += -nw;
		points[i].entries.push(c);
		if (c.path) {
			pathsByDay[i].add(c.path);
			weekPaths.add(c.path);
		}
	}
	for (let i = 0; i < 7; i++) points[i].files = pathsByDay[i].size;

	const totalAdded = points.reduce((n, p) => n + p.added, 0);
	const totalRemoved = points.reduce((n, p) => n + p.removed, 0);
	return {
		points,
		rangeLabel: `${dates[0].getMonth() + 1}/${dates[0].getDate()} – ${dates[6].getMonth() + 1}/${dates[6].getDate()}`,
		totalAdded,
		totalRemoved,
		totalFiles: weekPaths.size,
		isEmpty: totalAdded === 0 && totalRemoved === 0 && weekPaths.size === 0,
	};
}

function svgEl(tag: string, attrs: Record<string, string | number>): SVGElement {
	const el = document.createElementNS(NS, tag);
	for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
	return el;
}

/** 不用 Obsidian 的 HTMLElement.createSpan 扩展：本卡片在无 Obsidian 运行时的 DOM 测试里也要能渲染。 */
function spanEl(cls: string, text: string): HTMLSpanElement {
	const el = document.createElement("span");
	el.className = cls;
	el.textContent = text;
	return el;
}

function titled(el: SVGElement, text: string): SVGElement {
	el.appendChild(svgEl("title", {})).textContent = text;
	return el;
}

/** 顶部统计卡：把原来一行裸摘要拆成四张有层级的小卡。 */
function buildStatRow(data: WeekChartData): HTMLElement {
	const row = document.createElement("div");
	row.className = "vc-wcc-stats";
	const activeDays = data.points.filter((p) => p.added || p.removed || p.files).length;
	const items: Array<[string, string, string]> = [
		["is-add", "增加字数", `+${fmt(data.totalAdded)}`],
		["is-remove", "减少字数", `-${fmt(data.totalRemoved)}`],
		["is-files", "变动文件", fmt(data.totalFiles)],
		["is-days", "活跃天数", `${activeDays} / 7`],
	];
	for (const [tone, label, value] of items) {
		const card = document.createElement("div");
		card.className = "vc-wcc-stat " + tone;
		card.append(spanEl("vc-wcc-stat-value", value), spanEl("vc-wcc-stat-label", label));
		row.appendChild(card);
	}
	return row;
}

/**
 * 图表下方的「按日时间轴」：图负责看形状，时间轴负责回答「那天到底动了哪些文件」。
 * 只展示有变动的日子；每天最多列 3 个文件，其余折叠成「另 N 项」，避免 7 天 × N 文件把卡片撑爆。
 */
function buildWeekTimeline(data: WeekChartData, selected: boolean): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-wcc-timeline";
	wrap.appendChild(spanEl("vc-wcc-tl-title", selected ? "所选周时间轴 · 按日期" : "本周时间轴 · 按日期"));

	const days = data.points.filter((p) => p.entries.length > 0);
	if (!days.length) {
		wrap.appendChild(spanEl("vc-wcc-tl-empty", "这一周没有按日变动记录"));
		return wrap;
	}
	const list = document.createElement("div");
	list.className = "vc-wcc-tl-list";
	for (const p of days) {
		const row = document.createElement("div");
		row.className = "vc-wcc-tl-row";
		const date = document.createElement("div");
		date.className = "vc-wcc-tl-date";
		date.append(
			spanEl("vc-wcc-tl-md", p.date.slice(5).replace("-", "/")),
			spanEl("vc-wcc-tl-wd", `周${p.weekday}`),
		);
		const main = document.createElement("div");
		main.className = "vc-wcc-tl-main";
		main.appendChild(
			spanEl(
				"vc-wcc-tl-summary",
				`${p.entries.length} 处 · +${fmt(p.added)} / -${fmt(p.removed)} 字 · ${p.files} 个文件`,
			),
		);
		const files = document.createElement("div");
		files.className = "vc-wcc-tl-files";
		for (const c of p.entries.slice(0, 3)) {
			const chip = document.createElement("span");
			chip.className = "vc-wcc-tl-file is-" + String(c.status ?? "modified");
			const dot = spanEl("vc-wcc-tl-dot", "");
			chip.append(dot, spanEl("vc-wcc-tl-name", String(c.path ?? "").split("/").pop() ?? c.path ?? ""));
			const words = c.netWords ?? 0;
			chip.title = `${c.path ?? ""}（${c.status ?? "变动"}，${words >= 0 ? "+" : ""}${words} 字）`;
			files.appendChild(chip);
		}
		if (p.entries.length > 3) {
			files.appendChild(spanEl("vc-wcc-tl-more", `另 ${p.entries.length - 3} 项`));
		}
		main.appendChild(files);
		row.append(date, main);
		list.appendChild(row);
	}
	wrap.appendChild(list);
	return wrap;
}

function finishCard(head: HTMLElement, body: HTMLElement): HTMLElement {
	const card = document.createElement("div");
	card.className = "vc-card vc-wcc-card";
	card.append(head, body);
	return card;
}

/** 构造独立 .vc-card；返回卡片，内部预留 .vc-wcc-actions 供调用方挂快捷入口。 */
export function buildWeekChangeCard(
	data: WeekChartData,
	opts: { selected?: boolean } = {},
): HTMLElement {
	const selected = opts.selected === true;
	const head = document.createElement("div");
	head.className = "vc-card-head vc-wcc-head";
	const title = document.createElement("span");
	title.className = "vc-wcc-title";
	title.textContent = selected ? "所选周变动" : "本周变动";
	head.appendChild(title);
	const range = document.createElement("span");
	range.className = "vc-wcc-range";
	range.textContent = data.rangeLabel;
	range.setAttribute(
		"title",
		selected
			? "来自月历左侧周次选择；点「回到本周」恢复跟随今天"
			: "固定显示本周，不随日历切换的月份或年份变化",
	);
	head.appendChild(range);
	const actions = document.createElement("div");
	actions.className = "vc-card-actions vc-wcc-actions";
	head.appendChild(actions);

	const body = document.createElement("div");
	body.className = "vc-card-body vc-wcc-body";
	body.appendChild(buildStatRow(data));

	if (data.isEmpty) {
		const empty = document.createElement("div");
		empty.className = "vc-wcc-empty";
		empty.textContent = `${data.rangeLabel} · ${selected ? "这一周" : "本周"}还没有变动记录`;
		body.appendChild(empty);
		const note = document.createElement("div");
		note.className = "vc-wcc-note";
		note.textContent = selected
			? "已选历史周；点月历右上「回到本周」恢复跟随今天"
			: "固定显示本周，不随日历月份切换";
		body.appendChild(note);
		body.appendChild(buildWeekTimeline(data, selected));
		return finishCard(head, body);
	}

	const W = 600;
	const H = 214;
	const LEFT = 46;
	const RIGHT = 46;
	const TOP = 22;
	const BOTTOM = 42;
	const plotW = W - LEFT - RIGHT;
	const plotH = H - TOP - BOTTOM;
	const base = TOP + plotH;
	const slotW = plotW / 7;
	const barW = 13;
	const barGap = 4;
	const groupW = barW * 3 + barGap * 2;

	const maxWord = Math.max(1, ...data.points.map((p) => Math.max(p.added, p.removed)));
	const maxFiles = Math.max(1, ...data.points.map((p) => p.files));

	const svg = svgEl("svg", {
		viewBox: `0 0 ${W} ${H}`,
		class: "vc-wcc-svg",
		role: "img",
		"aria-label": `本周增加 ${fmt(data.totalAdded)} 字、减少 ${fmt(data.totalRemoved)} 字，共 ${fmt(data.totalFiles)} 篇文件变动`,
		preserveAspectRatio: "xMidYMid meet",
	});

	// 双 Y 轴：左 = 字数，右 = 文件数。4 条网格线 + 0 基线，读数不必靠猜。
	for (let g = 0; g <= 4; g++) {
		const y = TOP + (plotH * g) / 4;
		svg.appendChild(svgEl("line", {
			x1: LEFT,
			y1: y,
			x2: W - RIGHT,
			y2: y,
			class: g === 4 ? "vc-wcc-axis" : "vc-wcc-grid",
		}));
		const wordLabel = svgEl("text", {
			x: LEFT - 8,
			y: y + 4,
			class: "vc-wcc-ylabel",
			"text-anchor": "end",
		});
		wordLabel.textContent = fmt((maxWord * (4 - g)) / 4);
		svg.appendChild(wordLabel);
		const fileLabel = svgEl("text", {
			x: W - RIGHT + 8,
			y: y + 4,
			class: "vc-wcc-ylabel is-files",
			"text-anchor": "start",
		});
		fileLabel.textContent = String(Math.round((maxFiles * (4 - g)) / 4));
		svg.appendChild(fileLabel);
	}
	const axisWord = svgEl("text", { x: LEFT, y: 12, class: "vc-wcc-axis-title" });
	axisWord.textContent = "字数";
	const axisFiles = svgEl("text", {
		x: W - RIGHT,
		y: 12,
		class: "vc-wcc-axis-title is-files",
		"text-anchor": "end",
	});
	axisFiles.textContent = "文件数";
	svg.append(axisWord, axisFiles);

	// 每天一组：绿=增加字数（左轴）/ 红=减少字数（左轴）/ 紫=变动文件（右轴）。
	// 三根柱都从 0 基线起、宽度固定；不再用折线跨天连接，避免单日尖峰变成巨大三角。
	data.points.forEach((p, i) => {
		const center = LEFT + slotW * i + slotW / 2;
		const x0 = center - groupW / 2;
		const series: Array<[number, number, string, string]> = [
			[p.added, maxWord, "vc-wcc-bar-add", `周${p.weekday} 增加 ${fmt(p.added)} 字`],
			[p.removed, maxWord, "vc-wcc-bar-remove", `周${p.weekday} 减少 ${fmt(p.removed)} 字`],
			[p.files, maxFiles, "vc-wcc-bar-files", `周${p.weekday} 变动 ${fmt(p.files)} 个文件`],
		];
		series.forEach(([value, max, cls, tip], j) => {
			const h = value > 0 ? Math.max(2, Math.round((value / max) * plotH)) : 0;
			if (h <= 0) return;
			svg.appendChild(titled(svgEl("rect", {
				x: x0 + j * (barW + barGap),
				y: base - h,
				width: barW,
				height: h,
				rx: 3,
				class: cls,
			}), tip));
		});
		const date = svgEl("text", {
			x: center,
			y: H - 19,
			class: "vc-wcc-xdate",
			"text-anchor": "middle",
		});
		date.textContent = p.date.slice(5).replace("-", "/");
		const wd = svgEl("text", {
			x: center,
			y: H - 5,
			class: "vc-wcc-xlabel",
			"text-anchor": "middle",
		});
		wd.textContent = p.weekday;
		svg.append(date, wd);
	});
	body.appendChild(svg);

	const legend = document.createElement("div");
	legend.className = "vc-wcc-legend";
	const item = (cls: string, text: string) => {
		const s = document.createElement("span");
		s.className = "vc-wcc-legend-item";
		const dot = document.createElement("span");
		dot.className = "vc-wcc-legend-dot " + cls;
		s.append(dot, spanEl("", text));
		return s;
	};
	legend.append(
		item("is-add", "增加字数（左轴）"),
		item("is-remove", "减少字数（左轴）"),
		item("is-files", "变动文件数（右轴）"),
	);
	body.appendChild(legend);

	const note = document.createElement("div");
	note.className = "vc-wcc-note";
	note.textContent = selected
		? "已选历史周；点月历右上「回到本周」恢复跟随今天"
		: "固定显示本周，不随日历月份切换";
	body.appendChild(note);
	body.appendChild(buildWeekTimeline(data, selected));

	return finishCard(head, body);
}

/**
 * P0 修复（2026-11-13）：本周（周一~周日）覆盖到的所有月份，用于跨月取数。
 * 旧实现只取「上月 + 本月」，今天在月末、周尾落到下月时后几天会凭空为 0；
 * 这里按实际周一 / 周日算，跨年也覆盖（如 2026-12-28~2027-01-03）。
 */
export function weekMonthKeys(today: string): string[] {
	const d = new Date(today + "T00:00:00");
	if (Number.isNaN(d.getTime())) return [today.slice(0, 7)];
	const offset = (d.getDay() + 6) % 7; // 周一 = 0
	const start = new Date(d);
	start.setDate(d.getDate() - offset);
	const end = new Date(start);
	end.setDate(start.getDate() + 6);
	const key = (x: Date): string =>
		`${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}`;
	return [...new Set([key(start), key(end), today.slice(0, 7)])].sort();
}
