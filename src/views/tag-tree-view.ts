// 标签树浏览器：左侧栏，按标签（而非文件夹路径）组织，常见笔记软件标签树风格
// （纯文字 + 缩进连接线 + 等级前缀 #1/#2…；标签名用哈希低饱和色文字区分，无彩色书脊）。
// 标签节点展示主计数「独有/全部」(如 1/28)：
//   独有(closure)=该标签分支内所有文件中，「全部标签都局限在本分支内」的文件数（封闭/不跨分支共享）；
//   全部(total)=该标签及后代标签的文件去重并集总数。
// 展开后首个子项为「本标签直接」文件组，其后才是子标签。
// 顶部可折叠汇总卡显示 实际文件数/标签出现次数(含重复) 及净变动排行。

import { ItemView, WorkspaceLeaf, setIcon, TFile, Menu } from "obsidian";
import type VaultChangelog from "../main";
import { logError } from "../ui/error-log-panel";
import type { FileVersion, FileHistory } from "../models";
import { getNoteTags, getNoteWordCount, getReadingStatus, isOverdue, getReadingDates } from "../reading-status";
import { fmtCount, buildCard } from "../ui/components";
import { isMobile } from "../ui/responsive";
import { buildEmptyState } from "../ui/empty-state";
import { promptText, runBulkAction } from "../ui/prop-bulk-actions";
import { buildLocalGraph, buildInboundIndex, type RelNode } from "../core/local-graph";
import {
	buildKeywordNeighbors,
	buildNeighborSections,
	buildCochangeNeighbors,
	type NeighborItem,
} from "../core/doc-neighborhood-build";
import { buildHeaderCard } from "../ui/header-card";
import { expandCollapseButtons } from "../ui/expand-collapse";
import { isHeadCollapsed, setHeadCollapsed } from "../ui/head-collapse";
import { swallow } from '../core/swallow'

export const TAG_TREE_VIEW_TYPE = "vault-changelog-tag-tree";

/** 文件在某一标签下的挂接信息（文档行数据）。 */
interface TagFileHit {
	path: string;
	basename: string;
	/** 最新版本的 ref（如 v3），用于文档第2行版本标识。 */
	ref?: string;
	/** 最新版本的单调递增序号（第几次改动），用于文档第2行「Vn」标识。 */
	versionNo?: number;
	/** 最新版本时间戳 ISO；首个版本（无上一版本）不显示日期。 */
	timestamp?: string;
	/** 总字数（最新版本 words，兜底 frontmatter/字节估算）。 */
	words: number;
	/** 净变动字数（带符号，最新版本 netWords，无历史则 0）。 */
	net: number;
	/** 是否该文件当前版本的「首个版本」（无 prevTimestamp 即为基线）。 */
	isFirst: boolean;
}

/** 单分支直接子标签上限：超过则默认折叠 + 懒渲染，防止「少数根关键词 + 海量子值」把标签树坍缩成稀疏大分支。 */
const TAG_BRANCH_CAP = 50;

/** 标签树节点（嵌套展示；count/closure/words/net 为该节点自身直接归属统计）。 */
interface TagNode {
	name: string; // 当前层级短名（如 c）
	full: string; // 完整标签（如 a/b/c，不含前导 #）
	children: Map<string, TagNode>;
	/** 直接归属本标签（不含子标签）的文件命中。 */
	files: TagFileHit[];
	/** 该节点下所有后代标签的并集文件数（专属 + 子标签带来）。 */
	total: number;
	/** 直接归属且不含任何子标签的文件数（独有，仅本标签）。 */
	exclusive: number;
	/** 封闭度：该分支(total)内，所有标签都局限在本分支内的文件数（不跨其他顶级/兄弟分支共享）。 */
	closure: number;
	/** 直接归属文件的总字数合计。 */
	words: number;
	/** 直接归属文件的净变动字数合计（带符号）。 */
	net: number;
	/** 该标签下所有文件的最新版本时间戳（用于「时间」排序；无则为空串）。 */
	lastTs: string;
}

