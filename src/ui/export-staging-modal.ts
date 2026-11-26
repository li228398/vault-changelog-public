import { App, Notice, TFile } from "obsidian";
import type { ChangeSource } from "../models";
import { renderDiffLite, renderPlainText } from "./diff-view";
import { ModalShell } from "./modal-shell";
import { confirmAction } from "./confirm";
import {
	ExportStagingStore,
	StagedItem,
	StagingState,
	advanceBaseline,
	clearStaging,
	computeStaged,
	exportableItems,
	resetExcluded,
	saveExcluded,
} from "./export-staging";
import { exportStagedMarkdown, exportStagedZip, statusLabel } from "./export-incremental";
import { ExportRecord } from "./export-zip";
import type VaultChangelog from "../main";
import {
	buildStagedExportPreview,
	confirmExport,
	exportReceiptText,
	baselineLabel,
} from "./export-confirm";
import { swallow } from '../core/swallow'

/**
 * 增量导出 · 暂存区（双栏）。
 *
 * 左栏：文件列表，按状态分组（新增 / 修改 / 改名 / 已删除），每项显示路径、变动行数、净字数，可勾选调整范围。
 * 右栏：选中文件的详细预览（基线版本 → 当前版本的 diff；取不到基线时降级为全文）+ 元信息（版本号 / 时间戳）。
 * 顶部：搜索 + 状态筛选 + 全选 / 取消全选。
 * 底部：导出 ZIP 增量 / 导出 Markdown 增量 / 重置勾选 / 清空暂存。
 *
 * 样式说明：布局类属性内联**不加** !important（避免阻断移动端 @media 覆写），
 * 视觉类属性加 !important（本环境 .vc-* CSS 会被主题压制）。
 */

type FilterKind = "all" | "added" | "modified" | "renamed" | "deleted";

const GROUPS: { key: Exclude<FilterKind, "all">; label: string }[] = [
	{ key: "added", label: "✂️ 新增" },
	{ key: "modified", label: "✏️ 修改" },
	{ key: "renamed", label: "⇄ 改名" },
	{ key: "deleted", label: "🗑 已删除（不进导出包）" },
];



export class ExportStagingModal extends ModalShell {
	private state: StagingState = { baselineAt: "", baseline: {}, excluded: [] };
	private items: StagedItem[] = [];
	private selected = new Set<string>();
	private filter: FilterKind = "all";
	private query = "";
	private activePath: string | null = null;
	private leftEl!: HTMLElement;
	private rightEl!: HTMLElement;
	/** 预览模式：默认只差异；「全文」是用户主动切换的备选。 */
	private previewMode: "diff" | "full" = "diff";

	constructor(
		app: App,
		private plugin: VaultChangelog,
		private src: ChangeSource,
		private store: ExportStagingStore,
	) {
		super(app);
	}

