// 快照物理存储层：负责 .repo-dashboard/ 下索引与快照 blob 的读写，
// 使用 Obsidian vault.adapter（桌面/移动端通用），gzip 走纯 JS 的 pako。

import { DataAdapter, normalizePath } from "obsidian";
import * as pako from "pako";
import { logWarn } from "../core/log";
import type { ChangeStatus } from "../models";
import {
	SnapshotIndex,
	emptyIndex,
	normalizeIndex,
	INDEX_VERSION,
	rebuildDailyStats,
	rebuildMonthIndex,
	IndexFileEntry,
	IndexVersion,
} from "./snapshot-index";
import { swallow } from '../core/swallow'

/** 单个缓存文件条目（用于设置页「缓存文件管理」展示与单文件删除）。 */
export interface CacheFileEntry {
	name: string;
	path: string;
	size: number;
	/** 是否为索引中仍被引用的有效快照（false = 孤儿，可安全删除）。 */
	referenced: boolean;
	kind: "index" | "blob";
}

/** 索引体检结果（手动触发诊断用，只读不写）。 */
export interface IndexDiagnoseResult {
	/** 已索引文件总数。 */
	fileCount: number;
	/** 经 journal 自愈重建（数据可能不完整）的文件数。 */
	recoveredCount: number;
	/** 增量 journal 行数（冗余备份厚度）。 */
	journalLines: number;
	/** 当前仍损坏且未自愈的分片桶数量（启动自愈后通常归 0）。 */
	corruptBuckets: number;
	/** 是否健康（无自愈重建项）。 */
	healthy: boolean;
}

/** 增量 journal 最大行数；超过则压缩为各 path 最新一条快照，避免无限增长。 */
const JV_MAX_LINES = 2000;

export class SnapshotStore {
	private adapter: DataAdapter;
	readonly rootDir: string;
	readonly snapshotsDir: string;
	readonly filesDir: string;
	readonly indexPath: string;
	readonly journalPath: string;
	private compress: boolean;
	/** loadIndex 发现的待自愈损坏桶（热路径只记录，不处理）。 */
	pendingCorruptBuckets: string[] = [];
	/** 最近一次 loadIndex 得到的完整索引（heal/diagnose 读取 abandonedBuckets 用）。 */
	index: SnapshotIndex = emptyIndex();

	constructor(adapter: DataAdapter, storageDir: string, compress: boolean) {
		this.adapter = adapter;
		// 强制解析为「相对 vault 根」的目录（跨端安全）：剥离任何 Windows 盘符或
		// 绝对根前缀，避免 storageDir 被误填为绝对路径时在各端定位错乱。
		const base = normalizePath(
			(storageDir || "")
				.replace(/^[a-zA-Z]:[\\/]+/, "")
				.replace(/^[\\/]+/, "")
				.replace(/[\\/]+$/, "") || ".repo-dashboard",
		);
		this.rootDir = base;
		this.snapshotsDir = normalizePath(`${base}/snapshots`);
		this.filesDir = normalizePath(`${base}/files`);
		this.indexPath = normalizePath(`${base}/_index.json`);
		this.journalPath = normalizePath(`${base}/_vc_journal.jsonl`);
		this.compress = compress;
	}

	async ensureDirs(): Promise<void> {
		if (!(await this.adapter.exists(this.rootDir))) {
			await this.adapter.mkdir(this.rootDir);
		}
		if (!(await this.adapter.exists(this.snapshotsDir))) {
			await this.adapter.mkdir(this.snapshotsDir);
		}
		if (!(await this.adapter.exists(this.filesDir))) {
			await this.adapter.mkdir(this.filesDir);
		}
	}

	/** 按 path 的 djb2 哈希取模 256 分桶（路线图 #1 索引分片）。分布均匀且确定。 */
	private static bucketOf(path: string): string {
		let h = 5381;
		for (let i = 0; i < path.length; i++) {
			h = ((h << 5) + h + path.charCodeAt(i)) >>> 0;
		}
		return "f" + (h % 256).toString().padStart(3, "0");
	}

