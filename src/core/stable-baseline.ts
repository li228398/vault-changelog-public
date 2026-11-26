// 编辑器两套变更可视化的**共享基线解析**：
//   1. 右侧「变更总览条」（ui/change-ruler）
//   2. 文档内行背景（ui/editor-diff 的 .vc-ediff-add）
// 两者必须共用同一基线，否则高亮的行不一致；且若用「上一记录版本」做基线，
// 快照后端每 3 秒前进一次会让高亮在打字过程中漂移。
// 因此统一在此解析「稳定基线」并**按路径冻结**（取到即不变，切换 / 关闭文件时失效）。

import type VaultChangelog from "../main";
import {
	selectMonthFirstBaseline,
	selectPrevStableBaseline,
	selectStableBaseline,
} from "./baseline-select";

export interface StableBaseline {
	ref: string;
	/** 基线全文。 */
	content: string;
	/** 基线日期 YYYY-MM-DD（取自版本 timestamp 前 10 位）。 */
	day?: string;
	/** 基线版本号（第几次改动）。 */
	versionNo?: number;
}

/** 总览条（与文档内行背景共用）的基线口径。 */
export type BaselineMode = "lastStable" | "prevStable" | "monthFirst";

/** 本地日期 YYYY-MM-DD（避免 toISOString 的 UTC 偏移导致错位）。 */
export function localDateKey(d: Date): string {
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

/** 冻结缓存（key=文件路径）：取到有效基线后不再随「快照记录」前移。 */
const frozen = new Map<string, StableBaseline>();
/**
 * 冻结缓存上限。缓存里存的是**基线全文**，而只有「切文件 / 关编辑器」才会失效对应路径，
 * 长会话里不断打开新文件会无界增长 —— 超出上限就淘汰最早冻结的一条（它下次会被重新取一次）。
 */
const MAX_FROZEN = 50;

/** 某文件的基线是否已冻结（测试用于校验「取到 null 不冻结」）。 */
export function isBaselineFrozen(path: string): boolean {
	return frozen.has(path);
}

/** 丢弃某文件的冻结基线（切换 / 关闭文件时使用），下次重新取最新稳定版本。 */
export function invalidateBaseline(path: string): void {
	frozen.delete(path);
}

/** 丢弃全部冻结基线（开关关闭 / 测试隔离）。 */
export function clearBaselines(): void {
	frozen.clear();
}

/** 图例文案：`基线 2026-09-16 · v12`；无日期 / 版本号时退回 ref。 */
export function baselineLabel(bl: StableBaseline): string {
	const parts: string[] = [];
	if (bl.day) parts.push(bl.day);
	if (typeof bl.versionNo === "number") parts.push(`v${bl.versionNo}`);
	return `基线 ${parts.length ? parts.join(" · ") : bl.ref}`;
}

/**
 * 取某文件的稳定基线（全文 + 图例元数据）；拿不到返回 null（调用方应「不画 / 不标」）。
 * - Git 后端：工作区 vs 最近一次提交（提交是用户动作，不是临时快照）。
 * - 快照后端：最近一个「日期 < 今日」的稳定日版本（当日临时快照不做基线）。
 * - 取到即冻结；**返回 null 不冻结**，下次重算再尝试（避免无历史文件被永久压制）。
 */
export async function getStableBaseline(
	plugin: VaultChangelog,
	path: string,
): Promise<StableBaseline | null> {
	const hit = frozen.get(path);
	if (hit) return hit;
	const src = plugin.changeSource;
	if (!src) return null;
	try {
		const hist = await src.getFileHistory(path);
		if (hist.versions.length === 0) return null;
		// settings 可能缺省（旧 data.json / 测试桩）→ 一律兜底默认口径
		const mode: BaselineMode =
			(plugin.settings as { changeRulerBaseline?: BaselineMode } | undefined)
				?.changeRulerBaseline ?? "lastStable";
		const todayKey = localDateKey(new Date());
		let picked: { ref: string; timestamp?: string; versionNo?: number } | null = null;
		if (src.type === "git") {
			// 真实提交列表（WORKING 是工作区当前内容，不是历史版本）
			const commits = hist.versions.filter((v) => v.ref !== "WORKING");
			if (commits.length === 0) return null;
			// git 的提交是用户动作，没有「当日临时快照」问题；三种口径都直接按序取：
			//   lastStable=最近一次提交；prevStable=再往前一次；monthFirst=本月最早一次
			const v =
				mode === "prevStable"
					? (commits[1] ?? commits[0])
					: mode === "monthFirst"
						? [...commits]
								.filter((c) => (c.timestamp ?? "").slice(0, 7) === todayKey.slice(0, 7))
								.sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? ""))[0] ??
							commits[commits.length - 1]
						: commits[0];
			if (v.hasContent === false) return null;
			picked = { ref: v.ref, timestamp: v.timestamp, versionNo: v.versionNo };
		} else {
			const sel =
				mode === "prevStable"
					? selectPrevStableBaseline(hist.versions, todayKey)
					: mode === "monthFirst"
						? selectMonthFirstBaseline(hist.versions, todayKey)
						: selectStableBaseline(hist.versions, todayKey);
			// 选不出（如本月还没有任何记录）→ 退回默认口径，总览条不至于空着
			const fallback =
				sel ?? (mode === "lastStable" ? null : selectStableBaseline(hist.versions, todayKey));
			if (!fallback) return null;
			const v = hist.versions.find((x) => x.ref === fallback.ref);
			if (!v || v.hasContent === false) return null;
			picked = {
				ref: fallback.ref,
				timestamp: fallback.timestamp ?? v.timestamp,
				versionNo: fallback.versionNo ?? v.versionNo,
			};
		}
		const content = await src.getFileContent(picked.ref, path);
		const bl: StableBaseline = {
			ref: picked.ref,
			content,
			day: picked.timestamp ? picked.timestamp.slice(0, 10) : undefined,
			versionNo: picked.versionNo,
		};
		frozen.set(path, bl);
		// 超上限淘汰最早冻结的一条（Map 保持插入顺序；被淘汰的文件下次会重新冻结一次）
		if (frozen.size > MAX_FROZEN) {
			const oldest = frozen.keys().next().value as string | undefined;
			if (oldest !== undefined) frozen.delete(oldest);
		}
		return bl;
	} catch {
		return null;
	}
}
