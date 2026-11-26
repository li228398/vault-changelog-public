// 半自动阅读进度标记：在笔记正文插入可见「阅读到」任务行（类书签），
// 由插件根据【当前光标位置】计算行号与文档总行数得出 10 步进的百分制进度，
// 并回写到 YAML 的 `阅读进度` 字段。
//
// 设计铁律（数据一致性，2026-09-05 修正）：
//  - 【光标位置】才是「读到哪」的权威来源；标记行只是把该位置以「行号 + 百分比」形式固化到正文。
//  - 进度百分比直接由 (光标行号+1)/总行数 计算，绝不再用「标记行的物理位置」反推
//    （旧实现在文末插入标记 → 永远 100%，且首次运行恒为 100%，写入错误的 `阅读进度`）。
//  - YAML `阅读进度` 字段只是镜像，与正文标记行的百分比保持一致。
//  - 回写复用 reading-status 约定的安全字段（阅读进度 / 阅读状态），不碰用户私有属性。
//  - 【行号是快照，标记行的物理位置才是真相】（2026-11-01）：标记里记的行号会随文档编辑过时，
//    所以「跳回去」用物理行；「读了几成」用物理行重算（命令：校准阅读进度）。
//  - 【改正文走一次 CM6 事务，不用 setValue】（2026-11-01）：setValue 会清空撤销栈 + 重建整篇，
//    视口跟着乱跳（用户原话：「插入阅读进度会突然跳动，导致我之前看的文档位置找不到」）。
//
// 性能：纯命令驱动（仅命令触发），无轮询/索引。

import { Editor, MarkdownView, Notice, TFile } from "obsidian";
import type VaultChangelog from "../main";
import { swallow } from '../core/swallow'

/** 标记行正则：捕获「阅读到」后记录的行号（`- 📖 阅读到：30（30%）`）。行号 1-based 显示，0-based 计算。 */
const MARK_RE = /📖\s*阅读到[:：]\s*(\d+)/;

/** 标记形态：callout=醒目可折叠块 / list=普通列表项 / heading=二级标题（进大纲可点击跳转）。 */
export type ReadingMarkStyle = "callout" | "list" | "heading";

/** 各形态的标记行前缀。
 * 三种形态对行号/进度计算无影响（光标位置是权威来源、行号固化在标记文本里）；
 * 且所有解析点（MARK_RE / progressFromMark / readingLineFromMarks）均按「行内包含」匹配、不锚定行首，
 * 故三种形态互相兼容（任意形态的旧标记都能被识别、跳转、解析进度）。 */
const MARK_PREFIX: Record<ReadingMarkStyle, string> = {
	callout: "> [!note] 📖 阅读到：",
	list: "- 📖 阅读到：",
	heading: "## 📖 阅读到：",
};

/** 10 步进取整（百分制）：23→20，27→30，95→100。 */
export function snapPct(pct: number): number {
	let v = Math.round(pct / 10) * 10;
	// Math.max/min 同时把 -0 归一为 0（避免 `if (v < 0)` 漏掉 -0）
	v = Math.max(0, Math.min(100, v));
	return v;
}

/** 由光标行（0-based）与总行数推导本次标记：返回百分比、1-based 阅读行号、完整标记行文本。纯函数便于测试。
 * style 决定标记形态（callout/list/heading），默认 callout。 */
export function buildReadingMark(
	cursorLine0: number,
	totalLines: number,
	style: ReadingMarkStyle = "callout",
): { pct: number; readingLine1: number; mark: string } {
	const readingLine1 = cursorLine0 + 1;
	const pct = snapPct((readingLine1 / totalLines) * 100);
	return { pct, readingLine1, mark: `${MARK_PREFIX[style]}${readingLine1}（${pct}%）` };
}

/** 从正文提取「最远阅读行号」（0-based）= 所有标记里记录的阅读行号最大值；无标记返回 -1。供「跳到上次阅读位置」使用。 */
export function readingLineFromMarks(text: string): number {
	let max = -1;
	const re = new RegExp(MARK_RE.source, "g");
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		const n = parseInt(m[1], 10);
		if (!isNaN(n) && n - 1 > max) max = n - 1;
	}
	return max;
}

/** 在【光标行】就地插入阅读标记（替换全部旧标记），返回新行数组与标记所在行号（0-based）。
 * 纯函数便于测试：先移除所有旧标记，再在「过滤掉旧标记后的光标行」插入；
 * 因光标上方的标记被移除会产生行偏移，需按其数量补偿插入位置，使标记落在光标处而非文末。 */
