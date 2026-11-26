// 五个块动作的**命令层**（报告 B5）+ 把 B3 手柄 / B4 动作条 / B2 选中集接起来。
// ------------------------------------------------------------------
// 复用纪律（报告 §10#11）：下划线走 `core/underline.toggleUnderlineText`，
// 跨文档基线走 `ui/cross-doc.markFromSelection`（**同一实现**，不写第二套），
// 剪贴板走 `ui/underline-menu.copyTextToClipboard`（移动端双路径已在那儿），
// 删除后的定位走 `ui/fragment-badge.flashAt`（手动基准的删除也用它）。
//
// 所有"改正文"的算式都在 `core/block-action-plan.ts`（纯函数、可单测）；
// 本文件只负责：取编辑器 → 算 → 一次 dispatch → 给反馈。
//
// 改正文一律走 **CM6 单次事务**：这样 Ctrl+Z 一步撤销，
// 且多个 change 以"改动前的原文"坐标为基准（升序、互不重叠，见 planBatchDeletion 注释）。

import { Notice, type Editor } from "obsidian";
import type { EditorView } from "@codemirror/view";
import {
	blockLinkText,
	blockTextOf,
	headingLinkText,
	planAnchor,
	planBatchDeletion,
	planBlockEdit,
	planDeletion,
} from "../core/block-action-plan";
import { blockStartOf, buildBlockIndex, type BlockIndex, type BlockKind } from "../core/block-ops";
import { BlockSelection, DEFAULT_SELECT_LIMIT } from "../core/block-selection";
import { HIGHLIGHT_ADD_COMMAND_ID, highlightWrapBlockedReason } from "../core/highlight-wrap";
import { HIGHLIGHT_PLUGIN_ID, OUTLINE_PLUGIN_ID } from "../core/plugin-links";
import { toggleUnderlineText } from "../core/underline";
import type VaultChangelog from "../main";
import {
	anchorLineField,
	selectedLinesField,
	setAnchorLine,
	setHandleLine,
	setSelectedLines,
} from "./block-handle";
import { openBlockEditModal } from "./block-edit-modal";
import { moveCurrentSection } from "./move-section-modal";
import {
	closeBlockMenu,
	isBlockMenuOpen,
	showBlockMenu,
	updateBlockMenu,
	type BlockMenuAction,
} from "./block-menu";
import { getCrossDoc } from "./cross-doc";
import { flashAt } from "./fragment-badge";
import { copyTextToClipboard } from "./underline-menu";
import { swallow } from '../core/swallow'

/** 一次动作的目标块（0-based 行号，末行含）。 */
export interface BlockTarget {
	start: number;
	end: number;
	kind: BlockKind;
}

/** 块形态的中文名（动作条标题用）。 */
export function kindLabel(kind: BlockKind): string {
	switch (kind) {
		case "heading":
			return "标题";
		case "list":
			return "列表项";
		case "quote":
			return "引用";
		case "callout":
			return "Callout";
		case "code":
			return "代码块";
		case "table":
			return "表格";
		default:
			return "段落";
	}
}

/** 跨文档基准的长度门槛（与 `makeBaselineText` 的 12–500 一致）。 */
const BASELINE_MIN = 12;
const BASELINE_MAX = 500;

/** Obsidian 原生的「重命名此标题…」命令（2026-11-01 起，标题块用它代替「编辑块内容」）。 */
const RENAME_HEADING_COMMAND_ID = "editor:rename-heading";

/** 取 CM6 视图（Obsidian 的 Editor 在运行时带 `cm`；本仓库 block-ref-inline 也这么取）。 */
function cmOf(editor: Editor): EditorView | null {
	return ((editor as unknown as { cm?: EditorView }).cm ?? null) as EditorView | null;
}

/** 每个插件实例一份选中集（桌面 shift+点 与 移动端多选模式共用）。 */
const SEL_CACHE = new WeakMap<VaultChangelog, BlockSelection>();
export function getBlockSelection(plugin: VaultChangelog): BlockSelection {
	const want = Math.max(
		1,
		plugin.settings.blockOpsSelectLimit ?? DEFAULT_SELECT_LIMIT,
	);
	let s = SEL_CACHE.get(plugin);
	// 设置里改了上限就换一份新的（旧选中集带着旧上限，继续用会让上限"看起来没生效"）
	if (!s || s.limit !== want) {
		s = new BlockSelection(want);
		SEL_CACHE.set(plugin, s);
	}
	return s;
}

// ───────────────────── 五个动作 ─────────────────────

/** ① 复制块内容（不含行尾锚点）。 */
export async function copyBlockText(editor: Editor, t: BlockTarget): Promise<void> {
	const lines = editor.getValue().split("\n");
	const text = blockTextOf(lines, t.start, t.end);
	if (!text.trim()) {
		new Notice("这一块没有可复制的内容");
		return;
	}
	const ok = await copyTextToClipboard(text);
	new Notice(ok ? "已复制块内容" : "复制失败，请手动选中复制");
}

/**
 * ② 复制块链接：**已有锚点就复用**，没有才补一个再写回。
 * 补锚点会改正文（那篇笔记会进变动日志），所以能复用就一定不改。
 */
export async function copyBlockLink(
	plugin: VaultChangelog,
	editor: Editor,
	t: BlockTarget,
): Promise<void> {
	const cm = cmOf(editor);
	const lines = editor.getValue().split("\n");
	// 标题块走 `[[笔记#标题]]`：标题天然是锚点，不必（也不该）往正文里补 ^块id（2026-11-01）
	if (t.kind === "heading") {
		const title = headingTextOfLine(lines[t.start] ?? "");
		const path = plugin.app.workspace.getActiveFile()?.path ?? "";
		if (!title || !path) {
			new Notice("复制标题链接失败：找不到标题文本或当前文件");
			return;
		}
		const ok = await copyTextToClipboard(headingLinkText(path, title));
		if (!ok) {
			new Notice("复制失败，请手动选中复制");
			return;
		}
		new Notice("已复制标题链接（标题本身就是锚点，不往正文里补块 id）");
		return;
	}
	const plan = planAnchor(lines, t.start, t.end);
	if (!plan) {
		new Notice("复制块链接失败：块范围无效");
		return;
	}
	if (!plan.reused) {
		if (!cm) {
			new Notice("当前编辑器不支持自动补锚点");
			return;
		}
		// 只改那一行（单次事务 → 一步撤销）
		const line = cm.state.doc.line(plan.lineNo + 1);
		cm.dispatch({ changes: { from: line.from, to: line.to, insert: plan.lineText } });
	}
	const path = plugin.app.workspace.getActiveFile()?.path ?? "";
	const ok = await copyTextToClipboard(blockLinkText(path, plan.id));
	if (!ok) {
		new Notice("复制失败，请手动选中复制");
		return;
	}
	new Notice(plan.reused ? "已复制块链接（复用已有锚点）" : "已复制块链接（已补一个锚点）");
}

