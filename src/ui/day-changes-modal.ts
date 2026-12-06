// 点日历某一格 → 「当日日报」面板（2026-10-21 升级）。
//
// 这一版把三样东西合成一个面板，不再让用户在一层又一层弹窗之间跳：
//   ① 顶部：当日日报（由 daily-report.ts 的规则模板生成，不再藏进「查看日报」按钮）；
//   ② 中部：文件列表（仅变化），按 删除 → 新增 → 变动 → 改名 分组；
//   ③ 行内：点条目**原地展开差异**（仅差异，默认 40 行 + 展开全部），不跳走；
//      右侧「↗」才是跳转（打开当日那次变动的版本历史并定位）。
//
// 为什么改成「行点开＝展开」：
//   旧版点一下就直接弹出版本历史，用户只是想扫一眼这天改了什么，却被带离了日报。
//   现在跳转是一个独立按钮，误触成本从"离开当前上下文"降到"多点一次"。

import { App, TFile } from "obsidian";
import type VaultChangelog from "../main";
import type { ChangeSource, ChangeStatus, FileChange } from "../models";
import type { ChangelogEvent } from "../events";
import { ModalShell } from "./modal-shell";
import { FileHistoryModal } from "./file-history-modal";
import { aggregateFileChanges, fmtCount, statusColor, statusSymbol } from "./components";
import { changeCapsule } from "./classify";
import { shiftMonth } from "./loader";
import { buildDailyReport, type DailyReport } from "./daily-report";
import { copyReportMarkdown, renderReportInto, saveReportAsNote } from "./daily-report-render";
import { renderDiffLite } from "./diff-view";

/** 列表分组顺序：删除 → 新增 → 变动 → 改名（删除最需要被看见）。 */
const GROUP_ORDER: ChangeStatus[] = ["deleted", "added", "modified", "renamed"];
const GROUP_LABEL: Record<ChangeStatus, string> = {
	deleted: "删除",
	added: "新增",
	modified: "变动",
	renamed: "改名",
};

/** 行内差异默认露出多少行（与暂存区预览保持一致）。 */
const DETAIL_DIFF_LIMIT = 40;

export class DayChangesModal extends ModalShell {
	private plugin: VaultChangelog;
	private day: string;
	/** 防止快速切日期时旧请求覆盖新结果。 */
	private seq = 0;
	private reportEl: HTMLElement | null = null;
	private listEl: HTMLElement | null = null;
	private report: DailyReport | null = null;
	/**
	 * 每个文件「当天第一次改动」的 ref 与当天改动次数。
	 * 差异取「当天第一次改动之前 → 当天最后状态」，即**这一天累计改了什么**，
	 * 而不是只显示最后一次改动（后者会把"今天改了 3 次"缩成"最后一次 vs 前一次"）。
	 */
	private firstRefs = new Map<string, { ref: string; count: number }>();

	constructor(app: App, plugin: VaultChangelog, day: string) {
		super(app);
		this.plugin = plugin;
		this.day = day;
	}

	private get src(): ChangeSource | null {
		return this.plugin.changeSource;
	}

