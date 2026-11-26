// 删除「被删除线标记的内容」前的确认弹窗：展示将删除的处数与约略字数，避免误删正文。
import { App, Modal } from "obsidian";

export class StrikeDeleteModal extends Modal {
	private readonly count: number;
	private readonly chars: number;
	private readonly onConfirm: () => void;

	constructor(app: App, count: number, chars: number, onConfirm: () => void) {
		super(app);
		this.count = count;
		this.chars = chars;
		this.onConfirm = onConfirm;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("h3", { text: "删除被删除线标记的内容" });
		contentEl.createEl("p", {
			text: `将删除当前文档内 ${this.count} 处被 ~~…~~ 包裹的内容（连同标记一起删，共约 ${this.chars} 字）。`,
		});
		contentEl.createEl("p", {
			cls: "vc-modal-hint",
			text: "此操作不可撤销，但可用 Obsidian 自身的「撤销」恢复。",
		});
		const row = contentEl.createDiv({ cls: "vc-modal-actions" });
		row.createEl("button", { text: "取消" }).addEventListener("click", () => this.close());
		const ok = row.createEl("button", { text: "确认删除", cls: "mod-warning" });
		ok.addEventListener("click", () => {
			this.onConfirm();
			this.close();
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
