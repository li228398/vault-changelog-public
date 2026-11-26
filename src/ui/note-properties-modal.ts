// 笔记属性编辑模态框（右键菜单快捷入口）。
// 编辑插件维护的三个 frontmatter 字段：阅读状态 / 评分 / 阅读进度。
// 使用 Obsidian processFrontMatter 安全 API 写入，只改约定字段。

import { App, Modal, Notice, TFile } from "obsidian";
import {
	getReadingStatus,
	getReadingDates,
	isOverdue,
	READING_STATUSES,
	READING_PRIORITIES,
	setReadingStatus,
	type ReadingStatus,
	type ReadingPriority,
} from "../reading-status";

/** 评分范围 0–6（0 表示未评分，用于标记"超级核心"等 6 分制） */
const RATING_MIN = 0;
const RATING_MAX = 6;

/** 阅读进度选项（中文档） */
const PROGRESS_OPTIONS = ["刚开始读", "在读过半", "将要读完"];

export class NotePropertiesModal extends Modal {
	private file: TFile;
	private currentStatus: ReadingStatus;
	private currentRating: number;
	private currentProgress: string;
	private currentPlan: string;
	private currentPriority: ReadingPriority;

	constructor(app: App, file: TFile) {
		super(app);
		this.file = file;
		this.currentStatus = getReadingStatus(app, file);

		const cache = app.metadataCache.getFileCache(file);
		const fm = cache?.frontmatter ?? {};
		const rawRating = fm["评分"];
		this.currentRating =
			typeof rawRating === "number" &&
			rawRating >= RATING_MIN &&
			rawRating <= RATING_MAX
				? rawRating
				: 0;

		const rawProgress = fm["阅读进度"];
		this.currentProgress = PROGRESS_OPTIONS.includes(rawProgress)
			? rawProgress
			: "";

		const dates = getReadingDates(fm as Record<string, unknown>);
		this.currentPlan = dates.plan ?? "";
		this.currentPriority = dates.priority ?? "普通";
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		this.modalEl.addClass("vc-np-modal");
		contentEl.addClass("vc-note-props-modal");
		// 根容器：左对齐、整宽。
		// 2026-11-06 修"很怪"：原来这里强制 `align-items:center` + `text-align:center`，
		// 标题、字段标签、内容全被居中，长文件名还折成两行，卡片标题条也跑到中间。
		contentEl.style.cssText +=
			";display:flex !important;flex-direction:column !important;align-items:stretch !important;text-align:left !important;";

		// 标题条（左对齐；标题单行省略，完整名放 title）
		const header = contentEl.createDiv({ cls: "vc-np-header" });
		header.style.cssText +=
			";display:flex !important;flex-direction:column !important;align-items:flex-start !important;text-align:left !important;";
		const titleEl = header.createEl("h3", { text: this.file.basename });
		titleEl.setAttribute("title", this.file.basename);
		// 第二行只显示所在文件夹：文件名已经在标题上，再重复完整路径没有信息量
		const folder = this.file.parent?.path ?? "";
		const pathEl = header.createEl("div", {
			cls: "vc-np-path",
			text: folder && folder !== "/" ? folder : "库根",
		});
		pathEl.setAttribute("title", this.file.path);

		// 独立卡片式表单：每个字段一张精致小卡片
		const panel = contentEl.createDiv({ cls: "vc-np-panel" });
		panel.style.cssText +=
			";display:flex !important;flex-direction:column !important;align-items:stretch !important;gap:16px !important;width:100% !important;";

		// ── 卡片一：阅读状态 ──
		this.buildCard(panel, "📖", "阅读状态", (body) => {
			const group = body.createDiv({ cls: "vc-np-btn-row" });
			for (const s of READING_STATUSES) {
				const btn = group.createEl("button", {
					cls: `vc-np-chip ${s === this.currentStatus ? "is-active" : ""}`,
					text: s,
				});
				if (s === this.currentStatus) this.markActive(btn);
				btn.onclick = () => {
					group.querySelectorAll<HTMLElement>(".vc-np-chip").forEach((b) =>
						this.markInactive(b),
					);
					this.markActive(btn);
					this.currentStatus = s;
				};
			}
		});

		// ── 卡片二：评分（数字 0–6） ──
		this.buildCard(panel, "⭐", "评分", (body) => {
			const digits = body.createDiv({ cls: "vc-np-digits" });
			const sync = (val: number) => {
				this.currentRating = val;
				digits.querySelectorAll<HTMLElement>(".vc-np-digit").forEach((b) => {
					const v = Number(b.dataset.val);
					if (v === val) this.markActive(b);
					else this.markInactive(b);
				});
			};
			for (let r = RATING_MIN; r <= RATING_MAX; r++) {
				const btn = digits.createEl("button", {
					cls: `vc-np-digit ${r === this.currentRating ? "is-active" : ""}`,
					text: r === 0 ? "无" : String(r),
				});
				btn.dataset.val = String(r);
				btn.title = r === 0 ? "未评分" : `${r} 分（6 为超级核心）`;
				if (r === this.currentRating) this.markActive(btn);
				btn.onclick = () => sync(r);
			}
		});

		// ── 卡片三：阅读进度 ──
		this.buildCard(panel, "📌", "阅读进度", (body) => {
			const group = body.createDiv({ cls: "vc-np-btn-row" });
			for (const p of PROGRESS_OPTIONS) {
				const active = this.currentProgress === p;
				const btn = group.createEl("button", {
					cls: `vc-np-chip ${active ? "is-active" : ""}`,
					text: p,
				});
				btn.dataset.val = p;
				if (active) this.markActive(btn);
				btn.onclick = () => {
					const next = this.currentProgress === p ? "" : p;
					this.currentProgress = next;
					group.querySelectorAll<HTMLElement>(".vc-np-chip").forEach((b) => {
						if ((b as HTMLElement).dataset.val === next) this.markActive(b);
						else this.markInactive(b);
					});
				};
			}
		});

		// ── 卡片四：阅读周期（计划日期手动 + 开始/已读日期只读 + 效率分） ──
		this.buildCard(panel, "📅", "阅读周期", (body) => {
			const fm0 = (this.app.metadataCache.getFileCache(this.file)?.frontmatter ?? {}) as Record<string, unknown>;
			const dates = getReadingDates(fm0);

			// 计划日期（手动输入）
			const planField = body.createDiv({ cls: "vc-np-field" });
			planField.createEl("label", { cls: "vc-np-field-label", text: "计划日期" });
			const planInput = planField.createEl("input", {
				cls: "vc-np-input",
				type: "date",
				value: this.currentPlan,
			});
			planInput.oninput = () => {
				this.currentPlan = planInput.value;
			};

			// 优先级（手动 chip）
			const priField = body.createDiv({ cls: "vc-np-field" });
			priField.createEl("label", { cls: "vc-np-field-label", text: "优先级" });
			const priGroup = priField.createDiv({ cls: "vc-np-btn-row" });
			for (const pr of READING_PRIORITIES) {
				const btn = priGroup.createEl("button", {
					cls: `vc-np-chip ${pr === this.currentPriority ? "is-active" : ""}`,
					text: pr,
				});
				if (pr === this.currentPriority) this.markActive(btn);
				btn.onclick = () => {
					this.currentPriority = pr;
					priGroup.querySelectorAll<HTMLElement>(".vc-np-chip").forEach((b) => {
						if (b.textContent === pr) this.markActive(b);
						else this.markInactive(b);
					});
				};
			}

			// 只读自动日期
			const autoRow = body.createDiv({ cls: "vc-np-auto" });
			autoRow.createEl("span", {
				text: `开始 ${dates.start ?? "—"}　·　已读 ${dates.done ?? "—"}`,
			});
			autoRow.title = "开始/已读日期由状态变更自动记录，无需手动填写";

			// 完整周期文字 + 效率分
			const summary = body.createDiv({ cls: "vc-np-cycle-sum" });
			summary.textContent = this.buildCycleSummary(dates);
		});

		// 底部操作栏
		const footer = contentEl.createDiv({ cls: "vc-np-footer" });
		const cancelBtn = footer.createEl("button", {
			cls: "vc-np-cancel",
			text: "取消",
		});
		cancelBtn.onclick = () => this.close();

		const saveBtn = footer.createEl("button", {
			cls: "mod-cta vc-np-save",
			text: "保存属性",
		});
		saveBtn.onclick = () => void this.save();

		// 兜底：对所有 vc-np 子容器注入基线样式（JS 内联最高优先级，绕开主题压制）
		this.applyBaseStyles(contentEl);
	}

