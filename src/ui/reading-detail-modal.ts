// 阅读详情模态（2026-12-02 按参考图重排信息设计）
//
// 参考图（微信读书式「阅读详情卡」）的信息顺序，落到本仓库口径：
//   书名 → 作者 · 分类 → 状态 → 累计时长 → 起读·读完 → 划线/高亮块 → 字数
//   → 阅读进度条 → 批注密度条
// 刻意不做的三件事（用户 2026-12-02 明确）：
//   ① 页数 —— 本仓库没有页概念（只有字数），不虚构；
//   ② 书评 / 「尚无书评」/ 红色「讫」印章 —— 用户不做书评，别留空占位；
//   ③ 想法条数 —— 没有该字段，第二列改成**高亮块**（全库级批注）。
// 批注密度口径：划线 ×1 + 高亮块 ×3（用户给定权重），见 core/reading-note-stats.ts。
//
// 时间数据的历史约束（阶段一留下的）仍然有效：
//  - 真实阅读时长 / 次数来自阅读会话采集，默认关；未启用时如实显示「—」；
//  - 「跨度天数」明确标注含多轮借阅；
//  - getAddedAt 缺字段时会兜底成「开始日期 00:00」，不能当成真实时刻。

import { App, TFile } from "obsidian";
import type VaultChangelog from "../main";
import { ModalShell } from "./modal-shell";
import { getReadingStatus, getReadingDates, getAddedAt, getNoteWordCount } from "../reading-status";
import { getReadingSessionService, fmtDuration } from "../core/reading-session";
import { countAnnotation, densityRatio } from "../core/reading-note-stats";

/** YYYY-MM-DD → 本地 0 点 Date（非法返回 null）。 */
function parseDay(s: string): Date | null {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
	if (!m) return null;
	return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/** 两个日期键相差整天数（b - a）；任一端非法返回 -1。 */
function dayDiff(a: string, b: string): number {
	const da = parseDay(a);
	const db = parseDay(b);
	if (!da || !db) return -1;
	return Math.round((db.getTime() - da.getTime()) / 86400000);
}

/** 正文「阅读到」标记行的百分比（10 步进，取最远标记行）；无标记返回 -1。 */
function progressFromMark(text: string): number {
	let bestLine = -1;
	let bestPct = -1;
	const re = /📖\s*阅读到[:：]\s*(\d+)\s*[（(]\s*(\d+)%\s*[）)]/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		const line = parseInt(m[1], 10);
		const pct = parseInt(m[2], 10);
		if (line > bestLine) {
			bestLine = line;
			bestPct = pct;
		}
	}
	return bestPct;
}

/** 状态 → 圆点配色类（已读绿 / 在读琥珀 / 未读灰） */
function statusDotCls(status: string): string {
	if (status === "已读") return "is-done";
	if (status === "在读") return "is-reading";
	return "is-todo";
}

export class ReadingDetailModal extends ModalShell {
	private plugin: VaultChangelog;
	private file: TFile;

	constructor(app: App, plugin: VaultChangelog, file: TFile) {
		super(app);
		this.plugin = plugin;
		this.file = file;
	}

