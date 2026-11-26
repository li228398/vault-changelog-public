// 文件路径输入框：挂载 Obsidian 原生文件建议（输入即出下拉，可模糊匹配，点选即填）。
//
// 与 `folder-suggest.ts` 的差别只有两处：
//  1. 候选是 **Markdown 文件**（点选后**保留**路径在输入框里，不清空——用于"改目标文件"这类就地编辑）；
//  2. **允许输入尚不存在的路径**：分流的目标可能是还没建出来的 `收件箱/联邦/联邦-3.md`，
//     所以这里只做"建议"，绝不把用户的输入改写成某个已存在文件。
// 相关度算法直接复用 folder-suggest 的 `scoreOf`，避免第二套排序实现漂移。

import { AbstractInputSuggest, App, TFile } from "obsidian";
import { scoreOf } from "./folder-suggest";

export class FilePathInputSuggest extends AbstractInputSuggest<TFile> {
	constructor(
		app: App,
		inputEl: HTMLInputElement,
		private onPick: (f: TFile) => void,
	) {
		super(app, inputEl);
	}

	getSuggestions(query: string): TFile[] {
		const all = this.app.vault.getMarkdownFiles();
		const q = (query ?? "").trim().toLowerCase();
		if (!q) return all.slice(0, 60);
		const scored: Array<{ f: TFile; rank: number; boundary: number }> = [];
		for (const f of all) {
			const s = scoreOf(f.path, q);
			if (s) scored.push({ f, rank: s.rank, boundary: s.boundary });
		}
		scored.sort((a, b) => {
			if (a.rank !== b.rank) return a.rank - b.rank;
			if (a.boundary !== b.boundary) return a.boundary - b.boundary;
			if (a.f.path.length !== b.f.path.length) return a.f.path.length - b.f.path.length;
			return a.f.path.localeCompare(b.f.path);
		});
		return scored.slice(0, 60).map((x) => x.f);
	}

	renderSuggestion(value: TFile, el: HTMLElement): void {
		el.textContent = value.path;
	}

	selectSuggestion(value: TFile): void {
		this.onPick(value);
		this.close();
	}
}
