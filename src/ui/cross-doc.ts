// 跨文档重复的 **管理层 + 编辑器装饰**（扫描、存储、命令入口；匹配逻辑在 core/cross-doc.ts）。
// ------------------------------------------------------------------
// 用户 2026-10-06 拍板的前提，这里逐条落到实现：
//   · **不主动探查** —— 没有任何"打开文件就扫全库"的后台任务；只有用户执行
//     「标为跨文档基准」或「重新扫描跨文档基准」时才跑一次，且必须能看到进度、能取消。
//   · 基准由用户**手动标记**（选中文字 → 命令），不做两两互比。
//   · 正文标记与"文档内重复"用**形状**区分：文档内=实线、跨文档=**虚线**（配色见 styles.css）。
//
// 存储：放在设置里（沿用 `docDupIgnored` 的既有做法，零新建成本）；上限 CROSS_MAX_BASELINES，
// 超出丢最早的一条。命中列表只存「文件 + 行号 + 一小段摘录」，**不存正文**。
import { Menu, Notice, TFile, MarkdownView, type App, type Editor } from "obsidian";
import { Decoration, DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { StateEffect, StateField, type Extension, type Range, type Text } from "@codemirror/state";
import {
	CROSS_MAX_BASELINES,
	CROSS_MIN_CHARS,
	findBaselineMatches,
	makeBaselineText,
	normalizeForMatch,
	resolveSoftAnchor,
	type CrossBaseline,
} from "../core/cross-doc";
import { hashNormText } from "../core/doc-dup";
import { blockRefText, fallbackLinkpath } from "../core/block-ref";
import { appendBlockId, blockEndLine, newBlockId } from "../core/block-lines";
import { flashAt } from "./fragment-badge";
import { showDupPop, type DupPopItem } from "./doc-dup-pop";
import { swallow } from '../core/swallow'

import { withFileWriteLock } from '../core/fileLock'
/** 文件名（面板里一行放不下完整路径）。 */
function baseName(path: string): string {
	return (path.split("/").pop() ?? path).replace(/\.md$/i, "");
}

/**
 * 本模块需要的**最小宿主面**。
 *
 * 为什么不用 `import type VaultChangelog from "../main"`：
 *   main.ts 用**值导入**拿本模块的 `crossDocExtension` / `getCrossDoc`，
 *   本模块再类型导入回 main.ts 会构成循环。循环本身未必出错（TS 通常能处理），
 *   但它会让类型解析变脆，而且本模块只用到 5 个成员 —— 声明成结构化接口最省事，
 *   与本仓库 `floating-toc-view.ts` 的 `FloatingTocHost` 同一范式。
 *   顺带去掉了原先两处 `as unknown as {...}` 断言。
 *
 * ⚠️ 附：2026-10-06 曾在这里卡住一行类型错误
 *   `Property 'workspace' does not exist on type 'App'. Did you mean 'workspace'?`
 *   真实原因是**拼写笔误**（写成了 `vworkspace`），与循环无关。
 *   教训：TS 给出"Did you mean X"时，**先信它**——它通常一字不差地指向真正的错字，
 *   而不要立刻怀疑类型定义或依赖结构（我曾误判为循环导入，绕了一圈）。
 */
export interface CrossDocHost {
	app: App;
	settings: {
		crossDocBaselines?: CrossBaselineWithHits[];
		/** 已忽略的片段指纹（BH-38；只影响提示，不删基准数据） */
		crossDocIgnored?: { hash: string; preview: string }[];
		docDupIgnoreLinks?: boolean;
		/** 标题行不参与判重（默认 true，用户 2026-10-16「忽略大纲」） */
		docDupIgnoreHeadings?: boolean;
	};
	saveSettings(): Promise<void>;
}

/** 一处命中（落盘形态：只存位置与短摘录，不存正文）。 */
export interface CrossHitRef {
	path: string;
	/** 1 起 */
	line: number;
	/** 短摘录（面板里一行一条用；不含正文全文，避免 data.json 膨胀） */
	excerpt: string;
	/**
	 * 重复区间在该行内的字符偏移（0 起，不含行尾换行）。
	 * 加上它是为了让编辑器**只标出真正重复的那几个字**，而不是把整行涂成底色。
	 * 可选：旧数据没有这两个字段 → 渲染时退化为「整行标」（见 buildFor）。
	 */
	from?: number;
	to?: number;
}

/** 基准 + 它的命中（运行时形态；存储时 hits 一并落盘，便于离线展示"上次扫到哪"）。 */
export interface CrossBaselineWithHits extends CrossBaseline {
	hits: CrossHitRef[];
}

/** 预筛用的窗口长度：取基准里最长的 12 字连续段做 `includes`（与 doc-dup 的 NGRAM 同量级）。 */
const PREFILTER_CHARS = 12;
/** 每处理多少个文件给一次进度反馈（太密会刷屏）。 */
const PROGRESS_EVERY = 40;
/** 单篇文档最多装饰多少个命中行（区间标记 + 行尾 widget 都要画，太多会卡编辑）。 */
const MAX_HIT_LINES = 400;

/** 下发新的跨文档命中装饰。 */
export const setCrossDoc = StateEffect.define<DecorationSet>();

/** 一处基准（供 widget 显示与跳转）。 */
interface BaselineRef {
	/** 基准所在文件 */
	path: string;
	/** 基准所在行（1 起） */
	line: number;
	/** 显示用：标题链或文件名 */
	label: string;
}

/**
 * 行内伪双链：命中行末尾的一枚 `[[基准名]]` 样式的可点标记。
 *
 * ⚠️ **它不往正文里插任何字符**（Widget 是 CodeMirror 的虚拟内容，不属于文档）。
 * 这是刻意的：真插 wikilink 会污染笔记正文、影响 git diff，还得处理
 * 「用户删字时链接同步消失」这个无底洞。代价是**阅读模式看不到**（Widget 只存在于编辑器）。
 * 多个基准命中同一行时合并成一枚 `N 处基准`，点击弹菜单让用户选。
 */
class CrossDocLinkWidget extends WidgetType {
	constructor(
		private readonly targets: BaselineRef[],
		private readonly onPick: (t: BaselineRef) => void,
	) {
		super();
	}

	eq(other: CrossDocLinkWidget): boolean {
		if (other.targets.length !== this.targets.length) return false;
		return this.targets.every(
			(t, i) => t.path === other.targets[i].path && t.line === other.targets[i].line,
		);
	}

	toDOM(): HTMLElement {
		const wrap = document.createElement("span");
		wrap.className = "vc-xdup-link";
		const one = this.targets.length === 1;
		wrap.textContent = one
			? `[[${this.targets[0].label}]]`
			: `[[${this.targets.length} 处基准重复]]`;
		wrap.title = this.targets.map((t) => `跳到基准：${t.label}（L${t.line}）`).join("\n");
		wrap.setAttribute("role", "button");
		wrap.setAttribute("tabindex", "0");
		wrap.addEventListener("mousedown", (e) => {
			e.preventDefault();
			e.stopPropagation();
			// 多个基准时先弹菜单（选哪一个），只有一个就直接跳
			if (one) {
				this.onPick(this.targets[0]);
				return;
			}
			this.showPicker(wrap, e);
		});
		return wrap;
	}

	/** 多个基准时的选择菜单（用原生 Menu，省得自己算定位）。 */
	private showPicker(anchor: HTMLElement, e: MouseEvent): void {
		const menu = new Menu();
		for (const t of this.targets) {
			menu.addItem((item) =>
				item.setTitle(t.label).setSection("jump").onClick(() => this.onPick(t)),
			);
		}
		menu.showAtMouseEvent(e);
	}

	/**
	 * 让 widget 能收到鼠标事件。
	 * WidgetType 默认"忽略一切事件"（装饰物不该干扰编辑器），那样就点不动了；
	 * 这里只对鼠标与键盘放行，其余（选区拖拽等）仍交给编辑器。
	 */
	ignoreEvent(event: Event): boolean {
		return !(event.type.startsWith("mousedown") || event.type.startsWith("key"));
	}
}

/**
 * 基准自身的「×N」角标（虚拟内容，不进正文）。
 * 用户 2026-10-09：标记基准后**看不出任何变化** → 基准本体要有底色 + 虚线，还要有数量角标，**哪怕命中为 0**。
 * 点它 = 重扫本基准。
 */
class CrossDocCountWidget extends WidgetType {
	constructor(
		private readonly hits: number,
		private readonly files: number,
		private readonly onRescan: () => void,
		/** BH-38：这段文字已被忽略（角标仍显示，但明确写出「不再提示」） */
		private readonly ignored = false,
	) {
		super();
	}

	eq(other: CrossDocCountWidget): boolean {
		return other.hits === this.hits && other.files === this.files && other.ignored === this.ignored;
	}

	toDOM(): HTMLElement {
		const el = document.createElement("span");
		el.className = "vc-xdup-count" + (this.ignored ? " is-ignored" : "");
		el.textContent = `×${this.hits}`;
		el.title = this.ignored
			? "这段文字已加入忽略：全库不再提示（在「重复片段 › 手动基准」里可以恢复）。点它仍然重新扫描。"
			: this.hits
				? `跨文档基准：全库命中 ${this.hits} 处 / 涉及 ${this.files} 个文件（点它重新扫描）`
				: "跨文档基准：全库命中 0 处（点它重新扫描）";
		el.setAttribute("role", "button");
		el.setAttribute("tabindex", "0");
		const run = (e: Event): void => {
			e.preventDefault();
			e.stopPropagation();
			this.onRescan();
		};
		el.addEventListener("mousedown", run);
		el.addEventListener("keydown", (e: KeyboardEvent) => {
			if (e.key === "Enter" || e.key === " ") run(e);
		});
		return el;
	}

	ignoreEvent(event: Event): boolean {
		return !(event.type.startsWith("mousedown") || event.type.startsWith("key"));
	}
}

export const crossDocField = StateField.define<DecorationSet>({
	create: () => Decoration.none,
	update(value, tr) {
		value = value.map(tr.changes);
		for (const e of tr.effects) if (e.is(setCrossDoc)) value = e.value;
		return value;
	},
	provide: (f) => EditorView.decorations.from(f),
});

/**
 * 注册到 registerEditorExtension（**函数化**：需要 plugin 才能在切文件时重建装饰）。
 *
 * 2026-10-14 修「标注丢失」：以前导出的只是一个 `StateField`，装饰只在扫描完成那一刻
 * （`refreshEditor()`）下发一次 —— 切到别的笔记 / 重开 Obsidian 后，新编辑器的 field 是空的，
 * 于是只剩自动扫描的 ×N 角标（那个扩展有自己的 updateListener 会重建）。
 * 现在与 fragment-badge 同款：当前文件一变就按新文件重画。
 *
 * 另加一个 domEventHandlers：点**命中区间**弹动作面板（位置/复制/删除/跳基准），
 * 与自动扫描的跨文档片段同款交互（用户 2026-10-14 要求）。
 */
export function crossDocExtension(plugin: CrossDocHost): Extension[] {
	return [
		crossDocField,
		EditorView.updateListener.of((upd) => {
			const md = plugin.app.workspace.getActiveViewOfType(MarkdownView);
			const path = md?.file?.path ?? null;
			if (CROSS_LAST_PATH.get(plugin) === path) return;
			CROSS_LAST_PATH.set(plugin, path);
			upd.view.dispatch({
				effects: setCrossDoc.of(getCrossDoc(plugin).buildFor(upd.view, path ?? undefined)),
			});
		}),
		EditorView.domEventHandlers({
			mousedown(event, view) {
				const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
				if (pos == null) return false;
				const file = plugin.app.workspace.getActiveFile();
				if (!file) return false;
				const hit = getCrossDoc(plugin).hitAt(file.path, pos, view.state.doc);
				if (!hit) return false;
				getCrossDoc(plugin).showHitPop(hit, event.clientX, event.clientY);
				return false;
			},
		}),
	];
}

/** 上次建装饰时对应的文件路径（避免滚动 / 编辑时反复重建）。 */
const CROSS_LAST_PATH = new WeakMap<CrossDocHost, string | null>();

/** 取出（或懒建）管理器。仿 block-ref 的 runtime 模式：避免在 main.ts 里给类加字段。 */
export function getCrossDoc(plugin: CrossDocHost): CrossDocManager {
	const p = plugin as unknown as { __crossDoc?: CrossDocManager };
	if (!p.__crossDoc) {
		const mgr = new CrossDocManager(plugin);
		p.__crossDoc = mgr;
		// 启动时做一次口径迁移（2026-10-13 双链忽略）：旧基准的 normText 重算，fire-and-forget
		void mgr.migrateIfNeeded();
	}
	return p.__crossDoc;
}

export class CrossDocManager {
	/** 取消上一次扫描（用户点"取消"或又发起一次扫描时用）。 */
	private cancelFlag = false;
	/** 正在扫描（防止并发重入 —— 全库扫描不叠着跑）。 */
	private scanning = false;

	constructor(private plugin: CrossDocHost) {}

	/** 设置里的基准清单（带命中）。 */
	private list(): CrossBaselineWithHits[] {
		const raw = this.plugin.settings.crossDocBaselines;
		return Array.isArray(raw) ? raw : [];
	}

	/**
	 * 启动时的一次性口径迁移：旧基准（2026-10-13 前创建）的 normText 按「双链文字参与」算过，
	 * 按 rawText 重算一次并打 linksStripped 标记。没有旧基准就什么都不做（不写盘）。
	 */
	async migrateIfNeeded(): Promise<void> {
		const list = this.list();
		if (list.length === 0 || list.every((b) => b.linksStripped)) return;
		await this.save(list);
	}

	private async save(list: CrossBaselineWithHits[]): Promise<void> {
		// 一次性迁移（2026-10-13 双链口径）：旧基准的 normText 按「双链文字参与」算过，
		// 这里按 rawText（原文）重算一次并打标记；rawText 还在，重算无损。
		const migrated = list.map((b) =>
			b.linksStripped ? b : { ...b, normText: normalizeForMatch(b.rawText), linksStripped: true },
		);
		this.plugin.settings.crossDocBaselines = migrated.slice(-CROSS_MAX_BASELINES);
		await this.plugin.saveSettings();
		// 「重复片段」视图若正开着（手动基准页签），让新基准 / 新命中立刻可见
		// （视图已并入本功能，2026-10-13；没打开就静默跳过）
		try {
			for (const leaf of this.plugin.app.workspace.getLeavesOfType("vault-changelog-doc-dup")) {
				(leaf.view as unknown as { refresh?: () => void }).refresh?.();
			}
		} catch (e) {
		  /* 视图没开就没开 */
		  swallow('ui/cross-doc:silent', e)
		}
	}

	/** 面板用：按"最近标记"倒序。 */
	all(): CrossBaselineWithHits[] {
		return [...this.list()].reverse();
	}

	/** 已忽略片段的指纹集合（BH-38，用户 2026-10-29 选 B 口径）。 */
	private ignoredHashes(): Set<string> {
		const raw = this.plugin.settings.crossDocIgnored;
		return new Set((Array.isArray(raw) ? raw : []).map((x) => x.hash));
	}

	/**
	 * 这条基准代表的片段是否已被忽略。
	 *
	 * 键用**归一化文本指纹**而不是 id / 行号（用户 2026-10-29 拍板 B 口径）：
	 * ① 与文档内重复的 `docDupIgnored` 同一套 `hashNormText`，语义统一、用户不用学两套；
	 * ② 行号会随编辑漂移、id 重新标记就变，只有文本指纹稳定；
	 * ③ 两个基准若含同一段文字，忽略一次就都安静 —— 正是「这段文字的所有出现」的本意。
	 */
	isIgnored(b: CrossBaseline): boolean {
		return this.ignoredHashes().has(hashNormText(b.normText));
	}

	/** 参与「命中」渲染与查询的基准（已忽略的整条排除；基准自身的标记仍然保留）。 */
	private activeBaselines(): CrossBaselineWithHits[] {
		const skip = this.ignoredHashes();
		return this.list().filter((b) => !skip.has(hashNormText(b.normText)));
	}

	/** 忽略这条基准代表的这段文字（全库不再提示；不删数据，可恢复）。 */
	async ignore(id: string): Promise<void> {
		const b = this.list().find((x) => x.id === id);
		if (!b) return;
		const hash = hashNormText(b.normText);
		const cur = Array.isArray(this.plugin.settings.crossDocIgnored)
			? this.plugin.settings.crossDocIgnored
			: [];
		if (cur.some((x) => x.hash === hash)) return;
		this.plugin.settings.crossDocIgnored = [
			...cur,
			{ hash, preview: (b.rawText ?? "").replace(/\s+/g, " ").trim().slice(0, 60) },
		];
		await this.plugin.saveSettings();
		this.refreshEditor();
	}

	/** 取消忽略（这段文字的命中重新出现）。 */
	async unignore(id: string): Promise<void> {
		const b = this.list().find((x) => x.id === id);
		if (!b) return;
		const hash = hashNormText(b.normText);
		const cur = Array.isArray(this.plugin.settings.crossDocIgnored)
			? this.plugin.settings.crossDocIgnored
			: [];
		this.plugin.settings.crossDocIgnored = cur.filter((x) => x.hash !== hash);
		await this.plugin.saveSettings();
		this.refreshEditor();
	}

	/** 某文件在当前基准下的命中（供装饰与面板用；已忽略的片段不算）。 */
	hitsIn(path: string): CrossHitRef[] {
		const out: CrossHitRef[] = [];
		for (const b of this.activeBaselines()) {
			if (b.path === path) continue; // 基准自身所在文件不算"跨文档"
			for (const h of b.hits) if (h.path === path) out.push(h);
		}
		return out.sort((a, z) => a.line - z.line);
	}

	/**
	 * 把当前选区标为基准，然后**扫一次**全库。
	 * 这是唯一会自动触发扫描的入口 —— 符合"手动发现 → 手动标记 → 才扫"的前提。
	 */
	async markFromSelection(editor: Editor): Promise<void> {
		const file = this.plugin.app.workspace.getActiveFile();
		if (!file) {
			new Notice("跨文档基准：没有打开的笔记");
			return;
		}
		// 「忽略大纲」档下选区碰标题行 → 拒绝（用户 2026-10-16「避让大纲」）：
		// 标了它就会和「超级大纲」的标题标记在同一行叠两套样式，而且标题命中已被本档剔除，
		// 标了也扫不出东西 —— 与其静默失败，不如直接说清原因。
		if (this.ignoreHeadings() && this.selectionTouchesHeading(editor)) {
			new Notice(
				"跨文档基准：已开启「标题行（大纲）不参与判重」，标题行不能作基准片段。" +
					"请选正文，或在设置里关掉该开关。",
			);
			return;
		}
		const raw = editor.getSelection();
		const made = makeBaselineText(raw);
		if ("error" in made) {
			new Notice(`跨文档基准：${made.error}`);
			return;
		}
		const cursor = editor.getCursor();
		const line = cursor.line + 1;
		const head = editor.getLine(cursor.line) ?? "";
		const trail = this.headingTrailFor(editor, cursor.line);
		const item: CrossBaselineWithHits = {
			id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
			rawText: raw.trim(),
			normText: made.normText,
			path: file.path,
			headingTrail: trail,
			line,
			createdAt: new Date().toISOString(),
			hits: [],
		};
		await this.save([...this.list(), item]);
		this.refreshEditor();
		new Notice(`已标记基准（第 ${line} 行）：${head.trim().slice(0, 24) || raw.trim().slice(0, 24)}… 正在扫描全库…`);
		await this.scanOne(item);
	}

	/** 标题行是否不参与判重（默认 true，用户 2026-10-16「忽略大纲」；与另两条判重线同口径）。 */
	private ignoreHeadings(): boolean {
		return this.plugin.settings.docDupIgnoreHeadings !== false;
	}

	/** 选区是否碰到 Markdown 标题行（用于拒绝"拿标题当基准"）。 */
	private selectionTouchesHeading(editor: Editor): boolean {
		const from = editor.getCursor("from");
		const to = editor.getCursor("to");
		for (let i = from.line; i <= to.line; i++) {
			if (/^\s{0,3}#{1,6}(\s|$)/.test(editor.getLine(i) ?? "")) return true;
		}
		return false;
	}

	/** 取光标所在标题链（面包屑），让基准在面板里一眼可认。 */
	private headingTrailFor(editor: Editor, line: number): string {
		const parts: string[] = [];
		for (let i = line; i >= 0; i--) {
			const m = /^(#{1,6})\s+(.*)$/.exec((editor.getLine(i) ?? "").trim());
			if (!m) continue;
			parts.unshift(m[2].trim());
			if (parts.length >= 3) break;
		}
		return parts.join(" › ");
	}

	/** 删掉一个基准（连同它的命中）。 */
	async remove(id: string): Promise<void> {
		await this.save(this.list().filter((b) => b.id !== id));
		this.refreshEditor();
	}

	/** 重新扫描全部基准（手动触发；带进度与取消）。 */
	async rescanAll(): Promise<void> {
		if (this.scanning) {
			new Notice("跨文档扫描：上一次还在跑，先取消或等它结束");
			return;
		}
		this.scanning = true;
		try {
			// BH-38：已忽略的基准不参与（否则扫完也不显示，还白等一轮）
			const targets = this.all().filter((b) => !this.isIgnored(b));
			if (!targets.length) {
				new Notice("跨文档扫描：基准要么为空，要么都已加入忽略，没有需要扫的");
				return;
			}
			for (const b of targets) {
				this.cancelFlag = false;
				await this.scanOne(b);
				if (this.cancelFlag) {
					new Notice("跨文档扫描已取消");
					return;
				}
			}
			await this.save(this.list());
		} finally {
			this.scanning = false;
		}
	}

	/** 重扫**单个**基准（点基准角标时用）。 */
	async rescanOne(id: string): Promise<void> {
		const b = this.list().find((x) => x.id === id);
		if (!b) return;
		if (this.scanning) {
			new Notice("跨文档扫描：上一次还在跑，先取消或等它结束");
			return;
		}
		this.scanning = true;
		try {
			this.cancelFlag = false;
			await this.scanOne(b);
		} finally {
			this.scanning = false;
		}
	}

	/** 取消正在跑的扫描（下一处检查点生效）。 */
	cancel(): void {
		this.cancelFlag = true;
	}

	/**
	 * 扫一个基准：预筛 → 精确定位 → 存命中。
	 *
	 * 预筛是**性能关键**：全库逐篇跑 `findBaselineMatches` 会在大库上卡住，
	 * 所以先用基准里一段 12 字连续文本做 `includes`（便宜得多）筛掉绝大多数文件，
	 * 只有命中的文件才做归一化与定位。
	 */
	private async scanOne(b: CrossBaselineWithHits): Promise<void> {
		// BH-38：已忽略的片段扫了也不显示，直接说清原因，别白跑一遍全库
		if (this.isIgnored(b)) {
			new Notice("这段文字已加入忽略，跳过扫描（在「重复片段 › 手动基准」里可以恢复）");
			return;
		}
		const files = this.plugin.app.vault
			.getMarkdownFiles()
			.filter((f) => f.path !== b.path);
		const needle = b.normText.length >= PREFILTER_CHARS ? b.normText.slice(0, PREFILTER_CHARS) : b.normText;
		// 双链口径（与设置开关联动；默认忽略，见 core/cross-doc.findBaselineMatches）
		const ignoreLinks = this.plugin.settings.docDupIgnoreLinks !== false;
		// 标题行口径（默认忽略大纲，用户 2026-10-16）
		const ignoreHeadings = this.ignoreHeadings();
		const hits: CrossHitRef[] = [];
		let done = 0;
		for (const f of files) {
			if (this.cancelFlag) return;
			done++;
			if (done % PROGRESS_EVERY === 0) {
				new Notice(`跨文档扫描：${done}/${files.length}…`, 1200);
			}
			let content = "";
			try {
				content = await this.plugin.app.vault.cachedRead(f);
			} catch {
				continue; // 读不到（已删/无权限）就跳过，不打断整轮
			}
			// ① 便宜预筛：原文里连这段字符都没有 → 归一化后也不可能命中
			// （预筛的归一化必须与精确定位同口径：都剔除双链，否则夹着双链的命中会被预筛漏掉）
			if (needle && !normalizeForMatch(content, ignoreLinks).includes(needle)) continue;
			for (const h of findBaselineMatches(content, b.normText, CROSS_MIN_CHARS, ignoreLinks, ignoreHeadings)) {
				// from/to 是**全文字符下标**，转成该行内的相对偏移才能在渲染时用
				// （渲染拿到的是 EditorView 的行对象，只有行内相对位置可用）。
				const lineStart = content.lastIndexOf("\n", Math.max(0, h.from - 1)) + 1;
				hits.push({
					path: f.path,
					line: h.line,
					from: h.from - lineStart,
					to: h.to - lineStart,
					excerpt: this.excerptAt(content, h.from, h.to),
				});
			}
		}
		b.hits = hits.sort((x, y) => (x.path === y.path ? x.line - y.line : x.path < y.path ? -1 : 1));
		b.scannedAt = new Date().toISOString();
		b.hitFiles = new Set(hits.map((h) => h.path)).size;
		await this.save(this.list());
		this.refreshEditor();
		new Notice(
			hits.length
				? `跨文档扫描完成：${b.hitFiles} 个文件命中 ${hits.length} 处`
				: "跨文档扫描完成：全库没有同文片段",
		);
	}

	private excerptAt(content: string, from: number, to: number): string {
		return content.slice(from, to).replace(/\s+/g, " ").trim().slice(0, 60);
	}

	/** 基准的软锚点找回（面板显示 lost/ambiguous 时用；不自动改写存储）。 */
	resolve(b: CrossBaseline): { status: "ok"; path: string } | { status: "lost" } | { status: "ambiguous"; candidates: string[] } {
		return resolveSoftAnchor(
			b.path,
			this.plugin.app.vault.getMarkdownFiles().map((f: TFile) => f.path),
		);
	}

	/** 把当前打开的编辑器的跨文档命中画成灰蓝虚线。纯装饰。 */
	refreshEditor(): void {
		const views: { editor?: { cm?: EditorView } }[] = [];
		this.plugin.app.workspace.iterateAllLeaves((leaf) => {
			views.push(leaf.view as { editor?: { cm?: EditorView } });
		});
		for (const v of views) {
			const cm = v.editor?.cm;
			if (!cm) continue;
			const path = this.plugin.app.workspace.getActiveFile()?.path;
			cm.dispatch({ effects: setCrossDoc.of(this.buildFor(cm, path)) });
		}
	}

	/**
	 * 装饰当前打开的编辑器：命中区间画灰蓝虚线 + 行尾挂一枚可点伪双链。
	 * （2026-10-14：命中区间现在**可点** —— 由 crossDocExtension 的 domEventHandlers 弹面板，
	 * 见 §19“装饰扩展没有 updateListener → 切文件后装饰全丢”的血案。）
	 *
	 * 两处诚实性处理：
	 *  1. **位置会漂**：命中是"上次扫描那一刻"的行号/区间，之后编辑会让它不准。
	 *     全部用当前行范围夹紧（不越界抛错）。
	 *  2. **旧数据没有区间字段**（from/to 缺失）→ 退化成整行标记，不能什么都不画。
	 *
	 * （public：切文件时由 crossDocExtension 的 updateListener 直接调用重建，
	 *   2026-10-14 —— 之前只在扫描完成那一刻下发一次，切文件/重开就什么都没了，
	 *   用户看到的就是「跨文档标注只剩角标」。）
	 */
		buildFor(view: EditorView, path: string | undefined): DecorationSet {
		if (!path) return Decoration.none;
		// 逐个基准收集「命中当前文件的行」；同一行可能被多个基准命中
		const byLine = new Map<number, BaselineRef[]>();
		for (const b of this.activeBaselines()) {
			if (b.path === path) continue; // 基准自身所在文件不算"跨文档"
			const label =
				b.headingTrail || (b.path.split("/").pop() ?? b.path).replace(/\.md$/i, "");
			for (const h of b.hits) {
				if (h.path !== path) continue;
				const arr = byLine.get(h.line);
				if (arr) arr.push({ path: b.path, line: b.line, label });
				else byLine.set(h.line, [{ path: b.path, line: b.line, label }]);
			}
		}
		const doc = view.state.doc;
		// ⚠️ 存Range<Decoration>（`.range()` 的返回值）而不是 Decoration ——
		//   Decoration 本身没有 from/to，Decoration.set 只接受带区间的 Range。
		const items: Array<{ from: number; range: Range<Decoration> }> = [];
		const lines = Array.from(byLine.keys())
			.sort((a, b) => a - b)
			.slice(0, MAX_HIT_LINES);
		for (const lineNo of lines) {
			if (lineNo < 1 || lineNo > doc.lines) continue; // 位置漂到越界 → 跳过而不是崩
			const line = doc.line(lineNo);
			// ① 区间标记：只涂真正重复的那几个字（缺 from/to 的旧数据才整行涂）
			for (const b of this.activeBaselines()) {
				if (b.path === path) continue;
				for (const h of b.hits) {
					if (h.path !== path || h.line !== lineNo) continue;
					const hasFrom = typeof h.from === "number" && h.from >= 0;
					const hasTo = typeof h.to === "number" && h.to > (h.from ?? 0);
					const from = hasFrom ? Math.min(line.from + (h.from as number), line.to) : line.from;
					const to = hasTo ? Math.min(line.from + (h.to as number), line.to) : line.to;
					if (to <= from) continue;
					items.push({
						from,
						range: Decoration.mark({ class: "vc-xdup" }).range(from, to),
					});
				}
			}
			// ② 行尾伪双链：点它跳到基准所在行
			items.push({
				from: line.to,
				range: Decoration.widget({
					widget: new CrossDocLinkWidget(byLine.get(lineNo) ?? [], (t) =>
						void this.openBaseline(t.path, t.line),
					),
					side: 1,
				}).range(line.to),
			});
		}
		// ②b 基准**自身**：底色 + 虚线 + 数量角标（哪怕全库命中 0 处也要标 —— 用户 2026-10-09）
		for (const b of this.list()) {
			if (b.path !== path) continue;
			if (b.line < 1 || b.line > doc.lines) continue;
			const line = doc.line(b.line);
			const rawLine = (b.rawText ?? "").split("\n")[0].trim();
			let bFrom = line.from;
			let bTo = line.to;
			if (rawLine) {
				const i = line.text.indexOf(rawLine);
				if (i >= 0) {
					bFrom = line.from + i;
					bTo = bFrom + rawLine.length;
				}
			}
			if (bTo > bFrom) {
				items.push({
					from: bFrom,
					range: Decoration.mark({ class: "vc-xdup vc-xdup-base" }).range(bFrom, bTo),
				});
			}
			// 已忽略时数量按 0 显示（命中不再画线，角标跟着诚实）
			const ignored = this.isIgnored(b);
			const shownHits = ignored ? 0 : b.hits.length;
			const fileCount = ignored ? 0 : (b.hitFiles ?? new Set(b.hits.map((h) => h.path)).size);
			items.push({
				from: line.to,
				range: Decoration.widget({
					widget: new CrossDocCountWidget(
						shownHits,
						fileCount,
						() => void this.rescanOne(b.id),
						ignored,
					),
					side: 1,
				}).range(line.to),
			});
		}
		if (!items.length) return Decoration.none;
		// RangeSetBuilder 要求区间**按位置严格递增** —— mark 与 widget 混着加必须先排序
		items.sort((a, b) => a.from - b.from);
		return Decoration.set(
			items.map((i) => i.range),
			true,
		);
	}

	/**
	 * 某位置落在这篇的哪一条命中上（点击判定用）。
	 * 命中存的是「行内相对偏移」（渲染时 EditorView 只给行对象），这里按当前 doc 还原成全文位置再比对。
	 * 旧数据没有 from/to → **整行都算命中**（宁可宽一点，也不能点了不出面板）。
	 */
	hitAt(
		path: string,
		pos: number,
		doc: Text,
	): { b: CrossBaselineWithHits; h: CrossHitRef; from: number; to: number } | null {
		for (const b of this.activeBaselines()) {
			for (const h of b.hits) {
				if (h.path !== path) continue;
				if (h.line < 1 || h.line > doc.lines) continue; // 位置漂到越界 → 跳过
				const line = doc.line(h.line);
				const hasFrom = typeof h.from === "number" && h.from >= 0;
				const hasTo = typeof h.to === "number" && h.to > (h.from ?? 0);
				const from = hasFrom ? Math.min(line.from + (h.from as number), line.to) : line.from;
				const to = hasTo ? Math.min(line.from + (h.to as number), line.to) : line.to;
				if (to <= from) continue;
				if (pos >= from && pos <= to) return { b, h, from, to };
			}
		}
		return null;
	}

	/**
	 * 点中「手动基准的命中」弹出的动作面板：基准与各命中（点跳过去）+ 复制 + 引用化 + 删除这一处。
	 *
	 * 引用化（2026-10-14）：把这一处换成对**基准**的引用 `[[基准#^锚点]]`
	 * —— 与自动扫描那条线同形态（不带 `!`，和 `@` 补全插入一致，行内显示不撑成块级）。
	 * 基准没有锚点时先补一个（补锚点走 core/block-lines 的纯函数 + vault.process）。
	 */
	showHitPop(
		hit: { b: CrossBaselineWithHits; h: CrossHitRef; from: number; to: number },
		x: number,
		y: number,
	): void {
		const { b, h } = hit;
		const fileCount = b.hitFiles ?? new Set(b.hits.map((k) => k.path)).size;
		const items: DupPopItem[] = [
			{
				line: b.line,
				raw: `${baseName(b.path)}（基准）`,
				onPick: () => void this.openBaseline(b.path, b.line),
			},
			...b.hits.map((k) => ({
				line: k.line,
				raw: baseName(k.path),
				current: k === h,
				onPick: () => void this.openBaseline(k.path, k.line),
			})),
		];
		showDupPop({
			x,
			y,
			title: `跨文档重复（手动基准）· 共 ${b.hits.length} 处 / ${fileCount} 个文件`,
			items,
			onCopy: () => {
				void navigator.clipboard?.writeText(b.rawText).then(
					() => new Notice("已复制基准原文"),
					() => new Notice("复制失败"),
				);
			},
			onDelete: () => this.deleteHitHere(hit),
			canDelete: this.canEditHere(),
			onLink: () => void this.linkHitToBaseline(hit),
			linkLabel: "引用到基准",
			linkTitle: `把这一处换成对基准「${baseName(b.path)}」的引用（行内显示，不撑成块级）`,
		});
	}

	/**
	 * 确保基准那一行有一个块锚点（没有就补一个 `sb-` 的）。
	 *
	 * 自己实现而**不用** block-ref-inline 的 `ensureBlockId`：那个要完整的 VaultChangelog
	 * （用到 snapshot.markSuppress），而本模块刻意只依赖 CrossDocHost 结构化接口避免循环导入。
	 * 用的都是 core 里的纯函数（appendBlockId / blockEndLine / newBlockId），行为同口径。
	 *
	 * @returns 锚点 id；拿不到（文件没了 / 写失败）返回空串
	 */
	private async ensureBaselineAnchor(b: CrossBaselineWithHits): Promise<string> {
		const app = this.plugin.app;
		const file = app.vault.getAbstractFileByPath(b.path);
		if (!(file instanceof TFile)) return "";
		const cache = app.metadataCache.getFileCache(file);
		const lineNo = Math.max(0, b.line - 1); // 基准 line 是 1 起；块/行索引是 0 基
		const blocks = cache?.blocks ?? {};
		for (const [id, blk] of Object.entries(blocks)) {
			const st = blk?.position?.start?.line ?? -1;
			const en = blk?.position?.end?.line ?? -1;
			if (st <= lineNo && lineNo <= en) return id; // 该块已有锚点 → 复用，不重复加
		}
		const endLine = blockEndLine((cache?.sections ?? []) as never, lineNo);
		const id = newBlockId(new Set(Object.keys(blocks)));
		let written = false;
		// 写锁：给基准补块锚点会改正文，与编辑器保存/其它修复入口并发时必须串行
		await withFileWriteLock(file.path, () =>
			app.vault.process(file, (data) => {
				const next = appendBlockId(data, endLine, id);
				if (next === null) return data;
				written = true;
				return next;
			})
		);
		if (written) return id;
		// 没写：多半是这一行本来就有锚点（缓存还没更新）→ 读回来复用
		const line = (await app.vault.cachedRead(file).catch(() => "")).split("\n")[endLine] ?? "";
		const m = /\s\^([A-Za-z0-9_-]+)\s*$/.exec(line);
		return m ? m[1] : "";
	}

	/** 把当前这一处同文片段换成对基准的引用（基准保留原文，只多一个锚点）。 */
	private async linkHitToBaseline(hit: {
		b: CrossBaselineWithHits;
		h: CrossHitRef;
		from: number;
		to: number;
	}): Promise<void> {
		const md = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
		if (!md || md.getMode() === "preview" || !md.editor) {
			new Notice("引用化需要在「编辑模式」下操作（阅读模式没有可写的编辑器）");
			return;
		}
		const anchor = await this.ensureBaselineAnchor(hit.b);
		if (!anchor) {
			new Notice("给基准补锚点失败（基准笔记可能已改动或找不到），请重新扫描后再试");
			return;
		}
		const app = this.plugin.app;
		const baseFile = app.vault.getAbstractFileByPath(hit.b.path);
		// 路径用 Obsidian 自己的 fileToLinktext（相对"引用所在文件"），同名笔记不会引错
		const linkpath =
			baseFile instanceof TFile
				? app.metadataCache.fileToLinktext(baseFile, hit.h.path)
				: fallbackLinkpath(hit.b.path);
		const text = blockRefText(linkpath, anchor);
		const editor = md.editor;
		editor.replaceRange(text, editor.offsetToPos(hit.from), editor.offsetToPos(hit.to));
		flashAt(editor, hit.from);
		new Notice("已把这一处换成对基准的引用（行内显示），可用 Ctrl / Cmd + Z 撤销");
		this.refreshEditor();
	}

	/** 当前能否安全改动正文（编辑模式 + 拿得到编辑器）。 */
	private canEditHere(): boolean {
		try {
			const md = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
			return !!md && md.getMode() !== "preview" && !!md.editor;
		} catch {
			return false;
		}
	}

	/** 删除当前点中的这一处同文片段（其余文件里的出现保留；可撤销）。 */
	private deleteHitHere(hit: {
		b: CrossBaselineWithHits;
		h: CrossHitRef;
		from: number;
		to: number;
	}): void {
		const md = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
		if (!md || md.getMode() === "preview" || !md.editor) {
			new Notice("删除需要在「编辑模式」下操作（阅读模式没有可写的编辑器）");
			return;
		}
		const editor = md.editor;
		editor.replaceRange("", editor.offsetToPos(hit.from), editor.offsetToPos(hit.to));
		// 删完定位 + 闪一下黄底，让人看清"删的是哪儿"（与自动扫描那套同口径）
		flashAt(editor, hit.from);
		new Notice(`已删除第 ${hit.h.line} 行这一处同文片段，可用 Ctrl / Cmd + Z 撤销`);
		this.refreshEditor();
	}

	/**
	 * 跳到基准所在的位置（编辑/阅读两种模式都支持）。
	 * 与本文重复视图里的 `openAt` 同一套口径 —— 跨文档命中点开也应落在同一位置。
	 */
	async openBaseline(path: string, line: number): Promise<void> {
		try {
			await this.plugin.app.workspace.openLinkText(path, "/", false);
			const md = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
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
		  swallow('ui/cross-doc:silent', e)
		}
	}
}
