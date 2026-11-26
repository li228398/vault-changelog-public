/**
 * 「收录大纲条目」预览确认框（2026-10-14）。
 *
 * 用户场景：从外部导入/复制进来的文档（或粘贴的一大段收录文本）里含多个大纲标题，
 * 一键把它们按标题收进「时间跨文档大纲」。**永远先预览再写入**——
 * events.json 是持久数据，建错了很难清；且正常新建的笔记也是"今天 ctime"，
 * 人工勾掉正是"可控、不自动刷屏"的价值。
 *
 * 两个调用方共用：
 *  ① 新建文件监听（create 聚合防抖后弹，可能一次多篇）；
 *  ② 「时间跨文档大纲」视图的手动兜底按钮（按 ctime 扫某天导入未收录的文档）。
 */
import { App, Notice } from "obsidian";
import { ModalShell } from "./modal-shell";
import {
	countCandidates,
	type CaptureCandidate,
	type CaptureHeading,
} from "../core/outline-capture";
import type { CaptureHistoryItem } from "../core/outline-capture-history";

export interface CaptureModalResult {
	/** 勾选的候选（日期已被统一改成用户选的那天） */
	selected: CaptureCandidate[];
	/** 没勾的（= 用户这次决定「不收录」）：也要记进处理历史，下次别再弹（2026-10-15） */
	rejected: CaptureCandidate[];
	date: string;
}

export class OutlineCaptureModal extends ModalShell {
	private cands: CaptureCandidate[];
	private onDone: (r: CaptureModalResult) => void;
	/** 每个候选的勾选态与标题级勾选态（按引用就地改） */
	private checks = new Map<CaptureCandidate, { on: boolean; heads: Map<CaptureHeading, boolean> }>();
	private date: string;

	constructor(
		app: App,
		cands: CaptureCandidate[],
		defaultDate: string,
		onDone: (r: CaptureModalResult) => void,
		/** 处理历史（同意/拒绝都留痕）：展示 + 逐条撤销（2026-10-15） */
		private opts?: { history?: CaptureHistoryItem[]; onRevoke?: (item: CaptureHistoryItem) => void },
	) {
		super(app);
		this.cands = cands;
		this.onDone = onDone;
		this.date = defaultDate;
		for (const c of cands) {
			const heads = new Map<CaptureHeading, boolean>();
			for (const h of c.headings) heads.set(h, true);
			this.checks.set(c, { on: true, heads });
		}
	}

