// 行内块引用：把正文里的 `![[文件#^锚点]]` 渲染成**引用块的内容**。
//
// 核心设计（用户诉求）：**源码里存链接，编辑器里显示内容**。
// 存的是几十字符的 `![[会议#^hl-xxx]]`，显示的是完整正文 —— 反复复制/引用同一段
// 知识时文件体积不会因为内容重复而膨胀，阅读体验又是连续的正文。
//
// 参照 a-outline（Batapha/a-outline）的 inline refs：
//   · span + display:inline，零边框零阴影，只留极淡背景 → 文字还是文字，
//     不像「嵌了一张卡片」（Obsidian 原生 embed 有边框+阴影，故像悬浮图片）；
//   · box-decoration-break: clone → 跨行时每行都完整绘制底色；
//   · 内容走 Markdown 渲染后再把块级元素压成行内 → 粗体/链接/行内代码都保住。
// 未照抄它的「预热时隐藏编辑器」：本插件走懒加载 + 幽灵占位，不必让编辑器闪一下。

import {
	Component,
	MarkdownRenderChild,
	MarkdownRenderer,
	MarkdownView,
	Notice,
	TFile,
	type App,
	type MarkdownPostProcessorContext,
} from "obsidian";
import { StateEffect, StateField, type EditorState } from "@codemirror/state";
import { EditorView, Decoration, type DecorationSet, WidgetType } from "@codemirror/view";
import type VaultChangelog from "../main";
import {
	BlockRefIndex,
	BLOCK_REF_RE,
	readGenericBody,
	replaceBlockBody,
	readHighlightBody,
	replaceHighlightBody,
	type BlockRefInfo,
} from "../core/block-ref";
import { showDupPop, type DupPopItem } from "./doc-dup-pop";
import {
	LINE_FILE_MAX,
	LINE_TOTAL_MAX,
	appendBlockId,
	blockEndLine,
	removeBlockId,
	lineStillMatches,
	newBlockId,
	parseLines,
	type FileLines,
} from "../core/block-lines";
import { swallow } from '../core/swallow'
import { withFileWriteLock } from '../core/fileLock'

/** 切换「是否把引用渲染成正文」的信号（设置项改动时派发） */
export const setBlockRefRenderEnabled = StateEffect.define<boolean>();

/** 三种显示态：正常 / 索引未就绪 / 已确认失效 */
type RefState =
	| { kind: "ok"; info: BlockRefInfo }
	| { kind: "ghost" }
	| { kind: "missing"; anchor: string };

export interface BlockRefRuntime {
	index: BlockRefIndex;
	/**
	 * **行级索引**：path → 该篇可引用的行（`@` 全库块搜索的候选来源）。
	 * 在 warm 那一次读盘里**顺带**建好 —— 绝不为了它再把库读一遍。
	 */
	lines: Map<string, FileLines>;
	/** 正在加载中的锚点，避免并发重复读 */
	loading: Set<string>;
	/** 已尝试加载、确认索引里没有的锚点（区分「还在读」与「读完了确实没有」） */
	resolved: Set<string>;
	warming: boolean;
	/**
	 * **失链兜底快照**：anchor → 上次已知的正文。
	 * 用途：基准被删 / 锚点丢失时，引用处仍显示最后已知内容，而不是只剩一条虚线
	 * （用户 2026-10-09「害怕删除基准片段的块链接」—— 最坏结果只是不再自动更新，不会丢内容）。
	 */
	snapshots: Map<string, string>;
	snapshotsLoaded: boolean;
}

export function getBlockRefRuntime(plugin: VaultChangelog): BlockRefRuntime {
	const p = plugin as unknown as { __blockRefRuntime?: BlockRefRuntime };
	if (!p.__blockRefRuntime) {
		p.__blockRefRuntime = {
			index: new BlockRefIndex(),
			lines: new Map(),
			loading: new Set(),
			resolved: new Set(),
			warming: false,
			snapshots: new Map(),
			snapshotsLoaded: false,
		};
	}
	return p.__blockRefRuntime;
}

/** 快照落盘位置（沿用插件既有缓存目录）。 */
const SNAP_PATH = ".repo-dashboard/blockref-snapshots.json";
/** 快照条数上限：只留最近这些，避免无限膨胀。 */
const SNAP_MAX = 500;

/** 载入快照（幂等）。 */
export async function loadBlockRefSnapshots(plugin: VaultChangelog): Promise<void> {
	const rt = getBlockRefRuntime(plugin);
	if (rt.snapshotsLoaded) return;
	rt.snapshotsLoaded = true;
	try {
		const ad = plugin.app.vault.adapter;
		if (!(await ad.exists(SNAP_PATH))) return;
		const data = JSON.parse(await ad.read(SNAP_PATH)) as { items?: Record<string, string> };
		for (const [k, v] of Object.entries(data?.items ?? {})) {
			if (typeof v === "string") rt.snapshots.set(k, v);
		}
	} catch (e) {
	  /* 坏快照不致命 */
	  swallow('ui/block-ref-inline:silent', e)
	}
}

/** 取快照表（渲染时查「上次已知内容」用）。 */
export function getBlockRefSnapshots(plugin: VaultChangelog): Map<string, string> {
	return getBlockRefRuntime(plugin).snapshots;
}

/** 记一条快照（内容没变就不重复落盘）。 */
export function saveBlockRefSnapshot(plugin: VaultChangelog, anchor: string, body: string): void {
	if (!anchor || !body) return;
	const rt = getBlockRefRuntime(plugin);
	if (rt.snapshots.get(anchor) === body) return;
	rt.snapshots.set(anchor, body);
	if (rt.snapshots.size > SNAP_MAX) {
		// 粗暴裁剪：丢最早写入的一半（快照是"兜底"，不值得精细 LRU）
		const keys = [...rt.snapshots.keys()].slice(0, Math.floor(SNAP_MAX / 2));
		for (const k of keys) rt.snapshots.delete(k);
	}
	void persistSnapshots(plugin);
}

