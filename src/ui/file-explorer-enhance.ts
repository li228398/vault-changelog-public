import { setIcon, TAbstractFile } from "obsidian";
import VaultChangelogPlugin from "../main";
import {
	aggregateFolders,
	buildFileRecords,
	buildFolderPaths,
	formatDate,
	formatWords,
	isFolderAllRead,
	readTier,
	type FileRecord,
	type FolderStat,
} from "../core/explorer-stats";
import { markIncomplete, type IncompleteMark } from "../core/incomplete-mark";
import { normFolderPath } from "../core/card-source";
import { getNoteTags } from "../reading-status";
import { sumNet } from "../utils/agg";
import { dateKey, monthKey } from "../utils/date";
import { fmtCount } from "./components";
import { swallow } from '../core/swallow'

/**
 * 装饰原生文件浏览器（左侧文件夹树）。
 * - 文件夹行：右侧 `x/y`（已读/总文件），第二行 `子文件夹数 · 字数 · 链接数`（为 0 不显示）
 * - 文件行：第二行 `字数 · 创建于 2026年10月2日`，已读加 ✓ + 淡显（类名 `.vc-expl-file-read`）
 *
 * 数据来自 `core/explorer-stats` 的聚合表；只增删我们自己的 `.vc-expl-*` 节点，不动原生结构。
 * 通过 MutationObserver 捕捉展开/增删导致的 DOM 重建并重装饰；vault / metadataCache 事件触发重算。
 */
export class ExplorerEnhance {
	private observers: MutationObserver[] = [];
	/** 已挂载 MutationObserver 的 root，避免重复监听（decorateAll 多次调用时幂等）。 */
	private observedRoots = new Set<HTMLElement>();
	private offs: (() => void)[] = [];
	private timer: number | null = null;
	private decoTimer: number | null = null;
	private statsMap: Map<string, FolderStat> = new Map();
	private fileMap: Map<string, FileRecord> = new Map();
	/** 未完成笔记：path → 标记（只收 incomplete=true 的；被排除/已达标的不在里面） */
	private incMap: Map<string, IncompleteMark> = new Map();
	/** 未完成笔记数（递归，含子文件夹）：folder → n */
	private folderInc: Map<string, number> = new Map();
	/** 「可展开」的文件夹路径集合（有子文件夹 或 直接含 md 文件）——recompute 时算。 */
	private expandablePaths: Set<string> = new Set();
	/** 自动展开是否仍武装：用户真实点击过文件夹标题后解除（尊重手动折叠）。 */
	private autoExpandArmed = true;
	/** 仓库级统计栏：本月至今净增字数（新增−删除）；null = 未取到（后端未就绪 / 未算出）。 */
	private monthNet: number | null = null;
	private monthNetAt = 0;
	private monthNetBusy = false;

	constructor(private plugin: VaultChangelogPlugin) {}

	enable(): void {
		// 每次启用都重新武装：设置变更（applyExplorerEnhance）会重建实例
		this.autoExpandArmed = true;
		// 顶层兜底：万一 recompute 仍抛错，绝不能让「启动失败」把整个增强吞掉
		// （曾经有 vault 因单篇异常导致 x/y、字数、未完成标记全都不显示）。
		try {
			this.recompute();
		} catch (e) {
			console.error("[vault-changelog] 文件浏览器统计重算失败（仍尝试装饰已就绪部分）：", e);
		}
		try {
			this.decorateAll();
		} catch (e) {
			console.error("[vault-changelog] 文件浏览器装饰失败：", e);
		}
		this.bindEvents();
		// 兜底：file-explorer leaf 可能晚于启动就绪——被 notebook-navigator 这类
		// 「替换原生文件浏览器」的插件顶替、或布局尚未稳定时，启动时取不到 leaf，
		// 装饰与监听都不会建立。延迟补一次；之后此类插件被关掉、原生树重建时，
		// 下方 layout-change → scheduleDecorate 也会触发，多数情况无需重启即可恢复。
		window.setTimeout(() => this.scheduleDecorate(), 500);
		window.setTimeout(() => this.scheduleDecorate(), 1500);
	}

