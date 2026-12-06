import { App, Modal, Setting } from "obsidian";
import type { PropKind } from "../core/property-index";
import { ModalShell } from "./modal-shell";

const KIND_LABEL: Record<PropKind, string> = {
	number: "数字",
	date: "日期",
	datetime: "日期时间",
	boolean: "布尔",
	link: "链接",
	list: "列表",
	text: "文本",
};

interface Opts {
	ignoredNames: string[];
	ignoredKinds: PropKind[];
	onChange: (names: string[], kinds: PropKind[]) => void;
}

/** 属性浏览器「忽略设置」弹窗：按类型 / 按名称屏蔽属性。 */
export class PropertyIgnoreModal extends ModalShell {
	private names: string[];
	private kinds: PropKind[];

	constructor(app: App, private opts: Opts) {
		super(app);
		this.names = opts.ignoredNames.slice();
		this.kinds = opts.ignoredKinds.slice();
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		this.titleEl.setText("属性浏览器：忽略设置");
		contentEl.createEl("p", {
			text: "被忽略的属性不会出现在属性浏览器列表里，但笔记中的属性不会被删除。",
			cls: "setting-item-description",
		});

		// ── 按类型忽略 ──
		contentEl.createDiv({ text: "按类型忽略", cls: "vc-modal-section-title" });
		for (const kind of Object.keys(KIND_LABEL) as PropKind[]) {
			new Setting(contentEl)
				.setName(KIND_LABEL[kind])
				.setDesc(`隐藏所有「${KIND_LABEL[kind]}」类型的属性`)
				.addToggle((t) =>
								t.setValue(this.kinds.includes(kind)).onChange((v) => {
									if (v) {
										if (!this.kinds.includes(kind)) this.kinds.push(kind);
									} else {
										this.kinds = this.kinds.filter((k) => k !== kind);
									}
								}),
							);
		}

		// ── 按名称忽略 ──
		contentEl.createDiv({ text: "按名称忽略", cls: "vc-modal-section-title" });
		let area: HTMLTextAreaElement;
		const updateArea = () => {
			area.value = this.names.join("\n");
		};
		new Setting(contentEl)
			.setName("属性名列表（每行一个）")
			.setDesc("输入后按 Enter 或关闭弹窗即生效。已在列表里的名称会显示在下方的 chip 中。")
			.addTextArea((t) => {
				area = t.inputEl;
				area.rows = 6;
				updateArea();
				t.onChange((v) => {
					this.names = v
						.split(/\r?\n/)
						.map((s) => s.trim())
						.filter(Boolean);
					this.renderChips();
				});
			});

		this.chipsEl = contentEl.createDiv({ cls: "vc-pt-ignore-chips" });
		this.renderChips();
	}

	private chipsEl: HTMLElement | null = null;

	private renderChips(): void {
		if (!this.chipsEl) return;
		this.chipsEl.empty();
		if (this.names.length === 0) {
			this.chipsEl.createSpan({ text: "（未按名称忽略任何属性）", cls: "setting-item-description" });
			return;
		}
		for (const name of this.names) {
			const chip = this.chipsEl.createSpan({ cls: "vc-pt-ignore-chip", text: name });
			const del = chip.createSpan({ cls: "vc-pt-ignore-chip-del", text: "×" });
			del.addEventListener("click", () => {
				this.names = this.names.filter((n) => n !== name);
				this.renderChips();
			});
		}
	}

	private emit(): void {
		this.opts.onChange(this.names.slice(), this.kinds.slice());
	}

	onClose(): void {
		this.emit();
	}
}
