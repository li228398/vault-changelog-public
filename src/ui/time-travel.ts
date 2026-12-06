// 文档内时间旅行（Time Travel）：在正在编辑的 Markdown 文件里，按行回溯
// 「这段内容是在哪个时间点新增的」，提供两种交互：
//   1) 内联高亮：拖动日期滑块，晚于该日期才新增的行在文档内原地绿色高亮（不改动文件）；
//   2) 回溯只读视图：按选定日期展示「当日末态」的文档内容，可逐日回放历史。
// 数据来自 ChangeSource 的单文件版本链（git 的历次提交 / 快照的历次版本），
// 通过逐版本行级 LCS 把每一行归因到「引入时间」。
//
// 可选「内嵌时间戳」：把时间戳写成文档内的隐藏 HTML 注释（<!-- vc:YYYY-MM-DD -->），
// 之后重算时直接解析注释得到归属时间，避免反复对全量历史做 diff（减少缓存与计算压力）。
// 该写入默认关闭，且写入时抑制一次快照记录，避免污染历史。

import { EditorView, Decoration, DecorationSet, WidgetType, ViewPlugin, type PluginValue, type ViewUpdate } from "@codemirror/view";
import {
	EditorState,
	RangeSetBuilder,
	StateEffect,
	StateField,
} from "@codemirror/state";
import { Component, MarkdownRenderer, MarkdownView, Modal, Notice, TFile, setIcon } from "obsidian";
import type VaultChangelog from "../main";
import { ModalShell } from "./modal-shell";
import { buildEmptyState } from "./empty-state";
import { MARKER_RE, clearTimestampComments } from "../core/marker-text";
import { DAY_MS, startOfDay, fmtDay } from "../core/day-util";
import { LruCache } from "../core/lru-cache";
import { swallow } from '../core/swallow'

/** 新增行（晚于选定日期）的左侧强调条装饰。每行按引入日期写入 --vc-tt-age，
 *  由 CSS 据此做绿色深浅（见 styles.css 的 .cm-line.vc-tt-add）。 */
function addDecoration(age: number): Decoration {
	return Decoration.line({
		attributes: { class: "vc-tt-add", style: `--vc-tt-age:${age.toFixed(3)}` },
	});
}

/** 下发新的装饰集合到编辑器。 */
export const setTimeTravel = StateEffect.define<DecorationSet>();

export const timeTravelField = StateField.define<DecorationSet>({
	create: () => Decoration.none,
	update(value, tr) {
		value = value.map(tr.changes);
		for (const e of tr.effects) {
			if (e.is(setTimeTravel)) value = e.value;
		}
		return value;
	},
	provide: (f) => EditorView.decorations.from(f),
});

/** 注册到 registerEditorExtension 的扩展数组在 timeTravelRibbonField 声明后于下方组装。 */

/* ---------- 文档内时间旅行「时间轴 ribbon」扩展 ---------- */
/* 仅在内联高亮激活时显示：在编辑器右缘（与变更总览条错开）画一条细带，
   按每行的「引入日期」做绿色深浅，一眼看出文档里哪些段落是何时新增的。
   纯覆盖层：只在带子上画色块，绝不读写/修改文档内容。 */

/** ribbon 数据：各行引入时间（跳过注释行后的口径，与 buildHighlight 对齐）+ 全局 min/max。 */
export interface TimeTravelRibbonData {
	times: (number | null)[];
	min: number;
	max: number;
}

/** 下发 ribbon 数据到编辑器；传 null 收起 ribbon。 */
export const setTimeTravelRibbon = StateEffect.define<TimeTravelRibbonData | null>();

export const timeTravelRibbonField = StateField.define<TimeTravelRibbonData | null>({
	create: () => null,
	update(value, tr) {
		for (const e of tr.effects) {
			if (e.is(setTimeTravelRibbon)) return e.value;
		}
		return value;
	},
});

// 在 ribbon 字段声明之后再组装扩展数组，避免 TDZ 报错
export const timeTravelExtension = [timeTravelField, timeTravelRibbonField];

const TT_RIBBON_GREEN = "46, 160, 67";

