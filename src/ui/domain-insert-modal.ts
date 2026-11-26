/**
 * S2「插入大纲领域」：单一命令的先搜后建弹窗。
 *
 * 设计要点（v4 决策）：
 *  - 打开先列全部已有领域（引用数 / 最近使用 / 领域下文档反查）；输入名字后按相似度排序候选；
 *  - 「＋ 新建」只在**没有候选**时作主按钮出现；有候选时降级成次级入口「仍要新建」，
 *    避免「政治 / 政治学」这类包含关系把新建堵死；
 *  - 新建前一定显示「已有 N 个领域 + 最像 3 个」再二次确认，绝不自动合并；
 *  - 写入前预览逐行内容 + 收藏行号影响面，写后留一份可撤销快照。
 */
import { App, Editor, Notice, TFile } from "obsidian";
import type VaultChangelog from "../main";
import { ModalShell } from "./modal-shell";
import { confirmAction } from "./confirm";
import type { Domain } from "../core/domain-store";
import type { DomainInsertPlan } from "../core/domain-insert";
import {
	planDomainInsert,
	applyDomainInsert,
	countShiftedBookmarks,
} from "../core/domain-insert";
import { DomainInsertUndoStore } from "../core/domain-insert-undo";
import { rankDomainCandidates } from "../core/domain-similarity";
import {
	countAllDomainUsages,
	domainMarker,
	type DomainUsage,
} from "../core/domain-usage";
import { loadHeadingBookmarks } from "../core/plugin-links";
import { dateKey } from "../utils/date";
import { swallow } from '../core/swallow'

