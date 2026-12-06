/**
 * 「今天」总入口 · Modal（2026-11-18 初版 / 2026-11-20 接入出口）
 * 全局命令 "更好的仓库：今天" 唤起，任意位置可用（可绑快捷键）。
 * 面板本体由 ui/today-panel.ts 共享渲染，仪表盘首屏是同一个样子。
 *
 * P6（2026-12-05）：收进 ModalShell —— 它原本是裸 Modal，没有标题栏与底栏，
 * 弹出时只是一块面板浮在中间，和其余 50 多个模态两套骨架。
 */
import { buildTodayPanel } from "./today-panel";
import type { TodayPlugin } from "./today-data";
import { DayChangesModal } from "./day-changes-modal";
import { ModalShell } from "./modal-shell";

export class TodayModal extends ModalShell {
	constructor(app: any, private plugin: TodayPlugin) {
		super(app);
	}

	async onOpen(): Promise<void> {
		const body = this.buildShell("今天", "sun", { size: "lg" });
		body.addClass("vc-today-modal");
		body.createEl("div", { cls: "vc-today-modal-loading", text: "正在盘点今天…" });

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
		if (!body.isConnected) return;
		body.empty();
		body.appendChild(panel);

		const closeBtn = this.footEl.createEl("button", { cls: "mod-cta", text: "关掉" });
		closeBtn.addEventListener("click", () => this.close());
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
