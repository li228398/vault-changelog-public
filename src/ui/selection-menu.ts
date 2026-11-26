// 移动端「选段即弹」菜单（2026-10-16 用户拍板：默认 + 位置改 B「移动端贴底」）
// ------------------------------------------------------------------
// 需求（微信读书式）：在手机上手选一段文字 → 屏幕底部弹出一条菜单，就地做
// 「复制 / 下划线 / 创建高亮块 / 基准片段 / 搜索」，其余动作收进「⋯ 更多」。
//
// 四条设计约束（都是既有血案换来的）：
//   ① **只移动端**（用户拍板）：桌面本来就有右键菜单，再弹一条贴底菜单只会挡住所选内容。
//      判定用 `isTouchLike()`（body.is-mobile / pointer: coarse），**不用宽度断点**
//      （规范 §10：横屏平板会被宽度断点误伤）。
//   ② **位置走贴底（方案 B）**：不做"贴选区下方"——移动端贴选区会和系统选区手柄、
//      Obsidian 自己的选区气泡打架；贴底 + 遮罩 + `env(safe-area-inset-bottom)` 是块动作条
//      已经验证过的一档，直接复用 `showBlockMenu({ mobile: true })`，**不写第二份 UI**。
//   ③ **写入前校验快照**：菜单打开时把选区（from / to / 文本）拍下来；每个动作真正动正文前
//      先确认这段文本没变过（用户可能在别的窗口改过这篇笔记）。对不上就整轮取消并提示，
//      宁可不动也不写坏（与规范 §29.1 同一口径）。
//   ④ **失败必须可见**：置灰动作把原因写进 `title`，动作失败给 Notice（规范 §10#3/#4）。
//
// 复用纪律：下划线 / 删除线走 `core/underline`；跨文档基准走 `ui/cross-doc.markFromSelection`
// （不写第二套）；创建高亮块委托高亮块插件的命令（含"对方不在 / 命令被隐藏"的现成护栏）；
// 搜索走高级搜索视图的 `runPhrase`（与重复片段视图的「追查」同一条路）；剪贴板走
// `ui/underline-menu.copyTextToClipboard`（移动端双路径已在那儿）。

import { Notice, type Editor, type MarkdownView } from "obsidian";
import { Annotation, type Extension } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { toggleStrikethroughText, toggleUnderlineText } from "../core/underline";
import { HIGHLIGHT_ADD_COMMAND_ID } from "../core/highlight-wrap";
import type VaultChangelog from "../main";
import { AI_SEARCH_VIEW_TYPE } from "../views/ai-search-view";
import {
	highlightAddCommandMissing,
	highlightPluginMissing,
	isTouchLike,
	openBlockMenuAtCursor,
} from "./block-actions";
import {
	closeBlockMenu,
	isBlockMenuOpen,
	showBlockMenu,
	updateBlockMenu,
	type BlockMenuAction,
} from "./block-menu";
import { getCrossDoc } from "./cross-doc";
import { copyTextToClipboard } from "./underline-menu";
import { swallow } from '../core/swallow'

/** 打开菜单那一刻的选区快照（动作真正写正文前要拿它校验偏移）。 */
interface SelSnapshot {
	from: number;
	to: number;
	text: string;
}

/** 超过这个长度的选区不弹：菜单对一整篇的选区没意义，而且预览也没法看。 */
const MAX_CHARS = 2000;
/** 选区稳定多久才弹：拖选 / 长按选字是连续事件，等手势停下来（否则中途一直闪）。 */
const SETTLE_MS = 220;
/** 跨文档基线的长度门槛（与 `cross-doc.makeBaselineText` 的 12–500 一致）。 */
const BASELINE_MIN = 12;
const BASELINE_MAX = 500;

/**
 * 本插件自己发出的选区 / 正文事务打这个标记。
 * 动作执行完会把选区收在新文本上，若不加标记，CM6 的更新又会把菜单弹回来（点了下划线立刻再弹一次）。
 */
const selfDispatch = Annotation.define<boolean>();

