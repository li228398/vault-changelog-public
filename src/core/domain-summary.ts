/**
 * S3 领域汇总 / 按日期转置的纯函数（只算不写）。
 *
 * 归属口径：条目（H2+）归到**向上最近的 H1**；该 H1 带 `%%hd-domain:<id>%%`
 * 标记才归到词表里的领域，否则进「未归领域」桶。合并过的领域归到最终目标。
 */
import { parseDomainMarker } from "./domain-usage";

export const UNASSIGNED_DOMAIN = "__unassigned__";

export interface SummaryDomain {
	id: string;
	name: string;
	mergedInto?: string;
}

export interface DomainEntry {
	path: string;
	line: number;
	title: string;
	level: number;
	domainId: string;
}

export interface DomainSummary {
	entries: DomainEntry[];
	groups: Record<string, DomainEntry[]>;
	totals: Record<string, { files: number; items: number }>;
	names: Record<string, string>;
}

const HEAD_RE = /^[ \t]{0,3}(#{1,6})[ \t]+(.*?)\s*$/;
const H1_RE = /^#[ \t]/;
const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

/** 找每个 H1 下面紧跟（容忍一个空行）的领域标记，返回 行号 → 最终领域 id。 */
function domainOfH1(lines: string[], resolve: (id: string) => string): Map<number, string> {
	const out = new Map<number, string>();
	for (let i = 0; i < lines.length; i++) {
		if (!H1_RE.test(lines[i])) continue;
		for (let k = 1; k <= 2; k++) {
			const l = lines[i + k];
			if (l === undefined) break;
			if (l.trim() === "") continue;
			const id = parseDomainMarker(l);
			if (id) out.set(i, resolve(id));
			break;
		}
	}
	return out;
}

export function buildDomainSummary(
	docs: Array<{ path: string; text: string }>,
	domains: SummaryDomain[],
): DomainSummary {
	const byId = new Map(domains.map((d) => [d.id, d]));
	const resolve = (id: string): string => {
		let cur = byId.get(id);
		const seen = new Set<string>();
		while (cur?.mergedInto && !seen.has(cur.id)) {
			seen.add(cur.id);
			cur = byId.get(cur.mergedInto);
		}
		return cur?.id ?? id;
	};

	const names: Record<string, string> = { [UNASSIGNED_DOMAIN]: "未归领域" };
	const groups: Record<string, DomainEntry[]> = { [UNASSIGNED_DOMAIN]: [] };
	for (const d of domains) {
		names[d.id] = d.name;
		groups[d.id] = [];
	}

	const entries: DomainEntry[] = [];
	for (const doc of docs) {
		const lines = (doc.text ?? "").split(/\r?\n/);
		const h1 = domainOfH1(lines, resolve);
		let current = UNASSIGNED_DOMAIN;
		let inFence = false;
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			if (FENCE_RE.test(line)) {
				inFence = !inFence;
				continue;
			}
			if (inFence) continue;
			const m = HEAD_RE.exec(line);
			if (!m) continue;
			const level = m[1].length;
			const title = m[2].trim();
			if (!title) continue;
			if (level === 1) {
				current = h1.get(i) ?? UNASSIGNED_DOMAIN;
				continue;
			}
			const e: DomainEntry = { path: doc.path, line: i, title, level, domainId: current };
			entries.push(e);
			(groups[current] ??= []).push(e);
		}
	}

	const totals: Record<string, { files: number; items: number }> = {};
	for (const [id, list] of Object.entries(groups)) {
		totals[id] = { files: new Set(list.map((e) => e.path)).size, items: list.length };
	}
	return { entries, groups, totals, names };
}

/** 把同一份事件数据从「选一天看文档」转置成「选文档看日期」；日期降序。 */
export function groupByDateDesc<T>(
	items: T[],
	dateOf: (x: T) => string,
): Array<{ date: string; items: T[] }> {
	const m = new Map<string, T[]>();
	for (const it of items) {
		const d = dateOf(it) || "（无日期）";
		if (!m.has(d)) m.set(d, []);
		m.get(d)!.push(it);
	}
	return [...m.entries()]
		.sort((a, b) =>
			(a[0] === "（无日期）" ? 1 : 0) - (b[0] === "（无日期）" ? 1 : 0) ||
			b[0].localeCompare(a[0]))
		.map(([date, list]) => ({ date, items: list }));
}
