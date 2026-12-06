// 排版整理（轻量 Linter）模态：全库扫描 → 预览差异 → 一键修复（二次确认）。
//
// 与「笔记体检」的分工：体检修 PDF 复制带来的乱格式（空格 / 断行），
// 这里修结构层面的排版（属性块与标题之间、标题与正文之间、连续空行、文末换行、行尾空格）
// 并把文件修改时间写进属性。规则在「设置 → 排版整理」里逐条开关。
//
// 写回前一律先备份原文到导出目录，并记审计，可整批撤销。

import { App, Notice, TFile } from "obsidian";
import { ModalShell } from "./modal-shell";
import type VaultChangelog from "../main";
import { scanLintIssues, type LintScanItem } from "../core/linter";
import { applyLintBatch, lintIgnoreFolders, lintOptionsOf } from "../commands/linter";
import { DEFAULT_LINT_SETTINGS } from "../settings";

/** 预览上限：只列前 N 条，修复时处理全部。 */
const PREVIEW_MAX = 50;

const clip = (s: string, n = 60): string => {
	const t = String(s ?? "").replace(/\s+/g, " ").trim();
	return t.length > n ? `${t.slice(0, n)}…` : t;
};

export class LinterModal extends ModalShell {
	private items: LintScanItem[] = [];
	private fixed = new Set<string>();
	private busy = false;
	private armed = false;
	/** 扫描范围：全库 / 当前笔记。 */
	private scanScope: "all" | "current" = "all";
	/** 逐条修复模式。 */
	private eachMode = false;
	private statusEl!: HTMLDivElement;
	private listEl!: HTMLDivElement;
	private batchBtn!: HTMLButtonElement;
	private eachBtn!: HTMLButtonElement;

	constructor(app: App, private plugin: VaultChangelog) {
		super(app);
	}

