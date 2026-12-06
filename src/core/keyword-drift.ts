/**
 * VC-R3 关键词漂移（主题漂移的领域 / 关键词维度，2026-11-26）
 * ------------------------------------------------------------------
 * 纯函数、零 Obsidian 依赖：视图层注入 tagOf(path) 取标签，这里只做聚合。
 * 口径与知识地图一致：只认「关键词/<领域>/<关键词>」标签的第 2 段（keywordOf）。
 * 刻意不做：力导向图 / 星图（横切透镜不单开视图），只给一句话重心变化。
 */

export interface KeywordDriftInput {
	/** 本月变动文件路径 */
	paths: string[];
	/** 上月变动文件路径 */
	prevPaths: string[];
	/** 视图层注入：取该路径的标签（含 关键词/ 根） */
	tagOf: (path: string) => string[];
	/** 只认这些标签根（默认 关键词），与知识地图同口径 */
	roots?: string[];
	/** 关键词提取（默认按第 2 段），注入便于单测与口径统一 */
	keywordOf?: (tag: string, roots?: string[]) => string | null;
}

export interface KeywordDrift {
	/** 上升最多的关键词与百分点 */
	up: { key: string; pp: number } | null;
	/** 回落最多的关键词与百分点 */
	down: { key: string; pp: number } | null;
	/** 本月关键词去重数 */
	keywordCount: number;
}

/** 默认取标签第 2 段；由调用方注入以免本文件 import 知识地图模块。 */
function defaultKeywordOf(tag: string, roots?: string[]): string | null {
	const list = roots ?? ["关键词"];
	for (const root of list) {
		const prefix = root + "/";
		if (!tag.startsWith(prefix)) continue;
		const segs = tag.slice(prefix.length).split("/").map((s) => s.trim());
		return segs[1] || null;
	}
	return null;
}

/**
 * 计算关键词重心漂移；上月无数据 / 双方都无关键词时返回 null（UI 显示"—"，不伪造）。
 * pp = 本月占比 − 上月占比，单位百分点；只在 |pp| > 1 时才报上升/回落。
 */
export function buildKeywordDrift(input: KeywordDriftInput): KeywordDrift | null {
	if (input.prevPaths.length === 0) return null;
	const extract = input.keywordOf ?? defaultKeywordOf;
	const roots = input.roots;
	const share = (paths: string[]): { map: Map<string, number>; total: number } => {
		const map = new Map<string, number>();
		let total = 0;
		for (const p of paths) {
			let tags: string[];
			try {
				tags = input.tagOf(p) ?? [];
			} catch {
				continue; // 文件被删 / 缓存未就绪 → 跳过，不让中枢崩
			}
			const seen = new Set<string>();
			for (const t of tags) {
				const key = extract(t, roots);
				if (key) seen.add(key);
			}
			if (seen.size === 0) continue; // 无关键词的文档不进分母，避免稀释
			total++;
			for (const key of seen) map.set(key, (map.get(key) ?? 0) + 1);
		}
		return { map, total };
	};
	const cur = share(input.paths);
	const prev = share(input.prevPaths);
	if (cur.total === 0 || prev.total === 0) return null;

	let up: KeywordDrift["up"] = null;
	let down: KeywordDrift["down"] = null;
	for (const key of new Set([...cur.map.keys(), ...prev.map.keys()])) {
		const pp = (cur.map.get(key) ?? 0) / cur.total * 100 - (prev.map.get(key) ?? 0) / prev.total * 100;
		if (pp > 1 && (!up || pp > up.pp)) up = { key, pp: Math.round(pp) };
		if (pp < -1 && (!down || pp < down.pp)) down = { key, pp: Math.round(pp) };
	}
	return { up, down, keywordCount: cur.map.size };
}