	/** 原子写 JSON（tmp → rename，失败回退直接覆盖写 + 读回校验）。供索引主文件与各分桶复用。 */
	private async writeJsonAtomic(path: string, obj: unknown): Promise<void> {
		const data = JSON.stringify(obj);
		const tmp = path + ".tmp";
		try {
			await this.adapter.write(tmp, data);
			try {
				if (await this.adapter.exists(path)) {
					await this.adapter.remove(path);
				}
			} catch (e) {
			  /* ignore */
			  swallow('backends/snapshot-store:silent', e)
			}
			await this.adapter.rename(tmp, path);
			return;
		} catch {
			// OneDrive 等同步盘 rename 常失败 → 直接覆盖写 + 读回校验
			let lastErr: unknown = null;
			for (let attempt = 0; attempt < 3; attempt++) {
				try {
					await this.adapter.write(path, data);
					const back = await this.adapter.read(path);
					JSON.parse(back); // 校验落盘内容可解析（损坏则抛异常进入重试）
					lastErr = null;
					break;
				} catch (e) {
					lastErr = e;
					await new Promise((r) => setTimeout(r, 200));
				}
			}
			try { await this.adapter.remove(tmp); } catch (e) {
			  /* ignore */
			  swallow('backends/snapshot-store:silent', e)
			}
			if (lastErr) throw lastErr;
		}
	}

	// ---- 索引读写 ----

	async loadIndex(): Promise<SnapshotIndex> {
		try {
			if (!(await this.adapter.exists(this.indexPath))) return emptyIndex();
			let parsed = JSON.parse(await this.adapter.read(this.indexPath));
			// 旧版单文件布局（主索引含 files）→ 一次性迁移到分片，不阻塞读取
			if (parsed && parsed.files && Object.keys(parsed.files).length) {
				await this.migrateFromLegacy(parsed);
				parsed = JSON.parse(await this.adapter.read(this.indexPath));
			}
			// 主索引不含 files（或迁移后已去掉）；files 从分桶聚合
			const merged: any = { ...parsed, files: {} };
			// 已确认损坏且自愈放弃的桶：loadIndex 跳过，不再触发反复 heal/告警（自愈死循环闭环）
			const abandoned = new Set<string>(
				Array.isArray(parsed.abandonedBuckets) ? parsed.abandonedBuckets : [],
			);
			const corruptBuckets: string[] = [];
			if (await this.adapter.exists(this.filesDir)) {
				const listing = await this.adapter.list(this.filesDir);
				for (const full of listing.files) {
					if (!full.endsWith(".json")) continue;
					// adapter.list() 返回完整路径（如 ".repo-dashboard/files/f042.json"）：
					// 短名仅用于判桶名，读路径必须用完整路径，否则路径翻倍导致分桶读不到（S2）。
					const name = full.split("/").pop() ?? full;
					const bucketName = name.replace(/\.json$/, "");
					if (abandoned.has(bucketName)) continue; // 自愈已放弃，跳过避免死循环
					const bucketPath = full;
					try {
						const bucket = JSON.parse(await this.adapter.read(bucketPath));
						if (bucket && bucket.files && typeof bucket.files === "object") {
							Object.assign(merged.files, bucket.files);
						} else {
							// 桶结构非法（空 / 缺 files 字段）→ 视为损坏，走 journal 兜底
							corruptBuckets.push(bucketName);
						}
					} catch {
						// 单桶损坏 → 该桶文件历史丢失，其余桶完好（路线图 #1 每桶自愈）
						// 注意：此处不再逐桶 console.warn（61 个坏桶会刷屏阻塞 UI 渲染），
						// 统一在循环结束后汇总一次告警（见下方 corruptBuckets.length 分支）。
						corruptBuckets.push(bucketName);
					}
				}
			}
			// 注意：损坏桶的「重建+写回」已从 loadIndex 热路径移除（原逻辑在启用/启动时同步
			// 重建整份 journal 并串行写回所有损坏桶，61 个桶时直接阻塞事件循环导致 Obsidian 卡死）。
			// 现在 loadIndex 只做「只读聚合」：把损坏桶名记到内存，立即返回可用索引；
			// 真正的自愈由 init() 在启动后通过 setTimeout 异步跑 healCorruptBuckets()，不阻塞 UI。
			if (corruptBuckets.length) {
				this.pendingCorruptBuckets = corruptBuckets;
				logWarn(
					`[VaultChangelog] 发现 ${corruptBuckets.length} 个损坏分片桶，将在后台异步自愈（不阻塞启动）`,
				);
			}
			// 自愈护栏：规整任意布局为完整 SnapshotIndex，不抛异常、不丢历史
			const result = normalizeIndex(merged);
			this.index = result;
			return result;
		} catch (e) {
			// 主索引（或分片）解析失败：尝试用增量 journal 重建，避免「丢全部历史」
			logWarn("[VaultChangelog] 主索引解析失败，尝试 journal 自愈：", e instanceof Error ? e.message : String(e));
			const rebuilt = await this.rebuildFromJournal();
			if (rebuilt) {
				logWarn(
					`[VaultChangelog] journal 自愈成功，重建 ${Object.keys(rebuilt.files).length} 个文件的版本指针`,
				);
				this.index = rebuilt;
				return rebuilt;
			}
			this.index = emptyIndex();
			return emptyIndex();
		}
	}

