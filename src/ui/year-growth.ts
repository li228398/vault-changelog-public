// 年度增长趋势图：每月末累计文件数（堆叠柱：不透明底=此前累计 / 半透明尖=当月净变动）
// + 每月末累计总字数（折线，右轴）。锚定实时库总量回推，支持点击下钻到当月按日明细。
// 纯 SVG 手绘（不依赖图表库），复用 buildTrendChart 的画法风格。

import type { App } from "obsidian";
import type { ChangeSource, DayEntry, FileChange } from "../models";
import { svgEl, drawHGrid } from "./svg";
import { sumNet } from "../utils/agg";
import { isMobile as isMobileUI } from "./responsive";
import { swallow } from '../core/swallow'

export interface YearMonthStat {
	month: string; // YYYY-MM
	m: number; // 1..12
	hasData: boolean;
	fileDelta: number; // 当月净文件变动（added - deleted）
	wordDelta: number; // 当月净字数变动（Σ netWords）
	baseFiles: number; // 当月开始时累计文件数（= 上月末）
	endFiles: number; // 当月末累计文件数（= baseFiles + fileDelta）
	baseWords: number; // 当月开始时累计字数
	endWords: number; // 当月末累计字数
}

export interface YearGrowthResult {
	year: number;
	months: YearMonthStat[]; // 长度 12，index 0..11 对应 1..12 月
	liveFiles: number;
	liveWords: number;
	hasAnyData: boolean;
}

/** 实时库总字数：读取全部 md 文件统计（较重，调用方应缓存）。 */
export async function computeLiveWords(app: App): Promise<number> {
	let total = 0;
	const files = app.vault.getMarkdownFiles();
	await Promise.all(
		files.map(async (f) => {
			try {
				const c = await app.vault.cachedRead(f);
				total += (c.match(/\S+/g) || []).length;
			} catch (e) {
			  /* 忽略单个文件读取失败 */
			  swallow('ui/year-growth:silent', e)
			}
		}),
	);
	return total;
}

/**
 * 计算某年每月末的累计文件数 / 累计总字数。
 * 通过「实时库总量 − 之后各月净变动之和」回推锚定，使最新月份精确等于当前真实总量，
 * 其余月份自洽。需要加载从 year-01 到当前年月的所有月份数据（按年缓存由调用方负责）。
 */
export async function computeYearGrowth(
	year: number,
	src: ChangeSource,
	liveFiles: number,
	liveWords: number,
): Promise<YearGrowthResult> {
	const now = new Date();
	const curYear = now.getFullYear();
	const curMonth = now.getMonth() + 1;

	// 需要从 year-01 一直加载到当前年月，才能回推锚定（当前年只到当前月）
	const monthsToLoad: string[] = [];
	for (let y = year; y <= curYear; y++) {
		const endM = y === curYear ? curMonth : 12;
		for (let mm = 1; mm <= endM; mm++) {
			monthsToLoad.push(`${y}-${String(mm).padStart(2, "0")}`);
		}
	}

	const deltaByMonth = new Map<string, { fd: number; wd: number }>();
	await Promise.all(
		monthsToLoad.map(async (mo) => {
			const entries = await src.getMonthEntries(mo);
			const changes = await src.getFileChanges({ month: mo });
			const added = entries.reduce((s, e) => s + (e.added ?? 0), 0);
			const deleted = entries.reduce((s, e) => s + (e.deleted ?? 0), 0);
			const wd = sumNet(changes);
			deltaByMonth.set(mo, { fd: added - deleted, wd });
		}),
	);

	// 从当前月往回累计「之后月份的净变动之和」，用于锚定回推
	const ordered = monthsToLoad.slice().sort();
	const suffixFd = new Map<string, number>();
	const suffixWd = new Map<string, number>();
	let accFd = 0;
	let accWd = 0;
	for (let i = ordered.length - 1; i >= 0; i--) {
		const mo = ordered[i];
		const d = deltaByMonth.get(mo)!;
		suffixFd.set(mo, accFd);
		suffixWd.set(mo, accWd);
		accFd += d.fd;
		accWd += d.wd;
	}

	const months: YearMonthStat[] = [];
	let hasAnyData = false;
	for (let mm = 1; mm <= 12; mm++) {
		const mo = `${year}-${String(mm).padStart(2, "0")}`;
		const isFuture = year > curYear || (year === curYear && mm > curMonth);
		const d = deltaByMonth.get(mo);
		if (!d || isFuture) {
			months.push({
				month: mo,
				m: mm,
				hasData: false,
				fileDelta: 0,
				wordDelta: 0,
				baseFiles: 0,
				endFiles: 0,
				baseWords: 0,
				endWords: 0,
			});
			continue;
		}
		// 锚定回推：实时总量 − 之后各月净变动之和。
		// 当之后净变动（受重命名/移动导致重复计增、或 netWords 波动影响）超过实时总量时，
		// 估算值可能为负——这会导致折线/柱体画到坐标轴之外（看起来"从底部冒出来"）。
		// 累计值本质非负，此处兜底取 0，使所有坐标都落在绘图区内。
		const endFiles = Math.max(0, liveFiles - (suffixFd.get(mo) ?? 0));
		const endWords = Math.max(0, liveWords - (suffixWd.get(mo) ?? 0));
		const baseFiles = Math.max(0, endFiles - d.fd);
		const baseWords = Math.max(0, endWords - d.wd);
		months.push({
			month: mo,
			m: mm,
			hasData: true,
			fileDelta: d.fd,
			wordDelta: d.wd,
			baseFiles,
			endFiles,
			baseWords,
			endWords,
		});
		if (d.fd !== 0 || d.wd !== 0) hasAnyData = true;
	}
	return { year, months, liveFiles, liveWords, hasAnyData };
}

