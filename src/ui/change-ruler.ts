// 编辑器「变更总览条」：在编辑器右侧边缘画一条细长竖条，
// 绿段 = 「自打开本文档以来」新增 / 修改的行（GitLens 滚动条风格）。
// 基线下沉为「打开时的最新记录版本」并在本次会话内**冻结**（避免快照自动记录后绿条几秒即消失）；
// 点击 / 点按条子可跳到最近的改动；触摸端加宽加亮，兼顾可见与可点。
// 数据复用 ChangeSource 的版本基线，与「真正的 git」无关，纯本地变动追踪。
//
// 实现要点：
// 1. CM6 ViewPlugin 往 `.cm-editor`（**不随内容滚动**的外层容器）插一个绝对定位的细长条。
// 2. 整篇文档按高度比例映射到条高 → 滚动时无需重算，仅在 doc 变更 / 几何变化时重算。
// 3. **纯覆盖层**：只在条上画色块，绝不读写/修改文档内容。
//
// 视觉遵循 R10/R13：视觉/定位属性用 vis()（!important 兜底），布局属性用 lay()（不加 !important，
// 避免阻断移动端 @media 覆写）。

import { EditorView, ViewPlugin, type PluginValue, type ViewUpdate } from "@codemirror/view";
import { App, MarkdownView, Modal, Platform, TFile, Notice } from "obsidian";
import type VaultChangelog from "../main";
import { computeAddedRanges, type MarkRange } from "../core/change-marks";
import {
	CHANGE_DEBOUNCE_MS as DEBOUNCE_MS,
	CHANGE_MAX_FILE_BYTES as MAX_FILE_BYTES,
	CHANGE_NAV_HIDE_MS as NAV_HIDE_MS,
	CHANGE_NAV_HIDE_MS_TOUCH as NAV_HIDE_MS_TOUCH,
} from "../core/change-thresholds";
import { throttledNotice } from "./notice-throttle";
import { buildEmptyState } from "./empty-state";
import { ModalShell } from "./modal-shell";
import {
	getStableBaseline,
	baselineLabel,
	invalidateBaseline,
	clearBaselines,
} from "../core/stable-baseline";
import {
	MARK_COLORS,
	MARK_LABELS,
	MARK_LIMIT,
	computeSections,
	collectTodoLines,
	densityAlpha,
	findOccurrenceLines,
	isOnEmptyTrack,
	resolveBookmarkLine,
	segmentIndexAt,
	uniqSorted,
	type RulerBookmark,
	type RulerMark,
	type RulerSection,
} from "./change-ruler-marks";
import { swallow } from '../core/swallow'

/**
 * 条子宽度（px）：常态 / 悬停展开。
 * 2026-10-04 调宽：原「常态 3px + 40% 不透明度」在实机里**交互前几乎看不到**（用户反馈），
 * 悬停才 9px/100% —— 等于要求用户先猜到这里有东西再去悬停它。现对齐编辑器总览条
 * （VS Code overview ruler）的可见度：**静默可见、悬停再加宽**用于精确定位。
 */
const STRIP_W = 7;
const STRIP_W_HOVER = 12;
/** 常态 / 悬停时的不透明度：常态已足够看清，悬停全亮。 */
const STRIP_OPACITY = 0.9;
const STRIP_OPACITY_HOVER = 1;
/**
 * 条子自身的轨道底色。只有「有改动的行」才叠色块，故无改动处原本是完全透明的 ——
 * 那会让人连"总览条在哪儿"都看不出来（这也是"几乎看不到"的一半原因）。
 * 给一层极淡的轨道，条子范围即可感知，同时不喧哗。
 */
const STRIP_TRACK = "rgba(150, 150, 150, 0.16)";
/**
 * 色块颜色走 CSS 令牌（2026-11-30）：原先这里硬编码 rgb(46,160,67)/rgb(224,168,0)，
 * 而内联 diff / 时间旅行用 `--vc-mark-add-rgb` / `--vc-mark-dup-rgb`（暗色下会提亮）→
 * 暗色主题里总览条与内联 diff 的「新增」两种颜色，同一语义不一致。
 * 每次渲染读一次（不是每段读），读不到时回退到亮色值，保证不崩。
 */
function markRgb(token: string, fallback: string): string {
	const raw = getComputedStyle(document.body).getPropertyValue(token).trim();
	return raw ? `rgb(${raw})` : fallback;
}

/**
 * 触摸端（手机/平板）：悬停不可用 → 若仍用 3px/0.4 透明度会「几乎不可见且点不到」。
 * 这类设备改用更宽、更不透明的条子，便于看见与点按跳转。
 */
const TOUCH =
	Platform.isMobile ||
	(typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches);
/** 触摸端的常态宽 / 按下宽 / 常态不透明度。桌面常态已放宽到 7px，故触摸端同步到 9px（仍细于旧版 12px）。 */
const STRIP_W_TOUCH = 9;
/** 触摸端点按后的「预览」宽（等效桌面 hover 加宽）。 */
const STRIP_W_TOUCH_PEEK = 18;
const STRIP_OPACITY_TOUCH = 0.95;

/**
 * 靠左侧时总览条需要避让的宽度 = **看得见行号的那一栏**（纯函数，便于单测）。
 *
 * 为什么不再一刀切读整个 `.cm-gutters` 的宽度（2026-10-16 用户报「位置不对、左侧有空白」）：
 * gutter 里除了行号栏，还塞着我们自己的**块操作触摸带**（`.vc-bh-gutter`，触摸端 34px）
 * 以及主题给的折叠栏 —— 全算进去，条子被推到正文左边三十多像素处，屏幕最左侧空出一条
 * （用户原话「总览条没贴边」；他实测「开行号后空白更宽」，正好印证空白来自 gutter 宽度）。
 * 语义上该避让的是**会挡住的东西**：行号数字。**没开行号 → 0 → 真贴边。**
 *
 * 代价（知情后接受）：贴着边时条子会压住触摸带左侧那几像素。拖柄点阵画在带子正中
 * （`justify-content:center`），点它仍开得出块操作条；真被挡就在设置里切"靠右"。
 */
export function lineNumberGutterW(dom: ParentNode): number {
	const g = dom.querySelector(".cm-gutters");
	if (!g) return 0;
	// 行号栏：CM6 把它渲染成 `.cm-gutter[.cm-lineNumbers] > .cm-gutterElement.cm-lineNumbers`，
	// 不同版本可能只把类名挂在其中一层 —— 所以**取所有匹配里最宽的那个**，两种形态都覆盖。
	// 关掉行号时可能整个元素不存在，也可能宽 0 —— 都算"没开行号" → 0（真贴边）。
	let w = 0;
	for (const el of Array.from(g.querySelectorAll(".cm-lineNumbers"))) {
		const ew = (el as HTMLElement).offsetWidth || 0;
		if (ew > w) w = ew;
	}
	// 夹上限：主题若给出异常宽度，条子会被推到屏幕中间
	return Math.max(0, Math.min(120, w));
}

/**
 * 联动高亮的时长。
 * 桌面 1200ms 够用（鼠标还能再 hover 一次慢慢看）；
 * 触摸端给 2500ms —— 手机没有 hover，点一下就这一次机会，
 * 1200ms 常常"还没看清是哪个改动就没了"（2026-10-07 用户反馈）。
 */
const FLASH_MS_MOUSE = 1200;
const FLASH_MS_TOUCH = 2500;
/**
 * 跳转自带滚动的忽略窗口（毫秒）。
 * 点击总览条后 CM 会平滑滚到目标行，期间持续触发 scroll 事件；
 * 若不忽略，驻留高亮会在刚跳过去时就被自己引发的滚动清掉。
 */
const JUMP_SETTLE_MS = 700;
/**
 * 拖动滚动的判定阈值（px）：指针纵向位移超过它才判定为「拖动滚动」，
 * 否则视为「点按」→ 仍走原来的「跳到最近一处改动」。二者共用同一块条子。
 */
const DRAG_THRESHOLD = 4;
/** 超过这么多行的文档不收集标记 / 章节（性能护栏）。 */
const MARK_MAX_LINES = 20000;
/** 点空白轨道一次翻页的视口高度比例。 */
const PAGE_RATIO = 0.9;

// 注意：CSSStyleDeclaration.setProperty 只认 kebab-case 属性名，驼峰名会被静默忽略
// （实测 setProperty("zIndex", ...) / setProperty("borderRadius", ...) 均不生效）。
// 统一转换，避免调用点写驼峰时样式整体失效。
function toKebab(key: string): string {
	return key.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
}
function vis(el: HTMLElement, props: Record<string, string>): void {
	for (const k in props) el.style.setProperty(toKebab(k), props[k], "important");
}
function lay(el: HTMLElement, props: Record<string, string>): void {
	for (const k in props) el.style.setProperty(toKebab(k), props[k]);
}

/** 总览条上一段绿块：像素位置 + 对应文档行区间（1-based，含端点）。 */
export interface RulerSegment {
	top: number;
	h: number;
	start: number;
	end: number;
	/**
	 * 合并前的**真实**子区间（1-based，含端点）。仅当这一段是"视觉合并"出来的才有值。
	 * 提示文案与联动高亮按它给，避免把中间那段没变的行也算成"改了"。
	 */
	parts?: { start: number; end: number }[];
	/** 该色块对应的 DOM（悬停加亮用；测试里的手搓段对象可以不带）。 */
	el?: HTMLElement;
	/** 段语义：搬运 / 行内小改动 / 真新增，供浮条「查看变更内容」决定标题。 */
	dup?: boolean;
	mod?: boolean;
	/** 基线侧被删掉的行数（当前文档没有这些行，只能在浮条上用红色 −N 表示）。 */
	removed?: number;
}

/**
 * 视觉合并的最大间隔（行数）：两段改动之间**只隔这么几行没变**就并成一段显示。
 *
 * 为什么需要（2026-10-06 用户反馈「出现了两个具有一定距离的绿条」）：
 * 行级 diff 会在"恰好与基线相同"的行上锚定，于是**一次逻辑上连续的编辑**可能被切成两条。
 * 典型场景：高亮块去掉 `> ` 前缀仅保留正文时，callout 里的裸空行（不带 `>`）前后完全一样，
 * LCS 就在那里断开 —— 已用 `computeAddedRanges` 复现：`[{start:2,end:2},{start:4,end:4}]`，
 * 同一处改动变成两条绿条。
 *
 * 为什么只放 1 行：只并"中间那 1 行没变"的这种断裂，不去并开真正分开的两处改动。
 * 为什么不做在 `computeAddedRanges` 里：那份结果同时供**文档内联行高亮**用，
 * 把空隙行也标成"新增"会让人以为那行被改了。
 */
export const MERGE_GAP_LINES = 1;

/** 合并后的一段：对外是一个色块，对内保留真实子区间。 */
export interface MergedRange {
	start: number;
	end: number;
	dup?: boolean;
	/** 整段都是行内小改动时才是黄；只要混进真新增就按绿显示（色块只有一种颜色，不能一半黄一半绿）。 */
	mod?: boolean;
	parts: MarkRange[];
}

/**
 * 把「相隔很近且同色」的区间并成一段（空隙 > gap 行不动）。纯函数，便于单测。
 * dup（搬 / 复制）不与其他段并，避免琥珀含义被稀释；新增与行内修改可以并，
 * 合并后的颜色按「整段都是小改动才黄」收敛（否则显示绿）。
 */
export function mergeNearbyRanges(ranges: MarkRange[], gap = MERGE_GAP_LINES): MergedRange[] {
	const out: MergedRange[] = [];
	// 设置里的「不合并」(0) → 取 -1 让下面的空隙判定恒不成立
	// （紧挨着的连续区间本来就已被 computeAddedRanges 合成一段，这里不用再管）
	const maxGap = gap > 0 ? gap : -1;
	for (const r of ranges) {
		const last = out[out.length - 1];
		const sameColor = !!last && (last.dup === true) === (r.dup === true);
		// 只并"正向前进、空隙不超过 maxGap"的相邻段（区间已按 from 升序，见 computeAddedRanges）
		if (last && sameColor && r.start > last.end && r.start - last.end - 1 <= maxGap) {
			last.end = Math.max(last.end, r.end);
			last.parts.push(r);
			// 颜色按整段收敛：全是小改动才黄，混进真新增就绿。
			last.mod = last.parts.every((p) => p.mod === true) ? true : undefined;
			continue;
		}
		out.push({ start: r.start, end: r.end, dup: r.dup, mod: r.mod, parts: [r] });
	}
	return out;
}

