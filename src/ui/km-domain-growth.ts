/**
 * 「各领域笔记增长」多重折线图（知识地图模块，2026-10-14）。
 *
 * 设计约束（踩过的坑，改动前先读）：
 *  1. **不引图表库**：团队对 main.js 体积有明确度量（esbuild 注释记录了 40% 瘦身战绩），
 *     纯手写 SVG + 复用 ui/svg.ts 的 drawHGrid 才是这个仓库的画法。
 *  2. **preserveAspectRatio 必须 xMidYMid meet**：仓库有血案 —— slice 会把 X 轴两端
 *     裁掉（components.ts / year-growth.ts 注释 + dashboard-dom.test.ts 专门锁了 meet）。
 *  3. **图例开关 / 增量累计切换只改 DOM，绝不回调外部重算**：知识地图视图每次 refresh
 *     都全库扫一遍，点一下图例触发一次全库扫会被用户当成卡死。所以模式切换在组件内部
 *     由增量值现算前缀和（s.values 恒为增量，只改 polyline 的 points 属性）。
 *  4. 月份轴由调用方对齐补零（core/buildDomainGrowthSeries），本组件假定 months 已对齐。
 */
import { svgEl, drawHGrid } from "./svg";
import type { DomainGrowthResult, GrowthMode } from "../core/knowledge-map-build";

export interface KmDomainGrowthOptions {
	isMobile?: boolean;
	/** 初始模式（此后组件自持，切换时通过 onModeChange 通知外部持久化） */
	mode?: GrowthMode;
	/** 模式切换回调（只用于存设置，禁止在这里触发视图重渲染） */
	onModeChange?: (mode: GrowthMode) => void;
}

/** X 轴月份标签最多画多少个（再多就抽稀，否则糊成一排） */
const MAX_X_LABELS = 12;

