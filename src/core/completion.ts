// 智能自动补全的**纯逻辑**：分词 / 匹配打分 / 抑制判定 / 排序。
// 这里刻意不 import obsidian —— 全部是可单测的纯函数，UI 与 provider 只负责喂数据。
// 设计依据见：文档储存/2026-09-29/智能自动补全-方案报告.md
//
// 中文要点：中文没有空格分词，照搬「按空格切词 + 前缀匹配」会退化成整句匹配。
// 故英文按词边界切、中文按 2-gram（bigram）建倒排，匹配时按 bigram 覆盖率打分。

import type { CompletionScopeId } from "../settings";
import { swallow } from './/swallow'

export interface CompletionCandidate {
	/** 实际插入的文本 */
	text: string;
	/** 显示的文本（词典场景可与插入文本不同） */
	display?: string;
	/** 右侧说明（如「本文件出现 3 次」） */
	desc?: string;
	scope: CompletionScopeId;
	/** provider 先验分 0~1（如出现频次归一化） */
	prior?: number;
	/** P1 语义权重 0~1 */
	semantic?: number;
	/** P5 历史权重 0~1 */
	history?: number;
	/** P1 新鲜度 0~1 */
	freshness?: number;
}

export interface RankedCandidate extends CompletionCandidate {
	score: number;
	/** 同一个文本可能来自多个范围（合并后保留全部来源） */
	scopes: CompletionScopeId[];
	/** 占位条目：只用于显示「没有匹配的块」这类提示，不可插入 */
	none?: boolean;
	/**
	 * 行级块引用候选：只有「目标文件 + 行号」，**还没有块 id**。
	 * 选中时才去给目标补 id（写回目标笔记），所以此时 text 还没定 ——
	 * 这正是"任意一段话都能被 @ 搜到"的关键：候选来源是全库每一行，而不是已有锚点的块。
	 */
	blockLine?: { path: string; lineNo: number; text?: string };
}

const WORD_RE = /[A-Za-z0-9_]+/g;
const CJK_RE = /[㐀-䶿一-鿿豈-﫿]+/g;

/**
 * 中英混排分词：英文/数字按词边界整词，中文按 bigram 切分。
 * 例："我在用 Obsidian 做知识管理" → ["obsidian", "我在", "在用", "用做", "做知", "知识", "识管", "管理"]
 */
export function tokenize(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(WORD_RE)) out.push(m[0].toLowerCase());
	for (const m of text.matchAll(CJK_RE)) {
		const run = m[0];
		if (run.length === 1) {
			out.push(run);
			continue;
		}
		for (let i = 0; i + 2 <= run.length; i++) out.push(run.slice(i, i + 2));
	}
	return out;
}

/**
 * 匹配打分 0~1：0.5×前缀命中 + 0.3×bigram 覆盖率 + 0.2×位置靠前程度。
 * 低于阈值（默认 0.35）的候选由 rank() 直接丢弃，避免「沾边就推荐」。
 */
export function matchScore(query: string, candidate: string): number {
	const q = (query ?? "").trim().toLowerCase();
	const c = (candidate ?? "").toLowerCase();
	if (!q || !c) return 0;
	const idx = c.indexOf(q);
	const prefixHit = idx === 0 ? 1 : 0;
	const position = idx >= 0 ? 1 - Math.min(1, idx / Math.max(1, c.length)) : 0;

	const qt = tokenize(q);
	let coverage = 0;
	if (qt.length) {
		const set = new Set(tokenize(c));
		let hit = 0;
		for (const t of qt) if (set.has(t)) hit++;
		coverage = hit / qt.length;
	} else {
		coverage = idx >= 0 ? 1 : 0;
	}
	return 0.5 * prefixHit + 0.3 * coverage + 0.2 * position;
}

