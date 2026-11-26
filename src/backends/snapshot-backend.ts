// SnapshotBackend：本地「类 git」引擎，实现 ChangeSource 接口。
// 快照即提交、索引即 reflog；不依赖任何外部 git，桌面/移动端通用。

import { App, Notice, Platform, TAbstractFile, TFile, normalizePath } from "obsidian";
import { logWarn } from "../core/log";
import type {
	ChangeSource,
	ChangeStatus,
	DayEntry,
	FileChange,
	FileHistory,
	FileVersion,
	StaleNote,
	StaleResult,
	StreakInfo,
	VaultFileState,
	VaultStateAtDate,
} from "../models";
import type { VaultChangelogSettings } from "../settings";
import { SnapshotStore, type CacheFileEntry, type IndexDiagnoseResult } from "./snapshot-store";
import { countWords, diffLines } from "./diff";
import { stripExportBatchField, DEFAULT_EXPORT_BATCH_FIELD } from "../core/export-batch-field";
import { estimateLineChanges, countLines, LARGE_FILE_LINES } from "./diff-guards";
import { stampNewFileIfNeeded } from "./stamp";
import {
	SnapshotIndex,
	IndexFileEntry,
	IndexVersion,
	INDEX_VERSION,
	bumpDailyStat,
	dateInMonth,
	emptyIndex,
	monthOf,
	pushMonthChange,
	rebuildMonthIndex,
	rebuildDailyStats,
	removeMonthChangeByRef,
	toDateKey,
} from "./snapshot-index";
import { periodSpan as periodSpanOf } from "../utils/period";
import { mergeSameDayFileChanges } from "../utils/agg";
import { swallow } from '../core/swallow'

// 新增文件自动可见时间戳逻辑见 ./stamp（SnapshotBackend 与 GitBackend 共用）。

export class SnapshotBackend implements ChangeSource {
	readonly type = "snapshot" as const;

	private app: App;
	private settings: VaultChangelogSettings;
	private store: SnapshotStore;
	private index: SnapshotIndex = emptyIndex();
	// getFileChanges 派生的 ref→上一版本时间 / versionNo 映射，按路径缓存并跨调用复用。
	// 用「版本长度+末版 ref」作结构签名：原地 push / 裁剪 / 改名导致签名变化时自动重建，
	// 避免拿到过期 prevTs（finishRecord 走 entry.versions.push，若只按路径缓存会得到错误前值）。
	private prevTsByPath = new Map<string, { sig: string; map: Map<string, string> }>();
	private verNoByPath = new Map<string, { sig: string; map: Map<string, number> }>();

	// 恢复静默写：这些路径的下一次 modify 事件被忽略，避免为恢复内容再生成快照
	private suppress = new Set<string>();
	/** 时间旅行「写入时间戳」时抑制一次快照记录，避免把标记写入当成内容变动。 */
	public markSuppressSet = new Set<string>();
	public markSuppress(path: string): void {
		this.markSuppressSet.add(path);
	}
	// 同文件 modify 防抖计时器
	private modifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
	// 按月缓存 getMonthEntries，消除看板单次渲染的重复取数
	private monthCache = new Map<string, DayEntry[]>();
	// 月缓存上限（LRU 近似）：避免长期运行跨多月份请求导致内存无限增长（6.6）
	private readonly monthCacheMax = 48;
	// 索引落盘防抖
	private saveTimer: ReturnType<typeof setTimeout> | null = null;
	private refSeq = 0;
	// 取消正进行的基线扫描
	private cancelBaseline = false;
	// 防重入锁：init() 与 onLayoutReady 可能在极短时间内并发调用 ensureBaseline，
	// 若不加锁会产生两个并行 runBaselineScan，第二个会再弹一次「正在建立基线快照」，
	// 且并发写内存索引可能把 baselineDone 标记冲掉 → 下次启动仍为 false → 死循环重复扫描。
	private baselineRunning = false;
	// 索引加载完成标记：onLayoutReady 可能早于 init()（loadIndex）完成就触发 ensureBaseline，
	// 此时 this.index 还是空索引、baselineDone=false，会把「已完成的基线」误判为「未完成」并重扫。
	// ensureBaseline 必须先 await ready，再判断 baselineDone。
	private ready: Promise<void> = Promise.resolve();
	// recordVersion 写入串行队列：避免并发 recordVersion 交错修改内存索引/落盘导致版本丢失
	private writeChain: Promise<void> = Promise.resolve();
	// 插件卸载标志：阻止卸载后仍在运行的文件事件/自愈回调继续读写已销毁的 app
	private disposed = false;
	// 自愈定时器句柄：便于卸载时清理
	private healTimer: ReturnType<typeof setTimeout> | null = null;
	/** 后台自愈（损坏桶）完成后的通知钩子，由 main 设置为触发 UI 刷新。 */
	public onHealed?: () => void;
	// 本批次落盘涉及的脏文件路径集合：落盘时仅重写这些路径所属分桶，避免全量重写 256 桶。
	// 由 recordVersion/handleDelete/handleRename/enforceRetentionAll/prune 等写入入口填充，
	// 写盘后清空（见 scheduleSave）。
	private dirtyPaths = new Set<string>();

	constructor(app: App, settings: VaultChangelogSettings) {
		this.app = app;
		this.settings = settings;
		this.store = new SnapshotStore(
			app.vault.adapter,
			settings.storageDir,
			settings.compressSnapshots,
		);
	}

	async init(): Promise<void> {
		// 把整个索引加载流程挂到 ready 上：onLayoutReady 里的 ensureBaseline 可能早于本方法
		// 完成就触发，必须先等这里把磁盘 baselineDone 读回内存，才能正确判断是否需重建基线。
		this.ready = this.doInit();
		return this.ready;
	}

	private async doInit(): Promise<void> {
		// 关键修复：必须等 vault 完全就绪（布局+文件加载完）再 loadIndex 聚合 files 分桶。
		// 否则 vault 未就绪时 adapter.list/read 返回空/异常，loadIndex 聚合出残缺的
		// this.index.files → rebuildDailyStats 算残缺 dailyStats（热力图只剩今天），
		// 且后续文件事件把「不在内存索引」的文件当新建覆盖历史（删除文字被记成新增）。
		await this.waitVaultReady();
		await this.store.ensureDirs();
		this.setIndex(await this.store.loadIndex());
		// 升级 / 自愈：v1 无 monthIndex，或索引损坏导致缺失 → 从 files 全量重建按月索引。
		if ((this.index.version ?? 0) < INDEX_VERSION || !this.index.monthIndex) {
			rebuildMonthIndex(this.index);
			this.index.version = INDEX_VERSION;
			await this.store.saveIndex(this.index);
		}
		// 每日整理：跨日后把昨天及更早的「当日临时版本」按天合并为末版，并执行保留上限。
		let touched = false;
		for (const entry of Object.values(this.index.files)) {
			if (entry.renamedTo) continue; // 已迁移到新路径（versions 与新记录共享引用），跳过避免重复处理
			if (this.consolidatePastDays(entry)) touched = true;
			if (this.enforceRetention(entry)) touched = true;
			if (this.enforceDailySoftCap(entry)) touched = true;
		}
		if (touched) await this.store.saveIndex(this.index);
		// 自愈：从 files[].versions 重算 dailyStats，修复历史数据中计数与版本不一致
		// （旧版 pruneRedundantBaselines 误回退 modified 单版本文件计数导致漏显）。
		// try/catch 防护：即便个别版本异常也只告警，不让自愈中断（否则 dailyStats 无法恢复）。
		try {
			if (rebuildDailyStats(this.index)) {
				await this.store.saveIndex(this.index);
			}
		} catch (e) {
			logWarn("[VaultChangelog] rebuildDailyStats 自愈异常（已跳过）：", e instanceof Error ? e.message : String(e));
		}
		// 自愈可能改写了 dailyStats：失效月缓存，避免视图打开时命中旧（空）结果
		this.monthCache.clear();
		// 每日整理顺手清理：删除/重命名遗留的孤儿 blob + 回收「仅含基线」的单版本文件缓存，
		// 避免缓存只增不减（痛点11 / 痛点10）。已回收(recovered)的单版本会被自动跳过，重复执行安全。
		await this.pruneOrphanBlobs();
		await this.pruneRedundantBaselines();
		// 后台异步自愈损坏分片桶：不阻塞启用/启动热路径（原同步自愈 61 桶会卡死 Obsidian）。
		// 用 setTimeout 让出事件循环，等 UI 先就绪再跑；自愈失败仅告警、绝不抛异常。
		if (this.store.pendingCorruptBuckets.length) {
			this.healTimer = setTimeout(() => {
				this.healTimer = null;
				if (this.disposed) return;
				void this.store.healCorruptBuckets().then((healed) => {
					if (healed > 0 && !this.disposed) {
						this.onHealed?.();
					}
				});
			}, 1500);
		}
	}

	/** 插件卸载时调用：清理所有定时器/计时器，阻止卸载后回调继续操作已销毁的 app。 */
	dispose(): void {
		this.disposed = true;
		this.cancelBaseline = true;
		if (this.saveTimer !== null) {
			clearTimeout(this.saveTimer);
			this.saveTimer = null;
		}
		if (this.healTimer !== null) {
			clearTimeout(this.healTimer);
			this.healTimer = null;
		}
		for (const t of this.modifyTimers.values()) clearTimeout(t);
		this.modifyTimers.clear();
	}

