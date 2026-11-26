/**
 * 设置页「大纲领域」面板（S1 · v5.1）。
 *
 * 只管词表：浏览 / 搜索 / 新建 / 重命名 / 停用 / 合并 / 别名 / 撤销 / 导出。
 * **不写任何笔记正文**：id 是正文标记的锚，所有编辑都只改 domains.json。
 * 影响面（N 篇文档 / M 个条目）在停用、合并的二次确认里按需统计一次。
 */
import { App, Notice } from "obsidian";
import { ModalShell } from "./modal-shell";
import { confirmAction } from "./confirm";
import { DomainStore, type Domain } from "../core/domain-store";
import { rankDomainCandidates } from "../core/domain-similarity";
import { countAllDomainUsages, type DomainUsage } from "../core/domain-usage";
import { swallow } from '../core/swallow'

export interface DomainsPanelDeps {
	app: App;
	store: DomainStore;
	/** 按需读取全库 md 内容：只在切到本面板时异步调一次 */
	readContents: () => Promise<string[]>;
	/** 导出词表文本 */
	onExport: (text: string, fileName: string) => void;
}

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

function input(placeholder: string, value = ""): HTMLInputElement {
	const el = document.createElement("input");
	el.type = "text";
	el.placeholder = placeholder;
	el.value = value;
	return el;
}

async function reportError(e: unknown): Promise<void> {
	new Notice(`领域操作失败：${e instanceof Error ? e.message : String(e)}`, 5000);
}

/** 新建 / 编辑共用的表单弹窗；每个操作即时落盘（与设置页「改动自动保存」一致）。 */
class DomainFormModal extends ModalShell {
	constructor(
		app: App,
		private deps: DomainsPanelDeps,
		private domain: Domain | null,
		private onChanged: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		const c = this.buildShell(this.domain ? "编辑领域" : "新建领域", "tag");
		const store = this.deps.store;
		const d = this.domain;

		const intro = mk("p", "vc-domain-form-intro");
		intro.textContent = d
			? "id 只读，改名字不会动正文；旧名会自动存成别名，避免以后手打旧名造出变体。"
			: "先看看有没有已经建过的领域，能插入就别新建。";
		c.appendChild(intro);

		if (d) {
			c.appendChild(mk("small", "vc-domain-id", `id：${d.id}（只读，正文标记引用它）`));
		}

		const nameRow = mk("div", "vc-domain-form-row");
		const nameInput = input("领域名", d?.name ?? "");
		nameRow.appendChild(nameInput);
		c.appendChild(nameRow);

		const candidateBox = mk("div", "vc-domain-candidates");
		c.appendChild(candidateBox);

		const tagRow = mk("div", "vc-domain-form-row");
		const tagInput = input("知识地图标签（可选）", d?.tag ?? "");
		tagRow.appendChild(tagInput);
		c.appendChild(tagRow);
		c.appendChild(mk("small", "vc-domain-hint", "标签是单向投影：改名不会改老笔记里的标签，也不批量改写正文。"));

		const primaryRow = mk("div", "vc-domain-form-row");
		c.appendChild(primaryRow);

		const aliasBox = mk("div", "vc-domain-alias-edit");
		c.appendChild(aliasBox);
		const aliasRow = mk("div", "vc-domain-form-row");
		const aliasInput = input("新别名");
		aliasRow.appendChild(aliasInput);
		c.appendChild(aliasRow);

		const refreshCandidates = (): void => {
			candidateBox.replaceChildren();
			const q = nameInput.value.trim();
			if (!q) return;
			const hits = rankDomainCandidates(q, store.getAll(), { includeDisabled: true }).slice(0, 3);
			if (!hits.length) return;
			candidateBox.appendChild(mk("small", "vc-domain-hint", "已有相似领域（只作提示，不拦你新建）："));
			for (const h of hits) {
				const row = mk("div", "vc-domain-candidate");
				row.appendChild(mk("span", "vc-domain-candidate-name", `${h.name}`));
				row.appendChild(mk("span", "vc-domain-candidate-score", `${h.signal} · ${h.score.toFixed(2)}`));
				candidateBox.appendChild(row);
			}
		};

		const refreshAliases = (): void => {
			aliasBox.replaceChildren();
			const current = d ? store.findById(d.id) : null;
			if (!current) return;
			for (const a of current.aliases) {
				const row = mk("div", "vc-domain-alias-row");
				row.appendChild(mk("span", "vc-domain-alias-text", a));
				row.appendChild(btn("升为主名", "vc-domain-mini", () => {
					void store.promoteAlias(current.id, a).then(() => {
						this.onChanged();
						nameInput.value = a;
						refreshAliases();
						refreshCandidates();
						new Notice(`已把「${a}」升为主名`);
					}).catch(reportError);
				}));
				row.appendChild(btn("删除", "vc-domain-mini", () => {
					void store.removeAlias(current.id, a).then(() => {
						this.onChanged();
						refreshAliases();
						new Notice("已删除别名；以后输入这个词将不再命中该领域");
					}).catch(reportError);
				}));
				aliasBox.appendChild(row);
			}
		};

		if (d) {
			primaryRow.appendChild(btn("改名", "vc-domain-btn", () => {
				void store.rename(d.id, nameInput.value).then(() => {
					this.onChanged();
					refreshAliases();
					refreshCandidates();
					new Notice("已重命名；旧名自动存成别名");
				}).catch(reportError);
			}));
			primaryRow.appendChild(btn("保存标签", "vc-domain-btn", () => {
				void store.setTag(d.id, tagInput.value).then(() => {
					this.onChanged();
					new Notice("已保存标签投影（老标签不动）");
				}).catch(reportError);
			}));
			c.appendChild(mk("small", "vc-domain-hint", "别名："));
			aliasRow.appendChild(btn("加别名", "vc-domain-btn", () => {
				void store.addAlias(d.id, aliasInput.value).then(() => {
					aliasInput.value = "";
					this.onChanged();
					refreshAliases();
				}).catch(reportError);
			}));
			refreshAliases();
		} else {
			const createBtn = btn("新建", "mod-cta", () => {
				const name = nameInput.value.trim();
				const hits = rankDomainCandidates(name, store.getAll(), { includeDisabled: true });
				const exact = hits.find((h) => h.signal === "exact" || h.signal === "alias");
				if (exact) {
					new Notice(`已有「${exact.name}」，请直接插入它`, 5000);
					return;
				}
				const run = async (): Promise<void> => {
					await store.create(name, { tag: tagInput.value });
					this.onChanged();
					new Notice(`已新建领域「${name}」`);
					this.close();
				};
				if (hits.length) {
					const names = hits.slice(0, 3).map((h) => h.name).join("、");
					void confirmAction(
						this.deps.app,
						`已有相似领域：${names}。\n\n仍要把「${name}」建成一个新领域吗？\n（只提示，不自动合并；以后可在「变体体检」里归并。）`,
						{ title: "确认新建", confirmText: "仍要新建", cancelText: "再看看" },
					).then((ok) => {
						if (ok) void run().catch(reportError);
					});
				} else {
					void run().catch(reportError);
				}
			});
			primaryRow.appendChild(createBtn);
		}

		nameInput.addEventListener("input", refreshCandidates);
		refreshCandidates();

		this.footEl.appendChild(btn("完成", "vc-domain-btn", () => this.close()));
	}
}