/**
 * 自然序（数字感知）比较：把字符串切成「数字段 / 非数字段」交替，数字段按**数值**比。
 *
 * 为什么需要（2026-10-31）：`matchScore` 只看「是否前缀 + bigram 覆盖 + 位置」，
 * 输入「1」时「1城市…」与「10法规…」的这三项几乎一模一样 → 同分 → 排序退化成
 * 扫描顺序，用户看到的就是"先出 10/11/12"。自然序用来做**同分决胜**，
 * 与 `ui/folder-suggest` 的 scoreOf 里那条「序号后接非数字优先」是同一诉求。
 *
 * @returns -1 / 0 / 1（可直接当 comparator）
 */
export function naturalCompare(a: string, b: string): number {
	const re = /(\d+)|(\D+)/g;
	const pa = (a ?? "").match(re) ?? [];
	const pb = (b ?? "").match(re) ?? [];
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const x = pa[i] ?? "";
		const y = pb[i] ?? "";
		if (x === y) continue;
		const xNum = /^\d+$/.test(x);
		const yNum = /^\d+$/.test(y);
		if (xNum && yNum) return Number(x) - Number(y);
		// 数字段整体排在文字段之前（"第1章" vs "第一章" 这类不常见，但要有个确定顺序）
		if (xNum !== yNum) return xNum ? -1 : 1;
		return x.localeCompare(y, "zh");
	}
	return 0;
}

/**
 * 判定光标是否落在代码块 / 公式块内（含行内代码）。
 * 只看光标之前的行，避免与尚未输入的内容混淆。
 */
export function detectFence(
	lines: string[],
	cursorLine: number,
	cursorCh: number,
): { code: boolean; math: boolean } {
	// 围栏按**类型分开计数**（2026-12-07）：混用 ``` 与 ~~~ 时，奇偶合并会把
	// 「``` 开、~~~ 关」数成 2 → 判定「不在代码块内」，补全就弹进代码里了。
	let fenceTick = 0;
	let fenceTilde = 0;
	let math = 0;
	for (let i = 0; i <= cursorLine; i++) {
		const line = lines[i] ?? "";
		if (i === cursorLine) continue; // 当前行不完整，不参与围栏配对
		if (/^\s*```/.test(line)) fenceTick++;
		else if (/^\s*~~~/.test(line)) fenceTilde++;
		if (/^\s*\$\$/.test(line)) math++;
	}
	// 行内代码：光标前的反引号为奇数
	const before = (lines[cursorLine] ?? "").slice(0, cursorCh);
	const ticks = (before.match(/`/g) ?? []).length;
	return {
		code: fenceTick % 2 === 1 || fenceTilde % 2 === 1 || ticks % 2 === 1,
		math: math % 2 === 1,
	};
}

export interface PrefixTrigger {
	mode: "semantic" | "blockRef";
	/** 前缀之后到光标之间的文本（不含空白，最长 maxLen） */
	query: string;
	/** 前缀起始列 = 替换区间起点（前缀本身会被一起替换掉） */
	start: number;
}

/**
 * 前缀触发判定（`@` 块引用 / `/` 语义）：以**前缀所在位置**定位，而不是以"当前词"定位。
 *
 * 为什么不能按"当前词"判定（2026-10-12 修正，抄 a-outline）：
 * 查询里一旦出现空格或标点，词边界就断了 → "前缀紧邻词首"不再成立 →
 * 模式悄悄掉回普通词补全，用户明明在搜块，却看到一堆不相干的词候选。
 * 改成"前缀 + 其后最长 N 个非空白字符"后，含空格时是**安静地不弹**，不会串台。
 *
 * 另外两条防误触（同 a-outline）：
 *  · 连续两个前缀（`@@`）不触发；
 *  · 前缀前是邮箱字符集、且后面已出现英文句点 → 当作正在写邮箱，不触发。
 */
