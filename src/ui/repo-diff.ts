// 全量仓库 Diff + 缓存优化建议。
//
// RepoDiffModal：把「当前仓库全部被追踪文件」与某个历史锚点（最早基线 / 指定日期前）
// 做逐文件内容对比，汇总新增 / 删除 / 修改文件数与总行增减，并可下钻单文件结构化 diff。
//
// CacheAdviceModal：基于已暴露的缓存统计与清理接口，给出可读的优化建议与一键执行入口，
// 让用户在「缓存太大」时知道该清理什么、各自可回收多少。
//
// 注意：diff 引擎（../backends/diff）的源文件会被 IDE 即时回写还原，本文件只 *import* 其
// 导出函数（只读引用），不修改其内容。

import { App, Modal, Notice } from "obsidian";
import { logError } from "./error-log-panel";
import type VaultChangelog from "../main";
import type { SnapshotBackend } from "../backends/snapshot-backend";
import { diffLinesStructured } from "../backends/diff";
import type { DiffWord } from "../backends/diff";
import { estimateLineChanges, REPO_DIFF_MAX_CELLS, REPO_DIFF_MAX_CHARS } from "../backends/diff-guards";
import { formatBytes } from "../settings";
import { confirmAction } from "./confirm";
import { ModalShell } from "./modal-shell";
import { buildEmptyState } from "./empty-state";

/** 把一个 ISO 时间戳切片成「YYYY-MM-DD HH:MM」展示。 */
function shortTs(iso: string): string {
	return iso.slice(0, 16).replace("T", " ");
}

interface RepoDiffRow {
	path: string;
	status: "added" | "deleted" | "modified" | "unchanged";
	added: number;
	removed: number;
	/** 走了「大文件近似统计」路径（非精确逐行 diff），UI 需标注。 */
	approx?: boolean;
	leftRef?: string; // 对比基线版本 ref（undefined=无历史）
	rightRef?: string; // 当前版本 ref（undefined=文件已在 vault 删除）
}

/**
 * 全量仓库 Diff Modal。
 * 右锚点固定为「当前状态」（vault 实时文件）；
 * 左锚点可选「最早基线」或「指定日期之前」（该日期前最后一个被记录的版本）。
 */
export class RepoDiffModal extends ModalShell {
	/** 左锚点类型。 */
	private anchor: "baseline" | "date" = "baseline";
	/** 当 anchor=date 时用户输入的日期（YYYY-MM-DD），对比该日之前最后一个版本。 */
	private anchorDate = "";
	private rows: RepoDiffRow[] = [];
	private loading = false;

	constructor(
		app: App,
		private plugin: VaultChangelog,
	) {
		super(app);
	}

