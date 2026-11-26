// 搜索表达式（布尔构建器）——「模块一」的数据模型与地基。
// 设计目标：抛弃"让用户手打布尔公式"，改用「切词 → 点选赋逻辑 → 合并为组」。
//
// 结构（每个层级都是一串"带连接符的行"）：
//   Level = { items: Item[] }                顶层默认 AND；新建组默认 OR
//   Item  = { connector: and|or, not: bool, operand }
//   operand = Leaf（关键词/短语） | Group（子层）
//
// 关键语义（不可动摇，UI 与翻译都必须遵守）：
//   1) 同层连接符 **AND 优先于 OR**：`A and B or C` = `(A and B) or C`；
//      翻译器会把真实结合方式**显式加括号暴露**出来，让用户一眼校验。
//   2) `not` 是**操作数前缀（一元）**，不是连接符：`A and not B`、`A or not B` 都合法。
//   3) 首项的 connector 隐式忽略（它没有前驱）。
//   4) 短语（合并为词组）作为**整体**匹配，不再在内部切词。
//
// 本模块是纯函数、无副作用、不依赖 Obsidian，便于单测与复用。

export type ExprConnector = "and" | "or";

/** 叶子：一个关键词，或一个被强制合并的短语。 */
export interface ExprLeaf {
	kind: "leaf";
	text: string;
	/** 强制短语（合并为词组）：整体匹配。 */
	phrase: boolean;
}

/** 一个层级：一串带连接符的行。 */
export interface ExprLevel {
	items: ExprItem[];
}

/** 组：等价于"括号"，其内部默认 OR、可改 AND。 */
export interface ExprGroup {
	kind: "group";
	level: ExprLevel;
}

export type ExprOperand = ExprLeaf | ExprGroup;

/** 一行条件。 */
export interface ExprItem {
	/** 与**同层前一项**的连接符（首项忽略）。 */
	connector: ExprConnector;
	/** 否定（NOT）：对操作数求值后取反。 */
	not: boolean;
	operand: ExprOperand;
}

// ─────────────────────────── 构造器 ───────────────────────────

export function leaf(text: string, phrase = false): ExprLeaf {
	return { kind: "leaf", text, phrase };
}

export function group(level?: ExprLevel): ExprGroup {
	return { kind: "group", level: level ?? { items: [] } };
}

export function item(operand: ExprOperand, connector: ExprConnector = "and", not = false): ExprItem {
	return { connector, not, operand };
}

export function emptyLevel(): ExprLevel {
	return { items: [] };
}

export function isEmptyLevel(level: ExprLevel): boolean {
	return level.items.length === 0;
}

// ─────────────────────────── 求值 ───────────────────────────

/**
 * 求值：给定"叶子判定器"，判断文本是否满足该表达式。
 *
 * 求值顺序实现「AND 优先于 OR」：
 *   把同层 items 按 OR 切成若干段，每段内部全部 AND；最后各段 OR 合并。
 * （`not` 在**单行**层面先取反，再参与上面的 AND/OR 结合。）
 *
 * `matchNot`（可选）是**「非」的专用判定器**——语义为「整篇排除」：
 *   窗口（行/段/章节）模式下，正向条件仍在窗口内求值，而「非」条件用 matchNot 在**整篇**上求值，
 *   即"整篇出现该词就整篇剔除"，而不是"某个窗口内没有该词"。
 *   未传 matchNot 时退回 matchLeaf，行为与旧版完全一致。
 */
export function evaluateLevel(
	level: ExprLevel,
	matchLeaf: (l: ExprLeaf) => boolean,
	matchNot?: (l: ExprLeaf) => boolean,
): boolean {
	let result = false; // 已完成段落的 OR 累积
	let acc: boolean | null = null; // 当前 AND 段的累积
	for (let i = 0; i < level.items.length; i++) {
		const it = level.items[i];
		const v = evalItem(it, matchLeaf, matchNot);
		// 首项按 AND 起头（忽略它自己的 connector）
		const conn: ExprConnector = i === 0 ? "and" : it.connector;
		if (conn === "or") {
			result = result || (acc ?? false);
			acc = v;
		} else {
			acc = acc === null ? v : acc && v;
		}
	}
	return result || (acc ?? false);
}

