import { App, Modal, Notice, setIcon } from "obsidian";
import { ModalShell } from "./modal-shell";
import { ErrorLogManager } from "../core/log";
import {
	RANGE_PRESETS, EMPTY_RANGE, resolveRange, rangeLabel, inRange, parseLocaleTimestamp,
	type DateRange, type DateRangePreset,
} from "../core/date-range";

// 日志存储与便捷函数已下沉到 core/log，与 UI 解耦。
// 原因：数据层（backends/snapshot-store 等）若从本文件 import logWarn，
// 会连带加载 modal-shell（依赖 window/document），在 node 环境的单测里
// 一旦调用 logWarn 就抛 ReferenceError: window is not defined
// （基线验证：snapshot-store / snapshot-store-sharding 两套件共 5 例失败）。
// 数据层应直接从 ../core/log 导入；此处 re-export 只为保持既有 UI 侧
// import 点兼容，避免全量改写十几个文件。
export { logError, logWarn, logInfo } from "../core/log";
export type { ErrorLogEntry } from "../core/log";

/** 错误日志面板 Modal */
export class ErrorLogPanel extends ModalShell {
	private manager = ErrorLogManager.getInstance();
	private unsubscribe?: () => void;
	private badgeEl?: HTMLElement;
	private listEl?: HTMLElement;

	// 自定义日期范围，与「复制筛选结果」联动
	private range: DateRange = EMPTY_RANGE;
	private currentPreset: DateRangePreset = "all";
	private rangeChips = new Map<DateRangePreset, HTMLElement>();
	// 级别筛选：与日期范围叠加；两者都只影响展示与复制，不改存储
	private level: "all" | "error" | "warn" | "info" = "all";
	private levelChips = new Map<string, HTMLElement>();
	private fromInput?: HTMLInputElement;
	private toInput?: HTMLInputElement;

	constructor(app: App) {
		super(app);
	}

	async onOpen(): Promise<void> {
		const contentEl = this.buildShell("错误与运行日志", "search");
		this.modalEl.addClass("vc-modal-wide");
		this.modalEl.addClass("vc-error-log-modal");
		contentEl.addClass("vc-error-log-panel");

		this.badgeEl = contentEl.createSpan({ cls: "vc-error-log-badge" });
		this.updateBadge();

		// 级别条：三档 + 全部；与日期范围叠加
		const levelBar = contentEl.createDiv({ cls: "vc-elog-datebar vc-elog-levelbar" });
		levelBar.createSpan({ cls: "vc-elog-datehint", text: "级别" });
		const levelRow = levelBar.createDiv({ cls: "vc-elog-datepresets" });
		for (const [key, label] of [["all", "全部"], ["error", "错误"], ["warn", "警告"], ["info", "信息"]] as const) {
			const chip = levelRow.createEl("button", { cls: "vc-tool-btn vc-elog-chip", text: label });
			chip.addEventListener("click", () => {
				this.level = key;
				this.refresh();
			});
			this.levelChips.set(key, chip);
		}
		// 日期条：预设 + 自定义起止；两者叠加后作用于列表与复制
		const dateBar = contentEl.createDiv({ cls: "vc-elog-datebar" });
		dateBar.createSpan({ cls: "vc-elog-datehint", text: "日期" });
		const presets = dateBar.createDiv({ cls: "vc-elog-datepresets" });
		for (const p of RANGE_PRESETS) {
			const chip = presets.createEl("button", { cls: "vc-tool-btn vc-elog-chip", text: p.label });
			chip.addEventListener("click", () => {
				if (this.fromInput) this.fromInput.value = "";
				if (this.toInput) this.toInput.value = "";
				this.range = resolveRange(p.key);
				this.currentPreset = p.key;
				this.refresh();
			});
			this.rangeChips.set(p.key, chip);
		}
		const fromWrap = dateBar.createDiv({ cls: "vc-elog-datefield" });
		fromWrap.createSpan({ text: "从", cls: "vc-elog-datehint" });
		this.fromInput = fromWrap.createEl("input", { cls: "vc-elog-dateinput" });
		this.fromInput.type = "date";
		this.fromInput.addEventListener("change", () => this.applyCustomRange());
		const toWrap = dateBar.createDiv({ cls: "vc-elog-datefield" });
		toWrap.createSpan({ text: "到", cls: "vc-elog-datehint" });
		this.toInput = toWrap.createEl("input", { cls: "vc-elog-dateinput" });
		this.toInput.type = "date";
		this.toInput.addEventListener("change", () => this.applyCustomRange());

		const clearBtn = document.createElement("button");
		clearBtn.className = "vc-tool-btn";
		clearBtn.textContent = "清空";
		clearBtn.addEventListener("click", () => {
			this.manager.clear();
			new Notice("日志已清空");
		});
		this.footEl.appendChild(clearBtn);

		const copyAllBtn = document.createElement("button");
		copyAllBtn.className = "vc-tool-btn";
		copyAllBtn.textContent = "复制筛选结果";
		copyAllBtn.title = "按当前日期筛选复制；未筛选即复制全部";
		copyAllBtn.addEventListener("click", () => this.copyAll());
		this.footEl.appendChild(copyAllBtn);

		// 日志列表容器
		this.listEl = contentEl.createDiv({ cls: "vc-error-log-list" });
		this.refresh();

		// 订阅更新
		this.unsubscribe = this.manager.onChange(() => this.refresh());
	}

