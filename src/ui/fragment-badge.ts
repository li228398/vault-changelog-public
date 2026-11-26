// 文档内「跨文档重复」标记：自动扫描发现的同一段（≥2 个文件）。
// ------------------------------------------------------------------
// 两件东西一起画（2026-10-14 补齐，用户反馈「跨文档只剩角标，只能跳转」）：
//   ① **区间装饰**（灰蓝虚线 + 淡底）——之前只有 ②，用户看不到"具体哪一段重复"；
//   ② 片段尾部 `×N` 角标 —— 保留，作为"这一段有 N 处"的一眼可见入口。
//
// 为什么必须是**装饰**而不是正文文字：
//   · 往正文塞真文字会污染笔记内容，也会污染本插件自己的变更记录（它是变更追踪器）；
//   · 装饰不进 `editor.getValue()`，不影响判重 / 去重 / git 可比性。
// 点按触发（移动端没有 hover），与 `doc-dup-pop` 同一套面板交互：
//   点区间 或 点角标 → 面板列出各处（可跳转）+ 复制 / 引用化 / 删除这一处。
import { Decoration, DecorationSet, EditorView, WidgetType } from "@codemirror/view";
// ⚠️ `Range` 必须从 @codemirror/state 显式导入：全局 DOM 的 Range 不带类型参数，
// 直接用会报 "Type 'Range' is not generic"。
import { StateEffect, StateField, type Extension, type Range } from "@codemirror/state";
import { MarkdownView, Notice, type Editor, type EditorPosition } from "obsidian";
import type VaultChangelog from "../main";
import type { FragGroup, FragLoc } from "../core/fragment-index";
import { showDupPop, type DupPopItem } from "./doc-dup-pop";
import { swallow } from '../core/swallow'

/** 下发新的角标集合到编辑器。 */
export const setFragBadge = StateEffect.define<DecorationSet>();

export const fragBadgeField = StateField.define<DecorationSet>({
	create: () => Decoration.none,
	update(value, tr) {
		value = value.map(tr.changes);
		for (const e of tr.effects) {
			if (e.is(setFragBadge)) value = e.value;
		}
		return value;
	},
	provide: (f) => EditorView.decorations.from(f),
});

/** 角标里摘录最多显示多少字。 */
const PREVIEW = 40;

function shortName(path: string): string {
	return path.split("/").pop() ?? path;
}

/** 跳到某篇的某一行（编辑模式走编辑器、阅读模式走 ephemeralState，与侧栏同口径）。 */
async function jumpTo(plugin: VaultChangelog, path: string, line: number): Promise<void> {
	try {
		await plugin.app.workspace.openLinkText(path, "/", false);
		const md = plugin.app.workspace.getActiveViewOfType(MarkdownView);
		if (!md) return;
		if (md.getMode() === "preview") {
			md.leaf.setEphemeralState({ line: line - 1, ch: 0, scroll: true });
			return;
		}
		const pos = { line: line - 1, ch: 0 };
		md.editor.setCursor(pos);
		md.editor.scrollIntoView({ from: pos, to: pos }, true);
	} catch (e) {
	  /* 定位失败不影响其它功能 */
	  swallow('ui/fragment-badge:silent', e)
	}
}

/** 当前能否安全改动正文（编辑模式 + 拿得到编辑器）。 */
function activeEditor(plugin: VaultChangelog): Editor | null {
	try {
		const md = plugin.app.workspace.getActiveViewOfType(MarkdownView);
		if (!md || md.getMode() === "preview") return null;
		return md.editor ?? null;
	} catch {
		return null;
	}
}

/**
 * 删除后闪一下黄底（1.6s），让人看清"删的是哪儿"。
 * 与侧栏「重复片段」的 locateAfterEdit 同口径：删除后光标落点 + 滚动 + 高亮。
 * （export：手动基准那边的删除也用同一套定位，别写两份。）
 */
export function flashAt(editor: Editor, offset: number): void {
	try {
		const len = editor.getValue().length;
		const at = Math.max(0, Math.min(offset, len));
		const pos = editor.offsetToPos(at);
		editor.setCursor(pos);
		editor.scrollIntoView({ from: pos, to: pos }, true);
		const end = Math.min(len, at + 24);
		if (end <= at) return;
		// Obsidian 公共类型没有暴露 Editor.markText（运行时有 CM6 包装层）——拿不到就只定位
		const withMark = editor as unknown as {
			markText?: (
				from: EditorPosition,
				to: EditorPosition,
				opts: { className: string },
			) => { clear(): void };
		};
		const mark = withMark.markText?.(pos, editor.offsetToPos(end), { className: "vc-dpr-flash" });
		if (mark) window.setTimeout(() => mark.clear(), 1600);
	} catch (e) {
	  /* 定位失败不影响删除本身 */
	  swallow('ui/fragment-badge:silent', e)
	}
}

