// 块手柄 / 触摸带（CM6 扩展，报告 §5 / §6 的落地）。
// ------------------------------------------------------------------
// 这一层是**唯一可能卡**的地方，三条硬护栏（报告 §4.3）在这里实现：
//   ① hover 路径零 IO、零全文遍历 —— 只用 posAtCoords + 预算好的块索引；
//   ② 单块路径每帧 decoration ≤ 2（手柄 widget + 当前块 mark），手柄 DOM 一次建成、复用；
//      （2026-10-16 加多选可见性后多了"选中块 marks"：每块一条，上限 MAX_SELECTION_MARKS，
//       仍是 O(选中数)、不读正文 —— 见 handleDecorations。）
//   ③ updateListener 里不干活：文档一改就清场，指针事件 60ms 节流。
//
// 索引缓存的两级设计（本文件最容易踩的坑）：
//   索引按 `state.doc`（Text 实例）缓存进 WeakMap —— **文档没变就永远命中**，
//   不会"每敲一个字重建一次"。只有文档真变了才重建，且只在 hover / 画带子时才建。
//
// 桌面 vs 移动端（报告 §6；移动端 2026-10-20 改版）：
//   桌面 = 行首 widget（hover 出现，推右约 18px，用户已拍板的默认形态）；
//   桌面 gutter 备选 = 左侧独立带（不推文字、不与正文争手势），只在视口内画；
//   移动端 = **行首内联手柄**：视口内每个块一条、始终可见（当前块实心、其余淡显）。
//            块首行有全角空格缩进时，手柄用负外边距**借最后一格**站进去（正文零位移）——
//            这样不再单占左侧一列，把宽度还给正文（用户 2026-10-20 的诉求）。
//   三套形态共用同一个 StateField、同一份索引、同一个 onActivate 回调 —— 只有渲染不同。
//   （规范 §10 血案：两套 DOM 不能共用一个字段引用；这里 gutter / 桌面 widget / 内联手柄
//     各自独立，gutter 的标记是无状态单例，不存在"后建的覆盖先建的"。）

import {
	RangeSet,
	StateEffect,
	StateField,
	type EditorState,
	type Extension,
	type Range,
	type Text,
} from "@codemirror/state";
import {
	Decoration,
	EditorView,
	GutterMarker,
	WidgetType,
	gutter,
	type BlockInfo,
	type DecorationSet,
} from "@codemirror/view";
import { blockStartOf, buildBlockIndex, type BlockIndex, type BlockKind } from "../core/block-ops";
import { handleIndentOffset } from "../core/block-action-plan";

/** 手柄 / 触摸带的触发来源（动作条可以据此决定位置：桌面浮层 / 移动端贴底）。 */
export type HandleVia = "mouse" | "touch" | "keyboard";

/**
 * 触摸触发时机（2026-10-25 加）：
 *   "release" = 抬手才开（默认）—— 按下不动，手指一移就取消，滚动不受影响；
 *   "press"   = 按下即开（旧行为）。
 */
export type HandleTrigger = "release" | "press";

/**
 * 移动端手柄「轻点」要做什么（2026-10-25 加，可选档）：
 *   "open"   = 轻点就开动作条（默认，现状）；
 *   "cursor" = 淡档手柄（非当前块）轻点**只把光标放进这一块**，开条要靠长按或先让它变成当前块。
 * 这一档治的是"手柄占着行首 → 想点段落第一个字却弹菜单"：靶子还在，但轻点还给正文。
 */
export type HandleTapMode = "open" | "cursor";

/** 一次激活的完整目标：块起点行、块末行、形态。 */
export interface BlockHandleTarget {
	/** 0-based 块起点行 */
	line: number;
	/** 0-based 块末行（含） */
	end: number;
	kind: BlockKind;
	via: HandleVia;
}