	async onOpen(): Promise<void> {
		this.modalEl.addClass("vc-modal-wide");
		this.contentEl.addClass("vc-repo-diff");
		this.buildShell("全量仓库 Diff", "git-pull-request");
		await this.renderControls();
		await this.run();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private async renderControls(): Promise<void> {
		const contentEl = this.bodyEl;
		contentEl.empty();
		this.setShellTitle("全量仓库 Diff");
		const desc = contentEl.createEl("p", {
			cls: "vc-repo-diff-desc",
			text: "对比「当前仓库全部被追踪文件」与历史锚点的整体变化。逐文件读取快照内容并计算增删，过程可能耗时，请耐心等待。",
		});

		const bar = contentEl.createDiv({ cls: "vc-repo-diff-bar" });
		bar.createSpan({ text: "对比锚点：" });
		const dd = bar.createEl("select", { cls: "vc-repo-diff-select" });
		dd.createEl("option", { value: "baseline", text: "最早基线（安装/首次扫描时）" });
		dd.createEl("option", { value: "date", text: "指定日期之前" });
		dd.value = this.anchor;
		const dateInput = bar.createEl("input", {
			cls: "vc-repo-diff-date",
			type: "date",
		});
		dateInput.value = this.anchorDate;
		// BH-14（2026-10-29）：原用内联 style 拼 display，改为 class 切换 ——
		// 与「样式不内联」的规矩一致，窄屏也能统一处理。
		dateInput.classList.toggle("is-hidden", this.anchor !== "date");
		dd.addEventListener("change", () => {
			this.anchor = dd.value === "date" ? "date" : "baseline";
			dateInput.classList.toggle("is-hidden", this.anchor !== "date");
		});
		const runBtn = bar.createEl("button", {
			cls: "mod-cta vc-repo-diff-run",
			text: "重新计算",
		});
		runBtn.addEventListener("click", () => {
			this.anchorDate = dateInput.value;
			void this.run();
		});

		const progress = contentEl.createDiv({ cls: "vc-repo-diff-progress" });
		progress.setText("准备中…");
		this.progressEl = progress;
		const summary = contentEl.createDiv({ cls: "vc-repo-diff-summary" });
		this.summaryEl = summary;
		const list = contentEl.createDiv({ cls: "vc-repo-diff-list" });
		this.listEl = list;
	}

	private progressEl!: HTMLElement;
	private summaryEl!: HTMLElement;
	private listEl!: HTMLElement;

	private async run(): Promise<void> {
		if (this.loading) return;
		this.loading = true;
		try {
			this.rows = [];
			this.listEl.empty();
			this.summaryEl.empty();
			this.progressEl.setText("扫描被追踪文件…");

			const snap = this.plugin.snapshot;
			if (!snap) {
				this.progressEl.setText("当前后端不是本地快照，无法做全量 Diff。");
				return;
			}
			// 取全部被追踪文件路径（来自索引）。
			const paths = await snap.getTrackedPaths();
			const total = paths.length;
			if (total === 0) {
				this.progressEl.setText("没有可对比的被追踪文件。");
				return;
			}

			let done = 0;
			let added = 0;
			let deleted = 0;
			let modified = 0;
			let totalAdd = 0;
			let totalRem = 0;

			// 分批处理，每批让出主线程，避免大库卡死 UI。
			const BATCH = 40;
			for (let i = 0; i < total; i += BATCH) {
				const slice = paths.slice(i, i + BATCH);
				for (const path of slice) {
					const row = await this.diffOne(snap, path);
					if (row && row.status !== "unchanged") {
						this.rows.push(row);
						if (row.status === "added") added++;
						else if (row.status === "deleted") deleted++;
						else modified++;
						totalAdd += row.added;
						totalRem += row.removed;
					}
					done++;
				}
				this.progressEl.setText(`计算中… ${done}/${total}`);
				// 让出一帧，保证进度条与界面可响应。
				await new Promise((r) => setTimeout(r, 0));
			}

			this.progressEl.setText(`完成：共对比 ${total} 个文件`);
			// 汇总条
			this.summaryEl.empty();
			this.summaryEl.createSpan({
				cls: "vc-scope-add",
				text: `新增 ${added}`,
			});
			this.summaryEl.createSpan({
				cls: "vc-scope-del",
				text: ` 删除 ${deleted}`,
			});
			this.summaryEl.createSpan({
				cls: "",
				text: ` 修改 ${modified}`,
			});
			this.summaryEl.createSpan({
				cls: "vc-scope-add",
				text: `  +${totalAdd} 行`,
			});
			this.summaryEl.createSpan({
				cls: "vc-scope-del",
				text: `  -${totalRem} 行`,
			});

			this.renderList();
		} catch (e) {
			logError("RepoDiffModal.run", e instanceof Error ? e.message : String(e));
			this.progressEl.setText("计算失败：" + String(e));
		} finally {
			this.loading = false;
		}
	}

	/** 单文件对比：左=锚点版本内容，右=当前 vault 文件内容。 */
	private async diffOne(
		snap: SnapshotBackend,
		path: string,
	): Promise<RepoDiffRow | null> {
		const hist = await snap.getFileHistory(path);
		const versions = hist.versions ?? [];
		const liveFile = this.app.vault.getAbstractFileByPath(path);

		// 右锚点内容（当前 vault 文件）
		let rightContent = "";
		let rightRef: string | undefined;
		if (liveFile) {
			try {
				rightContent = await this.app.vault.adapter.read(path);
				rightRef = versions[0]?.ref; // 最新版本 ref（若有）
			} catch {
				rightContent = "";
			}
		}

		// 左锚点版本
		let leftRef: string | undefined;
		let leftContent = "";
		if (this.anchor === "baseline") {
			// 最早基线 = 版本链最末（时间倒序，最新在前）
			const base = versions[versions.length - 1];
			if (base) {
				leftRef = base.ref;
				try {
					leftContent = await snap.getFileContent(base.ref, path);
				} catch {
					leftContent = "";
				}
			}
		} else {
			// 指定日期之前最后一个版本
			const cut = this.anchorDate || "";
			let chosen: (typeof versions)[number] | undefined;
			for (const v of versions) {
				if (v.timestamp.slice(0, 10) <= cut) {
					chosen = v;
					break;
				}
			}
			if (chosen) {
				leftRef = chosen.ref;
				try {
					leftContent = await snap.getFileContent(chosen.ref, path);
				} catch {
					leftContent = "";
				}
			}
		}

		// 状态判定
		const hasLeft = leftRef !== undefined || leftContent !== "" || versions.length > 0;
		if (!hasLeft && liveFile) {
			// 无历史但有当前文件 → 视为新增
			const r = countLines(rightContent, "");
			return {
				path,
				status: "added",
				added: r.added,
				removed: 0,
				rightRef,
			};
		}
		if (hasLeft && !liveFile) {
			// 有历史但当前文件已删 → 删除
			const r = countLines("", leftContent);
			return {
				path,
				status: "deleted",
				added: 0,
				removed: r.removed,
				leftRef,
			};
		}
		if (!hasLeft && !liveFile) return null;

		// 修改：左右都非空时算 diff。极端大文件退化为近似行数，绝不让整窗「计算失败」。
		const hunks = safeDiffHunks(leftContent, rightContent);
		let a = 0;
		let d = 0;
		if (hunks) {
			for (const h of hunks) {
				if (h.type === "change") {
					a += countNewlines(h.new ?? "");
					d += countNewlines(h.old ?? "");
				} else if (h.type === "equal") {
					// 相等段不计入增删
				}
			}
		} else {
			const est = estimateLineChanges(leftContent, rightContent);
			a = est.addedLines;
			d = est.removedLines;
		}
		if (a === 0 && d === 0 && leftContent === rightContent) {
			return { path, status: "unchanged", added: 0, removed: 0, leftRef, rightRef };
		}
		return {
			path,
			status: "modified",
			added: a,
			removed: d,
			leftRef,
			rightRef,
			// 近似路径显式标记，列表上会显示「近似」
			...(hunks ? {} : { approx: true }),
		};
		}

	private renderList(): void {
		this.listEl.empty();
		if (this.rows.length === 0) {
			this.listEl.appendChild(buildEmptyState({ icon: "layers", text: "两个锚点之间暂无差异。", sub: "两个版本在这段区间内容一致；可换一个锚点或时间范围再比。" }));
			return;
		}
		// 按路径排序
		this.rows.sort((x, y) => x.path.localeCompare(y.path));
		for (const row of this.rows) {
			const el = this.listEl.createDiv({
				cls: "vc-file-row is-" + row.status,
			});
			const head = el.createDiv({ cls: "vc-file-head" });
			const sym = head.createSpan({
				cls: "vc-scope-sym",
				text:
					row.status === "added"
						? "🆕"
						: row.status === "deleted"
							? "🗑"
							: "✏️",
			});
			// 列表里只显示文件名，完整路径放 title / aria-label，避免长路径把文档名挤没
			const slash = row.path.lastIndexOf("/");
			const base = slash >= 0 ? row.path.slice(slash + 1) : row.path;
			const name = head.createSpan({ cls: "vc-scope-path", text: base });
			name.setAttribute("aria-label", row.path);
			name.title = row.path;
			const stats = el.createSpan({ cls: "vc-scope-stats" });
			stats.createSpan({ text: `+${row.added}`, cls: "vc-scope-add" });
			stats.createSpan({ text: ` -${row.removed}`, cls: "vc-scope-del" });
			if (row.approx) {
				// 大文件走了近似路径：明确标注，避免近似值被当成精确值
				const ap = stats.createSpan({ text: " 近似", cls: "vc-muted" });
				ap.setAttribute(
					"title",
					"文件过大，改用按行去重的 O(n) 近似统计（忽略顺序），非精确逐行 diff",
				);
			}
			el.addEventListener("click", () => {
				new RepoFileDiffModal(
					this.app,
					this.plugin,
					row,
				).open();
			});
		}
	}
}

/** 单文件结构化 diff 查看 Modal。 */
class RepoFileDiffModal extends ModalShell {
	constructor(
		app: App,
		private plugin: VaultChangelog,
		private row: RepoDiffRow,
	) {
		super(app);
	}