	/** 诊断委托：供 main 在 SnapshotBackend 分支下调用 store.diagnose()。 */
	async diagnose(): Promise<IndexDiagnoseResult> {
		return this.store.diagnose();
	}

	/** 刷新：快照后端的索引由文件事件自动维护，无需显式重新加载（避免阻塞 UI）。 */
	async refresh(): Promise<void> {
		// no-op：文件变更事件已实时写入 index，无需手动刷新
	}

	/**
	 * 等待 vault 完全就绪（布局 + 文件加载完成）。
	 * onLayoutReady 只触发一次；若已触发（layoutReady=true）则立即 resolve，
	 * 避免 init 在 onload 阶段 vault 未就绪时被调用，导致 adapter 读取分桶失败。
	 */
	private waitVaultReady(): Promise<void> {
		return new Promise((resolve) => {
			const ws = this.app.workspace as unknown as {
				layoutReady?: boolean;
				onLayoutReady?: (cb: () => void) => void;
			};
			if (ws.layoutReady || !ws.onLayoutReady) {
				resolve();
				return;
			}
			ws.onLayoutReady(resolve);
		});
	}

	// ==================== 事件入口（由 main.ts 注册） ====================

	async handleCreate(file: TAbstractFile): Promise<void> {
		if (this.disposed) return;
		if (!(file instanceof TFile) || !this.shouldTrack(file.path, file)) return;
		// 新增文件：在正文顶部写入可见时间戳（受「新建文件时写入可见日期标记」开关控制）。
		// 先抑制自身写盘触发的 modify 事件，再写标记；随后记录的版本内容已含标记。
		if (this.settings.stampNewFileMarker) {
			this.markSuppress(file.path);
			await stampNewFileIfNeeded(this.app, file.path);
		}
		const content = await this.safeRead(file.path);
		await this.recordVersion(file.path, "added", content, /*resetOnRecreate*/ true);
	}

	handleModify(file: TAbstractFile): void {
		if (this.disposed) return;
		if (!(file instanceof TFile) || !this.shouldTrack(file.path, file)) return;
		// 恢复静默写：跳过一次
		if (this.suppress.has(file.path)) {
			this.suppress.delete(file.path);
			return;
		}
		// 时间旅行写入时间戳：跳过一次，避免污染历史
		if (this.markSuppressSet.has(file.path)) {
			this.markSuppressSet.delete(file.path);
			return;
		}
		// 同文件 3s 防抖合并
		const prev = this.modifyTimers.get(file.path);
		if (prev) clearTimeout(prev);
		this.modifyTimers.set(
			file.path,
			setTimeout(async () => {
				this.modifyTimers.delete(file.path);
				const content = await this.safeRead(file.path);
				await this.recordVersion(file.path, "modified", content, false);
			}, 3000),
		);
	}

	async handleDelete(file: TAbstractFile): Promise<void> {
		if (this.disposed) return;
		if (!this.shouldTrack(file.path)) return;
		const entry = this.index.files[file.path];
		if (!entry || entry.deleted) return;
		// 删除版本内容为空，diff 相对上一版本得到删除行数。
		// 必须 await：recordVersion 走 writeChain 异步队列，若不等待，
		// 3 秒防抖窗口内排队的 modify 会在 deleted 之后执行，
		// 由 doRecordVersion 的 `if (status !== "deleted") entry.deleted = false`
		// 把删除标记改回 false → 已删除文件在索引中「复活」（S4 缺陷）。
		this.dirtyPaths.add(file.path);
		await this.recordVersion(file.path, "deleted", "", false);
		// doRecordVersion 内部可能重建 this.index.files[path] 对象，
		// 因此此处重新取引用，避免往已被替换的旧对象上写标记而丢失。
		const cur = this.index.files[file.path];
		if (cur) {
			cur.deleted = true;
			cur.currentStatus = "deleted";
		}
		this.scheduleSave();
	}

	async handleRename(file: TAbstractFile, oldPath: string): Promise<void> {
		if (this.disposed) return;
		const newPath = file.path;
		const oldEntry = this.index.files[oldPath];
		// 新路径不被追踪则视为删除旧路径
		if (!this.shouldTrack(newPath, file instanceof TFile ? file : undefined)) {
			if (oldEntry) await this.handleDelete({ path: oldPath } as TAbstractFile);
			return;
		}
		if (oldEntry) {
			// 保留历史：旧记录标记重命名去向，历史迁移到新路径
			oldEntry.renamedTo = newPath;
			this.dirtyPaths.add(oldPath);
			const migrated: IndexFileEntry = {
				...oldEntry,
				path: newPath,
				renamedTo: undefined,
			};
			this.index.files[newPath] = migrated;
			this.dirtyPaths.add(newPath);
			// 同步迁移按月索引中该文件历史条目的 path（仅遍历其涉及的月份桶）。
			const months = new Set(
				oldEntry.versions.map((v) => monthOf(v.timestamp)),
			);
			for (const m of months) {
				const bucket = this.index.monthIndex[m];
				if (!bucket) continue;
				for (const c of bucket) {
					if (c.path === oldPath) c.path = newPath;
				}
			}
			// 重命名是一次「文件级」事件：只记路径迁移，绝不计任何字数增减（净字数恒为 0）。
			// 单独写一条 monthIndex 记录，使变动面板 / 浏览器能显示「重命名」胶囊，
			// 而不把整篇内容当成「新增」虚增字数（详见 ChangeStatus.renamed 注释）。
			// 仅入 monthIndex（不入 versions），保持版本链内容纯粹、不污染保留/还原逻辑。
			const ts = new Date().toISOString();
			const last = oldEntry.versions[oldEntry.versions.length - 1];
			pushMonthChange(this.index, {
				path: newPath,
				ref: "RENAME:" + ts + ":" + newPath,
				timestamp: ts,
				status: "renamed",
				addedLines: 0,
				removedLines: 0,
				words: last?.words ?? 0,
				netWords: 0,
			});
			bumpDailyStat(this.index, toDateKey(new Date()), "renamed");
			this.scheduleSave();
		} else if (file instanceof TFile) {
			// 旧路径无历史（此前未追踪），当作新增
			const content = await this.safeRead(newPath);
			// 同 S4：补 await，保证重命名后的新增记录按序落盘，不丢弃 Promise
			await this.recordVersion(newPath, "added", content, true);
		}
	}

	// ==================== 快照记录核心 ====================

	private async recordVersion(
		path: string,
		status: ChangeStatus,
		content: string,
		resetOnRecreate: boolean,
		timestampMs?: number,
	): Promise<void> {
		// 串行化：将本次记录追加到写入链尾，确保内存索引修改与落盘顺序执行，
		// 避免并发 recordVersion（如 flush 期间又触发 handleModify）交错造成版本丢失。
		const run = this.writeChain.then(() =>
			this.doRecordVersion(path, status, content, resetOnRecreate, timestampMs),
		);
		// 吞掉内部异常，避免单条失败卡死后续写入链
		this.writeChain = run.catch(() => {});
		return run;
	}

	private async doRecordVersion(
		path: string,
		status: ChangeStatus,
		content: string,
		resetOnRecreate: boolean,
		timestampMs?: number,
	): Promise<void> {
		const d =
			timestampMs && timestampMs > 0 ? new Date(timestampMs) : new Date();
		const iso = d.toISOString();
		const dateKey = toDateKey(d);

		let entry: IndexFileEntry | undefined = this.index.files[path];
		this.dirtyPaths.add(path); // 标记脏路径，落盘时仅重写所属分桶
		// 删除后重建：重置 createdAt 与历史（计入本月新增）
		if (entry && entry.deleted && status === "added" && resetOnRecreate) {
			entry = undefined;
		}
		if (!entry) {
			// 防「当新建」覆盖历史：若内存索引漏聚合（多见于 vault 未就绪时 loadIndex
			// 聚合失败），但增量 journal 已记录过该 path，说明这是「已存在文件」而非真新建。
			// 此时从 journal 重建入口（保留 createdAt 与最新版本指针），避免把旧历史覆盖成
			// 单版本 baseline（否则删除文字会被记成新增，且热力图/历史失真）。
			const hadHistory = await this.store.journalHasPath(path);
			if (hadHistory) {
				entry = this.index.files[path] = {
					path,
					createdAt: iso, // 精确 createdAt 由后续自愈从 journal 修正，此处先占位
					currentStatus: status,
					deleted: false,
					versions: [],
					recovered: true, // 标记为自愈重建，提示数据可能不完整
				};
			} else {
				entry = this.index.files[path] = {
					path,
					createdAt: iso,
					currentStatus: status,
					deleted: false,
					versions: [],
				};
			}
		}

		// diff 相对上一版本内容需异步读取 blob，交由 finishRecord 完成
		if (!entry) return;
		await this.finishRecord(entry, status, content, iso, dateKey);
	}

