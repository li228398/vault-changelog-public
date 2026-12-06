// 文档划线视图（右侧栏）：列出**当前文档**里被 <u>…</u> 标记的段落。
//
// 定位边界（务必与高亮块插件区分开，勿越界）：
//   - 高亮块 obsidian-highlight-blocks：全库级、重要的内容（callout + 锚点，跨文件聚合）
//   - 本视图：文档级、随手标「这段在本文里值得注意」——只扫当前打开的这一篇，
//     不建索引、不落盘、不参与任何跨文件统计。
//
// 安全要点：列表是上次渲染的**快照**，文档随时可能被改动；
// 任何按字符下标改写的操作（移除）都必须先重新读取并重提取，拿新下标再改，
// 否则会把正文截断（这是打磨时重点修掉的坑）。
import { ItemView, MarkdownView, Notice, TFile, WorkspaceLeaf, setIcon } from "obsidian";
import { iconBtn, ICON_EXPAND_ALL, ICON_COLLAPSE_ALL } from "../ui/icon-button";
import type VaultChangelog from "../main";
import { openMoreMenu } from "../ui/more-menu";
import {
	extractMarkup,
	removeMarkupMany,
	underlineCharCount,
	type UnderlineItem,
} from "../core/underline";
import { buildEmptyState } from "../ui/empty-state";
import { copyTextToClipboard } from "../ui/underline-menu";
import { confirmAction } from "../ui/confirm";
import { swallow } from '../core/swallow'

export const UNDERLINE_VIEW_TYPE = "vault-changelog-underlines";

/**
 * 批量选择用的键：类型 + 行号 + 文字。
 * 不用数组下标 —— 列表会随文档改动重渲染，下标会漂，选中会「跳」到别的条目上。
 */
function rowKey(it: UnderlineItem): string {
	return `${it.kind}|${it.line}|${it.text}`;
}

export class UnderlineView extends ItemView {
	plugin: VaultChangelog;
	private timer: number | null = null;
	/** 搜索过滤词（切文件时清空） */
	private filter = "";
	private listEl: HTMLElement | null = null;
	private items: UnderlineItem[] = [];
	/**
	 * 列表**渲染自哪个文件**（2026-10-28 · 修 BH-33「点移除没反应」）。
	 *
	 * 病根：移除原来走 `activeMarkdown()`（取当前激活文件）。当用户点了别的笔记 / 焦点不在编辑器 /
	 * 激活文件不是 md 时，它返回 null → `removeAt` 直接 `return`，**毫无反馈**＝用户看到「点了没反应」。
	 * 列表展示的是**渲染时**那份文件的内容，移除也必须作用在**同一份文件**上，而不是「此刻激活的」。
	 */
	private renderedFile: TFile | null = null;
	private docDate = "";
	/** 展示模式：u=仅下划线 / strike=仅删除线 / all=全部（单按钮循环切换） */
	private mode: "u" | "strike" | "all" = "u";
	/**
	 * 全局展开 / 收起（用户反馈：列表缺"一次全展开"）。
	 * 这是**视图级偏好**而非文件状态，故切文档时**保留**（不像 filter 那样重置）——
	 想看全文的人不该每换一篇就再点一次。
	 */
	private allExpanded = false;
	/**
	 * 逐行展开态（2026-11-27 修「点开又收起」）：原先只靠 DOM class `vc-expanded`，
	 * 300ms 内的 editor-change / 切文件触发 renderRows() 重建就打回默认。
	 * 改用 rowKey 持久化到视图内存，renderRow 回显；切文件仍保留（与 allExpanded 同策略）。
	 */
	private expandedKeys = new Set<string>();
	/** 「全部展开 / 收起」按钮引用：没有可展开的内容时把它藏起来（避免摆了点了没用）。 */
	private expandAllBtn: HTMLButtonElement | null = null;
	/** 「全部收起」图标钮（与 expandAllBtn 一起隐藏，避免只剩一半动作）。 */
	private collapseAllBtn: HTMLButtonElement | null = null;
	/** 「复制全部」按钮引用：没有标记时同样藏起来。 */
	private copyAllBtn: HTMLButtonElement | null = null;
	/** 展示范围：doc=本文档（默认，只读当前打开的这一篇）；files=全库「有标记的文档」清单。 */
	private listMode: "doc" | "files" = "doc";
	/** 文件列表扫描的中断标志（切换模式 / 关闭视图时置位）。 */
	private ulScanAbort = false;

