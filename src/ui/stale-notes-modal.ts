import { App, Modal, Notice, TFile } from "obsidian";
import type { ChangeSource } from "../models";
import { ModalShell, buildShellCard } from "./modal-shell";
import { openExistingNote } from "./open-note";

/** 陈旧笔记列表 Modal：列出超过阈值天数未变动的笔记，点「打开」跳转。 */
export class StaleNotesModal extends ModalShell {
	constructor(
		app: App,
		private src: ChangeSource,
		private thresholdDays: number,
	) {
		super(app);
	}

	async onOpen(): Promise<void> {
		const body = this.buildShell(
			`陈旧笔记（超过 ${this.thresholdDays} 天未改动）`,
			"clock",
		);
		this.modalEl.addClass("vc-modal-wide");
		body.addClass("vc-stale-modal");

		const list = body.createDiv({ cls: "vc-stale-list" });
		list.createSpan({ text: "扫描中…", cls: "vc-muted" });

		const res = await this.src.getStaleNotes?.(this.thresholdDays);
		list.empty();
		if (!res || res.notes.length === 0) {
			list.createSpan({ text: "🎉 没有陈旧笔记，保持节奏！", cls: "vc-muted" });
			return;
		}

		const summary = body.createDiv({ cls: "vc-stale-summary" });
		summary.createSpan({ text: `共 ${res.notes.length} 篇待回顾` });

		for (const n of res.notes) {
			const card = buildShellCard({
				title: n.path,
				subtitle: `${n.daysSince} 天前 · ${n.words} 字`,
			});
			// 兜底：万一卡片结构变更导致取不到 body，退化为挂到卡片本身，绝不让整个模态崩掉。
			const bodyEl = (card.querySelector("[data-body-el]") as HTMLElement) ?? card;
			const open = document.createElement("button");
			open.className = "vc-tool-btn";
			open.textContent = "打开";
			open.addEventListener("click", () => {
				this.close();
				// 精确路径 + 绝不新建（2026-10-27 用户报 BH-22：点已删文件的记录会凭空造出空笔记）
				openExistingNote(this.app, n.path, {
					missingText: `这篇笔记已经不在库里了（可能已删除）：${n.path}`,
				});
			});
			bodyEl.appendChild(open);
			list.appendChild(card);
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
