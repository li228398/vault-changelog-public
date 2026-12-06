/**
 * #8 重组闭环（保守版执行器）。
 *
 * 设计（见 文档储存/重组闭环方案.md）：
 * - 确认重组后，仅做「备份 + 插 wikilink」两件事，**绝不删/截/移动源文件内容**。
 * - 不依赖 SnapshotStore / 事件存储，仅读写 vault 文件，可独立测试。
 * - 幂等：重复执行不会重复追加同一链接；出错不落标记（由调用方保证）。
 */

import { App, normalizePath, Notice } from "obsidian";
import type { ChangelogEvent } from "./events";
import { logError, logWarn } from "./core/log";
import { auditLog } from "./core/audit-log";
import { chronicle } from "./core/chronicle";

/** 重组备份目录（与 _恢复备份 并列，便于用户识别）。 */
export const REORG_BACKUP_DIR = "_重组备份";

/** 按事件类型取「中心文件」路径（与 suspect.ts 簇判定一致）。 */
export function pickCenter(ev: ChangelogEvent): string {
	const paths = ev.paths.filter(Boolean);
	if (paths.length === 0) return "";
	if (paths.length === 1) return paths[0];
	switch (ev.type) {
		case "merge":
			return paths[0]; // 簇内最老
		case "split":
			return paths[paths.length - 1]; // 簇内最新
		case "reorg":
		default:
			return paths[Math.floor(paths.length / 2)]; // 居中
	}
}

export interface ReorgAppend {
	/** 要被追加链接的非中心文件路径 */
	path: string;
	/** 将追加到该文件末尾的链接行 */
	link: string;
}

export interface ReorgPlan {
	center: string;
	appends: ReorgAppend[];
}

/** 生成执行预览计划（纯函数，便于测试与 UI 展示）。 */
export function buildReorgPlan(ev: ChangelogEvent): ReorgPlan {
	const center = pickCenter(ev);
	const centerName = center.replace(/\.md$/i, "");
	const appends: ReorgAppend[] = ev.paths
		.filter((p) => p && p !== center)
		.map((p) => ({ path: p, link: `> 相关：[[${centerName}]]` }));
	return { center, appends };
}

/** 备份单个文件到 _重组备份/（带时间戳），返回备份路径；文件不存在则跳过。 */
async function backupFile(app: App, path: string): Promise<string | null> {
	const adapter = app.vault.adapter;
	if (!(await adapter.exists(path))) return null;
	let content = "";
	try {
		content = await app.vault.adapter.read(path);
	} catch {
		return null;
	}
	const safeName = path.replace(/[\\/]/g, "_");
	const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	const backupPath = normalizePath(`${REORG_BACKUP_DIR}/${safeName}-${ts}.md`);
	try {
		if (!(await adapter.exists(REORG_BACKUP_DIR))) {
			await adapter.mkdir(normalizePath(REORG_BACKUP_DIR));
		}
		await adapter.write(backupPath, content);
		return backupPath;
	} catch (e) {
		logWarn("[reorg] 备份失败 " + path, e instanceof Error ? e.message : String(e));
		return null;
	}
}

/**
 * 执行重组（保守版）：备份全部涉及文件 + 对非中心文件幂等追加 wikilink。
 * 任一写入失败会抛出，由调用方决定不落标记。
 */
export async function executeReorg(
	ev: ChangelogEvent,
	app: App,
): Promise<{ backedUp: string[]; appended: string[] }> {
	const plan = buildReorgPlan(ev);
	if (!plan.center) {
		throw new Error("无法确定中心文件，重组中止");
	}

	// 1) 备份所有涉及文件
	const backedUp: string[] = [];
	for (const p of ev.paths) {
		const bp = await backupFile(app, p);
		if (bp) backedUp.push(bp);
	}

	// 2) 幂等追加链接
	//    2026-12-06（B-3）：原来任一处写入失败就直接 throw，但**前面已经写进去的几个文件不会退回来**，
	//    而 UI 层还提示「未改动文件」——用户以为一切照旧，实际半个簇已经被追加了链接。
	//    这里加事务式回滚：记住每个被改文件的原文，失败时倒序写回；回滚也失败的单个文件
	//    点名记日志（_重组备份/ 里还有原件）。不引入 journal 文件，因此不需要额外磁盘。
	const appended: string[] = [];
	const written: Array<{ path: string; original: string }> = [];
	const adapter = app.vault.adapter;
	const rollback = async (): Promise<number> => {
		let restored = 0;
		for (let i = written.length - 1; i >= 0; i--) {
			const w = written[i];
			try {
				await adapter.write(w.path, w.original);
				restored++;
			} catch (e) {
				logError(
					"[reorg] 回滚失败，请从 _重组备份/ 恢复",
					`${w.path}：${e instanceof Error ? e.message : String(e)}`,
				);
			}
		}
		return restored;
	};

	for (const a of plan.appends) {
		if (!(await adapter.exists(a.path))) continue;
		let content = "";
		try {
			content = await adapter.read(a.path);
		} catch {
			continue;
		}
		// 已含该中心链接则跳过（幂等）
		if (content.includes(a.link)) {
			appended.push(a.path);
			continue;
		}
		const sep = content.length && !content.endsWith("\n") ? "\n" : "";
		const newContent = `${content}${sep}${a.link}\n`;
		try {
			await adapter.write(a.path, newContent);
			written.push({ path: a.path, original: content });
			appended.push(a.path);
		} catch (e) {
			const restored = await rollback();
			throw new Error(
				`写入 ${a.path} 失败：${(e as Error).message ?? e}；已回滚 ${restored}/${written.length} 个已改文件`,
			);
		}
	}

	return { backedUp, appended };
}

/** 在 UI 层调用：执行并反馈，不在此抛未捕获异常。 */
export async function runReorgWithNotice(
	ev: ChangelogEvent,
	app: App,
): Promise<boolean> {
	try {
		const r = await executeReorg(ev, app);
		new Notice(
			`已重组：${r.appended.length} 个文件已连到 [[${pickCenter(ev).replace(/\.md$/i, "")}]]，备份 ${r.backedUp.length} 份到 ${REORG_BACKUP_DIR}/`,
		);
		auditLog.record({
			op: "reorg",
			files: [...r.appended, ...r.backedUp],
			ok: true,
			backupDir: REORG_BACKUP_DIR,
		});
		// 只记成功：失败的操作没有真实改变仓库，编年史不收录
		chronicle.opReorg(r.appended.length);
		return true;
	} catch (e) {
		new Notice(`重组失败，已回滚本次改动：${(e as Error).message ?? e}`);
		logError("[reorg] 执行失败", e instanceof Error ? e.message : String(e));
		auditLog.record({
			op: "reorg",
			files: [pickCenter(ev)].filter(Boolean),
			ok: false,
			detail: e instanceof Error ? e.message : String(e),
		});
		return false;
	}
}
