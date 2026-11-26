// 笔记列表模态（可复用）：给「超期 / 久未动」等派生统计提供「点进去看具体是哪些」的能力。
//
// 背景：书架顶部那些派生数字（其中超期 N 本、久未动 N 篇）此前只是数字，
// 用户看到「有 5 本超期」却无法知道是哪 5 本 —— 统计没有出口就成了摆设。
// 这里统一用一个列表模态兜住，行渲染直接复用 buildShellCard（无需新增 CSS）。

import { App, TFile } from "obsidian";
import { ModalShell, buildShellCard } from "./modal-shell";
import { buildEmptyState } from "./empty-state";

export interface BookListEntry {
	file: TFile;
	/** 副标题：说明为何进这个列表（如「超期 12 天 · 计划 2026-08-01」）。 */
	note: string;
	/** 右上角徽标（可选，如晦涩的天数）。 */
	badge?: string;
}

export interface BookListOptions {
	title: string;
	icon?: string;
	entries: BookListEntry[];
	emptyText?: string;
	/** 列表底部提示语。 */
	hint?: string;
}

export class BookListModal extends ModalShell {
	private opts: BookListOptions;

	constructor(app: App, opts: BookListOptions) {
		super(app);
		this.opts = opts;
	}

	onOpen(): void {
		const contentEl = this.buildShell(this.opts.title, this.opts.icon ?? "list-ordered");
		contentEl.addClass("vc-blm-modal");

		if (!this.opts.entries.length) {
			contentEl.appendChild(buildEmptyState({ icon: "list", text: this.opts.emptyText ?? "暂无符合条件的笔记" }));
			return;
		}

		for (const e of this.opts.entries) {
			contentEl.appendChild(
				buildShellCard({
					title: e.file.basename,
					subtitle: e.note,
					icon: "file-text",
					badge: e.badge,
					onClick: () => {
						this.close();
						void this.app.workspace.getLeaf(false).openFile(e.file);
					},
				}),
			);
		}

		contentEl.createDiv({
			cls: "vc-blm-hint",
			text: this.opts.hint ?? "点击任一笔记可直接打开。",
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