/** 在色块序列里挑出离给定纵向像素最近的段（按段中心距离）。纯函数，便于直接单测。 */
export function pickNearestSegment(segs: RulerSegment[], y: number): RulerSegment | null {
	let best: RulerSegment | null = null;
	let bestD = Number.POSITIVE_INFINITY;
	for (const s of segs) {
		const d = Math.abs(s.top + s.h / 2 - y);
		if (d < bestD) {
			bestD = d;
			best = s;
		}
	}
	return best;
}

/**
 * 在色块序列里挑出当前光标行之上 / 之下的第一个段（按 start / end 行号）。
 * 用于 Change Rail 的「变更间快速跳转」：dir = 1 找光标**下方**最近段（start 严格大于当前行），
 * dir = -1 找**上方**最近段（end 严格小于当前行）。光标正落在某段内时，会跳到该段之外的相邻段。
 * 纯函数，便于直接单测；找不到返回 null（已到首/尾）。
 */
export function pickNextSegment(
	segs: RulerSegment[],
	curLine: number,
	dir: 1 | -1,
): RulerSegment | null {
	let best: RulerSegment | null = null;
	if (dir === 1) {
		let bestStart = Number.POSITIVE_INFINITY;
		for (const s of segs) {
			if (s.start > curLine && s.start < bestStart) {
				bestStart = s.start;
				best = s;
			}
		}
	} else {
		let bestEnd = Number.NEGATIVE_INFINITY;
		for (const s of segs) {
			if (s.end < curLine && s.end > bestEnd) {
				bestEnd = s.end;
				best = s;
			}
		}
	}
	return best;
}

/**
 * 拖动滚动的映射（纯函数，便于单测）：把指针纵向位移换算成新的 scrollTop。
 *
 * 语义：条子整体代表整篇文档，可滚动范围是 `range` 像素；指针在条子上移动 `dy` 像素，
 * 滚动同样比例的距离（等效拖动滚动条拇指）。结果夹在 `[0, range]`。
 * @param range scrollHeight - clientHeight（可滚动像素总量）；≤0 或非有限值 → 原地不动
 */
export function dragScrollTop(
	startScrollTop: number,
	dy: number,
	stripH: number,
	range: number,
): number {
	if (!Number.isFinite(range) || range <= 0) return Math.max(0, startScrollTop || 0);
	if (!Number.isFinite(stripH) || stripH <= 0) return Math.max(0, Math.min(range, startScrollTop || 0));
	const next = (startScrollTop || 0) + (dy / stripH) * range;
	return Math.max(0, Math.min(range, next));
}

/** 已定好像素位置的标记（render 时算好，供点击 / 悬停定位）。 */
export interface PositionedMark extends RulerMark {
	top: number;
	h: number;
	el?: HTMLElement;
}

/** render() 的可选附加层：多类型标记（搜索/书签/待办）+ 章节色带 + 悬停预览取行文本。 */
export interface RulerExtra {
	marks?: RulerMark[];
	sections?: RulerSection[];
	/** 取「第 n 行文本」（1-based），供悬停预览；返回空串则不显示该行 */
	snippetOf?: (line: number) => string;
}

/** 在已定位标记里挑离给定纵向像素最近的一条（空序列返回 null）。纯函数，便于单测。 */
export function pickNearestMark(
	marks: readonly PositionedMark[],
	y: number,
): PositionedMark | null {
	let best: PositionedMark | null = null;
	let bestD = Number.POSITIVE_INFINITY;
	for (const m of marks) {
		const d = Math.abs(m.top + m.h / 2 - y);
		if (d < bestD) {
			bestD = d;
			best = m;
		}
	}
	return best;
}

/** 单个编辑器实例上的那条总览条。 */
export class RulerStrip {
	readonly strip: HTMLElement;
	/** 常态 / 悬停(按下) 条宽与不透明度（触摸端更宽更清晰，便于看见与点按）。 */
	private readonly baseW = TOUCH ? STRIP_W_TOUCH : STRIP_W;
	private readonly hoverW = TOUCH ? STRIP_W_TOUCH_PEEK : STRIP_W_HOVER;
	private readonly baseOp = TOUCH ? STRIP_OPACITY_TOUCH : STRIP_OPACITY;
	/** 触摸端「预览」态宽度（点按后展开，等效桌面 hover 加宽）。 */
	private readonly peekW = TOUCH ? STRIP_W_TOUCH_PEEK : STRIP_W_HOVER;
	/** 本帧色块（像素位置 + 文档行区间），供点击/悬停定位与联动高亮。 */
	private segments: RulerSegment[] = [];
	/** 鼠标是否正悬停在条子上（避免触摸按压反馈误把悬停态复位）。 */
	private hovering = false;
	/** 上一次悬停命中的色块：仅在切换色块时联动高亮，避免抖动刷屏。 */
	private lastHover: RulerSegment | null = null;
	/** 触摸端「预览」态：点按后展开 + 全亮，2.5s / 滚动后自动收起（等效桌面 hover+click）。 */
	private peeked = false;
	private peekTimer: number | null = null;
	/** jumpTo 自带滚动在 ~500ms 内，期间不收起预览，否则刚展开就塌掉。 */
	private peekLockUntil = 0;
	/**
	 * 「驻留高亮」当前亮着的元素（点击总览条跳转后亮起，不定时熄灭）。
	 * 用户下次主动滚动时由 clearStickyFlash 清掉 —— 跳过去后还要读一会儿，
	 * 定时消失等于催促（2026-10-07）。
	 */
	private stickyFlash: HTMLElement[] = [];
	/** 跳转自带滚动的截止时间戳：在此之前发生的 scroll 不算"用户主动翻看"。 */
	private stickyUntil = 0;
	/** 拖动滚动状态：pointerdown 记录起点，移动超过阈值后改为拖动文档（等效滚动条拇指）。 */
	private dragPointerId: number | null = null;
	private dragStartY = 0;
	private dragStartScrollTop = 0;
	private dragging = false;
	/** 本次按下是否发生过拖动 → 抑制随后的 click（避免拖动结束又跳一次改动）。 */
	private suppressClick = false;
	/** 标记层（搜索 / 书签 / 待办）与章节色带（每次 render 传入）。 */
	private marks: PositionedMark[] = [];
	private sections: RulerSection[] = [];
	private snippetOf?: (line: number) => string;
	/** 光标行标记元素（常驻，像视口滑块一样长期存在，只移动不重建）。 */
	private cursorEl!: HTMLElement;
	/** 缩略图画布（opt-in；无 2D 上下文时为 null）。 */
	private miniCanvas: HTMLCanvasElement | null = null;
	private miniCtx: CanvasRenderingContext2D | null = null;
	/** 当前是否显示缩略图（render 时按设置决定，供点击语义分流）。 */
	private minimapOn = false;
	/** 横/纵定位状态：仅当侧别或滚动条宽度真正变化时才重设，避免滚动/重算时横向跳动。 */
	private sideState: "left" | "right" | null = null;
	private cachedSbw: number | null = null;
	/** 左侧定位时缓存的行号栏宽度（行数变多会加宽，故与 sbw 一样按实测值比较）。 */
	private cachedGw: number | null = null;
	/** 当前视口指示滑块（叠在色块之下的半透明块，随滚动移动）。由构造创建、长期存在，
	 *  render() 清空旧色块时必须保留它（不能一并 empty()）。 */
	private viewportEl!: HTMLElement;
	private resizeObserver?: ResizeObserver;
	/** 纵向避让的缓存：仅当 top/bottom 真正变化时才重写样式，避免滚动时频繁写样式。 */
	private lastTopInset = -1;
	private lastBottomInset = -1;
	/** 移动端工具栏 / app 根节点 / 桌面状态栏（缓存查询一次，避免每次重算都 querySelector）。 */
	private toolbarEl: HTMLElement | null | undefined;
	private appEl: HTMLElement | null | undefined;
	private statusEl: HTMLElement | null | undefined;
	/** 精确模式下记录视口高度：仅在尺寸真正变化（窗口/分屏 resize）时才重算，滚动中的行高重测忽略。 */
	private lastViewportH = -1;
	/** 悬停即时提示（自定义 tooltip）：条子只有 7px 宽，原生 title 要等约 1 秒、也表达不了"哪几行"。 */
	private tipEl!: HTMLElement;
	/** 当前基线图例（render 传入）：提示里要说清"跟什么比"。 */
	private baselineText = "基线";
	/**
	 * 变更导航浮条（2026-10-25）：屏幕上的「↑ 3 / 12 ↓」。
	 * 条子只有 7px 宽、放不下文字，故单独挂一个浮层在编辑器底部居中（与 tipEl 同层）。
	 */
	private navEl!: HTMLElement;
	private navPrevEl!: HTMLElement;
	private navNextEl!: HTMLElement;
	private navCountEl!: HTMLElement;
	private navWhereEl!: HTMLElement;
	/** 红色 −N：基线里有、当前已删的行数（文档里无对应行，只能在浮条上表示）。 */
	private navDelEl!: HTMLElement;
	/** 「查看变更内容」：直接打开当前段的基线对比卡片。 */
	private navPeekEl!: HTMLElement;
	private navCloseEl!: HTMLElement;
	/** 自动收起定时器 / 鼠标是否停在浮条上（停着就先不藏，否则刚想看清就没了）。 */
	private navTimer: number | null = null;
	private navHovered = false;
	/** VC-34：✕ 只关闭「当前这套改动」的浮条，不改设置；切文件 / 重算改动 / 主动触发会恢复。 */
	private navDismissed = false;
	private navDismissSig = "";
	/** 上一次算出的「当前第几处」（-2 = 还没算过）：只在光标"进入"新一处时主动浮现。 */
	private navIdx = -2;
	/** 浮条文案签名（第几处 / 共几处 / 行区间）：一样就不重复写 DOM。 */
	private navSig = "";
	/**
	 * 「钉住」：命令切换，钉住后浮条常驻、不再自动收起（也不受失焦影响）。
	 * 与设置里的「常驻」不同 —— 那是全局偏好，这是**临时看一眼**（本次编辑器内有效，切文件即失效）。
	 */
	private pinned = false;