	/**
	 * 解法①（导出批次字段）：diff / 存快照前去掉「导出批次」受管字段，使"写字段"不产生实质 diff、
	 * 字段永不进快照存储（字段是导出元数据，非正文内容）。这样暂存 / 变动日志 / 总览条 / 时间旅行
	 * 都不会把"导出写了个字段"当成一次内容改动。
	 *  - 无该字段 → 原样返回同一引用（零成本，绝大多数文件走这条）。
	 *  - 同时兼容"用户改过字段名、但旧文件仍带默认名"的情况（两个名都剥）。
	 *  - 只删这一个 frontmatter 键块，绝不误伤正文（见 stripExportBatchField 护栏）。
	 */
	private normalizeForDiff(text: string): string {
		if (typeof text !== "string" || text.length === 0) return text;
		const configured = (this.settings.exportBatchFieldName ?? "").trim();
		let out = text;
		if (configured && out.includes(configured)) out = stripExportBatchField(out, configured);
		if (configured !== DEFAULT_EXPORT_BATCH_FIELD && out.includes(DEFAULT_EXPORT_BATCH_FIELD)) {
			out = stripExportBatchField(out, DEFAULT_EXPORT_BATCH_FIELD);
		}
		return out;
	}

	private async finishRecord(
		entry: IndexFileEntry,
		status: ChangeStatus,
		content: string,
		iso: string,
		dateKey: string,
	): Promise<void> {
		// 读取上一版本内容用于行级 diff。
		// prevReadable=false 表示上一版 blob 已被冗余基线回收（仅存元数据），
		// 此时不能拿空串当基准做 diff，否则整篇会被误计为新增行（统计虚高）。
		let prevContent = "";
		let prevReadable = true;
		const last = entry.versions[entry.versions.length - 1];
		if (last) {
			if (!last.blob) {
				prevReadable = false;
			} else {
				try {
					prevContent = await this.store.readBlob(last.blob);
				} catch {
					prevReadable = false;
				}
			}
		}
		// 解法①：diff / 存快照前先剥掉「导出批次」受管字段。写字段若只改了该字段 →
		// 归一体与上一版相同 → 直接 return，不记新版本（暂存/日志/总览条/时间旅行全无感）；
		// 存入快照的也是剥过字段的内容（字段永不进快照）。
		const normContent = this.normalizeForDiff(content);
		const normPrev = prevReadable ? this.normalizeForDiff(prevContent) : prevContent;
		// 内容无变化则不记录（避免打开/保存但内容相同的冗余版本，顺带规避同文件并发重复记录）。
		// 归一口径：仅上一版内容可读时才判定（否则空基准会让任何内容都"有变化"或误判）。
		if (status !== "added" && prevReadable && normContent === normPrev) return;
		// 超大文件：精确行级 LCS 为 O(行²) 会冻结 UI，退化为 O(行) 的近似计数（仅用于版本元数据，
		// 按需打开的对比视图仍用精确 diff）。阈值见 diff.ts LARGE_FILE_LINES。
		const bigFile =
			countLines(normPrev) + countLines(normContent) > LARGE_FILE_LINES;
		// 上一版内容不可读时增删行记 0（未知），净字数仍由下方 words 元数据准确算出
		const { addedLines, removedLines } =
			last && !prevReadable
				? { addedLines: 0, removedLines: 0 }
				: bigFile
					? estimateLineChanges(normPrev, normContent)
					: diffLines(normPrev, normContent);
		const ref = this.genRef();
		const blob = await this.store.writeBlob(ref, normContent);
		const version: IndexVersion = {
			ref,
			timestamp: iso,
			addedLines,
			removedLines,
			words: countWords(normContent),
			status,
			blob,
		};
		// 在录制时刻就把净字数持久化：以「上一版本字数」为基准。
		// 这样即使 enforceRetention 删掉最旧版本，净字数也不会因基准归零而失真（增字虚高/减字不准）。
		const prevWords = last ? last.words : 0;
		version.netWords =
			status === "added" ? version.words : version.words - prevWords;
		// 单调递增版本号（第几次改动）：用 maxVersionNo 累加，即使旧版本被保留策略删除也不回退，
		// 让「最新版本号」始终反映该文件累计改动次数，与 git 后端语义一致。
		const nextNo = (entry.maxVersionNo ?? entry.versions.length) + 1;
		version.versionNo = nextNo;
		entry.maxVersionNo = nextNo;
		entry.versions.push(version);
		entry.currentStatus = status;
		if (status !== "deleted") entry.deleted = false;
		bumpDailyStat(this.index, dateKey, status);
		// 追加到按月索引（getFileChanges 直达游标的数据源）。
		pushMonthChange(this.index, {
			path: entry.path,
			ref: version.ref,
			timestamp: version.timestamp,
			status: version.status,
			addedLines: version.addedLines,
			removedLines: version.removedLines,
			words: version.words,
			netWords: version.netWords,
		});
		this.consolidatePastDays(entry);
		this.enforceRetention(entry);
		this.enforceDailySoftCap(entry);
		this.scheduleSave();
	}

	/**
	 * 每日归档合并：历史日期（今日之前）每天只保留当天最后一个版本。
	 * - 今日版本全部保留（临时版本，方便当日比较），跨日后自动合并；
	 * - 被合并版本的净字数/增删行数累加进保留版本（当日净变化=各次之和，月度聚合不失真）；
	 * - 若被合并版本中含「新增」（当天创建），保留版本状态提升为新增（末态为删除除外）；
	 * - 最早的版本（基线）永不删除。
	 * 返回是否发生了改动。
	 */
	private consolidatePastDays(entry: IndexFileEntry): boolean {
		const todayKey = toDateKey(new Date());
		const versions = entry.versions;
		const kept: IndexVersion[] = [];
		let changed = false;
		let idx = 0;
		while (idx < versions.length) {
			const day = versions[idx].timestamp.slice(0, 10);
			// versions 按时间递增：遇到今日及之后的版本，剩余全部保留
			if (day >= todayKey) {
				kept.push(...versions.slice(idx));
				break;
			}
			// 同日连续段 [idx, j)
			let j = idx + 1;
			while (
				j < versions.length &&
				versions[j].timestamp.slice(0, 10) === day
			) {
				j++;
			}
			const keep = versions[j - 1];
			if (j - idx > 1) {
				let net = keep.netWords ?? 0;
				let add = keep.addedLines;
				let rem = keep.removedLines;
				let promoteAdded = false;
				let groupChanged = false;
				for (let k = idx; k < j - 1; k++) {
					const r = versions[k];
					if (k === 0) {
						// 最早的版本（基线）永不删除
						kept.push(r);
						continue;
					}
					groupChanged = true;
					changed = true;
					net += r.netWords ?? 0;
					add += r.addedLines;
					rem += r.removedLines;
					if (r.status === "added") promoteAdded = true;
					void this.store.removeBlob(r.blob);
					removeMonthChangeByRef(
						this.index,
						monthOf(r.timestamp),
						r.ref,
					);
				}
				if (groupChanged) {
					keep.netWords = net;
					keep.addedLines = add;
					keep.removedLines = rem;
					if (promoteAdded && keep.status !== "deleted") {
						keep.status = "added";
					}
					// 同步按月索引中保留条目的合并统计
					const bucket = this.index.monthIndex[monthOf(keep.timestamp)];
					const mc = bucket?.find((c) => c.ref === keep.ref);
					if (mc) {
						mc.netWords = net;
						mc.addedLines = add;
						mc.removedLines = rem;
						mc.status = keep.status;
					}
				}
			}
			kept.push(keep);
			idx = j;
		}
		if (changed) entry.versions = kept;
		return changed;
	}

