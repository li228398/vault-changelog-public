// 笔记重构「大纲视图」模态 —— 现在是 `ui/refactor-outline-panel` 的**薄壳**。
//
// 面板实现（勾选联动 / 范围模式 / ⋯ 菜单 / 预览后执行）已抽到 `ui/refactor-outline-panel.ts`，
// 同一份实现也供卡片工作台的「重构模式」直接嵌入（不用开模态、不用关视图）。
// 本模态的命令 id、热键、行为与从前**完全一致**（零回归）。
//
// P8（2026-12-05）：薄壳从裸 `Modal` 换成 `ModalShell` —— 壳头出标题、底栏出「关闭」，
// 面板自身标题关掉（showHeader:false），避免出现两套标题栏。
import { TFile } from "obsidian";
import type VaultChangelog from "../main";
import { RefactorOutlinePanel } from "../ui/refactor-outline-panel";
import { ModalShell } from "../ui/modal-shell";

export class NoteRefactorOutlineModal extends ModalShell {
	private panel: RefactorOutlinePanel | null = null;

	constructor(
		private plugin: VaultChangelog,
		private file: TFile,
	) {
		super(plugin.app);
	}

	async onOpen(): Promise<void> {
		const body = this.buildShell("笔记重构 · 大纲选择", "list-tree", { size: "lg" });
		this.panel = new RefactorOutlinePanel(this.plugin, this.file, body, {
			showHeader: false,
			onDone: () => this.close(),
		});
		const closeBtn = this.footEl.createEl("button", { text: "关闭" });
		closeBtn.addEventListener("click", () => this.close());
		await this.panel.mount();
	}

	onClose(): void {
		this.panel?.destroy();
		this.panel = null;
		this.contentEl.empty();
	}
}