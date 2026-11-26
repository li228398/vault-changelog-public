// 未完成笔记标记的**纯逻辑**（刻意不 import obsidian，全部可单测）。
// ------------------------------------------------------------------
// 口径与「未完成笔记」侧边栏视图**完全一致** —— 同一份 targetWords / excludeFolders /
// excludeTags / ignoredPaths，绝不另造一套：否则文件浏览器里标着"未完成"，
// 侧边栏里却不列它，两处数字对不上，用户只会以为是 bug。
// （判定实现见 views/incomplete-notes-view.ts 的 computeOne。）
//
// 分档语义（四档，按「离目标还有多远」递进，而不是"有/无"二元）：
//   1 = 刚开头（0–20%）  → 最淡：这一档数量最多，最不该抢眼
//   2 = 有点雏形（20–50%）→ 淡
//   3 = 过半（50–80%）   → 常规
//   4 = 快写完（80–99%） → 强调色：**最值得注意**，就差一口气
//   0 = 已达标 / 被排除   → 不标记
//
// 为什么"越接近完成越醒目"而不是反过来：未完成的笔记大概率占满整棵树，
// 全打一样的标记等于没有标记；真正有信息量的是"哪些快写完了"。

export interface IncompleteMarkInput {
	path: string;
	words: number;
	tags: string[];
}

/** 与 `IncompleteNotesSettings` 同构（只取判定用得到的字段，便于单测直接构造）。 */
export interface IncompleteMarkCfg {
	targetWords: number;
	excludeFolders: string[];
	excludeTags: string[];
	ignoredPaths: string[];
}

export type IncompleteReason = "excluded" | "done" | "incomplete";

export interface IncompleteMark {
	/** 是否未完成（排除项一律 false） */
	incomplete: boolean;
	/** 进度 0~1（封顶 1） */
	progress: number;
	/** 百分比取整（徽标用） */
	pct: number;
	/** 分档 0~4（0 = 不标记） */
	tier: 0 | 1 | 2 | 3 | 4;
	reason: IncompleteReason;
}

/** 标签精确命中排除表（与 computeOne 的 `tags.some(t => cfg.excludeTags.includes(t))` 一致）。 */
function tagExcluded(tags: string[], excludeTags: string[]): boolean {
	if (!excludeTags.length) return false;
	const ex = new Set(excludeTags.map((t) => String(t).replace(/^#/, "").trim()).filter(Boolean));
	return tags.some((t) => ex.has(String(t).replace(/^#/, "")));
}

/** 是否命中排除规则：手动忽略 > 文件夹前缀 > 标签。 */
export function isExcluded(
	path: string,
	tags: string[],
	cfg: IncompleteMarkCfg,
): boolean {
	if ((cfg.ignoredPaths ?? []).includes(path)) return true;
	for (const f of cfg.excludeFolders ?? []) {
		if (f && (path === f || path.startsWith(f + "/"))) return true;
	}
	return tagExcluded(tags ?? [], cfg.excludeTags ?? []);
}

/**
 * 判定一篇笔记的未完成标记。
 * 排除项**一律不标记**（连徽标都不给）—— 排除就是"我不想管它"，
 * 再挂个灰名只会让人以为漏判了。
 */
export function markIncomplete(
	input: IncompleteMarkInput,
	cfg: IncompleteMarkCfg,
): IncompleteMark {
	const target = Math.max(1, Number(cfg.targetWords) || 1);
	if (isExcluded(input.path, input.tags ?? [], cfg)) {
		return { incomplete: false, progress: 0, pct: 0, tier: 0, reason: "excluded" };
	}
	const words = Math.max(0, Number(input.words) || 0);
	const progress = Math.min(1, words / target);
	if (progress >= 1) {
		return { incomplete: false, progress: 1, pct: 100, tier: 0, reason: "done" };
	}
	// 空笔记（0 字）单独归到第 1 档：进度 0  otherwise 会算出 tier 0（=不标记），
	// 但空笔记恰恰最该被看见。
	const tier: 1 | 2 | 3 | 4 =
		words <= 0 ? 1 : (Math.min(4, Math.max(1, Math.ceil(progress * 5))) as 1 | 2 | 3 | 4);
	return { incomplete: true, progress, pct: Math.round(progress * 100), tier, reason: "incomplete" };
}
