/**
 * 变动文件趋势图模块（仓库变动看板分区）
 *
 * 用「本周 vs 上周」两条折线做对比分析：
 *  - 折线图：x 轴为周一~周日，两条线分别为本周 / 上周「每日去重变动文件数」；
 *    上周用虚线，本周用实线（与冷热分区的 moss/clay 配色一致）。
 *  - 摘要：本周变动文件数，及其相对上周的涨跌。
 *  - 点击卡片下钻：本周 vs 上周对比（文件数 / 增加 / 减少）+ 本周变动文件列表（三行同冷热分区）。
 *
 * 指标口径：变动文件数 = 去重 path；「增加 / 减少」取自 FileChange.addedLines / removedLines
 * （行级增减，为后端可稳定提供的最小粒度；仓库以「行」计量变动，与变动面板一致）。
 * 取数窗口：以自然周（周一~周日）对齐，范围为最近两个自然周，数据源为 [上月, 本月] 合并后按日期筛选。
 */

import { Modal, Notice, TFile, setIcon } from "obsidian";
import type { App } from "obsidian";
import type { FileChange } from "../models";
import { ModalShell } from "./modal-shell";
import { buildEmptyState } from "./empty-state";

/** 本周变动的单个文件（行级增减，聚焦本周活动）。 */
export interface TrendFile {
	path: string;
	name: string;
	added: number; // 本周累计增加（行）
	removed: number; // 本周累计减少（行）
	net: number; // 本周净（added - removed）
	lastVersionDate: string; // 本周内最近一次变动日期 YYYY-MM-DD
	versionLabel: string; // 如 "V12"
	changeCount: number; // 本周变动次数
}

export interface WeekTrendData {
	thisSeries: number[]; // 长 7，本周各 weekday 去重文件数
	lastSeries: number[]; // 长 7，上周
	thisWeekFiles: number;
	lastWeekFiles: number;
	thisAdded: number;
	lastAdded: number;
	thisRemoved: number;
	lastRemoved: number;
	files: TrendFile[]; // 本周变动文件（按变动次数降序）
}

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];

function addDays(d: Date, n: number): Date {
	const r = new Date(d.getTime());
	r.setDate(r.getDate() + n);
	return r;
}

/** 数字千分位格式化。 */
function fmt(n: number): string {
	return Math.round(n).toLocaleString("zh-CN");
}

/**
 * 汇总本周 / 上周趋势数据。changes 应为覆盖最近 ~14 天的变更（如 [上月, 本月] 合并数组）。
 */