	/**
	 * 保留上限清理（智能保留）。
	 * 仅统计「今日之前」的跨日版本（今日版本为临时版本不计入限额）。
	 * 超过上限时优先删除「最老且改动小」的版本；若最老版本改动较大
	 * （≥ 阈值或状态为 added 创建版）则跳过、改删次老的旧版本；
	 * 当全部待删候选都是重要版本时退化为删除最老（仍须遵守上限）。
	 * baseline（index 0）与「今日」版本永不删除。返回是否发生了改动。
	 */
	/**
	 * 保留上限清理（智能保留 + 保底版本）。
	 * 仅统计「今日之前」的跨日版本（今日版本为临时版本不计入限额）。
	 * 分级 + 智能清理：受 maxSnapshots 约束的仅是「近期窗口之外的旧版本」，
	 * 近期窗口（最近 recentKeepDays 天）内的历史版本整体豁免、始终完整保留；
	 * 对这些旧版本按「可丢弃度」优先删除变动小且冗余的版本，重要版本（≥ 阈值或创建版）保留；
	 * 当候选都是重要版本时退化为删除最老（仍须遵守上限）。
	 *
	 * 保底版本（不受 maxSnapshots 数量上限约束，永不被上述逻辑删除）：
	 *  - 近期窗口保底：最近 recentKeepDays 天内的历史版本整体豁免上限清理（分级保留）。
	 *  - 月度保底：每个自然月保留 3 个锚点——首日、末日、当月最大改动日；
	 *    但仅覆盖最近 MONTHLY_FLOOR_MONTHS(20) 个月，更早月份的月度保底会被释放。
	 *  - 年度保底：每个自然年至少保留 1 个版本（取该年最后一个版本），不受任何上限约束。
	 * baseline（index 0）与「今日」版本本就受保护，不在候选区间 [1, recentStart) 内。
	 * recentKeepDays 设为 0 时退化为未分级（近期窗口 = 空，全部历史受上限约束）。
	 * 返回是否发生了改动。
	 */
	private enforceRetention(entry: IndexFileEntry): boolean {
		// 至少保留 1 个跨日版本，避免 maxSnapshots 配置为 0 时清空全部历史
		const max = Math.max(1, this.settings.maxSnapshots);
		const versions = entry.versions;
		const todayKey = toDateKey(new Date());
		// versions 时间递增；pastEnd = 首个「今日及之后」版本位置，其前均为历史日版本
		let pastEnd = versions.length;
		for (let i = 0; i < versions.length; i++) {
			if (versions[i].timestamp.slice(0, 10) >= todayKey) {
				pastEnd = i;
				break;
			}
		}
		// 分级上限：recentStart = 首个落入「近期窗口」的历史版本下标；
		// [1, recentStart) 才是受 maxSnapshots 约束的旧版本区间，[recentStart, pastEnd) 整体豁免。
		const recentKeep = this.settings.recentKeepDays;
		let recentStart = pastEnd;
		if (recentKeep > 0) {
			const cutoff = new Date();
			cutoff.setDate(cutoff.getDate() - recentKeep);
			const cutoffKey = toDateKey(cutoff);
			for (let i = 1; i < pastEnd; i++) {
				if (versions[i].timestamp.slice(0, 10) >= cutoffKey) {
					recentStart = i;
					break;
				}
			}
		}
		let oldCount = recentStart - 1; // 受上限约束的旧版本数（baseline index 0 始终受保护）
		let changed = false;
		// 候选区间 [1, recentStart)：baseline(index 0) 与近期窗口版本均受保护
		while (oldCount > max && versions.length > 1) {
			// 保底版本随删除实时重算（删的是非保底版本，保底集合本身稳定，但下标会前移）
			const protectedSet = this.computeFloorProtected(versions, pastEnd);
			// 近期窗口内的版本额外整体纳入保护，不参与上限清理
			for (let i = recentStart; i < pastEnd; i++) protectedSet.add(i);
			const victimIdx = this.pickPruneVictim(versions, 1, recentStart, entry, protectedSet);
			if (victimIdx < 0) break;
			const [removed] = versions.splice(victimIdx, 1);
			if (victimIdx < pastEnd) pastEnd--;
			if (victimIdx < recentStart) recentStart--;
			if (removed) {
				void this.store.removeBlob(removed.blob);
				// 同步从按月索引移除，避免残留指向已删除快照的记录。
				removeMonthChangeByRef(
					this.index,
					monthOf(removed.timestamp),
					removed.ref,
				);
				changed = true;
			}
			oldCount--;
		}
		return changed;
	}

	/**
	 * 计算受保护的「保底版本」下标集合（仅跨日历史区间 [1, pastEnd)）。
	 *  - 年度保底：每个自然年取最后一个版本，全部加入保护（无数量上限）。
	 *  - 月度保底：每个自然月取最后一个版本，但仅保留最近 MONTHLY_FLOOR_MONTHS 个月。
	 * versions 按时间递增，故按 key 顺序 set 即保留「最晚」下标。
	 */
	private computeFloorProtected(versions: IndexVersion[], pastEnd: number): Set<number> {
		const protectedSet = new Set<number>();
		const yearLast = new Map<string, number>();
		const monthLast = new Map<string, number>();
		const monthFirst = new Map<string, number>();
		const monthMaxChurn = new Map<string, number>(); // 月内改动最大版本下标
		for (let i = 1; i < pastEnd; i++) {
			const ts = versions[i].timestamp;
			const ym = ts.slice(0, 7); // YYYY-MM
			yearLast.set(ts.slice(0, 4), i); // YYYY
			if (!monthFirst.has(ym)) monthFirst.set(ym, i); // 当月首次
			monthLast.set(ym, i); // 当月末次（同键后写即最晚）
			const churn = versions[i].addedLines + versions[i].removedLines;
			const cur = monthMaxChurn.get(ym);
			if (cur === undefined || churn > (versions[cur].addedLines + versions[cur].removedLines)) {
				monthMaxChurn.set(ym, i);
			}
		}
		// 年度保底：每年最后一个版本，不受任何上限约束
		for (const i of yearLast.values()) protectedSet.add(i);
		// 月度保底：最近 N 个自然月，每月保留「首日 + 末日 + 最大改动日」三个锚点，
		// 保证任意旧月份都能看到月初/月末状态与当月最大一次改动（N 来自设置）。
		const window = Math.max(1, this.settings.monthlyFloorMonths);
		const recentMonths = Array.from(monthLast.keys())
			.sort()
			.reverse()
			.slice(0, window);
		const recentMonthSet = new Set(recentMonths);
		for (const m of recentMonthSet) {
			if (monthFirst.has(m)) protectedSet.add(monthFirst.get(m)!);
			if (monthLast.has(m)) protectedSet.add(monthLast.get(m)!);
			if (monthMaxChurn.has(m)) protectedSet.add(monthMaxChurn.get(m)!);
		}
		return protectedSet;
	}

	/** 在候选区间 [lo, hi) 内挑选待删版本下标；protectedSet 中的保底版本永不选为受害者。 */
	private pickPruneVictim(
		versions: IndexVersion[],
		lo: number,
		hi: number,
		entry: IndexFileEntry,
		protectedSet: Set<number>,
	): number {
		if (lo >= hi) return -1;
		if (!this.settings.pruneSmart) {
			// 关闭智能保留：删最老的非保底版本
			for (let i = lo; i < hi; i++) if (!protectedSet.has(i)) return i;
			return -1;
		}
		const threshold = Math.max(1, this.settings.pruneSignificantLines);
		// 智能保留：在「非重要且非保底」候选里，挑选「可丢弃度」最高者删除，
		// 而非单纯最老——这样「变动小且被相邻版本近似（冗余）」的旧版本优先删，
		// 「变动小但独一无二（如空白期唯一一次改动）」的版本得以保留。
		let best = -1;
		let bestScore = -Infinity;
		for (let i = lo; i < hi; i++) {
			if (protectedSet.has(i)) continue;
			const prevTs = i > lo ? versions[i - 1].timestamp : undefined;
			// rename 前的最后状态：被改名的旧条目在 pastEnd-1 处保留一份末态
			const isLastBeforeRename = prevTs !== undefined && !!entry.renamedTo && i === hi - 1;
			// 重要版本（创建版 / 改名前末态 / 长间隔节点 / 大改动 / 整体重写）永不作为受害者
			if (
				this.isSignificant(versions[i], threshold, {
					prevTs,
					docWords: versions[i].words,
					isLastBeforeRename,
				})
			)
				continue;
			const score = this.dispensability(versions, i, entry);
			if (score > bestScore) {
				bestScore = score;
				best = i;
			}
		}
		// 若所有候选都重要/受保护 → 退化为删除最老的非保底版本，确保仍遵守上限
		if (best < 0) {
			for (let i = lo; i < hi; i++) if (!protectedSet.has(i)) return i;
		}
		return best;
	}

	/**
	 * 计算待删候选的「可丢弃度」（越高越该先删）：
	 *  - 基础项：单次改动越小越可丢（1/(1+churn) 平滑衰减，避免大数碾压）。
	 *  - 冗余项：前/后相邻版本字数都接近本版本 → 本版本是缓慢漂移中的一站，
	 *    删去后仍可由相邻版本近似还原，可丢弃度拉高。
	 *  - 年龄项：越老略加权（老历史信息价值通常低于近期），但权重远低于内容信号。
	 * 仅用于非重要候选之间的排序，重要版本已被 isSignificant 排除在前。
	 */
	private dispensability(versions: IndexVersion[], i: number, entry: IndexFileEntry): number {
		const v = versions[i];
		const churn = v.addedLines + v.removedLines;
		const churnScore = 1 / (1 + churn);
		const refWords = Math.max(entry.versions[i].words, 1);
		let redundancy = 0;
		if (i > 0) {
			const dPrev = Math.abs(v.words - versions[i - 1].words);
			redundancy = Math.max(redundancy, 1 - Math.min(1, dPrev / refWords));
		}
		if (i < versions.length - 1) {
			const dNext = Math.abs(versions[i + 1].words - v.words);
			redundancy = Math.max(redundancy, 1 - Math.min(1, dNext / refWords));
		}
		const ageBonus = (i / Math.max(1, versions.length)) * 0.2;
		return churnScore * (0.6 + 0.4 * redundancy) + ageBonus;
	}

	/**
	 * 是否为「重要版本」（智能保留）。除原规则（创建版 / 单次改动行数达阈值）外，
	 * 新增启发式加权，让保留策略更"懂"哪些版本值得留：
	 *  - rename 前的最后状态（避免改名后即丢失改名前内容）；
	 *  - 长间隔（≥7 天）后的首次编辑：一个写作阶段的节点；
	 *  - 单次净变动占文件总量比例大（≥50%，整体重写 / 大段增删）。
	 */
	private isSignificant(
		v: IndexVersion,
		threshold: number,
		ctx: { prevTs?: string; docWords: number; isLastBeforeRename: boolean },
	): boolean {
		if (v.status === "added") return true; // 创建版永留
		if (ctx.isLastBeforeRename) return true; // rename 前的末态永留
		// 长间隔后的首次编辑（>7 天未动后再动）→ 阶段节点，值得留
		if (ctx.prevTs) {
			const gap = (new Date(v.timestamp).getTime() - new Date(ctx.prevTs).getTime()) / 86400000;
			if (gap >= 7) return true;
		}
		const churn = v.addedLines + v.removedLines;
		if (churn >= threshold) return true; // 单次改动行数达阈值
		// 单次净变动占文件总量比例大（整体重写 / 大段增删）→ 重要
		if (v.netWords !== undefined && ctx.docWords > 0) {
			if (Math.abs(v.netWords) / ctx.docWords >= 0.5) return true;
		}
		return false;
	}

