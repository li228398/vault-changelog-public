/**
 * 领域引用统计（S1 · 影响面预览用）。
 *
 * 只读纯函数：输入若干 md 的文本内容，统计某个 `%%hd-domain:<id>%%` 标记
 * 出现在几篇文档、其下有几个 H2 条目。S2 才会在正文里写标记，所以 S1 阶段
 * 统计结果通常是 0 —— 这是真实值，不是占位。
 *
 * 不在每次渲染时扫全库：由设置页在「停用 / 合并」二次确认前按需调用一次。
 */

export const DOMAIN_MARKER_PREFIX = "%%hd-domain:";
const MARKER_RE = /^%%hd-domain:([A-Za-z0-9_-]+)%%\s*$/;

export function domainMarker(id: string): string {
	return `${DOMAIN_MARKER_PREFIX}${id}%%`;
}

export function parseDomainMarker(line: string): string | null {
	const m = MARKER_RE.exec((line ?? "").trim());
	return m ? m[1] : null;
}

export interface DomainUsage {
	files: number;
	items: number;
}

/** H1 标题行（不含 H2+）；用作领域段边界。 */
const H1_RE = /^#{1}[ \t]/;
const H2_RE = /^#{2}[ \t]/;

export function countDomainUsage(contents: string[], id: string): DomainUsage {
	let files = 0;
	let items = 0;
	const marker = domainMarker(id);
	for (const text of contents) {
		if (!text || !text.includes(marker)) continue;
		files++;
		const lines = text.split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			if (parseDomainMarker(lines[i]) !== id) continue;
			for (let j = i + 1; j < lines.length; j++) {
				const l = lines[j];
				if (H1_RE.test(l) || parseDomainMarker(l)) break;
				if (H2_RE.test(l)) items++;
			}
		}
	}
	return { files, items };
}

/** 一次遍历统计全部 id，避免设置页为每个领域重复切分同一篇文档。 */
export function countAllDomainUsages(
	contents: string[],
	ids: string[],
): Record<string, DomainUsage> {
	const out: Record<string, DomainUsage> = {};
	for (const id of ids) out[id] = { files: 0, items: 0 };
	for (const text of contents) {
		if (!text) continue;
		const lines = text.split(/\r?\n/);
		let seenInFile = new Set<string>();
		for (let i = 0; i < lines.length; i++) {
			const id = parseDomainMarker(lines[i]);
			if (!id || !out[id]) continue;
			seenInFile.add(id);
			for (let j = i + 1; j < lines.length; j++) {
				const l = lines[j];
				if (H1_RE.test(l) || parseDomainMarker(l)) break;
				if (H2_RE.test(l)) out[id].items++;
			}
		}
		for (const id of seenInFile) out[id].files++;
	}
	return out;
}
