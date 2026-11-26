import { App, Modal, Notice, TFile } from "obsidian";
import { diffLinesStructured, diffWords, type DiffHunk } from "../backends/diff";
import { mergeClusterContent, type MergeStrategy, type DuplicateCluster } from "../duplicate-detect";
import { auditLog } from "../core/audit-log";
import { ModalShell } from "./modal-shell";
import { withFileWriteLock } from '../core/fileLock'

/**
 * 合并去重 Modal：在「检测重复/相似文件」中针对某一组发起。
 * 仅 exact（内容完全一致）组允许一键合并去重；近似组禁用并提示手动处理。
 * 合并前强制展示「合并差异预览」（保留份原文 vs 合并后预览），确认后才落盘。
 * 落盘策略：保留份写回合并内容；冗余份加合并标记头部后移入回收站（可恢复，不静默删除）。
 */
export class MergeDuplicatesModal extends ModalShell {
	constructor(
		app: App,
		private cluster: DuplicateCluster,
	) {
		super(app);
	}

	async onOpen(): Promise<void> {
		const contentEl = this.buildShell("合并去重", "merge");
		this.modalEl.addClass("vc-modal-wide");
		contentEl.addClass("vc-merge-modal");

		const desc = contentEl.createDiv({ cls: "vc-merge-desc" });

		if (!this.cluster.exact) {
			desc.createSpan({
				text: "这是一组「近似重复」（内容未完全一致）。自动合并可能丢失差异，请改用「打开全部」手动比对。",
				cls: "vc-muted",
			});
			const close = contentEl.createEl("button", {
				text: "关闭",
				cls: "vc-tool-btn vc-merge-close",
			});
			close.addEventListener("click", () => this.close());
			return;
		}

		desc.createSpan({
			text: `共 ${this.cluster.items.length} 份内容一致的笔记。合并后保留 1 份，其余移入回收站（可恢复）。`,
			cls: "vc-muted",
		});

		// 选择保留份
		const keepWrap = contentEl.createDiv({ cls: "vc-merge-keep-sel" });
		keepWrap.createSpan({ text: "保留：", cls: "vc-merge-label" });
		const keepSelect = keepWrap.createEl("select", { cls: "vc-merge-select" });
		this.cluster.items.forEach((it, i) => {
			const opt = keepSelect.createEl("option", {
				value: it.path,
				text: it.path,
			});
			if (i === 0) opt.selected = true;
		});

		// 策略
		const stratWrap = contentEl.createDiv({ cls: "vc-merge-strat" });
		stratWrap.createSpan({ text: "策略：", cls: "vc-merge-label" });
		const stratSelect = stratWrap.createEl("select", { cls: "vc-merge-select" });
		stratSelect.createEl("option", {
			value: "merge-to-keep",
			text: "合并到保留份（保留份 + 其余已去重内容）",
		});
		stratSelect.createEl("option", {
			value: "keep-only",
			text: "仅保留保留份（其余直接移回收站）",
		});

		// 预览区
		const previewHead = contentEl.createDiv({ cls: "vc-merge-preview-head" });
		previewHead.createSpan({ text: "合并差异预览", cls: "vc-merge-preview-title" });
		const preview = contentEl.createDiv({ cls: "vc-merge-preview" });

		const renderPreview = async () => {
			const keepPath = keepSelect.value;
			const strategy = stratSelect.value as MergeStrategy;
			const merged = await this.buildMerged(keepPath, strategy);
			const keepContent = await this.readSafe(keepPath);
			preview.empty();
			if (strategy === "keep-only") {
				preview.createDiv({
					cls: "vc-merge-keeponly-note vc-muted",
					text: "仅保留选中份，其余将移入回收站，无内容变动。",
				});
				return;
			}
			const hunks = diffLinesStructured(keepContent, merged);
			preview.appendChild(this.renderDiff(hunks));
		};

		keepSelect.addEventListener("change", () => void renderPreview());
		stratSelect.addEventListener("change", () => void renderPreview());
		await renderPreview();

		// 操作按钮（放在底部操作栏）
		const cancel = document.createElement("button");
		cancel.className = "vc-tool-btn";
		cancel.textContent = "取消";
		cancel.addEventListener("click", () => this.close());
		this.footEl.appendChild(cancel);
		const confirm = document.createElement("button");
		confirm.className = "vc-tool-btn vc-merge-confirm";
		confirm.textContent = "确认合并去重";
		confirm.addEventListener("click", async () => {
			confirm.disabled = true;
			const keepPath = keepSelect.value;
			const strategy = stratSelect.value as MergeStrategy;
			const allPaths = this.cluster.items.map((i) => i.path);
			try {
				await this.doMerge(keepPath, strategy);
				// 审计闭环：本操作会覆盖保留份、并把其余份移入回收站（可恢复，但必须留痕）
				auditLog.record({
					op: "merge-dedupe",
					files: allPaths,
					ok: true,
					detail: `保留 ${keepPath}；策略「${
						strategy === "keep-only" ? "仅保留保留份" : "合并到保留份"
					}」；其余 ${Math.max(0, allPaths.length - 1)} 份已移入回收站`,
				});
				new Notice("更好的仓库：已合并去重，冗余份已移入回收站");
				this.close();
			} catch (e) {
				const msg = e instanceof Error ? e.message : String(e);
				auditLog.record({ op: "merge-dedupe", files: allPaths, ok: false, detail: msg });
				new Notice("合并失败：" + msg);
				confirm.disabled = false;
			}
		});
	}