	/** 索引体检：加载索引并统计健康度（不含写操作，只读报告，用于手动触发诊断）。 */
	async diagnose(): Promise<IndexDiagnoseResult> {
		const idx = await this.loadIndex();
		const files = Object.values(idx.files);
		const recoveredCount = files.filter((f) =>
			f.versions.some((v) => (v as any).recovered),
		).length;
		let journalLines = 0;
		if (await this.adapter.exists(this.journalPath)) {
			const raw = await this.adapter.read(this.journalPath);
			journalLines = raw.split("\n").filter(Boolean).length;
		}
		// 实时扫描未自愈的损坏桶数量（loadIndex 已自愈写回的桶此处不再计入）
		const abandoned = new Set<string>(this.index.abandonedBuckets ?? []);
		let corruptBuckets = 0;
		const corruptNames: string[] = [];
		if (await this.adapter.exists(this.filesDir)) {
			const listing = await this.adapter.list(this.filesDir);
			for (const full of listing.files) {
				if (!full.endsWith(".json")) continue;
				// adapter.list() 返回完整路径：短名仅用于判桶名，读路径用完整路径（S2 修复）。
				const name = full.split("/").pop() ?? full;
				const bucketName = name.replace(/\.json$/, "");
				if (abandoned.has(bucketName)) continue; // 已放弃的桶跳过，避免反复告警
				const bucketPath = full;
				try {
					const bucket = JSON.parse(await this.adapter.read(bucketPath));
					if (!(bucket && bucket.files && typeof bucket.files === "object")) {
						corruptBuckets++;
						corruptNames.push(bucketName);
					}
				} catch {
					corruptBuckets++;
					corruptNames.push(bucketName);
				}
			}
		}
		// 把当前扫描到的损坏桶也登记为待自愈（供手动「一键修复」调用 healCorruptBuckets 时使用）
		if (corruptNames.length) {
			this.pendingCorruptBuckets = [
				...new Set([...this.pendingCorruptBuckets, ...corruptNames]),
			];
		}
		return {
			fileCount: files.length,
			recoveredCount,
			journalLines,
			corruptBuckets,
			healthy: recoveredCount === 0 && corruptBuckets === 0,
		};
	}

	/** 旧版单文件 _index.json（含 files）迁移到分片布局：files 写入 files/ 分桶，主索引去掉 files。幂等。 */
	private async migrateFromLegacy(parsed: any): Promise<void> {
		await this.ensureDirs();
		const byBucket: Record<string, Record<string, IndexFileEntry>> = {};
		for (const [path, entry] of Object.entries(parsed.files) as [string, IndexFileEntry][]) {
			const b = SnapshotStore.bucketOf(path);
			(byBucket[b] ??= {})[path] = entry;
		}
		for (const [b, files] of Object.entries(byBucket)) {
			await this.writeJsonAtomic(normalizePath(`${this.filesDir}/${b}.json`), { files });
		}
		const main = {
			version: parsed.version ?? INDEX_VERSION,
			baselineDone: !!parsed.baselineDone,
			dailyStats: parsed.dailyStats ?? {},
			monthIndex: parsed.monthIndex ?? {},
			abandonedBuckets: Array.isArray(parsed.abandonedBuckets)
				? parsed.abandonedBuckets
				: [],
		};
		await this.writeJsonAtomic(this.indexPath, main);
	}