/** 注册到 registerEditorExtension 的扩展工厂（闭包持有 plugin 以读取设置决定贴哪一侧）。 */
export function timeTravelRibbonExtension(plugin: VaultChangelog) {
	return ViewPlugin.fromClass(
		class implements PluginValue {
			private el: HTMLElement;
			private view: EditorView;
			private segments: { top: number; h: number; lineNo: number }[] = [];
			private lastData: TimeTravelRibbonData | null = null;

			constructor(view: EditorView) {
				this.view = view;
				this.el = document.createElement("div");
				this.el.className = "vc-tt-ribbon";
				this.el.style.display = "none";
				if (getComputedStyle(view.dom).position === "static") {
					view.dom.style.setProperty("position", "relative");
				}
				view.dom.appendChild(this.el);
				this.el.addEventListener("click", (ev) => this.onClick(ev));
			}

			update(u: ViewUpdate): void {
				const data = this.view.state.field(timeTravelRibbonField);
				if (data !== this.lastData || u.docChanged || u.geometryChanged) {
					this.lastData = data;
					this.paint(data);
				}
			}

			destroy(): void {
				this.el.remove();
			}

			/** 点按 ribbon → 跳到最近色块对应的文档行。 */
			private onClick(ev: MouseEvent): void {
				if (this.segments.length === 0) return;
				const rect = this.el.getBoundingClientRect();
				const y = ev.clientY - rect.top;
				let best = this.segments[0];
				let bestD = Infinity;
				for (const s of this.segments) {
					const d = Math.abs(s.top + s.h / 2 - y);
					if (d < bestD) {
						bestD = d;
						best = s;
					}
				}
				const pos = this.view.state.doc.line(best.lineNo).from;
				this.view.dispatch({
					selection: { anchor: pos },
					effects: EditorView.scrollIntoView(pos, { y: "center" }),
				});
				this.view.focus();
			}

			/** 把文档按「引入日期」聚合成同色块，映射到 ribbon 的纵向位置。 */
			private paint(data: TimeTravelRibbonData | null): void {
				this.el.empty();
				this.segments = [];
				if (!data) {
					this.el.style.display = "none";
					return;
				}
				this.el.style.display = "block";
				// 与变更总览条错开：总览条在右则 ribbon 再往左挪一位，否则贴右缘避让滚动条
				const sbw = Math.max(
					0,
					Math.min(20, this.view.scrollDOM.offsetWidth - this.view.scrollDOM.clientWidth),
				);
				const baseRight = sbw + 2;
				const right =
					plugin.settings.changeRulerSide === "right" ? baseRight + 22 : baseRight;
				this.el.style.right = `${right}px`;
				this.el.style.left = "auto";

				const doc = this.view.state.doc;
				const total = this.view.scrollDOM.scrollHeight || 1;
				const h = this.el.clientHeight || this.view.scrollDOM.clientHeight || 1;
				const span = data.max - data.min || 1;
				let k = 0;
				let runStart = -1;
				let runDay = -1;
				const flush = (endLine: number): void => {
					if (runStart < 0) return;
					try {
						const b0 = this.view.lineBlockAt(doc.line(runStart).from);
						const b1 = this.view.lineBlockAt(doc.line(endLine).from);
						const y0 = b0.top;
						const y1 = b1.top + b1.height;
						const top = (y0 / total) * h;
						const segH = Math.max(2, ((y1 - y0) / total) * h);
						const age = Math.min(1, Math.max(0, (runDay - data.min) / span));
						const alpha = (0.25 + age * 0.6).toFixed(3);
						const seg = document.createElement("div");
						seg.style.position = "absolute";
						seg.style.left = "0";
						seg.style.right = "0";
						seg.style.top = `${top}px`;
						seg.style.height = `${segH}px`;
						// V9（2026-10-15）：原来用硬编码 RGB 常量拼 rgba；改走 CSS 变量 + color-mix，
						// 百分比即原 alpha（0~1 → 0~100%），颜色语义可被主题覆盖。
						seg.style.background = `color-mix(in srgb, var(--vc-tt-green) ${(Number(alpha) * 100).toFixed(1)}%, transparent)`;
						seg.style.borderRadius = "1px";
						seg.title = `引入于 ${fmtDay(runDay)}`;
						this.el.appendChild(seg);
						this.segments.push({ top, h: segH, lineNo: runStart });
					} catch (e) {
					  /* 行尚未渲染（虚拟化），跳过该段 */
					  swallow('ui/time-travel:silent', e)
					}
					runStart = -1;
					runDay = -1;
				};
				for (let i = 1; i <= doc.lines; i++) {
					const lineObj = doc.line(i);
					if (MARKER_RE.test(lineObj.text)) continue;
					const t = data.times[k++];
					if (t === null) {
						flush(i - 1);
						continue;
					}
					const day = startOfDay(t);
					if (day !== runDay) {
						flush(i - 1);
						runStart = i;
						runDay = day;
					}
				}
				flush(doc.lines);
			}
		},
	);
}

/* ---------- 时间旅行时间戳「可见药丸」扩展 ---------- */
/* 默认隐藏（源码仍是 <!-- vc:YYYY-MM-DD -->）；开启「时间戳可见药丸」开关后，
   在编辑模式下把这些隐藏注释行原地渲染成低调的日期小药丸（📌 07-29），
   方便一眼看到每个块的「引入日期」，同时不污染文件正文与导出。 */

/** 切换可见药丸的开关信号。 */
export const setMarkerChipEnabled = StateEffect.define<boolean>();

/** 行首时间戳药丸 widget（替换隐藏注释行，文档源码仍是 <!-- vc:... -->）。 */
class MarkerChipWidget extends WidgetType {
	constructor(
		readonly date: string,
		/** 该时间戳块覆盖的行数，仅用于 hover 提示。 */
		readonly rows: number,
	) {
		super();
	}
	eq(other: MarkerChipWidget): boolean {
		return other.date === this.date && other.rows === this.rows;
	}
	toDOM(): HTMLElement {
		const el = document.createElement("span");
		el.className = "vc-tt-chip";
		// 当年省略年份（与设置说明「📌 07-29」一致），跨年保留完整日期；hover 显示完整日期与块行数
		const year = parseInt(this.date.slice(0, 4), 10) || 2026;
		const label = year === new Date().getFullYear() ? this.date.slice(5) : this.date;
		el.textContent = `📌 ${label}`;
		el.setAttribute(
			"title",
			`引入日期 ${this.date}` + (this.rows > 0 ? ` · 该块 ${this.rows} 行` : ""),
		);
		// 按年份派生一个柔和色相，只染边框，文字保持灰色（低调区分年份）
		const hue = ((year % 12) * 30 + 200) % 360;
		el.style.borderColor = `hsl(${hue} 50% 60%)`;
		return el;
	}
	ignoreEvent(): boolean {
		return true;
	}
}