	disable(): void {
		this.observers.forEach((o) => o.disconnect());
		this.observers = [];
		this.offs.forEach((f) => f());
		this.offs = [];
		if (this.timer) window.clearTimeout(this.timer);
		if (this.decoTimer) window.clearTimeout(this.decoTimer);
		this.timer = null;
		this.decoTimer = null;
		this.observedRoots.clear();
		this.cleanAll();
	}
	/** 设置变更（字数格式/开关）后刷新展示。 */
	refresh(): void {
		this.recompute();
		this.decorateAll();
	}

	private scheduleRecompute(): void {
		if (this.timer) window.clearTimeout(this.timer);
		this.timer = window.setTimeout(() => this.refresh(), 300);
	}

	/**
	 * 外部请求刷新（去抖）。
	 * 关键：全库字数扫描 `scanAll(onProgress)` 会对**每一个文件**回调一次——
	 * 若直接把回调接到 `refresh()`，849 篇笔记会触发 849 次「全库重算 + 全树重装饰」，
	 * 且缓存命中时扫描循环内无 await，849 次会在同一同步任务里连跑，
	 * 直接把主线程冻结（症状：文件列表空白很久才显示）。
	 * 故统一走这里去抖，扫描期间最多每 300ms 刷一次，结束后再造一次。
	 */
	scheduleRefresh(): void {
		this.scheduleRecompute();
	}

	/** 只重画不重算（布局切换/面板重建后的兜底，开销远小于 recompute）。 */
	private scheduleDecorate(): void {
		if (this.decoTimer) window.clearTimeout(this.decoTimer);
		this.decoTimer = window.setTimeout(() => {
			this.decoTimer = null;
			this.decorateAll();
			// 布局重建（工作区恢复 / 面板重建 / leaf 晚就绪）后顺带做一次
			// 「默认展开全部文件夹」——此时树是刚建好的，展开不会有中间态抖动
			this.expandAllFolders();
		}, 300);
	}

	/**
	 * 默认展开全部文件夹（设置 `explorerAutoExpand`，默认开）。
	 *
	 * 为什么需要：原生文件树默认只展开一级文件夹，子夹要逐层点才看得见；
	 * 社区文件浏览器（notebook-navigator 等）都是全展开（用户 2026-10-13 反馈
	 * 「除了一级文件夹其它的需要交互后才显示」）。
	 *
	 * 实现（2026-10-13 第二版，第一版整个没生效，根因见下）：
	 *  Obsidian 1.10 的文件树是**虚拟滚动**：`FolderItem` 构造时 `collapsed=!0` +
	 *  `childrenEl.detach()`——折叠态**没有 `is-collapsed` class**，子容器直接离开 DOM
	 *  （实测 obsidian.asar：`createDiv("tree-item nav-folder")` / `childrenEl.detach()`）。
	 *  所以判据只能是：**有 `.tree-item-children` 子节点 = 已展开；没有 = 折叠着**。
	 *  展开动作 = 对该文件夹的 `.nav-folder-title` 派发 click（基类 setCollapsible 的 toggle）。
	 *  父夹展开后子夹节点才进入视口 → rAF 循环补扫 + MutationObserver 兜新节点。
	 *  叶子文件夹没有 childrenEl 但点了也无害，故用 expandablePaths 预过滤避免空转。
	 *
	 *   disarm：用户**真实点击**（isTrusted）过任何文件夹标题后解除武装——
	 *   此后完全尊重用户的手动折叠，不再自动展开（虚拟滚动下反复展开会和用户打架）。
	 */
	private expandAllFolders(): void {
		if (this.plugin.settings.explorerAutoExpand === false) return;
		let round = 0;
		const step = (): void => {
			const titles: HTMLElement[] = [];
			for (const root of this.leaves()) {
				root.querySelectorAll<HTMLElement>(".nav-folder").forEach((el) => {
					const t = this.expandTargetOf(el);
					if (t) titles.push(t);
				});
			}
			if (titles.length === 0 || round++ > 60) return;
			titles.slice(0, 10).forEach((t) => t.click());
			requestAnimationFrame(step);
		};
		requestAnimationFrame(step);
	}

	/** 该文件夹节点是否「可折叠且当前折叠着」：返回要点击的 title，否则 null。 */
	private expandTargetOf(el: HTMLElement): HTMLElement | null {
		if (!this.autoExpandArmed) return null;
		const path = this.itemPath(el);
		if (!path || !this.expandablePaths.has(path)) return null;
		// 虚拟滚动：折叠时 childrenEl 已 detach —— 有 childrenEl 就是已展开
		if (el.querySelector(":scope > .tree-item-children")) return null;
		return el.querySelector<HTMLElement>(".nav-folder-title");
	}

