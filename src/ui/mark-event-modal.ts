import { App, Modal, Notice, Setting } from "obsidian";
import { ChangelogEvent, ChangelogEventType, EVENT_META } from "../events";
import { ModalShell } from "./modal-shell";

/** 手动标记一次合并 / 拆分 / 重组 事件的弹窗。 */
export class MarkEventModal extends ModalShell {
	private defaultDate: string;
	private onAdd: (ev: ChangelogEvent) => void;

	constructor(
		app: App,
		defaultDate: string,
		onAdd: (ev: ChangelogEvent) => void,
	) {
		super(app);
		this.defaultDate = defaultDate;
		this.onAdd = onAdd;
	}

	onOpen(): void {
		const body = this.buildShell("标记合并 / 拆分 / 重组", "git-merge");
		body.createEl("p", {
			cls: "vc-modal-hint",
			text: "用于记录你手动做的文档合并、拆分或重组，看板会据此显示徽章与汇总。",
		});

		let date = this.defaultDate;
		let type: ChangelogEventType = "reorg";
		let paths = "";
		let note = "";

		new Setting(body).setName("日期").addText((t) => {
			t.inputEl.type = "date";
			t.setValue(date);
			t.onChange((v) => (date = v || this.defaultDate));
		});

		new Setting(body).setName("类型").addDropdown((d) => {
			(Object.keys(EVENT_META) as ChangelogEventType[]).forEach((k) =>
				d.addOption(k, EVENT_META[k].label),
			);
			d.setValue(type);
			d.onChange((v) => (type = v as ChangelogEventType));
		});

		new Setting(body).setName("涉及文件").addTextArea((t) => {
			t.setPlaceholder("多个文件用逗号或换行分隔，如 笔记A.md, 笔记B.md");
			t.inputEl.rows = 3;
			t.onChange((v) => (paths = v));
		});

		new Setting(body).setName("备注（可选）").addText((t) => {
			t.setPlaceholder("补充说明，如「把周报拆进月度复盘」");
			t.onChange((v) => (note = v));
		});

		const save = document.createElement("button");
		save.className = "mod-cta";
		save.textContent = "保存标记";
		save.addEventListener("click", () => {
			const pathList = paths
				.split(/[\n,，]+/)
				.map((s) => s.trim())
				.filter(Boolean);
			if (!date) {
				new Notice("请选择日期");
				return;
			}
			if (!pathList.length) {
				new Notice("请至少填写一个文件");
				return;
			}
			const ev: ChangelogEvent = {
				id:
					(crypto as Crypto & { randomUUID?: () => string }).randomUUID?.() ??
					`ev-${Date.now()}-${Math.random().toString(36).slice(2)}`,
				type,
				date,
				paths: pathList,
				note: note.trim() || undefined,
				createdAt: Date.now(),
				source: "manual",
				status: "confirmed",
			};
			this.onAdd(ev);
			this.close();
		});
		this.footEl.appendChild(save);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
