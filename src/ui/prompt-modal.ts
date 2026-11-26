// 通用文本输入弹窗（收藏命名、轻量询问等场景复用）。
// 返回 Promise<string | null>：确定返回输入文本（已 trim），取消/关闭返回 null。

import { Modal } from "obsidian";

export class PromptModal extends Modal {
	private resolveFn: (v: string | null) => void = () => {};
	private value: string;

	constructor(
		app: import("obsidian").App,
		private titleText: string,
		private placeholderText = "",
		defaultValue = "",
		private okLabel = "确定",
	) {
		super(app);
		this.value = defaultValue;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.style.setProperty("padding", "16px", "important");

		contentEl.createEl("h3", {
			text: this.titleText,
			attr: { style: "margin:0 0 12px;font-size:15px;" },
		});

		const input = contentEl.createEl("input", { type: "text" });
		input.placeholder = this.placeholderText;
		input.value = this.value;
		input.style.setProperty("width", "100%", "important");
		input.style.setProperty("box-sizing", "border-box", "important");
		input.addEventListener("keydown", (e: KeyboardEvent) => {
			if (e.key === "Enter") {
				e.preventDefault();
				this.resolveFn(input.value.trim());
				this.close();
			}
		});

		const row = contentEl.createDiv({ attr: { style: "display:flex;justify-content:flex-end;gap:8px;margin-top:14px;" } });
		const cancel = row.createEl("button", { text: "取消" });
		cancel.addEventListener("click", () => {
			this.resolveFn(null);
			this.close();
		});
		const ok = row.createEl("button", { text: this.okLabel, cls: "mod-cta" });
		ok.addEventListener("click", () => {
			this.resolveFn(input.value.trim());
			this.close();
		});

		input.focus();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	/** 打开并返回用户输入（取消为 null）。 */
	ask(): Promise<string | null> {
		return new Promise((res) => {
			this.resolveFn = res;
			this.open();
		});
	}
}
