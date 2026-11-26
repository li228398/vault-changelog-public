/**
 * 使用频次只读面板（跨插件一致性约定 §一：不做设置分区，改命令 + Modal）。
 * 数据来自独立的 usage-log.json，只记入口 id + 时间戳，不采集笔记内容。
 */
import { Modal } from "obsidian";
import {
	loadUsageLog,
	makeKey,
	rankUsage,
	USAGE_RANK_WEEKS,
} from "../core/usage-log";
import { VIEW_CATALOG } from "../views/catalog";

export class UsageLogModal extends Modal {
	constructor(app: any, private plugin: any) {
		super(app);
	}

	async onOpen(): Promise<void> {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("h2", { text: "使用频次 · 近 4 周" });
		contentEl.createEl("p", {
			text: "只统计入口点击（视图 / 命令）的 id 与时间，不涉及笔记内容。攒够一周后会按真实点击重排功能菜单的视图分组。",
		});

		const log = await loadUsageLog(this.plugin);
		const ranks = rankUsage(log, USAGE_RANK_WEEKS);
		if (!ranks.length) {
			contentEl.createEl("p", {
				text: "还没有点击记录。从功能菜单或命令面板打开几次视图后，这里就会出现数据。",
			});
			return;
		}

		const names = new Map<string, string>(
			VIEW_CATALOG.map((v) => [makeKey("view", v.type), v.name]),
		);
		const list = contentEl.createEl("ol");
		for (const r of ranks) {
			const label = names.get(r.key) ?? r.key.replace(/^(view|cmd):/, "");
			list.createEl("li", { text: `${label} · ${r.count} 次` });
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