async function persistSnapshots(plugin: VaultChangelog): Promise<void> {
	try {
		const rt = getBlockRefRuntime(plugin);
		const ad = plugin.app.vault.adapter;
		await ad.mkdir(".repo-dashboard").catch(() => undefined);
		await ad.write(
			SNAP_PATH,
			JSON.stringify({ version: 1, items: Object.fromEntries(rt.snapshots) }),
		);
	} catch (e) {
	  /* 落盘失败不影响内存快照 */
	  swallow('ui/block-ref-inline:silent', e)
	}
}

/** 指定文件重新入索引（引用化后让新锚点立刻可用）。 */
export async function refreshBlockRefFiles(plugin: VaultChangelog, paths: string[]): Promise<void> {
	const rt = getBlockRefRuntime(plugin);
	for (const p of paths) {
		const f = plugin.app.vault.getAbstractFileByPath(p);
		if (!(f instanceof TFile)) continue;
		const c = await plugin.app.vault.cachedRead(f).catch(() => null);
		if (c == null) continue;
		rt.index.setFile(p, f.stat.mtime, c);
		// 行级索引同步更新：引用化补出的新锚点要立刻能被 @ 搜到
		if (f.stat.size <= LINE_FILE_MAX) {
			rt.lines.set(p, { mtime: f.stat.mtime, entries: parseLines(c) });
		}
	}
	notifyBlockRefRedraw(plugin);
}

/** 每文件的防抖计时器（连续保存不风暴）。 */
const REFRESH_TIMERS = new Map<string, number>();

/**
 * 文件改动后**防抖**刷新索引并重画（锚点 + 反向引用 + 角标）。
 * 为什么防抖：`modify` 在每次保存都触发，若立刻全量重画会打扰正在打字的手感；
 * 250ms 空闲后再刷新，连续性输入期间几乎零成本。删除 / 改名仍走即时路径。
 */
export function scheduleBlockRefRefresh(plugin: VaultChangelog, path: string): void {
	const prev = REFRESH_TIMERS.get(path);
	if (prev !== undefined) window.clearTimeout(prev);
	const t = window.setTimeout(() => {
		REFRESH_TIMERS.delete(path);
		void refreshBlockRefFiles(plugin, [path]);
	}, 250);
	REFRESH_TIMERS.set(path, t);
}

/** 是否开启行内渲染（默认开：这是功能主价值） */
function currentRenderEnabled(plugin: VaultChangelog): boolean {
	const c = (plugin.settings as unknown as { completion?: { blockRefRender?: boolean } }).completion;
	return c?.blockRefRender !== false;
}

