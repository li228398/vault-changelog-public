// 日报模态页：选一天，用人话讲清「这一天发生了什么、变动了什么」。
// 文本全部由 daily-report.ts 的纯规则模板生成（不含 AI），数据取自本地变动记录。

import { App, setIcon } from "obsidian";
import type VaultChangelog from "../main";
import type { ChangeSource, FileChange } from "../models";
import type { ChangelogEvent } from "../events";
import { shiftMonth } from "./loader";
import { dateKey } from "../utils/date";
import { buildDailyReport, type DailyReport } from "./daily-report";
import { copyReportMarkdown, renderReportInto, saveReportAsNote } from "./daily-report-render";
import { ModalShell } from "./modal-shell";

export class DailyReportModal extends ModalShell {
	private plugin: VaultChangelog;
	private date: string;
	private report: DailyReport | null = null;
	private dateInput!: HTMLInputElement;
	/** 防止快速切日期时旧请求覆盖新结果 */
	private seq = 0;

	constructor(app: App, plugin: VaultChangelog, date?: string) {
		super(app);
		this.plugin = plugin;
		this.date = date ?? dateKey(new Date());
	}

	private get src(): ChangeSource | null {
		return this.plugin.changeSource;
	}

	onOpen(): void {
		const body = this.buildShell("变动日报", "calendar");
		this.modalEl.addClass("vc-report-modal");

		// —— 顶栏：日期切换 ——
		const head = body.createDiv({ cls: "vc-report-head" });
		const prev = head.createEl("button", { cls: "vc-report-nav" });
		setIcon(prev, "chevron-left");
		prev.setAttribute("aria-label", "前一天");
		prev.addEventListener("click", () => this.go(-1));

		this.dateInput = head.createEl("input", { type: "date", cls: "vc-report-date" });
		this.dateInput.value = this.date;
		this.dateInput.addEventListener("change", () => {
			if (this.dateInput.value) {
				this.date = this.dateInput.value;
				void this.refresh();
			}
		});

		const next = head.createEl("button", { cls: "vc-report-nav" });
		setIcon(next, "chevron-right");
		next.setAttribute("aria-label", "后一天");
		next.addEventListener("click", () => this.go(1));

		const todayBtn = head.createEl("button", { cls: "vc-report-nav vc-report-today", text: "今天" });
		todayBtn.addEventListener("click", () => {
			this.date = dateKey(new Date());
			this.dateInput.value = this.date;
			void this.refresh();
		});

		this.bodyEl = body.createDiv({ cls: "vc-report-body" });

		// —— 底部动作 ——
		const copyBtn = document.createElement("button");
		copyBtn.className = "vc-tool-btn";
		copyBtn.textContent = "复制 Markdown";
		copyBtn.addEventListener("click", () => void this.copyMarkdown());
		this.footEl.appendChild(copyBtn);
		const saveBtn = document.createElement("button");
		saveBtn.className = "vc-tool-btn";
		saveBtn.textContent = "保存为笔记";
		saveBtn.title = "文本由本地变动记录按规则生成，不经过任何 AI";
		saveBtn.addEventListener("click", () => void this.saveAsNote());
		this.footEl.appendChild(saveBtn);

		void this.refresh();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private go(delta: number): void {
		const d = new Date(this.date + "T00:00:00");
		d.setDate(d.getDate() + delta);
		this.date = dateKey(d);
		this.dateInput.value = this.date;
		void this.refresh();
	}

	private async refresh(): Promise<void> {
		const my = ++this.seq;
		this.bodyEl.empty();
		this.setShellTitle(this.date);
		this.bodyEl.createDiv({ cls: "vc-report-loading", text: "正在整理这一天的变动…" });

		const src = this.src;
		if (!src) {
			this.bodyEl.empty();
			this.bodyEl.createDiv({ cls: "vc-report-loading", text: "后端未就绪，稍后再试。" });
			return;
		}

		const month = this.date.slice(0, 7);
		let monthChanges: FileChange[] = [];
		let prevChanges: FileChange[] = [];
		let events: ChangelogEvent[] = [];
		try {
			monthChanges = await src.getFileChanges({ month });
			prevChanges = await src.getFileChanges({ month: shiftMonth(month, -1) });
			events = await this.plugin.events.load();
		} catch (e) {
			if (my !== this.seq) return;
			this.bodyEl.empty();
			this.bodyEl.createDiv({
				cls: "vc-report-loading",
				text: "读取变动记录失败：" + (e instanceof Error ? e.message : String(e)),
			});
			return;
		}
		if (my !== this.seq) return;

		this.report = buildDailyReport({
			date: this.date,
			monthChanges,
			prevChanges,
			events,
		});
		this.renderReport(this.report);
	}

	private renderReport(r: DailyReport): void {
		this.setShellTitle(`${this.date} · ${r.title}`);
		renderReportInto(this.bodyEl, r);
	}

	private async copyMarkdown(): Promise<void> {
		if (!this.report) return;
		await copyReportMarkdown(this.report);
	}

	private async saveAsNote(): Promise<void> {
		if (!this.report) return;
		const file = await saveReportAsNote(this.app, this.report, this.date, true);
		if (file) this.close();
	}
}
