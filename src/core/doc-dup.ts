// 文档内重复片段检测（**仅当前文档**、纯计算、无 obsidian / @codemirror 依赖，可在 node 里直接单测）。
// ------------------------------------------------------------------
// 定位边界（勿与另两条线混淆）：
//   · duplicate-detect.ts `detectDuplicates`：**全库文件级**查重（整篇归一化 hash）
//   · core/change-marks.ts `isDuplicateBlock`：当前文档 vs **上一版基线**（整行粒度）
//   · 本模块：**文档自身内部**自相似，下沉到**段内任意连续片段**（段间部分重复）
//
// 需求：段落 A 里的一小段文字与段落 B 里的某段**完全重复**也要能判出来。
// 做法：归一化（容忍标点 / 空白 / 全半角 / 大小写差异）后求「文档对自身的最大重复子串」。
//
// 三步走（每一步都是被单测逼出来的，别省）：
//   1) 逐段归一化 + n-gram 倒排；同窗口的**相邻出现**向左右扩展 → 拿到「最大匹配文本」；
//      （分段是为了彻底避免「跨代码块桥接」的误判）
//   2) **最小周期归约**：连续重复 3 次以上时，最大匹配会退化成「两份」这种自重叠形态
//      （如 S S S 的最大匹配是 S S），归约回最小单元 S 才能正确报出「3 处」；
//   3) 对每个单元文本**枚举全部不重叠出现位置**（桶 + 逐字符校验 + 步进到段尾）。
//
// 安全纪律：本模块**只读**，绝不改文档；不落盘、不参与任何跨文件统计。

/** 参与比对的最大文档字节数；超过直接放弃（与编辑器内联 diff 的护栏保持一致）。 */
export const DOC_DUP_MAX_BYTES = 300 * 1024;

/** n-gram 窗口上限（归一化字符）。窗口越大越省比对，但太长会检不出「部分重复」。 */
const NGRAM = 12;

/** 归一化后的最小重复长度（字符）。沿用 change-marks 的 MIN_DUP_LINE_LEN=20 先例。 */
const DEFAULT_MIN_LENGTH = 20;

/**
 * 判重阈值的**下限**（字符）。
 *
 * 取值由来（2026-10-06，在用户真实笔记库上实测 150 篇）：
 *   阈值 20 → 65 篇命中 / 212 组；阈值 12 → 113 篇 / 1011 组；阈值 8 → 133 篇 / **5051 组**
 *   （其中约 80% 是 12 字以下的短片段，长笔记单篇直接顶到 MAX_GROUPS=200 上限 → 列表不可用）。
 *   而用户报的误报是 4–5 字短语（「郑州商城的」）—— 那是阈值 4 才出现的事。
 *
 * 故下限取 **12**：既彻底挡住 4 字级别的荒谬误报，又不像 8 那样把「短词重复」全刷出来；
 * 且 12 与算法自身的 n-gram 窗口 `NGRAM` 同值 → 窗口不会被再压小，口径自洽。
 * 设置页输入校验、旧数据迁移都引用本常量（三处必须一致）。
 */
export const DOC_DUP_MIN_FLOOR = 12;

/** 组数与区间数上限：装饰与列表都按数量线性增长，超限宁可截断也不拖垮编辑器。 */
const MAX_GROUPS = 200;
const MAX_RANGES = 600;

/** 候选单元文本上限：只保留最长的若干条，避免病态文档把后续枚举拖爆。 */
const MAX_UNITS = 400;

/** 复杂度护栏：病态文档（如整篇同一字符）会产生海量候选对 / 超长扩展。 */
const MAX_PAIRS = 120_000;
const WORK_BUDGET = 3_000_000;