/** 源文件链接 → TFile（引用里写的常是短文件名，需按 basename 兜底匹配） */
function resolveSourceFile(app: App, link: string): TFile | null {
	const want = link.trim().replace(/^\.?\//, "");
	if (!want) return null;
	const files = app.vault.getMarkdownFiles();
	const withExt = want.endsWith(".md") ? want : `${want}.md`;
	for (const f of files) if (f.path === withExt || f.path === want) return f;
	const base = withExt.split("/").pop()!;
	return files.find((f) => f.path.split("/").pop() === base) ?? null;
}

/** 读源文件入索引；完成后请求重绘 */
async function ensureFileLoaded(
	plugin: VaultChangelog,
	rt: BlockRefRuntime,
	app: App,
	link: string,
	anchor: string,
): Promise<void> {
	if (rt.index.get(anchor)) return;
	if (rt.loading.has(anchor)) return;

	const file = resolveSourceFile(app, link);
	if (!file) {
		// 源文件都找不到 → 直接判定失效，别反复重试
		rt.resolved.add(anchor);
		notifyBlockRefRedraw(plugin);
		return;
	}
	if (!rt.index.isFresh(file.path, file.stat.mtime)) {
		rt.loading.add(anchor);
		try {
			const content = await app.vault.cachedRead(file);
			rt.index.setFile(file.path, file.stat.mtime, content);
		} catch {
			// 读不到（已删 / 无权限）：保持 ghost，下次重绘再试
			return;
		} finally {
			rt.loading.delete(anchor);
		}
	}

	// 文件已解析但锚点仍不在其中 → 引用失效
	rt.resolved.add(anchor);
	notifyBlockRefRedraw(plugin);
}

/** 预热：全库扫一遍（锚点索引 + **行级索引**），供 `@` 补全出候选（渲染是懒加载，不需要预热） */
export async function warmBlockRefIndex(plugin: VaultChangelog, app: App): Promise<void> {
	const rt = getBlockRefRuntime(plugin);
	// 已有预热在进行：**别再并发起第二个循环**（两个循环会各读一批文件，白翻一倍 IO）。
	// 这里只短暂等一等就拿现有结果走人 —— 调用方（@ 触发）也不该被一次全库扫描卡住。
	if (rt.warming) {
		await new Promise((r) => setTimeout(r, 600));
		return;
	}
	rt.warming = true;
	let total = 0;
	try {
		for (const file of app.vault.getMarkdownFiles()) {
			const indexFresh = rt.index.isFresh(file.path, file.stat.mtime);
			const linesFresh = rt.lines.get(file.path)?.mtime === file.stat.mtime;
			if (rt.loading.has(file.path) || (indexFresh && linesFresh)) continue;
			rt.loading.add(file.path);
			try {
				const content = await app.vault.cachedRead(file);
				rt.index.setFile(file.path, file.stat.mtime, content);
				// 行级索引：复用**同一次**读盘，顺带建好（@ 搜任意一段话靠它）
				if (total < LINE_TOTAL_MAX && file.stat.size <= LINE_FILE_MAX) {
					const entries = parseLines(content);
					total += entries.length;
					rt.lines.set(file.path, { mtime: file.stat.mtime, entries });
				}
			} catch (e) {
			  /* 跳过读不到的文件 */
			  swallow('ui/block-ref-inline:silent', e)
			} finally {
				rt.loading.delete(file.path);
			}
		}
	} finally {
		rt.warming = false;
	}
	notifyBlockRefRedraw(plugin);
}

/**
 * 给目标行所在块确保一个块 id：**已有就复用，没有就生成并写回目标笔记**。
 *
 * 这是"任意一段话都能被 @ 搜到"的另一半（抄 a-outline 的 ensureBlockId）：
 * 行级索引负责"能搜到"，这里负责"搜到之后怎么变成可引用的块"。
 *
 * 安全设计（宁可不写，不可写错）：
 *  · 先查 metadataCache.blocks，命中直接复用，绝不重复追加；
 *  · 写回只做一件事：在**块末行**行尾追加 ` ^id`（列表项落本行、段落落段末 —— 否则 Obsidian 不认）；
 *  · 该行已有锚点 → 中止写入并把已有的 id 交回去；
 *  · 写前 `markSuppress`：本插件自己是变动追踪器，不能把自己的写入记成一次"你改了这篇"。
 */
export async function ensureBlockId(
	plugin: VaultChangelog,
	file: TFile,
	lineNo: number,
	/** 候选来自索引那一刻的行文本：写入前用来核对这一行是否已被换掉 */
	expectText?: string,
): Promise<string> {
	const app = plugin.app as App;
	const cache = app.metadataCache.getFileCache(file);
	const used = new Set<string>(Object.keys(cache?.blocks ?? {}));
	if (cache?.blocks) {
		for (const [id, block] of Object.entries(cache.blocks)) {
			if (block.position.start.line <= lineNo && lineNo <= block.position.end.line) return id;
		}
	}
	const endLine = blockEndLine((cache?.sections ?? []) as never, lineNo);
	const id = newBlockId(used);
	plugin.snapshot?.markSuppress(file.path);
	let written = false;
	let drifted = false;
	// 写锁：补锚点改的是用户正文，与编辑器保存并发时会互相覆盖
	await withFileWriteLock(file.path, () =>
		app.vault.process(file, (data) => {
			// 行号漂移防护（G-1 必修①）：候选只带「索引那一刻」的行号，
			// 未保存编辑 / 暖机未覆盖 / 同步改动都可能让这一行换成别的内容。
			// 宁可这次不写，也不能把锚点追加到无关段落（写错比不写更糟）。
			if (expectText && !lineStillMatches(data, lineNo, expectText)) {
				drifted = true;
				return data;
			}
			const next = appendBlockId(data, endLine, id);
			if (next === null) return data;
			written = true;
			return next;
		})
	);
	// 行号漂移：不写、也不回退到「从 endLine 捞已有锚点」（那是另一段块的 id）
	if (drifted) return "";
	if (written) {
		await refreshBlockRefFiles(plugin, [file.path]);
		// G-2 必修①：diff 记录仍然抑制（否则每次 @ 都污染变更清单），但必须让用户看见这次写回
		notifyAnchorBackfilled(plugin, file, endLine + 1, id);
		return id;
	}
	// 没写（多半是这一行本来就有锚点，只是缓存还没更新）→ 把已有的 id 找出来复用
	const line = (await app.vault.cachedRead(file).catch(() => "")).split("\n")[endLine] ?? "";
	const m = /\s\^([A-Za-z0-9_-]+)\s*$/.exec(line);
	return m ? m[1] : "";
}

/**
 * 补锚点回执（G-2 必修①）：写入被 markSuppress 抑制了 diff，但正文凭空多一段 `^sb-`
 * 仍要让人看见。8 秒内可撤销，撤销只摘这一枚锚点。
 */
function notifyAnchorBackfilled(plugin: VaultChangelog, file: TFile, lineNo: number, id: string): void {
	const notice = new Notice(`已在《${file.basename}》第 ${lineNo} 行补锚点 ^${id}`, 8000);
	const undo = notice.noticeEl.createEl("button", { text: "撤销", cls: "vc-anchor-notice-undo" });
	undo.type = "button";
	undo.addEventListener("click", (ev) => {
		ev.preventDefault();
		ev.stopPropagation();
		notice.hide();
		void undoAnchorBackfill(plugin, file, id);
	});
}

/** 撤销补锚点：只摘这一枚 id，找不到就明说，不写空内容。 */
async function undoAnchorBackfill(plugin: VaultChangelog, file: TFile, id: string): Promise<void> {
	plugin.snapshot?.markSuppress(file.path);
	let removed = false;
	await withFileWriteLock(file.path, () =>
		plugin.app.vault.process(file, (data) => {
			const next = removeBlockId(data, id);
			if (next === null) return data;
			removed = true;
			return next;
		})
	);
	if (!removed) {
		new Notice(`没找到 ^${id}，可能已经被你改掉或删掉了`);
		return;
	}
	await refreshBlockRefFiles(plugin, [file.path]);
	new Notice(`已撤销：《${file.basename}》的锚点 ^${id} 已移除`);
}

/** 请求所有编辑器重绘（索引变化后让 widget 重建） */
export function notifyBlockRefRedraw(plugin: VaultChangelog): void {
	const on = currentRenderEnabled(plugin);
	// iterateAllLeaves 只接受回调、不返回迭代器，先收集再遍历
	const views: { editor?: { cm?: EditorView } }[] = [];
	plugin.app.workspace.iterateAllLeaves((leaf) => {
		views.push(leaf.view as { editor?: { cm?: EditorView } });
	});
	for (const v of views) {
		if (!v.editor?.cm) continue;
		v.editor.cm.dispatch({ effects: setBlockRefRenderEnabled.of(on) });
	}
}

/** 需要压成行内的块级标签（pre 保持块级：代码块不该被压平） */
const FLATTEN_SEL = "p, h1, h2, h3, h4, h5, h6, ul, ol, blockquote";

/**
 * Markdown 渲染后把最外层块级元素压成行内。
 *
 * a-outline 用 CSS 兜底（`span.oo-ref > p { display:inline }`）；这里在 JS 里做一次，
 * 等价，但顺带清掉默认 margin —— h1/p 的上下 margin 在行内盒里会撑出空隙，
 * 视觉上又出现「这里是一个块」的暗示。
 */
function flattenBlocks(root: HTMLElement): void {
	// querySelectorAll 返回 Element，需断言为 HTMLElement 才有 style
	for (const node of Array.from(root.querySelectorAll(FLATTEN_SEL)) as HTMLElement[]) {
		// 只处理最外层：内层节点若已处于某个被压平的块里，跳过
		if (node.parentElement?.closest(FLATTEN_SEL)) continue;
		node.style.display = "inline";
		node.style.margin = "0";
	}
	for (const li of Array.from(root.querySelectorAll("li")) as HTMLElement[]) {
		li.style.display = "inline";
		li.style.margin = "0";
	}
	// 列表 marker 在 display:inline 下会跑到行首，视觉上像多余符号
	for (const list of Array.from(root.querySelectorAll("ul,ol")) as HTMLElement[]) {
		list.style.paddingInlineStart = "0";
		list.style.listStyle = "none";
	}
}

/** 单条引用的 widget */
class BlockRefWidget extends WidgetType {
	private comp: Component | null = null;

	constructor(
		private readonly state: RefState,
		/** 原始 `![[...]]` 文本：ghost / missing 态直接显示它 */
		private readonly raw: string,
		private readonly plugin: VaultChangelog,
	) {
		super();
	}

	eq(other: BlockRefWidget): boolean {
		if (other.raw !== this.raw || other.state.kind !== this.state.kind) return false;
		if (this.state.kind === "ok" && other.state.kind === "ok") {
			return (
				other.state.info.anchor === this.state.info.anchor &&
				other.state.info.mtime === this.state.info.mtime
			);
		}
		return true;
	}

	toDOM(): HTMLElement {
		const el = document.createElement("span");
		el.className = "vc-blockref";

		// ① 引用失效：**优先显示"上次已知内容"**（失链兜底），实在没有才退化成虚线占位
		if (this.state.kind === "missing") {
			const snap = getBlockRefSnapshots(this.plugin).get(this.state.anchor);
			if (snap) {
				el.classList.add("vc-blockref--stale");
				el.textContent = snap;
				el.setAttribute(
					"title",
					"源已不存在 —— 显示的是上次已知内容（只读兜底，不再随基准更新）",
				);
				return el;
			}
			el.classList.add("vc-blockref--missing");
			el.textContent = this.raw;
			el.setAttribute("title", "引用目标不存在：块可能已被删除或改名");
			return el;
		}

		// ② 索引未就绪：半透明幽灵态，加载完成后重绘成正文
		if (this.state.kind === "ghost") {
			el.classList.add("vc-blockref--ghost");
			el.textContent = this.raw;
			el.setAttribute("title", "正在载入引用内容…");
			return el;
		}

		// ③ 正常态：只显示内容，不显示链接本身
		const info = this.state.info;
		// 正文放进内层 span：Markdown 渲染会往里追加节点，编辑入口作为兄弟节点才不会被冲掉
		el.textContent = "";
		// 同步块标识：所有引用（generic / highlight 基准）在正文前挂一枚「同步」小标签，
		// 与基准块段尾的「被 N 处引用」角标呼应（用户 2026-10-09：引用块只是淡底色，不够显眼）
		{
			const sync = document.createElement("span");
			sync.className = "vc-blockref-sync";
			sync.textContent = "同步";
			sync.setAttribute("aria-hidden", "true");
			el.appendChild(sync);
		}
		const body = document.createElement("span");
		body.className = "vc-blockref-body";
		// 先同步写入纯文本，避免 Markdown 渲染返回前出现空白闪烁
		body.textContent = info.body;
		el.appendChild(body);

		// 两种基准都可就地编辑（改写基准 → 所有引用一起变）：generic 普通段落 + highlight 高亮块 callout
		{
			const edit = document.createElement("span");
			edit.className = "vc-blockref-edit";
			edit.textContent = "✎";
			edit.setAttribute("role", "button");
			edit.setAttribute("tabindex", "0");
			edit.setAttribute("title", "就地编辑这段（改的是基准，所有引用会一起更新）");
			const openEdit = (x: number, y: number): void => {
				openRefEditor(this.plugin, info, x, y);
			};
			// 键盘触发时没有坐标 → 用元素包围盒兜底
			const openEditAtEl = (): void => {
				const r = el.getBoundingClientRect();
				openEdit(r.left + r.width / 2, r.bottom);
			};
			// 拦 mousedown：否则会先触发外层「点击跳转到原文」
			edit.addEventListener("mousedown", (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
			});
			edit.addEventListener("click", (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				openEdit(ev.clientX, ev.clientY);
			});
			edit.addEventListener("keydown", (ev: KeyboardEvent) => {
				if (ev.key !== "Enter" && ev.key !== " ") return;
				ev.preventDefault();
				ev.stopPropagation();
				openEditAtEl();
			});
			el.appendChild(edit);
		}

		const file = info.file.split("/").pop() ?? info.file;
		el.setAttribute(
			"title",
			`${info.body}\n\n—— ${file} · 第 ${info.line} 行` +
				(info.theme ? `\n主题：${info.theme}` : "") +
				`\n点击跳转到原文`,
		);
		el.addEventListener("mousedown", (ev) => {
			// preventDefault 不可省：否则光标会落到 widget 之后，编辑器状态错乱
			ev.preventDefault();
			ev.stopPropagation();
			void this.jump(info);
		});

		// 保留粗体 / 链接 / 行内代码：走 Markdown 渲染再把块级压成行内
		if (info.body) {
			this.comp = new Component();
			void MarkdownRenderer.render(this.plugin.app, info.body, body, info.file, this.comp)
				.then(() => flattenBlocks(body))
				.catch(() => {
					// 渲染失败就保持纯文本，不影响阅读
				});
		}
		return el;
	}

	/** 跳到源文件的锚点所在行 */
	private async jump(info: BlockRefInfo): Promise<void> {
		const app = this.plugin.app as App;
		const file = app.vault.getAbstractFileByPath(info.file);
		if (!(file instanceof TFile)) return;
		await app.workspace.getLeaf(false).openFile(file, { eState: { line: info.line - 1 } });
		// openLinkText 负责把光标落到块锚点（openFile 的 eState 只能到行）
		const base = info.file.split("/").pop() ?? info.file;
		app.workspace.openLinkText(`${base}#^${info.anchor}`, "", true);
	}

	ignoreEvent(): boolean {
		// ghost / missing 态不响应点击
		return this.state.kind !== "ok";
	}

	destroy(): void {
		this.comp?.unload();
		this.comp = null;
	}
}

/** 一处装饰区间（from/to + 装饰本身）。 */
interface DecoRange {
	from: number;
	to: number;
	deco: Decoration;
}

/** 源文件短名 */
function shortName(path: string): string {
	return path.split("/").pop() ?? path;
}

/** 跳到某篇的某一行（编辑模式走编辑器、阅读模式走 ephemeralState）。 */
async function jumpToPath(plugin: VaultChangelog, path: string, line: number): Promise<void> {
	try {
		await plugin.app.workspace.openLinkText(path, "/", false);
		const md = plugin.app.workspace.getActiveViewOfType(MarkdownView);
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
	  swallow('ui/block-ref-inline:silent', e)
	}
}

/** 「被 N 处引用」角标（画在基准块段尾）。这是「双向同步」的反向：从基准能查到谁引用了它。 */
class RefCountWidget extends WidgetType {
	constructor(
		private readonly anchor: string,
		private readonly count: number,
		private readonly plugin: VaultChangelog,
	) {
		super();
	}

	eq(other: RefCountWidget): boolean {
		return other.anchor === this.anchor && other.count === this.count;
	}

	toDOM(): HTMLElement {
		const el = document.createElement("span");
		el.className = "vc-blockref-refcount";
		el.textContent = `被 ${this.count} 处引用`;
		el.setAttribute("role", "button");
		el.setAttribute("tabindex", "0");
		el.setAttribute(
			"title",
			`这段是同步块基准，被 ${this.count} 处引用 —— 点击查看都在哪（只读，不改正文）`,
		);

		const open = (x: number, y: number): void => {
			const refs = getBlockRefRuntime(this.plugin).index.refsOf(this.anchor);
			const items: DupPopItem[] = refs.map((u) => ({
				line: u.line,
				raw: shortName(u.path),
				onPick: () => void jumpToPath(this.plugin, u.path, u.line),
			}));
			showDupPop({
				x,
				y,
				title: `同步块基准 · 被 ${refs.length} 处引用`,
				items,
				onCopy: () => {
					void navigator.clipboard?.writeText(this.copyText()).then(
						() => new Notice("已复制引用链接，可粘贴到别处"),
						() => new Notice("复制失败"),
					);
				},
			});
		};
		// 键盘触发时没有坐标 → 用元素包围盒兜底，否则会定位到左上角
		const openAtEl = (): void => {
			const r = el.getBoundingClientRect();
			open(r.left + r.width / 2, r.bottom);
		};

		el.addEventListener("mousedown", (ev) => {
			ev.preventDefault();
			ev.stopPropagation();
			open(ev.clientX, ev.clientY);
		});
		el.addEventListener("keydown", (ev: KeyboardEvent) => {
			if (ev.key !== "Enter" && ev.key !== " ") return;
			ev.preventDefault();
			ev.stopPropagation();
			openAtEl();
		});
		return el;
	}

	private copyText(): string {
		const info = getBlockRefRuntime(this.plugin).index.get(this.anchor);
		const file = info ? shortName(info.file) : "";
		// 不带 `!`：与 `@` 插入的写法一致（阅读模式下最坏只是普通链接，不会撑成块级嵌入）
		return file ? `[[${file}#^${this.anchor}]]` : `#^${this.anchor}`;
	}

	ignoreEvent(): boolean {
		return false;
	}
}

/** 扫描文档，把所有 `![[文件#^锚点]]` 换成 widget。 */
function collectRefDecos(state: EditorState, plugin: VaultChangelog): DecoRange[] {
	const rt = getBlockRefRuntime(plugin);
	const app = plugin.app as App;
	const text = state.doc.toString();
	const out: DecoRange[] = [];

	BLOCK_REF_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = BLOCK_REF_RE.exec(text))) {
		const link = m[1] || plugin.app.workspace.getActiveFile()?.path || "";
		const anchor = m[2] ?? "";
		if (!anchor) continue;
		const info = rt.index.get(anchor);
		let st: RefState;
		if (info) {
			st = { kind: "ok", info };
			// 顺手记快照：内容没变就不落盘，成本可忽略
			saveBlockRefSnapshot(plugin, info.anchor, info.body);
		} else if (rt.resolved.has(anchor)) st = { kind: "missing", anchor };
		else {
			st = { kind: "ghost" };
			void ensureFileLoaded(plugin, rt, app, link, anchor);
		}
		out.push({
			from: m.index,
			to: m.index + m[0].length,
			deco: Decoration.replace({ widget: new BlockRefWidget(st, m[0], plugin) }),
		});
	}
	return out;
}