function fmtK(v: number): string {
	if (v >= 1e6) return (v / 1e6).toFixed(1) + "M";
	if (v >= 1e3) return (v / 1e3).toFixed(v >= 1e4 ? 0 : 1) + "k";
	return String(Math.round(v));
}

function fmtInt(n: number): string {
	return Math.round(n).toLocaleString("en-US");
}

/** 按月净变动 + 上月环比，给出一句健康度判断（聚焦当月，不列日期）。 */
function healthVerdict(fd: number, wd: number): string {
	if (fd > 0 && wd > 0) {
		return "文件与字数同步上行，知识库处于<b class=\"vc-leg-grow\">健康增长期</b>，保持当前节奏即可。";
	}
	if (fd === 0 && wd === 0) {
		return "本月净变动接近零，知识库已进入<b class=\"vc-leg-drop\">停滞期</b>，建议补充或整理内容。";
	}
	if (fd < 0 && wd < 0) {
		return "文件与字数双双下滑，知识库出现<b class=\"vc-leg-drop\">明显收缩</b>，需关注内容流失。";
	}
	if (fd < 0 || wd < 0) {
		return "本月出现净减少，知识库增长动能减弱，留意是否进入瓶颈。";
	}
	return "本月增减互现，增长不够稳定，建议维持稳定的产出节奏。";
}

/**
 * 构建年度增长趋势 SVG（柱+线），点击某月触发 onMonthClick(month)。
 * - 不透明底柱 = 当月开始时的累计文件数（此前历史）
 * - 半透明绿尖（向上）/ 红尖（向下）= 当月净文件变动
 * - 折线 = 当月末累计总字数（右轴）
 */