export function matchPrefixTrigger(
	before: string,
	prefixes: { semantic: string; blockRef: string },
	maxLen = 40,
): PrefixTrigger | null {
	let best: PrefixTrigger | null = null;
	const tryOne = (p: string, mode: "semantic" | "blockRef"): void => {
		if (!p) return;
		const idx = before.lastIndexOf(p);
		if (idx < 0) return;
		const query = before.slice(idx + p.length);
		if (query.length > maxLen) return;
		if (/\s/.test(query)) return; // 含空白：安静地不弹（a-outline 同口径）
		if (query.includes(p)) return;
		const prev = idx > 0 ? before[idx - 1] : "";
		// 连续两个前缀（`@@` / `:::`）不触发
		if (idx >= p.length && before.startsWith(p, idx - p.length)) return;
		// 前缀紧跟字母/数字/下划线 → 多半是日期（2026/）、路径（path/to）或英文词，不当前缀
		if (/[A-Za-z0-9_]/.test(prev)) return;
		// 正在写邮箱：`xx@` 后面已出现英文句点（域名）
		if (/[._%+-]/.test(prev) && query.includes(".")) return;
		if (!best || idx > best.start) best = { mode, query, start: idx };
	};
	tryOne((prefixes.semantic ?? "").trim(), "semantic");
	tryOne((prefixes.blockRef ?? "").trim(), "blockRef");
	return best;
}

export interface SuppressOptions {
	minChars: number;
	suppressDuringIme: boolean;
	suppressInCodeBlock: boolean;
	suppressInMath: boolean;
	suppressLinePrefixes: string[];
	suppressLinePatterns: RegExp[];
}

export interface SuppressContext {
	/** 从 cursorLine 往前若干行（不需要全文） */
	lines: string[];
	/** cursorLine 在 lines 里的下标 */
	line: number;
	ch: number;
	query: string;
	imeOn: boolean;
	opts: SuppressOptions;
}

/**
 * 抑制判定：**「不弹」优先于「弹」**。任一命中即不弹。
 * 顺序：输入法组字 → 代码块 → 公式 → 行首禁用字符 → 整行模式 → 字数不足。
 */
export function shouldSuppress(ctx: SuppressContext): boolean {
	const { opts } = ctx;
	if (opts.suppressDuringIme && ctx.imeOn) return true;
	const blk = detectFence(ctx.lines, ctx.line, ctx.ch);
	if (opts.suppressInCodeBlock && blk.code) return true;
	if (opts.suppressInMath && blk.math) return true;

	const line = ctx.lines[ctx.line] ?? "";
	const trimmed = line.trimStart();
	for (const p of opts.suppressLinePrefixes) {
		if (p && trimmed.startsWith(p)) return true;
	}
	for (const re of opts.suppressLinePatterns) {
		if (re.test(line)) return true;
	}
	if ((ctx.query ?? "").trim().length < opts.minChars) return true;
	return false;
}

export interface RankOptions {
	scopeWeights: Partial<Record<CompletionScopeId, number>>;
	minScore: number;
	maxSuggestions: number;
	fuzzy: boolean;
}

/**
 * 排序（方案 §5 五维权重）：
 * 0.40 文本匹配 + 0.20 语义 + 0.20 历史 + 0.10 新鲜度 + 0.10 范围权重（+0.05 provider 先验作同分决胜）。
 * P0 只有「匹配 + 范围权重 + 先验」在线，语义/历史/新鲜度随 P1/P5 接入后自动生效。
 */
export function rank(
	candidates: CompletionCandidate[],
	query: string,
	opts: RankOptions,
): RankedCandidate[] {
	const q = (query ?? "").trim();
	if (!q) return [];
	const out: RankedCandidate[] = [];
	for (const c of candidates) {
		const target = c.display ?? c.text;
		if (!target) continue;
		const m = matchScore(q, target);
		if (opts.fuzzy) {
			if (m < opts.minScore) continue;
		} else if (!target.toLowerCase().includes(q.toLowerCase())) {
			continue;
		}
		const w = opts.scopeWeights[c.scope] ?? 0.5;
		const score =
			0.4 * m +
			0.2 * (c.semantic ?? 0) +
			0.2 * (c.history ?? 0) +
			0.1 * (c.freshness ?? 0) +
			0.1 * w +
			0.05 * (c.prior ?? 0);
		out.push({ ...c, score, scopes: [c.scope] });
	}

	// 同文本多来源合并：分数取高，来源全部保留（UI 用徽标展示）
	const merged = new Map<string, RankedCandidate>();
	for (const c of out) {
		const key = (c.display ?? c.text).toLowerCase();
		const ex = merged.get(key);
		if (!ex) {
			merged.set(key, c);
			continue;
		}
		if (c.score > ex.score) {
			ex.score = c.score;
			ex.text = c.text;
			ex.desc = c.desc ?? ex.desc;
		}
		if (!ex.scopes.includes(c.scope)) ex.scopes.push(c.scope);
	}
	return [...merged.values()]
		.sort((a, b) => {
			const d = b.score - a.score;
			// 分数几乎相同 → 按自然序（数字感知）决胜：输入「1」时「1…」压过「10… / 11…」
			if (Math.abs(d) < 0.02) {
				return naturalCompare(a.display ?? a.text, b.display ?? b.text);
			}
			return d;
		})
		.slice(0, Math.max(1, opts.maxSuggestions));
}