	/**
	 * 落盘主索引 + files 分片。
	 * @param dirty 可选：本批次变更到的文件路径集合。提供后**只重写这些路径所属的分桶**
	 *   （其余 256 个分桶磁盘内容不变），把每次落盘的 IO 从「全量 256 桶」降到「仅脏桶」，
	 *   彻底消除大库下「改一个文件却重写全部分片」的磁盘风暴。不提供（undefined）则退化为
	 *   全量写（用于首次加载 / 自愈后 / flush 兜底等需要整体落盘的场景）。
	 */
	async saveIndex(index: SnapshotIndex, dirty?: Set<string>): Promise<void> {
		// 路线图 #1 分片：主索引不含 files；files 按哈希分桶写入 files/ 目录。
		await this.ensureDirs();
		const main = {
			version: index.version ?? INDEX_VERSION,
			baselineDone: !!index.baselineDone,
			dailyStats: index.dailyStats,
			monthIndex: index.monthIndex,
			// 关键：abandonedBuckets 必须持久化到主索引，否则自愈标记「放弃」的损坏桶
			// 下次启动 loadIndex 读不到（parsed.abandonedBuckets=undefined）→ 225 个坏桶反复被
			// 重新发现 + 反复告警 + 反复 heal，形成「每次进入都报损坏桶/重载基线」的死循环。
			abandonedBuckets: Array.isArray(index.abandonedBuckets)
				? index.abandonedBuckets
				: [],
		};
		await this.writeJsonAtomic(this.indexPath, main);

		// 分桶写 files
		const byBucket: Record<string, Record<string, IndexFileEntry>> = {};
		for (const [path, entry] of Object.entries(index.files)) {
			const b = SnapshotStore.bucketOf(path);
			(byBucket[b] ??= {})[path] = entry;
		}
		if (dirty && dirty.size > 0) {
			// 增量模式：仅重写脏桶，其余保持磁盘原状
			const dirtyBuckets = new Set<string>();
			for (const p of dirty) dirtyBuckets.add(SnapshotStore.bucketOf(p));
			for (const b of dirtyBuckets) {
				const files = byBucket[b] ?? {};
				await this.writeJsonAtomic(normalizePath(`${this.filesDir}/${b}.json`), { files });
			}
		} else {
			// 全量模式：所有分桶重写（兼容首载 / 自愈 / flush）
			for (const [b, files] of Object.entries(byBucket)) {
				await this.writeJsonAtomic(normalizePath(`${this.filesDir}/${b}.json`), { files });
			}
		}
		// 路线图 #1 自愈增强：每次保存追加一行增量 journal（类 git packfile 的写入流水账），
		// 主索引/分片完全损坏时可用它重建版本指针，避免「丢全部历史」。
		await this.appendJournal(index, dirty);
	}

	/**
	 * 追加一条增量 journal 记录（JSONL）：本批次各文件最新版本的指针快照。
	 * 仅 append，不阻塞主流程；失败静默（journal 是冗余备份，不影响主索引写入）。
	 * @param dirty 提供后只追加这些路径的 journal 行（增量模式）；不提供则全量遍历所有文件。
	 */
	private async appendJournal(index: SnapshotIndex, dirty?: Set<string>): Promise<void> {
		try {
			const lines: string[] = [];
			const iterate =
				dirty && dirty.size > 0
					? [...dirty].map((p) => index.files[p]).filter(Boolean)
					: Object.values(index.files);
			for (const entry of iterate) {
				if (!entry || entry.renamedTo) continue; // 已迁移到新路径，旧记录不进流水账
				const v = entry.versions[entry.versions.length - 1];
				if (!v) continue;
				lines.push(
					JSON.stringify({
						t: v.timestamp,
						path: entry.path,
						ref: v.ref,
						blob: v.blob ?? v.ref,
						status: v.status,
						words: v.words,
						netWords: v.netWords ?? 0,
					}),
				);
			}
			if (lines.length === 0) return;
			await this.ensureDirs();
			// 限制 journal 体积：超过 JV_MAX_LINES 时压缩为上一次全量快照（仅留各 path 最新一条），
			// 避免无限增长。压缩后旧流水账被覆盖。
			const existing = (await this.adapter.exists(this.journalPath))
				? (await this.adapter.read(this.journalPath)).split("\n").filter(Boolean)
				: [];
			if (existing.length + lines.length > JV_MAX_LINES) {
				await this.adapter.write(this.journalPath, lines.join("\n") + "\n");
			} else {
				await this.adapter.append(this.journalPath, lines.join("\n") + "\n");
			}
		} catch (e) {
		  /* journal 失败不影响主流程 */
		  swallow('backends/snapshot-store:silent', e)
		}
	}

	/**
	 * 检查增量 journal 是否记录过指定 path（用于判断是否「文件已存在但内存索引漏聚合」，
	 * 避免 recordVersion 在漏聚合时把已存在文件当新建覆盖历史）。
	 */
	async journalHasPath(path: string): Promise<boolean> {
		try {
			if (!(await this.adapter.exists(this.journalPath))) return false;
			const raw = (await this.adapter.read(this.journalPath)).split("\n").filter(Boolean);
			for (const line of raw) {
				// 精确比对 path，避免子串误判（如 a/b.md 命中 xa/b.md 导致本应新建的文件被错误走 recovered 分支）
				let rec: any;
				try {
					rec = JSON.parse(line);
				} catch {
					continue;
				}
				if (rec && typeof rec.path === "string" && rec.path === path) return true;
			}
			return false;
		} catch {
			return false;
		}
	}