	/** 新进入视口的文件夹也补展开（虚拟滚动：展开父夹后子夹才被渲染出来）。 */
	private autoExpandNode(node: HTMLElement): void {
		if (!this.autoExpandArmed) return;
		const fresh: HTMLElement[] = [];
		if (node.matches(".nav-folder")) {
			const t = this.expandTargetOf(node);
			if (t) fresh.push(t);
		}
		node.querySelectorAll<HTMLElement>(".nav-folder").forEach((el) => {
			const t = this.expandTargetOf(el);
			if (t) fresh.push(t);
		});
		fresh.slice(0, 10).forEach((t) => t.click());
	}

	private recompute(): void {
		const app = this.plugin.app;
		const wordMap = this.plugin.wordScanner.getMap();
		const files = buildFileRecords(app, wordMap);
		this.fileMap = new Map(files.map((f) => [f.path, f]));
		this.statsMap = aggregateFolders(files, buildFolderPaths(app));
		this.recomputeIncomplete(app, wordMap);
		this.recomputeExpandable(app);
		// 「本月净变动」是异步取数（走 changeSource），单独刷新：同步部分先出，取到后只补画统计栏。
		void this.refreshMonthNet();
	}

	/** 可展开集合：有子文件夹的文件夹 + 直接含 md 文件的文件夹（库根 "" 也算，无害）。 */
	private recomputeExpandable(app: VaultChangelogPlugin["app"]): void {
		const s = new Set<string>();
		try {
			for (const f of app.vault.getAllFolders()) {
				const p = normFolderPath(f.path);
				if (!p) continue;
				const parent = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
				s.add(parent);
			}
			for (const f of app.vault.getMarkdownFiles()) {
				const parent = normFolderPath(f.parent?.path ?? "");
				s.add(parent);
			}
		} catch (e) {
		  /* 取不到就退化：expandTargetOf 全部返回 null，等于不自动展开 */
		  swallow('ui/file-explorer-enhance:silent', e)
		}
		this.expandablePaths = s;
	}

	/**
	 * 未完成笔记表（口径与「未完成笔记」视图一致：同一份设置，见 core/incomplete-mark）。
	 * 成本：一次 metadataCache 遍历（标签现成）+ 字数表查表，不读盘。
	 */
	private recomputeIncomplete(app: VaultChangelogPlugin["app"], wordMap: Map<string, number>): void {
		this.incMap = new Map();
		this.folderInc = new Map();
		const cfg = this.plugin.settings.incompleteNotes;
		if (!cfg) return; // 老数据没这项 → 整个特性静默不启用（不炸）
		for (const f of app.vault.getMarkdownFiles()) {
			// 单篇异常（标签/字数读取偶发问题）绝不该拖累整棵树的计数 → 跳过这篇
			try {
				const mark = markIncomplete(
					{ path: f.path, words: wordMap.get(f.path) ?? 0, tags: getNoteTags(app, f) },
					cfg,
				);
				if (mark.incomplete) this.incMap.set(f.path, mark);
			} catch (e) {
				console.warn("[vault-changelog] 未完成判定跳过", f.path, e);
			}
		}
		// 文件夹级计数（递归，与 aggregateFolders 同口径：前缀匹配）
		for (const folder of this.statsMap.keys()) {
			const prefix = folder === "" ? "" : folder + "/";
			let n = 0;
			for (const p of this.incMap.keys()) if (p.startsWith(prefix)) n++;
			this.folderInc.set(folder, n);
		}
	}

	private leaves(): HTMLElement[] {
		return this.plugin.app.workspace
			.getLeavesOfType("file-explorer")
			.map((l) => l.view?.containerEl)
			.filter((el): el is HTMLElement => !!el);
	}

	private decorateAll(): void {
		for (const root of this.leaves()) {
			this.attach(root);
			// 顶部仓库级统计栏：原生重建会把它一起删掉 → 每次装饰都重新对账/重建（自愈）。
			this.ensureSummary(root);
			root.querySelectorAll(".nav-folder, .nav-file").forEach((el) =>
				this.safeDecorate(el as HTMLElement),
			);
		}
	}