/** 段尾锚点行：`^id` / `> ^id`（与 core/block-ref 的 ANCHOR_END_RE 同口径）。 */
const DOC_ANCHOR_RE = /(?:^|\s)\^([A-Za-z0-9_-]+)\s*$/;

/** 段尾锚点文字淡显 + 被引用的基准块「整段竖条 + 被 N 处引用角标」。 */
function collectAnchorDecos(state: EditorState, plugin: VaultChangelog): DecoRange[] {
	const rt = getBlockRefRuntime(plugin);
	const out: DecoRange[] = [];
	const seen = new Set<string>();
	// 同一段可能被多次标记 → 按行去重（Decoration.line 同位置重复会破坏"已排序"约束）
	const markedLines = new Set<number>();
	for (let n = 1; n <= state.doc.lines; n++) {
		const line = state.doc.line(n);
		const m = DOC_ANCHOR_RE.exec(line.text);
		if (!m) continue;
		const anchor = m[1];
		const caret = line.from + m.index + (m[0].length - m[0].trimStart().length);
		const end = line.from + line.text.trimEnd().length;
		if (end > caret) out.push({ from: caret, to: end, deco: Decoration.mark({ class: "vc-anchor-dim" }) });
		if (seen.has(anchor)) continue;
		seen.add(anchor);
		const count = rt.index.refCount(anchor);
		if (count <= 0) continue;
		out.push({
			from: line.to,
			to: line.to,
			deco: Decoration.widget({ widget: new RefCountWidget(anchor, count, plugin), side: 1 }),
		});
		// 基准块标识：整段左侧画一道竖条（段 = 空行分隔的连续行；锚点在段末，向上走到空行即段首）。
		// 逐行 `Decoration.line` 拼接成一条连续的竖条（对多行段落也成立）。
		let s = n;
		while (s - 1 >= 1 && state.doc.line(s - 1).text.trim() !== "") s--;
		for (let k = s; k <= n; k++) {
			if (markedLines.has(k)) continue;
			markedLines.add(k);
			const at = state.doc.line(k).from;
			out.push({ from: at, to: at, deco: Decoration.line({ class: "vc-syncbase-line" }) });
		}
	}
	return out;
}

