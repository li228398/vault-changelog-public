// 按日期区间 + 多格式导出（原看板「导出中心」，2026-09-29 合并进暂存区：⋯更多 → 按区间导出…）。
//
// 与暂存区「增量导出」互补，二者不是重复功能：
//   - 增量导出：按「上次导出 → 现在」自动算，导出 ZIP / 合并 Markdown（喂 ima 的日常路径）
//   - 本模态：手动指定日期区间 + 状态，导出 ZIP / Markdown / CSV / JSON / HTML / iCal（补历史、做统计）
// 每次导出成功都走 plugin.recordExport 记进导出历史；暂存区基线**不随之推进**（2026-11-10 T3 修复）。
//
// P4（2026-12-05）重构：原来是一个裸 Modal，靠 12 处 `margin-top` 内联把 6 种控件往下怼，
// 读起来是"一条竖着的表单"，用户要自己判断哪几项属于同一件事。现收进 ModalShell，
// 按「时间区间 / 纳入范围 / 导出格式」拆成三张分节卡 —— 一屏三个决定，各自成块；
// 底栏常驻"当前区间 + 结果条数"的实时摘要，改日期不用回想自己选了什么。

import { App, Notice, setIcon } from "obsidian";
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
import { ModalShell, buildSectionCard } from "./modal-shell";

const STATUS_ITEMS: { key: ChangeStatus; label: string }[] = [
	{ key: "added", label: "新增" },
	{ key: "modified", label: "修改" },
	{ key: "renamed", label: "改名" },
	{ key: "deleted", label: "已删除" },
];