export interface DocDupOptions {
	/** 归一化后的最小重复长度（字符），默认 20。 */
	minLength?: number;
	/** 最多返回多少组，默认 200。 */
	maxGroups?: number;
	/** 最多返回多少出现位置，默认 600。 */
	maxRanges?: number;
	/**
	 * 双链 / 嵌入是否**不参与**判重（默认 true）。
	 * 用户 2026-10-13：「双链这种需要忽略」——`[[甲|乙]]` 的链接文字参与比对，
	 * 会因「同一段话在不同文件里指向不同链接」被误判，纯导航链接也会造成大片假重复。
	 */
	ignoreLinks?: boolean;
	/**
	 * 标题行（`#{1,6}`）是否**不参与**判重（默认 true，用户 2026-10-16 要求「忽略大纲」）：
	 * 标题重复交给「超级大纲」那条线标，这里避让，免得同一行叠两套样式。
	 * 整行进 mask 切段（见 headingMaskOf）。
	 */
	ignoreHeadings?: boolean;
}

/** 一处出现（原文区间，左闭右开）。 */
export interface DupOccurrence {
	/** 原文起始下标（含） */
	from: number;
	/** 原文结束下标（不含） */
	to: number;
	/** 起始行号（1 起） */
	line: number;
	/** 结束行号（1 起） */
	endLine: number;
	/** 原文片段（可能含归一化时被忽略的标点 / 空白） */
	raw: string;
	/** 是否单行 —— 只有单行片段才能原样加入高级搜索「待查片段」（跨行会被换成空格而失配） */
	singleLine: boolean;
	/** 入「待查片段」清单应采用的文本：单行取原文，跨行取其中最长的单行子串 */
	pickText: string;
	/** 该处是否跨行（= !singleLine，供 UI 提示） */
	multiLine: boolean;
}

/**
 * 「删除这一处」时的**实际删除终点**：这一处占满整行时要把换行符一起删，否则文档里留下空行。
 *
 * 侧栏与文档内面板**共用**这一个判定（2026-10-06：两处行为曾不一致 —— 面板版只删片段会留空行）。
 * 纯函数：不碰编辑器、便于单测。
 *
 * @param content 当前全文（用于算行首与行尾）
 * @param isLastLine 该处是否位于最后一行（最后一行没有换行符可删）
 */
export function expandWholeLine(o: DupOccurrence, content: string, isLastLine: boolean): number {
	if (o.multiLine) return o.to;
	const lineStart = o.from - (o.from - (content.lastIndexOf("\n", o.from - 1) + 1));
	if (o.from - lineStart !== 0) return o.to; // 不是行首 → 只删片段
	const nl = content.indexOf("\n", o.to);
	const rest = content.slice(o.to, nl < 0 ? content.length : nl);
	if (rest.trim()) return o.to; // 行尾还有别的字 → 只删片段
	return isLastLine ? o.to : o.to + 1; // 占满整行 → 连换行符一起删
}

/** 一组重复：同一段文字在文档里出现的所有位置。 */
export interface DupGroup {
	id: string;
	/** 归一化文本（内部判定用，已去掉标点 / 空白） */
	normText: string;
	/** 首次出现的原文片段（展示用） */
	rawText: string;
	/** 原文片段字符数（首次出现的 raw 长度） */
	chars: number;
	/** 出现位置（按原文顺序，≥2 个） */
	occurrences: DupOccurrence[];
}

export type DocDupReason = "empty" | "too-large" | "no-repeat";

export interface DocDupResult {
	groups: DupGroup[];
	/** 是否因规模上限而截断（结果仍是有效前缀，只是不全） */
	truncated: boolean;
	/** 无结果的原因（有结果时为 undefined） */
	reason?: DocDupReason;
	/** 归一化后参与比对的有效字符数 */
	normChars: number;
}

/** 双链 / 嵌入：`[[链接]]`、`[[链接|别名]]`、`[[链接#标题]]`、`![[嵌入]]`（不跨行）。 */
export const LINK_RE = /!?\[\[[^\[\]\n]*\]\]/g;

/** 把正文里的双链 / 嵌入**整段剔除**（链接文字也不留——用户 2026-10-13 要求忽略双链）。 */
export function stripLinks(text: string): string {
	return text.replace(LINK_RE, "");
}

