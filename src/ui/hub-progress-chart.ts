/**
 * 整理进度折线图（2026-11-30）
 * ------------------------------------------------------------------
 * 视觉编码（用户明确要求「实线、虚线和区间带区分事实与估计」）：
 *  - 实线 + 实心点 = 真实历史快照（事实）
 *  - 虚线 = 「若维持过往节奏」的条件外推（估计，非承诺）
 *  - 半透明区间带 = 历史日增量的 min–max 波动范围
 *  - 图下方一句话写明前提（日均多少、依据几天、是条件推断不是承诺）
 *
 * 样本不足（<3 天）时只画历史的点/短线 + 明确文字，不画未来、不画区间带 —— 不编造上升曲线。
 */
import { svgEl } from "./svg";
import type { ProgressTrend } from "../core/hub-progress-trend";

const W = 720;
const H = 168;
const PAD_L = 38;
const PAD_R = 16;
const PAD_T = 14;
const PAD_B = 26;
const CHART_W = W - PAD_L - PAD_R;
const CHART_H = H - PAD_T - PAD_B;
const BASE_Y = PAD_T + CHART_H;

/** 把 YYYY-MM-DD 映射到 X（用整个历史+未来的跨度，真实时间轴） */
function makeXAxis(trend: ProgressTrend): (day: string) => number {
	const all = [...trend.history.map((p) => p.day), ...trend.forecast.map((p) => p.day)].sort();
	const first = all[0] ?? "1970-01-01";
	const last = all[all.length - 1] ?? first;
	const t0 = Date.parse(first + "T00:00:00");
	const t1 = Date.parse(last + "T00:00:00");
	const span = Number.isFinite(t0) && Number.isFinite(t1) ? Math.max(1, t1 - t0) : 1;
	const base = Number.isFinite(t0) ? t0 : 0;
	return (day: string): number => {
		const t = Date.parse(day + "T00:00:00");
		const f = Number.isFinite(t) ? (t - base) / span : 0;
		return PAD_L + Math.max(0, Math.min(1, f)) * CHART_W;
	};
}

/** Y：0–100 线性，顶部留 4% 呼吸位 */
function yOf(ratio: number): number {
	return BASE_Y - (Math.max(0, Math.min(100, ratio)) / 100) * CHART_H;
}

function shortDay(day: string): string {
	const m = day.match(/^\d{4}-\d{2}-(\d{2})$/);
	return m ? `${Number(m[1])}日` : day;
}