	/**
	 * 递归对所有 .vc-np-* 容器注入基线样式（抗主题 CSS 压制）。
	 *
	 * 2026-11-06 修：原实现是 `forceCenter` —— 一律 `align-items:center` +
	 * `justify-content:center` + `text-align:center`，于是标题折两行、卡片标题条
	 * 飘到卡片中间、字段标签缩成 64px 居中、"计划日期"孤零零挂在中间（用户截图"很怪"）。
	 * 现在按容器类型分开：列容器左对齐、按钮行左起、按钮内部才居中、footer 靠右。
	 */
	private applyBaseStyles(root: HTMLElement): void {
		root
			.querySelectorAll<HTMLElement>(".vc-np-header, .vc-np-panel, .vc-np-card, .vc-np-card-head, .vc-np-card-body, .vc-np-btn-row, .vc-np-field, .vc-np-digits, .vc-np-auto, .vc-np-cycle-sum, .vc-np-footer, .vc-np-chip, .vc-np-digit, .vc-np-input, .vc-np-field-label, .vc-np-card-icon, .vc-np-card-title, .vc-np-cancel, .vc-np-save")
			.forEach((el) => {
				const cls = el.classList;
				const isColumn =
					cls.contains("vc-np-panel") ||
					cls.contains("vc-np-card") ||
					cls.contains("vc-np-card-body") ||
					cls.contains("vc-np-field");
				// 只有"按钮/徽标本体"内部需要居中，别的都左对齐
				const centerInside =
					cls.contains("vc-np-chip") ||
					cls.contains("vc-np-digit") ||
					cls.contains("vc-np-save") ||
					cls.contains("vc-np-cancel") ||
					cls.contains("vc-np-card-icon");

				el.style.setProperty("display", "flex");
				if (isColumn) {
					el.style.setProperty("flex-direction", "column");
					el.style.setProperty("align-items", "stretch");
					el.style.setProperty("justify-content", "flex-start");
					el.style.setProperty("width", "100%");
				} else if (centerInside) {
					el.style.setProperty("align-items", "center");
					el.style.setProperty("justify-content", "center");
				} else {
					el.style.setProperty("flex-wrap", "wrap");
					el.style.setProperty("align-items", "center");
					el.style.setProperty("justify-content", "flex-start");
				}
				el.style.setProperty("text-align", centerInside ? "center" : "left", "important");


				// 独立字段卡片：加粗边框 + 圆角 + 底色 + 微投影（与 CSS 一致，内联兜底抗压制）
				if (cls.contains("vc-np-card")) {
					el.style.setProperty("border", "1px solid color-mix(in srgb, var(--background-modifier-border) 80%, var(--text-muted) 20%)", "important");
					el.style.setProperty("border-radius", "var(--radius-m)", "important");
					el.style.setProperty("background", "var(--background-primary-alt, var(--background-secondary))", "important");
					el.style.setProperty("overflow", "hidden");
					el.style.setProperty("box-shadow", "0 2px 5px rgba(0,0,0,.08), inset 0 1px 0 color-mix(in srgb, var(--background-modifier-border) 50%, transparent)", "important");
				}
				// 反色标题条：深一阶背景 + 醒目左边色
				if (cls.contains("vc-np-card-head")) {
					el.style.setProperty("gap", "8px");
					el.style.setProperty("padding", "10px 14px");
					el.style.setProperty("background", "var(--background-secondary)", "important");
					el.style.setProperty("border-bottom", "1px solid color-mix(in srgb, var(--background-modifier-border) 70%, var(--text-muted) 30%)", "important");
					el.style.setProperty("border-left", "4px solid var(--vc-moss)", "important");
				}
				// 卡片内容区 padding
				if (cls.contains("vc-np-card-body")) {
					el.style.setProperty("gap", "10px");
					el.style.setProperty("padding", "14px 15px 15px");
				}
				// 子字段分区（淡底 + 边框）
				if (cls.contains("vc-np-field")) {
					el.style.setProperty("gap", "12px");
					el.style.setProperty("padding", "9px 11px");
					el.style.setProperty("border-radius", "var(--radius-s)", "important");
					el.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
					el.style.setProperty("background", "var(--background-primary)", "important");
				}
				// 标题图标圆角徽标
				if (cls.contains("vc-np-card-icon")) {
					el.style.setProperty("font-size", "13px", "important");
					el.style.setProperty("line-height", "1", "important");
					el.style.setProperty("width", "22px");
					el.style.setProperty("height", "22px");
					el.style.setProperty("border-radius", "var(--radius-s)", "important");
					el.style.setProperty("background", "color-mix(in srgb, var(--vc-moss) 20%, transparent)", "important");
				}
				// 标题文字
				if (cls.contains("vc-np-card-title")) {
					el.style.setProperty("font-size", "12.5px", "important");
					el.style.setProperty("font-weight", "700", "important");
					el.style.setProperty("color", "var(--text-normal)", "important");
					el.style.setProperty("letter-spacing", ".04em", "important");
				}
				// chip 按钮基础态（选中态由 markActive 覆盖）
				if (cls.contains("vc-np-chip") && !cls.contains("is-active")) {
					el.style.setProperty("appearance", "none", "important");
					el.style.setProperty("padding", "7px 16px");
					el.style.setProperty("border-radius", "var(--radius-s)", "important");
					el.style.setProperty("border", "1px solid color-mix(in srgb, var(--background-modifier-border) 75%, var(--text-muted) 25%)", "important");
					el.style.setProperty("background", "var(--background-primary)", "important");
					el.style.setProperty("color", "var(--text-normal)", "important");
					el.style.setProperty("font-size", "13px", "important");
					el.style.setProperty("font-weight", "500", "important");
				}
				// 评分数字按钮基础态（digit 容器为 grid 7 列，勿被通用 flex 覆盖）
				if (cls.contains("vc-np-digit") && !cls.contains("is-active")) {
					el.style.setProperty("display", "flex"); // 单格内部仍居中
					el.style.setProperty("appearance", "none", "important");
					el.style.setProperty("aspect-ratio", "1 / 1");
					el.style.setProperty("padding", "0");
					el.style.setProperty("border-radius", "var(--radius-s)", "important");
					el.style.setProperty("border", "1px solid color-mix(in srgb, var(--background-modifier-border) 75%, var(--text-muted) 25%)", "important");
					el.style.setProperty("background", "var(--background-primary)", "important");
					el.style.setProperty("color", "var(--text-normal)", "important");
					el.style.setProperty("font-size", "14px", "important");
					el.style.setProperty("font-weight", "600", "important");
				}
				// 评分数字矩阵容器：覆盖通用 flex，用 grid 7 列
				if (cls.contains("vc-np-digits")) {
					el.style.setProperty("display", "grid");
					el.style.setProperty("grid-template-columns", "repeat(7, 1fr)");
					el.style.setProperty("gap", "6px");
					el.style.setProperty("align-items", "stretch");
					el.style.setProperty("justify-content", "stretch");
				}
				// 日期输入
				if (cls.contains("vc-np-input")) {
					el.style.setProperty("font-size", "13px", "important");
					el.style.setProperty("padding", "6px 9px");
					el.style.setProperty("border-radius", "var(--radius-s)", "important");
					el.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
					el.style.setProperty("background", "var(--background-primary)", "important");
					el.style.setProperty("color", "var(--text-normal)", "important");
				}
				// 字段标签：左对齐、宽度自适应（原来 `flex:0 0 64px` + 居中 → 标签缩成一小块）
				if (cls.contains("vc-np-field-label")) {
					el.style.setProperty("flex", "0 0 auto");
					el.style.setProperty("text-align", "left", "important");
					el.style.setProperty("font-size", "12px", "important");
					el.style.setProperty("font-weight", "700", "important");
					el.style.setProperty("color", "var(--text-muted)", "important");
				}
				// 底部操作栏
				if (cls.contains("vc-np-footer")) {
					el.style.setProperty("display", "flex");
					el.style.setProperty("flex-direction", "row");
					el.style.setProperty("gap", "10px");
					el.style.setProperty("padding", "14px 18px 18px");
					el.style.setProperty("border-top", "1px solid var(--background-modifier-border)", "important");
				}
				// 自动日期行 / 周期文字（左对齐：这两行是"信息"，居中最难读）
				if (cls.contains("vc-np-auto") || cls.contains("vc-np-cycle-sum")) {
					el.style.setProperty("font-size", "12px", "important");
					el.style.setProperty("color", "var(--text-muted)", "important");
					el.style.setProperty("line-height", "1.5", "important");
					el.style.setProperty("text-align", "left", "important");
				}
				// footer 按钮撑满
				if (cls.contains("vc-np-cancel") || cls.contains("vc-np-save")) {
					el.style.setProperty("flex", "1 1 0");
					el.style.setProperty("padding", "9px 14px");
					el.style.setProperty("border-radius", "var(--radius-s)", "important");
					el.style.setProperty("font-size", "13.5px", "important");
					el.style.setProperty("font-weight", "600", "important");
					el.style.setProperty("cursor", "pointer", "important");
				}
			});
	}

