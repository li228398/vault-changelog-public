/**
 * 捕获箱 · 全局默认落箱（P3）。
 *
 * 目标：让**任何**新建笔记最终都落进捕获箱而不必先选位置。
 * 这是本功能唯一有侵入性的部分，故采用「窄触发 + 总开关」策略：
 *   - 只拦「库根目录」下的 Markdown（外加用户显式配置的 `captureSources`）；
 *   - 已在箱内的不动（防止自搬自的死循环）；
 *   - 排除 ignoreFolders / 插件私有目录；
 *   - 排除疑似日记名，避免截胡 Daily Notes；
 *   - 总开关 `settings.capture.routeNewFiles`，出问题一键关掉即回到原生行为。
 *
 * 命名策略：Obsidian 新建时给的占位名（Untitled / 无标题 / 未命名）会被替换为日期名
 * （`260926.md`）；用户已经起好名字的文件则**保留原名**，只搬位置。
 * 搬运走 `fileManager.renameFile`（自动更新反向链接），而非底层 rename。
 */

import { TFile, normalizePath } from "obsidian";
import type VaultChangelog from "./main";
import {
	captureNameStem,
	captureYearFolder,
	ensureCaptureSettings,
	isUnderCaptureRoot,
	normCaptureRoot,
	pickCaptureName,
	sanitizeSuffix,
	type CaptureDateStyle,
	type CaptureSameDayPolicy,
} from "./capture-inbox";
import { isIgnored } from "./commands/auto-organize";
import { logWarn } from "./core/log";
import { isAutoBackupFile } from "./core/auto-backup";

export type RouteSkipReason =
	| "disabled"
	| "not-markdown"
	| "auto-backup"
	| "already-in-box"
	| "ignored-folder"
	| "not-source"
	| "daily-note";

