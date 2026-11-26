import { App, Notice } from "obsidian";
import type { ChangeSource, ChangeStatus } from "../models";
import { resolveExportDir, writeExport } from "./export";
import {
	appendExportLog,
	exportChangelogZip,
	resolveContent,
	type ExportRecord,
} from "./export-zip";
import type { StagedItem } from "./export-staging";
import { swallow } from '../core/swallow'

/**
 * 增量导出（与暂存区配合）。
 *
 * 两种产物：
 *  - ZIP 增量：复用现有 `exportChangelogZip`（含 manifest / 导出日志 / 记录 / 自动清理），
 *    仅通过 `paths` 把范围收缩到暂存区勾选的文件 —— 不复制一遍打包逻辑，零回归。
 *  - Markdown 增量：**单文件合并版**（标题 + 元信息头 + 各文件正文），
 *    面向「一次性导入 ima」的场景，只需导入一个 .md。
 */

export interface IncrementalExportOptions {
	/** 自定义导出目录（相对 vault 根）；留空回退默认 */
	exportDir?: string;
	/** ZIP 自动清理保留数（0=不限制） */
	maxExportZips?: number;
	/** 是否写入导出日志 */
	logExportToLog?: boolean;
	/** 日志是否包含删除文件 */
	logDeletedFiles?: boolean;
	/** ZIP 内是否平铺（仅文件名） */
	flatten?: boolean;
	/** 导出成功回调（用于写入「最近导出记录」） */
	onExported?: (rec: ExportRecord) => void;
}

function dateOf(iso: string): string {
	return iso.slice(0, 10);
}

function stampOf(iso: string): string {
	return iso.slice(0, 16).replace("T", " ");
}

/** 暂存项覆盖的日期区间（供记录与文件名使用）。 */
function rangeOf(items: StagedItem[]): { from: string; to: string } {
	let min = "9999-12-31";
	let max = "0000-01-01";
	for (const it of items) {
		const d = dateOf(it.timestamp);
		if (d < min) min = d;
		if (d > max) max = d;
	}
	if (min > max) {
		const t = dateOf(new Date().toISOString());
		return { from: t, to: t };
	}
	return { from: min, to: max };
}

export function statusLabel(s: ChangeStatus): string {
	if (s === "added") return "新增";
	if (s === "modified") return "修改";
	if (s === "renamed") return "改名";
	return "已删除";
}

/** 暂存区中真正可导出的（删除文件无本体，仅作提示）。 */
function exportable(items: StagedItem[]): StagedItem[] {
	return items.filter((i) => i.status !== "deleted");
}

/** 导出 ZIP 增量（复用现有 ZIP 管线，范围 = 暂存区勾选）。 */
export async function exportStagedZip(
	app: App,
	src: ChangeSource,
	items: StagedItem[],
	opts: IncrementalExportOptions = {},
): Promise<{ count: number; files: { path: string; zipPath: string; words: number }[] }> {
	const list = exportable(items);
	if (!list.length) {
		new Notice("更好的仓库：暂存区没有可导出的文件");
		return { count: 0, files: [] };
	}
	const { from, to } = rangeOf(list);
	return exportChangelogZip(app, src, {
		from,
		to,
		statuses: ["added", "modified", "renamed"],
		flatten: !!opts.flatten,
		paths: list.map((i) => i.path),
		logExportToLog: opts.logExportToLog,
		logDeletedFiles: opts.logDeletedFiles,
		maxExportZips: opts.maxExportZips,
		exportDir: opts.exportDir,
		operationType: "增量导出",
		onExported: opts.onExported,
	});
}

/**
 * 导出 Markdown 增量：单文件合并版。
 * 结构 = 头部统计 + 每个文件一节（元信息头 + 正文），便于一次性导入 ima。
 */