	/** 对所有文件统一执行一次保留上限清理（设置页调整上限后立即生效）。 */
	enforceRetentionAll(): boolean {
		let touched = false;
		for (const entry of Object.values(this.index.files)) {
			if (entry.renamedTo) continue;
			if (this.enforceRetention(entry)) {
				touched = true;
				this.dirtyPaths.add(entry.path);
			}
		}
		if (touched) this.scheduleSave();
		return touched;
	}

	/**
	 * 容量硬上限裁剪（异步）：当快照物理占用（blobBytes）超过 settings.snapshotStorageCapMB 时，
	 * 在所有文件版本中按「最旧可删版本优先」递归删除，直到回到上限内或无可删候选。
	 * 复用 computeProtected 的保留规则（保护基线/最新/年度/月度锚点/智能重要版本），
	 * 只删未受保护的旧版本，绝不破坏可恢复性。返回是否发生了裁剪。
	 */
	async enforceStorageCap(): Promise<boolean> {
		const capBytes = (this.settings.snapshotStorageCapMB ?? 200) * 1024 * 1024;
		if (capBytes <= 0) return false;
		const stats = await this.store.getCacheStats();
		if (stats.blobBytes <= capBytes) return false;

		// 收集所有「可删候选」：排除受保护版本与基线/最新，按 timestamp 升序。
		// 用 ref 而非下标定位版本：同一 entry 删除多个版本时 splice 会让其余
		// 候选的下标整体前移，按下标删会删错版本、甚至误删受保护版本（S3 缺陷）。
		type Cand = { entry: IndexFileEntry; ref: string; ts: number };
		const candidates: Cand[] = [];
		for (const entry of Object.values(this.index.files)) {
			if (entry.renamedTo) continue;
			const versions = entry.versions;
			const protectedSet = this.computeFloorProtected(versions, versions.length);
			for (let i = 0; i < versions.length; i++) {
				// 保护基线（index 0）与最新版本（尾部）
				if (i === 0 || i === versions.length - 1) continue;
				if (protectedSet.has(i)) continue;
				const v = versions[i];
				const ts = new Date(v.timestamp).getTime();
				if (!isNaN(ts)) candidates.push({ entry, ref: v.ref, ts });
			}
		}
		candidates.sort((a, b) => a.ts - b.ts); // 最旧优先

		let removedBytes = 0;
		let touched = false;
		for (const c of candidates) {
			if (stats.blobBytes - removedBytes <= capBytes) break;
			const versions = c.entry.versions;
			// 按 ref 实时定位，规避同 entry 内下标前移导致的错删
			const vi = versions.findIndex((v) => v.ref === c.ref);
			// 二次保险：删前再确认该版本仍非基线/最新
			if (vi <= 0 || vi >= versions.length - 1) continue;
			const removed = versions[vi];
			versions.splice(vi, 1);
			// blob 已缺失（索引与磁盘不一致）时 blobSize 返回 0，若不加兜底
			// removedBytes 将不增长、循环会一路删到候选耗尽（过度删除）。
			const sz = await this.store.blobSize(removed.blob);
			removedBytes += sz > 0 ? sz : 1;
			touched = true;
			this.dirtyPaths.add(c.entry.path);
			void this.store.removeBlob(removed.blob);
			removeMonthChangeByRef(this.index, monthOf(removed.timestamp), removed.ref);
		}
		if (touched) this.scheduleSave();
		return touched;
	}

	/**
	 * 当日版本软上限：同日内的中间版本过多（极端高频编辑）时，
	 * 从最旧的当日中间版本开始丢弃，仅保留最近 cap 个当日版本。
	 * 保护项：最早基线（index 0）与当前最新版本（尾部）永不丢弃。
	 * 返回是否发生了改动。
	 */
	private enforceDailySoftCap(entry: IndexFileEntry): boolean {
		const cap = this.settings.dailySoftCap;
		if (!cap || cap < 2) return false;
		const todayKey = toDateKey(new Date());
		const versions = entry.versions;
		// versions 按时间递增；定位今日尾段起点 t0
		let t0 = versions.length;
		while (t0 > 0 && versions[t0 - 1].timestamp.slice(0, 10) === todayKey) {
			t0--;
		}
		const todayCount = versions.length - t0;
		if (todayCount <= cap) return false;
		let excess = todayCount - cap;
		let changed = false;
		for (let i = t0; i < versions.length && excess > 0; i++) {
			// 保护最早基线（index 0，可能是今日创建的文件）
			if (i === 0) continue;
			// 保护当前最新版本（尾部）——超过 cap 时尾部一定存在
			if (i === versions.length - 1) break;
			const removed = versions[i];
			versions.splice(i, 1);
			excess--;
			i--; // 数组前移，指针回退
			changed = true;
			void this.store.removeBlob(removed.blob);
			// 同步从按月索引移除，避免残留指向已删除快照的记录。
			removeMonthChangeByRef(
				this.index,
				monthOf(removed.timestamp),
				removed.ref,
			);
		}
		return changed;
	}

	// ==================== ChangeSource 读取接口 ====================

	async getMonthEntries(month: string): Promise<DayEntry[]> {
		const cached = this.monthCache.get(month);
		if (cached) return cached;
		const out: DayEntry[] = [];
		for (const [date, stat] of Object.entries(this.index.dailyStats)) {
			if (!dateInMonth(date, month)) continue;
			out.push({
				date,
				totalChanges: stat.totalChanges,
				added: stat.added,
				modified: stat.modified,
				deleted: stat.deleted,
				renamed: stat.renamed,
			});
		}
		out.sort((a, b) => a.date.localeCompare(b.date));
		this.monthCache.set(month, out);
		// LRU 近似：超出上限时淘汰最早插入的月份，避免内存无限增长（6.6）
		if (this.monthCache.size > this.monthCacheMax) {
			const oldest = this.monthCache.keys().next().value;
			if (oldest !== undefined) this.monthCache.delete(oldest);
		}
		return out;
	}

	async getFileChanges(opts: {
		month: string;
		day?: string;
		statuses?: ChangeStatus[];
	}): Promise<FileChange[]> {
		// 按月索引直达游标：只取目标月份桶，无需遍历全部文件全部版本（大型仓库 O(该月变更数)）。
		const bucket = this.index.monthIndex[opts.month] ?? [];
		const out: FileChange[] = [];
		// 惰性构建 ref → 上一版本 timestamp / 版本号 Vn 的映射（按路径缓存、跨调用复用）。
		// 用「版本长度 + 末版 ref」作结构签名：finishRecord 走 entry.versions.push()（原地追加），
		// 以及 enforceRetention 可能 entry.versions = kept（裁剪、改变长度/末版），签名变化即重建，
		// 避免跨调用复用时拿到过期 prevTs（否则最新版会错误缺少上一版本时间）。
		const pathSig = (p: string): string => {
			const vs = this.index.files[p]?.versions;
			if (!vs || vs.length === 0) return "0";
			return `${vs.length}:${vs[vs.length - 1].ref}`;
		};
		const prevTsOf = (p: string, ref: string): string | undefined => {
			const sig = pathSig(p);
			let e = this.prevTsByPath.get(p);
			if (!e || e.sig !== sig) {
				const m = new Map<string, string>();
				const versions = this.index.files[p]?.versions ?? [];
				for (let i = 1; i < versions.length; i++) {
					m.set(versions[i].ref, versions[i - 1].timestamp);
				}
				e = { sig, map: m };
				this.prevTsByPath.set(p, e);
			}
			return e.map.get(ref);
		};
		const verNoOf = (p: string, ref: string): number | undefined => {
			const sig = pathSig(p);
			let e = this.verNoByPath.get(p);
			if (!e || e.sig !== sig) {
				const m = new Map<string, number>();
				const versions = this.index.files[p]?.versions ?? [];
				for (const v of versions) {
					if (v.versionNo !== undefined) m.set(v.ref, v.versionNo);
				}
				e = { sig, map: m };
				this.verNoByPath.set(p, e);
			}
			return e.map.get(ref);
		};
		for (const c of bucket) {
			const ts = c.timestamp ?? "";
			if (opts.day && ts.slice(0, 10) !== opts.day) continue;
			if (opts.statuses && !opts.statuses.includes(c.status)) continue;
			const fc: FileChange = {
				path: c.path,
				status: c.status,
				addedLines: c.addedLines,
				removedLines: c.removedLines,
				netWords: c.netWords,
				words: c.words,
				timestamp: ts,
				ref: c.ref,
				};
				const prevTs = prevTsOf(c.path, c.ref);
				if (prevTs) fc.prevTimestamp = prevTs;
				const vn = verNoOf(c.path, c.ref);
				if (vn !== undefined) fc.versionNo = vn;
				out.push(fc);
		}
		// 防御：monthIndex 若因历史 bug 残留重复 ref，去重后再返回
		const seen = new Set<string>();
		const uniq = out.filter((c) => {
			if (seen.has(c.ref)) return false;
			seen.add(c.ref);
			return true;
		});
		uniq.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
		// 同一文件同一天可能既有「重命名」又有「内容变动」→ 合并成一行，避免文档条重复 & 热力图重复计数
		return mergeSameDayFileChanges(uniq);
	}