	constructor(
		readonly view: EditorView,
		private mgr: ChangeRulerManager,
	) {
		this.strip = document.createElement("div");
		this.strip.className = "vc-change-ruler";
		// 平时半透明 + 窄，减少视觉干扰；过渡让悬停浮现更自然
		// 注意：**不能 overflow:hidden** —— 触摸端靠 ::after 把可点区域向两侧各外扩
		// 10px（视觉仍 9px，指尖好点），一旦裁切，外扩部分就点不到了。
		lay(this.strip, {
			width: `${this.baseW}px`,
			opacity: `${this.baseOp}`,
			transition: "width .12s ease, opacity .15s ease",
			cursor: "pointer",
			// 触摸端：拖动条子=滚动文档，必须禁用浏览器自带的触摸滚动手势，否则拖动会被页面滚动抢走
			touchAction: "none",
		});
		// 注意：left / right / top / bottom 不在构造时定，由 applyLayout() 按侧别与可视区避让统一设置
		vis(this.strip, {
			position: "absolute",
			zIndex: "6",
			borderRadius: "2px",
			background: STRIP_TRACK, // 轨道底色（视觉属性走 vis，主题压制时仍有 !important 兜底）
		});
		this.strip.style.setProperty("display", "none");
		// 当前视口指示滑块：叠在色块之下的半透明块，随滚动移动（Overview Ruler 的「我在哪」反馈）。
		// 必须在色块之前 append，使色块（后 append、不透明）自然盖住它经过的区域，空白处才透出滑块。
		// 缩略图画布（opt-in）：最先 append → 天然是背景层，后面的色块/标记画在它上面
		const mini = document.createElement("canvas");
		mini.className = "vc-ruler-mini";
		vis(mini, {
			position: "absolute",
			left: "0",
			top: "0",
			width: "100%",
			height: "100%",
			pointerEvents: "none",
			display: "none",
		});
		this.miniCanvas = mini;
		this.miniCtx = typeof mini.getContext === "function" ? mini.getContext("2d") : null;
		this.strip.appendChild(mini);

		this.viewportEl = document.createElement("div");
		this.viewportEl.className = "vc-ruler-viewport";
		// 当前视口指示滑块：叠在色块之下的半透明块，随滚动移动。
		// 用偏白+内阴影而非灰底，才能在灰轨道和绿色改动段上都看得出"我在哪"。
		vis(this.viewportEl, {
			position: "absolute",
			left: "0",
			right: "0",
			top: "0",
			height: "0",
			background: "rgba(255, 255, 255, 0.42)",
			boxShadow: "inset 0 0 0 1px rgba(0, 0, 0, 0.18)",
			borderRadius: "2px",
			pointerEvents: "none",
			zIndex: "0",
		});
		// 必须在色块之前 append：色块（后 append、不透明）会自然盖住滑块经过的区域，空白处才透出
		this.strip.appendChild(this.viewportEl);

		// 光标行标记：常驻细条（长期存在，render / 光标移动时只移动不重建）
		this.cursorEl = document.createElement("div");
		this.cursorEl.className = "vc-ruler-cursor";
		vis(this.cursorEl, {
			position: "absolute",
			left: "0",
			right: "0",
			top: "0",
			height: "2px",
			background: MARK_COLORS.cursor,
			pointerEvents: "none",
			zIndex: "3",
			display: "none",
		});
		this.strip.appendChild(this.cursorEl);
		// 悬停即时提示：**挂在 .cm-editor 上而不是 strip 内** —— strip 只有 7px 宽且 overflow:hidden，
		// 挂在里面会被裁没。定位相对 .cm-editor（它本身是 relative 定位上下文）。
		this.tipEl = document.createElement("div");
		this.tipEl.className = "vc-ruler-tip";
		vis(this.tipEl, {
			position: "absolute",
			display: "none",
			zIndex: "7",
			pointerEvents: "none",
		});
		view.dom.appendChild(this.tipEl);

		// —— 变更导航浮条：↑ 3 / 12 ↓ ——
		// 只读 segments 与光标行，不重算 diff；位置在显示时才量（见 positionNav）。
		this.navEl = document.createElement("div");
		this.navEl.className = "vc-crnav";
		this.navEl.setAttribute("role", "toolbar");
		this.navEl.setAttribute("aria-label", "变更导航");
		vis(this.navEl, { position: "absolute", display: "none", zIndex: "8" });
		const navBtn = (dir: 1 | -1): HTMLElement => {
			const b = document.createElement("div");
			b.className = `vc-crnav-btn vc-crnav-${dir === 1 ? "next" : "prev"}`;
			// 用 div[role=button] 而非 <button>：Obsidian 基线 button{height:var(--input-height)}
			// 会把浮条撑到 30px（血案见「胶囊按钮被写死高度」）。
			b.setAttribute("role", "button");
			b.setAttribute("tabindex", "0");
			b.setAttribute("aria-label", dir === 1 ? "下一处改动" : "上一处改动");
			b.setAttribute("title", dir === 1 ? "下一处改动（Alt+↓）" : "上一处改动（Alt+↑）");
			b.setText(dir === 1 ? "↓" : "↑");
			const go = (ev: Event) => {
				ev.preventDefault();
				ev.stopPropagation();
				this.jumpByDir(dir);
			};
			b.addEventListener("click", go);
			b.addEventListener("keydown", (ev: KeyboardEvent) => {
				if (ev.key === "Enter" || ev.key === " ") go(ev);
			});
			return b;
		};
		this.navPrevEl = navBtn(-1);
		this.navNextEl = navBtn(1);
		this.navCountEl = document.createElement("span");
		this.navCountEl.className = "vc-crnav-count";
		this.navWhereEl = document.createElement("span");
		this.navWhereEl.className = "vc-crnav-where";
		this.navDelEl = document.createElement("span");
		this.navDelEl.className = "vc-crnav-del";
		this.navDelEl.title = "基线里有、现在已删掉的行（当前文档里没有这些行，所以只能在这里用红色 −N 表示）";
		this.navPeekEl = document.createElement("div");
		this.navPeekEl.className = "vc-crnav-btn vc-crnav-peek";
		this.navPeekEl.setAttribute("role", "button");
		this.navPeekEl.setAttribute("tabindex", "0");
		this.navPeekEl.setAttribute("aria-label", "查看变更内容");
		this.navPeekEl.title = "查看这段改了什么（与稳定基线的改前 / 改后对比，只读，不依赖「点击变更行」开关）";
		this.navPeekEl.setText("▤");
		const peekNav = (ev: Event): void => {
			ev.preventDefault();
			ev.stopPropagation();
			const seg = this.segments[this.navIdx] ?? this.segments[0];
			if (!seg) return;
			this.navPeekEl.classList.add("is-busy");
			void this.mgr
				.openPeekAt(this.view, seg.parts?.[0]?.start ?? seg.start, seg.dup)
				.finally(() => this.navPeekEl.classList.remove("is-busy"));
		};
		this.navPeekEl.addEventListener("click", peekNav);
		this.navPeekEl.addEventListener("keydown", (ev: KeyboardEvent) => {
			if (ev.key === "Enter" || ev.key === " ") peekNav(ev);
		});
		this.navEl.title =
			"变更导航：开启总览条且当前文档有改动时才出现。触发式靠跳转 / 点色块 / 光标进改动 / 钉住，常驻靠编辑器聚焦。✕ 只关闭本次，不改设置。";
		this.navCloseEl = document.createElement("div");
		this.navCloseEl.className = "vc-crnav-btn vc-crnav-close";
		this.navCloseEl.setAttribute("role", "button");
		this.navCloseEl.setAttribute("tabindex", "0");
		this.navCloseEl.setAttribute("aria-label", "关闭本次变更导航浮条");
		this.navCloseEl.title = "只关闭本次浮条，不改设置；切文件、重新算出改动或下次主动触发会再出现";
		this.navCloseEl.setText("✕");
		const closeNav = (ev: Event): void => {
			ev.preventDefault();
			ev.stopPropagation();
			this.dismissNav();
		};
		this.navCloseEl.addEventListener("click", closeNav);
		this.navCloseEl.addEventListener("keydown", (ev: KeyboardEvent) => {
			if (ev.key === "Enter" || ev.key === " ") closeNav(ev);
		});
		this.navEl.append(
			this.navPrevEl,
			this.navCountEl,
			this.navNextEl,
			this.navWhereEl,
			this.navDelEl,
			this.navPeekEl,
			this.navCloseEl,
		);
		// 鼠标停在浮条上 = 正在看，别按 3 秒收起；离开后重新计时
		this.navEl.addEventListener("pointerenter", (ev) => {
			if (ev.pointerType !== "mouse") return;
			this.navHovered = true;
			this.cancelNavHide();
		});
		this.navEl.addEventListener("pointerleave", (ev) => {
			if (ev.pointerType !== "mouse") return;
			this.navHovered = false;
			this.scheduleNavHide();
		});
		view.dom.appendChild(this.navEl);
		// 悬停整条浮现 + 变宽，方便定位改动分布。**仅真正的鼠标**才加宽：
		// 触摸端没有 hover，但点按会合成 pointerenter/mouseenter 且往往不触发 leave，
		// 结果条子「点一下就一直很宽」。故按 pointerType 判定，touch/pen 一律不加宽。
		this.strip.addEventListener("pointerenter", (ev) => {
			if (ev.pointerType !== "mouse") return;
			this.hovering = true;
			this.applyWidth(this.hoverW, STRIP_OPACITY_HOVER);
		});
		this.strip.addEventListener("pointerleave", (ev) => {
			if (ev.pointerType !== "mouse") return;
			this.hovering = false;
			this.lastHover = null;
			this.hideTip();
			this.applyWidth(this.baseW, this.baseOp);
		});
		// 悬停预览：鼠标在条上移动、命中段切换时，联动高亮文档里对应的行（不滚动）。
		this.strip.addEventListener("pointermove", (ev) => {
			// 拖动优先：命中拖动则滚动文档，并跳过悬停预览
			if (this.handleDrag(ev)) {
				ev.preventDefault();
				return;
			}
			if (ev.pointerType !== "mouse") return;
			this.previewHover(ev);
		});
		// 按下反馈：鼠标/触摸都短暂提亮（给「可点」的触感），但**不改宽度**。
		this.strip.addEventListener("pointerdown", (ev) => {
			this.strip.style.setProperty("opacity", "1");
			this.startDrag(ev);
		});
		// 松开：桌面鼠标由 pointerenter/leave 管宽度，这里只兜底；触摸端交给预览态逻辑。
		const release = (ev: PointerEvent) => {
			this.endDrag(ev);
			if (TOUCH || this.hovering) return;
			this.applyWidth(this.baseW, this.baseOp);
		};
		this.strip.addEventListener("pointerup", release);
		this.strip.addEventListener("pointercancel", release);
		// 点击 / 点按 → 跳到最接近点击位置的改动（桌面与移动端通用）；
		// 触摸端额外进入「预览」态：展开 + 全亮，等效桌面 hover，2.5s / 滚动后收起。
		this.strip.addEventListener("click", (ev) => {
			// 刚才是拖动而非点按 → 不跳转（否则拖完又蹦到某处改动）
			if (this.suppressClick) {
				this.suppressClick = false;
				return;
			}
			if (TOUCH) this.enterPeek();
			const y = ev.clientY - this.strip.getBoundingClientRect().top;
			// ① 命中标记（书签 / 搜索 / 待办）→ 跳到该标记行
			const mk = pickNearestMark(this.marks, y);
			if (mk && Math.abs(mk.top + mk.h / 2 - y) <= 10) {
				this.jumpToLine(mk.line);
				return;
			}
			// ② 点在空白轨道：缩略图开启 → 定位到该处；否则整页翻（需求 ⑨）
			if (this.segments.length > 0 && isOnEmptyTrack(y, this.segments)) {
				this.onTrackClick(y);
				return;
			}
			// ③ 其余：跳到最近一处改动（既有行为）
			this.jumpTo(ev);
		});
		// 滚动（用户主动翻看）→ 收起触摸端预览态
		view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
		// .cm-editor 需为定位上下文（CM6 本身已是 relative，此处仅作静态兜底）
		if (getComputedStyle(view.dom).position === "static") {
			view.dom.style.setProperty("position", "relative");
		}
		view.dom.appendChild(this.strip);
		// 原生滚动条宽度变化 / 移动端工具栏显隐 / 横竖屏旋转时重设布局；
		// applyLayout 内部按「确有变化」才改 → 不横跳、不抖动。
		if (typeof ResizeObserver !== "undefined") {
			this.resizeObserver = new ResizeObserver(() => this.applyLayout());
			this.resizeObserver.observe(view.scrollDOM);
		}
		// 初始即按当前可视区定位一次（避让状态栏 / 底部工具栏）
		this.applyLayout();
		// 初始触发一次重算：CM6 创建 ViewPlugin 时第一次 update 不带 docChanged/geometryChanged，
		// 且 active-leaf-change 在布局恢复时可能因 CM 编辑器尚未挂载而拿不到 cm → 否则条子一直
		// display:none 不显示。此时 CM 编辑器已挂载、this.view 有效，去抖后必能 recompute。
		this.mgr.schedule(this.view);
	}

	/** 常态/悬停宽度与不透明度（统一入口，便于触摸端保持窄条）。 */
	private applyWidth(w: number, op: number): void {
		lay(this.strip, { width: `${w}px`, opacity: `${op}` });
	}

	/** 光标所在行（拿不到状态时退回第 1 行 —— 测试里的极简 fake view 也能跑）。 */
	private cursorLine(): number {
		const head = this.view.state.selection?.main?.head;
		if (typeof head !== "number") return 1;
		try {
			return this.view.state.doc.lineAt(head).number;
		} catch {
			return 1;
		}
	}

	/** 当前编辑器是否持有焦点（常驻模式只在正在编辑的那一栏显示，免得分屏每栏都挂一条）。 */
	private isFocused(): boolean {
		const f = (this.view as unknown as { hasFocus?: boolean }).hasFocus;
		return typeof f === "boolean" ? f : true;
	}

	/** 浮条贴底居中，纵向避让移动端底部工具栏与安全区。只在显示时量。 */
	private positionNav(): void {
		if (!this.navEl || this.navEl.style.display === "none") return;
		const { bottom } = this.measureInsets();
		this.navEl.style.setProperty(
			"bottom",
			`calc(${bottom + 12}px + env(safe-area-inset-bottom, 0px))`,
		);
	}

