// 导出重复判定（2026-10-15 T7）：把原先埋在看板里的判重逻辑抽成共享模块，
// 供「按区间导出（多格式）」弹窗做「这些自上次导出未变」的预警。
//
// 两层判重（从粗到细）：
//  ① 区间重叠预筛：候选导出记录的 [from,to] 必须与本次区间有交集；
//  ② 内容指纹精确比对：记录里的 files（path → versionAt）与「本次区间各文件的末态版本时间」
//     完全一致，才算「真的重复」。任一文件在区间末态变过 → 不算重复（用户正是改了才重导）。
//     老记录没有 files 字段（早期版本）→ 退化为「区间重叠即疑似重复」，文案里注明不确定。
//
// 判重权威在**导出记录层**（`ExportRecord.files[].versionAt`），不依赖笔记里的「文件导出批次」字段
// （那是给人看 / 跨插件读的只读镜像）。

import type VaultChangelog from "../main";
import type { ChangeStatus } from "../models";
import { collectRangeFingerprints, type ExportRecord } from "./export-zip";

export interface DupCheckResult {
	record: ExportRecord;
	/** true = 指纹精确命中（内容确实一字未变）；false = 仅区间重叠（老记录无指纹 / 本次未传 statuses） */
	exact: boolean;
}

/**
 * 纯函数：从历史导出记录里找与本区间重复的最近一条。
 * @param history 全部导出记录，需为**时间倒序**（最新在前；`exportHistory.getAll()` 即此序）
 * @param currentFps 本次区间的文件指纹（path → 末态 versionAt）；缺省则只做区间预筛
 */
export function findOverlappingExport(
	history: ExportRecord[],
	from: string,
	to: string,
	currentFps?: Map<string, string>,
): DupCheckResult | null {
	for (const rec of history) {
		// 快速预筛：区间必须重叠
		if (from > rec.to || to < rec.from) continue;
		// 无指纹信息（老记录无 files 字段 / 本次不算指纹）→ 退化为区间重叠判重
		if (!currentFps || !rec.files || rec.files.length === 0) return { record: rec, exact: false };
		// 文件数不同 → 导出内容不同 → 不重复，继续看下一个历史记录（不要误报为重复）
		if (rec.files.length !== currentFps.size) continue;
		let same = true;
		for (const f of rec.files) {
			if (currentFps.get(f.path) !== f.versionAt) {
				same = false;
				break;
			}
		}
		if (same) return { record: rec, exact: true };
	}
	return null;
}

/**
 * 算本次区间的文件指纹后再比对。
 * statuses 为空（Markdown 整月导出这类聚合导出）时跳过指纹，仅做区间重叠预筛。
 */
export async function checkDuplicateExport(
	plugin: VaultChangelog,
	from: string,
	to: string,
	statuses?: ChangeStatus[],
): Promise<DupCheckResult | null> {
	const src = plugin.changeSource;
	if (!src) return null;
	let fps: Map<string, string> | undefined;
	if (statuses && statuses.length > 0) {
		try {
			fps = await collectRangeFingerprints(src, from, to, statuses);
		} catch {
			fps = undefined;
		}
	}
	return findOverlappingExport(plugin.exportHistory.getAll(), from, to, fps);
}

/** 预警文案（UI 与测试共用同一口径，避免只在 UI 里硬编码字符串）。 */
export function dupNoticeText(res: DupCheckResult): string {
	const when = (res.record.at ?? "").slice(0, 10) || "上次";
	return res.exact
		? `这些内容和上次导出（${when}）完全一样，期间没有新变化 —— 再导一次结果与上次相同。`
		: `这个区间与上次导出（${when}）重叠；若期间没有新改动，导出结果会与上次重复。`;
}