	/**
	 * 在原生文件树顶部维护一条「仓库级统计栏」（总字数 · 文件数 · 本月净变动）。
	 * 插在 `.nav-files-container` **之前**（同级），因此它不随树滚动。
	 * 原生重建会连它一起删 → 靠 decorateAll 每次调用重建（自愈）。
	 */
	private ensureSummary(root: HTMLElement): void {
		const tree = root.querySelector<HTMLElement>(".nav-files-container");
		const parent = tree?.parentElement;
		if (!tree || !parent) return;
		let bar = parent.querySelector<HTMLElement>(":scope > .vc-expl-summary");
		if (!bar) {
			bar = parent.createDiv({ cls: "vc-expl-summary" });
			parent.insertBefore(bar, tree);
		}
		this.renderSummary(bar);
	}

	private renderSummary(bar: HTMLElement): void {
		const mode = this.plugin.settings.wordCountFormat;
		const rootStat = this.statsMap.get("");
		const words = rootStat?.words ?? 0;
		const files = rootStat?.files ?? 0;
		const seg = (label: string, value: string, tip: string, valCls?: string) => {
			const s = bar.createSpan({ cls: "vc-expl-sum-seg", attr: { title: tip } });
			s.createSpan({ cls: "vc-expl-sum-k", text: label });
			s.createSpan({ cls: `vc-expl-sum-v${valCls ? " " + valCls : ""}`, text: value });
		};
		const sep = () => bar.createSpan({ cls: "vc-expl-sum-sep", text: "·" });
		bar.empty();
		seg("总字数", formatWords(words, mode), "全库 Markdown 总字数（真字数，随扫描更新）");
		sep();
		seg("文件", fmtCount(files), "全库 Markdown 文件数");
		if (this.monthNet !== null) {
			const n = this.monthNet;
			const text = n === 0 ? "0" : `${n > 0 ? "+" : "-"}${formatWords(Math.abs(n), mode)}`;
			sep();
			seg(
				"本月",
				text,
				"本月至今净增字数（新增 − 删除）",
				n > 0 ? "vc-expl-sum-up" : n < 0 ? "vc-expl-sum-down" : undefined,
			);
		}
	}

	/** 取本月至今净增字数（新增−删除）。走 changeSource；60s 内不重复取，避免频繁读盘。 */
	private async refreshMonthNet(): Promise<void> {
		if (this.monthNetBusy) return;
		if (this.monthNet !== null && Date.now() - this.monthNetAt < 60_000) return;
		this.monthNetBusy = true;
		try {
			const src = this.plugin.changeSource;
			if (!src) {
				this.monthNet = null;
				return;
			}
			const now = new Date();
			const changes = await src.getFileChanges({ month: monthKey(now) });
			const today = dateKey(now);
			this.monthNet = sumNet(changes.filter((c) => c.timestamp.slice(0, 10) <= today));
			this.monthNetAt = Date.now();
		} catch {
			this.monthNet = null;
		} finally {
			this.monthNetBusy = false;
			// 取到后只重画统计栏，不整树重装饰。
			for (const r of this.leaves()) this.ensureSummary(r);
		}
	}

	/**
	 * 挂载某文件树 root 的增删监听（幂等：已挂过就跳过）。
	 * 合并进 decorateAll —— 这样即便启动时 leaf 不存在、后来才出现，
	 * 只要 decorateAll 被再次调用（layout-change / 延迟兜底），监听就会自动补上，
	 * 无需重启即可恢复（如 notebook-navigator 开关切换导致原生树重建）。
	 */
	private attach(root: HTMLElement): void {
		if (this.observedRoots.has(root)) return;
		this.observedRoots.add(root);
		const obs = new MutationObserver((muts) => {
			let userCollapsed = false;
			for (const m of muts) {
				// 用户折叠（含原生"全部折叠"命令）：文件夹的 children 容器被 detach。
				// 这是"全局折叠失效"的根因——自动展开随后又把它展开回去。检测到即解除武装，
				// 之后完全尊重用户（含全部折叠），不再对抗。（虚拟滚动偶发误判也只致"停止自动展开"，安全。）
				m.removedNodes.forEach((node) => {
					if (node instanceof HTMLElement && node.classList.contains("tree-item-children")) {
						userCollapsed = true;
					}
				});
				m.addedNodes.forEach((node) => {
					if (!(node instanceof HTMLElement)) return;
					if (node.matches(".nav-folder, .nav-file")) this.safeDecorate(node);
					node
						.querySelectorAll(".nav-folder, .nav-file")
						.forEach((el) => this.safeDecorate(el as HTMLElement));
					// 虚拟滚动：展开父夹后子夹节点才出现——新节点补一次自动展开
					this.autoExpandNode(node);
				});
			}
			if (userCollapsed) this.autoExpandArmed = false;
		});
		obs.observe(root, { childList: true, subtree: true });
		this.observers.push(obs);
		// 用户**真实点击**（isTrusted；我们 programmatic 的 click() 是 false）过文件夹标题
		// → 解除自动展开武装，之后完全尊重手动折叠（虚拟滚动下反复展开会和用户打架）。
		root.addEventListener(
			"click",
			(ev) => {
				if (!ev.isTrusted) return;
				const t = ev.target as HTMLElement | null;
				if (t?.closest?.(".nav-folder-title")) this.autoExpandArmed = false;
			},
			true,
		);
	}