	/**
	 * 刷新浮条文案：「第 i 处 / 共 n 处」+ 行区间 + 首尾变淡。
	 * 只读 `segments` 与光标行，不重算 diff —— 光标每次移动调用也无感。
	 * always 模式顺带决定显隐；auto 模式只刷新，显隐交给调用方 showNav（触发点明确）。
	 */
	private updateNav(): void {
		const mode = this.mgr.navMode();
		const total = this.segments.length;
		if (mode === "off" || total === 0) {
			this.navIdx = -2;
			// 没有改动可导航了 → 钉住态一并作废（否则下次浮条会因为"还钉着"又冒出来）
			this.setPinnedState(false);
			this.hideNav(true);
			return;
		}
		const line = this.cursorLine();
		const idx = segmentIndexAt(this.segments, line);
		this.navIdx = idx;
		const seg = idx >= 0 ? this.segments[idx] : null;
		// 只在"内容真的变了"时写 DOM：光标每动一下都 setText + classList.toggle
		// 会在高频输入下造成无谓的样式重算。签名里带上行区间，是因为 diff 重算后
		// 序号可能不变而行号变了。
		const sig = `${idx}/${total}/${seg ? `${seg.start}-${seg.end}-${seg.removed ?? 0}` : "-"}`;
		if (sig !== this.navSig) {
			this.navSig = sig;
			this.navCountEl.setText(idx >= 0 ? `${idx + 1} / ${total}` : `— / ${total}`);
			this.navWhereEl.setText(seg ? `第 ${seg.start}–${seg.end} 行` : "点 ↑ ↓ 跳到改动");
			const removed = seg?.removed ?? 0;
			this.navDelEl.setText(removed > 0 ? `−${removed}` : "");
			this.navDelEl.classList.toggle("is-empty", removed === 0);
			// 首/尾变淡：别让人点了没反应还以为坏了（仍可点，会弹 Notice）
			this.navPrevEl.classList.toggle(
				"is-disabled",
				pickNextSegment(this.segments, line, -1) === null,
			);
			this.navNextEl.classList.toggle(
				"is-disabled",
				pickNextSegment(this.segments, line, 1) === null,
			);
		}
		// 钉住 = 用户明确要求"现在就看着"，优先于常驻档的焦点判定
		if (this.pinned) {
			this.showNav();
			return;
		}
		if (mode === "always") {
			if (this.isFocused()) this.showNav();
			else this.hideNav();
		}
	}

	/** 当前文件 / 基线 / 改动块的身份签名：变了就允许被 ✕ 关掉的浮条重新出现。 */
	private navContextSig(): string {
		const first = this.segments[0];
		const last = this.segments[this.segments.length - 1];
		const head = this.view.state.doc.toString().slice(0, 80);
		return `${head}|${this.view.state.doc.lines}|${this.baselineText}|${this.segments.length}|${first?.start ?? 0}-${first?.end ?? 0}|${last?.start ?? 0}-${last?.end ?? 0}`;
	}

	private refreshNavDismissal(): void {
		const sig = this.navContextSig();
		if (sig !== this.navDismissSig) {
			this.navDismissSig = sig;
			this.navDismissed = false;
		}
	}

	private dismissNav(): void {
		this.cancelNavHide();
		this.setPinnedState(false);
		this.navDismissSig = this.navContextSig();
		this.navDismissed = true;
		this.hideNav(true);
	}

	/** 显示浮条（auto 模式会在数秒 / 鼠标离开后自动收起；钉住时不收）。 */
	private showNav(fromUser = false): void {
		if (fromUser) this.navDismissed = false;
		if (this.navDismissed) return;
		if (this.mgr.navMode() === "off" || this.segments.length === 0) return;
		vis(this.navEl, { display: "flex" });
		this.positionNav();
		this.scheduleNavHide();
	}

	/** 收起浮条：只在「没有改动 / 关掉设置 / 失焦 / 超时」时调用。
	 *  @param force 钉住时也要收（只有"没改动可看"这类必须收的场合才传） */
	private hideNav(force = false): void {
		if (this.pinned && !force) return;
		this.cancelNavHide();
		if (this.navEl) vis(this.navEl, { display: "none" });
	}

	private cancelNavHide(): void {
		if (this.navTimer !== null) {
			clearTimeout(this.navTimer);
			this.navTimer = null;
		}
	}

	/** auto 模式：数秒后收起；鼠标停在浮条上则顺延。钉住时不计时。 */
	private scheduleNavHide(): void {
		if (this.pinned || this.mgr.navMode() !== "auto") return;
		this.cancelNavHide();
		this.navTimer = window.setTimeout(() => {
			this.navTimer = null;
			if (this.navHovered) {
				this.scheduleNavHide();
				return;
			}
			this.hideNav();
		}, TOUCH ? NAV_HIDE_MS_TOUCH : NAV_HIDE_MS);
	}

	/** 钉住态的统一入口（命令 / 内部作废都走这里，保证 class 与字段不分叉）。 */
	private setPinnedState(on: boolean): void {
		this.pinned = on;
		this.navEl?.classList.toggle("is-pinned", on);
		this.navEl?.setAttribute("aria-pressed", on ? "true" : "false");
	}

	/** 命令用：钉住 / 取消钉住浮条，返回切换后的状态。 */
	togglePinned(): boolean {
		const on = !this.pinned;
		this.setPinnedState(on);
		this.updateNav();
		if (on) this.showNav(true);
		else this.scheduleNavHide();
		return on;
	}

	/** 命令用：当前是否钉住（用于给命令文案/提示定性）。 */
	isPinned(): boolean {
		return this.pinned;
	}

	/** 命令用：当前文档是否有可导航的改动（没有就别让用户"钉住"个空气）。 */
	hasChanges(): boolean {
		return this.segments.length > 0;
	}

	/** 按下：记录拖动起点（此时尚未判定是「拖动滚动」还是「点按跳转」）。 */
	private startDrag(ev: PointerEvent): void {
		this.dragPointerId = ev.pointerId;
		this.dragStartY = ev.clientY;
		this.dragStartScrollTop = (this.view.scrollDOM as unknown as HTMLElement).scrollTop;
		this.dragging = false;
		try {
			this.strip.setPointerCapture(ev.pointerId);
		} catch (e) {
		  /* 个别环境不支持 pointer capture —— 不影响逻辑，只是移出条子后可能丢事件 */
		  swallow('ui/change-ruler:silent', e)
		}
	}

	/**
	 * 纵向拖动手势 → 滚动文档。这是「总览条替代原生滚动条」的核心：
	 * 把指针在条子上的纵向位移，按「条高 ↔ 可滚动像素范围」等比映射到 scrollTop，
	 * 等效于拖动滚动条拇指。位移未超过阈值前不生效（留给「点按跳转」）。
	 * @returns 是否正处于拖动中（true → 调用方阻止默认行为并跳过悬停预览）。
	 */
	private handleDrag(ev: PointerEvent): boolean {
		if (this.dragPointerId === null || ev.pointerId !== this.dragPointerId) return false;
		const dy = ev.clientY - this.dragStartY;
		if (!this.dragging && Math.abs(dy) > DRAG_THRESHOLD) {
			this.dragging = true;
			this.hideTip();
			lay(this.strip, { cursor: "grabbing" });
		}
		if (!this.dragging) return false;
		const sc = this.view.scrollDOM as unknown as HTMLElement;
		const stripH = this.strip.clientHeight || 1;
		const range = Math.max(0, (sc.scrollHeight || 0) - (sc.clientHeight || 0));
		sc.scrollTop = dragScrollTop(this.dragStartScrollTop, dy, stripH, range);
		// 记录「发生过拖动」→ 抬起后紧随的 click 不跳转
		this.suppressClick = true;
		return true;
	}

	/** 抬起/取消：释放指针捕获、复位拖动状态与悬停加亮。`suppressClick` 保留到 click 里消费。 */
	private endDrag(ev: PointerEvent): void {
		if (this.dragPointerId !== null && ev.pointerId === this.dragPointerId) {
			try {
				this.strip.releasePointerCapture(ev.pointerId);
			} catch (e) {
			  /* ignore */
			  swallow('ui/change-ruler:silent', e)
			}
		}
		this.dragPointerId = null;
		this.dragging = false;
		lay(this.strip, { cursor: "pointer" });
		if (this.lastHover) {
			this.lastHover.el?.classList.remove("is-hot");
			this.lastHover = null;
		}
	}

	/** 触摸端滚动监听（箭头函数绑定 this，便于 removeEventListener）。 */
	private onScroll = (): void => {
		if (TOUCH && this.peeked && Date.now() > this.peekLockUntil) this.exitPeek();
		// 驻留高亮：用户开始翻看别处就清掉。
		// 注意要跳过跳转自带的滚动（见 JUMP_SETTLE_MS），否则刚跳过去就被自己清掉了。
		if (this.stickyFlash.length && Date.now() > this.stickyUntil) {
			this.clearStickyFlash();
		}
		this.updateViewport();
	};

	/** 当前视口在总览条上的位置指示（半透明滑块），随滚动移动。
	 *  ⚠️ 滑块必须与改动标记用**同一个坐标系**：
	 *  - 精确模式：标记按像素高度映射 → 滑块用 scrollTop/scrollHeight（像素比例）；
	 *  - 行号模式（默认）：标记按「行号/总行数」映射 → 滑块也必须按行号比例算。
	 *    之前滑块恒用像素比例，而行高不均匀（标题 / 代码块 / 图片行更高）时
	 *    行号比例 ≠ 像素比例 → 「滑块在这里、改动标记却在别处」的错位
	 *    （2026-10-07 用户手机截图反馈：映射位置不准）。
	 *    行号坐标系的可见行号取自 CM6 的 visibleRanges（即当前已渲染范围，随时可得）。 */
	private updateViewport(): void {
		const sc = this.view.scrollDOM as unknown as HTMLElement;
		const stripH = this.strip.clientHeight || 0;
		if (stripH <= 0) return;
		if (this.mgr.precise()) {
			const total = sc.scrollHeight || 1;
			const top = (sc.scrollTop / total) * stripH;
			const h = Math.max(3, (sc.clientHeight / total) * stripH);
			vis(this.viewportEl, { top: `${top}px`, height: `${h}px` });
			return;
		}
		const doc = this.view.state.doc;
		const totalLines = Math.max(1, doc.lines);
		const vr = this.view.visibleRanges;
		if (!vr.length) return;
		const firstLine = doc.lineAt(vr[0].from).number;
		const lastLine = doc.lineAt(vr[vr.length - 1].to).number;
		const top = ((firstLine - 1) / totalLines) * stripH;
		const h = Math.max(3, ((lastLine - firstLine + 1) / totalLines) * stripH);
		vis(this.viewportEl, { top: `${top}px`, height: `${h}px` });
	}

	/** 触摸端进入「预览」态：等效桌面 hover——加宽 + 全亮，定时 / 滚动后收起。 */
	private enterPeek(): void {
		this.peeked = true;
		this.applyWidth(this.peekW, STRIP_OPACITY_HOVER);
		this.peekLockUntil = Date.now() + 500; // 忽略 jumpTo 自带滚动，避免刚展开就塌
		if (this.peekTimer !== null) clearTimeout(this.peekTimer);
		this.peekTimer = window.setTimeout(() => this.exitPeek(), 2500);
	}

	/** 退出触摸端预览态，回到常态窄条 + 半透明。 */
	private exitPeek(): void {
		if (!this.peeked) return;
		this.peeked = false;
		if (this.peekTimer !== null) {
			clearTimeout(this.peekTimer);
			this.peekTimer = null;
		}
		this.applyWidth(this.baseW, this.baseOp);
	}

	/** 跳到最接近点击 Y 的改动行（长文里快速定位），并联动高亮对应的文档行。 */
	private jumpTo(ev: MouseEvent): void {
		if (this.segments.length === 0) return;
		const rect = this.strip.getBoundingClientRect();
		const seg = pickNearestSegment(this.segments, ev.clientY - rect.top);
		if (!seg) return;
		const doc = this.view.state.doc;
		const lineNo = Math.min(Math.max(seg.start, 1), doc.lines);
		const pos = doc.line(lineNo).from;
		this.view.dispatch({
			selection: { anchor: pos },
			effects: EditorView.scrollIntoView(pos, { y: "center" }),
		});
		this.view.focus();
		// 联动：滚动到位后把这段改动亮出来，**驻留**到用户下次主动滚动为止
		// （跳过去还要读一会儿，定时熄灭等于催促）。
		this.clearStickyFlash();
		this.stickyUntil = Date.now() + JUMP_SETTLE_MS;
		this.flashLines(seg.start, seg.end, undefined, true);
		// 点色块也是"在改动间移动"：把浮条的序号一起刷出来
		this.updateNav();
		this.showNav(true);
	}

