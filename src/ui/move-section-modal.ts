/**
 * 「移动本节（含子树）」的选择目标弹窗 + 执行。
 *
 * 交互上限刻意做小：只允许「移动到另一个标题的子树末尾」，
 * 不做拖拽、不做跨文件移动 —— 跨文件会牵扯链接、书签、锚点，
 * 那是另一个量级的工程，不适合塞进块动作条。
 *
 * 落盘纪律与块删除 / 块编辑同一套：
 *   · 一次 dispatch（`state.update` 同时带 changes + 选区）→ Ctrl+Z 一步撤销；
 *   · 弹窗开着时正文可能被别处改过，选中后**重读正文再核一次**，坐标漂了就放弃并提示。
 */
import { App, Notice, SuggestModal } from "obsidian";
import type { Editor } from "obsidian";
import type { EditorView } from "@codemirror/view";
import {
	buildMovePlan,
	headingLevelOf,
	sectionEndLine,
	subtreeEndLine,
} from "../core/move-section-plan";

interface HeadingPick {
	line: number;
	level: number;
	text: string;
	/** 这一条连同子树共几行（让用户知道会搬走多少东西） */
	span: number;
}

function headingText(line: string): string {
	return (line ?? "").replace(/^#{1,6}\s+/, "").trim();
}

class MoveSectionModal extends SuggestModal<HeadingPick> {
	constructor(
		app: App,
		private readonly items: HeadingPick[],
		private readonly onPick: (line: number) => void,
	) {
		super(app);
		this.setPlaceholder("移动到哪个标题的末尾？输入标题片段筛选");
	}

	getSuggestions(query: string): HeadingPick[] {
		const q = (query ?? "").trim().toLowerCase();
		if (!q) return this.items;
		return this.items.filter((i) => i.text.toLowerCase().includes(q));
	}

	renderSuggestion(item: HeadingPick, el: HTMLElement): void {
		el.addClass("vc-move-section-item");
		const row = el.createDiv({ cls: "vc-move-section-row" });
		// 层级缩进**用 padding 不用空格**：空格宽度随字体变，窄屏会挤成一团
		row.style.setProperty("padding-left", `${Math.max(0, item.level - 1) * 12}px`);
		row.createSpan({ cls: "vc-move-section-lv", text: `H${item.level}` });
		row.createSpan({ cls: "vc-move-section-title", text: item.text });
		row.createSpan({
			cls: "vc-move-section-span",
			text: item.span > 1 ? `${item.span} 行` : "仅标题",
		});
	}

	onChooseSuggestion(item: HeadingPick): void {
		this.onPick(item.line);
	}
}

function cmOf(editor: Editor): EditorView | null {
	return ((editor as unknown as { cm?: EditorView }).cm ?? null) as EditorView | null;
}

/**
 * 打开「移动本节」选择器。
 * @param line 当前标题的 0 基行号
 */
export function moveCurrentSection(app: App, editor: Editor, line: number): void {
	const lines = editor.getValue().split("\n");
	const headingLine = lines[line] ?? "";
	if (headingLevelOf(headingLine) === 0) {
		new Notice("这一行不是标题，无法按「本节」移动");
		return;
	}

	// 本节自身 + 它的子树不能当目标：搬进自己内部 = 内容全丢
	const sectionEnd = sectionEndLine(lines, line);
	const options: HeadingPick[] = [];
	for (let i = 0; i < lines.length; i++) {
		const lv = headingLevelOf(lines[i]);
		if (!lv) continue;
		if (i >= line && i < sectionEnd) continue;
		options.push({
			line: i,
			level: lv,
			text: headingText(lines[i]),
			span: subtreeEndLine(lines, i) - i,
		});
	}

	if (options.length === 0) {
		new Notice("这篇里没有别的标题可作为目标");
		return;
	}

	new MoveSectionModal(app, options, (targetLine) => {
		// 弹窗开着时正文可能被同步 / 另一个窗口改过 → 重核坐标，不对就放弃
		const fresh = editor.getValue().split("\n");
		if ((fresh[line] ?? "") !== headingLine) {
			new Notice("正文在选目标期间被改动了，这次没有移动 —— 请重新打开动作条");
			return;
		}
		const plan = buildMovePlan(editor.getValue(), line, targetLine);
		if (!plan) {
			new Notice("不能移动到本节自己的子树里，或目标位置没有实际变化");
			return;
		}
		const cm = cmOf(editor);
		if (!cm) {
			new Notice("取不到编辑器，移动失败");
			return;
		}
		// 单次事务：正文 + 光标（落在搬到的新位置）一起提交，Ctrl+Z 一步撤销
		cm.dispatch(
			cm.state.update({
				changes: plan.changes,
				selection: { anchor: plan.movedStart },
				scrollIntoView: true,
			}),
		);
		cm.focus();
		new Notice("已移动本节（Ctrl+Z 可撤销）");
	}).open();
}
