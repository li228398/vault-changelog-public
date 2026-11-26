// 导出中心（六·三 / 六·一模块⑥）：将某月变动导出为 Markdown 文档并下载。
// 支持按日期范围 / 状态筛选（此处用中央 state 的 dayFilter / statusFilter）。

import type { DayEntry, FileChange } from "../models";
import type { ChangeSource } from "../models";
import type { ChangelogState } from "../store";
import type { ExportRecord } from "./export-zip";
import { statusLabel } from "./loader";
import { appendExportLog } from "./export-zip";
import { App, Notice, normalizePath, FileSystemAdapter } from "obsidian";
import { swallow } from '../core/swallow'
export type { ExportRecord } from "./export-zip";

/** 默认导出目录（vault 内、非隐藏、文件管理器可直接看到） */
export const DEFAULT_EXPORT_DIR = "仓库变动导出";

/** 默认导出日志文件名（放在 exportDir 内，便于和导出文件一起找到） */
export const EXPORT_LOG_NAME = "_导出日志.md";

/** 取导出日志路径：跟随 exportDir，避免散落在隐藏文件夹 */
export function resolveExportLogPath(exportDir?: string): string {
	const dir = exportDir && exportDir.trim() ? exportDir.trim() : DEFAULT_EXPORT_DIR;
	return normalizePath(dir + "/" + EXPORT_LOG_NAME);
}

/**
 * 导出落盘结果。
 * - external=true：文件写在 vault 外部（绝对路径），不污染仓库，看板需走系统文件管理器打开
 * - archivePath：绝对路径(vault 外)或 vault 内相对路径
 */
export interface ExportWriteResult {
	archivePath: string;
	external: boolean;
}

/**
 * 通用导出落盘：
 * - exportDir 为绝对路径（如 C:\Users\x\Downloads\导出）→ 桌面端用 Node fs 直接写 vault 外部，彻底不污染仓库
 * - 否则（相对路径 / 移动端）→ 写 vault 内（normalizePath(exportDir)）
 * 返回结果供看板定位与打开。
 */
export function resolveExportDir(app: App, exportDir?: string): string {
	const rel = exportDir && exportDir.trim() ? exportDir.trim() : DEFAULT_EXPORT_DIR;
	// 桌面端且有 Node path：用 isAbsolute 精确判断；否则粗略判断（含盘符冒号或 / 开头）
	if (app.vault.adapter instanceof FileSystemAdapter) {
		try {
			// eslint-disable-next-line @typescript-eslint/no-var-requires
			const nodePath = require("path");
			if (nodePath.isAbsolute(rel)) return rel;
		} catch {
			if (/^[a-zA-Z]:[\\/]/.test(rel) || rel.startsWith("/")) return rel;
		}
	} else {
		// 移动端无文件系统权限，绝对路径不可用，回退默认 vault 内目录
		if (/^[a-zA-Z]:[\\/]/.test(rel) || rel.startsWith("/")) {
			return DEFAULT_EXPORT_DIR;
		}
	}
	return normalizePath(rel);
}

export async function writeExport(
	app: App,
	exportDir: string,
	fileName: string,
	content: string,
): Promise<ExportWriteResult> {
	const adapter = app.vault.adapter;
	let isExternal = false;
	let baseDir = exportDir;
	if (app.vault.adapter instanceof FileSystemAdapter) {
		try {
			// eslint-disable-next-line @typescript-eslint/no-var-requires
			const nodePath = require("path");
			if (nodePath.isAbsolute(exportDir)) {
				isExternal = true;
				baseDir = exportDir;
			}
		} catch {
			if (/^[a-zA-Z]:[\\/]/.test(exportDir) || exportDir.startsWith("/")) {
				isExternal = true;
			}
		}
	}
	if (isExternal) {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const fs = require("fs");
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const nodePath = require("path");
		fs.mkdirSync(baseDir, { recursive: true });
		const full = nodePath.join(baseDir, fileName);
		fs.writeFileSync(full, content, "utf8");
		return { archivePath: full, external: true };
	}
	// vault 内路径
	const dir = normalizePath(baseDir);
	await adapter.mkdir(dir).catch(() => {});
	const full = `${dir}/${fileName}`;
	await adapter.write(normalizePath(full), content);
	return { archivePath: full, external: false };
}