export function gatherWeekTrendData(changes: FileChange[], todayStr: string): WeekTrendData {
	const today = new Date(todayStr + "T00:00:00");
	const dow = (today.getDay() + 6) % 7; // 0=周一
	const thisMon = addDays(today, -dow);
	const thisSun = addDays(thisMon, 6);
	const lastMon = addDays(thisMon, -7);
	const lastSun = addDays(lastMon, 6);

	const inWin = (c: FileChange, s: Date, e: Date): boolean => {
		const t = new Date(c.timestamp.slice(0, 10) + "T00:00:00").getTime();
		return t >= s.getTime() && t <= e.getTime() + 86_399_999;
	};

	const thisDayFiles: Set<string>[] = Array.from({ length: 7 }, () => new Set<string>());
	const lastDayFiles: Set<string>[] = Array.from({ length: 7 }, () => new Set<string>());
	const thisWeekPaths = new Set<string>();
	const lastWeekPaths = new Set<string>();
	let thisAdded = 0;
	let thisRemoved = 0;
	let lastAdded = 0;
	let lastRemoved = 0;
	const fileMap = new Map<string, { added: number; removed: number; count: number; lastTs: string; versionNo?: number }>();

	for (const c of changes) {
		const dt = new Date(c.timestamp.slice(0, 10) + "T00:00:00");
		const w = (dt.getDay() + 6) % 7;
		if (inWin(c, thisMon, thisSun)) {
			thisDayFiles[w].add(c.path);
			thisWeekPaths.add(c.path);
			thisAdded += c.addedLines ?? 0;
			thisRemoved += c.removedLines ?? 0;
			const m = fileMap.get(c.path) ?? { added: 0, removed: 0, count: 0, lastTs: "", versionNo: undefined };
			m.added += c.addedLines ?? 0;
			m.removed += c.removedLines ?? 0;
			m.count++;
			if (c.timestamp > m.lastTs) {
				m.lastTs = c.timestamp;
				m.versionNo = c.versionNo;
			}
			fileMap.set(c.path, m);
		} else if (inWin(c, lastMon, lastSun)) {
			lastDayFiles[w].add(c.path);
			lastWeekPaths.add(c.path);
			lastAdded += c.addedLines ?? 0;
			lastRemoved += c.removedLines ?? 0;
		}
	}

	const files: TrendFile[] = Array.from(fileMap.entries())
		.map(([path, m]) => ({
			path,
			name: path.split("/").pop() ?? path,
			added: m.added,
			removed: m.removed,
			net: m.added - m.removed,
			lastVersionDate: m.lastTs.slice(0, 10),
			versionLabel: m.versionNo ? "V" + m.versionNo : "",
			changeCount: m.count,
		}))
		.sort((a, b) => b.changeCount - a.changeCount || b.added - a.added);

	return {
		thisSeries: thisDayFiles.map((s) => s.size),
		lastSeries: lastDayFiles.map((s) => s.size),
		thisWeekFiles: thisWeekPaths.size,
		lastWeekFiles: lastWeekPaths.size,
		thisAdded,
		lastAdded,
		thisRemoved,
		lastRemoved,
		files,
	};
}

/** 构建趋势卡片（摘要 + 双折线图 + 图例 + 点击下钻）。 */
export function buildTrendCard(data: WeekTrendData, onDrill: () => void): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-wt";

	const diff = data.thisWeekFiles - data.lastWeekFiles;
	const diffTxt = diff === 0 ? "持平" : diff > 0 ? `↑ ${diff}` : `↓ ${-diff}`;
	const sum = wrap.createDiv({ cls: "vc-wt-sum" });
	sum.append("本周变动 ");
	sum.createSpan({ cls: "vc-wt-sum-num", text: String(data.thisWeekFiles) });
	sum.append(` 篇（${diffTxt} vs 上周 ${data.lastWeekFiles}）`);

	wrap.appendChild(buildLineChart(data));

	const legend = wrap.createDiv({ cls: "vc-wt-legend" });
	const l1 = legend.createSpan({ cls: "vc-wt-lg" });
	l1.createSpan({ cls: "vc-wt-line vc-wt-line-this" });
	l1.append(" 本周");
	const l2 = legend.createSpan({ cls: "vc-wt-lg" });
	l2.createSpan({ cls: "vc-wt-line vc-wt-line-last" });
	l2.append(" 上周");

	wrap.createDiv({ cls: "vc-wt-hint", text: "点击查看本周 vs 上周对比 →" });
	wrap.addEventListener("click", () => onDrill());
	wrap.style.setProperty("cursor", "pointer", "important");
	return wrap;
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** 取「整齐」的整数刻度（0..≥max），避免出现 0.5 这类对「文件数」不友好的分度。 */
function niceTicks(max: number): number[] {
	const m = Math.max(1, Math.round(max));
	const rawStep = m / 4;
	const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
	const norm = rawStep / mag;
	const stepMul = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
	const step = Math.max(1, Math.round(stepMul * mag));
	const ticks: number[] = [];
	for (let v = 0; v <= m + 1e-9; v += step) ticks.push(v);
	if (ticks[ticks.length - 1] < m) ticks.push(ticks[ticks.length - 1] + step);
	return ticks;
}

