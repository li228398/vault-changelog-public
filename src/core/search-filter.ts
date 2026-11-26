// 搜索筛选（chip 条件）——2026-09-21
// ------------------------------------------------------------------
// 设计要点（对应报告 §4.3）：
//   · **默认零运算符**：多条 chip 之间隐含 AND，用户不必逐条选"且/或"；
//   · **排除是 chip 的属性**（一个 ⊘ 开关），不是独立的一行；
//   · **OR 用"或"分组**：被标记"或"的 chip 进任一满足组（OR 天生是"组"的概念，无歧义）；
//   · 求值顺序：AND 组 → OR 组 → **排除组永远最后剔除**（不参与 OR 计算，避免反直觉）。
//
// ★ 性能关键：筛选**在读盘之前**生效。
//   用户实测读盘是唯一瓶颈（24251ms，匹配仅 64ms），因此筛选能在读盘前裁掉文件
//   → 读盘时间**成比例下降**。所以这里的元数据**一律不读正文**（只用 metadataCache + stat）。
//   也因此**暂不支持"字数"筛选**（字数必须读正文，会破坏"先筛后读"）——留待以后按需开启。

import { App, TFile } from "obsidian";

/** 不支持字数的原因见文件头（字数需读正文，会抵消"先筛后读"的收益）。 */
export type FilterKind =
	| "tag"
	| "path"
	| "status"
	| "rating"
	| "progress"
	| "dateCreated"
	| "dateModified"
	| "dateStart"
	| "dateDone"
	| "idle"
	| "overdue"
	/** 2026-10-06：本次检索里判过「相关」（靠 queryHash 归因，非全局属性） */
	| "related"
	/** 2026-10-06：本次检索里判过「不相关」 */
	| "unrelated"
	/**
	 * 2026-11-22：任意 frontmatter 属性（频道视图引入）。
	 * 与其它 kind 的区别：它自己不知道该比较哪个字段，属性名放在 `FilterChip.propKey`。
	 * 求值仍然只用 metadataCache（不读正文），所以不影响「先筛后读」。
	 */
	| "prop";

export const FILTER_KIND_LABEL: Record<FilterKind, string> = {
	tag: "标签",
	path: "路径/文件夹",
	status: "阅读状态",
	rating: "评分",
	progress: "阅读进度",
	dateCreated: "创建日期",
	dateModified: "修改日期",
	dateStart: "开始阅读日",
	dateDone: "已读日期",
	idle: "久未动",
	overdue: "超期未读完",
	related: "本次判为相关",
	unrelated: "本次判为不相关",
	prop: "属性",
};

/** 「任意属性」条件的判断方式。 */
export type PropOp = "contains" | "eq" | "anyOf" | "num" | "date" | "empty" | "notEmpty";

export const PROP_OP_LABEL: Record<PropOp, string> = {
	contains: "包含",
	eq: "等于",
	anyOf: "属于任一",
	num: "数值/区间",
	date: "日期/区间",
	empty: "为空",
	notEmpty: "非空",
};

/** 一条筛选条件。negate=排除；or=进"任一满足"组。 */
export interface FilterChip {
	id: string;
	kind: FilterKind;
	/** 取值：标签名/路径前缀/状态/比较表达式(>=4、>=2026-01-01、2026-01-01~2026-06-30)/"是" */
	value: string;
	negate?: boolean;
	or?: boolean;
	/** kind="prop" 时：属性名（展示保留原样，比较时 trim + 小写归一）。 */
	propKey?: string;
	/** kind="prop" 时：判断方式，缺省 "contains"。 */
	propOp?: PropOp;
}

/** 文档元数据（**不读正文**即可获得，用于先筛后读）。 */
export interface DocMeta {
	path: string;
	ctime: number;
	mtime: number;
	tags: string[];
	status: string;
	rating: number;
	progress: number;
	start?: string;
	done?: string;
	plan?: string;
	idle: boolean;
	overdue: boolean;
	/**
	 * 按需填充：**只装 chips 里出现过的属性名**，不整份拷 frontmatter。
	 * DocMeta 要为每个文件构造一次，全拷会把内存放大几倍（频道视图可能有上千条）。
	 */
	props?: Record<string, unknown>;
}

/** 久未动阈值（与书架 IDLE_DAYS 保持一致）。 */
const IDLE_DAYS = 90;

function num(v: unknown): number {
	if (typeof v === "number") return v;
	if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
	return 0;
}