/** 把扁平标签列表按「/」折叠成树。 */
function buildTagTree(tags: Set<string>): TagNode[] {
	const roots = new Map<string, TagNode>();
	for (const t of tags) {
		// 每层 trim，避免 "#a / b" 因空格裂成 "a " 与 "b" 两个不匹配分支
		const parts = t.replace(/^#/, "").split("/").map((p) => p.trim()).filter(Boolean);
		let level = roots;
		let acc = "";
		for (const p of parts) {
			acc = acc ? acc + "/" + p : p;
			let node = level.get(p);
			if (!node) {
				node = {
					name: p,
					full: acc,
					children: new Map(),
					files: [],
					total: 0,
					exclusive: 0,
					closure: 0,
					words: 0,
					net: 0,
					lastTs: "",
				};
				level.set(p, node);
			}
			level = node.children;
		}
	}
	const toArr = (m: Map<string, TagNode>): TagNode[] =>
		Array.from(m.values()).sort((a, b) => a.name.localeCompare(b.name));
	return toArr(roots);
}

/** 稳定色相：由标签完整路径哈希，保证同一标签颜色不变。 */
function tagHue(full: string): number {
	let h = 0;
	for (let i = 0; i < full.length; i++) {
		h = (h * 31 + full.charCodeAt(i)) >>> 0;
	}
	return h % 360;
}

/** 低饱和彩虹文件夹色（稳定哈希色相，由标签完整路径决定，重渲染/排序不跳色）。 */
function tagColor(node: TagNode, _siblingIndex: number, alpha = 1): string {
	const segs = node.full.split("/");
	const depth = segs.length; // 1=顶层
	// 色相仅由标签完整路径哈希决定（同标签恒同色）；亮度随层级微升强化嵌套层次。
	const hue = tagHue(node.full);
	const light = Math.min(70, 52 + (depth - 1) * 4);
	return `hsl(${hue} 45% ${light}% / ${alpha})`;
}

/** 历史派生的最薄字段（仅树渲染所需），用于 TTL 缓存，避免持有整份历史占用内存。 */
interface SlimHist {
	words: number;
	net: number;
	ref?: string;
	versionNo?: number;
	timestamp?: string;
	isFirst: boolean;
}

/** 从整份历史提取标签树渲染所需的派生字段（最新版本口径，与历史来源无关）。 */
function slimFromHistory(h: FileHistory): SlimHist {
	const asc = [...h.versions].sort((a, b) =>
		(a.timestamp ?? "").localeCompare(b.timestamp ?? ""),
	);
	const latest = asc[asc.length - 1];
	const baseline = asc[0];
	if (!latest) {
		return { words: 0, net: 0, isFirst: true };
	}
	return {
		words: typeof latest.words === "number" ? latest.words : 0,
		net: (latest.addedLines ?? 0) - (latest.removedLines ?? 0),
		ref: latest.ref,
		versionNo: latest.versionNo,
		timestamp: latest.timestamp,
		isFirst: latest.timestamp === baseline?.timestamp,
	};
}

/** 转义 CSS 属性选择器里的值（标签全名可能含特殊字符）。 */
function cssEscape(s: string): string {
	return s.replace(/["\\]/g, "\\$&");
}

/**
 * VC-16（2026-11-14）：折叠全部要收进集合的键。
 * 抽成纯函数是为了可测 —— 旧护栏只断言「源码里有 __untagged__」，
 * 真出错（漏收某一层或漏掉无标签组）时测试照样绿。
 */
export function collectCollapseKeys(roots: TagNode[]): Set<string> {
	const out = new Set<string>();
	const walk = (nodes: TagNode[]): void => {
		for (const n of nodes) {
			if (n.children.size > 0 || n.files.length > 0) {
				out.add(n.full);
				walk(Array.from(n.children.values()));
			}
		}
	};
	walk(roots);
	// 「无标签」也是一组，折叠全部必须把它一起收进同一状态。
	out.add("__untagged__");
	return out;
}

export class TagTreeView extends ItemView {
	plugin: VaultChangelog;
	private unsub: (() => void) | null = null;
	private rootEl: HTMLElement | null = null; // 稳定的根容器（避免依赖 containerEl.children[1]）
	private collapsed = new Set<string>(); // 已折叠的标签 full 路径（用户显式）
	private expandedBig = new Set<string>(); // 超大分支被用户显式展开后覆盖自动折叠

	/** 单分支直接子标签上限（设置项 tagTreeBranchCap，缺省 50）：超则默认折叠 + 懒渲染。 */
	private get branchCap(): number {
		const v = this.plugin.settings.tagTreeBranchCap;
		return typeof v === "number" && v > 0 ? v : TAG_BRANCH_CAP;
	}
	/** 专属命名空间根（设置项 tagTreeSkipRoots）：这些根只作命名空间，渲染时跳过、从二级展示。 */
	private get skipRoots(): Set<string> {
		const list = this.plugin.settings.tagTreeSkipRoots;
		return new Set(Array.isArray(list) ? list.map((s) => s.trim()).filter(Boolean) : []);
	}
	/** 跳过命名空间根：把二级（领域/子值）提升为顶层展示，防单一根 + 海量子值坍缩成稀疏大分支。 */
	private flattenSkipRoots(roots: TagNode[]): TagNode[] {
		const skip = this.skipRoots;
		if (!skip.size) return roots;
		const out: TagNode[] = [];
		for (const r of roots) {
			if (skip.has(r.name) && r.files.length === 0 && r.children.size > 0) {
				out.push(...Array.from(r.children.values()));
			} else {
				out.push(r);
			}
		}
		return out;
	}
	/** 完全忽略的标签根（设置项 tagTreeIgnoreTags，缺省 高亮块）：这些根及其全部子孙从树中剔除，使文档标签与高亮块等专属插件标签分开。优先级高于 skipRoots。 */
	private filterIgnoreRoots(roots: TagNode[]): TagNode[] {
		const ignore = new Set(
			(this.plugin.settings.tagTreeIgnoreTags ?? []).map((s) => s.trim()).filter(Boolean),
		);
		if (!ignore.size) return roots;
		return roots.filter((r) => !ignore.has(r.name));
	}
	private filterText = ""; // 文件名/标签搜索关键字（小写）
	private searchEl: HTMLInputElement | null = null; // 搜索框引用（供点击标签聚焦）
	private sortMode: "count" | "time" = "count"; // 数量 / 时间 排序
	private renderTimer: number | null = null; // 防抖定时器
	private closed = false; // 视图关闭标志：防止 onClose 后定时器仍写入已卸载 DOM
	private netAbsMax = 1; // 净变动全局极值（供进度条占比），render 时刷新
	private actualFiles = 0; // 去重实际文件数（至少挂1个标签的笔记）
	private tagOccurrences = 0; // 文件在所有标签下出现次数总和（含重复，跨标签共享计多次）
	private untagged: TagFileHit[] = []; // 无标签文件命中列表（底部独立展示）
	private fileTagsCache: Map<string, string[]> = new Map(); // 文件→标签缓存（renderFiles 第三行用）
	private rendering = false; // 渲染进行中标志：防止并行 doRender 互相覆盖 DOM（竞态导致丢标签）
	private pendingRefresh = false; // 渲染进行中又来刷新：当前渲染结束后补一次
	// 输入指纹：广播来了先比对，没变就不碰 DOM（修「放着不动也闪烁」，01-5）
	private lastSig: string | null = null;
	private forceNext = true; // 用户操作路径强制重画，跳过指纹比对
	private histCache = new Map<string, { t: number; v: SlimHist }>(); // 历史派生字段 TTL 缓存
	private readonly HIST_TTL = 30000; // 30s：侧栏视图可接受短暂陈旧，换取大幅减少 git 子进程

	// ── 聚焦当前文件模式 ──
	// 只显示「当前笔记的标签 + 每个标签下同标签的其它笔记」，与全库标签树互斥切换。
	private focusMode = false; // 跨重渲染保留（类比 collapsed / sortMode）
	private pinnedPath: string | null = null; // 锁定后的笔记路径；非空则不再跟随活动文件
	private expandedFocus: Set<string> = new Set(); // 聚焦模式下点了「展开全部 N 篇」的标签
	// 聚焦模式下收起的标签。key 带 `focus:` 前缀，与树模式的折叠状态隔离，
	// 避免同名标签在两套视图间互相干扰（树里收起过 → 聚焦里也莫名收起）。
	private collapsedFocus: Set<string> = new Set();
	private fullToNode: Map<string, TagNode> = new Map(); // 标签 full → 节点（聚焦模式反查同标签笔记）
	// ── 聚焦模式：局部关系（出链 / 反链，2 跳可展开）──
	private inboundCache: Map<string, string[]> | null = null; // 入链索引缓存：metadataCache 'resolved'/'deleted' 时置空，下次访问惰性重建
	private expandedRel: Set<string> = new Set(); // 已展开的笔记路径（展示其下一跳）

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
		// VC-16：标签树折叠态与「无标签」共用一套落盘状态，重开视图仍保持。
		this.collapsed = new Set(plugin.settings.tagTreeCollapsedKeys ?? []);
	}

	private persistCollapsed(): void {
		this.plugin.settings.tagTreeCollapsedKeys = [...this.collapsed];
		void this.plugin.saveSettings();
	}

	private setTagCollapsed(key: string, on: boolean): void {
		if (on) this.collapsed.add(key);
		else this.collapsed.delete(key);
		this.persistCollapsed();
	}

	getViewType(): string {
		return TAG_TREE_VIEW_TYPE;
	}
	getDisplayText(): string {
		return "标签树浏览器";
	}
	getIcon(): string {
		return "list-tree";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		// 关键：让 Obsidian 的 ItemView 容器成为「定位 + flex 列」容器，
		// 我们唯一的子元素 .vc-tag-tree 才能用 flex:1 / absolute:inset:0 真正铺满整个叶子高度。
		// 否则 containerEl 默认不是 flex 且无确定高度，根容器会被压成内容高度，
		// 表现为「上半部分空白 / 内容挤在下半部 / 居中」等布局 bug。
		this.containerEl.style.setProperty("display", "flex");
		this.containerEl.style.setProperty("flex-direction", "column");
		this.containerEl.style.setProperty("position", "relative");
		this.containerEl.style.setProperty("overflow", "hidden");
		this.rootEl = this.containerEl.createDiv({ cls: "vc-tag-tree" });
		this.unsub = this.plugin.store.subscribe(() => this.refresh());
		this.registerEvent(
			this.app.vault.on("rename", () => this.plugin.store.refresh()),
		);
		// metadataCache.changed 在 Obsidian 后台（缓存重载/图谱/其它插件读取）也会被频繁触发，
		// 若每条都 store.refresh() 会经 emit 放大到所有订阅视图全量重建，导致「放着不动也卡」。
		// 去抖合并：1s 内只响应一次，文件真实增删改（vault.on）已另由 main.ts 触发 store.refresh，不丢失。
		let mcTimer: number | null = null;
		this.registerEvent(
			this.app.metadataCache.on("changed", () => {
				if (mcTimer !== null) return;
				mcTimer = window.setTimeout(() => {
					mcTimer = null;
					this.plugin.store.refresh();
				}, 1000);
			}),
		);
		// 入链索引随链接图变化失效：resolved=文件元数据完成（含重命名后重解）、deleted=笔记被删。
		// 仅置空（O(1)），真正全库反转推迟到下次 inboundIndex() 访问——避免高频事件里跑重建。
		const inv = (): void => { this.inboundCache = null; };
		this.registerEvent(this.app.metadataCache.on("resolved", inv));
		this.registerEvent(this.app.metadataCache.on("deleted", inv));
		// 聚焦模式下跟随当前笔记：切换笔记即刷新（已锁定时不动）。
		// refresh() 自带 220ms 防抖，连续切标签页不会抖。
		this.registerEvent(
			this.app.workspace.on("active-file-change" as any, () => {
				if (this.focusMode && !this.pinnedPath) this.refresh();
			}),
		);
		this.refresh();
	}

	async onClose(): Promise<void> {
		this.closed = true;
		this.unsub?.();
		this.unsub = null;
		if (this.renderTimer !== null) {
			clearTimeout(this.renderTimer);
			this.renderTimer = null;
		}
		this.rootEl = null;
	}

	private refresh(): void {
		const root = this.rootEl;
		if (!root) return;
		// 防抖：合并连续的搜索/排序/元数据变更触发的多次重算
		if (this.renderTimer !== null) {
			clearTimeout(this.renderTimer);
			this.renderTimer = null;
		}
		this.renderTimer = window.setTimeout(() => {
			this.renderTimer = null;
			// 渲染进行中：不并行起第二个 doRender（否则两个 render 互相 empty/append 丢数据），
			// 标记 pending，待当前渲染结束补一次即可。
			if (this.rendering) {
				this.pendingRefresh = true;
				return;
			}
			void this.doRender(root);
		}, 220);
	}

	/** 真正执行渲染（含加载提示）。单飞 + 索引保护。 */
	private async doRender(root: HTMLElement): Promise<void> {
		if (this.closed || !this.rootEl) return;
		// 索引重建中：metadataCache 处于半成品，此时渲染会漏标签 → 跳过并稍后重试
		// （由 finally 重新排程 refresh，待索引完成再渲染，避免临时丢数据）。
		try {
			const mc = this.app.metadataCache as unknown as { isIndexing?: () => boolean };
			if (mc.isIndexing && mc.isIndexing()) {
				this.pendingRefresh = true;
				return;
			}
		} catch (e) {
		  /* noop */
		  swallow('views/tag-tree-view:silent', e)
		}
		// ① 指纹比对：标签集合 + 影响渲染的视图状态都没变，就直接返回，不碰 DOM。
		//    store 广播与 metadataCache.changed 这两条自动路径都走这里，避免"没变化也整树重画"。
		const fileTags = this.collectTags();
		const sig = this.inputSignature(fileTags);
		const isFirstPaint = this.lastSig === null;
		if (!this.forceNext && sig === this.lastSig) return;
		this.forceNext = false;
		this.lastSig = sig;

		this.rendering = true;
		const scrollTop = root.scrollTop;
		try {
			// ② 离屏构建后一次性替换：不再 empty() 出空白帧（只有首次渲染显示"正在统计…"）。
			const host = root.ownerDocument.createElement("div");
			if (isFirstPaint && root.isConnected) {
				root.empty();
				root.createDiv({ cls: "vc-tag-loading", text: "正在统计…" });
				await new Promise((r) => requestAnimationFrame(() => r(null)));
			}
			await this.render(host, fileTags);
			if (this.closed || !this.rootEl) return;
			root.replaceChildren(...Array.from(host.children));
			root.scrollTop = scrollTop;
		} finally {
			this.rendering = false;
			if (this.pendingRefresh) {
				this.pendingRefresh = false;
				this.refresh();
			}
		}
	}

	/** 廉价扫描：仅从 metadataCache 取每个 md 文件的标签（不碰后端历史）。 */
	private collectTags(): Map<string, string[]> {
		const out = new Map<string, string[]>();
		for (const file of this.app.vault.getMarkdownFiles()) {
			out.set(file.path, getNoteTags(this.app, file));
		}
		return out;
	}

	/** 渲染输入指纹：标签集合（含顺序）+ 会影响呈现的视图状态。 */
	private inputSignature(fileTags: Map<string, string[]>): string {
		const tags: string[] = [];
		for (const [p, t] of fileTags) tags.push(`${p}:${t.join(",")}`);
		return [
			tags.join(";"),
			this.filterText,
			this.sortMode,
			this.focusMode ? "1" : "0",
			this.pinnedPath ?? "",
			String(this.collapsed.size),
			String(this.expandedBig.size),
			String(this.branchCap),
			[...this.skipRoots].sort().join(","),
			[...(this.plugin.settings.tagTreeIgnoreTags ?? [])].sort().join(","),
		].join("|");
	}

	private async render(root: HTMLElement, preTags?: Map<string, string[]>): Promise<void> {
		if (this.closed) return; // 视图已关闭，放弃渲染，避免写入已卸载 DOM
		// 1. 全库文件 → 标签命中
		const files = this.app.vault.getMarkdownFiles();
		const tagUniverse = new Set<string>();
		const fileHits = new Map<string, TagFileHit[]>();
		const fileTags = preTags ?? new Map<string, string[]>(); // path -> 该文件标签（仅算一次，挂树阶段复用）
		this.fileTagsCache = fileTags;

		// 1a. 第一遍：仅取标签（来源 metadataCache，廉价、不碰后端历史）。
		//     同时收集「有标签的文件」路径，供后续按需拉历史（无标签文件 net 恒为 0，无需拉历史）。
		const taggedPaths: string[] = [];
		for (const [path, tags] of fileTags) {
			if (tags.length > 0) taggedPaths.push(path);
			for (const t of tags) tagUniverse.add(t);
		}

		// 1b. 批量取历史：仅对「有标签的文件」拉取，且走 TTL 缓存（派生最薄字段），
		//     避免大库每次刷新都上千次 git 子进程 → 卡顿。缓存命中(30s 内)直接复用。
		const histMap = new Map<string, SlimHist>();
		const src = this.plugin.changeSource;
		if (src?.getFileHistory) {
			const now = Date.now();
			const toFetch: string[] = [];
			for (const p of taggedPaths) {
				const c = this.histCache.get(p);
				if (c && now - c.t < this.HIST_TTL) histMap.set(p, c.v);
				else toFetch.push(p);
			}
			const CONCURRENCY = 16;
			for (let i = 0; i < toFetch.length; i += CONCURRENCY) {
				const slice = toFetch.slice(i, i + CONCURRENCY);
				const chunk = await Promise.all(
					slice.map((p) => src.getFileHistory(p).catch(() => null)),
				);
				for (let j = 0; j < slice.length; j++) {
					const h = chunk[j];
					if (h) {
						const v = slimFromHistory(h);
						this.histCache.set(slice[j], { t: now, v });
						histMap.set(slice[j], v);
					}
				}
				if (i + CONCURRENCY < toFetch.length) {
					await new Promise((r) => setTimeout(r, 0));
				}
			}
		}

		// 1c. 第二遍：构建每个文件在各标签下的命中（复用第一遍 tags，不再重复 getNoteTags）。
		for (const file of files) {
			const tags = fileTags.get(file.path) ?? [];
			// 字数：标签树展示「文件当前总字数」，优先用当前文件估算（frontmatter.words / 体积），
			// 不依赖后端历史字数（变动记录可能缺失导致父/子标签字数失真）。
			let words = getNoteWordCount(this.app, file);
			const slim = histMap.get(file.path);
			// 仅当历史有明确字数时才覆盖估算（避免历史 words=0 把当前字数抹成 0）
			if (slim && typeof slim.words === "number" && slim.words > 0) words = slim.words;
			const hits: TagFileHit[] = [];
			for (const t of tags) {
				hits.push({
					path: file.path,
					basename: file.basename,
					ref: slim?.ref,
					versionNo: slim?.versionNo,
					timestamp: slim?.timestamp,
					words,
					net: slim?.net ?? 0,
					isFirst: slim?.isFirst ?? true,
				});
			}
			fileHits.set(file.path, hits);
		}

		// 2. 构建标签树骨架
		const tree = buildTagTree(tagUniverse);
		this.allRoots = tree;

		// 3. 全标签 full → 节点 索引，便于按路径链挂接文件
		const fullToNode = new Map<string, TagNode>();
		const indexNodes = (nodes: TagNode[]) => {
			for (const n of nodes) {
				fullToNode.set(n.full, n);
				indexNodes(Array.from(n.children.values()));
			}
		};
		indexNodes(tree);
		this.fullToNode = fullToNode; // 聚焦模式按标签反查节点（取同标签笔记）

		// 4. 把文件命中挂到树：每个标签路径链（含全部祖先）累加；
		//    最具体节点挂文件 + 字数，祖先仅累加 total（在聚合阶段完成）。
		for (const file of files) {
			const tags = fileTags.get(file.path) ?? []; // 复用第一遍结果，不再重复 getNoteTags
			if (tags.length === 0) continue;
			const hits = fileHits.get(file.path);
			if (!hits) continue;
			// tags 与 hits 同序（均按同一 getNoteTags 结果构建），直接按下标配对，
			// 避免 hits[tags.indexOf(t)] 在两次调用返回顺序不一致时取到 undefined（M9）。
			for (let ti = 0; ti < tags.length; ti++) {
				const t = tags[ti];
				const node = fullToNode.get(t);
				if (!node) continue;
				// 完整路径链：a → a/b → a/b/c
				// 注意与 buildTagTree 保持一致：每层 trim，避免 "#a / b" 因空格
				// 导致 chain 的 acc 中间层级 miss 而断裂（文件挂不上 → 含子 N 却 files 空）。
				const chain: TagNode[] = [];
				const segs = t.split("/").map((s) => s.trim()).filter(Boolean);
				let acc = "";
				for (const s of segs) {
					acc = acc ? acc + "/" + s : s;
					const n = fullToNode.get(acc);
					if (n) chain.push(n);
				}
				// 最具体节点挂文件；祖先的 total 在聚合阶段统一累加
				const realHit = hits[ti];
				const leafNode = chain[chain.length - 1];
				leafNode.files.push(realHit);
				leafNode.words += realHit.words;
				leafNode.net += realHit.net;
				if (realHit.timestamp && realHit.timestamp > leafNode.lastTs) {
					leafNode.lastTs = realHit.timestamp;
				}
			}
		}

		// 4. 自底向上聚合 total/exclusive/words/net（递归含全部后代，不止直接子）。
		//    返回三者的「子树并集」：paths（文件并集）、words/net（去重后的字数合计），
		//    供父节点累加——这是父标签「含子字数」正确的来源。
		type AggResult = { paths: Set<string>; words: number; net: number };
		const aggregate = (nodes: TagNode[]): AggResult => {
			const allPaths = new Set<string>();
			let allWords = 0;
			let allNet = 0;
			for (const n of nodes) {
				const child = aggregate(Array.from(n.children.values()));
				const selfPaths = new Set(n.files.map((f) => f.path));
				// 子树文件并集：自身直接文件 + 所有后代（递归）文件
				const union = new Set<string>([...selfPaths, ...child.paths]);
				n.total = union.size;
				// exclusive：自身直接文件里不属于任何后代的（独有，仅本标签）
				const childOnly = new Set([...child.paths].filter((p) => !selfPaths.has(p)));
				n.exclusive = n.files.filter((f) => !childOnly.has(f.path)).length;
				// words/net：去重累加本节点直接文件 + 全部后代（递归）字数。
				// 用「全局已计路径集」保证同一文件跨多个子分支只算一次。
				const accounted = new Set<string>(child.paths); // 已被后代计入的文件路径
				let words = 0;
				let net = 0;
				for (const f of n.files) {
					if (accounted.has(f.path)) continue;
					accounted.add(f.path);
					words += f.words;
					net += f.net;
				}
				// 父标签字数 = 自身直接文件字数 + 后代合计字数
				words += child.words;
				net += child.net;
				n.words = words;
				n.net = net;
				for (const p of union) allPaths.add(p);
				allWords += words;
				allNet += net;
			}
			return { paths: allPaths, words: allWords, net: allNet };
		};
		aggregate(tree);

		// 4b. 跨分支「独有」重算：某节点的直接文件若同时出现在任何「同级兄弟
		// （及其整棵子树）」里，则不独有。例：文件B 同时挂在 #联邦/德国 与
		// #联邦/司法，则两国节点各自 exclusive 不含 B，只有仅出现在单分支的
		// 文件（如 A 只在德国）才计为独有。全部(total) 维持去重并集不变。
		// 预先计算每个节点的子树路径并集（每节点只算一次，避免 recomputeExclusive 里
		// 对每个文件都重复遍历整棵兄弟子树导致的 O(N²) 卡顿）。
		const subtreePaths = new Map<TagNode, Set<string>>();
		const fillSubtree = (nodes: TagNode[]) => {
			for (const n of nodes) {
				const s = new Set<string>(n.files.map((f) => f.path));
				for (const c of n.children.values()) {
					fillSubtree([c]);
					const cs = subtreePaths.get(c);
					if (cs) for (const p of cs) s.add(p);
				}
				subtreePaths.set(n, s);
			}
		};
		fillSubtree(tree);
		// 线性两遍法：先统计本层各兄弟子树路径并集的重叠计数，再据计数判定「独有」。
		const recomputeExclusive = (nodes: TagNode[]) => {
			const overlap = new Map<string, number>();
			for (const sib of nodes) {
				const sp = subtreePaths.get(sib);
				if (!sp) continue;
				for (const p of sp) overlap.set(p, (overlap.get(p) ?? 0) + 1);
			}
			for (const n of nodes) {
				// 独有 = 直接文件里「仅出现 1 次」（即只局限在单一兄弟分支内，无跨兄弟共享）
				n.exclusive = n.files.filter((f) => (overlap.get(f.path) ?? 0) <= 1).length;
				recomputeExclusive(Array.from(n.children.values()));
			}
		};
		recomputeExclusive(tree);

		// 4c. 封闭度(closure)重算：对每个标签节点，统计其 total 并集文件中，
		// 「所有标签都局限在本分支内」的文件数（即不跨到其他顶级/兄弟分支共享）。
		// 主计数显示 closure/total，直观反映该标签分支的"封闭程度 / 共享情况"。
		// 需要全局「文件→其全部标签集合」映射（fileTags），已在上面构建 fileHits 时可复用。
		const fileTagSets = new Map<string, Set<string>>(); // path → 该文件的全部标签 full 集合
		for (const [path, hits] of fileHits) {
			// 从 hits 反推标签：hits 是按 tags 顺序生成的，需要从 fullToNode 反查
			// 更简单：重新扫描 files 数组的 getNoteTags
			fileTagSets.set(path, new Set());
		}
		for (const file of files) {
			const tags = fileTags.get(file.path) ?? [];
			if (tags.length === 0) continue;
			const s = fileTagSets.get(file.path);
			if (s) for (const t of tags) s.add(t);
		}
		const computeClosure = (nodes: TagNode[]) => {
			for (const n of nodes) {
				const subPaths = subtreePaths.get(n); // 本分支全部文件路径并集 (= n.total 对应的集合)
			if (!subPaths) continue;
				let closed = 0;
				for (const p of subPaths) {
					const fTags = fileTagSets.get(p);
					if (!fTags) continue;
					// 检查该文件的每一个标签是否都以 n.full 为前缀（或就是 n.full 本身）
					let allInside = true;
					for (const ft of fTags) {
						// ft 形如 "联邦/德国"，n.full 形如 "联邦"
						// ft 在 n 分支内 ↔ ft === n.full || ft.startsWith(n.full + "/")
						if (ft !== n.full && !ft.startsWith(n.full + "/")) {
							allInside = false;
							break;
						}
					}
					if (allInside) closed++;
				}
				n.closure = closed;
				computeClosure(Array.from(n.children.values()));
			}
		};
		computeClosure(tree);

		// 无标签文件统计（底部「无标签」分组独立展示，不计入标签树总数）。
		// 直接复用 fileHits 中已算好的 words/net（与标签文件口径一致），避免重复取历史。
		this.untagged = [];
		for (const file of files) {
			const tags = fileTags.get(file.path) ?? [];
			if (tags.length === 0) {
				// 完整 TagFileHit 字段（含 basename/path/isFirst），供 renderFiles 排序与渲染。
				// 无标签文件无历史版本，ref/timestamp 留空即可。
				const hits = fileHits.get(file.path);
				const w = hits && hits.length ? hits[0].words : getNoteWordCount(this.app, file);
				const net = hits && hits.length ? hits[0].net : 0;
				this.untagged.push({
					path: file.path,
					basename: file.basename,
					ref: undefined,
					timestamp: undefined,
					words: w,
					net,
					isFirst: true,
				});
			}
		}

		// 计算净变动全局极值（供进度条按占比显示涨/缩幅度，零额外取数）
		let netMax = 0;
		let netMin = 0;
		const scanNet = (ns: TagNode[]) => {
			for (const n of ns) {
				if (n.net > netMax) netMax = n.net;
				if (n.net < netMin) netMin = n.net;
				scanNet(Array.from(n.children.values()));
			}
		};
		scanNet(tree);
		this.netAbsMax = Math.max(netMax, -netMin, 1);
		// 顶部汇总卡：实际文件数（去重）= 至少挂1个标签的笔记数（排除无标签的）；
		// 标签出现总次数（含重复）= 每个文件每挂一个标签计一次（跨标签共享被多次计入）。
		let actual = 0;
		for (const hits of fileHits.values()) if (hits.length > 0) actual++;
		this.actualFiles = actual;
		let occ = 0;
		const countOcc = (ns: TagNode[]) => {
			for (const n of ns) {
				occ += n.files.length;
				countOcc(Array.from(n.children.values()));
			}
		};
		countOcc(tree);
		this.tagOccurrences = occ;

		// 5. 渲染
		const filter = this.filterText.trim().toLowerCase();
		// 头部卡（2026-11-02）：卡头 + 卡体（搜索）；图例/聚焦说明挂在卡体里，与筛选同处
		const headBody = this.renderToolbar(root);
		// 聚焦模式：只渲染「当前笔记的标签 + 每个标签下的同标签笔记」，整棵树 DOM 不渲染
		// （DOM 更少，反而比全树渲染更省）。图例（独占/全部/✍/▲▼）与全局汇总卡都是
		// 「树口径」，聚焦下语义错位，故跳过、改由聚焦说明条交代。
		if (this.focusMode) {
			this.renderFocusHint(headBody);
			this.renderFocusBody(root, filter);
			return;
		}
		this.renderLegend(headBody);
		this.renderSummary(root, tree, fileHits);
		// 主体标签树整体包进卡片（统一 .vc-card 边界 + 标题栏），保留 .vc-tag-body 布局语义
		// R3-b（2026-11-25）：☰ 统一走 .view-content 之前的公共导航卡，卡头不再自渲染按钮。
		const treeCard = buildCard({
			icon: "tag",
			title: "标签树",
			content: document.createElement("div"),
		});
		const body = treeCard.querySelector(".vc-card-body") as HTMLElement;
		body.empty();
		body.addClass("vc-tag-body");
		root.appendChild(treeCard);
		this.renderTree(body, this.sortNodes(this.flattenSkipRoots(this.filterIgnoreRoots(tree))), filter);

		// 底部「无标签」分组：独立展示未挂任何标签的文件（不计入标签树总数）
		// 用 try 隔离：即便无标签分组渲染出错，也不影响上方标签树已渲染的内容。
		try {
			this.renderUntagged(body, filter);
		} catch (e) {
			logError("[VaultChangelog] renderUntagged 失败（已隔离，不影响标签树）", e instanceof Error ? e.message : String(e));
		}
	}

	/** 底部无标签分组：做成类似标签行（#0 等级前缀），展示数量/字数/净变动。 */
	private renderUntagged(body: HTMLElement, filter: string): void {
		const list = this.untagged;
		const shown = filter
			? list.filter((f) => f.basename.toLowerCase().includes(filter))
			: list;
		if (shown.length === 0) return;

		const totalWords = shown.reduce((s, f) => s + f.words, 0);
		const totalNet = shown.reduce((s, f) => s + f.net, 0);

		const row = body.createDiv({ cls: "vc-tag-row vc-tag-tag vc-tag-untagged" });
		row.dataset.tag = "__untagged__";
		const head = row.createDiv({ cls: "vc-tag-head" });
		head.appendChild(this.levelBadge(0, "无标签分组（层级 0）"));
		const label = head.createSpan({ cls: "vc-tag-name vc-tag-name-untagged" });
		label.textContent = "无标签";
		const count = head.createSpan({ cls: "vc-tag-count" });
		count.textContent = `${shown.length}`;
		count.setAttribute(
			"title",
			`无标签文件 ${shown.length} 篇（未挂任何标签）`,
		);

		const meta = row.createDiv({ cls: "vc-tag-meta" });
		const words = meta.createSpan({ cls: "vc-tag-words" });
		setIcon(words.createSpan({ cls: "vc-tag-ico vc-ico--calm" }), "pen-line");
		words.createSpan({ text: fmtCount(totalWords) });
		const net = meta.createSpan({ cls: "vc-tag-net" + (totalNet >= 0 ? " vc-pos" : " vc-neg") });
		setIcon(net.createSpan({ cls: "vc-tag-ico" }), totalNet >= 0 ? "arrow-up" : "arrow-down");
		net.createSpan({ text: fmtCount(Math.abs(totalNet)) });
		net.setAttribute("title", "净变动：无标签文件合计净增/净减字数（红减绿增）");

		// 可折叠（默认折叠，避免无标签文件刷屏；点击整行展开/收起，与标签树一致）。
		const filesWrap = row.createDiv({ cls: "vc-tag-files" });
		const childWrap = filesWrap.createDiv({ cls: "vc-tag-children" });
		this.renderFiles(childWrap, { files: shown } as TagNode, filter);

		const isCol = this.collapsed.has("__untagged__");
		childWrap.style.display = isCol ? "none" : "";
		const toggle = row.createDiv({ cls: "vc-tag-toggle" });
		setIcon(toggle, isCol ? "chevron-right" : "chevron-down");
		row.setAttribute("role", "button");
		row.tabIndex = 0;
		row.setAttribute("aria-expanded", String(!isCol));
		row.setAttribute("aria-label", "无标签分组，点击折叠或展开");
		const toggleUntagged = (): void => {
			const nowCol = !this.collapsed.has("__untagged__");
			this.setTagCollapsed("__untagged__", nowCol);
			childWrap.style.display = nowCol ? "none" : "";
			row.setAttribute("aria-expanded", String(!nowCol));
			setIcon(toggle, nowCol ? "chevron-right" : "chevron-down");
		};
		row.addEventListener("click", (e) => {
			e.stopPropagation();
			toggleUntagged();
		});
		row.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				toggleUntagged();
			}
		});
	}

	/** 按当前排序模式对节点数组排序（同级比较）。 */
	private sortNodes(nodes: TagNode[]): TagNode[] {
		const arr = [...nodes];
		if (this.sortMode === "time") {
			arr.sort((a, b) => {
				if (a.lastTs !== b.lastTs) return a.lastTs < b.lastTs ? 1 : -1;
				return a.name.localeCompare(b.name);
			});
		} else {
			arr.sort((a, b) => {
				if (b.total !== a.total) return b.total - a.total;
				return a.name.localeCompare(b.name);
			});
		}
		return arr;
	}

	/**
	 * 顶部工具条 → 视图头部卡（2026-11-02 第二批）。返回卡体（图例要挂进去）。
	 *
	 * 以前是一行「搜索框 + 5 颗图标按钮」（折叠全部 / 展开全部 / 排序 / 聚焦 / 锁定），
	 * 视图**没有可见标题**（标题只挂在下方标签树卡上），而折叠/展开这类一年点不了几次的
	 * 按钮却常驻占位、把搜索框挤到 120px。现在：
	 *   · 卡头：标题 + 口径摘要 + 「聚焦 / 全库」直给（原先用户反馈"找不到"的那颗）+ 收起 + ⋯；
	 *   · ⋯ 里：折叠全部 / 展开全部 / 排序 / 锁定当前笔记（聚焦时）；
	 *   · 卡体：只剩搜索框。
	 */
	private renderToolbar(root: HTMLElement): HTMLElement {
		// 工具条内控件先拼在临时容器里，末尾整体搬进卡体（搜索框引用照旧）
		const bar = document.createElement("div");
		bar.className = "vc-tag-toolbar";

		// 折叠/展开：只维护 this.collapsed 集合，由 render() 统一重渲染，保证状态一致持久
		const collapseAll = (): void => {
			for (const key of collectCollapseKeys(this.allRoots)) this.collapsed.add(key);
			this.persistCollapsed();
			void this.doRender(this.rootEl!);
		};
		const expandAll = (): void => {
			this.collapsed.clear();
			this.persistCollapsed();
			// 同时把超大分支标记为已展开，否则它们会因自动折叠逻辑仍处于折叠态
			const markBig = (nodes: TagNode[]): void => {
				for (const n of nodes) {
					if (n.children.size > this.branchCap) this.expandedBig.add(n.full);
					markBig(Array.from(n.children.values()));
				}
			};
			markBig(this.allRoots);
			void this.doRender(this.rootEl!);
		};

		// 标签总数（含各级子标签）：摘要里给一个"这棵树有多大"的量级
		let tagCount = 0;
		const countNodes = (ns: TagNode[]): void => {
			for (const n of ns) {
				tagCount++;
				countNodes(Array.from(n.children.values()));
			}
		};
		countNodes(this.allRoots);

		let summaryText = `${tagCount} 标签 · ${this.actualFiles} 篇 · ${this.tagOccurrences} 处`;
		let summaryTitle = "标签数含各级子标签；篇 = 至少挂 1 个标签的笔记（去重）；处 = 每次挂接计一次";
		if (this.focusMode) {
			const f = this.focusTargetFile();
			const tags = f ? this.tagsOf(f) : [];
			summaryText = f
				? `聚焦：${f.basename} · ${tags.length} 个标签${this.pinnedPath ? " · 已锁定" : ""}`
				: "聚焦：未打开笔记";
			summaryTitle = "聚焦模式只显示当前笔记的标签与同标签笔记，不渲染整棵标签树";
		}

		const holder = document.createElement("div");
		const card = buildHeaderCard(holder, {
			cls: "vc-tag-headcard",
			icon: "tags",
			title: "标签树",
			summary: { text: summaryText, title: summaryTitle },
			buttons: [
				{
					// 动作式文案（2026-11-17 修）：原来写「当前状态」（显示"全库"=点它进聚焦），
					// 反直觉，用户因此在默认状态下找不到「聚焦」入口。改成「点下去会变成什么」。
					icon: "crosshair",
					label: this.focusMode ? "退出聚焦" : "聚焦当前笔记",
					title: this.focusMode
						? "聚焦当前文件：已开启（点击返回全库标签树）"
						: "聚焦当前文件：只看这篇笔记的标签与同标签笔记",
					on: this.focusMode,
					onClick: () => {
						this.focusMode = !this.focusMode;
						this.pinnedPath = null; // 退出聚焦时解锁，避免下次进入还锁着旧笔记
						void this.doRender(this.rootEl!);
					},
				},
				// 2026-12-03：两颗固定语义（向外=展开 / 向内=折叠），不再一颗变脸；
				// 聚焦模式不渲染整棵树，故不给这两颗。
				...(this.focusMode
					? []
					: expandCollapseButtons({
							canExpand: this.collapsed.size > 0,
							canCollapse: collectCollapseKeys(this.allRoots).size > this.collapsed.size,
							expandTitle: "展开全部标签",
							collapseTitle: "折叠全部标签",
							onExpand: expandAll,
							onCollapse: collapseAll,
							datasetKey: "tag-expand-collapse",
						})),
			],
			more: [
				{
					label: this.sortMode === "count" ? "排序：按数量（点一下切时间）" : "排序：按时间（点一下切数量）",
					icon: this.sortMode === "count" ? "hash" : "clock",
					group: "树",
					onClick: () => {
						this.sortMode = this.sortMode === "count" ? "time" : "count";
						this.refresh();
					},
				},
				// 锁定只对聚焦模式有意义：非聚焦时不渲染（不做灰项，避免菜单里长年一条不可点）
				...(this.focusMode
					? [
							{
								label: this.pinnedPath ? "取消锁定（恢复跟随当前笔记）" : "锁定当前笔记（切换时不跟随）",
								icon: this.pinnedPath ? "pin-off" : "pin",
								group: "聚焦",
								checked: this.pinnedPath !== null,
								onClick: () => {
									if (this.pinnedPath) {
										this.pinnedPath = null;
									} else {
										const f = this.focusTargetFile();
										this.pinnedPath = f ? f.path : null;
									}
									void this.doRender(this.rootEl!);
								},
							},
						]
					: []),
			],
			collapsed: isHeadCollapsed(this.plugin, "tagTree"),
			onToggleCollapsed: (c) => setHeadCollapsed(this.plugin, "tagTree", c),
			bodyCls: "vc-tag-headbody",
			buildBody: (b) => void b.appendChild(bar),
		});
		// ⚠️ 头卡建在临时 holder 里，必须挂回真实根容器，否则整张卡留在游离节点上（页面上根本看不到）
		root.appendChild(card.el);

		// 搜索框建在卡体里（bar 已属于 body）
		const search = bar.createEl("input", {
			cls: "vc-tag-search",
			attr: { placeholder: "搜索标签或文件名…", type: "text" },
		});
		this.searchEl = search;
		search.value = this.filterText;
		search.addEventListener("input", () => {
			this.filterText = search.value;
			this.refresh();
		});

		return card.body!;
	}

	/** 顶部常驻图例条（精简单行）：解释「独有/全部/✍/▲▼」含义。 */
	private renderLegend(root: HTMLElement): void {
		const bar = root.createDiv({ cls: "vc-tag-legend" });
		const items: Array<[string, string]> = [
			["独占", "该分支内所有标签都局限在本标签内的文件数（封闭，不跨其他分支共享）"],
			["全部", "本标签及全部后代标签的文件去重并集总数（含子）"],
			["✍", "本标签及全部后代文件总字数合计"],
			["▲▼", "本标签及全部后代文件净增/净减字数（红减绿增）"],
		];
		for (const [short, tip] of items) {
			const it = bar.createSpan({ cls: "vc-tag-legend-item", attr: { title: tip } });
			it.createSpan({ cls: "vc-tag-legend-s", text: short });
		}
	}

	/** 聚焦模式的目标笔记：锁定优先，否则跟随当前活动文件（仅 markdown）。 */
	private focusTargetFile(): TFile | null {
		if (this.pinnedPath) {
			const f = this.app.vault.getAbstractFileByPath(this.pinnedPath);
			if (f instanceof TFile && f.extension === "md") return f;
			this.pinnedPath = null; // 锁定的笔记已被删除/改名 → 自动解锁并回退跟随
		}
		const f = this.app.workspace.getActiveFile();
		return f && f.extension === "md" ? f : null;
	}

	/** 聚焦模式说明条：替代「树口径」图例，交代当前在看哪篇笔记、是否已锁定。 */
	private renderFocusHint(root: HTMLElement): void {
		const bar = root.createDiv({ cls: "vc-tag-legend vc-tag-focus-hint" });
		const f = this.focusTargetFile();
		if (!f) {
			bar.createSpan({ cls: "vc-tag-legend-item", text: "聚焦：未打开笔记" });
			return;
		}
		const tags = this.tagsOf(f);
		bar.createSpan({ cls: "vc-tag-legend-item", text: `聚焦：${f.basename}` });
		bar.createSpan({ cls: "vc-tag-legend-item", text: `${tags.length} 个标签` });
		bar.createSpan({
			cls: "vc-tag-legend-item",
			text: this.pinnedPath ? "已锁定" : "跟随当前笔记",
			attr: {
				title: this.pinnedPath
					? "已锁定：切换笔记时本视图不跟随"
					: "跟随：切换笔记时自动更新",
			},
		});
	}

	/** 取一个文件的标签：先查本次 render 建好的缓存，未命中再读 frontmatter（顺手收敛三处重复，规格 §10）。 */
	private tagsOf(file: TFile): string[] {
		return this.fileTagsCache.get(file.path) ?? getNoteTags(this.app, file);
	}

	/**
	 * 聚焦模式主体 = 「局部关系」卡：多来源邻居（出链/反链 + 共享关键词 + 同领域 + 同批变更），
	 * 每行带「凭什么相关」的证据。旧「每个标签一节」默认关（showTagSiblings），避免重复。
	 */
	/** 后代标签总数（不含自身），给文件夹旁的数字做悬浮说明用。 */
	private countDescendantTags(node: TagNode): number {
		let n = 0;
		for (const child of node.children.values()) n += 1 + this.countDescendantTags(child);
		return n;
	}

	/** 标签层级徽标：常见的「🏷 标签图标 + 数字」，不再用 #1 这种像标题级别的前缀。 */
	private levelBadge(depth: number, title: string): HTMLElement {
		const badge = document.createElement("span");
		badge.className = "vc-tag-level";
		badge.setAttribute("title", title);
		const ico = document.createElement("span");
		ico.className = "vc-tag-level-ico";
		setIcon(ico, "tag");
		const svg = ico.querySelector("svg");
		if (!svg || svg.children.length === 0) {
			ico.innerHTML =
				'<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V4a2 2 0 0 1 2-2h8l8.59 8.59a2 2 0 0 1 0 2.82Z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>';
		}
		badge.appendChild(ico);
		badge.appendChild(document.createTextNode(String(depth)));
		return badge;
	}

	private renderFocusBody(root: HTMLElement, filter: string): void {
		const card = buildCard({
			icon: "crosshair",
			title: "局部关系",
			content: document.createElement("div"),
		});
		const body = card.querySelector(".vc-card-body") as HTMLElement;
		body.empty();
		body.addClass("vc-tag-body");
		root.appendChild(card);

		const file = this.focusTargetFile();
		// 空态一律用统一空态组件（`buildEmptyState`：图标 + 居中引导文案），**不要用 .vc-tag-loading**——
		// 后者是「正在统计…」的加载样式，用在空态上会被误读成加载中 / 加载出错。
		if (!file) {
			body.appendChild(buildEmptyState({ icon: "crosshair", text: "打开一篇笔记后，这里会显示它的出链 / 反链 / 同标签笔记（可逐跳展开）。" }));
			return;
		}

		// ① 链接关系（出链 / 反链）：主关系，先渲染。**不做同文件夹**（用户 2026-10-11 明确不要）。
		const resolved = this.app.metadataCache.resolvedLinks as Record<string, Record<string, unknown>>;
		const graph = buildLocalGraph(resolved, this.inboundIndex(), file.path, {
			maxDepth: 2,
			perNodeLimit: 20,
			exists: (p) => this.app.vault.getAbstractFileByPath(p) instanceof TFile,
		});
		const s = this.plugin.settings;
		if (s.relShowLinks !== false) {
			this.renderRelSection(body, "出链", "arrow-up-right", graph.outgoing, graph.outgoingTruncated, "本笔记引用的笔记（→）", filter);
			this.renderRelSection(body, "反链", "arrow-down-left", graph.incoming, graph.incomingTruncated, "引用了本笔记的笔记（←）", filter);
		}

		// ② 新来源：共享关键词 / 同领域（纯函数算，数据现成来自 fileTagsCache）
		// 把全库 path→tags 转成 notes；mtime 作排序兜底（score 相同则新的在前）。
		const roots = s.kmTagRoots?.length ? s.kmTagRoots : undefined;
		const allNotes = [...this.fileTagsCache.entries()].map(([path, tg]) => {
			const f = this.app.vault.getAbstractFileByPath(path);
			return { path, tags: tg, ts: f instanceof TFile ? f.stat.mtime : 0 };
		});
		const myTags = this.tagsOf(file);
		const { keyword: kwItems, domain: domItems } = buildKeywordNeighbors(
			{ path: file.path, tags: myTags, ts: file.stat.mtime },
			allNotes,
			{ roots, includeDomain: s.relShowDomain !== false },
		);
		const neighborSections = buildNeighborSections({
			keyword: s.relShowKeyword !== false ? kwItems : [],
			domain: s.relShowDomain !== false ? domItems : [],
			cochange: [], // 共变异步填充，见下方 coSlot
			links: [],
		});
		for (const sec of neighborSections) {
			this.renderNeighborSection(
				body,
				sec.label,
				sec.icon,
				sec.items,
				sec.truncated,
				sec.tip,
				filter,
			);
		}

		// ③ 共变（P2）：git log 最贵，先放占位槽，取完只替换该槽 DOM（不整卡重渲染，避免滚动跳顶）
		const coSlot = s.relShowCochange !== false ? body.createDiv({ cls: "vc-rel-co-slot" }) : null;
		if (coSlot) {
			coSlot.createDiv({ cls: "vc-tag-row vc-rel-section vc-rel-loading", text: "正在统计共变…" });
			void this.renderCochangeInto(coSlot, file.path, s.relCochangeMonths ?? 12, s.relMinShared ?? 2);
		}

		// ④ 同标签（旧形态，默认关）：只有显式打开才渲染，避免与共享关键词节大量重复
		if (s.showTagSiblings !== true) {
			// 同步来源都无邻居、且没在等共变 → 给引导条，避免空白。
			const hasLinks =
				s.relShowLinks !== false && (graph.outgoing.length > 0 || graph.incoming.length > 0);
			if (!hasLinks && neighborSections.length === 0 && !coSlot) {
				body.appendChild(buildEmptyState({
					icon: "crosshair",
					text: `「${file.basename}」还没有可用的关系数据。给笔记加 \`关键词/领域/关键词\` 形式的标签，或让它和别的笔记一起提交过，这里就会出现邻居。`,
				}));
			}
			return;
		}
		const tags = myTags;
		if (tags.length === 0) {
			// 仍用统一空态组件（既有契约测试断言其根类；「没有标签」要用引导文案而非加载样式）
			body.appendChild(buildEmptyState({ icon: "tag", text: `「${file.basename}」还没有标签：可在 frontmatter 加 tags，或在正文写 #标签。` }));
			return;
		}

		const LIMIT = 20; // 规模护栏：单个大标签先给 20 条，避免一次渲染几百行卡住
		for (const tag of tags) {
			const node = this.fullToNode.get(tag);
			// 同标签笔记 = 该标签节点下的文件，排除当前笔记自己
			const sibs = (node?.files ?? []).filter((f) => f.path !== file.path);

			const row = body.createDiv({ cls: "vc-tag-row vc-tag-tag vc-tag-focus-row" });
			row.dataset.tag = tag;

			// 折叠开关：聚焦模式下每个标签一节，同样支持「点击整行」收起/展开
			//（此前没有箭头也不能折叠，用户反馈「聚焦后不能折叠」）。
			const colKey = "focus:" + tag;
			let isCol = this.collapsedFocus.has(colKey);
			const toggle = row.createDiv({ cls: "vc-tag-toggle" });
			setIcon(toggle, isCol ? "chevron-right" : "chevron-down");

			const head = row.createDiv({ cls: "vc-tag-head" });
			const name = head.createSpan({ cls: "vc-tag-name", text: `#${tag}` });
			name.setAttribute("title", tag);
			const count = head.createSpan({ cls: "vc-tag-count" });
			count.textContent = `${sibs.length}`;
			count.setAttribute("title", `同标签笔记 ${sibs.length} 篇（不含当前笔记）`);

			const filesWrap = row.createDiv({ cls: "vc-tag-files" });
			filesWrap.style.display = isCol ? "none" : "";

			// 纯 DOM 显隐切换，不重渲染（避免滚动位置跳回顶部）
			row.addEventListener("click", (e) => {
				if ((e.target as HTMLElement).closest(".vc-tag-focus-more")) return;
				isCol = !isCol;
				if (isCol) this.collapsedFocus.add(colKey);
				else this.collapsedFocus.delete(colKey);
				filesWrap.style.display = isCol ? "none" : "";
				setIcon(toggle, isCol ? "chevron-right" : "chevron-down");
			});

			if (sibs.length === 0) {
				filesWrap.createDiv({ cls: "vc-tag-focus-only", text: "仅此一篇" });
				continue;
			}
			const expanded = this.expandedFocus.has(tag);
			const shown = expanded || sibs.length <= LIMIT ? sibs : sibs.slice(0, LIMIT);
			const childWrap = filesWrap.createDiv({ cls: "vc-tag-children" });
			this.renderFiles(childWrap, { full: tag, files: shown } as TagNode, filter);
			if (sibs.length > LIMIT) {
				const more = filesWrap.createDiv({
					cls: "vc-tag-focus-more",
					text: expanded ? "收起" : `展开全部 ${sibs.length} 篇`,
				});
				more.addEventListener("click", (e) => {
					e.stopPropagation();
					if (expanded) this.expandedFocus.delete(tag);
					else this.expandedFocus.add(tag);
					void this.doRender(this.rootEl!);
				});
			}
		}
	}

	/** 入链索引（target → sources）：缓存 15s，避免每次渲染都全库反转 resolvedLinks。 */
	private inboundIndex(): Map<string, string[]> {
		// 事件失效：'resolved'/'deleted' 监听器把缓存置空，这里惰性重建一次（O(总链接数)，大库仅几毫秒）。
		if (this.inboundCache) return this.inboundCache;
		const resolved = this.app.metadataCache.resolvedLinks as Record<string, Record<string, unknown>>;
		const map = buildInboundIndex(resolved);
		this.inboundCache = map;
		return map;
	}

	/** 关系分组（出链 / 反链）：一行可折叠的组头 + 组内笔记行。 */
	private renderRelSection(
		body: HTMLElement,
		label: string,
		icon: string,
		nodes: RelNode[],
		truncated: number,
		tip: string,
		filter: string,
	): void {
		const row = body.createDiv({ cls: "vc-tag-row vc-rel-section" });
		row.dataset.tag = "@rel:" + label;
		const colKey = "focus:@rel:" + label;
		let isCol = this.collapsedFocus.has(colKey);
		const toggle = row.createDiv({ cls: "vc-tag-toggle" });
		setIcon(toggle, isCol ? "chevron-right" : "chevron-down");
		const head = row.createDiv({ cls: "vc-tag-head" });
		setIcon(head.createSpan({ cls: "vc-rel-section-ico" }), icon);
		head.createSpan({ cls: "vc-tag-name", text: label });
		const count = head.createSpan({ cls: "vc-tag-count", text: String(nodes.length + truncated) });
		count.setAttribute("title", tip);

		const wrap = row.createDiv({ cls: "vc-rel-files" });
		wrap.style.display = isCol ? "none" : "";
		// 折叠开关只绑组头（不用整行）：否则点击组内笔记行会连带收起整个分组。
		// 2026-11-17：箭头本身也必须绑——它有 cursor:pointer，用户点的是它，不是标题文字。
		const toggleSection = (e: Event) => {
			e.stopPropagation();
			isCol = !isCol;
			if (isCol) this.collapsedFocus.add(colKey);
			else this.collapsedFocus.delete(colKey);
			wrap.style.display = isCol ? "none" : "";
			setIcon(toggle, isCol ? "chevron-right" : "chevron-down");
		};
		head.addEventListener("click", toggleSection);
		toggle.addEventListener("click", toggleSection);

		if (nodes.length === 0) {
			wrap.createDiv({ cls: "vc-tag-focus-only", text: "无" });
			return;
		}
		const childWrap = wrap.createDiv({ cls: "vc-tag-children" });
		for (const n of nodes) this.renderRelNode(childWrap, n, filter);
		if (truncated > 0) {
			childWrap.createDiv({ cls: "vc-tag-focus-only", text: `还有 ${truncated} 篇未展开` });
		}
	}

	/**
	 * 邻居分组（共享关键词 / 同领域 / 同批变更）：与 renderRelSection 同骨架，
	 * 但吃 NeighborItem[]（带证据），不碰原函数签名——出链/反链还在用 RelNode[]。
	 */
	private renderNeighborSection(
		body: HTMLElement,
		label: string,
		icon: string,
		items: NeighborItem[],
		truncated: number,
		tip: string,
		filter: string,
	): void {
		const row = body.createDiv({ cls: "vc-tag-row vc-rel-section vc-rel-neighbor" });
		row.dataset.tag = "@rel:" + label;
		const colKey = "focus:@rel:" + label;
		let isCol = this.collapsedFocus.has(colKey);
		const toggle = row.createDiv({ cls: "vc-tag-toggle" });
		setIcon(toggle, isCol ? "chevron-right" : "chevron-down");
		const head = row.createDiv({ cls: "vc-tag-head" });
		setIcon(head.createSpan({ cls: "vc-rel-section-ico" }), icon);
		head.createSpan({ cls: "vc-tag-name", text: label });
		const count = head.createSpan({ cls: "vc-tag-count", text: String(items.length + truncated) });
		count.setAttribute("title", tip);

		const wrap = row.createDiv({ cls: "vc-rel-files" });
		wrap.style.display = isCol ? "none" : "";
		// 与出链 / 反链节一致：标题与箭头都是可点目标（箭头原先只是「看起来能点」）。
		const toggleSection = (e: Event) => {
			e.stopPropagation();
			isCol = !isCol;
			if (isCol) this.collapsedFocus.add(colKey);
			else this.collapsedFocus.delete(colKey);
			wrap.style.display = isCol ? "none" : "";
			setIcon(toggle, isCol ? "chevron-right" : "chevron-down");
		};
		head.addEventListener("click", toggleSection);
		toggle.addEventListener("click", toggleSection);

		const childWrap = wrap.createDiv({ cls: "vc-tag-children" });
		for (const it of items) {
			const basename = it.path.replace(/\.md$/i, "").split("/").pop() ?? it.path;
			if (filter && !basename.toLowerCase().includes(filter)) continue;
			const line = childWrap.createDiv({ cls: "vc-tag-row vc-rel-node vc-rel-neighbor-row" });
			const headEl = line.createDiv({ cls: "vc-rel-head" });
			headEl.createDiv({ cls: "vc-tag-toggle vc-rel-leaf" });
			const name = headEl.createSpan({ cls: "vc-rel-name", text: basename });
			name.setAttribute("title", it.path);
			// 证据行：没有证据的邻居不允许出现（信任基础）
			const ev = line.createDiv({ cls: "vc-rel-evidence" });
			if (it.via === "cochange") {
				ev.createSpan({ cls: "vc-rel-ev-text", text: it.evidence.join(" · ") });
			} else if (it.vias.length > 1) {
				ev.createSpan({ cls: "vc-rel-ev-badge", text: it.vias.join("+") });
				ev.createSpan({ cls: "vc-rel-ev-text", text: it.evidence.slice(0, 2).join(" · ") });
			} else {
				for (const e of it.evidence.slice(0, 3)) {
					ev.createSpan({ cls: "vc-rel-ev-chip", text: e });
				}
			}
			line.addEventListener("click", () => {
				void this.app.workspace.openLinkText(it.path, it.path, false);
			});
		}
		if (truncated > 0) {
			childWrap.createDiv({ cls: "vc-tag-focus-only", text: `还有 ${truncated} 篇未展开` });
		}
	}

	/**
	 * 共变节异步填充（P2）：只替换传入的 slot，绝不整卡重渲染（滚动位置会跳回顶部）。
	 * 四态都有明确文案，不能空白——空白会被当成功能坏了，而不是"数据不够"。
	 */
	private async renderCochangeInto(
		slot: HTMLElement,
		targetPath: string,
		months: number,
		minShared: number,
	): Promise<void> {
		slot.empty();
		const src = this.plugin.changeSource;
		if (!src?.getCochangeIndex) {
			// 快照后端没有 commit 概念
			slot.createDiv({
				cls: "vc-tag-row vc-rel-section vc-rel-fallback",
				text: "当前使用快照后端，没有提交共变数据（切到 git 后端可见）",
			});
			return;
		}
		try {
			const idx = await src.getCochangeIndex({ months });
			slot.empty();
			if (!idx) {
				slot.createDiv({ cls: "vc-tag-row vc-rel-section vc-rel-fallback", text: "共变数据读取失败" });
				const retry = slot.createDiv({ cls: "vc-tag-lazy", text: "重试" });
				retry.addEventListener("click", () => void this.renderCochangeInto(slot, targetPath, months, minShared));
				return;
			}
			const mine = idx.pathToCommits.get(targetPath) ?? [];
			if (mine.length <= 1) {
				const name = targetPath.split("/").pop()?.replace(/\.md$/i, "") ?? targetPath;
				slot.createDiv({
					cls: "vc-tag-row vc-rel-section vc-rel-fallback",
					text: `「${name}」只改过 ${mine.length} 次，还没有可比较的同批变更`,
				});
				return;
			}
			const items = buildCochangeNeighbors(idx, targetPath, { minShared });
			if (items.length === 0) {
				slot.createDiv({
					cls: "vc-tag-row vc-rel-section vc-rel-fallback",
					text: `近 ${months} 个月没有≥${minShared} 次同批变更的笔记`,
				});
				return;
			}
			this.renderNeighborSection(
				slot,
				"同批变更",
				"git-commit-horizontal",
				items,
				0,
				`基于近 ${months} 个月的提交（已排除单次超过 20 文件的批量提交）`,
				"",
			);
		} catch (e) {
			logError("局部关系·共变取数失败", e instanceof Error ? e.message : String(e));
			slot.empty();
			slot.createDiv({ cls: "vc-tag-row vc-rel-section vc-rel-fallback", text: "共变数据读取失败" });
			const retry = slot.createDiv({ cls: "vc-tag-lazy", text: "重试" });
			retry.addEventListener("click", () => void this.renderCochangeInto(slot, targetPath, months, minShared));
		}
	}

	/** 单篇关系笔记行：可展开下一跳（depth < 2 时）；子层按需渲染，避免一次铺开。 */
	private renderRelNode(container: HTMLElement, node: RelNode, filter: string): void {
		const basename = node.path.replace(/\.md$/i, "").split("/").pop() ?? node.path;
		if (filter && !basename.toLowerCase().includes(filter)) return;
		const row = container.createDiv({ cls: "vc-tag-row vc-rel-node" });
		const expandable = node.children.length > 0 || node.truncated > 0;
		const key = "rel:" + node.path;
		const isOpen = this.expandedRel.has(key);

		const head = row.createDiv({ cls: "vc-rel-head" });
		let toggleEl: HTMLElement | null = null;
		if (expandable) {
			toggleEl = head.createDiv({ cls: "vc-tag-toggle" });
			setIcon(toggleEl, isOpen ? "chevron-down" : "chevron-right");
		} else {
			head.createDiv({ cls: "vc-tag-toggle vc-rel-leaf" });
		}
		head.createSpan({
			cls: "vc-rel-dir " + (node.via === "out" ? "is-out" : "is-in"),
			text: node.via === "out" ? "→" : "←",
		});
		const name = head.createSpan({ cls: "vc-rel-name", text: basename });
		name.setAttribute("title", node.path);
		if (node.altPaths > 0) {
			const alt = head.createSpan({ cls: "vc-rel-alt", text: `另有 ${node.altPaths} 条路` });
			alt.setAttribute("title", "除首次出现的这条路径外，仍有别的路径可达它（树里不重复展开）");
		}

		const fileObj = this.app.vault.getAbstractFileByPath(node.path);

		// 轻量元信息：字数（stat 粗估，零 git 开销）+ 阅读状态胶囊（已读/在读/逾期；未读不显）。
		// 不显示净变动：它来自 git 历史，仅「有标签文件」才缓存，无标签的链接笔记无此数据。
		if (fileObj instanceof TFile) {
			const meta = head.createSpan({ cls: "vc-rel-meta" });
			meta.createSpan({ cls: "vc-tag-words", text: `✍ ${fmtCount(getNoteWordCount(this.app, fileObj))}` });
			const fm = this.app.metadataCache.getFileCache(fileObj)?.frontmatter ?? {};
			const overdue = isOverdue(getReadingDates(fm as Record<string, unknown>).plan);
			const st = getReadingStatus(this.app, fileObj);
			let pill = "";
			let pillCls = "";
			if (overdue) { pill = "逾期"; pillCls = "overdue"; }
			else if (st === "已读") { pill = "已读"; pillCls = "done"; }
			else if (st === "在读") { pill = "在读"; pillCls = "reading"; }
			if (pill) {
				meta.createDiv({ cls: "vc-tag-pill vc-tag-pill-" + pillCls, text: pill });
			}
		}

		const kidsWrap = row.createDiv({ cls: "vc-tag-children vc-rel-children" });
		const paint = (): void => {
			if (kidsWrap.childElementCount > 0) return;
			for (const c of node.children) this.renderRelNode(kidsWrap, c, filter);
			if (node.truncated > 0) {
				kidsWrap.createDiv({ cls: "vc-tag-focus-only", text: `还有 ${node.truncated} 篇未展开` });
			}
		};
		if (expandable && isOpen) paint();
		kidsWrap.style.display = expandable && isOpen ? "" : "none";

		row.addEventListener("click", (e) => {
			e.stopPropagation();
			const t = e.target as HTMLElement;
			if (expandable && t.closest(".vc-tag-toggle")) {
				const open = !this.expandedRel.has(key);
				if (open) this.expandedRel.add(key);
				else this.expandedRel.delete(key);
				if (open) paint();
				kidsWrap.style.display = open ? "" : "none";
				if (toggleEl) setIcon(toggleEl, open ? "chevron-down" : "chevron-right");
				return;
			}
			if (fileObj instanceof TFile) this.app.workspace.getLeaf(false).openFile(fileObj);
		});
	}

	/** 顶部可折叠汇总卡（默认收起）：全局文件数/字数/净变动排行。 */
	private renderSummary(root: HTMLElement, tree: TagNode[], fileHits: Map<string, TagFileHit[]>): void {
		// 扁平化全部节点
		const flat: TagNode[] = [];
		const walk = (ns: TagNode[]) => {
			for (const n of ns) {
				flat.push(n);
				walk(Array.from(n.children.values()));
			}
		};
		walk(tree);

		// 全局去重口径：以「至少挂 1 个标签的笔记」为单位，避免嵌套标签重复累加
		let totalWords = 0;
		let totalNet = 0;
		let singleTagFiles = 0;
		for (const hits of fileHits.values()) {
			if (!hits || hits.length === 0) continue;
			totalWords += hits[0].words;
			totalNet += hits[0].net;
			if (hits.length === 1) singleTagFiles++;
		}
		const posTop = [...flat]
			.filter((n) => n.net > 0)
			.sort((a, b) => b.net - a.net)
			.slice(0, 5);
		const negTop = [...flat]
			.filter((n) => n.net < 0)
			.sort((a, b) => a.net - b.net)
			.slice(0, 5);

		const card = buildCard({ icon: "list-tree", title: "仓库概览", content: document.createElement("div") });
		const body = card.querySelector(".vc-card-body") as HTMLElement;
		body.empty();
		const head = body.createDiv({ cls: "vc-tag-summary-head" });
		const title = head.createSpan({ cls: "vc-tag-summary-title", text: "仓库概览" });
		title.setAttribute(
			"title",
			`文件 ${this.actualFiles} 篇（去重，至少挂1个标签）；标签出现 ${this.tagOccurrences} 次（含重复）；总文件 ${this.actualFiles + this.untagged.length} 个（含无标签）`,
		);
		// 主数字：实际文件数 / 标签出现总次数（含重复）/ 总文件数（含无标签）
		// 形式 X/Y(Z)：X=有标签文件数(去重)，Y=标签下出现次数(含重复)，Z=全部文件数(含无标签)
		const totalFiles = this.actualFiles + this.untagged.length;
		const big = head.createSpan({ cls: "vc-tag-summary-big" });
		big.textContent = `${fmtCount(this.actualFiles)}/${fmtCount(this.tagOccurrences)}(${fmtCount(totalFiles)})`;
		big.setAttribute(
			"title",
			`实际文件 ${this.actualFiles} 篇（去重，至少挂1个标签） / 标签下出现 ${this.tagOccurrences} 次（含重复，跨标签共享计多次） / 总文件 ${totalFiles} 个（含 ${this.untagged.length} 个无标签）`,
		);

		const stats = head.createDiv({ cls: "vc-tag-summary-stats" });
		stats.style.setProperty("display", "flex");
		stats.style.setProperty("flex-wrap", "wrap");
		stats.style.setProperty("gap", "8px 14px");
		stats.style.setProperty("margin-top", "8px");
		stats.style.setProperty("font-size", "11px", "important");
		stats.style.setProperty("color", "var(--text-muted)", "important");
		const statItems: Array<[string, string, string]> = [
			["独占", String(singleTagFiles), "仅挂 1 个标签的笔记数（不跨标签共享）"],
			["全部", String(this.actualFiles), "至少挂 1 个标签的笔记数（去重）"],
			["字数", fmtCount(totalWords), "所有有标签笔记的总字数（去重）"],
			["变动", `${totalNet >= 0 ? "+" : ""}${fmtCount(totalNet)}`, "所有有标签笔记的净增/净减字数合计"],
		];
		for (const [label, val, tip] of statItems) {
			const it = stats.createDiv({ cls: "vc-tag-summary-stat" });
			it.style.setProperty("display", "flex");
			it.style.setProperty("align-items", "baseline");
			it.style.setProperty("gap", "3px");
			it.createSpan({ cls: "vc-tag-summary-stat-l", text: label });
			it.createSpan({ cls: "vc-tag-summary-stat-v", text: val, attr: { title: tip } });
		}

		const toggle = head.createDiv({ cls: "vc-tag-summary-toggle", attr: { title: "展开/收起详情" } });
		setIcon(toggle, "chevron-down");

		const detail = body.createDiv({ cls: "vc-tag-summary-detail" });
		detail.style.display = "none";
		const rebuildDetail = () => {
			detail.empty();
			const line1 = detail.createDiv({ cls: "vc-tag-summary-line" });
			line1.createSpan({ cls: "vc-tag-summary-k", text: "标签数" });
			line1.createSpan({ cls: "vc-tag-summary-v", text: String(flat.length) });
			line1.createSpan({ cls: "vc-tag-summary-k", text: "总字数" });
			line1.createSpan({ cls: "vc-tag-summary-v", text: fmtCount(totalWords) });

			// 标签层级分布（#1 顶层 / #2 二级 …），帮用户看清嵌套结构
			const byDepth = new Map<number, number>();
			for (const n of flat) {
				const d = n.full.split("/").length;
				byDepth.set(d, (byDepth.get(d) ?? 0) + 1);
			}
			const depths = Array.from(byDepth.keys()).sort((a, b) => a - b);
			const line2 = detail.createDiv({ cls: "vc-tag-summary-line" });
			line2.createSpan({ cls: "vc-tag-summary-k", text: "层级" });
			line2.createSpan({
				cls: "vc-tag-summary-v",
				text: depths.map((d) => `#${d}:${byDepth.get(d)}`).join("  "),
			});

			const mkRank = (label: string, arr: TagNode[], cls: string) => {
				if (!arr.length) return;
				const box = detail.createDiv({ cls: "vc-tag-summary-rank" });
				box.createSpan({ cls: "vc-tag-summary-rank-title", text: label });
				for (const n of arr) {
					const r = box.createDiv({ cls: "vc-tag-summary-rank-row" });
					const name = r.createSpan({ cls: "vc-tag-summary-rank-name" });
					name.textContent = n.full;
					name.style.color = tagColor(n, 0);
					r.createSpan({
						cls: "vc-tag-summary-rank-val " + cls,
						text: `${n.net >= 0 ? "+" : ""}${fmtCount(n.net)}`,
					});
				}
			};
			mkRank("净增 Top5", posTop, "vc-pos");
			mkRank("净减 Top5", negTop, "vc-neg");
		};
		const flip = (e: MouseEvent) => {
			e.stopPropagation();
			const open = detail.style.display === "none";
			detail.style.display = open ? "" : "none";
			setIcon(toggle, open ? "chevron-up" : "chevron-down");
			if (open) rebuildDetail();
		};
		toggle.addEventListener("click", flip);
		head.addEventListener("click", flip);
	}

	/** 点击标签名聚焦：把标签 full 填入搜索框并刷新（等价于按标签筛选子树）。 */
	private focusTag(full: string): void {
		this.filterText = full;
		if (this.searchEl) this.searchEl.value = full;
		this.refresh();
	}

	private allRoots: TagNode[] = [];

	private renderTree(
		parent: HTMLElement,
		nodes: TagNode[],
		filter: string,
	): void {
		for (let i = 0; i < nodes.length; i++) {
			const node = nodes[i];
			// 过滤：标签名/文件名命中其一即显示该分支
			const tagMatch =
				!filter ||
				node.full.toLowerCase().includes(filter) ||
				node.name.toLowerCase().includes(filter);
			const fileMatch = node.files.some((f) =>
				f.basename.toLowerCase().includes(filter),
			);
			if (filter && !tagMatch && !fileMatch) {
				// 子节点可能命中，仍递归（文件名过滤在子层处理）
				if (node.children.size === 0) continue;
			}

			// 搜索时若本分支命中（标签名或文件名），强制展开并显示，避免"搜到但看不到"
			const forceExpand = !!filter && (tagMatch || fileMatch);
			// 区分「有子标签」(hasChildTags) 与「仅直属文件」(hasFiles)：
			// 前者是目录型节点（文件夹图标 + 文件夹样式），后者只是可展开的叶子。
			const hasChildTags = node.children.size > 0;
			const hasFiles = node.files.length > 0;
			const hasSub = hasChildTags || hasFiles;
			const row = parent.createDiv({
				cls: "vc-tag-row vc-tag-tag" + (hasChildTags ? " vc-tag-has-children" : ""),
			});
			// 视觉收敛：去掉彩虹文件夹（不再用彩色背景/左实色书脊/彩色缩进条）。
			// 仅标签名用哈希低饱和色文字，层级只靠缩进+连接线表达（常见标签树设计）。
			row.dataset.tag = node.full;
			// 右键菜单（P6）：重命名 / 删除 / 仅清正文内联
			row.addEventListener("contextmenu", (e) => {
				e.preventDefault();
				e.stopPropagation();
				this.openTagMenu(e, node);
			});
			// 是否折叠：默认看 this.collapsed；搜索命中本分支时强制展开（避免搜到却看不到）。
			// 超大分支（直接子标签 > CAP）默认折叠，除非用户显式展开（expandedBig）或搜索命中强制展开。
			const big = node.children.size > this.branchCap;
			const autoCol = big && !this.expandedBig.has(node.full);
			const isCollapsed = (this.collapsed.has(node.full) || autoCol) && !forceExpand;
			// 整行（像文件夹那样）点击即可折叠/展开。
			// 纯 DOM 显隐切换：初始渲染时无论折叠与否都会创建子/文件容器（仅 hidden），
			// 因此这里直接 set hidden 即可，绝不触发整树重渲染——避免「展开后自动重建
			// 导致滚动位置跳回顶部 / 反复刷新」。
			//
			// ⚠️ 关键：isCollapsed 必须在闭包内实时读取 this.collapsed，
			// 不能捕获渲染时刻的快照值！否则点击后状态永远不变 → 展开后无法再收起。
			const toggleSelf = (e?: MouseEvent) => {
				e?.stopPropagation();
				const wasCollapsed = this.collapsed.has(node.full) || (big && !this.expandedBig.has(node.full));
				const nowCol = !wasCollapsed; // 当前展开 → 收起；当前收起 → 展开
				if (nowCol) {
					this.collapsed.add(node.full);
					if (big) this.expandedBig.delete(node.full);
				} else {
					this.collapsed.delete(node.full);
					if (big) this.expandedBig.add(node.full); // 超大分支显式展开，覆盖自动折叠
				}
				this.persistCollapsed();
				// 同步箭头图标（即时反馈）：父标签用文件夹/文件夹打开图标，叶子用 chevron
				const tg = row.querySelector<HTMLElement>(".vc-tag-toggle");
				if (tg && hasSub) {
					setIcon(
						tg,
						hasChildTags
							? nowCol ? "folder" : "folder-open"
							: nowCol ? "chevron-right" : "chevron-down",
					);
				}
				// 显隐本标签的子容器与文件容器（已存在，仅切 display）。
				parent
					.querySelectorAll<HTMLElement>(`[data-tag="${cssEscape(node.full)}"]`)
					.forEach((el) => {
						if (el === row) return;
						if (nowCol) {
							el.style.display = "none";
						} else if (el.dataset.lazy === "1" && el.classList.contains("vc-tag-children")) {
							// 懒渲染：首次展开时才真正生成子标签 DOM（避免几百个隐藏节点拖慢渲染）
							el.empty();
							delete el.dataset.lazy;
							this.renderTree(el, this.sortNodes(Array.from(node.children.values())), filter);
							el.style.display = "";
						} else {
							el.style.display = "";
						}
					});
			};
			if (hasSub) {
				row.addEventListener("click", (e) => toggleSelf(e));
			}

			const toggle = row.createDiv({
				cls: "vc-tag-toggle" + (hasSub ? "" : " vc-tag-leaf"),
			});
			if (hasSub) {
				// 有子标签的节点用文件夹图标（折叠=folder / 展开=folder-open），
				// 仅含直属文件的叶子节点用 chevron，一眼区分目录型 vs 文件型。
				setIcon(
					toggle,
					hasChildTags
						? isCollapsed ? "folder" : "folder-open"
						: isCollapsed ? "chevron-right" : "chevron-down",
				);
				// 2026-11-23：数字紧挨文件夹图标，表示**下一层级**有几个子标签；
				// 展开后每个子标签自己的文件夹旁也会带它下一层的数字，逐层递推。
				// 用 data + CSS ::after 渲染，不动 .vc-tag-toggle 的 DOM 位置（折叠测试依赖它）。
				if (hasChildTags) {
					const descendants = this.countDescendantTags(node);
					toggle.dataset.childCount = String(node.children.size);
					toggle.setAttribute(
						"title",
						`${node.children.size} 个直接子标签` +
							(descendants > node.children.size
								? ` · 含更深层共 ${descendants} 个后代标签`
								: "（无更深层）"),
					);
				}
			}

			const head = row.createDiv({ cls: "vc-tag-head" });
			// 常见标签树：左侧用标签图标 + 层级数字（不再用 #1/#2 这种标题级别前缀）；
			// 标签名仍用哈希低饱和色文字，嵌套深度一眼可见。
			const segs = node.full.split("/");
			const depth = segs.length; // 1=顶层
			head.appendChild(this.levelBadge(depth, `标签层级 ${depth}（嵌套深度）`));

			const label = head.createSpan({ cls: "vc-tag-name" });
			label.textContent = node.name;
			label.style.color = tagColor(node, i);
			// 子标签数量已挪到文件夹图标旁（.vc-tag-toggle[data-child-count]），名称后不再重复。
			// 点击标签名（非箭头）→ 聚焦该标签：把 full 填入搜索框并刷新，
			// 等价于「按此标签筛选」（搜索会强制展开命中分支）。stopPropagation
			// 避免与整行折叠/展开冲突。
			label.addEventListener("click", (e) => {
				e.stopPropagation();
				this.focusTag(node.full);
			});

			// 右侧主计数：独占(closure)/全部(total)，如 0/29。
			// 用户反馈「0/29 看不懂、像数据有问题」：0 是「没有独占文件」而**不是**「没有笔记」。
			// 故拆成两段分别着色（独占用苔藓绿、为 0 时压暗），并把完整口径与直属篇数写进 title。
			const count = head.createSpan({ cls: "vc-tag-count" });
			count.createSpan({
				cls: "vc-cnt-closure" + (node.closure === 0 ? " is-zero" : ""),
				text: String(node.closure),
			});
			count.createSpan({ cls: "vc-cnt-sep", text: "/" });
			count.createSpan({ cls: "vc-cnt-total", text: String(node.total) });
			count.setAttribute(
				"title",
				[
					`独占 ${node.closure} / 全部 ${node.total}`,
					`· 全部 ${node.total}：本标签及全部后代标签下的笔记去重并集`,
					`· 独占 ${node.closure}：其中「所有标签都局限在 #${node.full} 分支内」的笔记数` +
						(node.closure === 0
							? `（这 ${node.total} 篇都还挂着分支外的标签，所以独占为 0 —— 并非没有笔记）`
							: ""),
					`· 直属本标签：${node.files.length} 篇（不含子标签）`,
				].join("\n"),
			);

			// 第二行：弱化明细（字数 + 净变动），不抢视线
			const meta = row.createDiv({ cls: "vc-tag-meta" });
			meta.createSpan({
				cls: "vc-tag-words",
				text: `✍ ${fmtCount(node.words)}`,
				attr: { title: "本标签及全部后代文件总字数合计" },
			});
			const net = meta.createSpan({
				cls: "vc-tag-net" + (node.net >= 0 ? " vc-pos" : " vc-neg"),
				text: `${node.net >= 0 ? "▲" : "▼"} ${fmtCount(Math.abs(node.net))}`,
			});
			net.setAttribute(
				"title",
				"净变动：本标签及全部后代文件的最新版本净增/净减字数合计（红减绿增）",
			);
			// 净变动微型进度条（绿涨左 / 红缩左），长度按全局净变动极值占比。net=0 不显示。
			if (node.net !== 0) {
				const pct = Math.min(100, (Math.abs(node.net) / this.netAbsMax) * 100);
				const bar = row.createDiv({ cls: "vc-tag-netbar" });
				const fill = bar.createDiv({ cls: "vc-tag-netbar-fill" });
				fill.style.width = `${pct.toFixed(1)}%`;
				fill.style.background = node.net >= 0 ? "var(--vc-pos)" : "var(--vc-neg)";
			}

			// 子节点 + 文件：无论折叠与否都创建容器（仅 hidden），
			// 这样「整行点击折叠/展开」可直接切 hidden，无需重建整树（避免滚动跳顶）。
			// 顺序：先「本标签直接」文件组，再子标签（常见标签树：直接归属排在最前）。
			if (node.files.length) {
				const fileWrap = parent.createDiv({ cls: "vc-tag-files" });
				fileWrap.dataset.tag = node.full;
				fileWrap.style.display = isCollapsed ? "none" : "";
				// 「本标签直接」分组头：展开后第一个子项，代表属于该标签本身的文件。
				// 始终显示（无论有无子标签），并标注数量，避免"直接归属文件在哪看"的困惑。
				const grp = fileWrap.createDiv({ cls: "vc-tag-group-head fl-group" });
				grp.createSpan({ cls: "vc-tag-group-label", text: "本标签直接" });
				grp.createSpan({
					cls: "vc-tag-group-count",
					text: String(node.files.length),
				});
				grp.setAttribute(
					"title",
					`仅打 #${node.full} 本身、不含子标签的文件（${node.files.length} 篇）`,
				);
				this.renderFiles(fileWrap, node, filter);
			}
			if (node.children.size) {
				const childWrap = parent.createDiv({ cls: "vc-tag-children" });
				childWrap.dataset.tag = node.full;
				childWrap.style.display = isCollapsed ? "none" : "";
				childWrap.style.borderLeft = `1px solid var(--background-modifier-border)`;
				if (isCollapsed && big) {
					// 懒渲染占位：默认折叠的超大分支不预先生成子标签 DOM，仅一行提示，点击/展开时才渲染
					childWrap.dataset.lazy = "1";
					const ph = childWrap.createDiv({ cls: "vc-tag-lazy" });
					ph.textContent = `展开 ${node.children.size} 个子标签`;
					ph.setAttribute(
						"title",
						`该分支下 ${node.children.size} 个子标签（默认折叠以避免稀疏膨胀）；点击展开查看`,
					);
					ph.addEventListener("click", (e) => {
						e.stopPropagation();
						childWrap.empty();
						delete childWrap.dataset.lazy;
						this.expandedBig.add(node.full);
						this.renderTree(childWrap, this.sortNodes(Array.from(node.children.values())), filter);
						childWrap.style.display = "";
						const tg = row.querySelector<HTMLElement>(".vc-tag-toggle");
						if (tg) setIcon(tg, "folder-open");
					});
				} else {
					this.renderTree(
						childWrap,
						this.sortNodes(Array.from(node.children.values())),
						filter,
					);
				}
			}
		}
	}

	/** 供其它视图调用：把标签填入搜索框并聚焦（等价展开该分支）。 */
	revealTag(full: string): void {
		this.filterText = full;
		if (this.searchEl) this.searchEl.value = full;
		this.refresh();
	}

	/** 标签右键菜单（P6）：重命名（含子孙）/ 删除（精确 / 含子孙）/ 仅清正文内联。 */
	private openTagMenu(evt: MouseEvent, node: TagNode): void {
		const menu = new Menu();
		const allFiles = this.collectSubtreeFiles(node, true);
		const exactFiles = this.collectSubtreeFiles(node, false);

		menu.addItem((i) => i.setTitle(`标签 #${node.full} · ${node.total} 篇`).setIcon("tag").setDisabled(true));
		menu.addItem((i) =>
			i
				.setTitle("重命名标签…（含子标签）")
				.setIcon("pencil")
				.setDisabled(allFiles.length === 0)
				.onClick(() => void this.renameTagPrompt(node, allFiles)),
		);
		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle(`删除此标签（仅精确，${exactFiles.length} 篇）`)
				.setIcon("trash")
				.setDisabled(exactFiles.length === 0)
				.onClick(() => this.deleteTag(node.full, exactFiles, false)),
		);
		menu.addItem((i) =>
			i
				.setTitle(`删除标签及子标签（${allFiles.length} 篇）`)
				.setIcon("trash-2")
				.setDisabled(allFiles.length === 0)
				.onClick(() => this.deleteTag(node.full, allFiles, true)),
		);
		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle("清除正文内联 #标签（保留 frontmatter）")
				.setIcon("eraser")
				.setDisabled(allFiles.length === 0)
				.onClick(() =>
					runBulkAction(this.plugin, {
						title: `清除正文内联 #${node.full}`,
						detail: `将从 ${allFiles.length} 篇笔记的正文里移除内联 #${node.full}（含子标签）；frontmatter 的 tags 保留不动。`,
						req: {
							files: allFiles,
							kind: "tag",
							mode: "delete",
							tag: node.full,
							includeDescendants: true,
							inlineOnly: true,
						},
						onDone: () => void this.refresh(),
					}),
				),
		);
		menu.showAtMouseEvent(evt);
	}

	private deleteTag(tag: string, files: TFile[], desc: boolean): void {
		runBulkAction(this.plugin, {
			title: `删除标签 #${tag}`,
			detail: `将从 ${files.length} 篇笔记里删除标签 #${tag}${desc ? "（含子标签）" : "（仅精确）"}：frontmatter 与正文内联一起清理。`,
			req: { files, kind: "tag", mode: "delete", tag, includeDescendants: desc },
			onDone: () => void this.refresh(),
		});
	}

	private async renameTagPrompt(node: TagNode, files: TFile[]): Promise<void> {
		const nn = await promptText(this.plugin, {
			title: `重命名标签 #${node.full}`,
			label: `把 ${files.length} 篇笔记里的 #${node.full}（含子标签）重命名为：`,
			placeholder: "新标签名（可用 / 分层）",
			initial: node.full,
			validate: (v) =>
				v === node.full ? "与新名相同" : /[\s#]/.test(v) ? "标签名不能含空格或 #" : null,
		});
		if (!nn || nn === node.full) return;
		runBulkAction(this.plugin, {
			title: `重命名 #${node.full} → #${nn}`,
			detail: `将把 ${files.length} 篇笔记里的 #${node.full}（含子标签）重命名为 #${nn}（frontmatter + 正文内联）。`,
			req: {
				files,
				kind: "tag",
				mode: "rename",
				tag: node.full,
				tagNewName: nn,
				includeDescendants: true,
			},
			onDone: () => void this.refresh(),
		});
	}

	/** 收集该标签（或含后代标签）下的文件，按路径去重。 */
	private collectSubtreeFiles(node: TagNode, includeDescendants: boolean): TFile[] {
		const out: TFile[] = [];
		const seen = new Set<string>();
		const push = (hits: TagFileHit[]) => {
			for (const h of hits) {
				if (seen.has(h.path)) continue;
				seen.add(h.path);
				const f = this.app.vault.getAbstractFileByPath(h.path);
				if (f instanceof TFile) out.push(f);
			}
		};
		push(node.files);
		if (includeDescendants) {
			const walk = (n: TagNode) => {
				for (const c of n.children.values()) {
					push(c.files);
					walk(c);
				}
			};
			walk(node);
		}
		return out;
	}

	private renderFiles(
		wrap: HTMLElement,
		node: TagNode,
		filter: string,
	): void {
		const sorted = [...node.files].sort((a, b) =>
			(a.basename ?? "").localeCompare(b.basename ?? ""),
		);
		// 文档条间距下沉为 CSS：开启「文档条分隔线」时只给容器挂 .vc-tag-files-sep 类，
		// 由 `.vc-tag-file + .vc-tag-file` 相邻兄弟选择器给「非首条」加淡 hairline。
		// （此前用内联 !important 写盒模型，会阻断移动端 @media 覆写 —— 见 R13。）
		if (this.plugin.settings.tagTreeRowSeparator) {
			wrap.addClass("vc-tag-files-sep");
		}
		for (const f of sorted) {
			if (filter && !f.basename.toLowerCase().includes(filter)) continue;
			const row = wrap.createDiv({ cls: "vc-tag-row vc-tag-file fl-row fl-row--lg" });
			// 去掉四边彩框：仅留左侧细缩进标记（中性）+ 底部淡分隔线，
			// 文件/标签层级靠间距与缩进区分，避免彩虹糖罐。

			// 点击整行即可打开文件（扩大命中区，空白区/版本行也能点）
			const file = this.app.vault.getAbstractFileByPath(f.path);
			if (file instanceof TFile) {
				row.addEventListener("click", () => {
					this.app.workspace.getLeaf(false).openFile(file);
				});
			}

			// 阅读状态胶囊（在读/已读/逾期显示，未读不显示；优先级：逾期 > 已读 > 在读）
			let pill = "";
			let pillCls = "";
			if (file instanceof TFile) {
				const fm = this.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
				const overdue = isOverdue(getReadingDates(fm as Record<string, unknown>).plan);
				const st = getReadingStatus(this.app, file);
				if (overdue) {
					pill = "逾期";
					pillCls = "overdue";
				} else if (st === "已读") {
					pill = "已读";
					pillCls = "done";
				} else if (st === "在读") {
					pill = "在读";
					pillCls = "reading";
				}
			}

			// 第1行：文件名（左）+ 状态胶囊（紧跟文件名后、左对齐；未读不显示）
			const name = row.createDiv({ cls: "vc-tag-file-name" });
			// 文件名必须是**显式元素**：CSS 的 `:first-child` 只认元素、不认文本节点，
			// 若用 textContent 写文件名，省略号规则会误命中状态胶囊，把胶囊拉满整行。
			name.createSpan({ cls: "vc-tag-file-title", text: f.basename });
			if (pill) {
				const badge = name.createDiv({
					cls: "vc-tag-pill vc-tag-pill-" + pillCls,
					text: pill,
				});
				badge.setAttribute("title", `阅读状态：${pill}`);
			}

			// 第2行：版本 · 字数 · 净变动（均左对齐横排，弱化小字）
			const metaRow = row.createDiv({ cls: "vc-tag-file-meta" });
			const ver = metaRow.createSpan({ cls: "vc-tag-file-ver" });
			// 第二行版本标识：Vn（第几次改动）+ 日期；哈希仅作悬浮提示，不再 inline 显示
			const seg: string[] = [];
			if (f.versionNo) seg.push(`V${f.versionNo}`);
			if (f.timestamp) seg.push((f.timestamp as string).slice(0, 10));
			ver.textContent = seg.length ? seg.join(" · ") : "—";
			ver.setAttribute(
				"title",
				f.ref ? `版本 ref：${f.ref}` : "暂无版本记录",
			);
			metaRow.createSpan({ cls: "vc-tag-words", text: `✍ ${fmtCount(f.words)}` });
			metaRow.createSpan({
				cls: "vc-tag-net" + (f.net >= 0 ? " vc-pos" : " vc-neg"),
				text: `${f.net >= 0 ? "▲" : "▼"} ${fmtCount(Math.abs(f.net))}`,
				attr: { title: "净变动：本文件最新版本的净增/净减字数（红减绿增）" },
			});

			// 第三行：该文件同时携带的其它标签（小字 chip，帮助识别跨标签共享）
			const allTags = this.fileTagsCache.get(f.path) ?? [];
			const currentBranch = new Set<string>();
			if (node.full) {
				let acc = "";
				for (const s of node.full.split("/")) {
					acc = acc ? acc + "/" + s : s;
					currentBranch.add(acc);
				}
			}
			const otherTags = allTags.filter((t) => !currentBranch.has(t));
			const tagsMode = this.plugin.settings.tagTreeOtherTags;
			if (otherTags.length && tagsMode !== "off") {
				const mobile = isMobile();
				const tagRow = row.createDiv({ cls: "vc-tag-file-tags" });
				tagRow.style.setProperty("display", "flex");
				tagRow.style.setProperty("flex-wrap", "wrap"); // 超出自动换行，不裁断
				tagRow.style.setProperty("gap", "4px");
				tagRow.style.setProperty("margin-top", "2px");
				tagRow.style.setProperty("font-size", mobile ? "9px" : "10px", "important");
				tagRow.style.setProperty("color", "var(--text-muted)", "important");
				tagRow.style.setProperty("line-height", "1.4", "important");
				tagRow.setAttribute("title", "该文件同时携带的其它标签（完整路径，自动换行）");
				// 其它标签显示模式：3=最多3个再+N；all=完整显示全部并自动换行
				const MAX = tagsMode === "3" ? 3 : otherTags.length;
				for (let i = 0; i < Math.min(otherTags.length, MAX); i++) {
					const chip = tagRow.createSpan({ text: "#" + otherTags[i] });
					chip.style.setProperty("padding", "0 4px", "important");
					chip.style.setProperty("border-radius", "3px", "important");
					chip.style.setProperty("background", "color-mix(in srgb, var(--background-modifier-border) 40%, transparent)", "important");
					chip.style.setProperty("white-space", "nowrap", "important"); // 单个 chip 内部不折行，整行溢出时换行
					chip.setAttribute("title", "#" + otherTags[i]);
				}
				if (otherTags.length > MAX) {
					const more = tagRow.createSpan({ text: `+${otherTags.length - MAX}` });
					more.style.setProperty("color", "var(--text-faint)", "important");
				}
			}
		}
	}
}
