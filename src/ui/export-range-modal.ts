// 按日期区间 + 多格式导出（原看板「导出中心」，2026-09-29 合并进暂存区：⋯更多 → 按区间导出…）。
//
// 与暂存区「增量导出」互补，二者不是重复功能：
//   - 增量导出：按「上次导出 → 现在」自动算，导出 ZIP / 合并 Markdown（喂 ima 的日常路径）
//   - 本模态：手动指定日期区间 + 状态，导出 ZIP / Markdown / CSV / JSON / HTML / iCal（补历史、做统计）
// 每次导出成功都走 plugin.recordExport 记进导出历史；暂存区基线**不随之推进**（2026-11-10 T3 修复）。

import { App, Modal, Notice } from "obsidian";
import type { ChangeSource, ChangeStatus } from "../models";
import type VaultChangelog from "../main";
import type { ExportRecord } from "./export-zip";
import { exportMonthMarkdown } from "./export";
import { exportChangelogZip } from "./export-zip";
import { checkDuplicateExport, dupNoticeText, type DupCheckResult } from "./export-dup";
import {
	exportRangeCSV,
	exportRangeJSON,
	exportStreakICS,
	exportChangelogHTML,
} from "./export-more";
import { buildRangeExportPreview, confirmExport } from "./export-confirm";
import type { ExportFormat } from "./export-preview";

const STATUS_ITEMS: { key: ChangeStatus; label: string }[] = [
	{ key: "added", label: "新增" },
	{ key: "modified", label: "修改" },
	{ key: "renamed", label: "改名" },
	{ key: "deleted", label: "已删除" },
];

