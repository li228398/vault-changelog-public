// 属性浏览器（P4/P5）的「属性级 / 值级动作」批量确认弹窗。
//
// 为什么自建：`BulkPropsModal` 的 UI 只暴露「添加 / 删除」两种模式（`modeCards` 仅 add / delete），
// 而引擎 `applyBulk` 早已支持 `set`（改值）/ `rename`（重命名）。本模块为这些无 UI 的动作
// 提供统一入口：预览 → 二次确认 → `applyBulk` + `plugin.pushBulkUndo`（可撤销）。
//
// 铁律：写文件一律走 `applyBulk`，绝不在视图里直接改文件。
import { App, Notice } from "obsidian";
import type VaultChangelogPlugin from "../main";
import { ModalShell } from "./modal-shell";
import { inline } from "./dom";
import {
	applyBulk,
	isPrivateField,
	previewBulkApply,
	type BulkApplyRequest,
} from "../commands/bulk-props";
import { auditLog } from "../core/audit-log";
import { chronicle } from "../core/chronicle";

export interface BulkActionOptions {
	/** Modal 标题栏。 */
	title: string;
	/** 正文说明（一句话讲清要做什么、作用范围）。 */
	detail: string;
	/** 红字警告（受管字段会被插件重新写回 / 系统字段 / 不可逆提示）。 */
	warning?: string;
	/** 系统字段等：禁止执行（按钮禁用）。 */
	blocked?: boolean;
	/** 要执行的请求（`files` 必填）。 */
	req: BulkApplyRequest;
	/** 成功后回调（用于刷新视图）。 */
	onDone?: () => void;
}

class BulkActionModal extends ModalShell {
	private plugin: VaultChangelogPlugin;
	private opts: BulkActionOptions;
	private previewEl: HTMLElement | null = null;
	private okBtn: HTMLButtonElement | null = null;

	constructor(plugin: VaultChangelogPlugin, opts: BulkActionOptions) {
		super(plugin.app);
		this.plugin = plugin;
		this.opts = opts;
	}

	async onOpen(): Promise<void> {
		const body = this.buildShell(this.opts.title, "pencil");

		const d = body.createEl("div");
		inline(d, { fontSize: "13px", color: "var(--text-normal)", lineHeight: "1.55", marginBottom: "8px" });
		d.setText(this.opts.detail);

		if (this.opts.warning) {
			const w = body.createEl("div");
			inline(w, {
				fontSize: "12.5px",
				color: "var(--text-warning)",
				lineHeight: "1.5",
				marginBottom: "8px",
				padding: "8px 10px",
				borderRadius: "8px",
				background: "color-mix(in srgb, var(--text-warning) 12%, transparent)",
			});
			w.setText("⚠ " + this.opts.warning);
		}

		this.previewEl = body.createEl("div");
		inline(this.previewEl, { fontSize: "13px", color: "var(--text-muted)", marginBottom: "4px" });
		this.previewEl.setText("正在计算影响范围…");

		const mkBtn = (text: string, primary: boolean) => {
			const b = this.footEl.createEl("button", { text });
			inline(b, {
				padding: "7px 16px",
				borderRadius: "8px",
				cursor: "pointer",
				border: primary ? "1px solid var(--interactive-accent)" : "1px solid var(--background-modifier-border)",
				background: primary ? "var(--interactive-accent)" : "var(--background-primary)",
				color: primary ? "var(--text-on-accent)" : "var(--text-normal)",
			});
			return b;
		};
		const cancel = mkBtn("取消", false);
		cancel.addEventListener("click", () => this.close());
		this.okBtn = mkBtn(this.opts.blocked ? "不可执行" : "确认执行", true);
		this.okBtn.disabled = !!this.opts.blocked;
		this.okBtn.addEventListener("click", () => void this.confirm());

		const preview = await previewBulkApply(this.plugin.app, this.opts.req);
		if (!this.previewEl) return; // 期间被关闭
		if (preview.willAffect > 0) {
			this.previewEl.setText(
				`将修改 ${preview.willAffect} 篇笔记${preview.skipped ? `（跳过 ${preview.skipped} 篇）` : ""}。执行后可一键撤销。`,
			);
		} else {
			this.previewEl.setText("没有需要改动的笔记。");
			if (this.okBtn) this.okBtn.disabled = true;
		}
	}

