// 「删除重复片段」确认框
// ------------------------------------------------------------------
// 这是本插件里**唯一会改动正文**的功能（其余全是只读标记），所以专门给它一个确认步骤：
//   · 先说清楚「保留哪一处、删掉几处、共多少字」——删除是不可视的破坏性操作，不能只弹个 Notice；
//   · 各处原文并不逐字相同时（只差标点/空白）明确警告：删掉的是"另一种写法"；
//   · 告诉用户可 Ctrl/Cmd+Z 撤销（编辑器的撤销栈能救回来，但用户不知道就等于没有）。
// 真正的删除由视图执行（需要 editor 句柄），本模态只负责"说清楚 + 拿到确认"。
import { App } from "obsidian";
import { ModalShell } from "./modal-shell";

export interface DocDupDedupePlan {
	/** 保留处的位置文案（每个重复组的第一处，如 `L64:5`） */
	keep: string[];
	/** 将删除的每一处：位置文案 + 该处字数 */
	removes: { label: string; chars: number }[];
	/** 合计将删除的字符数 */
	chars: number;
	/** 各处原文并非逐字相同（只差标点 / 空白 / 全半角） */
	mixedRaw: boolean;
}

export class DocDupDedupeModal extends ModalShell {
	constructor(
		app: App,
		private plan: DocDupDedupePlan,
		private onConfirm: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		const body = this.buildShell("删除重复片段", "trash-2", { danger: true });
		this.modalEl.addClass("vc-dedupe-modal");

		body.createDiv({
			cls: "vc-dedupe-lead",
			text: `保留 ${this.plan.keep.length} 处（每组的第一处），删除其余 ${this.plan.removes.length} 处、合计 ${this.plan.chars} 字。`,
		});

		if (this.plan.mixedRaw) {
			body.createDiv({
				cls: "vc-dedupe-warn",
				text: "各处原文并非逐字相同（只差标点 / 空白 / 全半角）——删除后以「保留处」的写法为准。想先看清楚差异，请先点该组的「对照」。",
			});
		}

		const list = body.createDiv({ cls: "vc-dedupe-list" });
		for (const r of this.plan.removes) {
			const item = list.createDiv({ cls: "vc-dedupe-item" });
			item.createSpan({ cls: "vc-dedupe-pos", text: r.label });
			item.createSpan({ cls: "vc-dedupe-del", text: `删除 ${r.chars} 字` });
		}

		if (this.plan.keep.length) {
			body.createDiv({
				cls: "vc-dedupe-lead",
				text: `保留处：${this.plan.keep.join("、")}`,
			});
		}
		body.createDiv({ cls: "vc-dedupe-lead", text: "删除后可立即用 Ctrl / Cmd + Z 撤销。" });

		const cancel = this.footEl.createEl("button", { text: "取消" });
		cancel.addEventListener("click", () => this.close());
		const ok = this.footEl.createEl("button", { cls: "mod-warning", text: `删除 ${this.plan.removes.length} 处` });
		ok.addEventListener("click", () => {
			this.close();
			this.onConfirm();
		});
	}
}