	/** 计算两个 YYYY-MM-DD 的相差天数（b - a，正为 b 更晚）。 */
	private diffDays(a: string, b: string): number {
		const da = new Date(a + "T00:00:00").getTime();
		const db = new Date(b + "T00:00:00").getTime();
		return Math.round((db - da) / 86400000);
	}

	/** 生成周期文字 + 效率分（模态内完整展示，书卡只取一行）。 */
	private buildCycleSummary(dates: {
		start?: string;
		plan?: string;
		done?: string;
		priority?: ReadingPriority;
	}): string {
		const m = (s?: string) =>
			s ? s.slice(5).replace("-", "-") : "—";
		if (this.currentStatus === "已读") {
			if (dates.start && dates.done) {
				const actual = this.diffDays(dates.start, dates.done);
				let tail = `实际 ${actual} 天`;
				if (dates.plan) {
					const plan = this.diffDays(dates.start, dates.plan);
					const diff = actual - plan;
					tail += ` · 计划 ${plan} 天`;
					if (diff < 0) tail += ` · 提前 ${-diff} 天`;
					else if (diff > 0) tail += ` · 超出 ${diff} 天`;
					else tail += ` · 准点`;
					if (plan > 0) {
						const eff = Math.max(0, Math.round(100 - (Math.abs(diff) / plan) * 50));
						tail += ` · 效率 ${eff}`;
					}
				}
				return `开始 ${m(dates.start)} · 计划 ${m(dates.plan)} · 完成 ${m(dates.done)}　|　${tail}`;
			}
			return `开始 ${m(dates.start)} · 完成 ${m(dates.done)}`;
		}
		if (this.currentStatus === "在读") {
			if (dates.start) {
				const now = new Date();
				const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
				const elapsed = this.diffDays(dates.start, todayStr);
				let tail = `已读 ${elapsed} 天`;
				if (dates.plan) {
					const plan = this.diffDays(dates.start, dates.plan);
					tail += ` / 计划 ${plan} 天`;
					if (isOverdue(dates.plan)) tail += " · ⚠ 逾期";
				}
				return `开始 ${m(dates.start)} · 计划 ${m(dates.plan)} · 进行中　|　${tail}`;
			}
			return `计划 ${m(dates.plan)} · 进行中`;
		}
		return "尚未开始阅读";
	}

