import { DataAdapter, normalizePath } from "obsidian";
import type { ChangeSource, ChangeStatus, FileChange } from "../models";
import { swallow } from '../core/swallow'

/**
 * 增量导出「暂存区」内核（照 git index 的思路）。
 *
 * - 暂存区**不是**一份存下来的清单，而是「基线 → 现在」的**差异**，每次打开自动算出，无需手动勾选。
 * - 基线 = 上次导出时各文件的版本时间戳（path → versionAt），持久化于 `${storageDir}/export-staging.json`。
 * - 滚动语义：只相对「最近一次导出」。导出成功后**仅被勾选并成功导出的文件**推进基线，
 *   未勾选的留在暂存区（git 语义：没提交就还在暂存区）。
 * - 「清空暂存」= 把当前暂存项全部推进基线（视为已处理），此后不再出现 —— 不可逆，需二次确认。
 * - 首次使用基线 = 启用时刻，**不回补历史**（与编年史「启用日才开始积累」一致，避免首屏塞满全库）。
 */

const FILE_NAME = "export-staging.json";

/** 扫描月份上限（防止基线过旧时生成成百上千个空月份查询）。 */
const MAX_SCAN_MONTHS = 60;

export interface StagingState {
	/** 扫描起点（ISO）：启用时刻 / 用户主动前移的时刻；**不再随导出推进**（2026-11-10） */
	baselineAt: string;
	/** 基线指纹：path → 该文件上次导出时的版本时间（ISO） */
	baseline: Record<string, string>;
	/** 用户手动取消勾选的路径（本次不导出，但仍留在暂存区） */
	excluded: string[];
}

/** 暂存项：一个文件自基线以来的聚合变动。 */
export interface StagedItem {
	path: string;
	/** 末态状态 */
	status: ChangeStatus;
	/** 末态版本时间（ISO） */
	timestamp: string;
	/** 末态版本引用（取内容 / 导出用） */
	ref: string;
	/** 自基线以来累计新增行 */
	addedLines: number;
	/** 自基线以来累计删除行 */
	removedLines: number;
	/** 自基线以来净字数（各版本净变化累加，天然等于末态−基线） */
	netWords: number;
	/** 该文件上次导出时的版本时间；为空表示此前未导出过（新增） */
	baselineTimestamp?: string;
}

function emptyState(): StagingState {
	return { baselineAt: new Date().toISOString(), baseline: {}, excluded: [] };
}

/** 覆盖 from~to 所在的所有月份（YYYY-MM）；from 早于上限时截断，避免扫过多空月份。 */
function monthsBetween(from: string, to: string): string[] {
	if (from > to) return [];
	const res: string[] = [];
	let [y, m] = from.slice(0, 7).split("-").map(Number);
	const [ey, em] = to.slice(0, 7).split("-").map(Number);
	while (y < ey || (y === ey && m <= em)) {
		res.push(`${y}-${String(m).padStart(2, "0")}`);
		m++;
		if (m > 12) {
			m = 1;
			y++;
		}
	}
	return res.length > MAX_SCAN_MONTHS ? res.slice(-MAX_SCAN_MONTHS) : res;
}

/** 暂存区状态读写（与 events.json 同目录，桌面/移动端一致）。 */
export class ExportStagingStore {
	private adapter: DataAdapter;
	private dir: string;
	private path: string;
	/**
	 * 首次播种基线用的「上次导出时间」解析器（由 main 注入）。
	 * 缺省为 undefined → 退回「启用时刻」。注入后，状态文件缺失/损坏时
	 * 优先把基线落到真实上次导出，避免丢一整段历史（见 2026-09-28 修复）。
	 */
	private readonly lastExportResolver?: () => Promise<string | null>;
	/**
	 * 会话内缓存：保证同一会话多次 load 拿到同一份基线。
	 * 血案（2026-09-27 修）：此前 load() 在文件缺失时返回「此刻」作 baselineAt 且**不落盘**，
	 * 于是每次渲染基线都被重置成现在 → computeStaged 里 `c.timestamp <= baselineAt` 把全部变动跳过
	 * → 暂存区恒空；而唯一落盘路径（advanceBaseline/clearStaging/saveExcluded/resetExcluded）
	 * 都得先有暂存条目才能触发 → 死锁：从未导出过 = 文件永不存在 = 永远空。
	 */
	private cached?: StagingState;

