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
import { ModalShell } from "./modal-shell";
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

export class ImportantDatesModal extends ModalShell {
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
		// P8（2026-12-05）：收进外壳。原来自建 h3 + 自建底栏 div，列表与按钮挤在同一列。
		const body = this.buildShell("重要日期备注", "calendar-heart", { size: "md" });
		body.addClass("vc-impdates");
		this.modalEl.addClass("vc-impdates-modal");

		const hint = body.createEl("p", { cls: "vc-impdates-hint" });
		hint.textContent =
			"备注一段日期（起/止）。缺省「止」= 该日期起之后全部命中。命中文件在「按日期」树里加彩色竖条；" +
			"此处显示这批文件的活跃度（总/活，近 90 天内有修改 = 活跃）。";

		const list = body.createDiv({ cls: "vc-impdates-list" });
		this.renderList(list);

		// 新增放进列表末尾（跟着内容走），不再在底栏和"保存"抢位置
		const add = body.createEl("button", { text: "＋ 新增一条", cls: "vc-impdates-add" });
		add.addEventListener("click", () => {
			this.rows.push({ id: newId(), label: "", start: "", end: "" });
			this.renderList(list);
		});

		const cancel = this.footEl.createEl("button", { text: "取消" });
		cancel.addEventListener("click", () => this.close());
		const save = this.footEl.createEl("button", { text: "保存", cls: "mod-cta" });
		save.addEventListener("click", () => void this.save());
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

			// P8：删除按钮不再靠内联 vis() 硬写样式，收进 .vc-impdates-del（见 styles.css）
			const del = card.createEl("button", { text: "删除", cls: "vc-impdates-del" });
			del.setAttribute("aria-label", `删除备注 ${r.label || "（未命名）"}`);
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
