import { setEmojiIcon } from "./emoji-icon-map";
// 旬报模态页：以上/中/下旬为单位，用本地变动记录生成一份「变动小结」。
// 复用 daily-report.ts 的 buildPeriodReport（同构 DailyReport），渲染/复制/存笔记与日报一致。

import { App, Modal, Notice, TFile, TFolder, normalizePath, setIcon } from "obsidian";
import type VaultChangelog from "../main";
import type { ChangeSource, FileChange } from "../models";
import type { ChangelogEvent } from "../events";
import { buildPeriodReport, reportToMarkdown, periodRange, periodKindOf, type DailyReport, type PeriodKind } from "./daily-report";
import { DailyReportModal } from "./daily-report-modal";
import { ModalShell } from "./modal-shell";

/** 旬报笔记保存目录（vault 内）。 */
const PERIOD_REPORT_DIR = "变动旬报";

const KIND_LABEL: Record<PeriodKind, string> = { early: "上旬", mid: "中旬", late: "下旬" };

export class PeriodReportModal extends ModalShell {
	private plugin: VaultChangelog;
	private anchor: string;
	private kind: PeriodKind;
	private report: DailyReport | null = null;
	/** 防止快速切换时旧请求覆盖新结果 */
	private seq = 0;

	constructor(app: App, plugin: VaultChangelog, anchor?: string) {
		super(app);
		this.plugin = plugin;
		this.anchor = anchor ?? new Date().toISOString().slice(0, 10);
		this.kind = periodKindOf(this.anchor);
	}

	private get src(): ChangeSource | null {
		return this.plugin.changeSource;
	}