	private applyCustomRange(): void {
		this.currentPreset = "custom";
		this.range = resolveRange("custom", this.fromInput?.value, this.toInput?.value);
		this.refresh();
	}

	/** 当前日期范围内的日志（日期筛选只影响展示与复制，不改存储）。 */
	private visible() {
		return this.manager.getAll().filter((e) => {
			if (this.level !== "all" && e.level !== this.level) return false;
			const ts = typeof e.ts === "number" ? e.ts : parseLocaleTimestamp(e.timestamp);
			return inRange(ts ?? NaN, this.range);
		});
	}

	private updateBadge(): void {
		if (!this.badgeEl) return;
		const total = this.manager.getCount();
		const rangeText = this.range.from == null && this.range.to == null ? "全部日期" : rangeLabel(this.range);
		this.badgeEl.textContent = total ? `共 ${total} 条 · 当前 ${this.visible().length} 条 · ${rangeText}` : "0 条";
	}

	/** 局部刷新（切日期 / 新日志到达都走这里）。 */
	private refresh(): void {
		this.updateBadge();
		for (const [key, chip] of this.rangeChips) {
			chip.classList.toggle("vc-elog-chip-on", key === this.currentPreset);
		}
				for (const [key, chip] of this.levelChips) {
			chip.classList.toggle("vc-elog-chip-on", key === this.level);
		}
if (this.listEl) this.renderList(this.listEl);
	}

	private renderList(container: HTMLElement): void {
		container.empty();
		const entries = this.visible();

		if (entries.length === 0) {
			container.createDiv({
				cls: "vc-error-log-empty",
				text: this.manager.getCount() === 0
					? "暂无错误日志，一切正常"
					: "当前日期范围内没有日志，换个日期看看",
			});
			return;
		}

		for (const e of entries) {
			const row = container.createDiv({
				cls: `vc-error-log-entry vc-error-level-${e.level}`,
				attr: { "data-id": e.id },
			});

			// 行首：级别图标 + 时间
			const meta = row.createDiv({ cls: "vc-error-meta" });
			// 线性图标跟随主题上色：❌ / ⚠️ / ℹ️ 是彩色 emoji，深色主题下发脏
			setIcon(meta.createSpan({ cls: `vc-error-icon vc-error-icon-${e.level}` }), e.level === "error" ? "circle-x" : e.level === "warn" ? "triangle-alert" : "info");
			meta.createSpan({ cls: "vc-error-time", text: e.timestamp });

			// 消息
			const msg = row.createDiv({ cls: "vc-error-msg", text: e.message });

			// 详情（可折叠）
			if (e.detail) {
				const detailToggle = row.createEl("details", { cls: "vc-error-detail-toggle" });
				detailToggle.createEl("summary", { text: "查看详情" });
				const pre = detailToggle.createEl("pre", { cls: "vc-error-detail-text", text: e.detail });
				pre.addEventListener("click", () => this.copyText(e.detail!));
			}

			// 截图（如果有）
			if (e.screenshot) {
				const imgContainer = row.createDiv({ cls: "vc-error-screenshot" });
				const img = imgContainer.createEl("img", {
					attr: { src: e.screenshot, alt: "错误截图" },
				});
				img.addEventListener("click", () => this.viewImage(e.screenshot!));
			}

			// 操作按钮
			const btns = row.createDiv({ cls: "vc-error-btns" });

			// 单条操作统一用图标按钮（与行首级别图标同一套 lucide），标题/读屏靠 aria-label 补
			const copyBtn = btns.createEl("button", {
				cls: "vc-tool-btn vc-tool-btn-sm vc-tool-btn-icon",
				attr: { "aria-label": "复制这条日志", title: "复制这条日志" },
			});
			setIcon(copyBtn, "clipboard");
			copyBtn.addEventListener("click", () =>
				this.copyText(`${e.timestamp} [${e.level.toUpperCase()}] ${e.message}${e.detail ? "\n" + e.detail : ""}`)
			);

			// 粘贴截图按钮
			const pasteImgBtn = btns.createEl("button", {
				cls: "vc-tool-btn vc-tool-btn-sm vc-tool-btn-icon",
				attr: { "aria-label": "粘贴剪贴板图片到此条日志", title: "粘贴剪贴板图片到此条日志" },
			});
			setIcon(pasteImgBtn, "image");
			pasteImgBtn.addEventListener("click", async () => await this.pasteImage(e.id));
		}
	}

