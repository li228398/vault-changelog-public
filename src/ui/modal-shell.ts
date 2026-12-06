// 统一模态框脚手架（R12 信息架构 + R10 JS 内联兜底）。
// 规范结构：标题栏 + 反色子卡片区 + 底部操作栏。
// 本环境下自定义 .vc-* 类 CSS 常被主题静默压制，故视觉以 element.style 内联兜底为准，styles.css 仅补充降级。

import { Modal, setIcon } from "obsidian";

/** 子卡片选项：标题、可选图标、可选选中态、可选角标。 */
export interface ShellCardOptions {
	title: string;
	icon?: string;
	subtitle?: string;
	selected?: boolean;
	/** 右上角徽标文字（如「已用 3 篇」）。 */
	badge?: string;
	/** 点击整卡回调（用于可选项卡）。 */
	onClick?: () => void;
}

/** 构建反色子卡片（R12：独立子卡片带反色标题条）；内联兜底确保跨主题可靠。 */
export function buildShellCard(opts: ShellCardOptions): HTMLElement {
	const card = document.createElement("div");
	card.className = "vc-shell-card";
	card.style.setProperty("display", "block");
	card.style.setProperty("margin", "10px 0");
	card.style.setProperty("border-radius", "10px", "important");
	card.style.setProperty(
		"background",
		"color-mix(in srgb, var(--background-primary) 88%, var(--text-normal) 12%)",
		"important",
	);
	card.style.setProperty(
		"border",
		"1px solid color-mix(in srgb, var(--background-modifier-border) 70%, var(--text-faint) 30%)",
		"important",
	);
	card.style.setProperty("box-shadow", "0 1px 3px rgba(0,0,0,0.12)", "important");
	card.style.setProperty("overflow", "hidden");
	// 卡片是"内容块"，永不自身收缩：若被丢进受限高度的 column flex 容器
	// （如 .vc-stale-list 装 544 张），flex-shrink 会把它压成 0 高、只剩边框细线。
	// 此处统一兜底；块级流里 flex 被忽略，零风险。
	card.style.setProperty("flex", "0 0 auto");

	const head = card.createDiv({ cls: "vc-shell-card-head" });
	head.style.setProperty("display", "flex");
	head.style.setProperty("align-items", "center");
	head.style.setProperty("gap", "8px");
	head.style.setProperty("padding", "8px 12px");
	head.style.setProperty(
		"background",
		"color-mix(in srgb, var(--vc-moss) 22%, var(--background-primary))",
		"important",
	);
	head.style.setProperty(
		"border-bottom",
		"1px solid color-mix(in srgb, var(--background-modifier-border) 60%, var(--text-faint) 40%)",
		"important",
	);

	if (opts.icon) {
		const icon = head.createSpan({ cls: "vc-shell-card-icon" });
		setIcon(icon, opts.icon);
		icon.style.setProperty("color", "var(--vc-moss)", "important");
		icon.style.setProperty("display", "inline-flex");
	}
	const titleEl = head.createSpan({ cls: "vc-shell-card-title" });
	titleEl.textContent = opts.title;
	titleEl.style.setProperty("font-weight", "600", "important");
	titleEl.style.setProperty("flex", "1");
	titleEl.style.setProperty("color", "var(--text-normal)", "important");

	if (opts.badge) {
		const badge = head.createSpan({ cls: "vc-shell-card-badge" });
		badge.textContent = opts.badge;
		badge.style.setProperty("font-size", "11px", "important");
		badge.style.setProperty("opacity", "0.75", "important");
		badge.style.setProperty("padding", "1px 7px");
		badge.style.setProperty("border-radius", "999px", "important");
		badge.style.setProperty(
			"background",
			"color-mix(in srgb, var(--background-modifier-border) 60%, transparent)",
			"important",
		);
	}

	if (opts.subtitle) {
		const sub = card.createDiv({ cls: "vc-shell-card-sub" });
		sub.textContent = opts.subtitle;
		sub.style.setProperty("padding", "2px 12px 0");
		sub.style.setProperty("font-size", "12px", "important");
		sub.style.setProperty("opacity", "0.7", "important");
	}

	const body = card.createDiv({ cls: "vc-shell-card-body" });
	body.style.setProperty("padding", "10px 12px");
	// 标记必须打在 body 元素上：消费方用 card.querySelector("[data-body-el]")，
	// querySelector 只匹配后代，打在 card 自身会恒返回 null（陈旧笔记模态曾因此必崩）。
	body.dataset.bodyEl = "";

	if (opts.onClick) {
		card.style.setProperty("cursor", "pointer", "important");
		card.addEventListener("click", (e) => {
			if ((e.target as HTMLElement).closest("button")) return;
			opts.onClick!();
		});
	}

	if (opts.selected) markShellCardSelected(card);
	return card;
}

