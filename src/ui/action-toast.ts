// 操作反馈浮层（Toast）：比系统 Notice 更醒目，且可带「撤销」按钮。
//
// 为什么不用 Notice：书架的状态按钮（借阅/已读/重置）点击后笔记会换层，
// 原书卡被重绘销毁——卡内无法留下确认痕迹；而 Notice 在右上角一闪而过、
// 无图标无操作，常被误判为「点了没反应」。本组件固定在视口底部居中，
// 带图标 + 主副文案 + 可选操作，停留更久，鼠标悬停暂停关闭。
//
// 视觉遵循 R10：纯 CSS `.vc-*` 易被主题压制，关键视觉用内联 setProperty 兜底。
// 遵循 R13：布局属性（width/max-width/padding）不带 important，避免阻断移动端 @media 覆写；
// 视觉与定位守卫（position/inset/z-index/background/border*/box-shadow/transform）保留 important。

import { Notice, setIcon } from "obsidian";

export interface ToastAction {
	label: string;
	onClick: () => void;
}

export interface ActionToastOptions {
	/** Lucide 图标名（如 "check-circle" / "book-open" / "rotate-ccw"）。默认 "check-circle"。 */
	icon?: string;
	/** 色调：success=青苔绿 / warn=琥珀 / error=错误红。默认 success。 */
	tone?: "success" | "warn" | "error";
	/** 主文案（必填），如「借阅成功」。 */
	title: string;
	/** 副文案，如「笔记名 → 在读」。 */
	sub?: string;
	/** 可选操作按钮（如「撤销」）。 */
	action?: ToastAction;
	/** 自动关闭毫秒数；0 = 不自动关闭。默认 4500。 */
	duration?: number;
}

const TONE_COLOR: Record<string, string> = {
	success: "var(--vc-moss)",
	warn: "var(--vc-amber)",
	error: "var(--text-error)",
};

let host: HTMLElement | null = null;
let hideTimer: number | null = null;

/** 全局单例宿主容器（挂到 body，脱离视图 DOM，视图重绘不影响它）。 */
function ensureHost(): HTMLElement {
	if (host && host.isConnected) return host;
	host = document.createElement("div");
	host.className = "vc-toast-host";
	// 定位守卫（R13 白名单：position / inset / z-index / transform 可保留 important）
	host.style.setProperty("position", "fixed", "important");
	host.style.setProperty("left", "50%", "important");
	host.style.setProperty("bottom", "48px", "important");
	host.style.setProperty("transform", "translateX(-50%)", "important");
	host.style.setProperty("z-index", "9999", "important");
	// 宿主不吃事件，只有 toast 本体吃（避免遮挡下方内容点击）
	host.style.setProperty("pointer-events", "none", "important");
	// 布局属性不带 important，移动端 @media 可覆写
	host.style.setProperty("width", "max-content");
	host.style.setProperty("max-width", "min(92vw, 460px)");
	document.body.appendChild(host);
	return host;
}

function clearTimer(): void {
	if (hideTimer !== null) {
		window.clearTimeout(hideTimer);
		hideTimer = null;
	}
}

/**
 * 显示操作反馈浮层。连续调用时新浮层替换旧的（不堆叠）。
 * 极端情况下（body 不可用）回退为系统 Notice，保证反馈不丢失。
 */
