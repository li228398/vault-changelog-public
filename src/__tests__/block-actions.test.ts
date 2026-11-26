/**
 * @jest-environment jsdom
 */

// 块动作命令层 · 接线契约
// ------------------------------------------------------------------
// 这里不测"改得对不对"（那是 block-action-plan 的活），测的是**接线**：
//   - 五/六个动作齐全、分组对（读 / 标 / 改），创建高亮块 v1 不出现
//   - 删除是**点两下**（移动端没有 confirm 弹窗）
//   - 多选按钮 keepOpen（点完还要接着点别的行）
//   - 删除走**一次 dispatch**（一步 Ctrl+Z），且删完不留空行
//   - 基线按钮在字数不达标时置灰并说明原因（§10#3 不静默失败）

import { EditorState } from "@codemirror/state";
import { polyfillDom } from "./_sim-dom";
import {
	buildBlockActions,
	clearRangeStart,
	createHighlightBlock,
	deleteBlocks,
	deselectBlockAt,
	getBlockSelection,
	handleActivated,
	handleDocChanged,
	handleRangeActivated,
	headingTextOfLine,
	kindLabel,
	openBlockMenuFor,
	toggleBlockUnderline,
	type BlockTarget,
} from "../ui/block-actions";
import { closeBlockMenu, isBlockMenuOpen } from "../ui/block-menu";
import { anchorLineField, selectedLinesField } from "../ui/block-handle";
import { buildBlockIndex } from "../core/block-ops";

polyfillDom();

const DOC = ["# 标题", "正文一段足够长的内容放在这里当基线", "正文二段", "", "- 甲", "- 乙"].join("\n");

/** 造一个"够用"的编辑器：真 EditorState + 记录 dispatch。 */
function mkEditor(doc = DOC) {
	// 装上 selectedLinesField / anchorLineField：多选可见性与「起」徽标靠它们，
	// 装上了才测得出"同步进去了 / 清空了"。
	let state = EditorState.create({ doc, extensions: [selectedLinesField, anchorLineField] });
	const dispatches: any[] = [];
	const cm: any = {
		get state() {
			return state;
		},
		dispatch(tr: any) {
			dispatches.push(tr);
			// 真实 CM6 一次事务可以同时改文档 / 选区 / 发 effect，这里照做；
			// 但假 state 没装 setHandleLine 那个 field，遇未处理的 effect 就退回"只应用文档/选区"。
			const spec: any = {};
			if (tr.changes) spec.changes = tr.changes;
			if (tr.selection) spec.selection = tr.selection;
			if (tr.effects) spec.effects = tr.effects;
			try {
				state = state.update(spec).state;
			} catch {
				delete spec.effects;
				state = state.update(spec).state;
			}
		},
		focus: jest.fn(),
	};
	const editor: any = {
		cm,
		getValue: () => state.doc.toString(),
		getSelection: () => "",
		replaceSelection: jest.fn(),
	};
	return { editor, cm, dispatches, text: () => state.doc.toString() };
}

function mkPlugin(over: Record<string, unknown> = {}) {
	return {
		settings: { blockOpsConfirmDelete: true, blockOpsSelectLimit: 200, ...over },
		app: { workspace: { getActiveFile: () => ({ path: "库/笔记.md" }) } },
	} as any;
}

function mkCtx(over: { editor?: any; target?: BlockTarget } = {}) {
	const { editor } = over.editor ? { editor: over.editor } : mkEditor();
	const plugin = mkPlugin();
	const index = buildBlockIndex(editor.getValue().split("\n"));
	const sel = getBlockSelection(plugin);
	const target: BlockTarget = over.target ?? { start: 1, end: 2, kind: "paragraph" };
	let actions: any[] = [];
	const refresh = (): void => {
		actions = buildBlockActions(ctx);
	};
	const ctx: any = { plugin, editor, cm: editor.cm, index, sel, target, refresh };
	actions = buildBlockActions(ctx);
	return { ctx, actions: () => actions, editor, sel, plugin };
}

afterEach(() => {
	closeBlockMenu();
	// 区间起点是模块级状态（动作条是单例），不清会串到下一个用例
	clearRangeStart();
	document.body.innerHTML = "";
});