	async onOpen(): Promise<void> {
		this.modalEl.addClass("vc-modal-wide");
		const contentEl = this.buildShell(this.row.path, "git-pull-request");
		this.contentEl.addClass("vc-repo-diff-file");
		contentEl.createDiv({
			cls: "vc-repo-diff-baseline",
			text:
				(this.row.status === "added"
					? "🆕 新增文件"
					: this.row.status === "deleted"
						? "🗑 当前文件已删除"
						: `✏️ 修改：+${this.row.added} -${this.row.removed} 行`),
		});
		// V4（2026-10-14）：下一处 / 上一处差异导航（按钮 + F3 / Shift+F3）
		// V8（2026-10-15）：导航栏必须在 diff 正文**之前**创建——原先写在 body 之后，
		// 结果导航栏显示到了 diff 内容下方，一半时间需要往上滑才能点到。
		const navBar = contentEl.createDiv({ cls: "vc-diff-nav" });
		const prevBtn = navBar.createEl("button", { text: "↑ 上一处", cls: "vc-toggle-btn" });
		const nextBtn = navBar.createEl("button", { text: "↓ 下一处", cls: "vc-toggle-btn" });
		prevBtn.setAttribute("aria-label", "跳到上一处差异");
		nextBtn.setAttribute("aria-label", "跳到下一处差异");
		prevBtn.addEventListener("click", () => this.jumpToDiff(-1));
		nextBtn.addEventListener("click", () => this.jumpToDiff(1));
		navBar.createSpan({ cls: "vc-muted", text: "（F3 / Shift+F3）" });

		const body = contentEl.createDiv({ cls: "vc-repo-diff-body" });

		const snap = this.plugin.snapshot;
		let left = "";
		let right = "";
		if (snap) {
			try {
				if (this.row.leftRef)
					left = await snap.getFileContent(this.row.leftRef, this.row.path);
			} catch {
				left = "";
			}
			if (this.row.rightRef) {
				try {
					right = await snap.getFileContent(this.row.rightRef, this.row.path);
				} catch {
					right = "";
				}
			} else if (this.app.vault.getAbstractFileByPath(this.row.path)) {
				try {
					right = await this.app.vault.adapter.read(this.row.path);
				} catch {
					right = "";
				}
			}
		}
		const hunks = safeDiffHunks(left, right);
		if (!hunks) {
			// 超大文件：结构化 diff 会爆栈/吃内存，明确告知，避免弹窗半渲染。
			// 合成**一个**空态（主文案 + 副文案）：原来是上下两个空态块，占掉半屏且读起来像两条并列结论
			const est = estimateLineChanges(left, right);
			body.appendChild(
				buildEmptyState({
					icon: "alert-triangle",
					text: `该文件过大（约 ${countNewlines(right)} 行），已跳过逐行结构化对比，避免卡死或栈溢出。`,
					sub: `粗略估计：+${est.addedLines} / -${est.removedLines} 行（按行去重比对，忽略顺序）。`,
				}),
			);
			return;
		}
		if (hunks.length === 0) {
			body.appendChild(buildEmptyState({ icon: "layers", text: "暂无差异。", sub: "两版内容一致；可调大对比范围或换一个版本再看。" }));
			return;
		}

		// V7（2026-10-14）：接入 h.inline 词级高亮 + 行号列（左右各一列行号，修改块左右对照）
		let oldLn = 1;
		let newLn = 1;
		const renderHunk = (h: (typeof hunks)[number]): void => {
			if (h.type === "equal") {
				const row = body.createDiv({ cls: "vc-diff-row vc-diff-eq" });
				row.createSpan({ cls: "vc-diff-gutter", text: String(oldLn) });
				row.createSpan({ cls: "vc-diff-gutter", text: String(newLn) });
				row.createSpan({ cls: "vc-diff-text", text: h.new ?? "" });
				oldLn++;
				newLn++;
			} else {
				const block = body.createDiv({ cls: "vc-diff-change-block vc-diff-hunk" });
				const sides = splitInlineToSides(h.inline ?? null, h.old ?? "", h.new ?? "");
				const oldSide = block.createDiv({ cls: "vc-diff-side vc-diff-side-old" });
				for (const line of sides.old) {
					const lr = oldSide.createDiv({ cls: "vc-diff-line-row" });
					lr.createSpan({ cls: "vc-diff-gutter", text: String(oldLn++) });
					const txt = lr.createSpan({ cls: "vc-diff-text vc-diff-del" });
					for (const w of line) {
						if (w.type === "eq") txt.appendChild(document.createTextNode(w.text));
						else if (w.type === "del") txt.createSpan({ cls: "vc-diff-del-inline", text: w.text });
					}
				}
				const newSide = block.createDiv({ cls: "vc-diff-side vc-diff-side-new" });
				for (const line of sides.new) {
					const lr = newSide.createDiv({ cls: "vc-diff-line-row" });
					lr.createSpan({ cls: "vc-diff-gutter", text: String(newLn++) });
					const txt = lr.createSpan({ cls: "vc-diff-text vc-diff-add" });
					for (const w of line) {
						if (w.type === "eq") txt.appendChild(document.createTextNode(w.text));
						else if (w.type === "add") txt.createSpan({ cls: "vc-diff-ins", text: w.text });
					}
				}
			}
		};

		// V8（2026-10-15）：长 diff 分批渲染。hunk 数不超阈值时**一次性渲染完**，
		// 行为与之前完全一致（短 diff 的表现不受影响）；超过阈值则只先渲染首批，
		// 其余由用户点「继续显示」逐批加载，避免上千块 diff 一次性建 DOM 把首屏卡住。
		const DIFF_RENDER_BATCH = 400;
		const moreBar = contentEl.createDiv({ cls: "vc-diff-more-bar" });
		let rendered = 0;
		const renderNext = (): void => {
			const end = Math.min(rendered + DIFF_RENDER_BATCH, hunks.length);
			for (; rendered < end; rendered++) renderHunk(hunks[rendered]);
			moreBar.empty();
			if (rendered < hunks.length) {
				const btn = moreBar.createEl("button", {
					cls: "vc-toggle-btn",
					text: `继续显示剩余 ${hunks.length - rendered} 块（共 ${hunks.length} 块）`,
				});
				btn.addEventListener("click", () => renderNext());
			} else {
				moreBar.remove();
			}
		};
		if (hunks.length > DIFF_RENDER_BATCH) {
			renderNext();
		} else {
			while (rendered < hunks.length) {
				renderHunk(hunks[rendered]);
				rendered++;
			}
			moreBar.remove();
		}

		// F3 / Shift+F3 跳到下一处 / 上一处差异
		this.scope?.register(null, "F3", (e: KeyboardEvent) => {
			e.preventDefault();
			this.jumpToDiff(1);
			return false;
		});
		this.scope?.register(["Shift"], "F3", (e: KeyboardEvent) => {
			e.preventDefault();
			this.jumpToDiff(-1);
			return false;
		});
	}

