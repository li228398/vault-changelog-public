// 编辑器内「重复片段」高亮装饰：把当前文档内部重复出现的片段用区间底色标出来。
// ------------------------------------------------------------------
// 与「文档内联 diff」（ui/editor-diff）的关键区别，别混淆：
//   · editor-diff：**行**装饰，基准是「上一版基线」→ 琥珀 = 与旧版重复（同篇搬 / 复制）
//   · 本模块：**区间**（Decoration.mark）装饰，基准是**文档自身** → 紫 / 青 / 粉 = 文档内自相似
// 因此配色刻意避开琥珀，避免与「相对旧版重复」撞语义。
//
// 实现：CM6 StateField 存 DecorationSet，由插件在 editor-change / active-leaf-change 时
// 去抖重算，通过 StateEffect 下发。纯只读装饰，绝不改动正文。
import { Decoration, DecorationSet, EditorView } from "@codemirror/view";
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { MarkdownView, Notice, Platform, TFile, type Editor } from "obsidian";
import type VaultChangelog from "../main";
import {
	DOC_DUP_MAX_BYTES,
	expandWholeLine,
	findDocDuplicates,
	hashNormText,
	type DocDupResult,
	type DupGroup,
	type DupOccurrence,
} from "../core/doc-dup";
import { throttledNotice } from "../ui/notice-throttle";
import { occurrenceAt, showDupPop, type DupPopItem } from "./doc-dup-pop";
import { DocDupDedupeModal, type DocDupDedupePlan } from "./doc-dup-dedupe-modal";
import { swallow } from '../core/swallow'

/** 下发新的装饰集合到编辑器。 */
export const setDocDup = StateEffect.define<DecorationSet>();

export const docDupField = StateField.define<DecorationSet>({
	create: () => Decoration.none,
	update(value, tr) {
		value = value.map(tr.changes);
		for (const e of tr.effects) {
			if (e.is(setDocDup)) value = e.value;
		}
		return value;
	},
	provide: (f) => EditorView.decorations.from(f),
});

/**
 * 构建注册到 registerEditorExtension 的扩展数组（含文档内点击弹面板）。
 * 传入 plugin 而不是用「view → 管理器」登记表：点击处理器要随时能取到判重结果，
 * 依赖「先渲染过一次才知道用哪个管理器」的登记表是脆弱点（打开笔记未编辑时点击即失效）。
 */
export function docDupExtension(plugin: VaultChangelog): Extension[] {
	return [docDupField, dupClickExtension(plugin)];
}

/** 单文件重算去抖间隔（毫秒）：判重比逐行 diff 重，给宽一点。 */
const DEBOUNCE_MS = 400;
/** 高亮区间数上限：区间装饰 + title 的成本与区间数线性相关，超限只保留侧栏列表。 */
const MAX_MARKED_RANGES = 400;

/** 调色板：4 色循环，避开 vc-ediff-dup 的琥珀。 */
const PALETTE = 4;

/** 一条待画区间（纯数据）。 */
export interface DocDupMark {
	from: number;
	to: number;
	/** 完整 class（含同组调色板档位） */
	cls: string;
	/** 悬停提示（「与第 N 行重复」/「重复片段 2/3 · 另见 …」） */
	title: string;
}

/**
 * 同一行内「重叠 / 紧邻」装饰区间的合并上限（原文字符）。
 *
 * VC-25（2026-11-12 机器审查第 1 轮）：判重算法会把一段连续文字切成互相重叠的短组，
 * 装饰层原先只「丢弃交叠」，结果是长片段被截短、相邻碎片各画一种颜色 → 用户 p15「拆得稀碎」。
 * 真实库实测：截图原文 18 区间含 8 对重叠，合并后 6 条（-66.7%）；最密文档 136→112（-17.6%）。
 * 取 8 是「标点 / 短连接词」的长度量级，再大就会把两段独立重复误连成一片。
 */
