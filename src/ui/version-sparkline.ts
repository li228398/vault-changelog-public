/**
 * 版本「心电图」：单文件字数随时间的变化曲线（新功能一 P1 + P2，2026-10-30）。
 *
 * 落点：**文件历史弹窗顶部**（`ui/file-history-modal.ts`），用户 2026-10-30 拍板。
 *
 * 为什么这么轻：`FileVersion` 早已带 `words` / `addedLines` / `removedLines` / `timestamp`
 * （`models.ts:56`），画曲线和判事件点**不需要读任何版本内容**，零额外 IO。
 *
 * P2（2026-10-30）加了两件：
 *  ① **缩放 / 区间选择**：桌面在图上按住拖动框选一段 → X 轴只画这段（版本再多也看得清）；
 *     触摸端不给拖动（会和页面滚动打架），改成「全部 / 近一年 / 近三月」三颗按钮 —— 移动端必须有可用路径。
 *  ② **合并/搬迁事件**：本文字数腰斩 + 删掉大量行 → 内容很可能被搬进另一篇笔记，标成「疑似合并/搬迁」。
 *     `FileVersion` 里**没有**跨文件记录，所以只能从"本文急剧变短"这个信号推，文案必须写「疑似」。
 *
 * 与左侧版本列表的关系：曲线是同一批数据的另一种看法（时间 vs 列表），
 * 点曲线上的点 = 选中该版本，联动关系单向（曲线上点 → `onPick(v)`）。
 *
 * 事件点（判据全部从元数据推，不猜语义）：
 *  - **大改**：字数变动 ≥ max(400, 前值 25%)，或增删行合计 ≥ 60。
 *  - **静默**：相邻两版间隔 ≥ 45 天。曲线上用浅色竖带标出。
 *  - **重构**：字数几乎没变（|Δ| ≤ 前值 5%）却删掉 ≥ 30 行 —— 大段重写/搬移，字数骗人的那种改动。
 *  - **疑似合并/搬迁**：字数跌到原来一半以下且删 ≥ 80 行（内容被搬走/并入别处）。
 */

import { svgEl } from "./svg";
import type { FileVersion } from "../models";

const W = 720;
const H_DESKTOP = 120;
const H_MOBILE = 150;
const PAD_L = 40;
const PAD_R = 14;
const PAD_T = 12;
const PAD_B = 20;

/** 静默判定：相邻两版间隔（天） */
export const SILENT_DAYS = 45;
/** 大改：绝对字数门槛 / 相对门槛 / 增删行合计门槛 */
export const BIG_WORDS_ABS = 400;
export const BIG_WORDS_RATIO = 0.25;
export const BIG_LINES = 60;
/** 重构：字数变动比例上限 + 删除行门槛 */
export const REFACTOR_RATIO = 0.05;
export const REFACTOR_REMOVED = 30;
/** 疑似合并/搬迁：字数跌到原来的多少倍以下 + 删除行门槛 */
export const MOVE_DROP_TO = 0.5;
export const MOVE_REMOVED = 80;
/** 点数超过这个值就只画折线，不画每个点（防糊成一团） */
const MAX_DOTS = 300;
/** 框选至少要这么宽（像素）才算"选区间"，否则当误触 */
const MIN_SELECT_PX = 14;
/** 缩放快捷键窗口 */
const ZOOM_YEAR_MS = 365 * 86400000;
const ZOOM_QUARTER_MS = 92 * 86400000;

export type VersionEventKind = "birth" | "big" | "silent" | "refactor" | "move";

export interface VersionEventMark {
	/** 在**正序**数组里的下标 */
	index: number;
	kind: VersionEventKind;
	/** 悬浮说明 */
	label: string;
	/** 静默事件：这一版与上一版之间隔了多少天 */
	days?: number;
}

export interface VersionSparklineOptions {
	selectedRef?: string;
	onPick: (v: FileVersion) => void;
	isMobile?: boolean;
}

function tsOf(v: FileVersion): number {
	const t = Date.parse(v.timestamp);
	return Number.isFinite(t) ? t : 0;
}

