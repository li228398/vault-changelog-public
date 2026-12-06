import { App, Modal, Notice, TFile } from "obsidian";
import {
	detectDuplicates,
	summarizeDuplicates,
	type DuplicateCluster,
	type DuplicateDetectOptions,
	type DuplicateDetectStats,
	type DuplicateItem,
} from "../duplicate-detect";
import { MergeDuplicatesModal } from "./merge-duplicates-modal";
import { ModalShell } from "./modal-shell";
import { buildEmptyState } from "./empty-state";
import { swallow } from '../core/swallow'

/**
 * 重复文件检测 Modal：扫描全库 Markdown，按内容归一化 hash 聚类精确重复，
 * 按行级 Jaccard 聚类近似重复。仅提供查看/打开/复制路径，不做自动删除
 * （遵循"不删源文件"的保守安全约定）。
 */
export class DuplicateFilesModal extends ModalShell {
	constructor(
		app: App,
		private opts: DuplicateDetectOptions = {},
	) {
		super(app);
	}

	async onOpen(): Promise<void> {
		const contentEl = this.buildShell("重复文件检测", "copy");
		this.modalEl.addClass("vc-modal-wide");
		contentEl.addClass("vc-dup-modal");
		this.titleEl.title = "扫描仓库中内容一致或高度相似的 Markdown（已忽略 frontmatter 与空白差异）。";

		const summary = contentEl.createDiv({ cls: "vc-dup-summary" });
		summary.createSpan({ text: "扫描中…", cls: "vc-muted" });

		const list = contentEl.createDiv({ cls: "vc-dup-list" });
		list.createSpan({ text: "正在读取文件…", cls: "vc-muted" });

		const stats: DuplicateDetectStats = {
			historyAvailable: false,
			deletedTotal: 0,
			deletedScanned: 0,
			deletedUnreadable: 0,
		};
		const clusters = await detectDuplicates(this.app, {
			...this.opts,
			timeBudgetMs: this.opts.timeBudgetMs ?? 15000,
			cacheEnabled: this.opts.cacheEnabled,
			stats,
			onProgress: (d, t) => {
				summary.empty();
				summary.createSpan({
					text: `已扫描 ${d}/${t} 个文件…`,
					cls: "vc-muted",
				});
			},
		});

		summary.empty();
		const s = summarizeDuplicates(clusters);
		if (clusters.length === 0) {
			summary.remove();
			list.remove();
			contentEl.appendChild(
				buildEmptyState({
					icon: "copy-check",
					text: "没有发现重复或高度相似的文件",
					sub: "扫描会忽略 frontmatter 与空白差异；只有内容一致或高度相似的才会列出来。",
				}),
			);
			return;
		}
		summary.createSpan({
			text: `共 ${s.groups} 组 · 涉及 ${s.files} 个文件 · 约可节省 ${s.wastedWords} 字`,
			cls: "vc-dup-sum-text",
		});
		summary.title = `其中精确重复 ${s.exactGroups} 组、近似重复 ${s.approxGroups} 组`;
		// 检测只做提示、不动文件 —— 这句要放在列表前面，用户才敢往下点
		contentEl.createDiv({
			cls: "vc-dup-hint",
			text: "检测只读不改文件：合并去重才动库，且冗余份先进回收站（可恢复）。",
		});

		// 幽灵模式：如实提示历史覆盖情况。历史 blob 会被容量上限 / 保留策略回收，
		// 漏比是设计内的正常损耗，不提示会被误认为「检测漏了」。
		if (this.opts.includeDeleted) {
			const note = contentEl.createDiv({ cls: "vc-dup-note vc-muted" });
			if (!stats.historyAvailable) {
				note.textContent =
					"已删除笔记比对仅快照后端可用，当前后端不支持，本次只比对了现有文件。";
			} else {
				const parts = [
					`已删除 ${stats.deletedTotal} 篇 · 参与比对 ${stats.deletedScanned} 篇`,
				];
				if (stats.deletedUnreadable > 0) {
					parts.push(`${stats.deletedUnreadable} 篇历史已回收、无法比对`);
				}
				note.textContent = parts.join(" · ");
			}
			note.title =
				"快照只保留有限历史：超出单文件 50 版 / 近期 90 天，或达到存储上限时，旧内容会被裁剪，这些已删除笔记就无法参与比对了。";
		}

		list.empty();
		for (const c of clusters) {
			list.appendChild(this.buildCluster(c));
		}
	}