/** 扫描文档，把所有 <!-- vc:YYYY-MM-DD --> 注释行替换为可见药丸。 */
function buildMarkerChips(state: EditorState): DecorationSet {
	const builder = new RangeSetBuilder<Decoration>();
	const doc = state.doc;
	// 先收齐全部注释行，才能算出「本块到下一块之间」有多少行
	const marks: { from: number; to: number; date: string }[] = [];
	for (let i = 1; i <= doc.lines; i++) {
		const line = doc.line(i);
		const m = MARKER_RE.exec(line.text);
		if (m) marks.push({ from: line.from, to: line.to, date: m[1] });
	}
	for (let k = 0; k < marks.length; k++) {
		const mk = marks[k];
		const startLine = doc.lineAt(mk.from).number;
		// 没有下一个时间戳块就一直算到文末
		const endLine =
			k + 1 < marks.length ? doc.lineAt(marks[k + 1].from).number : doc.lines + 1;
		const rows = Math.max(0, endLine - startLine - 1);
		builder.add(
			mk.from,
			mk.to,
			Decoration.replace({ widget: new MarkerChipWidget(mk.date, rows) }),
		);
	}
	return builder.finish();
}

/** 注册到 registerEditorExtension 的扩展工厂（闭包持有 plugin 以读取设置）。 */
export function markerChipExtension(plugin: VaultChangelog) {
	let enabled = plugin.settings.timeTravelMarkersVisible;
	return StateField.define<DecorationSet>({
		create: (state) => (enabled ? buildMarkerChips(state) : Decoration.none),
		update(value, tr) {
			let signaled = false;
			for (const e of tr.effects) {
				if (e.is(setMarkerChipEnabled)) {
					enabled = e.value;
					signaled = true;
				}
			}
			if (!enabled) return Decoration.none;
			if (signaled || tr.docChanged) return buildMarkerChips(tr.state);
			return value.map(tr.changes);
		},
		provide: (f) => EditorView.decorations.from(f),
	});
}

/** 行级 LCS 超过该行数时退化为「全部视为新增」，避免卡顿。 */
const MAX_LCS_LINES = 1500;

function splitLines(s: string): string[] {
	if (s === "") return [];
	return s.replace(/\r\n/g, "\n").split("\n");
}

function dateMs(iso: string): number {
	return new Date(iso.length <= 10 ? iso + "T00:00:00" : iso).getTime();
}

function fmtClock(ms: number): string {
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 并发受限的 map：最多 limit 个任务同时在飞，返回顺序与输入一一对应。
 *  用于并发读取版本内容（串行 await 在版本多 / 长历史时是主要瓶颈），
 *  同时限制并发以免 git 后端一次拉起过多子进程。 */
export async function mapLimit<T, R>(
	items: T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) {
			const i = next++;
			out[i] = await fn(items[i], i);
		}
	};
	const n = Math.max(1, Math.min(limit, items.length));
	await Promise.all(Array.from({ length: n }, () => worker()));
	return out;
}



/** 行级 LCS：返回 matchedPrev[j] = 上一版本中对应行下标，无匹配为 -1。 */
function lineLCS(prev: string[], cur: string[]): Int32Array {
	const n = prev.length;
	const m = cur.length;
	const matched = new Int32Array(m).fill(-1);
	if (n === 0 || m === 0) return matched;
	const dp: number[][] = Array.from({ length: n + 1 }, () =>
		new Array<number>(m + 1).fill(0),
	);
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			dp[i][j] = prev[i] === cur[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (prev[i] === cur[j]) {
			matched[j] = i;
			i++;
			j++;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			i++;
		} else {
			j++;
		}
	}
	return matched;
}

/** 把 cur 的每一行归因到「引入时间」：与上一份对齐，匹配行继承旧时间，新增行用 introducedAt。 */
export function alignTimes(
	prevLines: string[],
	prevTimes: (number | null)[],
	curLines: string[],
	introducedAt: number,
): (number | null)[] {
	if (prevLines.length > MAX_LCS_LINES || curLines.length > MAX_LCS_LINES) {
		return curLines.map(() => introducedAt);
	}
	const matched = lineLCS(prevLines, curLines);
	const out: (number | null)[] = [];
	for (let j = 0; j < curLines.length; j++) {
		const p = matched[j];
		out.push(p >= 0 ? prevTimes[p] : introducedAt);
	}
	return out;
}

interface CollapsedVersion {
	content: string;
	introAt: number;
}

/** 版本链对齐优化（compute 性能关键路径）：
 *  - 同一自然日只保留「最后一个版本」：滑块 / 回放 / 导出均以自然日为刻度，逐版本时间戳在 UI 上不可见，
 *    日级聚合在行为上等价，却把 LCS 次数从「版本数」降到「天数」；
 *  - 相邻内容完全相同的版本直接跳过（如快照防抖产生的重复版本 / 跨日未改动），沿用上次归因省去整轮 LCS。
 * 入参 contents[i] 必须与 versions[i] 一一对应（已按 timestamp 排序、已剥离时间戳注释）。 */
export function collapseVersions(
	versions: { timestamp: string }[],
	contents: string[],
): CollapsedVersion[] {
	const out: CollapsedVersion[] = [];
	for (let i = 0; i < versions.length; i++) {
		// 日级聚合：同一天的后续版本先跳过，只保留当天最后一个
		const day = startOfDay(dateMs(versions[i].timestamp));
		let j = i;
		while (
			j + 1 < versions.length &&
			startOfDay(dateMs(versions[j + 1].timestamp)) === day
		) {
			j++;
		}
		const content = contents[j];
		// 与上一份内容完全相同（含跨日未改动）→ 不新增 LCS 步，沿用上次归因
		if (out.length > 0 && out[out.length - 1].content === content) {
			i = j;
			continue;
		}
		out.push({ content, introAt: dateMs(versions[j].timestamp) });
		i = j;
	}
	return out;
}