describe("动作条装配", () => {
	it("十二个动作齐全，四组顺序 读 → 标 → 区间 → 改（首行缩进已撤，位置给区间）", () => {
		const { actions } = mkCtx();
		expect(actions().map((a) => a.id)).toEqual([
			"copy",
			"copy-link",
			"underline",
			"baseline",
			"highlight",
			"range-start",
			"range-end",
			"range-clear",
			"edit",
			"multi",
			"select-all",
			"delete",
		]);
		expect([...new Set(actions().map((a) => a.group))]).toEqual(["读", "标", "区间", "改"]);
	});

	it("「编辑块内容」默认可用；多选超过一块时置灰并写清原因（不静默失败）", () => {
		const { actions, sel, plugin, editor } = mkCtx();
		const single = actions().find((a) => a.id === "edit");
		expect(single?.group).toBe("改");
		expect(single?.disabled).toBe(false);

		// 开多选并选两块 → 一次只能编辑一块，必须置灰 + 说明
		const index = buildBlockIndex(editor.getValue().split("\n"));
		sel.setMultiSelectMode(true);
		sel.select(1, index);
		sel.select(4, index);
		const many = buildBlockActions({
			plugin,
			editor,
			cm: editor.cm,
			index,
			sel,
			target: { start: 1, end: 2, kind: "paragraph" },
		} as any).find((a) => a.id === "edit");
		expect(many?.disabled).toBe(true);
		expect(many?.title).toContain("一次只能编辑一块");
	});

	it("没装/没启用高亮块插件 → 「创建高亮块」置灰 + 写明原因（不是静默消失）", () => {
		const { actions } = mkCtx();
		const hl = actions().find((a) => a.id === "highlight");
		expect(hl).toBeTruthy();
		expect(hl?.disabled).toBe(true);
		expect(hl?.title).toContain("高亮块");
	});

	it("已是 Callout 的块 → 「创建高亮块」置灰并说明（套进去会坏）", () => {
		const doc = ["# 标题", "", "> [!note] 已有", "> 内容"].join("\n");
		const { editor } = mkEditor(doc);
		const plugin = mkPlugin();
		(plugin.app as any).plugins = { plugins: { "obsidian-highlight-blocks": {} } };
		// 命令也在（否则会先被"找不到命令"那一层拦下，测不到 Callout 这条分支）
		(plugin.app as any).commands = { findCommand: () => ({ id: "x" }) };
		const index = buildBlockIndex(doc.split("\n"));
		const start = 2;
		const ctx: any = {
			plugin,
			editor,
			cm: editor.cm,
			index,
			sel: getBlockSelection(plugin),
			target: { start, end: index.get(start)!.end, kind: index.get(start)!.kind },
			refresh: () => {},
		};
		const hl = buildBlockActions(ctx).find((a) => a.id === "highlight");
		expect(hl?.disabled).toBe(true);
		expect(hl?.title).toContain("Callout");
	});

	it("删除是 danger 且 keepOpen（第一下只是上膛）", () => {
		const { actions } = mkCtx();
		const del = actions().find((a) => a.id === "delete");
		expect(del?.danger).toBe(true);
		expect(del?.keepOpen).toBe(true);
	});

	it("多选按钮 keepOpen（点完还要接着点别的行）", () => {
		const { actions } = mkCtx();
		expect(actions().find((a) => a.id === "multi")?.keepOpen).toBe(true);
	});

	it("块太短时「标记为跨文档基线」置灰并写明原因", () => {
		const { editor } = mkEditor("短句");
		const { actions } = mkCtx({ editor, target: { start: 0, end: 0, kind: "paragraph" } });
		const b = actions().find((a) => a.id === "baseline");
		expect(b?.disabled).toBe(true);
		expect(b?.title).toContain("12");
	});
});

