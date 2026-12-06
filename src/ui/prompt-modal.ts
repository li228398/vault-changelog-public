// 通用文本输入弹窗（收藏命名、轻量询问等场景复用）。
// 返回 Promise<string | null>：确定返回输入文本（已 trim），取消/关闭返回 null。
//
// P7（2026-12-05）：收进 ModalShell —— 原来手写 h3 + 手写按钮行 + 手写 padding，
// 属于审查报告里"标题栏两套 / 底栏两套 / 尺寸无档位"三条共性问题的最小样本。
// 现在 sm 档（420）：一句输入 + 底栏两键，和全站其余模态同一骨架。

import { ModalShell } from "./modal-shell";

export class PromptModal extends ModalShell {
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
		const body = this.buildShell(this.titleText, "message-square", { size: "sm" });

		const input = body.createEl("input", { type: "text", cls: "vc-prompt-input" });
		input.placeholder = this.placeholderText;
		input.value = this.value;
		input.addEventListener("keydown", (e: KeyboardEvent) => {
			if (e.key === "Enter") {
				e.preventDefault();
				this.resolveFn(input.value.trim());
				this.close();
			}
		});

		const cancel = this.footEl.createEl("button", { text: "取消" });
		cancel.addEventListener("click", () => {
			this.resolveFn(null);
			this.close();
		});
		const ok = this.footEl.createEl("button", { text: this.okLabel, cls: "mod-cta" });
		ok.addEventListener("click", () => {
			this.resolveFn(input.value.trim());
			this.close();
		});

		// 自动聚焦：打开就能打字（移动端也会拉起键盘）
		window.setTimeout(() => input.focus(), 30);
	}

	onClose(): void {
		this.contentEl.empty();
		if (this.resolveFn) this.resolveFn(null);
	}

	/** 打开并返回用户输入（取消为 null）。 */
	ask(): Promise<string | null> {
		return new Promise((res) => {
			this.resolveFn = res;
			this.open();
		});
	}
}
