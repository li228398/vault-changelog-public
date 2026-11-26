// 文档标记（<u>…</u> 划线 / ~~…~~ 删除线）：**仅当前文档内**值得注意 / 待定删的内容。
// 定位区分（重要，勿与高亮块插件混淆）：
//   - 高亮块 obsidian-highlight-blocks：全库级、重要的内容（callout + 锚点，跨文件聚合）
//   - 本标记：文档级、随手标一下「这段在本文里值得注意 / 待删」——不进全库索引
// 因此提取只扫纯文本、不建索引、不落盘，也不参与跨文件统计。

/** 一处标记 */
export interface UnderlineItem {
	/** 标记包裹的纯文本（不含 <u> / ~~ 标签） */
	text: string;
	/** 起始字符下标（含标记） */
	from: number;
	/** 结束字符下标（含标记） */
	to: number;
	/** 所在行号（1 起，用于跳转） */
	line: number;
	/** 标记类型：u=下划线，strike=删除线 */
	kind: "u" | "strike";
}

/**
 * 把「不该被识别为标记」的区域（代码块 / 行内代码 / 展示数学块 $$…$$）里的字符
 * 替换成空格，返回与原文**等长**的安全串。这样标记的正则不会在屏蔽区内找到 opener，
 * 也不会跨屏蔽区「桥接」（例如数学块里残留的 ~~ 不会和外面的 ~~ 配对）。
 * 行号 / from / to 仍按原文字符索引计算（长度不变，所以索引对齐）。
 */
