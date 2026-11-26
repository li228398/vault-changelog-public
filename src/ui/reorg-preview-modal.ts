import { App, Modal, Setting } from "obsidian";
import type { ChangelogEvent } from "../events";
import { buildReorgPlan, REORG_BACKUP_DIR } from "../reorg-executor";
import { ModalShell } from "./modal-shell";

/**
 * 重组执行预览：列出「中心文件是谁、每个非中心文件将追加什么链接」，
 * 用户点「执行」才真正写文件（护栏：确认才动文件）。
 */
export class ReorgPreviewModal extends ModalShell {
	private ev: ChangelogEvent;
	private onExecute: (ev: ChangelogEvent) => void | Promise<void>;

	constructor(
		app: App,
		ev: ChangelogEvent,
		onExecute: (ev: ChangelogEvent) => void | Promise<void>,
	) {
		super(app);
		this.ev = ev;
		this.onExecute = onExecute;
	}

	onOpen(): void {
		const contentEl = this.buildShell("确认重组（保守模式）", "git-compare");
		const plan = buildReorgPlan(this.ev);
		contentEl.createEl("p", {
			cls: "vc-modal-hint",
			text: "以下文件将保留原文不变，仅在末尾追加一行指向中心文件的链接；执行前全部备份到 " +
				REORG_BACKUP_DIR + "/，可随时还原。不会删除或改写任何内容。",
		});

		const list = contentEl.createEl("div", { cls: "vc-reorg-plan" });
		const centerName = plan.center.replace(/\.md$/i, "");
		list.createEl("div", { cls: "vc-reorg-center", text: `🎯 中心文件：${plan.center}` });
		if (plan.appends.length === 0) {
			list.createEl("div", { cls: "vc-reorg-item", text: "（无需要链接的文件）" });
		}
		for (const a of plan.appends) {
			const item = list.createEl("div", { cls: "vc-reorg-item" });
			item.createEl("div", { text: a.path });
			const code = item.createEl("code");
			code.textContent = a.link + "  →  [[ " + centerName + " ]]";
		}

		new Setting(contentEl)
			.addButton((b) =>
				b
					.setButtonText("取消")
					.onClick(() => this.close()),
			)
			.addButton((b) =>
				b
					.setButtonText("执行")
					.setCta()
					.onClick(async () => {
						this.close();
						await this.onExecute(this.ev);
					}),
			);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