export async function exportStagedMarkdown(
	app: App,
	src: ChangeSource,
	items: StagedItem[],
	opts: IncrementalExportOptions & { baselineAt?: string } = {},
): Promise<{ path: string; count: number; files: string[] }> {
	const list = exportable(items);
	if (!list.length) {
		new Notice("更好的仓库：暂存区没有可导出的文件");
		return { path: "", count: 0, files: [] };
	}

	const stats = { added: 0, modified: 0, renamed: 0, deleted: 0 };
	for (const it of items) {
		if (it.status === "deleted") stats.deleted++;
		else if (it.status === "added") stats.added++;
		else if (it.status === "modified") stats.modified++;
		else stats.renamed++;
	}

	const notice = new Notice("更好的仓库：正在收集增量内容…", 0);
	const parts: string[] = [];
	const at = new Date().toISOString();

	parts.push(`# 增量导出（暂存区）\n`);
	parts.push(`- 导出时间：${stampOf(at)}`);
	if (opts.baselineAt) parts.push(`- 基线时间：${stampOf(opts.baselineAt)}（上次导出）`);
	parts.push(
		`- 本次导出：**${list.length} 篇**（新增 ${stats.added} · 修改 ${stats.modified} · 改名 ${stats.renamed}）`,
	);
	if (stats.deleted > 0) {
		parts.push(`- 另有 ${stats.deleted} 个已删除文件（无本体，未包含）`);
	}
	parts.push(`\n---\n`);

	let count = 0;
	let skipped = 0;
	const files: string[] = [];
	for (const it of list) {
		const resolved = await resolveContent(src, app, it.path, it);
		if (resolved === null) {
			skipped++;
			continue;
		}
		files.push(it.path);
		const net =
			it.status === "renamed"
				? "—（改名，净字数恒 0）"
				: `${it.netWords >= 0 ? "+" : ""}${it.netWords} 字`;
		parts.push(`## ${nameOf(it.path)}\n`);
		parts.push(`- 路径：\`${it.path}\``);
		parts.push(`- 状态：${statusLabel(it.status)}`);
		parts.push(`- 变动：+${it.addedLines} / -${it.removedLines} 行 · 净 ${net}`);
		parts.push(`- 版本时间：${stampOf(it.timestamp)}`);
		parts.push(`\n${resolved.content.trim()}\n`);
		parts.push(`\n---\n`);
		count++;
	}

	if (count === 0) {
		notice.hide();
		new Notice("更好的仓库：暂存区文件均无可导出内容");
		return { path: "", count: 0, files: [] };
	}

	const md = parts.join("\n");
	const outDir = resolveExportDir(app, opts.exportDir);
	const fileName = `增量导出_${stampOf(at).replace(":", "-").replace(" ", "_")}.md`;
	const res = await writeExport(app, outDir, fileName, md);
	notice.setMessage(
		`✅ 已导出 ${count} 篇增量 → ${res.archivePath}` +
			(skipped > 0 ? `（${skipped} 个已跳过）` : ""),
	);
	setTimeout(() => notice.hide(), 8000);

	const { from, to } = rangeOf(list);
	const rec: ExportRecord = {
		from,
		to,
		at,
		count,
		added: stats.added,
		modified: stats.modified + stats.renamed,
		deleted: stats.deleted,
		archivePath: res.archivePath,
		format: "markdown",
	};
	opts.onExported?.(rec);

	if (opts.logExportToLog) {
		try {
			await appendExportLog(app, {
				from,
				to,
				at,
				count,
				added: stats.added,
				modified: stats.modified + stats.renamed,
				deleted: stats.deleted,
				archivePath: res.archivePath,
				logDeleted: opts.logDeletedFiles ?? false,
				exportDir: opts.exportDir,
				operationType: "增量导出",
				format: "markdown",
			});
		} catch (e) {
		  // 日志写入失败不阻断导出结果
		  swallow('ui/export-incremental:silent', e)
		}
	}
	return { path: res.archivePath, count, files };
}

function nameOf(path: string): string {
	return path.replace(/\.md$/i, "").split("/").pop() ?? path;
}
