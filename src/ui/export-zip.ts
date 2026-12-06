import JSZip from "jszip";
import { App, Modal, Notice, TFile, normalizePath, FileSystemAdapter } from "obsidian";
import type { ChangeSource, ChangeStatus, FileChange } from "../models";
import { countWords } from "../backends/diff";
import { resolveExportDir, writeExportBinary, resolveExportLogPath, DEFAULT_EXPORT_DIR } from "./export";
import { swallow } from '../core/swallow'
import { ModalShell } from "./modal-shell";

/** 导出记录中每个文件的末态快照（用于精确判重：内容变了就不算重复） */
export interface ExportRecordFile {
	/** 文件 vault 相对路径 */
	path: string;
	/** 该文件在导出时的末态版本时间（ISO 时间戳，即插件保留的最新版本时间） */
	versionAt: string;
	/** 该文件在导出时的末态版本号（v1/v2…，写「文件导出批次」字段用；旧数据无则为 undefined） */
	versionNo?: number;
}

/** 一次导出的记录（用于「最近导出」避免重复导出）。 */
export interface ExportRecord {
	/** 起始日期（含），YYYY-MM-DD */
	from: string;
	/** 结束日期（含），YYYY-MM-DD */
	to: string;
	/** 导出时间（ISO 时间戳） */
	at: string;
	/** 导出的文档/条目数量（新增+修改） */
	count: number;
	/** 区间内新增文件数 */
	added?: number;
	/** 区间内修改文件数 */
	modified?: number;
	/** 区间内删除文件数（不一定导出到 ZIP） */
	deleted?: number;
	/** 归档 ZIP 相对 vault 路径；对单文件类导出（HTML/CSV/JSON/ICS）为产物文件路径 */
	archivePath?: string;
	/** 归档文件已被清理（maxExportZips 删除或用户手动删）的标记；记录本身仍保留，仅用于 UI 提示 */
	archivedMissing?: boolean;
	/** 导出时各文件的末态版本指纹（path → 插件保留的最新版本时间），用于精确判重 */
	files?: ExportRecordFile[];
	/**
	 * 导出格式（让记录「有迹可循」：事后可一眼看出当时导出了什么格式，而非仅靠后缀猜测）。
	 * zip=压缩归档 / markdown=Markdown 年报 / csv=表格 / json=结构化 / ics=日历 / html-web=可发布网页。
	 */
	format?:
		| "zip"
		| "markdown"
		| "csv"
		| "json"
		| "ics"
		| "html-web";
	/**
	 * 操作员 / 触发来源：手动（看板按钮）/ 命令（命令面板）/ 发布（发布到 Git 流）。
	 * 仅用于「最近导出记录」展示，便于事后追溯某次导出是怎么来的。
	 */
	operator?: "手动" | "命令" | "发布" | "自动" | string;
}

/** ZIP 导出选项 */
export interface ExportZipOptions {
	/** 起始日期（含），YYYY-MM-DD */
	from: string;
	/** 结束日期（含），YYYY-MM-DD */
	to: string;
	/** 命中的文件状态集合（新增/修改/删除） */
	statuses: ChangeStatus[];
	/** true=平铺（仅文件名，去重加序号）；false=保留 vault 相对路径 */
	flatten: boolean;
	/** 导出成功（count>0）后回调，用于记录「最近导出」。 */
	onExported?: (rec: ExportRecord) => void;
	/**
	 * 仅导出这些 vault 相对路径（增量暂存区模式）。
	 * 留空 = 按日期区间全量（原有行为不变）。
	 */
	paths?: string[];
}

