import { App, Modal, Notice } from "obsidian";
import { ModalShell } from "./modal-shell";
import { ErrorLogManager } from "../core/log";

// 日志存储与便捷函数已下沉到 core/log，与 UI 解耦。
// 原因：数据层（backends/snapshot-store 等）若从本文件 import logWarn，
// 会连带加载 modal-shell（依赖 window/document），在 node 环境的单测里
// 一旦调用 logWarn 就抛 ReferenceError: window is not defined
// （基线验证：snapshot-store / snapshot-store-sharding 两套件共 5 例失败）。
// 数据层应直接从 ../core/log 导入；此处 re-export 只为保持既有 UI 侧
// import 点兼容，避免全量改写十几个文件。
export { logError, logWarn, logInfo } from "../core/log";
export type { ErrorLogEntry } from "../core/log";

/** 错误日志面板 Modal */
export class ErrorLogPanel extends ModalShell {
	private manager = ErrorLogManager.getInstance();
	private unsubscribe?: () => void;

	constructor(app: App) {
		super(app);
	}

	async onOpen(): Promise<void> {
		const contentEl = this.buildShell("🔍 错误与运行日志", "search");
		this.modalEl.addClass("vc-modal-wide");
		this.modalEl.addClass("vc-error-log-modal");
		contentEl.addClass("vc-error-log-panel");

		const badge = contentEl.createSpan({ cls: "vc-error-log-badge" });
		badge.textContent = `${this.manager.getCount()} 条`;

		const clearBtn = document.createElement("button");
		clearBtn.className = "vc-tool-btn";
		clearBtn.textContent = "清空";
		clearBtn.addEventListener("click", () => {
			this.manager.clear();
			new Notice("日志已清空");
		});
		this.footEl.appendChild(clearBtn);

		const copyAllBtn = document.createElement("button");
		copyAllBtn.className = "vc-tool-btn";
		copyAllBtn.textContent = "复制全部";
		copyAllBtn.addEventListener("click", () => this.copyAll());
		this.footEl.appendChild(copyAllBtn);

		// 日志列表容器
		const list = contentEl.createDiv({ cls: "vc-error-log-list" });
		this.renderList(list);

		// 订阅更新
		this.unsubscribe = this.manager.onChange(() => {
			badge.textContent = `${this.manager.getCount()} 条`;
			this.renderList(list);
		});
	}

	private renderList(container: HTMLElement): void {
		container.empty();
		const entries = this.manager.getAll();

		if (entries.length === 0) {
			container.createDiv({
				cls: "vc-error-log-empty",
				text: "✅ 暂无错误日志，一切正常",
			});
			return;
		}

		for (const e of entries) {
			const row = container.createDiv({
				cls: `vc-error-log-entry vc-error-level-${e.level}`,
				attr: { "data-id": e.id },
			});

			// 行首：级别图标 + 时间
			const meta = row.createDiv({ cls: "vc-error-meta" });
			const levelIcon = e.level === "error" ? "❌" : e.level === "warn" ? "⚠️" : "ℹ️";
			meta.createSpan({ cls: `vc-error-icon vc-error-icon-${e.level}`, text: levelIcon });
			meta.createSpan({ cls: "vc-error-time", text: e.timestamp });

			// 消息
			const msg = row.createDiv({ cls: "vc-error-msg", text: e.message });

			// 详情（可折叠）
			if (e.detail) {
				const detailToggle = row.createEl("details", { cls: "vc-error-detail-toggle" });
				detailToggle.createEl("summary", { text: "查看详情" });
				const pre = detailToggle.createEl("pre", { cls: "vc-error-detail-text", text: e.detail });
				pre.addEventListener("click", () => this.copyText(e.detail!));
			}

			// 截图（如果有）
			if (e.screenshot) {
				const imgContainer = row.createDiv({ cls: "vc-error-screenshot" });
				const img = imgContainer.createEl("img", {
					attr: { src: e.screenshot, alt: "错误截图" },
				});
				img.addEventListener("click", () => this.viewImage(e.screenshot!));
			}

			// 操作按钮
			const btns = row.createDiv({ cls: "vc-error-btns" });

			const copyBtn = btns.createEl("button", {
				text: "复制",
				cls: "vc-tool-btn vc-tool-btn-sm",
			});
			copyBtn.addEventListener("click", () =>
				this.copyText(`${e.timestamp} [${e.level.toUpperCase()}] ${e.message}${e.detail ? "\n" + e.detail : ""}`)
			);

			// 粘贴截图按钮
			const pasteImgBtn = btns.createEl("button", {
				text: "📷 贴图",
				cls: "vc-tool-btn vc-tool-btn-sm",
				title: "粘贴剪贴板图片到此条日志",
			});
			pasteImgBtn.addEventListener("click", async () => await this.pasteImage(e.id));
		}
	}

	private async copyText(text: string): Promise<void> {
		try {
			await navigator.clipboard.writeText(text);
			new Notice("已复制到剪贴板");
		} catch {
			// fallback for non-secure context
			const ta = document.createElement("textarea");
			ta.value = text;
			document.body.appendChild(ta);
			ta.select();
			document.execCommand("copy");
			document.body.removeChild(ta);
			new Notice("已复制到剪贴板");
		}
	}

	private copyAll(): void {
		const entries = this.manager.getAll();
		const text = entries.map(e =>
			`${e.timestamp} [${e.level.toUpperCase()}] ${e.message}${e.detail ? "\n" + e.detail : ""}`
		).join("\n---\n");
		void this.copyText(text);
	}

	private async pasteImage(entryId: string): Promise<void> {
		try {
			const clipboardItems = await navigator.clipboard.read();
			for (const item of clipboardItems) {
				const imageType = item.types.find(t => t.startsWith("image/"));
				if (!imageType) continue;
				const blob = await item.getType(imageType);
				const reader = new FileReader();
				reader.onload = () => {
					const dataUrl = reader.result as string;
					// 更新对应条目的截图
					const entry = this.manager.getAll().find(e => e.id === entryId);
					if (entry) {
						entry.screenshot = dataUrl;
						this.manager.notify(); // 触发重新渲染
						new Notice("截图已附加");
					}
				};
				reader.readAsDataURL(blob);
				return;
			}
			new Notice("剪贴板中没有图片");
		} catch {
			new Notice("无法读取剪贴板（需要 HTTPS 或 localhost）");
		}
	}

	private viewImage(src: string): void {
		// 在新窗口打开图片
		const w = window.open("", "_blank");
		if (w) {
			w.document.write(`<img src="${src}" style="max-width:100vw;max-height:100vh;" />`);
		}
	}

	onClose(): void {
		if (this.unsubscribe) this.unsubscribe();
		this.contentEl.empty();
	}
}
