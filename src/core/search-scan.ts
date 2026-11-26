// 全文扫描器（2026-09-21 基准实测后的最终方案）
// ------------------------------------------------------------------
// 实测结论（见 src/__tests__/search-scan-bench.test.ts）：
//   · 原生 indexOf/includes 吞吐 ≈ **780 MB/s** → 用户真实库 83.6MB **全量扫描仅约 0.11 秒**
//   · 全量 bigram 倒排外推 ≈ **5 GB**（5× 增长 25 GB）→ 不可行
//   · 每篇 1024 位的 bigram 指纹填充率 **100%** → 剪枝完全无效（30KB 笔记有上万个不同 bigram）
// ⇒ **不建倒排、不建指纹**：直接读正文 + 原生扫描。
//   真正的成本是"**把正文读进内存**"（磁盘 IO + 常驻内存），所以本模块的核心变成
//   **内容 LRU 缓存 + 按 mtime 增量失效**，而不是任何索引结构。
//
// 关键约束：**绝不逐字展开成数组**（`backends/diff.ts` tokenize 的 RangeError 教训）。

/** 关键词匹配模式：任一 / 全部 / 同段 / 同行 / 同章节。 */
export type MatchMode = "any" | "all" | "block" | "line" | "section";

/** 一次命中（供高亮与结果行使用）。 */
export interface HitSnippet {
	/** 命中位置前后的一段原文（已截取）。 */
	text: string;
	/** text 内命中词的起始下标（相对 text，非全文）。 */
	hitStart: number;
	hitLength: number;
}

/** 归一化：小写（中英文混排一致）。 */
function normalize(s: string): string {
	return s.toLowerCase();
}

/** 把查询拆成词（空格分隔；引号内视为一个整体短语）。 */
export function splitTerms(query: string): string[] {
	const out: string[] = [];
	const re = /"([^"]*)"|(\S+)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(query)) !== null) {
		const term = (m[1] ?? m[2] ?? "").trim();
		if (term) out.push(term);
	}
	return out;
}

/** 切分为"段"（Markdown 段落 = 空行分隔的文本块）。 */
export function toBlocks(content: string): string[] {
	return content.split(/\n\s*\n/);
}

/** 切分为"章节"（Markdown 标题行开始，到下一个标题行为止；含标题行本身）。 */
export function toSections(content: string): string[] {
	const out: string[] = [];
	let cur: string[] = [];
	for (const ln of content.split("\n")) {
		if (/^\s{0,3}#{1,6}\s/.test(ln)) {
			if (cur.length) out.push(cur.join("\n"));
			cur = [ln];
		} else {
			cur.push(ln);
		}
	}
	if (cur.length) out.push(cur.join("\n"));
	return out;
}

/**
 * 判定正文是否命中查询。
 * - any：含任一词
 * - all：含全部词（等价 AND）
 * - block：全部词出现在**同一段落**（空行分隔）
 * - line：全部词出现在**同一行**
 */
/**
 * 大小写敏感判定：只有查询里含**英文字母**时才需要整篇转小写。
 * 中文/数字/标点没有大小写，此时**跳过 content.toLowerCase()**——
 * 这一步曾对每篇都做，1481 篇 × 30KB ≈ 44MB 临时字符串分配，是 20s 的主要嫌疑之一。
 */
function needsCaseFold(terms: string[]): boolean {
	for (const t of terms) {
		if (/[A-Za-z]/.test(t)) return true;
	}
	return false;
}

export function matchQuery(content: string, terms: string[], mode: MatchMode): boolean {
	if (!terms.length) return false;
	const fold = needsCaseFold(terms);
	const text = fold ? content.toLowerCase() : content;
	const useTerms = fold ? terms.map((t) => t.toLowerCase()) : terms;

	if (mode === "any") return useTerms.some((t) => text.includes(t));
	if (mode === "all") return useTerms.every((t) => text.includes(t));

	// block / line / section：先按作用域切片，再要求每个切片内**全部**命中
	// （切片只在需要时才做，避免"任一/全部"模式下的无谓分配）
	const chunks =
		mode === "line" ? content.split("\n") :
		mode === "section" ? toSections(content) :
		toBlocks(content);
	for (const chunk of chunks) {
		const c = fold ? chunk.toLowerCase() : chunk;
		if (useTerms.every((t) => c.includes(t))) return true;
	}
	return false;
}