	/** 跳到当前光标的上 / 下一个变更块并高亮（Change Rail 核心：在变更之间快速导航）。
	 *  dir = 1 向下、dir = -1 向上；复用已有的 segments 与 flashLines。
	 *  找不到（已到首/尾）给一条 Notice 而非静默无反应。 */
	jumpByDir(dir: 1 | -1): void {
		if (this.segments.length === 0) {
			new Notice("变更总览条：当前文档没有检测到的改动");
			return;
		}
		const curLine = this.cursorLine();
		const seg = pickNextSegment(this.segments, curLine, dir);
		if (!seg) {
			new Notice(`变更总览条：已到${(dir === 1 ? "最后" : "最前")}一处改动`);
			// 到头也要露一下浮条：让用户看见"12 / 12"，而不是只闪一条提示
			this.updateNav();
			this.showNav(true);
			return;
		}
		const doc = this.view.state.doc;
		const lineNo = Math.min(Math.max(seg.start, 1), doc.lines);
		const pos = doc.line(lineNo).from;
		this.view.dispatch({
			selection: { anchor: pos },
			effects: EditorView.scrollIntoView(pos, { y: "center" }),
		});
		this.view.focus();
		// 与 jumpTo 一致：驻留高亮，等用户翻看别处再熄灭
		this.clearStickyFlash();
		this.stickyUntil = Date.now() + JUMP_SETTLE_MS;
		this.flashLines(seg.start, seg.end, undefined, true);
		// 序号 + 行区间刷新后浮现（auto 模式 3 秒自收）
		this.updateNav();
		this.showNav(true);
	}

	/** 鼠标悬停命中某段时联动高亮对应行（预览，不滚动），并即时说明「这块是哪几行」。 */
	private previewHover(ev: PointerEvent): void {
		if (this.segments.length === 0) {
			this.hideTip();
			return;
		}
		const y = ev.clientY - this.strip.getBoundingClientRect().top;
		const seg = pickNearestSegment(this.segments, y);
		if (!seg) {
			this.hideTip();
			return;
		}
		this.showTip(seg, ev);
		if (seg === this.lastHover) return;
		this.lastHover?.el?.classList.remove("is-hot");
		this.lastHover = seg;
		seg.el?.classList.add("is-hot");
		// 联动高亮按**真实子区间**给：视觉合并出来的空隙行并没有被改动，不该跟着闪
		for (const p of seg.parts ?? [{ start: seg.start, end: seg.end }]) {
			this.flashLines(p.start, p.end, 650);
		}
	}

	/** 悬停提示：哪几行 / 几行改动 / 跟什么基线比 / 怎么跳。即时显示（不等系统 title 的约 1 秒）。 */
	private showTip(seg: RulerSegment, ev: PointerEvent): void {
		const parts = seg.parts ?? [{ start: seg.start, end: seg.end }];
		const count = parts.reduce((n, p) => n + (p.end - p.start + 1), 0);
		const where = parts
			.map((p) => (p.start === p.end ? `第 ${p.start} 行` : `第 ${p.start}–${p.end} 行`))
			.join("、");
		this.tipEl.empty();
		// 序号：悬停是唯一"看得到全貌"的时刻，先说清这是第几处（用户 2026-10-25 反馈：
		// 知道有几处、自己在第几处，才敢按 Alt+↑/↓ 一路跳）。
		const idx = this.segments.indexOf(seg);
		const ord =
			idx >= 0 ? `第 ${idx + 1} 处 / 共 ${this.segments.length} 处` : `共 ${this.segments.length} 处`;
		this.tipEl.createDiv({ cls: "vc-ruler-tip-main", text: `${ord} · ${where}` });
		this.tipEl.createDiv({
			cls: "vc-ruler-tip-sub",
			text: `${count} 行改动 · ${this.baselineText} · 点击跳到这处（Alt+↑/↓ 逐个跳）`,
		});
		// 悬停内容预览（需求 ⑥）：把该段首行的文本摘要贴出来，免去"这是啥改动"的猜
		const snip = (this.snippetOf?.(seg.start) ?? "").replace(/\s+/g, " ").trim();
		if (snip) {
			this.tipEl.createDiv({
				cls: "vc-ruler-tip-snip",
				text: snip.length > 72 ? snip.slice(0, 72) + "…" : snip,
			});
		}
		// 先显示再量尺寸（display:none 时 offsetWidth 为 0，定位会算错）
		vis(this.tipEl, { display: "block" });
		const ed = this.view.dom as unknown as HTMLElement;
		const edRect = ed.getBoundingClientRect();
		const tw = this.tipEl.offsetWidth || 0;
		const th = this.tipEl.offsetHeight || 0;
		const stripRect = this.strip.getBoundingClientRect();
		// 条子靠左 → 提示贴在条子右侧；靠右 → 贴在左侧。都夹在编辑器范围内，不出界
		const wantLeft =
			this.mgr.side() === "left"
				? stripRect.right - edRect.left + 10
				: stripRect.left - edRect.left - tw - 10;
		const left = Math.max(4, Math.min(wantLeft, edRect.width - tw - 4));
		const top = Math.max(4, Math.min(ev.clientY - edRect.top - th / 2, edRect.height - th - 4));
		vis(this.tipEl, { left: `${Math.round(left)}px`, top: `${Math.round(top)}px` });
	}

	private hideTip(): void {
		vis(this.tipEl, { display: "none" });
	}

	/**
	 * 把 `start..end`（1-based）这几行在文档里短暂高亮，作为「总览条 ↔ 内联 diff」的联动反馈。
	 * 与 editor-diff 共用同一套 computeAddedRanges，所以这些行正是内联 diff 标记的同一批行；
	 * 即便内联 diff 因超阈值（>800 行）未标记，这里仍会明确指给你看。
	 * 纯 DOM 覆盖（加/删 class），不改文档、不进 CM 状态。
	 */
	/**
	 * 把 `start..end`（1-based）这几行在文档里短暂高亮，作为「总览条 ↔ 内联 diff」的联动反馈。
	 *
	 * @param ms 高亮时长。**触摸端默认更长**（FLASH_MS_TOUCH）：桌面有 hover 可以反复看，
	 *   触摸端只有"点一下 → 闪一下"这一次机会，1200ms 常常没看清就没了（2026-10-07 用户反馈）。
	 * @param sticky 「驻留」模式：不设定时器，高亮保留到**用户下次主动滚动**才消失。
	 *   用于点击总览条跳转的场景 —— 跳过去之后人还要读一会儿，定时消失等于催促。
	 *   清除时机见 onScroll（会跳过跳转自带的滚动）。
	 */
	private flashLines(
		startLine: number,
		endLine: number,
		ms = TOUCH ? FLASH_MS_TOUCH : FLASH_MS_MOUSE,
		sticky = false,
	): void {
		const paint = (): number => {
			const doc = this.view.state.doc;
			const s = Math.max(1, Math.min(startLine, doc.lines));
			const e = Math.max(s, Math.min(endLine, doc.lines));
			let painted = 0;
			for (let ln = s; ln <= e; ln++) {
				const el = this.lineElAt(doc.line(ln).from);
				if (!el) continue;
				painted++;
				el.classList.remove("vc-ediff-flash");
				void el.offsetWidth; // 强制回流以重启动画
				el.classList.add("vc-ediff-flash");
				if (sticky) {
					if (!this.stickyFlash.includes(el)) this.stickyFlash.push(el);
				} else {
					window.setTimeout(() => el.classList.remove("vc-ediff-flash"), ms);
				}
			}
			return painted;
		};
		// 跳转后 CM 可能尚未把目标行渲染出来（虚拟化）→ 未画到则下一帧重试一次
		if (paint() === 0) window.setTimeout(paint, 140);
	}

	/** 清掉驻留高亮（用户开始翻看别处时调用）。 */
	private clearStickyFlash(): void {
		for (const el of this.stickyFlash) el.classList.remove("vc-ediff-flash");
		this.stickyFlash = [];
	}

	/** 文档位置 → 所在的 `.cm-line` 元素（找不到返回 null）。 */
	private lineElAt(pos: number): HTMLElement | null {
		try {
			const at = this.view.domAtPos(pos);
			const n = at?.node as Node | null;
			if (!n) return null;
			const el = n.nodeType === 1 ? (n as HTMLElement) : (n.parentElement as HTMLElement | null);
			return (el?.closest(".cm-line") as HTMLElement | null) ?? null;
		} catch {
			return null;
		}
	}

	update(u: ViewUpdate): void {
		// 光标标记随光标移动（很轻，不触发 diff 重算）；浮条序号同理
		if (u.selectionSet || u.focusChanged) {
			const before = this.navIdx;
			this.updateNav();
			// auto 模式的第三个触发点「光标进入某处改动」：只在**真的换了处数**时浮现，
			// 否则在改动里每按一次方向键都闪一下浮条，比没有还烦。
			// 触摸端不接这条：手指点一下正文就弹浮条（还可能盖住正在写的行），是干扰不是帮助；
			// 手机上改用「点条子 / 点浮条按钮 / 命令」三条主动路径。
			if (
				!TOUCH &&
				this.mgr.navMode() === "auto" &&
				!u.docChanged &&
				this.navIdx >= 0 &&
				this.navIdx !== before
			) {
				this.showNav(true);
			}
		}
		if (u.selectionSet) this.updateCursorMark();
		if (u.docChanged) {
			this.mgr.schedule(this.view);
			return;
		}
		if (u.geometryChanged) {
			if (this.mgr.precise()) {
				// 精确模式：仅在「视口高度」真正变化（窗口/分屏 resize、旋转）时才重算；
				// 滚动中 CM 对未渲染行的行高重测也会触发 geometryChanged，但视口高度不变 → 忽略，保持冻结不跳动。
				const h = this.view.scrollDOM.clientHeight;
				if (h !== this.lastViewportH) {
					this.lastViewportH = h;
					this.mgr.schedule(this.view);
				}
			} else {
				this.mgr.schedule(this.view);
			}
		}
	}

	destroy(): void {
		this.mgr.unregister(this);
		this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
		this.resizeObserver?.disconnect();
		if (this.peekTimer !== null) clearTimeout(this.peekTimer);
		this.cancelNavHide();
		this.strip.remove();
		this.tipEl.remove();
		this.navEl.remove();
	}

	/** 计算原生滚动条占用宽度（经典滚动条约 15px，overlay 滚动条为 0）。 */
	private computeSbw(): number {
		const sd = this.view.scrollDOM as unknown as HTMLElement;
		return Math.max(0, Math.min(20, (sd.offsetWidth || 0) - (sd.clientWidth || 0)));
	}

	/** 靠左避让宽度（口径与理由见文件头的 `lineNumberGutterW`）。 */
		private computeGutterW(): number {
		return lineNumberGutterW(this.view.dom);
	}

	/** 布局：横向锚定原生滚动条 + 纵向避让状态栏/工具栏。仅当某维度**真正变化**时才重设样式，
	 *  避免每次重算 / 滚动触发的重设造成跳动。由 render() 与 ResizeObserver 共用。 */
	private applyLayout(): void {
		// —— 横向：靠右避让原生滚动条 / 靠左避让行号栏，仅变化才重设 ——
		const side = this.mgr.side();
		if (side === "left") {
			// 原先写死 left:2px —— 会把条子直接压在行号数字上。
			// 行号栏宽度随行数变化，故与右侧同样的按实测宽度定位。
			const gw = this.computeGutterW();
			if (this.sideState !== "left" || this.cachedGw !== gw) {
				this.sideState = "left";
				this.cachedGw = gw;
				this.strip.style.removeProperty("right");
				this.strip.style.setProperty("left", `${gw + 2}px`, "important");
			}
		} else {
			const sbw = this.computeSbw();
			if (this.sideState !== "right" || this.cachedSbw !== sbw) {
				this.sideState = "right";
				this.cachedSbw = sbw;
				this.strip.style.removeProperty("left");
				this.strip.style.setProperty("right", `${sbw + 2}px`, "important");
			}
		}
		// —— 纵向：避让编辑器内头部 / 移动端状态栏 / Obsidian 底部工具栏，仅变化才重设 ——
		const { top, bottom } = this.measureInsets();
		if (top !== this.lastTopInset || bottom !== this.lastBottomInset) {
			this.lastTopInset = top;
			this.lastBottomInset = bottom;
			vis(this.strip, { top: `${top}px`, bottom: `${bottom}px` });
			this.strip.style.removeProperty("height");
		}
		// 横/纵变化后条高已知，顺带校准视口滑块（resize / 旋转时 scrollHeight 会变）
		this.updateViewport();
		// 浮条贴底位置同样依赖底部内缩量（移动端工具栏显隐 / 旋转）
		this.positionNav();
	}