/** 宿主回调（由 main.ts 注入，避免这一层依赖 plugin 类型）。 */
export interface BlockHandleHost {
	/** 总开关（默认关）：关 = 不画、不接管事件，等于没有。 */
	isEnabled: () => boolean;
	/**
	 * 用**桌面 gutter 独立带**形态而不是行首 widget：
	 *   只在桌面且设置选了 "gutter" 时为真（"不推文字"的备选形态）。
	 * **移动端恒为假** —— 2026-10-20 起移动端走行首内联手柄（`isTouch` + `mobileHandles`）。
	 * 三套形态共用同一个 StateField / 索引 / onActivate，只有渲染不同。
	 */
	useBand: () => boolean;
	/** 点手柄 / 轻按触摸带 → 交给 B4 弹动作条。 */
	onActivate: (t: BlockHandleTarget) => void;
	/**
	 * 正文被改动（可选）。CM6 里的装饰会自己清场，但**插件层的多选选中集**不在 CM6 里，
	 * 必须由宿主一起清 —— 否则会出现"正文标记没了、『已选 3 块』还在"，接着点删除就会
	 * 落到行号漂移后的**别的块**上（改行号必须清空，B2 的 v1 取舍）。
	 * 只允许改内存态，**不可在这里 dispatch**（CM6 更新期间禁止）。
	 */
	onDocChanged?: () => void;
	/**
	 * 点了已选块行首的**勾选框**（2026-10-16 加）：把这一块移出选中集。
	 *
	 * 为什么是独立回调而不是复用 `onActivate`：`onActivate` 的语义是"**打开动作条**"，
	 * 勾选框的语义是"**改选中集**" —— 两件事混在一个手势里，就是这轮用户反馈的
	 * "点同一块行首既会取消又会弹条，我搞不懂怎么取消"的根因。
	 * 这个回调**会**改选中集（进而 dispatch 重画），所以由宿主在事件里调，不在 CM6 更新期间调。
	 */
	onUncheck?: (line: number) => void;
	/**
	 * 触摸设备判定（2026-10-20 加）：移动端走**行首内联手柄**，不走 hover / 桌面 gutter。
	 * 由宿主注入（`block-actions.isTouchLike`）—— 这一层不反过来 import 它，避免模块环。
	 * 顺带修掉一个真问题：此前"移动端关掉触摸带"会退到桌面 hover 手柄，
	 * 而触摸设备上点一下会触发兼容鼠标事件让手柄闪一下 —— 点不点得中全看运气。
	 */
	isTouch?: () => boolean;
	/**
	 * 移动端手柄显示档（仅触摸设备有意义，2026-10-20 加）：
	 *   "all"     = 视口内每个块都画（默认，始终可见 —— 用户："始终可见更好点击才交互"）；
	 *   "current" = 只画当前块（2026-10-16 的形态）；
	 *   "off"     = 不画（只剩命令面板入口）。
	 */
	mobileHandles?: () => "all" | "current" | "off";
	/**
	 * 触摸触发时机（2026-10-25 加，治"手指划过就弹菜单"的误触）：
	 *   "release" = **抬手才开**（默认）：按下只给按下态反馈，抬手且没滑走才开条；
	 *               手指一动就取消 —— 滚动时划过手柄不会再弹菜单（参考原神的触屏改法）。
	 *   "press"   = 按下即开（2026-10-20 的旧行为，响应最快但最容易误触）。
	 * 不传 → 按 "release" 处理。
	 */
	handleTrigger?: () => HandleTrigger;
	/**
	 * 轻点行为（2026-10-25 加，可选）：`"open"` 默认 / `"cursor"` 淡档轻点只落光标。
	 * 不传 → 按 "open" 处理（与旧行为一致）。
	 */
	handleTapMode?: () => HandleTapMode;
	/**
	 * 淡档手柄轻点（`handleTapMode: "cursor"` 时才会被调到）：把光标放进这一块。
	 * 宿主实现里顺手把"当前块"切到这一块 —— 于是它变成实心，第二次轻点就开条。
	 * 不传 → 退回开动作条（不会出现"点了没反应"）。
	 */
	onCursor?: (t: BlockHandleTarget) => void;
	/**
	 * 连选区间（2026-10-20 加）：桌面 shift+点手柄 / 移动端长按手柄时调它。
	 * 语义 = "从当前起点连选到这一块（含两端与中间全部块）"，由宿主决定起点与批量动作。
	 * 不传 → 该手势退化为普通激活（不会凭空改选中集）。
	 */
	onRange?: (t: BlockHandleTarget) => void;
}

export interface BlockHandleOptions {
	/** 指针节流间隔（ms）。 */
	throttleMs?: number;
	/** 大文档降级阈值（行数）：超过就不做 coords 定位，只认光标行。 */
	degradeLines?: number;
	/** 索引构建器（可注入，单测用它数"建了几次"）。 */
	buildIndex?: (lines: string[]) => BlockIndex;
}

/** 指针节流（ms）：60ms ≈ 每秒最多 16 次判定（报告 §4.2）。 */
export const HANDLE_THROTTLE_MS = 60;
/** 大文档降级阈值（行）：与报告 §4.4 一致。 */
export const HANDLE_DEGRADE_LINES = 20000;

/** 下发"hover / 触摸落在哪一行"（行号任意，field 会归一到块起点）。传 null = 收起。 */
export const setHandleLine = StateEffect.define<number | null>();

/**
 * 下发「多选选中了哪些块」（0-based 块起点行）。传 null / 空数组 = 清空。
 * 2026-10-16 加：此前多选只有"已选 N 块"这句标题，**正文里看不出选了哪些**
 * （看不见就谈不上"接着点"），所以选中集必须同步进 CM6 才画得出来。
 */
export const setSelectedLines = StateEffect.define<number[] | null>();

/** 画出来的选中块上限（= 默认多选上限 200）：再多也只是屏幕噪声，装饰量不该无限长。 */
export const MAX_SELECTION_MARKS = 200;

/** 移动端长按 = 连选区间（ms）。小于它算轻按（开动作条），大于等于它算"选到这儿"。 */
export const HANDLE_LONGPRESS_MS = 350;
/** 长按判定允许的位移（px）：手指在走 = 在滚动，取消长按。 */
const LONGPRESS_MOVE_SLOP = 10;
/** 触摸后这段时间内的 mousedown 视为浏览器补发的兼容鼠标事件，不再补一枪。 */
const TOUCH_MOUSE_GUARD_MS = 600;

/**
 * 抬手判定（"抬手才开"方案的核心，纯函数便于单测）：
 * 只有**没滑走**（滚动 / 手指在移）且**没被长按吃掉**（长按 = 连选区间）时才开条。
 * 这两条正是误触的两个来源：滚动起手落在手柄上、按住想滚动却被当成点击。
 */
export function shouldOpenOnRelease(moved: boolean, longPressed: boolean): boolean {
	return !moved && !longPressed;
}

/**
 * 抬手那一下该干什么（纯函数，单测锁行为）：
 *   "cursor" 档下的**淡档**手柄 → 只落光标（把"轻点"还给正文）；
 *   其余情况（默认档 / 当前块实心手柄）→ 开动作条。
 * 长按是另一条路：多选态下连选区间，非多选态退化为开条（见 `handleRangeActivated`）。
 */
export function tapActionOnRelease(o: { tapMode: HandleTapMode; cur: boolean }): "menu" | "cursor" {
	return o.tapMode === "cursor" && !o.cur ? "cursor" : "menu";
}