	/** V4（2026-10-14）：在当前文件 diff 里跳到上一处 / 下一处差异块并滚入视野。 */
	private jumpToDiff(dir: number): void {
		const box = this.contentEl.querySelector(".vc-repo-diff-body") as HTMLElement | null;
		if (!box) return;
		const hunks = Array.from(box.querySelectorAll(".vc-diff-hunk")) as HTMLElement[];
		if (hunks.length === 0) return;
		const activeIdx = hunks.findIndex((h) => h.classList.contains("vc-diff-hunk-active"));
		let next = activeIdx < 0 ? (dir > 0 ? 0 : hunks.length - 1) : activeIdx + dir;
		if (next < 0) next = 0;
		if (next >= hunks.length) next = hunks.length - 1;
		hunks.forEach((h) => h.classList.remove("vc-diff-hunk-active"));
		const el = hunks[next];
		el.classList.add("vc-diff-hunk-active");
		el.scrollIntoView({ block: "center" });
		new Notice(`差异 ${next + 1} / ${hunks.length}`, 1200);
	}
}

// ==================== 缓存优化建议 ====================

interface CacheAdvice {
	title: string;
	detail: string;
	/** 预计影响描述（如回收字节 / 清理数）。 */
	impact: string;
	/** 执行该建议的回调。 */
	run: () => Promise<void>;
	/** 是否为主推（高风险操作，如清空）。 */
	danger?: boolean;
}

/**
 * 缓存优化建议 Modal：基于已暴露的缓存统计与清理接口，给出可读建议并支持一键执行。
 */
export class CacheAdviceModal extends ModalShell {
	constructor(
		app: App,
		private plugin: VaultChangelog,
	) {
		super(app);
	}