/** 解析文档内已有的时间戳注释，返回「非注释行」的归属时间数组；无注释则返回 null。 */
function parseMarkers(content: string): (number | null)[] | null {
	const lines = splitLines(content);
	const times: (number | null)[] = [];
	let cur: number | null = null;
	let found = false;
	for (const line of lines) {
		const mm = line.match(MARKER_RE);
		if (mm) {
			cur = dateMs(mm[1]);
			found = true;
			continue;
		}
		times.push(cur);
	}
	return found ? times : null;
}

/** 剥离时间戳注释行。 */
function stripMarkers(content: string): string {
	return clearTimestampComments(content);
}

interface TTResult {
	hash: string;
	times: (number | null)[]; // 与 lines 一一对应（已剥离注释行）
	lines: string[];
	min: number;
	max: number;
}

function bounds(times: (number | null)[]): { min: number; max: number } {
	let min = Infinity;
	let max = -Infinity;
	for (const t of times) {
		if (t === null) continue;
		if (t < min) min = t;
		if (t > max) max = t;
	}
	if (!isFinite(min)) {
		min = Date.now();
		max = Date.now();
	}
	if (max <= min) max = min + 1;
	return { min, max };
}

export class TimeTravelManager {
	// 单会话内最多缓存 40 个文件的计算结果（#4：原无上限，大库/长会话会持续累积）。
	// 超过即按 LRU 淘汰最久未访问项；文件内容变化（hash 不符）时会自然重算。
	private cache = new LruCache<string, TTResult>(40);

	constructor(private plugin: VaultChangelog) {}

	isEnabled(): boolean {
		return this.plugin.settings.editorTimeTravel;
	}

	/** 「时间戳可见药丸」开关变化后，向所有打开的 Markdown 编辑器下发重算信号。 */
	setMarkersVisible(on: boolean): void {
		for (const leaf of this.plugin.app.workspace.getLeavesOfType(
			"markdown",
		)) {
			const md = leaf.view as MarkdownView;
			const view = (
				md.editor as unknown as { cm?: EditorView } | undefined
			)?.cm;
			view?.dispatch({ effects: setMarkerChipEnabled.of(on) });
		}
	}

	private activeFile(): TFile | null {
		return this.plugin.app.workspace.getActiveViewOfType(MarkdownView)?.file ?? null;
	}

	private activeView(): EditorView | null {
		const md = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
		const view = (md?.editor as unknown as { cm?: EditorView } | undefined)?.cm;
		return view ?? null;
	}

	private currentContent(path: string): string | null {
		const md = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
		if (!md || md.file?.path !== path) return null;
		return md.editor.getValue();
	}

	/** 计算某文件每行的「引入时间」。优先用内嵌注释；否则对版本链做行级 diff。 */
	async compute(path: string): Promise<TTResult | null> {
		const src = this.plugin.changeSource;
		if (!src) return null;
		const content = this.currentContent(path);
		if (content === null) return null;

		const hash =
			content.length +
			":" +
			(content.length > 200 ? content.slice(0, 100) + content.slice(-100) : content);
		const cached = this.cache.get(path);
		if (cached && cached.hash === hash) return cached;

		// 优先：内嵌时间戳注释（需开启对应设置）
		if (this.plugin.settings.editorTimeTravelEmbed) {
			const parsed = parseMarkers(content);
			if (parsed) {
				const lines = splitLines(stripMarkers(content));
				const result: TTResult = { hash, times: parsed, lines, ...bounds(parsed) };
				this.cache.set(path, result);
				return result;
			}
		}

		const base = stripMarkers(content);
		let lines: string[];
		let times: (number | null)[];

		let hist;
		try {
			hist = await src.getFileHistory(path);
		} catch {
			return null;
		}
		const versions = hist.versions.filter((v) => v.ref !== "WORKING");
		if (versions.length === 0) {
			lines = splitLines(base);
			times = lines.map(() => null);
		} else {
			const ordered = versions.slice().sort((a, b) => a.timestamp.localeCompare(b.timestamp));
			// 并发读取各版本内容（限并发 6）：串行 await 在版本多 / 长历史时是主要瓶颈
			const contents = await mapLimit(ordered, 6, async (v) => {
				try {
					return stripMarkers(await src.getFileContent(v.ref, path));
				} catch {
					return "";
				}
			});
			// 版本链对齐优化：日级聚合 + 相邻相同跳过，把 LCS 次数从「版本数」降到「天数」
			const collapsed = collapseVersions(ordered, contents);
			if (collapsed.length === 0) {
				// ordered.length>0 时 collapsed 至少 1 项；兜底防 TS 未初始化
				lines = splitLines(base);
				times = lines.map(() => null);
			} else {
				let prevLines = splitLines(collapsed[0].content);
				let prevTimes: (number | null)[] = prevLines.map(() => collapsed[0].introAt);
				for (let i = 1; i < collapsed.length; i++) {
					const curLines = splitLines(collapsed[i].content);
					prevTimes = alignTimes(prevLines, prevTimes, curLines, collapsed[i].introAt);
					prevLines = curLines;
				}
				const curLines = splitLines(base);
				times = alignTimes(prevLines, prevTimes, curLines, Date.now());
				lines = curLines;
			}
		}
		const result: TTResult = { hash, times, lines, ...bounds(times) };
		this.cache.set(path, result);
		return result;
	}