function buildLineChart(data: WeekTrendData): SVGSVGElement {
	const W = 320;
	const H = 140;
	const padL = 30; // 左侧留白给 y 轴数值刻度
	const padR = 10;
	const padT = 12;
	const padB = 22;
	const svg = document.createElementNS(SVG_NS, "svg") as SVGSVGElement;
	svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
	svg.style.setProperty("width", "100%", "important");
	svg.style.setProperty("height", "auto", "important");
	svg.style.setProperty("display", "block", "important");

	// y 轴：以「整齐整数」定上限，画水平网格线 + 左侧数值标签，补齐坐标轴语义。
	const ticks = niceTicks(Math.max(1, ...data.thisSeries, ...data.lastSeries));
	const axisMax = ticks[ticks.length - 1] || 1;
	const plotW = W - padL - padR;
	const plotH = H - padT - padB;
	const xAt = (i: number) => padL + (plotW * (i + 0.5)) / 7;
	const yAt = (v: number) => padT + plotH * (1 - v / axisMax);

	// 0 线用实线做基线，其余用虚线细线；每条线左侧标注数值
	for (const tv of ticks) {
		const y = yAt(tv);
		const isBase = tv === 0;
		const grid = document.createElementNS(SVG_NS, "line");
		grid.setAttribute("x1", String(padL));
		grid.setAttribute("x2", String(W - padR));
		grid.setAttribute("y1", String(y));
		grid.setAttribute("y2", String(y));
		grid.style.setProperty("stroke", "var(--background-modifier-border)", "important");
		grid.style.setProperty("stroke-width", "1", "important");
		if (!isBase) grid.style.setProperty("stroke-dasharray", "3 3", "important");
		grid.style.setProperty("opacity", isBase ? "1" : "0.6", "important");
		svg.appendChild(grid);

		const lab = document.createElementNS(SVG_NS, "text");
		lab.setAttribute("x", String(padL - 5));
		lab.setAttribute("y", String(y + 3));
		lab.setAttribute("text-anchor", "end");
		lab.textContent = String(tv);
		lab.style.setProperty("font-size", "9px", "important");
		lab.style.setProperty("fill", "var(--text-faint)", "important");
		lab.style.setProperty("font-variant-numeric", "tabular-nums", "important");
		svg.appendChild(lab);
	}

	drawLine(svg, data.lastSeries, xAt, yAt, "var(--vc-clay)", true);
	drawLine(svg, data.thisSeries, xAt, yAt, "var(--vc-moss)", false);

	// x 轴星期标签
	for (let i = 0; i < 7; i++) {
		const t = document.createElementNS(SVG_NS, "text");
		t.setAttribute("x", String(xAt(i)));
		t.setAttribute("y", String(H - 6));
		t.setAttribute("text-anchor", "middle");
		t.textContent = WEEKDAYS[i];
		t.style.setProperty("font-size", "9px", "important");
		t.style.setProperty("fill", "var(--text-faint)", "important");
		svg.appendChild(t);
	}
	return svg;
}

function drawLine(
	svg: SVGSVGElement,
	series: number[],
	xAt: (i: number) => number,
	yAt: (v: number) => number,
	color: string,
	dashed: boolean,
): void {
	const pts = series.map((v, i) => `${xAt(i)},${yAt(v)}`).join(" ");
	const poly = document.createElementNS(SVG_NS, "polyline");
	poly.setAttribute("points", pts);
	poly.style.setProperty("fill", "none", "important");
	poly.style.setProperty("stroke", color, "important");
	poly.style.setProperty("stroke-width", "2", "important");
	if (dashed) poly.style.setProperty("stroke-dasharray", "4 3", "important");
	poly.style.setProperty("stroke-linejoin", "round", "important");
	poly.style.setProperty("stroke-linecap", "round", "important");
	svg.appendChild(poly);

	series.forEach((v, i) => {
		const c = document.createElementNS(SVG_NS, "circle");
		c.setAttribute("cx", String(xAt(i)));
		c.setAttribute("cy", String(yAt(v)));
		c.setAttribute("r", "2.2");
		c.style.setProperty("fill", color, "important");
		svg.appendChild(c);
	});
}

/** 本周 vs 上周对比 + 本周变动文件列表（三行同冷热分区）。 */
export class WeeklyTrendModal extends ModalShell {
	constructor(
		app: App,
		private data: WeekTrendData,
	) {
		super(app);
	}