	private bindEvents(): void {
		const app = this.plugin.app;
		// 布局切换（工作区恢复/面板重建）后文件树 DOM 可能整体重建，兜底重画一次
		const layout = app.workspace.on("layout-change", () => this.scheduleDecorate());
		this.offs.push(() => app.workspace.offref(layout));
		// 打开文件 → 只重画那一行（让「今日读过」即时出现），不做全树重装饰
		const opened = app.workspace.on("file-open", (file) => {
			if (file) this.decorateRowByPath(file.path);
		});
		this.offs.push(() => app.workspace.offref(opened));
		const changed = app.metadataCache.on("changed", () => this.scheduleRecompute());
		this.offs.push(() => app.metadataCache.offref(changed));
		const created = app.vault.on("create", () => this.scheduleRecompute());
		this.offs.push(() => app.vault.offref(created));
		const deleted = app.vault.on("delete", (f: TAbstractFile) => {
			this.plugin.wordScanner.remove(f.path);
			this.scheduleRecompute();
		});
		this.offs.push(() => app.vault.offref(deleted));
		const renamed = app.vault.on("rename", (f: TAbstractFile, old: string) => {
			this.plugin.wordScanner.remove(old);
			this.scheduleRecompute();
		});
		this.offs.push(() => app.vault.offref(renamed));
	}

	/**
	 * 只清理「自己 title 直接挂的」装饰节点（`:scope >` 不递归）。
	 * 旧实现 `el.querySelectorAll(...)` 会把整个子树的装饰一并删掉：
	 * 父文件夹被重装饰时，子文件夹的徽标、兄弟文件的字数行全部被抹，
	 * 且 MutationObserver 只装饰「新增节点」，被抹的旧节点再也没机会恢复
	 * → 表现为「子文件夹没有 x/y 和第二行、部分文件什么都没有」。
	 */
	private clearDecor(title: HTMLElement): void {
		title
			.querySelectorAll(
				":scope > .vc-expl-line, :scope > .vc-expl-read, :scope > .vc-expl-check" +
					", :scope > .vc-expl-inc-badge",
			)
			.forEach((n) => n.remove());
		title.removeClass("vc-expl-file-read");
		title.removeClass("vc-expl-host");
		title.removeClass("vc-expl-folder-read");
		// 注意：Obsidian 的 removeClass 按实参逐个 classList.remove，**不拆空格**。
		// 传 "a b c" 会因含空格非法 token 抛 InvalidCharacterError，且 clearDecor 在
		// decorateItem 开头必调 → 每个节点都抛 → 装饰全灭。必须拆成多个实参。
		title.removeClass("vc-expl-inc1", "vc-expl-inc2", "vc-expl-inc3", "vc-expl-inc4");
	}

	/** 单项装饰兜底 try/catch：一项抛错不再中断整批（否则排在后面的条目全部裸奔）。 */
	private safeDecorate(el: HTMLElement): void {
		try {
			this.decorateItem(el);
		} catch (e) {
			console.warn("[vault-changelog] 文件浏览器装饰失败：", el.getAttribute("data-path"), e);
		}
	}

