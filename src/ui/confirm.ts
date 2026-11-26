import { App, Modal } from "obsidian";
import { ModalShell } from "./modal-shell";

/**
 * 原生确认弹窗（替换 window.confirm）。
 *
 * 为什么不用 window.confirm：
 *  - Obsidian 移动端（含部分桌面环境）下 window.confirm 行为不可靠，
 *    可能返回 undefined，导致 `!result` 为 true 而**直接放行高危操作**，绕过确认。
 *  - 原生 Modal 在桌面/移动端表现一致，且符合 Obsidian 视觉风格。
 *
 * @returns Promise<boolean> 用户点「确认」为 true，取消/关闭为 false
 */
export function confirmAction(
	app: App,
	message: string,
	options?: { title?: string; confirmText?: string; cancelText?: string },
): Promise<boolean> {
	// 无 DOM 环境（命令守卫单测 / SSR 式工具调用）不可能有人点确认，
	// 一律按「取消」处理，避免 Promise 永远 pending 把调用方挂死。
	if (typeof document === "undefined") return Promise.resolve(false);
	return new Promise((resolve) => {
		class ConfirmModal extends ModalShell {
			private done = false;
			onOpen(): void {
				const contentEl = this.buildShell(options?.title ?? "请确认", "help-circle");
				// cls 只为 `white-space: pre-line`：否则文案里的 `\n`（引用化 / 批量操作都用多行）
				// 会被 HTML 折叠成一行，用户看不清"将影响哪几个文件"
				contentEl.createEl("p", { cls: "vc-confirm-msg", text: message });

				const cancel = document.createElement("button");
				cancel.className = "vc-confirm-cancel";
				cancel.textContent = options?.cancelText ?? "取消";
				cancel.addEventListener("click", () => {
					this.done = true;
					this.close();
					resolve(false);
				});
				this.footEl.appendChild(cancel);
				const ok = document.createElement("button");
				ok.className = "vc-confirm-ok";
				ok.textContent = options?.confirmText ?? "确认";
				ok.addEventListener("click", () => {
					this.done = true;
					this.close();
					resolve(true);
				});
				this.footEl.appendChild(ok);
			}
			onClose(): void {
				this.contentEl.empty();
				if (!this.done) resolve(false); // 关闭/ESC 视为取消
			}
		}
		new ConfirmModal(app).open();
	});
}