/** 合并所有装饰（引用 widget + 锚点淡显 + 引用计数角标），按 from 升序成一个 DecorationSet。 */
function buildDecorations(state: EditorState, plugin: VaultChangelog): DecorationSet {
	const all = [...collectRefDecos(state, plugin), ...collectAnchorDecos(state, plugin)];
	if (!all.length) return Decoration.none;
	all.sort((a, b) => a.from - b.from || a.to - b.to);
	return Decoration.set(
		all.map((r) => r.deco.range(r.from, r.to)),
		true,
	);
}

/** 注册到 registerEditorExtension 的扩展工厂（闭包持有 plugin 以读设置与索引） */
export function blockRefInlineExtension(plugin: VaultChangelog) {
	let enabled = currentRenderEnabled(plugin);
	return StateField.define<DecorationSet>({
		create: (state) => (enabled ? buildDecorations(state, plugin) : Decoration.none),
		update(value, tr) {
			let signaled = false;
			for (const e of tr.effects) {
				if (e.is(setBlockRefRenderEnabled)) {
					enabled = e.value;
					signaled = true;
				}
			}
			if (!enabled) return Decoration.none;
			if (signaled || tr.docChanged) return buildDecorations(tr.state, plugin);
			return value.map(tr.changes);
		},
		provide: (f) => EditorView.decorations.from(f),
	});
}