// 2026-11-01 用户：「大纲所在的块不能被当成正常的块编辑…块操作里不需要下划线和创建高亮块，
// 改成收藏标题和搜索当前标题」。标题块 = 大纲锚点，给它下划线/高亮块是有害的（见 block-actions 注释）。
describe("标题块（大纲锚点）换一套动作", () => {
	function headingActions(over: Record<string, unknown> = {}) {
		const { editor } = mkEditor();
		const plugin = mkPlugin();
		Object.assign(plugin.app, over);
		const index = buildBlockIndex(editor.getValue().split("\n"));
		const ctx: any = {
			plugin,
			editor,
			cm: editor.cm,
			index,
			sel: getBlockSelection(plugin),
			target: { start: 0, end: 0, kind: "heading" },
			refresh: () => {},
		};
		return buildBlockActions(ctx);
	}

	it("给「收藏标题 / 搜索当前标题」，不再给「添加下划线 / 创建高亮块」", () => {
		const ids = headingActions().map((a) => a.id);
		expect(ids).toContain("bookmark-heading");
		expect(ids).toContain("search-heading");
		expect(ids).not.toContain("underline");
		expect(ids).not.toContain("highlight");
	});

	it("正文段落照旧保留下划线 / 高亮块（只有标题这一种块换）", () => {
		const { actions } = mkCtx();
		const ids = actions().map((a) => a.id);
		expect(ids).toContain("underline");
		expect(ids).toContain("highlight");
		expect(ids).not.toContain("bookmark-heading");
	});

	it("没装「大纲」插件 → 只有「收藏」置灰并写清原因；「搜索」照旧可用（走原生搜索）", () => {
		const acts = headingActions();
		const bookmark = acts.find((x) => x.id === "bookmark-heading");
		expect(bookmark?.disabled).toBe(true);
		expect(bookmark?.title).toContain("大纲");
		// 2026-11-01 改：搜索是 Obsidian 原生全局搜索，不该被别的插件装没装绑死
		const search = acts.find((x) => x.id === "search-heading");
		expect(search?.disabled).toBeFalsy();
		expect(search?.title).toContain("全局搜索");
	});

	it("标题块给「重命名标题」，不给「编辑块内容」（原生重命名替你守住 # 与行尾锚点）", () => {
		const ids = headingActions().map((a) => a.id);
		expect(ids).toContain("rename-heading");
		expect(ids).not.toContain("edit");
	});

	// 2026-11-11 用户要求：标题条去掉「跨文档基线」，换成「移动本节（含子树）」
	it("标题块不给「标记为跨文档基线」（基线是正文片段的概念，标题行常年凑不够字数）", () => {
		expect(headingActions().map((a) => a.id)).not.toContain("baseline");
	});

	it("标题块给「移动本节（含子树）」，排在「改」组（它改的是文档结构）", () => {
		const mv = headingActions().find((a) => a.id === "move-section");
		expect(mv).toBeTruthy();
		expect(mv?.group).toBe("改");
		expect(mv?.label).toContain("移动本节");
		expect(mv?.disabled).toBeFalsy();
	});

	it("已收藏 → 标签变成「取消收藏标题」（说清下一步会干什么）", () => {
		const unbookmarked = headingActions().find((x) => x.id === "bookmark-heading");
		expect(unbookmarked?.label).toBe("收藏标题");

		const bookmarked = headingActions({
			plugins: {
				plugins: {
					"heading-duplicate-detector": {
						settings: { bookmarksEnabled: true },
						toggleBookmarkAt: () => Promise.resolve(),
						isBookmarkedAt: () => true,
					},
				},
			},
		}).find((x) => x.id === "bookmark-heading");
		expect(bookmarked?.label).toBe("取消收藏标题");
		expect(bookmarked?.title).toContain("移除");
	});

	it("设置里关掉「删除二次确认」时，标题块仍然要点两下（删标题会把下面正文整段降级）", () => {
		const { editor } = mkEditor();
		const plugin = mkPlugin({ blockOpsConfirmDelete: false });
		const ctx: any = {
			plugin,
			editor,
			cm: editor.cm,
			index: buildBlockIndex(editor.getValue().split("\n")),
			sel: getBlockSelection(plugin),
			target: { start: 0, end: 0, kind: "heading" },
			refresh: () => {},
			armed: false,
		};
		const del = buildBlockActions(ctx).find((a) => a.id === "delete");
		expect(del?.label).toBe("删除块");
		expect(del?.keepOpen).toBe(true);
		expect(del?.title).toContain("标题块");
	});

	it("装了「大纲」但它在设置里关了收藏 → 收藏置灰并指向它的设置", () => {
		const acts = headingActions({
			plugins: {
				plugins: {
					"heading-duplicate-detector": {
						settings: { bookmarksEnabled: false },
						toggleBookmarkAt: () => Promise.resolve(),
					},
				},
			},
		});
		const a = acts.find((x) => x.id === "bookmark-heading");
		expect(a?.disabled).toBe(true);
		expect(a?.title).toContain("设置");
	});

	it("装了「大纲」且收藏开着 → 收藏可用", () => {
		const acts = headingActions({
			plugins: {
				plugins: {
					"heading-duplicate-detector": {
						settings: { bookmarksEnabled: true },
						toggleBookmarkAt: () => Promise.resolve(),
					},
				},
			},
		});
		expect(acts.find((x) => x.id === "bookmark-heading")?.disabled).toBe(false);
	});
});

describe("headingTextOfLine（标题行 → 纯标题，供搜索）", () => {
	it("去掉 # 前缀与行尾块 id", () => {
		expect(headingTextOfLine("## 读书笔记")).toBe("读书笔记");
		expect(headingTextOfLine("### 读书笔记 ^abc-1")).toBe("读书笔记");
		expect(headingTextOfLine("  # 一级")).toBe("一级");
	});
});