	/**
	 * 主索引/分片损坏时，从增量 journal（_vc_journal.jsonl）重建版本指针。
	 * 重建策略：按 path 取最新 journal 行作为该文件唯一版本（指针级恢复，
	 * 不带全部历史，但保证「文件名与最新 blob 映射不丢」）。返回 null 表示无 journal 可重建。
	 */
	private async rebuildFromJournal(): Promise<SnapshotIndex | null> {
		try {
			if (!(await this.adapter.exists(this.journalPath))) return null;
			const raw = (await this.adapter.read(this.journalPath)).split("\n").filter(Boolean);
			if (raw.length === 0) return null;
			const files: Record<string, IndexFileEntry> = {};
			for (const line of raw) {
				let rec: any;
				try {
					rec = JSON.parse(line);
				} catch {
					continue; // 跳过损坏行
				}
				if (!rec || typeof rec.path !== "string" || !rec.path) continue;
				// 同 path 取最新 timestamp 行覆盖（journal 按时间追加，后写即新）
				const prev = files[rec.path];
				if (prev && prev.versions[0] && prev.versions[0].timestamp > rec.t) continue;
				files[rec.path] = {
					path: rec.path,
					createdAt: typeof rec.t === "string" ? rec.t : "",
					currentStatus: (rec.status as ChangeStatus) ?? "modified",
					deleted: false,
					renamedTo: undefined,
					versions: [
						{
							ref: typeof rec.ref === "string" ? rec.ref : "",
							timestamp: typeof rec.t === "string" ? rec.t : "",
							addedLines: 0,
							removedLines: 0,
							words: typeof rec.words === "number" ? rec.words : 0,
							status: (rec.status as ChangeStatus) ?? "modified",
							netWords: typeof rec.netWords === "number" ? rec.netWords : 0,
							blob: typeof rec.blob === "string" ? rec.blob : rec.ref,
							recovered: true, // 标记为自愈重建，提示用户数据可能不完整
						},
					],
				};
			}
			if (Object.keys(files).length === 0) return null;
			// 重建 dailyStats / monthIndex（来自恢复出的版本）
			const rebuilt: SnapshotIndex = {
				version: INDEX_VERSION,
				baselineDone: false,
				dailyStats: {},
				monthIndex: {},
				files,
			};
		rebuildDailyStats(rebuilt);
		rebuildMonthIndex(rebuilt);
		return rebuilt;
	} catch {
		return null;
	}
}

/**
 * 仅从增量 journal 重建「指定损坏桶」所属文件的版本指针（loadIndex 聚合分桶时调用）。
 * 与 rebuildFromJournal 同款逻辑，但按 bucketOf(path) 过滤，只取 names 集合内的桶，
 * 避免把整库 journal 全量重建。返回 {} 表示无匹配（对应桶无 journal 可恢复）。
 */
private async rebuildBucketsFromJournal(names: string[]): Promise<Record<string, IndexFileEntry>> {
	try {
		if (!(await this.adapter.exists(this.journalPath))) return {};
		const raw = (await this.adapter.read(this.journalPath)).split("\n").filter(Boolean);
		if (raw.length === 0) return {};
		const nameSet = new Set(names);
		const files: Record<string, IndexFileEntry> = {};
		for (const line of raw) {
			let rec: any;
			try {
				rec = JSON.parse(line);
			} catch {
				continue; // 跳过损坏行
			}
			if (!rec || typeof rec.path !== "string" || !rec.path) continue;
			if (!nameSet.has(SnapshotStore.bucketOf(rec.path))) continue; // 只处理损坏桶
			// 同 path 取最新 timestamp 行覆盖（journal 按时间追加，后写即新）
			const prev = files[rec.path];
			if (prev && prev.versions[0] && prev.versions[0].timestamp > rec.t) continue;
			files[rec.path] = {
				path: rec.path,
				createdAt: typeof rec.t === "string" ? rec.t : "",
				currentStatus: (rec.status as ChangeStatus) ?? "modified",
				deleted: false,
				renamedTo: undefined,
				versions: [
					{
						ref: typeof rec.ref === "string" ? rec.ref : "",
						timestamp: typeof rec.t === "string" ? rec.t : "",
						addedLines: 0,
						removedLines: 0,
						words: typeof rec.words === "number" ? rec.words : 0,
						status: (rec.status as ChangeStatus) ?? "modified",
						netWords: typeof rec.netWords === "number" ? rec.netWords : 0,
						blob: typeof rec.blob === "string" ? rec.blob : rec.ref,
						recovered: true, // 标记为自愈重建，提示用户数据可能不完整
					},
				],
			};
		}
		return files;
	} catch {
		return {};
	}
}