/**
 * 双链区域的逐字符屏蔽表（与 buildMask 的产物同形状，可叠加使用）。
 * 返回 null = 不忽略双链。
 *
 * ⚠️ 为什么不把双链直接并进 buildMask：判重的候选发现只在**同一连续未屏蔽段内**进行
 * （见 findDocDuplicates ②），双链若进 mask 会把正文切成碎段，**跨段重复全部漏报**
 * （2026-10-13 实测：一段正文前后各一个双链，同样的正文再也判不出来）。
 * 所以双链的正确口径是「**不切段、只在归一化时剔除**」——由调用方在 ① 里跳过这些字符。
 */
export function linkMaskOf(content: string): boolean[] | null {
	const masked = new Array<boolean>(content.length).fill(false);
	const re = /!?\[\[[^\[\]\n]*\]\]/g;
	let m: RegExpExecArray | null;
	let any = false;
	while ((m = re.exec(content)) !== null) {
		any = true;
		for (let i = m.index; i < m.index + m[0].length; i++) masked[i] = true;
	}
	return any ? masked : null;
}

/**
 * Markdown 标题行（`#{1,6}` 起头）的逐字符屏蔽表；没有标题行时返回 null（省内存）。
 *
 * 为什么要能屏蔽标题行（用户 2026-10-16）：「重复片段」标的是**正文**重复，而标题重复
 * 已由「超级大纲」那条线标（琥珀波浪线 + ×N 全库角标）；两边都标会在同一行叠出两套样式，
 * 所以给一个开关让「重复片段」**避让大纲**（默认开）。
 *
 * 口径：整行屏蔽（标题行里的强调 / 行内代码一并屏蔽），并且在 findDocDuplicates 里是
 * **进 mask 切段**（与双链"不切段"相反）—— 标题本就不该和正文互相桥接成"重复"。
 */
export function headingMaskOf(content: string): boolean[] | null {
	let masked: boolean[] | null = null;
	let idx = 0;
	for (const line of content.split("\n")) {
		if (/^\s{0,3}#{1,6}(\s|$)/.test(line)) {
			masked ??= new Array<boolean>(content.length).fill(false);
			for (let i = 0; i < line.length; i++) masked[idx + i] = true;
		}
		idx += line.length + 1;
	}
	return masked;
}

/**
 * 把「不该参与判重」的区域标出来：frontmatter / 围栏代码块 / 行内代码 / $$ 数学块。
 * （双链不在这里——见 linkMaskOf 的说明；口径是「归一化时剔除、不切段」。）
 */
export function buildMask(content: string): boolean[] {
	const masked = new Array<boolean>(content.length).fill(false);
	// YAML frontmatter（仅文档开头那一处）
	const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
	if (fm) {
		for (let i = 0; i < fm[0].length; i++) masked[i] = true;
	}
	// 围栏代码块 ``` / ~~~
	let idx = 0;
	let inFence = false;
	for (const line of content.split("\n")) {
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
	// 行内代码（已在屏蔽区内的跳过）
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
	return masked;
}

/**
 * 单字符归一化：全角→半角、小写化。
 * 标点 / 符号 / 空白一律**丢弃**（返回空串）——这样「你好，世界」与「你好世界」视为同一串，
 * 实现"容忍标点与空白差异"的完全重复判定。
 */
function normChar(ch: string): string {
	const code = ch.charCodeAt(0);
	let c = ch;
	if (code >= 0xff01 && code <= 0xff5e) c = String.fromCharCode(code - 0xfee0);
	else if (code === 0x3000) return "";
	const low = c.toLowerCase();
	if (low.length === 1) c = low;
	return /[\p{L}\p{N}]/u.test(c) ? c : "";
}

/** 行号查询器：预建行首表 + 二分，避免每个出现位置都切一次全文。 */
function makeLineLookup(content: string): (index: number) => number {
	const starts: number[] = [0];
	for (let i = 0; i < content.length; i++) {
		if (content[i] === "\n") starts.push(i + 1);
	}
	return (index: number): number => {
		let lo = 0;
		let hi = starts.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (starts[mid] <= index) lo = mid;
			else hi = mid - 1;
		}
		return lo + 1;
	};
}