	onOpen(): void {
		const body = this.buildShell("变动旬报", "calendar-range");
		this.modalEl.addClass("vc-report-modal");

		// —— 顶栏：旬切换 ——
		const head = body.createDiv({ cls: "vc-report-head" });
		const prev = head.createEl("button", { cls: "vc-report-nav" });
		setIcon(prev, "chevron-left");
		prev.setAttribute("aria-label", "上一旬");
		prev.addEventListener("click", () => this.shiftKind(-1));

		const seg = head.createDiv({ cls: "vc-report-seg" });
		(["early", "mid", "late"] as PeriodKind[]).forEach((k) => {
			const b = seg.createEl("button", {
				cls: "vc-report-seg-btn" + (k === this.kind ? " is-active" : ""),
				text: KIND_LABEL[k],
			});
			b.addEventListener("click", () => {
				this.kind = k;
				void this.refresh();
			});
		});

		const next = head.createEl("button", { cls: "vc-report-nav" });
		setIcon(next, "chevron-right");
		next.setAttribute("aria-label", "下一旬");
		next.addEventListener("click", () => this.shiftKind(1));

		const todayBtn = head.createEl("button", { cls: "vc-report-nav vc-report-today", text: "本旬" });
		todayBtn.addEventListener("click", () => {
			this.anchor = new Date().toISOString().slice(0, 10);
			this.kind = periodKindOf(this.anchor);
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

	/** 切换旬（早→中→晚→下月早…） */
	private shiftKind(delta: number): void {
		const order: PeriodKind[] = ["early", "mid", "late"];
		const ym = this.anchor.slice(0, 7);
		const [y, m] = ym.split("-").map(Number);
		let idx = order.indexOf(this.kind);
		let newM = m;
		let newY = y;
		idx += delta;
		while (idx < 0) {
			idx += 3;
			newM -= 1;
			if (newM < 1) {
				newM = 12;
				newY -= 1;
			}
		}
		while (idx > 2) {
			idx -= 3;
			newM += 1;
			if (newM > 12) {
				newM = 1;
				newY += 1;
			}
		}
		this.kind = order[idx];
		this.anchor = `${newY}-${String(newM).padStart(2, "0")}-15`;
		void this.refresh();
	}

	private async refresh(): Promise<void> {
		const my = ++this.seq;
		this.bodyEl.empty();
		const r = periodRange(this.anchor.slice(0, 7), this.kind);
		this.setShellTitle(`${r.label}（${r.from} ~ ${r.to}）`);
		this.bodyEl.createDiv({ cls: "vc-report-loading", text: "正在整理这一旬的变动…" });

		const src = this.src;
		if (!src) {
			this.bodyEl.empty();
			this.bodyEl.createDiv({ cls: "vc-report-loading", text: "后端未就绪，稍后再试。" });
			return;
		}

		let monthChanges: FileChange[] = [];
		let events: ChangelogEvent[] = [];
		try {
			monthChanges = await src.getFileChanges({ month: this.anchor.slice(0, 7) });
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

		this.report = buildPeriodReport({
			anchor: this.anchor,
			kind: this.kind,
			monthChanges,
			events,
		});
		this.renderReport(this.report);
		this.renderDecadeCalendar();
	}

	/**
	 * 旬内日历热力图：以当前 kind(上/中/下旬) 为窗口取 10 天，每格显示日号，
	 * 有变动的天按当日变动量上热力色，点击弹出该日「变动日报」。
	 */
	private renderDecadeCalendar(): void {
		const [y, m] = this.anchor.slice(0, 7).split("-").map(Number);
		const deci = ["early", "mid", "late"].indexOf(this.kind);
		const cal = this.bodyEl.createDiv({ cls: "vc-decade-cal" });
		const title = cal.createDiv({ cls: "vc-decade-cal-title" });
		title.setText(`旬内日历 · ${KIND_LABEL[this.kind]}（点有变动的日期看当日日报）`);
		const grid = cal.createDiv({ cls: "vc-decade-cal-grid" });

		for (let i = 0; i < 10; i++) {
			const d = deci * 10 + i + 1;
			const dayStr = `${y}-${pad2(m)}-${pad2(d)}`;
			const cell = grid.createDiv({ cls: "vc-decade-cell" });
			cell.createSpan({ cls: "vc-decade-cell-d", text: String(d) });

			if (this.src) {
				void this.src.getFileChanges({ month: this.anchor.slice(0, 7) }).then((list) => {
					const total = list.filter((c) => (c.timestamp || "").startsWith(dayStr)).length;
					if (total > 0) {
						cell.addClass("vc-has-change");
						cell.setAttribute("data-level", String(heatLevel(total)));
						cell.setAttribute("aria-label", `${dayStr}：当日 ${total} 处变动`);
						cell.addEventListener("click", () => {
							new DailyReportModal(this.app, this.plugin, dayStr).open();
						});
					}
				});
			}
		}

}

	private renderReport(r: DailyReport): void {
		this.bodyEl.empty();
		this.bodyEl.createDiv({ cls: "vc-report-headline", text: r.headline });

		for (const s of r.sections) {
			const sec = this.bodyEl.createDiv({
				cls: "vc-report-sec" + (s.tone && s.tone !== "normal" ? ` is-${s.tone}` : ""),
			});
			const h = sec.createDiv({ cls: "vc-report-sec-head" });
			h.createSpan({ cls: "vc-report-sec-ico" }); setEmojiIcon(h.lastElementChild as HTMLElement, s.icon);
			h.createSpan({ cls: "vc-report-sec-title", text: s.title });
			const ul = sec.createEl("ul", { cls: "vc-report-list" });
			for (const line of s.lines) ul.createEl("li", { text: line });
		}
	}

	private async copyMarkdown(): Promise<void> {
		if (!this.report) return;
		const md = reportToMarkdown(this.report);
		try {
			await navigator.clipboard.writeText(md);
			new Notice("Vault Changelog：旬报已复制为 Markdown");
		} catch {
			new Notice("Vault Changelog：复制失败，请手动选择文本");
		}
	}

	private async saveAsNote(): Promise<void> {
		if (!this.report) return;
		const md = reportToMarkdown(this.report);
		const dir = normalizePath(PERIOD_REPORT_DIR);
		const r = periodRange(this.anchor.slice(0, 7), this.kind);
		try {
			const existDir = this.app.vault.getAbstractFileByPath(dir);
			if (!(existDir instanceof TFolder)) {
				await this.app.vault.createFolder(dir);
			}
			const path = normalizePath(`${dir}/${this.anchor.slice(0, 7)} ${r.label} 变动旬报.md`);
			const exist = this.app.vault.getAbstractFileByPath(path);
			if (exist instanceof TFile) {
				await this.app.vault.modify(exist, md);
				new Notice(`Vault Changelog：已更新 ${path}`);
				await this.app.workspace.getLeaf(true).openFile(exist);
			} else {
				const file = await this.app.vault.create(path, md);
				new Notice(`Vault Changelog：已保存 ${path}`);
				await this.app.workspace.getLeaf(true).openFile(file);
			}
			this.close();
		} catch (e) {
			new Notice("Vault Changelog：保存失败 - " + (e instanceof Error ? e.message : String(e)));
		}
	}
}

function pad2(n: number): string {
	return n < 10 ? "0" + n : String(n);
}

/** 把变动量映射成 1–4 共四级热力强度（供 data-level 取色）。 */
function heatLevel(total: number): number {
	if (total >= 20) return 4;
	if (total >= 8) return 3;
	if (total >= 3) return 2;
	return 1;
}
