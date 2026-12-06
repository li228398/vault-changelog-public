/**
 * 任务中心（TAB 主视图）· 全局待办聚合
 * ------------------------------------------------------------------
 * 用户拍板（2026-09-28）：
 *   · 任务**真源在笔记**（`- [ ]` 待办项），勾选即回写笔记 —— 不做插件私有的平行台账
 *     （见 feedback_reading_borrow_unify：账本优先 + frontmatter 回填）；
 *   · 同时**并入**其它待办来源：阅读逾期 / 收件箱待分流 / 阅读计划临期。
 *
 * 只读聚合 + 跳转 + 勾选回写，绝不另存一份任务数据。
 *
 * 2026-09-28 增强（用户拍板）：
 *   · 内联日期：除 Tasks 插件的 `📅` 外，解析 Dataview 风格 `[key:: YYYY-MM-DD]`（兼容 /、. 分隔符、
 *     可含中文 key 如 `[日期::]`）；key 列表与优先级在设置页自由维护，不再硬编码。
 *     主分组日期按设置顺序取第一个命中的属性，再兜底 📅；标签透明显示来源（自定义 key 直接显示原词）。
 *   · 段落展开：todo / reading 行可展开，用 MarkdownRenderer 渲染当前块（含上方最近标题），
 *     reading 项展开即看到正文「📖 阅读到」标记所在段落；顶部「展开全部段落」可一键展开/收起所有。
 *   · 分组模式：顶部「按日期 / 按文件」分段切换（按文件=按笔记聚合，组头为笔记名），切换记忆到设置。
 *   · 扫描边界：向下扫描到下一个顶层任务行即停，避免同块多任务的 inline 日期互相错配。
 *   · 在读分组：未逾期的「在读」笔记单列一组，与「逾期」并列，均可展开看阅读位置。
 */

import { ItemView, WorkspaceLeaf, Notice, TFile, debounce, MarkdownRenderer } from "obsidian";
import type VaultChangelog from "../main";
import { ContentCache } from "../core/search-scan";
import {
	getReadingDates,
	getReadingStatus,
	isOverdue,
} from "../reading-status";
import { renderHubOverview } from "../ui/hub-overview";
import { collectCaptureItems, ensureCaptureSettings, normCaptureRoot } from "../capture-inbox";
import { computePlanStats } from "../reading-plan";
import type { ReadingPlan } from "../settings";
import { buildEmptyState } from "../ui/empty-state";
import { readingLineFromMarks } from "../commands/mark-progress";
import { quickAddTask } from "../ui/task-quick-add";
import {
	extractBlock,
	inlineDatesBelow,
	primaryDate,
	dateSourceLabel,
	DEFAULT_INLINE_DATE_KEYS,
} from "../core/block-extract";
import { swallow } from '../core/swallow'

import { withFileWriteLock } from '../core/fileLock'
export const TASK_CENTER_VIEW_TYPE = "vault-changelog-task-center";

/** 正文缓存（读盘是唯一瓶颈；按 mtime 失效，避免每次渲染全库重读）。 */
const cache = new ContentCache(60_000_000);

export type TaskKind = "todo" | "reading" | "capture" | "plan";

export interface TaskItem {
	kind: TaskKind;
	/** 稳定 key（勾选/折叠/展开定位用） */
	key: string;
	title: string;
	/** 副信息：路径 / 规则 / 计划说明 */
	sub?: string;
	/** 主分组日期 YYYY-MM-DD（优先级 due>scheduled>start>created，再兜底 📅） */
	due?: string;
	/** 主日期来源（透明标注：到期/计划/开始/创建/📅；plan=阅读计划日期） */
	dueSource?: string;
	/** 内联 [created::] 值（即便不是主日期也单独记录，供展示） */
	createdDate?: string;
	overdue?: boolean;
	file?: TFile;
	/** 待办/阅读标记所在行（跳转与回写用） */
	line?: number;
	/** 原始行文本（回写时按行替换） */
	raw?: string;
	/** 当前块正文（展开查看段落用） */
	block?: string;
	/** 当前块上方最近标题（上下文） */
	heading?: string;
	/**
	 * 已完成（2026-10-23 用户拍板）：`- [x]` 项也收进来，但**沉底成独立组、默认折叠**。
	 * 它们在统计与快捷筛选里一律不算"待办"。
	 */
	done?: boolean;
	/** Tasks 插件的完成日 `✅ YYYY-MM-DD`（原生勾选不写时间，没有就没有） */
	doneDate?: string;
}

