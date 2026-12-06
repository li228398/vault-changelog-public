// 通用导出预览模态框（优化导出管理·第二轮）：统一为所有导出格式提供「导出前预览」，
// 避免误导出。与 export-zip.ts 的 ExportPreviewModal 不同，本框按 format 渲染可读摘要，
// 而非仅文件清单——CSV/JSON 显示行数+字段、HTML 显示包含的卡片、ICS 显示覆盖天数。

import { App } from "obsidian";
import type { ChangeStatus } from "../models";
import { ModalShell, buildSectionCard } from "./modal-shell";

export type ExportFormat = "zip" | "markdown" | "csv" | "json" | "ics" | "html-web";

export interface ExportPreviewData {
	format: ExportFormat;
	from: string;
	to: string;
	/** 将生成的文件/记录数（对单文件格式=1，对 ZIP=文件数） */
	count: number;
	/** 按格式生成的可读摘要行（已换行拆分） */
	summary: string[];
	/** 可选文件清单（ZIP / Markdown 年报用） */
	fileList?: { path: string; status: ChangeStatus; timestamp: string }[];
	/** 导出产物文件名（如 变动_2026-01-01_2026-01-31.csv） */
	fileName?: string;
	/** 主按钮文案（默认「确认导出」）；批次 5 由统一口径生成，如「确认导出 12 篇」 */
	confirmText?: string;
}

const FORMAT_CN: Record<ExportFormat, string> = {
	zip: "ZIP 归档",
	markdown: "Markdown 年报",
	csv: "CSV 表格",
	json: "JSON 数据",
	ics: "日历 ICS",
	"html-web": "变动网页",
};

/** 导出前确认模态框：展示将生成什么、范围、文件数，用户确认后才真正导出。 */
export class ExportPreviewModal extends ModalShell {
	private resolve!: (value: boolean) => void;
	constructor(app: App, private data: ExportPreviewData) {
		super(app);
	}

	onOpen(): void {
		// P4（2026-12-05）：标题交给外壳（原来的 h3 与标题栏重复，属"重复标题"噪音）；
		// 摘要从一块带左侧竖线的色块改成一张分节卡 —— 左侧装饰竖线在全站口径里已禁用。
		const contentEl = this.buildShell(`导出预览 · ${this.data.from} → ${this.data.to}`, "file-export", {
			size: "md",
		});
		contentEl.addClass("vc-export-preview-modal");

		const header = contentEl.createDiv({ cls: "vc-epm-meta" });
		header.createSpan({ cls: `vc-epm-format vc-er-kind vc-er-${this.data.format}`, text: FORMAT_CN[this.data.format] });
		if (this.data.count > 0) {
			header.createSpan({ cls: "vc-epm-count", text: `约 ${this.data.count} 项内容` });
		}

		// 产物文件名提示
		if (this.data.fileName) {
			const nameRow = contentEl.createDiv({ cls: "vc-epm-filename" });
			nameRow.createSpan({ text: "将生成" });
			nameRow.createEl("code", { text: this.data.fileName });
		}

		// 可读摘要：这次会装进什么，逐条列清
		if (this.data.summary.length > 0) {
			const sumBody = buildSectionCard(contentEl, { title: "将包含", icon: "list-checks" });
			for (const line of this.data.summary) {
				sumBody.createDiv({ cls: "vc-epm-sum-line", text: line });
			}
		}

		// 文件清单（ZIP / Markdown 年报）
		if (this.data.fileList && this.data.fileList.length > 0) {
			const list = contentEl.createDiv({ cls: "vc-epm-list" });
			const head = list.createDiv({ cls: "vc-epm-row vc-epm-head" });
			head.createSpan({ cls: "vc-epm-badge", text: "状态" });
			head.createSpan({ cls: "vc-epm-path", text: "文件名" });
			head.createSpan({ cls: "vc-epm-date", text: "最新版本" });
			for (const f of this.data.fileList.slice(0, 200)) {
				const row = list.createDiv({ cls: "vc-epm-row" });
				row.createSpan({
					cls: `vc-epm-badge vc-epm-${f.status}`,
					text: f.status === "added" ? "新增" : f.status === "modified" ? "修改" : "删除",
				});
				const base = f.path.includes("/") ? f.path.split("/").pop()! : f.path.split("\\").pop()!;
				row.createSpan({ cls: "vc-epm-path", text: base, title: f.path });
				const vt = f.timestamp.replace("T", " ");
				row.createSpan({ cls: "vc-epm-date", text: vt.slice(0, 16), title: `插件保留的最新版本时间：${vt}` });
			}
			if (this.data.fileList.length > 200) {
				list.createDiv({ cls: "vc-epm-empty", text: `… 其余 ${this.data.fileList.length - 200} 个文件省略` });
			}
		}

		const cancelBtn = this.footEl.createEl("button", { text: "取消" });
		cancelBtn.addEventListener("click", () => {
			this.resolve(false);
			this.close();
		});
		const confirmBtn = this.footEl.createEl("button", { cls: "mod-cta", text: this.data.confirmText ?? "确认导出" });
		confirmBtn.addEventListener("click", () => {
			this.resolve(true);
			this.close();
		});
	}

	wait(): Promise<boolean> {
		return new Promise((resolve) => {
			this.resolve = resolve;
			try {
				this.open();
			} catch {
				this.resolve(false);
			}
		});
	}

	onClose(): void {
		this.contentEl.empty();
		this.contentEl.removeClass("vc-export-preview-modal");
		if (this.resolve) this.resolve(false);
	}
}
