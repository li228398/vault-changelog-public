// 仓库级 / 文件夹级变动列表 Modal：给定范围（"" = 整个仓库，或 "folder/" 前缀），
// 列出该范围本月（含当前日筛选）的变动文档列表——聚合末态 + 状态颜色条 + 汇总统计，
// 点击某一行打开单文件历史 Modal 查看逐版本 diff。

import { App, Modal } from "obsidian";
import type { ChangeSource, ChangeStatus } from "../models";
import { ChangelogStore } from "../store";
import {
	aggregateFileChanges,
	buildStatusFilterBar,
	fmtCount,
	statusColor,
	statusSymbol,
} from "./components";
import { FileHistoryModal } from "./file-history-modal";
import { ModalShell } from "./modal-shell";
import { buildEmptyState } from "./empty-state";
import { swallow } from '../core/swallow'

export class ScopeDiffModal extends ModalShell {
	/** Modal 内独立的状态筛选（不影响全局 store）。 */
	private statuses: ChangeStatus[] | undefined;
	/** 正在查看的月份（YYYY-MM）；undefined = 跟随 store.selectedMonth。切月不改全局状态。 */
	private month: string | undefined;
	/** 已折叠的目录组（键为相对目录，"" = 根目录）。 */
	private collapsedDirs = new Set<string>();

	constructor(
		app: App,
		private src: ChangeSource,
		private store: ChangelogStore,
		// "" = 整个仓库；否则文件夹前缀（以 / 结尾）。注意不能叫 scope（与 Modal 基类属性冲突）
		private scopePath: string,
		// 按日颗粒度：传入 YYYY-MM-DD 时列表只含当天变动；省略则跟随 store.dayFilter
		private day?: string,
	) {
		super(app);
	}