	/** 建一张独立字段卡片：反色标题条（图标+标题）+ 内容区。 */
	private buildCard(
		parent: HTMLElement,
		icon: string,
		title: string,
		buildBody: (body: HTMLDivElement) => void,
	): HTMLDivElement {
		const card = parent.createDiv({ cls: "vc-np-card" });
		card.style.cssText +=
			";display:flex !important;flex-direction:column !important;align-items:stretch !important;width:100% !important;";
		const head = card.createDiv({ cls: "vc-np-card-head" });
		// 卡片标题条：贴在左上角（原来居中 → 截图里"绿条+标签"飘在卡片中间）
		head.style.cssText +=
			";display:flex !important;align-items:center !important;justify-content:flex-start !important;gap:8px !important;text-align:left !important;";
		head.createSpan({ cls: "vc-np-card-icon", text: icon });
		head.createSpan({ cls: "vc-np-card-title", text: title });
		const body = card.createDiv({ cls: "vc-np-card-body" });
		body.style.cssText +=
			";display:flex !important;flex-direction:column !important;align-items:stretch !important;justify-content:flex-start !important;gap:10px !important;width:100% !important;text-align:left !important;";
		buildBody(body);
		return card;
	}

	/** 选中态兜底：用内联样式最高优先级，确保即使主题 CSS 压制也可见。 */
	private markActive(el: HTMLElement): void {
		el.classList.add("is-active");
		el.style.setProperty("border-color", "var(--vc-moss)", "important");
		el.style.setProperty(
			"background",
			"color-mix(in srgb, var(--vc-moss) 22%, transparent)",
			"important",
		);
		el.style.setProperty("color", "var(--vc-moss)", "important");
		el.style.setProperty("font-weight", "700", "important");
		el.style.setProperty(
			"box-shadow",
			"inset 0 0 0 1px color-mix(in srgb, var(--vc-moss) 40%, transparent)",
			"important",
		);
	}

