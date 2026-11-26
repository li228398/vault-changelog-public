// 共享 SVG 工具：命名空间、元素创建、横向网格/Y 轴刻度绘制。
// 收敛 components.ts（buildTrendChart / 目标进度环）与 year-growth.ts 的两套手写画法，
// 纯工具函数，不含业务语义；行为保持与原实现一致。

export const SVGNS = "http://www.w3.org/2000/svg";

/**
 * 创建 SVG 元素并批量设置属性；text 可选设置文本内容。
 * 泛型按 tag 推导具体元素类型（如 "svg" → SVGSVGElement）。
 */
export function svgEl<K extends keyof SVGElementTagNameMap>(
	tag: K,
	attrs: Record<string, string | number> = {},
	text?: string,
): SVGElementTagNameMap[K] {
	const el = document.createElementNS(SVGNS, tag);
	for (const k in attrs) el.setAttribute(k, String(attrs[k]));
	if (text !== undefined) el.textContent = text;
	return el;
}

export interface HGridOptions {
	/** 纵轴最大值（量程） */
	maxV: number;
	/** 刻度段数（默认 4，即画 ticks+1 条线/标签） */
	ticks?: number;
	/** 网格线起点 x */
	x1: number;
	/** 网格线终点 x */
	x2: number;
	/** 数值 → y 坐标映射 */
	yOf: (v: number) => number;
	/** 刻度标签格式化（默认四舍五入取整） */
	fmt?: (v: number) => string;
	/** 标签 x 坐标（默认 x1 - 4） */
	labelX?: number;
	/** 标签锚点（默认 "end"，右轴标签用 "start"） */
	anchor?: "start" | "end" | "middle";
	/** 网格线 class（默认 "vc-trend-grid"） */
	gridClass?: string;
	/** 刻度文字 class（默认 "vc-trend-axis"） */
	axisClass?: string;
	/** 是否绘制网格线（默认 true；右轴仅标签时设 false） */
	drawGrid?: boolean;
}

/** 横向网格线 + Y 轴刻度标签（trend / year-growth 共用的坐标系骨架）。 */
export function drawHGrid(svg: SVGSVGElement, opts: HGridOptions): void {
	const ticks = opts.ticks ?? 4;
	const fmt = opts.fmt ?? ((v: number) => String(Math.round(v)));
	const labelX = opts.labelX ?? opts.x1 - 4;
	const anchor = opts.anchor ?? "end";
	const gridClass = opts.gridClass ?? "vc-trend-grid";
	const axisClass = opts.axisClass ?? "vc-trend-axis";
	const drawGrid = opts.drawGrid ?? true;
	for (let i = 0; i <= ticks; i++) {
		const v = (opts.maxV / ticks) * i;
		const y = opts.yOf(v);
		if (drawGrid) {
			svg.appendChild(
				svgEl("line", { x1: opts.x1, x2: opts.x2, y1: y, y2: y, class: gridClass }),
			);
		}
		svg.appendChild(
			svgEl(
				"text",
				{ x: labelX, y: y + 3, class: axisClass, "text-anchor": anchor },
				fmt(v),
			),
		);
	}
}