/** 某次更新是不是本模块自己发出的（是 → 不参与"要不要弹菜单"的判断）。 */
function isSelfTransaction(u: ViewUpdate): boolean {
	return u.transactions.some((tr) => tr.annotation(selfDispatch) === true);
}

/** CM6 视图 → Obsidian 的 `Editor`（块动作层与跨文档基准都按 Editor 取选区）。 */
function hostOf(
	plugin: VaultChangelog,
	view: EditorView,
): { editor: Editor; path?: string } | null {
	for (const leaf of plugin.app.workspace.getLeavesOfType("markdown")) {
		const mv = leaf.view as MarkdownView;
		const editor = mv?.editor;
		if (!editor) continue;
		if ((editor as unknown as { cm?: EditorView }).cm === view) {
			return { editor, path: mv.file?.path };
		}
	}
	return null;
}

/**
 * 选段菜单宿主：一个插件实例一个，挂在编辑器扩展里。
 *
 * 为什么用 ViewPlugin 而不是 DOM 事件：选区可以由手势、键盘、命令三条路径改出来，
 * 只有 CM6 的 `selectionSet` 一处能全覆盖（`ui/change-ruler.ts` 的 `update(u)` 同款范式）。
 */
export class SelectionMenuHost {
	private timer: ReturnType<typeof setTimeout> | null = null;
	private snapshot: SelSnapshot | null = null;
	/** 已经为这一段弹过（拖选过程中不重复弹）。 */
	private shownFor: string | null = null;

	constructor(private plugin: VaultChangelog) {}

	destroy(): void {
		this.cancel();
	}

	createExtension(): Extension {
		const host = this;
		return ViewPlugin.fromClass(
			class {
				constructor(private view: EditorView) {}

				update(u: ViewUpdate): void {
					host.onUpdate(this.view, u);
				}

				destroy(): void {
					host.cancel();
				}
			},
		);
	}

	// ───────────────────── 触发 ─────────────────────

	private cancel(): void {
		if (this.timer !== null) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}

	private onUpdate(view: EditorView, u: ViewUpdate): void {
		// 自己发出的（恢复选区 / 改写正文）不参与判断
		if (isSelfTransaction(u)) return;
		// 选区变了、或正文变了（行号会漂）都要重算；其余更新不动它
		if (!u.selectionSet && !u.docChanged) return;
		if (!this.enabled()) {
			this.cancel();
			return;
		}
		if (u.docChanged) {
			// 正文一改，菜单指的那段位置就过期了 → 直接收掉（与块操作条同口径）
			this.snapshot = null;
			if (isBlockMenuOpen()) closeBlockMenu();
		}
		this.cancel();
		this.timer = setTimeout(() => {
			this.timer = null;
			this.evaluate(view);
		}, SETTLE_MS);
	}

	private enabled(): boolean {
		return this.plugin.settings.selectionMenuOnSelect !== false && isTouchLike();
	}

	private evaluate(view: EditorView): void {
		if (!this.enabled() || view.composing) return;
		const main = view.state.selection.main;
		if (main.empty) {
			// 收掉选区（点了别处）→ 允许下次再为同一段弹出
			this.snapshot = null;
			this.shownFor = null;
			return;
		}
		const text = view.state.sliceDoc(main.from, main.to);
		if (!text.trim() || text.length > MAX_CHARS) return;
		const key = `${main.from}:${main.to}`;

		// 菜单开着时用户又改了选区 → 收掉（它指的是旧位置）；自己那一段则不动
		if (isBlockMenuOpen()) {
			if (this.snapshot && key !== `${this.snapshot.from}:${this.snapshot.to}`) {
				closeBlockMenu();
			}
			return;
		}
		if (this.shownFor === key) return;
		this.shownFor = key;
		this.open(view, { from: main.from, to: main.to, text });
	}

	// ───────────────────── 打开 ─────────────────────

