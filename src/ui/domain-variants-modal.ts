/**
 * S6「领域变体体检」：只读扫全库 H1 → 疑似组 → 逐条勾选 → 并入词表别名。
 *
 * 安全边界：只写 `.repo-dashboard/domains.json` 的 aliases，绝不碰笔记正文、
 * 不自动合并、不改主名；整批可撤销（回到本批开始前的词表快照）。
 * 只呈现组内前 8 条，且「看得见的 = 会被并入的」，不偷偷带上列表外的名字。
 */
import { App, Notice } from "obsidian";
import type VaultChangelog from "../main";
import { ModalShell } from "./modal-shell";
import { confirmAction } from "./confirm";
import { rankDomainCandidates } from "../core/domain-similarity";
import {
	collectH1DomainTitles,
	buildVariantGroups,
	type VariantGroup,
	type VariantCandidate,
} from "../core/domain-variants";
import type { Domain } from "../core/domain-store";

function mk(tag: "div" | "span" | "p" | "h2" | "small" | "label", cls?: string, text?: string): HTMLElement {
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

const MAX_FILES = 3000;
const READ_CHUNK = 200;
const MAX_ITEMS_PER_GROUP = 8;
const PAGE_SIZE = 20;
/** DomainStore 撤销栈 UNDO_LIMIT=20，留 2 步余量，保证「整批撤销」真能退到底。 */
const MAX_BATCH_STEPS = 18;

export class DomainVariantsModal extends ModalShell {
	private groups: VariantGroup[] = [];
	private selected = new Set<string>();
	private body!: HTMLElement;
	private undoSteps = 0;
	private undoBtn!: HTMLButtonElement;
	private page = 0;
	/** 本批第一次并入前的词表快照；撤销以「回到这份快照」为准，不靠步数猜。 */
	private batchBaseline: string | null = null;

	constructor(app: App, private plugin: VaultChangelog) {
		super(app);
	}

	private key(g: VariantGroup, name: string): string {
		return `${g.key}\u0000${name}`;
	}

	/** 组内只呈现前 8 条；勾选、渲染、并入三处统一走这里，避免并入看不见的名字。 */
	private itemsOf(g: VariantGroup): VariantCandidate[] {
		return g.items.slice(0, MAX_ITEMS_PER_GROUP);
	}

	onOpen(): void {
		const c = this.buildShell("领域变体体检", "search");
		c.appendChild(mk("p", "vc-dvar-intro",
			"只读扫全库 H1，把疑似同类的领域名摆在一起。勾选后并入所选领域的别名；正文一字不动，不自动合并。"));
		this.body = mk("div", "vc-dvar-body");
		c.appendChild(this.body);
		this.undoBtn = btn("撤销本批并入", "vc-dvar-btn", () => void this.undoBatch());
		this.undoBtn.disabled = true;
		this.footEl.appendChild(this.undoBtn);
		this.footEl.appendChild(btn("关闭", "vc-dvar-btn", () => this.close()));
		this.body.appendChild(mk("p", "vc-dvar-empty", "正在扫描全库 H1…"));
		void this.scan();
	}

	private async scan(): Promise<void> {
		try {
			const files = this.app.vault.getMarkdownFiles().slice(0, MAX_FILES);
			const docs: Array<{ path: string; text: string }> = [];
			// 分批读，避免一次 Promise.all 几千个读把移动端内存顶满
			for (let i = 0; i < files.length; i += READ_CHUNK) {
				const part = await Promise.all(files.slice(i, i + READ_CHUNK).map(async (f) => {
					try { return { path: f.path, text: await this.app.vault.cachedRead(f) }; }
					catch { return { path: f.path, text: "" }; }
				}));
				docs.push(...part);
			}
			this.groups = buildVariantGroups(collectH1DomainTitles(docs));
			const known = new Set<string>();
			for (const d of this.plugin.domains.getAll()) {
				known.add(d.name);
				for (const a of d.aliases) known.add(a);
			}
			// 默认勾「词表里还没有的变体」；已是主名 / 别名的不勾，避免重复
			this.selected.clear();
			for (const g of this.groups) {
				for (const it of this.itemsOf(g)) {
					if (!known.has(it.name)) this.selected.add(this.key(g, it.name));
				}
			}
			this.render();
		} catch (e) {
			this.body.replaceChildren(mk("p", "vc-dvar-empty",
				`扫描失败：${e instanceof Error ? e.message : String(e)}`));
		}
	}

	private actives(): Domain[] {
		return this.plugin.domains.getActive();
	}

	private render(): void {
		this.body.replaceChildren();
		const domains = this.actives();
		const groups = this.groups.filter((g) => this.itemsOf(g).length >= 2);
		const stats = mk("div", "vc-dvar-stats");
		stats.appendChild(mk("span", "vc-stat", `${groups.length} 组疑似变体`));
		stats.appendChild(mk("span", "vc-stat", `已勾 ${this.selected.size} 个名字`));
		stats.appendChild(mk("span", "vc-stat", `词表 ${domains.length} 个启用领域`));
		this.body.appendChild(stats);
		if (!groups.length) {
			this.body.appendChild(mk("p", "vc-dvar-empty", "没有发现疑似变体组。"));
			return;
		}
		if (!domains.length) {
			this.body.appendChild(mk("p", "vc-dvar-empty",
				"词表还是空的：先到「设置 → 🏷️ 大纲领域」新建领域，再来并入别名。下面仍可只读查看。"));
		}
		const pages = Math.max(1, Math.ceil(groups.length / PAGE_SIZE));
		this.page = Math.min(Math.max(0, this.page), pages - 1);
		for (const g of groups.slice(this.page * PAGE_SIZE, (this.page + 1) * PAGE_SIZE)) {
			this.body.appendChild(this.groupCard(g, domains));
		}
		if (pages > 1) {
			const nav = mk("div", "vc-dvar-pager");
			const prev = btn("上一页", "vc-dvar-btn", () => { this.page--; this.render(); });
			prev.disabled = this.page === 0;
			const next = btn("下一页", "vc-dvar-btn", () => { this.page++; this.render(); });
			next.disabled = this.page >= pages - 1;
			nav.appendChild(prev);
			nav.appendChild(mk("span", "vc-dvar-pager-info", `第 ${this.page + 1} / ${pages} 页`));
			nav.appendChild(next);
			this.body.appendChild(nav);
		}
	}

	private groupCard(g: VariantGroup, domains: Domain[]): HTMLElement {
		const card = mk("div", "vc-card vc-dvar-card");
		card.appendChild(mk("h2", "vc-dvar-title", `${g.key} 等 ${this.itemsOf(g).length} 个疑似变体`));
		const list = mk("div", "vc-dvar-list");
		for (const it of this.itemsOf(g)) {
			// label 让整行可点选：移动端由这一行提供 >=40px 触摸区，复选框本体保持小尺寸
			const row = mk("label", "vc-dvar-row");
			const box = document.createElement("input");
			box.type = "checkbox";
			const k = this.key(g, it.name);
			box.checked = this.selected.has(k);
			box.disabled = !domains.length;
			box.setAttribute("aria-label", `是否并入 ${it.name}`);
			box.addEventListener("change", () => {
				if (box.checked) this.selected.add(k);
				else this.selected.delete(k);
				this.refreshStats();
			});
			row.appendChild(box);
			row.appendChild(mk("span", "vc-dvar-name", it.name));
			row.appendChild(mk("small", "vc-dvar-meta", `${it.files} 篇`));
			list.appendChild(row);
		}
		card.appendChild(list);
		if (g.items.length > MAX_ITEMS_PER_GROUP) {
			card.appendChild(mk("small", "vc-dvar-more",
				`本组还有 ${g.items.length - MAX_ITEMS_PER_GROUP} 个名字未显示（只处理显示出来的，避免误并入）`));
		}

		const ops = mk("div", "vc-dvar-ops");
		const select = document.createElement("select");
		select.className = "dropdown vc-dvar-select";
		const ranked = rankDomainCandidates(g.key, domains);
		const order = [...ranked.map((r) => r.id), ...domains.map((d) => d.id)];
		for (const id of [...new Set(order)]) {
			const d = domains.find((x) => x.id === id);
			if (d) {
				const opt = select.createEl("option", { text: d.name });
				opt.value = d.id;
			}
		}
		ops.appendChild(select);
		ops.appendChild(btn("并入所选领域的别名", "mod-cta vc-dvar-btn", () => void this.applyGroup(g, select.value)));
		card.appendChild(ops);
		return card;
	}

	private refreshStats(): void {
		const spans = this.body.querySelectorAll(".vc-dvar-stats .vc-stat");
		if (spans[1]) spans[1].textContent = `已勾 ${this.selected.size} 个名字`;
	}

	private async applyGroup(g: VariantGroup, targetId: string): Promise<void> {
		const target = this.plugin.domains.findById(targetId);
		if (!target) {
			new Notice("请先选一个目标领域");
			return;
		}
		const already = new Set([target.name, ...target.aliases]);
		const picked = this.itemsOf(g)
			.filter((it) => this.selected.has(this.key(g, it.name)))
			.map((it) => it.name)
			.filter((n) => !already.has(n));
		if (!picked.length) {
			new Notice("这一组没有勾选任何新变体");
			return;
		}
		const room = MAX_BATCH_STEPS - this.undoSteps;
		if (room <= 0) {
			new Notice("本批已到撤销上限，请先点「撤销本批并入」再继续", 7000);
			return;
		}
		const todo = picked.slice(0, room);
		if (todo.length < picked.length) {
			new Notice(`本批最多并入 ${room} 个别名，其余请先撤销本批再处理`, 7000);
		}
		const ok = await confirmAction(this.app,
			`将 ${todo.length} 个名字并入「${target.name}」的别名：\n\n` +
			todo.join("、") + "\n\n" +
			"只写词表 domains.json（以后搜旧名字能命中同一领域）；不改主名、不自动合并、正文一字不动。",
			{ title: "确认并入别名", confirmText: "并入", cancelText: "再看看" });
		if (!ok) return;
		let done = 0;
		const skipped: string[] = [];
		for (const name of todo) {
			// 快照只记第一次真正尝试写入之前的状态，撤销时回到这里即可
			if (this.batchBaseline === null) {
				this.batchBaseline = this.plugin.domains.exportRegistry();
			}
			try {
				await this.plugin.domains.addAlias(targetId, name);
				done++;
				this.undoSteps++;
				this.selected.delete(this.key(g, name));
			} catch {
				skipped.push(name);
			}
		}
		this.undoBtn.disabled = this.batchBaseline === null;
		this.render();
		new Notice(
			`已并入 ${done} 个别名` +
			(skipped.length ? `；跳过 ${skipped.length} 个（已是别的领域主名/别名）` : "") +
			"。正文未改动。", 7000);
	}

	private async undoBatch(): Promise<void> {
		const baseline = this.batchBaseline;
		if (baseline === null) {
			new Notice("本批还没有并入任何别名");
			return;
		}
		let n = 0;
		while (n < MAX_BATCH_STEPS + 2 && this.plugin.domains.exportRegistry() !== baseline) {
			if (!(await this.plugin.domains.undoLast())) break;
			n++;
		}
		this.batchBaseline = null;
		this.undoSteps = 0;
		this.undoBtn.disabled = true;
		await this.scan();
		new Notice(n ? `已撤销本批 ${n} 步词表修改` : "本批没有可撤销的改动", 6000);
	}
}
