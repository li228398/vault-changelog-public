// 通用 DOM 内联样式工具：在 R10 铁律（.vc-* 纯 CSS 会被主题压制）下，
// 所有强调视觉必须用 JS 内联兜底。本模块集中导出 inline / errorBanner，
// 避免各处重复实现、也保证错误提示在暗主题下一定可见。

// CSSStyleDeclaration.setProperty 只接受 **kebab-case** 属性名：传入驼峰名
// （borderRadius / flexWrap / maxHeight / overflowY …）会被**静默忽略**——
// cssText 为空、不抛错、样式整体失效。本模块是全仓通用的内联入口，调用点
// 大量写驼峰（如 bulk-props-modal 的 borderRadius/fontSize/flexWrap），
// 故在此统一转换，与 incomplete-notes-view / change-ruler 的 vis()/lay() 口径一致。
function toKebab(key: string): string {
	return key.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
}

/** 用 JS 内联注入样式（带 !important），绕过主题对 .vc-* 类的压制。 */
export function inline(el: HTMLElement, styles: Record<string, string>): void {
	for (const [k, v] of Object.entries(styles)) el.style.setProperty(toKebab(k), v, "important");
}

export interface ErrorBannerOpts {
	/** 错误主信息（纯文本）。 */
	message: string;
	/** 可选堆栈/细节，以 <pre> 形式展示（自动截断到 12 帧）。 */
	stack?: string;
	/** 可选「重试」按钮回调。 */
	retry?: () => void;
	/** 重试按钮文案，默认「重试」。 */
	retryText?: string;
}

/**
 * 统一的错误提示条：柔和红底 + 左侧强调条 + --text-normal 文字色（绝不用 --text-error 当文字色，遵循 R10）。
 * 返回根元素，调用方可在其基础上继续挂载按钮等。
 */
export function errorBanner(parent: HTMLElement, opts: ErrorBannerOpts): HTMLElement {
	const err = parent.createDiv({ cls: "vc-error" });
	inline(err, {
		padding: "10px 12px",
		"border-radius": "8px",
		"border-left": "3px solid var(--text-error, #e5534b)",
		background: "color-mix(in srgb, var(--text-error, #e5534b) 14%, var(--background-primary))",
		color: "var(--text-normal)",
		margin: "8px 0",
		"font-size": "var(--font-smaller)",
		"white-space": "pre-wrap",
		"word-break": "break-word",
	});
	err.createSpan({ text: opts.message });
	if (opts.stack) {
		const frames = opts.stack
			.split("\n")
			.slice(1)
			.map((l) => l.trim())
			.slice(0, 12);
		if (frames.length) {
			const pre = err.createEl("pre", { cls: "vc-error-stack" });
			inline(pre, {
				"margin-top": "6px",
				"font-size": "var(--font-smallest)",
				"line-height": "1.4",
				color: "var(--text-normal)",
				"white-space": "pre-wrap",
				"word-break": "break-word",
			});
			pre.textContent = frames.join("\n");
		}
	}
	if (opts.retry) {
		const btn = err.createEl("button", {
			text: opts.retryText ?? "重试",
			cls: "vc-tool-btn",
		});
		btn.addEventListener("click", opts.retry);
	}
	return err;
}