	async onOpen(): Promise<void> {
		this.modalEl.addClass("vc-modal-wide");
		const contentEl = this.buildShell("缓存优化建议", "database");
		this.contentEl.addClass("vc-cache-advice");
		const loading = contentEl.createDiv({ cls: "vc-repo-diff-progress" });
		loading.setText("分析缓存中…");
		const list = contentEl.createDiv({ cls: "vc-cache-advice-list" });

		const advices = await this.buildAdvice();
		loading.empty();
		if (advices.length === 0) {
			list.appendChild(buildEmptyState({ icon: "layers", text: "当前缓存已处于较优状态，无需特别清理。" }));
			return;
		}
		for (const a of advices) {
			const card = list.createDiv({ cls: "vc-cache-advice-card" });
			card.createDiv({ cls: "vc-cache-advice-title", text: a.title });
			card.createDiv({ cls: "vc-cache-advice-detail", text: a.detail });
			const foot = card.createDiv({ cls: "vc-cache-advice-foot" });
			foot.createSpan({ cls: "vc-cache-advice-impact", text: a.impact });
			const btn = foot.createEl("button", {
				text: a.danger ? "执行（不可撤销）" : "执行",
				cls: a.danger ? "mod-warning" : "",
			});
			btn.addEventListener("click", async () => {
				if (a.danger) {
					const ok = await confirmAction(
						this.app,
						a.title + "：确定执行？此操作不可撤销。",
						{ confirmText: "执行（不可撤销）", cancelText: "取消" },
					);
					if (!ok) return;
				}
				btn.setText("执行中…");
				btn.setAttribute("disabled", "");
				try {
					await a.run();
					new Notice("Vault Changelog：" + a.title + " 已完成");
					// 刷新：重新分析（buildShell 会重建主体）
					await this.onOpen();
				} catch (e) {
					new Notice("执行失败：" + String(e));
					btn.removeAttribute("disabled");
					btn.setText(a.danger ? "执行（不可撤销）" : "执行");
				}
			});
		}
	}