	onOpen(): void {
		const n = countCandidates(this.cands);
		const body = this.buildShell(
			`收录大纲条目（共 ${n} 条）`,
			"calendar-plus",
		);
		body.createEl("p", {
			cls: "vc-modal-hint",
			text:
				"下面是将被收进「时间跨文档大纲」的标题（一条标题 = 一条条目）。" +
				"取消不需要的（比如你正常新建的笔记），日期可改——补收昨天的就改这里。",
		});

		// 勾选前先说清规模：几篇文档、几条标题；勾选变化即时更新。
		const sum = body.createDiv({ cls: "vc-cap-sum" });
		const updateSummary = (): void => {
			const { files, heads } = this.selectedCount();
			sum.setText(`本次将收录 ${files} 篇文档 · ${heads} 条标题`);
		};
		updateSummary();

		// 日期（统一改：一次导入的多篇通常归同一天）
		const dateRow = body.createDiv({ cls: "vc-cap-date" });
		dateRow.createEl("label", { text: "收录日期" });
		const dateIn = dateRow.createEl("input", { type: "date" });
		dateIn.value = this.date;
		dateIn.addEventListener("change", () => {
			this.date = dateIn.value || this.date;
		});

		// 候选列表：每篇文档一节，标题可逐个取消
		const list = body.createDiv({ cls: "vc-cap-list" });
		for (const c of this.cands) {
			const st = this.checks.get(c)!;
			const sec = list.createDiv({ cls: "vc-cap-doc" + (st.on ? "" : " is-off") });
			const head = sec.createDiv({ cls: "vc-cap-doc-head" });
			const cb = head.createEl("input", { type: "checkbox" });
			cb.checked = st.on;
			cb.addEventListener("change", () => {
				st.on = cb.checked;
				sec.classList.toggle("is-off", !st.on);
				updateSummary();
			});
			head.createSpan({ cls: "vc-cap-doc-name", text: c.filePath });
			head.createSpan({ cls: "vc-cap-doc-n", text: `${c.headings.length} 条` });
			const items = sec.createDiv({ cls: "vc-cap-heads" });
			for (const h of c.headings) {
				const row = items.createDiv({ cls: "vc-cap-head" });
				const hcb = row.createEl("input", { type: "checkbox" });
				hcb.checked = st.heads.get(h) ?? true;
				hcb.addEventListener("change", () => {
					st.heads.set(h, hcb.checked);
					updateSummary();
				});
				row.createSpan({ cls: "vc-cap-head-lv", text: `H${h.level}` });
				row.createSpan({ cls: "vc-cap-head-title", text: h.title });
			}
		}

		const go = document.createElement("button");
		go.className = "mod-cta";
		go.textContent = "收录勾选项";
		go.addEventListener("click", () => {
			const selected: CaptureCandidate[] = [];
			const rejected: CaptureCandidate[] = [];
			for (const c of this.cands) {
				const st = this.checks.get(c)!;
				const kept = st.on ? c.headings.filter((h) => st.heads.get(h) ?? true) : [];
				if (kept.length > 0) selected.push({ filePath: c.filePath, date: this.date, headings: kept });
				// 没勾的 = 这次明确「不收录」：也要留痕，否则下次它还会再弹一次
				const dropped = c.headings.filter((h) => !kept.includes(h));
				if (dropped.length > 0) rejected.push({ filePath: c.filePath, date: this.date, headings: dropped });
			}
			if (selected.length === 0 && rejected.length === 0) {
				new Notice("没有可处理的内容");
				return;
			}
			this.onDone({ selected, rejected, date: this.date });
			this.close();
		});
		this.footEl.appendChild(go);

		// 取消 = 这次弹出的全部「不收录」，也记进处理历史，否则下次还会再弹。
		// 2026-10-15 修复：旧实现只是关掉框（等于没处理），导致同一批候选反复出现。
		// 想要「暂时不决定、稍后再说」请用右上角原生的 ✕ 关闭按钮（那次不会留痕）。
		const cancel = document.createElement("button");
		cancel.textContent = "取消";
		cancel.addEventListener("click", () => {
			const rejected: CaptureCandidate[] = this.cands.map((c) => ({
				filePath: c.filePath,
				date: this.date,
				headings: [...c.headings],
			}));
			this.onDone({ selected: [], rejected, date: this.date });
			this.close();
		});
		this.footEl.appendChild(cancel);

		this.renderHistory(body);
	}

	/** 当前勾选规模：有勾选标题的文档算一篇，标题按条数计。 */
	private selectedCount(): { files: number; heads: number } {
		let files = 0;
		let heads = 0;
		for (const c of this.cands) {
			const st = this.checks.get(c)!;
			const n = st.on ? c.headings.filter((h) => st.heads.get(h) ?? true).length : 0;
			if (n > 0) { files += 1; heads += n; }
		}
		return { files, heads };
	}

	/** 处理历史：同意/拒绝都在这里，可逐条撤销（撤销是用户主动动作，不自动改数据）。 */
	private renderHistory(body: HTMLElement): void {
		const items = this.opts?.history ?? [];
		if (items.length === 0) return;
		const box = body.createDiv({ cls: "vc-cap-history" });
		const details = box.createEl("details");
		const sum = details.createEl("summary", { cls: "vc-cap-history-sum" });
		sum.setText(`处理历史（最近 ${items.length} 条 · 同意与拒绝都在这里，可逐条撤销）`);
		const list = details.createDiv({ cls: "vc-cap-history-list" });
		const recent = [...items].reverse().slice(0, 50);
		for (const it of recent) {
			const row = list.createDiv({ cls: "vc-cap-history-row" });
			row.createSpan({ cls: "vc-cap-history-dec", text: it.decision === "accepted" ? "收下" : "拒绝" });
			const title = row.createSpan({ cls: "vc-cap-history-title", text: it.title });
			title.title = it.title;
			const file = row.createSpan({ cls: "vc-cap-history-file", text: it.file });
			file.title = it.file;
			const at = row.createSpan({ cls: "vc-cap-history-at", text: new Date(it.at).toISOString().slice(0, 10) });
			at.title = new Date(it.at).toLocaleString();
			const undo = row.createEl("button", { text: "撤销", cls: "vc-tool-btn" });
			undo.title = it.decision === "accepted"
				? "撤销这次收录（会删掉当时写入的那条条目）"
				: "撤销这次拒绝（该标题下次会重新提示）";
			undo.addEventListener("click", () => {
				this.opts?.onRevoke?.(it);
				row.remove();
			});
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