	/**
	 * 取条目路径。新版 Obsidian 把 `data-path` 放在 `.nav-folder/.nav-file` 外层；
	 * 旧版（如 1.1.4）放在 `.nav-folder-title/.nav-file-title` 子元素上——
	 * 两者都兼容，否则旧版取不到路径 → decorateItem 直接 return → 整个增强不显示。
	 */
	private itemPath(el: HTMLElement): string | null {
		const own = el.getAttribute("data-path");
		if (own) return own;
		return (
			el.querySelector<HTMLElement>(".nav-folder-title, .nav-file-title")?.getAttribute("data-path") ??
			null
		);
	}

	/**
	 * 用量痕迹（P0）：今日读过 / 常返 / 久未打开。同一行只给一个，避免信息过载。
	 * 无记录（从未打开）返回 null —— 不打扰。
	 */
	private usageTrace(path: string): { text: string; cls: string; title: string } | null {
		const u = this.plugin.usage;
		if (!u || !u.isEnabled() || !this.plugin.settings.explorerUsageTrace) return null;
		const e = u.get(path);
		if (!e || e.count <= 0) return null;
		const now = Date.now();
		const today = u.todayCount(path, now);
		if (today > 0) {
			return { text: "今日读过", cls: "vc-expl-usage vc-expl-usage-today", title: `今天打开 ${today} 次` };
		}
		const idleDays = Math.floor((now - e.lastOpen) / 86_400_000);
		if (idleDays >= 30) {
			return {
				text: "久未打开",
				cls: "vc-expl-usage vc-expl-usage-idle",
				title: `已有 ${idleDays} 天没打开（累计 ${e.count} 次）`,
			};
		}
		if (e.count >= 10) {
			return { text: "常返", cls: "vc-expl-usage vc-expl-usage-freq", title: `累计打开 ${e.count} 次` };
		}
		return null;
	}

	/** 只重画某个路径对应的那一行（打开文件后让痕迹即时出现，避免全树重装饰）。 */
	private decorateRowByPath(path: string): void {
		for (const root of this.leaves()) {
			const nodes = root.querySelectorAll<HTMLElement>(".nav-file");
			for (const el of Array.from(nodes)) {
				const p =
					el.getAttribute("data-path") ??
					el.querySelector(".nav-file-title")?.getAttribute("data-path");
				if (p === path) {
					this.safeDecorate(el);
					break;
				}
			}
		}
	}