/** 标记子卡为选中态（地层色高亮 + 实线边框）。 */
export function markShellCardSelected(card: HTMLElement): void {
	card.style.setProperty(
		"border",
		"1px solid color-mix(in srgb, var(--vc-moss) 70%, var(--text-faint))",
		"important",
	);
	card.style.setProperty(
		"background",
		"color-mix(in srgb, var(--vc-moss) 10%, var(--background-primary))",
		"important",
	);
	card.style.setProperty("box-shadow", "0 0 0 2px color-mix(in srgb, var(--vc-moss) 35%, transparent)", "important");
}

// （阶段 3 清理）此处曾有 `markShellCardInactive()`：与 markShellCardSelected 配对
// 用于取消选中态。全项目 0 调用点——当前所有可选项卡均为一次性选择、无需取消，
// 故按"死代码"移除；若将来需要选项卡之间的选中态切换，可从 git 历史恢复。

/** 分节卡片选项（P4 起）：一个模态里要放 2–4 组互不从属的信息时用它。 */
export interface SectionCardOptions {
	title: string;
	icon?: string;
	/** 标题右侧的小字补充（如「可选」「2 项已选」）。 */
	badge?: string;
}

/**
 * 分节卡片：**轻量**版子卡片 —— 无独立反色标题条、无阴影，只是一条细线的分组框。
 *
 * 和 `buildShellCard` 的分工：
 * - `buildShellCard` = "同一层的多个并列对象"（每张卡是一个笔记/分组/候选），需要各自的头，
 *   所以有重色标题条 + 阴影；
 * - `buildSectionCard` = "同一对象的不同侧面"（时间区间 / 纳入范围 / 导出格式），
 *   一屏出现 3 个重头会变成三个方向同时喊话，故只留浅底 + 一行小节标题。
 *
 * 返回卡片 body，消费方往里填控件。
 */
export function buildSectionCard(parent: HTMLElement, opts: SectionCardOptions): HTMLElement {
	const card = parent.createDiv({ cls: "vc-sec-card" });
	const head = card.createDiv({ cls: "vc-sec-card-head" });
	if (opts.icon) {
		const ico = head.createSpan({ cls: "vc-sec-card-icon" });
		setIcon(ico, opts.icon);
	}
	head.createSpan({ cls: "vc-sec-card-title", text: opts.title });
	if (opts.badge) head.createSpan({ cls: "vc-sec-card-badge", text: opts.badge });
	const body = card.createDiv({ cls: "vc-sec-card-body" });
	body.dataset.bodyEl = "";
	return body;
}

/**
 * 外壳可选参数（G5）：不传等价于改造前的行为，老调用点零改动。
 * 只放"跨模态都会用到"的两项，别长成第二个 settings。
 */
export interface ShellOptions {
	/**
	 * 破坏性操作：左侧 3px 警示竖线 + 标题图标转红 + 底栏 `mod-warning` 按钮转红。
	 * 刻意**不**给整条标题栏上色——一屏只允许一种底，警示靠线与按钮表态。
	 */
	danger?: boolean;
	/** 宽度档位：sm=420（确认框 / 改个名）、md=560（默认）、lg=780（列表 / 双栏）。 */
	size?: "sm" | "md" | "lg";
}

/**
 * 统一模态框基类：标题栏 + 主体 + 底部操作栏。
 * 子类在 onOpen 中调用 this.buildShell(title, icon?) 初始化结构，再往 this.body / this.foot 填充。
 * 居中样式内联兜底（R10：本环境 .vc-* 类 CSS 不可靠）。
 */
export class ModalShell extends Modal {
	protected bodyEl!: HTMLElement;
	protected footEl!: HTMLElement;
	private headTitleEl: HTMLElement | null = null;