export const DOC_DUP_MERGE_GAP = 8;

/**
 * 由判重结果算出「要画的区间」。
 * 独立成纯函数有三个原因：
 *   ① CM6 的 RangeSet 内部结构不适合断言，**区间本身**才是要保证的东西；
 *   ② 按 from 升序排好，mark 装饰不得交叠（同起点时长的在前，长片段优先保留）；
 *   ③ 把同一行内重叠 / 紧邻的短区间**吸收进前一条**，不再逐段丢弃或各画一色。
 *
 * 合并条件：与前一条间隔 ≤ `DOC_DUP_MERGE_GAP`，且间隔文本里没有换行。
 * **跨段落的两处独立重复绝不合并**（否则会把中间空行也涂上颜色，反而更糊）。
 * `content` 为空时退化为「只吸收重叠」，保证旧调用方（单测里不传正文）行为不变。
 */
export function planDocDupMarks(result: DocDupResult, content = ""): DocDupMark[] {
	const all: DocDupMark[] = [];
	result.groups.forEach((g, gi) => {
		const cls = `vc-dupfrag vc-dupfrag-${(gi % PALETTE) + 1}`;
		g.occurrences.forEach((o, oi) => {
			const others = g.occurrences
				.filter((_, k) => k !== oi)
				.map((x) => `第 ${x.line} 行`)
				.join("、");
			const title =
				g.occurrences.length > 2
					? `重复片段 ${oi + 1}/${g.occurrences.length} · 另见 ${others}`
					: `与${others}重复`;
			all.push({ from: o.from, to: o.to, cls, title });
		});
	});
	all.sort((a, b) => a.from - b.from || b.to - a.to);
	const picked: DocDupMark[] = [];
	const counts: number[] = [];
	for (const m of all) {
		const prev = picked[picked.length - 1];
		if (prev) {
			const gap = m.from - prev.to;
			const between = content && gap > 0 ? content.slice(prev.to, m.from) : "";
			const canMerge = content
				? gap <= DOC_DUP_MERGE_GAP && !between.includes("\n")
				: m.from <= prev.to;
			if (canMerge) {
				prev.to = Math.max(prev.to, m.to);
				counts[picked.length - 1] += 1;
				prev.title = `重复片段 · 含 ${counts[picked.length - 1]} 段`;
				continue;
			}
		}
		picked.push({ ...m });
		counts.push(1);
	}
	return picked;
}

/**
 * 重复片段装饰管理器。
 * 同时缓存「当前文档判重结果」，供侧栏视图优先复用（避免两边各算一遍）。
 */
/** 手动忽略名单上限：防止名单无限膨胀（超出丢最早的一条）。 */
const MAX_IGNORED = 200;

export class DocDupManager {
	private debounce = new Map<string, ReturnType<typeof setTimeout>>();
	private cache = new Map<string, DocDupResult>();
	/** 状态栏计数元素（桌面端；移动端无状态栏 → 恒为 null）。 */
	private statusEl: HTMLElement | null = null;

	constructor(private plugin: VaultChangelog) {}

	private isEnabled(): boolean {
		return this.plugin.settings.docDupHighlight;
	}

	private minLength(): number {
		const v = this.plugin.settings.docDupMinLength;
		return Number.isFinite(v) && v > 0 ? Math.floor(v) : 20;
	}

	/** 双链是否不参与判重（默认 true；设置里可关）。 */
	private ignoreLinks(): boolean {
		return this.plugin.settings.docDupIgnoreLinks !== false;
	}

	/** 标题行是否不参与判重（默认 true，用户 2026-10-16「忽略大纲」避让超级大纲）。 */
	private ignoreHeadings(): boolean {
		return this.plugin.settings.docDupIgnoreHeadings !== false;
	}

	/** 读缓存（可能为空）。 */
	get(path: string): DocDupResult | null {
		return this.cache.get(path) ?? null;
	}