/**
 * 区间起点（0-based 块起点行；null = 没有区间/未多选）。
 * 与 `selectedLinesField` 同一套镜像：选中集在插件层（BlockSelection），
 * 这里只镜像"起点是谁"给装饰层用 —— 起点块的勾选框要显示「起」而不是「✓」，
 * 两点定区间时"头在哪"必须看得见，否则用户不知道下一个长按会从哪儿开始连。
 */
export const setAnchorLine = StateEffect.define<number | null>();

export const anchorLineField = StateField.define<number | null>({
	create: () => null,
	update(value, tr) {
		for (const e of tr.effects) if (e.is(setAnchorLine)) return e.value;
		if (tr.docChanged) return null; // 行号漂移 → 清空（与选中集同口径）
		return value;
	},
});

/**
 * 选中块的行集合（**与手柄 field 分开**：手柄是 hover 态、选中集是持久态）。
 * 文档一改就清空 —— 行号会漂移，画在错的行上比不画更危险（B2 同一取舍）。
 */
export const selectedLinesField = StateField.define<number[] | null>({
	create: () => null,
	update(value, tr) {
		for (const e of tr.effects) if (e.is(setSelectedLines)) return normalizeSelected(e.value);
		if (tr.docChanged) return null;
		return value;
	},
});

/** 归一：去重、升序、丢非整数、截到上限。 */
function normalizeSelected(lines: number[] | null): number[] | null {
	if (!lines || lines.length === 0) return null;
	const out = [...new Set(lines.filter((l) => Number.isInteger(l) && l >= 0))].sort(
		(a, b) => a - b,
	);
	return out.length ? out.slice(0, MAX_SELECTION_MARKS) : null;
}

/** StateField 的值：null = 不显示。 */
export interface HandleValue {
	/** 0-based 块起点行 */
	line: number;
	/** 0-based 块末行（含） */
	end: number;
	kind: BlockKind;
}

const EMPTY: HandleValue | null = null;

interface Resolved {
	throttleMs: number;
	degradeLines: number;
	buildIndex: (lines: string[]) => BlockIndex;
}

const DEFAULT_RESOLVED: Resolved = {
	throttleMs: HANDLE_THROTTLE_MS,
	degradeLines: HANDLE_DEGRADE_LINES,
	buildIndex: buildBlockIndex,
};

// host → 选项 / field 的映射（每个插件实例一套，避免两个编辑器互相串味）
const OPT_CACHE = new WeakMap<BlockHandleHost, Resolved>();
const FIELD_CACHE = new WeakMap<BlockHandleHost, StateField<HandleValue | null>>();
/** 文档 → 块索引。**键是 Text 实例**：文档没变就命中，绝不每次 hover 重建。 */
const INDEX_CACHE = new WeakMap<Text, BlockIndex>();

/** 取（必要时建）当前文档的块索引。 */
function indexOf(state: EditorState, o: Resolved): BlockIndex {
	const hit = INDEX_CACHE.get(state.doc);
	if (hit) return hit;
	const idx = o.buildIndex(state.doc.toString().split("\n"));
	INDEX_CACHE.set(state.doc, idx);
	return idx;
}

/** 是否已降级（超大文档）。 */
function isDegraded(state: EditorState, o: Resolved): boolean {
	return state.doc.lines > o.degradeLines;
}

/** 光标所在的 0-based 行号。 */
function cursorLine(state: EditorState): number {
	return state.doc.lineAt(state.selection.main.head).number - 1;
}

/** 行号 → 块（带末行与形态）；不是块返回 null。 */
export function resolveHandle(
	state: EditorState,
	lineNo: number,
	o: Resolved = DEFAULT_RESOLVED,
): HandleValue | null {
	if (lineNo < 0 || lineNo >= state.doc.lines) return null;
	const start = blockStartOf(indexOf(state, o), lineNo);
	if (start === null) return null;
	const info = indexOf(state, o).get(start);
	if (!info) return null;
	return { line: start, end: info.end, kind: info.kind };
}

/**
 * hover 路径的判定：**降级文档直接返回 null**（不做 coords 定位，成本与文档大小无关）。
 * 这是 §4.4 的实现，也是单测要锁的契约之一。
 */
export function planHandle(
	state: EditorState,
	lineNo: number | null,
	o: Resolved = DEFAULT_RESOLVED,
): HandleValue | null {
	if (lineNo === null) return null;
	if (isDegraded(state, o)) return null;
	return resolveHandle(state, lineNo, o);
}

/**
 * 建（或取）该宿主的 StateField。
 * 刻意做成"按宿主缓存"：扩展数组里和单测里拿到的是**同一个** field，否则读不到值。
 */
export function blockHandleField(
	host: BlockHandleHost,
	opts: BlockHandleOptions = {},
): StateField<HandleValue | null> {
	OPT_CACHE.set(host, { ...DEFAULT_RESOLVED, ...(OPT_CACHE.get(host) ?? {}), ...opts });
	const cached = FIELD_CACHE.get(host);
	if (cached) return cached;

	const field = StateField.define<HandleValue | null>({
		create: () => EMPTY,
		update(value, tr) {
			const o = OPT_CACHE.get(host) ?? DEFAULT_RESOLVED;
			if (!host.isEnabled()) return EMPTY;
			for (const e of tr.effects) {
				if (e.is(setHandleLine)) return planHandle(tr.state, e.value, o);
			}
			// 文档一改行号就漂 —— 清场最安全（B2 的选中集也是这个口径）
			if (tr.docChanged) return EMPTY;
			// 降级模式：不做 coords，只认光标行（O(1)，与文档大小无关）
			if (tr.selection && isDegraded(tr.state, o)) {
				return resolveHandle(tr.state, cursorLine(tr.state), o);
			}
			return value;
		},
	});
	FIELD_CACHE.set(host, field);
	return field;
}

