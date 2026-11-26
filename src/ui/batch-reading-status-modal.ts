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
import { confirmAction } from "./confirm";
import { swallow } from '../core/swallow'

type Scope = "folder" | "vault";

const MOSS = "var(--vc-moss)";

export class BatchReadingStatusModal extends Modal {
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
		const { contentEl } = this;
		contentEl.empty();
		contentEl.style.setProperty("padding", "0");
		// P0（2026-11-14）：shell 内 body 是唯一滚动体，外层不能同时 auto。
		contentEl.style.setProperty("overflow", "hidden");

		const shell = contentEl.createDiv();
		shell.style.setProperty("display", "flex");
		shell.style.setProperty("flex-direction", "column");
		shell.style.setProperty("max-height", "84vh");
		shell.style.setProperty("width", "92vw");
		shell.style.setProperty("max-width", "480px");
		shell.style.setProperty("border-radius", "12px", "important");
		shell.style.setProperty("overflow", "hidden");
		shell.style.setProperty("background", "var(--background-primary)", "important");
		shell.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");

		const head = shell.createDiv();
		head.style.setProperty("display", "flex");
		head.style.setProperty("align-items", "center");
		head.style.setProperty("gap", "8px");
		head.style.setProperty("padding", "12px 16px");
		head.style.setProperty("background", `color-mix(in srgb, ${MOSS} 16%, var(--background-primary))`, "important");
		head.style.setProperty("border-bottom", "1px solid var(--background-modifier-border)", "important");
		const title = head.createSpan();
		title.textContent = "批量切换阅读状态";
		title.style.setProperty("font-weight", "700", "important");
		title.style.setProperty("font-size", "15px", "important");
		title.style.setProperty("flex", "1");
		title.style.setProperty("color", "var(--text-normal)", "important");
		const close = head.createEl("button");
		close.textContent = "✕";
		close.style.setProperty("background", "transparent", "important");
		close.style.setProperty("border", "none", "important");
		close.style.setProperty("color", "var(--text-muted)", "important");
		close.style.setProperty("cursor", "pointer", "important");
		close.addEventListener("click", () => this.close());

		const body = shell.createDiv();
		body.style.setProperty("padding", "16px");
		body.style.setProperty("overflow-y", "auto", "important");
		body.style.setProperty("flex", "1");

		// 目标状态
		body.createSpan().textContent = "目标阅读状态";
		const statusSel = body.createEl("select");
		statusSel.style.setProperty("width", "100%", "important");
		statusSel.style.setProperty("margin", "6px 0 14px");
		statusSel.style.setProperty("padding", "6px");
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
		body.createSpan().textContent = "作用范围";
		const scopeSel = body.createEl("select");
		scopeSel.style.setProperty("width", "100%", "important");
		scopeSel.style.setProperty("margin", "6px 0 14px");
		scopeSel.style.setProperty("padding", "6px");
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

		const hint = body.createDiv();
		hint.textContent =
			"将把范围内全部 .md 笔记设为目标状态。已是该状态的会被跳过（不计改动）。整库范围执行前会二次确认。";
		hint.style.setProperty("font-size", "12px", "important");
		hint.style.setProperty("opacity", "0.75", "important");
		hint.style.setProperty("line-height", "1.5", "important");
		hint.style.setProperty("margin-bottom", "16px");

		const run = body.createEl("button");
		run.textContent = "执行";
		run.style.setProperty("width", "100%", "important");
		run.style.setProperty("padding", "10px");
		run.style.setProperty("border-radius", "8px", "important");
		run.style.setProperty("border", "none", "important");
		run.style.setProperty("background", MOSS, "important");
		run.style.setProperty("color", "var(--text-on-accent, #fff)", "important");
		run.style.setProperty("font-weight", "600", "important");
		run.style.setProperty("cursor", "pointer", "important");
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
