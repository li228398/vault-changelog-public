// 备份清理中枢：统一管理插件生成的「自动备份」目录，防止无限增长。
// 覆盖三处：_重组备份/（库根）、_恢复备份/（库根）、<storageDir>/time-travel/backup-*（快照根）。
// 安全护栏：仅清理本插件明确生成的备份前缀，绝不触碰 time-travel/<date>/ 导出胶囊，也不递归到库其他位置。

import { normalizePath } from "obsidian";
import { swallow } from './/swallow'

export interface BackupStat {
	dir: string;
	count: number;
	bytes: number;
	oldestTs: number | null; // 13 位时间戳；无法解析为 0
	newestTs: number | null;
}

export interface BackupStats {
	items: BackupStat[];
	totalCount: number;
	totalBytes: number;
}

export interface CleanOptions {
	/** 删除早于该天数的备份（按名称时间戳推断，无法推断的按 0 视为最旧）。默认 30。 */
	maxAgeDays?: number;
	/** 每个备份目录至少保留的最新份数（防误清到一份不剩）。默认 3。 */
	keepLatestPerDir?: number;
}

const REORG_DIR = "_重组备份";
const RECOVER_DIR = "_恢复备份";

/**
 * 统一解析 DataAdapter.list() 的返回，产出「短名」数组。
 *
 * Obsidian 的 DataAdapter.list() 返回 `{ files: string[], folders: string[] }`（不是数组），
 * 且 `files` 元素是**完整 vault 相对路径**（如 `.repo-dashboard/snapshots/files/f042.json`），
 * 而非纯文件名。旧实现用 `as string[]` 断言后直接 `.filter()`，类型断言骗过 tsc，
 * 但运行时对普通对象调用 filter 抛 TypeError，又被外层 catch 静默吞掉 ——
 * 导致统计恒为 0、清理从未真正执行（S1 缺陷）。
 *
 * 这里同时兼容「数组」与「{files}」两种返回形态，并统一取最后一段作为短名，
 * 使调用方可以安全地用 `${dir}/${name}` 拼回完整路径。
 */
function listNames(listed: unknown): string[] {
	const arr = Array.isArray(listed)
		? (listed as string[])
		: ((listed as { files?: string[] })?.files ?? []);
	return arr.map((f) => f.split("/").pop() ?? f);
}

export async function getBackupStats(adapter: any, storageDir: string): Promise<BackupStats> {
	const dirs = [
		normalizePath(REORG_DIR),
		normalizePath(RECOVER_DIR),
		normalizePath(`${storageDir}/time-travel`),
	];
	const items: BackupStat[] = [];
	let totalCount = 0;
	let totalBytes = 0;
	for (const dir of dirs) {
		try {
			const listed = await adapter.list(dir);
			// 统计侧保持宽松：这里只报占用，不删除，把用户自己放进目录的东西也算进去更诚实；
			// 严格判定"是否本插件生成"只在 cleanBackups 里做（01-11）。
			const isTT = dir.endsWith("time-travel");
			const backups = listNames(listed).filter((n) => (isTT ? n.startsWith("backup-") : true));
			let bytes = 0;
			let oldest: number | null = null;
			let newest: number | null = null;
			for (const n of backups) {
				const ts = parseTsFromName(n);
				if (ts !== null) {
					oldest = oldest === null ? ts : Math.min(oldest, ts);
					newest = newest === null ? ts : Math.max(newest, ts);
				}
				// 统计体积（文件直接加；目录估算其下文件）
				const p = normalizePath(`${dir}/${n}`);
				try {
					const stat = await adapter.stat(p);
					if (stat && stat.type === "file") bytes += stat.size || 0;
					else if (stat && stat.type === "folder") {
						const sub = listNames(await adapter.list(p));
						for (const s of sub) {
							const ss = await adapter.stat(normalizePath(`${p}/${s}`));
							if (ss && ss.type === "file") bytes += ss.size || 0;
						}
					}
				} catch (e) {
				  /* 忽略单项统计错误 */
				  swallow('core/backup-cleaner:silent', e)
				}
			}
			items.push({
				dir,
				count: backups.length,
				bytes,
				oldestTs: oldest,
				newestTs: newest,
			});
			totalCount += backups.length;
			totalBytes += bytes;
		} catch {
			// 目录不存在：记为 0
			items.push({ dir, count: 0, bytes: 0, oldestTs: null, newestTs: null });
		}
	}
	return { items, totalCount, totalBytes };
}

/**
 * 从备份名解析时间戳（毫秒）。解析不出返回 null，**不要**返回 0 当作"最旧"（01-11）。
 *
 * 实际存在的三种命名（逐字核对过）：
 *   `_重组备份/x-2026-12-04T10-23-45.md`      ISO 截断到秒
 *   `_恢复备份/x-2026-12-04T10-23-45-123Z.md` ISO 不截断
 *   `time-travel/backup-20261204-102345`      YYYYMMDD + HHmm(ss)
 */
export function parseTsFromName(name: string): number | null {
	// 1) 纯毫秒时间戳（13 位，前后不能紧邻数字）
	let m = name.match(/(?<!\d)(\d{13})(?!\d)/);
	if (m) {
		const n = Number(m[1]);
		if (Number.isFinite(n) && n > 1e12) return n;
	}
	// 2) YYYYMMDD-HHmm / YYYYMMDD-HHmmss / YYYYMMDDHHmmss
	m = name.match(/(?<!\d)(\d{4})(\d{2})(\d{2})-?(\d{2})(\d{2})(\d{2})?(?!\d)/);
	if (m) {
		const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? "0")).getTime();
		if (Number.isFinite(t)) return t;
	}
	// 3) ISO 变体：YYYY-MM-DDTHH-MM-SS（可带 -SSSZ 后缀）
	m = name.match(/(\d{4})-(\d{2})-(\d{2})[T_ ](\d{2})[-:](\d{2})[-:](\d{2})/);
	if (m) {
		const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
		if (Number.isFinite(t)) return t;
	}
	// 4) 只有日期：YYYY-MM-DD
	m = name.match(/(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/);
	if (m) {
		const t = new Date(+m[1], +m[2] - 1, +m[3]).getTime();
		if (Number.isFinite(t)) return t;
	}
	return null;
}

