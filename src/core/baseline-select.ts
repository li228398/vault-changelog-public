// 快照后端的「稳定基线」选取逻辑（纯函数，无 obsidian / codemirror 依赖）。
// 从 change-ruler.ts 的 getBaseline 中抽取，便于在 node 环境单测与离线体检中复用同一份权威逻辑。

export interface BaselineCandidate {
	ref: string;
	timestamp?: string;
	/** 版本号（第几次改动）；离线体检等手工构造的候选对象可能为 undefined。 */
	versionNo?: number;
	hasContent?: boolean;
}

/**
 * 在版本列表（要求**时间倒序 / 最新在前**，与 getFileHistory 输出一致）中选取「稳定基线」：
 * 1. 优先取第一个「日期 < 今日」且内容可读（hasContent !== false）的版本，即最近一个历史日版本；
 * 2. 若没有历史日版本（今天才创建 / 首次记录 / 历史日版本内容均被回收），回退到**最旧的、内容可读**的版本；
 * 3. 若所有版本都无可读内容，返回 null（调用方应让总览条不显示，而非用空基线误判）。
 *
 * 之所以跳过「当日」版本：快照后端每编辑停 3 秒就会把当前内容记成新版本，
 * 若用它做基线，绿条会在记录后几秒就归零。故基线恒为「昨日或更早」的稳定记录。
 *
 * 返回值除 ref 外还带 timestamp / versionNo，供 UI 显示「基线 日期 · 版本号」图例
 * （总览条 tooltip 与文档内行装饰 title 共用）。
 */
export function selectStableBaseline(
	versions: BaselineCandidate[],
	todayKey: string,
): { ref: string; timestamp?: string; versionNo?: number } | null {
	let chosen: BaselineCandidate | null = null;
	// 时间倒序：第一个 day < todayKey 且内容可读的，即最近的历史日版本
	for (const v of versions) {
		const day = (v.timestamp ?? "").slice(0, 10);
		if (day && day < todayKey && v.hasContent !== false) {
			chosen = v;
			break;
		}
	}
	// 没有历史日版本 → 回退到最旧的、内容可读的版本（列表尾部）
	if (!chosen) {
		for (let i = versions.length - 1; i >= 0; i--) {
			const v = versions[i];
			if (v.hasContent !== false) {
				chosen = v;
				break;
			}
		}
	}
	return chosen
		? { ref: chosen.ref, timestamp: chosen.timestamp, versionNo: chosen.versionNo }
		: null;
}

/**
 * 「上一个稳定版本」：在最近稳定版本（selectStableBaseline 的结果）**再往前**一个历史日版本。
 *
 * 用户 2026-10-14：想看「距离上一个稳定版本改了什么」——比如昨天写完一轮、今天改了三处，
 * 最近稳定基线只会显示今天的三处；再往前一个才能覆盖昨天那一轮的全部改动。
 *
 * 选取规则：跳过第一个「日期 < 今日」的可读版本，取第二个；没有则回退 null
 * （调用方应让总览条退回默认基线而不是空着，见 getStableBaseline 的分支处理）。
 */
export function selectPrevStableBaseline(
	versions: BaselineCandidate[],
	todayKey: string,
): { ref: string; timestamp?: string; versionNo?: number } | null {
	let seen = 0;
	for (const v of versions) {
		const day = (v.timestamp ?? "").slice(0, 10);
		if (!day || day >= todayKey || v.hasContent === false) continue;
		seen++;
		if (seen === 2) {
			return { ref: v.ref, timestamp: v.timestamp, versionNo: v.versionNo };
		}
	}
	return null;
}

/**
 * 「本月第一个版本」：当月（todayKey 前 7 位）**最早**的内容可读版本。
 *
 * 用户 2026-10-14：想看「这个月从月初到现在一共改了什么」——
 * 基线取本月第一条记录，总览条显示的就是整月的累计改动。
 */
export function selectMonthFirstBaseline(
	versions: BaselineCandidate[],
	todayKey: string,
): { ref: string; timestamp?: string; versionNo?: number } | null {
	const month = todayKey.slice(0, 7);
	let best: BaselineCandidate | null = null;
	for (const v of versions) {
		const day = (v.timestamp ?? "").slice(0, 10);
		if (!day.startsWith(month) || v.hasContent === false) continue;
		if (!best || day < (best.timestamp ?? "").slice(0, 10)) best = v;
	}
	return best
		? { ref: best.ref, timestamp: best.timestamp, versionNo: best.versionNo }
		: null;
}
