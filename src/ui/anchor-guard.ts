// 锚点保护：防止「回车 / 退格 / 删除」把段尾的 `^id` 弄丢或挪错块。
// ------------------------------------------------------------------
// 抄自 a-outline（Batapha/a-outline）的「块 id 保护」，它是用户 2026-10-09
// 「害怕删除基准片段的块链接」的正解 —— 锚点一丢，所有指向它的引用都会失效。
//
// 处理三种按键（与 a-outline 一致）：
//   · Enter：光标在锚点**之前**时先挪到行尾，否则回车会把锚点甩到新行（锚点归到下一个块）
//   · Backspace（行首）：合并上一行时，锚点会跑到段落中间 → 先摘锚点、合并、再补到行尾
//   · Delete（行尾）：把下一行并上来同理
//
// 只动**我们自己这类锚点**所在的行；普通行一律 return false 交给默认行为。
import { EditorView, keymap } from "@codemirror/view";
import { Prec, type Extension } from "@codemirror/state";

/** 段尾锚点：`正文 ^id`（与 core/block-ref 的 ANCHOR_END_RE 同口径）。 */
const ANCHOR_END_RE = /(?:^|\s)\^([A-Za-z0-9_-]+)\s*$/;

/** 该行锚点文本的起始下标（没有则 -1）。 */
function anchorStartIn(line: string): number {
	const m = ANCHOR_END_RE.exec(line);
	if (!m) return -1;
	// m[0] 可能带前导空格，锚点文本从 `^` 开始
	return m.index + (m[0].length - m[0].trimStart().length);
}

/** 回车：锚点在光标之后时，先把光标送回行尾，再让默认回车生效。 */
function onEnter(view: EditorView): boolean {
	const s = view.state.selection.main;
	if (!s.empty) return false;
	const line = view.state.doc.lineAt(s.head);
	const as = anchorStartIn(line.text);
	if (as < 0) return false;
	if (s.head >= as) return false; // 已在锚点处或之后 → 正常回车（锚点留在原段）
	view.dispatch({ selection: { anchor: line.to } });
	return false; // 继续走默认回车
}

/**
 * 合并两行并**把锚点补回行尾**（一次 dispatch，保证只有一步撤销）。
 * @param firstFrom  第一行起始 offset
 * @param firstText  第一行原文（含锚点）
 * @param secondFrom 第二行起始 offset（合并时删掉两者之间的换行）
 */
function joinKeepingAnchor(
	view: EditorView,
	firstFrom: number,
	firstText: string,
	secondFrom: number,
): boolean {
	const as = anchorStartIn(firstText);
	if (as < 0) return false;
	const anchorText = firstText.slice(as).trim();
	const body = firstText.slice(0, as).replace(/[ \t]+$/, "");
	const doc = view.state.doc;
	const secondLine = doc.lineAt(secondFrom);
	const firstEnd = firstFrom + firstText.length;
	// 三段改动按 offset 升序、互不重叠：
	//   ① 删掉锚点 ② 删掉换行（合并）③ 在合并后的行尾补回锚点
	view.dispatch({
		changes: [
			{ from: firstFrom + as, to: firstEnd, insert: "" },
			{ from: firstEnd, to: secondFrom, insert: "" },
			{ from: secondFrom + secondLine.text.length, insert: ` ${anchorText}` },
		],
		selection: { anchor: firstFrom + body.length },
	});
	return true;
}

/** Backspace（在行首）：吃掉上一行的换行 → 上一行若有锚点，合并后补回行尾。 */
function onBackspace(view: EditorView): boolean {
	const s = view.state.selection.main;
	if (!s.empty) return false;
	const line = view.state.doc.lineAt(s.head);
	if (s.head !== line.from || line.number <= 1) return false;
	const prev = view.state.doc.line(line.number - 1);
	if (anchorStartIn(prev.text) < 0) return false;
	return joinKeepingAnchor(view, prev.from, prev.text, line.from);
}

/** Delete（在行尾）：把下一行并上来 → 当前行若有锚点，合并后补回行尾。 */
function onDelete(view: EditorView): boolean {
	const s = view.state.selection.main;
	if (!s.empty) return false;
	const line = view.state.doc.lineAt(s.head);
	if (s.head !== line.to || line.number >= view.state.doc.lines) return false;
	if (anchorStartIn(line.text) < 0) return false;
	const next = view.state.doc.line(line.number + 1);
	return joinKeepingAnchor(view, line.from, line.text, next.from);
}

/** 注册到 registerEditorExtension 的扩展（最高优先级，抢在默认按键之前）。 */
export function anchorGuardExtension(): Extension[] {
	return [
		Prec.highest(
			keymap.of([
				{ key: "Enter", run: onEnter },
				{ key: "Backspace", run: onBackspace },
				{ key: "Delete", run: onDelete },
			]),
		),
	];
}