/**
 * 删除**当前文件里的这一处**（同组在别的文件里的出现保留）。
 * 只删一处、可 Ctrl/Cmd+Z 撤销，与本文档内重复的「删除这一处」同一语义。
 */
export function deleteFragLocHere(plugin: VaultChangelog, loc: FragLoc): void {
	const editor = activeEditor(plugin);
	if (!editor) {
		new Notice("删除需要在「编辑模式」下操作（阅读模式没有可写的编辑器）");
		return;
	}
	const len = editor.getValue().length;
	const from = Math.max(0, Math.min(loc.from, len));
	const to = Math.max(from, Math.min(loc.to, len));
	if (to <= from) {
		new Notice("这一处的区间已失效（正文改动过），请重新扫描后再试");
		return;
	}
	editor.replaceRange("", editor.offsetToPos(from), editor.offsetToPos(to));
	flashAt(editor, from);
	new Notice(`已删除第 ${loc.line} 行这一处重复，可用 Ctrl / Cmd + Z 撤销`);
	// 索引增量重算这「一篇」即可（全库不需要重扫）；重算完重画角标/区间，
	// 否则被删那一处的装饰还挂在原位（看着像"删了但高亮还在"）。
	void plugin.fragIndex?.refreshPath(loc.path).then(() => notifyFragBadge(plugin));
}

/**
 * 打开「跨文档重复」动作面板（点区间或点角标都走这里）。
 * 面板内容：各处位置（点跳转）/ 复制这段 / 引用化 / 删除这一处。
 */
export function openFragPop(
	plugin: VaultChangelog,
	group: FragGroup,
	here: FragLoc,
	x: number,
	y: number,
): void {
	// 索引里**不存正文**（体积纪律），面板只给「文件名 · 行」，原文按需取
	const items: DupPopItem[] = group.locs.map((l) => ({
		line: l.line,
		raw: shortName(l.path),
		current: l.path === here.path && l.from === here.from,
		onPick: () => void jumpTo(plugin, l.path, l.line),
	}));
	showDupPop({
		x,
		y,
		title: `跨文档重复 · 共 ${group.locs.length} 处 / ${group.files} 个文件`,
		items,
		onCopy: () => {
			void plugin.fragIndex
				?.previewFor(group)
				.then((t) => navigator.clipboard?.writeText(t || group.hash))
				.then(
					() => new Notice("已复制这段重复内容"),
					() => new Notice("复制失败"),
				);
		},
		onDelete: () => deleteFragLocHere(plugin, here),
		canDelete: !!activeEditor(plugin),
		// 引用化：**以点中的这一处为基准**（用户 2026-10-14 拍板：基准由你点选，不要自动挑）。
		// 形态是不带 `!` 的 `[[文件#^锚点]]`，与「更好的嵌入 @」补全插入同款（行内显示，不撑成块级）。
		onLink: () => {
			const baselineIndex = Math.max(
				0,
				group.locs.findIndex((l) => l.path === here.path && l.from === here.from),
			);
			void plugin.fragIndex?.applyFragmentLink(group, baselineIndex).then(() => {
				// 引用化改了多个文件 → 通知所有编辑器重画角标
				notifyFragBadge(plugin);
			});
		},
		linkLabel: "以这一处为基准",
		linkTitle:
			"以你点中的这一处为基准，其余各处换成对它的引用（行内显示，不撑成块级）。会改动多个文件，需确认一次",
	});
}

class BadgeWidget extends WidgetType {
	constructor(
		private readonly group: FragGroup,
		private readonly here: FragLoc,
		private readonly plugin: VaultChangelog,
	) {
		super();
	}

	eq(other: BadgeWidget): boolean {
		return other.group.hash === this.group.hash && other.here.from === this.here.from;
	}

	toDOM(): HTMLElement {
		const el = document.createElement("span");
		el.className = "vc-frag-badge";
		el.textContent = `×${this.group.locs.length}`;
		el.setAttribute(
			"title",
			`这段在 ${this.group.files} 个文件里共出现 ${this.group.locs.length} 处 —— 点击查看都在哪`,
		);
		el.setAttribute("role", "button");
		el.setAttribute("tabindex", "0");

		const open = (ev: MouseEvent): void => {
			openFragPop(this.plugin, this.group, this.here, ev.clientX, ev.clientY);
		};

		el.addEventListener("mousedown", (ev) => {
			ev.preventDefault();
			ev.stopPropagation();
			open(ev);
		});
		el.addEventListener("keydown", (ev: KeyboardEvent) => {
			if (ev.key !== "Enter" && ev.key !== " ") return;
			ev.preventDefault();
			ev.stopPropagation();
			open(ev as unknown as MouseEvent);
		});
		return el;
	}

