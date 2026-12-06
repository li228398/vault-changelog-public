// 批量切换阅读状态：把所选范围（当前文件夹 / 整库）下的 .md 笔记统一设为
// 在读 / 已读 / 未读。已为目标状态的笔记会被跳过（避免重复写入与编年史噪声）。
// 写入走 setReadingStatus（processFrontMatter 安全写 + 编年史落盘迁移记录）。
import { Modal, Notice, TFile } from "obsidian";
import type VaultChangelog from "../main";
import {
	setReadingStatus,
	getReadingStatus,
	READING_STATUSES,
	type ReadingStatus,
} from "../reading-status";
import { ModalShell } from "./modal-shell";
import { confirmAction } from "./confirm";
import { swallow } from '../core/swallow'

type Scope = "folder" | "vault";

export class BatchReadingStatusModal extends ModalShell {
	private target: ReadingStatus = "在读";
	private batchScope: Scope = "folder";

	constructor(private plugin: VaultChangelog) {
		super(plugin.app);
	}

	onOpen(): void {
		this.render();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private render(): void {
		// P3（2026-12-05）：原本自己搭了一整套壳（padding 0 + 自建 head + 自建 ✕ + 92vw 定宽），
		// 与其它 54 个模态的抬头/底栏/滚动规则都不一致；改走 ModalShell。
		const body = this.buildShell("批量切换阅读状态", "book-marked", { size: "md" });
		body.addClass("vc-brs");

		// 目标状态
		body.createEl("div", { cls: "vc-brs-label", text: "目标阅读状态" });
		const statusSel = body.createEl("select", { cls: "dropdown vc-brs-sel" });
		for (const s of READING_STATUSES) {
			const opt = statusSel.createEl("option");
			opt.value = s;
			opt.textContent = s;
			if (s === this.target) opt.selected = true;
		}
		statusSel.addEventListener("change", () => {
			this.target = statusSel.value as ReadingStatus;
		});

		// 范围
		body.createEl("div", { cls: "vc-brs-label", text: "作用范围" });
		const scopeSel = body.createEl("select", { cls: "dropdown vc-brs-sel" });
		const scopeOpts: Array<[Scope, string]> = [
			["folder", "当前文件夹（不含子文件夹）"],
			["vault", "整个仓库"],
		];
		for (const [v, label] of scopeOpts) {
			const opt = scopeSel.createEl("option");
			opt.value = v;
			opt.textContent = label;
			if (v === this.batchScope) opt.selected = true;
		}
		scopeSel.addEventListener("change", () => {
			this.batchScope = scopeSel.value as Scope;
		});

		body.createDiv({
			cls: "vc-brs-hint",
			text: "将把范围内全部 .md 笔记设为目标状态。已是该状态的会被跳过（不计改动）。整库范围执行前会二次确认。",
		});

		this.footEl.createEl("button", { text: "取消" }).addEventListener("click", () => this.close());
		const run = this.footEl.createEl("button", { text: "执行", cls: "mod-cta" });
		run.addEventListener("click", () => void this.execute());
	}

	private async execute(): Promise<void> {
		const app = this.plugin.app;
		let files: TFile[];
		if (this.batchScope === "vault") {
			files = app.vault.getMarkdownFiles();
			const ok = await confirmAction(app, `将对整个仓库 ${files.length} 篇笔记执行。\n已为「${this.target}」的会被跳过。\n确定继续？`, {
				title: "批量切换阅读状态",
				confirmText: "执行",
				cancelText: "取消",
			});
			if (!ok) return;
		} else {
			const active = app.workspace.getActiveFile();
			if (!active || !active.parent) {
				new Notice("请先打开一个笔记以定位「当前文件夹」范围。");
				return;
			}
			const folder = active.parent.path;
			files = app.vault.getMarkdownFiles().filter((f) => f.parent?.path === folder);
			if (files.length === 0) {
				new Notice(`「${folder}」下没有 .md 笔记。`);
				return;
			}
		}

		let changed = 0;
		let skipped = 0;
		let failed = 0;
		for (const f of files) {
			let cur: ReadingStatus = "未读";
			try {
				cur = getReadingStatus(app, f);
			} catch (e) {
			  /* ignore：缓存未就绪时按未读处理，仍会写入目标状态 */
			  swallow('ui/batch-reading-status-modal:silent', e)
			}
			if (cur === this.target) {
				skipped++;
				continue;
			}
			// 单篇失败（文件被占用/同步工具改动）不再中断整批，汇总到结尾提示。
			try {
				await setReadingStatus(app, f, this.target, { notifyOnFail: false });
				changed++;
			} catch {
				failed++;
			}
		}
		new Notice(
			`批量阅读状态：已将 ${changed} 篇设为「${this.target}」，跳过 ${skipped} 篇（已是该状态）` +
				(failed ? `，失败 ${failed} 篇（写入失败，详见控制台）` : "") +
				`。`,
			6000,
		);
		this.close();
	}
}
