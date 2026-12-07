/**
 * 块提取与内联日期解析（任务中心 / 通用）。
 * ------------------------------------------------------------------
 *  - `extractBlock`：从某行向上下扩展到空行边界，得到「当前块」文本；
 *    并取上方最近的标题作为上下文（Obsidian 原生任务管理「查看当前段落」同义）。
 *  - 内联日期：解析 Dataview 风格 `[due::]` / `[scheduled::]` / `[start::]`
 *    / `[created::]`（YYYY-MM-DD），兼容标准 Tasks 插件的 `📅` 约定。
 *  纯函数，便于单测，不依赖 Obsidian 运行时。
 */

/** 内联日期属性 key 默认值（按优先级排序）。设置页可自由维护、覆盖。 */
export const DEFAULT_INLINE_DATE_KEYS = ["due", "scheduled", "start", "created"];

export interface InlineDates {
	due?: string;
	scheduled?: string;
	start?: string;
	created?: string;
}

/** 把 2024/09/25、2024.09.25 归一成 2024-09-25；非标准格式原样返回。 */
export function normalizeDate(s: string): string {
	const m = /^(\d{4})[-/.](\d{2})[-/.](\d{2})$/.exec(s.trim());
	return m ? `${m[1]}-${m[2]}-${m[3]}` : s;
}

/**
 * Dataview 风格内联属性：`[key:: YYYY-MM-DD]`（也兼容 `/`、`.` 分隔符）。
 * key 可含中文（如 `[日期:: 2024-09-10]`），不区分大小写。
 */
const INLINE_DATE_RE = /\[([^\[\]:]+)::\s*(\d{4}[-/.]\d{2}[-/.]\d{2})\]/g;

/**
 * 解析一段文本里的内联日期属性。同一 key 多次出现只取第一个。
 * 只认 `keys` 列表内的属性名（顺序无关，调用方按 keys 顺序取优先级），其余 `::` 一律忽略，
 * 因此不会把非任务段落里的 `[created::]` 之类误扫进来（本函数只在任务行触发）。
 */
export function parseInlineDates(
	text: string,
	keys: readonly string[] = DEFAULT_INLINE_DATE_KEYS,
): InlineDates {
	const out: Record<string, string> = {};
	const re = new RegExp(INLINE_DATE_RE.source, "g");
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		const key = m[1].trim().toLowerCase();
		const date = normalizeDate(m[2]);
		if (keys.some((k) => k.trim().toLowerCase() === key) && !(key in out)) {
			out[key] = date;
		}
	}
	return out as InlineDates;
}

/**
 * 从任务行向下扫描，解析其间的内联日期。
 * 终止条件：遇到空行（块边界），或遇到「下一个顶层任务行」——
 * 后者避免把同块内后面任务的 `[created::]` 等错配给当前任务。
 */
const TOP_TASK_RE = /^[-*+]\s*\[[ xX]\]/;
export function inlineDatesBelow(
	content: string,
	line: number,
	keys: readonly string[] = DEFAULT_INLINE_DATE_KEYS,
): InlineDates {
	const lines = content.split("\n");
	let text = "";
	for (let j = line; j < lines.length; j++) {
		const cur = lines[j];
		if (cur.trim() === "") break;
		if (j > line && TOP_TASK_RE.test(cur)) break; // 下一个顶层任务行：停止，防错配
		text += cur + "\n";
	}
	return parseInlineDates(text, keys);
}

/**
 * 主分组日期：按 `keys` 顺序取第一个命中的属性（keys 即优先级）；
 * 都没有则用 `fallback`（Tasks 插件的 `📅` 到期日）兜底。
 * 返回日期与来源 key（透明标注：到期 / 计划 / 开始 / 创建 / 📅 / 自定义 key）。
 */
export function primaryDate(
	d: InlineDates,
	fallback?: string,
	keys: readonly string[] = DEFAULT_INLINE_DATE_KEYS,
): { date?: string; source?: string } {
	const rec = d as Record<string, string>;
	for (const k of keys) {
		const key = k.trim().toLowerCase();
		if (rec[key]) return { date: rec[key], source: k };
	}
	if (fallback) return { date: fallback, source: "📅" };
	return {};
}

/** 来源 key → 中文标签（展示用）。未知 key 直接回显原词（如自定义「日期」）。 */
export function dateSourceLabel(source?: string): string {
	switch (source) {
		case "due":
			return "到期";
		case "scheduled":
		case "plan":
			return "计划";
		case "start":
			return "开始";
		case "created":
			return "创建";
		case "📅":
			return "到期";
		default:
			return source ?? "";
	}
}

export interface BlockInfo {
	/** 当前块全文（任务行所在、空行定界）。 */
	block: string;
	/** 上方最近标题文本（不含 # 号），无则 undefined。 */
	heading?: string;
}

/**
 * 从某行向上下扩展到空行边界，得到「当前块」文本；并取上方最近的标题作为上下文。
 * line 越界或为负时返回空块。标题只在紧邻块上方（不被空行隔开）时才被捕获。
 */
export function extractBlock(content: string, line: number): BlockInfo {
	const lines = content.split("\n");
	if (line < 0 || line >= lines.length) return { block: "" };

	let start = line;
	while (start - 1 >= 0 && lines[start - 1].trim() !== "") start--;
	let end = line;
	while (end + 1 < lines.length && lines[end + 1].trim() !== "") end++;

	let heading: string | undefined;
	// 注意：`start` 的上一行按定义就是空行（块边界），所以这里**不能**遇空行就 break，
	// 否则 heading 永远是 undefined（2026-12-07 实测：任务中心「上方标题」一栏从来没显示过）。
	// 正确做法：跳过空行继续往上找第一个标题；撞到 frontmatter 起点即停。
	for (let i = start - 1; i >= 0; i--) {
		const t = lines[i].trim();
		if (t === "") continue;
		if (i === 0 && t === "---") break;
		const h = /^(#{1,6})\s+(.*)$/.exec(t);
		if (h) {
			heading = h[2].trim();
			break;
		}
	}

	return { block: lines.slice(start, end + 1).join("\n"), heading };
}