	/** 量取纵向避让：返回相对 .cm-editor 的 top / bottom 内缩量（px）。
	 *  顶：编辑器内若含头部（如某些主题内嵌页眉），下移到头部之下；
	 *  底：移动端底部工具栏 / 桌面状态栏浮层压在编辑器底部之上，下移到它们之上；
	 *      并以 .obsidian-app 的 padding-bottom（手机底部安全区/home indicator）为兜底。 */
	private measureInsets(): { top: number; bottom: number } {
		if (this.toolbarEl === undefined) {
			this.toolbarEl = document.querySelector(".mobile-toolbar") as HTMLElement | null;
		}
		if (this.appEl === undefined) {
			this.appEl = document.querySelector(".obsidian-app") as HTMLElement | null;
		}
		// 状态栏可能比编辑器晚挂载（主题/布局切换），null 时每次重新找，别把"没找到"永久缓存
		if (this.statusEl === undefined || this.statusEl === null) {
			this.statusEl = document.querySelector(".status-bar") as HTMLElement | null;
		}
		const ed = this.view.dom as unknown as HTMLElement;
		const sc = this.view.scrollDOM as unknown as HTMLElement;
		const edRect = ed.getBoundingClientRect();
		const scRect = sc.getBoundingClientRect();
		const top = Math.max(0, scRect.top - edRect.top);
		let bottom = Math.max(0, edRect.bottom - scRect.bottom);
		if (this.toolbarEl) bottom = Math.max(bottom, this.toolbarEl.offsetHeight);
		// 桌面状态栏常被主题做成半透明浮层，正文从它后面穿过去（用户 2026-10-25 截图：
		// 浮条盖住了「2 条反向链接 / 5 个笔记属性」）。按"与编辑器实际重叠的高度"上移；
		// 状态栏本就在编辑器下方（不重叠）时 overlap ≤ 0，不产生任何影响。
		if (this.statusEl) {
			const sbRect = this.statusEl.getBoundingClientRect();
			const overlap = edRect.bottom - sbRect.top;
			if (overlap > 0) bottom = Math.max(bottom, overlap);
		}
		if (this.appEl) {
			const pad = parseFloat(getComputedStyle(this.appEl).paddingBottom) || 0;
			if (pad > bottom) bottom = pad;
		}
		return { top, bottom };
	}

	/**
	 * 重绘色块 + 标记层 + 章节色带（缩略图 opt-in）。三者都为空则整条隐藏。
	 * @param extra 可选：多类型标记 / 章节色带 / 悬停预览取行文本
	 */
	render(ranges: MarkRange[], label = "基线", extra?: RulerExtra): void {
		const view = this.view;
		this.minimapOn = this.mgr.minimapEnabled();
		// 若设置"隐藏原生滚动条"，总览条就是唯一滚动定位工具：把视口滑块做得更显眼。
		const strongThumb = this.mgr.hideNativeScrollbar();
		vis(this.viewportEl, {
			background: strongThumb ? "rgba(255, 255, 255, 0.62)" : "rgba(255, 255, 255, 0.42)",
			boxShadow: strongThumb
				? "inset 0 0 0 1px rgba(0, 0, 0, 0.22), 0 0 4px rgba(0, 0, 0, 0.25)"
				: "inset 0 0 0 1px rgba(0, 0, 0, 0.18)",
		});
		// 清旧层（保留长期存在的滑块 / 光标 / 缩略图画布）
		this.strip
			.querySelectorAll(".vc-ruler-seg, .vc-ruler-mark, .vc-ruler-section")
			.forEach((n) => n.remove());
		this.segments = [];
		this.marks = [];
		this.lastHover = null;
		this.baselineText = label;
		this.sections = extra?.sections ?? [];
		this.snippetOf = extra?.snippetOf;
		const marksIn = extra?.marks ?? [];

		if (this.miniCanvas) {
			this.miniCanvas.style.setProperty("display", this.minimapOn ? "block" : "none");
		}
		// 缩略图模式：条子加宽（宽度来自设置），透明度拉满
		if (this.minimapOn) lay(this.strip, { width: `${this.mgr.minimapW()}px`, opacity: "1" });

		const hasExtra = marksIn.length > 0 || this.sections.length > 0;
		if (ranges.length === 0 && !hasExtra) {
			this.strip.style.setProperty("display", "none");
			this.hideTip();
			this.hideNav();
			return;
		}
		this.strip.style.setProperty("display", "block");
		// 横向锚定原生滚动条 + 纵向避让状态栏/底部工具栏：仅当某维度真正变化时才重设，避免跳动
		this.applyLayout();
		if (!this.minimapOn) this.applyWidth(this.baseW, this.baseOp);

		const doc = view.state.doc;
		const stripH = this.strip.clientHeight || view.scrollDOM.clientHeight || 1;
		const precise = this.mgr.precise();
		// 竖向映射分两种：
		// - 默认（行号比例）：行数稳定，不受 CM6 虚拟化行高估算影响 → 不随滚动跳动（VS Code/GitHub 同款）；
		//   r.start/end 是 computeAddedRanges 基于「当前文档」diff 的当前行号，编辑导致行号偏移会自动重定位。
		// - 精确模式：按像素高度对齐原生滚动条（与原生滑块逐像素一致），但只在文档变更时算一次、滚动中冻结。
		const totalLines = precise ? 1 : Math.max(1, doc.lines);
		const scrollTotal = precise ? (view.scrollDOM.scrollHeight || 1) : 1;
		let added = 0;
		let dupAdded = 0;

		// 缩略图（背景层）→ 章节色带（中景层）→ 改动色块 / 标记（前景层）
		if (this.minimapOn) this.drawMinimap(stripH, totalLines, precise);
		if (this.sections.length) this.drawSections(this.sections, stripH);

		// 视觉合并相邻改动（见 mergeNearbyRanges）：一次逻辑编辑不再被拆成两条绿条。
		// 注意只影响这里的观感 —— 文档内联行高亮仍用未合并的真实区间。
		const span = this.hSpan();
		// 每次渲染读一次主题令牌（暗色下与内联 diff 同色），不逐段读
		const addColor = markRgb("--vc-mark-add-rgb", "rgb(46, 160, 67)");
		const dupColor = markRgb("--vc-mark-dup-rgb", "rgb(224, 168, 0)");
		let lastBottom = Number.NEGATIVE_INFINITY;
		let cluster = 0;
		for (const r of mergeNearbyRanges(ranges, this.mgr.mergeGap())) {
			const s = Math.min(Math.max(r.start, 0), doc.lines - 1) + 1; // 1-based 起始行
			const e = Math.min(Math.max(r.end, 0), doc.lines - 1) + 1; // 1-based 结束行（含）
			let top: number, h: number;
			if (precise) {
				let b0: { top: number; height: number };
				let b1: { top: number; height: number };
				try {
					b0 = view.lineBlockAt(doc.line(s).from);
					b1 = view.lineBlockAt(doc.line(e).from);
				} catch {
					continue;
				}
				const y0 = b0.top;
				const y1 = b1.top + b1.height;
				top = (y0 / scrollTotal) * stripH;
				h = Math.max(2, ((y1 - y0) / scrollTotal) * stripH);
			} else {
				const tTop = ((s - 1) / totalLines) * stripH;
				const tBottom = (e / totalLines) * stripH;
				top = tTop;
				h = Math.max(2, tBottom - tTop);
			}

			// 密度聚合：与上一段纵向重叠 → 同一簇，越叠越深（overview ruler 观感）
			if (top < lastBottom) cluster++;
			else cluster = 0;
			lastBottom = Math.max(lastBottom, top + h);
			const alpha = densityAlpha(cluster + 1);

			const color = r.dup || r.mod ? dupColor : addColor;
			const kind = r.dup
				? "移动 / 复制（与基线重复）"
				: r.mod
					? "修改（行内小改动）"
					: "新增 / 修改";
			const removed = r.parts.reduce((n, p) => n + (p.removed ?? 0), 0);
			const realCount = r.parts.reduce((n, p) => n + (p.end - p.start + 1), 0);
			const seg = document.createElement("div");
			seg.className = "vc-ruler-seg";
			lay(seg, { height: `${h}px` });
			vis(seg, {
				position: "absolute",
				...span,
				top: `${top}px`,
				background: color,
				borderRadius: "1px",
				opacity: String(alpha),
			});
			seg.title = `第 ${s}–${e} 行：${kind}（${realCount} 行）`;
			this.strip.appendChild(seg);
			this.segments.push({
				top,
				h,
				start: s,
				end: e,
				dup: r.dup,
				mod: r.mod,
				...(removed ? { removed } : {}),
				parts: r.parts.map((p) => ({
					start: Math.min(p.start, doc.lines - 1) + 1,
					end: Math.min(p.end, doc.lines - 1) + 1,
				})),
				el: seg,
			});
			// 统计按**真实**行数（合并出来的空隙行不算"改了"）
			added += realCount;
			if (r.dup) dupAdded += realCount;
		}

		// —— 标记层（搜索命中 / 书签 / 待办）——
		if (marksIn.length) this.drawMarks(marksIn, stripH);

		const detail =
			dupAdded > 0
				? `新增 ${added} 行（其中移动 / 复制 ${dupAdded} 行）`
				: `新增 ${added} 行`;
		this.strip.setAttribute(
			"title",
			`${label}：${detail}（点色块跳改动 / 点空白翻页；Alt+↑/↓ 在变更之间跳转）`,
		);
		// 色块画完后校准视口滑块与光标标记（此刻 strip 已 display:block、clientHeight 已知）
		this.updateViewport();
		this.updateCursorMark();
		// 切文件 / 重算改动后，✕ 的「本次关闭」自动失效。
		this.refreshNavDismissal();
		// 序号 / 行区间刷新（always 模式在这里决定显隐；auto 模式等用户操作再浮现）
		this.updateNav();
		// 什么层都没有时（防御）隐藏整条，避免空条占位误点
		if (this.strip.querySelectorAll(".vc-ruler-seg, .vc-ruler-mark, .vc-ruler-section").length === 0) {
			this.strip.style.setProperty("display", "none");
			this.hideNav();
		}
	}

	/** 色块 / 标记的横向铺法：常态铺满条宽；缩略图模式只在最右画一条窄带。 */
	private hSpan(): Record<string, string> {
		return this.minimapOn ? { right: "0", width: "4px" } : { left: "0", right: "0" };
	}

	/** 1-based 行号 → 条内像素 top（与色块同一坐标系：精确模式按像素、否则按行号比例）。 */
	private lineTop(line1: number): number {
		const stripH = this.strip.clientHeight || this.view.scrollDOM.clientHeight || 1;
		const doc = this.view.state.doc;
		const n = Math.min(Math.max(Math.round(line1) || 1, 1), doc.lines);
		if (this.mgr.precise()) {
			const total = this.view.scrollDOM.scrollHeight || 1;
			try {
				return (this.view.lineBlockAt(doc.line(n).from).top / total) * stripH;
			} catch {
				return 0;
			}
		}
		return ((n - 1) / Math.max(1, doc.lines)) * stripH;
	}

	/** 章节色带：相邻顶层标题之间交替铺极淡底色（只在偶数段铺，形成分区感）。 */
	private drawSections(sections: RulerSection[], stripH: number): void {
		for (let i = 0; i < sections.length; i++) {
			if (i % 2 === 1) continue;
			const from = this.lineTop(sections[i].line);
			const next = sections[i + 1];
			const to = next ? this.lineTop(next.line) : stripH;
			const band = document.createElement("div");
			band.className = "vc-ruler-section";
			lay(band, { height: `${Math.max(1, to - from)}px` });
			vis(band, {
				position: "absolute",
				left: "0",
				right: "0",
				top: `${from}px`,
				background: "rgba(150,150,150,0.07)",
				pointerEvents: "none",
			});
			this.strip.appendChild(band);
		}
	}