export function insertReadingMarkAt(
	lines: string[],
	mark: string,
	cursorLine0: number,
): { lines: string[]; markerLine: number } {
	const filtered = lines.filter((l) => !MARK_RE.test(l));
	let removedAbove = 0;
	for (let i = 0; i < cursorLine0 && i < lines.length; i++) {
		if (MARK_RE.test(lines[i])) removedAbove++;
	}
	const at = Math.max(0, Math.min(filtered.length, cursorLine0 - removedAbove));
	filtered.splice(at, 0, mark);
	return { lines: filtered, markerLine: at };
}

/** 标记里的百分比（`（30%）`）。 */
const MARK_PCT_RE = /（(\d+)%）|\((\d+)%\)/;

/** 一条阅读标记的两个坐标：**物理行**（它现在在文档第几行）与**记录行**（写它时读到第几行）。 */
export interface ReadingMarkInfo {
	/** 物理行号（0-based）—— 标记行此刻在文档里的真实位置。 */
	line: number;
	/** 标记文本里记下的行号（1-based）—— 写它那一刻的读数，文档改过就会过时。 */
	recordedLine1: number;
	/** 标记文本里记下的百分比；老格式没写就是 -1。 */
	pct: number;
}

/**
 * 找到「最权威」的那条阅读标记：记录行号最大的那条。
 *
 * 为什么要分开「物理行」与「记录行」：行号是**写标记那一刻的快照**，
 * 之后用户在标记上方插入/删除行，快照就过时了；而标记行本身**永远在它真正的位子上**。
 * 所以「跳回去看」必须用物理行，只有展示"你读到第几行"才用记录行。
 */
export function findReadingMark(text: string): ReadingMarkInfo | null {
	const lines = text.split("\n");
	let best: ReadingMarkInfo | null = null;
	for (let i = 0; i < lines.length; i++) {
		const m = MARK_RE.exec(lines[i]);
		if (!m) continue;
		const recorded = parseInt(m[1], 10);
		if (isNaN(recorded)) continue;
		if (best && recorded <= best.recordedLine1) continue;
		const p = MARK_PCT_RE.exec(lines[i]);
		const pct = p ? parseInt(p[1] ?? p[2], 10) : -1;
		best = { line: i, recordedLine1: recorded, pct: isNaN(pct) ? -1 : pct };
	}
	return best;
}