function parseList(s: string): string[] {
	return (s || "")
		.split(/[,，\s]+/)
		.map((x) => x.trim().replace(/^#/, ""))
		.filter(Boolean);
}

function todayKey(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function nextDay(day: string): string {
	const d = new Date(day + "T00:00:00");
	d.setDate(d.getDate() + 1);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 打开区间模态时预填的区间（看板「上次之后」用它把起点设成上次导出的次日）。 */
export interface ExportRangePreset {
	from?: string;
	to?: string;
	statuses?: ChangeStatus[];
}

export class ExportRangeModal extends Modal {
	private from = "";
	private to = "";
	private statuses: ChangeStatus[] = ["added", "modified"];
	private preset?: ExportRangePreset;
	// 重复导出预警（T7）：去抖后算一次判重，结果渲染进 dupHostEl。
	// 用 seq 丢弃过期结果 —— 用户连点日期时，先发出的读盘可能后回来。
	private dupHostEl: HTMLElement | null = null;
	private dupTimer: ReturnType<typeof setTimeout> | null = null;
	private dupSeq = 0;

	constructor(
		app: App,
		private plugin: VaultChangelog,
		private src: ChangeSource,
		preset?: ExportRangePreset,
	) {
		super(app);
		this.preset = preset;
	}

	onOpen(): void {
		const el = this.contentEl;
		el.empty();
		el.style.setProperty("padding", "12px 14px");

		const s = this.plugin.settings;
		const last = this.plugin.exportHistory.getAll()[0];
		const today = todayKey();
		if (this.preset?.from) this.from = this.preset.from;
		else if (!this.from) this.from = last?.from ?? `${today.slice(0, 7)}-01`;
		if (this.preset?.to) this.to = this.preset.to;
		else if (!this.to) this.to = last?.to ?? today;
		if (this.preset?.statuses) this.statuses = this.preset.statuses;

		const title = el.createEl("h3", { text: "按区间导出（多格式）" });
		title.style.setProperty("margin", "0 0 4px");

		const sub = el.createDiv({
			text: "手动指定日期区间导出任意历史；日常增量请用暂存区的「导出增量」按钮。",
		});
		sub.style.setProperty("font-size", "12px");
		sub.style.setProperty("color", "var(--text-muted)");
		sub.style.setProperty("line-height", "1.5");

		// 上次导出 + 一键沿用 / 增量起点
		if (last) {
			const row = el.createDiv();
			row.style.setProperty("display", "flex");
			row.style.setProperty("flex-wrap", "wrap");
			row.style.setProperty("gap", "6px");
			row.style.setProperty("align-items", "center");
			row.style.setProperty("margin-top", "10px");
			const hint = row.createSpan({
				text: `上次导出：${last.from} → ${last.to}（${last.count} 个文档）`,
			});
			hint.style.setProperty("font-size", "12px");
			hint.style.setProperty("color", "var(--text-muted)");
			const reuse = row.createEl("button", { text: "沿用此区间" });
			reuse.addEventListener("click", () => {
				this.from = last.from;
				this.to = last.to;
				this.onOpen();
			});
			const inc = nextDay(last.to);
			if (inc <= today) {
				const b = row.createEl("button", { text: "上次之后（增量）" });
				b.addEventListener("click", () => {
					this.from = inc;
					this.to = today;
					this.onOpen();
				});
			}
		}

		// 日期区间
		const range = el.createDiv();
		range.style.setProperty("display", "flex");
		range.style.setProperty("gap", "8px");
		range.style.setProperty("align-items", "center");
		range.style.setProperty("margin-top", "10px");
		range.createSpan({ text: "起" });
		const fromInput = range.createEl("input", { type: "date", value: this.from });
		fromInput.addEventListener("change", () => {
			this.from = fromInput.value;
			this.scheduleDupCheck();
		});
		range.createSpan({ text: "止" });
		const toInput = range.createEl("input", { type: "date", value: this.to });
		toInput.addEventListener("change", () => {
			this.to = toInput.value;
			this.scheduleDupCheck();
		});

		// 状态过滤
		const stRow = el.createDiv();
		stRow.style.setProperty("display", "flex");
		stRow.style.setProperty("flex-wrap", "wrap");
		stRow.style.setProperty("gap", "10px");
		stRow.style.setProperty("margin-top", "8px");
		for (const it of STATUS_ITEMS) {
			const lab = stRow.createEl("label");
			lab.style.setProperty("display", "flex");
			lab.style.setProperty("align-items", "center");
			lab.style.setProperty("gap", "4px");
			lab.style.setProperty("font-size", "12px");
			const cb = lab.createEl("input", { type: "checkbox" });
			cb.checked = this.statuses.includes(it.key);
			cb.addEventListener("change", () => {
				if (cb.checked) {
					if (!this.statuses.includes(it.key)) this.statuses.push(it.key);
				} else {
					this.statuses = this.statuses.filter((x) => x !== it.key);
				}
				// 状态过滤会改变「纳入哪些文件」，判重结果随之变
				this.scheduleDupCheck();
			});
			lab.createSpan({ text: it.label });
		}

		// 重复导出预警位（T7）：与「这份区间是否重复」直接相关，放在导出按钮正上方。
		// 无预警时为空 div，靠 CSS `:empty` 不占位。
		this.dupHostEl = el.createDiv({ cls: "vc-export-dup" });

		// 格式按钮
		const actions = el.createDiv();
		actions.style.setProperty("display", "flex");
		actions.style.setProperty("flex-wrap", "wrap");
		actions.style.setProperty("gap", "6px");
		actions.style.setProperty("margin-top", "12px");
		const mk = (label: string, format: ExportFormat, fn: () => Promise<void>) => {
			const b = actions.createEl("button", { text: label });
			b.addEventListener("click", async () => {
				if (this.statuses.length === 0) {
					new Notice("更好的仓库：请至少选择一种状态");
					return;
				}
				const ok = await confirmExport(this.app, buildRangeExportPreview({
					format,
					from: String(this.from),
					to: String(this.to),
					statuses: this.statuses.map((k) => STATUS_ITEMS.find((it) => it.key === k)?.label ?? k),
					exportDir: this.plugin.settings.exportDir,
					formatLabel: label,
				}));
				if (!ok) return;
				b.disabled = true;
				const orig = b.textContent ?? label;
				b.textContent = "⏳ 导出中…";
				try {
					await fn();
					new Notice("已导出 · 暂存区基线不变（仅记入导出历史）");
				} catch (e) {
					new Notice("导出失败：" + (e instanceof Error ? e.message : String(e)));
				} finally {
					b.disabled = false;
					b.textContent = orig;
				}
			});
		};

		mk("ZIP", "zip", async () => {
			const s2 = this.plugin.settings;
			await exportChangelogZip(this.app, this.src, {
				...this.rangeOpts(),
				flatten: false,
				logExportToLog: s2.logExportToLog,
				logDeletedFiles: s2.logDeletedFiles,
				maxExportZips: s2.maxExportZips,
				operationType: "手动导出",
			});
		});
		mk("Markdown", "markdown", async () =>
			exportMonthMarkdown(
				this.src,
				this.plugin.store.getState(),
				this.app,
				this.plugin.settings.exportDir,
				this.onExported,
			),
		);
		mk("CSV", "csv", () => exportRangeCSV(this.app, this.src, this.rangeOpts()));
		mk("JSON", "json", () => exportRangeJSON(this.app, this.src, this.rangeOpts()));
		mk("HTML 网页", "html-web", () => exportChangelogHTML(this.app, this.src, this.rangeOpts()));
		mk("iCal 日历", "ics", () => exportStreakICS(this.app, this.src, this.rangeOpts()));

		const note = el.createDiv({
			text: "提示：Markdown 按「起」所在月份生成年报；按区间导出不会改动暂存区基线。",
		});
		note.style.setProperty("font-size", "11.5px");
		note.style.setProperty("color", "var(--text-faint)");
		note.style.setProperty("margin-top", "8px");
		note.style.setProperty("line-height", "1.5");

		// 打开即算一次（去抖）：多数情况下用户就是想确认「上次导出之后有没有新内容」
		this.scheduleDupCheck();
	}

	onClose(): void {
		if (this.dupTimer !== null) {
			clearTimeout(this.dupTimer);
			this.dupTimer = null;
		}
		this.dupHostEl = null;
		this.contentEl.empty();
	}

	/** 去抖后排一次判重（日期连点 / 勾选状态连续改动时只跑最后一次）。 */
	private scheduleDupCheck(): void {
		const host = this.dupHostEl;
		if (!host) return;
		if (this.dupTimer !== null) clearTimeout(this.dupTimer);
		const seq = ++this.dupSeq;
		this.dupTimer = setTimeout(() => void this.runDupCheck(host, seq), 250);
	}

	/** 读盘算指纹 → 与导出记录比对 → 渲染预警条。任何一步异常都静默（预警不是关键路径）。 */
	private async runDupCheck(host: HTMLElement, seq: number): Promise<void> {
		let res: DupCheckResult | null = null;
		try {
			res = await checkDuplicateExport(this.plugin, this.from, this.to, this.statuses);
		} catch {
			res = null;
		}
		// 过期结果（区间 / 状态已再变）或宿主节点已被重建 → 丢弃，别写进旧节点
		if (seq !== this.dupSeq || !host.isConnected) return;
		host.empty();
		if (!res) return;
		const box = host.createDiv({ cls: "vc-export-dup-note" });
		box.createSpan({ text: "⚠ " });
		box.createSpan({ text: dupNoticeText(res) });
	}

	/** 每次点击实时取，避免用到渲染时的旧区间。 */
	private rangeOpts() {
		const s = this.plugin.settings;
		return {
			from: this.from,
			to: this.to,
			statuses: this.statuses,
			folders: parseList(s.includeFolders),
			tags: parseList(s.includeTags),
			exportDir: s.exportDir,
			onExported: this.onExported,
		};
	}

	private onExported = async (rec: ExportRecord): Promise<void> => {
		rec.operator = "手动";
		await this.plugin.recordExport(rec);
	};
}