describe("多选：点行首 = 幂等加入（取消另走勾选框，2026-10-16 改契约）", () => {
	it("多选开启后激活另一个块 → 进选中集；**再激活同一块不会掉出**（一个手势只干一件事）", () => {
		const { ctx, editor, plugin, sel } = mkCtx();
		sel.setMultiSelectMode(true);
		sel.select(1);
		handleActivated(plugin, editor, { line: 4, end: 4, kind: "list" });
		expect(sel.count(ctx.index)).toBe(2);
		// 以前这里是 toggle（再点即取消），用户反馈"点同一块既会取消又弹条，搞不懂"
		handleActivated(plugin, editor, { line: 4, end: 4, kind: "list" });
		expect(sel.count(ctx.index)).toBe(2);
		expect(sel.isSelected(4)).toBe(true);
	});

	it("没开多选时激活块不动选中集（不许悄悄改状态）", () => {
		const { ctx, editor, plugin, sel } = mkCtx();
		handleActivated(plugin, editor, { line: 4, end: 4, kind: "list" });
		expect(sel.count(ctx.index)).toBe(0);
		expect(sel.multiSelectMode).toBe(false);
	});

	it("撞上限 → 选中集不变（只提示，不静默丢）", () => {
		const { editor } = mkEditor();
		const plugin = mkPlugin({ blockOpsSelectLimit: 1 });
		const sel = getBlockSelection(plugin);
		sel.setMultiSelectMode(true);
		sel.select(1);
		handleActivated(plugin, editor, { line: 4, end: 4, kind: "list" });
		expect(sel.count(buildBlockIndex(editor.getValue().split("\n")))).toBe(1);
	});
});

describe("多选可见性（2026-10-16 加：看得见选了哪些 + 当前在动哪一块）", () => {
	const menuText = (cls: string) => document.querySelector(cls)?.textContent ?? "";
	const selField = (editor: any) => editor.cm.state.field(selectedLinesField, false);

	it("标题说清「已选几块 · 当前第几块」，预览给出当前块行号与已选行", () => {
		const { editor } = mkEditor();
		const plugin = mkPlugin();
		const sel = getBlockSelection(plugin);
		sel.setMultiSelectMode(true);
		sel.select(0); // 第 1 行的标题
		handleActivated(plugin, editor, { line: 4, end: 4, kind: "list" }); // 点第 5 行的列表项
		expect(menuText(".vc-bmenu-title")).toBe("已选 2 块 · 当前第 2 块");
		const preview = menuText(".vc-bmenu-preview");
		expect(preview).toContain("行 5–5");
		expect(preview).toContain("已选行 1 / 5");
		// 结构信息必须在**内容之前**：预览是两行封顶，长块内容会挤掉后半截（实测 CSS line-clamp:2）
		expect(preview.indexOf("已选行 1 / 5")).toBeLessThan(preview.indexOf("- 甲"));
	});

	it("选中集同步进 CM6 —— 正文里才画得出已选的块", () => {
		const { editor } = mkEditor();
		const plugin = mkPlugin();
		const sel = getBlockSelection(plugin);
		sel.setMultiSelectMode(true);
		sel.select(0);
		openBlockMenuFor(plugin, editor, { start: 0, end: 0, kind: "heading" }, { mobile: true });
		expect(selField(editor)).toEqual([0]);
	});

	it("关掉多选 → 同步清空（正文里不留标记）", () => {
		const { editor } = mkEditor();
		const plugin = mkPlugin();
		const sel = getBlockSelection(plugin);
		sel.setMultiSelectMode(true);
		sel.select(0);
		openBlockMenuFor(plugin, editor, { start: 0, end: 0, kind: "heading" }, { mobile: true });
		sel.setMultiSelectMode(false); // 退出即清空选中
		openBlockMenuFor(plugin, editor, { start: 0, end: 0, kind: "heading" }, { mobile: true });
		expect(selField(editor)).toBeNull();
	});

	it("勾选框取消该块：移出选中集 + 同步 CM6 + 动作条仍开着并刷新标题", () => {
		const { editor } = mkEditor();
		const plugin = mkPlugin();
		const sel = getBlockSelection(plugin);
		sel.setMultiSelectMode(true);
		sel.select(0);
		handleActivated(plugin, editor, { line: 4, end: 4, kind: "list" }); // 选中集 = {0, 4}
		expect(menuText(".vc-bmenu-title")).toBe("已选 2 块 · 当前第 2 块");

		deselectBlockAt(plugin, editor, 4); // 点「第 5 行那块」行首的勾选框

		expect(sel.isSelected(4)).toBe(false);
		expect(sel.isSelected(0)).toBe(true);
		expect(selField(editor)).toEqual([0]); // 正文里的苔绿标记同步少一块
		expect(isBlockMenuOpen()).toBe(true); // 条子不关：用户通常要连着取消好几块
		// 当前块被取消了 → 标题如实说"不在选中集"（不谎报"第 1 块"）
		expect(menuText(".vc-bmenu-title")).toBe("已选 1 块 · 当前块不在选中集");
	});

	it("取消到一块不剩 → 标题退回块类型（不再显示「已选 N 块」）", () => {
		const { editor } = mkEditor();
		const plugin = mkPlugin();
		const sel = getBlockSelection(plugin);
		sel.setMultiSelectMode(true);
		sel.select(4);
		openBlockMenuFor(plugin, editor, { start: 4, end: 4, kind: "list" }, { mobile: true });
		expect(menuText(".vc-bmenu-title")).toBe("已选 1 块 · 当前第 1 块");
		deselectBlockAt(plugin, editor, 4);
		expect(selField(editor)).toBeNull();
		expect(menuText(".vc-bmenu-title")).toBe("列表项");
	});

	it("正文一改 → 清空选中集（行号已漂移，留着会指向别的块）", () => {
		const { editor } = mkEditor();
		const plugin = mkPlugin();
		const sel = getBlockSelection(plugin);
		sel.setMultiSelectMode(true);
		sel.select(1);
		handleDocChanged(plugin);
		expect(sel.count(buildBlockIndex(editor.getValue().split("\n")))).toBe(0);
		expect(sel.multiSelectMode).toBe(true); // 只清选中，不退出多选模式
	});
});