export interface FrontMatterCtx {
	/** 光标是否位于 frontmatter 区块内（首行 --- 与结束 --- 之间） */
	inFrontMatter: boolean;
}

/**
 * 判定光标是否位于 frontmatter 区块内。
 * 只看文件开头：首行必须是 ---，且在之后 200 行内能找到结束的 ---。
 * 注意 YAML 列表项以 `- ` 开头，与「引用/列表」的行首抑制规则冲突，
 * 故调用方在 frontmatter 内应**关掉行首前缀抑制**（见 ui/completion-suggest）。
 */
export function detectFrontMatter(lines: string[], cursorLine: number): FrontMatterCtx {
	if (lines.length === 0) return { inFrontMatter: false };
	if ((lines[0] ?? "").trim() !== "---") return { inFrontMatter: false };
	const limit = Math.min(lines.length, 200);
	for (let i = 1; i < limit; i++) {
		if ((lines[i] ?? "").trim() !== "---") continue;
		// 找到结束围栏：光标必须严格落在两个 --- 之间
		return { inFrontMatter: cursorLine > 0 && cursorLine < i };
	}
	return { inFrontMatter: false };
}

/**
 * 解析 frontmatter 里的「键: 值」行：光标在冒号之后才算在补值。
 * **YAML 列表项**（`tags:` 下的 `  - 读书`）没有冒号，靠 prevLines 向上回溯最近的父键
 * 当作上下文键 —— 否则用户在写标签时会被弹一堆「全库键名」，而他其实要的是值。
 * 返回 null：既不是键值行、也不是可识别的列表项 → 调用方按「补键」或「不弹」处理。
 */

/** YAML 列表项 `- 值`（缩进可有可无）。 */
const FM_ITEM_RE = /^(\s*)-\s+/;

export interface FmValueCtx {
	key: string;
	/** 冒号后（跳过空格）到光标的文本，即正在输入的值 */
	query: string;
	/** 值的起始列（用于把候选替换到正确的位置） */
	valueStart: number;
}

/**
 * 解析 frontmatter 里的「键: 值」行：光标在冒号之后才算在补值。
 * 返回 null 表示这行还没写冒号（或光标在键那一侧）→ 应按「补键」处理。
 */
export function parseFmValueLine(
	line: string,
	ch: number,
	prevLines: string[] = [],
): FmValueCtx | null {
	const m = /^\s*([A-Za-z0-9_\-㐀-䶿一-鿿豈-﫿]+)\s*:/.exec(line);
	if (!m) {
		// YAML 列表项：补的是父键的值，值起点在 `- ` 之后
		const item = FM_ITEM_RE.exec(line);
		if (!item) return null;
		const key = findFmListKey(prevLines, item[1].length);
		if (!key) return null;
		const valueStart = item[0].length;
		return { key, query: line.slice(valueStart, ch), valueStart };
	}
	const colonIdx = line.indexOf(":", m[0].length - 1);
	if (colonIdx < 0) return null;
	if (ch <= colonIdx) return null; // 光标还在键这一侧
	let valueStart = colonIdx + 1;
	while (valueStart < line.length && (line[valueStart] === " " || line[valueStart] === "\t")) {
		valueStart++;
	}
	return { key: m[1], query: line.slice(valueStart, ch), valueStart };
}

