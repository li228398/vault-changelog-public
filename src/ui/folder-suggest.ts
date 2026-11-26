// 文件夹输入框：挂载 Obsidian 原生文件夹建议（输入即出下拉，可模糊匹配，点选即填）。
// 从 incomplete-notes-view 的本地实现抽出来共享，供设置页「编号根」、规则编辑器「目标文件夹 / 生效范围」复用。
//
// clearOnPick：
//  - true（默认）：选中后清空输入框。适合「选完进 chip 列表」的场景（如编号根 / 未完成笔记的忽略文件夹）。
//  - false：选中后保留并把值写回输入框。适合直接把路径填进文本框（如规则目标 / 高级搜索路径过滤）。

import { AbstractInputSuggest, App, TFolder } from "obsidian";

/** 匹配位之后是否紧跟数字。 */
function digitAfter(s: string, i: number): boolean {
	const c = s.charAt(i);
	return c >= "0" && c <= "9";
}

/**
 * 匹配相关度：null = 不匹配；rank / boundary 越小越靠前。
 *  - rank：整路径精确(0) < 末段前缀(1) < 路径前缀(2) < 末段包含(3) < 路径包含(4)
 *  - boundary：命中位后面不是数字(0) 优先于 是数字(1)。
 *    输入「1」时，「1城市规划…」（1 + 非数字，序号后接标题）会排在「10xx / 11xx」（数字继续）之前。
 */
export function scoreOf(path: string, q: string): { rank: number; boundary: number } | null {
	const p = path.toLowerCase();
	const slash = p.lastIndexOf("/");
	const base = slash < 0 ? p : p.slice(slash + 1);
	if (p === q) return { rank: 0, boundary: 0 };
	if (base.startsWith(q)) return { rank: 1, boundary: digitAfter(base, q.length) ? 1 : 0 };
	if (p.startsWith(q)) return { rank: 2, boundary: digitAfter(p, q.length) ? 1 : 0 };
	if (base.includes(q)) return { rank: 3, boundary: 0 };
	if (p.includes(q)) return { rank: 4, boundary: 0 };
	return null;
}

export class FolderInputSuggest extends AbstractInputSuggest<TFolder> {
	constructor(
		app: App,
		inputEl: HTMLInputElement,
		private onPick: (f: TFolder) => void,
		private clearOnPick = true,
	) {
		super(app, inputEl);
	}

	/** 取输入框「最后一个分隔符之后的片段」作为匹配词：兼容逗号拼接的输入框（如规则「生效范围」）。 */
	private lastToken(query: string): string {
		const parts = query.split(/[,，]\s*/);
		return (parts[parts.length - 1] ?? "").trim().toLowerCase();
	}

	getSuggestions(query: string): TFolder[] {
		const all = this.app.vault
			.getAllLoadedFiles()
			.filter((f) => f instanceof TFolder && f.path !== "") as TFolder[];
		const q = this.lastToken(query);
		if (!q) return all.slice(0, 60);
		const scored: Array<{ f: TFolder; rank: number; boundary: number }> = [];
		for (const f of all) {
			const s = scoreOf(f.path, q);
			if (s) scored.push({ f, rank: s.rank, boundary: s.boundary });
		}
		scored.sort((a, b) => {
			if (a.rank !== b.rank) return a.rank - b.rank;
			if (a.boundary !== b.boundary) return a.boundary - b.boundary;
			// 同档：路径越短越相关，再按字典序保证稳定
			if (a.f.path.length !== b.f.path.length) return a.f.path.length - b.f.path.length;
			return a.f.path.localeCompare(b.f.path);
		});
		return scored.slice(0, 60).map((x) => x.f);
	}

	renderSuggestion(value: TFolder, el: HTMLElement): void {
		el.textContent = value.path || "/";
	}

	selectSuggestion(value: TFolder): void {
		this.onPick(value);
		if (this.clearOnPick) this.setValue("");
		this.close();
	}
}