/**
 * 构建装饰，两类：
 *   · **当前块**（手柄指着的 / 动作条正操作的那块）：`vc-bh-active` + 桌面手柄 widget，
 *     这条路径恒 ≤ 2 个装饰（报告 §4.3 硬护栏）；
 *   · **多选选中块**（2026-10-16 加）：每块一条 `vc-bh-selected`，让"选了哪些块"看得见。
 *     上限 `MAX_SELECTION_MARKS`；仍然 O(选中数)、不读正文（块末行从**已缓存的索引**取）。
 *     当前块若也在选中集里，只画它那一条（当前块优先，见下面循环里的注释）。
 *
 * 移动端不在这里挂手柄 widget（改由 inlineHandles 的视口内联手柄画，见下方），只留区间 mark。
 * 刻意做成"传 state"而不是挂在 `provide` 里：这样单测**不用建 EditorView** 就能断言装饰数量。
 */
export function handleDecorations(state: EditorState, host: BlockHandleHost): DecorationSet {
	if (!host.isEnabled()) return Decoration.none; // 总开关关 = 连选中块标记也不画
	const o = OPT_CACHE.get(host) ?? DEFAULT_RESOLVED;
	const idx = indexOf(state, o);
	const field = FIELD_CACHE.get(host);
	const v = field ? state.field(field, false) : undefined;
	const selected = state.field(selectedLinesField, false);
	const anchor = state.field(anchorLineField, false);

	// 行集合 = 选中块 ∪ 当前块（升序遍历，保证 Range 有序）
	const lines = new Set<number>(selected ?? []);
	if (v) lines.add(v.line);

	const inSet = new Set(selected ?? []);
	const out: Range<Decoration>[] = [];
	let curFrom: number | null = null;
	for (const line of [...lines].sort((a, b) => a - b)) {
		const range = blockLineRange(state, idx, line);
		if (!range) continue;
		// 当前块优先：它带着"你正在操作它"的信息，**只画琥珀那一条**。
		// （同时挂两个类会让底色/竖条互相覆盖 —— 实测会并排出现两根 3px 细线，很脏；
		//   "当前块也在选中集里"这件事由动作条标题的「当前第 i 块」交代，不需要双重描边。）
		const cls = v && line === v.line ? "vc-bh-active" : "vc-bh-selected";
		out.push(Decoration.mark({ class: cls }).range(range.from, range.to));
		if (v && line === v.line) curFrom = range.from;
		// 已选块的行首再挂一个**勾选框**（点它 = 移出选中集，2026-10-16 加）。
		// 只在**真在选中集里**的块上挂（当前块若只是 hover、并没选中，不该出现可点的框）。
		// 区间起点那块显示「起」而不是「✓」（2026-10-20）：同一个槽位换字，不增加几何，
		// 也不引入第二种取消入口 —— 点它仍然只是"把这块移出选中集"。
		if (inSet.has(line) && host.onUncheck) {
			out.push(
				Decoration.widget({
					widget: new CheckWidget(host, line, line === anchor),
					side: -1, // 排在行首正文**之前**
				}).range(range.from),
			);
		}
	}
	// 桌面行首手柄：**触摸端不挂**（移动端走 inlineHandles 的视口内联手柄，
	// 两处都画会重影）。
	if (v && curFrom !== null && !host.useBand() && !host.isTouch?.()) {
		out.push(
			Decoration.widget({
				widget: new HandleWidget(host, v),
				side: 1,
			}).range(curFrom),
		);
	}
	return out.length ? Decoration.set(out, true) : Decoration.none;
}

/** 块的行区间在文档里的位置（不是块起点 / 越界 → null）。只查索引，不碰正文。 */
function blockLineRange(
	state: EditorState,
	idx: BlockIndex,
	line: number,
): { from: number; to: number } | null {
	if (line < 0 || line >= state.doc.lines) return null;
	const info = idx.get(line);
	if (!info) return null;
	const end = info.end >= line && info.end < state.doc.lines ? info.end : line;
	const a = state.doc.line(line + 1);
	const b = state.doc.line(end + 1);
	if (b.to <= a.from) return null;
	return { from: a.from, to: b.to };
}

/** 手柄 DOM：一次建成、随 widget 复用（不每次 hover 新建）。 */
class HandleWidget extends WidgetType {
	private dom: HTMLElement | null = null;

	constructor(
		private host: BlockHandleHost,
		private v: HandleValue,
	) {
		super();
	}

	/** 同一块就复用 DOM（CM6 靠 eq 决定是否重建）。 */
	eq(other: HandleWidget): boolean {
		return other.v.line === this.v.line && other.v.end === this.v.end;
	}

	toDOM(): HTMLElement {
		if (this.dom) return this.dom;
		const el = document.createElement("span");
		el.className = "vc-bh-handle";
		el.setAttribute("role", "button");
		el.setAttribute("tabindex", "0");
		el.setAttribute("aria-label", "块操作");
		el.title = "块操作";
		// mousedown 必须拦掉：否则会把光标挪走，动作条还没弹出来选区就变了
		el.addEventListener("mousedown", (ev) => {
			ev.preventDefault();
			ev.stopPropagation();
			// shift+点 = 连选区间（桌面两点定区间的捷径；移动端是长按）。
			// 起点与"是否在多选态"由宿主判断 —— 这里只负责把意图报上去。
			if (ev.shiftKey && this.host.onRange) {
				this.host.onRange({
					line: this.v.line,
					end: this.v.end,
					kind: this.v.kind,
					via: "mouse",
				});
				return;
			}
			this.fire("mouse");
		});
		// 键盘可达（§10#2）：Enter/Space 自己处理，并 stopPropagation
		// —— anchor-guard 用最高优先级 keymap 拦了 Enter，不拦会连带触发它
		el.addEventListener("keydown", (ev) => {
			if (ev.key !== "Enter" && ev.key !== " ") return;
			ev.preventDefault();
			ev.stopPropagation();
			this.fire("keyboard");
		});
		this.dom = el;
		return el;
	}

