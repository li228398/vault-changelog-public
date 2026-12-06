// 跨文件重复自动删除：本期仅「确认模态骨架」。
// 列出同一内容在结果集里的多份副本、让用户选保留哪一份，但**不真正删除**——
// 执行（保留一份、其余移入回收站、可一键撤销）留到更稳的迭代落地，避免多文件写的高风险。
import { Notice } from "obsidian";
import type VaultChangelog from "../main";
import { ModalShell } from "./modal-shell";

export interface CrossFileDupItem {
	path: string;
	snippet: string;
}

export class CrossFileDupDeleteModal extends ModalShell {
	private keep = 0;

	constructor(
		private plugin: VaultChangelog,
		private items: CrossFileDupItem[],
	) {
		super(plugin.app);
	}

	onOpen(): void {
		const contentEl = this.buildShell("跨文件重复删除（预览）", "trash", { danger: true, size: "lg" });
		contentEl.createEl("div", {
			cls: "vc-modal-hint",
			text: "以下结果内容相同。自动删除本期暂缓：先确认这份预览是否符合预期，执行将在更稳的迭代落地（届时默认保留第一份、其余移入回收站、可一键撤销）。",
		});
		if (this.items.length < 2) {
			contentEl.createSpan({ cls: "vc-modal-hint", text: "没有足够多的重复副本。" });
			return;
		}
		const list = contentEl.createDiv({ cls: "vc-cfdup-list" });
		this.items.forEach((it, i) => {
			const row = list.createDiv({ cls: "vc-cfdup-row" });
			const radio = row.createEl("input", { type: "radio", cls: "vc-cfdup-radio" });
			radio.name = "cfdup-keep";
			radio.checked = i === 0;
			radio.addEventListener("change", () => {
				if (radio.checked) this.keep = i;
			});
			const meta = row.createDiv({ cls: "vc-cfdup-meta" });
			meta.createSpan({ cls: "vc-cfdup-path", text: it.path });
			meta.createSpan({ cls: "vc-cfdup-snip", text: it.snippet.slice(0, 60) });
		});
		const actions = contentEl.createDiv({ cls: "vc-modal-actions" });
		const cancel = actions.createEl("button", { text: "关闭" });
		cancel.addEventListener("click", () => this.close());
		const ok = actions.createEl("button", { cls: "mod-warning", text: "确认删除（暂缓）" });
		ok.addEventListener("click", () => {
			new Notice(
				"跨文件自动删除已暂缓：本期仅做预览，执行将在更稳的迭代落地（保留第一份、其余入回收站、可撤销）。",
			);
			this.close();
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