	onOpen(): void {
		const body = this.buildShell("变动文件趋势 · 本周 vs 上周", "trending-up");
		body.addClass("vc-wt-modal");

		// 对比块：本周 vs 上周
		const cmp = body.createDiv({ cls: "vc-wt-cmp" });
		cmp.appendChild(this.cmpRow("变动文件", this.data.thisWeekFiles, this.data.lastWeekFiles, " 篇"));
		cmp.appendChild(this.cmpRow("增加", this.data.thisAdded, this.data.lastAdded, ""));
		cmp.appendChild(this.cmpRow("减少", this.data.thisRemoved, this.data.lastRemoved, ""));

		body.createDiv({ cls: "vc-wt-divider" });
		body.createDiv({ cls: "vc-wt-subtitle", text: `本周变动文件（${this.data.files.length}）` });

		// P5b：空态也要有出口 —— 之前直接 return，用户只能找右上角的 ×
		if (this.data.files.length === 0) {
			body.appendChild(buildEmptyState({ icon: "activity", text: "本周暂无变动记录。", sub: "这一周没有捕获到笔记变动；可切换时间范围查看其它周。", compact: true }));
			this.addFootClose();
			return;
		}

		const list = body.createDiv({ cls: "vc-hc-list" });
		for (const f of this.data.files) {
			const row = list.createDiv({ cls: "vc-hc-row" });

			// 第 1 行：文档名称 + 本周变动次数
			const r1 = row.createDiv({ cls: "vc-hc-r1" });
			const ico = r1.createSpan({ cls: "vc-hc-ico" });
			setIcon(ico, "file-text");
			const name = r1.createSpan({ cls: "vc-hc-name vc-clickable", text: f.name });
			name.title = f.path;
			name.addEventListener("click", () => this.openPath(f.path));
			r1.createSpan({ cls: "vc-hc-cnt", text: `变动 ${f.changeCount} 次` });

			// 第 2 行：本周增加 / 减少 / 净变化
			const r2 = row.createDiv({ cls: "vc-hc-r2" });
			r2.createSpan({ cls: "vc-hc-add", text: `增加 ${fmt(f.added)}` });
			r2.createSpan({ cls: "vc-hc-sub", text: `减少 ${fmt(f.removed)}` });
			r2.createSpan({
				cls: `vc-hc-net${f.net >= 0 ? " is-pos" : " is-neg"}`,
				text: `净 ${f.net >= 0 ? "+" : ""}${fmt(f.net)}`,
			});

			// 第 3 行：上一个版本日期 + Vn
			const r3 = row.createDiv({ cls: "vc-hc-r3" });
			if (f.lastVersionDate) {
				r3.createSpan({ cls: "vc-hc-ver", text: `${f.versionLabel} · ${f.lastVersionDate}` });
			} else {
				r3.createSpan({ cls: "vc-hc-ver vc-hc-muted", text: "尚无版本记录" });
			}
		}
		this.addFootClose();
	}

	/** P5b：只读趋势面板的统一出口（周报导出走另一条链路，这里不重复）。 */
	private addFootClose(): void {
		const close = this.footEl.createEl("button", { text: "关闭" });
		close.addEventListener("click", () => this.close());
	}

	private cmpRow(label: string, cur: number, prev: number, unit: string): HTMLElement {
		const row = document.createElement("div");
		row.className = "vc-wt-cmp-row";
		row.createSpan({ cls: "vc-wt-cmp-label", text: label });
		row.createSpan({ cls: "vc-wt-cmp-cur", text: `${fmt(cur)}${unit}` });
		const d = cur - prev;
		const arrow = d > 0 ? "▲" : d < 0 ? "▼" : "＝";
		row.createSpan({
			cls: `vc-wt-cmp-diff${d > 0 ? " is-up" : d < 0 ? " is-down" : ""}`,
			text: `${arrow} 上周 ${fmt(prev)}${unit}`,
		});
		return row;
	}

	private openPath(path: string): void {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (file instanceof TFile) {
			this.app.workspace.getLeaf(false).openFile(file);
		} else {
			new Notice(`文件已不存在：${path}`);
		}
	}
}
