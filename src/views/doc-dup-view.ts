// 「重复片段」视图（右侧栏）：一个页面看全部四种重复，顶部两级切换。
// ------------------------------------------------------------------
// 信息架构（2026-10-13 用户拍板重组，原四页签 + 两个独立视图太乱）：
//   一级范围：**本文档 | 跨文档**
//     本文档 → 二级：当前文档（文档内自相似）/ 库内概况（全库哪些文档内部有重复）
//     跨文档 → 二级：自动扫描（全库找相同片段）/ 手动基准（用户标记的基准 + 命中）
//   「全库清单」（原 vault 页签）降级为「本文档 › 库内概况」子项；
//   原独立视图「跨文档基准」并入「跨文档 › 手动基准」，独立视图不再保留。
//
// 定位边界（务必与另两条线区分开）：
//   · 「重复文件」（duplicate-detect + 检测重复/相似文件）：**全库文件级**——哪几篇笔记像
//   · 「文档划线」（underline-view）：当前文档里**用户手动**标了 <u> 的内容
//   · 本视图：重复**片段**——文档内自相似 / 跨文档相同 / 跨文档手动基准
//
// 闭环：本视图负责**发现**（文档内自相似）→「+ 待查」写入高级搜索的「待查片段」→
//       高级搜索负责**追查**（该片段在全库出现在哪些位置，命中 ≥2 即重复）。
//
// 展示口径（被 2026-10-04 的真实样本逼出来的）：
//   用户常把整篇写成**一个巨型段落**（本文 1098 字只有 1 行），此时「行号」完全失效——
//   两处重复都在 L1，点「跳转」也只能落到行首。故每个出现位置改为
//   「**行·列定位 + 上下文摘录**」，并列时用列号区分，跳转精确到列。
import { ItemView, MarkdownView, Menu, Notice, TFile, WorkspaceLeaf, type Editor, type EditorPosition } from "obsidian";
import type VaultChangelog from "../main";
import {
	DOC_DUP_MAX_BYTES,
	dedupeChars,
	findDocDuplicates,
	hashNormText,
	planDedupeRanges,
	summarizeDocDup,
	type DedupeRange,
	type DocDupResult,
	type DupGroup,
	type DupOccurrence,
} from "../core/doc-dup";
import {
	encodeVaultDupCache,
	parseVaultDupCache,
	trimVaultDupHits,
	VAULT_DUP_CACHE_PATH,
	VAULT_DUP_CACHE_VERSION,
	vaultDupSignature,
	type VaultDupCache,
	type VaultDupCacheEntry,
} from "../core/doc-dup-cache";
import { AI_SEARCH_VIEW_TYPE } from "./ai-search-view";
import { DocDupCompareModal } from "../ui/doc-dup-compare-modal";
import { DocDupDedupeModal, type DocDupDedupePlan } from "../ui/doc-dup-dedupe-modal";
import { buildEmptyState } from "../ui/empty-state";
import { buildHeaderCard, type HeaderCardHandle } from "../ui/header-card";
import { isHeadCollapsed, setHeadCollapsed } from "../ui/head-collapse";
import { swallow } from '../core/swallow'

/** 预览文本超过这个字数（≈3 行）才给「展开全文」按钮（BH-36）。 */
const EXPAND_MIN_CHARS = 80;

export const DOC_DUP_VIEW_TYPE = "vault-changelog-doc-dup";

/** 上下文摘录：重复片段前后各取多少字（用来在「一大段」里认出是哪一处）。
 *  2026-12-01：14→10。原文已在卡片顶部完整给出，这里只需「前后锚点」认位置，
 *  再把 60 字正文重复两遍会让人看太长、看不明白（用户反馈）。 */
const CTX_CHARS = 10;
/** 摘录里的重复片段正文最多展示多少字——2026-12-01 从 60 压到 24，
 *  只在两条摘录里给「开头几个字」作锚，完整正文看顶部卡片与编辑器高亮。 */
const BODY_PREVIEW = 24;
/** 少于此行数视为「单行/大段落」场景，额外给一条口径提示。 */
const FEW_LINES = 3;
/** 跨文档重复清单一次最多渲染多少组（防超大库一次渲染几千行卡 UI）。 */
const FRAG_LIST_LIMIT = 200;
/** 一组里位置胶囊默认最多显示几枚（超出折叠成「＋还有 N 处」，避免一处出现几十次把卡片撑爆）。 */
const LOC_CHIP_LIMIT = 8;