export interface RouteInput {
	path: string;
	extension: string;
	root: string;
	routeNewFiles: boolean;
	captureSources: string[];
	ignoreFolders: string[];
	/** 是否为「超级大纲」收藏备份快照（由调用方读 frontmatter 标记后传入，保持本函数纯净）。 */
	isAutoBackup?: boolean;
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

/** 路径的父目录（相对 vault 根，库根返回空串）。 */
export function dirnameOfPath(p: string): string {
	const s = normalizePath(p).replace(/^\/+/, "");
	const i = s.lastIndexOf("/");
	return i > 0 ? s.slice(0, i) : "";
}

/** 文件名主干（去扩展名）。 */
function stemOf(p: string): string {
	const base = normalizePath(p).split("/").pop() ?? "";
	const i = base.lastIndexOf(".");
	return i <= 0 ? base : base.slice(0, i);
}

/**
 * 是否为占位名 —— Obsidian 新建时给的默认名。
 * 占位名会被换成日期名；用户真正起的名字则保留。
 */
export function isPlaceholderName(stem: string): boolean {
	const s = (stem ?? "").trim().toLowerCase();
	return s === "" || /^(untitled|无标题|新建笔记|未命名)(\s*\d+)?$/.test(s);
}

/** 疑似日记（`2026-09-26` 开头）—— 不劫持 Daily Notes / Periodic Notes 的产物。 */
export function looksLikeDailyNote(stem: string): boolean {
	return /^\d{4}-\d{1,2}-\d{1,2}([^\d].*)?$/.test((stem ?? "").trim());
}

/**
 * 判断一个新建文件是否应该被搬进捕获箱（纯函数，便于单测）。
 * 返回 null = 允许搬运，否则返回跳过原因。
 */
export function decideRoute(input: RouteInput): RouteSkipReason | null {
	if (!input.routeNewFiles) return "disabled";
	if ((input.extension ?? "").toLowerCase() !== "md") return "not-markdown";
	// 跨插件护栏：超级大纲的收藏备份快照绝不搬进捕获箱——它写在库根、每次收藏变化都被重写，
	// 搬走会诱发"重建→再搬→-N 副本"死循环（2026-10-15 实测生成数百个副本后修）。
	if (input.isAutoBackup) return "auto-backup";

	const p = normalizePath(input.path);
	const root = normCaptureRoot(input.root);

	const stem = stemOf(p);
	if (looksLikeDailyNote(stem)) return "daily-note";
	if (isUnderCaptureRoot(p, root)) return "already-in-box";
	if (isIgnored(p, input.ignoreFolders)) return "ignored-folder";

	const parent = dirnameOfPath(p);
	const sources = input.captureSources ?? [];
	const inSources = sources.some((raw) => {
		const s = normalizePath(raw).replace(/^\/+|\/+$/g, "");
		return s !== "" && (parent === s || parent.startsWith(s + "/"));
	});
	// 窄触发：仅「库根目录」或用户显式配置的采集源
	if (!(parent === "" || inSources)) return "not-source";

	return null;
}

/** 算出目标文件名：占位名 → 日期名；已有名字 → 保留（仍旧参与「绝不覆盖」枚举）。 */
export function computeTargetName(args: {
	stem: string;
	now: Date;
	dateStyle: CaptureDateStyle;
	sameDayPolicy: CaptureSameDayPolicy;
	existing: Set<string>;
}): string {
	const dateStem = captureNameStem(args.now, args.dateStyle);
	const hhmm = `${pad2(args.now.getHours())}${pad2(args.now.getMinutes())}`;
	const keep = isPlaceholderName(args.stem) ? "" : sanitizeSuffix(args.stem);
	const stem = keep || dateStem;
	return pickCaptureName({
		stem,
		policy: args.sameDayPolicy,
		hhmm,
		existing: args.existing,
	});
}

/** 注册 vault 新建拦截。由 main.ts 的 registerVaultEvents 调用。 */
export function registerCaptureRouting(plugin: VaultChangelog): void {
	plugin.registerEvent(
		plugin.app.vault.on("create", (file) => {
			void routeNewFile(plugin, file);
		}),
	);
}

async function routeNewFile(plugin: VaultChangelog, file: unknown): Promise<void> {
	if (!(file instanceof TFile)) return;
	const cfg = ensureCaptureSettings(plugin.settings);
	const path = normalizePath(file.path);

	const skip = decideRoute({
		path,
		extension: file.extension,
		root: cfg.root,
		routeNewFiles: cfg.routeNewFiles,
		captureSources: cfg.captureSources,
		ignoreFolders: plugin.settings.ignoreFolders ?? [],
		isAutoBackup: await isAutoBackupFile(plugin.app, file),
	});
	if (skip) return;

	const now = new Date();
	const root = normCaptureRoot(cfg.root);
	const folder = captureYearFolder(root, now);

	// 年份目录按需创建（同样遵循「不复活被删目录」的铁律）
	for (const dir of [root, folder]) {
		const d = normalizePath(dir);
		if (await plugin.app.vault.adapter.exists(d)) continue;
		try {
			await plugin.app.vault.createFolder(d);
		} catch (e) {
			logWarn("[capture] 捕获箱目录创建失败，放弃本次搬箱", String(e));
			return;
		}
	}

	const existing = new Set(
		plugin.app.vault
			.getFiles()
			.filter((f) => normalizePath(f.parent?.path ?? "/") === folder)
			.map((f) => f.name),
	);
	const name = computeTargetName({
		stem: stemOf(path),
		now,
		dateStyle: cfg.dateStyle,
		sameDayPolicy: cfg.sameDayPolicy,
		existing,
	});
	const to = `${folder}/${name}`;
	if (to === path) return;

	try {
		// 走 fileManager 而非底层 rename：自动更新反向链接。
		// 新文件刚诞生、尚无任何引用，此步实际零副作用。
		await plugin.app.fileManager.renameFile(file, to);
	} catch (e) {
		logWarn("[capture] 搬进捕获箱失败，文件留在原地", `${path} → ${to}：${String(e)}`);
	}
}
