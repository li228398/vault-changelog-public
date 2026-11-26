// 打开「已存在」的笔记（2026-10-28 · 验收 BH-22）。
//
// 血案：变动面板 / 版本历史里会残留**已删除文件**的历史记录，点一下走的是
// `workspace.openLinkText(path)` —— 那是「链接语义」，目标不存在时 Obsidian 会
// **凭空新建一个同名空笔记**。用户原话：
//   「虽然这些文件实际不在了，但是我点击打开文档后会新建这个不存在的文档」。
//
// 所以凡是「历史记录 / 统计列表」里的路径，一律走这里：
//   - 存在 → 正常打开
//   - 不存在 → 提示 + 返回 false，**绝不 create**
//
// 需要落到块锚点（`#^block`）的地方仍要用 openLinkText（它负责光标定位），
// 但那种调用点的路径都来自**当前编辑器里的活文档**，不属于这里。

import { App, Notice, TFile, normalizePath } from "obsidian";

export interface OpenExistingNoteOptions {
	/** 文件不存在时不弹提示（批量操作里由调用方统一提示）。 */
	silent?: boolean;
	/** 不存在时的自定义提示。 */
	missingText?: string;
}

/**
 * 打开已存在的笔记。返回是否真的打开。
 */
export function openExistingNote(app: App, path: string, opts: OpenExistingNoteOptions = {}): boolean {
	const norm = normalizePath(path);
	const file = app.vault.getAbstractFileByPath(norm);
	if (file instanceof TFile) {
		void app.workspace.getLeaf(false).openFile(file);
		return true;
	}
	if (!opts.silent) {
		new Notice(
			opts.missingText ??
				`这篇笔记已经不在库里了（可能已删除）：${norm}\n版本历史里仍能看到旧内容，可用「恢复」把它重建。`,
			6000,
		);
	}
	return false;
}