/** 合并目标选择：只列启用中的其它领域。 */
class DomainPickerModal extends ModalShell {
	constructor(
		app: App,
		private domains: Domain[],
		private onPick: (d: Domain) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const c = this.buildShell("合并到哪个领域", "git-merge");
		c.appendChild(mk("p", "vc-domain-form-intro", "被合并的领域会停用并指向目标，主名与别名并入目标；正文一字不改，可撤销。"));
		if (!this.domains.length) {
			c.appendChild(mk("p", "vc-domain-hint", "没有可选的启用领域。"));
		}
		for (const d of this.domains) {
			const row = mk("div", "vc-domain-pick-row");
			row.appendChild(btn(d.name, "vc-domain-pick-btn", () => {
				this.close();
				this.onPick(d);
			}));
			c.appendChild(row);
		}
		this.footEl.appendChild(btn("取消", "vc-domain-btn", () => this.close()));
	}
}

export function renderDomainsPanel(body: HTMLElement, deps: DomainsPanelDeps): void {
	const store = deps.store;
	let usage: Record<string, DomainUsage> = {};

	const head = mk("div", "vc-card vc-domain-head");
	head.appendChild(mk("h2", "vc-domain-title", "🏷️ 大纲领域"));
	head.appendChild(mk("p", "vc-domain-desc",
		"一份全库唯一的领域词表：插入文档大纲时从里面选，避免「联邦司法」冒出十几个变体。" +
		"停用代替删除，合并只存别名与指向 —— 都不改笔记正文，也不碰收录日期。"));
	const stats = mk("div", "vc-domain-stats");
	head.appendChild(stats);
	body.appendChild(head);

	const tools = mk("div", "vc-domain-tools");
	const search = input("搜领域名或别名…");
	search.className = "vc-domain-search";
	search.setAttribute("aria-label", "搜索领域");
	tools.appendChild(search);
	tools.appendChild(btn("＋ 新建领域", "mod-cta", () => {
		new DomainFormModal(deps.app, deps, null, renderList).open();
	}));
	tools.appendChild(btn("导出 JSON", "vc-domain-btn", () => {
		deps.onExport(store.exportRegistry(), "domains.json");
	}));
	const undoBtn = btn("撤销上次修改", "vc-domain-btn", () => {
		void store.undoLast().then((ok) => {
			new Notice(ok ? "已撤销上一步" : "没有可撤销的操作");
			renderList();
		}).catch(reportError);
	});
	tools.appendChild(undoBtn);
	body.appendChild(tools);

	const list = mk("div", "vc-domain-list");
	body.appendChild(list);

	function refreshStats(): void {
		const all = store.getAll();
		const active = all.filter((d) => !d.disabled).length;
		stats.replaceChildren();
		stats.appendChild(mk("span", "vc-stat", `共 ${all.length} 个`));
		stats.appendChild(mk("span", "vc-stat", `启用 ${active}`));
		stats.appendChild(mk("span", "vc-stat", `停用 ${all.length - active}`));
		undoBtn.disabled = !store.canUndo();
	}

	async function confirmImpact(verb: string, d: Domain, extra = ""): Promise<boolean> {
		const u = usage[d.id] ?? { files: 0, items: 0 };
		return confirmAction(
			deps.app,
			`即将${verb}领域「${d.name}」\n\n当前仍有 ${u.files} 篇文档 / ${u.items} 个条目引用它。${extra}\n正文一个字不改，历史仍可查。`,
			{ title: `${verb}领域`, confirmText: verb, cancelText: "取消" },
		);
	}

	function renderCard(d: Domain): HTMLElement {
		const card = mk("div", "vc-card vc-domain-card" + (d.disabled ? " is-disabled" : ""));
		const h = mk("div", "vc-card-head");
		h.appendChild(mk("span", "vc-card-title", d.name));
		const target = d.mergedInto ? store.findById(d.mergedInto)?.name : undefined;
		h.appendChild(mk("span", "vc-domain-badge" + (d.disabled ? " is-off" : ""),
			d.disabled ? (target ? `已合并到 ${target}` : "已停用") : "启用中"));
		card.appendChild(h);

		const meta = mk("div", "vc-domain-meta");
		meta.appendChild(mk("small", "vc-domain-id", `id ${d.id}`));
		const u = usage[d.id];
		meta.appendChild(mk("small", "vc-domain-usage", u ? `引用 ${u.files} 篇 / ${u.items} 条` : "引用 —"));
		if (d.tag) meta.appendChild(mk("small", "vc-domain-tag", `标签 ${d.tag}`));
		card.appendChild(meta);

		if (d.aliases.length) {
			const chips = mk("div", "vc-domain-aliases");
			for (const a of d.aliases) chips.appendChild(mk("span", "vc-domain-chip", a));
			card.appendChild(chips);
		}

		const ops = mk("div", "vc-domain-ops");
		ops.appendChild(btn("编辑", "vc-domain-btn", () => {
			new DomainFormModal(deps.app, deps, d, renderList).open();
		}));
		ops.appendChild(btn(d.disabled ? "恢复" : "停用", "vc-domain-btn", () => {
			void confirmImpact(d.disabled ? "恢复" : "停用", d,
				d.disabled ? "" : "\n停用后从插入候选里隐藏。").then(async (ok) => {
				if (!ok) return;
				await store.setDisabled(d.id, !d.disabled);
				renderList();
			}).catch(reportError);
		}));
		if (!d.disabled) {
			ops.appendChild(btn("合并到…", "vc-domain-btn", () => {
				const targets = store.getActive().filter((x) => x.id !== d.id);
				new DomainPickerModal(deps.app, targets, (to) => {
					void confirmImpact("合并", d, `\n合并后归到「${to.name}」。`).then(async (ok) => {
						if (!ok) return;
						await store.merge(d.id, to.id);
						renderList();
					}).catch(reportError);
				}).open();
			}));
		}
		card.appendChild(ops);
		return card;
	}

	function renderList(): void {
		refreshStats();
		list.replaceChildren();
		const all = store.getAll();
		const q = search.value.trim();
		const ranked = q ? rankDomainCandidates(q, all, { includeDisabled: true }) : [];
		const order = new Map(ranked.map((r, i) => [r.id, i]));
		const shown = q
			? all.filter((d) => order.has(d.id)).sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
			: all.slice().sort((a, b) => a.name.localeCompare(b.name, "zh"));
		if (!shown.length) {
			list.appendChild(mk("p", "vc-domain-empty",
				q ? "没有匹配的领域" : "还没有领域。点「＋ 新建领域」建第一个。"));
			return;
		}
		for (const d of shown) list.appendChild(renderCard(d));
	}

	search.addEventListener("input", renderList);
	renderList();

	// 引用数按需统计一次（不每次渲染扫全库）；失败不影响管理功能。
	void (async () => {
		try {
			const contents = await deps.readContents();
			usage = countAllDomainUsages(contents, store.getAll().map((d) => d.id));
			renderList();
		} catch (e) {
		  /* 统计失败：影响面按 0 处理，仍可操作 */
		  swallow('ui/domains-panel:silent', e)
		}
	})();
}