	private open(view: EditorView, snap: SelSnapshot): void {
		this.snapshot = snap;
		// 贴底 + 遮罩 + safe-area + 44px 热区全部由块动作条那一档负责（移动端唯一的形态）
		showBlockMenu({
			title: `已选 ${snap.text.trim().length} 字`,
			preview: snap.text.replace(/\s+/g, " ").trim(),
			actions: this.primaryActions(view, snap),
			mobile: true,
			// 读屏用的名字要与"块操作"区分（同一套 DOM，两处入口）
			ariaLabel: "选段操作",
			onClose: () => {
				// 只有"关的就是当前这一份"才清快照（关的是块操作条时不误清）
				if (this.snapshot === snap) this.snapshot = null;
			},
		});
	}

	/** 把快照选区放回编辑器；顺便校验这段文本没被改过。 */
	private restore(view: EditorView, snap: SelSnapshot): boolean {
		if (snap.to > view.state.doc.length) {
			new Notice("这段文字已经变了（笔记被改过），菜单已失效 —— 请重新选一次");
			return false;
		}
		if (view.state.sliceDoc(snap.from, snap.to) !== snap.text) {
			new Notice("这段文字已经变了（笔记被改过），没有执行 —— 请重新选一次");
			return false;
		}
		view.dispatch({
			selection: { anchor: snap.from, head: snap.to },
			annotations: selfDispatch.of(true),
		});
		return true;
	}

	// ───────────────────── 五个主按钮 +「⋯ 更多」 ─────────────────────

	private primaryActions(view: EditorView, snap: SelSnapshot): BlockMenuAction[] {
		const plugin = this.plugin;
		const selText = snap.text;
		const selTrim = selText.trim();

		// 置灰原因（与块动作条同款：能灰就灰，且把原因写清 —— 不静默失败）
		const hlReason = highlightPluginMissing(plugin)
			? "找不到「高亮块」插件（未安装或未启用）"
			: highlightAddCommandMissing(plugin)
				? "对方设置里隐藏了「创建高亮块」命令"
				: null;
		const baseReason =
			selTrim.length < BASELINE_MIN
				? `这段只有 ${selTrim.length} 字，跨文档基准要 ${BASELINE_MIN}–${BASELINE_MAX} 字`
				: selTrim.length > BASELINE_MAX
					? `这段有 ${selTrim.length} 字，跨文档基准最多 ${BASELINE_MAX} 字`
					: null;
		const more = (): void => {
			updateBlockMenu({
				title: "更多动作",
				actions: this.moreActions(view, snap),
			});
		};

		return [
			{
				id: "copy",
				label: "复制",
				group: "读",
				title: `复制这 ${selTrim.length} 字`,
				run: () => {
					void copyTextToClipboard(selText);
				},
			},
			{
				id: "search",
				label: "搜索",
				group: "读",
				title: "在高级搜索里查这段文字出现在全库哪些地方",
				run: () => void this.searchInVault(selTrim),
			},
			{
				id: "underline",
				label: "下划线",
				group: "标",
				title: "给这段加/去下划线（再点一次取消）",
				run: () => this.replaceSelection(view, snap, toggleUnderlineText(selText)),
			},
			{
				id: "highlight",
				label: "创建高亮块",
				group: "标",
				disabled: !!hlReason,
				...(hlReason ? { title: hlReason } : { title: "交给「高亮块」插件自己的创建框" }),
				run: () => void this.createHighlight(view, snap),
			},
			{
				id: "baseline",
				label: "基准片段",
				group: "标",
				disabled: !!baseReason,
				...(baseReason
					? { title: baseReason }
					: { title: "标为跨文档基准：之后全库命中它的地方都会被标出来" }),
				run: () => void this.markBaseline(view, snap),
			},
			{
				id: "more",
				label: "⋯ 更多",
				group: "改",
				title: "删除线 / 加入待查片段 / 块操作",
				keepOpen: true,
				run: more,
			},
		];
	}

