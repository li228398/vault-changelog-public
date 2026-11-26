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
			// 仅统计备份前缀（time-travel 目录只认 backup-，排除 <date>/ 导出胶囊）
			const isTT = dir.endsWith("time-travel");
			const backups = listNames(listed).filter((n) =>
				isTT ? n.startsWith("backup-") : true,
			);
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

function parseTsFromName(name: string): number | null {
	// 名称形如 xxx-<时间戳>.md / backup-<时间戳> / backup-<时间戳>-<file>
	const m = name.match(/(\d{13,})/);
	if (m) return Number(m[1]);
	return null;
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
			backups = names
				.filter((n) => (isTT ? n.startsWith("backup-") : true))
				.map((n) => ({ name: n, ts: parseTsFromName(n) ?? 0 }))
				.sort((a, b) => b.ts - a.ts); // 新→旧
		} catch {
			continue;
		}
		// 保留 keep 份最新，其余按「超龄」判定是否删除
		const candidates = backups.slice(keep);
		for (const c of candidates) {
			if (c.ts > 0 && c.ts >= cutoff) continue; // 未超龄不删
			const p = normalizePath(`${dir}/${c.name}`);
			try {
				const stat = await adapter.stat(p);
				if (stat && stat.type === "folder") {
					await removeFolderRecursive(adapter, p);
				} else if (stat && stat.type === "file") {
					await adapter.remove(p);
				}
				removed++;
			} catch (e) {
			  /* 忽略单个删除失败 */
			  swallow('core/backup-cleaner:silent', e)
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
