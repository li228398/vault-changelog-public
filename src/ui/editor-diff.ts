// 编辑器内联 diff 装饰（GitLens 式体验）：
// 在当前正在编辑的 Markdown 文件里，把「自稳定基线以来」新增 / 修改的行
// 用左侧强调条 + 淡背景标记出来。
//
// 与右侧「变更总览条」（ui/change-ruler）**共用同一份冻结稳定基线**
// （core/stable-baseline），并复用同一套行区间计算（core/change-marks 的 computeAddedRanges），
// 因此背景高亮的行与条子上的绿段**必然一致**；基线冻结后也不会随快照每 3 秒前进而漂移。
// 数据来自 ChangeSource（git 的上次提交 / 快照的稳定日版本），与「真正的 git」无关，纯本地变动追踪。
//
// 实现：CM6 StateField 存 DecorationSet，由插件在 editor-change / active-leaf-change 时
// 去抖重算并通过 StateEffect 下发。行装饰会把 class 加到 .cm-line 上，CSS 负责渲染。

import { EditorView, Decoration, DecorationSet } from "@codemirror/view";
import { RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import { MarkdownView, TFile } from "obsidian";
import type VaultChangelog from "../main";
import { computeAddedRanges } from "../core/change-marks";
import {
	CHANGE_DEBOUNCE_MS as DEBOUNCE_MS,
	CHANGE_MAX_FILE_BYTES as MAX_FILE_BYTES,
} from "../core/change-thresholds";
import { throttledNotice } from "../ui/notice-throttle";
import {
	getStableBaseline,
	baselineLabel,
	invalidateBaseline,
	type StableBaseline,
} from "../core/stable-baseline";
import { ChangePeekPanel, findBefore } from "../ui/change-peek";
import { swallow } from '../core/swallow'

/** 下发新的装饰集合到编辑器。 */
export const setEditorDiff = StateEffect.define<DecorationSet>();

export const editorDiffField = StateField.define<DecorationSet>({
	create: () => Decoration.none,
	update(value, tr) {
		value = value.map(tr.changes);
		for (const e of tr.effects) {
			if (e.is(setEditorDiff)) value = e.value;
		}
		return value;
	},
	provide: (f) => EditorView.decorations.from(f),
});

/**
 * 点击变更行的处理器（2026-10-07，开关 editorDiffTapPeek，默认关）。
 *
 * 为什么挂在扩展里而不是全局监听：只有这里才知道点击落在哪个 `.cm-line`、
 * 以及那一行是不是被标记过（vc-ediff-add / vc-ediff-dup）。
 * 开关关闭时这个处理器**完全不做任何事**，等同于没有 —— 保持原行为。
 */
const tapPeekHandler = EditorView.domEventHandlers({
	mousedown(ev, view) {
		const target = ev.target as HTMLElement | null;
		const line = target?.closest?.(".cm-line") as HTMLElement | null;
		if (!line) return false;
		const isAdd = line.classList.contains("vc-ediff-add");
		const isDup = line.classList.contains("vc-ediff-dup");
		const isMod = line.classList.contains("vc-ediff-mod");
		if (!isAdd && !isDup && !isMod) return false;
		// 交给 manager 处理（它在 register 时挂到 view 上，见下方 attachPeekHandler）
		(view as any).__vcDiffTapPeek?.(line, isDup);
		return false; // 不拦截：光标照常落在点击处
	},
});

/** 注册到 registerEditorExtension 的扩展数组。 */
export const editorDiffExtension = [editorDiffField, tapPeekHandler];

/**
 * 标记行数上限。与总览条不同，这里是**逐行**装饰且每行都带 title，成本与行数线性相关；
 * 基线改成「稳定日基线」后，一次可能把整篇都标成新增（离线体检里就有 >5000 行的先例），
 * 数量失控会拖垮编辑器。超过阈值直接不标——总览条按区间合并成少量色块，不受此限制，
 * 用户仍能在条子上看到改动分布。
 */
const MAX_MARKED_LINES = 800;

export class EditorDiffManager {
	private debounce = new Map<string, ReturnType<typeof setTimeout>>();
	/** 上一次的活动文件路径：识别「真正切换了文件」，切换时丢弃该文件的冻结基线。 */
	private lastActivePath: string | null = null;

	constructor(private plugin: VaultChangelog) {}

	private isEnabled(): boolean {
		return this.plugin.settings.editorInlineDiff;
	}

	/** 点击变更行弹面板的开关（默认关闭）。 */
	private peekEnabled(): boolean {
		return this.plugin.settings.editorDiffTapPeek === true;
	}

	/**
	 * 把「轻量档」落到编辑器容器上：根节点挂 .vc-ediff-slim，CSS 据此把
	 * 变更行的**背景**还掉、只留 3px 侧边条。容器级切换（而非逐行装饰）——
	 * 设置一改只需动一个类，不用重算装饰。
	 */
	applySlimStyle(view: EditorView): void {
		const slim = this.plugin.settings.editorDiffStyle === "slim";
		view.dom.classList.toggle("vc-ediff-slim", slim);
	}

	/**
	 * 设置里切换「标准 / 轻量」后立即生效：对所有已打开的 Markdown 编辑器
	 * 重挂容器类（不只当前活动视图，分屏里的也要跟着变）。
	 */
	refreshSlimStyle(): void {
		for (const leaf of this.plugin.app.workspace.getLeavesOfType("markdown")) {
			const md = leaf.view as MarkdownView;
			const view = (md.editor as unknown as { cm?: EditorView } | undefined)?.cm;
			if (view) this.applySlimStyle(view);
		}
	}

	/** 当前的面板实例（同一时刻只有一个）。 */
	private peek: ChangePeekPanel | null = null;
	/** 上一次弹出时对应的行元素（用于「再点一次收起」）。 */
	private peekSame: HTMLElement | null = null;

	/** 收起面板（设置关闭 / 清空装饰时调用）。 */
	closePeek(): void {
		this.peek?.close();
		this.peek = null;
		this.peekSame = null;
	}

	/**
	 * 把「点变更行弹面板」的回调挂到 view 上（供 tapPeekHandler 调用）。
	 * 只有开关打开时才挂 —— 关闭时编辑器上不存在这个回调，点击完全走原路径。
	 */
	attachPeekHandler(view: EditorView, file: TFile): void {
		if (!this.peekEnabled()) {
			delete (view as any).__vcDiffTapPeek;
			return;
		}
		(view as any).__vcDiffTapPeek = (line: HTMLElement, dup: boolean) => {
			void this.showPeek(view, file, line, dup);
		};
	}

	/** 由 1-based 行号取对应的 `.cm-line`（供点击与浮条按钮共用）。 */
	private lineElAt(view: EditorView, n: number): HTMLElement | null {
		const doc = view.state.doc;
		if (n < 1 || n > doc.lines) return null;
		try {
			const at = view.domAtPos(doc.line(n).from);
			const node = at?.node as Node | null;
			const el =
				node?.nodeType === 1
					? (node as HTMLElement)
					: ((node?.parentElement as HTMLElement | null) ?? null);
			return (el?.closest(".cm-line") as HTMLElement | null) ?? null;
		} catch {
			return null;
		}
	}

	/**
	 * 公开入口：从变更导航浮条的「查看变更内容」按钮打开同一张只读卡片。
	 * 刻意绕过 `editorDiffTapPeek` 开关 —— 用户主动点按钮就是明确意图。
	 */
	async openPeekAt(view: EditorView, file: TFile | null, lineNo: number, dup?: boolean): Promise<void> {
		if (!file) return;
		const lineEl = this.lineElAt(view, lineNo);
		if (!lineEl) return;
		const isDup = dup ?? lineEl.classList.contains("vc-ediff-dup");
		await this.showPeek(view, file, lineEl, isDup);
	}

	/** 弹出「这段改了什么」。只读：不写文件、不改文档。 */
	private async showPeek(
		view: EditorView,
		file: TFile,
		lineEl: HTMLElement,
		dup: boolean,
	): Promise<void> {
		// 点同一处 = 收起（再点一次关闭，比只能靠 ✕ 顺手）
		if (this.peek?.opened && this.peekSame === lineEl) {
			this.peek.close();
			this.peekSame = null;
			return;
		}
		const doc = view.state.doc;
		const pos = view.posAtDOM(lineEl, 0);
		if (pos == null) return;
		const lineNo = doc.lineAt(pos).number;
		// 向外扩到连续的同类标记行（一次逻辑编辑可能跨多行）
		const cls = dup
			? "vc-ediff-dup"
			: lineEl.classList.contains("vc-ediff-mod")
				? "vc-ediff-mod"
				: "vc-ediff-add";
		let start = lineNo;
		let end = lineNo;
		while (start > 1 && this.lineElAt(view, start - 1)?.classList.contains(cls)) start--;
		while (end < doc.lines && this.lineElAt(view, end + 1)?.classList.contains(cls)) end++;

		const nowLines: string[] = [];
		for (let n = start; n <= end; n++) nowLines.push(doc.line(n).text);

		let baseline = "";
		let before = "";
		try {
			const b = await getStableBaseline(this.plugin, file.path);
			if (b) {
				baseline = baselineLabel(b);
				before = findBefore(b.content, nowLines, start);
			}
		} catch (e) {
		  /* 拿不到基线就只显示当前内容，不影响其它功能 */
		  swallow('ui/editor-diff:silent', e)
		}

		const parent = view.dom.parentElement ?? document.body;
		this.peek = this.peek ?? new ChangePeekPanel();
		this.peekSame = lineEl;
		this.peek.open(parent, {
			kind: dup
				? "移动 / 复制（与基线重复）"
				: cls === "vc-ediff-mod"
					? "修改（行内小改动）"
					: "新增 / 修改",
			baseline,
			now: nowLines.join("\n"),
			before,
			startLine: start,
			endLine: end,
		});
	}

	/** 调度对某个文件的重算（去抖）。 */
	schedule(path: string, view: EditorView): void {
		if (!this.isEnabled() || !this.plugin.changeSource) return;
		const ext = path.split(".").pop()?.toLowerCase();
		if (ext && !this.plugin.settings.trackExtensions.includes(ext)) return;
		const prev = this.debounce.get(path);
		if (prev) clearTimeout(prev);
		this.debounce.set(
			path,
			setTimeout(() => {
				this.debounce.delete(path);
				void this.recompute(path, view);
			}, DEBOUNCE_MS),
		);
	}

	/** 切换文件 / 活动视图变化时，立即刷新当前活动编辑器。 */
	scheduleActive(): void {
		const view = this.activeView();
		const file = this.activeFile();
		if (!view || !file) return;
		// 挂上「点变更行看这段改了什么」的回调（开关关闭时内部会摘掉它）
		this.attachPeekHandler(view, file);
		// 轻量档：容器级切换（改设置后下次活动视图刷新时生效）
		this.applySlimStyle(view);
		// 真正切换了文件 → 丢弃冻结基线，重新以最新稳定版本为基线
		// （与 change-ruler 共用同一份缓存，故此处失效对两者同时生效）
		if (file.path !== this.lastActivePath) {
			invalidateBaseline(file.path);
			this.lastActivePath = file.path;
		}
		void this.recompute(file.path, view);
	}

	/** 关闭开关时清空所有已打开编辑器里的装饰。 */
	clearAll(): void {
		for (const leaf of this.plugin.app.workspace.getLeavesOfType("markdown")) {
			const md = leaf.view as MarkdownView;
			const view = (md.editor as unknown as { cm?: EditorView } | undefined)?.cm;
			view?.dispatch({ effects: setEditorDiff.of(Decoration.none) });
		}
	}

	private activeFile(): TFile | null {
		return this.plugin.app.workspace.getActiveViewOfType(MarkdownView)?.file ?? null;
	}

	private activeView(): EditorView | null {
		const md = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
		// editor 可能尚未初始化（视图正在创建中），此时 cm 不可访问，需安全取值
		const view = (md?.editor as unknown as { cm?: EditorView } | undefined)?.cm;
		return view ?? null;
	}

	private async recompute(path: string, view: EditorView): Promise<void> {
		if (!this.plugin.changeSource) return;
		// 与右侧「变更总览条」共用同一份冻结稳定基线
		const baseline = await getStableBaseline(this.plugin, path);
		const set = this.buildDecorations(view, baseline);
		view.dispatch({ effects: setEditorDiff.of(set) });
	}

	/**
	 * 由共享稳定基线算出**行装饰**。刻意复用 computeAddedRanges（与总览条同一套算法），
	 * 保证「文档内背景高亮的行」与「条子上的绿段」完全一致。
	 */
	private buildDecorations(
		view: EditorView,
		baseline: StableBaseline | null,
	): DecorationSet {
		if (!baseline) return Decoration.none;
		const doc = view.state.doc;
		const current = doc.toString();
		if (current === baseline.content) return Decoration.none;
		// 大文件跳过（避免把整篇重新 diff 卡住编辑器）
		if (current.length > MAX_FILE_BYTES) {
			throttledNotice(
				"change-file-too-large",
				"变更高亮：文档超过 300KB，内联背景与右侧总览条均已暂停",
			);
			return Decoration.none;
		}

		const ranges = computeAddedRanges(baseline.content, current, doc.lines);
		if (ranges.length === 0) return Decoration.none;
		// 规模护栏：逐行装饰 + title 的成本随行数线性增长，超阈值直接不标（总览条仍可见分布）
		const marked = ranges.reduce((a, r) => a + (r.end - r.start + 1), 0);
		if (marked > MAX_MARKED_LINES) {
			throttledNotice(
				"change-inline-too-many",
				`变更高亮：本次新增超过 ${MAX_MARKED_LINES} 行，内联背景已暂停（右侧总览条仍可用）`,
			);
			return Decoration.none;
		}
		// 图例写进 title：悬停高亮行即可看到「基线 日期 · 版本号」；
		// 同篇搬 / 复制来的重复内容用 vc-ediff-dup（琥珀黄）区分于真·新增的 vc-ediff-add（绿）。
		const builder = new RangeSetBuilder<Decoration>();
		for (const r of ranges) {
			// 三色口径：绿=真新增 / 黄=行内小改动（也含搬复制）/ 红=删除计数（浮条 −N）
			const cls = r.dup ? "vc-ediff-dup" : r.mod ? "vc-ediff-mod" : "vc-ediff-add";
			const tip = r.dup
				? `${baselineLabel(baseline)}：本次移动 / 复制（与基线重复）`
				: r.mod
					? `${baselineLabel(baseline)}：这行改了几个字（黄色=修改，不是整行新增）`
					: `${baselineLabel(baseline)}：本次新增 / 修改`;
			const deco = Decoration.line({ attributes: { class: cls, title: tip } });
			// computeAddedRanges 为 0-based 含端点；doc.line 为 1-based
			for (let ln = r.start; ln <= r.end; ln++) {
				const from = doc.line(ln + 1).from;
				builder.add(from, from, deco);
			}
		}
		return builder.finish();
	}

}
