// SnapshotBackend 的内部索引格式（类 git 的 reflog）。
// 该格式仅供 SnapshotBackend 内部使用，不是 UI 数据契约（UI 只认 models.ts）。

import type { ChangeStatus } from "../models";

// v1 → v2：新增按月索引 monthIndex（读取时直达目标月份桶，避免遍历全部文件全部版本）。
export const INDEX_VERSION = 2;

/** 单个版本在索引中的记录（对应物理快照 blob）。 */
export interface IndexVersion {
	ref: string; // 快照 id（同时是物理文件名基名）
	timestamp: string; // ISO 8601
	addedLines: number;
	removedLines: number;
	words: number; // 该版本字数
	status: ChangeStatus; // 产生该版本时的动作
	netWords?: number; // 录制时相对上一版本的净字数；持久化以避免快照裁剪后基准丢失导致增/减字失真
	message?: string; // 手动标签（可选）
	blob: string; // 物理文件名（snapshots/ 下），如 "<ref>.gz" / "<ref>.txt"
	recovered?: boolean; // 基线 blob 已被 pruneRedundantBaselines 回收（仅留元数据，内容已清空）
	versionNo?: number; // 单调递增版本号（第几次改动）；旧数据/未升级为 undefined
}

/** 单文件的完整记录。 */
export interface IndexFileEntry {
	path: string; // 相对 vault 根
	createdAt: string; // 首个版本时间；删除后重建会重置（本月新增口径）
	currentStatus: ChangeStatus;
	deleted: boolean; // 当前是否处于已删除状态
	renamedTo?: string; // 若被重命名，指向新路径（历史保留在新路径）
	versions: IndexVersion[];
	recovered?: boolean; // 该文件记录由 journal 自愈重建（数据可能不完整）
	/** 累计改动序号上限：每次 recordVersion 自增，即使旧版本被保留策略删除也不回退；派生 versionNo 的权威来源。 */
	maxVersionNo?: number;
}

/**
 * 按月索引中的一条变更记录（getFileChanges 的持久化来源）。
 * 字段与 UI 的 FileChange 一一对应，读取时几乎零加工，直达目标月份桶。
 * path 冗余存储以支持重命名迁移与直接产出。
 */
export interface MonthChange {
	path: string;
	ref: string;
	timestamp: string; // ISO 8601
	status: ChangeStatus;
	addedLines: number;
	removedLines: number;
	words: number; // 该版本字数
	netWords: number; // 相对上一版本的净字数（录制时已确定）
}

/** 某日聚合统计（DayEntry 的持久化来源，单一数据源）。 */
export interface DailyStat {
	added: number; // 当日新增文件数
	modified: number; // 当日修改文件数
	deleted: number; // 当日删除文件数
	renamed: number; // 当日重命名/移动文件数（文件级事件，不计字数）
	totalChanges: number; // = added + modified + deleted + renamed
}

/** `.repo-dashboard/_index.json` 的完整结构。 */
export interface SnapshotIndex {
	version: number;
	files: Record<string, IndexFileEntry>;
	dailyStats: Record<string, DailyStat>; // key = YYYY-MM-DD
	monthIndex: Record<string, MonthChange[]>; // key = YYYY-MM，getFileChanges 直达游标
	baselineDone?: boolean; // 是否已建立初始基线，避免重复全量扫描
	abandonedBuckets?: string[]; // 经自愈确认损坏且无法恢复/删除的桶名，loadIndex 跳过，避免反复 heal 死循环
}

export function emptyIndex(): SnapshotIndex {
	return {
		version: INDEX_VERSION,
		files: {},
		dailyStats: {},
		monthIndex: {},
		baselineDone: false,
		abandonedBuckets: [],
	};
}

/**
 * 索引自愈护栏（路线图 #1 · 索引写损坏自愈增强）。
 * 把任何来源（磁盘读取/旧版本/第三方覆盖/同步冲突）得到的「可能不完整或脏」对象，
 * 规整为结构完整的 SnapshotIndex，绝不抛异常、绝不静默丢全部历史。
 *
 * 设计要点：
 * - 顶层 files / dailyStats / monthIndex 缺省补空对象；baselineDone 缺省 false。
 * - 每个 file 的 versions 必须是数组，缺失/非数组一律规整为 []，避免下游 .filter/.forEach 崩。
 * - version 字段缺失时给安全默认（status 默认 "modified"，必填字符串补 ""）。
 * - 不修改入参，返回新对象，便于测试与可预测。
 */