export function showActionToast(opts: ActionToastOptions): void {
	const tone = opts.tone ?? "success";
	const color = TONE_COLOR[tone] ?? TONE_COLOR.success;
	const duration = opts.duration ?? 4500;

	try {
		const h = ensureHost();
		clearTimer();
		// 用 textContent 清空（不依赖 Obsidian 的 HTMLElement.empty() 扩展，jsdom 测试环境更安全）
		h.textContent = "";

		const box = document.createElement("div");
		box.className = `vc-toast vc-toast-${tone}`;
		box.setAttribute("role", "status");
		box.style.setProperty("display", "flex", "important");
		box.style.setProperty("align-items", "center", "important");
		box.style.setProperty("gap", "10px", "important");
		box.style.setProperty("pointer-events", "auto", "important");
		box.style.setProperty("padding", "10px 12px");
		box.style.setProperty("border-radius", "var(--radius-m, 10px)", "important");
		box.style.setProperty("background", "var(--background-primary)", "important");
		box.style.setProperty(
			"border",
			`1px solid color-mix(in srgb, ${color} 45%, transparent)`,
			"important",
		);
		box.style.setProperty("box-shadow", "0 8px 28px rgba(0,0,0,.28)", "important");
		box.style.setProperty("color", "var(--text-normal)", "important");
		box.style.setProperty("font-size", "13px", "important");
		box.style.setProperty("line-height", "1.45", "important");
		box.style.setProperty("animation", "vc-toast-in .18s ease-out", "important");

		// 左侧色条（强化色调识别）
		const bar = document.createElement("span");
		bar.style.setProperty("width", "3px", "important");
		bar.style.setProperty("align-self", "stretch", "important");
		bar.style.setProperty("border-radius", "2px", "important");
		bar.style.setProperty("background", color, "important");
		bar.style.setProperty("flex-shrink", "0", "important");
		box.appendChild(bar);

		// 图标
		const icon = document.createElement("span");
		icon.className = "vc-toast-icon";
		setIcon(icon, opts.icon ?? "check-circle");
		icon.style.setProperty("display", "inline-flex", "important");
		icon.style.setProperty("flex-shrink", "0", "important");
		icon.style.setProperty("color", color, "important");
		box.appendChild(icon);

		// 文案区
		const textWrap = document.createElement("div");
		textWrap.style.setProperty("display", "flex", "important");
		textWrap.style.setProperty("flex-direction", "column", "important");
		textWrap.style.setProperty("gap", "2px", "important");
		textWrap.style.setProperty("min-width", "0", "important");

		const title = document.createElement("div");
		title.className = "vc-toast-title";
		title.textContent = opts.title;
		title.style.setProperty("font-size", "13px", "important");
		title.style.setProperty("font-weight", "600", "important");
		title.style.setProperty("color", "var(--text-normal)", "important");
		textWrap.appendChild(title);

		if (opts.sub) {
			const sub = document.createElement("div");
			sub.className = "vc-toast-sub";
			sub.textContent = opts.sub;
			sub.style.setProperty("font-size", "12px", "important");
			sub.style.setProperty("color", "var(--text-muted)", "important");
			// 长文件名换行而不是撑破浮层
			sub.style.setProperty("overflow-wrap", "anywhere", "important");
			textWrap.appendChild(sub);
		}
		box.appendChild(textWrap);

		// 关闭计时（悬停暂停，给足阅读/点击时间）
		const close = () => {
			clearTimer();
			if (box.isConnected) box.remove();
			if (host && host.children.length === 0 && host.isConnected) host.remove();
			host = null;
		};
		const arm = () => {
			clearTimer();
			if (duration > 0) hideTimer = window.setTimeout(close, duration);
		};
		box.addEventListener("mouseenter", clearTimer);
		box.addEventListener("mouseleave", arm);

		// 操作按钮（如「撤销」）
		if (opts.action) {
			const btn = document.createElement("button");
			btn.className = "vc-toast-action";
			btn.textContent = opts.action.label;
			btn.style.setProperty("flex-shrink", "0", "important");
			btn.style.setProperty("cursor", "pointer", "important");
			btn.style.setProperty("font-size", "12px", "important");
			btn.style.setProperty("padding", "4px 10px");
			btn.style.setProperty("border-radius", "999px", "important");
			btn.style.setProperty(
				"border",
				`1px solid color-mix(in srgb, ${color} 45%, transparent)`,
				"important",
			);
			btn.style.setProperty(
				"background",
				`color-mix(in srgb, ${color} 14%, transparent)`,
				"important",
			);
			btn.style.setProperty("color", "var(--text-normal)", "important");
			btn.style.setProperty("font-weight", "600", "important");
			btn.addEventListener("click", () => {
				close();
				opts.action!.onClick();
			});
			box.appendChild(btn);
		}

		// 关闭叉
		const x = document.createElement("button");
		x.className = "vc-toast-close";
		x.setAttribute("aria-label", "关闭");
		x.textContent = "✕";
		x.style.setProperty("flex-shrink", "0", "important");
		x.style.setProperty("cursor", "pointer", "important");
		x.style.setProperty("background", "transparent", "important");
		x.style.setProperty("border", "none", "important");
		x.style.setProperty("color", "var(--text-faint)", "important");
		x.style.setProperty("font-size", "12px", "important");
		x.style.setProperty("padding", "0 2px");
		x.addEventListener("click", close);
		box.appendChild(x);

		h.appendChild(box);
		arm();
	} catch {
		// 兜底：浮层不可用时退回系统 Notice，保证一定有反馈
		new Notice(`${opts.title}${opts.sub ? "：" + opts.sub : ""}`);
	}
}

/** 立即关闭当前浮层（视图关闭等场景调用，避免残留）。 */
export function hideActionToast(): void {
	clearTimer();
	if (host && host.isConnected) host.remove();
	host = null;
}