/** 每篇笔记最多带多少条已完成（老笔记可能几十上百条，全渲染会淹没真正待办） */
const DONE_PER_FILE_LIMIT = 20;
/** 全库已完成的渲染上限（防止几百篇各带 20 条把首屏拖慢） */
const DONE_GLOBAL_LIMIT = 200;

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}
function todayKey(): string {
	const d = new Date();
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
// ─────────────────────────── 日期分组（逐日） ───────────────────────────
// 为什么按"日"分组而不是"桶"（逾期/今天/未来 7 天…）：用户 2026-10-05 拍板要「像 2026年10月5日 这种」，
// 逐日能直接回答"这天有几件事要干"，而桶会把 10 月 9 日和 10 月 20 日混在"未来 7 天"里。

/** 中文日期：2026-10-05 → 2026年10月5日（月/日不补零，符合中文书写习惯）。非日期键原样返回。 */
export function formatCnDate(key: string): string {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
	if (!m) return key;
	return `${Number(m[1])}年${Number(m[2])}月${Number(m[3])}日`;
}

/** 两个日期键的整天差（b - a），用 UTC 避免夏令时/时区把天数算歪。 */
export function dayDiff(a: string, b: string): number {
	const toMs = (k: string): number => {
		const p = k.split("-").map(Number);
		return Date.UTC(p[0] ?? 1970, (p[1] ?? 1) - 1, p[2] ?? 1);
	};
	return Math.round((toMs(b) - toMs(a)) / 86_400_000);
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/**
 * 相对今天的说法：今天 / 明天 / 昨天 / 逾期 N 天 / 周X（8 天内）/ 空串（更远）。
 * 组头与行内日期**共用同一套说法** —— 同一件事只有一种叫法，避免"组头说今天、行里说 2026-10-05"。
 */
export function relativeDayLabel(key: string, today = todayKey()): string {
	const diff = dayDiff(today, key);
	if (diff === 0) return "今天";
	if (diff === 1) return "明天";
	if (diff === -1) return "昨天";
	if (diff < 0) return `逾期 ${-diff} 天`;
	if (diff <= 7) {
		const p = key.split("-").map(Number);
		return WEEKDAYS[new Date(p[0]!, (p[1] ?? 1) - 1, p[2] ?? 1).getDay()] ?? "";
	}
	return "";
}

export interface TaskGroup {
	key: string;
	/** 组头主文案（日期组=中文日期；无日期组=「无日期」） */
	title: string;
	/** 组头副文案（相对说法：今天 / 逾期 3 天 / 周四…） */
	note?: string;
	/** 组头是否用强调色（今天） */
	accent?: boolean;
	items: TaskItem[];
}

/** 一个已渲染分组的 DOM 句柄（供全局/单组折叠直接切 DOM，不重建视图）。 */
interface GroupDom {
	box: HTMLElement;
	head: HTMLElement;
	caret: HTMLElement;
	/** 懒建：初始折叠的组根本不建 body，展开时才建。 */
	body: HTMLElement | null;
	group: TaskGroup;
}

/**
 * 日期组顺序（VC-10）：第一屏先「离今天最近」。
 * 不是把整个日期表机械倒序 —— 那样下个月的远期任务会压到最前，反而不是用户说的「最近」。
 * 今天 / 未来：近的在前。逾期：最近的在前。无日期 / 收件箱仍沉底，已完成永远最后。
 */
export function sortTaskDateKeys(keys: string[], today = todayKey()): string[] {
	const sorted = [...keys].sort();
	const recentOrFuture = sorted.filter((k) => k >= today);
	const overdue = sorted.filter((k) => k < today).reverse();
	return [...recentOrFuture, ...overdue];
}

/**
 * 按**日期逐日**分组，顺序即处理优先级：
 *   ① 今天 / 未来（逐日，近的在前）
 *   ② 逾期（逐日，最近的在前；2026-11-13 按 VC-10 改掉「越老越靠上」）
 *   ③ 无日期（没写日期的待办 / 没有计划日期的在读）
 *   ④ 收件箱待分流（也没有日期，但它是**待分流**这类动作，单列以免被"无日期"淹没）
 * ③④ 排在最后是刻意的：它们没有时间压力，但**绝不能丢**（否则用户以为任务不见了）。
 */
export function groupTasksByDate(items: TaskItem[], today = todayKey()): TaskGroup[] {
	const dated = new Map<string, TaskItem[]>();
	const undated: TaskItem[] = [];
	const capture: TaskItem[] = [];
	for (const it of items) {
		if (it.kind === "capture") {
			capture.push(it);
			continue;
		}
		if (!it.due) {
			undated.push(it);
			continue;
		}
		if (!dated.has(it.due)) dated.set(it.due, []);
		dated.get(it.due)!.push(it);
	}
	const keys = sortTaskDateKeys([...dated.keys()], today);
	const mk = (k: string): TaskGroup => ({
		key: `date:${k}`,
		title: formatCnDate(k),
		note: relativeDayLabel(k, today),
		accent: k === today,
		items: dated.get(k)!,
	});
	const out: TaskGroup[] = [];
	for (const k of keys) out.push(mk(k));
	if (undated.length) out.push({ key: "nodate", title: "无日期", items: undated });
	if (capture.length) out.push({ key: "capture", title: "收件箱待分流", items: capture });
	return out;
}

/** 未完成的待办行；捕获组 1=缩进、组 2=文本。 */
const TODO_RE = /^(\s*)-\s\[\s\]\s+(.*)$/;
/** Obsidian Tasks 约定的行内到期日：📅 YYYY-MM-DD */
const DUE_RE = /📅\s*(\d{4}-\d{2}-\d{2})/;

/**
 * 去掉内联日期属性与 `📅 日期` 后的实质标题。
 * 空串 = 这条待办只有一个空框（「插入待办」插进去了但还没打字）——
 * 不算任务，否则任务中心会冒出一条标题是 `[created:: 2026-10-23]` 的怪条目。
 */
function stripTaskMeta(text: string): string {
	return (text ?? "")
		.replace(/\[[^[\]]+::\s*[^\]]*\]/g, "")
		.replace(/📅\s*\d{4}-\d{2}-\d{2}/g, "")
		.trim();
}

/**
 * 扫描一篇笔记里的未完成待办。
 * 跳过代码块（``` 围栏内），避免把示例代码里的 `- [ ]` 当任务。
 */
export function scanTodos(
	content: string,
	file: TFile,
	keys: readonly string[] = DEFAULT_INLINE_DATE_KEYS,
): TaskItem[] {
	const out: TaskItem[] = [];
	const lines = content.split("\n");
	let inFence = false;
	const today = todayKey();
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (line.trimStart().startsWith("```")) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const m = TODO_RE.exec(line);
		if (!m) continue;
		const text = m[2].trim();
		if (!text) continue;
		// 只有内联属性、没有实质标题（插了空框还没打字）→ 不算任务
		if (!stripTaskMeta(text)) continue;
		// 行内 📅 约定（Tasks 插件）作为 due 兜底
		const dm = DUE_RE.exec(text);
		// 块内（任务行之后）的内联日期属性，主日期按 keys 顺序取优先级
		const inline = inlineDatesBelow(content, i, keys);
		const prim = primaryDate(inline, dm ? dm[1] : undefined, keys);
		const due = prim.date;
		// 当前块正文 + 上方标题（展开查看段落用）
		const { block, heading } = extractBlock(content, i);
		out.push({
			kind: "todo",
			key: `${file.path}#${i}`,
			title: text,
			sub: file.path,
			due,
			dueSource: prim.source,
			createdDate: inline.created,
			overdue: due ? due < today : false,
			file,
			line: i,
			raw: line,
			block,
			heading,
		});
	}
	return out;
}

/** 已完成待办行（`- [x]` / `- [X]`）；Tasks 插件的完成日 `✅ YYYY-MM-DD` 单独取。 */
const DONE_RE = /^(\s*)-\s\[[xX]\]\s+(.*)$/;
const DONE_DATE_RE = /✅\s*(\d{4}-\d{2}-\d{2})/;