	onOpen(): void {
		const body = this.buildShell(`${this.day} · 当日日报`, "calendar-days");
		this.modalEl.addClass("vc-daychg-modal");
		this.reportEl = body.createDiv({ cls: "vc-daychg-report" });
		this.listEl = body.createDiv({ cls: "vc-daychg-list" });
		this.listEl.createDiv({ cls: "vc-daychg-empty", text: "正在读取当日变动…" });

		// 底部：日报的出口（复制 / 存为笔记）。日报本体已经内联在上面，这里不再需要「查看日报」。
		const copy = document.createElement("button");
		copy.className = "vc-tool-btn";
		copy.textContent = "复制日报 Markdown";
		copy.addEventListener("click", () => {
			if (this.report) void copyReportMarkdown(this.report);
		});
		this.footEl.appendChild(copy);

		const save = document.createElement("button");
		save.className = "vc-tool-btn";
		save.textContent = "保存日报为笔记";
		save.title = "文本由本地变动记录按规则生成，不经过任何 AI";
		save.addEventListener("click", () => {
			if (this.report) void saveReportAsNote(this.app, this.report, this.day, false);
		});
		this.footEl.appendChild(save);

		// P5b：底栏补一个明确出口。复制/保存是"带走"，没说"看完可以走"
		const close = this.footEl.createEl("button", { text: "关闭" });
		close.addEventListener("click", () => this.close());

		void this.refresh();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private async refresh(): Promise<void> {
		const my = ++this.seq;
		const src = this.src;
		if (!src) {
			if (this.listEl) {
				this.listEl.empty();
				this.listEl.createDiv({ cls: "vc-daychg-empty", text: "后端未就绪，稍后再试。" });
			}
			return;
		}

		const month = this.day.slice(0, 7);
		let monthChanges: FileChange[] = [];
		let prevChanges: FileChange[] = [];
		try {
			monthChanges = await src.getFileChanges({ month });
			prevChanges = await src.getFileChanges({ month: shiftMonth(month, -1) });
		} catch (e) {
			if (my !== this.seq) return;
			if (this.listEl) {
				this.listEl.empty();
				this.listEl.createDiv({
					cls: "vc-daychg-empty",
					text: "读取变动记录失败：" + (e instanceof Error ? e.message : String(e)),
				});
			}
			return;
		}

		// 事件可有可无：缺事件源不该让整块日报失败
		let events: ChangelogEvent[] = [];
		try {
			if (this.plugin.events?.load) events = await this.plugin.events.load();
		} catch {
			events = [];
		}
		if (my !== this.seq) return;

		this.report = buildDailyReport({ date: this.day, monthChanges, prevChanges, events });
		if (this.reportEl) renderReportInto(this.reportEl, this.report);

		// 列表仍走「精确到当天」的查询（后端在 WORKING / 快照两种模式下语义不同，不能只靠过滤月数据）
		let dayChanges: FileChange[] = [];
		try {
			dayChanges = await src.getFileChanges({ month, day: this.day });
		} catch (e) {
			if (my !== this.seq) return;
			if (this.listEl) {
				this.listEl.empty();
				this.listEl.createDiv({
					cls: "vc-daychg-empty",
					text: "读取变动记录失败：" + (e instanceof Error ? e.message : String(e)),
				});
			}
			return;
		}
		if (my !== this.seq) return;
		// 同一文件当天可能有多条记录（连续保存/改名+改动）→ 合并成一行展示；
		// 差异锚点取「当天第一条」，这样展开看到的是这一天累计的变化。
		this.firstRefs = this.collectFirstRefs(dayChanges);
		this.render(this.listEl, aggregateFileChanges(dayChanges));
	}

	/** 按 path 收集「当天第一条记录」的 ref 与当天记录数（输入不要求有序）。 */
	private collectFirstRefs(raw: FileChange[]): Map<string, { ref: string; count: number }> {
		const map = new Map<string, { ref: string; count: number }>();
		for (const c of [...raw].sort((a, b) => a.timestamp.localeCompare(b.timestamp))) {
			const cur = map.get(c.path);
			if (!cur) map.set(c.path, { ref: c.ref, count: 1 });
			else cur.count += 1;
		}
		return map;
	}

	private render(list: HTMLElement | null, items: FileChange[]): void {
		if (!list) return;
		list.empty();
		if (!items.length) {
			const empty = list.createDiv({ cls: "vc-daychg-empty", text: "这一天没有变动记录。" });
			empty.style.setProperty("padding", "18px 4px", "important");
			empty.style.setProperty("text-align", "center", "important");
			empty.style.setProperty("color", "var(--text-muted)", "important");
			return;
		}

		// 汇总：文件数 + 增/删/改/改名计数 + 当日净字数（一眼看清这天写了多少）
		const cnt: Record<ChangeStatus, number> = { added: 0, modified: 0, deleted: 0, renamed: 0 };
		let net = 0;
		for (const c of items) {
			cnt[c.status] += 1;
			if (typeof c.netWords === "number") net += c.netWords;
		}
		const parts: string[] = [`共 ${items.length} 个文件`];
		for (const s of GROUP_ORDER) if (cnt[s]) parts.push(`${GROUP_LABEL[s]} ${cnt[s]}`);
		parts.push(`当日 ${net >= 0 ? "+" : ""}${fmtCount(net)} 字`);
		const sum = list.createDiv({ cls: "vc-daychg-sum", text: parts.join(" · ") });
		sum.style.setProperty("font-size", "12px", "important");
		sum.style.setProperty("color", "var(--text-muted)", "important");
		sum.style.setProperty("margin", "0 0 8px", "important");

		const sorted = [...items].sort((a, b) => {
			const g = GROUP_ORDER.indexOf(a.status) - GROUP_ORDER.indexOf(b.status);
			if (g !== 0) return g;
			return Math.abs(b.netWords ?? 0) - Math.abs(a.netWords ?? 0); // 同组内大改动在前
		});
		// 组间插入分隔小标题，明确「也显示新增/删除文件」
		let lastGroup: ChangeStatus | null = null;
		for (const c of sorted) {
			if (c.status !== lastGroup) {
				lastGroup = c.status;
				const gh = list.createDiv({ cls: "vc-daychg-group", text: GROUP_LABEL[c.status] });
				gh.style.setProperty("font-size", "11px", "important");
				gh.style.setProperty("font-weight", "700", "important");
				gh.style.setProperty("color", statusColor(c.status), "important");
				gh.style.setProperty("margin", "10px 0 4px", "important");
			} else {
				// 同组内相邻文档之间加一条分割线（用户反馈：不加线时两条贴在一起、边界糊住，「偶尔眼花」）。
				// 只在「上一条同组」时插线，组边界交给小标题，末尾不留悬空线。
				list.appendChild(this.buildDivider());
			}
			list.appendChild(this.buildItem(c));
		}
	}

	/** 文档条之间的分割线（1px 主题 hairline，左右各留 2px 不顶到容器边）。 */
	private buildDivider(): HTMLElement {
		const dv = document.createElement("div");
		dv.className = "vc-daychg-divider";
		dv.setAttribute("aria-hidden", "true");
		dv.style.setProperty("height", "1px", "important");
		dv.style.setProperty("margin", "5px 2px", "important");
		dv.style.setProperty("background", "var(--background-modifier-border)", "important");
		dv.style.setProperty("flex", "0 0 auto", "important");
		return dv;
	}

	/** 单条 = 可点开的行 + 行内详情容器（详情懒加载，展开时才读盘）。 */
	private buildItem(c: FileChange): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-daychg-item";
		const row = this.buildRow(c);
		const detail = document.createElement("div");
		detail.className = "vc-daychg-detail";
		detail.style.setProperty("display", "none", "important");
		detail.dataset.loaded = "0";
		wrap.appendChild(row);
		wrap.appendChild(detail);
		row.addEventListener("click", () => void this.toggleDetail(c, row, detail));
		return wrap;
	}