	async queryChanges(
		period: import("../utils/period").Period,
		opts?: { statuses?: ChangeStatus[] },
	): Promise<FileChange[]> {
		// 统一周期查询：复用 getFileChanges 扫描覆盖的月份桶，再按日期边界过滤。
		const span = periodSpanOf(period);
		const merged: FileChange[] = [];
		for (const m of span.months) {
			const part = await this.getFileChanges({ month: m, statuses: opts?.statuses });
			for (const c of part) {
				if (span.from && c.timestamp.slice(0, 10) < span.from) continue;
				if (span.to && c.timestamp.slice(0, 10) > span.to) continue;
				merged.push(c);
			}
		}
		merged.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
		return merged;
	}

	async getFileHistory(path: string): Promise<FileHistory> {
		const entry = this.index.files[path];
		if (!entry) {
			return { path, currentStatus: "modified", versions: [] };
		}
		const versions: FileVersion[] = entry.versions
			.map((v) => ({
				ref: v.ref,
				versionNo: v.versionNo,
				timestamp: v.timestamp,
				addedLines: v.addedLines,
				removedLines: v.removedLines,
				words: v.words,
				message: v.message,
				hasContent: !!v.blob,
			}))
			.reverse(); // 时间倒序（最新在前）
		return { path, currentStatus: entry.currentStatus, versions };
	}

	async getFileContent(ref: string, path: string): Promise<string> {
		const v = this.findVersion(ref, path);
		if (!v) return "";
		return this.store.readBlob(v.blob);
	}

	async restoreVersion(ref: string, path: string): Promise<void> {
		const v = this.findVersion(ref, path);
		if (!v) return;
		// 基线 blob 已被回收的版本无内容可还原，禁止还原以免清空文件（痛点3 保留元数据方案）
		if (!v.blob) {
			new Notice("该版本内容已被回收，无法还原");
			return;
		}
		const content = await this.store.readBlob(v.blob);
		// 恢复前先清掉同文件可能挂着的 modify 防抖定时器，避免恢复写入触发的历史定时器
		// 在恢复完成后再落盘，污染/覆盖本次恢复内容（S7 衍生）。
		const pendingTimer = this.modifyTimers.get(path);
		if (pendingTimer) {
			clearTimeout(pendingTimer);
			this.modifyTimers.delete(path);
		}
		// 恢复前先屏蔽下一次 modify，避免为恢复内容再生成快照
		this.suppress.add(path);
		const abs = normalizePath(path);
		try {
			const file = this.app.vault.getAbstractFileByPath(abs);
			if (file instanceof TFile) {
				await this.app.vault.modify(file, content);
			} else {
				await this.app.vault.adapter.write(abs, content);
			}
		} finally {
			// 无论恢复成功与否都解除抑制：否则恢复失败时该文件后续真实编辑将永远不产生快照（S7）。
			this.suppress.delete(path);
		}
	}

	/**
	 * 恢复前安全网（路线图 #3）：把文件「当前实时内容」固化为一条新快照（modified）。
	 * 恢复后若不满意，可再次从历史恢复到该快照，使恢复可逆。
	 * 文件已删除（无内容）时静默跳过——没有可备份的当前内容。
	 */
	async snapshotCurrent(path: string): Promise<void> {
		const abs = normalizePath(path);
		const file = this.app.vault.getAbstractFileByPath(abs);
		if (!(file instanceof TFile)) return;
		const content = await this.safeRead(path);
		await this.recordVersion(path, "modified", content, false);
	}

	async getWorkingCount(): Promise<number> {
		// 快照模式无「未提交」概念，恒为 0
		return 0;
	}

	async ignoreVersion(ref: string, path: string): Promise<void> {
		const entry = this.index.files[path];
		if (!entry) return;
		this.dirtyPaths.add(path);
		const idx = entry.versions.findIndex((v) => v.ref === ref);
		if (idx < 0) return;
		const [removed] = entry.versions.splice(idx, 1);
		if (removed) {
			await this.store.removeBlob(removed.blob);
			// 同步从按月索引移除
			removeMonthChangeByRef(
				this.index,
				monthOf(removed.timestamp),
				removed.ref,
			);
			// 回退当日统计
			const dateKey = removed.timestamp.slice(0, 10);
			const stat = this.index.dailyStats[dateKey];
			if (stat) {
				stat[removed.status] = Math.max(0, stat[removed.status] - 1);
				stat.totalChanges = Math.max(0, stat.totalChanges - 1);
			}
		}
		this.scheduleSave();
	}

	// ==================== 缓存管理 ====================

	/** 委托 store 计算本地缓存占用（字节数 / 快照数）。 */
	async getCacheStats() {
		return this.store.getCacheStats();
	}

	/** 列举全部缓存文件（索引 + 各快照 blob）及大小/引用状态，供设置页展示。 */
	/**
	 * 清理互不引用的孤立快照 blob（按当前索引中仍被引用的集合反查）。
	 *
	 * 2026-11-20 审计 S1：索引解析失败会走 `emptyIndex()`，而启动整理无条件调用本方法。
	 * 旧实现把「引用集为空」当成「全是孤儿」，在用户什么都没做的情况下物理删光 snapshots/。
	 * 现在两道闸：① 引用集为空；② 存在待自愈的损坏分片。任一命中就整批跳过。
	 */
	async pruneOrphanBlobs(): Promise<number> {
		const referenced = new Set<string>();
		for (const e of Object.values(this.index.files)) {
			if (e.renamedTo) continue;
			for (const v of e.versions) referenced.add(v.blob);
		}
		if (referenced.size === 0 || this.store.pendingCorruptBuckets.length > 0) {
			logWarn("[VaultChangelog] 跳过孤儿清理：索引无有效版本引用，或存在待自愈的损坏分片");
			return 0;
		}
		return this.store.pruneOrphans(referenced);
	}

	/**
	 * 清理冗余基线：删除「仅含 1 个版本（即扫描基线）」的文件的快照。
	 * 这类基线存的是文件当前内容（自首次扫描后从未改动），对还原/时间旅行无额外价值；
	 * 删除可显著缩减缓存体积，且不影响仍会编辑的文件的真实历史。
	 * 返回 { files, bytes }：被删除的文件节点数 / 回收的字节数。
	 */
	async pruneRedundantBaselines(): Promise<{ files: number; bytes: number }> {
		let files = 0;
		let bytes = 0;
		const toRemove: string[] = [];
		for (const [path, entry] of Object.entries(this.index.files)) {
			if (entry.renamedTo) continue;
			if ((entry.versions?.length ?? 0) !== 1) continue;
			const only = entry.versions[0];
			// 跳过已回收过基线的单版本文件，避免重复处理
			if (only.recovered) continue;
			// 仅回收「从未改动扫描基线」(status=added)：文件自首次扫描后从未改动，blob 存的是当前内容，无历史价值。
			// 若首次录制即 modified（插件安装前已存在），代表一次真实改动，保留 blob 不回收。
			if (only.status !== "added") continue;
			toRemove.push(path);
			this.dirtyPaths.add(path);
		}
		for (const path of toRemove) {
			const entry = this.index.files[path];
			const only = entry.versions[0];
			// 仅当单版本基线确为「从未改动扫描基线」(status=added) 时才回退当日统计——
			// 否则若文件在插件安装前已存在、首次录制即 status=modified（无净变化祖宗），
			// 它代表一次真实改动，不应回退计数，否则会令日报表/热力图漏显该天。
			if (only.status === "added") {
				const dk = only.timestamp.slice(0, 10);
				const st = this.index.dailyStats[dk];
				if (st) {
					st[only.status] = Math.max(0, (st[only.status] ?? 0) - 1);
					st.totalChanges = Math.max(0, st.totalChanges - 1);
				}
			}
			// 仅回收基线 blob 内容，保留 entry 元数据（createdAt / 历史根）。
			// 这样文件未来再被编辑时仍可在原 entry 上续接历史，而非以「当前时间」重建根（痛点3）。
			const blob = only.blob;
			if (blob) {
				bytes += await this.store.blobSize(blob);
				await this.store.removeBlob(blob);
				only.blob = "";
				only.recovered = true;
			}
			entry.currentStatus = only.status;
			files++;
		}
		if (files > 0) {
			rebuildMonthIndex(this.index);
			await this.store.saveIndex(this.index);
			this.monthCache.clear();
		}
		return { files, bytes };
	}

	/** 统一赋值索引并失效派生缓存：任何索引被（重新）载入/重置时调用，避免 getFileChanges 用到过期映射。 */
	private setIndex(idx: SnapshotIndex): void {
		this.index = idx;
		this.prevTsByPath.clear();
		this.verNoByPath.clear();
	}

	/** 清空索引（重置基线标志）。供设置页「清空全部缓存」在删除目录后复位内存状态。 */
	resetCache(): void {
		this.setIndex(emptyIndex());
		this.index.baselineDone = false;
		this.monthCache.clear();
		void this.store.saveIndex(this.index);
	}

	// ==================== 工具方法 ====================