describe("创建高亮块：只提供文本范围，创建交给高亮块插件自己的命令", () => {
	/** 装假的高亮块插件：实例在 + 「创建高亮块」命令已注册。 */
	function withHighlight(plugin: any, opts: { command?: boolean } = {}): any {
		const hasCommand = opts.command !== false;
		plugin.app.plugins = { plugins: { "obsidian-highlight-blocks": {} }, manifests: {} };
		plugin.app.commands = {
			findCommand: (id: string) =>
				hasCommand && id === "obsidian-highlight-blocks:highlight-blocks-add"
					? { id }
					: undefined,
			executeCommandById: jest.fn(() => true),
		};
		return plugin;
	}

	it("把整块选上 → 调对方的创建命令；本插件**一个字符都不写**（格式是对方一份实现）", async () => {
		const { editor, dispatches } = mkEditor();
		const plugin = withHighlight(mkPlugin());
		const before = editor.getValue();
		await createHighlightBlock(plugin, editor, { start: 1, end: 1, kind: "paragraph" });
		expect(editor.getValue()).toBe(before); // 不再自己写 `> [!highlight…]`
		expect(dispatches.length).toBe(1); // 只发一次"选区"事务
		expect(dispatches[0].changes).toBeUndefined();
		expect(plugin.app.commands.executeCommandById).toHaveBeenCalledWith(
			"obsidian-highlight-blocks:highlight-blocks-add",
		);
	});

	it("选区正好是整块（对方按 editor.getSelection() 取内容）", async () => {
		const { editor } = mkEditor();
		const plugin = withHighlight(mkPlugin());
		await createHighlightBlock(plugin, editor, { start: 1, end: 2, kind: "paragraph" });
		const sel = editor.cm.state.selection.main;
		expect(editor.cm.state.sliceDoc(sel.from, sel.to)).toBe(
			"正文一段足够长的内容放在这里当基线\n正文二段",
		);
	});

	it("没装 / 没启用高亮块插件 → 不调命令、什么都不动（不静默失败）", async () => {
		const { editor, dispatches } = mkEditor();
		await createHighlightBlock(mkPlugin(), editor, { start: 1, end: 1, kind: "paragraph" });
		expect(dispatches.length).toBe(0);
	});

	it("对方的命令被隐藏（findCommand 查不到）→ 同样拒绝：executeCommandById 会静默什么都不做", async () => {
		const { editor, dispatches } = mkEditor();
		const plugin = withHighlight(mkPlugin(), { command: false });
		await createHighlightBlock(plugin, editor, { start: 1, end: 1, kind: "paragraph" });
		expect(plugin.app.commands.executeCommandById).not.toHaveBeenCalled();
		expect(dispatches.length).toBe(0);
	});

	it("空块 → 拒绝，连选区都不动（0 次 dispatch）", async () => {
		const { editor, dispatches } = mkEditor();
		const plugin = withHighlight(mkPlugin());
		await createHighlightBlock(plugin, editor, { start: 3, end: 3, kind: "paragraph" });
		expect(dispatches.length).toBe(0);
		expect(plugin.app.commands.executeCommandById).not.toHaveBeenCalled();
	});
});