	private buildCluster(c: DuplicateCluster): HTMLElement {
		const card = document.createElement("div");
		card.addClass("vc-dup-card");
		card.addClass(c.exact ? "vc-dup-exact" : "vc-dup-approx");

		const head = card.createDiv({ cls: "vc-dup-head" });
		const badge = head.createSpan({
			cls: c.exact ? "vc-dup-badge-exact" : "vc-dup-badge-approx",
			text: c.exact
				? "精确重复"
				: `近似 ${Math.round((c.similarity ?? 0) * 100)}%`,
		});
		head.createSpan({
			cls: "vc-dup-count",
			text: `${c.items.length} 个文件`,
		});
		// 组头右侧补「可省多少字」：判断"值不值得处理"的直接依据，比只给文件数有用
		const wasted = c.items.slice(1).reduce((n, it) => n + (it.words ?? 0), 0);
		if (wasted > 0) {
			head.createSpan({ cls: "vc-dup-wasted", text: `可省 ${wasted.toLocaleString()} 字` });
		}
		const openAll = head.createEl("button", {
			text: "打开全部",
			cls: "vc-tool-btn vc-dup-open-all",
		});
		openAll.addEventListener("click", () => {
			// 幽灵项（已删除笔记）打不开，直接跳过，避免刷出一串「文件已不存在」
			for (const it of c.items) if (!it.ghost) this.openFile(it.path);
		});
		const mergeBtn = head.createEl("button", {
			text: "合并去重",
			cls: "vc-tool-btn vc-dup-merge",
		});
		if (!c.exact) {
			mergeBtn.disabled = true;
			mergeBtn.title = "近似重复内容未完全一致，请手动比对后处理";
		} else if (c.hasGhost) {
			// 组内 items[0] 已被排序保证是现有文件，但合并会把冗余份移入回收站并按保留份改写，
			// 对已删除的幽灵项无意义且危险，直接禁用并引导先恢复。
			mergeBtn.disabled = true;
			mergeBtn.title =
				"组内含已删除笔记（👻 幽灵项），不能把已删除的文件当保留份合并。可先「恢复」成新笔记再合并。";
		} else {
			mergeBtn.addEventListener("click", () => {
				this.close();
				new MergeDuplicatesModal(this.app, c).open();
			});
		}

		const items = card.createDiv({ cls: "vc-dup-items" });
		c.items.forEach((it, idx) => {
			// 竖排：第 1 行「状态胶囊 + 路径/元信息」（文件名独占整行，不再被按钮挤成窄列逐字换行），
			// 第 2 行「操作按钮」右对齐。窄屏长路径尤其明显，故分两级容器承载。
			const row = items.createDiv({ cls: "vc-dup-item" });
			const head = row.createDiv({ cls: "vc-dup-item-head" });
			if (it.ghost) {
				head.createSpan({ cls: "vc-dup-ghost", text: "已删除" });
			} else if (idx === 0) {
				head.createSpan({ cls: "vc-dup-keep", text: "保留" });
			} else {
				head.createSpan({ cls: "vc-dup-redundant", text: "冗余" });
			}
			const info = head.createDiv({ cls: "vc-dup-info" });
			info.createDiv({
				cls: "vc-dup-path",
				text: it.ghost ? `👻 ${it.path}` : it.path,
			});
			info.createDiv({
				cls: "vc-dup-meta",
				text:
					it.ghost && !it.mtime
						? `${it.words} 字 · ${it.lines} 行 · 历史版本`
						: `${it.words} 字 · ${it.lines} 行 · ${new Date(
								it.mtime,
							).toLocaleDateString()}`,
			});
			const actions = row.createDiv({ cls: "vc-dup-actions" });
			const copy = actions.createEl("button", {
				text: "复制路径",
				cls: "vc-tool-btn",
			});
			copy.addEventListener("click", async () => {
				try {
					await navigator.clipboard.writeText(it.path);
					new Notice("已复制路径：" + it.path);
				} catch {
					new Notice("复制失败：" + it.path);
				}
			});
			if (it.ghost) {
				const restore = actions.createEl("button", {
					text: "恢复",
					cls: "vc-tool-btn",
				});
				restore.title =
					"把该笔记的历史版本恢复成一篇新笔记（不覆盖任何现有文件）";
				restore.addEventListener("click", () => void this.restoreGhost(it));
			} else {
				const open = actions.createEl("button", {
					text: "打开",
					cls: "vc-tool-btn",
				});
				open.addEventListener("click", () => this.openFile(it.path));
			}
		});
		return card;
	}

	/**
	 * 把幽灵项（已删除笔记的历史版本）恢复成一篇新笔记。
	 * 按顺序尝试：原路径 → 原路径加「 (恢复)」→ 仓库根目录同名。
	 * 全程只 create，绝不覆盖任何现有文件。
	 */
	private async restoreGhost(it: DuplicateItem): Promise<void> {
		const src = this.opts.history;
		if (!it.ref || !src) {
			new Notice("该条目没有可读取的历史版本，无法恢复");
			return;
		}
		let content = "";
		try {
			content = await src.getFileContent(it.ref, it.path);
		} catch {
			content = "";
		}
		if (!content) {
			new Notice("历史内容已不可读，无法恢复：" + it.path);
			return;
		}
		const base = it.path.replace(/\.md$/i, "");
		const candidates = [
			it.path,
			`${base} (恢复).md`,
			it.path.split("/").pop() ?? it.path,
		];
		for (const p of candidates) {
			if (this.app.vault.getAbstractFileByPath(p)) continue;
			try {
				const f = await this.app.vault.create(p, content);
				new Notice("已恢复为新笔记：" + p);
				void this.app.workspace.getLeaf(false).openFile(f);
				return;
			} catch (e) {
			  /* 换下一个候选路径（常见原因：父文件夹已不存在） */
			  swallow('ui/duplicate-files-modal:silent', e)
			}
		}
		new Notice("恢复失败：无法创建文件 " + it.path);
	}

	private openFile(path: string): void {
		const dest = this.app.metadataCache.getFirstLinkpathDest(
			path.replace(/\.md$/, ""),
			"",
		);
		if (dest instanceof TFile) {
			void this.app.workspace.getLeaf(false).openFile(dest);
		} else {
			new Notice("Vault Changelog：文件已不存在 " + path);
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