/**
 * 从列表项往上找父键：只认缩进**严格更小**且冒号后为空的 `key:` 行；
 * 缩进一旦回退到别的行就停止（结构变了，再往上找会串到别的键）。
 */
function findFmListKey(prevLines: string[], indent: number): string | null {
	for (let i = prevLines.length - 1; i >= 0; i--) {
		const l = prevLines[i] ?? "";
		if (!l.trim()) continue;
		const lead = l.length - l.trimStart().length;
		if (lead >= indent) continue;
		const m = /^[\t ]*([A-Za-z0-9_\-㐀-䶿一-鿿豈-﫿]+)\s*:\s*$/.exec(l);
		if (m) return m[1];
		return null;
	}
	return null;
}

export interface DictEntry {
	/** 建议里显示的文本 */
	display: string;
	/** 选中后实际插入的文本（可含 $END$ 光标位） */
	insert: string;
	/** 额外别名（也能被匹配到） */
	aliases: string[];
	desc?: string;
	/** 隐藏条目：只作别名映射，不出现在建议列表里 */
	hidden?: boolean;
	/**
	 * 生效位置（第 4 列）：`fm` 只在 frontmatter 内，`body` 只在正文。
	 * 缺省 = 都生效。整段 YAML 模板必须标 fm，否则会被插进正文破坏文档。
	 */
	scope?: DictScope;
}

/** 词典条目的生效位置。 */
export type DictScope = "fm" | "body";

/**
 * 内置词典：callout 片段 + frontmatter 模板，保证**开箱就有用**
 * （用户还没建自己的词典时，也能立刻享受到补全带来的效率）。
 * 格式与外部词典完全一致，用户可照抄改造。
 */
export const BUILTIN_DICTIONARY = [
	"# 内置词典：callout 片段与 frontmatter 模板",
	"# 格式：显示文本 => 插入文本 | 别名（逗号分隔）| 说明 | 作用域（fm/body，可留空）",
	"co-note => > [!NOTE] 标题\\n> $END$ | 重点,笔记 | 重点提示块",
	"co-tip => > [!TIP] 技巧\\n> $END$ | 技巧,tips | 技巧提示块",
	"co-warn => > [!WARNING] 注意\\n> $END$ | 警告,注意 | 警告提示块",
	"co-summary => > [!ABSTRACT] 摘要\\n> $END$ | 摘要,总结 | 摘要提示块",
	"co-question => > [!QUESTION] 问题\\n> $END$ | 问题,疑问 | 问题提示块",
	"co-quote => > [!QUOTE] 引用\\n> $END$ | 引用 | 引用块",
	"co-example => > [!EXAMPLE] 例子\\n> $END$ | 例子,示例 | 示例块",
	"co-success => > [!SUCCESS] 完成\\n> $END$ | 完成,成功 | 完成提示块",
	"fm-book => ---\\ntitle: $END$\\nstatus: 未读\\nrating: \\ntags:\\n  - 读书\\n--- | 书模板,frontmatter | 读书笔记 frontmatter 模板 | fm",
].join("\n");

/**
 * 解析自定义词典（纯函数，可单测）。
 *
 * 每行一条，列用 `colDelim`（默认 |）分隔：
 *   `显示文本 => 插入文本 | 别名1,别名2 | 说明 | 作用域`
 * - `#` 开头是注释，空行忽略
 * - `+=` 开头是隐藏条目：只作别名映射，不在建议里出现
 * - 没有 `=>` 时，显示与插入相同
 * - 插入文本里的 `\n` 会转成真正的换行；`$END$` 是光标落点（选中时处理）
 * - 第 4 列作用域：fm（只在 frontmatter）/ body（只在正文），留空 = 都生效
 */