	onOpen(): void {
		this.buildShell("增量导出 · 暂存区", "layers");
		// 布局类内联不加 important（移动端 @media 需能覆写宽度）
		this.modalEl.style.setProperty("width", "min(1100px, 94vw)");
		this.renderSkeleton();
		void this.init();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	// ── 数据 ────────────────────────────────────────────────
	private async init(): Promise<void> {
		try {
			this.state = await this.store.load();
			this.items = await computeStaged(this.src, this.state);
			const exported = new Set(this.state.excluded);
			this.selected = new Set(
				exportableItems(this.items)
					.map((i) => i.path)
					.filter((p) => !exported.has(p)),
			);
			this.activePath = this.items[0]?.path ?? null;
			this.render();
			if (this.activePath) void this.loadPreview(this.items[0]);
		} catch (e) {
			this.bodyEl.empty();
			this.bodyEl.createDiv({
				text: "暂存区加载失败：" + (e instanceof Error ? e.message : String(e)),
			});
		}
	}

	private async reload(): Promise<void> {
		this.state = await this.store.load();
		this.items = await computeStaged(this.src, this.state);
		const excluded = new Set(this.state.excluded);
		this.selected = new Set(
			exportableItems(this.items)
				.map((i) => i.path)
				.filter((p) => !excluded.has(p)),
		);
		if (!this.items.some((i) => i.path === this.activePath)) {
			this.activePath = this.items[0]?.path ?? null;
		}
		this.render();
		const active = this.items.find((i) => i.path === this.activePath);
		if (active) void this.loadPreview(active);
	}

	// ── 渲染 ────────────────────────────────────────────────
	private renderSkeleton(): void {
		this.bodyEl.empty();
		const s = this.bodyEl.createDiv();
		s.style.setProperty("display", "flex");
		s.style.setProperty("align-items", "center");
		s.style.setProperty("gap", "8px");
		s.style.setProperty("padding", "30px 0");
		s.style.setProperty("color", "var(--text-muted)", "important");
		s.style.setProperty("font-size", "13px", "important");
		s.textContent = "正在计算自上次导出以来的变动…";
	}

	private render(): void {
		const body = this.bodyEl;
		body.empty();
		body.style.setProperty("display", "flex");
		body.style.setProperty("flex-direction", "column");
		body.style.setProperty("gap", "10px");
		// P0（2026-11-14）：左右两栏各自滚动是刻意的双栏布局，
		// 外层 .vc-shell-body 必须关掉滚动，否则同一区域叠三层滚动容器。
		body.style.setProperty("overflow-y", "hidden");

		body.appendChild(this.buildToolbar());

		const split = body.createDiv();
		split.style.setProperty("display", "flex");
		split.style.setProperty("gap", "12px");
		split.style.setProperty("flex", "1");
		split.style.setProperty("min-height", "0");
		split.style.setProperty("overflow", "hidden");

		const left = split.createDiv();
		left.style.setProperty("display", "flex");
		left.style.setProperty("flex-direction", "column");
		left.style.setProperty("min-height", "0");
		left.style.setProperty("overflow-y", "auto");
		left.style.setProperty("flex", "0 1 42%");
		left.style.setProperty("padding-right", "10px");
		this.leftEl = left;

		const right = split.createDiv();
		right.style.setProperty("display", "flex");
		right.style.setProperty("flex-direction", "column");
		right.style.setProperty("gap", "8px");
		right.style.setProperty("min-width", "0");
		right.style.setProperty("min-height", "0");
		right.style.setProperty("flex", "1");
		right.style.setProperty("overflow-y", "auto");
		right.style.setProperty("padding-left", "12px");
		right.style.setProperty(
			"border-left",
			"1px solid var(--background-modifier-border)",
			"important",
		);
		this.rightEl = right;

		this.renderList();
		this.renderFoot();
	}

	private buildToolbar(): HTMLElement {
		const bar = document.createElement("div");
		bar.style.setProperty("display", "flex");
		bar.style.setProperty("gap", "6px");
		bar.style.setProperty("align-items", "center");
		bar.style.setProperty("flex-wrap", "wrap");

		const search = bar.createEl("input", { type: "text", placeholder: "搜索路径…" });
		search.style.setProperty("flex", "1 1 160px");
		search.style.setProperty("min-width", "120px");
		search.value = this.query;
		search.addEventListener("input", () => {
			this.query = search.value.trim().toLowerCase();
			this.renderList();
		});

		for (const f of [{ key: "all" as FilterKind, label: "全部" }, ...GROUPS]) {
			const chip = bar.createEl("button", { text: f.label });
			const active = this.filter === f.key;
			chip.style.setProperty("font-size", "12px", "important");
			chip.style.setProperty("padding", "2px 9px", "important");
			chip.style.setProperty("border-radius", "999px", "important");
			chip.style.setProperty("cursor", "pointer", "important");
			chip.style.setProperty(
				"border",
				`1px solid ${active ? "var(--vc-moss)" : "var(--background-modifier-border)"}`,
				"important",
			);
			chip.style.setProperty(
				"background",
				active ? "color-mix(in srgb, var(--vc-moss) 18%, transparent)" : "transparent",
				"important",
			);
			chip.style.setProperty("color", "var(--text-normal)", "important");
			chip.addEventListener("click", () => {
				this.filter = f.key;
				this.render();
			});
		}

		const spacer = bar.createDiv();
		spacer.style.setProperty("flex", "1");

		const allBtn = bar.createEl("button", { text: "全选" });
		const noneBtn = bar.createEl("button", { text: "取消全选" });
		for (const b of [allBtn, noneBtn]) {
			b.style.setProperty("font-size", "12px", "important");
			b.style.setProperty("padding", "2px 9px", "important");
			b.style.setProperty("cursor", "pointer", "important");
		}
		allBtn.addEventListener("click", () => void this.toggleAll(true));
		noneBtn.addEventListener("click", () => void this.toggleAll(false));

		return bar;
	}

	private visibleItems(): StagedItem[] {
		return this.items.filter((i) => {
			if (this.filter !== "all" && i.status !== this.filter) return false;
			if (this.query && !i.path.toLowerCase().includes(this.query)) return false;
			return true;
		});
	}

	private renderList(): void {
		const left = this.leftEl;
		left.empty();

		const count = this.visibleItems().length;
		const picked = this.items.filter((i) => this.selected.has(i.path)).length;
		const head = left.createDiv();
		head.style.setProperty("font-size", "12px", "important");
		head.style.setProperty("color", "var(--text-muted)", "important");
		head.style.setProperty("padding-bottom", "6px");
		head.textContent = `共 ${count} 项 · 已勾选 ${picked} 项`;

		if (this.items.length === 0) {
			const empty = left.createDiv();
			empty.style.setProperty("padding", "24px 4px");
			empty.style.setProperty("color", "var(--text-muted)", "important");
			empty.style.setProperty("font-size", "13px", "important");
			empty.style.setProperty("line-height", "1.6", "important");
			empty.textContent =
				"暂存区是空的：自上次导出（或清空）以来没有任何变动。改动任意笔记后再打开，这里会自动列出新增 / 修改的文件。";
			return;
		}

		for (const g of GROUPS) {
			const list = this.visibleItems().filter((i) => i.status === g.key);
			if (!list.length) continue;
			const title = left.createDiv({ text: `${g.label}（${list.length}）` });
			title.style.setProperty("font-size", "12.5px", "important");
			title.style.setProperty("font-weight", "600", "important");
			title.style.setProperty("color", "var(--text-normal)", "important");
			title.style.setProperty("padding", "6px 0 3px");
			for (const it of list) left.appendChild(this.renderRow(it));
		}
	}

	private renderRow(it: StagedItem): HTMLElement {
		const row = document.createElement("div");
		row.style.setProperty("display", "flex");
		row.style.setProperty("gap", "7px");
		row.style.setProperty("align-items", "flex-start");
		row.style.setProperty("padding", "5px 7px");
		row.style.setProperty("border-radius", "6px", "important");
		row.style.setProperty("cursor", "pointer", "important");
		row.style.setProperty("flex-shrink", "0", "important");
		if (it.path === this.activePath) {
			row.style.setProperty(
				"background",
				"color-mix(in srgb, var(--vc-moss) 12%, var(--background-primary))",
				"important",
			);
		}

		const deletable = it.status === "deleted";
		if (!deletable) {
			const cb = row.createEl("input", { type: "checkbox" });
			cb.checked = this.selected.has(it.path);
			cb.style.setProperty("margin-top", "2px", "important");
			cb.style.setProperty("flex-shrink", "0", "important");
			cb.addEventListener("click", (e) => e.stopPropagation());
			cb.addEventListener("change", () => {
				if (cb.checked) this.selected.add(it.path);
				else this.selected.delete(it.path);
				void saveExcluded(
					this.store,
					this.state,
					this.items.map((x) => x.path).filter((p) => !this.selected.has(p)),
				).then((s) => {
					this.state = s;
					this.render();
				});
			});
		}

		const main = row.createDiv();
		main.style.setProperty("min-width", "0");
		main.style.setProperty("flex", "1");

		const name = main.createDiv({ text: shortName(it.path) });
		name.style.setProperty("font-size", "13px", "important");
		name.style.setProperty("color", "var(--text-normal)", "important");
		name.style.setProperty("white-space", "nowrap", "important");
		name.style.setProperty("overflow", "hidden", "important");
		name.style.setProperty("text-overflow", "ellipsis", "important");

		const meta = main.createDiv();
		meta.style.setProperty("font-size", "11px", "important");
		meta.style.setProperty("color", "var(--text-faint)", "important");
		meta.style.setProperty("white-space", "nowrap", "important");
		meta.style.setProperty("overflow", "hidden", "important");
		meta.style.setProperty("text-overflow", "ellipsis", "important");
		meta.textContent = `${it.path} · +${it.addedLines}/-${it.removedLines} 行 · ${netText(it)}`;

		row.addEventListener("click", () => {
			this.activePath = it.path;
			this.render();
			void this.loadPreview(it);
		});
		return row;
	}

	// ── 右栏预览 ─────────────────────────────────────────────
	private async readContent(ref: string, path: string): Promise<string | null> {
		try {
			const c = await this.src.getFileContent(ref, path);
			if (c) return c;
		} catch (e) {
		  // 历史 blob 可能已被回收，回退工作区当前内容
		  swallow('ui/export-staging-modal:silent', e)
		}
		const af = this.app.vault.getAbstractFileByPath(path);
		if (af instanceof TFile) {
			try {
				return await this.app.vault.read(af);
			} catch {
				return null;
			}
		}
		return null;
	}

	private async loadPreview(it: StagedItem): Promise<void> {
		const right = this.rightEl;
		if (!right) return;
		right.empty();
		const hint = right.createDiv({ text: "正在加载预览…" });
		hint.style.setProperty("color", "var(--text-muted)", "important");
		hint.style.setProperty("font-size", "12.5px", "important");

		if (it.status === "deleted") {
			right.empty();
			const w = right.createDiv();
			w.style.setProperty("font-size", "13px", "important");
			w.style.setProperty("color", "var(--text-muted)", "important");
			w.textContent = `该文件已删除，没有可导出 / 可预览的本体，仅作为提示列出。`;
			return;
		}

		try {
			const hist = await this.src.getFileHistory(it.path);
			const versions = hist?.versions ?? [];
			const cur = versions.find((v) => v.ref === it.ref) ?? versions[versions.length - 1];
			const baseTs = it.baselineTimestamp;
			const baseVer = baseTs
				? [...versions].filter((v) => v.timestamp <= baseTs).pop()
				: undefined;

			const curText = (await this.readContent(it.ref, it.path)) ?? "";
			const baseText = baseVer ? await this.readContent(baseVer.ref, it.path) : null;

			right.empty();
			// 元信息
			const title = right.createDiv({ text: shortName(it.path) });
			title.style.setProperty("font-size", "14px", "important");
			title.style.setProperty("font-weight", "700", "important");
			title.style.setProperty("color", "var(--text-normal)", "important");

			// 详情头（一行灰字）+ 差异/全文切换（与暂存区视图一致）
			const headRow = right.createDiv({ cls: "vc-preview-head" });
			const meta = headRow.createDiv({ cls: "vc-staging-meta-line" });
			meta.textContent = [
				statusLabel(it.status),
				cur?.versionNo != null ? `v${cur.versionNo}` : "",
				it.timestamp.slice(0, 16).replace("T", " "),
				baseVer
					? `基线 ${baseVer.timestamp.slice(0, 16).replace("T", " ")}`
					: it.baselineTimestamp
						? `基线 ${it.baselineTimestamp.slice(0, 16).replace("T", " ")}`
						: "基线：此前未导出",
				`+${it.addedLines} / -${it.removedLines} 行`,
				netText(it),
			]
				.filter(Boolean)
				.join(" · ");

			const seg = headRow.createDiv({ cls: "vc-stg-seg vc-stg-seg-sm" });
			for (const m of [
				{ k: "diff" as const, t: "差异", title: "只看改动（默认）" },
				{ k: "full" as const, t: "全文", title: "查看当前版本全文" },
			]) {
				const b = seg.createEl("button", {
					text: m.t,
					cls: "vc-stg-seg-btn" + (this.previewMode === m.k ? " is-on" : ""),
				});
				b.title = m.title;
				b.addEventListener("click", () => {
					if (this.previewMode === m.k) return;
					this.previewMode = m.k;
					void this.loadPreview(it);
				});
			}

			const box = right.createDiv({ cls: "vc-preview-diff" });
			if (this.previewMode === "full") {
				renderPlainText(
					box,
					curText,
					baseText === null || baseText === ""
						? "该文件此前未导出过；以下为当前版本全文。"
						: "以下为当前版本全文（非差异）。",
				);
			} else if (baseText === null || baseText === "") {
				renderDiffLite(box, "", curText, {
					limit: 40,
					note: baseVer
						? "基线版本内容已不可用（历史快照被回收），以下按「全部新增」显示差异。"
						: "该文件此前未导出过，无基线版本；以下是把现有内容整体视为新增的差异。",
				});
			} else {
				renderDiffLite(box, baseText, curText, { limit: 40 });
			}
		} catch (e) {
			right.empty();
			const err = right.createDiv({
				text: "预览加载失败：" + (e instanceof Error ? e.message : String(e)),
			});
			err.style.setProperty("color", "var(--text-muted)", "important");
			err.style.setProperty("font-size", "12.5px", "important");
		}
	}

	// ── 底部操作 ─────────────────────────────────────────────
	private renderFoot(): void {
		const foot = this.footEl;
		foot.empty();

		const clearBtn = foot.createEl("button", { text: "清空暂存", cls: "mod-warning" });
		clearBtn.style.setProperty("margin-right", "auto", "important");
		clearBtn.addEventListener("click", () => void this.doClear());

		const resetBtn = foot.createEl("button", { text: "重置勾选" });
		resetBtn.addEventListener("click", () => void this.doReset());

		const mdBtn = foot.createEl("button", { text: "导出 Markdown 增量" });
		mdBtn.addEventListener("click", () => void this.doExport("md"));

		const zipBtn = foot.createEl("button", { text: "导出 ZIP 增量", cls: "mod-cta" });
		zipBtn.addEventListener("click", () => void this.doExport("zip"));
	}

	private async toggleAll(on: boolean): Promise<void> {
		const list = exportableItems(this.items);
		if (on) for (const i of list) this.selected.add(i.path);
		else this.selected.clear();
		this.state = await saveExcluded(
			this.store,
			this.state,
			this.items.map((x) => x.path).filter((p) => !this.selected.has(p)),
		);
		this.render();
	}

	private async doReset(): Promise<void> {
		this.state = await resetExcluded(this.store, this.state);
		this.selected = new Set(exportableItems(this.items).map((i) => i.path));
		this.render();
		new Notice("更好的仓库：已恢复全选（基线未变动）");
	}

	private async doClear(): Promise<void> {
		const n = this.items.length;
		if (n === 0) {
			new Notice("更好的仓库：暂存区本来就是空的");
			return;
		}
		const ok = await confirmAction(
			this.app,
			`将把当前 ${n} 项变动标记为「已处理」，暂存区清空，它们**不会再出现在以后的暂存区里**。\n\n这是不可逆操作（不会删除或改动任何笔记，只是不再提醒）。确定继续？`,
			{ title: "清空暂存区", confirmText: "确认清空", cancelText: "取消" },
		);
		if (!ok) return;
		this.state = await clearStaging(this.store, this.state, this.items);
		await this.reload();
		new Notice(`更好的仓库：已清空暂存区（${n} 项标记为已处理）`);
	}

	private async doExport(kind: "zip" | "md"): Promise<void> {
		const picked = this.items.filter(
			(i) => this.selected.has(i.path) && i.status !== "deleted",
		);
		if (!picked.length) {
			new Notice("更好的仓库：请先勾选要导出的文件");
			return;
		}
		const s = this.plugin.settings;
		const ok = await confirmExport(this.app, buildStagedExportPreview({
			format: kind === "zip" ? "zip" : "markdown",
			count: picked.length,
			rest: this.items.length - picked.length,
			baselineText: this.state.baselineAt ? baselineLabel(this.state.baselineAt) : "启用时刻",
			exportDir: s.exportDir,
			batchFieldEnabled: s.exportBatchFieldEnabled === true,
			fileList: picked.map((i) => ({ path: i.path, status: i.status, timestamp: i.timestamp })),
		}));
		if (!ok) return;
		const onExported = (rec: ExportRecord) => {
			void this.plugin.recordExport({ ...rec, operator: "暂存区" });
		};
		let donePaths: string[] = [];
		if (kind === "zip") {
			const r = await exportStagedZip(this.app, this.src, picked, {
				exportDir: s.exportDir,
				maxExportZips: s.maxExportZips,
				logExportToLog: s.logExportToLog,
				logDeletedFiles: s.logDeletedFiles,
				flatten: false,
				onExported,
			});
			donePaths = r.files.map((f) => f.path);
		} else {
			const r = await exportStagedMarkdown(this.app, this.src, picked, {
				exportDir: s.exportDir,
				logExportToLog: s.logExportToLog,
				logDeletedFiles: s.logDeletedFiles,
				baselineAt: this.state.baselineAt,
				onExported,
			});
			donePaths = r.files;
		}
		if (!donePaths.length) return;
		// 仅推进成功导出的文件基线，其余留在暂存区（git 语义）
		const done = this.items.filter((i) => donePaths.includes(i.path));
		this.state = await advanceBaseline(this.store, this.state, done);
		await this.reload();
		new Notice("更好的仓库：" + exportReceiptText(donePaths.length, this.items.length - donePaths.length));
	}
}

function shortName(path: string): string {
	return path.replace(/\.md$/i, "").split("/").pop() ?? path;
}

function netText(it: StagedItem): string {
	if (it.status === "renamed") return "—（改名）";
	const n = it.netWords;
	if (!n) return "±0 字";
	return `${n > 0 ? "+" : ""}${n} 字`;
}