/** 取跨行片段里最长的一段单行文本（加入「待查片段」时用：换行会被归一成空格而失配）。 */
function longestSingleLine(raw: string): string {
	let best = "";
	for (const seg of raw.split(/\r?\n/)) {
		const t = seg.trim();
		if (t.length > best.length) best = t;
	}
	return best;
}

/** 区间去重 + 合并（排序后只合并**重叠**的，相邻但不相交的保留为两处）。 */
function dedupeRanges(ranges: [number, number][]): [number, number][] {
	if (!ranges.length) return [];
	const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const out: [number, number][] = [];
	for (const r of sorted) {
		const last = out[out.length - 1];
		if (last && r[0] < last[1]) last[1] = Math.max(last[1], r[1]);
		else out.push([r[0], r[1]]);
	}
	return out;
}

/** 低信息量文本过滤：去重后字符种类太少（如「哈哈哈…」）不算重复。 */
function informative(text: string): boolean {
	const set = new Set<string>();
	for (const c of text) set.add(c);
	return set.size >= 3;
}

/**
 * 纯英文（无汉字）重复片段的最小字符阈值（2026-10-28 · 验收 BH-35）。
 *
 * ⚠️ 关键约束：本模块归一化时**会把空格也丢弃**（`normChar` 对非 `[\p{L}\p{N}]` 一律返回空串），
 * 所以英文重复片段在 `unit` 里是一串**无空格的连续字母**（如 `thefederatedmetropolitangovernment…`），
 * 没法在归一化文本上数「词数」。因此改用**字符数**近似：
 *   - 2–3 个词 ≈ 20–30 字符，`federated metropolitan government` 这种常见搭配不算重复；
 *   - 成句英文 ≈ 50+ 字符才判重复。
 * 取 40（≈ 6 词）作为纯英文下限，既挡住短搭配误报，又不误伤长句。
 */
const EN_MIN_CHARS = 40;

/** 汉字 / 假名 / 谚文字符数（与 countWords 同一字符区）。 */
function cjkCount(text: string): number {
	const m = text.match(/[一-鿿぀-ヿ가-힯]/g);
	return m ? m.length : 0;
}

/**
 * 够不够格当「重复片段」：
 * - 总字符数仍须 ≥ minLength（沿用原规则，不放松中文）
 * - 含汉字 → 按中文口径直接放行（行为不变）
 * - 纯英文（归一化后无空格、一个 token）→ 字符数须 ≥ EN_MIN_CHARS（挡住 2–3 词搭配误报）
 */
function longEnough(text: string, minLength: number): boolean {
	if (text.length < minLength) return false;
	if (cjkCount(text) > 0) return true;
	return text.length >= EN_MIN_CHARS;
}

/**
 * 最小周期归约：`S S S` 的最大匹配会退化成 `S S`（自重叠），归约回单元 `S` 才报得出「3 处」。
 * 用 KMP 前缀函数求最小周期；周期不整除长度（非严格重复）时原样返回。
 */
function minimalUnit(t: string): string {
	const n = t.length;
	if (n < 2) return t;
	const pi = new Array<number>(n).fill(0);
	for (let i = 1; i < n; i++) {
		let j = pi[i - 1];
		while (j > 0 && t[i] !== t[j]) j = pi[j - 1];
		if (t[i] === t[j]) j++;
		pi[i] = j;
	}
	const p = n - pi[n - 1];
	return n % p === 0 ? t.slice(0, p) : t;
}

/** 一段连续可用的正文：归一化文本 + 「归一化下标 → 原文下标」映射 + n-gram 倒排。 */
interface Segment {
	norm: string;
	map: number[];
	index: Map<string, number[]>;
}

/**
 * 在归一化文本里枚举 `text` 的**全部不重叠**出现位置。
 * 先用 n-gram 桶拿候选起点（短文本退化为全扫），再逐字符校验，最后贪心取不重叠的。
 */
