/**
 * 重要日期备注管理弹窗。
 *
 * 入口：暂存区「按日期」树顶部的「重要日期」按钮。
 * 能力：增 / 改 / 删；每条实时显示对应批次文件的活跃度（总/活，近 90 天内有修改=活跃）。
 * 保存写回 settings.staging.importantDates 并刷新「按日期」树（竖条标记随之更新）。
 *
 * 复用纯函数：activityRatio（总/活）。
 */

import { Modal, App } from "obsidian";
import type VaultChangelog from "../main";
import type { ImportantDate } from "../settings";
import { activityRatio } from "./important-dates";
import { logError } from "./error-log-panel";

interface Row {
	id: string;
	label: string;
	start: string;
	end: string;
}

function newId(): string {
	return (
		globalThis.crypto?.randomUUID?.() ??
		`id-${Date.now()}-${Math.random().toString(36).slice(2)}`
	);
}

export class ImportantDatesModal extends Modal {
	private readonly plugin: VaultChangelog;
	private readonly activityOf: (d: ImportantDate) => { total: number; active: number };
	private readonly onSaved: () => void;
	private rows: Row[] = [];

	constructor(
		app: App,
		plugin: VaultChangelog,
		activityOf: (d: ImportantDate) => { total: number; active: number },
		onSaved: () => void,
	) {
		super(app);
		this.plugin = plugin;
		this.activityOf = activityOf;
		this.onSaved = onSaved;
		const cur = plugin.settings.staging?.importantDates ?? [];
		this.rows = cur.map((d) => ({ id: d.id, label: d.label, start: d.start, end: d.end ?? "" }));
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("vc-impdates");

		contentEl.createEl("h3", { text: "重要日期备注", cls: "vc-impdates-title" });
		const hint = contentEl.createEl("p", { cls: "vc-impdates-hint" });
		hint.textContent =
			"备注一段日期（起/止）。缺省「止」= 该日期起之后全部命中。命中文件在「按日期」树里加彩色竖条；" +
			"此处显示这批文件的活跃度（总/活，近 90 天内有修改 = 活跃）。";

		const list = contentEl.createDiv({ cls: "vc-impdates-list" });
		this.renderList(list);

		const add = contentEl.createEl("button", { text: "+ 新增一条", cls: "vc-impdates-add" });
		add.addEventListener("click", () => {
			this.rows.push({ id: newId(), label: "", start: "", end: "" });
			this.renderList(list);
		});

		const foot = contentEl.createDiv({ cls: "vc-impdates-foot" });
		const save = foot.createEl("button", { text: "保存", cls: "mod-cta" });
		save.addEventListener("click", () => void this.save());
		const cancel = foot.createEl("button", { text: "取消" });
		cancel.addEventListener("click", () => this.close());
	}

	private renderList(list: HTMLElement): void {
		list.empty();
		if (!this.rows.length) {
			list.createEl("p", { text: "还没有备注。点「+ 新增一条」开始。", cls: "vc-impdates-empty" });
			return;
		}
		for (const r of this.rows) {
			const card = list.createDiv({ cls: "vc-impdates-row" });

			const meta = card.createDiv({ cls: "vc-impdates-meta" });
			this.fillMeta(meta, r);

			const labelI = card.createEl("input", { type: "text", placeholder: "备注名（如：项目X启动）" });
			labelI.value = r.label;
			labelI.addEventListener("input", () => (r.label = labelI.value));

			const sI = card.createEl("input", { type: "date" });
			sI.value = r.start;
			sI.addEventListener("input", () => {
				r.start = sI.value;
				this.fillMeta(meta, r);
			});

			const eI = card.createEl("input", { type: "date" });
			eI.value = r.end;
			eI.addEventListener("input", () => {
				r.end = eI.value;
				this.fillMeta(meta, r);
			});

			const del = card.createEl("button", { text: "删除" });
			vis(del);
			del.addEventListener("click", () => {
				this.rows = this.rows.filter((x) => x.id !== r.id);
				this.renderList(list);
			});
		}
	}

	private fillMeta(meta: HTMLElement, r: Row): void {
		const act = this.activityOf({ id: r.id, label: r.label, start: r.start, end: r.end || undefined });
		const ratio = activityRatio(act.total, act.active);
		const ratioTxt =
			act.total === 0 ? "无文件" : ratio === Number.POSITIVE_INFINITY ? "∞" : ratio.toFixed(2);
		const range = r.end ? `${r.start} → ${r.end}` : r.start ? `${r.start} 起（之后全部）` : "（未填起）";
		meta.textContent = `${range} · 共 ${act.total} · 活跃 ${act.active} · 活跃度 ${ratioTxt}（总/活）`;
	}

	private async save(): Promise<void> {
		const out: ImportantDate[] = [];
		for (const r of this.rows) {
			if (!r.start) continue; // 缺起：丢弃
			if (r.end && r.end < r.start) continue; // 起>止：丢弃
			out.push({ id: r.id, label: r.label.trim(), start: r.start, end: r.end || undefined });
		}
		const s = this.plugin.settings;
		s.staging = { ...(s.staging ?? { summaryCollapsed: false, importantDates: [] }), importantDates: out };
		try {
			await this.plugin.saveSettings();
		} catch (e) {
			logError("[VaultChangelog] 保存重要日期失败", e instanceof Error ? e.message : String(e));
		}
		this.onSaved();
		this.close();
	}
}

/** 弹窗内按钮的基础视觉（透明描边，与侧栏折叠按钮一致）。 */
function vis(el: HTMLElement): void {
	el.style.setProperty("font-size", "12px");
	el.style.setProperty("padding", "2px 10px");
	el.style.setProperty("border-radius", "999px");
	el.style.setProperty("cursor", "pointer");
	el.style.setProperty("border", "1px solid var(--background-modifier-border)");
	el.style.setProperty("background", "transparent");
	el.style.setProperty("color", "var(--text-normal)");
}