function mk(tag: "div" | "span" | "p" | "h2" | "small" | "pre", cls?: string, text?: string): HTMLElement {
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

export class DomainInsertModal extends ModalShell {
	private usage: Record<string, DomainUsage> = {};
	private lastUsed: Record<string, string> = {};
	private filesBy: Record<string, string[]> = {};
	private bookmarks: Array<{ path: string; line: number }> = [];
	private listEl!: HTMLElement;
	private previewEl!: HTMLElement;
	private newRowEl!: HTMLElement;
	private searchEl!: HTMLInputElement;

	constructor(
		app: App,
		private plugin: VaultChangelog,
		private file: TFile,
		private editor: Editor,
	) {
		super(app);
	}

	onOpen(): void {
		const c = this.buildShell("插入大纲领域", "tag");
		c.appendChild(mk("p", "vc-dins-intro",
			"先从已有领域里挑，挑不到才新建 —— 这样「联邦司法」不会冒出十几个变体。插入只给正文加一个 H1 与一行隐藏标记。"));

		const tools = mk("div", "vc-dins-tools");
		this.searchEl = document.createElement("input");
		this.searchEl.type = "text";
		this.searchEl.className = "vc-dins-search";
		this.searchEl.placeholder = "输入领域名…（留空看全部）";
		this.searchEl.setAttribute("aria-label", "搜索已有领域");
		tools.appendChild(this.searchEl);
		c.appendChild(tools);

		this.newRowEl = mk("div", "vc-dins-new-row");
		c.appendChild(this.newRowEl);
		this.listEl = mk("div", "vc-dins-list");
		c.appendChild(this.listEl);
		this.previewEl = mk("div", "vc-dins-preview");
		c.appendChild(this.previewEl);

		this.footEl.appendChild(btn("取消", "vc-dins-btn", () => this.close()));
		this.searchEl.addEventListener("input", () => this.renderList());
		this.renderList();
		void this.loadStats();
	}

	/** 引用数 / 最近使用 / 文档反查 / 收藏行号：全异步读一次，失败只让数字变 0，不阻断插入。 */
	private async loadStats(): Promise<void> {
		try {
			const files = this.app.vault.getMarkdownFiles().slice(0, 3000);
			const contents = await Promise.all(files.map(async (f) => {
				try { return await this.app.vault.cachedRead(f); } catch { return ""; }
			}));
			const domains = this.plugin.domains.getAll();
			this.usage = countAllDomainUsages(contents, domains.map((d) => d.id));
			for (const d of domains) {
				const marker = domainMarker(d.id);
				const hit: string[] = [];
				let last = 0;
				for (let i = 0; i < files.length; i++) {
					if (!contents[i] || !contents[i].includes(marker)) continue;
					hit.push(files[i].path);
					last = Math.max(last, files[i].stat?.mtime ?? 0);
				}
				this.filesBy[d.id] = hit;
				if (last) this.lastUsed[d.id] = dateKey(new Date(last));
			}
		} catch (e) {
		  /* 统计失败：按 0 处理 */
		  swallow('ui/domain-insert-modal:silent', e)
		}
		try {
			this.bookmarks = (await loadHeadingBookmarks(
				this.app.vault.adapter,
				this.app.vault.configDir,
			)).map((x) => ({ path: x.path, line: x.line }));
		} catch {
			this.bookmarks = [];
		}
		this.renderList();
	}

	private renderList(): void {
		if (!this.listEl) return;
		this.listEl.replaceChildren();
		this.newRowEl.replaceChildren();
		const q = this.searchEl.value.trim();
		const all = this.plugin.domains.getActive();
		let shown: Domain[];
		if (!q) {
			shown = all.slice().sort((a, b) =>
				(this.usage[b.id]?.files ?? 0) - (this.usage[a.id]?.files ?? 0) ||
				a.name.localeCompare(b.name, "zh"));
		} else {
			const ranked = rankDomainCandidates(q, all);
			const idx = new Map(ranked.map((r, i) => [r.id, i]));
			shown = all.filter((d) => idx.has(d.id))
				.sort((a, b) => (idx.get(a.id) ?? 0) - (idx.get(b.id) ?? 0));
		}

		if (!shown.length) {
			this.listEl.appendChild(mk("p", "vc-dins-empty",
				q ? `没有匹配「${q}」的启用领域` : "还没有领域，直接新建一个吧"));
		}
		for (const d of shown) this.listEl.appendChild(this.card(d));

		if (q) {
			// 有候选时新建降级为次级入口，既守住「先搜后建」又不堵死「政治 / 政治学」这类真差异
			const cls = shown.length ? "vc-dins-btn" : "mod-cta";
			const label = shown.length ? `没找到？仍要新建「${q}」…` : `＋ 新建「${q}」`;
			this.newRowEl.appendChild(btn(label, cls, () => void this.createNew(q)));
		}
	}

	private card(d: Domain): HTMLElement {
		const card = mk("div", "vc-card vc-dins-card");
		const head = mk("div", "vc-card-head");
		head.appendChild(mk("span", "vc-card-title", d.name));
		const u = this.usage[d.id];
		head.appendChild(mk("span", "vc-dins-usage", u ? `${u.files} 篇 / ${u.items} 条` : "—"));
		card.appendChild(head);

		const meta = mk("div", "vc-dins-meta");
		if (d.aliases.length) meta.appendChild(mk("small", "vc-dins-alias", `别名：${d.aliases.join("、")}`));
		if (this.lastUsed[d.id]) meta.appendChild(mk("small", "vc-dins-last", `最近 ${this.lastUsed[d.id]}`));
		card.appendChild(meta);

		const ops = mk("div", "vc-dins-ops");
		ops.appendChild(btn("插入这个", "mod-cta", () => this.preview(d)));
		const hits = this.filesBy[d.id] ?? [];
		if (hits.length) {
			ops.appendChild(btn(`看文档 (${hits.length})`, "vc-dins-btn", () => {
				const box = mk("div", "vc-dins-docs");
				for (const p of hits.slice(0, 5)) {
					box.appendChild(btn(p, "vc-dins-btn vc-dins-doc-link", () => {
						const f = this.app.vault.getAbstractFileByPath(p);
						if (f instanceof TFile) void this.app.workspace.getLeaf(true).openFile(f);
					}));
				}
				card.appendChild(box);
			}));
		}
		card.appendChild(ops);
		return card;
	}

	private async createNew(q: string): Promise<void> {
		const all = this.plugin.domains.getAll();
		if (all.some((d) => d.name === q)) {
			new Notice(`已有「${q}」，请直接插入它`, 5000);
			return;
		}
		const like = rankDomainCandidates(q, all, { includeDisabled: true })
			.slice(0, 3).map((r) => r.name);
		const lines = [`当前已有 ${all.length} 个领域。`];
		if (like.length) lines.push(`最像的 3 个：${like.join("、")}。`);
		lines.push("", `仍要把「${q}」建成一个新领域吗？`, "（只提示，不自动合并；以后可在设置页合并或加别名。）");
		const ok = await confirmAction(this.app, lines.join("\n"), {
			title: "确认新建领域", confirmText: "仍要新建", cancelText: "再看看",
		});
		if (!ok) return;
		try {
			const d = await this.plugin.domains.create(q);
			this.searchEl.value = "";
			await this.loadStats();
			this.preview(d);
			new Notice(`已新建领域「${q}」`);
		} catch (e) {
			new Notice(`新建失败：${e instanceof Error ? e.message : String(e)}`, 6000);
		}
	}

	private preview(d: Domain): void {
		this.previewEl.replaceChildren();
		const before = this.editor.getValue();
		const lines = before.split(/\r?\n/);
		const plan = planDomainInsert(lines, this.editor.getCursor().line, d);
		const box = mk("div", "vc-card vc-dins-preview-card");
		box.appendChild(mk("h2", "vc-dins-preview-title", `插入「${d.name}」`));

		if (plan.existingAt !== null) {
			box.appendChild(mk("p", "vc-dins-hint",
				`本文档第 ${plan.existingAt + 1} 行已经插入过这个领域，不会重复插入。`));
			box.appendChild(btn("跳到那一行", "vc-dins-btn", () => {
				this.editor.setCursor({ line: plan.existingAt ?? 0, ch: 0 });
				this.close();
			}));
			this.previewEl.appendChild(box);
			return;
		}

		const pre = mk("pre", "vc-dins-code", plan.insertLines.join("\n"));
		box.appendChild(pre);
		const shift = countShiftedBookmarks(this.bookmarks, this.file.path, plan.line);
		box.appendChild(mk("p", "vc-dins-hint",
			`将插在第 ${plan.line + 1} 行前，新增 ${plan.delta} 行。` +
			(shift > 0
				? `本文件有 ${shift} 条大纲收藏 / 路标会随之移动（本插件不改对方数据，撤销即可回原位）。`
				: "本文件没有会移动的大纲收藏 / 路标。")));
		box.appendChild(mk("p", "vc-dins-hint",
			"插入时冻结自动收录：这个领域标题不会被记成当天的条目；其下 H2 文章条目不受影响。"));
		const row = mk("div", "vc-dins-ops");
		row.appendChild(btn("确认插入", "mod-cta", () => void this.insert(d, before, plan)));
		row.appendChild(btn("换一个", "vc-dins-btn", () => this.previewEl.replaceChildren()));
		box.appendChild(row);
		this.previewEl.appendChild(box);
	}

	private async insert(d: Domain, before: string, plan: DomainInsertPlan): Promise<void> {
		const after = applyDomainInsert(before, plan);
		try {
			// 冻结收录：写前写后都把当前标题指纹登记为已知，避免新 H1 被静默收进 events.json
			await this.plugin.outlineCapture?.acknowledgeCurrentHeadings(this.file);
			await this.app.vault.modify(this.file, after);
			await this.plugin.outlineCapture?.acknowledgeCurrentHeadings(this.file);
			await new DomainInsertUndoStore(
				this.app.vault.adapter,
				this.plugin.settings.storageDir,
			).save({
				path: this.file.path,
				before,
				after,
				at: Date.now(),
				domainId: d.id,
				domainName: d.name,
			});
			new Notice(`已插入领域「${d.name}」（第 ${plan.line + 1} 行）`, 5000);
			this.close();
		} catch (e) {
			new Notice(`插入失败：${e instanceof Error ? e.message : String(e)}`, 6000);
		}
	}
}