/**
 * 扫描一篇笔记里的**已完成**待办（2026-10-23 用户拍板：进任务中心，但沉底成折叠组）。
 *
 * 为什么拿不到"完成时间"：Obsidian 勾选只是把 `[ ]` 改成 `[x]`，不写任何时间戳。
 * 所以只认 Tasks 插件的 `✅ YYYY-MM-DD`（有就用于展示），没有就只能按行号推断。
 *
 * `limit` = **每篇笔记**的封顶，取文件靠后的 N 条：勾完的任务一般留在原处，
 * 老笔记底部更可能压着最近完成的。要翻全部历史请去笔记里看，不在任务中心摊。
 */
export function scanDoneTodos(
	content: string,
	file: TFile,
	keys: readonly string[] = DEFAULT_INLINE_DATE_KEYS,
	limit = DONE_PER_FILE_LIMIT,
): TaskItem[] {
	const out: TaskItem[] = [];
	if (limit <= 0) return out;
	const lines = content.split("\n");
	let inFence = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (line.trimStart().startsWith("```")) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const m = DONE_RE.exec(line);
		if (!m) continue;
		const text = m[2].trim();
		if (!text) continue;
		if (!stripTaskMeta(text)) continue; // 空框不算任务（同 scanTodos）
		const dm = DUE_RE.exec(text);
		const inline = inlineDatesBelow(content, i, keys);
		const prim = primaryDate(inline, dm ? dm[1] : undefined, keys);
		out.push({
			kind: "todo",
			key: `${file.path}#${i}`,
			title: text,
			sub: file.path,
			due: prim.date,
			dueSource: prim.source,
			createdDate: inline.created,
			file,
			line: i,
			raw: line,
			done: true,
			doneDate: DONE_DATE_RE.exec(text)?.[1],
		});
	}
	return out.length > limit ? out.slice(-limit) : out;
}

