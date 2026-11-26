/**
 * S3 领域汇总（只读）：按「向上最近 H1」把条目归到领域词表，未归领域单独一桶。
 * 点条目跳到文件内对应行；批量归属属于写正文，按闸门留到 S4。
 */
import { App, Notice, TFile, type MarkdownView } from "obsidian";
import type VaultChangelog from "../main";
import { ModalShell } from "./modal-shell";
import {
	buildDomainSummary,
	UNASSIGNED_DOMAIN,
	type DomainEntry,
	type DomainSummary,
} from "../core/domain-summary";

function mk(tag: "div" | "span" | "p" | "h2" | "small", cls?: string, text?: string): HTMLElement {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	if (text != null) e.textContent = text;
	return e;
}

function btn(label: string, cls: string, onClick: () => void): HTMLButtonElement {
	const b = document.createElement("button");
	b.className = cls;
	b.textContent = label;
	b.addEventListener("click", onClick);
	return b;
}

export class DomainSummaryModal extends ModalShell {
	private body!: HTMLElement;

	constructor(app: App, private plugin: VaultChangelog) {
		super(app);
	}

	onOpen(): void {
		const c = this.buildShell("大纲领域汇总", "tag");
		c.appendChild(mk("p", "vc-dsum-intro",
			"按「向上最近 H1」把条目归到领域；只有带隐藏标记的 H1 才算领域，其余先进「未归领域」。只读，不改正文。"));
		this.body = mk("div", "vc-dsum-body");
		c.appendChild(this.body);
		this.footEl.appendChild(btn("关闭", "vc-dsum-btn", () => this.close()));
		this.body.appendChild(mk("p", "vc-dsum-empty", "正在扫描全库…"));
		void this.load();
	}

	private async load(): Promise<void> {
		try {
			const files = this.app.vault.getMarkdownFiles().slice(0, 3000);
			const docs = await Promise.all(files.map(async (f) => {
				try { return { path: f.path, text: await this.app.vault.cachedRead(f) }; }
				catch { return { path: f.path, text: "" }; }
			}));
			this.render(buildDomainSummary(docs, this.plugin.domains.getAll()));
		} catch (e) {
			this.body.replaceChildren(mk("p", "vc-dsum-empty",
				`扫描失败：${e instanceof Error ? e.message : String(e)}`));
		}
	}

	private render(s: DomainSummary): void {
		this.body.replaceChildren();
		const stats = mk("div", "vc-dsum-stats");
		const ids = Object.keys(s.groups)
			.filter((id) => id !== UNASSIGNED_DOMAIN)
			.sort((a, b) => s.totals[b].items - s.totals[a].items);
		stats.appendChild(mk("span", "vc-stat", `${ids.length} 个领域`));
		stats.appendChild(mk("span", "vc-stat", `${s.entries.length} 个条目`));
		stats.appendChild(mk("span", "vc-stat",
			`未归 ${s.totals[UNASSIGNED_DOMAIN].files} 篇 / ${s.totals[UNASSIGNED_DOMAIN].items} 条`));
		this.body.appendChild(stats);

		for (const id of [...ids, UNASSIGNED_DOMAIN]) {
			const t = s.totals[id];
			if (!t.items && id !== UNASSIGNED_DOMAIN) continue;
			const card = mk("div", "vc-card vc-dsum-card");
			const head = mk("div", "vc-card-head");
			head.appendChild(mk("span", "vc-card-title", s.names[id] ?? id));
			head.appendChild(mk("span", "vc-dsum-count", `${t.files} 篇 / ${t.items} 条`));
			card.appendChild(head);
			if (id === UNASSIGNED_DOMAIN && t.items) {
				card.appendChild(mk("p", "vc-dsum-hint",
					"这些段落的 H1 还没有领域标记。批量归属会改正文，按闸门留到 S4（预览 / 备份 / 可撤销）；现在可用「插入大纲领域」逐篇补。"));
			}
			card.appendChild(btn(`看条目 (${Math.min(t.items, 30)})`, "vc-dsum-btn", () => {
				const list = mk("div", "vc-dsum-list");
				for (const e of s.groups[id].slice(0, 30)) list.appendChild(this.entryRow(e));
				card.appendChild(list);
			}));
			this.body.appendChild(card);
		}
	}

	private entryRow(e: DomainEntry): HTMLElement {
		const row = mk("div", "vc-dsum-entry");
		row.appendChild(mk("span", "vc-dsum-entry-title", e.title));
		row.appendChild(mk("small", "vc-dsum-entry-path", `${e.path} · 第 ${e.line + 1} 行`));
		row.setAttribute("role", "button");
		row.tabIndex = 0;
		const go = (): void => { void this.jump(e.path, e.line); };
		row.addEventListener("click", go);
		row.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter" || ev.key === " ") {
				ev.preventDefault();
				go();
			}
		});
		return row;
	}

	private async jump(path: string, line: number): Promise<void> {
		const f = this.app.vault.getAbstractFileByPath(path);
		if (!(f instanceof TFile)) {
			new Notice(`文件已不存在：${path}`, 5000);
			return;
		}
		const leaf = this.app.workspace.getLeaf(true);
		await leaf.openFile(f);
		const view = leaf.view as MarkdownView;
		view?.editor?.setCursor({ line, ch: 0 });
	}
}