	private async buildAdvice(): Promise<CacheAdvice[]> {
		const out: CacheAdvice[] = [];
		const snap = this.plugin.snapshot;
		if (!snap) {
			out.push({
				title: "当前不是本地快照后端",
				detail: "缓存优化仅对本地快照模式有效。若你使用 Git 后端，请改用 git 自身的 gc / 清理。",
				impact: "—",
				run: async () => {},
			});
			return out;
		}

		const stats = await snap.getCacheStats();
		const total = stats.totalBytes;

		// 1) 孤儿快照
		out.push({
			title: "清理孤立快照",
			detail:
				"删除不再被任何版本引用的 blob 文件。这些通常是历史版本还原/删除后遗留的孤立数据，清理后不影响任何可还原的版本。",
			impact: "通常可回收少量空间（视历史操作而定）",
			run: async () => {
				const n = await snap.pruneOrphanBlobs();
				void n;
			},
		});

		// 2) 冗余基线
		let rbResult: { files: number; bytes: number } | undefined;
		try {
			// 先用一次安全探测：pruneRedundantBaselines 本身只删「仅含1个扫描基线、从未改动」的文件，风险低
			rbResult = await snap.pruneRedundantBaselines();
		} catch {
			rbResult = undefined;
		}
		if (rbResult && (rbResult.files > 0 || rbResult.bytes > 0)) {
			out.push({
				title: "清理冗余基线",
				detail:
					"删除「仅含 1 个扫描基线、从未改动」的文件快照。这些文件自安装以来从未编辑过，清理后下次扫描会重新生成基线；若想彻底不再生成，可把「基线模式」设为「跳过」。",
				impact: `预计回收 ${formatBytes(rbResult.bytes)}（${rbResult.files} 个文件）`,
				run: async () => {
					await snap.pruneRedundantBaselines();
				},
			});
		}

		// 3) 收紧超上限老版本
		out.push({
			title: "收紧超上限老版本",
			detail: `按「单文件快照保留上限（${this.plugin.settings.maxSnapshots}）、近期保底（${this.plugin.settings.recentKeepDays} 天）、月度保底（${this.plugin.settings.monthlyFloorMonths} 月）」策略，释放超出部分的最老且改动小的版本（智能保留开启时）。不会删除基线，也不会动近期工作。`,
			impact: "释放老历史占用，保留近期与重要版本",
			run: async () => {
				snap.enforceRetentionAll();
			},
		});

		// 4) 总体评估 + 激进选项
		const idxPct = stats.indexBytes / Math.max(1, total);
		let assess = "";
		if (total > 5 * 1024 * 1024) {
			assess = `当前缓存 ${formatBytes(total)}，已较大。`;
		} else if (total > 1024 * 1024) {
			assess = `当前缓存 ${formatBytes(total)}，尚可。`;
		} else {
			assess = `当前缓存 ${formatBytes(total)}，较小，暂无需担心。`;
		}
		assess += ` 其中索引占 ${formatBytes(stats.indexBytes)}（${Math.round(idxPct * 100)}%）。`;
		if (idxPct > 0.6) {
			assess +=
				"索引占比较高，说明被追踪文件数量多——清理快照对总体积改善有限，主要收益来自减少历史版本。";
		} else {
			assess +=
				"快照占比较高，上述清理操作对缩减缓存效果明显。";
		}
		out.push({
			title: "缓存总体评估",
			detail: assess,
			impact: `总占用 ${formatBytes(total)}`,
			run: async () => {},
		});

		// 5) 清空（最激进，仅在大缓存时主推）
		if (total > 1024 * 1024) {
			out.push({
				title: "清空全部缓存",
				detail:
					"删除全部本地快照与索引，立即释放所有空间。之后插件会重新扫描建立基线（按「基线模式」决定是真实回溯还是仅记录未来变更）。历史版本全部丢失，不可撤销。",
				impact: "立即释放全部 " + formatBytes(total),
				danger: true,
				run: async () => {
					await this.plugin.clearCache();
					this.plugin.store.refresh();
				},
			});
		}
		return out;
	}
}

// ==================== 小工具 ====================

/** 结构化 diff 返回的 hunk 数组类型（用 ReturnType 取，避免多 import 一个类型）。 */
type DiffHunks = ReturnType<typeof diffLinesStructured>;

/**
 * 结构化 diff 的规模护栏。全量 Diff 是逐文件跑，必须挡住极端文件——
 * 两个阈值分别对应 ../backends/diff 内部两处硬伤：
 *  · 行数乘积 → Pass 1 的 n×m DP 表（大文件直接吃光内存）；
 *  · 字符数之和 → Pass 2 的 tokenize()：内部用 `tokens.push(...cjk)` 逐字按参数展开，
 *    中文长文会把实参数量推到 10 万级，直接抛
 *    RangeError: Maximum call stack size exceeded（用户实测「全量仓库 Diff · 计算失败」即此因）。
 * 该模块会被 IDE 即时回写还原，因此不改 diff.ts，只在本文件退化。
 */
function tooBigForStructuredDiff(left: string, right: string): boolean {
	const ln = countNewlines(left);
	const rn = countNewlines(right);
	return ln * rn > REPO_DIFF_MAX_CELLS || left.length + right.length > REPO_DIFF_MAX_CHARS;
}

/**
 * 安全的结构化 diff：超出规模直接返回 null（调用方改走 estimateLineChanges 近似），
 * 并兜底捕获异常，保证不会再出现整窗级别的「计算失败」。
 */
function safeDiffHunks(left: string, right: string): DiffHunks | null {
	if (tooBigForStructuredDiff(left, right)) return null;
	try {
		return diffLinesStructured(left, right);
	} catch (e) {
		logError("RepoDiff.safeDiffHunks", e instanceof Error ? e.message : String(e));
		return null;
	}
}

function countNewlines(s: string): number {
	if (s === "") return 0;
	return s.replace(/\r\n/g, "\n").split("\n").length;
}

/** 粗略按行数统计：用于「新增/删除整个文件」的情形（无历史时）。 */
function countLines(right: string, _left: string): { added: number; removed: number } {
	return { added: countNewlines(right), removed: countNewlines(_left) };
}

/**
 * V7（2026-10-14）：把 change 块的词级 diff（h.inline，blob 级，\n 作为 token）切成左右两侧、逐行对齐的单词数组，
 * 供 RepoFileDiffModal 渲染「行号列 + 词级高亮」两栏对照。inline 为 null（超大块降级）时整行按增/删处理。
 */
function splitInlineToSides(
	inline: DiffWord[] | null,
	oldBlob: string,
	newBlob: string,
): { old: DiffWord[][]; new: DiffWord[][] } {
	if (!inline) {
		return {
			old: oldBlob.split("\n").map((l) => [{ type: "del" as const, text: l }]),
			new: newBlob.split("\n").map((l) => [{ type: "add" as const, text: l }]),
		};
	}
	const oldLines: DiffWord[][] = [];
	let curOld: DiffWord[] = [];
	const newLines: DiffWord[][] = [];
	let curNew: DiffWord[] = [];
	for (const w of inline) {
		if (w.text === "\n") {
			oldLines.push(curOld);
			curOld = [];
			newLines.push(curNew);
			curNew = [];
			continue;
		}
		if (w.type === "eq") {
			curOld.push(w);
			curNew.push(w);
		} else if (w.type === "del") {
			curOld.push(w);
		} else {
			curNew.push(w);
		}
	}
	oldLines.push(curOld);
	newLines.push(curNew);
	return { old: oldLines, new: newLines };
}