export function buildYearGrowthChart(
	result: YearGrowthResult,
	onMonthClick: (mo: string) => void,
): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-yeargrowth-chart";

	// 移动端检测：统一使用 responsive.isMobile()（主断点 640，对齐 styles.css 与 R10 铁律）
	const isMobile = isMobileUI();
	const isNarrow = isMobile;
	// 视口尺寸：桌面 640×280；窄屏改 360×200（贴近容器宽高比）。
	// 血案：窄屏原先沿用 640×280 + preserveAspectRatio="slice"，左右各被裁掉约 1/4
	// —— 12 个月里有 3 个月根本看不见（与 .vc-trend-svg 同源的裁剪 bug）。
	const W = isNarrow ? 360 : 640;
	const H = isNarrow ? 200 : 280;
	const padL = 46;
	const padR = 54;
	// 移动端减少上下留白但保持足够绘图空间
	const padT = isMobile ? 10 : 14;
	const padB = isMobile ? 28 : 30;
	const plotW = W - padL - padR;
	const plotH = H - padT - padB;
	const slot = plotW / 12;
	const barW = Math.min(24, slot * 0.62);

	const data = result.months.filter((m) => m.hasData);
	const fileMax = Math.max(1, ...data.map((m) => m.endFiles));
	const wordMax = Math.max(1, ...data.map((m) => m.endWords));

	const yF = (v: number) => padT + plotH * (1 - v / fileMax);
	const yW = (v: number) => padT + plotH * (1 - v / wordMax);
	const cxOf = (m: number) => padL + slot * (m - 0.5);

	const svg = svgEl("svg", {
		viewBox: `0 0 ${W} ${H}`,
		class: "vc-yeargrowth-svg",
		// 视口已按容器宽高比设定 → 一律 meet 等比缩放；slice 会把两侧裁掉（见上方血案注释）
		preserveAspectRatio: "xMidYMid meet",
	}) as SVGSVGElement;
	// 锁住宽高比：内联高度 = 视口高度（CSS 里移动端的固定 height 已改为 auto）
	if (isNarrow) svg.style.height = `${H}px`;

	// 网格 + 左轴（文件数）
	drawHGrid(svg, {
		maxV: fileMax,
		x1: padL,
		x2: W - padR,
		yOf: yF,
		fmt: fmtK,
		labelX: padL - 5,
	});
	// 右轴（字数，仅标签不画网格）
	drawHGrid(svg, {
		maxV: wordMax,
		x1: padL,
		x2: W - padR,
		yOf: yW,
		fmt: fmtK,
		labelX: W - padR + 5,
		anchor: "start",
		axisClass: "vc-yeargrowth-axis-r",
		drawGrid: false,
	});

	// 堆叠柱 + 柱顶数字标签
	for (const m of result.months) {
		if (!m.hasData) continue;
		const cx = cxOf(m.m);
		const x = cx - barW / 2;
		// 底部不透明：此前累计文件数
		const yBase = yF(m.baseFiles);
		const hBase = yF(0) - yBase;
		svg.appendChild(
			svgEl("rect", {
				x,
				y: yBase,
				width: barW,
				height: Math.max(0, hBase),
				class: "vc-yg-bar-base",
			}),
		);
		// 上部半透明：当月净变动（绿=增向上 / 红=减向下探）
		let yTop = yBase;
		if (m.fileDelta > 0) {
			yTop = yF(m.endFiles);
			svg.appendChild(
				svgEl("rect", {
					x,
					y: yTop,
					width: barW,
					height: Math.max(0, yBase - yTop),
					class: "vc-yg-bar-gain",
				}),
			);
		} else if (m.fileDelta < 0) {
			yTop = yF(m.endFiles); // endFiles<base => yTip>yBase
			svg.appendChild(
				svgEl("rect", {
					x,
					y: yBase,
					width: barW,
					height: Math.max(0, yTop - yBase),
					class: "vc-yg-bar-loss",
				}),
			);
		}
			// 柱顶数字标签：净文件变动。显示在柱子「外边的顶上」（与柱顶留间隙），不贴柱内
		if (m.fileDelta !== 0) {
			// 增加月：标签基线在柱顶(yTop)之上；用 dy 上移约一个字体高度确保文字完全在柱外
			// 减少月：柱向下探，标签在柱底(yTop)之下（柱外侧）
			const lblY =
				m.fileDelta > 0
					? Math.max(padT + 2, yTop - 14)
					: Math.min(H - padB - 4, yTop + 14);
			const barLabel = svgEl("text", {
				x: cx,
				y: lblY,
				dy: m.fileDelta > 0 ? "-0.65em" : "1em",
				class: "vc-yg-bar-label",
				"text-anchor": "middle",
			});
			barLabel.textContent =
				m.fileDelta > 0 ? `+${m.fileDelta}` : `${m.fileDelta}`;
			svg.appendChild(barLabel);
		}
		// 月份标签
		const lbl = svgEl("text", {
			x: cx,
			y: H - (isMobile ? 8 : 10),
			class: "vc-trend-axis",
			"text-anchor": "middle",
		});
		lbl.textContent = String(m.m);
		svg.appendChild(lbl);
		// 点击热区（整列）
		const hit = svgEl("rect", {
			x: padL + slot * (m.m - 1),
			y: padT,
			width: slot,
			height: plotH,
			class: "vc-yeargrowth-hit",
		});
		hit.addEventListener("click", () => onMonthClick(m.month));
		svg.appendChild(hit);
	}

	// 折线（当月末累计总字数，右轴）+ 数据点数值标注
	if (data.length > 0) {
		const pts = data
			.map((m) => `${cxOf(m.m)},${yW(m.endWords)}`)
			.join(" ");
		svg.appendChild(svgEl("polyline", { points: pts, class: "vc-yeargrowth-line" }));
		for (const m of data) {
			svg.appendChild(
				svgEl("circle", {
					cx: cxOf(m.m),
					cy: yW(m.endWords),
					r: isMobile ? 3 : 2.6,
					class: "vc-yeargrowth-dot",
				}),
			);
		}
	}

	wrap.appendChild(svg);

	// 图例
	const legend = document.createElement("div");
	legend.className = "vc-trend-legend";
	legend.innerHTML =
		'<span><span class="vc-leg-swatch vc-leg-base"></span>累计文件</span>' +
		'<span class="vc-leg-grow">▲净增</span>' +
		'<span class="vc-leg-drop">▼净减</span>' +
		'<span><span class="vc-leg-swatch vc-leg-line"></span>月末总字数</span>';
	wrap.appendChild(legend);
	return wrap;
}