	private findVersion(ref: string, path: string): IndexVersion | undefined {
		return this.index.files[path]?.versions.find((v) => v.ref === ref);
	}

	private shouldTrack(path: string, file?: TFile): boolean {
		const p = path.replace(/\\/g, "/");
		// 硬排除插件自身存储目录（不依赖用户可编辑的 ignoreFolders 设置，
		// 防止用户改了 storageDir 或删了忽略项后，插件把自己的快照/备份当变动追踪）
		const sd = this.settings.storageDir.replace(/\\/g, "/").replace(/\/$/, "");
		if (sd && (p === sd || p.startsWith(sd + "/"))) return false;
		// 忽略存储目录与配置的忽略文件夹
		for (const folder of this.settings.ignoreFolders) {
			const f = folder.replace(/\\/g, "/").replace(/\/$/, "");
			if (p === f || p.startsWith(f + "/")) return false;
		}
		// 扩展名过滤
		const ext = p.includes(".") ? p.split(".").pop()!.toLowerCase() : "";
		if (
			!this.settings.trackExtensions
				.map((e) => e.toLowerCase())
				.includes(ext)
		) {
			return false;
		}
		// 标签排除（仅当能取到元数据缓存时生效）
		if (file && this.isTagExcluded(file)) return false;
		return true;
	}