	/** 立即用给定正文计算并缓存（不受设置开关限制：侧栏视图与状态栏始终可用）。 */
	compute(path: string, content: string, ignoreLinks = true): DocDupResult {
		// 标题行口径直接从设置读（不随 ignoreLinks 走参数，避免每个调用点都要多传一个参数）
		const result = this.filterIgnored(
			findDocDuplicates(content, {
				minLength: this.minLength(),
				ignoreLinks,
				ignoreHeadings: this.ignoreHeadings(),
			}),
		);
		this.cache.set(path, result);
		this.updateStatusBar(path, result);
		return result;
	}

	/**
	 * 应用「手动忽略」名单：按**归一化文本指纹**整组过滤。
	 * 必须在 compute 这一层做（而不是视图层）——视图列表与编辑器高亮都取这一份结果，
	 * 一起过滤才能保证「列表里没有的，正文里也不会被上色」，且两边的调色板档位一致。
	 */
	private filterIgnored(result: DocDupResult): DocDupResult {
		const skip = new Set((this.plugin.settings.docDupIgnored ?? []).map((x) => x.hash));
		if (!skip.size || !result.groups.length) return result;
		const groups = result.groups.filter((g) => !skip.has(hashNormText(g.normText)));
		return groups.length === result.groups.length ? result : { ...result, groups };
	}

	/**
	 * 手动忽略一组重复片段。
	 * 按**内容**记住而不是位置：位置会随编辑漂移（片段前后加几个字就失效），
	 * 而归一化指纹「只要还是那句话就一直有效」，且与判重口径同源。
	 */
	async ignoreGroup(group: DupGroup): Promise<void> {
		const s = this.plugin.settings;
		const list = s.docDupIgnored ?? (s.docDupIgnored = []);
		const hash = hashNormText(group.normText);
		if (!list.some((x) => x.hash === hash)) {
			list.push({ hash, preview: group.rawText.slice(0, 40) });
			if (list.length > MAX_IGNORED) list.splice(0, list.length - MAX_IGNORED);
			await this.plugin.saveSettings();
		}
		this.scheduleActive();
	}

	/**
	 * 挂状态栏计数（桌面端；移动端没有状态栏 → 直接跳过）。
	 * 只在**有重复时**显示，避免长期占一格（紧凑优先）；点击跳「本文重复」视图。
	 */
	attachStatusBar(onOpen: () => void): void {
		if (Platform.isMobile) return;
		const el = this.plugin.addStatusBarItem();
		el.addClass("vc-dpr-status", "is-off");
		el.setText("重复");
		el.addEventListener("click", onOpen);
		this.statusEl = el;
	}

	private updateStatusBar(path: string, result: DocDupResult): void {
		const el = this.statusEl;
		if (!el) return;
		// 只反映「当前打开的这一篇」：别的文件被顺带判重（视图/预热）不该污染状态栏
		if (this.activeFile()?.path !== path) return;
		if (result.reason === "too-large") {
			el.setText("重复 —");
			el.toggleClass("is-off", false);
			el.setAttribute("title", "文档超过 300KB，未做判重");
			return;
		}
		const n = result.groups.length;
		el.setText(`重复 ${n} 组`);
		el.toggleClass("is-off", n === 0);
		el.setAttribute("title", n ? `本文有 ${n} 组重复片段，点击查看` : "本文未发现重复片段，点击查看");
	}

	/**
	 * 调度对某个文件的重算（去抖）。
	 * ⚠️ **不再受高亮开关门控**：状态栏的「重复 N 组」与是否上色无关，关掉上色也要能报数；
	 * 只有真正画装饰那一步看开关（见 apply）。
	 */
	schedule(path: string, view: EditorView): void {
		const ext = path.split(".").pop()?.toLowerCase();
		if (ext && !this.plugin.settings.trackExtensions.includes(ext)) return;
		const prev = this.debounce.get(path);
		if (prev) clearTimeout(prev);
		this.debounce.set(
			path,
			setTimeout(() => {
				this.debounce.delete(path);
				this.apply(path, view);
			}, DEBOUNCE_MS),
		);
	}