function fmtN(n: number): string {
	const v = Math.round(n);
	if (v >= 10000) return `${(v / 10000).toFixed(1).replace(/\.0$/, "")}万`;
	if (v >= 1000) return `${(v / 1000).toFixed(1).replace(/\.0$/, "")}k`;
	return String(v);
}

function fmtDay(ts: number): string {
	return new Date(ts).toLocaleDateString("zh-CN", { year: "2-digit", month: "2-digit", day: "2-digit" });
}

/**
 * 把刻度步长归到 1 / 2 / 5 × 10ⁿ。
 *
 * 直接用 `max/3` 会得到 4k / 2.7k / 1.3k 这种刻度（2026-10-30 真渲染时看到的），
 * 曲线没必要为了"贴顶"牺牲刻度可读性 —— 宁可顶部留白。
 */
function niceStep(raw: number): number {
	if (!(raw > 0)) return 1;
	const exp = Math.pow(10, Math.floor(Math.log10(raw)));
	const f = raw / exp;
	const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
	return nice * exp;
}

function dayGap(a: FileVersion, b: FileVersion): number {
	const d = tsOf(a) - tsOf(b);
	return d > 0 ? Math.round(d / 86400000) : 0;
}

/**
 * 从版本序列推事件点。`ordered` 必须是**时间正序**（旧 → 新）。
 */
export function detectVersionEvents(ordered: FileVersion[]): VersionEventMark[] {
	const out: VersionEventMark[] = [];
	if (ordered.length === 0) return out;
	out.push({ index: 0, kind: "birth", label: "首次记录" });

	for (let i = 1; i < ordered.length; i++) {
		const cur = ordered[i];
		const prev = ordered[i - 1];
		const delta = cur.words - prev.words;
		const absDelta = Math.abs(delta);
		const ratio = prev.words > 0 ? absDelta / prev.words : absDelta > 0 ? 1 : 0;
		const lines = cur.addedLines + cur.removedLines;
		const days = dayGap(cur, prev);

		if (days >= SILENT_DAYS) {
			out.push({ index: i, kind: "silent", label: `静默 ${days} 天后再次改动`, days });
		}
		// 疑似合并/搬迁：字数腰斩 + 删了很多行。**必须排在「大改」之前** ——
		// 腰斩本身也满足大改的判据，先判大改就永远看不到这条更具体的解释。
		if (prev.words >= 400 && cur.words <= prev.words * MOVE_DROP_TO && cur.removedLines >= MOVE_REMOVED) {
			out.push({
				index: i,
				kind: "move",
				label: `疑似合并/搬迁：字数 ${prev.words} → ${cur.words}（删 ${cur.removedLines} 行）`,
			});
			continue;
		}
		// 大改：字数动得多，或增删行很多（内容换血但字数持平的情况交给「重构」）
		if (absDelta >= Math.max(BIG_WORDS_ABS, prev.words * BIG_WORDS_RATIO) || lines >= BIG_LINES) {
			out.push({
				index: i,
				kind: "big",
				label: `大改：${delta >= 0 ? "+" : ""}${delta} 字 · 增删 ${lines} 行`,
			});
			continue;
		}
		// 重构：字数几乎没变，但删了不少行 → 重写/搬移
		if (ratio <= REFACTOR_RATIO && cur.removedLines >= REFACTOR_REMOVED) {
			out.push({ index: i, kind: "refactor", label: `重构：删 ${cur.removedLines} 行但字数几乎不变` });
		}
	}
	return out;
}

/**
 * 建曲线。没有任何字数数据（旧数据/未算）时返回一句说明，不画空图。
 */