function occurrencesIn(seg: Segment, text: string, window: number): number[] {
	const { norm, index } = seg;
	const len = text.length;
	const out: number[] = [];
	if (len === 0 || len > norm.length) return out;
	let cands: number[];
	if (len >= window) {
		cands = index.get(text.slice(0, window)) ?? [];
	} else {
		cands = [];
		let at = norm.indexOf(text);
		while (at >= 0) {
			cands.push(at);
			at = norm.indexOf(text, at + 1);
		}
	}
	let lastEnd = -1;
	for (const p of cands) {
		if (p < lastEnd) continue;
		if (norm.startsWith(text, p)) {
			out.push(p);
			lastEnd = p + len;
		}
	}
	return out;
}

/**
 * 找出当前文档内部的重复片段。
 *
 * @param content 文档正文（含 frontmatter 亦可，会自动屏蔽）
 */
export function findDocDuplicates(content: string, opts: DocDupOptions = {}): DocDupResult {
	const minLength = Math.max(DOC_DUP_MIN_FLOOR, Math.floor(opts.minLength ?? DEFAULT_MIN_LENGTH));
	const maxGroups = Math.max(1, Math.floor(opts.maxGroups ?? MAX_GROUPS));
	const maxRanges = Math.max(2, Math.floor(opts.maxRanges ?? MAX_RANGES));
	// 窗口不能大于判定阈值，否则「阈值 < 12」时压根找不到候选
	const window = Math.max(4, Math.min(NGRAM, minLength));

	if (!content || !content.trim()) {
		return { groups: [], truncated: false, reason: "empty", normChars: 0 };
	}
	if (content.length > DOC_DUP_MAX_BYTES) {
		return { groups: [], truncated: false, reason: "too-large", normChars: 0 };
	}

	const masked = buildMask(content);
	// 标题行（默认屏蔽，见 headingMaskOf）：**进 mask 切段**——标题不参与判重，
	// 也不该与正文互相桥接成"重复"（用户 2026-10-16 要求避让「超级大纲」的标题标记）
	if (opts.ignoreHeadings !== false) {
		const hm = headingMaskOf(content);
		if (hm) for (let i = 0; i < hm.length; i++) if (hm[i]) masked[i] = true;
	}
	// 双链 / 嵌入：只在这些字符上「不计入归一化」，**不切段**（见 linkMaskOf 的说明）
	const linkMask = opts.ignoreLinks !== false ? linkMaskOf(content) : null;

	// 连续未屏蔽段：分段比对可彻底避免「跨代码块桥接」的误判
	const rawSegs: [number, number][] = [];
	let segStart = -1;
	for (let i = 0; i <= content.length; i++) {
		const usable = i < content.length && !masked[i];
		if (usable) {
			if (segStart < 0) segStart = i;
		} else if (segStart >= 0) {
			rawSegs.push([segStart, i]);
			segStart = -1;
		}
	}

	// ── ① 逐段归一化 + 倒排 ──
	const segs: Segment[] = [];
	let normChars = 0;
	for (const [from, to] of rawSegs) {
		const map: number[] = [];
		let norm = "";
		for (let i = from; i < to; i++) {
			if (linkMask?.[i]) continue; // 双链字符：不进归一化、不进位置映射
			const nc = normChar(content[i]);
			if (!nc) continue;
			norm += nc;
			map.push(i);
		}
		if (norm.length < window) continue;
		normChars += norm.length;
		const index = new Map<string, number[]>();
		for (let i = 0; i + window <= norm.length; i++) {
			const key = norm.slice(i, i + window);
			const arr = index.get(key);
			if (arr) arr.push(i);
			else index.set(key, [i]);
		}
		segs.push({ norm, map, index });
	}
	if (!normChars || !segs.length) {
		return { groups: [], truncated: false, reason: "no-repeat", normChars };
	}

	// ── ② 最大匹配 → 最小周期单元 ──
	const units = new Set<string>();
	let truncated = false;
	let pairs = 0;
	let budget = WORK_BUDGET;
	for (const seg of segs) {
		const { norm, index } = seg;
		const n = norm.length;
		for (const pos of index.values()) {
			if (pos.length < 2) continue;
			// 只与**相邻出现**配对（足以覆盖同一重复区域；避免同桶 k² 爆炸）
			for (let k = 0; k + 1 < pos.length; k++) {
				if (pairs >= MAX_PAIRS || budget <= 0) {
					truncated = true;
					break;
				}
				pairs++;
				const a = pos[k];
				const b = pos[k + 1];
				let left = 0;
				while (
					a - left - 1 >= 0 &&
					b - left - 1 >= 0 &&
					norm[a - left - 1] === norm[b - left - 1]
				) {
					left++;
					budget--;
					if (budget <= 0) break;
				}
				const as = a - left;
				const bs = b - left;
				let right = window;
				while (as + right < n && bs + right < n && norm[as + right] === norm[bs + right]) {
					right++;
					budget--;
					if (budget <= 0) break;
				}
				if (right < minLength) continue;
				const unit = minimalUnit(norm.slice(as, as + right));
				if (longEnough(unit, minLength) && informative(unit)) units.add(unit);
			}
			if (pairs >= MAX_PAIRS || budget <= 0) break;
		}
		if (pairs >= MAX_PAIRS || budget <= 0) {
			truncated = true;
			break;
		}
	}

	// 只留最长的若干条候选，避免病态文档把下面的枚举拖爆
	const texts = Array.from(units).sort((a, b) => b.length - a.length).slice(0, MAX_UNITS);
	if (!texts.length) {
		return { groups: [], truncated, reason: "no-repeat", normChars };
	}

	// ── ③ 枚举出现位置 ──
	const cand: { text: string; ranges: [number, number][] }[] = [];
	for (const text of texts) {
		const ranges: [number, number][] = [];
		for (const seg of segs) {
			for (const p of occurrencesIn(seg, text, window)) {
				ranges.push([seg.map[p], seg.map[p + text.length - 1] + 1]);
				budget -= text.length;
			}
		}
		const uniq = dedupeRanges(ranges);
		if (uniq.length >= 2) cand.push({ text, ranges: uniq });
		if (budget <= 0) {
			truncated = true;
			break;
		}
	}
	if (!cand.length) {
		return { groups: [], truncated, reason: "no-repeat", normChars };
	}

	// 长片段优先：短片段若整体落在某长片段的出现区间内，就是它的子串噪声，丢弃
	cand.sort((x, y) => y.text.length - x.text.length || y.ranges.length - x.ranges.length);

	const lineOf = makeLineLookup(content);
	const accepted: [number, number][] = [];
	const groups: DupGroup[] = [];
	let clipped = false;
	let totalRanges = 0;
	for (const c of cand) {
		const ranges = dedupeRanges(
			c.ranges.filter((r) => !accepted.some((a) => a[0] <= r[0] && a[1] >= r[1])),
		);
		if (ranges.length < 2) continue;
		if (groups.length >= maxGroups || totalRanges + ranges.length > maxRanges) {
			clipped = true;
			break;
		}
		const occurrences: DupOccurrence[] = ranges.map((r) => {
			const raw = content.slice(r[0], r[1]);
			const singleLine = !/[\r\n]/.test(raw);
			return {
				from: r[0],
				to: r[1],
				line: lineOf(r[0]),
				endLine: lineOf(Math.max(r[0], r[1] - 1)),
				raw,
				singleLine,
				multiLine: !singleLine,
				pickText: singleLine ? raw : longestSingleLine(raw),
			};
		});
		groups.push({
			id: `g${groups.length}`,
			normText: c.text,
			rawText: occurrences[0].raw,
			chars: occurrences[0].raw.length,
			occurrences,
		});
		for (const r of ranges) accepted.push(r);
		totalRanges += ranges.length;
	}

	if (!groups.length) {
		return { groups: [], truncated, reason: "no-repeat", normChars };
	}
	return { groups, truncated: truncated || clipped, normChars };
}