export class TaskCenterView extends ItemView {
	plugin: VaultChangelog;
	private closed = false;
	private items: TaskItem[] = [];
	/** 折叠的分组 key。 */
	private collapsed = new Set<string>();
	/** 已展开段落块的单条 key（todo / reading）。 */
	private expanded = new Set<string>();
	/** 全局展开/收起所有任务段落（顶部开关，默认收起）。 */
	private expandAll = false;
	/** 关键词筛选（标题 / 来源 / 日期 / 段落标题）；空串=不过滤。 */
	private query = "";
	/** 重绘后需还原筛选框焦点（否则每输入一个字就失焦）。 */
	private refocusSearch = false;
	private searchInput: HTMLInputElement | null = null;
	/** 上次渲染出的分组：「折叠/展开日期」按钮据此批量折叠，不必重算。 */
	private lastGroups: TaskGroup[] = [];
	/** 显式**展开**的分组 key（压过"未来日期组默认折叠"）。 */
	private groupExpanded = new Set<string>();
	/** 统计胶囊兼作快捷筛选：点「逾期」/「今天」/「已完成」只留对应项，再点一次取消。 */
	private quickFilter: "" | "overdue" | "today" | "done" = "";
	/**
	 * 已渲染分组的 DOM 句柄。全局折叠 / 展开直接切这些元素的 display（BH-30），
	 * 不再 `render()` 整视图重建 —— 几百条任务时重建一次要几百毫秒，点起来就是"卡顿"。
	 */
	private groupEls = new Map<string, GroupDom>();
	/** 全局「折叠日期 / 展开日期」按钮，批量切换后只改它的文案，不重绘。 */
	private groupToggleBtn: HTMLButtonElement | null = null;
	private loading = false;
	private refreshDebounced = debounce(() => void this.reload(), 800);
	/** 筛选防抖（展开状态下列表重绘较贵）。 */
	private searchDebounced = debounce(() => this.render(), 150);

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return TASK_CENTER_VIEW_TYPE;
	}
	getDisplayText(): string {
		// VC-R9：升级为「全局中枢」主标签页（view type / id 不变，只改显示名）
		return "全局中枢";
	}
	getIcon(): string {
		return "check-square";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		// 折叠状态跨会话恢复（用户 2026-10-05：以前重启就复位）
		this.collapsed = new Set(this.plugin.settings.taskCenterCollapsedKeys ?? []);
		this.groupExpanded = new Set(this.plugin.settings.taskCenterExpandedKeys ?? []);
		// 笔记改动 → 重算（待办来自笔记正文，必须跟着变）
		this.registerEvent(this.app.vault.on("create", () => this.refreshDebounced()));
		this.registerEvent(this.app.vault.on("delete", () => this.refreshDebounced()));
		this.registerEvent(this.app.vault.on("rename", () => this.refreshDebounced()));
		this.registerEvent(this.app.vault.on("modify", () => this.refreshDebounced()));
		this.registerEvent(
			this.app.metadataCache.on("changed", () => this.refreshDebounced()),
		);
		await this.reload();
	}

	async onClose(): Promise<void> {
		this.closed = true;
		this.contentEl.empty();
	}

	/** 公开刷新（命令 / 外部调用）。 */
	async refresh(): Promise<void> {
		await this.reload();
	}

	// ── 聚合 ────────────────────────────────────────────────

	private async reload(): Promise<void> {
		if (this.closed) return;
		this.loading = true;
		this.render();
		try {
			this.items = await this.collect();
		} catch (e) {
			this.items = [];
			new Notice(`任务中心加载失败：${String(e)}`);
		}
		this.loading = false;
		this.render();
	}

	private async collect(): Promise<TaskItem[]> {
		const out: TaskItem[] = [];
		const app = this.app;
		const keys =
			this.plugin.settings.taskCenterInlineDateProps ?? DEFAULT_INLINE_DATE_KEYS;
		// 已完成项（2026-10-23）：默认收，但只做「沉底折叠组」，不进逾期/今天统计
		const showDone = this.plugin.settings.taskCenterShowDone !== false;
		const rawLimit = this.plugin.settings.taskCenterDonePerFile;
		const donePerFile =
			typeof rawLimit === "number" && rawLimit > 0 ? Math.min(200, Math.round(rawLimit)) : DONE_PER_FILE_LIMIT;
		const files = app.vault.getMarkdownFiles();

		// ① 笔记里的 `- [ ]` 待办 + ② 阅读逾期（同一次读盘里顺带判定）
		for (const f of files) {
			let text: string | null = null;
			try {
				text = cache.get(f.path, f.stat.mtime);
				if (text === null) {
					text = await app.vault.cachedRead(f);
					cache.set(f.path, f.stat.mtime, text);
				}
			} catch {
				text = null;
			}
			if (text !== null) {
				out.push(...scanTodos(text, f, keys));
				if (showDone) out.push(...scanDoneTodos(text, f, keys, donePerFile));
			}

			const fm = app.metadataCache.getFileCache(f)?.frontmatter as
				| Record<string, unknown>
				| undefined;
			if (!fm) continue;
			if (getReadingStatus(app, f) === "在读") {
				const plan = getReadingDates(fm).plan;
				const overdue = isOverdue(plan);
				// 找到正文「📖 阅读到」标记行，展开即可看到读到哪一段
				const readLine = text !== null ? readingLineFromMarks(text) : -1;
				const blk = readLine >= 0 && text !== null ? extractBlock(text, readLine) : undefined;
				out.push({
					kind: "reading",
					key: `read#${f.path}`,
					title: f.basename,
					sub: `阅读${overdue ? "逾期" : "进行中"} · 计划日期 ${plan ?? "—"}`,
					due: plan,
					dueSource: "plan",
					overdue,
					file: f,
					line: readLine >= 0 ? readLine : undefined,
					block: blk?.block,
					heading: blk?.heading,
				});
			}
		}

		// ③ 收件箱待分流
		try {
			const cfg = ensureCaptureSettings(this.plugin.settings);
			const root = normCaptureRoot(cfg.root);
			for (const it of collectCaptureItems(app, root)) {
				out.push({
					kind: "capture",
					key: `capture#${it.file.path}`,
					title: it.file.basename,
					sub: `待分流 · ${it.file.path}`,
					file: it.file,
				});
			}
		} catch (e) {
		  /* 收件箱未配置则跳过 */
		  swallow('views/task-center-view:silent', e)
		}

		// ④ 阅读计划临期 / 逾期
		try {
			const today = todayKey();
			for (const p of (this.plugin.settings.readingPlans ?? []) as ReadingPlan[]) {
				const stats = computePlanStats(p, p.recordedRead, today);
				if (!stats.valid) continue;
				if (!(stats.overdue || stats.remainDays <= 7)) continue;
				out.push({
					kind: "plan",
					key: `plan#${p.id}`,
					title: p.name,
					sub:
						stats.overdue
							? `计划已逾期 · 还差 ${stats.remain} 本`
							: `还剩 ${stats.remainDays} 天 · 还差 ${stats.remain} 本`,
					overdue: !!stats.overdue,
					due: p.deadline,
				});
			}
		} catch (e) {
		  /* 计划数据异常则跳过 */
		  swallow('views/task-center-view:silent', e)
		}

		return out;
	}

	// ── 渲染 ────────────────────────────────────────────────

	private render(): void {
		if (this.closed) return;
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("vc-task-root");
		// DOM 已整体销毁，旧句柄必须一起清掉（否则折叠会作用在游离节点上）
		this.groupEls.clear();
		this.groupToggleBtn = null;

		// 已完成项单独拿出来（2026-10-23 用户拍板）：不参与「共 N 项 / 逾期 / 今天」，
		// 只在最底部组成一个默认折叠的「已完成」组 —— 这就是任务中心里的"沉底"。
		const live = this.items.filter((i) => !i.done);
		const doneAllRaw = this.items.filter((i) => i.done);
		// 「只看已完成」时放开渲染上限：用户点名要看完整清单，还截断 200 条就像丢数据
		const doneAll = this.quickFilter === "done"
			? doneAllRaw
			: doneAllRaw.slice(0, DONE_GLOBAL_LIMIT);
		const total = live.length;
		const today = todayKey();

		const bar = contentEl.createDiv({ cls: "vc-task-bar" });
		// 标题只留视图名：数字挪到下面一行胶囊，标题不会被拉长，也让首屏一眼看到"今天几件 / 逾期几件"
		bar.createDiv({ cls: "vc-task-title", text: "任务中心" });

		// 分组模式分段控件（按日期 / 按文件），切换记忆到设置
		const mode = (this.plugin.settings.taskCenterGroupMode ?? "date") as "date" | "file";
		const seg = bar.createDiv({ cls: "vc-task-seg" });
		const mkSeg = (val: "date" | "file", label: string) => {
			const b = seg.createEl("button", {
				cls: "vc-task-segbtn" + (mode === val ? " is-active" : ""),
				text: label,
			});
			b.addEventListener("click", () => {
				if (this.plugin.settings.taskCenterGroupMode === val) return;
				this.plugin.settings.taskCenterGroupMode = val;
				void this.plugin.saveSettings().then(() => this.render());
			});
			return b;
		};
		mkSeg("date", "按日期");
		mkSeg("file", "按文件");

		contentEl.appendChild(bar);

		// 第二行：筛选框 + 两个全局开关（"全部"类操作集中一处，工具条不再拥挤）
		const tools = contentEl.createDiv({ cls: "vc-task-tools" });
		const search = tools.createEl("input", { cls: "vc-task-filter", type: "search" });
		search.placeholder = "筛选任务 / 笔记…";
		search.value = this.query;
		search.setAttribute("aria-label", "筛选任务");
		this.searchInput = search;
		search.addEventListener("input", () => {
			this.query = search.value;
			this.refocusSearch = true; // 重绘后把焦点与光标放回来，否则打一个字就失焦
			this.searchDebounced();
		});

		// 全局折叠 / 展开**日期分组**（用户 2026-10-05：以前只能全局展开段落，组多了没法一眼看概览）
		const allCollapsed =
			this.lastGroups.length > 0 &&
			this.lastGroups.every((g) => this.isGroupCollapsed(g, today));
		const groupBtn = tools.createEl("button", {
			cls: "vc-task-btn",
			text: allCollapsed ? "展开日期" : "折叠日期",
		});
		this.groupToggleBtn = groupBtn;
		groupBtn.title = allCollapsed ? "展开全部日期分组" : "折叠全部日期分组（只看日期概览）";
		groupBtn.addEventListener("click", () => {
			// BH-30：原来这里 `this.render()` 整视图重建（几百条 ≈ 几百毫秒，点一下卡一下）。
			// 现在只改状态集合 + 直接切每组的 DOM，视图不重建。
			// ⚠️ 必须**实时**算当前是否全折叠：按钮不再随 render 重建，
			// 用闭包里的 allCollapsed 会在第二次点击时仍按"未折叠"处理（点了没反应）。
			const next = !this.allGroupsCollapsed(today);
			for (const g of this.lastGroups) {
				// 两个集合都写：显式展开的组要留下痕迹，否则"默认折叠"的未来组会被全局按钮"展开"后又被默认规则收回
				if (next) {
					this.collapsed.add(g.key);
					this.groupExpanded.delete(g.key);
				} else {
					this.collapsed.delete(g.key);
					this.groupExpanded.add(g.key);
				}
				this.applyGroupCollapsed(g, next);
			}
			this.syncGroupToggleLabel(next);
			void this.persistGroupState();
		});

		// 2026-11-01 用户：「任务中心能汇总任务，但创建任务不方便」——
		// 就地给一个入口：输入内容 + 选到期日 → 插到当前笔记的光标处，
		// 不用切视图、不用自己记 `- [ ]` 与日期写法（写错格式任务中心就认不出来）。
		const addTask = tools.createEl("button", { cls: "vc-task-btn", text: "＋ 新任务" });
		addTask.title = "输入内容并选到期日 → 插入当前笔记（行内写成 📅 YYYY-MM-DD）";
		addTask.addEventListener("click", () => {
			void (async () => {
				const ok = await quickAddTask(this.plugin);
				if (ok) await this.reload();
			})();
		});

		// 全局展开 / 收起段落
		const expandBtn = tools.createEl("button", {
			cls: "vc-task-btn",
			text: this.expandAll ? "收起段落" : "展开段落",
		});
		expandBtn.title = "一次性展开 / 收起所有任务的段落内容";
		expandBtn.addEventListener("click", () => {
			this.expandAll = !this.expandAll;
			this.render();
		});

		// 刷新放工具行（放第一行时窄屏会把标题那行挤成两行、只剩它孤零零一个）
		const refresh = tools.createEl("button", { cls: "vc-task-btn", text: "刷新" });
		refresh.title = "重新扫描全库待办";
		refresh.addEventListener("click", () => void this.reload());

		if (this.loading) {
			contentEl.createDiv({ cls: "vc-task-loading", text: "正在扫描全库待办…" });
			return;
		}

		// 全局中枢（2026-11-26）：三插件泳道 / 阅读×高亮块矩阵 / 快捷入口。
		// 放在统计胶囊与空态早退**之前** —— 即使当前一条待办都没有，中枢本身仍有信息量。
		// 默认收起（只留一行摘要），展开后才做全库矩阵统计，不拖慢首屏。
		renderHubOverview(contentEl, { app: this.app, plugin: this.plugin, items: this.items });

		// 全是已完成也要继续渲染（用户在下面能翻到「已完成」组），只有一条都没有才空态
		if (total === 0 && doneAll.length === 0) {
			contentEl.appendChild(
				buildEmptyState({
					icon: "check-square",
					text: "没有待办",
					sub: "笔记里写 `- [ ]`，或把笔记放进收件箱，就会出现在这里",
				}),
			);
			return;
		}

		// 筛选全在**内存里**做（不重新扫盘）：先按关键词，再按胶囊快捷筛选。
		// 统计口径：'筛出 N' = 最终显示的条数；「逾期 N / 今天 N」= **可用条数**（不受快捷筛选影响），
		// 否则一旦筛上就永远显示同一个数、看不出一共还有多少。
		const qMatched = live.filter((i) => this.matchesQuery(i));
		const shown = qMatched.filter((i) => this.matchesQuick(i, today));
		// 已完成只受关键词影响：快捷胶囊（逾期 / 今天）对已勾完的事没有意义
		const doneShown = doneAll.filter((i) => this.matchesQuery(i));
		const overdue = qMatched.filter((i) => i.overdue).length;
		const dueToday = qMatched.filter((i) => i.kind !== "capture" && i.due === today).length;
		const filtered = !!this.query.trim() || !!this.quickFilter;

		// 统计胶囊既显示数字、**也是快捷筛选**（用户 2026-10-05）。它必须渲染在"无结果早退"**之前**：
		// 否则筛出 0 条时胶囊一起消失，用户再没法点一次取消筛选 —— 只能去清空筛选框，像卡死了。
		const stats = contentEl.createDiv({ cls: "vc-task-stats" });
		stats.createDiv({
			cls: "vc-task-chip",
			text: this.quickFilter === "done"
				? `已完成 ${doneShown.length} 项`
				: filtered ? `筛出 ${shown.length} 项` : `共 ${shown.length} 项`,
		});
		const mkChip = (
			label: string,
			cls: string,
			val: "overdue" | "today" | "done",
			count: number,
		): void => {
			const active = this.quickFilter === val;
			// **生效中的那颗即使 0 条也要渲染**：否则用户就再没有"点一下取消"的入口了
			// （例如先点「逾期」再把关键词改成能匹配到别的），只剩清空筛选框一条路。
			if (!count && !active) return;
			const el = stats.createDiv({
				cls: `vc-task-chip ${cls}${active ? " is-active" : ""}`,
				text: label,
			});
			el.setAttribute("role", "button");
			el.setAttribute("tabindex", "0");
			el.setAttribute("aria-pressed", String(active));
			el.setAttribute("aria-label", `${label}，点击${active ? "取消筛选" : "只看这部分"}`);
			const scope = val === "overdue" ? "逾期" : val === "today" ? "今天" : "已完成";
			el.title = active ? "再点一次取消筛选" : `只看${scope}的任务`;
			const toggle = (): void => {
				this.quickFilter = active ? "" : val;
				this.render();
			};
			el.addEventListener("click", toggle);
			el.addEventListener("keydown", (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					toggle();
				}
			});
		};
		mkChip(`逾期 ${overdue}`, "is-overdue", "overdue", overdue);
		mkChip(`今天 ${dueToday}`, "is-today", "today", dueToday);
		// BH-31「支持单独查看已完成任务」：第三颗胶囊，点一下只看已完成（放开 200 条上限）
		mkChip(`已完成 ${doneShown.length}`, "is-done", "done", doneShown.length);

		if (!shown.length && !doneShown.length) {
			contentEl.appendChild(
				buildEmptyState({
					icon: "search",
					text: "没有匹配的任务",
					sub: this.query.trim()
						? `没有包含「${this.query.trim()}」的任务，换个关键词或清空筛选框`
						: "当前筛选下没有任务，点上面那颗亮起的胶囊即可取消筛选",
				}),
			);
			this.restoreSearchFocus();
			return;
		}

		const groups = this.computeGroups(shown, today, doneShown);
		this.lastGroups = groups;
		for (const g of groups) {
			if (!g.items.length) continue;
			this.renderGroup(contentEl, g, today);
		}
		this.restoreSearchFocus();
	}

	/**
	 * 当前分组（按设置里的分组模式）；按日期=逐日分组。
	 * `done` 单独成组并**永远追加在最后**（沉底），不混进任何日期/文件组。
	 */
	private computeGroups(items: TaskItem[], today = todayKey(), done: TaskItem[] = []): TaskGroup[] {
		const base = this.computeActiveGroups(items, today);
		if (!done.length) return base;
		return [
			...base,
			{ key: "done", title: "已完成", note: "点开查看", items: done },
		];
	}

	/** 未完成项的分组（按日期 / 按文件）。 */
	private computeActiveGroups(items: TaskItem[], today = todayKey()): TaskGroup[] {
		if ((this.plugin.settings.taskCenterGroupMode ?? "date") === "file") {
			// 按文件聚合：组头=笔记名（无文件来源归入"其他来源"）
			const map = new Map<string, TaskItem[]>();
			for (const it of items) {
				const k = it.file ? it.file.path : "__none__";
				if (!map.has(k)) map.set(k, []);
				map.get(k)!.push(it);
			}
			return [...map.entries()]
				.map(([key, list]) => ({
					key: `file:${key}`,
					title: list[0]?.file ? list[0].file.basename : "（其他来源）",
					items: list,
				}))
				.sort((a, b) => a.title.localeCompare(b.title, "zh"));
		}
		return groupTasksByDate(items, today);
	}

	/** 关键词命中（标题 / 来源 / 日期 / 段落标题），空串=不过滤。 */
	private matchesQuery(it: TaskItem): boolean {
		const q = (this.query ?? "").trim().toLowerCase();
		if (!q) return true;
		return `${it.title} ${it.sub ?? ""} ${it.due ?? ""} ${it.heading ?? ""}`
			.toLowerCase()
			.includes(q);
	}

	/** 胶囊快捷筛选命中。 */
	private matchesQuick(it: TaskItem, today: string): boolean {
		if (this.quickFilter === "overdue") return !!it.overdue;
		if (this.quickFilter === "today") return it.kind !== "capture" && it.due === today;
		// 「只看已完成」：未完成项一律不通过（已完成项走 done 组，不参与这一层）
		if (this.quickFilter === "done") return false;
		return true;
	}

	/**
	 * 「未来日期组默认折叠」（用户 2026-10-05）。
	 * 逐日分组后未来会排出一长串日期，全部默认展开 = 一屏装不下，最该看的「今天」反被推到下面。
	 * 逾期 / 今天 / 无日期 / 收件箱待分流**默认展开**（那是当下要处理的），只有未来的日期组默认收起。
	 */
	private defaultGroupCollapsed(g: TaskGroup, today: string): boolean {
		// 已完成组默认收起：沉底就是为了"不打扰"，默认展开等于没沉；
		// 但「只看已完成」时它是唯一主角，必须展开（BH-31）。
		if (g.key === "done") return this.quickFilter !== "done";
		if (!g.key.startsWith("date:")) return false;
		return g.key.slice(5) > today;
	}

	/** 分组的实际折叠状态：显式折叠 > 显式展开 > 默认规则。 */
	private isGroupCollapsed(g: TaskGroup, today = todayKey()): boolean {
		if (this.collapsed.has(g.key)) return true;
		if (this.groupExpanded.has(g.key)) return false;
		return this.defaultGroupCollapsed(g, today);
	}

	/** 单个分组头点击：切换**实际**状态，并把覆盖写进对应集合（免得与默认规则打架）。 */
	private toggleGroup(g: TaskGroup, today: string): void {
		const wasCollapsed = this.isGroupCollapsed(g, today);
		if (wasCollapsed) {
			this.collapsed.delete(g.key);
			this.groupExpanded.add(g.key);
		} else {
			this.collapsed.add(g.key);
			this.groupExpanded.delete(g.key);
		}
		void this.persistGroupState();
		// 只切这一组的 DOM，不整视图重建（BH-30）
		this.applyGroupCollapsed(g, !wasCollapsed);
		this.syncGroupToggleLabel(this.allGroupsCollapsed(today));
	}

	/** 当前是否所有已渲染分组都处于折叠态（决定全局按钮文案）。 */
	private allGroupsCollapsed(today: string): boolean {
		return this.lastGroups.length > 0
			&& this.lastGroups.every((g) => this.isGroupCollapsed(g, today));
	}

	/** 全局按钮文案只改文本，不重绘。 */
	private syncGroupToggleLabel(allCollapsed: boolean): void {
		const b = this.groupToggleBtn;
		if (!b) return;
		b.textContent = allCollapsed ? "展开日期" : "折叠日期";
		b.title = allCollapsed ? "展开全部日期分组" : "折叠全部日期分组（只看日期概览）";
	}

	/**
	 * 把某一组切到指定折叠态：只动这一组的 DOM（懒建 / 移除 body），不重建视图。
	 * 折叠直接移除 body —— 「只剩组头」是明确契约，也避免隐藏节点被计入搜索/读屏；
	 * 组内"段落已展开"状态存在 `this.expanded` 里，重新展开时会自动恢复。
	 */
	private applyGroupCollapsed(g: TaskGroup, collapsed: boolean): void {
		const e = this.groupEls.get(g.key);
		if (!e) return;
		e.head.setAttribute("aria-expanded", String(!collapsed));
		e.caret.textContent = collapsed ? "▸" : "▾";
		if (collapsed) {
			e.body?.remove();
			e.body = null;
			return;
		}
		if (!e.body) e.body = this.buildGroupBody(e.box, g);
	}

	/** 折叠状态跨会话记忆（用户 2026-10-05：以前重启就复位）。两个集合都存，各自上限 200 条防无限膨胀。 */
	private async persistGroupState(): Promise<void> {
		try {
			this.plugin.settings.taskCenterCollapsedKeys = [...this.collapsed].slice(-200);
			this.plugin.settings.taskCenterExpandedKeys = [...this.groupExpanded].slice(-200);
			await this.plugin.saveSettings();
		} catch (e) {
		  /* 记忆失败不影响本次会话使用 */
		  swallow('views/task-center-view:silent', e)
		}
	}

	/** 重绘后还原筛选框焦点与光标（否则每输入一个字就失焦）。 */
	private restoreSearchFocus(): void {
		if (!this.refocusSearch || !this.searchInput) return;
		this.refocusSearch = false;
		const el = this.searchInput;
		if (!el.isConnected) return;
		el.focus();
		try {
			el.setSelectionRange(el.value.length, el.value.length);
		} catch (e) {
		  /* type=search 在部分环境下不支持 setSelectionRange */
		  swallow('views/task-center-view:silent', e)
		}
	}

	private renderGroup(parent: HTMLElement, g: TaskGroup, today = todayKey()): void {
		const collapsed = this.isGroupCollapsed(g, today);
		const box = parent.createDiv({ cls: "vc-task-group" + (g.key === "done" ? " is-done" : "") });

		const head = box.createDiv({ cls: "vc-task-grouphead" + (g.accent ? " is-today" : "") });
		head.setAttribute("role", "button");
		head.setAttribute("tabindex", "0");
		head.setAttribute("aria-expanded", String(!collapsed));
		head.setAttribute("aria-label", `${g.title}${g.note ? " " + g.note : ""}，${g.items.length} 项`);
		const caret = head.createSpan({ cls: "vc-task-caret", text: collapsed ? "▸" : "▾" });
		head.createSpan({ cls: "vc-task-grouptitle", text: g.title });
		// 相对说法（今天 / 逾期 3 天 / 周四）跟在日期后面，弱化排版但信息完整
		if (g.note) head.createSpan({ cls: "vc-task-groupnote", text: g.note });
		// 数量做成右对齐的小胶囊：组多的时候靠它一眼扫出"哪一组还压着东西"
		head.createSpan({ cls: "vc-task-groupcount", text: String(g.items.length) });
		const toggle = () => this.toggleGroup(g, today);
		head.addEventListener("click", toggle);
		head.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				toggle();
			}
		});

		// 登记句柄：折叠/展开走 applyGroupCollapsed，不重建视图
		const entry: GroupDom = { box, head, caret, body: null, group: g };
		this.groupEls.set(g.key, entry);
		if (collapsed) return;

		entry.body = this.buildGroupBody(box, g);
	}

	/** 建一个组的任务列表（折叠组懒建，展开时才调用）。 */
	private buildGroupBody(box: HTMLElement, g: TaskGroup): HTMLElement {
		const list = box.createDiv({ cls: "vc-task-list" });
		for (const it of g.items) this.renderRow(list, it);
		return list;
	}

	private renderRow(parent: HTMLElement, it: TaskItem): void {
		// 外层盒子：行 + 可展开块，便于折叠时整体移除
		const box = parent.createDiv({ cls: "vc-task-item" });
		const row = box.createDiv({
			cls: "vc-task-row" + (it.overdue ? " is-overdue" : "") + (it.done ? " is-done" : ""),
		});

		// 可展开段落的待办 / 阅读项：左侧加展开箭头；expandAll 时整体展开
		const expandable = (it.kind === "todo" || it.kind === "reading") && !!it.block;
		const showBlock = this.expandAll || this.expanded.has(it.key);
		let caret: HTMLElement | null = null;
		const toggleExpand = (): void => {
			if (caret) this.toggleExpand(it, box, caret);
		};
		if (expandable) {
			caret = row.createSpan({ cls: "vc-task-expand", text: showBlock ? "▾" : "▸" });
			caret.setAttribute("role", "button");
			caret.setAttribute("tabindex", "0");
			caret.setAttribute("aria-label", showBlock ? "收起段落" : "展开段落");
			caret.addEventListener("click", (e) => {
				e.stopPropagation();
				toggleExpand();
			});
			caret.addEventListener("keydown", (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					e.stopPropagation();
					toggleExpand();
				}
			});
		}

		// 只有笔记待办可勾选（其余来源是"状态"，不是能打勾的事项）
		if (it.kind === "todo") {
			const chk = row.createEl("input", { cls: "vc-task-check", type: "checkbox" });
			chk.checked = !!it.done;
			chk.setAttribute("aria-label", it.done ? `取消完成：${it.title}` : `完成：${it.title}`);
			chk.addEventListener("click", (e) => e.stopPropagation());
			// 已完成行的勾选框是"撤销"入口：点一下回到未完成组（笔记里 [x]→[ ]）
			chk.addEventListener("change", () =>
				void (it.done ? this.uncompleteTodo(it, chk) : this.completeTodo(it, chk)),
			);
		}

		const main = row.createDiv({ cls: "vc-task-main" });
		main.createDiv({ cls: "vc-task-text", text: it.title, title: it.title });
		if (it.sub) main.createDiv({ cls: "vc-task-sub", text: it.sub, title: it.sub });
		if (it.due) {
			const srcLabel = dateSourceLabel(it.dueSource);
			// 日期中文化 + 逾期天数：与组头同一套说法（组头说「逾期 3 天」，行里不会又冒出 2026-10-02 这种裸格式）
			const rel = it.overdue ? relativeDayLabel(it.due) : "";
			main.createDiv({
				cls: "vc-task-due" + (it.overdue ? " is-overdue" : ""),
				text: `${rel ? rel + " · " : ""}${srcLabel ? srcLabel + " " : ""}${formatCnDate(it.due)}`,
			});
		}

		// 右侧动作区：「跳转」是**明确的按钮**（用户 2026-10-05：点行不该直接跳走 —— 想读内容却总被带走）
		if (it.file) {
			const acts = row.createDiv({ cls: "vc-task-acts" });
			const jump = acts.createEl("button", { cls: "vc-task-jump", text: "跳转" });
			jump.title = `在笔记里打开这一行：${it.sub ?? it.title}`;
			jump.setAttribute("aria-label", `跳转到笔记：${it.title}`);
			jump.addEventListener("click", (e) => {
				e.stopPropagation();
				void this.openItem(it);
			});
		}

		// 点行 = 展开 / 收起段落（**不再是跳转**）。
		// 不可展开的项（收件箱待分流等）行本身**不可点**，免得"看着像能点、点了没反应"；
		// 它们的唯一动作是右侧「跳转」按钮。
		if (expandable) {
			row.addClass("is-clickable");
			row.setAttribute("role", "button");
			row.setAttribute("tabindex", "0");
			row.setAttribute("aria-expanded", String(showBlock));
			row.setAttribute("aria-label", `${showBlock ? "收起" : "展开"}段落：${it.title}`);
			row.addEventListener("click", (e) => {
				if ((e.target as HTMLElement).closest("input, .vc-task-expand, .vc-task-acts")) return;
				toggleExpand();
			});
			row.addEventListener("keydown", (e) => {
				if ((e.target as HTMLElement) !== row) return;
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					toggleExpand();
				}
			});
		} else {
			row.addClass("is-static");
		}

		// 段落块容器（展开时才填充，避免全库一次性渲染 markdown）
		const blockEl = box.createDiv({ cls: "vc-task-block" });
		if (showBlock) this.renderBlock(blockEl, it);
	}

	/** 展开/收起单条段落块（懒渲染 markdown，收起即清空）。 */
	private toggleExpand(it: TaskItem, box: HTMLElement, caret: HTMLElement): void {
		const blockEl = box.querySelector(".vc-task-block") as HTMLElement | null;
		if (this.expanded.has(it.key)) this.expanded.delete(it.key);
		else this.expanded.add(it.key);
		const shown = this.expandAll || this.expanded.has(it.key);
		caret.textContent = shown ? "▾" : "▸";
		caret.setAttribute("aria-label", shown ? "收起段落" : "展开段落");
		// 行的 aria-expanded 跟着走（读屏用户才知道现在展开了没）
		const rowEl = box.querySelector(".vc-task-row");
		rowEl?.setAttribute("aria-expanded", String(shown));
		rowEl?.setAttribute("aria-label", `${shown ? "收起" : "展开"}段落：${it.title}`);
		if (blockEl) {
			if (shown) this.renderBlock(blockEl, it);
			else blockEl.empty();
		}
	}

	/** 用 Obsidian 原生 MarkdownRenderer 渲染当前块（wikilink / callout / 内联属性透明显示）。只读。 */
	private renderBlock(el: HTMLElement, it: TaskItem): void {
		el.empty();
		if (it.heading) {
			el.createDiv({ cls: "vc-task-block-head", text: `§ ${it.heading}` });
		}
		if (it.block) {
			const body = el.createDiv({ cls: "vc-task-block-body" });
			try {
				MarkdownRenderer.renderMarkdown(it.block, body, it.file?.path ?? "", this);
			} catch {
				body.setText(it.block);
			}
		} else {
			el.createDiv({ cls: "vc-task-sub", text: "（无正文块）" });
		}
	}

	// ── 操作 ────────────────────────────────────────────────

	private async openItem(it: TaskItem): Promise<void> {
		if (!it.file) return;
		try {
			await this.app.workspace.getLeaf(false).openFile(it.file, {
				eState: { line: it.line ?? 0, ch: 0, scroll: true },
			} as never);
		} catch (e) {
		  /* 打开失败不抛 */
		  swallow('views/task-center-view:silent', e)
		}
	}

	/** 勾选待办 → 回写笔记（把该行的 `[ ]` 改成 `[x]`）。真源在笔记，插件不另存状态。 */
	private async completeTodo(it: TaskItem, chk: HTMLInputElement): Promise<void> {
		if (!it.file || it.line === undefined || it.raw === undefined) return;
		const line = it.line;
		const raw = it.raw;
		try {
			// vault.process 是原子改写，避免并发修改互相覆盖；再叠一层按路径写锁，
			// 因为「连点两个待办」时两次 process 会交错（同文件只改不同行也会互相覆盖）
			await withFileWriteLock(it.file.path, () =>
				this.app.vault.process(it.file!, (data) => {
					const lines = data.split("\n");
					if (lines[line] !== raw) return data; // 行已变化（被别处改动）→ 放弃，不误改
					lines[line] = raw.replace(/\[\s\]/, "[x]");
					return lines.join("\n");
				})
			);
			new Notice("已勾选（笔记已更新）");
		} catch (e) {
			chk.checked = false; // 回滚勾选框，避免"看起来完成了其实没写进去"
			new Notice(`勾选失败：${String(e)}`);
			return;
		}
		await this.reload();
	}

	/** 取消勾选（「已完成」组里的撤销入口）：把该行的 `[x]` 改回 `[ ]`，条目回到未完成组。 */
	private async uncompleteTodo(it: TaskItem, chk: HTMLInputElement): Promise<void> {
		if (!it.file || it.line === undefined || it.raw === undefined) return;
		const line = it.line;
		const raw = it.raw;
		try {
			await withFileWriteLock(it.file.path, () =>
				this.app.vault.process(it.file!, (data) => {
					const lines = data.split("\n");
					if (lines[line] !== raw) return data; // 行已变化（被别处改动）→ 放弃，不误改
					lines[line] = raw.replace(/\[[xX]\]/, "[ ]");
					return lines.join("\n");
				})
			);
			new Notice("已取消勾选（笔记已更新）");
		} catch (e) {
			chk.checked = true; // 回滚，避免"看起来没取消其实没写进去"
			new Notice(`取消勾选失败：${String(e)}`);
			return;
		}
		await this.reload();
	}
}