	/** 单条：上行文档名（可换行）+ 右侧「↗ 跳转」+ 下行状态/字数/版本号。 */
	private buildRow(c: FileChange): HTMLElement {
		// 有稳定版本才可跳转：ref=WORKING 表示未提交的工作区改动（如今日的改动还没生成版本）
		const stable = !!c.ref && c.ref !== "WORKING";

		const row = document.createElement("div");
		row.className = "vc-daychg-row is-" + c.status + (stable ? " is-openable" : "");
		row.style.setProperty("border-radius", "8px", "important");
		row.style.setProperty("padding", "7px 9px", "important");
		// 纵向间距改由「组间小标题 / 组内分割线」承担，行本身不再自带下边距，
		// 否则分割线与上一条之间会多出 4px 的偏心空隙。
		row.style.setProperty("margin", "0", "important");
		row.style.setProperty(
			"background",
			"color-mix(in srgb, var(--background-modifier-border) 22%, transparent)",
			"important",
		);
		// 左侧状态色条：只用 statusColor，与格子热力色解耦
		row.style.setProperty("border-left", `3px solid ${statusColor(c.status)}`, "important");
		row.style.setProperty("cursor", "pointer", "important");
		row.title = "点开查看差异；右侧「↗」打开当日版本";

		// —— 上行：文档名（支持换行）+ 跳转按钮 ——
		const head = document.createElement("div");
		head.className = "vc-daychg-head";
		head.style.setProperty("display", "flex", "important");
		head.style.setProperty("gap", "6px", "important");
		head.style.setProperty("align-items", "flex-start", "important");
		const sym = document.createElement("span");
		sym.className = "vc-daychg-sym";
		sym.textContent = statusSymbol(c.status);
		sym.style.setProperty("color", statusColor(c.status), "important");
		sym.style.setProperty("flex", "0 0 auto", "important");
		sym.style.setProperty("line-height", "1.35", "important");
		const name = document.createElement("span");
		name.className = "vc-daychg-name";
		name.textContent = c.path;
		// 支持换行：长路径整段折行，不省略（用户明确要求文档名可换行）
		name.style.setProperty("white-space", "normal", "important");
		name.style.setProperty("overflow-wrap", "anywhere", "important");
		name.style.setProperty("line-height", "1.35", "important");
		name.style.setProperty("font-weight", "600", "important");
		name.style.setProperty("flex", "1", "important");
		name.style.setProperty("min-width", "0");
		head.appendChild(sym);
		head.appendChild(name);

		if (stable) {
			const open = document.createElement("button");
			open.className = "vc-daychg-open";
			open.textContent = "↗";
			open.title = "打开该文件「当日这次变动」的版本（并定位到该版本）";
			open.setAttribute("aria-label", "打开当日版本的版本历史");
			open.addEventListener("click", (e) => {
				e.stopPropagation();
				this.openVersion(c.path, c.ref);
			});
			head.appendChild(open);
		}
		row.appendChild(head);

		// —— 下行：状态 + 总字数 / 当日变动字数 + Vn ——
		const meta = document.createElement("div");
		meta.className = "vc-daychg-meta";
		meta.style.setProperty("display", "flex", "important");
		meta.style.setProperty("flex-wrap", "wrap", "important");
		meta.style.setProperty("align-items", "center", "important");
		meta.style.setProperty("gap", "6px", "important");
		meta.style.setProperty("margin-top", "3px", "important");
		meta.style.setProperty("padding-left", "15px", "important");
		meta.style.setProperty("font-size", "11px", "important");
		meta.style.setProperty("color", "var(--text-muted)", "important");

		const cap = changeCapsule(c);
		const pill = document.createElement("span");
		pill.className = "vc-type-pill " + cap.cls;
		pill.textContent = cap.label;
		meta.appendChild(pill);

		// 当日文件总字数 + 当日变动字数（用户明确：不要「分别增加和减少」，要总字数与当日变动）
		const stats = document.createElement("span");
		stats.className = "vc-daychg-stats";
		const bits: string[] = [];
		if (typeof c.words === "number") bits.push(`总 ${fmtCount(c.words)} 字`);
		if (c.status === "deleted") {
			bits.push("已删除");
		} else if (c.status === "renamed") {
			bits.push("仅改名");
		} else if (typeof c.netWords === "number") {
			bits.push(`当日 ${c.netWords >= 0 ? "+" : ""}${fmtCount(c.netWords)} 字`);
		}
		stats.textContent = bits.join(" · ");
		meta.appendChild(stats);

		// 版本号 Vn：后端提供时才显示（无稳定版本时不显示，符合「今日不展示」）
		if (typeof c.versionNo === "number" && stable) {
			const vp = document.createElement("span");
			vp.className = "vc-ver-pill";
			vp.textContent = "V" + c.versionNo;
			vp.title = c.ref ? `版本号 V${c.versionNo}（ref：${c.ref}）` : `版本号 V${c.versionNo}`;
			meta.appendChild(vp);
		}
		if (!stable) {
			const wb = document.createElement("span");
			wb.className = "vc-wd-working-pill";
			wb.textContent = "未提交";
			meta.appendChild(wb);
		}
		row.appendChild(meta);
		return row;
	}

