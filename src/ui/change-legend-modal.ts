import { App, Modal } from "obsidian";

const GREEN = "rgb(46, 160, 67)";
const AMBER = "rgb(224, 168, 0)";

/**
 * 「变更高亮 · 图例与帮助」模态：用大白话给（非技术的）用户讲清
 * 绿色 / 琥珀黄各代表什么，以及「为什么有时候没亮」的常见原因。
 * 直接回应「粘贴没亮以为是 bug」这类误解——把机制摊开说清楚，比改算法更治本。
 */
export class ChangeLegendModal extends Modal {
	constructor(app: App) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("vc-change-legend");
		this.titleEl.setText("变更高亮 · 图例与帮助");

		contentEl.createEl("p", {
			text:
				"编辑笔记时，插件会把「昨日或更早的最近稳定版本（基线）以来」的改动标出来：" +
				"右侧一条「变更总览条」按整篇高度标出色块，文档内对应行也有左侧强调条 + 淡背景。",
			cls: "vc-muted",
		});

		const legend = contentEl.createDiv({ cls: "vc-legend-list" });
		this.row(
			legend,
			GREEN,
			"绿色：真·新增 / 修改",
			"基线里没有、或与基线不同的内容。手打的新句子、从别处（网页 / 其他文档）复制来的全新内容，都是绿色。",
		);
		this.row(
			legend,
			AMBER,
			"琥珀黄：同篇复制 / 搬移",
			"从同一篇笔记里复制或挪动来的内容——它的文字已完整存在于你上次记录的版本里。整体迁移可以标出；在不变内容之间交错挪位暂标不出（行级算法限制）。",
		);

		const notes = contentEl.createDiv({ cls: "vc-legend-notes" });
		notes.createEl("h3", { text: "为什么有时候「没亮」？" });
		const ul = notes.createEl("ul");
		this.bullet(
			ul,
			"贴回原处、或覆盖相同内容：文档相对基线其实没变 → 不标记（绿和黄都正常，不是 bug）。",
		);
		this.bullet(
			ul,
			"文档过大（>300KB）时，内联背景与右侧总览条都会暂停（避免卡顿）；一次新增超过 800 行时只暂停内联背景，总览条仍可用。",
		);
		this.bullet(
			ul,
			"文件还没有被记录过历史版本：尚未建立基线；先做过一次改动或打开过看板即可。",
		);
		this.bullet(
			ul,
			"交错移动：把一段在不变内容之间挪位置，目前算法标不出黄（已知限制）。",
		);

		notes.createEl("h3", { text: "「基线」是什么？" });
		notes.createEl("p", {
			text:
				"基线是「昨日或更早的最近稳定版本」（跳过当日临时快照），取到后按文件冻结、打字不漂移；切换或关闭文件时才重新解析；" +
				"相关开关在「设置 → 更好的仓库 → ⏳ 时间旅行」分区（总览条 / 内联 diff / 导航浮条等多个开关）。",
			cls: "vc-muted",
		});

		const footer = contentEl.createDiv({ cls: "vc-legend-footer" });
		footer
			.createEl("button", { text: "明白了", cls: "mod-cta" })
			.addEventListener("click", () => this.close());
	}

	private row(parent: HTMLElement, color: string, title: string, desc: string): void {
		const item = parent.createDiv({ cls: "vc-legend-row" });
		const sw = item.createDiv({ cls: "vc-legend-swatch" });
		sw.style.background = color;
		const text = item.createDiv({ cls: "vc-legend-text" });
		text.createEl("div", { text: title, cls: "vc-legend-title" });
		text.createEl("div", { text: desc, cls: "vc-muted" });
	}

	private bullet(ul: HTMLElement, text: string): void {
		ul.createEl("li", { text });
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