export function normalizeIndex(raw: unknown): SnapshotIndex {
	const out: SnapshotIndex = {
		version: INDEX_VERSION,
		files: {},
		dailyStats: {},
		monthIndex: {},
		baselineDone: false,
		abandonedBuckets: [],
	};

	if (!raw || typeof raw !== "object") return out;

	const r = raw as Record<string, unknown>;
	if (typeof r.version === "number" && Number.isFinite(r.version)) {
		out.version = r.version;
	}
	if (typeof r.baselineDone === "boolean") {
		out.baselineDone = r.baselineDone;
	}
	if (Array.isArray(r.abandonedBuckets)) {
		out.abandonedBuckets = r.abandonedBuckets.filter(
			(x): x is string => typeof x === "string",
		);
	}

	if (r.files && typeof r.files === "object") {
		for (const [path, val] of Object.entries(r.files)) {
			if (!val || typeof val !== "object") continue;
			const f = val as Record<string, unknown>;
			const versions = Array.isArray(f.versions)
				? (f.versions as unknown[])
						.filter((v) => v && typeof v === "object")
						.map((v) => {
							const ver = v as Record<string, unknown>;
							const ref =
								typeof ver.ref === "string" ? ver.ref : "";
							return {
								ref,
								timestamp:
									typeof ver.timestamp === "string"
										? ver.timestamp
										: "",
								addedLines:
									typeof ver.addedLines === "number"
										? ver.addedLines
										: 0,
								removedLines:
									typeof ver.removedLines === "number"
										? ver.removedLines
										: 0,
								words:
									typeof ver.words === "number" ? ver.words : 0,
								status:
									(ver.status as ChangeStatus) ?? "modified",
								netWords:
									typeof ver.netWords === "number"
										? ver.netWords
										: undefined,
								message:
									typeof ver.message === "string"
										? ver.message
										: undefined,
								blob:
									typeof ver.blob === "string" ? ver.blob : ref,
								recovered:
									ver.recovered === true ? true : undefined,
								versionNo:
									typeof ver.versionNo === "number"
										? ver.versionNo
										: undefined,
							} as IndexVersion;
						})
				: [];
			let createdAt = "";
			if (typeof f.createdAt === "string") {
				createdAt = f.createdAt;
			} else if (versions.length > 0) {
				createdAt = versions[0].timestamp; // 兜底：用最早版本时间
			}
			out.files[path] = {
				path,
				createdAt,
				currentStatus:
					(ver_currentStatus(f.currentStatus)) ?? "modified",
				deleted: f.deleted === true,
				renamedTo:
					typeof f.renamedTo === "string" ? f.renamedTo : undefined,
				maxVersionNo:
					typeof f.maxVersionNo === "number" ? f.maxVersionNo : undefined,
				versions,
			};
		}
	}

	if (r.dailyStats && typeof r.dailyStats === "object") {
		for (const [k, val] of Object.entries(r.dailyStats)) {
			if (!val || typeof val !== "object") continue;
			const d = val as Record<string, unknown>;
			out.dailyStats[k] = {
				added: typeof d.added === "number" ? d.added : 0,
				modified: typeof d.modified === "number" ? d.modified : 0,
				deleted: typeof d.deleted === "number" ? d.deleted : 0,
				renamed: typeof d.renamed === "number" ? d.renamed : 0,
				totalChanges:
					typeof d.totalChanges === "number" ? d.totalChanges : 0,
			};
		}
	}

	if (r.monthIndex && typeof r.monthIndex === "object") {
		for (const [k, val] of Object.entries(r.monthIndex)) {
			if (!Array.isArray(val)) continue;
			out.monthIndex[k] = val
				.filter((m) => m && typeof m === "object")
				.map((m) => {
					const mc = m as Record<string, unknown>;
					return {
						path: typeof mc.path === "string" ? mc.path : "",
						ref: typeof mc.ref === "string" ? mc.ref : "",
						timestamp:
							typeof mc.timestamp === "string" ? mc.timestamp : "",
						status: (mc.status as ChangeStatus) ?? "modified",
						addedLines:
							typeof mc.addedLines === "number" ? mc.addedLines : 0,
						removedLines:
							typeof mc.removedLines === "number"
								? mc.removedLines
								: 0,
						words: typeof mc.words === "number" ? mc.words : 0,
						netWords:
							typeof mc.netWords === "number" ? mc.netWords : 0,
					} as MonthChange;
				});
		}
	}

	return out;
}

function ver_currentStatus(s: unknown): ChangeStatus | undefined {
	return (s as ChangeStatus) ?? undefined;
}