	/** 内联高亮：标记「晚于 selected 才新增」的行（跳过注释行以对齐真实文档）。
	 *  传 end 则收窄为「selected ~ end 之间新增」（区间对比模式）。
	 *  每行按「引入日期」做绿色深浅（--vc-tt-age：越大越新越绿），便于一眼区分新增的早晚。 */
	buildHighlight(
		view: EditorView,
		times: (number | null)[],
		selected: number,
		end?: number,
	): DecorationSet {
		let tmin = Infinity;
		let tmax = -Infinity;
		for (const t of times) {
			if (t === null) continue;
			if (t < tmin) tmin = t;
			if (t > tmax) tmax = t;
		}
		if (!isFinite(tmin)) {
			tmin = 0;
			tmax = 1;
		}
		const span = tmax - tmin || 1;
		const doc = view.state.doc;
		const builder = new RangeSetBuilder<Decoration>();
		let k = 0;
		for (let i = 1; i <= doc.lines; i++) {
			const lineObj = doc.line(i);
			if (MARKER_RE.test(lineObj.text)) continue;
			const t = times[k];
			k++;
			if (t !== null && t > selected && (end === undefined || t <= end)) {
				// age∈[0,1]：越接近文件最新引入时间越绿，越旧越淡
				const age = (t - tmin) / span;
				builder.add(lineObj.from, lineObj.from, addDecoration(age));
			}
		}
		return builder.finish();
	}

	/** 回溯：拼接「截至 selected（含）」的行，得到当日末态的文档内容。 */
	reconstruct(times: (number | null)[], lines: string[], selected: number): string {
		const out: string[] = [];
		for (let i = 0; i < lines.length; i++) {
			const t = times[i];
			if (t === null || t <= selected) out.push(lines[i]);
		}
		return out.join("\n");
	}

	/** 清除当前活动编辑器里的时间旅行高亮，并撤掉点按监听与 ribbon。 */
	clearActive(): void {
		this.disableTapReveal();
		const view = this.activeView();
		view?.dispatch({
			effects: [setTimeTravel.of(Decoration.none), setTimeTravelRibbon.of(null)],
		});
	}

	/** 移动端「点按高亮行查看新增日期」：内联高亮激活时，给活动编辑器挂一个委托点击监听。
	 *  监听只在 highlight/range 模式挂上；切到回放或显式 clearActive 时移除。 */
	private tapView: EditorView | null = null;
	private tapHandler: ((e: MouseEvent) => void) | null = null;
	private tapTimes: (number | null)[] | null = null;

	enableTapReveal(view: EditorView, times: (number | null)[]): void {
		this.tapTimes = times;
		if (this.tapView === view && this.tapHandler) return; // 已挂，避免重复
		this.disableTapReveal();
		this.tapView = view;
		const handler = (e: MouseEvent): void => {
			if (!this.tapTimes) return;
			const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
			if (pos === null) return;
			const lineNo = view.state.doc.lineAt(pos).number;
			if (MARKER_RE.test(view.state.doc.line(lineNo).text)) return; // 时间戳注释行不参与
			// 把「文档行号」映射成「第 k 个非注释行」，对应 times[k]（与 buildHighlight 同口径）
			let k = 0;
			for (let i = 1; i < lineNo; i++) {
				if (!MARKER_RE.test(view.state.doc.line(i).text)) k++;
			}
			const t = this.tapTimes[k];
			if (t === null || t === undefined) return;
			view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "center" }) });
			new Notice(`🟢 新增于 ${fmtDay(t)} ${fmtClock(t)}`);
		};
		this.tapHandler = handler;
		view.contentDOM.addEventListener("click", handler);
	}

	disableTapReveal(): void {
		if (this.tapView && this.tapHandler) {
			this.tapView.contentDOM.removeEventListener("click", this.tapHandler);
		}
		this.tapView = null;
		this.tapHandler = null;
		this.tapTimes = null;
	}

	/** 把时间戳注释写入文档（需开启 editorTimeTravelEmbed）。 */
	async embed(path: string): Promise<boolean> {
		if (!this.plugin.settings.editorTimeTravelEmbed) return false;
		const content = this.currentContent(path);
		if (content === null) return false;
		const computed = await this.compute(path);
		if (!computed) return false;
		const { times, lines } = computed;

		// git 后端下写入时间戳会作为真实改动进入 git 历史，先提醒用户
		if (!this.plugin.snapshot) {
			new Notice(
				"Vault Changelog：当前为 Git 后端，写入时间戳会作为真实改动进入 git 历史；如需避免请改用本地快照后端。",
			);
		}

		const out: string[] = [];
		let i = 0;
		while (i < lines.length) {
			const t = times[i];
			if (t !== null) {
				out.push(`<!-- vc:${fmtDay(t)} -->`);
				let j = i;
				while (j < lines.length && times[j] === t) {
					out.push(lines[j]);
					j++;
				}
				i = j;
			} else {
				out.push(lines[i]);
				i++;
			}
		}
		const newContent = out.join("\n");
		if (newContent === content) return false;

		// 抑制一次快照记录，避免把「写入时间戳」当成一次内容变动污染历史
		this.plugin.snapshot?.markSuppress(path);
		const view = this.activeView();
		if (view) {
			view.dispatch({
				changes: { from: 0, to: view.state.doc.length, insert: newContent },
			});
		}
		this.cache.delete(path);

		// 自动开启「可见药丸」，让你立刻看到刚写入的时间戳（默认仍是不可见，仅本次写入后显形）
		this.plugin.settings.timeTravelMarkersVisible = true;
		this.setMarkersVisible(true);
		await this.plugin.saveSettings();

		new Notice(
			"已写入隐藏时间戳注释（<!-- vc:日期 -->）。已为你开启 📌 可见药丸；要移除：重开「时间旅行·本文档」点「清除时间戳」，或命令面板搜「清除时间旅行时间戳」。",
		);
		return true;
	}

	/** 清除当前活动编辑器里的时间戳注释行（<!-- vc:日期 -->），对称于 embed。 */
	async clearMarkers(path: string): Promise<boolean> {
		const content = this.currentContent(path);
		if (content === null) return false;
		const newContent = clearTimestampComments(content);
		if (newContent === content) return false;
		this.plugin.snapshot?.markSuppress(path);
		const view = this.activeView();
		if (view) {
			view.dispatch({
				changes: { from: 0, to: view.state.doc.length, insert: newContent },
			});
		}
		this.cache.delete(path);
		return true;
	}
}