	/** 标记层：搜索命中（蓝）/ 书签（紫）/ 待办（橙），各画一小段色块。 */
	private drawMarks(marks: RulerMark[], stripH: number): void {
		const rowH = Math.max(3, Math.min(6, stripH / Math.max(1, this.view.state.doc.lines) + 1));
		for (const m of marks) {
			const top = this.lineTop(m.line);
			const el = document.createElement("div");
			el.className = "vc-ruler-mark";
			el.dataset.kind = m.kind;
			lay(el, { height: `${rowH}px` });
			vis(el, {
				position: "absolute",
				...this.hSpan(),
				top: `${top}px`,
				background: MARK_COLORS[m.kind] ?? MARK_COLORS.cursor,
				borderRadius: "1px",
				pointerEvents: "none",
			});
			el.title = `${MARK_LABELS[m.kind] ?? m.kind} · 第 ${m.line} 行${m.label ? `：${m.label}` : ""}`;
			this.strip.appendChild(el);
			this.marks.push({ line: m.line, kind: m.kind, label: m.label, top, h: rowH, el });
		}
	}

	/** 缩略图：按行长度画抽象条（标题更深更宽），opt-in。用 canvas 画，避免上千 DOM 节点。 */
	private drawMinimap(stripH: number, totalLines: number, precise: boolean): void {
		const cv = this.miniCanvas;
		const ctx = this.miniCtx;
		if (!cv || !ctx) return;
		const w = this.strip.clientWidth || 0;
		if (w <= 0 || stripH <= 0) return;
		const lines = precise ? 1 : Math.max(1, totalLines);
		const doc = this.view.state.doc;
		if (doc.lines > MARK_MAX_LINES) return; // 超长文档跳过（护栏）
		const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
		cv.width = Math.max(1, Math.round(w * dpr));
		cv.height = Math.max(1, Math.round(stripH * dpr));
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, w, stripH);
		const rowH = Math.max(0.5, stripH / lines);
		let fg = "";
		try {
			fg = getComputedStyle(this.strip).getPropertyValue("--text-muted").trim();
		} catch {
			fg = "";
		}
		ctx.fillStyle = fg || "#9a9a9a";
		for (let i = 1; i <= doc.lines; i++) {
			let text = "";
			try {
				text = doc.line(i).text;
			} catch {
				continue;
			}
			if (!text.trim()) continue;
			const isHeading = /^#{1,6}\s/.test(text);
			const bw = Math.max(2, Math.min(1, text.length / 80) * w * 0.92);
			ctx.globalAlpha = isHeading ? 0.85 : 0.4;
			ctx.fillRect(0, (i - 1) * rowH, bw, Math.max(0.6, rowH * 0.85));
		}
		ctx.globalAlpha = 1;
	}

	/** 光标行标记：随光标移动（很轻，不触发 diff 重算）。 */
	private updateCursorMark(): void {
		if (!this.cursorEl) return;
		if (this.strip.style.display === "none" || this.strip.clientHeight <= 0) {
			this.cursorEl.style.setProperty("display", "none");
			return;
		}
		const line = this.view.state.doc.lineAt(this.view.state.selection.main.head).number;
		vis(this.cursorEl, { display: "block", top: `${Math.max(0, this.lineTop(line) - 1)}px` });
	}

	/** 跳到指定行（标记点击 / 缩略图点击共用），带驻留高亮。 */
	private jumpToLine(line1: number): void {
		const doc = this.view.state.doc;
		const n = Math.min(Math.max(Math.round(line1) || 1, 1), doc.lines);
		const pos = doc.line(n).from;
		this.view.dispatch({
			selection: { anchor: pos },
			effects: EditorView.scrollIntoView(pos, { y: "center" }),
		});
		this.view.focus();
		this.clearStickyFlash();
		this.stickyUntil = Date.now() + JUMP_SETTLE_MS;
		this.flashLines(n, n, undefined, true);
	}

	/** 点空白轨道：缩略图开启 → 定位到该比例处；否则整页翻（需求 ⑨）。 */
	private onTrackClick(y: number): void {
		const sc = this.view.scrollDOM as unknown as HTMLElement;
		const stripH = this.strip.clientHeight || 1;
		if (this.minimapOn) {
			const totalLines = Math.max(1, this.view.state.doc.lines);
			this.jumpToLine(Math.round((y / stripH) * totalLines));
			return;
		}
		const vpTop = parseFloat(this.viewportEl.style.top) || 0;
		const vpBottom = vpTop + (parseFloat(this.viewportEl.style.height) || 0);
		const dir = y < vpTop ? -1 : y > vpBottom ? 1 : 0;
		if (dir === 0) return; // 点在视口滑块上：不翻页，避免误触
		const vpH = sc.clientHeight || 0;
		const range = Math.max(0, (sc.scrollHeight || 0) - vpH);
		sc.scrollTop = Math.max(0, Math.min(range, sc.scrollTop + dir * vpH * PAGE_RATIO));
	}
}

export class ChangeRulerManager {
	private timers = new Map<EditorView, ReturnType<typeof setTimeout>>();
	private strips = new Map<EditorView, RulerStrip>();
	/**
	 * 冻结基线由 core/stable-baseline 统一管理（按路径冻结），与文档内行背景
	 * （editor-diff）**共用同一份**，保证条子与背景高亮的是同一批行。
	 * 此处只保留「上一次的活动文件路径」，用于识别「真正切换了文件」。
	 */
	private lastActivePath: string | null = null;
	/** 每个编辑器实例的「搜索命中」查询串（命令设置，非持久化）。 */
	private searchQuery = new Map<EditorView, string>();

	constructor(private plugin: VaultChangelog) {}

	private isEnabled(): boolean {
		return this.plugin.settings.editorChangeRuler;
	}

	/** 总览条贴哪一侧：用于避让右侧的第三方悬浮层（如悬浮大纲 / minimap）。 */
	side(): "left" | "right" {
		return this.plugin.settings.changeRulerSide ?? "right";
	}

	/** 是否启用「精确模式」：按像素高度对齐原生滚动条（位置逐像素贴合，但滚动中冻结）。 */
	precise(): boolean {
		return this.plugin.settings.changeRulerPrecise === true;
	}

	/** 改动块合并阈值（行）：0=不合并 / 1 / 2，来自设置；非法值退回默认 1。 */
	mergeGap(): number {
		const v = this.plugin.settings.changeRulerMergeGap;
		return v === 0 || v === 2 ? v : 1;
	}

	/** 缩略图是否开启。 */
	minimapEnabled(): boolean {
		return this.plugin.settings.changeRulerMinimap === true;
	}

	/** 缩略图宽度（px，来自设置，夹在 40~240）。 */
	minimapW(): number {
		const v = Number(this.plugin.settings.changeRulerMinimapWidth);
		return Number.isFinite(v) && v > 0 ? Math.min(240, Math.max(40, Math.round(v))) : 64;
	}

	/** 是否隐藏原生滚动条（由总览条接管滚动）。 */
	hideNativeScrollbar(): boolean {
		return this.plugin.settings.changeRulerHideNativeScrollbar === true;
	}

	/**
	 * 变更导航浮条模式：
	 *  - off    不显示
	 *  - auto   触发式（默认）：跳转 / 点色块 / 光标进入某处改动时浮现，3 秒后自收
	 *  - always 常驻（只在持有焦点的编辑器里显示，分屏不会每栏都挂一条）
	 */
	navMode(): "off" | "auto" | "always" {
		const v = this.plugin.settings.changeRulerNavBar;
		return v === "off" || v === "always" ? v : "auto";
	}

	/** 命令：把选中内容设为本文的「搜索命中」标记（空串 = 清除）。 */
	setSearchQuery(view: EditorView, query: string): void {
		const q = String(query ?? "").trim();
		if (q) this.searchQuery.set(view, q);
		else this.searchQuery.delete(view);
		void this.recompute(view);
	}

	/** 命令：清除本文的搜索命中标记。 */
	clearSearch(view: EditorView): void {
		this.searchQuery.delete(view);
		void this.recompute(view);
	}

	/**
	 * 命令：在光标行添加 / 移除书签。按**行文本**锚定，行号漂移后仍能贴回；内容被删则自动失效。
	 * @returns true = 新增；false = 移除了已存在的（或该行为空）
	 */
	toggleBookmark(view: EditorView, path: string): boolean {
		const doc = view.state.doc;
		const line = doc.lineAt(view.state.selection.main.head).number;
		const text = String(doc.line(line).text ?? "").trim();
		if (!text) return false;
		const map = this.plugin.settings.changeRulerBookmarks ?? {};
		const list = map[path] ?? [];
		const idx = list.findIndex((b) => b.text === text);
		if (idx >= 0) {
			list.splice(idx, 1);
			if (list.length) map[path] = list;
			else delete map[path];
			this.plugin.settings.changeRulerBookmarks = map;
			void this.plugin.saveSettings();
			void this.recompute(view);
			return false;
		}
		list.push({ line, text });
		map[path] = list;
		this.plugin.settings.changeRulerBookmarks = map;
		void this.plugin.saveSettings();
		void this.recompute(view);
		return true;
	}

	/** 命令：清除某篇笔记的全部书签，返回清除条数。 */
	clearBookmarks(path: string): number {
		const map = this.plugin.settings.changeRulerBookmarks ?? {};
		const n = map[path]?.length ?? 0;
		if (!n) return 0;
		delete map[path];
		this.plugin.settings.changeRulerBookmarks = map;
		void this.plugin.saveSettings();
		this.scheduleAll();
		return n;
	}

	/** 取第 n 行文本（1-based），供悬停内容预览；越界返回空串。 */
	private snippet(view: EditorView, n: number): string {
		const doc = view.state.doc;
		if (!Number.isFinite(n) || n < 1 || n > doc.lines) return "";
		try {
			return doc.line(n).text;
		} catch {
			return "";
		}
	}

	/** 组装标记层 / 章节色带 / 悬停预览（按设置 + 当前文档实算；全关时返回 undefined）。 */
	private buildExtra(view: EditorView, file: TFile): RulerExtra | undefined {
		const s = this.plugin.settings;
		const wantSearch = s.changeRulerMarkSearch !== false;
		const wantTodo = s.changeRulerMarkTodo === true;
		const wantSections = s.changeRulerSections === true;
		const wantPreview = s.changeRulerPreview !== false;
		const query = this.searchQuery.get(view) ?? "";
		const bms: RulerBookmark[] = s.changeRulerBookmarks?.[file.path] ?? [];
		const needLines =
			wantTodo || wantSections || (wantSearch && !!query) || bms.length > 0;
		const doc = view.state.doc;
		const snippetOf = wantPreview ? (n: number) => this.snippet(view, n) : undefined;
		// 超长文档：不切行（性能护栏），只保留悬停预览
		if (needLines && doc.lines > MARK_MAX_LINES) return snippetOf ? { snippetOf } : undefined;

		const lines: string[] = [];
		if (needLines) for (let i = 1; i <= doc.lines; i++) lines.push(doc.line(i).text);
		const marks: RulerMark[] = [];
		if (wantSearch && query) {
			for (const ln of findOccurrenceLines(lines, query, MARK_LIMIT)) {
				marks.push({ line: ln, kind: "search", label: query });
			}
		}
		if (wantTodo) {
			for (const ln of uniqSorted(collectTodoLines(lines, MARK_LIMIT))) {
				marks.push({ line: ln, kind: "todo" });
			}
		}
		for (const bm of bms) {
			const ln = resolveBookmarkLine(lines, bm);
			if (ln) marks.push({ line: ln, kind: "bookmark", label: bm.text });
		}
		const sections = wantSections ? computeSections(lines) : [];
		if (!marks.length && !sections.length && !snippetOf) return undefined;
		return { marks, sections, snippetOf };
	}

	/** 命令用：取出某编辑器实例对应的总览条（无则返回 undefined）。 */
	getStrip(view: EditorView): RulerStrip | undefined {
		return this.strips.get(view);
	}

	/** 重算所有已打开编辑器的总览条（切换左右等设置变更时使用）。 */
	scheduleAll(): void {
		for (const view of Array.from(this.strips.keys())) this.schedule(view);
	}

	register(s: RulerStrip): void {
		this.strips.set(s.view, s);
	}