/**
 * ③ 添加下划线：**有选区包选区、无选区包整块**（报告 §5.4 的关键语义）。
 * 包整块时用**原文**（含行尾锚点）—— 用剥离版会把刚补的锚点吃掉。
 */
export function toggleBlockUnderline(editor: Editor, t: BlockTarget): void {
	const sel = editor.getSelection();
	if (sel && sel.trim()) {
		editor.replaceSelection(toggleUnderlineText(sel)); // 沿用现有行为
		return;
	}
	const cm = cmOf(editor);
	if (!cm) return;
	const a = cm.state.doc.line(t.start + 1);
	const b = cm.state.doc.line(t.end + 1);
	const raw = cm.state.sliceDoc(a.from, b.to);
	cm.dispatch({ changes: { from: a.from, to: b.to, insert: toggleUnderlineText(raw) } });
}

/**
 * ④ 标记为跨文档基线：把整块选上，再调**现有** `markFromSelection`（不写第二套）。
 * 它自己会校验 12–500 字并给提示，这里只负责把"选区"准备好。
 */
export async function markBlockBaseline(
	plugin: VaultChangelog,
	editor: Editor,
	t: BlockTarget,
): Promise<void> {
	const sel = editor.getSelection();
	if (!sel || !sel.trim()) {
		const cm = cmOf(editor);
		if (!cm) return;
		const a = cm.state.doc.line(t.start + 1);
		const b = cm.state.doc.line(t.end + 1);
		cm.dispatch({ selection: { anchor: a.from, head: b.to } });
	}
	await getCrossDoc(plugin).markFromSelection(editor);
}

/** ⑤ 删除块：单个 / 批量都走**一次 dispatch**（一步撤销）；默认要二次确认。 */
export async function deleteBlocks(
	plugin: VaultChangelog,
	editor: Editor,
	targets: BlockTarget[],
	opts: { skipConfirm?: boolean } = {},
): Promise<void> {
	const cm = cmOf(editor);
	if (!cm || !targets.length) return;
	if (!opts.skipConfirm && plugin.settings.blockOpsConfirmDelete !== false) {
		// 二次确认由动作条上的"点两下"完成（见 buildBlockActions），
		// 命令面板路径在这里兜底：不让命令静默删掉东西
		const first = targets[0];
		const label = targets.length > 1 ? `${targets.length} 块` : `这一${kindLabel(first.kind)}`;
		const ok = await confirmDanger(plugin, `删除${label}？可以用 Ctrl+Z 撤销。`);
		if (!ok) return;
	}
	const content = cm.state.doc.toString();
	const plans = planBatchDeletion(
		content,
		targets.map((t) => ({ start: t.start, end: t.end })),
	);
	if (!plans.length) return;
	cm.dispatch({ changes: plans.map((p) => ({ from: p.from, to: p.to, insert: "" })) });
	// 删除点定位 + 黄底闪一下（复用手动基准那套，不写第二份）
	flashAt(editor, plans[0].from);
	new Notice(
		targets.length > 1 ? `已删除 ${targets.length} 块，可 Ctrl+Z 撤销` : "已删除，可 Ctrl+Z 撤销",
	);
}

/** 破坏性确认。优先用插件自己的确认弹窗；没有就退回"点两下"（见动作条）。 */
async function confirmDanger(plugin: VaultChangelog, message: string): Promise<boolean> {
	const ask = (plugin as unknown as { confirmDanger?: (m: string) => Promise<boolean> })
		.confirmDanger;
	if (typeof ask === "function") return await ask.call(plugin, message);
	// 兜底：命令面板路径没有"点两下"，这里就不删 —— 宁可不动，也不静默删内容
	new Notice(`未删除：${message}（可用动作条里的「删除块」点两下确认）`);
	return false;
}

// ───────────────────── 创建高亮块（委托对方命令）─────────────────────

/** 高亮块插件在不在（没装 / 没启用 = 置灰并说明原因）。只读判定，不 import 对方源码。 */
export function highlightPluginMissing(plugin: VaultChangelog): boolean {
	try {
		const reg = (plugin.app as unknown as { plugins?: { plugins?: Record<string, unknown> } })
			.plugins;
		return !reg?.plugins?.[HIGHLIGHT_PLUGIN_ID];
	} catch {
		return true;
	}
}

/**
 * 对方的「创建高亮块」命令在不在。
 * 比"插件有没有启用"更严格的一层：对方设置里可以**隐藏**命令（`hiddenCommands`），
 * 被隐藏的命令不注册 → `executeCommandById` 会静默什么都不做。
 */
export function highlightAddCommandMissing(plugin: VaultChangelog): boolean {
	try {
		const cmds = (plugin.app as unknown as {
			commands?: { findCommand?: (id: string) => unknown };
		}).commands;
		if (typeof cmds?.findCommand !== "function") return true;
		return !cmds.findCommand(HIGHLIGHT_ADD_COMMAND_ID);
	} catch {
		return true;
	}
}

/**
 * ⑦ 创建高亮块：**本插件只提供文本范围**（把整块选上），创建动作交给高亮块插件自己的
 * 「创建高亮块」命令。
 *
 * 2026-10-16 改版：v1 是照抄对方的写盘格式自己写语法（两份实现，对方改格式就静默写坏）。
 * 委托之后 callout 类型 / 主题名归一化 / 块 id 锚点 / 扫描收录只有对方一份实现。
 * 代价是对方的命令**弹窗式**：点一下会弹出它的创建框，在那边确认才落盘。
 */
export async function createHighlightBlock(
	plugin: VaultChangelog,
	editor: Editor,
	t: BlockTarget,
): Promise<void> {
	const cm = cmOf(editor);
	if (!cm) {
		new Notice("当前编辑器不支持块操作");
		return;
	}
	const lines = cm.state.doc.toString().split("\n");
	const reason = highlightWrapBlockedReason(lines, t.start, t.end, t.kind);
	if (reason) {
		new Notice(`没有创建：${reason}`);
		return;
	}
	if (highlightAddCommandMissing(plugin)) {
		new Notice(
			"没有创建：找不到「高亮块」插件的创建命令（插件未启用，或在它的设置里被隐藏了）",
		);
		return;
	}
	// ① 只给范围：对方按 `editor.getSelection()` 取内容，所以先把整块选上。
	// ② 调它的命令：对方弹自己的创建框，提交时由它 `replaceSelection` 写盘。
	const a = cm.state.doc.line(t.start + 1);
	const b = cm.state.doc.line(t.end + 1);
	cm.dispatch({ selection: { anchor: a.from, head: b.to } });
	cm.focus();
	await (
		plugin.app as unknown as { commands: { executeCommandById: (id: string) => unknown } }
	).commands.executeCommandById(HIGHLIGHT_ADD_COMMAND_ID);
	new Notice("已把这一块交给「高亮块」的创建框 —— 在那边选主题后确认");
}

