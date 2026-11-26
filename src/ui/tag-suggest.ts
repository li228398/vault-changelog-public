// 标签输入框：挂载 Obsidian 原生建议，列出库内出现过的标签（带 #）。
// 与 ui/folder-suggest.ts 的 FolderInputSuggest 成对，是「选标签」的通用原语——
// 任何需要填标签的输入框都复用它，**不要让用户手打**（易输错、易写成库里不存在的标签）。
import { AbstractInputSuggest, App } from "obsidian";
import { scoreOf } from "./folder-suggest";

export class TagInputSuggest extends AbstractInputSuggest<string> {
	constructor(app: App, inputEl: HTMLInputElement, private onPick: (t: string) => void) {
		super(app, inputEl);
	}

	/**
	 * 与「文件夹 / 文件路径」建议器共用 `scoreOf`（2026-10-31 收口）。
	 *
	 * 原来这里只有 `includes` + `slice(0,60)`：候选是 metadataCache 的原始顺序，
	 * 即"包含即入选、谁先扫到谁在前面"，没有相关度排序，也拿不到 scoreOf 里那条
	 * 「序号后接非数字优先」的数字感知。共用后三件套（标签/文件夹/文件路径）一套排序。
	 */
	getSuggestions(query: string): string[] {
		const all = Object.keys(
			(this.app.metadataCache as unknown as { getTags(): Record<string, number> }).getTags(),
		);
		const q = (query ?? "").trim().toLowerCase();
		if (!q) return all.slice(0, 60);
		// 打分前剥掉 `#`：否则输入「城市」只会命中「包含」档，永远排不到「前缀」档
		const key = q.replace(/^#/, "");
		const scored: Array<{ t: string; rank: number; boundary: number }> = [];
		for (const t of all) {
			const s = scoreOf(t.toLowerCase().replace(/^#/, ""), key);
			if (s) scored.push({ t, rank: s.rank, boundary: s.boundary });
		}
		scored.sort((a, b) => {
			if (a.rank !== b.rank) return a.rank - b.rank;
			if (a.boundary !== b.boundary) return a.boundary - b.boundary;
			if (a.t.length !== b.t.length) return a.t.length - b.t.length;
			return a.t.localeCompare(b.t);
		});
		return scored.slice(0, 60).map((x) => x.t);
	}

	renderSuggestion(value: string, el: HTMLElement): void {
		el.textContent = value;
	}

	selectSuggestion(value: string): void {
		this.onPick(value);
		this.setValue("");
		this.close();
	}
}