function str(v: unknown): string | undefined {
	return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function dayKey(ms: number): string {
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ── 任意属性（kind="prop"）──────────────────────────────────────────
// 三个坑（方案 §5.3，全部有单测）：
//   ① 数组值被 `str()` 吃掉 → 条件恒 false 且不报错（最难查）；
//   ② 键名大小写不敏感但保留原样，还可能带尾空格 → 比较前归一、展示保留原样；
//   ③ 嵌套对象不展开 → 只比原始值，递归会让"等于"变得不可预期。

/** 属性名归一：trim + 小写（中文不受影响）。 */
export function normPropKey(k: string): string {
	return (k ?? "").trim().toLowerCase();
}

/** 按归一后的键取值；找不到返回 undefined（与"值为空"区分）。 */
export function propLookup(props: Record<string, unknown> | undefined, key: string): unknown {
	if (!props) return undefined;
	const want = normPropKey(key);
	if (!want) return undefined;
	for (const k of Object.keys(props)) {
		if (normPropKey(k) === want) return props[k];
	}
	return undefined;
}

/** 属性值摊平成字符串数组（数组 = 任一元素；标量 = 单元素；对象 = 空）。 */
export function propElements(v: unknown): string[] {
	if (v === null || v === undefined) return [];
	if (Array.isArray(v)) return v.flatMap((x) => propElements(x));
	if (v instanceof Date) return Number.isNaN(v.getTime()) ? [] : [dayKey(v.getTime())];
	if (typeof v === "string") return v.trim() ? [v.trim()] : [];
	if (typeof v === "number") return Number.isFinite(v) ? [String(v)] : [];
	if (typeof v === "boolean") return [v ? "true" : "false"];
	return [];
}

/** 属性是否为空：缺失、空串、空数组、嵌套对象都算空。 */
export function propIsEmpty(v: unknown): boolean {
	return propElements(v).length === 0;
}

/** chips 里出现过的属性名（构造 DocMeta 时只取这些键，不整份拷 frontmatter）。 */
export function collectPropKeys(chips: readonly FilterChip[]): string[] {
	const set = new Set<string>();
	for (const c of chips) {
		if (c.kind !== "prop") continue;
		const k = (c.propKey ?? "").trim();
		if (k) set.add(k);
	}
	return [...set];
}

/** 属性条件求值。 */
function propMatches(chip: FilterChip, meta: DocMeta): boolean {
	const key = (chip.propKey ?? "").trim();
	if (!key) return false;
	const raw = propLookup(meta.props, key);
	const op: PropOp = chip.propOp ?? "contains";
	const expr = (chip.value ?? "").trim();
	switch (op) {
		case "empty":
			return propIsEmpty(raw);
		case "notEmpty":
			return !propIsEmpty(raw);
		case "num":
			return propElements(raw).some(
				(s) => Number.isFinite(Number(s)) && compareNum(Number(s), expr),
			);
		case "date":
			return propElements(raw).some((s) => compareDate(s.slice(0, 10), expr));
		case "eq": {
			const want = expr.toLowerCase();
			return propElements(raw).some((s) => s.toLowerCase() === want);
		}
		case "anyOf": {
			const wants = expr
				.split("|")
				.map((s) => s.trim().toLowerCase())
				.filter(Boolean);
			if (!wants.length) return false;
			return propElements(raw).some((s) => wants.includes(s.toLowerCase()));
		}
		case "contains":
		default: {
			if (!expr) return false;
			const want = expr.toLowerCase();
			return propElements(raw).some((s) => s.toLowerCase().includes(want));
		}
	}
}

/**
 * 仅用 metadataCache + stat 构造元数据（**不读正文**）。
 * @param propNames 需要取出的 frontmatter 属性名（只装这些键，见 DocMeta.props）
 */
export function buildDocMeta(
	app: App,
	file: TFile,
	nowMs: number = Date.now(),
	propNames?: readonly string[],
): DocMeta {
	const cache = app.metadataCache.getFileCache(file);
	const fm = (cache?.frontmatter ?? {}) as Record<string, unknown>;
	const tags = (cache?.tags ?? []).map((t) => t.tag.replace(/^#/, ""));
	const status = str(fm["阅读状态"]) ?? "";
	const plan = str(fm["计划日期"]);
	const meta: DocMeta = {
		path: file.path,
		ctime: file.stat.ctime,
		mtime: file.stat.mtime,
		tags,
		status,
		rating: num(fm["评分"]),
		progress: num(fm["阅读进度"]),
		start: str(fm["开始日期"]),
		done: str(fm["已读日期"]),
		plan,
		idle:
			(status === "未读" || status === "在读") &&
			file.stat.mtime > 0 &&
			(nowMs - file.stat.mtime) / 86400000 >= IDLE_DAYS,
		overdue: status === "在读" && !!plan && plan < dayKey(nowMs),
	};
	if (propNames && propNames.length) {
		const props: Record<string, unknown> = {};
		for (const name of propNames) {
			const key = (name ?? "").trim();
			if (!key) continue;
			const raw = propLookup(fm, key);
			if (raw !== undefined) props[key] = raw;
		}
		if (Object.keys(props).length) meta.props = props;
	}
	return meta;
}

/** 数值比较：支持 >=4、<=3、>2、<5、=4、1~6。 */
export function compareNum(actual: number, expr: string): boolean {
	const e = expr.trim();
	if (!e) return true;
	if (e.includes("~")) {
		const [a, b] = e.split("~").map((s) => Number(s.trim()));
		if (Number.isFinite(a) && Number.isFinite(b)) return actual >= a && actual <= b;
	}
	const m = /^(>=|<=|>|<|=)?\s*(-?\d+(?:\.\d+)?)$/.exec(e);
	if (!m) return false;
	const op = m[1] ?? "=";
	const v = Number(m[2]);
	switch (op) {
		case ">=":
			return actual >= v;
		case "<=":
			return actual <= v;
		case ">":
			return actual > v;
		case "<":
			return actual < v;
		default:
			return actual === v;
	}
}

/** 日期比较：支持 >=YYYY-MM-DD、<=YYYY-MM-DD、=YYYY-MM-DD、起~止（字符串比较即可）。 */
export function compareDate(actual: string | undefined, expr: string): boolean {
	if (!actual) return false;
	const e = expr.trim();
	if (!e) return true;
	if (e.includes("~")) {
		const [a, b] = e.split("~").map((s) => s.trim());
		return actual >= a && actual <= b;
	}
	const m = /^(>=|<=|>|<|=)?\s*(\d{4}-\d{2}-\d{2})$/.exec(e);
	if (!m) return false;
	const op = m[1] ?? "=";
	const v = m[2];
	switch (op) {
		case ">=":
			return actual >= v;
		case "<=":
			return actual <= v;
		case ">":
			return actual > v;
		case "<":
			return actual < v;
		default:
			return actual === v;
	}
}

/** 单条 chip 是否命中（未取反的原始判定）。 */
export function chipMatches(chip: FilterChip, meta: DocMeta): boolean {
	const v = (chip.value ?? "").trim();
	switch (chip.kind) {
		case "tag": {
			if (!v) return false;
			const t = v.replace(/^#/, "");
			// 支持子标签：#读书 命中 #读书/技术
			return meta.tags.some((x) => x === t || x.startsWith(t + "/"));
		}
		case "path": {
			if (!v) return false;
			return meta.path.startsWith(v.replace(/^\.?\//, ""));
		}
		case "status":
			return !!v && meta.status === v;
		case "rating":
			return compareNum(meta.rating, v);
		case "progress":
			return compareNum(meta.progress, v);
		case "dateCreated":
			return compareDate(dayKey(meta.ctime), v);
		case "dateModified":
			return compareDate(dayKey(meta.mtime), v);
		case "dateStart":
			return compareDate(meta.start, v);
		case "dateDone":
			return compareDate(meta.done, v);
		case "idle":
			return meta.idle;
		case "overdue":
			return meta.overdue;
		case "prop":
			return propMatches(chip, meta);
		case "related":
		case "unrelated":
			// 反馈类筛选查的是 settings 里的反馈表（settings.searchFeedback），
			// **不是文档元数据**，所以本函数无从判断 —— 真正的求值在视图层
			// applyFilters 里先行分流（见 ai-search-view.ts）。
			// 此处显式返回 true只为满足 switch 穷尽性；调用方保证不会把这两类
			// chip 传进 passesFilters。
			return true;
	}
}

/**
 * 整组筛选是否通过。
 * 顺序：AND 组 → OR 组（组内任一）→ **排除组最后剔除**（不参与 OR）。
 */
export function passesFilters(chips: FilterChip[], meta: DocMeta): boolean {
	if (!chips.length) return true;
	const andChips: FilterChip[] = [];
	const orChips: FilterChip[] = [];
	const notChips: FilterChip[] = [];
	for (const c of chips) {
		if (c.negate) notChips.push(c);
		else if (c.or) orChips.push(c);
		else andChips.push(c);
	}
	if (!andChips.every((c) => chipMatches(c, meta))) return false;
	if (orChips.length && !orChips.some((c) => chipMatches(c, meta))) return false;
	// 排除永远按 AND 语义剔除
	if (!notChips.every((c) => !chipMatches(c, meta))) return false;
	return true;
}

/** chip 的人话标签（回显用）。 */
export function describeChip(chip: FilterChip): string {
	const label = FILTER_KIND_LABEL[chip.kind] ?? chip.kind;
	const v = (chip.value ?? "").trim();
	const mark = chip.negate ? "⊘ " : chip.or ? "或 " : "";
	// 属性条件要说清"哪个属性 + 怎么判断"，否则「属性：联邦」看不出是包含还是等于。
	if (chip.kind === "prop") {
		const key = (chip.propKey ?? "").trim() || "（未选属性）";
		const op = PROP_OP_LABEL[chip.propOp ?? "contains"];
		const val = chip.propOp === "empty" || chip.propOp === "notEmpty" ? "" : v;
		return `${mark}${key} ${op}${val ? ` ${val}` : ""}`;
	}
	const base =
		chip.kind === "idle" || chip.kind === "overdue" ? label : `${label}${v ? `：${v}` : ""}`;
	return `${mark}${base}`;
}
