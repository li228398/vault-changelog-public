// 全库补全词索引的**纯逻辑**（刻意不 import obsidian，全部可单测）。
// ------------------------------------------------------------------
// 为什么单独一个文件：「全库」是三种补全里唯一要读全部正文的，成本最高，
// 必须把"怎么切词 / 怎么合并 / 怎么裁剪"钉死在单测里，避免以后随手一改就
// 把索引撑爆或把内存吃光（用户诉求：不产生巨大缓存体积）。
//
// 规模护栏（三条，缺一不可）：
//   ① 单篇只留频次最高的 N 个词 → 一篇超长文档不该吃掉整张表；
//   ② 只保留"重复出现过"的词（跨 ≥2 篇 或 单篇 ≥2 次）→ 只写过一次的词没有补全价值；
//   ③ 总词数上限 → 大库也不会无限膨胀。

import { segmentWords } from "./completion";

/** 一条词在全库的累计统计。 */
export interface VaultWordAcc {
	/** 出现总次数 */
	count: number;
	/** 出现在几篇笔记里（比总次数更能说明"这是个术语"） */
	files: number;
}

/** 落盘/候选用的词条。 */
export interface VaultWordStat {
	text: string;
	count: number;
	files: number;
}

/** 单篇默认最多贡献多少个词（超出按频次截断）。 */
const DEFAULT_PER_FILE = 120;

/** 单篇正文 → 词频（超长篇按频次截断，避免个别大文件主导全库表）。 */
export function collectFileWords(
	text: string,
	perFile: number = DEFAULT_PER_FILE,
): Map<string, number> {
	const freq = segmentWords(text);
	const limit = Math.max(1, perFile);
	if (freq.size <= limit) return freq;
	return new Map([...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit));
}

/** 把一篇的词频并入全库累计表。 */
export function addFileWords(
	acc: Map<string, VaultWordAcc>,
	freq: Map<string, number>,
): void {
	for (const [w, n] of freq) {
		const cur = acc.get(w);
		if (cur) {
			cur.count += n;
			cur.files += 1;
			continue;
		}
		acc.set(w, { count: n, files: 1 });
	}
}

/**
 * 从累计表里**摘掉**一篇的贡献。
 * 当前增量策略是"只加不减"（不存每篇词频，否则体积翻倍），靠到阈值整表重建兜底；
 * 这个函数留给**将来**若要做精确增量时用，现在先钉住行为，免得有人以为漏了。
 */
export function removeFileWords(
	acc: Map<string, VaultWordAcc>,
	freq: Map<string, number>,
): void {
	for (const [w, n] of freq) {
		const cur = acc.get(w);
		if (!cur) continue;
		cur.count -= n;
		cur.files -= 1;
		if (cur.count <= 0 || cur.files <= 0) acc.delete(w);
	}
}

/**
 * 裁剪成最终词条：**只留重复出现过的**（跨 ≥2 篇 或 单篇 ≥2 次），再按
 * "涉及篇数 → 总次数 → 字面"排序取前 maxWords 条。
 *
 * 只出现一次的词不进索引：它既没有补全价值（你自己刚打过），又是体积大头。
 */
export function trimWords(
	acc: Map<string, VaultWordAcc>,
	maxWords: number,
): VaultWordStat[] {
	const out: VaultWordStat[] = [];
	for (const [text, s] of acc) {
		if (s.files < 2 && s.count < 2) continue;
		out.push({ text, count: s.count, files: s.files });
	}
	out.sort((a, b) => b.files - a.files || b.count - a.count || a.text.localeCompare(b.text));
	return out.slice(0, Math.max(1, maxWords));
}

/** 落盘结构（紧凑数组，不存对象键，省一半体积）。 */
export interface VaultWordFile {
	v: number;
	/** 路径 → 建索引时的 mtime（增量判断用） */
	mtimes: Record<string, number>;
	/** [词, 总次数, 涉及篇数] */
	words: [string, number, number][];
	/** 上次**全量**重建的时间戳 */
	builtAt?: number;
	/** 自上次全量以来累计的增量次数（漂移护栏） */
	adds?: number;
}

export const VAULT_WORD_VERSION = 1;

/** 增量更新只能"加"不能精确"减"（不存每篇词频，否则体积翻倍）→ 计数会缓慢虚高。 */
export const VAULT_ADD_LIMIT = 200;
/** 距上次全量超过这么久也重建一次（双重保险）。 */
export const VAULT_REBUILD_MS = 7 * 24 * 3600 * 1000;

/** 累计表 → 落盘结构。 */
export function serializeWords(
	acc: Map<string, VaultWordAcc>,
	meta: { mtimes: Record<string, number>; builtAt?: number; adds?: number },
	maxWords: number,
): VaultWordFile {
	return {
		v: VAULT_WORD_VERSION,
		mtimes: meta.mtimes,
		words: trimWords(acc, maxWords).map((w) => [w.text, w.count, w.files]),
		builtAt: meta.builtAt,
		adds: meta.adds,
	};
}

/** 落盘结构 → 累计表（坏数据一律当空表，绝不让插件起不来）。 */
export function deserializeWords(raw: unknown): {
	acc: Map<string, VaultWordAcc>;
	mtimes: Record<string, number>;
	builtAt: number;
	adds: number;
} | null {
	try {
		const f = raw as VaultWordFile | null;
		if (!f || f.v !== VAULT_WORD_VERSION || !Array.isArray(f.words)) return null;
		const acc = new Map<string, VaultWordAcc>();
		for (const w of f.words) {
			if (!Array.isArray(w) || typeof w[0] !== "string") continue;
			acc.set(w[0], { count: Number(w[1]) || 0, files: Number(w[2]) || 0 });
		}
		return {
			acc,
			mtimes: f.mtimes && typeof f.mtimes === "object" ? f.mtimes : {},
			builtAt: Number(f.builtAt) || 0,
			adds: Number(f.adds) || 0,
		};
	} catch {
		return null;
	}
}

/**
 * 是否该丢掉增量结果、全量重建（漂移护栏）。
 * 增量只加不减，累计久了计数会虚高；到阈值就推倒重来，宁可重建一次也不让排序失真。
 */
export function needsFullRebuild(builtAt: number, adds: number, now: number): boolean {
	if (!builtAt) return true;
	if (adds >= VAULT_ADD_LIMIT) return true;
	return now - builtAt > VAULT_REBUILD_MS;
}
