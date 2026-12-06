// 笔记重构「大纲视图」**面板**：从 `NoteRefactorOutlineModal` 抽出的「与容器无关」实现。
//  - 装入 Modal → 就是原来的「笔记重构（大纲视图）」模态（薄壳，行为一模一样，零回归）
//  - 嵌进任意容器 → 卡片工作台可以直接把重构面板画在主区（不用开模态、不用关视图）
// 逻辑（勾选联动 / 范围模式 / ⋯ 菜单 / 预览后执行）与模态**完全一致**，只是宿主从
// `Modal.contentEl` 变成构造时传入的 `host`。
import { Notice, TFile } from "obsidian";
import type VaultChangelog from "../main";
import { injectVcFeatureStyles } from "./components";
import { FileSuggestModal } from "../commands/note-refactor";
import {
	computeOutlineRanges,
	byLevelRanges,
	previewItems,
	previewSplitDirLabel,
	executeOutlineSplit,
	executeOutlineMove,
	OutlineRangeMode,
	OutlineSelection,
	SectionRange,
} from "../commands/note-refactor-core";
import { swallow } from '../core/swallow'

type Mode = OutlineRangeMode | "byLevel";

/** 粗略字数：区间内非空白字符数（只用于展示量级）。 */
function countChars(lines: string[], start: number, end: number): number {
	return (lines.slice(start, Math.max(end, start)).join("\n").match(/[^\s]/g) ?? []).length;
}

export interface RefactorOutlinePanelOptions {
	/** 拆分/移动**成功**后回调：模态用来 `close()`，视图用来刷新卡片与索引。 */
	onDone?: () => void;
	/** 是否显示「📑 笔记重构（大纲视图）」大标题。模态显示；嵌进视图时由视图自己的标题行承担。 */
	showHeader?: boolean;
}

export class RefactorOutlinePanel {
	private headings: { level: number; startLine: number; text: string }[] = [];
	private lines: string[] = [];
	private selected = new Set<number>();
	private collapsed = new Set<number>();
	private mode: Mode = "subtree";
	private byLevel = 2;

	private treeEl!: HTMLElement;
	private menuEl!: HTMLElement;
	private splitItemEl!: HTMLButtonElement;
	private moveItemEl!: HTMLButtonElement;
	private countEl!: HTMLElement;

	constructor(
		private plugin: VaultChangelog,
		private file: TFile,
		private host: HTMLElement,
		private opts: RefactorOutlinePanelOptions = {},
	) {}

	private get app() {
		return this.plugin.app;
	}

	/** 载入大纲与正文并渲染。重复调用即「重载」。 */
	async mount(): Promise<void> {
		injectVcFeatureStyles();
		const cache = this.app.metadataCache.getFileCache(this.file);
		this.headings = (cache?.headings ?? []).map((h) => ({
			level: h.level,
			startLine: h.position.start.line,
			text: h.heading,
		}));
		try {
			this.lines = (await this.app.vault.read(this.file)).split("\n");
		} catch {
			this.lines = [];
		}
		this.refresh();
	}

	/** 卸载：摘掉全局监听、清空宿主、去掉宿主类。 */
	destroy(): void {
		document.removeEventListener("click", this.onDocClick);
		this.host.empty();
		this.host.removeClass("vc-sm");
		this.host.removeClass("vc-refactor-outline");
	}

	/** 供视图在「文件被改动/删除」后调用。 */
	async reload(): Promise<void> {
		await this.mount();
	}

	private refresh(): void {
		const c = this.host;
		c.empty();
		c.addClass("vc-sm");
		c.addClass("vc-refactor-outline");
		this.buildShell();
		this.renderTree();
		this.updateStatusBar();
	}