function todayISO(): string {
	const d = new Date();
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
		d.getDate(),
	).padStart(2, "0")}`;
}

/** 覆盖 from~to 所在的所有月份（YYYY-MM） */
function monthsBetween(from: string, to: string): string[] {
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
	return res;
}

/** 收集 from~to 区间内全部 FileChange（按月遍历，按日期裁剪） */
async function collectRangeChanges(
	src: ChangeSource,
	from: string,
	to: string,
): Promise<FileChange[]> {
	const out: FileChange[] = [];
	for (const month of monthsBetween(from, to)) {
		const cs = await src.getFileChanges({ month });
		for (const c of cs) {
			const day = c.timestamp.slice(0, 10);
			if (day >= from && day <= to) out.push(c);
		}
	}
	return out;
}

/**
 * 解析某文件应导出的内容。
 *
 * 语义：导出「该文件在所选区间内最后一次变动时的那一版内容」，
 * 即区间末态的**文件本体**（不是 diff，也不是全部历史版本）。
 * 若该版本 blob 已被回收（hasContent=false）则回退到工作区当前内容，
 * 仍取不到时返回 null，由调用方跳过，避免把文件导成空文件。
 */
export async function resolveContent(
	src: ChangeSource,
	app: App,
	path: string,
	endChange: FileChange,
): Promise<{ content: string; words: number } | null> {
	let content: string | null = null;
	try {
		content = await src.getFileContent(endChange.ref, path);
	} catch {
		content = null;
	}
	if (content === null || content === "") {
		// 回退：读取工作区现有文件（历史 blob 可能已被冗余基线回收）
		const af = app.vault.getAbstractFileByPath(path);
		if (af instanceof TFile) {
			try {
				content = await app.vault.read(af);
			} catch {
				content = null;
			}
		}
	}
	if (content === null) return null;
	return { content, words: countWords(content) };
}

/**
 * 收集指定日期区间内「各文件的末态版本指纹」（用于精确判重）。
 * 对同一文件多次变更只取区间末态（最新一次变动）。返回 path → versionAt(ISO)。
 */
export async function collectRangeFingerprints(
	src: ChangeSource,
	from: string,
	to: string,
	statuses: ChangeStatus[],
): Promise<Map<string, string>> {
	const changes = await collectRangeChanges(src, from, to);
	// 按文件取区间末态（去重：同一文件多次变更只导末态）
	const endState = new Map<string, FileChange>();
	for (const c of changes) {
		const prev = endState.get(c.path);
		if (!prev || c.timestamp > prev.timestamp) endState.set(c.path, c);
	}
	const fps = new Map<string, string>();
	for (const [path, ec] of endState) {
		if (ec.status === "deleted") continue;
		if (!statuses.includes(ec.status)) continue;
		fps.set(path, ec.timestamp);
	}
	return fps;
}

/** 计算 ZIP 内相对路径，平铺模式做文件名去重；导出统一为 .md 适配笔记库（如 ima）。 */
export function buildZipPath(
	path: string,
	flatten: boolean,
	used: Set<string>,
): string | null {
	// 统一以 .md 为扩展名：目的为同步到笔记库（ima 等仅识别 .md）
	const sep = path.includes("/") ? "/" : "\\";
	const dirs = path.split(sep);
	const base = dirs.pop() || path;
	const dot = base.lastIndexOf(".");
	const stem = dot < 0 ? base : base.slice(0, dot);
	const mdName = `${stem}.md`;

	if (!flatten) {
		return [...dirs, mdName].join("/").replace(/\\/g, "/");
	}
	let name = mdName;
	let n = 1;
	while (used.has(name)) {
		n++;
		if (n > 999) return null;
		name = `${stem} (${n}).md`;
	}
	used.add(name);
	return name;
}

function csvCell(s: string): string {
	if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
	return s;
}

/**
 * 按日期区间导出变动文档为 ZIP（纯 JS，跨端可用）。
 * 落盘到 vault 的 `仓库变动导出/变动文档_导出<日期>_范围<from>至<to>.zip`。
 * 区间内无命中文件时返回 0 且不生成空包。
 *
 * 若 opts.preview=true，则在导出前弹出 ExportZipPreviewModal 让用户确认文件列表；
 * 用户取消时返回 { count: 0, files: [] }。
 */
export async function exportChangelogZip(
	app: App,
	src: ChangeSource,
	opts: ExportZipOptions & {
		preview?: boolean;
		/** 用户设置：是否写入导出日志 */
		logExportToLog?: boolean;
		/** 用户设置：日志是否包含删除文件记录 */
		logDeletedFiles?: boolean;
		/** 导出 ZIP 自动清理：保留最近 N 个（0=不限制） */
		maxExportZips?: number;
		/** 自定义导出目录（相对 vault 根）；留空回退默认 .repo-dashboard/exports */
		exportDir?: string;
		/** 操作类型（写入导出日志）：增量暂存区传「增量导出」，默认「手动导出」 */
		operationType?: "手动导出" | "增量导出" | "全量导出";
	},
): Promise<{ count: number; files: { path: string; zipPath: string; words: number }[] }> {
	if (opts.from > opts.to) {
		new Notice("仓库仪表盘：起始日期不能晚于结束日期");
		return { count: 0, files: [] };
	}

	new Notice("仓库仪表盘：正在收集文件列表…");
	const changes = await collectRangeChanges(src, opts.from, opts.to);

	// 按文件取区间末态（去重：同一文件多次变更只导末态）
	const endState = new Map<string, FileChange>();
	for (const c of changes) {
		const prev = endState.get(c.path);
		if (!prev || c.timestamp > prev.timestamp) endState.set(c.path, c);
	}

	// 增量暂存区：收缩到用户勾选的路径集合（留空则保持原日期区间全量行为）
	if (opts.paths && opts.paths.length) {
		const allow = new Set(opts.paths);
		for (const k of [...endState.keys()]) {
			if (!allow.has(k)) endState.delete(k);
		}
	}

	// 区间统计（用于日志/记录）
	let statAdded = 0;
	let statModified = 0;
	let statDeleted = 0;
	for (const [, ec] of endState) {
		if (ec.status === "added") statAdded++;
		else if (ec.status === "modified") statModified++;
		else if (ec.status === "deleted") statDeleted++;
	}

	// 预计算导出文件清单（用于预览 + 实际导出复用）
	const previewList: { path: string; status: ChangeStatus; timestamp: string }[] = [];
	for (const [path, ec] of endState) {
		if (ec.status === "deleted") continue;
		if (!opts.statuses.includes(ec.status)) continue;
		previewList.push({ path, status: ec.status, timestamp: ec.timestamp });
	}

	// 预览模式：弹确认框，用户可取消
	if (opts.preview && previewList.length > 0) {
		const confirmed = await new ExportZipPreviewModal(app, opts.from, opts.to, previewList).wait();
		if (!confirmed) {
			new Notice("仓库仪表盘：已取消导出");
			return { count: 0, files: [] };
		}
	}

	const used = new Set<string>();
	const zip = new JSZip();
	const manifest = ["原路径,导出名,状态,变动日期,字数"];
	let count = 0;
	let skipped = 0;
	const exportedFiles: { path: string; zipPath: string; words: number }[] = [];
	/** 收集文件名+修改时间（用于导出日志） */
	const logFileList: { name: string; mtime: string }[] = [];

	for (const item of previewList) {
		const { path } = item;
		const ec = endState.get(path)!;
		const resolved = await resolveContent(src, app, path, ec);
		if (resolved === null) {
			skipped++;
			continue;
		}
		const zipPath = buildZipPath(path, opts.flatten, used);
		if (zipPath === null) continue;
		zip.file(zipPath, resolved.content);
		exportedFiles.push({ path, zipPath, words: resolved.words });
		manifest.push(
			`${csvCell(path)},${csvCell(zipPath)},${ec.status},${ec.timestamp.slice(0, 10)},${resolved.words}`,
		);
		count++;

		// 收集文件名 + 最后修改时间
		try {
			const stat = await app.vault.adapter.stat(normalizePath(path));
			const fileName = path.includes("/") ? path.split("/").pop()! : path.split("\\").pop()!;
			const mtimeStr = stat && stat.mtime
				? new Date(stat.mtime).toLocaleString("zh-CN", {
						year: "numeric", month: "2-digit", day: "2-digit",
						hour: "2-digit", minute: "2-digit",
					})
				: ec.timestamp.slice(0, 16).replace("T", " ");
			logFileList.push({ name: fileName, mtime: mtimeStr });
		} catch {
			// mtime 获取失败时用变动时间回退
			const fileName = path.includes("/") ? path.split("/").pop()! : path.split("\\").pop()!;
			logFileList.push({ name: fileName, mtime: ec.timestamp.slice(0, 16).replace("T", " ") });
		}
	}

	if (count === 0) {
		new Notice("仓库仪表盘：区间内无符合条件文档，未生成 ZIP");
		return { count: 0, files: [] };
	}

	// 用持久 Notice + 进度回调，确保用户能看到反馈
	const notice = new Notice(`仓库仪表盘：正在压缩 ${count} 个文件…`, 0);
	let archivePath = "";
	try {
		const data = await zip.generateAsync(
			{ type: "arraybuffer", compression: "DEFLATE", compressionOptions: { level: 6 } },
			(meta) => {
				notice.setMessage(`仓库仪表盘：压缩中… ${Math.floor(meta.percent)}%`);
			},
		);
		notice.setMessage(`仓库仪表盘：写入磁盘…`);

		const outDir = resolveExportDir(app, opts.exportDir);
		// 文件名带「导出日期 + 导出范围」，便于一眼区分是哪天导出、覆盖哪些天
		const exportDate = todayISO();
		const isIncremental = opts.operationType === "增量导出";
		const fileName = isIncremental
			? `增量导出_导出${exportDate}_范围${opts.from}至${opts.to}.zip`
			: `变动文档_导出${exportDate}_范围${opts.from}至${opts.to}.zip`;
		const res = await writeExportBinary(app, outDir, fileName, data);
		archivePath = res.archivePath;
		notice.setMessage(
			`✅ 已导出 ${count} 个文档 → ${archivePath}` +
				(skipped > 0 ? `（${skipped} 个已跳过）` : ""),
		);

		// 导出 ZIP 自动清理：保留最近 N 个，超出删除最老
		if (opts.maxExportZips && opts.maxExportZips > 0) {
			await pruneExportZips(app, opts.maxExportZips, archivePath, opts.exportDir);
		}
	} catch (e) {
		notice.setMessage(`❌ 导出失败：${e instanceof Error ? e.message : String(e)}`);
		// 不再 re-throw：文件可能已部分写出，让 onExported 仍能记录本次尝试
	} finally {
		setTimeout(() => notice.hide(), 8000);
	}
	// 无论清理是否成功，只要写出了文件就记录导出（移到 try/finally 之后确保执行）
	if (count > 0 && archivePath) {
		const at = new Date().toISOString();
		// 导出时各文件的末态版本指纹（用于精确判重：文件内容变了就不算重复）
		const fileFingerprints: ExportRecordFile[] = previewList
			.filter((item) => {
				const ec = endState.get(item.path);
				return ec && ec.status !== "deleted";
			})
			.map((item) => ({
				path: item.path,
				versionAt: endState.get(item.path)!.timestamp,
				versionNo: endState.get(item.path)!.versionNo,
			}));
		opts.onExported?.({
			from: opts.from,
			to: opts.to,
			at,
			count,
			added: statAdded,
			modified: statModified,
			deleted: statDeleted,
			archivePath,
			format: "zip",
			files: fileFingerprints,
		});

		// 写入导出日志（固定 .repo-dashboard/export-log.md，类 git log 风格）
		if (opts.logExportToLog) {
			try {
				await appendExportLog(app, {
					from: opts.from,
					to: opts.to,
					at,
					count,
					added: statAdded,
					modified: statModified,
					deleted: statDeleted,
					archivePath,
					logDeleted: opts.logDeletedFiles ?? false,
					exportDir: opts.exportDir,
					operationType: opts.operationType ?? "手动导出",
					fileList: logFileList,
				});
			} catch (e) {
				new Notice(
					"仓库仪表盘：导出成功，但写入日志失败 - " +
						(e instanceof Error ? e.message : String(e)),
				);
			}
		}
	}
	return { count, files: exportedFiles };
}

/** 导出日志记录结构 */
interface ExportLogEntry {
	from: string;
	to: string;
	at: string;
	count: number;
	added: number;
	modified: number;
	deleted: number;
	archivePath: string;
	logDeleted: boolean;
	exportDir?: string;
	/** 操作类型（用于日志显示） */
	operationType?: "手动导出" | "增量导出" | "全量导出";
	/** 导出格式（让日志可按格式区分，与 ExportRecord.format 对齐） */
	format?: ExportRecord["format"];
	/** 文件列表（文档名 + 最后修改时间） */
	fileList?: { name: string; mtime: string }[];
}

/**
 * 追加一条导出记录到 exportDir 内的 _导出日志.md（类 git log 风格，Obsidian 可直接查阅）。
 * 文件不存在时创建（带 frontmatter，方便 Dataview 查询）。
 */
export async function appendExportLog(app: App, e: ExportLogEntry): Promise<void> {
	// 跟随 resolveExportDir 解析真实落盘目录（支持外部绝对路径），保证日志与导出文件同目录
	const realDir = resolveExportDir(app, e.exportDir);
	const isExternal = realDir !== normalizePath(e.exportDir?.trim() || DEFAULT_EXPORT_DIR) &&
		(app.vault.adapter instanceof FileSystemAdapter);
	const logPath = normalizePath((isExternal ? realDir : resolveExportLogPath(e.exportDir)) );

	// 日志中是否包含被删除文件数量（默认不含）
	const delPart =
		e.logDeleted && e.deleted > 0
			? ` / ${e.deleted} 删除`
			: "";
	const stamp = new Date(e.at);
	const dateStr = `${stamp.getFullYear()}-${String(stamp.getMonth() + 1).padStart(2, "0")}-${String(stamp.getDate()).padStart(2, "0")}`;
	const timeStr = `${String(stamp.getHours()).padStart(2, "0")}:${String(stamp.getMinutes()).padStart(2, "0")}`;
	const dayCount =
		Math.round(
			(new Date(e.to).getTime() - new Date(e.from).getTime()) / 86400000,
		) + 1;
	const opType = e.operationType || "手动导出";

	// 导出格式中文名（让日志按格式可追溯）
	const FORMAT_CN: Record<string, string> = {
		zip: "ZIP 归档",
		markdown: "Markdown 年报",
		csv: "CSV 表格",
		json: "JSON 数据",
		ics: "日历 ICS",
		"html-web": "可发布网页",
	};
	const formatCN = e.format ? FORMAT_CN[e.format] ?? e.format : "ZIP 归档";

	// 构建文件列表（文档名 + 最后修改时间）
	let fileListPart = "";
	if (e.fileList && e.fileList.length > 0) {
		fileListPart = "\n- **文件列表**：\n";
		for (const f of e.fileList) {
			fileListPart += `  - **${f.name}** — ${f.mtime}\n`;
		}
	}

	const entry =
		`## ${dateStr} ${timeStr}\n` +
		`- **范围**：${e.from} → ${e.to}（${dayCount} 天）\n` +
		`- **格式**：${formatCN}\n` +
		`- **文件数**：${e.count} 个（${e.added} 新增 / ${e.modified} 修改${delPart}）\n` +
		`- **归档**：\`${e.archivePath}\`\n` +
		`- **操作人**：${opType}\n` +
		fileListPart + "\n";

	let existing = "";
	const logDir = logPath.replace(/[^/\\]+$/, "") || ".";
	if (isExternal) {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const fs = require("fs");
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const nodePath = require("path");
		try {
			fs.mkdirSync(logDir, { recursive: true });
			if (fs.existsSync(logPath)) existing = fs.readFileSync(logPath, "utf8");
		} catch { existing = ""; }
	} else if (await app.vault.adapter.exists(logPath)) {
		try {
			existing = await app.vault.adapter.read(logPath);
		} catch {
			existing = "";
		}
	}

	if (!existing) {
		// 首次创建：带 frontmatter 方便 Dataview 解析
		const header =
			`---\n` +
			`title: 导出日志\n` +
			`type: vc-export-log\n` +
			`---\n\n` +
			`# 📦 导出日志\n\n` +
			`> 由「仓库仪表盘与变动」插件自动维护。每次成功导出都会追加一条类 git log 记录。\n\n`;
		existing = header;
	}

	// 新记录插入到标题之后、旧记录之前（保持时间倒序）
	const lines = existing.split("\n");
	let insertAt = lines.findIndex((l) => l.startsWith("## "));
	if (insertAt < 0) insertAt = lines.length;
	lines.splice(insertAt, 0, ...entry.split("\n"));
	const newContent = lines.join("\n");

	if (isExternal) {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const fs = require("fs");
		fs.mkdirSync(logDir, { recursive: true });
		fs.writeFileSync(logPath, newContent, "utf8");
	} else if (await app.vault.adapter.exists(logPath)) {
		await app.vault.adapter.write(logPath, newContent);
	} else {
		// 确保目录存在（取日志文件所在目录，跟随 exportDir）
		if (!(await app.vault.adapter.exists(logDir))) {
			await app.vault.adapter.mkdir(logDir);
		}
		await app.vault.adapter.write(logPath, newContent);
	}
}