	/**
	 * 后台异步自愈损坏分片桶（由 init() 在 setTimeout 中触发，不阻塞启用/启动）。
	 * 逻辑：用增量 journal 重建损坏桶所属文件的版本指针 → 写回新格式桶 →
	 * 立即回读校验（幂等护栏，避免「写回→又被判损坏」的螺旋）。写回失败或校验不通过的桶
	 * 仅告警、不再重试，绝不阻塞 UI。带简单限流（逐桶 await，天然不占满事件循环）。
	 * @returns 实际成功自愈的桶数量
	 */
	async healCorruptBuckets(): Promise<number> {
		const names = this.pendingCorruptBuckets;
		this.pendingCorruptBuckets = [];
		if (!names || names.length === 0) return 0;
		try {
			const rebuilt = await this.rebuildBucketsFromJournal(names);
			if (Object.keys(rebuilt).length === 0) {
				// 无 journal 可恢复：这些桶的数据已永久丢失。直接删除磁盘上的损坏桶文件，
				// 避免下次 loadIndex 又重新发现并无限循环告警（自愈失败不应反复刷屏）。
				let purged = 0;
				for (const b of names) {
					const bucketPath = normalizePath(`${this.filesDir}/${b}.json`);
					try {
						if (await this.adapter.exists(bucketPath)) {
							await (this.adapter as unknown as { remove: (p: string) => Promise<void> }).remove(bucketPath);
							purged++;
						}
					} catch (e) {
					  /* 删除失败不阻塞 */
					  swallow('backends/snapshot-store:silent', e)
					}
				}
				// 无论是否成功删除，这些桶已永久无 journal 可恢复，全部标记为「已放弃」并持久化，
				// 下次 loadIndex/diagnose 跳过它们，彻底闭环自愈死循环（不再反复 heal/刷屏）。
				const set = new Set<string>(this.index.abandonedBuckets ?? []);
				for (const b of names) set.add(b);
				this.index.abandonedBuckets = Array.from(set);
				try {
					await this.saveIndex(this.index);
				} catch (e) {
				  /* 索引写失败不阻塞 */
				  swallow('backends/snapshot-store:silent', e)
				}
				logWarn(
					`[VaultChangelog] ${names.length} 个损坏桶无 journal 可恢复，相关文件历史已丢失；已清理 ${purged} 个损坏桶文件（其余已标记放弃，不再重复告警）`,
				);
				return 0;
			}
			// 按桶归并
			const byBucket: Record<string, Record<string, IndexFileEntry>> = {};
			for (const [p, e] of Object.entries(rebuilt)) {
				const b = SnapshotStore.bucketOf(p);
				(byBucket[b] ??= {})[p] = e as IndexFileEntry;
			}
			let healed = 0;
			for (const [b, files] of Object.entries(byBucket)) {
				if (!names.includes(b)) continue;
				const bucketPath = normalizePath(`${this.filesDir}/${b}.json`);
				try {
					await this.writeJsonAtomic(bucketPath, { files });
					// 幂等护栏：回读校验写回后的桶可被正常解析，避免下次又被判损坏形成螺旋
					const reread = JSON.parse(await this.adapter.read(bucketPath));
					if (reread && reread.files && typeof reread.files === "object") {
						healed++;
					} else {
						logWarn(`[VaultChangelog] 自愈桶写回后校验失败，放弃该桶：${b}`);
					}
				} catch (err) {
					// 写回失败：仅告警，不重试、不抛异常，绝不阻塞 UI
					logWarn(`[VaultChangelog] 自愈桶写回失败，跳过：${b}`, err instanceof Error ? err.message : String(err));
				}
			}
			logWarn(
				`[VaultChangelog] 后台自愈完成：重建 ${Object.keys(rebuilt).length} 个文件，成功写回 ${healed}/${names.length} 个损坏桶`,
			);
			return healed;
		} catch (err) {
			logWarn(`[VaultChangelog] 后台自愈异常，跳过（不阻塞启动）：`, err instanceof Error ? err.message : String(err));
			return 0;
		}
	}