	onOpen(): void {
		// P1（2026-12-05）：从裸 Modal 收进统一外壳——标题进标题栏、底栏固定、列表独立滚动
		const contentEl = this.buildShell("排版整理 · 空行与修改时间属性", "wand-2", { size: "lg" });
		contentEl.addClass("vc-nh");
		contentEl.createEl("p", {
			cls: "vc-nh-desc",
			text:
				"按设置里的规则扫描：补齐属性块 / 标题前后的空行、合并连续空行、规整文末换行、删除行尾空格，并把修改时间写进属性。修复前先把原文备份到导出目录，可整批撤销。",
		});

		const scopeRow = contentEl.createDiv({ cls: "vc-nh-scanrow" });
		scopeRow.createSpan({ text: "扫描范围：" });
		const mkScope = (v: "all" | "current", label: string): void => {
			const lab = scopeRow.createEl("label", { cls: "vc-nh-opt" });
			const inp = lab.createEl("input", { type: "radio" });
			inp.name = "vc-lint-scope";
			inp.checked = this.scanScope === v;
			inp.addEventListener("change", () => {
				if (inp.checked) this.scanScope = v;
			});
			lab.createSpan({ text: label });
		};
		mkScope("all", "全库");
		mkScope("current", "当前笔记");

		const cfg = this.plugin.settings.linter ?? DEFAULT_LINT_SETTINGS;
		const rules: string[] = [];
		if (cfg.writeModified) rules.push(`写入 ${cfg.propName || "修改"}（仅缺失时）`);
		if (cfg.writeCreated) rules.push(`写入 ${cfg.createdPropName || "创建"}（仅缺失时）`);
		if (cfg.blankAfterFrontmatter) rules.push("属性块后补空行");
		if (cfg.blankBeforeHeading) rules.push("标题前补空行");
		if (cfg.blankAfterHeading) rules.push("标题后补空行");
		if (cfg.collapseBlankLines) rules.push("合并连续空行");
		if (cfg.trailingNewline) rules.push("规整文末换行");
		if (cfg.trimTrailingSpaces) rules.push("删除行尾空格");

		const ruleRow = contentEl.createDiv({ cls: "vc-nh-opts" });
		const ruleLine = ruleRow.createDiv({ cls: "vc-nh-opt vc-nh-opt-sub" });
		ruleLine.setText(rules.length ? `生效规则：${rules.join(" / ")}` : "当前没有勾选任何规则，可在设置页「排版整理」里开启。");

		this.statusEl = contentEl.createDiv({ cls: "vc-nh-status" });
		this.listEl = contentEl.createDiv({ cls: "vc-nh-list" });

		const foot = this.footEl;
		foot.addClass("vc-nh-foot");
		const setBtn = foot.createEl("button", { text: "规则设置", cls: "vc-rp-shelf-btn" });
		setBtn.addEventListener("click", () => {
			this.close();
			this.plugin.openSettingsTab("linter");
		});
		this.batchBtn = foot.createEl("button", { text: "修复全部", cls: "mod-cta" });
		this.batchBtn.addEventListener("click", () => void this.fixAll());
		this.eachBtn = foot.createEl("button", { text: "逐条修复" });
		this.eachBtn.disabled = true;
		this.eachBtn.addEventListener("click", () => {
			this.eachMode = !this.eachMode;
			this.eachBtn.textContent = this.eachMode ? "返回总览" : "逐条修复";
			this.renderList();
		});

		this.setStatus("扫描中…");
		void this.scan();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private setStatus(text: string): void {
		this.statusEl.setText(text);
	}

	private pending(): number {
		return this.items.filter((i) => !this.fixed.has(i.path)).length;
	}

	private async scan(): Promise<void> {
		const cfg = this.plugin.settings.linter ?? DEFAULT_LINT_SETTINGS;
		let files: TFile[] | undefined;
		if (this.scanScope === "current") {
			const af = this.app.workspace.getActiveFile();
			if (!af) {
				this.setStatus("当前没有打开的笔记。请打开一篇，或把范围切回「全库」。");
				return;
			}
			files = [af];
		}
		try {
			const items = await scanLintIssues(
				this.app,
				{
					...lintOptionsOf(cfg),
					ignoreFolders: lintIgnoreFolders(cfg, this.plugin.settings.ignoreFolders),
				},
				(done, total) => this.setStatus(`扫描中… ${done}/${total}`),
				files,
			);
			this.items = items;
			this.setStatus(
				items.length
					? `发现 ${items.length} 篇需要整理。确认后点「修复全部」或「逐条修复」（会直接改写这些笔记，原文自动备份）。`
					: "没有需要整理的笔记（当前范围排版都符合规则）。",
			);
			this.batchBtn.disabled = items.length === 0;
			this.eachBtn.disabled = items.length === 0;
			this.renderList();
		} catch (e) {
			this.setStatus(`扫描失败：${String((e as Error)?.message ?? e)}`);
		}
	}

	private renderList(): void {
		this.listEl.empty();
		if (!this.items.length) return;
		for (const it of this.items.slice(0, PREVIEW_MAX)) {
			const d = this.listEl.createDiv({ cls: `vc-nh-item${this.fixed.has(it.path) ? " is-fixed" : ""}` });
			const head = d.createDiv({ cls: "vc-nh-head" });
			head.createSpan({ cls: "vc-nh-path", text: it.path });
			for (const f of it.fixes) head.createSpan({ cls: "vc-nh-badge is-fmt", text: f });
			if (this.fixed.has(it.path)) head.createSpan({ cls: "vc-nh-badge is-done", text: "已修复" });
			const sample = d.createDiv({ cls: "vc-nh-sample" });
			sample.createDiv({ cls: "vc-nh-before", text: "前：" + clip(it.sampleBefore) });
			sample.createDiv({ cls: "vc-nh-after", text: "后：" + clip(it.sampleAfter) });
			if (this.eachMode) {
				const act = d.createDiv({ cls: "vc-nh-act" });
				if (this.fixed.has(it.path)) {
					act.createSpan({ cls: "vc-nh-done", text: "已修复" });
				} else {
					const btn = act.createEl("button", { text: "修复此篇", cls: "mod-cta" });
					btn.addEventListener("click", () => void this.fixOne(it, btn));
				}
			}
		}
		if (this.items.length > PREVIEW_MAX) {
			this.listEl.createDiv({
				cls: "vc-nh-more",
				text: `…… 其余 ${this.items.length - PREVIEW_MAX} 篇未列出（修复会全部处理）`,
			});
		}
	}

	private async fixAll(): Promise<void> {
		if (!this.items.length || this.busy) return;
		if (!this.armed) {
			this.armed = true;
			this.batchBtn.textContent = `再点一次确认修复 ${this.pending()} 篇`;
			this.setStatus("修复会直接改写这些笔记；原文将随备份保存。确认无误请再点一次。");
			return;
		}
		this.armed = false;
		this.busy = true;
		this.batchBtn.disabled = true;
		const targets = this.items.filter((i) => !this.fixed.has(i.path));
		const res = await applyLintBatch(this.plugin, targets, {
			label: `排版整理 ${targets.length} 篇`,
			silent: true,
		});
		for (const t of targets) this.fixed.add(t.path);
		this.setStatus(
			`修复完成：成功 ${res.ok} 篇${res.fail ? `，失败 ${res.fail} 篇` : ""}。` +
				(res.backup ? `备份：${res.backup}` : "（备份写入失败，请检查导出目录是否可写）"),
		);
		new Notice(`排版整理完成：${res.ok} 篇${res.fail ? `，失败 ${res.fail} 篇` : ""}${res.backup ? "，已备份" : ""}`);
		this.renderList();
		this.batchBtn.textContent = "已完成";
		this.batchBtn.disabled = true;
		this.busy = false;
	}

	/** 逐条修复单篇：复用批量执行（写回 + 备份 + 审计 + 撤销），每次只传一篇。 */
	private async fixOne(it: LintScanItem, btn: HTMLButtonElement): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		btn.disabled = true;
		try {
			const res = await applyLintBatch(this.plugin, [it], { label: "排版整理 1 篇", silent: true });
			this.fixed.add(it.path);
			this.setStatus(`已整理 ${it.path}（成功 ${res.ok}）。剩余 ${this.pending()} 篇。`);
			this.renderList();
		} catch (e) {
			this.setStatus(`整理 ${it.path} 失败：${String((e as Error)?.message ?? e)}`);
			btn.disabled = false;
		} finally {
			this.busy = false;
		}
	}
}
