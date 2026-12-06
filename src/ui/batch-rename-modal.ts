// 「批量重命名」模态（2026-10-23）：卡片工作台选中多篇 → 一次改标题。
//
// 三条设计约束：
//  ① 编号前缀归整理台管，这里只动**标题文字**（前缀/后缀/查找替换），不碰序号；
//  ② 执行走 `applyOrganize`（kind=rename）→ 自动更新双链 + 一条「撤销整理」记录；
//  ③ 计划计算是纯函数 `planBatchRename`（core/card-nav），本文件只做交互与预览。
import { Modal, Notice, TFile } from "obsidian";
import type VaultChangelog from "../main";
import { applyOrganize, type OrganizePlan } from "../commands/auto-organize";
import {
	planBatchRename,
	type BatchRenameMode,
	type BatchRenameInput,
} from "../core/card-nav";
import { injectVcFeatureStyles } from "./components";
import { ModalShell } from "./modal-shell";

export class BatchRenameModal extends ModalShell {
	private aInput!: HTMLInputElement;
	private bInput!: HTMLInputElement;
	private modeSel!: HTMLSelectElement;
	private previewEl!: HTMLElement;
	private bRow!: HTMLElement;
	private goBtn!: HTMLButtonElement;

	constructor(
		private plugin: VaultChangelog,
		private files: TFile[],
	) {
		super(plugin.app);
	}

	async onOpen(): Promise<void> {
		injectVcFeatureStyles();
		// P3（2026-12-05）：裸 Modal 收进外壳——标题进栏、执行/取消进底栏
		const contentEl = this.buildShell(`批量重命名（${this.files.length} 篇）`, "text-cursor-input", { size: "md" });
		contentEl.addClass("vc-sm");
		contentEl.createDiv({
			cls: "vc-sm-hint",
			text: "只改标题文字，不碰编号前缀；执行后可用命令面板「撤销整理」还原，双链会自动更新。",
		});

		const modeRow = contentEl.createDiv({ cls: "vc-sm-row" });
		this.modeSel = modeRow.createEl("select", { cls: "vc-ref-mode" }) as HTMLSelectElement;
		const opt = (v: BatchRenameMode, t: string): void => {
			const o = this.modeSel.createEl("option", { value: v, text: t });
			o.selected = v === "prefix";
		};
		opt("prefix", "加前缀");
		opt("suffix", "加后缀");
		opt("replace", "查找替换");

		this.aInput = contentEl.createEl("input", {
			cls: "vc-sm-input",
			type: "text",
			placeholder: "前缀文字",
		}) as HTMLInputElement;
		this.bRow = contentEl.createDiv({ cls: "vc-sm-row" });
		this.bInput = this.bRow.createEl("input", {
			cls: "vc-sm-input",
			type: "text",
			placeholder: "替换为",
		}) as HTMLInputElement;

		this.previewEl = contentEl.createDiv({ cls: "vc-sm-outline" });

		const actions = this.footEl;
		actions.addClass("vc-sm-actions");
		this.goBtn = actions.createEl("button", {
			cls: "vc-sm-jump-outline",
			text: "执行",
		}) as HTMLButtonElement;
		this.goBtn.addEventListener("click", () => void this.submit());
		actions.createEl("button", { text: "取消" }).addEventListener("click", () => this.close());

		for (const el of [this.modeSel, this.aInput, this.bInput]) {
			el.addEventListener("input", () => this.refresh());
			el.addEventListener("change", () => this.refresh());
		}
		this.refresh();
		window.setTimeout(() => this.aInput.focus(), 30);
	}

	onClose(): void {
		this.contentEl.empty();
		this.contentEl.removeClass("vc-sm");
	}

	/** 当前模式下的改名计划（不写盘）。 */
	private plan(): Array<{ from: string; to: string }> {
		const mode = this.modeSel.value as BatchRenameMode;
		const inputs: BatchRenameInput[] = this.files.map((f) => ({
			path: f.path,
			base: f.basename,
			ext: f.extension ? `.${f.extension}` : "",
		}));
		return planBatchRename(
			inputs,
			mode,
			this.aInput.value,
			this.bInput.value,
			(p) => !!this.app.vault.getAbstractFileByPath(p),
		);
	}

	private refresh(): void {
		const mode = this.modeSel.value as BatchRenameMode;
		this.bRow.style.display = mode === "replace" ? "flex" : "none";
		this.aInput.placeholder =
			mode === "replace" ? "查找（标题内文字）" : mode === "prefix" ? "前缀文字" : "后缀文字";
		const plan = this.plan();
		this.previewEl.empty();
		this.previewEl.createDiv({
			cls: "vc-sm-section",
			text: `将改名 ${plan.length} / ${this.files.length} 篇`,
		});
		if (plan.length === 0) {
			this.previewEl.createDiv({
				cls: "vc-sm-hint",
				text: "没有需要改动的项（检查输入，或结果与现名相同/含非法字符）。",
			});
		}
		for (const s of plan.slice(0, 10)) {
			const row = this.previewEl.createDiv({ cls: "vc-sm-outline-row" });
			row.createSpan({ cls: "vc-sm-outline-text", text: `${s.from} → ${s.to}` });
		}
		if (plan.length > 10) {
			this.previewEl.createDiv({ cls: "vc-sm-hint", text: `…等 ${plan.length} 篇` });
		}
		this.goBtn.disabled = plan.length === 0;
	}

	private async submit(): Promise<void> {
		const plan = this.plan();
		if (plan.length === 0) return;
		const steps = plan.map((s) => ({
			kind: "rename" as const,
			from: s.from,
			to: s.to,
			isFile: true,
		}));
		const orgPlan: OrganizePlan = {
			steps,
			createFolders: [],
			classifySkipped: [],
			numberingSkipped: [],
			badRules: [],
			stats: { moved: 0, renamed: steps.length, toCreate: 0 },
		};
		try {
			const rec = await applyOrganize(this.app, orgPlan, `批量重命名 ${steps.length} 篇`);
			this.plugin.lastOrganizeRecord = rec;
			new Notice(
				`已重命名 ${rec.applied.length} 篇${rec.failed.length ? `，失败 ${rec.failed.length} 篇` : ""}（可用「撤销整理」还原）`,
			);
		} catch (e) {
			new Notice("批量重命名失败：" + (e instanceof Error ? e.message : String(e)));
			return;
		}
		this.close();
	}
}
