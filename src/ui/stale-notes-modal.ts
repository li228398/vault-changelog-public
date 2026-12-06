import { App, TFile } from "obsidian";
import type { ChangeSource, StaleNote } from "../models";
import { ModalShell } from "./modal-shell";
import { buildEmptyState } from "./empty-state";
import { openExistingNote } from "./open-note";

/**
 * 陈旧笔记列表 Modal：列出超过阈值天数未变动的笔记，点「打开」跳转。
 *
 * P5（2026-12-05）重做：
 * 1. **修了一个真 bug** —— 摘要条原来是在列表**之后**才 createDiv 的，于是它被挂在
 *    几百张卡片下面，用户滚到底才能看到「共 N 篇」。现在摘要先建、列表后建。
 * 2. 原来每篇笔记都是一张 `buildShellCard`（反色标题条 + 阴影 + 独立按钮）。544 篇库
 *    滚起来像 544 个"头"，密度失衡；现在改成「一行一篇」的紧凑列表，只留天数 / 路径 /
 *    字数 / 打开四槽，天数按超期倍数分三段着色（越久越深），扫一眼就知道该先回顾谁。
 */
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
			{ size: "lg" },
		);
		body.addClass("vc-stale-modal");

		// 摘要先于列表创建：DOM 顺序 = 阅读顺序，摘要必须在列表上方
		const summary = body.createDiv({ cls: "vc-stale-summary" });
		summary.createSpan({ cls: "vc-muted", text: "扫描中…" });

		const list = body.createDiv({ cls: "vc-stale-list" });

		const res = await this.src.getStaleNotes?.(this.thresholdDays);
		summary.empty();
		if (!res || res.notes.length === 0) {
			summary.remove();
			body.appendChild(
				buildEmptyState({
					icon: "sparkles",
					text: "没有陈旧笔记",
					sub: `超过 ${this.thresholdDays} 天没改动的笔记会出现在这里；现在这个节奏很稳。`,
				}),
			);
			return;
		}

		const notes = [...res.notes].sort((a: StaleNote, b: StaleNote) => b.daysSince - a.daysSince);
		const oldest = notes[0]?.daysSince ?? 0;
		summary.createSpan({ cls: "vc-stale-sum-text", text: `共 ${notes.length} 篇待回顾` });
		summary.createSpan({ cls: "vc-stale-sum-sub", text: `· 最久 ${oldest} 天 · 按未改动天数从长到短` });

		// 分档阈值：1 倍 / 2 倍 / 3 倍门槛。三段色只落在"天数胶囊"这个小面积上，不铺底。
		const tier = (days: number) => (days >= this.thresholdDays * 3 ? "late" : days >= this.thresholdDays * 2 ? "mid" : "near");

		for (const n of notes) {
			const row = list.createDiv({ cls: "vc-stale-row" });
			row.createSpan({ cls: `vc-stale-days is-${tier(n.daysSince)}`, text: `${n.daysSince} 天` });
			const main = row.createDiv({ cls: "vc-stale-main" });
			main.createDiv({ cls: "vc-stale-path", text: n.path, title: n.path });
			main.createDiv({ cls: "vc-stale-meta", text: `${n.words} 字` });
			const open = row.createEl("button", { cls: "vc-stale-open", text: "打开" });
			open.addEventListener("click", () => {
				this.close();
				// 精确路径 + 绝不新建（2026-10-27 用户报 BH-22：点已删文件的记录会凭空造出空笔记）
				openExistingNote(this.app, n.path, {
					missingText: `这篇笔记已经不在库里了（可能已删除）：${n.path}`,
				});
			});
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