	/** 取消选中：清内联样式，回退到 .vc-np-chip 默认态。 */
	private markInactive(el: HTMLElement): void {
		el.classList.remove("is-active");
		el.style.removeProperty("border-color");
		el.style.removeProperty("background");
		el.style.removeProperty("color");
		el.style.removeProperty("font-weight");
		el.style.removeProperty("box-shadow");
	}

	private async save(): Promise<void> {
		try {
			// 阅读状态走统一入口：自动维护 开始日期 / 添加时间 / 已读日期 / 默认计划 / 进度，
			// 并记入编年史。否则只写「阅读状态」会让读书日历因缺日期字段而看不到这篇笔记。
			await setReadingStatus(this.app, this.file, this.currentStatus);
			// 其余维护字段（评分 / 进度 / 计划 / 优先级）单独写入，不动刚维护好的状态与日期。
			await this.app.fileManager.processFrontMatter(this.file, (fm) => {
				if (this.currentRating > 0) {
					fm["评分"] = this.currentRating;
				} else {
					delete fm["评分"];
				}
				// 进度：模态手动选择优先；未选则保留（可能是 setReadingStatus 刚补的 100）
				if (this.currentProgress) fm["阅读进度"] = this.currentProgress;
				// 计划日期：手动优先；未填则保留默认计划
				if (this.currentPlan) fm["计划日期"] = this.currentPlan;
				// 优先级：手动，默认普通
				if (this.currentPriority) fm["阅读优先级"] = this.currentPriority;
			});

			new Notice(`✅ 属性已保存：${this.file.basename}`);
			this.app.workspace.trigger("vc:note-props-changed" as any);
			this.close();
		} catch (e) {
			new Notice(`❌ 保存失败：${(e as Error).message}`);
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
