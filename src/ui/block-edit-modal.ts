// 块编辑弹窗（2026-10-25 加）。
// ------------------------------------------------------------------
// 为什么要有它：移动端块手柄画在段落行首（宽 16 + 右 2 = 18px），手指去点"第一个字"时
// 经常偏到手柄上 → 弹出动作条而不是把光标放进正文，改字就没法开始。用户原话
// 「手柄导致我移动端的光标很难放到正文行首……不如新增一个块编辑直接编辑段落正文」。
//
// 形态：把这一块的 **Markdown 原文**摊进一个大文本框，改完点「保存」写回（一次 dispatch，
// Ctrl+Z 一步撤销）。不做富文本 / 预览 —— 原文即所见，改什么写什么，不会被格式转换偷改。
//
// 交互细节：
//   · 打开即聚焦并**把光标放到末尾**（改结尾最常见）；
//   · Ctrl/Cmd + Enter = 保存，Esc / 右上角 ✕ = 取消（Obsidian Modal 原生行为）；
//   · 内容为空 / 只有一个换行 → 拦住并提示去用「删除块」（空块写回去等于留一行空白）；
//   · `onSave` 返回 false = 不改、弹窗留着（让用户接着改，不白丢输入）。

import { App, Notice } from "obsidian";
import { normalizeBlockEditText } from "../core/block-action-plan";
import { ModalShell } from "./modal-shell";
import { swallow } from '../core/swallow'

export interface BlockEditOptions {
	/** 标题（含行号 / 块形态）。 */
	title: string;
	/** 摊进文本框的原文。 */
	text: string;
	/** 一行说明（可省）。 */
	hint?: string;
	/**
	 * 保存回调。返回 `false` = 这次不落盘（如正文在编辑期间被别处改过），弹窗保持打开。
	 */
	onSave: (text: string) => boolean | void;
}

/** 打开块编辑弹窗（调用方负责算好原文与区间）。 */
export function openBlockEditModal(app: App, opts: BlockEditOptions): void {
	new BlockEditModal(app, opts).open();
}

class BlockEditModal extends ModalShell {
	private ta: HTMLTextAreaElement | null = null;

	constructor(
		app: App,
		private opts: BlockEditOptions,
	) {
		super(app);
	}

	onOpen(): void {
		const body = this.buildShell(this.opts.title, "pencil");

		const hint = body.createEl("p", {
			cls: "vc-boe-hint",
			text:
				this.opts.hint ??
				"改的是这一块的 Markdown 原文（列表符号、行尾 ^锚点 都在里面）；保存后 Ctrl/Cmd+Z 可撤销。",
		});
		hint.style.setProperty("margin", "0 0 8px");
		hint.style.setProperty("font-size", "12px");
		hint.style.setProperty("line-height", "1.6");
		hint.style.setProperty("color", "var(--text-muted)");

		// 内联兜底（R10：本环境 .vc-* 类 CSS 常被主题压制，视觉以内联为准，styles.css 只补降级）
		const ta = body.createEl("textarea", { cls: "vc-boe-text" });
		ta.value = this.opts.text;
		ta.spellcheck = false;
		ta.setAttribute("aria-label", "块内容（Markdown 原文）");
		ta.style.setProperty("box-sizing", "border-box");
		ta.style.setProperty("display", "block");
		ta.style.setProperty("width", "100%");
		ta.style.setProperty("min-width", "min(560px, 78vw)");
		ta.style.setProperty("min-height", "34vh");
		ta.style.setProperty("max-height", "56vh");
		ta.style.setProperty("padding", "10px 12px");
		ta.style.setProperty("border-radius", "8px");
		ta.style.setProperty("resize", "vertical");
		ta.style.setProperty("line-height", "1.7");
		ta.style.setProperty("font-size", "14px");
		ta.style.setProperty(
			"font-family",
			"var(--font-monospace, ui-monospace, SFMono-Regular, Menlo, monospace)",
		);
		ta.style.setProperty("background", "var(--background-primary-alt, var(--background-secondary))");
		ta.style.setProperty("color", "var(--text-normal)");
		ta.style.setProperty("border", "1px solid var(--background-modifier-border)");
		ta.addEventListener("keydown", (ev: KeyboardEvent) => {
			if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
				ev.preventDefault();
				this.save();
			}
		});
		this.ta = ta;

		// 聚焦 + 光标落到末尾：手机上不 focus 的话键盘不弹，还得再点一次文本框
		window.setTimeout(() => {
			const el = this.ta;
			if (!el) return;
			el.focus();
			const n = el.value.length;
			try {
				el.setSelectionRange(n, n);
			} catch (e) {
			  /* 个别输入法不支持，忽略 */
			  swallow('ui/block-edit-modal:silent', e)
			}
		}, 0);

		const cancel = document.createElement("button");
		cancel.className = "vc-boe-cancel";
		cancel.setAttribute("type", "button");
		cancel.textContent = "取消";
		cancel.addEventListener("click", () => this.close());
		this.footEl.appendChild(cancel);

		const ok = document.createElement("button");
		// mod-cta = Obsidian 的"主按钮"档（主题自己决定强调色）
		ok.className = "vc-boe-ok mod-cta";
		ok.setAttribute("type", "button");
		ok.textContent = "保存";
		ok.addEventListener("click", () => this.save());
		this.footEl.appendChild(ok);
	}

	/** 保存：归一 → 空内容拦截 → 交给宿主写回（返回 false 就留着弹窗）。 */
	private save(): void {
		const el = this.ta;
		if (!el) return;
		const next = normalizeBlockEditText(el.value);
		if (!next.trim()) {
			// 空块写回去等于在正文里留一行空白 —— 那不是编辑，是删除，指回专门的动作
			new Notice("内容为空：要删掉这一块，请用动作条里的「删除块」");
			return;
		}
		const keep = this.opts.onSave(next);
		if (keep === false) return; // 宿主拒绝（如正文已被别处改动）→ 弹窗留着，输入不丢
		this.close();
	}

	onClose(): void {
		this.ta = null;
		this.contentEl.empty();
	}
}
