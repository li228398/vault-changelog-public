// 未完成笔记的**自定义分组**：管理弹窗（新建 / 编辑 / 排序 / 删除）+ 「归组」选择弹窗。
// 分组不是 Obsidian 文件夹：它只是一组匹配规则（标签 / 文件夹 / 关键词），
// 加上「手动固定」兜住规则覆盖不到的长尾。规则匹配支持「含子标签」（与标签树口径一致）。
import { App, Modal, Notice, Setting, TFolder, setIcon } from "obsidian";
import type VaultChangelog from "../main";
import type { NoteGroup } from "../settings";
import { FolderInputSuggest } from "./folder-suggest";
import { TagInputSuggest } from "./tag-suggest";
import { ModalShell } from "./modal-shell";

/** 分组色板（组头细条）。空串 = 跟随主题强调色。 */
export const GROUP_COLORS: Array<{ label: string; value: string }> = [
	{ label: "苔藓绿", value: "var(--vc-moss)" },
	{ label: "琥珀", value: "var(--vc-amber)" },
	{ label: "陶土", value: "var(--vc-clay)" },
	{ label: "主题强调", value: "var(--interactive-accent)" },
	{ label: "默认（跟随主题）", value: "" },
];

const uid = (): string => "g" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

const splitList = (v: string): string[] =>
	v.split(/[,，\s]+/).map((s) => s.replace(/^#/, "").trim()).filter(Boolean);

/** 规则的一句话摘要，用于管理列表展示。 */
export function groupRuleText(g: NoteGroup): string {
	const parts: string[] = [];
	if (g.tags?.length) parts.push("标签 " + g.tags.join(" / "));
	if (g.folders?.length) parts.push("文件夹 " + g.folders.join(" / "));
	if (g.keywords?.length) parts.push("关键词 " + g.keywords.join(" / "));
	return parts.length ? parts.join("　·　") : "（无规则，只能手动归入）";
}

/** 重新给分组排序编号（删除 / 移动后补洞，保证 order 连续）。 */
function renumber(groups: NoteGroup[]): void {
	groups.forEach((g, i) => (g.order = i));
}

/** 分组编辑（新建 / 修改）。 */
export class GroupEditModal extends ModalShell {
	constructor(
		app: App,
		private plugin: VaultChangelog,
		private group: NoteGroup | null,
		private onSaved: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		// P1（2026-12-05）：收进统一外壳。原来靠 titleEl 写标题 + 自建 foot，
		// 与其它 54 个模态的抬头/底栏不一致。
		const contentEl = this.buildShell(this.group ? "编辑分组" : "新建分组", "folder-plus", { size: "lg" });
		contentEl.addClass("vc-ng"); // 本弹窗样式的作用域根（见 styles.css 的 .vc-ng-*）

		const all = this.plugin.settings.incompleteGroups ?? [];
		const draft: NoteGroup = this.group
			? { ...this.group }
			: { id: uid(), name: "", tags: [], folders: [], keywords: [], order: all.length };

		new Setting(contentEl)
			.setName("分组名")
			.setDesc("如「明清史」「待重写」——按你自己的维度命名")
			.addText((t) =>
				t.setValue(draft.name).onChange((v) => (draft.name = v.trim())),
			);

		new Setting(contentEl)
			.setName("组头颜色")
			.addDropdown((d) => {
				for (const c of GROUP_COLORS) d.addOption(c.value, c.label);
				d.setValue(draft.color ?? "");
				d.onChange((v) => {
					draft.color = v || undefined;
				});
			});

		// 标签规则：优先用**补全点选**（来自库里已有标签，不会手打出错）；
		// 也保留直接输入（逗号分隔）以便快速填多个。
		const tagChips = contentEl.createDiv({ cls: "vc-ng-tagchips" });
		const paintTags = (): void => {
			tagChips.empty();
			for (const t of draft.tags ?? []) {
				const c = tagChips.createSpan({ cls: "vc-ng-chip" });
								c.createSpan({ cls: "vc-ng-chip-text", text: "#" + t });
				const x1 = c.createSpan({ cls: "vc-ng-chip-x" });
				setIcon(x1, "x");
				x1.setAttribute("aria-label", `移除标签 ${t}`);
				c.addEventListener("click", () => {
					draft.tags = (draft.tags ?? []).filter((x) => x !== t);
					paintTags();
				});
			}
		};
		paintTags();
		new Setting(contentEl)
			.setName("标签规则")
			.setDesc("点选加入（来自库里已有标签）；也可手打，逗号分隔。**支持含子标签**：填 种子数据 时 #种子数据/研究 也算命中")
			.addText((t) => {
				t.setPlaceholder("输入标签名，点选加入…");
				new TagInputSuggest(this.app, t.inputEl, (v: string) => {
					const vv = v.replace(/^#/, "").trim();
					if (!vv) return;
					const set = new Set(draft.tags ?? []);
					set.add(vv);
					draft.tags = [...set];
					paintTags();
				});
				t.setValue((draft.tags ?? []).join(", ")).onChange((v) => {
					draft.tags = splitList(v);
					paintTags();
				});
			});

		// 文件夹规则：复用现成原语 FolderInputSuggest（点选即加入，不做手打路径）
		const folderBox = contentEl.createDiv({ cls: "vc-ng-folderbox" });
		const chips = folderBox.createDiv({ cls: "vc-ng-folderchips" });
		const paintChips = (): void => {
			chips.empty();
			for (const f of draft.folders ?? []) {
				const c = chips.createSpan({ cls: "vc-ng-chip" });
								c.createSpan({ cls: "vc-ng-chip-text", text: f });
				const x2 = c.createSpan({ cls: "vc-ng-chip-x" });
				setIcon(x2, "x");
				x2.setAttribute("aria-label", `移除文件夹 ${f}`);
				c.addEventListener("click", () => {
					draft.folders = (draft.folders ?? []).filter((x) => x !== f);
					paintChips();
				});
			}
		};
		paintChips();
		new Setting(folderBox)
			.setName("文件夹规则")
			.setDesc("输入文件夹名点选加入（含其子路径）；点 chip 移除")
			.addText((t) => {
				t.setPlaceholder("文件夹…");
				new FolderInputSuggest(
					this.app,
					t.inputEl,
					(f: TFolder) => {
						const set = new Set(draft.folders ?? []);
						set.add(f.path);
						draft.folders = [...set];
						paintChips();
					},
					true,
				);
			});

		new Setting(contentEl)
			.setName("关键词规则")
			.setDesc("逗号分隔；文件名或路径包含即命中")
			.addText((t) =>
				t.setValue((draft.keywords ?? []).join(", ")).onChange((v) => (draft.keywords = splitList(v))),
			);

		const foot = this.footEl;
		foot.addClass("vc-ng-foot");
		const cancel = foot.createEl("button", { text: "取消" });
		cancel.addEventListener("click", () => this.close());
		const ok = foot.createEl("button", { text: "保存", cls: "vc-ng-save" });
		ok.addEventListener("click", async () => {
			if (!draft.name.trim()) {
				new Notice("请填写分组名");
				return;
			}
			const list = this.plugin.settings.incompleteGroups ?? [];
			if (this.group) {
				const i = list.findIndex((g) => g.id === draft.id);
				if (i >= 0) list[i] = draft;
			} else {
				list.push(draft);
			}
			renumber(list);
			this.plugin.settings.incompleteGroups = list;
			await this.plugin.saveSettings();
			this.onSaved();
			this.close();
		});
	}
}

/** 「归组」选择弹窗：把某篇笔记手动固定到某个组（优先于规则），或取消固定。 */
export class GroupPickModal extends Modal {
	constructor(
		app: App,
		private plugin: VaultChangelog,
		private path: string,
		private onSaved: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		this.titleEl.textContent = "归入分组";
		contentEl.addClass("vc-ng");

		const groups = (this.plugin.settings.incompleteGroups ?? []).slice().sort((a, b) => a.order - b.order);
		if (groups.length === 0) {
			contentEl.createDiv({
				cls: "vc-ng-empty",
				text: "还没有自定义分组，请先在「管理分组」里新建。",
			});
			return;
		}
		const pinned = this.plugin.settings.pinnedGroups ?? {};
		const cur = pinned[this.path];

		for (const g of groups) {
			const b = contentEl.createEl("button", { cls: "vc-ng-pickbtn" });
			b.textContent = (cur === g.id ? "✓ " : "") + g.name;
			b.addEventListener("click", async () => {
				const p = this.plugin.settings.pinnedGroups ?? {};
				p[this.path] = g.id;
				this.plugin.settings.pinnedGroups = p;
				await this.plugin.saveSettings();
				this.onSaved();
				this.close();
			});
		}

		if (cur) {
			const b = contentEl.createEl("button", {
				text: "取消固定（交回规则判定）",
				cls: "vc-ng-unpinbtn",
			});
			b.addEventListener("click", async () => {
				const p = this.plugin.settings.pinnedGroups ?? {};
				delete p[this.path];
				this.plugin.settings.pinnedGroups = p;
				await this.plugin.saveSettings();
				this.onSaved();
				this.close();
			});
		}
	}
}

/** 分组管理：列表 + 新建 / 编辑 / 删除 / 上移 / 下移。 */
export class NoteGroupManagerModal extends Modal {
	constructor(
		app: App,
		private plugin: VaultChangelog,
		private onSaved: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.render();
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();
		this.titleEl.textContent = "管理分组";
		contentEl.addClass("vc-ng");

		const desc = contentEl.createDiv({ cls: "vc-ng-desc" });
		desc.textContent =
			"分组按「手动固定 > 标签 > 文件夹 > 关键词」的顺序取首个命中，一篇只归一组（总数与平铺一致）。标签规则支持含子标签。";

		const list = (this.plugin.settings.incompleteGroups ?? []).slice().sort((a, b) => a.order - b.order);
		if (list.length === 0) {
			const e = contentEl.createDiv({ cls: "vc-ng-manage-empty", text: "还没有分组。点下方「新建分组」开始。" });
		}

		for (const g of list) {
			const row = contentEl.createDiv({ cls: "vc-ng-row" });

			const stripe = row.createSpan({ cls: "vc-ng-stripe" });
			// 只有 background 留内联：它是**每组可配的运行时颜色**，CSS 类承载不了（其余已下沉为 .vc-ng-stripe）
			stripe.style.setProperty("background", g.color || "var(--interactive-accent)");

			const main = row.createDiv({ cls: "vc-ng-main" });
			const nm = main.createDiv({ cls: "vc-ng-name", text: g.name });
			const rl = main.createDiv({ cls: "vc-ng-rule", text: groupRuleText(g) });

			const mk = (label: string, onClick: () => void): HTMLElement => {
				const b = row.createEl("button", { text: label, cls: "vc-ng-rowact" });
				b.addEventListener("click", onClick);
				return b;
			};
			mk("编辑", () => new GroupEditModal(this.app, this.plugin, g, () => { this.onSaved(); this.render(); }).open());
			mk("↑", () => this.move(g.id, -1));
			mk("↓", () => this.move(g.id, 1));
			mk("删除", () => this.remove(g.id));
		}

		const add = contentEl.createEl("button", { text: "＋ 新建分组", cls: "vc-ng-add" });
		add.addEventListener("click", () =>
			new GroupEditModal(this.app, this.plugin, null, () => { this.onSaved(); this.render(); }).open(),
		);
	}

	private async move(id: string, delta: number): Promise<void> {
		const list = (this.plugin.settings.incompleteGroups ?? []).slice().sort((a, b) => a.order - b.order);
		const i = list.findIndex((g) => g.id === id);
		const j = i + delta;
		if (i < 0 || j < 0 || j >= list.length) return;
		[list[i], list[j]] = [list[j], list[i]];
		renumber(list);
		this.plugin.settings.incompleteGroups = list;
		await this.plugin.saveSettings();
		this.onSaved();
		this.render();
	}

	private async remove(id: string): Promise<void> {
		const list = (this.plugin.settings.incompleteGroups ?? []).filter((g) => g.id !== id);
		renumber(list);
		this.plugin.settings.incompleteGroups = list;
		// 清掉指向已删分组的手动固定，避免出现「固定到一个不存在的组」
		const p = this.plugin.settings.pinnedGroups ?? {};
		for (const [path, gid] of Object.entries(p)) if (gid === id) delete p[path];
		this.plugin.settings.pinnedGroups = p;
		await this.plugin.saveSettings();
		this.onSaved();
		this.render();
	}
}
