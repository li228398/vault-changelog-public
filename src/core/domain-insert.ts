/**
 * S2「插入大纲领域」纯逻辑（只算不写）。
 *
 * 与 S1 的边界：词表在 `domains.json`，正文只多一个 H1 与一行隐藏标记。
 * 行号补偿不在本插件做 —— 超级大纲的 `shiftLines` 属于另一个插件，
 * 本插件按跨插件只读边界只统计影响面，还原靠「撤销上次插入领域」。
 */
import { domainMarker, parseDomainMarker } from "./domain-usage";

export interface DomainInsertTarget {
	id: string;
	name: string;
}

export interface DomainInsertPlan {
	/** 0 基行号：`insertLines` 插在这一行之前 */
	line: number;
	insertLines: string[];
	/** 本文档已有该领域标记时的行号；存在则不重复插入 */
	existingAt: number | null;
	/** 插入后新增行数 */
	delta: number;
}

/** 找本文档里已存在的领域标记（0 基行号），找不到返回 -1。 */
export function findDomainMarkerLine(lines: string[], id: string): number {
	return (lines ?? []).findIndex((l) => parseDomainMarker(l) === id);
}

/**
 * 插入点 = 光标所在行的下一行之前。
 * 上一段不是空行时补一行，避免 H1 被 Markdown 当成上一段的续行。
 */
export function planDomainInsert(
	lines: string[],
	cursorLine: number,
	d: DomainInsertTarget,
): DomainInsertPlan {
	const found = findDomainMarkerLine(lines, d.id);
	if (found >= 0) {
		return { line: found, insertLines: [], existingAt: found, delta: 0 };
	}
	const at = Math.max(0, Math.min(lines.length, Math.round(cursorLine) + 1));
	const insertLines: string[] = [];
	if ((lines[at - 1] ?? "").trim() !== "") insertLines.push("");
	insertLines.push(`# ${d.name}`, domainMarker(d.id), "");
	return { line: at, insertLines, existingAt: null, delta: insertLines.length };
}

/** 把计划应用到全文；保留原文 CRLF / LF 行尾。 */
export function applyDomainInsert(text: string, plan: DomainInsertPlan): string {
	if (plan.existingAt !== null || plan.insertLines.length === 0) return text;
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const lines = text.split(/\r?\n/);
	lines.splice(plan.line, 0, ...plan.insertLines);
	return lines.join(eol);
}

/** 插入点之后会下移多少条收藏 / 路标（只读统计，绝不改对方数据文件）。 */
export function countShiftedBookmarks(
	items: Array<{ path: string; line: number }>,
	path: string,
	fromLine: number,
): number {
	return items.filter(
		(x) => x.path === path && Number.isFinite(x.line) && x.line >= fromLine,
	).length;
}