export function buildVersionSparkline(versions: FileVersion[], opts: VersionSparklineOptions): HTMLElement {
	const root = document.createElement("div");
	root.className = "vc-spark";

	// 正序（旧 → 新）；时间戳解析失败的排到最后，避免 NaN 打乱坐标
	const ordered = [...versions]
		.filter((v) => Number.isFinite(Date.parse(v.timestamp)))
		.sort((a, b) => tsOf(a) - tsOf(b));
	const withWords = ordered.filter((v) => v.words > 0);

	if (ordered.length < 2 || withWords.length === 0) {
		const tip = document.createElement("div");
		tip.className = "vc-spark-empty";
		tip.textContent =
			ordered.length < 2
				? "只有 1 个版本，画不出曲线（改一次之后这里会出现字数走势）"
				: "这些版本没有字数数据（旧数据或后端未统计），暂时画不出曲线";
		root.appendChild(tip);
		return root;
	}

	const events = detectVersionEvents(ordered);
	const eventAt = new Map<number, VersionEventMark[]>();
	for (const e of events) {
		const arr = eventAt.get(e.index) ?? [];
		arr.push(e);
		eventAt.set(e.index, arr);
	}

	const isMobile = !!opts.isMobile;
	const H = isMobile ? H_MOBILE : H_DESKTOP;
	const chartW = W - PAD_L - PAD_R;
	const chartH = H - PAD_T - PAD_B;
	const baseY = PAD_T + chartH;
	const n = ordered.length;

	const tFirst = tsOf(ordered[0]);
	const tLast = tsOf(ordered[n - 1]);
	const fullSpan = Math.max(1, tLast - tFirst);

	/** 当前视窗；null = 全量（P2 缩放） */
	let win: { t0: number; t1: number } | null = null;

	const chartHost = document.createElement("div");
	chartHost.className = "vc-spark-chart";
	root.appendChild(chartHost);

	// 缩放条：触摸端只给按钮（拖动会和页面滚动抢手势），桌面额外提示可框选
	const zoomBar = document.createElement("div");
	zoomBar.className = "vc-spark-zoom";
	root.appendChild(zoomBar);

	const paint = (): void => {
		const t0 = win ? Math.max(tFirst, Math.min(win.t0, tLast - 1)) : tFirst;
		const t1 = win ? Math.min(tLast, Math.max(win.t1, t0 + 1)) : tLast;
		const span = Math.max(1, t1 - t0);

		// 视窗内的点 + 前后各留一个（保证折线从边界外接进来，不在图里断头）
		let iStart = 0;
		let iEnd = n - 1;
		if (win) {
			iStart = ordered.findIndex((v) => tsOf(v) >= t0);
			if (iStart < 0) iStart = n - 1;
			iStart = Math.max(0, iStart - 1);
			iEnd = n - 1;
			for (let i = n - 1; i >= 0; i--) {
				if (tsOf(ordered[i]) <= t1) {
					iEnd = i;
					break;
				}
			}
			iEnd = Math.min(n - 1, iEnd + 1);
		}
		const visible: number[] = [];
		for (let i = iStart; i <= iEnd; i++) visible.push(i);

		// X 用真实时间轴：长静默期在图上就是一段空白 + 一条缓线，这正是「心电图」要表达的
		const xAt = (i: number): number => PAD_L + ((tsOf(ordered[i]) - t0) / span) * chartW;
		const xClamped = (i: number): number => Math.max(PAD_L, Math.min(PAD_L + chartW, xAt(i)));

		const vTop = Math.max(1, ...visible.map((i) => ordered[i].words));
		const step = niceStep(vTop / 3);
		const top = step * 3;
		const yOf = (w: number): number => baseY - Math.min(1, w / top) * chartH;

		chartHost.empty();
		const svg = svgEl("svg", {
			viewBox: `0 0 ${W} ${H}`,
			class: "vc-spark-svg",
			// 与 km 折线一致：不用 none，否则轴文字横向变形
			preserveAspectRatio: "xMidYMid meet",
		});
		chartHost.appendChild(svg);

		// 静默带：先画在底层，避免盖住折线；带宽够时直接写上天数（用户最想看的数字）
		for (const e of events) {
			if (e.kind !== "silent") continue;
			const x1 = xClamped(e.index - 1);
			const x2 = xClamped(e.index);
			if (x2 < PAD_L || x1 > PAD_L + chartW) continue;
			svg.appendChild(
				svgEl("rect", {
					x: x1,
					y: PAD_T,
					width: Math.max(1, x2 - x1),
					height: chartH,
					class: "vc-spark-silent",
				}),
			);
			if (x2 - x1 >= 46 && e.days) {
				svg.appendChild(
					svgEl(
						"text",
						{ x: (x1 + x2) / 2, y: PAD_T + 11, class: "vc-spark-silent-label", "text-anchor": "middle" },
						`静默 ${e.days} 天`,
					),
				);
			}
		}

		// 网格 + Y 轴（步长取整，3 段）
		for (let k = 0; k <= 3; k++) {
			const v = step * k;
			const y = yOf(v);
			svg.appendChild(svgEl("line", { x1: PAD_L, x2: PAD_L + chartW, y1: y, y2: y, class: "vc-spark-grid" }));
			svg.appendChild(
				svgEl(
					"text",
					{ x: PAD_L - 4, y: y + 3, class: "vc-spark-axis", "text-anchor": "end" },
					fmtN(v),
				),
			);
		}

		// X 轴：只标首尾（这里最需要的是"跨了多久"，不是每个刻度）
		svg.appendChild(
			svgEl(
				"text",
				{ x: PAD_L, y: H - 6, class: "vc-spark-axis", "text-anchor": "start" },
				new Date(t0).toLocaleDateString("zh-CN"),
			),
		);
		svg.appendChild(
			svgEl(
				"text",
				{ x: PAD_L + chartW, y: H - 6, class: "vc-spark-axis", "text-anchor": "end" },
				new Date(t1).toLocaleDateString("zh-CN"),
			),
		);

		// 折线 + 面积
		const pts = visible.map((i) => `${xAt(i).toFixed(1)},${yOf(ordered[i].words).toFixed(1)}`).join(" ");
		svg.appendChild(
			svgEl("polygon", {
				class: "vc-spark-area",
				points: `${xClamped(iStart).toFixed(1)},${baseY.toFixed(1)} ${pts} ${xClamped(iEnd).toFixed(1)},${baseY.toFixed(1)}`,
			}),
		);
		svg.appendChild(svgEl("polyline", { class: "vc-spark-line", points: pts, fill: "none" }));

		// 版本点：点多时只画事件点（否则糊成一团）
		const vn = visible.length;
		const dotsOn = vn <= MAX_DOTS;
		const eventsOnly = !dotsOn;
		for (const i of visible) {
			const v = ordered[i];
			const marks = eventAt.get(i);
			const selected = !!opts.selectedRef && v.ref === opts.selectedRef;
			const kind = marks?.find((m) => m.kind !== "silent")?.kind;
			if (eventsOnly && !kind && !selected) continue;
			if (!eventsOnly && !kind && !selected && vn > 80 && i % 3 !== 0) continue;

			const cx = xAt(i);
			const cy = yOf(v.words);
			const r = selected ? 4.5 : kind === "big" ? 4 : kind ? 3.4 : 2.6;
			const circle = svgEl("circle", {
				cx,
				cy,
				r,
				class: "vc-spark-dot" + (selected ? " is-selected" : "") + (kind ? ` is-${kind}` : ""),
			});
			const title = document.createElementNS("http://www.w3.org/2000/svg", "title");
			title.textContent = `${v.ref === "WORKING" ? "工作区" : (v.versionNo ? `V${v.versionNo} ` : "") + v.ref.slice(0, 7)} · ${v.words} 字 · ${new Date(tsOf(v)).toLocaleDateString("zh-CN")}`;
			circle.appendChild(title);
			// 热区：点太小不好点，套一层透明大圆（移动端尤其重要）
			const hit = svgEl("circle", { cx, cy, r: 9, class: "vc-spark-hit" });
			hit.addEventListener("click", () => opts.onPick(v));
			svg.appendChild(circle);
			svg.appendChild(hit);
		}

		// ── 框选层（桌面）：按住拖动 → 只画这一段 ──
		if (!isMobile) {
			const ghost = svgEl("rect", { class: "vc-spark-selrect", x: 0, y: PAD_T, width: 0, height: chartH });
			ghost.style.display = "none";
			svg.appendChild(ghost);
			let dragFrom: number | null = null;
			const toSvgX = (ev: PointerEvent): number | null => {
				const rect = svg.getBoundingClientRect();
				// jsdom / 未布局时 rect.width 为 0 → 不做框选，避免 NaN
				if (!rect.width) return null;
				const raw = ((ev.clientX - rect.left) / rect.width) * W;
				return Math.max(PAD_L, Math.min(PAD_L + chartW, raw));
			};
			svg.addEventListener("pointerdown", (ev) => {
				const x = toSvgX(ev);
				if (x === null) return;
				dragFrom = x;
			});
			svg.addEventListener("pointermove", (ev) => {
				if (dragFrom === null) return;
				const x = toSvgX(ev);
				if (x === null) return;
				const x1 = Math.min(dragFrom, x);
				const x2 = Math.max(dragFrom, x);
				ghost.style.display = "";
				ghost.setAttribute("x", String(x1));
				ghost.setAttribute("width", String(x2 - x1));
			});
			const finishDrag = (ev: PointerEvent): void => {
				if (dragFrom === null) return;
				const x = toSvgX(ev);
				const from = dragFrom;
				dragFrom = null;
				ghost.style.display = "none";
				if (x === null) return;
				const x1 = Math.min(from, x);
				const x2 = Math.max(from, x);
				// 太窄当误触（用户其实是想点某个点选中版本）
				if (x2 - x1 < MIN_SELECT_PX) return;
				const nt0 = t0 + ((x1 - PAD_L) / chartW) * span;
				const nt1 = t0 + ((x2 - PAD_L) / chartW) * span;
				win = { t0: nt0, t1: nt1 };
				paint();
			};
			svg.addEventListener("pointerup", finishDrag);
			svg.addEventListener("pointercancel", () => {
				dragFrom = null;
				ghost.style.display = "none";
			});
		}

		renderZoomBar(t0, t1, visible.length);
	};

	const renderZoomBar = (t0: number, t1: number, shown: number): void => {
		zoomBar.empty();
		zoomBar.toggleAttribute("hidden", fullSpan < ZOOM_QUARTER_MS * 2);
		if (fullSpan < ZOOM_QUARTER_MS * 2) return;
		const label = zoomBar.createSpan({ cls: "vc-spark-zoomlabel" });
		label.textContent = win ? `${fmtDay(t0)} – ${fmtDay(t1)} · ${shown} 个版本` : `全量 ${n} 个版本`;
		const addBtn = (text: string, onclick: () => void, on: boolean): void => {
			const b = zoomBar.createEl("button", { cls: "vc-spark-zoombtn" + (on ? " is-on" : ""), text });
			b.type = "button";
			b.addEventListener("click", onclick);
		};
		addBtn("全部", () => {
			if (!win) return;
			win = null;
			paint();
		}, !win);
		if (tLast - tFirst > ZOOM_YEAR_MS) {
			addBtn("近 1 年", () => {
				win = { t0: tLast - ZOOM_YEAR_MS, t1: tLast };
				paint();
			}, false);
		}
		if (tLast - tFirst > ZOOM_QUARTER_MS) {
			addBtn("近 3 月", () => {
				win = { t0: tLast - ZOOM_QUARTER_MS, t1: tLast };
				paint();
			}, false);
		}
	};

	paint();

	// 图例：只列出现过的类别（没有大改就别写"大改"）
	const legend = document.createElement("div");
	legend.className = "vc-spark-legend";
	const kinds: Array<[VersionEventKind, string]> = [
		["birth", "首次记录"],
		["big", "大改"],
		["move", "疑似合并/搬迁"],
		["refactor", "重构"],
		["silent", `静默 ≥${SILENT_DAYS} 天`],
	];
	const present = new Set(events.map((e) => e.kind));
	for (const [kind, text] of kinds) {
		if (!present.has(kind)) continue;
		const item = document.createElement("span");
		item.className = `vc-spark-lg vc-spark-lg-${kind}`;
		const dot = document.createElement("span");
		dot.className = "vc-spark-lg-dot";
		item.appendChild(dot);
		item.appendChild(document.createTextNode(text));
		legend.appendChild(item);
	}
	const total = document.createElement("span");
	total.className = "vc-spark-total";
	total.textContent = `${n} 个版本 · 现在 ${fmtN(ordered[n - 1].words)} 字`;
	legend.appendChild(total);
	root.appendChild(legend);

	return root;
}