/**
 * 导出 ZIP 自动清理：保留最近 keep 个（按文件名中的日期 YYYY-MM-DD 排序），
 * 超出则删除最旧的 ZIP 文件。刚写入的当前文件 excludedPath 不参与排序删除。
 */
async function pruneExportZips(
	app: App,
	keep: number,
	excludedPath: string,
	exportDir?: string,
): Promise<void> {
	const dir = resolveExportDir(app, exportDir);
	if (!(await app.vault.adapter.exists(dir))) return;

	let files: string[] = [];
	try {
		files = (await app.vault.adapter.list(dir)).files.filter(
			(f) => f.toLowerCase().endsWith(".zip"),
		);
	} catch {
		return;
	}

	// 排除当前刚写入的文件
	files = files.filter((f) => normalizePath(f) !== normalizePath(excludedPath));
	if (files.length <= keep) return;

	// 按文件名中第一个 YYYY-MM-DD（导出日期）排序，保留最近导出的
	const byDate = (p: string) => {
		const m = p.match(/(\d{4}-\d{2}-\d{2})/);
		return m ? m[1] : "0000-00-00";
	};
	files.sort((a, b) => byDate(a).localeCompare(byDate(b)));

	const toDelete = files.slice(0, files.length - keep);
	for (const f of toDelete) {
		try {
			await app.vault.adapter.remove(f);
		} catch (e) {
		  // 忽略单个删除失败
		  swallow('ui/export-zip:silent', e)
		}
	}
}