	private buildShell(): void {
		const c = this.host;
		if (this.opts.showHeader !== false) {
			c.createEl("h3", { text: "笔记重构 · 大纲选择" });
		}

		const info = c.createDiv({ cls: "vc-sm-info" });
		info.createSpan({ cls: "vc-sm-info-path", text: this.file.path });
		this.countEl = info.createSpan({ text: "（未选择）" });

		// ── 工具栏 ──────────────────────────────────────────────
		const bar = c.createDiv({ cls: "vc-ref-bar" });

		bar.createSpan({ cls: "vc-ref-bar-label", text: "范围：" });
		const modeSel = bar.createEl("select", { cls: "vc-ref-mode" }) as HTMLSelectElement;
		const opt = (v: Mode, t: string) => {
			const o = modeSel.createEl("option", { value: v, text: t });
			if (v === this.mode) o.selected = true;
		};
		opt("subtree", "子树（本章节+全部子章节）");
		opt("headingBelow", "标题及以下（到文末）");
		opt("byLevel", "按大纲等级批量（直接切分）");
		modeSel.addEventListener("change", () => {
			this.mode = modeSel.value as Mode;
			this.refresh();
		});

		// 按等级批量：层级选择行（仅该模式可见）
		const levelRow = c.createDiv({ cls: "vc-ref-levels" });
		levelRow.style.display = this.mode === "byLevel" ? "flex" : "none";
		for (let L = 1; L <= 6; L++) {
			const b = levelRow.createEl("button", {
				cls: "vc-sm-level" + (L === this.byLevel ? " is-active" : ""),
				text: `H${L}`,
			});
			b.addEventListener("click", () => {
				this.byLevel = L;
				levelRow.findAll(".vc-sm-level").forEach((x) => x.removeClass("is-active"));
				b.addClass("is-active");
			});
		}

		const collapseBtn = bar.createEl("button", { cls: "vc-ref-collapse-all", text: "折叠/展开" });
		collapseBtn.addEventListener("click", () => {
			if (this.collapsed.size > 0) this.collapsed.clear();
			else
				this.headings.forEach((h, i) => {
					const next = this.headings[i + 1];
					if (next && next.level > h.level) this.collapsed.add(i);
				});
			this.renderTree();
		});

		// ── 右侧 ⋯ 菜单 ────────────────────────────────────────
		const more = bar.createEl("button", { cls: "vc-ref-more", text: "⋯ 重构" });
		this.menuEl = bar.createDiv({ cls: "vc-ref-menu" });
		this.menuEl.style.display = "none";
		this.splitItemEl = this.menuEl.createEl("button", { cls: "vc-ref-menu-item", text: "拆分到新文件" });
		this.moveItemEl = this.menuEl.createEl("button", { cls: "vc-ref-menu-item", text: "移动到…" });
		more.addEventListener("click", (e) => {
			e.stopPropagation();
			this.menuEl.style.display = this.menuEl.style.display === "none" ? "flex" : "none";
		});
		this.splitItemEl.addEventListener("click", () => {
			this.menuEl.style.display = "none";
			this.showPreview("split");
		});
		this.moveItemEl.addEventListener("click", () => {
			this.menuEl.style.display = "none";
			new FileSuggestModal(this.app, this.file.path, (t) => this.showPreview("move", t)).open();
		});
		document.addEventListener("click", this.onDocClick);

		const hint = c.createDiv({ cls: "vc-sm-hint" });
		hint.textContent =
			this.mode === "byLevel"
				? "按等级批量模式将忽略勾选，直接拆分所选层级（H1–H6）的全部标题。"
				: "勾选父标题会联动勾选其下全部子章节；取消父标题也会取消子章节。";

		this.treeEl = c.createDiv({ cls: "vc-ref-tree" });
	}

	private onDocClick = (): void => {
		if (this.menuEl) this.menuEl.style.display = "none";
	};

	private updateStatusBar(): void {
		const n = this.mode === "byLevel" ? byLevelRanges(this.lines, this.byLevel).length : this.selected.size;
		// 已选量级（2026-10-23 用户要求）：段数之外再给"约多少字"，否则不知道这一刀多大
		const chars =
			this.mode === "byLevel"
				? byLevelRanges(this.lines, this.byLevel).reduce((s, r) => s + countChars(this.lines, r.start, r.end), 0)
				: [...this.selected].reduce((s, idx) => s + this.headingChars(idx), 0);
		this.countEl.textContent = `（已选 ${n} 段${chars > 0 ? ` · 约 ${chars} 字` : ""}）`;
		const enabled = this.mode === "byLevel" || this.selected.size > 0;
		this.splitItemEl.disabled = !enabled;
		this.moveItemEl.disabled = !enabled;
		this.splitItemEl.classList.toggle("is-disabled", !enabled);
		this.moveItemEl.classList.toggle("is-disabled", !enabled);
	}

	/** 某标题的字数（该标题行到下一个标题之间，非空白字符数）。 */
	private headingChars(idx: number): number {
		const start = this.headings[idx]?.startLine ?? 0;
		const end = idx + 1 < this.headings.length ? this.headings[idx + 1].startLine : this.lines.length;
		return countChars(this.lines, start, end);
	}

	/** 勾选父标题 → 其下全部子章节联动勾选/取消（按 range 选子树）。 */
	private setCascade(idx: number, checked: boolean): void {
		const lvl = this.headings[idx].level;
		if (checked) this.selected.add(idx);
		else this.selected.delete(idx);
		for (let j = idx + 1; j < this.headings.length; j++) {
			if (this.headings[j].level <= lvl) break;
			if (checked) this.selected.add(j);
			else this.selected.delete(j);
		}
		this.renderTree();
		this.updateStatusBar();
	}