/**
 * 抽取命中片段（供结果行高亮）。返回最多 limit 条。
 * ★ 每词至少展示 1 段：用轮询（round-robin）从各词依次取首个命中，避免"第一个词出现多次就吃满名额、
 * 其它词的命中永远不展示"的信息缺失。命中处前后各取 radius 个字符。
 */
/**
 * 统计一篇正文里所有关键词出现的**总次数**（大小写不敏感，非重叠计数）。
 * 用途：按文件聚合时在分组头显示「文件内命中次数」（对齐 Obsidian 搜索结果的文件计数）。
 * 成本：1~N 次 indexOf 扫描（相对读盘可忽略）；**不用正则**，避免长文回溯。
 */
export function countHits(content: string, terms: string[]): number {
	if (!content || !terms.length) return 0;
	const fold = needsCaseFold(terms);
	const text = fold ? content.toLowerCase() : content;
	let n = 0;
	for (const raw of terms) {
		const needle = fold ? raw.toLowerCase() : raw;
		if (!needle) continue;
		let i = text.indexOf(needle);
		while (i >= 0) {
			n++;
			i = text.indexOf(needle, i + needle.length);
		}
	}
	return n;
}

export function findSnippets(
	content: string,
	terms: string[],
	limit = 2,
	radius = 90,
): HitSnippet[] {
	const out: HitSnippet[] = [];
	if (!terms.length || !content) return out;
	const fold = needsCaseFold(terms);
	const text = fold ? content.toLowerCase() : content;
	const termList = terms.map((raw) => ({ term: fold ? raw.toLowerCase() : raw, cur: 0, done: false }));
	let ri = 0;
	while (out.length < limit && termList.some((t) => !t.done)) {
		const t = termList[ri % termList.length];
		ri++;
		if (t.done || !t.term) continue;
		const at = text.indexOf(t.term, t.cur);
		if (at === -1) {
			t.done = true;
			continue;
		}
		const start = Math.max(0, at - radius);
		const end = Math.min(content.length, at + t.term.length + radius);
		out.push({
			text: content.slice(start, end),
			hitStart: at - start,
			hitLength: t.term.length,
		});
		t.cur = at + t.term.length;
	}
	return out;
}

/** 关键词布尔分组：必须全部包含 / 任一包含 / 排除。空组 = 无约束。 */
export interface KeywordGroups {
	all: string[];
	any: string[];
	none: string[];
}

/**
 * 判定正文是否命中布尔分组。
 * - all（AND）：必须全部包含，且受 mode（同段/同行/全部/任一）约束；
 * - any（OR）：至少包含其一（与 all 是 AND 关系，不谈同段）；
 * - none（NOT）：一个都不能包含，且**永远最后按 AND 剔除、不参与 OR**（见报告 §4.13 / Q14）。
 * 三组皆空（只有筛选）→ 返回 true，交由"只筛不搜"逻辑处理。
 */
export function matchGroups(content: string, g: KeywordGroups, mode: MatchMode): boolean {
	const all = g.all.filter(Boolean);
	const any = g.any.filter(Boolean);
	const none = g.none.filter(Boolean);
	if (all.length && !matchQuery(content, all, mode)) return false;
	if (any.length) {
		const fold = needsCaseFold(any);
		const text = fold ? content.toLowerCase() : content;
		const terms = fold ? any.map((t) => t.toLowerCase()) : any;
		if (!terms.some((t) => text.includes(t))) return false;
	}
	if (none.length) {
		const fold = needsCaseFold(none);
		const text = fold ? content.toLowerCase() : content;
		const terms = fold ? none.map((t) => t.toLowerCase()) : none;
		if (terms.some((t) => text.includes(t))) return false;
	}
	return true;
}

/**
 * 把「关键词布尔分组 + 匹配模式」翻译成人话（**搜索含义说明**）。
 * 布尔式检索最容易出的问题是"结果为空时，用户分不清是没数据、还是语法被理解成了别的意思"，
 * 因此这一行常驻显示，让用户随时确认"我写的 = 引擎理解的"。
 */