	// ---- 快照 blob 读写 ----

	/** 写入一个快照内容，返回物理文件名（供索引记录）。 */
	async writeBlob(ref: string, content: string): Promise<string> {
		await this.ensureDirs();
		if (this.compress) {
			const gz = pako.gzip(content);
			const blob = `${ref}.gz`;
			await this.adapter.writeBinary(
				normalizePath(`${this.snapshotsDir}/${blob}`),
				toArrayBuffer(gz),
			);
			return blob;
		}
		const blob = `${ref}.txt`;
		await this.adapter.write(
			normalizePath(`${this.snapshotsDir}/${blob}`),
			content,
		);
		return blob;
	}

	/** 读取一个快照内容（按扩展名判断是否解压）。 */
	async readBlob(blob: string): Promise<string> {
		// 空/假 blob（如被 pruneRedundantBaselines 回收了内容的基线版本）直接返回空串，
		// 避免去读目录路径而抛错；所有调用点（历史视图/还原/diff）因此天然安全。
		if (!blob) return "";
		const path = normalizePath(`${this.snapshotsDir}/${blob}`);
		if (blob.endsWith(".gz")) {
			const buf = await this.adapter.readBinary(path);
			const u8 = pako.ungzip(new Uint8Array(buf));
			return new TextDecoder().decode(u8);
		}
		return this.adapter.read(path);
	}

	/** 删除一个快照物理文件（清理策略调用）。 */
	async removeBlob(blob: string): Promise<void> {
		const path = normalizePath(`${this.snapshotsDir}/${blob}`);
		try {
			if (await this.adapter.exists(path)) await this.adapter.remove(path);
		} catch (e) {
		  /* 忽略删除失败（文件可能已不存在） */
		  swallow('backends/snapshot-store:silent', e)
		}
	}

	/** 返回某个 blob 的物理字节数（不存在则返回 0）。供清理策略统计回收量。 */
	async blobSize(blob: string): Promise<number> {
		const path = normalizePath(`${this.snapshotsDir}/${blob}`);
		try {
			const st = await this.adapter.stat(path);
			return st && typeof st.size === "number" ? st.size : 0;
		} catch {
			return 0;
		}
	}

	/**
	 * 计算本地缓存占用：索引文件 + 全部快照 blob 的字节数。
	 * 用于设置页「缓存管理」展示（MB/KB）。
	 */
	async getCacheStats(): Promise<{
		totalBytes: number;
		indexBytes: number;
		blobBytes: number;
		blobCount: number;
		/** 事件存储（EventsStore）字节数，由 main 层并入 totalBytes；此处恒为 0。 */
		eventsBytes: number;
		/** 搜索内容缓存（search-cache）字节数，同样由 main 层并入；此处恒为 0。 */
		searchCacheBytes?: number;
	}> {
		let totalBytes = 0;
		let indexBytes = 0;
		let blobBytes = 0;
		let blobCount = 0;
		if (await this.adapter.exists(this.indexPath)) {
			const s = await this.adapter.stat(this.indexPath);
			if (s && typeof s.size === "number") {
				indexBytes = s.size;
				totalBytes += s.size;
			}
		}
		// 增量 journal 也计入索引占用
		if (await this.adapter.exists(this.journalPath)) {
			const s = await this.adapter.stat(this.journalPath);
			if (s && typeof s.size === "number") {
				indexBytes += s.size;
				totalBytes += s.size;
			}
		}
		if (await this.adapter.exists(this.snapshotsDir)) {
			const listed = await this.adapter.list(this.snapshotsDir);
			for (const f of listed.files) {
				const s = await this.adapter.stat(f);
				const sz = s && typeof s.size === "number" ? s.size : 0;
				blobBytes += sz;
				totalBytes += sz;
				blobCount++;
			}
		}
		// 分片索引 files/ 也计入 indexBytes（仍是索引，非 blob）
		if (await this.adapter.exists(this.filesDir)) {
			const listed = await this.adapter.list(this.filesDir);
			for (const f of listed.files) {
				if (!f.endsWith(".json")) continue;
				const s = await this.adapter.stat(f);
				const sz = s && typeof s.size === "number" ? s.size : 0;
				indexBytes += sz;
				totalBytes += sz;
			}
		}
		return { totalBytes, indexBytes, blobBytes, blobCount, eventsBytes: 0 };
	}