describe("删除要点两下（移动端没有 confirm 弹窗）", () => {
	it("第一下只改文案为「确认删除？」，不动正文", () => {
		const { actions, editor } = mkCtx();
		const before = editor.getValue();
		actions().find((a) => a.id === "delete")?.run();
		expect(editor.getValue()).toBe(before);
		expect(actions().find((a) => a.id === "delete")?.label).toBe("确认删除？");
	});

	it("第二下才真删", () => {
		const { actions, editor } = mkCtx();
		actions().find((a) => a.id === "delete")?.run();
		actions().find((a) => a.id === "delete")?.run();
		expect(editor.getValue()).not.toContain("正文一段");
	});

	it("设置里关掉二次确认 → 一下就删（设置项必须真的生效）", () => {
		const { editor } = mkEditor();
		const plugin = mkPlugin({ blockOpsConfirmDelete: false });
		const index = buildBlockIndex(editor.getValue().split("\n"));
		let actions: any[] = [];
		const ctx: any = {
			plugin,
			editor,
			cm: editor.cm,
			index,
			sel: getBlockSelection(plugin),
			target: { start: 1, end: 2, kind: "paragraph" },
			armed: false,
			refresh: () => {
				actions = buildBlockActions(ctx);
			},
		};
		actions = buildBlockActions(ctx);
		const del = actions.find((a) => a.id === "delete");
		expect(del.keepOpen).toBe(false);
		del.run();
		expect(editor.getValue()).not.toContain("正文一段");
	});
});

describe("多选上限读设置（设置项必须真的生效）", () => {
	it("settings.blockOpsSelectLimit 决定上限", () => {
		expect(getBlockSelection(mkPlugin({ blockOpsSelectLimit: 3 })).limit).toBe(3);
	});

	it("设置改了 → 换一份新的选中集（否则改上限会看起来没生效）", () => {
		const plugin = mkPlugin({ blockOpsSelectLimit: 5 });
		const before = getBlockSelection(plugin);
		expect(before.limit).toBe(5);
		plugin.settings.blockOpsSelectLimit = 50;
		const after = getBlockSelection(plugin);
		expect(after.limit).toBe(50);
		expect(after).not.toBe(before);
	});
});

describe("删除走一次 dispatch（一步 Ctrl+Z）", () => {
	it("单块：一次 dispatch 改完，且不留空行", async () => {
		const { editor, dispatches, text } = mkEditor("甲\n乙\n丙\n");
		await deleteBlocks(mkPlugin(), editor, [{ start: 1, end: 1, kind: "paragraph" }], {
			skipConfirm: true,
		});
		expect(dispatches.length).toBe(1);
		expect(text()).toBe("甲\n丙\n");
	});

	it("批量：仍然只有一次 dispatch", async () => {
		const { editor, dispatches, text } = mkEditor("甲\n乙\n丙\n丁\n戊\n");
		await deleteBlocks(
			mkPlugin(),
			editor,
			[
				{ start: 1, end: 1, kind: "paragraph" },
				{ start: 3, end: 3, kind: "paragraph" },
			],
			{ skipConfirm: true },
		);
		expect(dispatches.length).toBe(1);
		expect(text()).toBe("甲\n丙\n戊\n");
	});
});

describe("下划线：无选区包整块，且保留行尾锚点", () => {
	it("整块被 <u> 包住，锚点没被吃掉", () => {
		const { editor, text } = mkEditor("段落首行\n段落末行 ^sb-abc123\n");
		toggleBlockUnderline(editor, { start: 0, end: 1, kind: "paragraph" });
		const out = text();
		expect(out).toBe("<u>段落首行\n段落末行 ^sb-abc123</u>\n");
	});

	it("整块已包过时再点一次 → 去掉标签（toggle 语义）", () => {
		const { editor, text } = mkEditor("<u>甲\n乙</u>\n");
		toggleBlockUnderline(editor, { start: 0, end: 1, kind: "paragraph" });
		expect(text()).toBe("甲\n乙\n");
	});
});