export function buildHubProgressChart(trend: ProgressTrend): HTMLElement {
	const root = document.createElement("div");
	root.className = "vc-hub-trendline";

	if (trend.history.length === 0) {
		const empty = document.createElement("div");
		empty.className = "vc-hub-trendline-empty";
		empty.textContent = "还没有历史记录。从今天起每次刷新都会记一条整理进度，攒够 3 天这里就会出现走势。";
		root.appendChild(empty);
		return root;
	}

	const xOf = makeXAxis(trend);
	const svg = svgEl("svg", {
		viewBox: `0 0 ${W} ${H}`,
		class: "vc-hub-trendline-svg",
		preserveAspectRatio: "xMidYMid meet",
		role: "img",
		"aria-label": "整理进度趋势：实线为已记录事实，虚线为按过往节奏的估计，阴影为波动范围",
	});
	root.appendChild(svg);

	// 网格 + Y 轴：0 / 25 / 50 / 75 / 100
	for (let v = 0; v <= 100; v += 25) {
		const y = yOf(v);
		svg.appendChild(svgEl("line", { x1: PAD_L, x2: PAD_L + CHART_W, y1: y, y2: y, class: "vc-hub-tl-grid" }));
		svg.appendChild(svgEl("text", { x: PAD_L - 5, y: y + 3, class: "vc-hub-tl-axis", "text-anchor": "end" }, `${v}%`));
	}

	const lastHistory = trend.history[trend.history.length - 1];
	const splitX = xOf(lastHistory.day);

	// 未来区间带（先画，垫在虚线下面）：高沿→低沿围成的多边形
	if (trend.forecast.length > 0) {
		const upper = trend.forecast.map((p) => `${xOf(p.day).toFixed(1)},${yOf(p.high).toFixed(1)}`);
		const lower = [...trend.forecast].reverse().map((p) => `${xOf(p.day).toFixed(1)},${yOf(p.low).toFixed(1)}`);
		svg.appendChild(svgEl("polygon", {
			class: "vc-hub-tl-band",
			points: `${splitX.toFixed(1)},${yOf(lastHistory.ratio).toFixed(1)} ${upper.join(" ")} ${lower.join(" ")}`,
		}));
	}

	// 历史实线 = 事实
	const histPts = trend.history.map((p) => `${xOf(p.day).toFixed(1)},${yOf(p.ratio).toFixed(1)}`).join(" ");
	if (trend.history.length >= 2) {
		svg.appendChild(svgEl("polyline", { class: "vc-hub-tl-fact", points: histPts, fill: "none" }));
	}

	// 未来虚线 = 估计（从最后一个真实点接出）
	if (trend.forecast.length > 0) {
		const fcPts = [
			`${splitX.toFixed(1)},${yOf(lastHistory.ratio).toFixed(1)}`,
			...trend.forecast.map((p) => `${xOf(p.day).toFixed(1)},${yOf(p.center).toFixed(1)}`),
		].join(" ");
		svg.appendChild(svgEl("polyline", { class: "vc-hub-tl-forecast", points: fcPts, fill: "none" }));
	}

	// 分界竖线：事实 / 估计 的分水岭
	if (trend.forecast.length > 0) {
		svg.appendChild(svgEl("line", {
			x1: splitX, x2: splitX, y1: PAD_T, y2: BASE_Y, class: "vc-hub-tl-divider",
		}));
		svg.appendChild(svgEl("text", {
			x: splitX + 4, y: PAD_T + 10, class: "vc-hub-tl-divider-label", "text-anchor": "start",
		}, "今天"));
	}

	// 真实点：悬浮看日期 + 占比
	for (const p of trend.history) {
		const circle = svgEl("circle", {
			cx: xOf(p.day), cy: yOf(p.ratio), r: 3, class: "vc-hub-tl-dot",
		});
		const title = document.createElementNS("http://www.w3.org/2000/svg", "title");
		title.textContent = `${p.day} · 已读 ${p.ratio}%（${p.readTotal}/${p.total} 篇）`;
		circle.appendChild(title);
		svg.appendChild(circle);
	}

	// X 轴：首尾日期
	svg.appendChild(svgEl("text", {
		x: PAD_L, y: H - 6, class: "vc-hub-tl-axis", "text-anchor": "start",
	}, shortDay(trend.history[0].day)));
	const lastX = trend.forecast.length ? trend.forecast[trend.forecast.length - 1].day : lastHistory.day;
	svg.appendChild(svgEl("text", {
		x: PAD_L + CHART_W, y: H - 6, class: "vc-hub-tl-axis", "text-anchor": "end",
	}, shortDay(lastX)));

	// 图例：只列实际出现的元素
	const legend = document.createElement("div");
	legend.className = "vc-hub-tl-legend";
	const lg = (cls: string, text: string) => {
		const item = document.createElement("span");
		item.className = `vc-hub-tl-lg ${cls}`;
		item.textContent = text;
		legend.appendChild(item);
	};
	lg("is-fact", "实线 · 已记录");
	if (trend.forecast.length > 0) {
		lg("is-forecast", "虚线 · 按过往节奏估计");
		lg("is-band", "阴影 · 波动范围");
	}
	root.appendChild(legend);

	// 前提说明：一句话，明说是条件推断不是承诺
	const premise = document.createElement("div");
	premise.className = "vc-hub-tl-premise";
	premise.textContent = trend.premise;
	root.appendChild(premise);

	return root;
}