	private renderTree(): void {
		const c = this.treeEl;
		c.empty();
		if (this.headings.length === 0) {
			c.createDiv({ cls: "vc-sm-hint", text: "（此笔记没有标题，无法生成大纲）" });
			return;
		}
		const collapsedStack: number[] = [];
		for (let i = 0; i < this.headings.length; i++) {
			const h = this.headings[i];
			while (collapsedStack.length && collapsedStack[collapsedStack.length - 1] >= h.level) collapsedStack.pop();
			if (collapsedStack.length > 0) continue; // 被折叠的祖先隐藏

			const row = c.createDiv({ cls: "vc-ref-row" });
			row.style.marginLeft = `${(h.level - 1) * 16}px`;
			row.dataset.level = String(h.level); // 供 CSS 画层级线

			const next = this.headings[i + 1];
			const hasChildren = !!next && next.level > h.level;
			if (hasChildren) {
				const tog = row.createEl("button", {
					cls: "vc-ref-collapse",
					text: this.collapsed.has(i) ? "▸" : "▾",
				});
				tog.addEventListener("click", () => {
					if (this.collapsed.has(i)) this.collapsed.delete(i);
					else this.collapsed.add(i);
					this.renderTree();
				});
			} else {
				row.createSpan({ cls: "vc-ref-collapse is-empty", text: "·" });
			}

			const cb = row.createEl("input", { type: "checkbox", cls: "vc-ref-cb" }) as HTMLInputElement;
			cb.checked = this.selected.has(i);
			cb.addEventListener("change", () => this.setCascade(i, cb.checked));

			row.createSpan({ cls: `vc-ref-badge h${h.level}`, text: `H${h.level}` });
			row.createSpan({ cls: "vc-ref-title", text: h.text });
			// 每节字数（2026-10-23 用户要求）：勾选前就能判断这一节有多大
			row.createSpan({ cls: "vc-ref-words", text: `${this.headingChars(i)} 字` });
		}
	}

	private getRanges(): SectionRange[] {
		if (this.mode === "byLevel") return byLevelRanges(this.lines, this.byLevel);
		const sels: OutlineSelection[] = [...this.selected].map((i) => ({
			startLine: this.headings[i].startLine,
			level: this.headings[i].level,
			text: this.headings[i].text,
		}));
		return computeOutlineRanges(this.lines, sels, this.mode as OutlineRangeMode);
	}

	/** 执行前预览：列出每段精确行区间 + 字符数 + 去向，确认后才写文件。 */
	private showPreview(action: "split" | "move", target?: TFile): void {
		const ranges = this.getRanges();
		if (ranges.length === 0) {
			new Notice("请先勾选要重构的大纲");
			return;
		}
		const c = this.host;
		c.empty();
		c.addClass("vc-sm");
		c.addClass("vc-refactor-outline");

		c.createEl("h3", { text: action === "split" ? "拆分预览（确认范围）" : "移动预览（确认范围）" });

		const info = c.createDiv({ cls: "vc-sm-info" });
		info.createSpan({ cls: "vc-sm-info-path", text: this.file.path });
		const modeLabel =
			this.mode === "byLevel"
				? `按 H${this.byLevel} 批量`
				: this.mode === "headingBelow"
					? "标题及以下（到文末）"
					: "子树（本章节+子章节）";
		info.createSpan({ text: `范围模式：${modeLabel}` });
		info.createSpan({ text: `共 ${ranges.length} 段` });

		const list = c.createDiv({ cls: "vc-ref-preview" });
		const items = previewItems(ranges);
		for (const it of items.slice(0, 40)) {
			const line = list.createDiv({ cls: "vc-ref-prev-item" });
			line.createSpan({ cls: "vc-ref-prev-range", text: `行 ${it.from}–${it.to}` });
			line.createSpan({ cls: "vc-ref-prev-chars", text: `${it.chars} 字` });
			line.createSpan({ cls: "vc-ref-prev-title", text: it.title });
		}
		if (items.length > 40) list.createSpan({ cls: "vc-sm-hint", text: `…等共 ${items.length} 段` });

		const dest = c.createDiv({ cls: "vc-sm-hint" });
		if (action === "split") {
			dest.textContent = `新文件将创建于：${previewSplitDirLabel(this.plugin, this.file)}（以每段标题命名）`;
		} else if (target) {
			dest.textContent = `将追加到：${target.path}`;
		}

		const actions = c.createDiv({ cls: "vc-sm-actions" });
		const back = actions.createEl("button", { text: "← 返回" });
		back.addEventListener("click", () => this.refresh());
		const ok = actions.createEl("button", {
			cls: "mod-cta",
			text: action === "split" ? "确认拆分" : "确认移动",
		});
		ok.addEventListener("click", async () => {
			// 执行前重新读取源文件最新内容（面板期间若发生编辑/外部改动），避免用旧快照覆盖。
			try {
				this.lines = (await this.app.vault.read(this.file)).split("\n");
			} catch (e) {
			  /* 保留打开时快照 */
			  swallow('ui/refactor-outline-panel:silent', e)
			}
			const liveRanges =
				this.mode === "byLevel"
					? byLevelRanges(this.lines, this.byLevel)
					: computeOutlineRanges(
							this.lines,
							[...this.selected].map((i) => ({
								startLine: this.headings[i].startLine,
								level: this.headings[i].level,
								text: this.headings[i].text,
							})),
							this.mode as OutlineRangeMode,
						);
			let done = false;
			if (action === "split") done = await executeOutlineSplit(this.plugin, this.file, this.lines, liveRanges);
			else if (target) done = await executeOutlineMove(this.plugin, this.file, this.lines, liveRanges, target);
			if (done) this.opts.onDone?.();
		});
	}
}