	private decorateItem(el: HTMLElement): void {
		const path = this.itemPath(el);
		if (!path) return;
		const isFolder = el.classList.contains("nav-folder");
		const title = el.querySelector(isFolder ? ".nav-folder-title" : ".nav-file-title") as HTMLElement | null;
		if (!title) return;

		if (isFolder) {
			const st = this.statsMap.get(path);
			// 数据未就绪直接返回、不动 DOM——先清后查会把已画好的装饰抹掉且无人补画
			if (!st) return;
			this.clearDecor(title);
			const mode = this.plugin.settings.wordCountFormat;
			// 让标题行可换行：x/y 与名称同行，统计行另起一行
			title.addClass("vc-expl-host");
			// 整文件夹已读 → 醒目徽章 + 行内高亮
			const allRead =
				this.plugin.settings.explorerAllReadHighlight && isFolderAllRead(st);
			if (allRead) title.addClass("vc-expl-folder-read");
			// 右侧已读进度 x/y（粗体 + 按占比五档着色；整篇已读时强调色 + ✓）
			const read = title.createSpan({ cls: "vc-expl-read" });
			if (allRead) {
				read.addClass("vc-expl-read-done");
				const icon = read.createSpan({ cls: "vc-expl-alldone" });
				setIcon(icon, "check");
				read.setAttribute("title", "该文件夹下全部已读");
			} else {
				const tier = readTier(st.read, st.files);
				if (tier >= 1 && tier <= 4) read.addClass(`vc-expl-read-t${tier}`);
			}
			read.createSpan({ text: `${st.read}/${st.files}` });
			// 第二行：未完成 N · 子夹 N · 字数 · 链接数（为 0 的不显示；简略文案，用户 2026-10-13）
			// 不再显示「更新于」——文件夹的更新时间对浏览没有决策价值（用户明确要求去掉）。
			// 「未完成 N」放第二行开头，而不是塞进右侧 x/y 徽标——塞进去会让徽标变宽、
			// 超出宿主预留的右列宽度，压住文件夹名（2026-10-12 血案）。
			// 「链接」的 tooltip 澄清口径：是出链总数（含重复），不是「被引用数」
			const pieces: Array<{ text: string; title?: string; cls?: string }> = [];
			const incN = this.folderInc.get(path) ?? 0;
			if (incN > 0) {
				pieces.push({
					text: `未完成${incN}`,
					cls: "vc-expl-inc-count",
					title: `该文件夹（含子文件夹）有 ${incN} 篇没写到目标字数`,
				});
			}
			if (st.subfolders > 0) {
				pieces.push({ text: `子夹${st.subfolders}`, title: `${st.subfolders} 个直接子文件夹` });
			}
			pieces.push({ text: `字数 ${formatWords(st.words, mode)}` });
			if (st.links > 0) {
				pieces.push({
					text: `链接 ${st.links}`,
					title: "出链总数（含重复：wikilink 与 embed 均计入，非「被引用数」）",
				});
			}
			const line = title.createDiv({ cls: "vc-expl-line" });
			pieces.forEach((p, idx) => {
				if (idx > 0) line.createSpan({ cls: "vc-expl-sep", text: "·" });
				const span = line.createSpan(p.cls ? { cls: p.cls } : {});
				span.setText(p.text);
				if (p.title) span.setAttribute("title", p.title);
			});
			} else {
			const rec = this.fileMap.get(path);
			// 文件行即使本次无数据可画也要先清（重装饰幂等：抹掉旧的 ✓/字数行再按当前数据重画）
			this.clearDecor(title);
			const words = rec ? rec.words : 0;
			const mode = this.plugin.settings.wordCountFormat;

			// ── 完成度徽标：**必须先于统计行入 DOM** ────────────────
			// 徽标要落在「名称行右端」（与文件夹的 x/y 同一竖列，见 2026-10-12 用户拍板），
			// 而 .vc-expl-line 是 flex-basis:100% 的块 —— 任何排在它之后的兄弟节点都会被
			// 挤到**第三行独占**（旧形态「名字 / 字数·创建于 / 73%」就是这么来的）。
			// 故顺序固定为 [名称] [徽标] [统计行]，再靠 margin-left:auto 把徽标顶到右端。
			const mark = this.incMap.get(path);
			const markOn = !!(
				mark &&
				mark.tier > 0 &&
				this.plugin.settings.explorerIncompleteMark
			);
			const alreadyRead = !!(rec && rec.read);
			// 「文件名染色」与「右侧百分比徽标」表达的是**同一个进度**。两者同开时叠加 →
			// 文件树变成一片彩色（用户 2026-10-12 反馈「文档变紫色」），且 tier4 用强调色
			// + 加粗，是全树最跳的一处。故：**徽标开着就不染色**，染色只在关掉徽标时兜底。
			const badgeOn = !!this.plugin.settings.explorerIncompleteBadge;
			if (markOn && !alreadyRead && !badgeOn) title.addClass(`vc-expl-inc${mark.tier}`);
			if (markOn && this.plugin.settings.explorerIncompleteBadge) {
				const target = this.plugin.settings.incompleteNotes?.targetWords ?? 0;
				const badge = title.createSpan({ cls: "vc-expl-inc-badge", text: `${mark.pct}%` });
				badge.setAttribute(
					"title",
					`未完成：${formatWords(words, mode)} / 目标 ${formatWords(target, mode)}` +
						(alreadyRead ? "（已读，故不叠色）" : ""),
				);
			}

			// 第二行：字数 · 创建时间 · 用量痕迹（任一存在即显示）
			const parts: Array<{ text: string; cls?: string; title?: string }> = [];
			if (words > 0) parts.push({ text: `字数 ${formatWords(words, mode)}` });
			if (rec && rec.created) parts.push({ text: `创建于 ${formatDate(rec.created)}` });
			const trace = this.usageTrace(path);
			if (trace) parts.push(trace);
			if (parts.length) {
				title.addClass("vc-expl-host");
				const line = title.createDiv({ cls: "vc-expl-line" });
				parts.forEach((p, idx) => {
					if (idx > 0) line.createSpan({ cls: "vc-expl-sep", text: "·" });
					const span = line.createSpan(p.cls ? { cls: p.cls } : {});
					span.setText(p.text);
					if (p.title) span.setAttribute("title", p.title);
				});
			}
			// 徽标也依赖宿主类（名称收缩出省略号 + 徽标右对齐），无第二行时同样要加
			if (markOn && this.plugin.settings.explorerIncompleteBadge) title.addClass("vc-expl-host");
			if (rec && rec.read) {
				title.addClass("vc-expl-file-read");
				const chk = title.createSpan({ cls: "vc-expl-check" });
				setIcon(chk, "check");
				title.prepend(chk);
			}
		}
	}