	private moreActions(view: EditorView, snap: SelSnapshot): BlockMenuAction[] {
		const plugin = this.plugin;
		const selText = snap.text;
		const selTrim = selText.trim();
		const savedReason = plugin.hasSavedPhrase?.(selTrim) ? "这段已经在待查片段里了" : null;
		const blockOpsOff = plugin.settings.blockOpsEnabled !== true;

		return [
			{
				id: "back",
				label: "‹ 返回",
				group: "读",
				keepOpen: true,
				run: () => {
					updateBlockMenu({
						title: `已选 ${selTrim.length} 字`,
						actions: this.primaryActions(view, snap),
					});
				},
			},
			{
				id: "strike",
				label: "删除线",
				group: "标",
				title: "给这段加/去删除线（再点一次取消）",
				run: () => this.replaceSelection(view, snap, toggleStrikethroughText(selText)),
			},
			{
				id: "saved-phrase",
				label: "加入待查片段",
				group: "标",
				disabled: !!savedReason,
				...(savedReason
					? { title: savedReason }
					: { title: "存起来，之后一键找出它在库里出现的所有位置" }),
				run: () => void this.addSavedPhrase(view, snap),
			},
			{
				id: "block-ops",
				label: "块操作…",
				group: "改",
				disabled: blockOpsOff,
				...(blockOpsOff
					? { title: "块操作当前是关闭的（设置 → 🧩 块操作）" }
					: { title: "改对整块操作（复制链接 / 删除块 / 多选…）" }),
				run: () => {
					const host = hostOf(plugin, view);
					if (host) openBlockMenuAtCursor(plugin, host.editor);
				},
			},
		];
	}

	// ───────────────────── 动作实现（全部走既有实现） ─────────────────────

	/** 就地改写选区文本（下划线 / 删除线）：一次事务，Ctrl+Z 一步撤销。 */
	private replaceSelection(view: EditorView, snap: SelSnapshot, next: string): void {
		if (!this.restore(view, snap)) return;
		view.dispatch({
			changes: { from: snap.from, to: snap.to, insert: next },
			selection: { anchor: snap.from, head: snap.from + next.length },
			annotations: selfDispatch.of(true),
		});
	}

	private async createHighlight(view: EditorView, snap: SelSnapshot): Promise<void> {
		if (!this.restore(view, snap)) return;
		view.focus();
		// 只给范围：对方按 `editor.getSelection()` 取内容，然后弹它自己的创建框
		await (
			this.plugin.app as unknown as {
				commands: { executeCommandById: (id: string) => unknown };
			}
		).commands.executeCommandById(HIGHLIGHT_ADD_COMMAND_ID);
		new Notice("已交给「高亮块」的创建框 —— 在那边选主题后确认");
	}

	private async markBaseline(view: EditorView, snap: SelSnapshot): Promise<void> {
		const host = hostOf(this.plugin, view);
		if (!host) {
			new Notice("找不到当前编辑器，无法标记基准片段");
			return;
		}
		if (!this.restore(view, snap)) return;
		// 长度校验 / 标题行护栏都在它自己里（不写第二套）
		await getCrossDoc(this.plugin).markFromSelection(host.editor);
	}

	private async addSavedPhrase(view: EditorView, snap: SelSnapshot): Promise<void> {
		const host = hostOf(this.plugin, view);
		const r = await this.plugin.addSavedPhrase(snap.text, { sourcePath: host?.path });
		if (!r.ok) {
			new Notice(`没有加入：${r.reason ?? "保存失败"}`);
			return;
		}
		new Notice(r.truncated ? "已加入待查片段（超长部分已截断）" : "已加入待查片段");
	}

	/** 搜索：打开高级搜索并以「片段模式」检索（与重复片段视图的「追查」同一套姿势）。 */
	private async searchInVault(text: string): Promise<void> {
		if (!text) return;
		try {
			await this.plugin.activateView(AI_SEARCH_VIEW_TYPE);
		} catch (e) {
		  /* 打开失败时下面再兜底找一次 */
		  swallow('ui/selection-menu:silent', e)
		}
		const run = (): boolean => {
			const leaf = this.plugin.app.workspace.getLeavesOfType(AI_SEARCH_VIEW_TYPE)[0];
			const v = leaf?.view as unknown as { runPhrase?: (s: string) => void } | undefined;
			if (!v?.runPhrase) return false;
			v.runPhrase(text);
			return true;
		};
		if (!run()) {
			// 视图刚创建，下一帧再试一次
			setTimeout(() => {
				if (!run()) new Notice("高级搜索视图未就绪，请先在功能菜单里打开它");
			}, 80);
		}
	}
}