	destroy(dom: HTMLElement): void {
		if (dom === this.dom) this.dom = null;
	}

	/** 事件发生在手柄里 → 编辑器当没看见（交给上面两个监听器）。 */
	override ignoreEvent(): boolean {
		return true;
	}

	private fire(via: HandleVia): void {
		this.host.onActivate({ line: this.v.line, end: this.v.end, kind: this.v.kind, via });
	}
}

/**
 * 已选块行首的**勾选框**（2026-10-16 加）：点一下 = 把这块移出选中集。
 *
 * 为什么要单独一个控件：用户反馈"能选第二第三块，但不知道怎么取消"。根因是原来
 * **取消藏在"再点同一块的行首"里**，而那个手势同时还会弹动作条、桌面手柄又只在 hover 时出现。
 * 现在拆开：**行首手柄/触摸带 = 只负责打开动作条（加入是幂等的）；勾选框 = 只负责取消**。
 *
 * 定位靠 CSS 的**负外边距**（不是绝对定位）：盒子左侧留白直接从行的左内边距里"借"，
 * 文字位置不变（left -16px + 宽 14px + 右 margin 2px ≈ 净位移 0），
 * 也就不需要给 `.cm-line` 加 `position: relative` 这种全局改动。
 */
class CheckWidget extends WidgetType {
	constructor(
		private host: BlockHandleHost,
		private line: number,
		/** true = 这一块同时是**区间起点** → 显示「起」而不是「✓」（同一个槽位换字）。 */
		private anchor = false,
	) {
		super();
	}

	override eq(o: CheckWidget): boolean {
		return o.line === this.line && o.anchor === this.anchor;
	}

	override toDOM(): HTMLElement {
		const el = document.createElement("span");
		el.className = "vc-bh-check";
		if (this.anchor) el.classList.add("is-anchor");
		el.setAttribute("role", "checkbox");
		el.setAttribute("aria-checked", "true");
		el.setAttribute(
			"aria-label",
			this.anchor
				? `区间起点（第 ${this.line + 1} 行起的块），点它取消选中`
				: `取消选中第 ${this.line + 1} 行起的块`,
		);
		el.tabIndex = 0;
		el.textContent = this.anchor ? "起" : "✓";
		// 取消选中：preventDefault 是不让 Live Preview 把这里当成"点正文"（移动光标 / 摊开源码）；
		// stopPropagation 是别让 CM6 的手柄/触摸带逻辑再收到这次事件。
		const fire = (ev: Event): void => {
			ev.preventDefault();
			ev.stopPropagation();
			this.host.onUncheck?.(this.line);
		};
		el.addEventListener("mousedown", fire);
		el.addEventListener("touchstart", fire);
		// 键盘可达（§10#2）：空格 / 回车都能取消这一块，和原生 checkbox 一致
		el.addEventListener("keydown", (ev: KeyboardEvent) => {
			if (ev.key !== " " && ev.key !== "Enter") return;
			fire(ev);
		});
		return el;
	}

	override ignoreEvent(): boolean {
		return true; // 事件由我们自己消费，别让 CM6 再处理一遍
	}
}

/**
 * 移动端触摸带：gutter 里的标记（无状态单例，不存在两套 DOM 抢字段的问题）。
 *
 * 2026-10-16 用户反馈「移动端看不到块操作按钮 … 我希望优化可以借鉴电脑端能看到一个操作柄」：
 * 触摸设备**没有 hover**，而带子原先"平时完全透明"→ 整个功能在手机上等于没有入口。
 * 现在分两档：**当前块**那条画成可见拖柄（`.vc-bh-band-cur`，点阵与桌面手柄同一套语言），
 * 其余块起点仍是透明热区 —— 既给出看得见的入口，又不至于每行一条彩条（噪声）。
 */
class BandMarker extends GutterMarker {
	/** true = 当前块那条（要看得见） */
	override elementClass: string;

	constructor(cur: boolean) {
		super();
		this.elementClass = cur ? "vc-bh-band vc-bh-band-cur" : "vc-bh-band";
	}
}
const BAND = new BandMarker(false);
const BAND_CUR = new BandMarker(true);

/** 视口内、属于块起点的行（0-based，升序）—— 纯函数，单测直接锁。 */
export function visibleBandLines(index: BlockIndex, fromLine: number, toLine: number): number[] {
	const out: number[] = [];
	for (const start of index.keys()) {
		if (start < fromLine) continue;
		if (start > toLine) break;
		out.push(start);
	}
	return out;
}

/** 桌面 gutter 形态：视口内每个块起点画一条带子。降级文档不画（滚动会频繁重算）。 */
function bandMarkers(view: EditorView, host: BlockHandleHost, o: Resolved): RangeSet<GutterMarker> {
	if (!host.isEnabled() || !host.useBand()) return RangeSet.empty;
	if (isDegraded(view.state, o)) return RangeSet.empty;
	const idx = indexOf(view.state, o);
	// 当前块（field 里的 v）= 光标所在 / 刚点过的块 → 那条带子画成**看得见的拖柄**（见 BandMarker）
	const field = FIELD_CACHE.get(host);
	const curLine = (field ? view.state.field(field, false) : undefined)?.line ?? -1;
	const from = view.state.doc.lineAt(view.viewport.from).number - 1;
	const to = view.state.doc.lineAt(view.viewport.to).number - 1;
	const out: Range<GutterMarker>[] = visibleBandLines(idx, from, to).map((lineNo) =>
		(lineNo === curLine ? BAND_CUR : BAND).range(view.state.doc.line(lineNo + 1).from),
	);
	return RangeSet.of(out, true);
}

