/**
 * S6「领域变体体检」纯逻辑（只算不写）。
 *
 * 扫全库 H1 → 疑似同类归组 → 人工勾选 → 并入词表别名；**正文一字不动**。
 * 自动识别不可靠（S0 双口径 166 vs 429），所以这里只负责「把可疑的摆到你面前」，
 * 绝不自动合并、绝不改名、绝不写正文。
 */
import { shingleSimilarity, sharedRoot } from "./domain-similarity";

export interface VariantCandidate {
	name: string;
	files: number;
	paths: string[];
}

export interface VariantGroup {
	key: string;
	items: VariantCandidate[];
}

const H1_RE = /^#[ \t]+(.+?)\s*$/;
const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const FRONT_END_RE = /^(---|\.\.\.)\s*$/;

/** 只要「像领域名」的 H1：排除书名 / 日期 / 长句 / 代码块 / frontmatter。 */
export function isPlausibleDomainTitle(name: string): boolean {
	const s = (name ?? "").trim();
	if (!s || s.length > 24) return false;
	if (s.includes("《") || s.includes("》")) return false;
	if (/^\d{4}[-/.年]/.test(s)) return false;
	if (s.startsWith("%%")) return false;
	if (/[。！？；，,;!?]/.test(s)) return false;
	return true;
}

export function collectH1DomainTitles(
	docs: Array<{ path: string; text: string }>,
): VariantCandidate[] {
	const map = new Map<string, { files: number; paths: string[] }>();
	for (const doc of docs) {
		const lines = (doc.text ?? "").split(/\r?\n/);
		let start = 0;
		if (lines[0]?.trim() === "---") {
			for (let i = 1; i < lines.length; i++) {
				if (FRONT_END_RE.test(lines[i])) {
					start = i + 1;
					break;
				}
			}
		}
		let inFence = false;
		const seen = new Set<string>();
		for (let i = start; i < lines.length; i++) {
			const line = lines[i];
			if (FENCE_RE.test(line)) {
				inFence = !inFence;
				continue;
			}
			if (inFence) continue;
			const m = H1_RE.exec(line);
			if (!m) continue;
			const name = m[1].trim();
			if (!isPlausibleDomainTitle(name) || seen.has(name)) continue;
			seen.add(name);
			const e = map.get(name) ?? { files: 0, paths: [] };
			e.files++;
			e.paths.push(doc.path);
			map.set(name, e);
		}
	}
	return [...map.entries()]
		.map(([name, e]) => ({ name, files: e.files, paths: e.paths }))
		.sort((a, b) => b.files - a.files || a.name.localeCompare(b.name, "zh"));
}

/** 并查集归组；只保留 ≥2 条的组。组内按篇数降序，主名（出现最多）排第一。 */
export function buildVariantGroups(
	candidates: VariantCandidate[],
	opts?: { threshold?: number },
): VariantGroup[] {
	const threshold = opts?.threshold ?? 0.6;
	const parent = candidates.map((_, i) => i);
	const find = (x: number): number => {
		while (parent[x] !== x) {
			parent[x] = parent[parent[x]];
			x = parent[x];
		}
		return x;
	};
	const union = (a: number, b: number): void => {
		const ra = find(a);
		const rb = find(b);
		if (ra !== rb) parent[rb] = ra;
	};
	for (let i = 0; i < candidates.length; i++) {
		for (let j = i + 1; j < candidates.length; j++) {
			const a = candidates[i].name;
			const b = candidates[j].name;
			const sim = shingleSimilarity(a, b);
			const contain = a.includes(b) || b.includes(a);
			// 「联邦司法 ~ 联邦法院」只有 0.33，但共享词根；补一档弱信号，仍不自动合并
			if (contain || sim >= threshold || (sharedRoot(a, b) && sim >= 0.3)) {
				union(i, j);
			}
		}
	}
	const buckets = new Map<number, VariantCandidate[]>();
	for (let i = 0; i < candidates.length; i++) {
		const root = find(i);
		const arr = buckets.get(root) ?? [];
		arr.push(candidates[i]);
		buckets.set(root, arr);
	}
	return [...buckets.values()]
		.filter((items) => items.length >= 2)
		.map((items) => {
			const sorted = [...items].sort(
				(a, b) => b.files - a.files || a.name.localeCompare(b.name, "zh"),
			);
			return { key: sorted[0].name, items: sorted };
		})
		.sort((a, b) => b.items.length - a.items.length || a.key.localeCompare(b.key, "zh"));
}