	/** 展开 / 收起行内差异；首次展开才读盘（几百个文件不会一进面板就全算一遍）。 */
	private async toggleDetail(c: FileChange, row: HTMLElement, detail: HTMLElement): Promise<void> {
		const open = detail.dataset.open !== "1";
		detail.dataset.open = open ? "1" : "0";
		detail.style.setProperty("display", open ? "block" : "none", "important");
		row.classList.toggle("is-expanded", open);
		if (!open) return;
		if (detail.dataset.loaded === "1") return;
		detail.dataset.loaded = "1";
		detail.empty();
		detail.createDiv({ cls: "vc-diff-note", text: "正在加载差异…" });

		try {
			const src = this.src;
			if (!src) throw new Error("后端未就绪");
			const hist = await src.getFileHistory(c.path);
			const versions = hist?.versions ?? [];

			const curText = await this.readCurText(c);
			const anchor = this.firstRefs.get(c.path);
			const base = await this.pickBase(c, versions, anchor?.ref);
			const times = anchor?.count ?? 1;

			// 把「拿谁和谁比」写明白：用户看不到 ref，只能靠版本号 + 时间来认。
			// 未提交时 cur 是工作区实时内容（不是某个版本），这里必须显式说出来。
			const curLabel =
				c.ref === "WORKING"
					? "未提交（工作区实时内容）"
					: typeof c.versionNo === "number"
						? `V${c.versionNo}`
						: "当日版本";
			const scope = times > 1 ? `（当天累计 ${times} 次改动）` : "";

			detail.empty();
			if (c.status === "deleted") {
				if (base.text == null || base.text === "") {
					detail.createDiv({ cls: "vc-diff-empty", text: "文件已删除，且没有可读取的历史内容。" });
					return;
				}
				renderDiffLite(detail, base.text, "", {
					limit: DETAIL_DIFF_LIMIT,
					note: `已删除 · 删除前内容来自 ${base.label}。`,
				});
				return;
			}
			if (base.text == null || base.text === "") {
				renderDiffLite(detail, "", curText, {
					limit: DETAIL_DIFF_LIMIT,
					note:
						(c.status === "added"
							? `新增文件（无基线可比）· 当前内容按 ${curLabel} 整体视为新增。`
							: `未找到可用基线（${base.label}）· 当前内容按 ${curLabel} 整体视为新增。`) + scope,
				});
			} else {
				renderDiffLite(detail, base.text, curText, {
					limit: DETAIL_DIFF_LIMIT,
					note: `对比：${base.label} → ${curLabel}${scope}`,
				});
			}
		} catch (e) {
			detail.empty();
			detail.createDiv({
				cls: "vc-diff-empty",
				text: "差异加载失败：" + (e instanceof Error ? e.message : String(e)),
			});
		}
	}