	ignoreEvent(): boolean {
		return false;
	}
}

/**
 * 为当前文件构造装饰：**区间虚线**（哪一段重复）+ 尾部 `×N` 角标（共几处）。
 *
 * @param view 需要它夹紧区间：索引里的 from/to 是「上次扫描时」的偏移，
 *   之后编辑会让它越界 —— 直接 set 会抛错，一律按当前 doc 长度夹住（同 cross-doc.buildFor）。
 */
function buildBadges(plugin: VaultChangelog, path: string | null, view: EditorView): DecorationSet {
	if (!path) return Decoration.none;
	const idx = plugin.fragIndex;
	if (!idx || !idx.isBuilt) return Decoration.none;
	const hits = idx.locsIn(path);
	if (!hits.length) return Decoration.none;
	const docLen = view.state.doc.length;
	const items: Array<{ from: number; range: Range<Decoration> }> = [];
	for (const h of hits) {
		const from = Math.max(0, Math.min(h.loc.from, docLen));
		const to = Math.max(from, Math.min(h.loc.to, docLen));
		if (to > from) {
			// ① 区间：灰蓝虚线 + 淡底（与手动基准命中同一虚线族，底色略强以示"自动发现"）
			items.push({
				from,
				range: Decoration.mark({ class: "vc-xdup vc-frag-dup" }).range(from, to),
			});
		}
		// ② 角标：挂在这一段的结尾
		items.push({
			from: to,
			range: Decoration.widget({
				widget: new BadgeWidget(h.group, h.loc, plugin),
				side: 1,
			}).range(to),
		});
	}
	if (!items.length) return Decoration.none;
	// RangeSet 要求区间按位置递增 —— mark 与 widget 混着加必须先排序（同 cross-doc.buildFor）
	items.sort((a, b) => a.from - b.from);
	return Decoration.set(
		items.map((i) => i.range),
		true,
	);
}

/** 请求所有编辑器重画角标（索引变化后调用）。 */
export function notifyFragBadge(plugin: VaultChangelog): void {
	const views: { editor?: { cm?: EditorView } }[] = [];
	plugin.app.workspace.iterateAllLeaves((leaf) => {
		views.push(leaf.view as { editor?: { cm?: EditorView } });
	});
	for (const v of views) {
		const cm = v.editor?.cm;
		if (!cm) continue;
		const md = plugin.app.workspace.getActiveViewOfType(MarkdownView);
		const path = md?.file?.path ?? null;
		cm.dispatch({ effects: setFragBadge.of(buildBadges(plugin, path, cm)) });
	}
}

/**
 * 点击**区间**也弹面板（不只角标）：
 * 用户 2026-10-14「跨文档标注只剩角标，只能跳转没法选中删除或引用化」。
 * 判定不依赖类名（类名会受主题 / CM 渲染细节影响），按坐标 → pos → 查索引区间。
 * 不 preventDefault：用户可以正常把光标放进去编辑。
 */
function fragClickExtension(plugin: VaultChangelog): Extension {
	return EditorView.domEventHandlers({
		mousedown(event, view) {
			const idx = plugin.fragIndex;
			if (!idx || !idx.isBuilt) return false;
			const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
			if (pos == null) return false;
			const file = plugin.app.workspace.getActiveFile();
			if (!file) return false;
			for (const h of idx.locsIn(file.path)) {
				if (pos < h.loc.from || pos > h.loc.to) continue;
				openFragPop(plugin, h.group, h.loc, event.clientX, event.clientY);
				return false;
			}
			return false;
		},
	});
}

/** 上次建角标时对应的文件路径（避免滚动 / 编辑时反复重建）。 */
const LAST_PATH = new WeakMap<VaultChangelog, string | null>();

/** 注册到 registerEditorExtension 的扩展工厂。 */
export function fragmentBadgeExtension(plugin: VaultChangelog): Extension[] {
	return [
		fragBadgeField,
		fragClickExtension(plugin),
		EditorView.updateListener.of((upd) => {
			// 只在「当前文件变了」时重建角标。
			// 正文里的编辑不用重建 —— StateField 的 `value.map(tr.changes)` 会自动平移已有区间。
			const md = plugin.app.workspace.getActiveViewOfType(MarkdownView);
			const path = md?.file?.path ?? null;
			if (LAST_PATH.get(plugin) === path) return;
			LAST_PATH.set(plugin, path);
			upd.view.dispatch({ effects: setFragBadge.of(buildBadges(plugin, path, upd.view)) });
		}),
	];
}