export function parseDictionary(
	text: string,
	opts: { colDelim: string; insertDelim: string },
): DictEntry[] {
	const colDelim = opts.colDelim || "|";
	const insertDelim = opts.insertDelim || "=>";
	const out: DictEntry[] = [];
	for (const raw of (text ?? "").split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		let body = line;
		let hidden = false;
		if (body.startsWith("+=")) {
			hidden = true;
			body = body.slice(2).trim();
		}
		const cols = body.split(colDelim).map((s) => s.trim());
		const first = cols[0] ?? "";
		const at = first.indexOf(insertDelim);
		let display = first;
		let insert = first;
		if (at >= 0) {
			display = first.slice(0, at).trim();
			insert = first.slice(at + insertDelim.length).trim();
		}
		const aliases = (cols[1] ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
		const desc = (cols[2] ?? "").trim() || undefined;
		const scope = parseDictScope(cols[3]);
		if (!display) display = insert;
		if (!insert) insert = display;
		if (!display && !insert) continue;
		out.push({
			display,
			insert: insert.replace(/\\n/g, "\n"),
			aliases,
			desc,
			hidden,
			scope,
		});
	}
	return out;
}

/** 第 4 列作用域：只认 fm / body，其它值（含空）视为不限制。 */
function parseDictScope(raw: string | undefined): DictScope | undefined {
	const v = (raw ?? "").trim().toLowerCase();
	if (v === "fm" || v === "frontmatter") return "fm";
	if (v === "body" || v === "text") return "body";
	return undefined;
}

/** 把设置里的「| 分隔前缀串」与「每行一条正则串」解析成可用结构（坏正则忽略，不让设置写错就崩）。 */
export function parseSuppressRules(prefixes: string, patterns: string): {
	prefixes: string[];
	patterns: RegExp[];
} {
	const ps = (prefixes ?? "")
		.split("|")
		.map((s) => s.trim())
		.filter(Boolean);
	const res: RegExp[] = [];
	for (const line of (patterns ?? "").split(/\r?\n/)) {
		const t = line.trim();
		if (!t) continue;
		try {
			res.push(statelessRegExp(t));
		} catch (e) {
		  /* 忽略坏正则 */
		  swallow('core/completion:silent', e)
		}
	}
	return { prefixes: ps, patterns: res };
}

/** 用于把正文切成候选片段的分隔符（标点 / 空白 / 各类括号与标记符）。 */
const SEG_SPLIT =
	/[，。；：！？、,.;:!?\s　"'"'“”‘’()（）\[\]【】《》〈〉<>|`~*_\-#\n\r/\\]+/;

/**
 * 中英混排切词计数：英文/数字按词边界整词，中文按标点切段后按长度取片段。
 *
 * 抽出来是为了「当前文档」与「全库」两个 provider **共用同一口径** ——
 * 两处各切一次会出现「同一个词在这边是候选、在那边不是」的诡异现象。
 */
export function segmentWords(
	text: string,
	opts: { shortRun?: number; window?: number; windowMax?: number } = {},
): Map<string, number> {
	const shortRun = opts.shortRun ?? 10;
	const win = opts.window ?? 4;
	const windowMax = opts.windowMax ?? 5;
	const freq = new Map<string, number>();
	const bump = (s: string) => {
		const k = s.trim();
		if (!k) return;
		freq.set(k, (freq.get(k) ?? 0) + 1);
	};
	for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9_-]{2,}/g)) bump(m[0]);
	for (const seg of text.split(SEG_SPLIT)) {
		const runs = seg.match(/[㐀-䶿一-鿿豈-﫿]+/g);
		if (!runs) continue;
		for (const run of runs) {
			if (run.length < 2) continue;
			if (run.length <= shortRun) {
				bump(run);
				continue;
			}
			// 超长段按定长滑窗取前几段：整句没有补全价值，还会撑爆索引
			let n = 0;
			for (let i = 0; i + win <= run.length && n < windowMax; i += win, n++) {
				bump(run.slice(i, i + win));
			}
		}
	}
	return freq;
}

/**
 * 去掉 g / y 标志：带它们的正则在 `test()` 之间会保留 lastIndex，
 * 导致同一个抑制规则「这次命中、下次不命中」的诡异抖动。
 */
export function statelessRegExp(src: string): RegExp {
	const re = new RegExp(src);
	const flags = (re.flags ?? "").replace(/[gy]/g, "");
	return flags === (re.flags ?? "") ? re : new RegExp(re.source, flags);
}