	async onOpen(): Promise<void> {
		const body = this.buildShell("变动列表", "list");
		this.modalEl.addClass("vc-modal-wide");
		body.addClass("vc-scope-diff");
		await this.render();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private async render(): Promise<void> {
		const contentEl = this.bodyEl;
		contentEl.empty();
		const state = this.store.getState();
		const scopeName = this.scopePath
			? this.scopePath.replace(/\/$/, "")
			: "整个仓库";
		const month = this.month ?? state.selectedMonth;
		const day = this.day ?? state.dayFilter;
		this.setShellTitle(
			`变动列表 · ${scopeName} · ${month}` + (day ? ` · ${day}` : ""),
		);

		// 工具行占位（BH-12：月份切换 + 全局展开/折叠；状态筛选沿用原组件）。
		// 先占住顶部位置——「全部折叠」要知道有哪些目录，得等目录分组算完才填控件。
		const toolbar = contentEl.createDiv({ cls: "vc-scope-toolbar" });

		const changes = await this.src.getFileChanges({
			month,
			day,
			statuses: this.statuses,
		});
		const scoped = this.scopePath
			? changes.filter((c) => c.path.startsWith(this.scopePath))
			: changes;
		// 同一文件多次变更聚合为单条（累计增删行/净字数，状态取末态）
		const agg = aggregateFileChanges(scoped);

		// 汇总条：文档数 + 累计增删行 + 净字数
		let add = 0;
		let rem = 0;
		let net = 0;
		for (const c of agg) {
			add += c.addedLines;
			rem += c.removedLines;
			net += c.netWords ?? 0;
		}
		const summary = contentEl.createDiv({ cls: "vc-scope-summary" });
		summary.createSpan({ text: `${agg.length} 个文档` });
		summary.createSpan({ text: `+${add} 行`, cls: "vc-scope-add" });
		summary.createSpan({ text: `-${rem} 行`, cls: "vc-scope-del" });
		const netSpan = summary.createSpan({
			cls: net >= 0 ? "vc-wd-plus" : "vc-wd-minus",
		});
		netSpan.textContent = `净${net >= 0 ? "+" : ""}${fmtCount(net)} 字`;

		const list = contentEl.createDiv({ cls: "vc-scope-list" });
		if (!agg.length) {
			list.appendChild(buildEmptyState({ icon: "layers", text: "该范围内没有符合条件的变动。", sub: "试试放宽筛选条件或改选更大的时间范围。" }));
			return;
		}
		// 预计算每个文件在范围内最早的一次变动，用于定位「上一版本」基线。
		// 后端已在 FileChange.prevTimestamp 给出上一版本时间，无需逐文件再查完整历史。
		const earliestRef = new Map<
			string,
			{ ref: string; ts: string; prev?: string }
		>();
		for (const c of scoped) {
			const cur = earliestRef.get(c.path);
			if (!cur || c.timestamp < cur.ts)
				earliestRef.set(c.path, {
					ref: c.ref,
					ts: c.timestamp,
					prev: c.prevTimestamp,
				});
		}
		// 保留变动文件的文件夹结构：按父目录分组，组内按文件名排序。
		// 相对 scopePath 展示（文件夹级 Diff 不重复显示已在标题中的前缀）。
		const groups = new Map<string, typeof agg>();
		for (const c of agg) {
			const rel = this.scopePath
				? c.path.slice(this.scopePath.length)
				: c.path;
			const slash = rel.lastIndexOf("/");
			const dir = slash < 0 ? "" : rel.slice(0, slash);
			const arr = groups.get(dir);
			if (arr) arr.push(c);
			else groups.set(dir, [c]);
		}
		// 根目录（""）排最前，其余按路径字典序
		const dirs = Array.from(groups.keys()).sort((a, b) => {
			if (a === "") return -1;
			if (b === "") return 1;
			return a.localeCompare(b);
		});

		// —— 填充工具行（BH-12：月份 + 全局展开/折叠）——
		const monthInput = toolbar.createEl("input", {
			cls: "vc-scope-month",
			type: "month",
		});
		monthInput.value = month;
		monthInput.setAttribute("aria-label", "查看月份");
		monthInput.title = "切换查看月份（只影响本弹窗，不改全局选中月）";
		monthInput.addEventListener("change", () => {
			const v = monthInput.value;
			if (!v) return;
			this.month = v;
			this.day = undefined; // 原选中的「某一天」不属于新月份，清掉避免查空
			this.collapsedDirs.clear();
			void this.render();
		});

		const allCollapsed =
			dirs.length > 0 && dirs.every((d) => this.collapsedDirs.has(d));
		const foldBtn = toolbar.createEl("button", {
			cls: "vc-tool-btn vc-scope-fold",
			text: allCollapsed ? "全部展开" : "全部折叠",
		});
		foldBtn.addEventListener("click", () => {
			if (allCollapsed) this.collapsedDirs.clear();
			else this.collapsedDirs = new Set(dirs);
			void this.render();
		});

		const statusBar = buildStatusFilterBar(this.statuses, (s) => {
			this.statuses = s;
			void this.render();
		});
		statusBar.addClass("vc-scope-status");
		toolbar.appendChild(statusBar);

		for (const dir of dirs) {
			const items = groups.get(dir)!;
			items.sort((a, b) => a.path.localeCompare(b.path));
			// 目录分组标题（根目录用「/」表示）；BH-12：点标题可单独折叠该目录
			const isDirCollapsed = this.collapsedDirs.has(dir);
			const groupEl = list.createDiv({
				cls: "vc-scope-group" + (isDirCollapsed ? " is-collapsed" : ""),
			});
			const dirHead = groupEl.createDiv({ cls: "vc-scope-dir" });
			dirHead.setAttribute("role", "button");
			dirHead.setAttribute("aria-expanded", String(!isDirCollapsed));
			dirHead.createSpan({
				cls: "vc-scope-dir-caret",
				text: isDirCollapsed ? "▸" : "▾",
			});
			dirHead.createSpan({ cls: "vc-scope-dir-icon", text: "📁" });
			dirHead.createSpan({
				cls: "vc-scope-dir-name",
				text: dir === "" ? "/（根目录）" : dir + "/",
			});
			dirHead.createSpan({
				cls: "vc-scope-dir-count",
				text: `${items.length} 个文档`,
			});
			dirHead.addEventListener("click", () => {
				if (this.collapsedDirs.has(dir)) this.collapsedDirs.delete(dir);
				else this.collapsedDirs.add(dir);
				void this.render();
			});
			const groupBody = groupEl.createDiv({ cls: "vc-scope-group-body" });

			for (const c of items) {
			const row = groupBody.createDiv({ cls: "vc-file-row is-" + c.status });
			// 上下排布：标题行（状态图标 + 名称）在上，统计数字在下
			const head = row.createDiv({ cls: "vc-file-head" });
			const sym = head.createSpan({
				cls: "vc-scope-sym",
				text: statusSymbol(c.status),
			});
			sym.style.color = statusColor(c.status);
			// 树形分组下只显示文件名，完整路径放 tooltip，避免重复冗长
			const fileName = c.path.split("/").pop() ?? c.path;
			const name = head.createSpan({ cls: "vc-scope-path", text: fileName });
			name.setAttribute("aria-label", c.path);
			if (c.status === "deleted") name.addClass("vc-tree-deleted");
			const stats = row.createSpan({ cls: "vc-scope-stats" });
			stats.createSpan({ text: `+${c.addedLines}`, cls: "vc-scope-add" });
			stats.createSpan({ text: ` -${c.removedLines}`, cls: "vc-scope-del" });
			const nw = c.netWords ?? 0;
			const nws = stats.createSpan({
				cls: nw >= 0 ? "vc-wd-plus" : "vc-wd-minus",
			});
			nws.textContent = ` 净${nw >= 0 ? "+" : ""}${fmtCount(nw)}`;
			// 第三行：显示对比基线（上一版本日期），让净字数/增删的口径更精确
			const earliest = earliestRef.get(c.path);
			if (earliest) {
				let prevTs = earliest.prev;
				if (!prevTs && c.status !== "added") {
					// 后端未提供 prevTimestamp（如 Git 后端）时回退查历史
					try {
						const hist = await this.src.getFileHistory(c.path);
						const vs = [...hist.versions].sort((a, b) =>
							a.timestamp.localeCompare(b.timestamp),
						);
						const idx = vs.findIndex((v) => v.ref === earliest.ref);
						if (idx > 0) prevTs = vs[idx - 1].timestamp;
					} catch (e) {
					  /* 历史读取失败则按无基线处理 */
					  swallow('ui/scope-diff-modal:silent', e)
					}
				}
				if (prevTs) {
					row.createDiv({
						cls: "vc-scope-baseline",
						text: "↩ 对比上一版本 " + prevTs.slice(0, 16).replace("T", " "),
					});
				} else {
					row.createDiv({
						cls: "vc-scope-baseline is-new",
						text: "🆕 本月内新建（无上一版本可对比）",
					});
				}
			}
			row.addEventListener("click", () => {
				new FileHistoryModal(this.app, this.src, c.path, this.store).open();
			});
			}
		}
	}
}