/** 时间旅行控制弹窗：日期滑块 + 模式切换（高亮 / 回溯）+ 写入时间戳。 */
export class DocTimeTravelModal extends ModalShell {
	private renderComp = new Component();
	private result: TTResult | null = null;
	private selected = 0;
	private mode: "highlight" | "replay" | "range" = "highlight";
	private ttBodyEl!: HTMLElement;
	private sliderEl!: HTMLInputElement;
	private dateLabelEl!: HTMLElement;
	private dayInfoEl!: HTMLElement;
	/** 区间对比模式的终点（起点复用 selected）。 */
	private rangeEnd = 0;
	private endRowEl!: HTMLElement;
	private endSliderEl!: HTMLInputElement;
	private endLabelEl!: HTMLElement;
	/** 有内容变更的自然日（本地 00:00 时间戳，去重升序），供 ⏮◀▶⏭ 精确跳转。 */
	private changeDays: number[] = [];

	constructor(
		private plugin: VaultChangelog,
		private path: string,
		private manager: TimeTravelManager,
	) {
		super(plugin.app);
	}

	async onOpen(): Promise<void> {
		const file = this.plugin.app.vault.getAbstractFileByPath(this.path);
		const contentEl = this.buildShell(
			`时间旅行 · ${file instanceof TFile ? file.basename : this.path}`,
			"history",
		);
		contentEl.addClass("vc-tt-modal");

		// B1：计算期间先给加载态（逐版本取内容 + 行级 LCS 可能耗时数秒，避免弹窗白屏）
		const loadingEl = contentEl.createDiv({ cls: "vc-tt-loading" });
		loadingEl.createSpan({ cls: "vc-muted", text: "正在计算时间线…" });
		for (let i = 0; i < 3; i++) {
			const line = loadingEl.createDiv({ cls: "vc-skel-line" });
			line.style.width = `${82 - i * 16}%`;
		}

		this.result = await this.manager.compute(this.path);
		loadingEl.remove();
		if (!this.result || this.result.times.length === 0) {
			// P5b：原来的空态是一句裸 <p>，且没有出口
			contentEl.appendChild(
				buildEmptyState({
					icon: "history",
					text: "这个文件还没有版本历史",
					sub: "改动被捕获一次之后，这里就能按日回看内容。",
				}),
			);
			const closeBtn = this.footEl.createEl("button", { text: "关闭" });
			closeBtn.onClickEvent(() => this.close());
			return;
		}

		// B2/B3：变更日清单 + 滑块范围对齐到日界
		this.changeDays = [
			...new Set(
				this.result.times.filter((t): t is number => t !== null).map(startOfDay),
			),
		].sort((a, b) => a - b);
		const minDay = startOfDay(this.result.min);
		const maxDay = startOfDay(this.result.max);
		this.selected = maxDay;

		// 模式切换
		const modeRow = contentEl.createDiv({ cls: "vc-tt-row" });
		const hlBtn = modeRow.createEl("button", { text: "内联高亮", cls: "vc-tt-mode" });
		const rpBtn = modeRow.createEl("button", { text: "回溯视图", cls: "vc-tt-mode" });
		const rgBtn = modeRow.createEl("button", { text: "区间对比", cls: "vc-tt-mode" });
		const syncMode = () => {
			hlBtn.toggleClass("is-active", this.mode === "highlight");
			rpBtn.toggleClass("is-active", this.mode === "replay");
			rgBtn.toggleClass("is-active", this.mode === "range");
			// 终点滑块只在区间对比模式下出现
			this.endRowEl.style.display = this.mode === "range" ? "" : "none";
		};
		hlBtn.onClickEvent(() => {
			this.mode = "highlight";
			this.lastReplayMd = null; // 切走回放后下次进入需重渲
			syncMode();
			this.render();
		});
		rpBtn.onClickEvent(() => {
			this.mode = "replay";
			this.lastReplayMd = null; // 进入回放强制重渲，避免误留高亮视图
			syncMode();
			this.render();
		});
		rgBtn.onClickEvent(() => {
			this.mode = "range";
			this.lastReplayMd = null;
			syncMode();
			this.render();
		});

		// 日期滑块
		const sliderRow = contentEl.createDiv({ cls: "vc-tt-row" });
		this.sliderEl = sliderRow.createEl("input", { cls: "vc-tt-slider" }) as HTMLInputElement;
		this.sliderEl.type = "range";
		this.sliderEl.min = String(minDay);
		this.sliderEl.max = String(maxDay);
		this.sliderEl.step = String(DAY_MS); // 1 天（min 已对齐日界，刻度即自然日）
		this.sliderEl.value = String(this.selected);
		this.dateLabelEl = sliderRow.createSpan({ cls: "vc-tt-date" });
		this.sliderEl.addEventListener("input", () => {
			this.selected = Number(this.sliderEl.value);
			// 起点越过终点时把终点顶上去，避免区间被拖成空集
			if (this.rangeEnd < this.selected) {
				this.rangeEnd = this.selected;
				this.endSliderEl.value = String(this.rangeEnd);
			}
			this.render();
		});
		// B5：Shift+方向键在「变更日」之间跳，Shift+Home/End 到首尾；
		// 不加 Shift 时交给原生行为（按天步进）。
		this.sliderEl.addEventListener("keydown", (ev) => {
			if (!ev.shiftKey) return;
			const map: Record<string, number | null> = {
				ArrowLeft: this.prevDay(),
				ArrowRight: this.nextDay(),
				Home: this.changeDays[0] ?? null,
				End: this.changeDays[this.changeDays.length - 1] ?? null,
			};
			if (!(ev.key in map)) return;
			ev.preventDefault();
			this.goToDay(map[ev.key]);
		});

		// 区间对比的终点滑块（仅该模式下显示，由 syncMode 控制）
		this.endRowEl = contentEl.createDiv({ cls: "vc-tt-row" });
		this.endRowEl.style.display = "none";
		this.endSliderEl = this.endRowEl.createEl("input", {
			cls: "vc-tt-slider",
		}) as HTMLInputElement;
		this.endSliderEl.type = "range";
		this.endSliderEl.min = String(minDay);
		this.endSliderEl.max = String(maxDay);
		this.endSliderEl.step = String(DAY_MS);
		this.endSliderEl.value = String(maxDay);
		this.endLabelEl = this.endRowEl.createSpan({ cls: "vc-tt-date" });
		this.rangeEnd = maxDay;
		this.endSliderEl.addEventListener("input", () => {
			const v = Number(this.endSliderEl.value);
			// 终点不允许早于起点
			this.rangeEnd = v < this.selected ? this.selected : v;
			this.endSliderEl.value = String(this.rangeEnd);
			this.render();
		});

		// B2：变更日导航，不用盲拖滑块找有变化的日子
		// P5b：⏮ ◀ ▶ ⏭ 四个字符换成线性图标（字符会跟字号漂、也不能着色）
		const navRow = contentEl.createDiv({ cls: "vc-tt-row" });
		const mkNav = (icon: string, tip: string, fn: () => void) => {
			const b = navRow.createEl("button", { cls: "vc-tt-mode vc-tt-navbtn" });
			setIcon(b, icon);
			b.setAttribute("aria-label", tip);
			b.setAttribute("title", tip);
			b.onClickEvent(fn);
		};
		mkNav("chevrons-left", "跳到最早一处变更", () => this.goToDay(this.changeDays[0] ?? null));
		mkNav("chevron-left", "上一个变更日", () => this.goToDay(this.prevDay()));
		mkNav("chevron-right", "下一个变更日", () => this.goToDay(this.nextDay()));
		mkNav("chevrons-right", "跳到最后一处变更", () =>
			this.goToDay(this.changeDays[this.changeDays.length - 1] ?? null),
		);
		this.dayInfoEl = navRow.createSpan({ cls: "vc-tt-date" });

		// 写入时间戳 / 清除时间戳 / 复制时间线 —— P5b：这三个是"带走/落盘"的动作，
		// 从正文顶部的工具行挪进底栏：顶部只留"看"和"导航"，动作统一沉底。
		const embedBtn = this.footEl.createEl("button", { text: "写入时间戳到文档" });
		embedBtn.toggleClass("is-disabled", !this.plugin.settings.editorTimeTravelEmbed);
		embedBtn.onClickEvent(async () => {
			if (!this.plugin.settings.editorTimeTravelEmbed) {
				new Notice("请先在设置中开启「内嵌时间戳注释」");
				return;
			}
			const ok = await this.manager.embed(this.path);
			embedBtn.textContent = ok ? "已写入" : "写入时间戳到文档";
		});
		const clearBtn = this.footEl.createEl("button", { text: "清除时间戳" });
		clearBtn.onClickEvent(async () => {
			const ok = await this.manager.clearMarkers(this.path);
			new Notice(ok ? "已清除本文档的时间戳注释。" : "本文档没有可清除的时间戳注释。");
			if (ok) {
				clearBtn.textContent = "已清除";
				embedBtn.textContent = "写入时间戳到文档";
				embedBtn.removeClass("is-disabled");
			}
		});
		const copyBtn = this.footEl.createEl("button", { text: "复制时间线" });
		copyBtn.setAttribute(
			"title",
			"把「每段的引入日期」整理成 Markdown 报告并复制到剪贴板（不写文件、不改文档）",
		);
		copyBtn.onClickEvent(() => void this.copyTimeline());

		const closeBtn = this.footEl.createEl("button", { text: "关闭" });
		closeBtn.onClickEvent(() => this.close());

		this.ttBodyEl = contentEl.createDiv({ cls: "vc-tt-body" });
		syncMode();
		this.renderComp.load();
		this.render();
	}

