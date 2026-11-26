/**
 * 「今天」总入口 · Modal（2026-11-18 初版 / 2026-11-20 接入出口）
 * 全局命令 "更好的仓库：今天" 唤起，任意位置可用（可绑快捷键）。
 * 面板本体由 ui/today-panel.ts 共享渲染，仪表盘首屏是同一个样子。
 */
import { Modal } from "obsidian";
import { buildTodayPanel } from "./today-panel";
import type { TodayPlugin } from "./today-data";
import { DayChangesModal } from "./day-changes-modal";

export class TodayModal extends Modal {
	constructor(app: any, private plugin: TodayPlugin) {
		super(app);
	}

	async onOpen(): Promise<void> {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("vc-today-modal");
		contentEl.createEl("div", { cls: "vc-today-modal-loading", text: "正在盘点今天…" });
		const panel = await buildTodayPanel(this.plugin, {
			onOpenReport: () => {
				this.close();
				new DayChangesModal(this.app, this.plugin as never, this.plugin.dayKey(new Date())).open();
			},
			onOpenView: (type) => {
				this.close();
				void this.plugin.activateView?.(type);
			},
		});
		if (!contentEl.isConnected) return;
		contentEl.empty();
		contentEl.appendChild(panel);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
