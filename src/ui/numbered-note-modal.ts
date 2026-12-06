// 「新建编号笔记」模态（2026-10-23 交互优化）。
//
// 旧流程是**两个弹窗**：先 prompt 输标题，再 confirm 看落点 —— 断了两次思路，
// 而且"不在编号根内"要输完标题才知道。这里合成一个模态：
//   标题输入 + **实时落点预览** + 同级现有条目 + 编号根状态 + 一键创建（Enter 直接建）。
// 编号计算全部委托 `previewNumberedChild` / `createNumberedChild`（core/auto-number），
// 本文件只做展示与交互，不自己算号。
import { Notice, TFolder, setIcon } from "obsidian";
import type VaultChangelog from "../main";
import { createNumberedChild, previewNumberedChild } from "../commands/auto-organize";
import { injectVcFeatureStyles } from "./components";
import { ModalShell } from "./modal-shell";

export class NumberedNoteModal extends ModalShell {
	private titleInput!: HTMLInputElement;
	private previewEl!: HTMLElement;
	private rootEl!: HTMLElement;
	private sibEl!: HTMLElement;
	private createBtn!: HTMLButtonElement;

	constructor(
		private plugin: VaultChangelog,
		private folder: string,
		private onCreated?: () => void,
	) {
		super(plugin.app);
	}

	async onOpen(): Promise<void> {
		injectVcFeatureStyles();
		// P7（2026-12-05）：收进外壳。原来手写 h3 + 手写按钮行 + 三处 emoji 状态符
		// （📄 目标文件夹 / 🔢 编号根 / ⚠️ 不在编号根内），emoji 不可着色、字号变化时基线会飘。
		const body = this.buildShell("新建编号笔记", "hash", { size: "md" });
		body.addClass("vc-sm");

		const info = body.createDiv({ cls: "vc-sm-info" });
		const targetIco = info.createSpan({ cls: "vc-sm-info-icon" });
		setIcon(targetIco, "folder");
		info.createSpan({ text: `目标文件夹：${this.folder || "库根"}` });
		this.rootEl = info.createSpan({ cls: "vc-sm-root" });

		const row = body.createDiv({ cls: "vc-sm-row" });
		this.titleInput = row.createEl("input", {
			cls: "vc-sm-input",
			type: "text",
			placeholder: "标题（不用写编号，回车直接创建）",
		}) as HTMLInputElement;
		this.titleInput.addEventListener("input", () => this.refresh());
		this.titleInput.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter") {
				ev.preventDefault();
				void this.submit();
			}
		});

		this.previewEl = body.createDiv({ cls: "vc-sm-hint" });
		this.sibEl = body.createDiv({ cls: "vc-sm-outline" });

		const cancel = this.footEl.createEl("button", { text: "取消" });
		cancel.addEventListener("click", () => this.close());
		this.createBtn = this.footEl.createEl("button", { cls: "mod-cta", text: "创建" }) as HTMLButtonElement;
		this.createBtn.addEventListener("click", () => void this.submit());

		this.refresh();
		// 自动聚焦：打开就能打字（移动端也会拉起键盘）
		window.setTimeout(() => this.titleInput.focus(), 30);
	}

	onClose(): void {
		this.contentEl.empty();
		this.contentEl.removeClass("vc-sm");
	}

	/** 该文件夹现有条目（用于判断"下一个编号是什么"）。 */
	private siblings(): string[] {
		const obj = this.folder
			? this.app.vault.getAbstractFileByPath(this.folder)
			: this.app.vault.getRoot();
		if (!(obj instanceof TFolder)) return [];
		return obj.children
			.map((c) => c.name)
			.sort((a, b) => a.localeCompare(b, "zh"));
	}

	/** 重算落点预览与同级列表（每次按键都跑，纯计算不写盘）。 */
	private refresh(): void {
		const cfg = this.plugin.settings.autoOrganize?.numbering;
		const title = this.titleInput.value.trim() || "未命名";
		const sibs = this.siblings();
		const preview = cfg ? previewNumberedChild(this.app, this.folder, cfg, true, title) : null;
		if (!preview) {
			this.rootEl.setText("· 这个文件夹不在任何编号根内");
			this.previewEl.setText(
				"去 设置 › 自动整理 › 编号根 添加该目录，或改用普通「新建笔记」。",
			);
			this.createBtn.disabled = true;
		} else {
			this.rootEl.setText(`· 编号根已识别，该文件夹现有 ${sibs.length} 项`);
			this.previewEl.setText(`将创建：${preview}`);
			this.createBtn.disabled = false;
		}
		this.sibEl.empty();
		this.sibEl.createDiv({ cls: "vc-sm-section", text: "同级现有条目（末 6 项）" });
		const tail = sibs.slice(-6);
		if (tail.length === 0) this.sibEl.createDiv({ cls: "vc-sm-hint", text: "（空文件夹）" });
		for (const s of tail) {
			const r = this.sibEl.createDiv({ cls: "vc-sm-outline-row" });
			r.createSpan({ cls: "vc-sm-outline-text", text: s });
		}
	}

	private async submit(): Promise<void> {
		const cfg = this.plugin.settings.autoOrganize?.numbering;
		if (!cfg) {
			new Notice("编号配置缺失：请到 设置 › 自动整理 里检查");
			return;
		}
		const title = this.titleInput.value.trim() || "未命名";
		if (!previewNumberedChild(this.app, this.folder, cfg, true, title)) {
			new Notice("这个文件夹不在任何编号根内，无法创建编号笔记");
			return;
		}
		const res = await createNumberedChild(this.plugin, this.folder, cfg, true, title);
		if (!res.ok) {
			new Notice(`新建编号笔记失败：${res.reason ?? "未知原因"}`);
			return;
		}
		this.close();
		this.onCreated?.();
	}
}