function maskContent(content: string): string {
	const masked = new Array<boolean>(content.length).fill(false);
	const lines = content.split("\n");
	let idx = 0;
	let inFence = false;
	for (const line of lines) {
		if (/^\s*(```|~~~)/.test(line)) {
			inFence = !inFence;
			for (let i = 0; i < line.length; i++) masked[idx + i] = true;
		} else if (inFence) {
			for (let i = 0; i < line.length; i++) masked[idx + i] = true;
		}
		idx += line.length + 1;
	}
	// 展示数学块 $$…$$（可能跨行）
	const math = /\$\$([\s\S]*?)\$\$/g;
	let m: RegExpExecArray | null;
	while ((m = math.exec(content)) !== null) {
		for (let i = m.index; i < m.index + m[0].length; i++) masked[i] = true;
	}
	// 行内代码（只处理非围栏区）
	const inline = /`[^`\n]*`/g;
	while ((m = inline.exec(content)) !== null) {
		let allCode = true;
		for (let i = m.index; i < m.index + m[0].length; i++) {
			if (!masked[i]) {
				allCode = false;
				break;
			}
		}
		if (allCode) continue;
		for (let i = m.index; i < m.index + m[0].length; i++) masked[i] = true;
	}
	// 屏蔽区字符替换为空格（不是删除，保证等长、索引对齐）
	let out = "";
	for (let i = 0; i < content.length; i++) out += masked[i] ? " " : content[i];
	return out;
}

/** 转义正则元字符（让 <u> / </u> / ~~ 等可作为字面量匹配）。 */
function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 通用提取：按 open/close 标签抓标记。屏蔽区已被替换为空格，不会误匹配 / 桥接。 */
function extractByTag(
	content: string,
	open: string,
	close: string,
	kind: "u" | "strike",
): UnderlineItem[] {
	if (!content) return [];
	const safe = maskContent(content);
	const out: UnderlineItem[] = [];
	const re = new RegExp(escapeRe(open) + "([\\s\\S]*?)" + escapeRe(close), "g");
	let m: RegExpExecArray | null;
	while ((m = re.exec(safe)) !== null) {
		out.push({
			text: m[1],
			from: m.index,
			to: m.index + m[0].length,
			line: content.slice(0, m.index).split("\n").length,
			kind,
		});
	}
	return out;
}

/** 提取文档里的全部下划线（跳过代码块 / 行内代码 / 数学块）。 */
export function extractUnderlines(content: string): UnderlineItem[] {
	return extractByTag(content, "<u>", "</u>", "u");
}

/** 提取文档里的全部删除线（跳过代码块 / 行内代码 / 数学块）。 */
export function extractStrikethroughs(content: string): UnderlineItem[] {
	return extractByTag(content, "~~", "~~", "strike");
}

/** 提取全部标记（下划线 + 删除线），按出现顺序排序，供侧栏「全部」模式与移除操作使用。 */
export function extractMarkup(content: string): UnderlineItem[] {
	return [...extractUnderlines(content), ...extractStrikethroughs(content)].sort(
		(a, b) => a.from - b.from,
	);
}

/** 标记的「字数」：去掉空白后的字符数（中英混排按字符计，稳定且不依赖分词）。 */
export function underlineCharCount(text: string): number {
	return text.replace(/\s+/g, "").length;
}

/**
 * 切换选中文本的下划线：已整段被 <u> 包裹 → 去掉；否则加上。
 * 用 toggle 而非「再加一层」，避免重复嵌套 <u><u>…</u></u>。
 */
export function toggleUnderlineText(selected: string): string {
	const t = selected.trim();
	if (t.startsWith("<u>") && t.endsWith("</u>")) {
		return t.slice(3, -4);
	}
	return `<u>${selected}</u>`;
}

/** 切换选中文本的删除线：已整段被 ~~ 包裹 → 去掉；否则加上（防嵌套）。 */
export function toggleStrikethroughText(selected: string): string {
	const t = selected.trim();
	if (t.startsWith("~~") && t.endsWith("~~")) {
		return t.slice(2, -2);
	}
	return `~~${selected}~~`;
}

/** 顶格标题行 `# …`（缩进 4 空格以上按代码块算，故只放行 0–3 空格）。 */
const HEADING_LINE_RE = /^ {0,3}(#{1,6})\s+(.*?)\s*$/;

/**
 * 命中判定：文档位置 pos 落在哪一处标记区间内（划线 `<u>` 与删除线 `~~` 都算，
 * **并含标记符号本身** —— 点在标签上也该算：用户点的是那条线，不会刻意避开关闭标签）。
 * 返回 null 表示这里没有标记。
 */
export function markupAt(content: string, pos: number): UnderlineItem | null {
	return extractMarkup(content).find((x) => pos >= x.from && pos <= x.to) ?? null;
}

/**
 * 把落在标记区间内（含标签）的光标**退到区间外**，返回新位置；已经在外面则返回 null（不动它）。
 *
 * 为什么需要（2026-10-06 用户实测：点划线后源码 `<u>` 仍露着，桌面端同样如此）：
 * Obsidian 的 Live Preview 会把「**光标当前所在那一行**」的行内 HTML 摊开成源码，
 * 而这与"是否点击"无关 —— 用户点进来读过之后光标就留在 `<u>` 区间里，源码便一直露着。
 * `mousedown` 里的 `preventDefault` 只能阻止"新的落点"，阻止不了"光标本来就在里面"。
 * 所以弹出动作条时把光标退到 `</u>` 之后：源码收起，且**退成折叠光标**（不留下跨标签的选区，
 * 否则用户随手一打字就会把 `<u>` 标签替换掉）。
 */
export function escapeCursorFromMarkup(head: number, from: number, to: number): number | null {
	if (!Number.isFinite(head) || !Number.isFinite(from) || !Number.isFinite(to)) return null;
	return head >= from && head <= to ? to : null;
}

/**
 * 「引用复制」要的大纲名称：标记**所在行及其上方**最近的一个标题，去掉 `#` 与结尾闭合 `#`。
 *
 * 用来给引用文本补上下文（用户 2026-10-06：「引用也是复制，但可以获取大纲文章信息，
 * 也就是大纲名称加上划线内容」）。判定走 maskContent 的屏蔽结果 —— 代码块里的 `#`
 * 不是大纲标题，别把示例代码当大纲名。
 */
export function nearestHeading(content: string, line: number): string | undefined {
	if (!content) return undefined;
	const lines = maskContent(content).split("\n");
	const start = Math.min(Math.max(line, 1), lines.length) - 1;
	for (let i = start; i >= 0; i--) {
		const m = HEADING_LINE_RE.exec(lines[i]);
		if (!m) continue;
		const text = m[2].replace(/\s*#+\s*$/, "").trim();
		if (text) return text;
	}
	return undefined;
}

/**
 * 去掉一处标记的标签、保留内文（划线去 `<u></u>`，删除线去 `~~`）。
 *
 * 传进来的下标可能是**旧快照**（菜单弹出后文档又被改过）：这时取到的片段上没有标签，
 * 返回 null —— 宁可不动，不可改错。
 */
export function removeMarkupAt(content: string, item: UnderlineItem): string | null {
	if (item.from < 0 || item.to > content.length || item.to <= item.from) return null;
	const raw = content.slice(item.from, item.to);
	const inner =
		item.kind === "strike"
			? raw.replace(/^~~/, "").replace(/~~$/, "")
			: raw.replace(/^<u>/, "").replace(/<\/u>$/, "");
	if (inner === raw) return null;
	return content.slice(0, item.from) + inner + content.slice(item.to);
}

/** 批量移除的结果：新正文 + 成功 / 落空条数。 */
export interface RemoveManyResult {
	/** 去掉标记后的正文；一条都没命中时等于原文。 */
	content: string;
	/** 真正去掉标记的处数。 */
	removed: number;
	/** 对不上号的处数（列表是旧快照 / 用户刚改过正文）。 */
	missing: number;
}

/**
 * 批量移除标记（只去标签、保留文字），一次算出新正文。
 *
 * 与 `removeMarkupAt` 同一口径：**传进来的 targets 是列表快照**，必须先在
 * `content` 重新提取的结果里按「类型 + 文字 + 行号」对上号（行号对不上再放宽到类型 + 文字），
 * 对不上的记为 missing、绝不动正文 —— 宁可少改，不可改错。
 *
 * 命中项按 `from` **从后往前**替换，前面标记的下标不受后面改动影响。
 */
export function removeMarkupMany(
	content: string,
	targets: UnderlineItem[],
): RemoveManyResult {
	const fresh = extractMarkup(content);
	const used = new Set<UnderlineItem>();
	const hits: UnderlineItem[] = [];
	let missing = 0;
	for (const t of targets) {
		const cand =
			fresh.find(
				(x) => !used.has(x) && x.kind === t.kind && x.text === t.text && x.line === t.line,
			) ?? fresh.find((x) => !used.has(x) && x.kind === t.kind && x.text === t.text);
		if (!cand) {
			missing++;
			continue;
		}
		used.add(cand);
		hits.push(cand);
	}
	hits.sort((a, b) => b.from - a.from);
	let out = content;
	let removed = 0;
	for (const h of hits) {
		const next = removeMarkupAt(out, h);
		if (next == null) {
			missing++;
			continue;
		}
		out = next;
		removed++;
	}
	return { content: out, removed, missing };
}

/**
 * 引用复制的文本：大纲名称 + 划线内容（大纲名**不带** `#`）。
 * 找不到标题就用文件名兜底 —— 参照古籍 App 的引用复制，不该出现"第一行是空的"。
 */
export function buildQuoteText(
	heading: string | undefined,
	text: string,
	fallbackName = "",
): string {
	const name = (heading ?? "").trim() || fallbackName.trim();
	const body = text.trim();
	return name ? `${name}\n${body}` : body;
}