	private async copyText(text: string): Promise<void> {
		try {
			await navigator.clipboard.writeText(text);
			new Notice("已复制到剪贴板");
		} catch {
			// fallback for non-secure context
			const ta = document.createElement("textarea");
			ta.value = text;
			document.body.appendChild(ta);
			ta.select();
			document.execCommand("copy");
			document.body.removeChild(ta);
			new Notice("已复制到剪贴板");
		}
	}

	private copyAll(): void {
		const entries = this.visible();
		if (entries.length === 0) {
			new Notice("当前筛选下没有可复制的日志");
			return;
		}
				const levelLabel = ({ all: "全部", error: "错误", warn: "警告", info: "信息" } as const)[this.level];
		const stamp = new Date().toLocaleString("zh-CN", { hour12: false });
		// 两行表头：贴到工单里不用再补「这是哪一段」
		const head = [
			"# 更好的仓库 · 错误与运行日志",
			`# 级别 ${levelLabel} · 范围 ${rangeLabel(this.range)} · ${entries.length} 条 · 导出 ${stamp}`,
		].join("\n");
const text = entries.map(e =>
			`${e.timestamp} [${e.level.toUpperCase()}] ${e.message}${e.detail ? "\n" + e.detail : ""}`
		).join("\n---\n");
		void this.copyText(head + "\n\n" + text);
		new Notice(`已复制 ${entries.length} 条（${rangeLabel(this.range)}）`);
	}

	private async pasteImage(entryId: string): Promise<void> {
		try {
			const clipboardItems = await navigator.clipboard.read();
			for (const item of clipboardItems) {
				const imageType = item.types.find(t => t.startsWith("image/"));
				if (!imageType) continue;
				const blob = await item.getType(imageType);
				const reader = new FileReader();
				reader.onload = () => {
					const dataUrl = reader.result as string;
					// 更新对应条目的截图
					const entry = this.manager.getAll().find(e => e.id === entryId);
					if (entry) {
						entry.screenshot = dataUrl;
						this.manager.notify(); // 触发重新渲染
						new Notice("截图已附加");
					}
				};
				reader.readAsDataURL(blob);
				return;
			}
			new Notice("剪贴板中没有图片");
		} catch {
			new Notice("无法读取剪贴板（需要 HTTPS 或 localhost）");
		}
	}

	private viewImage(src: string): void {
		// 在新窗口打开图片
		const w = window.open("", "_blank");
		if (w) {
			w.document.write(`<img src="${src}" style="max-width:100vw;max-height:100vh;" />`);
		}
	}

	onClose(): void {
		if (this.unsubscribe) this.unsubscribe();
		this.contentEl.empty();
	}
}