/** 六种产物各一句「它是干什么用的」——按钮上只有格式名时，用户得先知道 CSV/ICS 是啥才能选。 */
const FORMAT_ITEMS: { label: string; format: ExportFormat; desc: string; icon: string }[] = [
	{ label: "ZIP 归档", format: "zip", desc: "保留目录结构，整包带走", icon: "file-archive" },
	{ label: "Markdown 年报", format: "markdown", desc: "按月成篇，适合直接读", icon: "file-text" },
	{ label: "CSV 表格", format: "csv", desc: "一行一篇，适合统计", icon: "table" },
	{ label: "JSON 数据", format: "json", desc: "给程序或脚本消费", icon: "braces" },
	{ label: "HTML 网页", format: "html-web", desc: "双击即看，可发给别人", icon: "globe" },
	{ label: "iCal 日历", format: "ics", desc: "导入系统日历回看", icon: "calendar-days" },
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

export class ExportRangeModal extends ModalShell {
	private from = "";
	private to = "";
	private statuses: ChangeStatus[] = ["added", "modified"];
	private preset?: ExportRangePreset;
	// 重复导出预警（T7）：去抖后算一次判重，结果渲染进 dupHostEl。
	// 用 seq 丢弃过期结果 —— 用户连点日期时，先发出的读盘可能后回来。
	private dupHostEl: HTMLElement | null = null;
	private dupTimer: ReturnType<typeof setTimeout> | null = null;
	private dupSeq = 0;
	// 底栏实时摘要（P4）：区间/状态一改就跟着变，省得用户回头核对。
	private summaryEl: HTMLElement | null = null;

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
		const s = this.plugin.settings;
		const last = this.plugin.exportHistory.getAll()[0];
		const today = todayKey();
		if (this.preset?.from) this.from = this.preset.from;
		else if (!this.from) this.from = last?.from ?? `${today.slice(0, 7)}-01`;
		if (this.preset?.to) this.to = this.preset.to;
		else if (!this.to) this.to = last?.to ?? today;
		if (this.preset?.statuses) this.statuses = this.preset.statuses;

		const body = this.buildShell("按区间导出", "file-export", { size: "lg" });
		body.addClass("vc-xrange");

		body.createDiv({
			cls: "vc-xrange-lead",
			text: "手动指定一段历史导出。日常增量请用暂存区的「导出增量」。",
		});

		// ── 卡 1：时间区间 ──────────────────────────────────────────
		const rangeBody = buildSectionCard(body, {
			title: "时间区间",
			icon: "calendar-range",
			badge: last ? `上次 ${last.from} → ${last.to}` : undefined,
		});

		const rangeRow = rangeBody.createDiv({ cls: "vc-xrange-dates" });
		const mkDate = (label: string, value: string, onPick: (v: string) => void) => {
			const field = rangeRow.createDiv({ cls: "vc-xrange-field" });
			field.createSpan({ cls: "vc-xrange-field-label", text: label });
			const input = field.createEl("input", { type: "date", value });
			input.addClass("vc-xrange-field-input");
			input.addEventListener("change", () => onPick(input.value));
		};
		mkDate("起", this.from, (v) => {
			this.from = v;
			this.afterChange();
		});
		rangeRow.createSpan({ cls: "vc-xrange-arrow", text: "→" });
		mkDate("止", this.to, (v) => {
			this.to = v;
			this.afterChange();
		});

		// 快捷区间：只有存在上次记录时才有意义，做成轻量文字按钮而不是第二个主按钮
		if (last) {
			const quick = rangeBody.createDiv({ cls: "vc-xrange-quick" });
			const reuse = quick.createEl("button", { cls: "vc-xrange-quick-btn", text: "沿用上次区间" });
			reuse.addEventListener("click", () => {
				this.from = last.from;
				this.to = last.to;
				this.onOpen();
			});
			const inc = nextDay(last.to);
			if (inc <= today) {
				const b = quick.createEl("button", { cls: "vc-xrange-quick-btn", text: "上次之后（增量）" });
				b.addEventListener("click", () => {
					this.from = inc;
					this.to = today;
					this.onOpen();
				});
			}
		}

		// 重复导出预警（T7）：与「这份区间是否重复」直接相关，落在区间卡内、紧贴日期。
		// 无预警时为空 div，靠 CSS `:empty` 不占位。
		this.dupHostEl = rangeBody.createDiv({ cls: "vc-export-dup" });

		// ── 卡 2：纳入范围 ──────────────────────────────────────────
		const scopeBody = buildSectionCard(body, {
			title: "纳入范围",
			icon: "filter",
			badge: "按状态筛选",
		});
		const chips = scopeBody.createDiv({ cls: "vc-xrange-chips" });
		for (const it of STATUS_ITEMS) {
			const lab = chips.createEl("label", { cls: "vc-xrange-chip" });
			const cb = lab.createEl("input", { type: "checkbox" });
			cb.checked = this.statuses.includes(it.key);
			lab.toggleClass("is-on", cb.checked);
			lab.createSpan({ cls: "vc-xrange-chip-text", text: it.label });
			cb.addEventListener("change", () => {
				if (cb.checked) {
					if (!this.statuses.includes(it.key)) this.statuses.push(it.key);
				} else {
					this.statuses = this.statuses.filter((x) => x !== it.key);
				}
				lab.toggleClass("is-on", cb.checked);
				// 状态过滤会改变「纳入哪些文件」，判重结果随之变
				this.afterChange();
			});
		}
		scopeBody.createDiv({
			cls: "vc-xrange-hint",
			text: "至少保留一种；文件路径/标签的筛选沿用插件设置里的包含规则。",
		});

		// ── 卡 3：导出格式 ──────────────────────────────────────────
		const fmtBody = buildSectionCard(body, {
			title: "导出格式",
			icon: "file-output",
			badge: "点即导出",
		});
		const grid = fmtBody.createDiv({ cls: "vc-xrange-fmt-grid" });
		const mk = (item: (typeof FORMAT_ITEMS)[number], fn: () => Promise<void>) => {
			const b = grid.createEl("button", { cls: "vc-xrange-fmt" });
			const ico = b.createSpan({ cls: "vc-xrange-fmt-icon" });
			setIcon(ico, item.icon);
			const text = b.createDiv({ cls: "vc-xrange-fmt-text" });
			text.createSpan({ cls: "vc-xrange-fmt-name", text: item.label });
			text.createSpan({ cls: "vc-xrange-fmt-desc", text: item.desc });
			b.addEventListener("click", async () => {
				if (this.statuses.length === 0) {
					new Notice("更好的仓库：请至少选择一种状态");
					return;
				}
				const ok = await confirmExport(this.app, buildRangeExportPreview({
					format: item.format,
					from: String(this.from),
					to: String(this.to),
					statuses: this.statuses.map((k) => STATUS_ITEMS.find((it) => it.key === k)?.label ?? k),
					exportDir: this.plugin.settings.exportDir,
					formatLabel: item.label,
				}));
				if (!ok) return;
				b.disabled = true;
				b.addClass("is-busy");
				const nameEl = b.querySelector(".vc-xrange-fmt-name");
				const orig = nameEl?.textContent ?? item.label;
				if (nameEl) nameEl.textContent = "导出中…";
				try {
					await fn();
					new Notice("已导出 · 暂存区基线不变（仅记入导出历史）");
				} catch (e) {
					new Notice("导出失败：" + (e instanceof Error ? e.message : String(e)));
				} finally {
					b.disabled = false;
					b.removeClass("is-busy");
					if (nameEl) nameEl.textContent = orig;
				}
			});
		};

		mk(FORMAT_ITEMS[0], async () => {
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
		mk(FORMAT_ITEMS[1], async () =>
			exportMonthMarkdown(
				this.src,
				this.plugin.store.getState(),
				this.app,
				this.plugin.settings.exportDir,
				this.onExported,
			),
		);
		mk(FORMAT_ITEMS[2], () => exportRangeCSV(this.app, this.src, this.rangeOpts()));
		mk(FORMAT_ITEMS[3], () => exportRangeJSON(this.app, this.src, this.rangeOpts()));
		mk(FORMAT_ITEMS[4], () => exportChangelogHTML(this.app, this.src, this.rangeOpts()));
		mk(FORMAT_ITEMS[5], () => exportStreakICS(this.app, this.src, this.rangeOpts()));

		body.createDiv({
			cls: "vc-xrange-foot-note",
			text: "Markdown 按「起」所在月份生成年报；按区间导出不会改动暂存区基线。",
		});

		// ── 底栏：左摘要 / 右关闭 ───────────────────────────────────
		this.summaryEl = this.footEl.createSpan({ cls: "vc-xrange-summary" });
		this.footEl.style.setProperty("justify-content", "space-between");
		const closeBtn = this.footEl.createEl("button", { text: "关闭" });
		closeBtn.addEventListener("click", () => this.close());
		this.renderSummary();

		// 打开即算一次（去抖）：多数情况下用户就是想确认「上次导出之后有没有新内容」
		this.scheduleDupCheck();
	}

	onClose(): void {
		if (this.dupTimer !== null) {
			clearTimeout(this.dupTimer);
			this.dupTimer = null;
		}
		this.dupHostEl = null;
		this.summaryEl = null;
		this.contentEl.empty();
	}

	/** 日期/状态变了：底栏摘要与判重一起跟进（判重自己会去抖）。 */
	private afterChange(): void {
		this.renderSummary();
		this.scheduleDupCheck();
	}

	/** 底栏摘要：把「你刚才选了啥」写回来，省一次回溯。 */
	private renderSummary(): void {
		const el = this.summaryEl;
		if (!el) return;
		const names = STATUS_ITEMS.filter((it) => this.statuses.includes(it.key)).map((it) => it.label);
		el.setText(`${this.from} → ${this.to} · ${names.length ? names.join("/") : "未选状态"}`);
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
