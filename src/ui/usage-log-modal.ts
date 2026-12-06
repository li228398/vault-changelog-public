/**
 * 使用频次只读面板（跨插件一致性约定 §一：不做设置分区，改命令 + Modal）。
 * 数据来自独立的 usage-log.json，只记入口 id + 时间戳，不采集笔记内容。
 *
 * P6（2026-12-05）：收进 ModalShell，并把 `<ol>` 改成「名次 + 条形 + 次数」的排行条。
 * 频次是"相对量"，只给数字看不出差距；给一条按最大值归一的横条，一眼就知道谁是主力入口。
 */
import {
	loadUsageLog,
	makeKey,
	rankUsage,
	USAGE_RANK_WEEKS,
} from "../core/usage-log";
import { VIEW_CATALOG } from "../views/catalog";
import { ModalShell } from "./modal-shell";
import { buildEmptyState } from "./empty-state";

export class UsageLogModal extends ModalShell {
	constructor(app: any, private plugin: any) {
		super(app);
	}

	async onOpen(): Promise<void> {
		const body = this.buildShell("使用频次 · 近 4 周", "bar-chart-2", { size: "md" });
		body.addClass("vc-usage-modal");
		body.createDiv({
			cls: "vc-usage-lead",
			text: "只统计入口点击（视图 / 命令）的 id 与时间，不涉及笔记内容。攒够一周后会按真实点击重排功能菜单的视图分组。",
		});

		const log = await loadUsageLog(this.plugin);
		const ranks = rankUsage(log, USAGE_RANK_WEEKS);
		if (!ranks.length) {
			body.appendChild(
				buildEmptyState({
					icon: "mouse-pointer-click",
					text: "还没有点击记录",
					sub: "从功能菜单或命令面板打开几次视图，这里就会出现排行。",
				}),
			);
			this.addClose();
			return;
		}

		const names = new Map<string, string>(
			VIEW_CATALOG.map((v) => [makeKey("view", v.type), v.name]),
		);
		const max = Math.max(...ranks.map((r) => r.count), 1);
		const list = body.createDiv({ cls: "vc-usage-list" });
		ranks.forEach((r, i) => {
			const row = list.createDiv({ cls: "vc-usage-row" });
			row.createSpan({ cls: "vc-usage-rank", text: String(i + 1) });
			const main = row.createDiv({ cls: "vc-usage-main" });
			main.createDiv({ cls: "vc-usage-name", text: names.get(r.key) ?? r.key.replace(/^(view|cmd):/, "") });
			const bar = main.createDiv({ cls: "vc-usage-bar" });
			bar.createDiv({ cls: "vc-usage-bar-fill" }).style.setProperty("width", `${Math.round((r.count / max) * 100)}%`);
			row.createSpan({ cls: "vc-usage-count", text: `${r.count} 次` });
		});

		this.addClose();
	}

	private addClose(): void {
		const closeBtn = this.footEl.createEl("button", { text: "关闭" });
		closeBtn.addEventListener("click", () => this.close());
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