	/**
	 * 按需诊断：把文件树每个条目的「路径解析 / 标题元素 / 数据命中 / 是否已装饰」写成 JSON。
	 *
	 * 为什么要有它：装饰类逻辑被逐项 try/catch 包着，任何一环出问题都表现为
	 * **"这一行什么都没有"**，读代码猜不出来（2026-10-12 连续猜错三轮：主题、
	 * 替换型插件、data-path 挂点）。`bad` 会直接点名断在哪一环：
	 * - `no-path`        条目上取不到 data-path（`decorateItem` 第一行就 return）
	 * - `no-title`       取到路径但找不到 .nav-*-title 元素
	 * - `no-stats`       文件夹在 statsMap 里没有这一键（数据未就绪 → 不动 DOM）
	 * - `not-decorated`  三者都正常，但 DOM 上没有任何装饰（被后续重绘冲掉/未挂上）
	 */
	async dumpDiagnostics(): Promise<{ file: string; total: number; bad: number }> {
		const roots = this.leaves();
		const bad: Array<Record<string, unknown>> = [];
		let total = 0;
		for (const root of roots) {
			const nodes = Array.from(
				root.querySelectorAll(".nav-folder, .nav-file"),
			) as HTMLElement[];
			total += nodes.length;
			for (const el of nodes) {
				const path = this.itemPath(el);
				const isFolder = el.classList.contains("nav-folder");
				const title = el.querySelector(
					isFolder ? ".nav-folder-title" : ".nav-file-title",
				) as HTMLElement | null;
				const inStats = path ? this.statsMap.has(path) : null;
				const decorated = !!title?.querySelector(
					":scope > .vc-expl-line, :scope > .vc-expl-read, :scope > .vc-expl-inc-badge",
				);
				const why = !path
					? "no-path"
					: !title
						? "no-title"
						: isFolder && !inStats
							? "no-stats"
							: !decorated
								? "not-decorated"
								: null;
				if (!why) continue;
				bad.push({
					why,
					path,
					ownDataPath: el.getAttribute("data-path"),
					firstTitleDataPath:
						el
							.querySelector(".nav-folder-title, .nav-file-title")
							?.getAttribute("data-path") ?? null,
					isFolder,
					inStats,
					inFileMap: path ? this.fileMap.has(path) : null,
					inFolderInc: path ? this.folderInc.has(path) : null,
					decorated,
					cls: el.className,
					outer: el.outerHTML.slice(0, 400),
				});
			}
		}
		const info = {
			t: new Date().toISOString(),
			roots: roots.length,
			total,
			badCount: bad.length,
			statsFolders: this.statsMap.size,
			statsFiles: this.fileMap.size,
			incomplete: this.incMap.size,
			bad: bad.slice(0, 20),
		};
		const dir = this.plugin.manifest.dir ?? ".obsidian/plugins/vault-changelog";
		const file = `${dir}/explorer-debug.json`;
		await this.plugin.app.vault.adapter.write(file, JSON.stringify(info, null, 2));
		return { file, total, bad: bad.length };
	}

	private cleanAll(): void {
		for (const root of this.leaves()) {
			root
				.querySelectorAll(
					".vc-expl-line, .vc-expl-read, .vc-expl-check, .vc-expl-inc-badge, .vc-expl-inc-count, .vc-expl-summary",
				)
				.forEach((n) => n.remove());
			root
				.querySelectorAll(".vc-expl-file-read")
				.forEach((n) => n.removeClass("vc-expl-file-read"));
			root
				.querySelectorAll(".vc-expl-inc1, .vc-expl-inc2, .vc-expl-inc3, .vc-expl-inc4")
				.forEach((n) =>
					n.removeClass("vc-expl-inc1", "vc-expl-inc2", "vc-expl-inc3", "vc-expl-inc4"),
				);
		}
	}
}