/** 构建图表整体 DOM（头部 + 模式切换 + 图例 + 图表 + 悬停提示）。 */
export function buildKmDomainGrowthChart(
	result: DomainGrowthResult,
	opts: KmDomainGrowthOptions = {},
): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-km-growth";

	// ── 头部：标题 + 模式切换 ──
	const head = wrap.createDiv({ cls: "vc-km-growth-head" });
	head.createSpan({ cls: "vc-km-growth-title", text: "各领域笔记增长" });
	const modes = head.createDiv({ cls: "vc-km-growth-modes" });
	const mkMode = (m: GrowthMode, label: string, tip: string): HTMLButtonElement => {
		const b = modes.createEl("button", { cls: "vc-km-growth-mode", text: label });
		b.setAttribute("type", "button");
		b.title = tip;
		b.addEventListener("click", () => setMode(m));
		return b;
	};
	const btnMonthly = mkMode("monthly", "月增量", "每月新建篇数（看节奏）");
	const btnCum = mkMode("cumulative", "累计", "至今存量（看积累）");

	// ── 图表 ──
	const chartWrap = wrap.createDiv({ cls: "vc-km-growth-chart" });
	const W = 720;
	const H = opts.isMobile ? 220 : 260;
	const padL = 46;
	const padR = 18;
	const padT = 14;
	const padB = 30;
	const chartW = W - padL - padR;
	const chartH = H - padT - padB;
	const baseY = padT + chartH;
	const svg = svgEl("svg", {
		viewBox: `0 0 ${W} ${H}`,
		class: "vc-km-growth-svg",
		preserveAspectRatio: "xMidYMid meet",
	});
	chartWrap.appendChild(svg);

	const months = result.months;
	const n = months.length;
	const xAt = (i: number) => (n <= 1 ? padL + chartW / 2 : padL + (i / (n - 1)) * chartW);
	const maxV = Math.max(1, ...result.series.flatMap((s) => s.values));
	const yOf = (v: number) => baseY - (v / maxV) * chartH;
	const pointsOf = (vals: number[]): string =>
		vals.map((v, i) => `${xAt(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(" ");

	drawHGrid(svg, {
		maxV,
		ticks: 4,
		x1: padL,
		x2: padL + chartW,
		yOf,
		fmt: (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v))),
		gridClass: "vc-km-growth-grid",
		axisClass: "vc-km-growth-axis",
	});

	// X 轴月份标签（抽稀，防糊成一排）
	const step = Math.max(1, Math.ceil(n / MAX_X_LABELS));
	for (let i = 0; i < n; i += step) {
		const [y, mo] = months[i].split("-");
		svg.appendChild(
			svgEl(
				"text",
				{ x: xAt(i), y: H - 10, class: "vc-km-growth-axis", "text-anchor": "middle" },
				`${y}/${Number(mo)}`,
			),
		);
	}

	// 每条领域一条折线 + 末点圆点；同时建图例 chip（引用同一批元素，免查询）
	const legend = wrap.createDiv({ cls: "vc-km-growth-legend" });
	const lines: Array<{ key: string; poly: SVGPolylineElement; chip: HTMLElement }> = [];
	for (const s of result.series) {
		const g = svgEl("g", { class: "vc-km-growth-line", "data-key": s.key });
		const poly = svgEl("polyline", {
			class: "vc-km-growth-poly",
			points: pointsOf(s.values),
			stroke: s.color,
			fill: "none",
		});
		g.appendChild(poly);
		const lastI = s.values.length - 1;
		// 月份轴很短时折线只有一两段、肉眼几乎看不见（用户 2026-10-27 报「折线图为空但数值非空」）。
		// ≤3 个月时逐点画圆点，让「有数据」这件事一定看得见；更长时只标末点，避免糊成星座图。
		if (n <= 3) {
			for (let i = 0; i < s.values.length; i++) {
				g.appendChild(
					svgEl("circle", {
						cx: xAt(i),
						cy: yOf(s.values[i]),
						r: s.values[i] > 0 ? 3 : 2,
						fill: s.values[i] > 0 ? s.color : "var(--background-modifier-border)",
						class: "vc-km-growth-dot",
					}),
				);
			}
		} else if (lastI >= 0 && s.values[lastI] > 0) {
			g.appendChild(
				svgEl("circle", {
					cx: xAt(lastI),
					cy: yOf(s.values[lastI]),
					r: 3,
					fill: s.color,
					class: "vc-km-growth-dot",
				}),
			);
		}
		svg.appendChild(g);

		const chip = legend.createEl("button", {
			cls: "vc-km-growth-chip",
			attr: {
				type: "button",
				"data-chip": s.key,
				title: `${s.display}：共 ${s.total} 篇（点击显示/隐藏）`,
			},
		});
		const dot = chip.createSpan({ cls: "vc-km-growth-chip-dot" });
		dot.style.background = s.color;
		chip.createSpan({ cls: "vc-km-growth-chip-name", text: s.display });
		chip.createSpan({ cls: "vc-km-growth-chip-n", text: String(s.total) });
		lines.push({ key: s.key, poly, chip });
	}

	// ── 悬停：竖线 + 该月各领域数值（原生 title 在 SVG 上太丑，自建轻量提示） ──
	const tip = wrap.createDiv({ cls: "vc-km-growth-tip" });
	tip.style.display = "none";
	const hoverLine = svgEl("line", { class: "vc-km-growth-hover", x1: 0, x2: 0, y1: padT, y2: baseY });
	hoverLine.style.display = "none";
	svg.appendChild(hoverLine);
	const hits = svgEl("g", { class: "vc-km-growth-hits" });
	for (let i = 0; i < n; i++) {
		const w = n <= 1 ? chartW : chartW / (n - 1);
		const r = svgEl("rect", {
			x: xAt(i) - w / 2,
			y: padT,
			width: Math.max(w, 6),
			height: chartH,
			fill: "transparent",
		});
		r.addEventListener("mouseenter", () => showTip(i));
		r.addEventListener("mouseleave", hideTip);
		hits.appendChild(r);
	}
	svg.appendChild(hits);

	function showTip(i: number): void {
		hoverLine.style.display = "";
		hoverLine.setAttribute("x1", String(xAt(i)));
		hoverLine.setAttribute("x2", String(xAt(i)));
		const [y, mo] = months[i].split("-");
		tip.empty();
		tip.createDiv({ cls: "vc-km-growth-tip-title", text: `${y}年${Number(mo)}月` });
		const rows = result.series
			.map((s) => ({ s, v: s.values[i] ?? 0 }))
			.filter((r) => r.v > 0)
			.sort((a, b) => b.v - a.v)
			.slice(0, 6);
		if (rows.length === 0) tip.createDiv({ cls: "vc-km-growth-tip-empty", text: "（无新增）" });
		for (const r of rows) {
			const row = tip.createDiv({ cls: "vc-km-growth-tip-row" });
			const dot = row.createSpan({ cls: "vc-km-growth-tip-dot" });
			dot.style.background = r.s.color;
			row.createSpan({ cls: "vc-km-growth-tip-name", text: r.s.display });
			row.createSpan({ cls: "vc-km-growth-tip-v", text: String(r.v) });
		}
		tip.style.display = "";
		const rect = chartWrap.getBoundingClientRect();
		const px = (xAt(i) / W) * (rect.width || W);
		tip.style.left = `${Math.max(4, Math.min(px + 10, (rect.width || W) - 150))}px`;
		tip.style.top = "4px";
	}

	function hideTip(): void {
		tip.style.display = "none";
		hoverLine.style.display = "none";
	}

	// 图例开关：只切 display / class（不触发任何外部重算）
	for (const l of lines) {
		l.chip.addEventListener("click", () => {
			const off = l.poly.style.display === "none";
			l.poly.style.display = off ? "" : "none";
			l.chip.classList.toggle("is-off", !off);
		});
	}

	function setMode(m: GrowthMode): void {
		const cur = btnMonthly.classList.contains("is-on") ? "monthly" : "cumulative";
		if (cur === m) return;
		btnMonthly.classList.toggle("is-on", m === "monthly");
		btnCum.classList.toggle("is-on", m === "cumulative");
		// 组件内部重算：s.values 恒为**月增量**（只改 points，不改数据），
		// cumulative = 对增量做前缀和；切回 monthly 直接用原增量。零外部依赖。
		for (const s of result.series) {
			const l = lines.find((x) => x.key === s.key);
			if (!l) continue;
			if (m === "cumulative") {
				let a = 0;
				l.poly.setAttribute("points", pointsOf(s.values.map((v) => (a += v))));
			} else {
				l.poly.setAttribute("points", pointsOf(s.values));
			}
		}
		opts.onModeChange?.(m);
	}

	const initMode = opts.mode ?? "monthly";
	btnMonthly.classList.toggle("is-on", initMode === "monthly");
	btnCum.classList.toggle("is-on", initMode === "cumulative");
	if (initMode === "cumulative") setMode("cumulative");

	return wrap;
}