// ───────────────── 标题块（大纲块）：换一套动作 ─────────────────

/**
 * 标题块在这里的角色是**大纲的锚点**，不是可摘录的内容（用户 2026-11-01 提）：
 *  - 「添加下划线」会和「大纲」插件的收藏下划线抢同一行 —— 线是画上去了，
 *    收藏库里却没有这条标题，用户以为收藏了其实没收藏（这是最坏的一种"看起来成功"）；
 *  - 「创建高亮块」把标题包进 callout 后，# 不再是行首 → 大纲/大纲检索当场丢掉这一级。
 * 所以标题块把这两条换成大纲插件自己的两个动作：收藏标题 / 搜索当前标题。
 * 全库唯一实现仍在对方插件里，这里只做委托（与创建高亮块同一套委托纪律）。
 */
function outlinePluginOf(plugin: VaultChangelog): Record<string, unknown> | null {
	try {
		const reg = (plugin.app as unknown as { plugins?: { plugins?: Record<string, unknown> } })
			.plugins;
		const p = reg?.plugins?.[OUTLINE_PLUGIN_ID];
		return p && typeof p === "object" ? (p as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/** 「收藏标题」的置灰原因（没装大纲 / 版本太旧 / 它在设置里关了收藏）。 */
export function bookmarkDisabledReason(plugin: VaultChangelog): string | null {
	const p = outlinePluginOf(plugin);
	if (!p) return "未启用「大纲」插件 —— 收藏库在它那边，这里只做委托";
	if (typeof p.toggleBookmarkAt !== "function") return "「大纲」插件版本过旧，没有对外的收藏入口";
	const s = p.settings as { bookmarksEnabled?: boolean } | undefined;
	if (s && s.bookmarksEnabled === false) return "「大纲」插件里关掉了「收藏大纲」—— 先去它的设置打开";
	return null;
}

/** 标题行 → 纯标题文本（去掉 # 前缀与行尾 ^块id），供搜索用。 */
export function headingTextOfLine(line: string): string {
	return line
		.replace(/^\s{0,3}#{1,6}\s+/, "")
		.replace(/\s*\^[A-Za-z0-9-]+\s*$/, "")
		.trim();
}

/** 收藏 / 取消收藏这个标题（委托大纲插件同一入口，不写第二套收藏库）。 */
export async function toggleHeadingBookmark(
	plugin: VaultChangelog,
	t: BlockTarget,
): Promise<void> {
	const reason = bookmarkDisabledReason(plugin);
	if (reason) {
		new Notice(`没有收藏：${reason}`);
		return;
	}
	const file = plugin.app.workspace.getActiveFile();
	if (!file) {
		new Notice("没有收藏：找不到当前文件");
		return;
	}
	const p = outlinePluginOf(plugin) as {
		toggleBookmarkAt?: (path: string, line: number) => Promise<void>;
	};
	try {
		await p.toggleBookmarkAt?.(file.path, t.start);
	} catch (e) {
		new Notice(`收藏失败：${e instanceof Error ? e.message : String(e)}`);
	}
}

/**
 * 这一条标题**此刻是否已收藏**（给菜单显示「收藏标题」还是「取消收藏标题」）。
 * 判定交给大纲插件（它才有软锚点 / 行号容差那套定位）；拿不准一律当未收藏。
 */
export function isHeadingBookmarked(plugin: VaultChangelog, t: BlockTarget): boolean {
	const p = outlinePluginOf(plugin) as { isBookmarkedAt?: (path: string, line: number) => boolean };
	if (typeof p?.isBookmarkedAt !== "function") return false;
	const file = plugin.app.workspace.getActiveFile();
	if (!file) return false;
	try {
		return !!p.isBookmarkedAt(file.path, t.start);
	} catch {
		return false;
	}
}

/**
 * 调 **Obsidian 原生全局搜索**并预填查询串（与知识地图词云同一套内部 API）。
 * 返回 false = 这个版本/这个库拿不到搜索面板（调用方给出降级提示）。
 */
export function openGlobalSearch(plugin: VaultChangelog, query: string): boolean {
	try {
		const ip = (
			plugin.app as unknown as {
				internalPlugins?: {
					getPluginById?: (id: string) => {
						instance?: { openGlobalSearch?: (q: string) => void };
					} | null;
				};
			}
		).internalPlugins;
		const gs = ip?.getPluginById?.("global-search");
		const fn = gs?.instance?.openGlobalSearch;
		if (typeof fn !== "function") return false;
		fn.call(gs?.instance, query);
		return true;
	} catch {
		return false;
	}
}

/**
 * 用**原生全局搜索**搜这个标题（2026-11-01 改）。
 *
 * 用户纠正：这里的「搜索当前标题」意思是"库里还有哪儿出现过这行字"，
 * 不是"同名标题去重"——去重是「大纲」插件的事。绑到它的重复浏览器上是张冠李戴，
 * 而且没装那个插件这条就废了。改成原生搜索后**不依赖任何其它插件**。
 */
export function searchHeadingNatively(
	plugin: VaultChangelog,
	editor: Editor,
	t: BlockTarget,
): void {
	const lines = editor.getValue().split("\n");
	const title = headingTextOfLine(lines[t.start] ?? "");
	if (!title) {
		new Notice("这一行没有可搜索的标题文本");
		return;
	}
	if (!openGlobalSearch(plugin, title)) {
		new Notice(`搜索面板不可用 —— 手动搜「${title}」`);
	}
}

/** 原生命令 `editor:rename-heading` 在不在（老版本 Obsidian 没有）。 */
export function nativeRenameHeadingMissing(plugin: VaultChangelog): boolean {
	try {
		const cmds = (plugin.app as unknown as {
			commands?: { findCommand?: (id: string) => unknown };
		}).commands;
		return typeof cmds?.findCommand !== "function" || !cmds.findCommand(RENAME_HEADING_COMMAND_ID);
	} catch {
		return true;
	}
}

/**
 * 重命名标题 → **直接接 Obsidian 原生命令**（2026-11-01 改）。
 *
 * 为什么要换：原来给标题块的是「编辑块内容」——一个把整行 Markdown 摊进弹窗的粗活，
 * 用户得自己保住 `##` 前缀、自己躲开行尾锚点，改错就变成两个标题或退化成正文。
 * 原生重命名只让你改标题文字，`#` 层级与行尾锚点由它自己维护，还能顺带更新指向它的链接。
 *
 * 它是 `editorCheckCallback`：必须先把光标放到那一行、并让编辑器拿到焦点，否则 check 不通过。
 */
export function renameHeadingNative(
	plugin: VaultChangelog,
	editor: Editor,
	t: BlockTarget,
): void {
	const cm = cmOf(editor);
	if (!cm) {
		new Notice("当前编辑器不支持块操作");
		return;
	}
	if (nativeRenameHeadingMissing(plugin)) {
		new Notice("这个 Obsidian 版本没有「重命名标题」原生命令 —— 先用「编辑块内容」改");
		return;
	}
	try {
		const line = cm.state.doc.line(t.start + 1);
		cm.dispatch({ selection: { anchor: line.from } });
		cm.focus();
		const ok = (
			plugin.app as unknown as { commands: { executeCommandById: (id: string) => boolean } }
		).commands.executeCommandById(RENAME_HEADING_COMMAND_ID);
		if (ok === false) new Notice("没能打开重命名：请先在正文里点一下这个标题，再试");
	} catch (e) {
		new Notice(`重命名失败：${e instanceof Error ? e.message : String(e)}`);
	}
}

// ───────────────────── 动作条装配 ─────────────────────

/**
 * 当前打开的动作条"怎么重画"（没开则为 null）。
 * 勾选框在正文里、不在动作条内，点了之后需要让条子上的"已选 N 块 · 当前第 i 块"跟着更新，
 * 所以要把 refresh 提到模块级 —— 不然只能把条子关掉重开（会闪、也会丢"上膛"状态）。
 */
let liveRefresh: (() => void) | null = null;

/**
 * 区间起点（2026-11-05 三改：改成动作条里「区间」组的三颗按钮）。
 *
 * 为什么从"上膛状态机"换成单一的起点行号：
 *   用户实测两次后反馈步骤仍然绕 —— 他要的是"在一块上点设为起点、在另一块上点选到这块"。
 *   起点现在是一个**跨菜单存活**的显式值（点完起点关掉条子再点终点也行），
 *   不再靠"菜单开着 + 上膛"这种隐式状态，也就没有"点一次就复位"的坑。
 *
 * 与 `sel.anchorLine` 分开的原因：多选时普通点击会把 anchor 挪到最新点的那块，
 * 起点会被悄悄刷走（这正是用户最初报的"点下一个块起点就变了"）。这里独立存，只有
 * 「设为起点」「清除起点」和正文改动能改它。
 * 行号漂移：正文一改就清空（与选中集同口径，不做重映射）。
 */
let rangeStart: number | null = null;

interface MenuCtx {
	plugin: VaultChangelog;
	editor: Editor;
	cm: EditorView;
	index: BlockIndex;
	sel: BlockSelection;
	/** 当前块（动作条开在这一块上） */
	target: BlockTarget;
	/** 删除是否已"上膛"（点第一下）。**必须挂在 ctx 上**：refresh 会重画动作条，
	 *  放在闭包里会被重置成 false，用户就永远删不掉（实测踩到）。 */
	armed: boolean;
	/** 重画动作条（"已选 N 块"/"确认删除？"都靠它） */
	refresh: () => void;
}

/** 基线按钮的置灰原因（没有则返回 null）。 */
function baselineDisabledReason(editor: Editor, t: BlockTarget): string | null {
	const lines = editor.getValue().split("\n");
	const text = blockTextOf(lines, t.start, t.end).trim();
	if (text.length < BASELINE_MIN) return `这段只有 ${text.length} 字，跨文档基线要 ${BASELINE_MIN}–${BASELINE_MAX} 字`;
	if (text.length > BASELINE_MAX) return `这段有 ${text.length} 字，跨文档基线最多 ${BASELINE_MAX} 字`;
	return null;
}

/** 组装动作条（四组：读 / 标 / 区间 / 改）。 */
export function buildBlockActions(ctx: MenuCtx): BlockMenuAction[] {
	return actionsOf(ctx);
}

function actionsOf(ctx: MenuCtx): BlockMenuAction[] {
	const { plugin, editor, cm, sel, target, refresh } = ctx;
	const multiOn = sel.multiSelectMode;
	const count = multiOn ? sel.count(ctx.index) : 0;
	const chosen: BlockTarget[] =
		multiOn && count > 0
			? sel
					.lines(ctx.index)
					.map((line) => {
						const info = ctx.index.get(line);
						return { start: line, end: info?.end ?? line, kind: info?.kind ?? "paragraph" };
					})
			: [target];

	// 标题块（= 大纲锚点）换一套「标」区动作：下划线 / 高亮块对标题是有害的（见 toggleHeadingBookmark 注释）。
	// 多选状态下一律按普通块处理：批量收藏 N 个标题不是这里该干的事。
	const headingBlock = target.kind === "heading" && count <= 1;
	// 「跨文档基线」不给标题行（2026-11-11）：基线是"一段正文可被别处引用"的概念，
	// 标题本身是结构锚点、且大多短于 12 字下限，放在标题动作条里只会常年置灰。
	// 标题块该有的是 收藏 / 搜索 / 重命名 / 移动本节。
	const baselineReason = headingBlock ? null : baselineDisabledReason(editor, target);
	// 「创建高亮块」的置灰原因：没装 / 未启用 / 对方把命令藏了 / 这一块本来就套不进去
	// —— 一律**置灰 + 说明**（§10#3 不静默失败）
	const hlReason = highlightPluginMissing(plugin)
		? "未启用「高亮块」插件 —— 创建高亮块靠它渲染与收录"
		: highlightAddCommandMissing(plugin)
			? "找不到「高亮块」的创建命令（它的设置里可能把这条命令隐藏了）"
			: highlightWrapBlockedReason(
					editor.getValue().split("\n"),
					target.start,
					target.end,
					target.kind,
				);
	const bookmarkReason = headingBlock ? bookmarkDisabledReason(plugin) : null;
	// 已收藏？决定标签写「收藏标题」还是「取消收藏标题」（2026-11-01 修：以前永远写「收藏」，
	// 用户点了才知道是取消 —— 按钮必须说清它接下来会干什么）
	const bookmarked = headingBlock ? isHeadingBookmarked(plugin, target) : false;
	// 二次确认开关（设置项）：关掉就直接删，老用户不必多点一下。
	// 但**涉及标题块时强制要确认**：删掉一个标题，它下面整段正文会降级到上一级，
	// 这是结构变化而不是"少几行字"，不该被一个全局开关静音。
	const headingInvolved = chosen.some((c) => c.kind === "heading");
	const confirmDelete = plugin.settings.blockOpsConfirmDelete !== false || headingInvolved;

	return [
		{
			id: "copy",
			label: "复制块内容",
			group: "读" as const,
			run: () => void copyBlockText(editor, target),
		},
		{
			id: "copy-link",
			label: "复制块链接",
			group: "读" as const,
			run: () => void copyBlockLink(plugin, editor, target),
		},
		...(headingBlock
			? [
					{
						id: "bookmark-heading",
						label: bookmarked ? "取消收藏标题" : "收藏标题",
						group: "标" as const,
						disabled: !!bookmarkReason,
						title:
							bookmarkReason ??
							(bookmarked
								? "从「大纲」的收藏库里移除这一条（标题本身就是收藏单位）"
								: "把这一条标题收藏进「大纲」的收藏库。标题不给下划线：那条线是「收藏」的视觉承诺，画了却没收藏会误导"),
						run: () => void toggleHeadingBookmark(plugin, target),
					},
				]
			: [
					{
						id: "underline",
						label: "添加下划线",
						group: "标" as const,
						title: "没有选区就包住整块；再点一次去掉",
						run: () => {
							toggleBlockUnderline(editor, target);
							closeBlockMenu();
						},
					},
				]),
		// 「标记为跨文档基线」只给正文块（2026-11-11 用户要求从标题动作条去掉）：
		// 标题不是可引用的正文片段，放进标题条只会长年置灰（字数下限 12 字）。
		...(headingBlock
			? []
			: [
					{
						id: "baseline",
						label: "标记为跨文档基线",
						group: "标" as const,
						disabled: !!baselineReason,
						title: baselineReason ?? "调现有跨文档基准同一实现，标记后立刻扫全库",
						run: () => void markBlockBaseline(plugin, editor, target),
					},
				]),
		...(headingBlock
			? [
					{
						id: "search-heading",
						label: "搜索当前标题",
						group: "读" as const,
						title: "用 Obsidian 全局搜索查这行标题：看库里还有哪儿出现过（不依赖其它插件）",
						run: () => searchHeadingNatively(plugin, editor, target),
					},
				]
			: [
					{
						id: "highlight",
						label: "创建高亮块",
						group: "标" as const,
						disabled: !!hlReason,
						title:
							hlReason ??
							"把这一块交给「高亮块」的创建框（主题在那边选；格式与锚点由它自己写）",
						run: () => void createHighlightBlock(plugin, editor, target),
					},
				]),
		// ── 区间（2026-11-05：整组替换掉原「排 · 首行缩进」；按组顺序排在标与改之间）──
		{
			// 区间 · ① 设为起点（用户要"在一块上点起点、在另一块上点终点"）
			id: "range-start",
			label: rangeStart === target.start ? "当前是起点" : "设为起点",
			group: "区间" as const,
			on: rangeStart === target.start,
			keepOpen: true,
			title:
				rangeStart === target.start
					? "当前块就是区间起点 —— 去另一块点「选到这块」"
					: rangeStart === null
						? "以当前块作为区间起点；随后去点终点块并选「选到这块」"
						: `把起点从第 ${rangeStart + 1} 行改成当前块`,
			run: () => {
				rangeStart = target.start;
				sel.setMultiSelectMode(true); // 区间结果必须可见 → 顺手进多选态
				sel.select(target.start, ctx.index);
				refresh();
			},
		},
		{
			// 区间 · ② 选到这块 = 以已定起点连选到当前块（终点，含两端与中间全部块）
			id: "range-end",
			label: "选到这块",
			group: "区间" as const,
			disabled: rangeStart === null,
			keepOpen: true,
			title:
				rangeStart === null
					? "先在某一块上点「设为起点」"
					: `从第 ${rangeStart + 1} 行连选到当前块（含两端与中间全部块）`,
			run: () => {
				if (rangeStart === null) return;
				applyRange(plugin, editor, rangeStart, target.start);
				refresh();
			},
		},
		{
			// 区间 · ③ 清除起点：只清起点，已选中的块保留（可继续用勾选框逐个取消）
			id: "range-clear",
			label: "清除起点",
			group: "区间" as const,
			disabled: rangeStart === null,
			keepOpen: true,
			title: rangeStart === null ? "还没有设置区间起点" : "清掉区间起点（已选中的块保留）",
			run: () => {
				rangeStart = null;
				refresh();
			},
		},
		...(headingBlock
			? [
					{
						// 标题块改接**原生**重命名（2026-11-01）：把整行 Markdown 摊给用户改太粗，
						// 改错 `##` 就变成两个标题或退化成正文；原生那条只让改标题文字。
						id: "rename-heading",
						label: "重命名标题",
						group: "改" as const,
						disabled: nativeRenameHeadingMissing(plugin),
						title: nativeRenameHeadingMissing(plugin)
							? "这个 Obsidian 版本没有「重命名此标题…」命令 —— 先用「编辑块内容」（多选时先结束多选）"
							: "接 Obsidian 原生的「重命名此标题…」：只改标题文字，# 层级与行尾锚点由它维护",
						run: () => renameHeadingNative(plugin, editor, target),
					},
					{
						// 「移动本节（含子树）」（2026-11-11 用户要求）：标题块只有一行，
						// 真正要搬的是"标题 + 它下面所有子标题与正文"，到下一个同级/更高级标题为止。
						// 所以不能复用按空行切块的逻辑 —— 计划算式在 `core/move-section-plan`（纯函数、可单测），
						// 目标选择与落盘在 `ui/move-section-modal`（单次 dispatch，Ctrl+Z 一步撤销）。
						id: "move-section",
						label: "移动本节（含子树）",
						group: "改" as const,
						title: "把这个标题连同它下面所有子标题与正文，搬到另一个标题的末尾（只在本篇内移动）",
						run: () => {
							closeBlockMenu();
							moveCurrentSection(plugin.app, editor, target.start);
						},
					},
				]
			: [
					{
						// 块编辑（2026-10-25 加）：移动端手柄占着行首，光标很难点进"第一个字"，
						// 这一条让人**不用在正文里落光标**就能改整块（原文摊进弹窗）。
						// 多选时一次只能改一块 —— 把 N 块拼进同一个文本框会合成一段，语义上就是错的。
						id: "edit",
						label: "编辑块内容",
						group: "改" as const,
						disabled: multiOn && count > 1,
						title:
							multiOn && count > 1
								? `多选状态下一次只能编辑一块（当前已选 ${count} 块）—— 先结束多选，或只留这一块`
								: "在弹窗里直接改这一块的 Markdown 原文（列表符号、行尾锚点都在里面）；保存后 Ctrl/Cmd+Z 可撤销。手机上光标点不进行首时用这条",
						run: () => openBlockEdit(plugin, editor, target),
					},
				]),
		{
			id: "multi",
			label: multiOn ? `多选：已选 ${count} 块` : "多选",
			group: "改" as const,
			on: multiOn,
			keepOpen: true, // 点完还要接着点别的行
			title: multiOn
				? "再点一次结束多选（选中会清空）"
				: "开启后点其它块的行首即加进来；已选块会在正文里标出来，点它行首的勾选框可取消该块",
			run: () => {
				if (multiOn) sel.setMultiSelectMode(false);
				else {
					sel.setMultiSelectMode(true);
					sel.select(target.start, ctx.index);
				}
				refresh();
			},
		},
		{
			// 全选走**模式位**（setAllMode，不物化行号）；已选块可用勾选框逐个取消（例外集）
			id: "select-all",
			label: sel.allMode ? "取消全选" : "全选本篇",
			group: "改" as const,
			on: sel.allMode,
			keepOpen: true,
			title: sel.allMode
				? "再点一次取消全选（先前单独取消的块会回来）"
				: "选中本篇所有块；篇内块数超过多选上限会拒绝并提示改用「选择区间」分批",
			run: () => {
				if (sel.allMode) {
					sel.setAllMode(false);
					refresh();
					return;
				}
				const total = ctx.index.size;
				if (total > sel.limit) {
					new Notice(
						`本篇有 ${total} 块，超过多选上限（${sel.limit}）—— 请用「选择区间」分批`,
					);
					return;
				}
				sel.setAllMode(true);
				refresh();
			},
		},
		{
			id: "delete",
			label:
				ctx.armed && confirmDelete
					? "确认删除？"
					: chosen.length > 1
						? `删除选中的 ${chosen.length} 块`
						: "删除块",
			group: "改" as const,
			danger: true,
			keepOpen: confirmDelete && !ctx.armed, // 第一下只是"上膛"，不关条子
			title: confirmDelete
				? ctx.armed
					? "再点一次就删（可 Ctrl+Z）"
					: headingInvolved && plugin.settings.blockOpsConfirmDelete === false
						? "标题块强制点两下：删掉一个标题，它下面整段正文会降级到上一级（结构变化，不是少几行字）"
						: "删除需要点两下确认"
				: "立即删除（可在设置里打开二次确认）",
			run: () => {
				if (confirmDelete && !ctx.armed) {
					ctx.armed = true;
					refresh();
					return;
				}
				closeBlockMenu();
				void deleteBlocks(plugin, editor, chosen, { skipConfirm: true });
			},
		},
	];
}

/**
 * 打开块动作条（B3 的 onActivate / 命令面板都走这里）。
 * 移动端贴底、桌面浮在触点旁 —— 由 `mobile` 决定（宿主用 body.is-mobile 判定）。
 */
export function openBlockMenuFor(
	plugin: VaultChangelog,
	editor: Editor,
	target: BlockTarget,
	opts: { x?: number; y?: number; mobile: boolean },
): void {
	const cm = cmOf(editor);
	if (!cm) {
		new Notice("当前编辑器不支持块操作");
		return;
	}
	const index = buildBlockIndex(cm.state.doc.toString().split("\n"));
	const sel = getBlockSelection(plugin);

	/** 选中集 / 区间起点 → CM6（多选可见性的唯一入口）：装饰由 field 画。 */
	const syncSelection = (): void => {
		const want = sel.multiSelectMode ? sel.lines(index) : [];
		const cur = cm.state.field(selectedLinesField, false) ?? [];
		if (!(cur.length === want.length && cur.every((l, i) => l === want[i]))) {
			cm.dispatch({ effects: setSelectedLines.of(want) });
		}
		// 起点单独一条 effect：起点块的勾选框要显示「起」而不是「✓」——
		// 两点定区间时"头在哪"必须看得见，否则用户不知道下一次「选到这块」从哪儿开始。
		// 读的是**独立的 rangeStart**（不是 sel.anchorLine）：多选时普通点击会挪 anchor，
		// 起点会被悄悄刷走（用户最初报的就是这个）。
		const anchorWant = sel.multiSelectMode ? rangeStart : null;
		if (cm.state.field(anchorLineField, false) !== anchorWant) {
			cm.dispatch({ effects: setAnchorLine.of(anchorWant) });
		}
	};

	/** 标题 / 预览：**必须说清"选了哪些块、当前在操作哪一块"**（看不见选中 = 没多选）。 */
	const describe = (): { title: string; preview: string } => {
		const head = previewOf(cm, target);
		const lines = sel.multiSelectMode ? sel.lines(index) : [];
		if (lines.length === 0) return { title: kindLabel(target.kind), preview: head };
		const list = lines.slice(0, 8).map((l) => l + 1).join(" / ") + (lines.length > 8 ? " …" : "");
		// **结构信息放在最前面**：预览 CSS 是"两行封顶"（.vc-bmenu-preview 的 line-clamp:2），
		// 长块内容会把后半截挤掉 —— 而"行号 / 已选哪些行 / 区间起点"正是这轮要保证能看见的。
		const anchor = rangeStart;
		const anchorMeta = anchor === null ? "" : ` · 起点行 ${anchor + 1}`;
		const meta = `行 ${target.start + 1}–${target.end + 1} · 已选行 ${list}${anchorMeta}`;
		const at = lines.indexOf(target.start);
		// 当前块不在选中集里（点它时撞到上限被拒，或命令面板路径不追加）→ 别谎报"第 1 块"
		if (at < 0) return { title: `已选 ${lines.length} 块 · 当前块不在选中集`, preview: `${meta}　｜　${head}` };
		return {
			title: `已选 ${lines.length} 块 · 当前第 ${at + 1} 块`,
			preview: `${meta}　｜　${head}`,
		};
	};

	/**
	 * 起点已定时给 body 挂类：移动端遮罩靠它让位（`pointer-events: none`）——
	 * 设好起点后用户要去**另一块**点「选到这块」，遮罩若继续拦事件，点下去只会把条子关掉
	 * （2026-11-05 修；这正是"移动端点不了终点"的直接原因）。
	 */
	const syncArmClass = (): void => {
		document.body.classList.toggle("vc-bmenu-armed", rangeStart !== null);
	};

	const refresh = (): void => {
		syncSelection();
		syncArmClass();
		const { title, preview } = describe();
		const actions = buildBlockActions(ctx);
		if (isBlockMenuOpen()) updateBlockMenu({ title, preview, actions });
		else showBlockMenu({ title, preview, actions, ...opts, onClose });
	};
	// 记下"当前这条子怎么重画"：勾选框在**动作条之外**（正文里）被点，也要能刷新标题/预览
	liveRefresh = refresh;
	const onClose = (): void => {
		liveRefresh = null;
		// 只撤遮罩让位，**不清起点** —— 起点要能跨菜单存活（点完起点、关条、再点终点）。
		// 起点只由「清除起点」/ 正文改动 / 再次「设为起点」改变。
		document.body.classList.remove("vc-bmenu-armed");
		// 收起手柄高亮（选中集**不清** —— 移动端还要接着点别的块；
		// 选中块留在正文里的标记也正是"看得见选了哪些"，所以标记不跟着关条消失）
		cm.dispatch({ effects: setHandleLine.of(null) });
	};
	const ctx: MenuCtx = { plugin, editor, cm, index, sel, target, armed: false, refresh };

	syncSelection();
	syncArmClass();
	const { title, preview } = describe();
	showBlockMenu({
		title,
		preview,
		actions: buildBlockActions(ctx),
		x: opts.x,
		y: opts.y,
		mobile: opts.mobile,
		onClose,
	});
}

/**
 * 正文被改动时（由手柄扩展的 updateListener 通知）：
 *   ① 清空多选选中集 —— 行号已漂移，留着会指向**别的块**（B2 的 v1 取舍：清空，不重映射）；
 *   ② 收起动作条 —— 条子里那几个动作的目标是**开条那一刻**算好的，文档一改就可能过期，
 *      带着过期目标继续点「删除块」会删错块。收起比"继续操作"安全。
 *
 * 注意：这里在 CM6 的更新期间被调用，**不能 dispatch、也不能关条**（关条会 dispatch 清手柄），
 * 所以关条推到下一个宏任务。
 */
export function handleDocChanged(plugin: VaultChangelog): void {
	getBlockSelection(plugin).onDocChanged();
	clearRangeStart(); // 行号会漂 → 区间起点必须清（与选中集同口径，不做重映射）
	setTimeout(() => {
		if (isBlockMenuOpen()) closeBlockMenu();
	}, 0);
}

/** 块内容预览（截断，避免一个超长段撑爆动作条）。 */
function previewOf(cm: EditorView, t: BlockTarget, max = 40): string {
	try {
		const a = cm.state.doc.line(t.start + 1);
		const b = cm.state.doc.line(t.end + 1);
		const text = cm.state.sliceDoc(a.from, b.to).replace(/\s+/g, " ").trim();
		return text.length > max ? text.slice(0, max) + "…" : text;
	} catch {
		return "";
	}
}

// ───────────────────── 入口接线（B3 手柄 / 命令面板）─────────────────────

/**
 * 移动端 / 触摸判定：**用 body.is-mobile 与 pointer: coarse，不用宽度断点**
 * （规范 §10 血案：横屏平板常被宽度断点误伤成"两套全隐"）。
 */
export function isTouchLike(): boolean {
	try {
		if (document.body?.classList.contains("is-mobile")) return true;
		return window.matchMedia?.("(pointer: coarse)").matches === true;
	} catch {
		return false;
	}
}

/**
 * 手柄被点 / 触摸带被按：算出屏幕坐标后开动作条。
 *
 * 多选形态下，**点一个块的行首 = 把它加进选中集（幂等）+ 打开动作条**。
 *
 * 2026-10-16 改契约（用户反馈"能选第二第三块，但不知道怎么取消"）：
 *   以前这里是 `toggle`（点已选块 = 取消），结果是**同一个手势两种含义** ——
 *   而且点同一块还会顺手弹动作条，用户根本判断不出自己刚做了什么。
 *   现在：**加入走行首（幂等，重复点不会掉选中）；取消只走已选块行首的勾选框**
 *   （`onUncheck` → `deselectBlockAt`）或"再点一次多选按钮 = 退出并清空"。
 *   一个手势只干一件事，误触也不会丢选中。
 */
export function handleActivated(
	plugin: VaultChangelog,
	editor: Editor,
	t: { line: number; end: number; kind: BlockKind },
): void {
	const sel = getBlockSelection(plugin);
	if (sel.multiSelectMode) {
		const ok = sel.select(t.line);
		if (!ok) {
			new Notice(`已达到多选上限（${sel.limit} 块），先用已选块上的勾选框取消一些`);
		}
	}
	openMenuAt(plugin, editor, t);
}

/**
 * 区间手势（桌面 shift+点手柄 / 移动端长按手柄）：**从起点连选到这一块**。
 * 起点优先取显式的 `rangeStart`（用户点了「设为起点」那块）；
 * 没设过才退回"最近一次点击的块"（老手势的隐含起点，保持向后兼容）。
 */
export function handleRangeActivated(
	plugin: VaultChangelog,
	editor: Editor,
	t: { line: number; end: number; kind: BlockKind },
): void {
	const sel = getBlockSelection(plugin);
	if (!sel.multiSelectMode && rangeStart === null) {
		// 不在多选态、也没设起点：区间手势退化为普通激活 —— 不凭空改选中集
		openMenuAt(plugin, editor, t);
		return;
	}
	applyRange(plugin, editor, rangeStart ?? sel.anchorLine ?? t.line, t.line);
	openMenuAt(plugin, editor, t);
}

/** 清掉区间起点（测试复位 / 正文改动时用；幂等）。已选中的块不受影响。 */
export function clearRangeStart(): void {
	rangeStart = null;
	document.body?.classList.remove("vc-bmenu-armed");
}

/** 连选 [fromLine, toLine] 内的全部块（含两端），并把"撞上限"说清楚。 */
function applyRange(plugin: VaultChangelog, editor: Editor, fromLine: number, toLine: number): void {
	const cm = cmOf(editor);
	if (!cm) return;
	const sel = getBlockSelection(plugin);
	const index = buildBlockIndex(cm.state.doc.toString().split("\n"));
	const added = sel.selectRange(index, fromLine, toLine);
	if (added === 0) {
		new Notice("这个区间里没有新的块可选中");
		return;
	}
	if (sel.isFull) {
		new Notice(`已达到多选上限（${sel.limit} 块），区间内后续的块未加入`);
	}
}

/**
 * 已选块行首的勾选框被点：移出选中集（2026-10-16 加，多选唯一的"逐个取消"入口）。
 *
 * 动作条**保持打开**（用户通常要连着取消好几块），故顺手重画一次标题/预览，
 * 让"已选 N 块 · 当前第 i 块"与已选行跟着变 —— 这正是"看得见才敢接着点"的一半。
 */
export function deselectBlockAt(plugin: VaultChangelog, editor: Editor, line: number): void {
	const cm = cmOf(editor);
	if (!cm) return;
	const sel = getBlockSelection(plugin);
	const index = buildBlockIndex(cm.state.doc.toString().split("\n"));
	sel.deselect(line, index);
	cm.dispatch({ effects: setSelectedLines.of(sel.lines(index)) });
	liveRefresh?.();
}

/** 算屏幕坐标 → 开动作条（手柄 / 触摸带 / 命令面板三处共用一条路）。 */
function openMenuAt(
	plugin: VaultChangelog,
	editor: Editor,
	t: { line: number; end: number; kind: BlockKind },
): void {
	const cm = cmOf(editor);
	let x: number | undefined;
	let y: number | undefined;
	if (cm) {
		try {
			const pos = cm.state.doc.line(t.line + 1).from;
			const c = cm.coordsAtPos(pos);
			if (c) {
				x = c.left;
				y = c.bottom;
			}
		} catch (e) {
		  /* 拿不到坐标就让动作条走默认定位 */
		  swallow('ui/block-actions:silent', e)
		}
	}
	openBlockMenuFor(plugin, editor, { start: t.line, end: t.end, kind: t.kind }, {
		x,
		y,
		mobile: isTouchLike(),
	});
}

/**
 * 命令面板入口（报告 §6.1 入口 3 / §10#2 键盘可达）：对**光标所在块**生效。
 * 鼠标不是唯一入口 —— 这一条同时是无障碍兜底。
 */
export function openBlockMenuAtCursor(plugin: VaultChangelog, editor: Editor): void {
	const t = blockAtCursor(plugin, editor);
	if (!t) return;
	// 命令面板路径**不做多选追加**：键盘进来的人不是在"点某一行的块"，
	// 静默改选中集会让"选了哪些"变得不可预期（多选只从手柄 / 触摸带追加）。
	openMenuAt(plugin, editor, { line: t.start, end: t.end, kind: t.kind });
}

/** 光标落在哪个块上（命令面板两个入口共用；失败时已经给过 Notice）。 */
function blockAtCursor(plugin: VaultChangelog, editor: Editor): BlockTarget | null {
	if (plugin.settings.blockOpsEnabled !== true) {
		new Notice("块操作当前是关闭的（设置 → 🧩 块操作）");
		return null;
	}
	const cm = cmOf(editor);
	if (!cm) {
		new Notice("当前编辑器不支持块操作");
		return null;
	}
	const lineNo = cm.state.doc.lineAt(cm.state.selection.main.head).number - 1;
	const index = buildBlockIndex(cm.state.doc.toString().split("\n"));
	const start = blockStartOf(index, lineNo);
	const info = start === null ? null : index.get(start);
	if (!info) {
		new Notice("光标这一行不是块（空行 / frontmatter / 代码块内部）");
		return null;
	}
	return { start: info.start, end: info.end, kind: info.kind };
}

// ───────────────────── 淡档手柄轻点 = 落光标（2026-10-25 加，可选档）─────────────────────

/**
 * 把光标放进这一块（并把"当前块"切到它）。
 *
 * 用在「移动端手柄轻点行为 = 落光标」这一档：**淡档**手柄（非当前块）轻点不再弹动作条，
 * 而是像点正文行首一样把光标落到块起点 —— 想点段落第一个字却被手柄吃掉的问题就此消失。
 * 副作用是好的：这一块随即变成当前块（实心），第二次轻点才开条。
 *
 * 只改选区 + 手柄 field，**不动正文**；`focus()` 让手机键盘正常工作。
 */
export function placeCursorInBlock(
	editor: Editor,
	t: { line: number; end: number; kind: BlockKind },
): void {
	const cm = cmOf(editor);
	if (!cm) return;
	if (t.line < 0 || t.line >= cm.state.doc.lines) return;
	const from = cm.state.doc.line(t.line + 1).from;
	cm.dispatch({ selection: { anchor: from }, effects: setHandleLine.of(t.line) });
	cm.focus();
}

// ───────────────────── 块编辑（2026-10-25 加）─────────────────────

/**
 * 块编辑：把这一块的 Markdown 原文摊进弹窗改，**不用在正文里落光标**。
 *
 * 用户场景（2026-10-25）：移动端手柄画在段落行首，手指点"第一个字"常偏到手柄上 →
 * 弹出动作条而不是把光标放进正文，改字从第一步就卡住。这一条给另一条路。
 *
 * 写回纪律（与删除 / 缩进同一套）：
 *   · **一次 dispatch**（`replaceRange` 的等价事务）→ Ctrl/Cmd+Z 一步撤销；
 *   · 区间来自 `planBlockEdit`（纯函数）：精确覆盖块各行、**不含块末换行**，不会越改越多空行；
 *   · 落盘前再核一次原文：弹窗开着时正文可能被别处（同步 / 另一窗口）改了，
 *     此时坐标已漂 → **放弃保存并把弹窗留着**（宁可让用户重开，也不写到错的块上）。
 */
export function openBlockEdit(plugin: VaultChangelog, editor: Editor, t: BlockTarget): void {
	const cm = cmOf(editor);
	if (!cm) {
		new Notice("当前编辑器不支持块编辑");
		return;
	}
	const plan = planBlockEdit(cm.state.doc.toString(), t.start, t.end);
	if (!plan) {
		new Notice("这一块的位置已经变了，请重新打开动作条");
		return;
	}
	openBlockEditModal(plugin.app, {
		title: `编辑块 · 第 ${t.start + 1} 行（${kindLabel(t.kind)}）`,
		text: plan.text,
		onSave: (text) => {
			let live: string;
			try {
				live = cm.state.doc.sliceString(plan.from, plan.to);
			} catch {
				live = ""; // range 已越界 = 正文大改过
			}
			if (live !== plan.text) {
				new Notice("正文在编辑期间被改动了，这次没有保存 —— 请重新打开再改");
				return false; // 弹窗留着，别把用户刚写的字丢了
			}
			if (text === plan.text) return true; // 没改就静默关
			cm.dispatch({ changes: { from: plan.from, to: plan.to, insert: text } });
			new Notice("已保存（Ctrl/Cmd+Z 可撤销）");
			return true;
		},
	});
}

/** 命令面板入口：编辑**光标所在块**（手机上一指就能把光标放进段落中间，不必点行首）。 */
export function openBlockEditAtCursor(plugin: VaultChangelog, editor: Editor): void {
	const t = blockAtCursor(plugin, editor);
	if (!t) return;
	openBlockEdit(plugin, editor, t);
}