	/** 合并后预览内容：读取组内全部文件后调用纯函数 mergeClusterContent。 */
	private async buildMerged(keepPath: string, strategy: MergeStrategy): Promise<string> {
		const contents: Record<string, string> = {};
		for (const it of this.cluster.items) {
			contents[it.path] = await this.readSafe(it.path);
		}
		const paths = this.cluster.items.map((i) => i.path);
		return mergeClusterContent(contents, paths, keepPath, strategy);
	}

	private async doMerge(keepPath: string, strategy: MergeStrategy): Promise<void> {
		const merged = await this.buildMerged(keepPath, strategy);
		// 写回保留份
		const keepFile = this.app.vault.getAbstractFileByPath(keepPath);
		if (!(keepFile instanceof TFile)) throw new Error("保留份不存在：" + keepPath);
		await withFileWriteLock(keepFile.path, () => this.app.vault.process(keepFile, () => merged));

		// 冗余份加标记头部后移回收站
		for (const it of this.cluster.items) {
			if (it.path === keepPath) continue;
			const f = this.app.vault.getAbstractFileByPath(it.path);
			if (!(f instanceof TFile)) continue;
			const header = `> 📌 已合并入 ${keepPath}（内容已并入，原件保留于回收站）\n\n`;
			// 顺手修个真 bug：原来是「先 read 拿 cur，再 process 拼 header + cur」——
			// process 的回调参数才是最新内容，用外面读到的 cur 等于把窗口期内的改动丢掉。
			// 现在把拼接放进回调里，并加写锁串行。
			await withFileWriteLock(f.path, () => this.app.vault.process(f, (cur) => header + cur));
			await this.app.fileManager.trashFile(f);
		}
	}

	private renderDiff(hunks: DiffHunk[]): HTMLElement {
		const root = document.createElement("div");
		root.className = "vc-merge-diff";
		for (const h of hunks) {
			if (h.type === "equal") {
				const line = root.createDiv({ cls: "vc-diff-eq" });
				line.textContent = h.old ?? h.new ?? "";
			} else {
				const block = root.createDiv({ cls: "vc-diff-change" });
				const oldEl = block.createDiv({ cls: "vc-diff-del" });
				const newEl = block.createDiv({ cls: "vc-diff-add" });
				if (h.inline && h.inline.length) {
					this.renderInline(oldEl, h.inline, "del");
					this.renderInline(newEl, h.inline, "add");
				} else {
					if (h.old) this.renderInline(oldEl, diffWords(h.old, h.new ?? ""), "del");
					if (h.new) this.renderInline(newEl, diffWords(h.old ?? "", h.new), "add");
				}
			}
		}
		return root;
	}

	private renderInline(
		el: HTMLElement,
		words: { type: "eq" | "add" | "del"; text: string }[],
		mode: "add" | "del",
	): void {
		for (const w of words) {
			if (w.type === "eq") {
				el.createSpan({ text: w.text });
			} else if (w.type === mode) {
				el.createSpan({ cls: "vc-diff-mark", text: w.text });
			}
		}
	}

	private async readSafe(path: string): Promise<string> {
		const f = this.app.vault.getAbstractFileByPath(path);
		if (!(f instanceof TFile)) return "";
		return this.app.vault.read(f);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