	unregister(s: RulerStrip): void {
		this.strips.delete(s.view);
		const t = this.timers.get(s.view);
		if (t) clearTimeout(t);
		this.timers.delete(s.view);
		// 编辑器关闭 → 丢弃该文件的冻结基线，下次打开重新取最新稳定版本
		const f = this.fileForView(s.view);
		if (f) invalidateBaseline(f.path);
	}

	/** 去抖重算某个编辑器实例的总览条。 */
	schedule(view: EditorView): void {
		if (!this.isEnabled() || !this.plugin.changeSource) {
			this.strips.get(view)?.render([]);
			return;
		}
		const prev = this.timers.get(view);
		if (prev) clearTimeout(prev);
		this.timers.set(
			view,
			setTimeout(() => {
				this.timers.delete(view);
				void this.recompute(view);
			}, DEBOUNCE_MS),
		);
	}

	/** 切换文件 / 活动视图时立即重算当前活动编辑器（不去抖，切换要跟手）。 */
	scheduleActive(): void {
		const md = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
		const cm = (md?.editor as unknown as { cm?: EditorView } | undefined)?.cm;
		const path = md?.file?.path ?? null;
		// 真正切换了文件 → 丢弃该文件的冻结基线，重新以「最新记录版本」为基线
		if (path && path !== this.lastActivePath) {
			invalidateBaseline(path);
			this.lastActivePath = path;
		}
		if (cm) void this.recompute(cm);
	}

	/** 关闭开关时清空所有已打开编辑器里的总览条。 */
	clearAll(): void {
		for (const t of this.timers.values()) clearTimeout(t);
		this.timers.clear();
		for (const s of this.strips.values()) s.render([]);
		clearBaselines();
		this.lastActivePath = null;
	}

	private async recompute(view: EditorView): Promise<void> {
		const strip = this.strips.get(view);
		if (!strip) return;
		if (!this.isEnabled() || !this.plugin.changeSource) {
			strip.render([]);
			return;
		}
		const file = this.fileForView(view);
		if (!file) {
			strip.render([]);
			return;
		}
		const ext = file.extension?.toLowerCase();
		if (ext && !this.plugin.settings.trackExtensions.includes(ext)) {
			strip.render([]);
			return;
		}
		// 共享冻结基线：与文档内行背景（editor-diff）**同一份**，保证两者高亮的是同一批行。
		// 取到 null（文件尚无可读历史）不冻结，下次重算再尝试，避免无历史文件被永久压制。
		const baseline = await getStableBaseline(this.plugin, file.path);
		if (!baseline) {
			// 无历史 → 没有改动色块，但标记层（书签 / 待办 / 搜索）仍要显示
			strip.render([], "基线", this.buildExtra(view, file));
			return;
		}
		const doc = view.state.doc;
		const current = doc.toString();
		if (current === baseline.content) {
			// 无改动 → 同上，只显示标记层（若有）
			strip.render([], baselineLabel(baseline), this.buildExtra(view, file));
			return;
		}
		if (current.length > MAX_FILE_BYTES) {
			throttledNotice(
				"change-file-too-large",
				"变更高亮：文档超过 300KB，总览条已暂停（内联高亮同样暂停）",
			);
			strip.render([]);
			return;
		}
		strip.render(
			computeAddedRanges(baseline.content, current, doc.lines),
			baselineLabel(baseline),
			this.buildExtra(view, file),
		);
	}

	/**
	 * 取当前活动编辑器的「基线 + 变更段」；取不到时给出**具体原因**（2026-10-29）。
	 *
	 * 为什么要有它：用户实测「复制了一段话但总览条没反应」，光看界面分不清是
	 * 开关没开 / 没有基线 / 内容与基线一致 / 只是删除 —— 把判断过程摊开，用户自己能排查。
	 * 与 `recompute()` 的门槛顺序保持一致（改这里时两边要一起改）。
	 */
	private async resolveActive(): Promise<
		| { ok: true; view: EditorView; ranges: MarkRange[]; label: string }
		| { ok: false; reason: string }
	> {
		if (!this.isEnabled()) return { ok: false, reason: "总览条开关是关的（设置 → 编辑器 → 变更总览条）" };
		if (!this.plugin.changeSource) return { ok: false, reason: "变更数据源还没就绪，稍等几秒再试" };
		const md = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
		const view = (md?.editor as unknown as { cm?: EditorView } | undefined)?.cm;
		const file = md?.file;
		if (!view || !file) return { ok: false, reason: "当前没有打开的 Markdown 编辑器" };
		const ext = file.extension?.toLowerCase();
		if (ext && !this.plugin.settings.trackExtensions.includes(ext)) {
			return { ok: false, reason: `.${ext} 不在「跟踪的扩展名」里` };
		}
		if (view.state.doc.length > MAX_FILE_BYTES) return { ok: false, reason: `文档超过 ${MAX_FILE_BYTES / 1024}KB，已暂停` };
		const baseline = await getStableBaseline(this.plugin, file.path);
		if (!baseline) {
			return { ok: false, reason: "这篇笔记还没有可比对的基线（插件没记录过它，或它今天才被改过）" };
		}
		const current = view.state.doc.toString();
		if (current === baseline.content) {
			return { ok: false, reason: "当前内容与基线完全一致 → 没有变更可画" };
		}
		const ranges = computeAddedRanges(baseline.content, current, view.state.doc.lines);
		if (!ranges.length) {
			return { ok: false, reason: "与基线有差异，但算不出整行级的新增（可能只是删了内容，或被并进相邻色块）" };
		}
		return { ok: true, view, ranges, label: baselineLabel(baseline) };
	}

	/** 命令：诊断「总览条为什么不显示色块」（有则报告段数）。 */
	async diagnose(): Promise<void> {
		const r = await this.resolveActive();
		if (!r.ok) {
			new Notice(`变更总览条：没有色块 —— ${r.reason}`, 9000);
			return;
		}
		const dup = r.ranges.filter((x) => x.dup).length;
		new Notice(
			`变更总览条正常：本文 ${r.ranges.length} 段变更（${dup} 段是复制 / 移动，标黄）· 基线：${r.label}`,
			7000,
		);
	}

	/** 命令：打开「本文变更清单」——不依赖去点那根细条（用户 2026-10-29 要求）。 */
	async openList(): Promise<void> {
		const r = await this.resolveActive();
		if (!r.ok) {
			new Notice(`变更总览条：${r.reason}`, 9000);
			return;
		}
		new ChangeListModal(this.plugin.app, r.view, r.ranges, r.label).open();
	}

	/**
	 * 浮条「查看变更内容」按钮的入口：按**本条浮条自己的编辑器**取文件，
	 * 不用活动文件 —— 分屏时点右边那条，弹的必须是右边那篇。
	 */
	openPeekAt(view: EditorView, line: number, dup?: boolean): Promise<void> {
		return this.plugin.editorDiff?.openPeekAt(view, this.fileForView(view), line, dup) ?? Promise.resolve();
	}

	/** 编辑器实例 → 文件的准确映射（支持分屏，避免误取活动文件）。 */
	private fileForView(view: EditorView): TFile | null {
		for (const leaf of this.plugin.app.workspace.getLeavesOfType("markdown")) {
			const md = leaf.view as MarkdownView;
			if ((md.editor as unknown as { cm?: EditorView })?.cm === view) return md.file ?? null;
		}
		return null;
	}
}

/**
 * 「本文变更清单」弹窗（2026-10-29，用户要求「提供单独触发方式，不必非得点击总览条」）。
 *
 * 一行一段：色点（绿=新增/修改、黄=复制/移动）+ 行号范围 + 首行预览，点即跳过去。
 * 刻意不做编辑：这里只负责「看清 + 定位」，改动仍然回正文做。
 *
 * P5b（2026-12-05）：收进 ModalShell —— 原来自建 h3 + 无底栏，且列表自己 `max-height:60vh`
 * 与外层并列成两条滚动。现在外壳管滚动，列表只做列；补了三个计数（新增/替换/复制移动）
 * 与空态，底栏给「关闭」—— 用户进来扫一眼就想走，不该找不到出口。
 */
class ChangeListModal extends ModalShell {
	constructor(
		app: App,
		private readonly view: EditorView,
		private readonly ranges: MarkRange[],
		private readonly label: string,
	) {
		super(app);
	}

	onOpen(): void {
		const body = this.buildShell(`本文变更 · ${this.ranges.length} 段`, "list", { size: "md" });
		body.addClass("vc-chglist");
		const doc = this.view.state.doc;

		// 基线一行（等宽，弱化）：回答"这些改动是相对谁算的"
		body.createDiv({ cls: "vc-chglist-sub", text: `基线：${this.label}` });

		if (this.ranges.length === 0) {
			body.appendChild(
				buildEmptyState({
					icon: "git-compare",
					text: "这篇还没有可定位的变更",
					sub: "打开文档后改过的行会随时出现在这里；点编辑器右侧那条色条也能进来。",
				}),
			);
			this.addFootClose();
			return;
		}

		// 三个计数：先给"规模感"，再去看逐段
		let addedSum = 0;
		let removedSum = 0;
		let dupCount = 0;
		const rows: { r: MarkRange; fromLine: number; toLine: number }[] = [];
		for (const r of this.ranges) {
			const fromLine = Math.min(r.start + 1, doc.lines);
			const toLine = Math.min(r.end + 1, doc.lines);
			const added = r.added ?? toLine - fromLine + 1;
			const removed = r.removed ?? 0;
			addedSum += added;
			removedSum += removed;
			if (r.dup) dupCount += 1;
			rows.push({ r, fromLine, toLine });
		}
		const chips = body.createDiv({ cls: "vc-chglist-chips" });
		const chip = (cls: string, text: string): void => {
			chips.createSpan({ cls: `vc-chglist-chip ${cls}`, text });
		};
		chip("is-add", `新增 ${addedSum} 行`);
		if (removedSum > 0) chip("is-del", `替换 ${removedSum} 行`);
		if (dupCount > 0) chip("is-dup", `复制/移动 ${dupCount} 段`);

		const list = body.createDiv({ cls: "vc-chglist-body" });
		for (const { r, fromLine, toLine } of rows) {
			const row = list.createDiv({ cls: "vc-chglist-row" });
			row.createSpan({ cls: "vc-chglist-dot" + (r.dup ? " is-dup" : "") });
			row.createSpan({
				cls: "vc-chglist-ln",
				text: fromLine === toLine ? `L${fromLine}` : `L${fromLine}–${toLine}`,
			});
			const first = (doc.line(fromLine).text ?? "").trim();
			row.createSpan({
				cls: "vc-chglist-text",
				text: first ? first.slice(0, 80) : "（空行）",
			});
			// 2026-10-29：不只给首行预览，也给规模（用户要「一眼看清每段改了什么」）
			const added = r.added ?? toLine - fromLine + 1;
			const removed = r.removed ?? 0;
			const diff = row.createSpan({
				cls: "vc-chglist-diff",
				text: removed ? `+${added} / −${removed}` : `+${added}`,
			});
			diff.setAttribute(
				"title",
				removed
					? `这段新增 ${added} 行、替换或删掉基线里的 ${removed} 行`
					: `这段新增 ${added} 行（没有删掉任何内容）`,
			);
			if (r.dup) row.createSpan({ cls: "vc-chglist-tag", text: "复制/移动" });
			row.setAttribute("role", "button");
			row.setAttribute("tabindex", "0");
			row.setAttribute("title", "跳到这一段");
			const go = (): void => {
				const pos = doc.line(fromLine).from;
				this.view.dispatch({
					selection: { anchor: pos },
					effects: EditorView.scrollIntoView(pos, { y: "center" }),
				});
				this.view.focus();
				this.close();
			};
			row.addEventListener("click", go);
			row.addEventListener("keydown", (e: KeyboardEvent) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					go();
				}
			});
		}

		this.addFootClose();
	}

	/** 底栏只有一个出口：这类"只读清单"不该让用户去找 ×。 */
	private addFootClose(): void {
		const close = this.footEl.createEl("button", { text: "关闭" });
		close.addEventListener("click", () => this.close());
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** 注册到 registerEditorExtension 的扩展工厂（闭包持有 manager）。 */
export function changeRulerExtension(mgr: ChangeRulerManager) {
	return ViewPlugin.fromClass(
		class implements PluginValue {
			private inner: RulerStrip;
			constructor(view: EditorView) {
				this.inner = new RulerStrip(view, mgr);
				mgr.register(this.inner);
			}
			update(u: ViewUpdate) {
				this.inner.update(u);
			}
			destroy() {
				this.inner.destroy();
			}
		},
	);
}