	/** 切换文件 / 活动视图变化时立即刷新当前活动编辑器（同样与开关无关）。 */
	scheduleActive(): void {
		const view = this.activeView();
		const file = this.activeFile();
		if (!view || !file) return;
		this.apply(file.path, view);
	}

	/** 关闭开关时清空所有已打开编辑器里的装饰。 */
	clearAll(): void {
		for (const leaf of this.plugin.app.workspace.getLeavesOfType("markdown")) {
			const md = leaf.view as MarkdownView;
			const view = (md.editor as unknown as { cm?: EditorView } | undefined)?.cm;
			view?.dispatch({ effects: setDocDup.of(Decoration.none) });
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

	/** 计算（始终）+ 下发装饰（仅在开关打开时）。 */
	private apply(path: string, view: EditorView): void {
		const current = view.state.doc.toString();
		if (current.length > DOC_DUP_MAX_BYTES && this.isEnabled()) {
			throttledNotice(
				"doc-dup-too-large",
				"重复片段高亮：文档超过 300KB，已暂停（侧栏「本文重复」仍可用）",
			);
		}
		const result = this.compute(path, current, this.ignoreLinks());
		view.dispatch({
			effects: setDocDup.of(this.isEnabled() ? this.buildDecorations(result, current) : Decoration.none),
		});
	}

	/** 由判重结果构造**区间**装饰。 */
	private buildDecorations(result: DocDupResult, content = ""): DecorationSet {
		if (!result.groups.length) return Decoration.none;
		const total = result.groups.reduce((a, g) => a + g.occurrences.length, 0);
		if (total > MAX_MARKED_RANGES) {
			throttledNotice(
				"doc-dup-too-many",
				`重复片段高亮：本文有 ${total} 处重复，内联高亮已暂停（侧栏「本文重复」仍可查看）`,
			);
			return Decoration.none;
		}
		const marks = planDocDupMarks(result, content);
		return Decoration.set(
			marks.map((m) =>
				Decoration.mark({ class: m.cls, attributes: { title: m.title } }).range(m.from, m.to),
			),
			true,
		);
	}

	/**
	 * 删除某一处重复内容（面板「删除这一处」）：与侧栏**同一套通道** ——
	 * `DocDupDedupeModal` 确认 + `editor.replaceRange`（可 Ctrl / Cmd + Z 撤销），
	 * 不新造一条不可撤销的删除通道。
	 * 阅读模式没有编辑器 → 明确提示，不静默失败。
	 */
	deleteOccurrenceAt(o: DupOccurrence): void {
		const md = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
		const editor = md && md.getMode() !== "preview" ? md.editor : null;
		if (!editor) {
			new Notice("请在「编辑模式」下删除：阅读模式没有编辑器，无法安全改动正文");
			return;
		}
		const content = editor.getValue();
		// 这一处可能已被改动（自己编辑 / 同步 / 别的插件）→ 对不上就宁可不删
		if (content.slice(o.from, o.to) !== o.raw) {
			new Notice("这一处的正文已变化，请重新点一次");
			return;
		}
		const chars = o.to - o.from;
		const plan: DocDupDedupePlan = {
			keep: [],
			removes: [{ label: `L${o.line}`, chars }],
			chars,
			mixedRaw: false,
		};
		new DocDupDedupeModal(this.plugin.app, plan, () =>
			this.applyDeleteOccurrence(editor, o, content),
		).open();
	}

	/** 确认后真正执行；确认期间正文被改则取消（同「去重」口径）。 */
	private applyDeleteOccurrence(editor: Editor, o: DupOccurrence, expected: string): void {
		if (editor.getValue() !== expected) {
			new Notice("正文在确认期间被改动，已取消删除，请重试");
			return;
		}
		editor.replaceRange(
			"",
			editor.offsetToPos(o.from),
			editor.offsetToPos(
				expandWholeLine(o, editor.getValue(), o.line >= editor.lineCount()),
			),
		);
		new Notice(`已删除第 ${o.line} 行这一处重复内容，可用 Ctrl / Cmd + Z 撤销`);
	}

	/** 跳到某处出现（编辑模式走编辑器、阅读模式走 ephemeralState，与侧栏 jumpTo 同口径）。 */
	async jumpToOccurrence(o: DupOccurrence): Promise<void> {
		const file = this.plugin.app.workspace.getActiveFile();
		if (!file) return;
		try {
			await this.plugin.app.workspace.openLinkText(file.path, "/", false);
			const md = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
			if (!md) return;
			if (md.getMode() === "preview") {
				md.leaf.setEphemeralState({ line: o.line - 1, ch: 0, scroll: true });
				return;
			}
			const pos = { line: o.line - 1, ch: 0 };
			md.editor.setCursor(pos);
			md.editor.scrollIntoView({ from: pos, to: pos }, true);
		} catch (e) {
		  /* 定位失败不阻断其它动作 */
		  swallow('ui/doc-dup-decor:silent', e)
		}
	}
}

/**
 * 文档内**点击**重复片段高亮 → 弹动作面板（2026-10-06）。
 * 原先只有一枚原生 `title`（只有行号、不可点、要等约 1 秒、移动端基本不出现）。
 * 这里用**点按**触发（移动端没有 hover），且**不拦截默认行为** ——
 * 重复片段是 `Decoration.mark` 而非行内 HTML，不涉及"源码外露"，所以不抢光标。
 *
 * 管理器直接取 `plugin.docDup`（而不是「view → 管理器」WeakMap）：后者要先渲染过一次才登记，
 * 打开笔记但未编辑就点击会取不到 → 面板不弹（2026-10-08 用户实测）。
 */
function dupClickExtension(plugin: VaultChangelog) {
	return EditorView.domEventHandlers({
		mousedown(event, view) {
			const mgr = plugin.docDup;
			if (!mgr) return false;
			// 按坐标判定命中的重复区间，**不依赖 `.vc-dupfrag` 类名**（类名由主题/CM 渲染细节影响，
			// 曾导致"点在高亮上但取不到元素"→ 不弹面板）。点在任何非重复处 → 返回 false，正常放光标。
			const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
			if (pos == null) return false;
			const file = plugin.app.workspace.getActiveFile();
			if (!file) return false;
			// 结果可能还没算过（刚打开笔记）→ 当场补算，保证一定取得到
			let res = mgr.get(file.path);
			if (!res) res = mgr.compute(file.path, view.state.doc.toString(), this.ignoreLinks());
			const hit = occurrenceAt(res, pos, pos);
			if (!hit) return false;
			const { group, occ } = hit;
			const idx = group.occurrences.indexOf(occ);
			const items: DupPopItem[] = group.occurrences.map((o) => ({
				line: o.line,
				raw: o.raw,
				current: o === occ,
				onPick: () => void mgr.jumpToOccurrence(o),
			}));
			const md = plugin.app.workspace.getActiveViewOfType(MarkdownView);
			showDupPop({
				x: event.clientX,
				y: event.clientY,
				title: `重复片段 ${idx + 1}/${group.occurrences.length} · 共 ${group.occurrences.length} 处`,
				items,
				onCopy: () => {
					void navigator.clipboard?.writeText(group.rawText).then(
						() => new Notice("已复制重复片段"),
						() => new Notice("复制失败"),
					);
				},
				onDelete: () => mgr.deleteOccurrenceAt(occ),
				canDelete: !!md && md.getMode() !== "preview",
			});
			return false;
		},
	});
}
