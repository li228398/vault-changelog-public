// 批次 5：导出确认卡与回执的**统一口径**（纯函数 + 一层薄封装）。
// 不新增任何持久化字段：篇数 / 基线 / 产物目录全由调用方从现有 StagingState 与 settings 现算。
// 纯函数单独留在这里，是为了让口径能被 jest 直接锁住，不必构造 Obsidian Modal。

import type { App } from "obsidian";
import type { ChangeStatus } from "../models";
import type { ExportPreviewData, ExportFormat } from "./export-preview";

export interface StagedExportFacts {
	format: ExportFormat;
	/** 本次勾选且会进包的篇数 */
	count: number;
	/** 未勾选、导出后仍留在暂存区的篇数 */
	rest: number;
	baselineText: string;
	exportDir: string;
	batchFieldEnabled?: boolean;
	fileList?: { path: string; status: ChangeStatus; timestamp: string }[];
}

export interface RangeExportFacts {
	format: ExportFormat;
	from: string;
	to: string;
	statuses: string[];
	exportDir: string;
	formatLabel: string;
}

const FORMAT_LABEL: Record<ExportFormat, string> = {
	zip: "ZIP 归档",
	markdown: "Markdown 单文件",
	csv: "CSV 表格",
	json: "JSON 数据",
	ics: "日历 ICS",
	"html-web": "变动网页",
};

/** ISO → 本地可读（与视图卡头 stampOf 同口径，别用 toISOString，会把东八区日期推前一天）。 */
export function baselineLabel(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return iso;
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 增量导出确认卡内容。
 * 口径必须与 T3（2026-11-10）修复后的真实语义一致：baselineAt 不再整体推进，
 * 只有被成功导出的文件推进逐文件指纹，所以确认卡绝不能写「基线推进到 X」。
 */
export function buildStagedExportPreview(f: StagedExportFacts): ExportPreviewData {
	const summary = [
		`将导出 ${f.count} 篇勾选的变动（${FORMAT_LABEL[f.format]}）`,
		`产物目录：${f.exportDir || "（未设置，走默认目录）"}`,
		`基线 ${f.baselineText} 不变，只推进这 ${f.count} 篇的版本指纹`,
		f.rest > 0
			? `未勾选的 ${f.rest} 篇仍留在暂存区，下次可继续导出`
			: "本次已全选，暂存区不会有遗留项",
	];
	if (f.batchFieldEnabled) summary.push("已开启「写回导出批次字段」，会改这些笔记的 frontmatter");
	return {
		format: f.format,
		from: f.baselineText,
		to: "现在",
		count: f.count,
		summary,
		fileList: f.fileList,
		confirmText: `确认导出 ${f.count} 篇`,
	};
}

/** 按区间导出确认卡：篇数要按区间读盘才知道，不编造数字。 */
export function buildRangeExportPreview(f: RangeExportFacts): ExportPreviewData {
	return {
		format: f.format,
		from: f.from,
		to: f.to,
		count: 0,
		summary: [
			`区间 ${f.from} → ${f.to} · ${f.formatLabel}`,
			`状态：${f.statuses.length ? f.statuses.join(" / ") : "全部"}`,
			`产物目录：${f.exportDir || "（未设置，走默认目录）"}`,
			"篇数以实际产物为准（需按区间读盘后才知道）",
			"这次是按区间导出，暂存区基线不变，未勾选项也不受影响",
		],
		confirmText: "确认导出",
	};
}

/** 导出完成回执：统一说法，不再出现「基线已推进」这种过期口径。 */
export function exportReceiptText(done: number, rest: number): string {
	const tail = "记录见顶部导出时间轴";
	return rest > 0
		? `已导出 ${done} 篇 · 另 ${rest} 篇未导出，仍在暂存区 · ${tail}`
		: `已导出 ${done} 篇 · ${tail}`;
}

/**
 * 弹一层确认卡；取消 / ESC / 关闭一律返回 false，调用方直接 return 即可。
 * 动态 import 是为了让本模块顶层零 obsidian 运行时依赖（纯函数可被 jest 直接加载）。
 */
export async function confirmExport(app: App, data: ExportPreviewData): Promise<boolean> {
	const { ExportPreviewModal } = await import("./export-preview");
	return new ExportPreviewModal(app, data).wait();
}