	private goToDay(day: number | null): void {
		if (day === null) return;
		this.selected = day;
		this.sliderEl.value = String(day);
		this.render();
	}

	private prevDay(): number | null {
		const prev = this.changeDays.filter((d) => d < this.selected);
		return prev.length ? prev[prev.length - 1] : null;
	}

	private nextDay(): number | null {
		return this.changeDays.find((d) => d > this.selected) ?? null;
	}

	/** 显示当前选中日期在「变更日」序列中的位置。 */
	private updateDayInfo(): void {
		const idx = this.changeDays.indexOf(startOfDay(this.selected));
		this.dayInfoEl.setText(
			this.changeDays.length === 0
				? "无变更日"
				: idx >= 0
					? `第 ${idx + 1}/${this.changeDays.length} 个变更日`
					: `共 ${this.changeDays.length} 个变更日（当前非变更日）`,
		);
	}

	private render(): void {
		if (!this.result) return;
		this.dateLabelEl.setText(fmtDay(this.selected));
		this.endLabelEl.setText(fmtDay(this.rangeEnd));
		this.updateDayInfo();
		if (this.mode === "highlight" || this.mode === "range") {
			this.ttBodyEl.empty();
			const end = this.mode === "range" ? this.rangeEnd : undefined;
			const v = this.getActiveView();
			if (v) {
				const set = this.manager.buildHighlight(v, this.result.times, this.selected, end);
				v.dispatch({
					effects: [
						setTimeTravel.of(set),
						// 同步下发 ribbon 数据：仅高亮模式显示时间轴，一眼看出何处何时新增
						setTimeTravelRibbon.of({
							times: this.result.times,
							min: this.result.min,
							max: this.result.max,
						}),
					],
				});
				this.manager.enableTapReveal(v, this.result.times); // 移动端点按高亮行查看新增日期
			}
			const added = this.result.times.filter((t) => {
				if (t === null || t <= this.selected) return false;
				return end === undefined || t <= end;
			}).length;
			const desc =
				this.mode === "range"
					? `${fmtDay(this.selected)} ~ ${fmtDay(this.rangeEnd)} 之间新增`
					: `${fmtDay(this.selected)} 之后新增`;
			this.ttBodyEl.createEl("p", {
				text: `已在文档内高亮「${desc}」的行（共 ${added} 行）。关闭本窗口后高亮仍保留，点按高亮行可查看其新增日期。`,
			});
			// B4：文档一长，自己滚着找高亮行很痛苦，给一个跳转入口
			if (added > 0) {
				const jumpRow = this.ttBodyEl.createDiv({ cls: "vc-tt-row" });
				const jumpBtn = jumpRow.createEl("button", {
					text: "跳到下一处新增",
					cls: "vc-tt-mode",
				});
				jumpBtn.onClickEvent(() => {
					const view = this.getActiveView();
					if (!view) return;
					const pos = this.firstAddedPos(view);
					if (pos === null) return;
					view.dispatch({
						selection: { anchor: pos },
						effects: EditorView.scrollIntoView(pos, { y: "center" }),
					});
					view.focus();
				});
			}
		} else {
			this.renderReplay();
		}
	}