	onOpen(): void {
		const contentEl = this.buildShell("阅读详情", "book-open");
		contentEl.addClass("vc-rd-modal");

		const fm = (this.app.metadataCache.getFileCache(this.file)?.frontmatter ??
			{}) as Record<string, unknown>;
		const status = getReadingStatus(this.app, this.file);
		const dates = getReadingDates(fm);
		const words = getNoteWordCount(this.app, this.file);
		const addedAt = getAddedAt(fm);
		// 真实精确时间判定：只有「添加时间」本身带 HH:mm 才算数；
		// getAddedAt 缺字段时会退回「开始日期 00:00」，不能误当成真实时刻。
		const rawAdded = fm["添加时间"];
		const hasTime =
			typeof rawAdded === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(rawAdded.trim());
		const viaDone = !dates.start && !hasTime;

		// ── 标题区：书名 + 状态圆点 ──
		const titleRow = contentEl.createDiv({ cls: "vc-rd-title" });
		titleRow.createSpan({ cls: "vc-rd-name", text: this.file.basename });
		const statusEl = titleRow.createSpan({ cls: "vc-rd-status" });
		statusEl.createSpan({ cls: `vc-rd-dot ${statusDotCls(status)}` });
		statusEl.createSpan({ text: status });

		// ── 副标题：作者 · 分类（都没有就整行不出现，不留空占位）──
		const authorRaw = fm["作者"] ?? fm["author"];
		const author = typeof authorRaw === "string" ? authorRaw.trim() : "";
		const seg = this.file.path.split("/");
		const category = seg.length > 1 ? seg[0] : "";
		const subParts = [author, category].filter(Boolean);
		if (subParts.length > 0) {
			contentEl.createDiv({ cls: "vc-rd-sub", text: subParts.join(" · ") });
		}

		// ── 字段条 ──
		const fields = contentEl.createDiv({ cls: "vc-rd-fields" });
		const field = (label: string, value: string, note?: string) => {
			const row = fields.createDiv({ cls: "vc-rd-field" });
			row.createSpan({ cls: "vc-rd-field-lbl", text: label });
			row.createSpan({ cls: "vc-rd-field-val", text: value });
			if (note) row.createSpan({ cls: "vc-rd-field-note", text: note });
			return row;
		};

		// 累计时长 / 起读·读完 / 划线·高亮块 三段都是异步补（要么读会话库、要么读正文）
		const totalRow = field("累计时长", "—", "统计中…");
		const totalVal = totalRow.querySelector(".vc-rd-field-val") as HTMLElement;
		const totalNote = totalRow.querySelector(".vc-rd-field-note") as HTMLElement;

		let cycleNote: string | undefined;
		if (viaDone) cycleNote = "直接标已读，没有借阅起点";
		else if (dates.start && dates.done) {
			const span = dayDiff(dates.start, dates.done) + 1;
			if (span > 0) cycleNote = `跨度 ${span} 天（含多轮借阅）`;
		} else if (dates.start) cycleNote = "尚未读完";
		field("起读 · 读完", `${dates.start ?? "—"} · ${dates.done ?? "—"}`, cycleNote);

		const annoRow = field("划线 / 高亮块", "—", "统计中…");
		const annoVal = annoRow.querySelector(".vc-rd-field-val") as HTMLElement;
		const annoNote = annoRow.querySelector(".vc-rd-field-note") as HTMLElement;

		field("字数", `${words.toLocaleString("zh-CN")} 字`);
		if (fm["评分"] !== undefined) field("评分", String(fm["评分"]));

		// ── 两条统计条：阅读进度 / 批注密度 ──
		const bar = (label: string, valueText: string, extraCls = "") => {
			const wrap = contentEl.createDiv({ cls: `vc-rd-bar${extraCls ? ` ${extraCls}` : ""}` });
			const head = wrap.createDiv({ cls: "vc-rd-bar-head" });
			head.createSpan({ cls: "vc-rd-bar-lbl", text: label });
			const val = head.createSpan({ cls: "vc-rd-bar-val", text: valueText });
			const track = wrap.createDiv({ cls: "vc-rd-bar-track" });
			const fill = track.createDiv({ cls: "vc-rd-bar-fill" });
			const note = wrap.createDiv({ cls: "vc-rd-bar-note" });
			return {
				set: (ratio: number, text?: string, noteText?: string) => {
					if (!wrap.isConnected) return;
					fill.style.width = `${Math.max(0, Math.min(100, Math.round(ratio * 100)))}%`;
					if (text !== undefined) val.textContent = text;
					if (noteText !== undefined) note.textContent = noteText;
				},
			};
		};

		// 进度：先按 frontmatter 粗显，正文「阅读到」标记行优先（异步覆盖）
		let initialProgress = 0;
		const progRaw = fm["阅读进度"];
		if (typeof progRaw === "number") initialProgress = Math.max(0, Math.min(100, progRaw));
		else if (typeof progRaw === "string" && /^\d+(\.?\d*)%?$/.test(progRaw.trim()))
			initialProgress = Math.max(0, Math.min(100, parseFloat(progRaw)));
		const progressBar = bar("阅读进度", `${Math.round(initialProgress)}%`);
		progressBar.set(initialProgress / 100, undefined, "按正文「阅读到」标记行，取最远一处（10% 步进）");

		const densityBar = bar("批注密度", "—", "is-density");
		densityBar.set(0, "—", "划线 ×1 + 高亮块 ×3；字数越多同量批注越稀");

		// ── 诚实说明 ──
		contentEl.createDiv({
			cls: "vc-rd-tip",
			text:
				"说明：Obsidian 无法感知你是否真的在读。「累计时长」由「阅读会话采集」统计（失焦、有弹窗、" +
				"切走时暂停；连续无输入超过封顶时长即停止累计），可在 设置 → 书架与阅读 开关与调参。" +
				"批注只数本插件划线与高亮块（callout 锚点 ^hl-），不含普通高亮与评论；" +
				"日期类字段仍是日期级事实，不做估算。",
		});

		const openBtn = this.footEl.createEl("button", { cls: "mod-cta", text: "打开笔记" });
		openBtn.addEventListener("click", () => {
			this.close();
			void this.app.workspace.getLeaf(false).openFile(this.file);
		});

		// ── 异步补齐：会话时长 → 正文统计 ──
		void (async () => {
			const svc = getReadingSessionService();
			if (!svc) {
				if (totalNote.isConnected) totalNote.textContent = "阅读会话采集未启用";
			} else {
				try {
					const st = await svc.getNoteStats(this.file.path);
					if (totalVal.isConnected) {
						totalVal.textContent = st.secs > 0 ? fmtDuration(st.secs) : "—";
						totalNote.textContent =
							st.secs > 0
								? `${st.sessions} 次会话${st.lastTs ? ` · 最后 ${new Date(st.lastTs).toLocaleDateString()}` : ""}`
								: "暂无阅读会话记录";
					}
				} catch {
					if (totalNote.isConnected) totalNote.textContent = "会话统计读取失败";
				}
			}

			let text = "";
			try {
				text = await this.app.vault.cachedRead(this.file);
			} catch {
				text = "";
			}
			if (!annoVal.isConnected) return;

			const ann = countAnnotation(text, words);
			annoVal.textContent = `${ann.underlines} 条 / ${ann.highlights} 块`;
			annoNote.textContent =
				ann.weight > 0 ? `权重 ${ann.weight}（划线×1 + 高亮块×3）` : "还没有批注";

			// 密度条：权重到 DENSITY_FULL_WEIGHT 即满格；超过照样顶格并显示实际值
			const ratio = densityRatio(ann.weight);
			densityBar.set(
				ratio,
				String(ann.weight),
				ann.perKilo > 0
					? `每千字约 ${ann.perKilo} 个权重 · 划线 ×1 + 高亮块 ×3`
					: "划线 ×1 + 高亮块 ×3；字数越多同量批注越稀",
			);

			if (text) {
				const byMark = progressFromMark(text);
				if (byMark >= 0) progressBar.set(byMark / 100, `${byMark}%`);
			}
		})();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
