// 统一空态组件（P2 空态收敛）。
// 此前各视图散用 .vc-empty / .vc-tree-empty / .vc-rp-empty / .vc-inbox-empty /
// .vc-bs-filter-empty / .vc-fcm-empty / .vc-today-empty 等多种 class，观感不一。
// 这里收敛为一个组件，按 R10 以 element.style 内联兜底为主（纯 CSS .vc-* 易被主题压制）。
// 视觉沿用「地层色板」：柔和文字 + 低饱和图标 + 可选副文案 + 可选引导按钮。

import { setIcon } from "obsidian";

export interface EmptyStateOptions {
	/** Lucide 图标名（如 "layers" / "inbox" / "search" / "file-text"）。默认 "layers"。 */
	icon?: string;
	/** 主文案（必填）。 */
	text: string;
	/** 可选副文案（更细的引导说明）。 */
	sub?: string;
	/** 可选引导按钮：点击执行某动作（如「去书架借阅」）。 */
	action?: {
		label: string;
		onClick: () => void;
		/** 是否主强调样式（琥珀底色），默认 true。 */
		primary?: boolean;
	};
	/**
	 * 紧凑档：用于仪表盘小卡片 / 窄容器（小图标 + 小留白 + 小字号）。
	 * 为什么需要：整幅空态（30px 图标 + 56px 上下留白）放进小卡片会直接把卡片撑爆，
	 * 于是历史上这些位置宁可用裸类 `.vc-empty` 也不肯用组件 —— 结果是"同一件事两条路径"。
	 * 给组件补一档紧凑密度，这类位置才能安心收编。
	 */
	compact?: boolean;
}

/**
 * 构建统一空态元素。调用方自行 append 到目标容器并负责清理（通常容器 .empty() 即可）。
 * 容器建议为 flex column 且留有 padding，本组件自身已内联居中兜底。
 */
export function buildEmptyState(opts: EmptyStateOptions): HTMLElement {
	const compact = opts.compact === true;
	const el = document.createElement("div");
	// 类名带档位修饰符：CSS 侧仍留一份降级样式（R10：主题可能压 .vc-*，内联兜底为准，二者同时给）
	el.className = "vc-empty-state" + (compact ? " vc-empty-state-compact" : "");
	// 外层：居中、留白、柔和
	el.style.setProperty("display", "flex");
	el.style.setProperty("flex-direction", "column");
	el.style.setProperty("align-items", "center");
	el.style.setProperty("justify-content", "center");
	el.style.setProperty("gap", compact ? "var(--vc-space-6)" : "var(--vc-space-8)");
	el.style.setProperty("text-align", "center", "important");
	el.style.setProperty(
		"padding",
		compact ? "var(--vc-space-8) var(--vc-space-10)" : "var(--vc-space-14) var(--vc-space-16)",
	);
	el.style.setProperty("color", "var(--text-muted)", "important");

	// 图标：低饱和地层色，弱透明，象征「等待沉积」
	// 注意：用原生 document.createElement，不依赖 Obsidian 运行时对 HTMLElement
	// prototype 的 createSpan/createDiv patch（jsdom 测试环境无该扩展，且更稳健）。
	const iconWrap = document.createElement("span");
	iconWrap.className = "vc-empty-state-icon";
	setIcon(iconWrap, opts.icon ?? "layers");
	iconWrap.style.setProperty("display", "inline-flex");
	iconWrap.style.setProperty("font-size", compact ? "18px" : "30px", "important");
	iconWrap.style.setProperty("opacity", "0.5", "important");
	iconWrap.style.setProperty("color", "color-mix(in srgb, var(--vc-moss) 70%, var(--text-muted))", "important");
	iconWrap.style.setProperty("line-height", "1", "important");
	el.appendChild(iconWrap);

	// 主文案
	const textEl = document.createElement("div");
	textEl.className = "vc-empty-state-text";
	textEl.textContent = opts.text;
	textEl.style.setProperty("font-size", compact ? "var(--vc-fs-md)" : "var(--vc-fs-lg)", "important");
	textEl.style.setProperty("line-height", "1.6", "important");
	textEl.style.setProperty("color", "var(--text-muted)", "important");
	textEl.style.setProperty("max-width", "320px");
	el.appendChild(textEl);

	// 副文案
	if (opts.sub) {
		const subEl = document.createElement("div");
		subEl.className = "vc-empty-state-sub";
		subEl.textContent = opts.sub;
		subEl.style.setProperty("font-size", compact ? "var(--vc-fs-xs)" : "var(--vc-fs-md)", "important");
		subEl.style.setProperty("line-height", "1.5", "important");
		subEl.style.setProperty("opacity", "0.75", "important");
		subEl.style.setProperty("max-width", "320px");
		el.appendChild(subEl);
	}

	// 引导按钮
	if (opts.action) {
		const primary = opts.action.primary ?? true;
		const btn = document.createElement("button");
		btn.className = "vc-empty-state-action";
		btn.textContent = opts.action.label;
		btn.style.setProperty("margin-top", "var(--vc-space-4)");
		btn.style.setProperty("cursor", "pointer", "important");
		btn.style.setProperty("font-size", "var(--vc-fs-md)", "important");
		btn.style.setProperty("padding", "var(--vc-space-4) var(--vc-space-14)");
		btn.style.setProperty("border-radius", "var(--vc-radius-md)", "important");
		btn.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
		if (primary) {
			btn.style.setProperty(
				"background",
				"color-mix(in srgb, var(--vc-amber) 16%, transparent)",
				"important",
			);
			btn.style.setProperty("color", "var(--text-normal)", "important");
			btn.style.setProperty("font-weight", "600", "important");
		} else {
			btn.style.setProperty("background", "var(--background-secondary)", "important");
			btn.style.setProperty("color", "var(--text-normal)", "important");
		}
		btn.addEventListener("click", () => opts.action!.onClick());
		el.appendChild(btn);
	}

	return el;
}
