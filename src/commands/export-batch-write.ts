/**
 * 导出批次属性「写入 + 撤销」引擎（2026-10-15，方案 v2 / 里程碑 M1）。
 *
 * 复用 `bulk-props.ts` 的撤销范式（逐文件 frontmatter 快照 + 一键整批回退），但**不**塞进
 * `applyBulk` 的通用开关——批次写入是"往一个受管列表字段 append 结构化条目 + 截断"的专用语义，
 * 独立成模块更清晰、也更好测。
 *
 * M1 边界：本模块提供**可调用、可测**的写入/撤销能力，但**尚未接到导出流程**（那是 M3 的
 * `recordExport` 后置钩子）。命令面板「撤销上次导出批次写入」在本里程碑即可用。
 *
 * 安全：单一受管字段、拒绝写入私有字段 / 阅读状态、单篇失败不阻断、可整批撤销。
 */
import { App, Notice, TFile } from "obsidian";
import type { BulkUndoRecord, BulkUndoSnapshot } from "./bulk-props";
import { isPrivateField } from "./bulk-props";
import { READING_STATUS_FIELD } from "../reading-status";
import { dateKey } from "../utils/date";
import {
	DEFAULT_EXPORT_BATCH_FIELD,
	DEFAULT_EXPORT_BATCH_KEEP,
	appendAndTrim,
	asStringList,
	formatBatchEntry,
} from "../core/export-batch-field";
import { swallow } from '../core/swallow'

export interface ExportBatchItem {
	file: TFile;
	/** 导出当时的内容版本号（v1/v2…）；缺省则条目省略版本段 */
	versionNo?: number;
	/** 导出当时的字数 */
	words: number;
}

export interface ExportBatchWriteOpts {
	/** 受管字段名；缺省「文件导出批次」 */
	field?: string;
	/** 每篇保留最近 N 条；缺省 20 */
	keep?: number;
	/** 导出日期 YYYY-MM-DD；缺省今天（本地日历日） */
	date?: string;
	/** 每处理完一篇回调一次（含跳过 / 失败） */
	onProgress?: (done: number, total: number) => void;
	/** 中止信号：aborted 后停止后续（已写的保留，可撤销） */
	signal?: AbortSignal;
}

let undoSeq = 0;
/** 上次（可撤销）的导出批次写入：带上当次用的字段名，撤销时据此还原。 */
let lastUndo: { record: BulkUndoRecord; field: string } | null = null;

/** 是否有可撤销的「上次导出批次写入」。 */
export function hasExportBatchUndo(): boolean {
	return lastUndo !== null;
}

/**
 * 给一批文件追加一条导出批次条目（受管字段），逐文件快照、可整批撤销。
 * @returns 撤销记录；没有任何实质变化时返回 null（不写盘、不记快照）。
 */
export async function applyExportBatch(
	app: App,
	items: ExportBatchItem[],
	opts: ExportBatchWriteOpts = {},
): Promise<BulkUndoRecord | null> {
	const field = (opts.field ?? DEFAULT_EXPORT_BATCH_FIELD).trim() || DEFAULT_EXPORT_BATCH_FIELD;
	// 护栏：绝不写私有字段 / 阅读状态（那是别的机制的领地）
	if (isPrivateField(field) || field === READING_STATUS_FIELD) {
		new Notice(`「${field}」是受保护字段，不能用作导出批次字段`);
		return null;
	}
	const keep = Number.isFinite(opts.keep) ? Math.max(1, Math.floor(opts.keep as number)) : DEFAULT_EXPORT_BATCH_KEEP;
	const date = opts.date ?? dateKey(new Date());

	const snapshots: BulkUndoSnapshot[] = [];
	let applied = 0;
	let processed = 0;
	const total = items.length;
	const tick = () => {
		processed++;
		try {
			opts.onProgress?.(processed, total);
		} catch (e) {
		  /* ignore */
		  swallow('commands/export-batch-write:silent', e)
		}
	};

	for (const it of items) {
		if (opts.signal?.aborted) break;
		const file = it.file;
		if (!file) {
			tick();
			continue;
		}
		const cache = app.metadataCache.getFileCache(file);
		const before = (cache?.frontmatter as Record<string, unknown>) ?? null;
		const cur = asStringList((before ?? {})[field]);
		const entry = formatBatchEntry(date, it.versionNo, it.words);
		const next = appendAndTrim(cur, entry, keep);
		// 无实质变化（同版本条目已存在且一致）→ 跳过：不写盘、不快照
		if (next.length === cur.length && next.every((v, i) => v === cur[i])) {
			tick();
			continue;
		}
		const snap: BulkUndoSnapshot = { path: file.path, frontmatter: before ? { ...before } : null };
		try {
			await app.fileManager.processFrontMatter(file, (fm) => {
				(fm as Record<string, unknown>)[field] = next;
			});
		} catch {
			// 单篇失败不阻断其余；不记该篇快照（撤销时也不会误还原它）
			tick();
			continue;
		}
		snapshots.push(snap);
		applied++;
		tick();
	}

	if (!snapshots.length) return null;
	const record: BulkUndoRecord = {
		id: ++undoSeq,
		label: `导出批次写入 ${applied} 篇`,
		at: Date.now(),
		snapshots,
		fileCount: applied,
	};
	lastUndo = { record, field };
	return record;
}

/** 撤销上次导出批次写入：把每篇的受管字段还原到写入前的值（原本没有则删掉）。 */
export async function undoLastExportBatch(app: App): Promise<void> {
	if (!lastUndo) {
		new Notice("没有可撤销的导出批次写入");
		return;
	}
	const { record, field } = lastUndo;
	lastUndo = null;
	let restored = 0;
	for (const snap of record.snapshots) {
		const file = app.vault.getAbstractFileByPath(snap.path);
		if (!(file instanceof TFile)) continue;
		const had = snap.frontmatter ? Object.prototype.hasOwnProperty.call(snap.frontmatter, field) : false;
		const prev = had ? (snap.frontmatter as Record<string, unknown>)[field] : undefined;
		try {
			await app.fileManager.processFrontMatter(file, (fm) => {
				const f = fm as Record<string, unknown>;
				if (had) f[field] = prev;
				else delete f[field];
			});
			restored++;
		} catch (e) {
		  /* 单篇失败不阻断 */
		  swallow('commands/export-batch-write:silent', e)
		}
	}
	new Notice(`已撤销导出批次写入：还原 ${restored} 篇`);
}