/** 将某日某状态计数 +1（新版本产生时调用）。 */
export function bumpDailyStat(
	index: SnapshotIndex,
	date: string,
	status: ChangeStatus,
): void {
	const stat =
		index.dailyStats[date] ??
		(index.dailyStats[date] = {
			added: 0,
			modified: 0,
			deleted: 0,
			renamed: 0,
			totalChanges: 0,
		});
	stat[status]++;
	stat.totalChanges++;
}

/**
 * 从 files[].versions 重新聚合 dailyStats（自愈）。
 * 修复 pruneRedundantBaselines 旧逻辑误回退 modified 单版本文件计数导致
 * dailyStats 与 files/monthIndex 不一致的问题。
 * 注意：recovered 版本（journal 自愈重建，blob 已回收）仍代表「当日真实发生过变动」，
 * 必须计入 dailyStats，否则经自愈恢复的文件其变动会在热力图/日历上整体消失
 * （表现为某月整月为空）。仅当内容 blob 被读取时返回空（readBlob 已防护），
 * 不影响计数统计。
 */
export function rebuildDailyStats(index: SnapshotIndex): boolean {
	const next: Record<string, DailyStat> = {};
	const ensure = (date: string): DailyStat =>
		(next[date] ??= {
			added: 0,
			modified: 0,
			deleted: 0,
			renamed: 0,
			totalChanges: 0,
		});
	for (const entry of Object.values(index.files)) {
		if (entry.renamedTo) continue;
		for (const v of entry.versions) {
			// 健壮性：个别版本 timestamp 缺失/非字符串时跳过，避免一个坏版本拖垮全库自愈
			if (!v.timestamp || typeof v.timestamp !== "string") continue;
			const d = v.timestamp.slice(0, 10);
			const st = ensure(d);
			st[v.status]++;
			st.totalChanges++;
		}
	}
	const cur = index.dailyStats;
	const curStr = JSON.stringify(cur);
	const nextStr = JSON.stringify(next);
	if (curStr === nextStr) return false;
	index.dailyStats = next;
	return true;
}

/** YYYY-MM-DD（本地时区）。 */
export function toDateKey(d: Date): string {
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

/** 判断某 YYYY-MM-DD 是否属于某 YYYY-MM。 */
export function dateInMonth(dateKey: string, month: string): boolean {
	return dateKey.startsWith(month + "-");
}

/** 从 ISO timestamp 取 YYYY-MM 月份键。 */
export function monthOf(timestamp: string): string {
	return timestamp.slice(0, 7);
}

/** 向按月索引追加一条变更（录制新版本时调用）。 */
export function pushMonthChange(index: SnapshotIndex, mc: MonthChange): void {
	const m = monthOf(mc.timestamp);
	const bucket = (index.monthIndex[m] ??= []);
	// 防重复：同一 ref 已存在则不再追加（避免并发/重复事件导致索引损坏）
	if (!bucket.some((c) => c.ref === mc.ref)) {
		bucket.push(mc);
	}
}

/** 从按月索引移除某个 ref 的记录（裁剪 / 忽略版本时调用）。 */
export function removeMonthChangeByRef(
	index: SnapshotIndex,
	month: string,
	ref: string,
): void {
	const bucket = index.monthIndex[month];
	if (!bucket) return;
	const i = bucket.findIndex((c) => c.ref === ref);
	if (i >= 0) bucket.splice(i, 1);
	if (bucket.length === 0) delete index.monthIndex[month];
}

/**
 * 从 files 全量重建按月索引（首次升级 / 索引损坏时的自愈）。
 * 与 getFileChanges 的 renamedTo 语义一致：已迁移到新路径的旧记录跳过。
 */
export function rebuildMonthIndex(index: SnapshotIndex): void {
	const mi: Record<string, MonthChange[]> = {};
	for (const entry of Object.values(index.files)) {
		if (entry.renamedTo) continue; // 历史已迁移到新路径
		let prevWords = 0;
		for (const v of entry.versions) {
			const netWords =
				v.netWords ??
				(v.status === "added" ? v.words : v.words - prevWords);
			(mi[monthOf(v.timestamp)] ??= []).push({
				path: entry.path,
				ref: v.ref,
				timestamp: v.timestamp,
				status: v.status,
				addedLines: v.addedLines,
				removedLines: v.removedLines,
				words: v.words,
				netWords,
			});
			prevWords = v.words;
		}
	}
	index.monthIndex = mi;
}