/** 汇总：组数 / 出现处数 / 疑似冗余字数（按「多余备份」计：每组的 (出现数-1) × 片段字数）。 */
export interface DocDupSummary {
	groups: number;
	occurrences: number;
	redundantChars: number;
}

export function summarizeDocDup(result: DocDupResult | null): DocDupSummary {
	if (!result || !result.groups.length) {
		return { groups: 0, occurrences: 0, redundantChars: 0 };
	}
	let occurrences = 0;
	let redundantChars = 0;
	for (const g of result.groups) {
		occurrences += g.occurrences.length;
		redundantChars += (g.occurrences.length - 1) * g.chars;
	}
	return { groups: result.groups.length, occurrences, redundantChars };
}

// ───────────────────── 手动忽略名单的内容指纹 ─────────────────────

/**
 * 归一化文本的稳定指纹（FNV-1a 32 位，16 进制 8 位）。
 *
 * 为什么用「归一化文本」而不是位置：位置会随编辑漂移，一旦在片段前后加几个字，
 * 基于 offset 的忽略名单立刻失效；而归一化文本**不受标点/空白/全半角/大小写改动影响**，
 * 即「这句话只要还是这句话，就一直被忽略」。这也与判重口径完全同源。
 */
export function hashNormText(text: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16).padStart(8, "0");
}