export function describeGroups(g: KeywordGroups, mode: MatchMode): string {
	const label = (t: string) => (/\s/.test(t) ? `短语「${t}」` : `「${t}」`);
	const list = (ts: string[]) => ts.map(label).join("、");
	const parts: string[] = [];
	if (g.all.length) {
		const terms = list(g.all);
		if (mode === "any") parts.push(`包含 ${terms} 中任意一个即可`);
		else if (mode === "block") parts.push(`${terms} 需出现在同一段落`);
		else if (mode === "line") parts.push(`${terms} 需出现在同一行`);
		else if (mode === "section") parts.push(`${terms} 需出现在同一章节`);
		else parts.push(`必须同时包含 ${terms}`);
	}
	if (g.any.length) parts.push(`任一包含 ${list(g.any)}`);
	if (g.none.length) parts.push(`且排除 ${list(g.none)}`);
	if (!parts.length) return "还没有输入关键词。";
	return parts.join("，");
}

/** 兼容旧调用：仅有「必须包含」一组时仍是原语义。 */
export function describeQuery(terms: string[], mode: MatchMode): string {
	return describeGroups({ all: terms, any: [], none: [] }, mode);
}

/** HTML 转义（防笔记正文里的 `<` / `&` 破坏 DOM —— 等同注入）。 */
export function escapeHtml(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * 生成带高亮的 HTML 片段。
 * ★ 安全铁律：**先转义、再插 `<mark>`**，顺序不可颠倒——
 *   否则笔记正文里的 `<script>` 会变成真实节点。
 *
 * ★ 2026-11-16 修：多词必须**一次替换**（合并成一条交替正则），不能串行 `for` 逐个 replace。
 *   串行时后一个词会扫到前一个词刚插进去的标签文本 `<mark class="vc-search-hit">` ——
 *   查询里只要出现 `mark` / `class` / `hit` / 单字母 `a` 这类 ASCII 词段，就会插出
 *   `<<mark …>mark</mark> class=…` 这种坏 HTML，摘要区出现乱码；重复词还会套出嵌套 `<mark>`。
 */
export function highlightHtml(text: string, terms: string[]): string {
	const escaped = escapeHtml(text);
	// 转义 + 去空 + 去重（大小写不敏感），长词优先：避免短词先把长词的一部分吃掉
	const pats = Array.from(
		new Map(
			(terms || [])
				.map((t) => escapeHtml(t).trim())
				.filter(Boolean)
				.map((t) => [t.toLowerCase(), t] as const),
		).values(),
	).sort((a, b) => b.length - a.length);
	if (!pats.length) return escaped;
	const re = new RegExp(pats.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gi");
	return escaped.replace(re, (m) => `<mark class="vc-search-hit">${m}</mark>`);
}

/**
 * 正文 LRU 缓存：键 = path，值 = { mtime, content }。
 * - mtime 变化即视为失效（实现**增量**：只重读真正变过的文件）；
 * - 容量上限按**总字符数**控制（避免大笔记把内存吃光）。
 */
export class ContentCache {
	private map = new Map<string, { mtime: number; content: string }>();
	private chars = 0;

	constructor(private readonly maxChars: number = 120_000_000) {}

	get(path: string, mtime: number): string | null {
		const hit = this.map.get(path);
		if (!hit) return null;
		if (hit.mtime !== mtime) {
			// 内容已变：丢弃旧值（下次重新读）
			this.chars -= hit.content.length;
			this.map.delete(path);
			return null;
		}
		// LRU：命中后移到最新
		this.map.delete(path);
		this.map.set(path, hit);
		return hit.content;
	}

	set(path: string, mtime: number, content: string): void {
		const old = this.map.get(path);
		if (old) this.chars -= old.content.length;
		this.map.set(path, { mtime, content });
		this.chars += content.length;
		// 超限时淘汰最久未访问的
		while (this.chars > this.maxChars && this.map.size > 1) {
			const oldestKey = this.map.keys().next().value;
			if (oldestKey === undefined) break;
			const v = this.map.get(oldestKey)!;
			this.chars -= v.content.length;
			this.map.delete(oldestKey);
		}
	}

	invalidate(path: string): void {
		const v = this.map.get(path);
		if (v) {
			this.chars -= v.content.length;
			this.map.delete(path);
		}
	}

	get size(): number {
		return this.map.size;
	}

	get cachedChars(): number {
		return this.chars;
	}

	/** 导出全部条目（供**落盘持久化**用）。 */
	entries(): Array<{ path: string; mtime: number; content: string }> {
		const out: Array<{ path: string; mtime: number; content: string }> = [];
		for (const [path, v] of this.map) {
			out.push({ path, mtime: v.mtime, content: v.content });
		}
		return out;
	}

	clear(): void {
		this.map.clear();
		this.chars = 0;
	}
}