	/** 当日版本内容；未提交时读工作区实时内容。 */
	private async readCurText(c: FileChange): Promise<string> {
		if (c.ref === "WORKING") {
			const f = this.app.vault.getAbstractFileByPath(c.path);
			if (f instanceof TFile) return await this.app.vault.cachedRead(f);
			return "";
		}
		try {
			return (await this.src!.getFileContent(c.ref, c.path)) ?? "";
		} catch {
			return "";
		}
	}

	/**
	 * 取「当日这次变动之前」的内容，并给出人话版本的标签（版本号 + 时间）。
	 *
	 * 口径（三种后端/状态统一）：
	 *  · 当日有稳定版本 Vn → 基线是它**前一个版本** V(n-1)，即「Vn-1 → Vn」；
	 *  · 当日尚未提交（ref=WORKING）→ 基线是**最新已有版本**（Git 模式下等价于 HEAD 那次提交），
	 *    对比对象是工作区实时内容，即「最新版本 → 未提交」；
	 *  · 当天新建 / 没有任何历史版本（curIdx=0）→ 无基线，按「整体新增」显示。
	 */
	private async pickBase(
		c: FileChange,
		versions: { ref: string; timestamp: string; versionNo?: number }[],
		anchorRef?: string,
	): Promise<{ text: string | null; label: string }> {
		if (!versions.length) return { text: null, label: "无历史版本" };
		const sorted = [...versions].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
		let base: { ref: string; timestamp: string; versionNo?: number } | undefined;
		if (c.status === "deleted") {
			base = sorted[sorted.length - 1]; // 删除：拿删除前最后一个版本
		} else {
			// anchorRef = 当天第一次改动的版本；找不到（例如当日只有未提交记录）则退回最新版本
			const anchor = anchorRef ?? c.ref;
			const curIdx = sorted.findIndex((v) => v.ref === anchor);
			base = curIdx > 0 ? sorted[curIdx - 1] : curIdx === -1 ? sorted[sorted.length - 1] : undefined;
		}
		if (!base) return { text: null, label: "该文件当天首次出现" };
		const stamp = base.timestamp.slice(0, 16).replace("T", " ");
		const label = `${typeof base.versionNo === "number" ? `V${base.versionNo}` : "上一版本"}（${stamp}）`;
		try {
			const text = (await this.src!.getFileContent(base.ref, c.path)) ?? null;
			return { text, label };
		} catch {
			return { text: null, label: `${label} 内容不可用` };
		}
	}

	/** 打开该文件当日那次变动对应的版本历史（联动定位到该 ref）。 */
	private openVersion(path: string, ref?: string): void {
		const src = this.src;
		if (!src || !ref) return;
		new FileHistoryModal(this.app, src, path, this.plugin.store, ref).open();
	}
}
