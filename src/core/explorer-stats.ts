import { type App, TFile, TFolder } from "obsidian";
import { countWords } from "../backends/diff";
import { getReadingStatus } from "../reading-status";

/**
 * 原生文件浏览器增强：把「每文件字数 / 链接数 / 已读」聚合成
 * 「每文件夹统计 + 已读进度 x/y」，供装饰层直接查表。
 *
 * 数据来源（全部只读、零侵入）：
 * - 字数：来自 `core/explorer-wordcount.ts` 的后台扫描缓存（真字数，非估算）
 * - 链接数：metadataCache 的 `links` 索引（出链总数，含重复）
 * - 已读：`reading-status.ts` 的 `阅读状态` frontmatter 三态（只认「已读」）
 *
 * 聚合是纯函数，便于单测；从 app 取数的步骤单列在 `build*`，装饰层只在事件后重算。
 */

export interface FileRecord {
	path: string;
	/** 父文件夹路径，库根为 "" */
	parent: string;
	words: number;
	links: number;
	read: boolean;
	/** 创建时间（毫秒时间戳，源自 TFile.stat.ctime） */
	created: number;
	/** 修改时间（毫秒时间戳，源自 TFile.stat.mtime） */
	mtime: number;
}

export interface FolderStat {
	path: string;
	/** 直接子文件夹数 */
	subfolders: number;
	/** 递归 md 文件数（= 已读进度的分母 y） */
	files: number;
	/** 递归字数合计 */
	words: number;
	/** 递归出链总数 */
	links: number;
	/** 递归已读文件数（= 已读进度的分子 x） */
	read: number;
	/** 递归内文件的最新修改时间（毫秒，无文件为 0） */
	latest: number;
}

export function parentOf(path: string): string {
	const i = path.lastIndexOf("/");
	return i < 0 ? "" : path.slice(0, i);
}

/** 文件夹是否「全部已读」：有文件且已读数=文件数（空文件夹不算，避免根目录/空目录误亮）。 */
export function isFolderAllRead(st: Pick<FolderStat, "files" | "read">): boolean {
	return st.files > 0 && st.read === st.files;
}

/** 字数显示：full=1,239,478；short=1023.95w（万，小数点后两位），不足一万显示原值。 */
export function formatWords(n: number, mode: "full" | "short"): string {
	if (mode === "full") return n.toLocaleString("en-US");
	if (n >= 10000) return (n / 10000).toFixed(2) + "w";
	return String(n);
}

/** 创建时间显示：2026年10月2日（不补零，贴合中文阅读习惯）。 */
export function formatDate(ts: number): string {
	const d = new Date(ts);
	return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 文件夹「更新于」显示：当年省年份（10月8日），跨年带全（2025年12月3日）。 */
export function formatDay(ts: number): string {
	const d = new Date(ts);
	const now = new Date();
	const full = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
	return d.getFullYear() === now.getFullYear() ? full.replace(/^\d+年/, "") : full;
}

/**
 * 已读进度五档（0–5）：0=无文件或 0%（保持默认灰），
 * 1–4 按占比递进着色，5=全部已读（走 read-done 高亮，不再叠加档色）。
 */
export function readTier(read: number, files: number): number {
	if (files <= 0 || read <= 0) return 0;
	return Math.min(5, Math.ceil((read / files) * 5));
}

/**
 * 由每文件记录 + 文件夹路径集合，聚合出每个文件夹的统计。
 * 文件夹集合自动补全为「所有出现过的父路径」（含空文件夹）。
 */
export function aggregateFolders(
	files: FileRecord[],
	folders: string[],
): Map<string, FolderStat> {
	const folderSet = new Set(folders);
	for (const f of files) {
		let p = f.parent;
		while (p && !folderSet.has(p)) {
			folderSet.add(p);
			p = parentOf(p);
		}
	}
	const result = new Map<string, FolderStat>();
	for (const folder of folderSet) {
		const prefix = folder === "" ? "" : folder + "/";
		let words = 0;
		let links = 0;
		let read = 0;
		let filesCount = 0;
		let latest = 0;
		for (const f of files) {
			if (!f.path.startsWith(prefix)) continue;
			filesCount++;
			words += f.words;
			links += f.links;
			if (f.read) read++;
			if (f.mtime > latest) latest = f.mtime;
		}
		let subfolders = 0;
		for (const f of folderSet) if (f !== folder && parentOf(f) === folder) subfolders++;
		result.set(folder, { path: folder, subfolders, files: filesCount, words, links, read, latest });
	}
	return result;
}

/** 从 app 构建每文件记录（字数来自 wordMap，链接/已读来自 metadataCache）。 */
export function buildFileRecords(app: App, wordMap: Map<string, number>): FileRecord[] {
	return app.vault
		.getFiles()
		.filter((f): f is TFile => f.extension === "md")
		.map((f) => ({
			path: f.path,
			parent: f.parent ? f.parent.path : "",
			words: wordMap.get(f.path) ?? 0,
			links: app.metadataCache.getFileCache(f)?.links?.length ?? 0,
			read: getReadingStatus(app, f) === "已读",
			created: f.stat?.ctime ?? 0,
			mtime: f.stat?.mtime ?? 0,
		}));
}

/** 从 app 收集全部文件夹路径（含库根 "" 与空文件夹）。 */
export function buildFolderPaths(app: App): string[] {
	// ⚠️ 必须 new Set([""])：`new Set("")` 是**空集**（遍历空字符串不产生任何元素），
	// 于是库根键 "" 从未被种进来 → statsMap.get("") 取不到全库合计。
	// 2026-10-12 血案：文件树顶部统计栏因此恒显示「总字数 0 · 文件 0」。
	const set = new Set<string>([""]);
	for (const f of app.vault.getFiles()) {
		let p = f.parent ? f.parent.path : "";
		while (p && !set.has(p)) {
			set.add(p);
			p = parentOf(p);
		}
	}
	for (const node of app.vault.getAllLoadedFiles()) {
		if (node instanceof TFolder) set.add(node.path);
	}
	return [...set];
}