/** 二进制版本（ZIP 用）：外部绝对路径用 fs 写，vault 内走 adapter.writeBinary。 */
export async function writeExportBinary(
	app: App,
	exportDir: string,
	fileName: string,
	data: ArrayBuffer,
): Promise<ExportWriteResult> {
	let isExternal = false;
	const baseDir = exportDir;
	if (app.vault.adapter instanceof FileSystemAdapter) {
		try {
			// eslint-disable-next-line @typescript-eslint/no-var-requires
			const nodePath = require("path");
			if (nodePath.isAbsolute(exportDir)) isExternal = true;
		} catch {
			if (/^[a-zA-Z]:[\\/]/.test(exportDir) || exportDir.startsWith("/")) isExternal = true;
		}
	}
	if (isExternal) {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const fs = require("fs");
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const nodePath = require("path");
		fs.mkdirSync(baseDir, { recursive: true });
		const full = nodePath.join(baseDir, fileName);
		fs.writeFileSync(full, Buffer.from(data));
		return { archivePath: full, external: true };
	}
	const dir = normalizePath(baseDir);
	await app.vault.adapter.mkdir(dir).catch(() => {});
	const full = `${dir}/${fileName}`;
	await app.vault.adapter.writeBinary(normalizePath(full), data);
	return { archivePath: full, external: false };
}

export async function exportMonthMarkdown(
	src: ChangeSource,
	state: ChangelogState,
	app?: App,
	exportDir?: string,
	onExported?: (rec: ExportRecord) => void,
): Promise<void> {
	const entries: DayEntry[] = await src.getMonthEntries(state.selectedMonth);
	const changes: FileChange[] = await src.getFileChanges({
		month: state.selectedMonth,
		day: state.dayFilter,
		statuses: state.statusFilter,
	});

	let md = `# Vault Changelog · ${state.selectedMonth}\n\n`;
	let added = 0;
	let modified = 0;
	let deleted = 0;
	for (const e of entries) {
		added += e.added;
		modified += e.modified;
		deleted += e.deleted;
	}
	md += `## 概览\n\n- 新增：${added}\n- 修改：${modified}\n- 删除：${deleted}\n\n`;

	// 按日分组
	const byDay = new Map<string, FileChange[]>();
	for (const c of changes) {
		const day = c.timestamp.slice(0, 10);
		if (!byDay.has(day)) byDay.set(day, []);
		byDay.get(day)!.push(c);
	}
	const days = Array.from(byDay.keys()).sort((a, b) => b.localeCompare(a));
	md += `## 变更明细\n\n`;
	for (const day of days) {
		const list = byDay.get(day)!;
		md += `### ${day}（共 ${list.length}）\n\n`;
		for (const c of list) {
			const lines =
				c.status === "deleted"
					? "已删除"
					: `+${c.addedLines} -${c.removedLines}`;
			md += `- [${statusLabel(c.status)}] \`${c.path}\` ${lines}`;
			if (c.author) md += ` · ${c.author}`;
			md += `\n`;
		}
		md += `\n`;
	}

	const fileName = `vault-changelog-${state.selectedMonth}.md`;
	const firstDay = state.selectedMonth + "-01";
	const lastDay = days.length ? days[0] : firstDay;
	// 统一写入 vault 内导出目录（桌面/移动端一致）：
	// - 按月份命名，重复导出同一月份会覆盖同名文件，不会膨胀缓存
	// - 看板「最近导出记录」可直接打开该文件并列出实际变更文件
	if (!app) {
		new Notice("Vault Changelog：导出需要 vault 上下文");
		return;
	}
	try {
		// exportDir 支持绝对路径（写 vault 外部，不污染仓库）或 vault 内相对路径
		const outDir = resolveExportDir(app, exportDir);
		const res = await writeExport(app, outDir, fileName, md);
		new Notice(
			res.external
				? `Vault Changelog：已导出到仓库外部 ${res.archivePath}`
				: `Vault Changelog：已导出到 ${res.archivePath}`,
		);
		onExported?.({
			from: firstDay,
			to: lastDay,
			at: new Date().toISOString(),
			count: changes.length,
			archivePath: res.archivePath,
			format: "markdown",
		});
		// 同步写入磁盘「导出日志」（此前 Markdown 月报只更新内存记录、漏写日志文件）
		try {
			await appendExportLog(app, {
				from: firstDay,
				to: lastDay,
				at: new Date().toISOString(),
				count: changes.length,
				added,
				modified,
				deleted,
				archivePath: res.archivePath,
				logDeleted: false,
				exportDir,
				operationType: "手动导出",
				format: "markdown",
			});
		} catch (e) {
		  // 日志写入失败不阻断导出结果
		  swallow('ui/export:silent', e)
		}
	} catch (e) {
		new Notice("Vault Changelog：导出失败 - " + (e instanceof Error ? e.message : String(e)));
	}
}