// ───────────────────── 阅读模式渲染（阅读视图 / 悬停预览 / 整页嵌入内部）─────────────────────

/** 嵌套引用最多渲染几层（再深显示省略号，抄 a-outline）。 */
const MAX_NEST_DEPTH = 2;

/**
 * 阅读模式：把 `[[文件#^锚点]]`（普通链接）与 `![[文件#^锚点]]`（嵌入）**都**换成行内 span。
 *
 * 为什么必须补这条路（2026-10-12）：此前只有 CM6 编辑器扩展，阅读模式完全不渲染 ——
 * 而带 `!` 的嵌入在阅读模式会被 Obsidian 渲染成块级卡片（占一整块、破坏段落），
 * 正是用户说的"原生嵌入破坏段落格式"。a-outline 用同一招在阅读视图也做成行内。
 * 注册成 postProcessor 后，阅读视图、悬停预览、整页嵌入内部都会生效；
 * 嵌套引用会经由渲染管线再次进入本处理器，深度由 refDepthOf 用 DOM 祖先链控制。
 */
export function registerBlockRefReading(plugin: VaultChangelog): void {
	plugin.registerMarkdownPostProcessor((el, ctx) => {
		if (!currentRenderEnabled(plugin)) return;
		replaceRefsInReading(plugin, el, ctx.sourcePath, ctx);
	});
}

function replaceRefsInReading(
	plugin: VaultChangelog,
	rootEl: HTMLElement,
	sourcePath: string,
	ctx: MarkdownPostProcessorContext,
): void {
	const targets: { node: Element; src: string }[] = [];
	for (const node of Array.from(rootEl.querySelectorAll(".internal-embed"))) {
		targets.push({ node, src: node.getAttribute("src") ?? "" });
	}
	// 阅读视图里指向 #^ 的**普通链接**也渲染成内容（`@` 插入的就是这种写法）
	for (const node of Array.from(rootEl.querySelectorAll("a.internal-link"))) {
		targets.push({
			node,
			src: node.getAttribute("data-href") ?? node.getAttribute("href") ?? "",
		});
	}
	for (const { node, src } of targets) {
		if (!src || !src.includes("#^")) continue;
		const span = document.createElement("span");
		span.className = "vc-blockref vc-blockref--reading";
		span.setAttribute("data-vc-href", src);
		const depth = refDepthOf(node, src);
		node.replaceWith(span);
		if (depth === "cycle" || depth >= MAX_NEST_DEPTH) {
			span.textContent = "…";
			span.classList.add("vc-blockref--missing");
			continue;
		}
		ctx.addChild(new BlockRefChild(plugin, span, src, sourcePath));
	}
}

