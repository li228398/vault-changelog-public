// 快速新建任务的弹窗（2026-11-01）。
//
// 为什么不是在任务中心直接插：任务中心是"看全库"的地方，用户的眼睛在这里，
// 让他切到笔记里找个光标位置再回来，等于把一件事拆成三件。
// 这里就地输入内容 + 选到期日，确认后插到活动笔记的光标处。
//
// 文本构造**不在这里**：一行任务长什么样由 `core/quick-task.ts` 唯一决定
// （命令、选区转任务、这个弹窗三处共用），否则格式一改三处漂移。

import { Notice, Modal, MarkdownView, type App } from "obsidian";
import { emptyTaskLine, formatTaskDate, shiftTaskDate, TASK_DUE_MARK, taskLine } from "../core/quick-task";
import type VaultChangelog from "../main";

export interface QuickTaskResult {
	text: string;
	/** 到期日 YYYY-MM-DD；null = 不设 */
	due: string | null;
}

const DATE_CHOICES: Array<{ label: string; days: number | null }> = [
	{ label: "今天", days: 0 },
	{ label: "明天", days: 1 },
	{ label: "后天", days: 2 },
	{ label: "一周后", days: 7 },
	{ label: "不设到期", days: null },
];

export class TaskQuickAddModal extends Modal {
	private text = "";
	/** 默认「今天」：绝大多数任务都是今天要动的，少按一下。 */
	private dateIndex = 0;
	private resolveFn: (v: QuickTaskResult | null) => void = () => {};

	constructor(
		app: App,
		/** 插到哪儿（显示用，如「将插入《笔记名》第 12 行」） */
		private targetLabel = "",
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("vc-quick-task");

		contentEl.createEl("h3", { text: "新建任务", cls: "vc-quick-task-title" });
		if (this.targetLabel) {
			contentEl.createDiv({ text: this.targetLabel, cls: "vc-quick-task-hint" });
		}

		const input = contentEl.createEl("input", { type: "text", cls: "vc-quick-task-input" });
		input.placeholder = "要做什么？（回车即插入，留空则插入一个空任务）";
		input.addEventListener("input", () => (this.text = input.value));
		input.addEventListener("keydown", (e: KeyboardEvent) => {
			if (e.key === "Enter") {
				e.preventDefault();
				this.submit();
			}
		});

		// 到期日：一行分段按钮（比下拉少一次点击；日期直接印在按钮上，不用心算）
		const dateRow = contentEl.createDiv({ cls: "vc-quick-task-dates" });
		const today = new Date();
		const buttons: HTMLButtonElement[] = [];
		DATE_CHOICES.forEach((c, i) => {
			const label =
				c.days === null ? c.label : `${c.label} · ${formatTaskDate(shiftTaskDate(today, c.days))}`;
			const b = dateRow.createEl("button", {
				cls: "vc-quick-task-date" + (i === this.dateIndex ? " is-active" : ""),
				text: label,
			});
			b.title = c.days === null ? "不写到期日（任务中心会落在「无日期」组）" : `写入 ${TASK_DUE_MARK} ${label.split(" · ")[1]}`;
			b.addEventListener("click", () => {
				this.dateIndex = i;
				for (const [j, el] of buttons.entries()) el.toggleClass("is-active", j === i);
			});
			buttons.push(b);
		});

		const row = contentEl.createDiv({ cls: "vc-quick-task-actions" });
		const cancel = row.createEl("button", { text: "取消" });
		cancel.addEventListener("click", () => {
			this.resolveFn(null);
			this.close();
		});
		const ok = row.createEl("button", { text: "插入", cls: "mod-cta" });
		ok.addEventListener("click", () => this.submit());

		input.focus();
	}

	private submit(): void {
		const days = DATE_CHOICES[this.dateIndex]?.days ?? null;
		const due = days === null ? null : formatTaskDate(shiftTaskDate(new Date(), days));
		this.resolveFn({ text: this.text.trim(), due });
		this.close();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	/** 打开并等结果（取消为 null）。 */
	ask(): Promise<QuickTaskResult | null> {
		return new Promise((res) => {
			this.resolveFn = res;
			this.open();
		});
	}
}

/**
 * 命令与「任务中心 › ＋ 新任务」共用的入口：弹窗 → 插到活动笔记的光标处。
 *
 * 落点规则（与既有 `quick-task-insert` 命令一致）：
 *  · 光标在空行 → 直接占用这一行；
 *  · 光标在有字的行 → 在这一行**下面**另起一行（插进段落中间会把它变成列表的一部分，
 *    看起来像原文被改了）；
 *  · 无活动编辑器 → 直接说清楚要怎么做，不静默失败。
 */
export async function quickAddTask(plugin: VaultChangelog): Promise<boolean> {
	const view = plugin.app.workspace.getActiveViewOfType(MarkdownView);
	const editor = view?.editor;
	if (!view || !editor) {
		new Notice("先打开一篇笔记、把光标放到想插入任务的位置，再回来新建");
		return false;
	}
	const cur = editor.getCursor();
	const where = `将插入《${view.file?.basename ?? "当前笔记"}》第 ${cur.line + 1} 行`;
	const res = await new TaskQuickAddModal(plugin.app, where).ask();
	if (!res) return false;

	const today = formatTaskDate(new Date());
	const line = res.text ? taskLine(res.text, { today, due: res.due }) : emptyTaskLine(today, true, res.due);
	const curLine = editor.getLine(cur.line) ?? "";
	if (curLine.trim().length === 0) {
		editor.setLine(cur.line, line);
		editor.setCursor({ line: cur.line, ch: "- [ ] ".length });
	} else {
		editor.replaceRange(`\n${line}`, { line: cur.line, ch: curLine.length });
		editor.setCursor({ line: cur.line + 1, ch: "- [ ] ".length });
	}
	await view.save();
	new Notice("已插入任务（日期就在行尾，改日期直接改即可）");
	return true;
}