	/**
	 * 清理孤儿物理文件：snapshots/ 下不被索引任何版本引用的文件。
	 *
	 * 2026-11-20 审计 S1：不再 `adapter.remove` 物理删除，改为移入 snapshots/_orphans/ 隔离区。
	 * 判错一次就永久丢历史；隔离之后用户仍可手工找回，代价只是多占一点磁盘。
	 * `adapter.list` 只返回直接子文件，不会把隔离区自身再遍历一遍。
	 */
	async pruneOrphans(referenced: Set<string>): Promise<number> {
		let removed = 0;
		try {
			if (!(await this.adapter.exists(this.snapshotsDir))) return 0;
			const trashDir = `${this.snapshotsDir}/_orphans`;
			const listed = await this.adapter.list(this.snapshotsDir);
			for (const full of listed.files) {
				const name = full.split("/").pop() ?? full;
				if (referenced.has(name)) continue;
				if (!(await this.adapter.exists(trashDir))) await this.adapter.mkdir(trashDir);
				const dst = `${trashDir}/${name}`;
				if (await this.adapter.exists(dst)) await this.adapter.remove(dst);
				await this.adapter.rename(full, dst);
				removed++;
			}
		} catch (e) {
		  /* 目录不存在或列举失败，跳过 */
		  swallow('backends/snapshot-store:silent', e)
		}
		return removed;
	}

	/** 列举全部缓存文件（索引 + 各快照 blob）及其大小与被引用状态。 */
	async getCacheFileList(): Promise<CacheFileEntry[]> {
		const entries: CacheFileEntry[] = [];
		if (await this.adapter.exists(this.indexPath)) {
			const s = await this.adapter.stat(this.indexPath);
			entries.push({
				name: "_index.json",
				path: this.indexPath,
				size: s && typeof s.size === "number" ? s.size : 0,
				referenced: true,
				kind: "index",
			});
		}
		// 增量 journal（自愈冗余备份，恒被引用）
		if (await this.adapter.exists(this.journalPath)) {
			const s = await this.adapter.stat(this.journalPath);
			entries.push({
				name: "_vc_journal.jsonl",
				path: this.journalPath,
				size: s && typeof s.size === "number" ? s.size : 0,
				referenced: true,
				kind: "index",
			});
		}
		// 分片索引桶（仍是索引，恒被引用）
		if (await this.adapter.exists(this.filesDir)) {
			const listed = await this.adapter.list(this.filesDir);
			for (const f of listed.files) {
				if (!f.endsWith(".json")) continue;
				const name = f.split("/").pop() ?? f;
				const s = await this.adapter.stat(f);
				entries.push({
					name: `files/${name}`,
					path: f,
					size: s && typeof s.size === "number" ? s.size : 0,
					referenced: true,
					kind: "index",
				});
			}
		}
		const referenced = new Set<string>();
		try {
			const idx = await this.loadIndex();
			for (const e of Object.values(idx.files)) {
				for (const v of e.versions) referenced.add(v.blob);
			}
		} catch (e) {
		  /* 索引损坏则视为全部孤儿 */
		  swallow('backends/snapshot-store:silent', e)
		}
		if (await this.adapter.exists(this.snapshotsDir)) {
			const listed = await this.adapter.list(this.snapshotsDir);
			for (const f of listed.files) {
				const name = f.split("/").pop() ?? f;
				const s = await this.adapter.stat(f);
				entries.push({
					name,
					path: f,
					size: s && typeof s.size === "number" ? s.size : 0,
					referenced: referenced.has(name),
					kind: "blob",
				});
			}
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		return entries;
	}

	/** 删除单个缓存文件（索引或快照 blob）。删除被引用的 blob 会使对应版本无法还原。 */
	async removeCacheFile(path: string): Promise<void> {
		// 安全护栏：只允许删除本插件缓存根目录（rootDir）之内的文件，
		// 防止调用方传错路径（如 vault 内用户笔记路径）导致误删用户数据。
		const norm = normalizePath(path);
		const root = this.rootDir;
		const within =
			norm === root ||
			norm.startsWith(root + "/") ||
			norm === this.snapshotsDir ||
			norm.startsWith(this.snapshotsDir + "/") ||
			norm === this.filesDir ||
			norm.startsWith(this.filesDir + "/") ||
			norm === this.indexPath ||
			norm === this.journalPath;
		if (!within) {
			throw new Error(`拒绝删除缓存目录之外的路径：${path}`);
		}
		if (await this.adapter.exists(norm)) await this.adapter.remove(norm);
	}
}

function toArrayBuffer(u8: Uint8Array): ArrayBuffer {
	return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
}
