/**
 * 「快速插入待办」的文本构造（2026-10-23 用户拍板：要能一键插一条带今天日期的任务）。
 *
 * 为什么这么做（而不是插件自己存一条任务）：
 *  ① 任务真源永远是正文里的 `- [ ]` 行，插件不另存台账（勾选回写也是改这一行）；
 *  ② "时间"不是写入时刻，而是**行内属性**：`[created:: 2026-10-23]` 会被任务中心当成
 *     主分组日期（默认 key 顺序 due > scheduled > start > created），
 *     于是新任务直接落进「今天」组 —— 这就是"带当前时间"的实际含义；
 *  ③ 想让它进「无日期」组就别写日期（真的不急的收件式任务）。
 *
 * 纯函数，便于单测；不含 Obsidian 依赖。
 */

export interface QuickTaskOptions {
	/** 附加 `[created:: 今天]`（默认 true） */
	withDate?: boolean;
	/** 日期串 YYYY-MM-DD（由调用方传入，便于测试固定） */
	today: string;
	/**
	 * 到期日 YYYY-MM-DD（2026-11-01 加）。
	 *
	 * 「创建日」和「到期日」是两件事：`[created::]` 只说明这条任务今天记下来的，
	 * 任务中心的分组日期优先级是 due > scheduled > start > created ——
	 * 想让一条任务落在「明天」组（= 明天要做的），就得写真正的到期日。
	 * 用 Obsidian Tasks 的内联写法 `📅 YYYY-MM-DD`：纯文本、别的工具也认。
	 */
	due?: string | null;
}

/** 内联到期日的标记符号（Obsidian Tasks 约定，任务中心自己也认）。 */
export const TASK_DUE_MARK = "📅";

/** `Date` → `YYYY-MM-DD`（本地时区；不要用 toISOString —— 它按 UTC 算，晚上会差一天）。 */
export function formatTaskDate(d: Date): string {
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

/** 基准日期往后挪几天（今天 → 明天 / 后天 / 一周后）。 */
export function shiftTaskDate(d: Date, days: number): Date {
	const out = new Date(d.getTime());
	out.setDate(out.getDate() + days);
	return out;
}

/** 空任务行：光标要落在 `- [ ] ` 之后，所以日期前特意留一个空格（打标题后正好分开）。 */
export function emptyTaskLine(today: string, withDate = true, due?: string | null): string {
	if (due) return `- [ ]  ${dueTail(due)}`;
	return withDate ? `- [ ]  [created:: ${today}]` : "- [ ] ";
}

/**
 * 有到期日时的尾部：`[due:: 日期] 📅 日期`。
 *
 * 为什么两个都写：
 *  · `[due::]` 是**任务中心**的主日期键（优先级 due > scheduled > start > created）；
 *    只写 `[created::]` 的话，"明天到期"的任务会老实落在**今天**组里 —— 分组是错的；
 *  · `📅` 是 Obsidian Tasks 的内联约定，别的工具只认它；
 *  · `📅` 在任务中心里只是"兜底"（前面有 created 时根本轮不到它），所以不能只写它。
 * 有到期日就不写 `[created::]` 了：一行里两个日期，读的人要先分哪个是哪个。
 */
function dueTail(due: string): string {
	return `[due:: ${due}] ${TASK_DUE_MARK} ${due}`;
}

/** 一行任务：`- [ ] 标题 [created:: 今天]`；给了到期日则换成 `[due:: 日期] 📅 日期`。 */
export function taskLine(title: string, opts: QuickTaskOptions): string {
	const body = (title ?? "").trim();
	const head = body ? `- [ ] ${body}` : "- [ ]";
	if (opts.due) return `${head} ${dueTail(opts.due)}`;
	return `${head}${opts.withDate === false ? "" : ` [created:: ${opts.today}]`}`;
}

/**
 * 把选中文本转成任务行（单行 → 一条；多行 → 每行一条，跳过空行）。
 *
 * - **保留原缩进**：在列表里选中的多行转完仍是子级，不会突然顶格；
 * - 已经是任务行的（`- [ ]` / `- [x]` / `* [ ]`）不重复加前缀；
 * - 返回的行不带换行符，由调用方 `join("\n")`。
 */
export function selectionToTaskLines(selection: string, opts: QuickTaskOptions): string[] {
	const out: string[] = [];
	for (const raw of (selection ?? "").split(/\r?\n/)) {
		const m = /^(\s*)(?:[-*+]\s*)?(?:\[[ xX]\]\s*)?(.*)$/.exec(raw);
		const indent = m?.[1] ?? "";
		const body = (m?.[2] ?? "").trim();
		if (!body) continue;
		out.push(taskLine(body, opts).replace(/^- \[ \]/, `${indent}- [ ]`));
	}
	return out;
}