/** 从标记行反推它的形态（三种形态前缀不同，改写时要保形）。 */
export function styleOfMarkLine(line: string): ReadingMarkStyle {
	if (/^\s*##\s*📖/.test(line)) return "heading";
	if (/^\s*>\s*\[!/.test(line)) return "callout";
	if (/^\s*[-*+]\s*📖/.test(line)) return "list";
	return "callout";
}

/** 一次正文改动（offset 基于**改动前**的原文）。 */
export interface MarkChange {
	from: number;
	to: number;
	insert: string;
}

/**
 * 「删掉全部旧标记 + 在光标行插入新标记」编译成**一次 CM6 事务的 changes**。
 *
 * 为什么不再用 `editor.setValue(全文)`：setValue 是"整篇重建" ——
 *  · 清空撤销栈（Ctrl+Z 直接丢整篇内容，严重）；
 *  · 编辑器重排整篇，滚动位置与光标跟着乱跳（用户 2026-11-01：「插入阅读进度会突然跳动，
 *    导致我之前看的文档位置找不到」）。
 * 一次事务里删旧插新 = **一步撤销** + 不重建文档，视口自己不会动。
 *
 * 与 `insertReadingMarkAt`（按行数组的版本）互为等价实现，单测里对同一批样例比文本相等。
 */
export function planReadingMarkEdit(
	doc: string,
	mark: string,
	cursorLine0: number,
): { changes: MarkChange[]; markerLine: number } {
	const lines = doc.split("\n");
	const starts: number[] = [];
	let off = 0;
	for (const l of lines) {
		starts.push(off);
		off += l.length + 1; // +1 = 换行符
	}
	const cl = Math.max(0, Math.min(Math.max(0, lines.length - 1), cursorLine0));
	const changes: MarkChange[] = [];
	let removedAbove = 0;
	const cursorIsMark = MARK_RE.test(lines[cl] ?? "");
	for (let i = 0; i < lines.length; i++) {
		if (!MARK_RE.test(lines[i])) continue;
		if (i < cl) removedAbove++;
		if (i === cl) {
			// 光标行本身就是旧标记 → 直接替换行内容，不额外插入（同位置插入+删除是重叠改动，CM6 会拒）
			changes.push({ from: starts[i], to: starts[i] + lines[i].length, insert: mark });
			continue;
		}
		const isLast = i === lines.length - 1;
		changes.push({
			// 整行删除必须连行尾换行一起吃掉；末行没有换行 → 改成吃**前一个**换行，否则留空行
			from: isLast ? Math.max(0, starts[i] - 1) : starts[i],
			to: isLast ? starts[i] + lines[i].length : starts[i] + lines[i].length + 1,
			insert: "",
		});
	}
	if (!cursorIsMark) changes.push({ from: starts[cl], to: starts[cl], insert: `${mark}\n` });
	changes.sort((a, b) => a.from - b.from || a.to - b.to);
	return { changes, markerLine: cl - removedAbove };
}

/** CM6 视图的最小面（只用到滚动容器与一次 dispatch）。 */
interface CmLike {
	scrollDOM?: HTMLElement;
	dispatch: (spec: unknown) => void;
}

/** 取 CM6 视图（Obsidian 的 Editor 在运行时带 `cm`）。 */
function cmOf(editor: Editor): CmLike | null {
	return (editor as unknown as { cm?: CmLike }).cm ?? null;
}

/** 视口快照：元素引用 + 当前滚动量。 */
interface Viewport {
	el: HTMLElement;
	top: number;
	left: number;
}

function captureViewport(editor: Editor): Viewport | null {
	const el = cmOf(editor)?.scrollDOM;
	if (!el) return null;
	return { el, top: el.scrollTop, left: el.scrollLeft };
}

/**
 * 把视口拉回原处。
 *
 * 为什么需要：正文改完还要回写 YAML，Obsidian 会把文件重载一次，滚动位置随之掉回顶部
 * —— 用户看到的就是「插了个进度，页面突然跳到别的地方」（2026-11-01）。
 * 重载是异步的，只拉一次会被它盖掉，所以立刻 / 下一帧 / 80ms 各拉一次。
 */
function restoreViewport(v: Viewport | null): void {
	if (!v) return;
	const apply = (): void => {
		try {
			v.el.scrollTop = v.top;
			v.el.scrollLeft = v.left;
		} catch (e) {
		  /* 视图已销毁 */
		  swallow('commands/mark-progress:silent', e)
		}
	};
	apply();
	if (typeof requestAnimationFrame === "function") requestAnimationFrame(apply);
	setTimeout(apply, 80);
}

/** 命令：在当前光标处记录「阅读到」进度（以光标为准），并自动计算/回写进度。 */
export function markReadingProgress(plugin: VaultChangelog): void {
	const view = plugin.app.workspace.getActiveViewOfType(MarkdownView);
	const editor = view?.editor ?? null;
	const file = view?.file ?? null;
	if (!view || !file || !editor) {
		new Notice("请先打开一个 Markdown 文件");
		return;
	}
	void (async () => {
		try {
			const cl = editor.getCursor().line; // 0-based 当前阅读行（权威来源）
			const lines = editor.getValue().split("\n");
			const total = lines.length;
			if (total === 0) {
				new Notice("空文件，无法标记阅读进度");
				return;
			}
			const style: ReadingMarkStyle = plugin.settings.readingMarkStyle ?? "callout";
			const { pct, readingLine1, mark } = buildReadingMark(cl, total, style);
			const keep = captureViewport(editor);
			const cm = cmOf(editor);
			if (cm) {
				// 一次事务：删旧标记 + 插新标记。不重建文档 → 撤销栈保留、视口自己不动。
				const { changes, markerLine } = planReadingMarkEdit(editor.getValue(), mark, cl);
				if (changes.length) cm.dispatch({ changes });
				editor.setCursor({ line: markerLine, ch: mark.length });
			} else {
				// 兜底：拿不到 CM6 视图（理论上不会）时退回按行改写
				const { lines: newLines, markerLine } = insertReadingMarkAt(lines, mark, cl);
				editor.setValue(newLines.join("\n"));
				editor.setCursor({ line: markerLine, ch: mark.length });
			}
			restoreViewport(keep);
			// 先把带标记的正文落盘，再回写 YAML（避免“编辑器未保存→读盘不一致 / 标记被覆盖丢失”）。
			await view.save();
			await plugin.app.fileManager.processFrontMatter(file, (fm) => {
				fm["阅读进度"] = String(pct);
				// 仅在非已读态时置为在读，避免覆盖"已读"标记。
				if (fm["阅读状态"] !== "已读") fm["阅读状态"] = "在读";
			});
			// YAML 回写会重载文件：光标与滚动都可能被重置 → 把视口和光标都放回去。
			const after = editor.getValue().split("\n");
			const idx = after.findIndex((l) => MARK_RE.test(l));
			if (idx >= 0) editor.setCursor({ line: idx, ch: after[idx].length });
			restoreViewport(keep);
			new Notice(`已标记阅读进度 ${pct}%（第 ${readingLine1} 行 / 共 ${total} 行）`);
			plugin.readingProfileRefresh?.();
		} catch (e) {
			new Notice(`标记阅读进度失败：${e instanceof Error ? e.message : String(e)}`);
			console.error("[mark-progress] markReadingProgress 失败：", e);
		}
	})();
}

/**
 * 命令：跳到上次阅读位置。
 *
 * 用**标记行的物理行号**，不是标记里记着的那个数字 —— 后者是写标记那一刻的快照，
 * 用户在标记上方插/删过行就作废了，照着它跳会落到别的内容上。
 */
export function jumpToLastRead(plugin: VaultChangelog): void {
	const view = plugin.app.workspace.getActiveViewOfType(MarkdownView);
	const editor = view?.editor ?? null;
	const file = view?.file ?? null;
	if (!file || !editor) {
		new Notice("请先打开一个 Markdown 文件");
		return;
	}
	void (async () => {
		try {
			const text = await plugin.app.vault.read(file);
			const info = findReadingMark(text);
			if (!info) {
				new Notice("未找到「📖 阅读到」标记，无法跳转");
				return;
			}
			const last = Math.max(0, editor.lineCount() - 1);
			const line = Math.min(info.line, last);
			editor.setCursor({ line, ch: 0 });
			editor.scrollIntoView(
				{ from: { line: Math.max(0, line - 3), ch: 0 }, to: { line, ch: 0 } },
				true,
			);
			const drift = Math.abs(info.recordedLine1 - 1 - line);
			if (drift >= 2) {
				new Notice(
					`已跳到标记所在行（第 ${line + 1} 行）。标记里记的是第 ${info.recordedLine1} 行 —— 文档改过、行号已不准；要重算百分比就跑「校准阅读进度」`,
				);
			} else {
				new Notice(`已跳到上次阅读位置（第 ${line + 1} 行）`);
			}
		} catch (e) {
			new Notice(`跳转阅读位置失败：${e instanceof Error ? e.message : String(e)}`);
			console.error("[mark-progress] jumpToLastRead 失败：", e);
		}
	})();
}

/**
 * 命令：校准阅读进度 —— 以标记行的**实际位置**重算百分比，并同时修正正文标记与 YAML。
 *
 * 回答「实际行号和属性里的不一样怎么办」：
 *  · 属性里只有 `阅读进度` = 百分比（10 的倍数），**没有行号**；行号只写在正文标记行里；
 *  · 文档改过之后，标记行里的行号会与实际位置脱节 —— 以实际位置为准重算，
 *    标记行文本与 YAML 一起改写，两边重新对齐（这是唯一的权威方向：标记行在哪，就读到哪）。
 */
export function reconcileReadingProgress(plugin: VaultChangelog): void {
	const view = plugin.app.workspace.getActiveViewOfType(MarkdownView);
	const editor = view?.editor ?? null;
	const file = view?.file ?? null;
	if (!view || !file || !editor) {
		new Notice("请先打开一个 Markdown 文件");
		return;
	}
	void (async () => {
		try {
			const text = editor.getValue();
			const info = findReadingMark(text);
			if (!info) {
				new Notice("没有「📖 阅读到」标记 —— 先标记一次阅读进度再校准");
				return;
			}
			const lines = text.split("\n");
			const total = lines.length;
			const style = styleOfMarkLine(lines[info.line] ?? "");
			const { pct, readingLine1, mark } = buildReadingMark(info.line, total, style);
			const starts = lines.slice(0, info.line).reduce((n, l) => n + l.length + 1, 0);
			const oldLen = (lines[info.line] ?? "").length;
			const cm = cmOf(editor);
			if (cm) {
				cm.dispatch({ changes: { from: starts, to: starts + oldLen, insert: mark } });
			} else {
				lines[info.line] = mark;
				editor.setValue(lines.join("\n"));
			}
			await view.save();
			await plugin.app.fileManager.processFrontMatter(file, (fm) => {
				fm["阅读进度"] = String(pct);
			});
			const was = info.pct >= 0 ? `${info.pct}%` : "无百分比";
			new Notice(
				`已校准：标记在第 ${readingLine1} 行 / 共 ${total} 行 → ${pct}%（原记录 第 ${info.recordedLine1} 行 · ${was}）`,
			);
			plugin.readingProfileRefresh?.();
		} catch (e) {
			new Notice(`校准阅读进度失败：${e instanceof Error ? e.message : String(e)}`);
			console.error("[mark-progress] reconcileReadingProgress 失败：", e);
		}
	})();
}