	// —— 批量选择（2026-11-01 用户：「支持批量复选框删除划线或复制」）——
	/**
	 * 已勾选的条目（键见 `rowKey`）。
	 * 换文档 / 切模式 / 列表重渲染后对不上号的键会被清掉（见 `renderBody`），
	 * 避免"勾着的其实已经不在了"导致批量删除改错地方。
	 */
	private selected = new Set<string>();
	/** 批量条上的「已选 N 处」。 */
	private selCountEl: HTMLElement | null = null;
	/** 批量条的三个按钮：勾选数变化时同步 disabled / 文案。 */
	private selAllBtn: HTMLButtonElement | null = null;
	private selCopyBtn: HTMLButtonElement | null = null;
	private selDelBtn: HTMLButtonElement | null = null;
	/**
	 * 批量移除前的确认。抽成字段而不是直接写 `confirmAction(...)`：
	 * 单测里没有人去点 Modal 的按钮，真实 Modal 会让 Promise 永远悬着（测不动的功能等于没测）。
	 */
	private askConfirm: (message: string) => Promise<boolean> = (message) =>
		confirmAction(this.app, message, { title: "批量移除标记", confirmText: "移除" });

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return UNDERLINE_VIEW_TYPE;
	}
	getDisplayText(): string {
		return "文档标记";
	}
	getIcon(): string {
		return "underline";
	}

	async onOpen(): Promise<void> {
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => {
			this.filter = ""; // 换文档时重置搜索，避免"看不到内容"的困惑
			this.schedule();
		}));
		this.registerEvent(this.app.workspace.on("editor-change", () => this.schedule()));
		// 文件在编辑器之外被改动（脚本 / 同步 / 别的插件）也要刷新，不能只听 editor-change
		this.registerEvent(this.app.vault.on("modify", () => this.schedule()));
		this.render();
	}

	async onClose(): Promise<void> {
		this.ulScanAbort = true;
		if (this.timer !== null) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}

	/** 防抖重建：编辑是高频事件，避免每敲一个字就整列表重建。 */
	private schedule(): void {
		if (this.timer !== null) return;
		this.timer = window.setTimeout(() => {
			this.timer = null;
			void this.render();
		}, 300);
	}

	/** 只看 Markdown：Canvas / 图片等非笔记文件没有划线概念，直接给出明确空态。 */
	private activeMarkdown(): TFile | null {
		const f = this.app.workspace.getActiveFile();
		if (!f) return null;
		return f.extension === "md" ? f : null;
	}

	/**
	 * 文档日期：优先取 frontmatter 的日期类字段，回退文件最后修改时间。
	 * 说明：划线本身不记录"何时加入"，故展示的是**文档日期**（tooltip 会写明）。
	 */
	private resolveDocDate(content: string, file: TFile): string {
		const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
		if (fm) {
			for (const key of ["日期", "创建日期", "开始日期", "date", "created"]) {
				const m = new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "m").exec(fm[1]);
				if (!m) continue;
				const v = m[1].trim().replace(/^["']|["']$/g, "");
				const d = v.match(/\d{4}-\d{2}-\d{2}/);
				if (d) return d[0];
				if (v) return v.slice(0, 16);
			}
		}
		const mtime = (file as unknown as { stat?: { mtime?: number } }).stat?.mtime;
		return new Date(mtime ?? Date.now()).toISOString().slice(0, 10);
	}

	private render(): void {
		const root = this.contentEl;
		root.empty();
		root.addClass("vc-ul-root");

		// BH-32：头部从「一行平铺 4 类控件」改成**两行分组**——
		// 第一行 = 标题 + 口径 + 范围切换（靠右）；第二行 = 展示模式 + 全部展开（同组左对齐）。
		// 原来「划线」在左、「全部展开」在右、中间一大段空白（BX-17），看着像两组不同的东西。
		const head = root.createDiv({ cls: "vc-ul-head" });
		const headTop = head.createDiv({ cls: "vc-ul-head-row" });
		headTop.createSpan({ cls: "vc-ul-title", text: "文档标记" });
		// R3-b（2026-11-25）：☰ 统一走公共导航卡，标题旁不再自渲染按钮。
		const isFiles = this.listMode === "files";
		// 显式标注口径：只统计当前文档，区别于高亮块的全库级重要内容
		if (!isFiles) headTop.createSpan({ cls: "vc-ul-scope", text: "仅当前文档" });

		// 展示范围切换：本文档 ↔ 文件列表（文件列表只在点开时扫一次，本文档模式只读当前这一篇）
		const modes = headTop.createDiv({ cls: "vc-ul-modes" });
		const mkMode = (m: "doc" | "files", label: string, tip: string): void => {
			const b = modes.createEl("button", {
				cls: "vc-ul-listmode" + (this.listMode === m ? " is-active" : ""),
				text: label,
			});
			b.setAttribute("title", tip);
			b.addEventListener("click", () => {
				if (this.listMode === m) return;
				this.listMode = m;
				this.ulScanAbort = true; // 中断在途的全库扫描
				this.render();
			});
		};
		mkMode("doc", "本文档", "只看当前打开的这一篇里的划线 / 删除线");
		mkMode("files", "文件列表", "全库哪些文档有划线 / 删除线（点开列表时扫一次）");

		if (isFiles) {
			const fh = root.createDiv();
			void this.renderFileList(fh);
			return;
		}

		// 第二行：工具组（展示模式 + 全部展开），同一组左对齐
		const tools = head.createDiv({ cls: "vc-ul-tools" });
		// 单按钮循环切换：划线 → 删除线 → 全部 → 划线（省位置）
		const modeBtn = tools.createEl("button", {
			cls: "vc-ul-mode",
			text: this.modeLabel(),
		});
		modeBtn.setAttribute(
			"title",
			"点击切换展示：划线 / 删除线 / 全部",
		);
		modeBtn.addEventListener("click", () => {
			this.mode = this.mode === "u" ? "strike" : this.mode === "all" ? "u" : "all";
			this.render();
		});
		// 全局展开 / 收起（2026-12-02 任务③）：原来是一颗在「全部展开 / 全部收起」之间反复
		// 改文案的文字钮 —— 文案一变宽度就跳，而且一次只做一半的事。改成两颗纯图标，各管一件。
		// 作用对象只有「标记正文」，与视图头部卡片的收起 / 展开无关（不要混为一谈）。
		const expAll = iconBtn(tools, ICON_EXPAND_ALL, "全部展开 · 标记正文", "vc-ul-expandall", () => {
			this.allExpanded = true;
			this.render();
		});
		const colAll = iconBtn(tools, ICON_COLLAPSE_ALL, "全部收起 · 标记正文", "vc-ul-collapseall", () => {
			this.allExpanded = false;
			// 收起时清空逐行态，否则「全部收起」后重渲染仍从 Set 回显为展开
			this.expandedKeys.clear();
			this.render();
		});
		this.expandAllBtn = expAll;
		this.collapseAllBtn = colAll;
		// 复制本文全部划线内容（2026-11-01 用户新增诉求）：一颗按钮，复制列表当前显示的每一处。
		// 注意口径 = **当前列表**（含搜索过滤 / 当前类型），不是"文件里所有类型" ——
		// 用户先筛再复制是最自然的用法，通知里会报条数，不会有歧义。
		// T5 S2：复制是「操作」，与模式切换/展开开关不同角色——
		// 降级为无框文字按钮，避免三颗同形态胶囊让人误以为是同级模式选项。
		const copyAll = tools.createEl("button", {
			cls: "vc-ul-quiet vc-ul-copyall",
			text: "复制全部",
		});
		copyAll.setAttribute("title", "复制列表当前显示的全部标记内容（搜索过滤会生效）");
		copyAll.addEventListener("click", () => void this.copyItems(this.visibleItems()));
		this.copyAllBtn = copyAll;

		const file = this.activeMarkdown();
		if (!file) {
			root.appendChild(buildEmptyState({ icon: "underline", text: "打开一篇笔记，再给它划线。" }));
			return;
		}
		void this.renderBody(root, file);
	}

	/**
	 * 全库「文件列表」模式：列出有划线 / 删除线的文档（点条目打开）。
	 * 只在切到本模式时扫一次（本文档模式只读当前这一篇）；并发 8 + 每批让出主线程 + 进度 + 可中断；只读。
	 */
	private async renderFileList(holder: HTMLElement): Promise<void> {
		holder.empty();
		const bar = holder.createDiv({ cls: "vc-ul-filelist-bar" });
		const status = bar.createDiv({ cls: "vc-ul-scope", text: "准备扫描…" });
		const rescan = bar.createEl("button", { cls: "vc-ul-listmode", text: "重新扫描" });
		const stop = bar.createEl("button", { cls: "vc-ul-listmode", text: "取消" });
		stop.disabled = true;
		rescan.addEventListener("click", () => {
			this.ulScanAbort = true;
			this.render();
		});
		stop.addEventListener("click", () => {
			this.ulScanAbort = true;
		});

		const files = this.app.vault.getMarkdownFiles();
		const hits: { file: TFile; u: number; s: number; chars: number }[] = [];
		this.ulScanAbort = false;
		stop.disabled = false;
		const CONC = 8;
		for (let i = 0; i < files.length; i += CONC) {
			if (this.ulScanAbort || this.listMode !== "files") return;
			const slice = files.slice(i, i + CONC);
			const contents = await Promise.all(
				slice.map((f) => this.app.vault.cachedRead(f).catch(() => null)),
			);
			for (let j = 0; j < slice.length; j++) {
				const c = contents[j];
				if (c == null) continue;
				const all = extractMarkup(c);
				const u = all.filter((it) => it.kind === "u");
				const s = all.filter((it) => it.kind === "strike");
				if (u.length || s.length) {
					hits.push({
						file: slice[j],
						u: u.length,
						s: s.length,
						chars: u.reduce((n, it) => n + underlineCharCount(it.text), 0),
					});
				}
			}
			status.setText(`扫描中… ${Math.min(i + CONC, files.length)}/${files.length}（已命中 ${hits.length} 篇）`);
			await new Promise((r) => window.setTimeout(r, 0));
		}
		stop.disabled = true;
		if (this.ulScanAbort || this.listMode !== "files") return;

		holder.empty();
		holder.appendChild(bar);
		status.setText(
			hits.length ? `全库 ${files.length} 篇，其中 ${hits.length} 篇有标记` : "全库没有发现带标记的文档",
		);
		if (!hits.length) {
			holder.appendChild(
				buildEmptyState({ icon: "underline", text: "全库没有发现带划线 / 删除线的文档。" }),
			);
			return;
		}
		hits.sort((a, b) => b.u + b.s - (a.u + a.s) || a.file.basename.localeCompare(b.file.basename));
		const list = holder.createDiv({ cls: "vc-ul-filelist" });
		for (const h of hits) {
			const row = list.createDiv({ cls: "vc-ul-filerow" });
			row.setAttribute("role", "button");
			row.setAttribute("tabindex", "0");
			row.setAttribute("title", "打开这篇笔记");
			row.createSpan({ cls: "vc-ul-filename", text: h.file.basename });
			const parts: string[] = [];
			if (h.u) parts.push(`${h.u} 处划线`);
			if (h.s) parts.push(`${h.s} 处删除线`);
			row.createSpan({ cls: "vc-ul-filemeta", text: parts.join(" · ") });
			const open = (): void => {
				void this.app.workspace.getLeaf(false).openFile(h.file);
			};
			row.addEventListener("click", open);
			row.addEventListener("keydown", (e: KeyboardEvent) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					open();
				}
			});
		}
	}

	private async renderBody(root: HTMLElement, file: TFile): Promise<void> {
		// 换文档 → 清空上一份的勾选（跨文档"顺手删掉别人的标记"是最危险的一种误触）
		if (this.renderedFile?.path !== file.path) this.selected.clear();
		this.renderedFile = file; // 列表渲染来源：移除操作必须锁定同一文件（见字段注释 / BH-33）
		const content = await this.app.vault.cachedRead(file);
		const mode = this.mode ?? "u"; // 防御：测试用 Object.create 不走构造器，mode 可能未初始化
		const all = extractMarkup(content);
		// 按模式过滤：u=仅下划线 / strike=仅删除线 / all=全部
		this.items = mode === "all" ? all : all.filter((it) => it.kind === mode);
		// 勾选里对不上当前列表的键（文档被改过 / 切了模式）→ 清掉，批量操作只作用于真实存在的项
		const valid = new Set(this.items.map(rowKey));
		for (const k of [...this.selected]) if (!valid.has(k)) this.selected.delete(k);
		this.docDate = this.resolveDocDate(content, file);

		// 当前文档名：口径锚点（只扫这一篇），避免"不知道在看哪篇"
		root.createDiv({ cls: "vc-ul-file", text: file.basename });

		// —— 顶部数据卡片：按模式给出对应类型的处数 / 合计字数 / 文档日期 ——
		const uItems = all.filter((it) => it.kind === "u");
		const sItems = all.filter((it) => it.kind === "strike");
		const cards = root.createDiv({ cls: "vc-ul-cards" });
		const addCard = (num: string, label: string, plain = false) => {
			const card = cards.createDiv({ cls: "vc-ul-card" });
			card.createDiv({ cls: "vc-ul-card-num" + (plain ? " vc-plain" : ""), text: num });
			card.createDiv({ cls: "vc-ul-card-label", text: label });
		};
		if (mode !== "strike") {
			addCard(String(uItems.length), "处划线");
			addCard(
				String(uItems.reduce((s, it) => s + underlineCharCount(it.text), 0)),
				"字（划线合计）",
			);
		}
		if (mode !== "u") {
			addCard(String(sItems.length), "处删除线");
			addCard(
				String(sItems.reduce((s, it) => s + underlineCharCount(it.text), 0)),
				"字（删除线合计）",
			);
		}
		addCard(this.docDate, "文档日期", true);

		if (!this.items.length) {
			root.appendChild(

				buildEmptyState({

					icon: mode === "strike" ? "strikethrough" : "underline",

					text: mode === "strike" ? "这篇笔记还没有删除线：选中一段文字 → 右键「加 / 去 文档删除线」。" : "这篇笔记还没有划线：选中一段文字 → 右键「加 / 去 文档划线」。",

				}),

			);
			// 没有可展开的内容时把两颗图标一起藏起来（只藏一半会出现"能收不能展"）
			this.expandAllBtn?.addClass("vc-ul-hide");
			this.collapseAllBtn?.addClass("vc-ul-hide");
			this.copyAllBtn?.addClass("vc-ul-hide");
			this.listEl = null;
			return;
		}
		this.expandAllBtn?.removeClass("vc-ul-hide");
		this.collapseAllBtn?.removeClass("vc-ul-hide");
		this.copyAllBtn?.removeClass("vc-ul-hide");

		// —— 搜索框：按内容过滤（只重画列表，不整页重建，保住输入焦点）——
		const search = root.createEl("input", { cls: "vc-ul-search", type: "text" });
		search.placeholder = "搜索标记内容…";
		search.value = this.filter;
		search.addEventListener("input", () => {
			this.filter = search.value;
			this.renderRows();
			this.updateSelBar();
		});

		// —— 批量条：常显（用户得先看见"能批量"，才会去勾方框）——
		this.buildSelBar(root);

		this.listEl = root.createDiv({ cls: "vc-ul-list" });
		this.renderRows();
	}

	/**
	 * 批量操作条：全选 / 已选 N 处 / 复制 / 移除标记。
	 *
	 * 常显而不是"勾了才出现"：勾选框本身很小、又不在头部，
	 * 藏起来的入口等于没有 —— 用户会一直以为这里只能一条一条点 ⋯。
	 */
	private buildSelBar(holder: HTMLElement): void {
		const bar = holder.createDiv({ cls: "vc-ul-selbar" });
		const all = bar.createEl("button", { cls: "vc-ul-mode vc-ul-selall", text: "全选" });
		all.setAttribute("title", "勾选 / 取消勾选列表里当前显示的全部标记");
		bar.createSpan({ cls: "vc-ul-selbar-fill" }); // 把"已选"和批量动作分开，避免读成一串
		const count = bar.createSpan({ cls: "vc-ul-selcount" });
		const copy = bar.createEl("button", { cls: "vc-ul-mode vc-ul-selcopy", text: "复制选中" });
		copy.setAttribute("title", "复制勾选的标记内容（一处一段，空行分隔）");
		const del = bar.createEl("button", { cls: "vc-ul-mode vc-ul-seldel", text: "移除标记" });
		del.setAttribute("title", "只去掉标记符号、保留文字（会先确认）");

		all.addEventListener("click", () => {
			const vis = this.visibleItems();
			const allOn = vis.length > 0 && vis.every((it) => this.selected.has(rowKey(it)));
			for (const it of vis) {
				if (allOn) this.selected.delete(rowKey(it));
				else this.selected.add(rowKey(it));
			}
			this.renderRows(); // 方框态跟着变（勾选是可视状态，不能只改内部集合）
			this.updateSelBar();
		});
		copy.addEventListener("click", () => void this.copyItems(this.selectedItems()));
		del.addEventListener("click", () => void this.removeSelected());

		this.selAllBtn = all;
		this.selCountEl = count;
		this.selCopyBtn = copy;
		this.selDelBtn = del;
		this.updateSelBar();
	}

	/** 列表当前显示的条目（受搜索过滤影响）—— 复制全部 / 全选 / 计数都以它为准。 */
	private visibleItems(): UnderlineItem[] {
		const q = this.filter.trim().toLowerCase();
		return q ? this.items.filter((it) => it.text.toLowerCase().includes(q)) : this.items;
	}

	/** 已勾选且仍存在于当前列表的条目（按文档顺序）。 */
	private selectedItems(): UnderlineItem[] {
		return this.items.filter((it) => this.selected.has(rowKey(it)));
	}

	/** 勾选态回显：条数 + 按钮可用性 + 全选按钮的二态文案。 */
	private updateSelBar(): void {
		const n = this.selected.size;
		if (this.selCountEl) {
			this.selCountEl.setText(n ? `已选 ${n} 处` : "未选");
			this.selCountEl.toggleClass("is-on", n > 0);
		}
		if (this.selCopyBtn) {
			this.selCopyBtn.disabled = n === 0;
			this.selCopyBtn.setText(n > 0 ? `复制选中（${n}）` : "复制选中");
		}
		if (this.selDelBtn) this.selDelBtn.disabled = n === 0;
		if (this.selAllBtn) {
			const vis = this.visibleItems();
			const allOn = vis.length > 0 && vis.every((it) => this.selected.has(rowKey(it)));
			this.selAllBtn.setText(allOn ? "取消全选" : "全选");
			this.selAllBtn.toggleClass("is-active", allOn);
		}
	}

	/**
	 * 复制若干处标记内容：**一处一段、空行分隔**。
	 * 用空行而不是单换行：标记本身可能跨行（`<u>…多行…</u>`），单换行会把两处粘成一段。
	 */
	private async copyItems(items: UnderlineItem[]): Promise<void> {
		const body = items.map((it) => it.text.trim()).filter(Boolean).join("\n\n");
		if (!body) {
			new Notice("没有可复制的标记内容");
			return;
		}
		const ok = await copyTextToClipboard(body);
		new Notice(ok ? `已复制 ${items.length} 处标记内容` : "复制失败，请手动选中复制");
	}

	/** 批量移除勾选的标记（只去标记、保留文字）；先确认，再一次性写盘。 */
	private async removeSelected(): Promise<void> {
		const targets = this.selectedItems();
		if (!targets.length) {
			new Notice("还没有勾选任何标记");
			return;
		}
		const file = this.renderedFile ?? this.activeMarkdown();
		if (!file) {
			new Notice("找不到列表所属的笔记，请重新打开列表再试");
			return;
		}
		const ok = await this.askConfirm(
			`将移除 ${targets.length} 处标记：只去掉标记符号，文字内容全部保留。\n这个操作可以用 Ctrl+Z 撤销。`,
		);
		if (!ok) return;
		try {
			const content = await this.app.vault.read(file);
			const res = removeMarkupMany(content, targets);
			if (!res.removed) {
				new Notice("这些标记已经变了，列表已刷新，请重新勾选");
				void this.render();
				return;
			}
			await this.app.vault.modify(file, res.content);
			this.selected.clear();
			new Notice(
				res.missing
					? `已移除 ${res.removed} 处标记（另有 ${res.missing} 处已变化，未处理）`
					: `已移除 ${res.removed} 处标记`,
			);
			void this.render();
		} catch (e) {
			new Notice(`批量移除失败：` + (e instanceof Error ? e.message : String(e)));
		}
	}

	/** 只重画列表（搜索时用），避免整页重建导致输入框失焦。 */
	private renderRows(): void {
		const list = this.listEl;
		if (!list) return;
		list.empty();
		const items = this.visibleItems();
		if (!items.length) {
			list.appendChild(buildEmptyState({ icon: "underline", text: `没有匹配「${this.filter.trim()}」的划线。` }));
			return;
		}
		items.forEach((it, i) => this.renderRow(list, it, i));
		// BX-18：给列表一个明确的收尾 —— 否则内容少时下方那片空白会被当成「还没加载完」
		list.createDiv({ cls: "vc-ul-end", text: `共 ${items.length} 处 · 已到末尾` });
	}

	private renderRow(list: HTMLElement, it: UnderlineItem, idx: number): void {
		const chars = underlineCharCount(it.text);
		const kindLabel = it.kind === "u" ? "划线" : "删除线";
		const row = list.createDiv({ cls: "vc-ul-row" });
		// 供「文档内点击划线 → 滚动到此处」按 data 属性定位（line 优先兜底，text 为主键）
		row.dataset.line = String(it.line);
		row.dataset.text = it.text;
		row.dataset.kind = it.kind;

		// 元信息：勾选框 / 行号 / 字数 / 文档日期（全部模式下额外给类型标记，便于区分划线与删除线）
		const meta = row.createDiv({ cls: "vc-ul-meta-row" });
		// 批量勾选框（2026-11-01）：放在元信息最左，离行号最近 —— 一列方框对齐，扫一眼就知道能批量
		const check = meta.createEl("input", { cls: "vc-ul-check", type: "checkbox" }) as HTMLInputElement;
		check.checked = this.selected.has(rowKey(it));
		row.toggleClass("is-checked", check.checked);
		check.setAttribute("aria-label", `勾选第 ${it.line} 行${kindLabel}（批量复制 / 移除）`);
		// 拦下冒泡：卡片正文绑着"点击展开"，点方框不该顺带把正文展开/收起
		check.addEventListener("click", (e) => e.stopPropagation());
		check.addEventListener("change", () => {
			const key = rowKey(it);
			if (check.checked) this.selected.add(key);
			else this.selected.delete(key);
			row.toggleClass("is-checked", check.checked);
			this.updateSelBar();
		});
		meta.createSpan({ cls: "vc-ul-chip", text: `L${it.line}` });
		meta.createSpan({ cls: "vc-ul-chip vc-ul-chars", text: `${chars} 字` });
		if ((this.mode ?? "u") === "all") {
			meta.createSpan({ cls: "vc-ul-chip vc-ul-kind-" + it.kind, text: kindLabel });
		}
		const dateChip = meta.createSpan({ cls: "vc-ul-chip", text: this.docDate });
		dateChip.setAttribute("title", "文档日期（frontmatter 日期字段，回退最后修改时间）");

		// 正文：默认两行截断，点击（或回车）展开/收起
		// 正文直接展示纯文字（不画下划线 / 删除线样式）：再画一遍反而像"双重标记"，且干扰阅读
		const txt = row.createDiv({ cls: "vc-ul-text", text: it.text });
		// 展开态从 Set 回显（2026-11-27）：全局展开时所有行都开；否则只看这一行之前是否被用户点开过。
		// 防御：测试用 Object.create 不走构造器，字段可能未初始化（同 allExpanded 的处理）。
		if (!this.expandedKeys) this.expandedKeys = new Set<string>();
		if (this.allExpanded || this.expandedKeys.has(rowKey(it))) txt.addClass("vc-expanded");
		txt.setAttribute("title", it.text);
		txt.setAttribute("role", "button");
		txt.setAttribute("tabindex", "0");
		txt.setAttribute(
			"aria-label",
			`第 ${it.line} 行${kindLabel}，共 ${chars} 字，点击展开或收起`,
		);
		// 展开按钮文案：用户 2026-11-01「展开全文改成展开（字数）」—— 先看到多长，才判断值不值得点。
		let expBtn: HTMLButtonElement | null = null;
		const syncExp = (on: boolean): void => {
			expBtn?.setText(on ? "收起" : `展开（${chars} 字）`);
		};
		const toggle = (): boolean => {
			const on = txt.classList.toggle("vc-expanded");
			// 同步到真相源：重渲染后靠它回显，不再被 renderRows() 打回默认
			if (!this.expandedKeys) this.expandedKeys = new Set<string>();
			const key = rowKey(it);
			if (on) this.expandedKeys.add(key);
			else this.expandedKeys.delete(key);
			syncExp(on); // 点正文展开时，下方按钮文案也要跟着变（否则两处状态打架）
			return on;
		};
		txt.addEventListener("click", () => void toggle());
		txt.addEventListener("keydown", (e: KeyboardEvent) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				toggle();
			}
		});

		// 操作行（BX-19）：4 颗等宽方框按钮（展开全文/跳转/复制/移除）收敛为
		// 「展开（字数）（仅长文） + ⋯」。跳转/复制/移除 进菜单，且一律无框（与 BH-48/49 的去框策略一致）。
		// 布局（2026-11-01 用户）：展开在**左下**、⋯ 在**右下**，两者不再挨在一起（原来读成一串）。
		const actions = row.createDiv({ cls: "vc-ul-actions" });
		if (chars > 60) {
			// 文案与 txt 的展开态同源：重渲染后逐行展开也要显示「收起」，否则两处打架
			const isExpanded = this.allExpanded || (this.expandedKeys?.has(rowKey(it)) ?? false);
			expBtn = actions.createEl("button", {
				cls: "vc-ul-act vc-ul-expand",
				text: isExpanded ? "收起" : `展开（${chars} 字）`,
			});
			expBtn.setAttribute("aria-label", `第 ${it.line} 行${kindLabel}，展开或收起全文（${chars} 字）`);
			expBtn.addEventListener("click", () => {
				void toggle();
			});
		}
		// 2026-12-05（按 R4 定稿档）：跳转 / 移除是最高频的两颗，直接露出来（纯图标 + aria），
		// 不再全部塞进 ⋯ —— 侧栏里「点 ⋯ 再找移除」要点两层，实测最容易点错。
		const jump = actions.createEl("button", { cls: "vc-ul-act vc-ul-jump" });
		setIcon(jump, "crosshair");
		jump.title = `跳转到第 ${it.line} 行`;
		jump.setAttribute("aria-label", `跳转到第 ${it.line} 行`);
		jump.addEventListener("click", (e) => {
			e.stopPropagation();
			void this.jumpTo(it.line);
		});
		const del = actions.createEl("button", { cls: "vc-ul-act vc-ul-del" });
		setIcon(del, "trash-2");
		del.title = it.kind === "u" ? "移除这处划线" : "移除这处删除线";
		del.setAttribute("aria-label", it.kind === "u" ? "移除这处划线" : "移除这处删除线");
		del.addEventListener("click", (e) => {
			e.stopPropagation();
			void this.removeAt(it, idx);
		});
		const more = actions.createEl("button", { cls: "vc-ul-act vc-ul-more" });
		setIcon(more, "more-horizontal");
		more.title = "更多操作：跳转 / 复制 / 移除";
		more.setAttribute("aria-label", `第 ${it.line} 行的更多操作`);
		more.addEventListener("click", (e) => {
			e.stopPropagation();
			openMoreMenu(
				[
					{
						label: `跳转到第 ${it.line} 行`,
						icon: "arrow-right",
						onClick: () => void this.jumpTo(it.line),
					},
					{
						label: "复制标记内容",
						icon: "copy",
						// 走 copyTextToClipboard（移动端 / 受限 WebView 有 textarea 兜底），别自写一份 clipboard
						onClick: () => void this.copyItems([it]),
					},
					{
						label: it.kind === "u" ? "移除这处划线" : "移除这处删除线",
						icon: "trash",
						danger: true,
						group: "danger",
						onClick: () => void this.removeAt(it, idx),
					},
				],
				{ anchorEl: more },
			);
		});
	}

	/** 跳到原文对应行：先打开文件再定位（阅读模式没有 editor，只能走 ephemeralState）。 */
	private async jumpTo(line: number): Promise<void> {
		const file = this.activeMarkdown();
		if (!file) return;
		try {
			// 优先复用已打开该文件的 leaf（不重复开一个）；否则开个新 leaf。
			// ⚠️ 2026-10-28 修 BH-33「定位无反应」：原实现先 openLinkText 再取「当前激活的 MarkdownView」，
			// 但 openLinkText 在右侧栏视图里不一定会把目标 leaf 变成 active，拿到的常是本视图自己或旧 leaf
			// → setEphemeralState 打到了错误的 view 上，表现为「点了没反应」。改为显式拿目标 leaf 的 view。
			const existing = this.app.workspace
				.getLeavesOfType("markdown")
				.find((l) => (l.view as MarkdownView)?.file?.path === file.path);
			const leaf = existing ?? this.app.workspace.getLeaf(false);
			await leaf.openFile(file);
			const view = leaf.view as unknown as { setEphemeralState?: (s: unknown) => void };
			view?.setEphemeralState?.({ line: Math.max(0, line - 1), scroll: true });
		} catch (e) {
		  /* 定位失败不影响其它功能 */
		  swallow('views/underline-view:silent', e)
		}
	}

	/**
	 * 移除一处标记（仅去标记、保留文字）。
	 * 列表是快照 → **必须重新读取并重提取**，按类型 + 文字 + 行号精确匹配拿新下标再改；
	 * 拿旧下标直接改会截断正文。找不到对不上号时只刷新列表、不动文件（宁可不动，不可改错）。
	 */
	private async removeAt(it: UnderlineItem, idx: number): Promise<void> {
		// ⚠️ 必须用**列表渲染自的那份文件**，不是「此刻激活的文件」（BH-33 同源问题）：
		// 用户点了别的笔记 / 焦点不在编辑器时 activeMarkdown() 为 null，原来会静默 return，
		// 表现就是「点了没反应」。列表展示的是渲染时那份内容，移除也必须作用在同一份上。
		const file = this.renderedFile ?? this.activeMarkdown();
		if (!file) {
			new Notice("找不到这处标记所属的笔记，请重新打开列表再试");
			return;
		}
		try {
			const content = await this.app.vault.read(file);
			const fresh = extractMarkup(content);
			const target =
				fresh.find(
					(x) => x.kind === it.kind && x.text === it.text && x.line === it.line,
				) ?? fresh.find((x) => x.kind === it.kind && x.text === it.text);
			if (!target || target.kind !== it.kind || target.text !== it.text) {
				new Notice("这处标记已经变了，列表已刷新，请重新点一次");
				void this.render();
				return;
			}
			// 去掉标记但保留文字（下划线去 <u></u>，删除线去 ~~）
			let inner = content.slice(target.from, target.to);
			if (target.kind === "strike") {
				inner = inner.replace(/^~~/, "").replace(/~~$/, "");
			} else {
				inner = inner.replace(/^<u>/, "").replace(/<\/u>$/, "");
			}
			await this.app.vault.modify(
				file,
				content.slice(0, target.from) + inner + content.slice(target.to),
			);
			new Notice(target.kind === "strike" ? "已移除这处删除线" : "已移除这处划线");
			void this.render();
		} catch (e) {
			// 原来这里静默吞掉 → 失败时用户看到的就是「点了没反应」。现在必须说清楚。
			new Notice(
				`移除失败：` + (e instanceof Error ? e.message : String(e)),
			);
		}
	}

	/** 模式按钮文案：划线 / 删除线 / 全部 */
	private modeLabel(): string {
		const m = this.mode ?? "u";
		return m === "u" ? "划线" : m === "strike" ? "删除线" : "全部";
	}

	/** 找列表里那一处标记对应的行：以 data-text 为主键，行号兜底。 */
	private findMarkRow(line: number, text: string): HTMLElement | null {
		const rows = Array.from(
			this.contentEl.querySelectorAll<HTMLElement>(".vc-ul-row"),
		);
		return (
			rows.find((r) => r.dataset.text === text) ??
			rows.find((r) => Number(r.dataset.line) === line) ??
			null
		);
	}

	/**
	 * 文档内点击划线 / 删除线后由 main 调用：拉起（若未开）本视图，并滚动到对应项、短暂高亮。
	 *
	 * ⚠️ 2026-10-28 修 BH-33「定位到侧边栏无反应（含删除线）」——两处根因：
	 *
	 *   ① **模式把目标挡在列表外面**：列表默认只显示「划线」，于是点文档里的**删除线**时，
	 *      那一处压根不在 `this.items` 里 → 永远找不到、且没有任何提示＝「点了没反应」。
	 *      现在按 `kind` 自动切到能看见它的模式（「全部」）。
	 *   ② **只重试一次、且只等 80ms**：`render()` 是 async（要读文件再提取），
	 *      冷启动或大文件时 80ms 根本没渲染完 → 第二次依然落空。改成**有界轮询**，
	 *      直到目标行渲染出来为止（最多约 700ms，仍失败就放弃，不无限重试）。
	 */
	scrollToItem(line: number, text: string, kind?: "u" | "strike"): void {
		// ① 目标类型被当前模式过滤掉了 → 切到「全部」，否则这一处不在列表里
		if (kind && this.mode !== "all" && this.mode !== kind) {
			this.mode = "all";
		}
		// 搜索过滤同样会把目标行挡住 → 清掉
		if (this.filter) this.filter = "";

		const flash = (el: HTMLElement) => {
			el.scrollIntoView({ block: "center" });
			el.classList.add("vc-ul-flash");
			window.setTimeout(() => el.classList.remove("vc-ul-flash"), 1600);
		};

		// ② 有界轮询：render() 是异步的，等列表真的渲染出这一行再滚过去
		const attempt = (tries: number): void => {
			const t = this.findMarkRow(line, text);
			if (t) {
				flash(t);
				return;
			}
			if (tries <= 0) return;
			window.setTimeout(() => attempt(tries - 1), 120);
		};

		void this.render();
		// 首帧可能已经有了（面板本来就开着），先试一次，再交给轮询兜底
		const first = this.findMarkRow(line, text);
		if (first) {
			flash(first);
			return;
		}
		window.setTimeout(() => attempt(6), 60);
	}
}