function evalItem(
	it: ExprItem,
	matchLeaf: (l: ExprLeaf) => boolean,
	matchNot?: (l: ExprLeaf) => boolean,
): boolean {
	// 「非」走整篇口径（matchNot）；该口径贯穿整棵被否定的子树（组内的正向条件同样按整篇求值）。
	const m = it.not && matchNot ? matchNot : matchLeaf;
	const raw =
		it.operand.kind === "leaf"
			? m(it.operand)
			: evaluateLevel(it.operand.level, m, matchNot);
	return it.not ? !raw : raw;
}

/** 递归收集全部叶子（用于判定是否需要整篇大小写折叠、统计等）。 */
export function collectLeaves(level: ExprLevel): ExprLeaf[] {
	const out: ExprLeaf[] = [];
	const walk = (lv: ExprLevel) => {
		for (const it of lv.items) {
			if (it.operand.kind === "leaf") out.push(it.operand);
			else walk(it.operand.level);
		}
	};
	walk(level);
	return out;
}

/**
 * 便捷求值：直接对一段正文求值（含按需大小写折叠）。
 * 仅当查询里出现英文字母时才整篇 toLowerCase（沿用全库扫描的性能铁律）。
 */
export function evaluateExprAgainstText(level: ExprLevel, content: string): boolean {
	const needFold = collectLeaves(level).some((l) => /[A-Za-z]/.test(l.text));
	const text = needFold ? content.toLowerCase() : content;
	return evaluateLevel(level, (l) => {
		const t = /[A-Za-z]/.test(l.text) ? l.text.toLowerCase() : l.text;
		return text.includes(t);
	});
}

// ─────────────────────────── 自然语言翻译 ───────────────────────────

/**
 * 把表达式翻译成人话（底部"正在搜索：…"）。
 * 规则与求值**完全一致**（AND 先结合），必要时补括号，保证"人话 = 引擎理解"。
 */
export function describeExpr(level: ExprLevel): string {
	if (isEmptyLevel(level)) return "（无关键词）";
	const segments = splitByOr(level.items);
	if (segments.length === 1) return describeSegment(segments[0]);
	return segments
		.map((seg) => (seg.length > 1 ? `(${describeSegment(seg)})` : describeSegment(seg)))
		.join(" 或 ");
}

/** 按 OR 把同层 items 切成"AND 段"（与求值同构）。 */
function splitByOr(items: ExprItem[]): ExprItem[][] {
	const segs: ExprItem[][] = [];
	let cur: ExprItem[] = [];
	for (let i = 0; i < items.length; i++) {
		const it = items[i];
		if (i > 0 && it.connector === "or") {
			segs.push(cur);
			cur = [it];
		} else {
			cur.push(it);
		}
	}
	if (cur.length) segs.push(cur);
	return segs;
}

function describeSegment(seg: ExprItem[]): string {
	return seg.map(describeItem).join(" 且 ");
}

function describeItem(it: ExprItem): string {
	const op =
		it.operand.kind === "leaf"
			? describeLeaf(it.operand)
			: `(${describeExpr(it.operand.level)})`;
	// 「非」是整篇排除，文案必须写清口径，否则用户会以为"某段不含即可"。
	return it.not ? `整篇不含 ${op}` : op;
}

function describeLeaf(l: ExprLeaf): string {
	return l.phrase ? `短语「${l.text}」` : `「${l.text}」`;
}

// ─────────────────────────── 兼容旧分组 ───────────────────────────

/**
 * 由旧的扁平分组 `{all, any, none}` 生成表达式（用于数据迁移/回填）：
 *   all  → 顶层 AND 链
 *   any  → 一个「组」（组内 OR）
 *   none → 顶层 NOT 行
 */
export function fromGroups(g: { all: string[]; any: string[]; none: string[] }): ExprLevel {
	const items: ExprItem[] = [];
	for (const t of g.all) items.push(item(leaf(t), "and"));
	if (g.any.length) {
		const inner: ExprItem[] = g.any.map((t, i) => item(leaf(t), i === 0 ? "and" : "or"));
		items.push(item(group({ items: inner }), "and"));
	}
	for (const t of g.none) items.push(item(leaf(t), "and", true));
	return { items };
}
