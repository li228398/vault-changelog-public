/**
 * 最近活跃文件列表
 *
 * 显示 vault 中最近修改的文件，按修改时间倒序排列。
 * 每行显示：日期、文件名（可点击打开）、距今天数 + 字数。
 */

import { TFile } from "obsidian";

export interface RecentFileEntry {
	path: string;
	name: string;
	mtime: number; // 修改时间戳 (ms)
	words: number; // 文件字数
	daysAgo: number; // 距今天数
}

/**
 * 从 TFile 列表计算最近活跃文件（取前 N 个，按 mtime 倒序）
 */
export function calcRecentFiles(
	files: TFile[],
	limit = 10,
): RecentFileEntry[] {
	const now = Date.now();
	const dayMs = 86400000;

	return files
		.map((f) => ({
			path: f.path,
			name: f.basename,
			mtime: f.stat.mtime,
			words: 0, // 字数由调用方填充
			// 钳位到 >= 0：mtime 若因时钟偏差/同步盘落在未来，会算出负数并渲染成「-5天」。
			daysAgo: Math.max(0, Math.round((now - f.stat.mtime) / dayMs)),
		}))
		.sort((a, b) => b.mtime - a.mtime)
		.slice(0, limit);
}

/**
 * 格式化字数（w/k 单位）
 */
function fmtWords(n: number): string {
	if (n >= 10000) return `${(n / 10000).toFixed(1)}w`;
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return String(n);
}

/**
 * 格式化日期为 YYYY-MM-DD
 */
function fmtDate(ts: number): string {
	const d = new Date(ts);
	const y = d.getFullYear();
	const mo = String(d.getMonth() + 1).padStart(2, "0");
	const da = String(d.getDate()).padStart(2, "0");
	return `${y}-${mo}-${da}`;
}

/**
 * 构建最近活跃文件列表 DOM
 */
export function buildRecentActiveFiles(
	files: RecentFileEntry[],
	onFileClick?: (path: string) => void,
	onFileHistory?: (path: string) => void,
): HTMLElement {
	const container = document.createElement("div");
	container.className = "vc-recent-files";

	if (files.length === 0) {
		container.createDiv({ cls: "vc-recent-empty", text: "暂无活跃文件记录" });
		return container;
	}

	const list = container.createDiv({ cls: "vc-recent-list" });

	for (const f of files) {
		const row = list.createDiv({ cls: "vc-recent-row" });

		// 左侧日期
		row.createSpan({ cls: "vc-recent-date", text: fmtDate(f.mtime) });

		// 文件名（可点击）
		const nameEl = row.createSpan({
			cls: "vc-recent-name vc-clickable",
			text: `${f.name}.md`,
		});
		if (onFileClick) {
			nameEl.addEventListener("click", () => onFileClick(f.path));
		}
		nameEl.title = f.path;

		// 右侧统计：天数 + 字数
		const stat = row.createSpan({ cls: "vc-recent-stat" });
		stat.createSpan({
			text: `${f.daysAgo}天`,
			cls: f.daysAgo <= 1 ? "vc-recent-fresh" : "",
		});
		stat.createSpan({ text: ` | ${fmtWords(f.words)}字` });
	}

	return container;
}