	private async confirm(): Promise<void> {
		const { record, applied } = await applyBulk(this.plugin.app, this.opts.req);
		if (applied > 0) {
			this.plugin.pushBulkUndo(record, this.opts.req);
			auditLog.record({
				op: "properties-apply",
				files: record.snapshots.map((s) => s.path),
				ok: true,
			});
			chronicle.opBulk(applied);
			this.plugin.app.workspace.trigger("vc:note-props-changed" as never);
		}
		new Notice(`✅ 已处理 ${applied} 篇笔记。可在命令面板「撤销上次批量操作」回滚。`);
		this.opts.onDone?.();
		this.close();
	}
}

/** 打开「批量动作」确认弹窗（含预览 + 撤销）。私有字段直接拒绝。 */
export function runBulkAction(plugin: VaultChangelogPlugin, opts: BulkActionOptions): void {
	const prop = opts.req.kind === "property" ? opts.req.propName ?? "" : "";
	if (prop && isPrivateField(prop)) {
		new Notice("⚠ 该属性属于你的私有字段，已禁止批量写入。");
		return;
	}
	new BulkActionModal(plugin, opts).open();
}

export interface PromptTextOptions {
	title: string;
	label: string;
	placeholder?: string;
	initial?: string;
	okText?: string;
	/** 校验：返回错误文案则禁用确定按钮。 */
	validate?: (v: string) => string | null;
}

/** 小输入框弹窗：返回用户输入（取消 / 关闭 = null）。 */
export function promptText(
	plugin: VaultChangelogPlugin,
	opts: PromptTextOptions,
): Promise<string | null> {
	return new Promise((resolve) => {
		new PromptModal(plugin.app, opts, resolve).open();
	});
}

class PromptModal extends ModalShell {
	private opts: PromptTextOptions;
	private done: (v: string | null) => void;
	private resolved = false;
	private input!: HTMLInputElement;
	private errEl: HTMLElement | null = null;
	private okBtn: HTMLButtonElement | null = null;

	constructor(app: App, opts: PromptTextOptions, done: (v: string | null) => void) {
		super(app);
		this.opts = opts;
		this.done = done;
	}

	async onOpen(): Promise<void> {
		const body = this.buildShell(this.opts.title, "pencil");
		const d = body.createEl("div");
		inline(d, { fontSize: "13px", color: "var(--text-normal)", marginBottom: "8px" });
		d.setText(this.opts.label);

		this.input = body.createEl("input", { cls: "vc-pt-prompt" });
		this.input.type = "text";
		this.input.value = this.opts.initial ?? "";
		this.input.placeholder = this.opts.placeholder ?? "";
		inline(this.input, {
			width: "100%",
			padding: "6px 8px",
			borderRadius: "6px",
			border: "1px solid var(--background-modifier-border)",
			background: "var(--background-primary)",
			color: "var(--text-normal)",
		});

		this.errEl = body.createEl("div");
		inline(this.errEl, { fontSize: "12px", color: "var(--text-error)", minHeight: "16px", marginTop: "4px" });

		const mkBtn = (text: string, primary: boolean) => {
			const b = this.footEl.createEl("button", { text });
			inline(b, {
				padding: "7px 16px",
				borderRadius: "8px",
				cursor: "pointer",
				border: primary ? "1px solid var(--interactive-accent)" : "1px solid var(--background-modifier-border)",
				background: primary ? "var(--interactive-accent)" : "var(--background-primary)",
				color: primary ? "var(--text-on-accent)" : "var(--text-normal)",
			});
			return b;
		};
		const cancel = mkBtn("取消", false);
		cancel.addEventListener("click", () => this.finish(null));
		this.okBtn = mkBtn(this.opts.okText ?? "确定", true);
		this.okBtn.addEventListener("click", () => this.finish(this.currentValue()));

		const check = () => {
			const v = this.currentValue();
			const err = v ? this.opts.validate?.(v) ?? null : "不能为空";
			if (this.errEl) this.errEl.setText(err ?? "");
			if (this.okBtn) this.okBtn.disabled = !!err;
		};
		this.input.addEventListener("input", check);
		this.input.addEventListener("keydown", (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				const v = this.currentValue();
				if (v && !(this.opts.validate?.(v) ?? null)) this.finish(v);
			}
		});
		check();
		window.setTimeout(() => {
			this.input.focus();
			this.input.select();
		}, 30);
	}

	private currentValue(): string {
		return this.input?.value.trim() ?? "";
	}

	private finish(v: string | null): void {
		if (this.resolved) return;
		this.resolved = true;
		this.done(v);
		this.close();
	}

	onClose(): void {
		if (!this.resolved) {
			this.resolved = true;
			this.done(null);
		}
	}
}