	/** 回放视图：拖动滑块时整篇 Markdown 重渲很卡（大文档 / 手机端尤甚），故去抖 + 内容未变跳过重渲。 */
	private replayTimer: number = 0;
	private replayToken: number = 0;
	private lastReplayMd: string | null = null;

	private renderReplay(): void {
		const md = this.manager.reconstruct(
			this.result!.times,
			this.result!.lines,
			this.selected,
		);
		// 内容未变（相邻日期之间无行变化）且 body 已显示该内容 → 直接跳过，避免整篇重渲
		if (md === this.lastReplayMd) return;
		this.lastReplayMd = md;
		// 先给加载态（骨架），拖动期间既不空白也不重复重渲
		this.ttBodyEl.empty();
		const loading = this.ttBodyEl.createDiv({ cls: "vc-tt-loading" });
		loading.createSpan({ cls: "vc-muted", text: "正在渲染历史内容…" });
		for (let i = 0; i < 3; i++) {
			const line = loading.createDiv({ cls: "vc-skel-line" });
			line.style.width = `${82 - i * 16}%`;
		}
		const token = ++this.replayToken;
		clearTimeout(this.replayTimer);
		this.replayTimer = window.setTimeout(() => {
			if (token !== this.replayToken) return; // 已被更新的拖动覆盖
			this.paintReplay(md);
		}, 120);
	}

	/** 真正执行整篇 Markdown 重渲（去抖后调用）。 */
	private paintReplay(md: string): void {
		this.manager.clearActive();
		this.ttBodyEl.empty();
		const preview = this.ttBodyEl.createDiv({ cls: "vc-tt-preview" });
		MarkdownRenderer.renderMarkdown(md, preview, this.path, this.renderComp).then(
			() => {},
			() => {},
		);
	}

	/** 第一个「晚于 selected 新增」的非注释行在文档中的起始偏移；没有则 null。
	 *  跳过时间戳注释行，与 buildHighlight 的行号对齐逻辑保持一致。 */
	private firstAddedPos(v: EditorView): number | null {
		if (!this.result) return null;
		const end = this.mode === "range" ? this.rangeEnd : undefined;
		const doc = v.state.doc;
		let k = 0;
		for (let i = 1; i <= doc.lines; i++) {
			const lineObj = doc.line(i);
			if (MARKER_RE.test(lineObj.text)) continue;
			const t = this.result.times[k];
			k++;
			if (t !== null && t > this.selected && (end === undefined || t <= end)) {
				return lineObj.from;
			}
		}
		return null;
	}

	/** 把「每段的引入日期」整理成 Markdown 时间线报告并复制到剪贴板。
	 *  只读取结果、不写文件也不改文档，避免往用户库里塞东西。 */
	private async copyTimeline(): Promise<void> {
		if (!this.result) return;
		const out: string[] = [`# 时间线 · ${this.path}`, ""];
		let cur = "";
		for (let i = 0; i < this.result.lines.length; i++) {
			const t = this.result.times[i];
			const d = t === null ? "未知" : fmtDay(t);
			if (d !== cur) {
				cur = d;
				out.push("", `## ${d}`, "");
			}
			out.push(this.result.lines[i]);
		}
		try {
			await navigator.clipboard.writeText(out.join("\n"));
			new Notice(`时间线已复制到剪贴板（${this.result.lines.length} 行）`);
		} catch {
			new Notice("复制失败，请检查剪贴板权限");
		}
	}

	private getActiveView(): EditorView | null {
		const md = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
		return (md?.editor as unknown as { cm?: EditorView } | undefined)?.cm ?? null;
	}

	onClose(): void {
		clearTimeout(this.replayTimer);
		// 故意不清内联高亮：移动端弹窗会盖住编辑器，关闭后高亮仍保留在文档中，
		// 用户可点按高亮行查看其新增日期（见 manager.enableTapReveal / disableTapReveal）。
		this.renderComp.unload();
		this.contentEl.empty();
	}
}