/**
 * 文本归一化（去全半角 / 标点 / 空白、小写、只留字母数字），供分组与指纹复用。
 * `hashNormText` 本身只哈希、不归一化（调用方须传入已归一化文本），
 * 故需要归一化再哈希的场景（如搜索结果标重）先过这一道；与 findDocDuplicates
 * 内部判重口径同源，保证「搜索标重」和「本文重复 / 忽略列表」语义一致。
 */
export function normalizeForDup(text: string): string {
	let out = "";
	for (let i = 0; i < text.length; i++) out += normChar(text[i]);
	return out;
}

// ───────────────────── 去重（删除重复出现）的区间规划 ─────────────────────

export interface DedupeRange {
	/** 删除起点（原文 offset，含） */
	from: number;
	/** 删除终点（原文 offset，不含） */
	to: number;
	/** 该处所在行（1 起，仅供提示） */
	line: number;
	/** 是否连同行尾换行一起吞掉（片段独占整行时，否则正文会残留一串空行） */
	wholeLine: boolean;
}

/**
 * 规划「保留第 keepIndex 处、删除其余各处」的删除区间。
 *
 * **返回按 from 降序**——调用方必须从后往前删：这样每次删除只影响其后方的 offset，
 * 前方待删区间仍然有效；反过来删就会一路错位。
 *
 * 纯函数，不碰编辑器；真正的 `editor.replaceRange` 由视图执行。
 */
export function planDedupeRanges(
	content: string,
	occurrences: DupOccurrence[],
	keepIndex = 0,
): DedupeRange[] {
	const out: DedupeRange[] = [];
	occurrences.forEach((o, i) => {
		if (i === keepIndex) return;
		const lineStart = content.lastIndexOf("\n", o.from - 1) + 1;
		const nl = content.indexOf("\n", o.to);
		const head = content.slice(lineStart, o.from);
		const tail = nl < 0 ? content.slice(o.to) : content.slice(o.to, nl);
		// 片段独占整行（前后只剩空白/**标点**）→ 连行尾换行一起删。
		// 为什么把标点也算进来：判重会**忽略**尾部标点，所以 raw 往往不含句末的「。」——
		// 若只认空白，删完就会在原地留下一行孤零零的「。」。标点/符号在此无独立语义，一起吞掉。
		const onlyFiller = /^[\s\p{P}\p{S}]*$/u;
		const wholeLine = onlyFiller.test(head) && onlyFiller.test(tail);
		out.push({
			from: wholeLine ? lineStart : o.from,
			to: wholeLine ? (nl < 0 ? content.length : nl + 1) : o.to,
			line: o.line,
			wholeLine,
		});
	});
	out.sort((a, b) => b.from - a.from);
	return out;
}

/** 一组删除区间的合计字数（给确认框显示「将删除 N 字」）。 */
export function dedupeChars(ranges: DedupeRange[]): number {
	return ranges.reduce((s, r) => s + (r.to - r.from), 0);
}

// ───────────────────────── 并排对照（回答「凭什么说这两处重复」） ─────────────────────────