/** 沿 DOM 祖先链数嵌套层数；同一 src 再次出现判为循环引用。 */
function refDepthOf(node: Element, src: string): number | "cycle" {
	let depth = 0;
	let cur: Element | null = node.parentElement;
	while (cur) {
		const anc = cur.closest(".vc-blockref");
		if (!anc) break;
		if (anc.getAttribute("data-vc-href") === src) return "cycle";
		depth++;
		cur = anc.parentElement;
	}
	return depth;
}

/**
 * 阅读模式的一处引用：异步取内容后填进 span（DOM 已被移除就放弃，绝不写脏）。
 * 继承 MarkdownRenderChild 而不是 Component —— postProcessor 的 ctx.addChild 只收前者。
 */
class BlockRefChild extends MarkdownRenderChild {
	private comp: Component | null = null;

	constructor(
		private readonly plugin: VaultChangelog,
		private readonly span: HTMLElement,
		private readonly src: string,
		private readonly sourcePath: string,
	) {
		super(span);
	}

	onload(): void {
		void this.render();
	}

	onunload(): void {
		this.comp?.unload();
		this.comp = null;
	}

	private async render(): Promise<void> {
		const anchor = /#\^([A-Za-z0-9_-]+)/.exec(this.src)?.[1] ?? "";
		if (!anchor) return;
		const link = (this.src.split("#^")[0] ?? "").replace(/^!/, "");
		const rt = getBlockRefRuntime(this.plugin);
		const app = this.plugin.app as App;
		let info = rt.index.get(anchor);
		if (!info) {
			// 同文件引用（`[[#^id]]` / `![[#^id]]`）link 是空的 → 拿当前文档兜底，
			// 否则 resolveSourceFile 会当"找不到文件"直接判失效（2026-10-12 自查发现的坑）
			await ensureFileLoaded(this.plugin, rt, app, link || this.sourcePath, anchor);
			info = rt.index.get(anchor);
		}
		// 异步期间用户可能已经切走 / 重渲染 → DOM 脱离文档就直接放弃
		if (!this.span.isConnected) return;
		if (!info) {
			const snap = getBlockRefSnapshots(this.plugin).get(anchor);
			if (snap) {
				this.span.classList.add("vc-blockref--stale");
				this.span.textContent = snap;
				this.span.setAttribute("title", "源已不存在 —— 显示的是上次已知内容");
				return;
			}
			this.span.classList.add("vc-blockref--missing");
			this.span.textContent = this.src;
			this.span.setAttribute("title", "引用目标不存在：块可能已被删除或改名");
			return;
		}
		fillReadingRef(this.plugin, this.span, info);
		// 粗体 / 链接 / 行内代码：走 Markdown 渲染再把块级压成行内
		if (info.body) {
			this.comp = new Component();
			const body = this.span.querySelector(".vc-blockref-body") as HTMLElement | null;
			if (body) {
				void MarkdownRenderer.render(app, info.body, body, info.file, this.comp)
					.then(() => flattenBlocks(body))
					.catch(() => undefined);
			}
		}
	}
}

/**
 * 阅读模式引用 span 的内容填充。
 * 与编辑模式 widget 的区别：阅读模式没有编辑器，故不给「✎ 就地编辑」，点击即跳转。
 */
function fillReadingRef(plugin: VaultChangelog, el: HTMLElement, info: BlockRefInfo): void {
	el.textContent = "";
	if (info.kind === "generic") {
		const sync = document.createElement("span");
		sync.className = "vc-blockref-sync";
		sync.textContent = "同步";
		sync.setAttribute("aria-hidden", "true");
		el.appendChild(sync);
	}
	const body = document.createElement("span");
	body.className = "vc-blockref-body";
	body.textContent = info.body;
	el.appendChild(body);
	const file = info.file.split("/").pop() ?? info.file;
	el.setAttribute("title", `${info.body}\n\n—— ${file} · 第 ${info.line} 行\n点击跳转到原文`);
	el.addEventListener("click", (ev) => {
		ev.preventDefault();
		void jumpToAnchor(plugin, info);
	});
	// 顺手记快照：失链兜底用（内容没变就不落盘）
	saveBlockRefSnapshot(plugin, info.anchor, info.body);
}

/** 跳到源文件的锚点所在行（与编辑模式 widget 的 jump 同逻辑，抽出共用）。 */
async function jumpToAnchor(plugin: VaultChangelog, info: BlockRefInfo): Promise<void> {
	const app = plugin.app as App;
	const file = app.vault.getAbstractFileByPath(info.file);
	if (!(file instanceof TFile)) return;
	await app.workspace.getLeaf(false).openFile(file, { eState: { line: info.line - 1 } });
	// openLinkText 负责把光标落到块锚点（openFile 的 eState 只能到行）
	const base = info.file.split("/").pop() ?? info.file;
	app.workspace.openLinkText(`${base}#^${info.anchor}`, "", true);
}

// ───────────────────── 就地编辑（写回基准 = 「任一处改，全部一起变」）─────────────────────

let editEl: HTMLElement | null = null;
let editTeardown: (() => void) | null = null;

/** 关闭就地编辑弹层（幂等）。 */
function closeRefEditor(): void {
	if (!editEl) return;
	editTeardown?.();
	editTeardown = null;
	editEl.remove();
	editEl = null;
}