/**
 * 本插件生成的备份名：`<原名>-<时间戳>.md`（ISO 变体或 YYYYMMDD-HHmm[ss]）。
 * 不匹配的条目（用户自己放进目录的文件）一律不清理、不计入可清理数量（01-11）。
 */
export function isOursBackupName(name: string): boolean {
	// 目录形态（部分历史备份按「日期-时间」建目录）：YYYY-MM-DD-HHmmss
	if (/^\d{4}-\d{2}-\d{2}-\d{6}$/.test(name)) return true;
	if (!/\.md$/i.test(name)) return false;
	return (
		/-(?:\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3}Z)?)\.md$/i.test(name) ||
		/-\d{8}-\d{4,6}\.md$/i.test(name)
	);
}

/**
 * 清理超额备份。返回被删条目数。
 * 安全：仅删除 backup 前缀条目；每个目录至少保留 keepLatestPerDir 份最新；超龄（maxAgeDays）才删。
 */
export async function cleanBackups(
	adapter: any,
	storageDir: string,
	opts: CleanOptions = {},
): Promise<number> {
	const maxAgeDays = opts.maxAgeDays ?? 30;
	const keep = opts.keepLatestPerDir ?? 3;
	const cutoff = Date.now() - maxAgeDays * 86400000;
	let removed = 0;
	const dirs = [
		normalizePath(REORG_DIR),
		normalizePath(RECOVER_DIR),
		normalizePath(`${storageDir}/time-travel`),
	];
	for (const dir of dirs) {
		let backups: { name: string; ts: number }[];
		try {
			// 与统计侧一致：list() 返回 {files},元素为完整路径 → 统一取短名
			const names = listNames(await adapter.list(dir));
			const isTT = dir.endsWith("time-travel");
			// 只认插件生成形态：time-travel 用 backup- 前缀，另两个目录用命名形态判定（01-11）
			const picked = names.filter((n) => (isTT ? n.startsWith("backup-") : isOursBackupName(n)));
			const entries = await Promise.all(
				picked.map(async (name) => {
					const parsed = parseTsFromName(name);
					if (parsed !== null) return { name, ts: parsed as number };
					// 名字里没有可识别时间 → 用文件/目录自身 mtime，绝不视为"最旧"
					try {
						const st = await adapter.stat(normalizePath(`${dir}/${name}`));
						if (st && typeof st.mtime === "number" && st.mtime > 0) {
							return { name, ts: st.mtime as number };
						}
					} catch (e) {
					  /* 单个 stat 失败按未识别处理 */
					  swallow('core/backup-cleaner:silent', e)
					}
					return { name, ts: null as number | null };
				}),
			);
			for (const e of entries) {
				if (e.ts === null) {
					// 认不出时间的一律不动，只留一条记录方便事后排查
					console.warn("[backup-cleaner] 跳过无法识别时间的备份", dir, e.name);
				}
			}
			backups = entries.filter((e): e is { name: string; ts: number } => e.ts !== null);
		} catch {
			continue;
		}
		// 按「批次」保留：同一分钟内写出的多份视为同一次操作（一次重组每个文件各一份），
		// 之前按条目数切片会把同批次的备份拆开删（01-11）。
		const BATCH_MS = 60_000;
		const batches = new Map<number, { name: string; ts: number }[]>();
		for (const e of backups) {
			const key = Math.floor(e.ts / BATCH_MS);
			const arr = batches.get(key) ?? [];
			arr.push(e);
			batches.set(key, arr);
		}
		const batchKeys = [...batches.keys()].sort((a, b) => b - a); // 新 → 旧
		// 最近 keep 个批次整体保留，其余按「批次内最早一条是否超龄」判定
		for (const key of batchKeys.slice(keep)) {
			const group = batches.get(key) ?? [];
			const earliest = Math.min(...group.map((g) => g.ts));
			if (earliest >= cutoff) continue; // 批次内仍有未超龄的，整批不删
			for (const c of group) {
				const p = normalizePath(`${dir}/${c.name}`);
				try {
					const stat = await adapter.stat(p);
					if (stat && stat.type === "folder") {
						await removeFolderRecursive(adapter, p);
					} else if (stat && stat.type === "file") {
						await adapter.remove(p);
					}
					removed++;
					console.warn("[backup-cleaner] 清理备份", { dir, name: c.name, ts: c.ts });
				} catch (e) {
				  /* 忽略单个删除失败 */
				  swallow('core/backup-cleaner:silent', e)
				}
			}
		}
	}
	return removed;
}

async function removeFolderRecursive(adapter: any, dir: string): Promise<void> {
	const names = listNames(await adapter.list(dir));
	for (const n of names) {
		const p = normalizePath(`${dir}/${n}`);
		const stat = await adapter.stat(p);
		if (stat && stat.type === "folder") await removeFolderRecursive(adapter, p);
		else if (stat && stat.type === "file") await adapter.remove(p);
	}
	await adapter.remove(dir).catch(() => {});
}
