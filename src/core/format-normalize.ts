/**
 * S4 格式归一：只读规划 + 纯函数应用（不自己碰 vault）。
 *
 * 统一格式：`# 领域` / `## 作者 | 《书名》` / `### 章节`。
 * S0 实测「自动识别书名不可靠」（严格 166 vs 宽松 429），所以口径刻意保守：
 *  - 高置信（默认勾）：**只改 `#` 数量**，标题文本一字不动；
 *  - 低置信（默认不勾）：纯文本疑似章节 → 只提案，不自动改；
 *  - 作者竖杠 / 占位书名：**只统计提示，绝不猜、绝不改**（作者来源不可靠）。
 */
import { parseDomainMarker } from "./domain-usage";

export type NormalizeKind = "level" | "chapter";
export type NormalizeConfidence = "high" | "low";

export interface NormalizeChange {
	line: number;
	before: string;
	after: string;
	kind: NormalizeKind;
	confidence: NormalizeConfidence;
	reason: string;
}

export interface NormalizeStats {
	bookTitles: number;
	missingAuthor: number;
	high: number;
	low: number;
}

export interface NormalizePlan {
	changes: NormalizeChange[];
	stats: NormalizeStats;
}

const HEAD_RE = /^([ \t]{0,3})(#{1,6})[ \t]+(.*?)\s*$/;
const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const CHAPTER_RE = /^[ \t]*(?:第?[一二三四五六七八九十百零〇\d]+[章节節]|[一二三四五六七八九十]+[、.．\s])/;

/** H1 是领域容器（下一行带隐藏标记）时不动它，避免把领域降级成书籍条目。 */
function hasDomainMarkerBelow(lines: string[], i: number): boolean {
	for (let k = 1; k <= 2; k++) {
		const l = lines[i + k];
		if (l === undefined) return false;
		if (l.trim() === "") continue;
		return parseDomainMarker(l) !== null;
	}
	return false;
}

export function planNormalize(lines: string[]): NormalizePlan {
	const changes: NormalizeChange[] = [];
	const stats: NormalizeStats = { bookTitles: 0, missingAuthor: 0, high: 0, low: 0 };
	let start = 0;
	if (lines[0]?.trim() === "---") {
		for (let i = 1; i < lines.length; i++) {
			if (lines[i].trim() === "---" || lines[i].trim() === "...") {
				start = i + 1;
				break;
			}
		}
	}
	let inFence = false;
	// 围栏要按「同字符 + 不短于起始」配对（与 core/block-ops、core/completion 同口径）。
	// 只看奇偶的话：``` 块里出现一行 ~~~（比如一篇讲代码围栏的笔记）会被当成闭合，
	// 后面的代码行就被当正文去改 # 层级了 —— 那是改坏别人的代码。
	let fenceChar = "";
	let fenceLen = 0;
	let lastBookLine = -10;
	for (let i = start; i < lines.length; i++) {
		const line = lines[i];
		const fence = FENCE_RE.exec(line);
		if (fence) {
			const mark = fence[1];
			const ch = mark[0];
			if (!inFence) {
				inFence = true;
				fenceChar = ch;
				fenceLen = mark.length;
			} else if (ch === fenceChar && mark.length >= fenceLen) {
				inFence = false;
				fenceChar = "";
				fenceLen = 0;
			}
			continue;
		}
		if (inFence) continue;
		const m = HEAD_RE.exec(line);
		if (m) {
			const level = m[2].length;
			const title = m[3].trim();
			const isBook = title.includes("《") && title.includes("》");
			if (isBook) {
				lastBookLine = i;
				stats.bookTitles++;
				if (!title.includes("|")) stats.missingAuthor++;
				if (level !== 2 && !(level === 1 && hasDomainMarkerBelow(lines, i))) {
					changes.push({
						line: i,
						before: line,
						after: `${m[1]}## ${title}`,
						kind: "level",
						confidence: "high",
						reason: level === 1 ? "H1 书名降为 H2（领域容器不动）" : `H${level} 书名归到 H2`,
					});
					stats.high++;
				}
			}
			continue;
		}
		// 纯文本疑似章节：只在书名标题之后 3 行内提案，默认不勾
		if (i - lastBookLine > 3 || !line.trim()) continue;
		const s = line.trim();
		if (s.length > 40 || s.includes("《") || s.includes("|")) continue;
		if (!CHAPTER_RE.test(s)) continue;
		changes.push({
			line: i,
			before: line,
			after: `### ${s}`,
			kind: "chapter",
			confidence: "low",
			reason: "疑似纯文本章节（只提案，需你确认）",
		});
		stats.low++;
	}
	return { changes, stats };
}

/** 按倒序应用勾中的改动；行内容与预览时不一致就跳过（基线守卫，不覆盖用户编辑）。 */
export function applyNormalize(
	text: string,
	changes: NormalizeChange[],
	selected: Set<number>,
): string {
	if (!changes.length || !selected.size) return text;
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const lines = text.split(/\r?\n/);
	for (const c of [...changes].sort((a, b) => b.line - a.line)) {
		if (!selected.has(c.line)) continue;
		if (lines[c.line] !== c.before) continue;
		lines[c.line] = c.after;
	}
	return lines.join(eol);
}