// ───────────── 移动端行首内联手柄（2026-10-20：替下左侧一列）─────────────

/** 内联手柄的规划结果（纯数据，单测直接锁；DOM 由 InlineHandleWidget 负责）。 */
export interface InlineHandlePlan {
	line: number;
	end: number;
	kind: BlockKind;
	/** 是不是当前块（实心点阵 + 底色） */
	cur: boolean;
	/** 插入点相对行起点的字符偏移（>0 = 借行首缩进的位置站，正文零位移） */
	offset: number;
}

/**
 * 规划"视口内哪些块要画内联手柄"（纯函数，不碰 DOM）。
 * mode = "current" 只规划当前块；"all" 规划视口内全部块起点（升序）。
 */
export function planInlineHandles(
	idx: BlockIndex,
	textOf: (lineNo: number) => string,
	fromLine: number,
	toLine: number,
	curLine: number | null,
	mode: "all" | "current",
): InlineHandlePlan[] {
	const out: InlineHandlePlan[] = [];
	const push = (line: number): void => {
		const info = idx.get(line);
		if (!info) return;
		out.push({
			line,
			end: info.end,
			kind: info.kind,
			cur: line === curLine,
			offset: handleIndentOffset(textOf(line)),
		});
	};
	if (mode === "current") {
		if (curLine !== null) push(curLine);
		return out;
	}
	for (const line of visibleBandLines(idx, fromLine, toLine)) push(line);
	return out;
}

/**
 * 移动端**行首内联手柄**（2026-10-20 改版：替下左侧 gutter 触摸带）。
 *
 * 为什么换：gutter 带子是一条**常驻的左侧列**（触屏 34px），在 390px 宽的屏幕上
 * 等于永久吃掉 9% 的正文宽度，而且它"平时透明"——用户瞄的是正文行首，点下去
 * 落到文本上 → 光标 + 输入法（用户 2026-10-20 的截图正是这个）。
 * 现在手柄画在行首正文里：始终可见、就在手指自然落点；有首行缩进的段落，
 * 手柄借缩进最后一格站进去（正文零位移），连"推右"都没有。
 *
 * 交互（2026-10-25 改）：**抬手才开**（默认，`handleTrigger: "release"`）——
 * 按下只给"按下态"反馈，抬手且没滑走才开动作条；手指一动就取消。
 * 旧行为（touchstart 即开）保留为 `"press"` 档：手指只要落在手柄上（哪怕本意是滚动）
 * 菜单当场弹出，还顺手 preventDefault 把这次滚动也拦了 —— 这就是用户报的"划过就误触"。
 * 按住 350ms = 连选区间（第二个手势只管一件事）。
 */
class InlineHandleWidget extends WidgetType {
	private dom: HTMLElement | null = null;
	private timer: number | null = null;
	private lastTouch = 0;
	private rangeFired = false;

	constructor(
		private host: BlockHandleHost,
		private v: HandleValue,
		/** true = 当前块（实心点阵 + 底色）；false = 其余块（淡点阵） */
		private cur: boolean,
		/** true = 块首行有全角空格缩进 → 借缩进的位置站，正文零位移 */
		private inIndent: boolean,
	) {
		super();
	}

	override eq(o: InlineHandleWidget): boolean {
		return (
			o.v.line === this.v.line &&
			o.v.end === this.v.end &&
			o.cur === this.cur &&
			o.inIndent === this.inIndent
		);
	}

