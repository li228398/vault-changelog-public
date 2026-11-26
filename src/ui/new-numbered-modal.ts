// 单输入框弹窗：用于「在此新建编号笔记 / 文件夹」时采集标题。
// 标题为空（或仅含编号前缀被剥离后为空）时 resolve(null)，调用方视为取消。
import { App, Modal } from "obsidian";

export interface PromptNewOptions {
	title: string;
	placeholder: string;
	confirmText?: string;
	cancelText?: string;
}

/**
 * 弹出一个仅含单个文本输入框的对话框。回车提交；取消/关闭/空输入均 resolve(null)。
 * 桌面端与移动端行为一致（原生 Modal）。
 */
export function promptNewNumbered(
	app: App,
	opts: PromptNewOptions,
): Promise<string | null> {
	return new Promise((resolve) => {
		class PromptModal extends Modal {
			private input!: HTMLInputElement;
			private done = false;

			onOpen(): void {
				const { contentEl } = this;
				contentEl.empty();
				contentEl.style.setProperty("padding", "16px");

				const title = contentEl.createEl("div");
				title.textContent = opts.title;
				title.style.setProperty("font-weight", "700", "important");
				title.style.setProperty("font-size", "15px", "important");
				title.style.setProperty("margin-bottom", "12px", "important");

				this.input = contentEl.createEl("input", {
					type: "text",
					placeholder: opts.placeholder,
				});
				this.input.style.setProperty("width", "100%", "important");
				this.input.style.setProperty("box-sizing", "border-box", "important");
				this.input.style.setProperty("padding", "8px 10px", "important");
				this.input.style.setProperty("border-radius", "8px", "important");
				this.input.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
				this.input.style.setProperty("background", "var(--background-secondary)", "important");
				this.input.style.setProperty("color", "var(--text-normal)", "important");
				this.input.addEventListener("keydown", (e: KeyboardEvent) => {
					if (e.key === "Enter") {
						e.preventDefault();
						this.submit();
					}
				});

				const row = contentEl.createDiv();
				row.style.setProperty("display", "flex", "important");
				row.style.setProperty("gap", "8px", "important");
				row.style.setProperty("margin-top", "14px", "important");
				row.style.setProperty("justify-content", "flex-end", "important");

				const cancel = row.createEl("button", { text: opts.cancelText ?? "取消" });
				cancel.addEventListener("click", () => {
					this.done = true;
					this.close();
					resolve(null);
				});
				const create = row.createEl("button", { text: opts.confirmText ?? "创建" });
				create.style.setProperty("background", "var(--interactive-accent)", "important");
				create.style.setProperty("color", "var(--text-on-accent, #fff)", "important");
				create.style.setProperty("border", "none", "important");
				create.addEventListener("click", () => this.submit());

				setTimeout(() => this.input.focus(), 0);
			}

			private submit(): void {
				const v = this.input.value.trim();
				this.done = true;
				this.close();
				resolve(v === "" ? null : v);
			}

			onClose(): void {
				if (!this.done) resolve(null);
				this.contentEl.empty();
			}
		}
		new PromptModal(app).open();
	});
}