describe("选中集接线", () => {
	it("同一个插件拿到同一份选中集（跨调用不丢）", () => {
		const plugin = mkPlugin();
		expect(getBlockSelection(plugin)).toBe(getBlockSelection(plugin));
	});

	it("开多选后按钮变「已选 N 块」，关掉则清空", () => {
		const { actions, sel, ctx } = mkCtx();
		actions().find((a) => a.id === "multi")?.run();
		expect(sel.multiSelectMode).toBe(true);
		expect(actions().find((a) => a.id === "multi")?.on).toBe(true);
		expect(sel.count(ctx.index)).toBeGreaterThan(0);
		actions().find((a) => a.id === "multi")?.run();
		expect(sel.multiSelectMode).toBe(false);
		expect(sel.count(ctx.index)).toBe(0);
	});
});

describe("打开动作条", () => {
	it("桌面：弹出并带标题（块形态中文名）", () => {
		const { editor } = mkEditor();
		openBlockMenuFor(mkPlugin(), editor, { start: 0, end: 0, kind: "heading" }, {
			x: 10,
			y: 10,
			mobile: false,
		});
		expect(isBlockMenuOpen()).toBe(true);
		expect(document.querySelector(".vc-bmenu-title")?.textContent).toBe(kindLabel("heading"));
	});

	it("移动端：贴底形态（is-mobile + 遮罩）", () => {
		const { editor } = mkEditor();
		openBlockMenuFor(mkPlugin(), editor, { start: 0, end: 0, kind: "heading" }, {
			mobile: true,
		});
		expect(document.querySelector(".vc-bmenu")?.classList.contains("is-mobile")).toBe(true);
	});
});