	toDOM(): HTMLElement {
		if (this.dom) return this.dom;
		const el = document.createElement("span");
		el.className = "vc-bh-handle vc-bh-handle-inline";
		el.classList.add(this.cur ? "is-cur" : "is-faint");
		if (this.inIndent) el.classList.add("is-in-indent");
		el.setAttribute("role", "button");
		el.setAttribute("tabindex", "0");
		el.setAttribute("aria-label", "块操作");
		el.title = "块操作（按住可连选区间）";

		const cancelTimer = (): void => {
			if (this.timer !== null) {
				window.clearTimeout(this.timer);
				this.timer = null;
			}
		};
		const fire = (via: HandleVia): void => {
			this.host.onActivate({ line: this.v.line, end: this.v.end, kind: this.v.kind, via });
		};
		const fireRange = (): void => {
			this.rangeFired = true;
			// 宿主没接连选 → 长按退化为"开条"（否则长按变成"没反应"）
			if (!this.host.onRange) {
				fire("touch");
				return;
			}
			this.host.onRange({
				line: this.v.line,
				end: this.v.end,
				kind: this.v.kind,
				via: "touch",
			});
		};

		// 触摸：**抬手才开**（release，默认）/ 按下即开（press，旧行为）。
		//
		// 为什么改成抬手（2026-10-25 用户反馈"滑动到就触发容易误触"）：
		// 旧代码在 touchstart 里 preventDefault + 立刻开条，手指为了**滚动**而落在手柄上时
		// 菜单会当场弹出，并且 preventDefault 把这次滚动也一起拦掉 —— 两个毛病叠在一起。
		// 抬手触发下：按下只加 `.is-pressed`（视觉反馈），手指一动就取消，
		// **滚动因此完全不受影响**（我们不再在 touchstart 里拦默认行为）。
		let sx = 0;
		let sy = 0;
		let moved = false;
		el.addEventListener(
			"touchstart",
			(ev: TouchEvent) => {
				const t = ev.touches[0];
				sx = t ? t.clientX : 0;
				sy = t ? t.clientY : 0;
				moved = false;
				cancelTimer();
				this.rangeFired = false;
				const trigger = this.host.handleTrigger?.() ?? "release";
				if (trigger === "press") {
					// 旧行为：按下即开。preventDefault 一手拦三：光标不落正文（不弹输入法）、
					// 不长按选字、浏览器不再补发兼容鼠标事件。
					ev.preventDefault();
					ev.stopPropagation();
					this.lastTouch = Date.now();
					// 两档设置互相独立：选了"淡档轻点只落光标"时，按下即生效的那一下也照此办理，
					// 不然两个下拉会打架（"按下即开"会把"轻点落光标"整档废掉）。
					const pressed = tapActionOnRelease({
						tapMode: this.host.handleTapMode?.() ?? "open",
						cur: this.cur,
					});
					if (pressed === "cursor" && this.host.onCursor) {
						this.host.onCursor({
							line: this.v.line,
							end: this.v.end,
							kind: this.v.kind,
							via: "touch",
						});
					} else {
						fire("touch");
					}
				} else {
					el.classList.add("is-pressed");
				}
				// 按住不抬 = 连选区间（轻按开条 / 长按连选：一个手势只干一件事）
				this.timer = window.setTimeout(() => {
					this.timer = null;
					el.classList.remove("is-pressed");
					fireRange();
				}, HANDLE_LONGPRESS_MS);
			},
			{ passive: false },
		);
		el.addEventListener(
			"touchmove",
			(ev: TouchEvent) => {
				const t = ev.touches[0];
				if (!t) return;
				if (
					Math.abs(t.clientX - sx) > LONGPRESS_MOVE_SLOP ||
					Math.abs(t.clientY - sy) > LONGPRESS_MOVE_SLOP
				) {
					moved = true;
					cancelTimer(); // 手指在走 = 在滚动，不是长按
					el.classList.remove("is-pressed");
				}
			},
			{ passive: true },
		);
		el.addEventListener(
			"touchend",
			(ev: TouchEvent) => {
				cancelTimer();
				el.classList.remove("is-pressed");
				// **任何** touch 收尾都上锁：浏览器可能补发兼容 mousedown，而下面那条 mousedown
				// 会直接开条 —— 抬手判定为"不开"时若被它补一枪，误触等于没修（滑走那次尤其要走这里）。
				this.lastTouch = Date.now();
				if ((this.host.handleTrigger?.() ?? "release") === "press") return; // 按下时已开
				if (!shouldOpenOnRelease(moved, this.rangeFired)) return; // 滑走了 / 已连选
				// 抬手这一下才拦默认行为：放光标、合成 mousedown、弹输入法都在这一步发生。
				ev.preventDefault();
				ev.stopPropagation();
				// "cursor" 档：淡档手柄轻点**只落光标**（把轻点还给正文，误触不再弹菜单）。
				// 它随即变成"当前块"（实心），第二次轻点才开条；长按仍可直接开条 / 连选。
				const action = tapActionOnRelease({
					tapMode: this.host.handleTapMode?.() ?? "open",
					cur: this.cur,
				});
				if (action === "cursor" && this.host.onCursor) {
					this.host.onCursor({
						line: this.v.line,
						end: this.v.end,
						kind: this.v.kind,
						via: "touch",
					});
					return;
				}
				fire("touch");
			},
			{ passive: false },
		);
		el.addEventListener("touchcancel", () => {
			cancelTimer();
			el.classList.remove("is-pressed");
			this.lastTouch = Date.now();
		});

		// 鼠标 / 触控笔（带鼠标的平板、或桌面误入移动端形态）：mousedown 即开。
		// 触摸之后浏览器补发的兼容 mousedown 一律忽略（刚开过，别补一枪）。
		el.addEventListener("mousedown", (ev: MouseEvent) => {
			if (this.rangeFired || Date.now() - this.lastTouch < TOUCH_MOUSE_GUARD_MS) return;
			ev.preventDefault();
			ev.stopPropagation();
			if (ev.shiftKey && this.host.onRange) {
				this.host.onRange({
					line: this.v.line,
					end: this.v.end,
					kind: this.v.kind,
					via: "mouse",
				});
				return;
			}
			fire("mouse");
		});
		// 兜底：抬手触发下我们不在 touchstart 里拦默认行为，个别浏览器仍会补一个 click
		// （Live Preview 会拿它去"点正文"）。吞掉这一个 click 不会影响桌面 —— 桌面走上面的 mousedown。
		el.addEventListener("click", (ev: MouseEvent) => {
			ev.preventDefault();
			ev.stopPropagation();
		});
		el.addEventListener("keydown", (ev) => {
			if (ev.key !== "Enter" && ev.key !== " ") return;
			ev.preventDefault();
			ev.stopPropagation();
			fire("keyboard");
		});
		this.dom = el;
		return el;
	}

	destroy(dom: HTMLElement): void {
		if (dom === this.dom) {
			this.dom = null;
		}
	}

	/** 事件发生在手柄里 → 编辑器当没看见（交给上面的监听器）。 */
	override ignoreEvent(): boolean {
		return true;
	}
}

/**
 * 移动端内联手柄的装饰（**视图函数形态**：随视口变化重算）。
 *
 * 为什么不用 StateField：手柄集是"视口内有哪些块"，随滚动变，而 StateField 的
 * compute 拿不到 viewport。`EditorView.decorations` 接受 `(view) => DecorationSet`，
 * CM6 在视口变化时（滚动 → measure → docView.update → updateDeco）会重跑函数输入 ——
 * 与 gutter markers 同一时机，但画在正文里。
 *
 * 成本口径：O(视口内块数)，块末行从**已缓存索引**取、每块只读首行（判缩进借位），
 * 不遍历正文；降级文档（>20000 行）只画当前块一条。
 */
