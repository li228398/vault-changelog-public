// 笔记重构「大纲视图」模态 —— 现在是 `ui/refactor-outline-panel` 的**薄壳**。
//
// 面板实现（勾选联动 / 范围模式 / ⋯ 菜单 / 预览后执行）已抽到 `ui/refactor-outline-panel.ts`，
// 同一份实现也供卡片工作台的「重构模式」直接嵌入（不用开模态、不用关视图）。
// 本模态的命令 id、热键、行为与从前**完全一致**（零回归）。
import { Modal, TFile } from "obsidian";
import type VaultChangelog from "../main";
import { RefactorOutlinePanel } from "../ui/refactor-outline-panel";

export class NoteRefactorOutlineModal extends Modal {
	private panel: RefactorOutlinePanel | null = null;

	constructor(
		private plugin: VaultChangelog,
		private file: TFile,
	) {
		super(plugin.app);
	}

	async onOpen(): Promise<void> {
		this.panel = new RefactorOutlinePanel(this.plugin, this.file, this.contentEl, {
			onDone: () => this.close(),
		});
		await this.panel.mount();
	}

	onClose(): void {
		this.panel?.destroy();
		this.panel = null;
		this.contentEl.empty();
		this.contentEl.removeClass("vc-sm");
		this.contentEl.removeClass("vc-refactor-outline");
	}
}