	/** 文件是否带被排除的 Obsidian 标签（frontmatter / inline 均识别）。 */
	private isTagExcluded(file: TFile): boolean {
		const excluded = this.settings.excludedTags
			.map((t) => t.trim().toLowerCase())
			.filter(Boolean);
		if (excluded.length === 0) return false;
		const cache = this.app.metadataCache.getFileCache(file);
		if (!cache) return false;
		const tags = new Set<string>();
		const fm = cache.frontmatter?.tags;
		if (Array.isArray(fm)) {
			for (const t of fm) tags.add(String(t).replace(/^#/, "").toLowerCase());
		}
		if (Array.isArray(cache.tags)) {
			for (const t of cache.tags) {
				tags.add(String(t.tag).replace(/^#/, "").toLowerCase());
			}
		}
		for (const tag of tags) {
			if (excluded.includes(tag)) return true;
		}
		return false;
	}

	private async safeRead(path: string): Promise<string> {
		try {
			return await this.app.vault.adapter.read(normalizePath(path));
		} catch {
			return "";
		}
	}

	private genRef(): string {
		this.refSeq = (this.refSeq + 1) % 1000;
		return (
			Date.now().toString(36) +
			this.refSeq.toString(36).padStart(2, "0") +
			Math.floor(Math.random() * 1296).toString(36)
		);
	}

	private scheduleSave(): void {
		// 注意：此处不再 clear monthCache。月缓存的失效由 saveIndex /
		// pruneRedundantBaselines 等精确点控制，否则每次落盘（高频）都会把
		// 看板用到的月聚合清空重算，造成看板频繁刷新时反复重算（性能隐患）。
		if (this.saveTimer) clearTimeout(this.saveTimer);
		this.saveTimer = setTimeout(() => {
			this.saveTimer = null;
			// 仅重写脏路径所属分桶（dirtyPaths 为空时 saveIndex 退化为全量写，兜底安全）。
			const dirty = this.dirtyPaths;
			this.dirtyPaths = new Set();
			void this.store.saveIndex(this.index, dirty);
		}, 250);
	}

	/** 立即落盘（插件卸载 / 基线完成时调用）。会先冲掉仍在 3s 防抖窗口内的待记录编辑，尽量不丢最近改动。 */
	async flush(): Promise<void> {
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
			this.saveTimer = null;
		}
		// 把仍在防抖窗口内的待记录修改立即落盘，避免插件卸载时丢失最近一次编辑
		const pending = Array.from(this.modifyTimers.entries());
		this.modifyTimers.clear();
		for (const [, t] of pending) clearTimeout(t);
		// 大库（数千文件）卸载时，每 BATCH 个文件让出一次事件循环，
		// 避免同步阻塞卸载流程（Obsidian 卸载有超时，否则最近改动可能未被保存就被杀）
		const BATCH_FLUSH = 50;
		for (let i = 0; i < pending.length; i++) {
			const [path] = pending[i];
			try {
				const content = await this.safeRead(path);
				await this.recordVersion(path, "modified", content, false);
			} catch (e) {
			  /* 忽略卸载期读取失败 */
			  swallow('backends/snapshot-backend:silent', e)
			}
			if ((i + 1) % BATCH_FLUSH === 0) {
				await new Promise((r) => setTimeout(r, 0));
			}
		}
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
			this.saveTimer = null;
		}
		// flush 走全量写（不传 dirty），确保卸载/基线完成时所有内存索引变更都落盘，
		// 包括可能未经过 dirtyPaths 标记路径的直接修改。
		this.dirtyPaths.clear();
		await this.store.saveIndex(this.index);
	}

	/**
	 * 主动打点：把当前所有已追踪文件的当前状态固化为新版本（内容无变化的跳过）。
	 * 返回实际新增版本的文件数。供看板「指挥中心」的「记录版本」动作调用。
	 */
	async recordCheckpoint(): Promise<number> {
		// 先冲掉仍在 3s 防抖窗口内的待记录编辑的定时器，避免其后并发双写；
		// 这些文件仍会被下方全量读阶段通过 safeRead 取当前磁盘内容覆盖，无需在此单独读。
		const pending = Array.from(this.modifyTimers.entries());
		this.modifyTimers.clear();
		for (const [, t] of pending) clearTimeout(t);

		let added = 0;
		const paths = Object.keys(this.index.files).filter(
			(p) => !this.index.files[p].deleted,
		);
		if (paths.length === 0) return 0;

		// 阶段一（并行读）：每文件 safeRead + 与上一版本 blob 比对，得到「内容有变化」的集合。
		// 限并发 16，批次间让出事件循环，避免大库数千文件串行读卡死 UI（M4）。
		const toRecord: { path: string; content: string }[] = [];
		const CONCURRENCY = 16;
		for (let i = 0; i < paths.length; i += CONCURRENCY) {
			const slice = paths.slice(i, i + CONCURRENCY);
			const chunk = await Promise.all(
				slice.map(async (path) => {
					const entry = this.index.files[path];
					let content = "";
					try {
						content = await this.safeRead(path);
					} catch {
						return null;
					}
					const last = entry.versions[entry.versions.length - 1];
					if (last) {
						try {
							const prev = await this.store.readBlob(last.blob);
							if (prev === content) return null; // 内容无变化，跳过，避免重复空版本
						} catch (e) {
						  /* 读取失败则照常记录 */
						  swallow('backends/snapshot-backend:silent', e)
						}
					}
					return { path, content };
				}),
			);
			for (const r of chunk) if (r) toRecord.push(r);
			if (i + CONCURRENCY < paths.length) {
				await new Promise((r) => setTimeout(r, 0));
			}
		}

		// 阶段二（串行写）：recordVersion 内部经 writeChain 串行化，写顺序安全；
		// 按 BATCH 让出事件循环，保持大库期间 UI 响应（痛点7）。
		const BATCH_CHECKPOINT = 50;
		for (let i = 0; i < toRecord.length; i++) {
			const { path, content } = toRecord[i];
			await this.recordVersion(path, "modified", content, false);
			added++;
			if ((i + 1) % BATCH_CHECKPOINT === 0) {
				await new Promise((r) => setTimeout(r, 0));
			}
		}
		if (added > 0) this.scheduleSave();
		return added;
	}

	// ==================== 基线扫描（导入已有仓库） ====================

	/** 取消正进行的基线扫描（置标志，下一轮批处理检查）。 */
	cancelBaselineScan(): void {
		this.cancelBaseline = true;
	}

	/** 当前已追踪（索引中）文件数，供状态栏展示。 */
	getTrackedCount(): number {
		return Object.keys(this.index.files).length;
	}

	/** 返回所有未删除的被追踪文件路径（供全量仓库 Diff 遍历）。 */
	getTrackedPaths(): string[] {
		return Object.keys(this.index.files).filter(
			(p) => !this.index!.files[p].deleted,
		);
	}

	/**
	 * 首次全量基线：为导入时已存在的文件建立初始快照。
	 * 索引已有 baselineDone 标记则跳过；baselineMode=skip 仅置标记不扫描。
	 */
	async ensureBaseline(): Promise<void> {
		// 必须等 init() 完成（loadIndex 已把磁盘 baselineDone 读回内存）再判断，
		// 否则 onLayoutReady 抢跑时 index 为空索引、baselineDone=false，会误判「未完成基线」
		// 而每次启动都重扫一遍并弹「正在建立基线快照」。
		await this.ready;
		if (this.index.baselineDone) {
			// 基线已建立：静默恢复，不弹 Notice。
			// 之前这里每次启动（onLayoutReady 无条件调用）都弹「已恢复 N 个文件」，
			// 导致用户「每次进入库都看到提示」的困扰。恢复数据是预期行为，无需打扰。
			return;
		}
		if (this.baselineRunning) {
			// 已有一次扫描在跑（init 与 onLayoutReady 并发触发）：直接挂到同一结果，
			// 既不重复弹 Notice，也不重复扫盘。
			return;
		}
		if (this.settings.baselineMode === "skip") {
			this.index.baselineDone = true;
			await this.store.saveIndex(this.index);
			return;
		}
		this.baselineRunning = true;
		try {
			await this.runBaselineScan();
		} finally {
			this.baselineRunning = false;
		}
	}

	/** 清空现有索引并重新全量扫描（手动命令触发）。 */
	async rebuildBaseline(): Promise<void> {
		this.cancelBaseline = true;
		await this.flush();
		this.cancelBaseline = false;
		this.setIndex(emptyIndex());
		await this.store.saveIndex(this.index);
		await this.runBaselineScan();
	}

	/** 遍历 vault 现有文件建立基线快照，分片异步避免卡死。 */
	private async runBaselineScan(): Promise<void> {
		const files = this.app.vault
			.getFiles()
			.filter((f) => this.shouldTrack(f.path, f));
		const total = files.length;
		if (total === 0) {
			// 库尚未加载完或确为空：不要永久置 baselineDone，
			// 否则「启动时库未就绪、getFiles() 拿到空列表」会被误判为「已扫描」，
			// 导致历史文件永远丢失、只剩 live 事件（痛点：只看到今天的数据）。
			// 留待 workspace.onLayoutReady 后再重试（见 main.ts registerVaultEvents）。
			await this.store.saveIndex(this.index);
			return;
		}
		// 注意：baselineDone 必须在「扫描全部完成」后才置位落盘，不能提前。
		// 早期实现曾在一进扫描就置位，意图是「中断时不重扫」；但这与下行
		// （1490 附近）的断点续扫逻辑冲突——baselineDone=true 会让 ensureBaseline
		// 早退、永远不再续扫，导致大库被中途关闭后只剩少量文件被追踪（静默丢数据）。
		// 现改为仅扫描完成后置位：中断时 baselineDone 仍为 false，下次启动重新进入，
		// 续扫逻辑会跳过已记录文件并收敛。重扫死循环的担忧已由 init/onLayoutReady
		// 的 ready 守卫（await this.ready）+ baselineRunning 防重入 + 断点续扫三重兜底。
		const isMobile = Platform.isMobile;
		// 移动端 IO 慢且 UI 线程易被饿死：极小批 + 较长让出，保证 Obsidian 可正常操作；
		// 桌面端保留较高吞吐。
		const BATCH = isMobile ? 8 : 50;
		const YIELD_MS = isMobile ? 100 : 0;
		const notice = new Notice(
			`Vault Changelog：正在建立基线快照 0/${total}`,
			0,
		);
		let done = 0;
		for (let i = 0; i < total; i += BATCH) {
			if (this.cancelBaseline) break;
			const batch = files.slice(i, i + BATCH);
			for (const file of batch) {
				// 断点续扫：已存在基线（versions 非空）的文件跳过，
				// 避免 Obsidian 被后台限制杀掉扫描后，下次启动从头重扫全部文件（移动端大库死循环卡顿）。
				const existing = this.index.files[file.path];
				if (existing && existing.versions.length > 0) {
					done++;
					continue;
				}
				const mtime = await this.getFileMtime(file.path);
				const content = await this.safeRead(file.path);
				await this.recordVersion(
					file.path,
					"added",
					content,
					false,
					mtime ?? undefined,
				);
				done++;
			}
			const pct = total > 0 ? Math.floor((done / total) * 100) : 100;
			notice.setMessage(
				`Vault Changelog：正在建立基线快照 ${done}/${total} (${pct}%)`,
			);
			// 让出事件循环，避免大仓库卡死 UI（移动端额外等 100ms 保证可操作）
			await new Promise((r) => setTimeout(r, YIELD_MS));
		}
		// 基线扫描完成后自动回收「仅含基线」的单版本文件 blob，避免首次全量扫描缓存过大（痛点10）；
		// 受设置「自动回收冗余基线」控制，关闭则不回收。
		if (this.settings.autoPruneBaselines) await this.pruneRedundantBaselines();
		this.index.baselineDone = true;
		await this.flush();
		notice.hide();
		new Notice(`Vault Changelog：基线快照完成（${files.length} 个文件）`);
	}

	/** 取文件真实修改时间（毫秒）。移动端/异常返回 null（回退扫描时刻）。 */
	private async getFileMtime(path: string): Promise<number | null> {
		if (Platform.isMobile) return null;
		try {
			const stat = await this.app.vault.adapter.stat(normalizePath(path));
			if (stat && stat.mtime && stat.mtime > 0) return stat.mtime;
		} catch (e) {
		  /* 忽略，回退扫描时刻 */
		  swallow('backends/snapshot-backend:silent', e)
		}
		return null;
	}

	// ==================== 时间旅行 / 陈旧提醒 / 写作打卡 ====================

	/** 取本地当日结束时刻对应的 UTC ISO（与 git 后端 --before=本地 23:59:59 语义一致）。 */
	private localEndOfDayUtc(dateKey: string): string {
		return new Date(dateKey + "T23:59:59.999").toISOString();
	}

	/** 把 Date 格式化为本地日期 YYYY-MM-DD（避免 toISOString 的 UTC 偏移导致错位）。 */
	private toLocalDateKey(d: Date): string {
		const y = d.getFullYear();
		const m = String(d.getMonth() + 1).padStart(2, "0");
		const day = String(d.getDate()).padStart(2, "0");
		return `${y}-${m}-${day}`;
	}

	/** 时间旅行：取某日期（YYYY-MM-DD）结束时整个 vault 的文件状态。 */
	async getVaultStateAt(dateKey: string): Promise<VaultStateAtDate> {
		const end = this.localEndOfDayUtc(dateKey);
		const states: VaultFileState[] = [];
		for (const entry of Object.values(this.index.files)) {
			if (entry.renamedTo) continue; // 已迁移，路径见新记录
			// 当日之后才创建 → 该日尚不存在（用本地日期比较，与 end 边界口径一致）。
			// 注意兜底：createdAt 可能因历史自愈/损坏为空或非法，此时 new Date 得到
			// Invalid Date，toLocalDateKey 返回 "NaN-NaN-NaN"，无法可靠比较，
			// 故跳过该判定分支，改由下方「按版本 timestamp」逻辑决定当日是否存在。
			const created = new Date(entry.createdAt);
			if (!isNaN(created.getTime()) && this.toLocalDateKey(created) > dateKey) {
				states.push({ path: entry.path, status: "added", existedAtDate: false });
				continue;
			}
			// 取 timestamp <= 当日结束的最新版本
			let chosen: IndexVersion | undefined;
			for (const v of entry.versions) {
				if (v.timestamp <= end) chosen = v;
				else break;
			}
			if (!chosen) {
				// 有记录却都在当日之后（理论上不应发生）
				states.push({ path: entry.path, status: entry.currentStatus, existedAtDate: false });
				continue;
			}
			const existed = chosen.status !== "deleted";
			states.push({
				path: entry.path,
				status: chosen.status,
				ref: existed ? chosen.ref : undefined,
				existedAtDate: existed,
				// blob 被冗余基线回收（recovered/blob 为空）时内容不可读，
				// 标记 false 让还原/导出/预览跳过，防止把真实文件写空
				hasContent: existed ? !!chosen.blob : undefined,
			});
		}
		states.sort((a, b) => a.path.localeCompare(b.path));
		return { date: dateKey, states };
	}

	/** 扫描超过阈值天数未变动的笔记（基于末版本时间）。 */
	async getStaleNotes(thresholdDays: number): Promise<StaleResult> {
		const now = Date.now();
		const notes: StaleNote[] = [];
		for (const entry of Object.values(this.index.files)) {
			if (entry.renamedTo || entry.deleted) continue;
			const last = entry.versions[entry.versions.length - 1];
			if (!last) continue;
			const daysSince = Math.floor(
				(now - new Date(last.timestamp).getTime()) / 86400000,
			);
			if (daysSince > thresholdDays) {
				notes.push({
					path: entry.path,
					lastChange: last.timestamp,
					daysSince,
					words: last.words,
				});
			}
		}
		notes.sort((a, b) => b.daysSince - a.daysSince);
		return { thresholdDays, notes };
	}

	/** 书架视图：返回全部被追踪的条目（含已删除），供分层陈列。 */
	async getAllEntries(): Promise<IndexFileEntry[]> {
		return Object.values(this.index.files);
	}

	/** 写作打卡：从 dailyStats 计算连续/最长写作天数。 */
	async getStreak(): Promise<StreakInfo> {
		const active = new Set<string>();
		for (const [date, s] of Object.entries(this.index.dailyStats)) {
			if (s.added + s.modified > 0) active.add(date);
		}
		const sorted = Array.from(active).sort();
		let best = 0;
		let run = 0;
		let prev: string | null = null;
		for (const d of sorted) {
			if (prev && isNextDay(prev, d)) run++;
			else run = 1;
			best = Math.max(best, run);
			prev = d;
		}
		let current = 0;
		let cursor = toDateKey(new Date());
		while (active.has(cursor)) {
			current++;
			cursor = prevDayKey(cursor);
		}
		return { current, best, activeDays: active.size };
	}
}

/** key（YYYY-MM-DD）是否为 prevKey 的后一天。 */
function isNextDay(prevKey: string, key: string): boolean {
	return prevDayKey(key) === prevKey;
}

/** 取 key（YYYY-MM-DD）的前一天，本地日期。 */
function prevDayKey(key: string): string {
	const d = new Date(key + "T00:00:00");
	d.setDate(d.getDate() - 1);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}