function inlineHandles(view: EditorView, host: BlockHandleHost): DecorationSet {
	if (!host.isEnabled()) return Decoration.none;
	const o = OPT_CACHE.get(host) ?? DEFAULT_RESOLVED;
	if (!host.isTouch?.() || host.useBand()) return Decoration.none; // 桌面不走这条路
	const mode = host.mobileHandles?.() ?? "all";
	if (mode === "off") return Decoration.none;
	const st = view.state;
	const idx = indexOf(st, o);
	const field = FIELD_CACHE.get(host);
	const curLine = (field ? st.field(field, false) : undefined)?.line ?? null;

	const degraded = isDegraded(st, o);
	const from = degraded ? 0 : st.doc.lineAt(view.viewport.from).number - 1;
	const to = degraded ? 0 : st.doc.lineAt(view.viewport.to).number - 1;
	const plans = planInlineHandles(
		idx,
		(n) => st.doc.line(n + 1).text,
		from,
		to,
		curLine,
		degraded ? "current" : mode,
	);
	if (!plans.length) return Decoration.none;
	const out: Range<Decoration>[] = [];
	for (const p of plans) {
		const line = st.doc.line(p.line + 1);
		out.push(
			Decoration.widget({
				widget: new InlineHandleWidget(
					host,
					{ line: p.line, end: p.end, kind: p.kind },
					p.cur,
					p.offset > 0,
				),
				side: 1,
			}).range(line.from + p.offset),
		);
	}
	return Decoration.set(out, true);
}

/**
 * 组装扩展。
 * 开关关闭时：field 恒空、指针处理器直接 return、gutter 不画 —— 与以前完全一样。
 */
export function blockHandleExtension(
	host: BlockHandleHost,
	opts: BlockHandleOptions = {},
): Extension[] {
	const field = blockHandleField(host, opts);
	const o = OPT_CACHE.get(host) ?? DEFAULT_RESOLVED;
	let lastRun = 0;

	return [
		field,
		selectedLinesField,
		anchorLineField,
		EditorView.decorations.compute([field, selectedLinesField, anchorLineField], (state) =>
			handleDecorations(state, host),
		),
		// 移动端行首内联手柄（视图函数形态：视口变化即重算；桌面 / gutter 档返回 none）
		EditorView.decorations.of((view: EditorView) => inlineHandles(view, host)),
		// 正文一改：CM6 侧的两个 field 各自清场，但**插件层的多选选中集**不在 CM6 里，
		// 必须通知宿主一起清（否则"标记没了、已选 N 块还在"，接着删除会落到漂移后的别的块）。
		EditorView.updateListener.of((vu) => {
			if (vu.docChanged) host.onDocChanged?.();
		}),
		// 指针：60ms 节流 + posAtCoords（O(1)），降级文档直接不动。
		// **触摸设备整条跳过**：手机没有 hover，且点一下会触发兼容鼠标事件 ——
		// 放行只会在点击瞬间闪出一个抢不走的手柄（2026-10-20 之前的真 bug）。
		EditorView.domEventHandlers({
			mousemove(ev, view) {
				if (!host.isEnabled() || host.useBand() || host.isTouch?.()) return false;
				const now = Date.now();
				if (now - lastRun < o.throttleMs) return false;
				lastRun = now;
				const st = view.state;
				if (isDegraded(st, o)) return false;
				const pos = view.posAtCoords({ x: ev.clientX, y: ev.clientY });
				const lineNo = pos === null ? null : st.doc.lineAt(pos).number - 1;
				const next = planHandle(st, lineNo, o);
				const cur = st.field(field, false);
				if ((cur?.line ?? null) === (next?.line ?? null)) return false; // 没变就不 dispatch
				view.dispatch({ effects: setHandleLine.of(lineNo) });
				return false;
			},
			mouseleave(_ev, view) {
				if (!host.isEnabled() || host.useBand() || host.isTouch?.()) return false;
				if (view.state.field(field, false)) {
					view.dispatch({ effects: setHandleLine.of(null) });
				}
				return false;
			},
		}),
		// 移动端触摸带：gutter 不与正文争手势，故**轻按即开**（不需要等 350ms 长按，
		// 长按是为了在正文里避让原生选字才存在的；gutter 里没有这个冲突）
		gutter({
			class: "vc-bh-gutter",
			markers: (view) => bandMarkers(view, host, o),
			domEventHandlers: {
				mousedown(view, line: BlockInfo, ev: Event) {
					return bandTap(view, line, host, o, "mouse", ev);
				},
				touchstart(view, line: BlockInfo, ev: Event) {
					return bandTap(view, line, host, o, "touch", ev);
				},
			},
		}),
	];
}

/** 触摸带被点 / 被按：归一到块 → 下发高亮 → 通知 B4 弹动作条。 */
function bandTap(
	view: EditorView,
	line: BlockInfo,
	host: BlockHandleHost,
	o: Resolved,
	via: HandleVia,
	ev: Event,
): boolean {
	if (!host.isEnabled() || !host.useBand()) return false;
	const v = resolveHandle(view.state, view.state.doc.lineAt(line.from).number - 1, o);
	if (!v) return false;
	ev.preventDefault();
	ev.stopPropagation();
	view.dispatch({ effects: setHandleLine.of(v.line) });
	host.onActivate({ line: v.line, end: v.end, kind: v.kind, via });
	return true;
}