/**
 * 对齐片段类型：
 * - `same`：两侧归一化后相同的字符（真正构成「重复」的部分）
 * - `left-only` / `right-only`：某一侧多出来、且**被归一化忽略**的字符（标点 / 空白 / 全半角 / 大小写差异）
 * - `diff`：两侧同为「有效字符」却不相同 —— 正常判重不会出现，出现即说明两处并非完全重复
 */
export type AlignKind = "same" | "left-only" | "right-only" | "diff";

export interface AlignPiece {
	kind: AlignKind;
	/** 该片段在左侧的原文（right-only 时为空串） */
	left: string;
	/** 该片段在右侧的原文（left-only 时为空串） */
	right: string;
}

export interface AlignResult {
	/** 两侧归一化后是否完全一致（= 判重成立的原因） */
	normalizedEqual: boolean;
	pieces: AlignPiece[];
	/** 左侧被归一化忽略的字符数 */
	ignoredLeft: number;
	/** 右侧被归一化忽略的字符数 */
	ignoredRight: number;
	/** 两侧有效字符却不相同的字符对数（正常为 0） */
	differences: number;
}

/**
 * 按**与判重同一套归一化规则**对齐两段文本。
 *
 * 为什么要对齐而不是跑 diff：判重本身就是「归一化后全等」，所以两侧的**有效字符序列必然一一对应**，
 * 一次 O(n) 线性走查就能给出精确对齐，不需要 LCS；而且对齐结果天然回答了用户的疑问——
 * 「凭什么说这两处重复」＝ 所有 `same` 片段；「那它们哪里不一样」＝ 所有被忽略的片段。
 */
export function alignByNormalize(left: string, right: string): AlignResult {
	const pieces: AlignPiece[] = [];
	let mode: "same" | "ignored" = "same";
	let sL = "";
	let sR = "";
	let iL = "";
	let iR = "";
	let ignoredLeft = 0;
	let ignoredRight = 0;
	let differences = 0;
	let normalizedEqual = true;

	const flush = (): void => {
		if (mode === "same") {
			if (sL || sR) pieces.push({ kind: "same", left: sL, right: sR });
			sL = "";
			sR = "";
			return;
		}
		if (iL) pieces.push({ kind: "left-only", left: iL, right: "" });
		if (iR) pieces.push({ kind: "right-only", left: "", right: iR });
		iL = "";
		iR = "";
	};
	const push = (kind: "same" | "ignored", l?: string, r?: string): void => {
		if (kind !== mode) {
			flush();
			mode = kind;
		}
		if (kind === "same") {
			if (l) sL += l;
			if (r) sR += r;
			return;
		}
		if (l) {
			iL += l;
			ignoredLeft++;
		}
		if (r) {
			iR += r;
			ignoredRight++;
		}
	};

	let i = 0;
	let j = 0;
	while (i < left.length || j < right.length) {
		const lc = i < left.length ? normChar(left[i]) : null;
		const rc = j < right.length ? normChar(right[j]) : null;
		// 被归一化忽略的字符（标点 / 空白 / 数学块外的符号等）→ 归入 ignored
		if (lc === "") {
			push("ignored", left[i]);
			i++;
			continue;
		}
		if (rc === "") {
			push("ignored", undefined, right[j]);
			j++;
			continue;
		}
		if (lc === null) {
			normalizedEqual = false;
			push("ignored", undefined, right[j]);
			j++;
			continue;
		}
		if (rc === null) {
			normalizedEqual = false;
			push("ignored", left[i]);
			i++;
			continue;
		}
		if (lc === rc) {
			push("same", left[i], right[j]);
			i++;
			j++;
			continue;
		}
		// 同为有效字符却不相同：正常判重不会走到这里
		normalizedEqual = false;
		differences++;
		if (mode !== "same") flush();
		pieces.push({ kind: "diff", left: left[i], right: right[j] });
		mode = "same";
		i++;
		j++;
	}
	flush();
	return { normalizedEqual, pieces, ignoredLeft, ignoredRight, differences };
}