/**
 * 打开「就地编辑」弹层：改的是**基准**，保存后所有引用一起变。
 *
 * 安全设计（为什么这样写是安全的）：
 *   · **只有唯一真身（基准）**：别处是从基准派生的只读镜像 → 不存在多副本互相覆盖，也没有写回环；
 *   · **写前校验**：保存时重新读基准，若这段已被改动过（内容与打开弹层时不一致）→ 取消保存，
 *     绝不覆盖期间发生的新改动；
 *   · **结构不符即放弃**：锚点不在段末 / 段落含 callout → 交由「点击跳转到基准」处理，不硬改。
 */
function openRefEditor(plugin: VaultChangelog, info: BlockRefInfo, x: number, y: number): void {
	closeRefEditor();
	const el = document.body.createDiv({ cls: "vc-blockref-editor" });
	el.setAttribute("role", "dialog");
	el.setAttribute("aria-label", "就地编辑同步块");
	el.createDiv({
		cls: "vc-blockref-editor-head",
		text: `编辑同步块基准 · ${shortName(info.file)} · 第 ${info.line} 行`,
	});
	const ta = el.createEl("textarea", { cls: "vc-blockref-editor-ta" });
	ta.value = info.body;
	el.createDiv({
		cls: "vc-blockref-editor-hint",
		text: "保存后，引用这处的所有地方会一起更新（改写的是基准原文，锚点自动保留）。",
	});
	const bar = el.createDiv({ cls: "vc-blockref-editor-actions" });
	const saveBtn = bar.createEl("button", { cls: "mod-cta", text: "保存" });
	const cancelBtn = bar.createEl("button", { text: "取消" });

	let committing = false;
	const commit = async (): Promise<void> => {
		if (committing) return;
		committing = true;
		saveBtn.disabled = true;
		const text = ta.value;
		const f = plugin.app.vault.getAbstractFileByPath(info.file);
		if (!(f instanceof TFile)) {
			new Notice("基准文件不存在，无法保存");
			closeRefEditor();
			return;
		}
		// 用一元素数组承载结果：回调里的赋值 TS 不做控制流收窄
		type EditResult = "ok" | "stale" | "unsupported" | "notfound";
		const box: EditResult[] = ["notfound"];
		// 用 vault.process 拿**最新**内容再改，避免与其它会话 / 同步并发打架
		// 写锁：同步基准正文是整段替换，插件内多个入口同时改同一篇时必须串行
		await withFileWriteLock(f.path, () => plugin.app.vault.process(f, (c) => {
			const cur = info.kind === "highlight"
				? readHighlightBody(c, info.anchor)
				: readGenericBody(c, f.path, info.anchor);
			if (cur === null) {
				box[0] = "unsupported";
				return c;
			}
			if (cur.trim() !== info.body.trim()) {
				// 打开弹层后基准被改过 → 宁可取消也不能覆盖
				box[0] = "stale";
				return c;
			}
			const next = info.kind === "highlight"
				? replaceHighlightBody(c, info.anchor, text)
				: replaceBlockBody(c, info.anchor, text);
			if (next === null) {
				box[0] = "unsupported";
				return c;
			}
			box[0] = "ok";
			return next;
		}));

		if (box[0] === "ok") {
			// 快照更新为最新正文（失链兜底用）
			saveBlockRefSnapshot(plugin, info.anchor, text.replace(/\s+$/, ""));
			await refreshBlockRefFiles(plugin, [f.path]);
			new Notice("已同步到基准，其余引用已一起更新");
			closeRefEditor();
			return;
		}
		if (box[0] === "stale") {
			new Notice("基准内容已被改动，已取消保存（请重新打开编辑）");
		} else if (box[0] === "unsupported") {
			new Notice("这处结构不符合就地编辑条件（锚点不在段末 / callout 结构异常），请点引用跳到基准处编辑");
		} else {
			new Notice("没找到这段基准，可能已被删除或改动");
			closeRefEditor();
			return;
		}
		committing = false;
		saveBtn.disabled = false;
	};

	saveBtn.addEventListener("click", (e) => {
		e.preventDefault();
		e.stopPropagation();
		void commit();
	});
	cancelBtn.addEventListener("click", (e) => {
		e.preventDefault();
		e.stopPropagation();
		closeRefEditor();
	});
	ta.addEventListener("keydown", (e: KeyboardEvent) => {
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			closeRefEditor();
		} else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
			e.preventDefault();
			void commit();
		}
	});

	// 定位：先移出视口量尺寸，再夹在视口内（与 doc-dup-pop 同口径）
	el.style.left = "-9999px";
	el.style.top = "0px";
	const w = el.offsetWidth;
	const h = el.offsetHeight;
	const pad = 8;
	const left = Math.max(pad, Math.min(x - w / 2, window.innerWidth - w - pad));
	let top = y + 12;
	if (top + h + pad > window.innerHeight) top = Math.max(pad, y - h - 12);
	el.style.left = `${Math.round(left)}px`;
	el.style.top = `${Math.round(top)}px`;

	const onDown = (e: MouseEvent): void => {
		const t = e.target as Node | null;
		if (t && el.contains(t)) return;
		closeRefEditor();
	};
	// 延后一轮再挂「点外关闭」：触发它的那个 mousedown 还在冒泡路上，立刻挂会被自己关掉
	const timer = window.setTimeout(() => {
		if (editEl !== el) return;
		document.addEventListener("mousedown", onDown, true);
		window.addEventListener("scroll", closeRefEditor, true);
	}, 0);
	editTeardown = () => {
		window.clearTimeout(timer);
		document.removeEventListener("mousedown", onDown, true);
		window.removeEventListener("scroll", closeRefEditor, true);
	};
	editEl = el;
	ta.focus();
	ta.setSelectionRange(ta.value.length, ta.value.length);
}