export class DocDupView extends ItemView {
	plugin: VaultChangelog;
	private timer: number | null = null;
	private result: DocDupResult | null = null;
	/** 判重所依据的正文（切上下文用，必须与 result 同源）。 */
	private content = "";
	private lineCount = 1;
	private headEl: HTMLElement | null = null;
	/** 头部卡句柄（2026-11-02）：异步扫描完成后用它把数量补进卡头摘要。 */
	private headCard: HeaderCardHandle | null = null;
	private busy = false;
	/**
	 * 视图模式（二级页签）：
	 *  self=本文档·当前文档；vault=本文档·库内概况；frag=跨文档·自动扫描；baseline=跨文档·手动基准。
	 */
	private mode: "self" | "vault" | "frag" | "baseline" = "self";
	/** 一级范围（由 mode 派生，不单独存——避免两处状态漂移）。 */
	private scopeOf(mode: "self" | "vault" | "frag" | "baseline"): "doc" | "cross" {
		return mode === "frag" || mode === "baseline" ? "cross" : "doc";
	}
	/** 「重复片段」清单的口径：exact=完全相同（走落盘索引）；near=相似（按阈值，需读一遍全库）。 */
	private fragKind: "exact" | "near" = "exact";
	/** 「重复片段」清单排序：impact=影响面（涉及文件 / 出现处多优先）；file=按首个命中文件名。 */
	private fragSort: "impact" | "file" = "impact";
	/** 过滤关键词（重渲染后保留，不因切换排序 / 口径而清空）。 */
	private fragFilter = "";
	/** 当前过滤的执行函数（清单建好后、原文填完后各跑一次）。 */
	private fragFilterRun: (() => void) | null = null;
	/** 全库扫描的中断标志（切换模式 / 关闭视图 / 点重新扫描时置位）。 */
	private scanAbort = false;
	/** 「库内概况」会话内缓存（key = 文件数|阈值|双链口径）；vaultDirty 置位时重扫。 */
	/** 261201：最近一次跳转的出现位置条目，持续标记「当前位置」直到跳下一条。 */
	private currentOccEl: HTMLElement | null = null;
	private vaultCache: { key: string; hits: Array<{ file: TFile; groups: number; occ: number }> } | null = null;
	private vaultDirty = false;
	/** 「库内概况」落盘缓存（undefined = 本视图实例还没读过盘；null = 读过但没有可用缓存）。 */
	private vaultDiskCache: VaultDupCache | null | undefined = undefined;

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return DOC_DUP_VIEW_TYPE;
	}
	getDisplayText(): string {
		return "重复片段";
	}
	getIcon(): string {
		return "copy";
	}

	async onOpen(): Promise<void> {
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.schedule()));
		this.registerEvent(this.app.workspace.on("editor-change", () => this.schedule()));
		// 编辑器之外被改动（同步 / 别的插件）也要刷新；同时作废「库内概况」缓存
		const dirty = (): void => {
			this.vaultDirty = true;
			this.schedule();
		};
		this.registerEvent(this.app.vault.on("modify", dirty));
		this.registerEvent(this.app.vault.on("create", dirty));
		this.registerEvent(this.app.vault.on("delete", dirty));
		this.registerEvent(this.app.vault.on("rename", dirty));
		this.render();
	}

	/** 命令入口：直接把二级页签切到「跨文档 › 手动基准」并重绘。 */
	openBaselines(): void {
		this.mode = "baseline";
		this.render();
	}

	/** 外部（跨文档管理器）请求刷新：标记 / 重扫 / 取消基准后调用。 */
	refresh(): void {
		if (this.mode === "baseline") this.render();
	}

	/** 引用化一组跨文档重复（基准 = 组内第 baselineIndex 处）。 */
	private async linkFrag(g: FragGroup, baselineIndex: number): Promise<void> {
		const idx = this.plugin.fragIndex;
		if (!idx) return;
		const done = await idx.applyFragmentLink(g, baselineIndex);
		if (!done) return;
		this.render();
		notifyFragBadge(this.plugin); // 改了多个文件 → 文档内的角标/区间也重画
	}

	async onClose(): Promise<void> {
		this.scanAbort = true;
		if (this.timer !== null) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}

	/** 防抖重建：判重比逐字刷新重，给 400ms。 */
	private schedule(): void {
		// 库内概况 / 手动基准模式不跟随编辑器/切文件变化（前者每切一篇就重扫全库；后者纯手动）
		if (this.mode === "vault" || this.mode === "baseline") return;
		if (this.timer !== null) return;
		this.timer = window.setTimeout(() => {
			this.timer = null;
			this.render();
		}, 400);
	}

	/** 只看 Markdown：Canvas / 图片等非笔记文件没有「文档内重复」概念。 */
	private activeMarkdown(): TFile | null {
		const f = this.app.workspace.getActiveFile();
		if (!f) return null;
		return f.extension === "md" ? f : null;
	}

	private minLength(): number {
		const v = this.plugin.settings.docDupMinLength;
		return Number.isFinite(v) && v > 0 ? Math.floor(v) : 20;
	}

	private highlightOn(): boolean {
		return this.plugin.settings.docDupHighlight === true;
	}

	/** 双链是否不参与判重（默认 true，设置里可关）。 */
	private ignoreLinksOn(): boolean {
		return this.plugin.settings.docDupIgnoreLinks !== false;
	}

	/** 标题行是否不参与判重（默认 true，用户 2026-10-16「忽略大纲」）。 */
	private ignoreHeadingsOn(): boolean {
		return this.plugin.settings.docDupIgnoreHeadings !== false;
	}

	/**
	 * 一键开 / 关编辑器内的底色高亮。
	 * 为什么要放在视图里：该功能**默认关闭**（避免在所有笔记里铺底色），而开关藏在设置页第三层，
	 * 结果用户复制内容测试时「没有任何变化」→ 以为功能没生效。把开关摆到使用现场，发现路径最短。
	 */
	private async toggleHighlight(): Promise<void> {
		const on = !this.highlightOn();
		this.plugin.settings.docDupHighlight = on;
		// 置位迁移标记：用户显式选择之后，日后升级不再自动把他改回来
		this.plugin.settings.docDupHighlightMigrated = true;
		await this.plugin.saveSettings();
		if (on) this.plugin.docDup?.scheduleActive();
		else this.plugin.docDup?.clearAll();
		this.render();
	}

	/** 取当前正文：编辑器缓冲优先（保证与所见一致），否则退回读盘。 */
	private async loadContent(file: TFile): Promise<string> {
		const md = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (md?.file?.path === file.path && md.editor) return md.editor.getValue();
		return this.app.vault.cachedRead(file);
	}

	/** 1 起列号（同一行内区分不同出现位置；大段落场景下这是唯一的定位手段）。 */
	private colOf(index: number): number {
		return index - this.content.lastIndexOf("\n", index - 1);
	}

	/**
	 * 位置文案：单行给 `L 行:列`，跨行给 `L 起–L 止`。
	 * 用 `:` 与「两端都带 L」的区间写法是为了**不会被读错** —— 旧写法 `L19-1` 会被误读成「19 到 1」。
	 */
	private posLabel(o: DupOccurrence): string {
		return o.multiLine ? `L${o.line}–L${o.endLine}` : `L${o.line}:${this.colOf(o.from)}`;
	}

	/**
	 * 组内字数：各处原文长度一致时给单值，不一致时给区间。
	 * 原文长度会不一致，正是因为标点 / 空白 / 全半角这类字符被判重规则忽略了。
	 */
	private charsLabel(group: DupGroup): string {
		const lens = group.occurrences.map((o) => o.raw.length);
		const min = Math.min(...lens);
		const max = Math.max(...lens);
		return min === max ? `${max} 字` : `每处 ${min}~${max} 字`;
	}

	private render(): void {
		const root = this.contentEl;
		// 重建会 root.empty() 连滚动容器一起销毁 → 先记下 scrollTop，各模式填充完后放回。
		// （删除重复后 400ms 防抖重渲染原本必然把侧栏打回顶部，是用户「找不到删了哪」的一半原因）
		const savedScroll = root.scrollTop;
		root.empty();
		root.addClass("vc-dpr-root");

		const file = this.activeMarkdown();
		// 未识别的模式一律按 self 处理（视图桩用 Object.create 会跳过类字段初始化 → mode 可能是 undefined）
		if (!this.mode) this.mode = "self";
		const cross = this.scopeOf(this.mode) === "cross";
		// 头部卡片化（2026-11-02 用户：「这种裸胶囊感觉类似堆叠的 div」）。
		//
		// 以前是两行裸胶囊：标题 + 范围 + 高亮开关 + ⋯ 挤在第一行、二级页签一行，
		// 全靠 flex-wrap 兜着，没有边界。现在是一张卡：
		//   卡头 = 图标 · 重复片段 · 「本文档 / 跨文档」+ 数量摘要 · [⋯] · 收起
		//   body = 一级范围 + 二级页签 + 高亮开关（筛选类控件都在这里，收起后列表直接到顶）
		const card = buildHeaderCard(root, {
			cls: "vc-dpr-headcard",
			icon: "copy",
			title: "重复片段",
			summary: { text: cross ? "跨文档" : "本文档", title: "当前范围；数字在扫描完成后补上" },
			more: [
				{
					label: "全部加入待查片段",
					icon: "list-plus",
					onClick: () => void this.addAll(),
				},
				{
					label: "一键去重…",
					icon: "trash-2",
					danger: true,
					group: "danger",
					onClick: () => this.dedupe(),
				},
			],
			moreTitle: "更多：一键去重 / 全部加入待查片段",
			collapsed: isHeadCollapsed(this.plugin, "docDup"),
			onToggleCollapsed: (c) => setHeadCollapsed(this.plugin, "docDup", c),
			bodyCls: "vc-dpr-headbody",
			buildBody: (body) => {
				// ── 一级范围：本文档 / 跨文档 ──
				const row1 = body.createDiv({ cls: "vc-dpr-head-row" });
				const scopes = row1.createDiv({ cls: "vc-dpr-modes" });
				const mkScope = (s: "doc" | "cross", label: string, tip: string): void => {
					const b = scopes.createEl("button", {
						cls:
							"vc-dpr-mode vc-dpr-scope-btn" +
							(this.scopeOf(this.mode) === s ? " is-active" : ""),
						text: label,
					});
					b.setAttribute("title", tip);
					b.addEventListener("click", () => {
						if (this.scopeOf(this.mode) === s) return;
						this.mode = s === "doc" ? "self" : "frag";
						this.scanAbort = true; // 中断在途的全库扫描
						this.render();
					});
				};
				mkScope("doc", "本文档", "当前文档内部的重复，或全库哪些文档内部有重复");
				mkScope("cross", "跨文档", "同一段出现在多个文档：自动扫描发现，或你手动标记的基准");

				// ── 二级页签（随范围切换）──
				const row2 = body.createDiv({ cls: "vc-dpr-head-row" });
				const subs = row2.createDiv({ cls: "vc-dpr-modes vc-dpr-submodes" });
				const mkSub = (
					m: "self" | "vault" | "frag" | "baseline",
					label: string,
					tip: string,
				): void => {
					const b = subs.createEl("button", {
						cls: "vc-dpr-mode" + (this.mode === m ? " is-active" : ""),
						text: label,
					});
					b.setAttribute("title", tip);
					b.addEventListener("click", () => {
						if (this.mode === m) return;
						this.mode = m;
						this.scanAbort = true;
						this.render();
					});
				};
				if (!cross) {
					mkSub("self", "当前文档", "只看当前这篇笔记内部的重复片段");
					mkSub("vault", "库内概况", "全库扫描：哪些文档内部有重复（点条目打开那篇）");
				} else {
					mkSub(
						"frag",
						"自动扫描",
						"全库自动找出「同一段出现在 ≥2 个文件」的片段（首次建索引，之后增量）",
					);
					mkSub(
						"baseline",
						"手动基准",
						"你手动标记为基准的片段，及其在全库其它文件里的同文位置",
					);
				}
			},
		});
		this.headCard = card;
		this.headEl = card.el;
		// 后续要往头部塞的东西（高亮开关等）追加到卡体里，别塞回卡头 —— 卡头只留一行
		const headBody = card.body ?? card.el;

		if (!cross && this.mode === "self" && !file) {
			root.appendChild(buildEmptyState({ icon: "file-text", text: "打开一篇笔记，再查看它内部有没有重复片段。" }));
			return;
		}

		if (this.mode === "self") {
			// 编辑器内高亮**默认关闭**，而开关藏在设置页 → 用户复制内容测试时「没有任何变化」。
			// 开关摆在使用现场（卡体最后一行），当前状态一眼可见。
			// 一键去重 / 全部加入已在卡头的「⋯」里，这里不再重复摆一颗（BH-34 按钮收敛）。
			const hlOn = this.highlightOn();
			const hlRow = headBody.createDiv({ cls: "vc-dpr-head-row" });
			const hl = hlRow.createEl("button", {
				cls: "vc-dpr-toggle" + (hlOn ? " is-on" : ""),
				text: hlOn ? "高亮：开" : "高亮：关",
			});
			hl.setAttribute("title", "开 / 关编辑器内的重复片段底色高亮（关掉只影响正文上色，不影响本列表）");
			hl.addEventListener("click", () => void this.toggleHighlight());
		}

		if (this.mode === "vault") {
			const vh = root.createDiv({ cls: "vc-dpr-holder" });
			void this.renderVault(vh, savedScroll);
			return;
		}
		if (this.mode === "frag") {
			const fh = root.createDiv({ cls: "vc-dpr-holder" });
			void this.renderFragments(fh, savedScroll);
			return;
		}
		if (this.mode === "baseline") {
			const bh = root.createDiv({ cls: "vc-dpr-holder" });
			this.renderBaselines(bh, savedScroll);
			return;
		}

		// 当前文档名：口径锚点（只扫这一篇），避免"不知道在看哪篇"
		root.createDiv({ cls: "vc-dpr-file", text: file!.basename });

		const holder = root.createDiv({ cls: "vc-dpr-holder" });
		holder.createDiv({ cls: "vc-dpr-loading", text: "正在扫描重复片段…" });
		void this.renderBody(holder, file!, savedScroll);
	}

	/** 填充完后放回滚动位置（异步渲染函数统一在末尾调用）。 */
	private restoreScroll(top: number): void {
		if (top > 0) this.contentEl.scrollTop = top;
	}

	/**
	 * 全库清单模式：全量扫描全库，列出「文档内部有重复片段」的文档（点条目打开）。
	 * 按用户要求走「每次全量扫描」——不做索引；只读，不改任何文件。
	 * 大库首次要读全库正文（会有进度），之后正文进 Obsidian 缓存，重扫很快。
	 */
	private async renderVault(holder: HTMLElement, savedScroll: number): Promise<void> {
		try {
			await this.renderVaultInner(holder);
		} finally {
			this.restoreScroll(savedScroll);
		}
	}

	/**
	 * 「跨文档 › 手动基准」（原独立视图「跨文档基准」并入，2026-10-13 用户拍板不保留独立视图）。
	 * 与「自动扫描」共用同一张片段卡片：原文预览（可展开）+ 命中位置胶囊 + 操作。
	 * 诚实性要求：**没有任何自动扫描**——每条都写清「上次扫描时间 + 命中文件数」。
	 */
	private renderBaselines(holder: HTMLElement, savedScroll: number): void {
		holder.empty();
		const mgr = getCrossDoc(this.plugin);
		const list = mgr.all();

		const bar = holder.createDiv({ cls: "vc-dpr-vault-bar" });
		const rescanAll = bar.createEl("button", { cls: "vc-dpr-act", text: "重新扫描全库" });
		rescanAll.setAttribute("title", "手动重扫全部基准（带进度、可取消）—— 不会自动跑");
		rescanAll.addEventListener("click", () => {
			void mgr.rescanAll().then(() => this.render());
		});
		const stop = bar.createEl("button", { cls: "vc-dpr-act", text: "取消扫描" });
		stop.setAttribute("title", "中断正在进行的全库扫描");
		stop.addEventListener("click", () => {
			mgr.cancel();
			new Notice("跨文档扫描：已请求取消");
		});
		const how = bar.createEl("button", { cls: "vc-dpr-act", text: "怎么标记" });
		how.setAttribute("title", "如何标记一个基准");
		how.addEventListener("click", () => {
			new Notice(
				"跨文档重复：在正文里选中一段文字（≥12 字）→ 命令面板执行「把选中文字标为跨文档基准（并扫描全库）」。\n" +
					"之后这段在全库其它文件里的同文位置会画出灰蓝虚线，基准自身会带底色 +「×N」角标。\n" +
					"不会自动扫描，新写的笔记要再点一次「重新扫描全库」。",
				8000,
			);
		});

		if (!list.length) {
			holder.appendChild(
				buildEmptyState({
					icon: "link-2",
					text:
						"还没有跨文档基准。在正文里选中一段文字（≥12 字）→ 命令面板执行「把选中文字标为跨文档基准（并扫描全库）」。\n" +
						"标记后这段在全库其它文件里的同文位置会画出灰蓝虚线，基准自身带底色 +「×N」角标。",
				}),
			);
			this.restoreScroll(savedScroll);
			return;
		}

		for (const b of list) {
			// BH-38：已忽略的片段仍在清单里（否则用户没法恢复），但明确标出、不再显示命中
			const ignored = mgr.isIgnored(b);
			const card = holder.createDiv({
				cls: "vc-dpr-frag-row vc-dpr-base-row" + (ignored ? " is-ignored" : ""),
			});
			const head = card.createDiv({ cls: "vc-dpr-frag-head" });
			head.createSpan({ cls: "vc-dpr-frag-n", text: `×${ignored ? 0 : b.hits.length}` });
			if (ignored) {
				const tag = head.createSpan({ cls: "vc-dpr-frag-ignored", text: "已忽略" });
				tag.setAttribute("title", "这段文字已加入忽略：全库不再提示（用 ⋯ 里的「恢复提示」可以还原）");
			}
			head.createSpan({ cls: "vc-dpr-frag-files", text: `${b.hitFiles ?? 0} 个文件` });
			head.createSpan({
				cls: "vc-dpr-frag-score",
				text: b.scannedAt ? `${b.scannedAt.slice(0, 10)} 扫` : "未扫描",
			});
			head.createSpan({
				cls: "vc-dpr-frag-files",
				text: `${b.headingTrail || "（无标题）"} · L${b.line}`,
			});

			const txt = card.createDiv({ cls: "vc-dpr-frag-text", text: b.rawText });
			txt.setAttribute("title", b.rawText);
			card.appendChild(this.makeExpandable(txt));

			if (ignored) {
				card.createDiv({
					cls: "vc-dpr-note",
					text: "已加入忽略：这段文字在全库都不再提示（⋯ → 恢复提示 可还原）",
				});
			} else if (b.hits.length) {
				card.appendChild(this.buildLocList(b.hits.map((h) => ({ path: h.path, line: h.line }))));
			} else {
				card.createDiv({
					cls: "vc-dpr-note",
					text: b.scannedAt ? "全库没有同文片段" : "尚未扫描（点上面「重新扫描全库」）",
				});
			}

			// 操作收敛：主按钮「定位基准」，其余进 ⋯ 菜单（追查 / 重扫 / 取消）
			const acts = card.createDiv({ cls: "vc-dpr-frag-acts" });
			const here = acts.createEl("button", { cls: "vc-dpr-act vc-dpr-frag-link", text: "定位基准" });
			here.setAttribute("title", "回到基准所在的那一处");
			here.addEventListener("click", () => void this.openAt(b.path, b.line));
			const more = acts.createEl("button", { cls: "vc-dpr-act vc-dpr-more-btn", text: "⋯" });
			more.setAttribute("title", "更多操作");
			more.setAttribute("aria-label", "更多操作");
			more.addEventListener("click", (ev) => {
				const menu = new Menu();
				menu.addItem((i) =>
					i.setTitle("重扫本条").setIcon("refresh-cw").onClick(() => {
						void mgr.rescanOne(b.id).then(() => this.render());
					}),
				);
				menu.addItem((i) =>
					i
						.setTitle("追查这段（高级搜索 · 片段模式）")
						.setIcon("search")
						.onClick(() => void this.chase(b.rawText.slice(0, 500))),
				);
				menu.addItem((i) =>
					i
						.setTitle("复制这段")
						.setIcon("clipboard")
						.onClick(() => void navigator.clipboard?.writeText(b.rawText)),
				);
				// BH-38：忽略 / 恢复（B 口径：忽略这段文字的**所有出现**，不是只忽略某一处）
				menu.addItem((it) =>
					ignored
						? it
								.setTitle("恢复提示（这段重新参与判重）")
								.setIcon("eye")
								.onClick(() => void mgr.unignore(b.id).then(() => this.render()))
						: it
								.setTitle("忽略这段（全库不再提示）")
								.setIcon("eye-off")
								.onClick(() => void mgr.ignore(b.id).then(() => this.render())),
				);
				menu.addSeparator();
				menu.addItem((i) =>
					i
						.setTitle("取消基准（正文里的灰蓝虚线会一起消失）")
						.setIcon("trash-2")
						.setWarning(true)
						.onClick(() => {
							void mgr.remove(b.id).then(() => this.render());
						}),
				);
				menu.showAtMouseEvent(ev);
			});
		}
		this.restoreScroll(savedScroll);
	}

	private async renderVaultInner(holder: HTMLElement): Promise<void> {
		holder.empty();
		const bar = holder.createDiv({ cls: "vc-dpr-vault-bar" });
		const rescan = bar.createEl("button", { cls: "vc-dpr-act", text: "重新扫描" });
		const status = bar.createDiv({ cls: "vc-dpr-note", text: "准备扫描…" });
		rescan.addEventListener("click", () => {
			this.vaultDirty = true; // 强制重扫（先中断在途的那轮）
			this.scanAbort = true;
			this.render();
		});

		const files = this.app.vault
			.getMarkdownFiles()
			.filter((f) => f.stat.size <= DOC_DUP_MAX_BYTES);
		const minLength = this.minLength();
		const ignoreLinks = this.ignoreLinksOn();
		const ignoreHeadings = this.ignoreHeadingsOn();
		const skip = new Set((this.plugin.settings.docDupIgnored ?? []).map((x) => x.hash));
		// 会话内缓存（用户 2026-10-13：「全部清单每次都重建」）：库没变过就秒开，
		// 只有「点了重新扫描」或「vault 有改动事件」才真扫。
		// 键里必须带上**全部口径**（含标题行），否则开关一翻会命中过期结果（2026-10-16）。
		const key = `${files.length}|${minLength}|${ignoreLinks}|${ignoreHeadings}`;
		if (this.vaultCache && !this.vaultDirty && this.vaultCache.key === key) {
			this.renderVaultList(holder, bar, status, this.vaultCache.hits, files.length, true);
			return;
		}
		// 落盘缓存（用户 2026-10-14「重启后第一次也要秒开」）：以前只有会话内缓存，
		// 重启 Obsidian 后进这个页签仍要把全库正文逐篇过一遍（800 篇约 2–4 秒）。
		const sig = vaultDupSignature({
			files: files.map((f) => ({ mtime: f.stat.mtime, size: f.stat.size })),
			minLength,
			ignoreLinks,
			ignoreHeadings,
			ignored: [...skip],
		});
		if (!this.vaultDirty) {
			const disk = await this.ensureVaultDiskCache();
			if (disk && disk.sig === sig) {
				const cached = this.resolveDiskHits(disk.hits);
				if (cached) {
					this.vaultCache = { key, hits: cached };
					this.renderVaultList(holder, bar, status, cached, files.length, true);
					return;
				}
			}
		}
		this.scanAbort = false;

		type Hit = { file: TFile; groups: number; occ: number };
		const hits: Hit[] = [];
		const CONC = 8;
		for (let i = 0; i < files.length; i += CONC) {
			if (this.scanAbort || this.mode !== "vault") return; // 切走 / 关闭 → 放弃
			const slice = files.slice(i, i + CONC);
			const contents = await Promise.all(
				slice.map((f) => this.app.vault.cachedRead(f).catch(() => null)),
			);
			for (let j = 0; j < slice.length; j++) {
				const c = contents[j];
				if (c == null) continue;
				const r = findDocDuplicates(c, { minLength, ignoreLinks, ignoreHeadings });
				const groups = r.groups.filter((g) => !skip.has(hashNormText(g.normText)));
				if (groups.length) {
					hits.push({
						file: slice[j],
						groups: groups.length,
						occ: groups.reduce((a, g) => a + g.occurrences.length, 0),
					});
				}
			}
			status.setText(`扫描中… ${Math.min(i + CONC, files.length)}/${files.length}（已命中 ${hits.length} 篇）`);
			await new Promise((r) => window.setTimeout(r, 0)); // 让出主线程，避免卡 UI
		}
		if (this.scanAbort || this.mode !== "vault") return;
		this.vaultCache = { key, hits };
		this.vaultDirty = false;
		void this.persistVaultCache(sig, files.length, hits);
		this.renderVaultList(holder, bar, status, hits, files.length);
	}

	/** 读一次落盘缓存（同一视图实例只读一次盘；读不到 / 坏缓存 → null，调用方退回全量扫描）。 */
	private async ensureVaultDiskCache(): Promise<VaultDupCache | null> {
		if (this.vaultDiskCache !== undefined) return this.vaultDiskCache;
		try {
			const ad = this.app.vault.adapter;
			const raw = (await ad.exists(VAULT_DUP_CACHE_PATH)) ? await ad.read(VAULT_DUP_CACHE_PATH) : null;
			this.vaultDiskCache = parseVaultDupCache(raw);
		} catch {
			this.vaultDiskCache = null; // 缓存只是加速，读不到就老实重扫
		}
		return this.vaultDiskCache;
	}

	/**
	 * 把落盘缓存的路径还原成 TFile。**任一条还原不出来就整体作废**（返回 null → 重扫）：
	 * 签名已覆盖文件数 / mtime / 体积，正常不该走到这里；真走到说明缓存与库已不一致，
	 * 宁可贵一次全量扫描，也不能显示过期结果。
	 */
	private resolveDiskHits(
		entries: VaultDupCacheEntry[],
	): Array<{ file: TFile; groups: number; occ: number }> | null {
		const out: Array<{ file: TFile; groups: number; occ: number }> = [];
		for (const e of entries) {
			const f = this.app.vault.getAbstractFileByPath(e.path);
			if (!(f instanceof TFile) || f.extension !== "md") return null;
			out.push({ file: f, groups: e.groups, occ: e.occ });
		}
		return out;
	}

	/** 扫描完落盘（失败不影响内存里的结果，也不打断 UI）。 */
	private async persistVaultCache(
		sig: string,
		total: number,
		hits: Array<{ file: TFile; groups: number; occ: number }>,
	): Promise<void> {
		const cache: VaultDupCache = {
			version: VAULT_DUP_CACHE_VERSION,
			sig,
			total,
			hits: trimVaultDupHits(hits.map((h) => ({ path: h.file.path, groups: h.groups, occ: h.occ }))),
		};
		this.vaultDiskCache = cache;
		try {
			const ad = this.app.vault.adapter;
			await ad.mkdir(".repo-dashboard").catch(() => undefined);
			await ad.write(VAULT_DUP_CACHE_PATH, encodeVaultDupCache(cache));
		} catch (e) {
		  /* 落盘失败不影响内存里的结果 */
		  swallow('views/doc-dup-view:silent', e)
		}
	}

	/**
	 * 「库内概况」结果渲染（扫描与展示拆开：会话内缓存 / 落盘缓存命中时也走这里）。
	 * `fromCache` 只影响状态文案——**必须说清「这是上次的结果、没重扫」**，
	 * 否则用户会以为刚扫过一遍（诚实性要求，与本视图其它页签一致）。
	 */
	private renderVaultList(
		holder: HTMLElement,
		bar: HTMLElement,
		status: HTMLElement,
		hits: Array<{ file: TFile; groups: number; occ: number }>,
		total: number,
		fromCache = false,
	): void {
		holder.empty();
		holder.appendChild(bar);
		status.setText(
			fromCache
				? `全库 ${total} 篇 · 库没变，用上次扫描结果；其中 ${hits.length} 篇有「文档内部重复」`
				: `全库 ${total} 篇已扫，其中 ${hits.length} 篇有「文档内部重复」`,
		);
		if (!hits.length) {
			holder.appendChild(buildEmptyState({ icon: "layers", text: "全库没有发现「文档内部重复」的篇目。" }));
			return;
		}
		const sorted = [...hits].sort(
			(a, b) => b.groups - a.groups || b.occ - a.occ || a.file.basename.localeCompare(b.file.basename),
		);
		const list = holder.createDiv({ cls: "vc-dpr-vault-list" });
		for (const h of sorted) {
			const row = list.createDiv({ cls: "vc-dpr-vault-row" });
			row.setAttribute("role", "button");
			row.setAttribute("tabindex", "0");
			row.setAttribute("title", "打开这篇笔记（切过去后可切回「当前文档」看细节）");
			row.createSpan({ cls: "vc-dpr-vault-name", text: h.file.basename });
			row.createSpan({ cls: "vc-dpr-vault-meta", text: `${h.groups} 组 · ${h.occ} 处` });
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

	/**
	 * 跨文档重复片段模式：建索引（首次全量、之后增量）→ 列出「同一段出现在 ≥2 个文件」的组。
	 * 带进度、可取消；**只读**，不改动任何笔记。
	 */
	private async renderFragments(holder: HTMLElement, savedScroll: number): Promise<void> {
		try {
			await this.renderFragmentsInner(holder);
		} finally {
			this.restoreScroll(savedScroll);
		}
	}

	private async renderFragmentsInner(holder: HTMLElement): Promise<void> {
		holder.empty();
		const idx = this.plugin.fragIndex;
		if (!idx) return;
		const bar = holder.createDiv({ cls: "vc-dpr-vault-bar" });
		const status = bar.createDiv({ cls: "vc-dpr-note", text: idx.isBuilt ? "索引已就绪" : "准备扫描…" });
		const rescan = bar.createEl("button", { cls: "vc-dpr-act", text: "重新扫描" });
		const stop = bar.createEl("button", { cls: "vc-dpr-act", text: "取消" });
		stop.disabled = true;
		rescan.addEventListener("click", () => {
			idx.cancel();
			this.render();
		});
		stop.addEventListener("click", () => idx.cancel());

		stop.disabled = false;
		const ok = await idx
			.ensureBuilt((p) => {
				status.setText(`扫描中… ${p.done}/${p.total}`);
				return true;
			})
			.catch(() => false);
		stop.disabled = true;
		if (!ok) return; // 被取消 / 被新任务取代
		if (this.mode !== "frag") return;

		holder.empty();
		holder.appendChild(bar);

		// 清单口径切换：完全相同（哈希相等，走落盘索引） / 相似（按相似度阈值）
		const kinds = bar.createDiv({ cls: "vc-dpr-modes" });
		const mkKind = (k: "exact" | "near", label: string, tip: string): void => {
			const b = kinds.createEl("button", {
				cls: "vc-dpr-mode" + (this.fragKind === k ? " is-active" : ""),
				text: label,
			});
			b.setAttribute("title", tip);
			b.addEventListener("click", () => {
				if (this.fragKind === k) return;
				this.fragKind = k;
				this.render();
			});
		};
		mkKind("exact", "完全相同", "归一化后一字不差（走落盘索引，二次打开秒开）");
		mkKind("near", "相似", "不要求一字不差，按相似度阈值（每次要读一遍全库；受最小长度与每段最佳搭档限流）");

		// 排序切换：单颗按钮循环（窄侧栏里比两颗更省位）；「影响面」= 涉及文件 / 出现处多优先
		const sortBtn = kinds.createEl("button", {
			cls: "vc-dpr-mode vc-dpr-sort",
			text: this.fragSort === "impact" ? "影响面" : "按文件",
		});
		sortBtn.setAttribute(
			"title",
			this.fragSort === "impact"
				? "当前按「影响面」排序（涉及文件多 / 出现处多优先）。点击改为按文件名排序"
				: "当前按「首个命中文件名」排序。点击改回按影响面排序",
		);
		sortBtn.addEventListener("click", () => {
			this.fragSort = this.fragSort === "impact" ? "file" : "impact";
			this.render();
		});

		// 过滤框：大库一次可出 200 组，得能按原文 / 文件名找；返回「立即重跑」供填完原文后再过滤
		const runFilter = this.attachFragFilter(holder);

		if (this.fragKind === "near") {
			await this.renderNearRows(holder, idx, status);
			return;
		}

		const groups = this.sortFragGroups(idx.all());
		const shown = groups.slice(0, FRAG_LIST_LIMIT);
		let tail = `共 ${groups.length} 组跨文档重复（索引 ${idx.size} 条片段）`;
		if (idx.isTruncated) tail += " · 已达规模上限，只收录了一部分";
		if (groups.length > shown.length) tail += ` · 仅显示前 ${shown.length} 组`;
		status.setText(tail);
		notifyFragBadge(this.plugin); // 索引就绪 → 重画文档内 ×N 角标
		if (!groups.length) {
			holder.appendChild(
				buildEmptyState({
					icon: "copy",
					text: "全库没有发现「跨文档重复」的片段。口径：忽略标点 / 空白 / 全半角 / 大小写后，整段连续 ≥20 字相同，且出现在 ≥2 个不同文件。",
				}),
			);
			return;
		}
		const list = holder.createDiv({ cls: "vc-dpr-frag-list" });
		const pending: { el: HTMLElement; g: FragGroup }[] = [];
		for (const g of shown) {
			const row = list.createDiv({ cls: "vc-dpr-frag-row" });
			const head = row.createDiv({ cls: "vc-dpr-frag-head" });
			head.createSpan({ cls: "vc-dpr-frag-n", text: `×${g.locs.length}` });
			head.createSpan({ cls: "vc-dpr-frag-files", text: `${g.files} 个文件` });
			// 原文**按需**取（不存进索引，控制体积）→ 先占位，下面异步填
			const txt = row.createDiv({ cls: "vc-dpr-frag-text", text: "…" });
			row.appendChild(this.makeExpandable(txt));
			pending.push({ el: txt, g });

			row.appendChild(this.buildLocList(g.locs));

			// 操作收敛（用户 2026-10-13：按钮偏多）：主操作「引用化」常显，其余进 ⋯ 菜单
			const acts = row.createDiv({ cls: "vc-dpr-frag-acts" });
			const linkBtn = acts.createEl("button", { cls: "vc-dpr-act vc-dpr-frag-link", text: "引用化" });
			linkBtn.setAttribute(
				"title",
				"点开选一个基准：保留那一处，其余各处换成对它的引用 [[基准#^锚点]]（行内显示、不撑成块级）\n" +
					"改完别处显示基准的同一段内容，基准改了它们跟着变。会改动文件，需确认一次，可撤销。",
			);
			// 基准由**用户点选**（2026-10-14 拍板）：默认第一处，也可以点某一处以它为基准
			linkBtn.addEventListener("click", (ev) => {
				const menu = new Menu();
				menu.addItem((i) =>
					i
						.setTitle("以第一处为基准（默认）")
						.setIcon("anchor")
						.onClick(() => void this.linkFrag(g, 0)),
				);
				for (let k = 0; k < Math.min(g.locs.length, 8); k++) {
					const l = g.locs[k];
					menu.addItem((i) =>
						i
							.setTitle(`以「${l.path.split("/").pop() ?? l.path}」第 ${l.line} 行为基准`)
							.setIcon("anchor")
							.onClick(() => void this.linkFrag(g, k)),
					);
				}
				menu.showAtMouseEvent(ev);
			});
			const more = acts.createEl("button", { cls: "vc-dpr-act vc-dpr-more-btn", text: "⋯" });
			more.setAttribute("title", "更多操作");
			more.setAttribute("aria-label", "更多操作");
			more.addEventListener("click", (ev) => {
				const menu = new Menu();
				menu.addItem((i) =>
					i
						.setTitle("追查（高级搜索 · 片段模式）")
						.setIcon("search")
						.onClick(() => void this.fragGroupText(g).then((t) => this.chase(t))),
				);
				menu.addItem((i) =>
					i
						.setTitle("加入待查片段")
						.setIcon("list-plus")
						.onClick(() => void this.fragGroupText(g).then((t) => this.addOne(t))),
				);
				menu.addItem((i) =>
					i
						.setTitle("复制这段")
						.setIcon("clipboard")
						.onClick(() => void this.fragGroupText(g).then((t) => void navigator.clipboard?.writeText(t))),
				);
				menu.showAtMouseEvent(ev);
			});
		}
		// 清单建好后按保留的过滤词先筛一次（文件名即可命中）；原文异步填完后（下方 runFilter）再筛一次
		this.fragFilterRun?.();
		// 填原文：只读真正成组的那几条（不是全库正文），边填边让出主线程
		for (let i = 0; i < pending.length; i++) {
			if (this.mode !== "frag") return;
			const text = await idx.previewFor(pending[i].g);
			pending[i].el.setText(text || "（读取失败）");
			pending[i].el.setAttribute("title", text);
			// 原文是异步填的：填完才有长度可判，重新决定要不要「展开全文」
			this.syncExpandBtn(pending[i].el);
			if (i % 20 === 19) await new Promise((r) => window.setTimeout(r, 0));
		}
		// 原文是按需异步填的：填完再跑一次过滤，否则"过滤后再加载"会让新文本没被纳入匹配
		runFilter();
	}

	/**
	 * 让被裁切的预览文本可点开 / 收起（键盘可达，与「本文重复」的展开同口径）。
	 * 按钮**只在内容真的会被裁切时才显示**（BH-36）：短片段原本也挂一颗「展开全文 ▾」，
	 * 点了没有任何变化，纯噪音；长片段才需要"能展开"的可供性。
	 */
	private makeExpandable(el: HTMLElement): HTMLElement {
		el.setAttribute("role", "button");
		el.setAttribute("tabindex", "0");
		const btn = document.createElement("button");
		btn.className = "vc-dpr-expbtn";
		// 文案在 syncExpandBtn 里按实际字数落定（原文是异步填的，此刻可能还为 0）
		btn.textContent = "展开";
		btn.setAttribute("title", "展开 / 收起全文");
		const toggle = (): void => {
			const on = el.classList.toggle("is-expanded");
			btn.textContent = on ? "收起 ▴" : `展开（${btn.dataset.chars || "0"} 字）`;
		};
		el.addEventListener("click", toggle);
		el.addEventListener("keydown", (e: KeyboardEvent) => {
			if (e.key !== "Enter" && e.key !== " ") return;
			e.preventDefault();
			toggle();
		});
		btn.addEventListener("click", (e) => {
			e.preventDefault();
			e.stopPropagation();
			toggle();
		});
		this.syncExpandBtn(el, btn);
		return btn;
	}

	/** 文本短于预览高度（约 3 行）就把「展开全文」按钮收起来；异步填文本后再调一次。 */
	private syncExpandBtn(el: HTMLElement, btn?: HTMLElement | null): void {
		const b = btn ?? el.parentElement?.querySelector<HTMLElement>(".vc-dpr-expbtn") ?? null;
		if (!b) return;
		const len = (el.textContent ?? "").trim().length;
		b.dataset.chars = String(len);
		b.classList.toggle("is-gone", len <= EXPAND_MIN_CHARS);
		// 折叠态同步显示字数：「展开全文」→「展开（N 字）」（展开态保持「收起 ▴」）
		if (!el.classList.contains("is-expanded")) b.textContent = `展开（${len} 字）`;
	}

	/**
	 * 加一个过滤框：按「预览原文 + 命中文件名」过滤清单行。
	 * 为什么需要：大库一次可出 200 组，没有过滤就只能从头翻。
	 * 返回「立即重跑过滤」的函数（原文异步填完后要再过滤一次）；输入防抖 160ms。
	 */
	private attachFragFilter(holder: HTMLElement): () => void {
		const wrap = holder.createDiv({ cls: "vc-dpr-frag-filterbar" });
		const input = wrap.createEl("input", { type: "text", cls: "vc-dpr-frag-filter-input" });
		input.setAttribute("placeholder", "过滤：原文关键词 / 文件名");
		input.setAttribute("aria-label", "过滤重复片段清单");
		input.value = this.fragFilter; // 重渲染（切排序 / 口径）后保留关键词
		const note = wrap.createSpan({ cls: "vc-dpr-frag-filter-note" });
		let timer: number | null = null;

		const run = (): void => {
			timer = null;
			const q = input.value.trim().toLowerCase();
			const rows = Array.from(holder.querySelectorAll<HTMLElement>(".vc-dpr-frag-row"));
			let shown = 0;
			for (const row of rows) {
				const parts: string[] = [];
				const t = row.querySelector<HTMLElement>(".vc-dpr-frag-text");
				if (t?.textContent) parts.push(t.textContent);
				for (const f of Array.from(row.querySelectorAll<HTMLElement>(".vc-dpr-frag-loc-f"))) {
					if (f.textContent) parts.push(f.textContent);
				}
				const hit = !q || parts.join(" ").toLowerCase().includes(q);
				row.toggleClass("is-hidden", !hit);
				if (hit) shown++;
			}
			// 有查询才给条数反馈；空查询不用显示 200/200 的噪声
			note.setText(q ? `${shown} / ${rows.length}` : "");
		};

		input.addEventListener("input", () => {
			this.fragFilter = input.value;
			if (timer !== null) window.clearTimeout(timer);
			timer = window.setTimeout(run, 160);
		});
		input.addEventListener("keydown", (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			e.stopPropagation();
			if (input.value) {
				input.value = "";
				this.fragFilter = "";
				run();
			}
		});
		this.fragFilterRun = run;
		return run;
	}

	/**
	 * 位置胶囊列表：一处出现在很多文件时**先折叠**，避免一张卡片被几十枚胶囊撑爆。
	 * 前 `LOC_CHIP_LIMIT` 枚直出，其余折成「＋还有 N 处」；展开 / 收起都键盘可达。
	 */
	private buildLocList(locs: Array<{ path: string; line: number }>): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-dpr-frag-locs";
		const mk = (l: { path: string; line: number }): HTMLElement => {
			const lr = document.createElement("div");
			lr.className = "vc-dpr-frag-loc";
			lr.setAttribute("role", "button");
			lr.setAttribute("tabindex", "0");
			lr.setAttribute("title", "打开这一处");
			const f = document.createElement("span");
			f.className = "vc-dpr-frag-loc-f";
			f.textContent = l.path.split("/").pop() ?? l.path;
			const n = document.createElement("span");
			n.className = "vc-dpr-frag-loc-l";
			n.textContent = `L${l.line}`;
			lr.append(f, n);
			const open = (): void => void this.openAt(l.path, l.line);
			lr.addEventListener("click", open);
			lr.addEventListener("keydown", (e: KeyboardEvent) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					open();
				}
			});
			return lr;
		};

		for (const l of locs.slice(0, LOC_CHIP_LIMIT)) wrap.appendChild(mk(l));
		const rest = locs.slice(LOC_CHIP_LIMIT);
		if (rest.length) {
			const more = document.createElement("div");
			more.className = "vc-dpr-frag-loc vc-dpr-frag-more";
			more.setAttribute("role", "button");
			more.setAttribute("tabindex", "0");
			let expanded = false;
			let extra: HTMLElement[] = [];
			const setLabel = (): void => {
				more.textContent = expanded ? "收起" : `＋还有 ${rest.length} 处`;
				more.setAttribute("title", expanded ? "收起其余出现位置" : "展开其余出现位置");
			};
			const toggle = (): void => {
				expanded = !expanded;
				if (expanded) {
					extra = rest.map(mk);
					for (const el of extra) wrap.insertBefore(el, more);
				} else {
					for (const el of extra) el.remove();
					extra = [];
				}
				setLabel();
			};
			setLabel();
			more.addEventListener("click", toggle);
			more.addEventListener("keydown", (e: KeyboardEvent) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					toggle();
				}
			});
			wrap.appendChild(more);
		}
		return wrap;
	}

	/** 清单排序：impact 用索引自带顺序（涉及文件多 / 出现处多优先，不复制）；file 按首个命中文件名。 */
	private sortFragGroups<T extends { locs: FragLoc[] }>(groups: T[]): T[] {
		if (this.fragSort !== "file") return groups;
		return [...groups].sort((a, b) => {
			const af = a.locs[0]?.path ?? "";
			const bf = b.locs[0]?.path ?? "";
			return af.localeCompare(bf) || b.locs.length - a.locs.length;
		});
	}

	/** 「重复片段 → 相似」：按需扫一遍全库，列出相似片段组（带相似度）。 */
	private async renderNearRows(
		holder: HTMLElement,
		idx: FragmentIndexManager,
		status: HTMLElement,
	): Promise<void> {
		status.setText("正在扫描相似片段…");
		const nearRaw = await idx.scanNear((p) => {
			status.setText(`扫描中… ${p.done}/${p.total}`);
			return true;
		});
		if (this.mode !== "frag" || this.fragKind !== "near") return;
		const near = this.sortFragGroups(nearRaw);
		const th = idx.nearThreshold();
		status.setText(
			near.length
				? `共 ${near.length} 组相似片段（阈值 ${th}）`
				: `没有发现相似片段（阈值 ${th}；觉得漏了可在设置里调低）`,
		);
		if (!near.length) {
			holder.appendChild(
				buildEmptyState({
					icon: "copy",
					text:
						`没有发现跨文档相似片段。当前阈值 ${th}、最小长度 ${idx.nearMinLength()} 字；` +
						"可在「设置 → 重复片段」里调低阈值或最小长度（调太低会出很多结果）。",
				}),
			);
			return;
		}
		const list = holder.createDiv({ cls: "vc-dpr-frag-list" });
		for (const g of near) {
			const row = list.createDiv({ cls: "vc-dpr-frag-row" });
			const head = row.createDiv({ cls: "vc-dpr-frag-head" });
			head.createSpan({ cls: "vc-dpr-frag-n", text: `×${g.locs.length}` });
			head.createSpan({ cls: "vc-dpr-frag-files", text: "2 个文件" });
			// 相似度：让用户一眼知道"有多像"，也便于判断要不要调阈值
			const sc = head.createSpan({
				cls: "vc-dpr-frag-score",
				text: `${Math.round(g.score * 100)}%`,
			});
			sc.setAttribute(
				"title",
				`相似度 ${(g.score * 100).toFixed(1)}%（2-gram 重叠系数，与文件级近似判重同源）`,
			);
			const txt = row.createDiv({ cls: "vc-dpr-frag-text", text: g.preview });
			txt.setAttribute("title", g.preview);
			row.appendChild(this.makeExpandable(txt));

			row.appendChild(this.buildLocList(g.locs));
			// 反哺高级搜索（相似片段同样可一键追查 / 加入待查）——同样收敛成 主操作 + ⋯
			const acts = row.createDiv({ cls: "vc-dpr-frag-acts" });
			const chaseBtn = acts.createEl("button", { cls: "vc-dpr-act vc-dpr-frag-link", text: "追查" });
			chaseBtn.setAttribute("title", "在高级搜索里以「片段模式」追查这段在全库的出现位置");
			chaseBtn.addEventListener("click", () => void this.chase(g.preview));
			const more = acts.createEl("button", { cls: "vc-dpr-act vc-dpr-more-btn", text: "⋯" });
			more.setAttribute("title", "更多操作");
			more.setAttribute("aria-label", "更多操作");
			more.addEventListener("click", (ev) => {
				const menu = new Menu();
				menu.addItem((i) =>
					i
						.setTitle("加入待查片段")
						.setIcon("list-plus")
						.onClick(() => void this.addOne(g.preview)),
				);
				menu.addItem((i) =>
					i
						.setTitle("复制这段")
						.setIcon("clipboard")
						.onClick(() => void navigator.clipboard?.writeText(g.preview)),
				);
				menu.showAtMouseEvent(ev);
			});
		}
		this.fragFilterRun?.(); // 清单建好后按保留的过滤词筛一次
	}

	private async renderBody(holder: HTMLElement, file: TFile, savedScroll: number): Promise<void> {
		try {
			await this.renderBodyInner(holder, file);
		} finally {
			this.restoreScroll(savedScroll);
		}
	}

	private async renderBodyInner(holder: HTMLElement, file: TFile): Promise<void> {
		let content: string;
		try {
			content = await this.loadContent(file);
		} catch {
			holder.empty();
			holder.appendChild(buildEmptyState({ icon: "alert-triangle", text: "读取笔记失败，请稍后重试。" }));
			return;
		}
		// 渲染期间用户可能已经切走文档 → 丢弃过期结果
		if (this.activeMarkdown()?.path !== file.path) return;
		this.content = content;
		this.lineCount = content.split("\n").length;
		const result = this.plugin.docDup.compute(file.path, content, this.ignoreLinksOn());
		this.result = result;
		holder.empty();

		const sum = summarizeDocDup(result);
		// 数量补进卡头摘要：收起卡片后，头部那一行就是唯一的信息源
		this.headCard?.setSummary(`${sum.groups} 组 · ${sum.occurrences} 处 · ${sum.redundantChars} 字`);
		// 2026-11-02 用户：「这个数据卡片是不是太大了，以及我希望可以收起」。
		// 原来 4 个大方格（3 上 1 下，数字 20px）占掉近 180px，而它只是 4 个数字 ——
		// 换成一行 chips 约 26px，一屏能多出两三条重复记录，比"加个收起按钮"省得多
		// （收起按钮本身也要占一行，用户刚抱怨过折叠入口太多）。
		const stats = holder.createDiv({ cls: "vc-dpr-stats" });
		const addStat = (num: string, label: string, tip?: string): void => {
			const chip = stats.createSpan({ cls: "vc-dpr-stat" });
			chip.createSpan({ cls: "vc-dpr-stat-n", text: num });
			chip.createSpan({ cls: "vc-dpr-stat-l", text: label });
			if (tip) chip.setAttribute("title", tip);
		};
		addStat(String(sum.groups), "组重复", "同一段文字在本篇里重复出现的组数");
		addStat(String(sum.occurrences), "处重复", "这些组一共出现的位置数");
		addStat(String(sum.redundantChars), "字疑似冗余", "重复内容的总字数（估算可以省下的量）");
		addStat(`≥${this.minLength()}`, "判定阈值", "短于此长度的重复不计入（设置里可调）");
		// 2026-12-05（R5 定稿档）：数字下面补一句口径说明，避免「这 23 处是怎么算的」
		const note = holder.createDiv({ cls: "vc-dpr-stat-note" });
		note.setText(`基于当前文档扫描 · 忽略标点 / 空白 / 全半角 / 大小写 · 连续 ≥${this.minLength()} 字算重复`);

		if (!result.groups.length) {
			holder.appendChild(buildEmptyState({ icon: "layers", text: this.emptyText(result) }));
			return;
		}

		if (this.lineCount < FEW_LINES) {
			holder.createDiv({
				cls: "vc-dpr-note",
				text: "本文是一个不分段的大段落（几乎只有一行），行号没有区分度，因此每处位置改用「行·列」定位。",
			});
		}
		if (result.truncated) {
			holder.createDiv({
				cls: "vc-dpr-note",
				text: "重复片段较多，只显示了一部分（可提高设置里的判定阈值）。",
			});
		}
		if (file.stat.size > DOC_DUP_MAX_BYTES) {
			holder.createDiv({ cls: "vc-dpr-note", text: "文档较大，编辑器内高亮已暂停，这里仍可查看。" });
		}

		const ignored = this.plugin.settings.docDupIgnored ?? [];
		if (ignored.length) {
			const note = holder.createDiv({ cls: "vc-dpr-note vc-dpr-ignored-note" });
			note.createSpan({ text: `已手动忽略 ${ignored.length} 组重复片段（列表与正文都不再显示）。` });
			const back = note.createEl("button", { cls: "vc-dpr-act", text: "恢复显示" });
			back.addEventListener("click", () => void this.restoreIgnored());
		}

		if (!this.highlightOn()) {
			holder.createDiv({
				cls: "vc-dpr-note",
				text: "编辑器内的底色高亮当前是关闭的（点上方「高亮：关」即可开启）；本列表不受影响。",
			});
		}

		const list = holder.createDiv({ cls: "vc-dpr-list" });
		result.groups.forEach((g, i) => this.renderRow(list, g, i));
	}

	/** 打开某文件某行（跨文档命中用；编辑模式走编辑器、阅读模式走 ephemeralState）。 */
	private async openAt(path: string, line: number): Promise<void> {
		try {
			await this.app.workspace.openLinkText(path, "/", false);
			const md = this.app.workspace.getActiveViewOfType(MarkdownView);
			if (!md) return;
			if (md.getMode() === "preview") {
				md.leaf.setEphemeralState({ line: line - 1, ch: 0, scroll: true });
				return;
			}
			const pos = { line: line - 1, ch: 0 };
			md.editor.setCursor(pos);
			md.editor.scrollIntoView({ from: pos, to: pos }, true);
		} catch (e) {
		  /* 定位失败不影响其它功能 */
		  swallow('views/doc-dup-view:silent', e)
		}
	}

	private emptyText(result: DocDupResult): string {
		if (result.reason === "empty") return "这篇笔记是空的。";
		if (result.reason === "too-large") return "文档超过 300KB，已跳过大文档判重。";
		return `没有发现重复片段。判定口径：忽略标点 / 空白 / 全半角 / 大小写后，连续 ≥${this.minLength()} 字完全相同；阈值可在「设置 → 重复片段」里调整。`;
	}

	private renderRow(list: HTMLElement, group: DupGroup, idx: number): void {
		const row = list.createDiv({ cls: "vc-dpr-row" });
		row.dataset.group = group.id;
		row.addClass(`vc-dpr-tone-${(idx % 4) + 1}`);

		const meta = row.createDiv({ cls: "vc-dpr-meta-row" });
		meta.createSpan({ cls: "vc-dpr-chip", text: `出现 ${group.occurrences.length} 处` });
		meta.createSpan({ cls: "vc-dpr-chip vc-dpr-chars", text: this.charsLabel(group) });
		meta.createSpan({
			cls: "vc-dpr-chip vc-dpr-chars",
			text: `同色标记：${this.toneLabel(idx)}`,
		});

		// —— 重复内容（可展开；编辑器里同色的区间就是它）——
		const txt = row.createDiv({ cls: "vc-dpr-text", text: group.rawText });
		txt.setAttribute("title", group.rawText);
		row.appendChild(this.makeExpandable(txt));

		// —— 出现位置：每处一条「行·列 + 上下文摘录」，整条可点即跳 ——
		const occs = row.createDiv({ cls: "vc-dpr-occs" });
		for (const [i, o] of group.occurrences.entries()) occs.appendChild(this.buildOccRow(o, group, i));

		// —— 操作：主「去重」（改正文的危险动作，常显且危险色），其余收进 ⋯ 菜单 ——
		// 用户 2026-10-13：一行 6 个按钮「偏多」。只保留高频/危险的置顶，其余进菜单。
		const actions = row.createDiv({ cls: "vc-dpr-actions" });
		const del = actions.createEl("button", { cls: "vc-dpr-act vc-dpr-del", text: "去重" });
		del.setAttribute("title", "保留这一组的第一处，删除其余各处（会改动正文，需确认一次）");
		del.addEventListener("click", () => this.dedupe(group));

		const pick = this.pickTextOf(group);
		// 2026-12-05（R5 定稿档）：追查是第二高频，直给；其余仍收进 ⋯。
		const chase = actions.createEl("button", { cls: "vc-dpr-act vc-dpr-chase", text: "追查" });
		chase.setAttribute("title", "在高级搜索里追查这段文字的全库出现位置");
		chase.addEventListener("click", () => void this.chase(pick));
		const more = actions.createEl("button", { cls: "vc-dpr-act vc-dpr-more-btn", text: "⋯" });
		more.setAttribute("title", "更多操作");
		more.setAttribute("aria-label", "更多操作");
		more.addEventListener("click", (ev) => {
			const menu = new Menu();
			menu.addItem((i) =>
				i.setTitle("复制这段").setIcon("clipboard").onClick(() => {
					void navigator.clipboard?.writeText(group.rawText).then(
						() => new Notice("已复制重复片段"),
						() => new Notice("复制失败"),
					);
				}),
			);
			if (group.occurrences.length >= 2) {
				menu.addItem((i) =>
					i
						.setTitle("对照（凭什么说这两处重复）")
						.setIcon("columns")
						.onClick(() => {
							new DocDupCompareModal(this.app, group, {
								labels: group.occurrences.map((o) => this.posLabel(o)),
								onJump: (i2) => void this.jumpTo(group.occurrences[i2]),
							}).open();
						}),
				);
			}
			menu.addItem((i) =>
				i
					.setTitle(this.plugin.hasSavedPhrase(pick) ? "已在待查清单" : "加入待查片段")
					.setIcon("list-plus")
					.setDisabled(this.plugin.hasSavedPhrase(pick))
					.onClick(() => void this.addOne(pick)),
			);
			menu.addItem((i) =>
				i
					.setTitle("追查（高级搜索 · 片段模式）")
					.setIcon("search")
					.onClick(() => void this.chase(pick)),
			);
			menu.addSeparator();
			menu.addItem((i) =>
				i
					.setTitle("忽略这一组（不再提醒）")
					.setIcon("eye-off")
					.onClick(() => void this.ignoreGroup(group)),
			);
			menu.showAtMouseEvent(ev);
		});
	}

	/**
	 * 一条出现位置：**两行制** —— 上「位置 + 字数」、下「上下文摘录」（最多两行），整条可点即跳到该处。
	 * 位置与字数之所以单独占一行：挤在一行时位置标签会被长上下文顶出卡片（用户实测溢出）。
	 */
	private buildOccRow(o: DupOccurrence, group: DupGroup, index = 0): HTMLElement {
		// 用 div[role=button] 而**不是** <button>：Obsidian 的 button 基线写死 height: var(--input-height)（30px），
		// 而这里要塞「位置行 + 两行上下文」——放进 button 实测只剩 3px 给上下文，被 overflow:hidden 裁成一条线
		// （2026-10-04 用无头浏览器量出来的血案：occ 恒 30px、ctx 只有 3px）。div 按内容自然撑开。
		const btn = document.createElement("div");
		btn.className = "vc-dpr-occ";
		btn.setAttribute("role", "button");
		btn.setAttribute("tabindex", "0");
		btn.setAttribute("title", "跳到原文这一处（精确到行·列）");

		const head = btn.createSpan({ cls: "vc-dpr-occ-head" });
		// 固定序号：相邻几行的重复几乎一样，回执要说清「第几条」
		head.createSpan({ cls: "vc-dpr-occ-idx", text: String(index + 1) });
		const jumped = head.createSpan({ cls: "vc-dpr-occ-jumped", text: "当前位置" });
		jumped.setAttribute("aria-hidden", "true");
		head.createSpan({ cls: "vc-dpr-occ-pos", text: this.posLabel(o) });
		head.createSpan({ cls: "vc-dpr-occ-len", text: `${o.raw.length} 字` });
		// 原文长度 − 归一化长度 = 被规则忽略掉的字符数（标点 / 空白 / 全半角 / 大小写）。
		// 这既解释了「为什么两处原文不逐字相同却算重复」，也让"两处差在哪"一眼可查。
		const ignored = o.raw.length - group.normText.length;
		if (ignored > 0) head.createSpan({ cls: "vc-dpr-occ-len", text: `忽略 ${ignored} 字` });

		const before = this.content.slice(Math.max(0, o.from - CTX_CHARS), o.from);
		const after = this.content.slice(o.to, Math.min(this.content.length, o.to + CTX_CHARS));
		const body = o.raw.replace(/\s+/g, " ");

		const ctx = btn.createSpan({ cls: "vc-dpr-occ-ctx" });
		if (before) ctx.createSpan({ cls: "vc-dpr-occ-side", text: `…${before}` });
		ctx.createSpan({
			cls: "vc-dpr-occ-body",
			text: body.length > BODY_PREVIEW ? `${body.slice(0, BODY_PREVIEW)}…` : body,
		});
		if (after) ctx.createSpan({ cls: "vc-dpr-occ-side", text: `${after}…` });

		// 「删除这处」：只删用户点的这一处、同组其余保留。
		// 与组内「去重」的区别：去重 = 保留第一处、删掉其余全部；这里只动一处。
		const del = btn.createEl("button", { cls: "vc-dpr-occ-del", text: "删除这处" });
		del.setAttribute(
			"title",
			`删除 ${this.posLabel(o)} 处的重复内容，其余出现保持不变（改完可用 Ctrl / Cmd + Z 撤销）`,
		);
		// 整行本身可点（跳到该处）→ 必须拦冒泡，否则点「删除这处」会同时触发跳转
		del.addEventListener("click", (e) => {
			e.preventDefault();
			e.stopPropagation();
			this.deleteOccurrence(o);
		});
		// 同理拦键盘：整行是 div[role=button]，Enter 会冒泡上来（血案：一次 Enter 触发两个动作）
		del.addEventListener("keydown", (e: KeyboardEvent) => {
			if (e.key === "Enter" || e.key === " ") e.stopPropagation();
		});

		btn.addEventListener("click", () => {
			void this.jumpTo(o);
			this.markCurrentOcc(btn);
		});
		// div 不会自带按钮的键盘行为，必须自己补（否则键盘用户点不开）
		btn.addEventListener("keydown", (e: KeyboardEvent) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				void this.jumpTo(o);
				this.markCurrentOcc(btn);
			}
		});
		return btn;
	}

	/** 目标行序号与同色的对应文案（列表色条 ↔ 编辑器高亮调色板依次对应）。 */
	private toneLabel(idx: number): string {
		const names = ["紫", "青", "粉", "绿"];
		return names[idx % 4];
	}

	/** 跨行片段取其最长单行子串（换行会被「待查片段」归一成空格而失配，见方案文档 §四）。 */
	private pickTextOf(group: DupGroup): string {
		return group.occurrences[0].pickText ?? "";
	}

	private async addOne(text: string, btn?: HTMLButtonElement): Promise<void> {
		const t = text.trim();
		if (!t) {
			new Notice("这段碎片太短（跨行且没有可用单行部分），没能加入清单");
			return;
		}
		const path = this.activeMarkdown()?.path;
		const r = await this.plugin.addSavedPhrase(t, { sourcePath: path });
		if (!r.ok) {
			new Notice(`更好的仓库：${r.reason ?? "保存失败"}`);
			this.markAdded(btn);
			return;
		}
		new Notice(r.truncated ? "已加入待查片段（超长部分已截断到 500 字）" : "已加入待查片段");
		this.markAdded(btn);
	}

	private markAdded(btn?: HTMLButtonElement): void {
		if (!btn) return;
		btn.disabled = true;
		btn.setText("已在清单");
		btn.addClass("is-done");
	}

	/** 全部加入：把本文所有重复片段一次性写进「待查片段」清单。 */
	private async addAll(): Promise<void> {
		if (this.busy) return;
		const groups = this.result?.groups ?? [];
		if (!groups.length) {
			new Notice("没有可加入的重复片段");
			return;
		}
		this.busy = true;
		const btn = this.headEl?.querySelector<HTMLButtonElement>(".vc-dpr-addall");
		const orig = btn?.textContent ?? "全部加入";
		if (btn) {
			btn.disabled = true;
			btn.setText("加入中…");
		}
		const path = this.activeMarkdown()?.path;
		let ok = 0;
		let dup = 0;
		let failed = 0;
		try {
			for (const g of groups) {
				const t = this.pickTextOf(g).trim();
				if (!t) {
					failed++;
					continue;
				}
				const r = await this.plugin.addSavedPhrase(t, { sourcePath: path });
				if (r.ok) ok++;
				else dup++;
			}
			new Notice(
				`已加入 ${ok} 条待查片段${dup ? `，${dup} 条已在清单` : ""}${failed ? `，${failed} 条太短未加入` : ""}`,
			);
			this.refreshAddButtons();
		} finally {
			this.busy = false;
			if (btn) {
				btn.disabled = false;
				btn.setText(orig);
			}
		}
	}

	/** 批量加入后把逐条按钮同步成「已在清单」。 */
	private refreshAddButtons(): void {
		const groups = this.result?.groups ?? [];
		const rows = Array.from(this.contentEl.querySelectorAll<HTMLElement>(".vc-dpr-row"));
		rows.forEach((row, i) => {
			const g = groups[i];
			if (!g) return;
			if (!this.plugin.hasSavedPhrase(this.pickTextOf(g))) return;
			this.markAdded(row.querySelector<HTMLButtonElement>(".vc-dpr-add") ?? undefined);
		});
	}

	/** 追查：打开高级搜索并以「片段模式」检索该文本（命中 ≥2 即全库重复）。 */
	private async chase(text: string): Promise<void> {
		const t = text.trim();
		if (!t) {
			new Notice("这段碎片太短（跨行且没有可用单行部分），无法追查");
			return;
		}
		try {
			await this.plugin.activateView(AI_SEARCH_VIEW_TYPE);
		} catch (e) {
		  /* 打开失败时下面再兜底找一次 */
		  swallow('views/doc-dup-view:silent', e)
		}
		const run = (): boolean => {
			const leaf = this.app.workspace.getLeavesOfType(AI_SEARCH_VIEW_TYPE)[0];
			const v = leaf?.view as unknown as { runPhrase?: (s: string) => void } | undefined;
			if (!v?.runPhrase) return false;
			v.runPhrase(t);
			return true;
		};
		if (!run()) {
			// 视图刚创建，下一帧再试一次
			window.setTimeout(() => {
				if (!run()) new Notice("高级搜索视图未就绪，请先在功能菜单里打开它");
			}, 80);
		}
	}

	/** 取一组「完全相同」重复片段的可搜索文本（按需读源文件原文，截断到预览长度）。 */
	private async fragGroupText(g: FragGroup): Promise<string> {
		return (await this.plugin.fragIndex?.previewFor(g)) ?? "";
	}

	// ───────────── 忽略 / 去重（本文唯一会改动正文的动作） ─────────────

	/** 手动忽略一组：按归一化文本指纹记住，列表与编辑器高亮同时生效。 */
	private async ignoreGroup(group: DupGroup): Promise<void> {
		await this.plugin.docDup.ignoreGroup(group);
		new Notice("已忽略这一组重复片段（可在「设置 → 重复片段」里清空）");
		this.render();
	}

	/** 恢复显示被忽略的全部重复片段。 */
	private async restoreIgnored(): Promise<void> {
		this.plugin.settings.docDupIgnored = [];
		await this.plugin.saveSettings();
		this.plugin.docDup.scheduleActive();
		new Notice("已恢复显示全部重复片段");
		this.render();
	}

	/** 当前文档的编辑器；阅读模式访问 md.editor 会抛（血案口径同 jumpTo），拿不到返回 null。 */
	private activeEditor(): Editor | null {
		const md = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!md || md.file?.path !== this.activeMarkdown()?.path) return null;
		try {
			return md.getMode() === "preview" ? null : md.editor;
		} catch {
			return null;
		}
	}

	/**
	 * 去重：保留每组第一处、删除其余各处。
	 * 传 group 只处理这一组（组内「去重」），否则处理本文全部组（头部「一键去重」）。
	 * 会改动正文 → 一律先弹确认框；确认后**从后往前**替换，避免前面一删、后面 offset 全错位。
	 */
	private dedupe(only?: DupGroup): void {
		const editor = this.activeEditor();
		if (!editor) {
			new Notice("请在「编辑模式」下使用去重：阅读模式没有编辑器，无法安全改动正文");
			return;
		}
		const content = editor.getValue();
		const groups = only ? [only] : (this.result?.groups ?? []);
		const ranges: DedupeRange[] = [];
		const plan: DocDupDedupePlan = { keep: [], removes: [], chars: 0, mixedRaw: false };
		for (const g of groups) {
			const rs = planDedupeRanges(content, g.occurrences, 0);
			if (!rs.length) continue;
			ranges.push(...rs);
			plan.keep.push(this.posLabel(g.occurrences[0]));
			for (const r of rs) plan.removes.push({ label: this.rangeLabel(r), chars: r.to - r.from });
			plan.chars += dedupeChars(rs);
			const lens = g.occurrences.map((o) => o.raw.length);
			if (Math.min(...lens) !== Math.max(...lens)) plan.mixedRaw = true;
		}
		if (!ranges.length) {
			new Notice("没有可删除的重复（每组只剩一处）");
			return;
		}
		new DocDupDedupeModal(this.app, plan, () => this.applyDedupe(editor, ranges, content)).open();
	}

	/** 删除区间的短标签：整行删除标「整行」，否则标「行:列」。 */
	private rangeLabel(r: DedupeRange): string {
		return r.wholeLine ? `L${r.line}（整行）` : `L${r.line}:${this.colOf(r.from)}`;
	}

	private applyDedupe(editor: Editor, ranges: DedupeRange[], expected: string): void {
		// 确认期间正文若被改动（同步 / 别的插件），区间即失效 —— 宁可取消也不能删错地方
		if (editor.getValue() !== expected) {
			new Notice("正文在确认期间被改动，已取消删除，请重试");
			return;
		}
		const sorted = [...ranges].sort((a, b) => b.from - a.from);
		for (const r of sorted) {
			editor.replaceRange("", editor.offsetToPos(r.from), editor.offsetToPos(r.to));
		}
		// 删完**定位到最靠前的删除点**（那里正是保留处的末尾 / 下一段内容），并闪一下高亮。
		// 用户 2026-10-13：删除后「刷新并回到文档顶部，很难找到删除了哪里」。
		const anchor = sorted[sorted.length - 1];
		this.locateAfterEdit(editor, anchor.from);
		new Notice(`已删除 ${sorted.length} 处重复（每组保留第一处），可用 Ctrl / Cmd + Z 撤销`);
	}

	/**
	 * 删除 / 替换后的定位三连：光标落到 anchor（offset）→ 滚进视野 → 黄底闪 1.6s。
	 * 与侧栏的 scrollTop 保留（render 开头）合起来，覆盖「文档回顶」与「侧栏回顶」两种丢位置。
	 */
	private locateAfterEdit(editor: Editor, offset: number): void {
		try {
			const len = editor.getValue().length;
			const at = Math.max(0, Math.min(offset, len));
			const pos = editor.offsetToPos(at);
			editor.setCursor(pos);
			editor.scrollIntoView({ from: pos, to: pos }, true);
			const end = Math.min(len, at + 24);
			if (end > at) {
				// Obsidian 公共类型没有暴露 Editor.markText（运行时确有，CM6 包装层自带）——
				// 与 jumpToHit 的 editor 断言同一口径：拿不到就只定位、不闪高亮。
				const withMark = editor as unknown as {
					markText?: (
						from: EditorPosition,
						to: EditorPosition,
						opts: { className: string },
					) => { clear(): void };
				};
				const mark = withMark.markText?.(pos, editor.offsetToPos(end), { className: "vc-dpr-flash" });
				if (mark) window.setTimeout(() => mark.clear(), 1600);
			}
		} catch (e) {
		  /* 定位失败不影响删除本身 */
		  swallow('views/doc-dup-view:silent', e)
		}
	}

	/**
	 * 整行是否被这一处重复**占满**：占满时删正文片段会留下一个空行，
	 * 所以要把范围扩到行尾（并连带换行符），否则文档里多出一堆空行。
	 * 纯函数，便于单测。
	 */
	private wholeLineAfter(startsAtCol1: boolean, restOfLine: string): boolean {
		return startsAtCol1 && !restOfLine.trim();
	}

	/**
	 * 删除**这一处**重复内容（保留同组其余出现）。
	 * 复用「去重」那套：同一个确认框（`DocDupDedupeModal`）+ `editor.replaceRange`（可 Ctrl+Z 撤销），
	 * 不新造一套删除通道 —— 免得出现「有的能撤销、有的不能」。
	 * 阅读模式没有编辑器（`activeEditor()` 为 null）→ 明确提示，不做静默失败。
	 */
	private deleteOccurrence(o: DupOccurrence): void {
		const editor = this.activeEditor();
		if (!editor) {
			new Notice("请在「编辑模式」下删除：阅读模式没有编辑器，无法安全改动正文");
			return;
		}
		const content = editor.getValue();
		// 这一处可能已被改动（用户自己编辑 / 同步 / 别的插件）→ 对不上就宁可不删
		if (content.slice(o.from, o.to) !== o.raw) {
			new Notice("这一处的正文已变化，请重新点一次");
			return;
		}
		const chars = o.to - o.from;
		const plan: DocDupDedupePlan = {
			keep: [],
			removes: [{ label: this.posLabel(o), chars }],
			chars,
			mixedRaw: false,
		};
		new DocDupDedupeModal(this.app, plan, () => this.applyDeleteOne(editor, o, content)).open();
	}

	/** 确认后真正执行删除；确认期间正文被改则取消（同「去重」的血马口径）。 */
	private applyDeleteOne(editor: Editor, o: DupOccurrence, expected: string): void {
		if (editor.getValue() !== expected) {
			new Notice("正文在确认期间被改动，已取消删除，请重试");
			return;
		}
		let to = o.to;
		if (!o.multiLine) {
			const line = editor.getLine(o.line - 1) ?? "";
			const startCol = this.colOf(o.from);
			const rest = line.slice(startCol - 1 + (o.to - o.from));
			if (this.wholeLineAfter(startCol === 1, rest) && o.line < editor.lineCount()) {
				to = o.to + 1; // 连同换行符一起删，避免留下空行
			}
		}
		editor.replaceRange("", editor.offsetToPos(o.from), editor.offsetToPos(to));
		this.locateAfterEdit(editor, o.from);
		new Notice(`已删除 ${this.posLabel(o)} 这一处重复内容，可用 Ctrl / Cmd + Z 撤销`);
	}

	/**
	 * 跳到原文的**精确位置**（行 + 列）。
	 * 血案口径（同高级搜索）：**阅读模式没有 editor**，真机访问 `view.editor` 会抛异常，
	 * 必须走 `leaf.setEphemeralState({line, ch, scroll})`；编辑模式才用 editor.setCursor。
	 */
	/** 跳转后留下持续的「当前位置」锚点，另给 2s 闪烁强调；再跳别处时自动转移。 */
	private markCurrentOcc(el: HTMLElement): void {
		this.currentOccEl?.removeClass("is-current");
		this.currentOccEl = el;
		el.addClass("is-current", "is-jumped");
		window.setTimeout(() => el.removeClass("is-jumped"), 2000);
	}

	private async jumpTo(o: DupOccurrence): Promise<void> {
		const file = this.activeMarkdown();
		if (!file) return;
		const line = o.line - 1;
		const ch = this.colOf(o.from) - 1;
		try {
			await this.app.workspace.openLinkText(file.path, "/", false);
			const md = this.app.workspace.getActiveViewOfType(MarkdownView);
			if (!md) return;
			if (md.getMode() === "preview") {
				md.leaf.setEphemeralState({ line, ch, scroll: true });
				return;
			}
			const pos = { line, ch };
			md.editor.setCursor(pos);
			// 2026-12-01：相邻几行的重复片段，光标挪过去几乎看不出区别 →
			// 短暂选中整段做可视锚点（2s 后交还光标给用户，不干扰后续编辑）。
			const endCh = Math.min(ch + o.raw.length, md.editor.getLine(line).length);
			md.editor.setSelection(pos, { line, ch: endCh });
			md.editor.scrollIntoView({ from: pos, to: { line, ch: endCh } }, true);
		} catch (e) {
		  /* 定位失败不影响其它功能 */
		  swallow('views/doc-dup-view:silent', e)
		}
	}
}

// 跨文档基准区块要用到管理器（放文件末尾：import 声明在模块顶层任何位置都合法，
// 免得为了加一行 import 去动整块 import 区、与其他人的改动搅在一起）
import { notifyFragBadge } from "../ui/fragment-badge";
import type { FragmentIndexManager } from "../ui/fragment-index";
import type { FragGroup, FragLoc } from "../core/fragment-index";
import { getCrossDoc } from "../ui/cross-doc";