	constructor(
		adapter: DataAdapter,
		storageDir: string,
		lastExportResolver?: () => Promise<string | null>,
	) {
		this.adapter = adapter;
		this.lastExportResolver = lastExportResolver;
		// 强制相对 vault 根（跨端安全）：剥离盘符/绝对根前缀。
		const base = normalizePath(
			(storageDir || "")
				.replace(/^[a-zA-Z]:[\\/]+/, "")
				.replace(/^[\\/]+/, "")
				.replace(/[\\/]+$/, "") || ".repo-dashboard",
		);
		this.dir = base;
		this.path = normalizePath(`${base}/${FILE_NAME}`);
	}

	async ensureDir(): Promise<void> {
		if (!(await this.adapter.exists(this.dir))) {
			await this.adapter.mkdir(this.dir);
		}
	}

	/** 落盘但不抛错：磁盘不可写时退化为「仅内存」基线，至少本会话内不再漂移。 */
	private async persist(state: StagingState): Promise<void> {
		try {
			await this.ensureDir();
			await this.adapter.write(this.path, JSON.stringify(state));
		} catch (e) {
		  /* 只读 / 无权限：保持内存基线即可 */
		  swallow('ui/export-staging:silent', e)
		}
	}

	async load(): Promise<StagingState> {
		if (this.cached) return this.cached;
		let state = emptyState();
		// 文件缺失或内容不可信时必须**立刻落盘**：否则下次渲染又会取到一个新的「此刻」，
		// 基线永远追不上任何已发生的变动。
		let missingOrCorrupt = true;
		try {
			if (await this.adapter.exists(this.path)) {
				const raw = await this.adapter.read(this.path);
				const p = JSON.parse(raw) as Partial<StagingState>;
				const okBase = typeof p?.baselineAt === "string" && !!p.baselineAt;
				state = {
					baselineAt: okBase ? (p.baselineAt as string) : new Date().toISOString(),
					baseline:
						p?.baseline && typeof p.baseline === "object" ? p.baseline : {},
					excluded: Array.isArray(p?.excluded)
						? p.excluded.filter((x) => typeof x === "string")
						: [],
				};
				missingOrCorrupt = !okBase;
			}
		} catch {
			state = emptyState();
		}
		if (missingOrCorrupt) {
			// 优先把基线落到「真实上次导出」，而非启用时刻，避免丢一整段历史
			// （例如暂存区功能晚于首次导出启用，或状态文件被重建时）。
			// 解析不到（从未导出过）才退回「此刻」。
			let lastExport: string | null = null;
			if (this.lastExportResolver) {
				try {
					lastExport = await this.lastExportResolver();
				} catch {
					lastExport = null;
				}
			}
			if (lastExport) state.baselineAt = lastExport;
			await this.persist(state);
		}
		this.cached = state;
		return state;
	}

	async save(state: StagingState): Promise<void> {
		this.cached = state;
		await this.ensureDir();
		await this.adapter.write(this.path, JSON.stringify(state));
	}
}

/**
 * 计算暂存区：扫描基线至今的全部变动，按文件聚合成一条（末态 + 累计变动行数 / 净字数）。
 * 同一文件多次变动只显示一条，避免列表爆炸。
 */