/**
 * 下钻：以文字描述聚焦当月数据，帮助判断知识库是健康增长还是进入停滞期。
 * 不展示逐日明细表（图表本身看不到具体数值，按日粒度反而干扰判断）。
 * 需要传入整年计算结果，以便取「上月环比」与「实时库占比」。
 */
export function buildYearGrowthDetail(
	result: YearGrowthResult,
	mo: string,
): HTMLElement {
	const container = document.createElement("div");
	container.className = "vc-yeargrowth-detail";

	const idx = result.months.findIndex((m) => m.month === mo);
	const cur = idx >= 0 ? result.months[idx] : undefined;
	const prev = idx > 0 ? result.months[idx - 1] : undefined;

	const title = document.createElement("div");
	title.className = "vc-yeargrowth-detail-title";
	title.textContent = `${mo} 月度概览`;
	container.appendChild(title);

	if (!cur || !cur.hasData) {
		const p = document.createElement("div");
		p.className = "vc-yg-line";
		p.textContent = "本月暂无变动记录，知识库处于停滞状态。";
		container.appendChild(p);
		return container;
	}

	const fd = cur.fileDelta;
	const wd = cur.wordDelta;
	const growing = fd > 0 && wd > 0;
	const declining = fd < 0 || wd < 0;
	const status = document.createElement("span");
	status.className = growing
		? "vc-yg-status grow"
		: declining
			? "vc-yg-status drop"
			: "vc-yg-status flat";
	status.textContent = growing ? "健康增长" : declining ? "收缩 / 下滑" : "平稳";
	container.appendChild(status);

	const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0);

	const line1 = document.createElement("div");
	line1.className = "vc-yg-line";
	line1.innerHTML =
		`本月净变动：文件 <b class="${fd >= 0 ? "vc-leg-grow" : "vc-leg-drop"}">${fd >= 0 ? "+" : ""}${fd}</b>` +
		`（较月初 ${fmtInt(cur.baseFiles)} 增长 ${pct(fd, cur.baseFiles)}%）· ` +
		`字数 <b class="${wd >= 0 ? "vc-leg-grow" : "vc-leg-drop"}">${wd >= 0 ? "+" : ""}${fmtInt(wd)}</b>` +
		`（较月初 ${fmtInt(cur.baseWords)} 增长 ${pct(wd, cur.baseWords)}%）`;
	container.appendChild(line1);

	const line2 = document.createElement("div");
	line2.className = "vc-yg-line";
	line2.innerHTML =
		`月末累计：文件 <b>${fmtInt(cur.endFiles)}</b>（约占实时库 ${pct(cur.endFiles, result.liveFiles)}%）· ` +
		`字数 <b>${fmtInt(cur.endWords)}</b>`;
	container.appendChild(line2);

	if (prev && prev.hasData) {
		const trend = (c: number, p: number) =>
			c > p ? "加速" : c < p ? "放缓" : "持平";
		const line3 = document.createElement("div");
		line3.className = "vc-yg-line";
		line3.innerHTML =
			`环比上月：文件净变动 ${prev.fileDelta >= 0 ? "+" : ""}${prev.fileDelta} → ` +
			`${fd >= 0 ? "+" : ""}${fd}（${trend(fd, prev.fileDelta)}）· ` +
			`字数净变动 ${prev.wordDelta >= 0 ? "+" : ""}${fmtInt(prev.wordDelta)} → ` +
			`${wd >= 0 ? "+" : ""}${fmtInt(wd)}（${trend(wd, prev.wordDelta)}）`;
		container.appendChild(line3);
	}

	const verdict = document.createElement("div");
	verdict.className = "vc-yg-line vc-yg-verdict";
	verdict.innerHTML = healthVerdict(fd, wd);
	container.appendChild(verdict);

	return container;
}