describe("区间选择：三颗按钮（设为起点 / 选到这块 / 清除起点，2026-11-05 三改）", () => {
	/** 在"某一块上开条"：同一份选中集，换一个 target 重新装配动作条。 */
	const at = (plugin: any, editor: any, start: number, sel: any) => {
		const index = buildBlockIndex(editor.getValue().split("\n"));
		let acts: any[] = [];
		const ctx: any = {
			plugin,
			editor,
			cm: editor.cm,
			index,
			sel,
			target: { start, end: start, kind: "paragraph" },
			refresh: () => {
				acts = buildBlockActions(ctx);
			},
		};
		acts = buildBlockActions(ctx);
		return { ctx, acts: () => acts };
	};
	const find = (acts: () => any[], id: string) => acts().find((a: any) => a.id === id);

	it("设为起点 → 在另一块上「选到这块」= 两端与中间全部块", () => {
		const { editor } = mkEditor();
		const plugin = mkPlugin();
		const sel = getBlockSelection(plugin);
		const a1 = at(plugin, editor, 1, sel); // 在起点块上开条
		find(a1.acts, "range-start")?.run();
		expect(sel.multiSelectMode).toBe(true);
		expect(sel.isSelected(1)).toBe(true);

		const a4 = at(plugin, editor, 4, sel); // 在终点块上开条
		expect(find(a4.acts, "range-end")?.disabled).toBe(false);
		find(a4.acts, "range-end")?.run();
		expect(sel.isSelected(1)).toBe(true);
		expect(sel.isSelected(4)).toBe(true);
		// 1（段落起点）/ 4（列表项）—— 中间的空行不是块起点，不算
		expect(sel.count(buildBlockIndex(editor.getValue().split("\n")))).toBe(2);
	});

	it("没有起点时「选到这块」置灰并说清怎么设起点", () => {
		const { actions } = mkCtx();
		const end = actions().find((a) => a.id === "range-end");
		expect(end?.disabled).toBe(true);
		expect(end?.title).toContain("设为起点");
	});

	it("「清除起点」后两颗按钮回到不可用，已选中的块保留", () => {
		const { actions, sel, ctx } = mkCtx();
		actions().find((a) => a.id === "range-start")?.run();
		actions().find((a) => a.id === "range-clear")?.run();
		expect(actions().find((a) => a.id === "range-end")?.disabled).toBe(true);
		expect(actions().find((a) => a.id === "range-clear")?.disabled).toBe(true);
		expect(sel.count(ctx.index)).toBe(1);
	});

	it("设为起点不会清掉已选中的其它块（只加进来 + 记起点）", () => {
		const { actions, sel, ctx } = mkCtx();
		sel.setMultiSelectMode(true);
		sel.select(4);
		actions().find((a) => a.id === "range-start")?.run(); // 当前块 1
		expect(sel.isSelected(4)).toBe(true);
		expect(sel.count(ctx.index)).toBe(2);
	});

	it("起点不会被后续普通点击刷走（回归：这正是最初「起点被刷新」的根因）", () => {
		const { actions, sel, ctx, plugin, editor } = mkCtx();
		actions().find((a) => a.id === "range-start")?.run(); // 起点 = 1
		handleActivated(plugin, editor, { line: 4, end: 4, kind: "list" }); // 普通点另一块 = 追加
		expect(sel.isSelected(4)).toBe(true);
		openBlockMenuFor(plugin, editor, { start: 4, end: 4, kind: "list" }, { mobile: false });
		expect(editor.cm.state.field(anchorLineField, false)).toBe(1); // 「起」仍在第 1 块
		expect(ctx.index.get(1)).toBeTruthy();
	});

	it("桌面 shift+点手柄 → 从显式起点连选到该块（优先 rangeStart，不再看 anchor）", () => {
		const { plugin, editor, sel, ctx, actions } = mkCtx();
		actions().find((a) => a.id === "range-start")?.run(); // 显式起点 = 1
		sel.select(0); // 多选里又点了标题（会把 anchor 挪到 0，但不该影响区间起点）
		handleRangeActivated(plugin, editor, { line: 4, end: 4, kind: "list" });
		expect(sel.isSelected(1)).toBe(true);
		expect(sel.isSelected(4)).toBe(true);
		expect(sel.isSelected(0)).toBe(true);
		expect(sel.count(ctx.index)).toBe(3);
	});

	it("非多选态下的区间手势 → 退化为普通激活：不凭空改选中集", () => {
		const { plugin, editor, sel, ctx } = mkCtx();
		handleRangeActivated(plugin, editor, { line: 4, end: 4, kind: "list" });
		expect(sel.count(ctx.index)).toBe(0);
		expect(isBlockMenuOpen()).toBe(true);
	});

	it("区间起点同步进 CM6（起点块的勾选框要显示「起」）", () => {
		const { plugin, editor, actions } = mkCtx();
		actions().find((a) => a.id === "range-start")?.run(); // 起点 = 1
		openBlockMenuFor(plugin, editor, { start: 4, end: 4, kind: "list" }, { mobile: true });
		expect(editor.cm.state.field(anchorLineField, false)).toBe(1);
	});

	it("点块手柄不算「点外」：上膛状态不会被菜单关闭抹掉（2026-11-05 修）", async () => {
		const { plugin, editor } = mkCtx();
		// 先放掉前面用例遗留的 0ms 定时器（例如 handleDocChanged 的"延迟关条"）——
		// 否则它会挑在本用例 await 的空档里把条子关掉，看起来像"手柄点外关闭"没生效。
		await new Promise((r) => setTimeout(r, 0));
		openBlockMenuFor(plugin, editor, { start: 1, end: 2, kind: "paragraph" }, { mobile: false });
		expect(isBlockMenuOpen()).toBe(true); // 打开成功
		// "点外关闭"监听推迟到下一轮才挂（见 block-menu.ts 的 setTimeout）
		await new Promise((r) => setTimeout(r, 0));
		expect(isBlockMenuOpen()).toBe(true); // 挂监听本身不该关条
		const handle = document.createElement("span");
		handle.className = "vc-bh-handle";
		document.body.appendChild(handle);
		handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		expect(isBlockMenuOpen()).toBe(true);
		// 普通正文点击仍然关条（= 退出区间流程）
		handle.remove();
		document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		expect(isBlockMenuOpen()).toBe(false);
	});
});

describe("全选本篇（模式位，2026-10-20）", () => {
	it("块数没超上限 → 进全选模式；再点取消", () => {
		const { actions, sel, ctx } = mkCtx();
		actions().find((a) => a.id === "select-all")?.run();
		expect(sel.allMode).toBe(true);
		expect(sel.count(ctx.index)).toBe(ctx.index.size);
		actions().find((a) => a.id === "select-all")?.run();
		expect(sel.allMode).toBe(false);
	});

	it("超上限 → 拒绝（提示改用区间分批，不静默选中几千块）", () => {
		// 空行分隔才是三个块（连续几行会被并成同一段）
		const doc = ["甲", "", "乙", "", "丙"].join("\n");
		const { editor } = mkEditor(doc);
		const plugin = mkPlugin({ blockOpsSelectLimit: 2 });
		const index = buildBlockIndex(doc.split("\n"));
		let actions: any[] = [];
		const ctx: any = {
			plugin,
			editor,
			cm: editor.cm,
			index,
			sel: getBlockSelection(plugin),
			target: { start: 0, end: 0, kind: "paragraph" },
			refresh: () => {
				actions = buildBlockActions(ctx);
			},
		};
		actions = buildBlockActions(ctx);
		actions.find((a) => a.id === "select-all")?.run();
		expect(getBlockSelection(plugin).allMode).toBe(false);
	});
});

