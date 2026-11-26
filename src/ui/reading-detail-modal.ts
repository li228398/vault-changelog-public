// 阅读详情模态（阶段一：基于现有日期字段，无阅读计时）
// 灵感来自微信读书的「阅读详情」。
//
// 阶段一刻意**不编造**任何时间数据：
//  - 真实阅读时长 / 每次阅读明细 需要新增会话采集（阶段二，默认关），此处统一占位说明；
//  - 「阅读天数」只能用「跨度天数」表达，且明确标注含多轮借阅；
//  - 严格沿用 getAddedAt 的 hasTime / 直接标已读(viaDone) 语义，不能把兜底的 00:00 当成真实时刻。

import { App, TFile } from "obsidian";
import type VaultChangelog from "../main";
import { ModalShell } from "./modal-shell";
import {
	getReadingStatus,
	getReadingDates,
	getAddedAt,
	getNoteWordCount,
} from "../reading-status";
import { getReadingSessionService, fmtDuration } from "../core/reading-session";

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
			typeof rawAdded === "string" &&
			/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(rawAdded.trim());
		const viaDone = !dates.start && !hasTime;

		// ── 标题区 ──
		const titleRow = document.createElement("div");
		titleRow.className = "vc-rd-title";
		const nameEl = document.createElement("span");
		nameEl.className = "vc-rd-name";
		nameEl.textContent = this.file.basename;
		const statusEl = document.createElement("span");
		statusEl.className = "vc-rd-status";
		statusEl.textContent = status;
		titleRow.append(nameEl, statusEl);
		contentEl.appendChild(titleRow);

		// ── Hero 大数字区 ──
		const hero = document.createElement("div");
		hero.className = "vc-rd-hero";

		// 阅读天数：阶段一只能是跨度天数
		let daysText = "—";
		let daysSub = "需要阅读计时";
		if (viaDone) {
			daysText = "—";
			daysSub = "直接标已读，无开始记录";
		} else if (dates.start && dates.done) {
			const span = dayDiff(dates.start, dates.done) + 1;
			daysText = span > 0 ? String(span) : "—";
			daysSub = "跨度天数（含多轮借阅）";
		} else if (dates.start) {
			daysText = "·";
			daysSub = "尚未读完";
		}

		const cell = (value: string, label: string, sub: string) => {
			const c = document.createElement("div");
			c.className = "vc-rd-cell";
			const v = document.createElement("div");
			v.className = "vc-rd-cell-val";
			v.textContent = value;
			const l = document.createElement("div");
			l.className = "vc-rd-cell-lbl";
			l.textContent = label;
			const s = document.createElement("div");
			s.className = "vc-rd-cell-sub";
			s.textContent = sub;
			c.append(v, l, s);
			return c;
		};

		// 阶段二：会话采集（阅读时长/次数/最后阅读）。先占位，异步补齐真实数据（不阻塞弹窗）。
		const totalCell = cell("—", "总阅读时长", "统计中…");
		const daysCell = cell(daysText, "阅读天数", daysSub);
		const countCell = cell("—", "阅读次数", "统计中…");
		hero.append(totalCell, daysCell, countCell);
		contentEl.appendChild(hero);
		void (async () => {
			const setCell = (el: HTMLElement, val: string, sub: string) => {
				if (!el.isConnected) return; // 弹窗已关
				const v = el.querySelector(".vc-rd-cell-val");
				const s = el.querySelector(".vc-rd-cell-sub");
				if (v) v.textContent = val;
				if (s) s.textContent = sub;
			};
			const svc = getReadingSessionService();
			if (!svc) {
				setCell(totalCell, "—", "阅读会话采集未启用");
				setCell(countCell, "—", "阅读会话采集未启用");
				return;
			}
			const st = await svc.getNoteStats(this.file.path);
			if (st.secs > 0) {
				setCell(totalCell, fmtDuration(st.secs), "本插件会话累计");
				setCell(
					countCell,
					String(st.sessions),
					st.lastTs
						? `最后阅读 ${new Date(st.lastTs).toLocaleDateString()}`
						: "本插件会话累计",
				);
			} else {
				setCell(totalCell, "—", "暂无阅读会话记录");
				setCell(countCell, "—", "暂无阅读会话记录");
			}
		})();

		// ── 关键字段 ──
		const fields = document.createElement("div");
		fields.className = "vc-rd-fields";
		const field = (label: string, value: string, note?: string) => {
			const row = document.createElement("div");
			row.className = "vc-rd-field";
			const l = document.createElement("span");
			l.className = "vc-rd-field-lbl";
			l.textContent = label;
			const v = document.createElement("span");
			v.className = "vc-rd-field-val";
			v.textContent = value;
			row.append(l, v);
			if (note) {
				const n = document.createElement("span");
				n.className = "vc-rd-field-note";
				n.textContent = note;
				row.appendChild(n);
			}
			return row;
		};

		fields.appendChild(
			field("开始日期", dates.start ?? "—", viaDone ? "直接标为已读，没有借阅起点" : undefined),
		);
		// 无真实时分时 getAddedAt 会兜底成「开始日期 00:00」——那是占位不是真实时刻，
		// 这里只取日期部分，避免把兜底的 00:00 渲染成一个看起来精确的时间。
		const addedDisplay = addedAt ? (hasTime ? addedAt : addedAt.slice(0, 10)) : "";
		fields.appendChild(
			field(
				"进入在读时间",
				addedDisplay || "—",
				hasTime ? "精确到时分" : addedAt ? "仅日期（旧笔记无精确时间）" : undefined,
			),
		);
		fields.appendChild(field("已读日期", dates.done ?? "—"));
		fields.appendChild(field("阅读进度", fm["阅读进度"] !== undefined ? String(fm["阅读进度"]) : "—"));
		fields.appendChild(field("评分", fm["评分"] !== undefined ? String(fm["评分"]) : "—"));
		fields.appendChild(field("字数", `${words} 字`));
		contentEl.appendChild(fields);

		// ── 诚实说明 ──
		const tip = document.createElement("div");
		tip.className = "vc-rd-tip";
		tip.textContent =
			"说明：Obsidian 无法感知你是否真的在读。「总阅读时长 / 阅读次数 / 最后阅读」由「阅读会话采集」统计" +
			"（失焦、有弹窗、切走时暂停；连续无输入超过封顶时长即停止累计），可在 设置 → 书架与阅读 开关与调参。" +
			"日期类字段仍是日期级事实，不做估算。";
		contentEl.appendChild(tip);

		const openBtn = document.createElement("button");
		openBtn.className = "mod-cta";
		openBtn.textContent = "打开笔记";
		openBtn.addEventListener("click", () => {
			this.close();
			void this.app.workspace.getLeaf(false).openFile(this.file);
		});
		this.footEl.appendChild(openBtn);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