export async function computeStaged(
	src: ChangeSource,
	state: StagingState,
	nowIso?: string,
): Promise<StagedItem[]> {
	const now = nowIso ?? new Date().toISOString();
	const fromDay = (state.baselineAt || now).slice(0, 10);
	const toDay = now.slice(0, 10);
	const changes: FileChange[] = [];
	for (const month of monthsBetween(fromDay, toDay)) {
		let cs: FileChange[];
		try {
			cs = await src.getFileChanges({ month });
		} catch {
			continue;
		}
		for (const c of cs) {
			// 早于整体基线的变动：早已导出 / 启用前，跳过
			if (c.timestamp <= state.baselineAt) continue;
			// 该文件有精确基线指纹：版本时间未超过已导出版本则跳过
			const base = state.baseline[c.path];
			if (base && c.timestamp <= base) continue;
			changes.push(c);
		}
	}

	const map = new Map<string, StagedItem>();
	for (const c of changes) {
		const cur = map.get(c.path);
		if (!cur) {
			map.set(c.path, {
				path: c.path,
				status: c.status,
				timestamp: c.timestamp,
				ref: c.ref,
				addedLines: c.addedLines ?? 0,
				removedLines: c.removedLines ?? 0,
				netWords: c.netWords ?? 0,
				baselineTimestamp: state.baseline[c.path],
			});
			continue;
		}
		cur.addedLines += c.addedLines ?? 0;
		cur.removedLines += c.removedLines ?? 0;
		cur.netWords += c.netWords ?? 0;
		// 末态：取时间最新的一次变动
		if (c.timestamp > cur.timestamp) {
			cur.timestamp = c.timestamp;
			cur.status = c.status;
			cur.ref = c.ref;
		}
	}
	return [...map.values()].sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

/** 暂存项中「可导出」的：删除文件没有本体可导出，仅作提示。 */
export function exportableItems(items: StagedItem[]): StagedItem[] {
	return items.filter((i) => i.status !== "deleted");
}

/** 导出成功后推进基线：仅推进成功导出的文件，其余留在暂存区。 */
export async function advanceBaseline(
	store: ExportStagingStore,
	state: StagingState,
	exported: StagedItem[],
	nowIso?: string,
): Promise<StagingState> {
	// 2026-11-10：baselineAt 保持原值，只推进被成功导出文件的逐文件指纹。
	// 推到 now 会让 computeStaged 的整体门槛把「未勾选、且此后没再编辑」的项全部吞掉（T3 复现测试）。
	const done = new Set(exported.map((e) => e.path));
	const next: StagingState = {
		baselineAt: state.baselineAt,
		baseline: { ...state.baseline },
		excluded: state.excluded.filter((p) => !done.has(p)),
	};
	for (const it of exported) next.baseline[it.path] = it.timestamp;
	await store.save(next);
	return next;
}

/** 清空暂存：把当前全部暂存项推进基线（视为已处理，此后不再出现）。不可逆。 */
export async function clearStaging(
	store: ExportStagingStore,
	state: StagingState,
	staged: StagedItem[],
	nowIso?: string,
): Promise<StagingState> {
	// 2026-11-10：同上，保持扫描起点；清空靠逐文件指纹把全部暂存项标记为已处理。
	const next: StagingState = {
		baselineAt: state.baselineAt,
		baseline: { ...state.baseline },
		excluded: [],
	};
	for (const it of staged) next.baseline[it.path] = it.timestamp;
	await store.save(next);
	return next;
}


/** 重置勾选：恢复全选（仅清空手动排除项，不动基线，无风险）。 */
export async function resetExcluded(
	store: ExportStagingStore,
	state: StagingState,
): Promise<StagingState> {
	const next: StagingState = { ...state, excluded: [] };
	await store.save(next);
	return next;
}

/** 持久化用户勾选结果（本次不导出的路径）。 */
export async function saveExcluded(
	store: ExportStagingStore,
	state: StagingState,
	excluded: string[],
): Promise<StagingState> {
	const next: StagingState = { ...state, excluded };
	await store.save(next);
	return next;
}

/**
 * 把「整体基线」挪到指定时刻，用于「想回看更早的历史」。
 * 只动 baselineAt，保留逐文件指纹 → 已导出过的文件不会重复回灌旧版本。
 * 注意：能回看到多少历史取决于后端保留的快照（50 版 / 90 天），挪得再早也不会凭空出现。
 */
export async function shiftBaselineTo(
	store: ExportStagingStore,
	state: StagingState,
	toIso: string,
): Promise<StagingState> {
	const next: StagingState = { ...state, baselineAt: toIso };
	await store.save(next);
	return next;
}

/** 取 N 天前的 ISO（给 shiftBaselineTo 用）。 */
export function isoDaysAgo(days: number, nowMs?: number): string {
	return new Date((nowMs ?? Date.now()) - days * 86_400_000).toISOString();
}