/** 命令用导出对话框：收集 from/to/范围 后执行导出，并展示最近导出记录。 */
export class ExportZipDialog extends ModalShell {
	constructor(
		app: App,
		private src: ChangeSource,
		defaultMonth: string,
		private history: ExportRecord[] = [],
		private onExported?: (rec: ExportRecord) => void,
		private settings?: { logExportToLog: boolean; logDeletedFiles: boolean; maxExportZips?: number; exportDir?: string },
	) {
		super(app);
	}

	onOpen(): void {
		// P1（2026-12-05）：收进统一外壳——标题进栏、按钮进底栏、表单与历史留在主体
		const contentEl = this.buildShell("导出变动文档（ZIP）", "file-archive", { size: "sm" });

		const from = todayISO().slice(0, 8) + "01";
		const to = todayISO();

		const row1 = contentEl.createDiv({ cls: "vc-export-form-row" });
		row1.createSpan({ text: "起" });
		const fromInput = row1.createEl("input", {
			type: "date",
			value: from,
		});
		row1.createSpan({ text: "止" });
		const toInput = row1.createEl("input", { type: "date", value: to });

		const row2 = contentEl.createDiv({ cls: "vc-export-form-row" });
		const mk = (label: string, checked: boolean, val: ChangeStatus) => {
			const wrap = row2.createEl("label", { cls: "vc-export-check" });
			const cb = wrap.createEl("input", { type: "checkbox" });
			cb.checked = checked;
			cb.dataset.status = val;
			wrap.appendText(label);
			return cb;
		};
		const cbAdd = mk("新增", true, "added");
		const cbMod = mk("修改", true, "modified");
		row2.title = "已删除的文件不会导出";

		const exportHint =
			"导出区间内新增/变动的文件本体（取区间内最后一次变动的那一版内容），" +
			"统一为 .md 以便同步到 ima 等笔记库，不是 diff，也不含该文件的全部历史版本。";

		const row3 = contentEl.createDiv({ cls: "vc-export-form-row" });
		const flatLabel = row3.createEl("label", { cls: "vc-export-check" });
		const flatCb = flatLabel.createEl("input", { type: "checkbox" });
		flatCb.checked = false;
		flatLabel.appendText("平铺（不含文件夹结构）");

		// 主按钮进底栏：外壳里"动作在底、内容在上"是统一语序
		const cancelBtn = this.footEl.createEl("button", { text: "取消" });
		cancelBtn.addEventListener("click", () => this.close());
		const exportBtn = this.footEl.createEl("button", { text: "导出 ZIP", cls: "mod-cta" });
		exportBtn.addClass("vc-export-go");
		exportBtn.title = exportHint;
		exportBtn.addEventListener("click", async () => {
			exportBtn.disabled = true;
			try {
				const statuses: ChangeStatus[] = [];
				if (cbAdd.checked) statuses.push("added");
				if (cbMod.checked) statuses.push("modified");
				if (statuses.length === 0) {
					new Notice("仓库仪表盘：请至少选择一种状态");
					return;
				}
				await exportChangelogZip(this.app, this.src, {
					from: fromInput.value || from,
					to: toInput.value || to,
					statuses,
					flatten: flatCb.checked,
					onExported: this.onExported,
					logExportToLog: this.settings?.logExportToLog ?? true,
					logDeletedFiles: this.settings?.logDeletedFiles ?? false,
					maxExportZips: this.settings?.maxExportZips ?? 20,
					exportDir: this.settings?.exportDir ?? DEFAULT_EXPORT_DIR,
				});
				this.close();
			} catch (e) {
				new Notice("仓库仪表盘：导出 ZIP 失败 - " + (e instanceof Error ? e.message : String(e)));
			} finally {
				exportBtn.disabled = false;
			}
		});

		// 最近导出记录：相交区间标红，提醒避免重复导出
		const historyPanel = contentEl.createDiv({ cls: "vc-export-history" });
		const fmtAt = (iso: string) => iso.slice(0, 10) + " " + iso.slice(11, 16);
		const renderHistory = () => {
			historyPanel.empty();
			if (this.history.length === 0) {
				historyPanel.createSpan({
					cls: "vc-export-hint",
					text: "（暂无导出记录）",
				});
				return;
			}
			historyPanel.createEl("div", {
				cls: "vc-export-history-title",
				text: "最近导出（红色=与当前所选区间相交，避免重复）",
			});
			const f = fromInput.value || from;
			const t = toInput.value || to;
			for (const h of this.history) {
				// YYYY-MM-DD 字符串比较即可判断区间相交
				const overlap = h.from <= t && f <= h.to;
				const row = historyPanel.createDiv({
					cls: "vc-export-hist-row" + (overlap ? " vc-export-overlap" : ""),
				});
				row.createSpan({
					text: `${h.from} → ${h.to}（${h.count} 个文档，${fmtAt(h.at)}）`,
				});
			}
		};
		fromInput.addEventListener("change", renderHistory);
		toInput.addEventListener("change", renderHistory);
		renderHistory();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** 导出预览确认模态框：导出前展示将要导出的文件列表，用户确认后继续。 */
export class ExportZipPreviewModal extends ModalShell {
	private resolve!: (value: boolean) => void;
	constructor(
		app: App,
		private from: string,
		private to: string,
		private files: { path: string; status: ChangeStatus; timestamp: string }[],
	) {
		super(app);
	}

	onOpen(): void {
		// P4：收进外壳。原来自带 h3 + 自建页脚，与全站 54 个模态两套结构；
		// 文件清单在 lg（780）下"状态 / 文件名 / 版本时间"三槽才不挤。
		const body = this.buildShell("导出预览", "file-archive", { size: "lg" });
		body.addClass("vc-export-preview-modal");

		const meta = body.createDiv({ cls: "vc-epm-meta" });
		meta.createSpan({ cls: "vc-epm-range", text: `${this.from} → ${this.to}` });
		meta.createSpan({ cls: "vc-epm-count", text: `共 ${this.files.length} 个文件（.md）` });

		if (this.files.length === 0) {
			body.createDiv({ cls: "vc-epm-empty", text: "这个区间没有符合条件的文件；换个日期或放开状态筛选再试。" });
			const closeBtn = this.footEl.createEl("button", { text: "关闭" });
			closeBtn.addEventListener("click", () => this.close());
			return;
		}

		const list = body.createDiv({ cls: "vc-epm-list" });
		// 列标题：状态 / 文件名 / 插件保留的最新版本时间
		const head = list.createDiv({ cls: "vc-epm-row vc-epm-head" });
		head.createSpan({ cls: "vc-epm-badge", text: "状态" });
		head.createSpan({ cls: "vc-epm-path", text: "文件名" });
		head.createSpan({ cls: "vc-epm-date", text: "插件最新版本" });
		for (const f of this.files) {
			const row = list.createDiv({ cls: "vc-epm-row" });
			row.createSpan({
				cls: `vc-epm-badge vc-epm-${f.status}`,
				text: f.status === "added" ? "新增" : "修改",
			});
			// 文件名（basename）+ 原路径 tooltip，便于判断属于哪个文件
			const base = f.path.includes("/")
				? f.path.split("/").pop()!
				: f.path.split("\\").pop()!;
			row.createSpan({ cls: "vc-epm-path", text: base, title: f.path });
			// 插件保留的该文件末态版本时间（完整日期）
			const vt = f.timestamp.replace("T", " ");
			row.createSpan({ cls: "vc-epm-date", text: vt.slice(0, 16), title: `插件保留的最新版本时间：${vt}` });
		}

		const cancelBtn = this.footEl.createEl("button", { text: "取消" });
		const confirmBtn = this.footEl.createEl("button", { cls: "mod-cta", text: `确认导出 (${this.files.length})` });

		cancelBtn.addEventListener("click", () => {
			this.resolve(false);
			this.close();
		});
		confirmBtn.addEventListener("click", () => {
			this.resolve(true);
			this.close();
		});
	}

	/** 返回 Promise，用户点击确认/取消/关闭时 resolve */
	wait(): Promise<boolean> {
		return new Promise((resolve) => {
			this.resolve = resolve;
			try {
				this.open();
			} catch {
				// 极端情况（如 open 抛错）兜底，避免调用方 Promise 永远挂起
				this.resolve(false);
			}
		});
	}

	onClose(): void {
		this.contentEl.empty();
		this.contentEl.removeClass("vc-export-preview-modal");
		// 模态框被关闭但未点按钮时视为取消
		if (this.resolve) this.resolve(false);
	}
}

/** 导出结果模态框：显示 ZIP 中包含的文件清单。 */
export class ExportResultModal extends ModalShell {
	constructor(
		app: App,
		private title: string,
		private files: { path: string; zipPath: string; words: number }[],
	) {
		super(app);
	}

	onOpen(): void {
		// P4：收进外壳，复制按钮从"页脚第一个"改到外壳底栏最左（不抢主视线，但仍一键可达）。
		const body = this.buildShell(this.title, "check-circle", { size: "lg" });
		body.addClass("vc-export-result-modal");

		const totalWords = this.files.reduce((n, f) => n + f.words, 0);
		const meta = body.createDiv({ cls: "vc-erm-meta" });
		meta.createSpan({ cls: "vc-erm-count", text: `共 ${this.files.length} 个文件` });
		if (this.files.length > 0) {
			meta.createSpan({ cls: "vc-erm-words-sum", text: `合计 ${totalWords.toLocaleString()} 字` });
		}

		if (this.files.length === 0) {
			body.createDiv({ cls: "vc-erm-empty", text: "（无导出文件）" });
			return;
		}

		const list = body.createDiv({ cls: "vc-erm-list" });
		for (const f of this.files) {
			const row = list.createDiv({ cls: "vc-erm-row" });
			// 槽位固定：路径（可省略号） / 归档内路径 / 字数（右对齐，等宽数字）
			row.createSpan({ cls: "vc-erm-path", text: f.path, title: f.path });
			if (f.zipPath !== f.path) {
				row.createSpan({ cls: "vc-erm-zip", text: `→ ${f.zipPath}`, title: f.zipPath });
			}
			row.createSpan({ cls: "vc-erm-words", text: `${f.words.toLocaleString()} 字` });
		}

		const copyBtn = this.footEl.createEl("button", { text: "复制清单" });
		copyBtn.addEventListener("click", () => {
			const lines = this.files.map((f) => `${f.path} (${f.words} 字)`).join("\n");
			navigator.clipboard.writeText(lines);
			new Notice("已复制导出清单");
		});
		const closeBtn = this.footEl.createEl("button", { cls: "mod-cta", text: "完成" });
		closeBtn.addEventListener("click", () => this.close());
	}

	onClose(): void {
		this.contentEl.empty();
		this.contentEl.removeClass("vc-export-result-modal");
	}
}