	/** 初始化外壳（标题栏 + 主体 + 底栏），返回主体元素供填充。 */
	protected buildShell(title: string, icon?: string, opts: ShellOptions = {}): HTMLElement {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.style.setProperty("padding", "0");
		// P0（2026-11-14）：唯一滚动落在 .vc-shell-body 或消费方自建的双栏，
		// 外层 .modal-content 不能再 auto，否则内外两层都能滚、底栏位置会漂。
		contentEl.style.setProperty("overflow", "hidden");

		const shell = contentEl.createDiv({ cls: "vc-shell" });
		shell.style.setProperty("display", "flex");
		shell.style.setProperty("flex-direction", "column");
		shell.style.setProperty("max-height", "82vh");
		shell.style.setProperty("min-width", "320px");
		// 宽度档位（G5）：不传 = 沿用原来自适应宽度（零改动）；传了才定宽
		if (opts.size) {
			const width = opts.size === "sm" ? "420px" : opts.size === "lg" ? "780px" : "560px";
			shell.style.setProperty("width", width);
			shell.style.setProperty("max-width", "92vw");
		}
		shell.style.setProperty("border-radius", "12px", "important");
		shell.style.setProperty("overflow", "hidden");
		shell.style.setProperty(
			"background",
			"var(--background-primary)",
			"important",
		);
		shell.style.setProperty(
			"border",
			"1px solid var(--background-modifier-border)",
			"important",
		);

		const head = shell.createDiv({ cls: "vc-shell-head" });
		if (opts.danger) head.addClass("is-danger");
		// 破坏性档（2026-12-05 收敛）：**不整条染红**。警示只落在三处——左侧 3px 竖线、
		// 标题图标、底栏主按钮；标题条底色保持与普通模态同一族，避免"一屏两种对立底色"。
		const accent = opts.danger ? "var(--vc-danger, #b4534b)" : "var(--vc-moss)";
		head.style.setProperty("display", "flex");
		head.style.setProperty("align-items", "center");
		head.style.setProperty("gap", "8px");
		head.style.setProperty("padding", "12px 16px");
		head.style.setProperty(
			"background",
			opts.danger
				? "var(--background-primary)"
				: `color-mix(in srgb, ${accent} 16%, var(--background-primary))`,
			"important",
		);
		if (opts.danger) {
			head.style.setProperty("border-left", "3px solid var(--vc-danger, #b4534b)", "important");
		}
		head.style.setProperty(
			"border-bottom",
			"1px solid var(--background-modifier-border)",
			"important",
		);
		if (icon) {
			const ico = head.createSpan({ cls: "vc-shell-head-icon" });
			setIcon(ico, icon);
			ico.style.setProperty("color", accent, "important");
			ico.style.setProperty("display", "inline-flex");
		}
		const titleEl = head.createSpan({ cls: "vc-shell-head-title" });
		titleEl.textContent = title;
		this.headTitleEl = titleEl;
		titleEl.style.setProperty("font-weight", "700", "important");
		titleEl.style.setProperty("font-size", "15px", "important");
		titleEl.style.setProperty("flex", "1");
		titleEl.style.setProperty("color", "var(--text-normal)", "important");

		// 这里**不再**自建关闭按钮：Obsidian 的 Modal 本身就会渲染右上角
		// `.modal-close-button`，再画一个 ✕ 会出现「两个叉」。
		// 桌面/移动端原生按钮均可用，删掉自定义的即可全站统一。

		const body = shell.createDiv({ cls: "vc-shell-body" });
		body.style.setProperty("padding", "14px 16px");
		body.style.setProperty("overflow-y", "auto");
		body.style.setProperty("flex", "1");
		this.bodyEl = body;

		const foot = shell.createDiv({ cls: "vc-shell-foot" });
		foot.style.setProperty("display", "flex");
		foot.style.setProperty("justify-content", "flex-end");
		foot.style.setProperty("gap", "8px");
		foot.style.setProperty("padding", "10px 16px");
		foot.style.setProperty(
			"border-top",
			"1px solid var(--background-modifier-border)",
			"important",
		);
		foot.style.setProperty("background", "var(--background-secondary)", "important");
		this.footEl = foot;

		this.forceCenter();
		return body;
	}

	/** 动态更新标题栏文案（如列表类 Modal 重渲染时）。 */
	protected setShellTitle(title: string): void {
		if (this.headTitleEl) this.headTitleEl.textContent = title;
	}

	/** 内联居中兜底（R10：纯 CSS .vc-* 不可靠）。 */
	protected forceCenter(): void {
		const { modalEl } = this;
		modalEl.style.setProperty("display", "flex");
		modalEl.style.setProperty("align-items", "center");
		modalEl.style.setProperty("justify-content", "center");
		modalEl.style.setProperty("padding", "16px");
		const box = modalEl.querySelector(".modal-content") as HTMLElement | null;
		if (box) {
			box.style.setProperty("width", "auto");
			box.style.setProperty("max-width", "92vw");
			box.style.setProperty("background", "transparent", "important");
			box.style.setProperty("box-shadow", "none", "important");
		}
	}
}
