/**
 * 属性值归一化与匹配 —— P0 引擎共享契约（设计文档 §4 / 缺陷 C1）。
 *
 * 为什么单独一层：UI 上**显示的值**与引擎**判定用的值**必须同源，
 * 否则会出现「预览说值不匹配、用户看着一模一样」的静默误解。
 *
 * 纯函数、零 obsidian 运行期依赖，便于 jest 单独钉死。
 * 属性索引构建（`buildPropertyIndex` / `PropUsage`）留到视图期，见设计文档 §4。
 */

export type PropKind = "number" | "date" | "datetime" | "boolean" | "link" | "list" | "text";

/** 值匹配口径：canonical=归一（`7`=`"7"`、日期三写法同值）；exact=原文精确。 */
export type MatchMode = "canonical" | "exact";

const ISO_DATE_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
const DATE_TIME_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const LINK_RE = /^\[\[([^\]]+)\]\]$/;

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

function isoFromDate(d: Date): string {
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 把原始值拆成「参与匹配的元素」：数组 → 各元素；标量 → 单元素；null/undefined → 空。 */
export function valueElements(raw: unknown): unknown[] {
	if (raw === undefined || raw === null) return [];
	if (Array.isArray(raw)) return raw;
	return [raw];
}

/** 单个元素类型推断（数组请先用 valueElements 拆）。 */
export function inferKind(raw: unknown): PropKind {
	if (Array.isArray(raw)) return "list";
	if (raw instanceof Date) return "datetime";
	if (typeof raw === "number") return "number";
	if (typeof raw === "boolean") return "boolean";
	if (typeof raw === "string") {
		const s = raw.trim();
		if (LINK_RE.test(s)) return "link";
		if (DATE_TIME_RE.test(s)) return "datetime";
		if (ISO_DATE_RE.test(s)) return "date";
		return "text";
	}
	return "text";
}

/**
 * 标量归一化：让「同一语义的不同写法」得到同一个 key。
 *  - `7` 与 `"7"` → `"7"`
 *  - `Date` / `2026-9-25` / `2026-09-25` → `2026-09-25`
 *  - `[[X]]` / `[[X|别名]]` → `X`
 *  - `true` 与 `"true"` → `"true"`
 * 大小写**默认区分**（`是` 与 `True` 未必同义，设计文档 §4）。
 */
export function canonicalScalar(raw: unknown): string {
	if (raw instanceof Date) return isoFromDate(raw);
	if (typeof raw === "number") return String(raw);
	if (typeof raw === "bigint") return String(raw);
	if (typeof raw === "boolean") return raw ? "true" : "false";
	if (typeof raw === "string") {
		const s = raw.trim();
		const link = LINK_RE.exec(s);
		if (link) return link[1].split("|")[0].split("#")[0].trim();
		const dt = DATE_TIME_RE.exec(s);
		if (dt) {
			return `${dt[1]}-${pad2(Number(dt[2]))}-${pad2(Number(dt[3]))} ${pad2(Number(dt[4]))}:${dt[5]}`;
		}
		const d = ISO_DATE_RE.exec(s);
		if (d) return `${d[1]}-${pad2(Number(d[2]))}-${pad2(Number(d[3]))}`;
		return s;
	}
	if (raw !== null && typeof raw === "object") {
		// 嵌套对象 frontmatter 不归一化为 [object Object]，避免所有对象被当成同一个值
		try {
			return JSON.stringify(raw);
		} catch {
			return "<object>";
		}
	}
	return String(raw);
}

/** 单元素匹配：exact=原文精确（`String` 相等）；canonical=归一后相等（默认）。 */
export function scalarMatches(
	cur: unknown,
	want: unknown,
	mode: MatchMode = "canonical",
): boolean {
	if (mode === "exact") return String(cur) === String(want);
	return canonicalScalar(cur) === canonicalScalar(want);
}

/**
 * 值匹配（任一元素命中即真）—— **修缺陷 C2 的核心**。
 *
 * 旧实现 `String(list) === want`：对 `["a"]` 恰好等于 `"a"` → 误命中（删错整键）；
 * 对 `["a","b"]` → `"a,b"` → 永远不命中（静默失效）。改成逐元素比较，语义稳定。
 */
export function valueMatches(
	cur: unknown,
	want: unknown,
	mode: MatchMode = "canonical",
): boolean {
	return valueElements(cur).some((el) => scalarMatches(el, want, mode));
}

// ─────────────────────── 属性索引（视图用，纯函数） ───────────────────────

/** Obsidian 系统字段（不是用户属性）：打标但不参与清理。 */
export const SYSTEM_PROPS: readonly string[] = ["tags", "aliases", "cssclasses"];

/** 值是否为空（缺省 / 空串 / 空数组）→ 归入「空值桶」。 */
export function isEmptyValue(v: unknown): boolean {
	return v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
}

/** 单个值的展示原文（保留 [[X]] / 2026-09-25 的写法；Date → ISO；对象 → JSON 截断）。 */
export function displayScalar(v: unknown): string {
	if (v instanceof Date) {
		return `${v.getFullYear()}-${pad2(v.getMonth() + 1)}-${pad2(v.getDate())}`;
	}
	if (v !== null && typeof v === "object") {
		// 嵌套对象 frontmatter（如 words: { ... }）不应显示成 [object Object]
		try {
			const s = JSON.stringify(v);
			return s.length > 40 ? s.slice(0, 37) + "…" : s;
		} catch {
			return "（复杂值）";
		}
	}
	return String(v);
}

/** 属性下一个「值」及其所属文件。 */
export interface PropValue {
	/** 归一化 key（同值合并用）。 */
	canon: string;
	/** 展示原文。 */
	display: string;
	kind: PropKind;
	/** 带该值的文件路径。 */
	files: string[];
}

/** 一个属性（frontmatter 键）在全库的使用画像。 */
export interface PropUsage {
	key: string;
	/** 含该属性（任意值）的文件路径。 */
	files: string[];
	/** 非空值（按 canon 合并）。 */
	values: PropValue[];
	/** 属性存在但值为空的文件（空值桶，固定置底）。 */
	emptyFiles: string[];
	/** 同键混类型可看出来。 */
	kinds: Set<PropKind>;
	/** 不同非空值的个数。 */
	cardinality: number;
	/** 受管字段（插件维护 / 用户私有）。 */
	isManaged: boolean;
	/** 系统字段（tags/aliases/cssclasses）。 */
	isSystem: boolean;
}

/** 索引输入：一篇笔记的路径 + frontmatter。 */
export interface NoteFm {
	path: string;
	frontmatter: Record<string, unknown> | undefined;
}

export interface BuildIndexOptions {
	/** 受管字段名单（由调用方传入，避免本模块依赖 obsidian）。 */
	managedFields?: readonly string[];
}

/**
 * 构建全库属性索引：Map<属性名, PropUsage>。
 *
 * 铁律：**只读**，不改写任何东西；`position` 是 Obsidian 内部字段，跳过。
 * 空值单独进 emptyFiles（不混进值序，设计 I7）。
 */
export function buildPropertyIndex(
	notes: NoteFm[],
	opts: BuildIndexOptions = {},
): Map<string, PropUsage> {
	const managed = new Set((opts.managedFields ?? []).map((s) => s.trim()));
	const index = new Map<string, PropUsage>();
	/** 临时：属性 → (canon → PropValue)，用于同值合并（收尾后丢弃）。 */
	const vmaps = new Map<string, Map<string, PropValue>>();

	for (const note of notes) {
		const fm = note.frontmatter;
		if (!fm) continue;
		for (const key of Object.keys(fm)) {
			if (key === "position") continue; // Obsidian 内部字段，不是用户属性
			let u = index.get(key);
			if (!u) {
				u = {
					key,
					files: [],
					values: [],
					emptyFiles: [],
					kinds: new Set<PropKind>(),
					cardinality: 0,
					isManaged: managed.has(key.trim()),
					isSystem: SYSTEM_PROPS.includes(key),
				};
				index.set(key, u);
				vmaps.set(key, new Map());
			}
			u.files.push(note.path);
			const raw = fm[key];
			if (isEmptyValue(raw)) {
				u.emptyFiles.push(note.path);
				continue;
			}
			const vmap = vmaps.get(key)!;
			for (const el of valueElements(raw)) {
				const canon = canonicalScalar(el);
				let pv = vmap.get(canon);
				if (!pv) {
					pv = { canon, display: displayScalar(el), kind: inferKind(el), files: [] };
					vmap.set(canon, pv);
					u.values.push(pv);
				}
				pv.files.push(note.path);
				u.kinds.add(pv.kind);
			}
		}
	}

	for (const u of index.values()) {
		u.values.sort(compareValues);
		u.cardinality = u.values.length;
	}
	return index;
}

/** 值排序：数值/日期走值大小（避免 `10 < 2`），其余按展示文本字典序。 */
export function compareValues(a: PropValue, b: PropValue): number {
	const numeric = (k: PropKind) => k === "number" || k === "date" || k === "datetime";
	if (numeric(a.kind) && numeric(b.kind)) {
		const na = Number(a.canon.slice(0, 10).replace(/[-: ]/g, ""));
		const nb = Number(b.canon.slice(0, 10).replace(/[-: ]/g, ""));
		if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
	}
	return a.display.localeCompare(b.display);
}

export interface PropertyUniverse {
	/** 属性索引（仅「≥1 篇在用」的属性）。 */
	index: Map<string, PropUsage>;
	/** 登记表里有、但 0 篇在用的孤儿属性名（已排序）。 */
	orphans: string[];
	/** 全部属性名 = 实际使用 ∪ 登记表（已排序）。 */
	allKeys: string[];
}

/**
 * 合并「Obsidian 属性类型登记表（`.obsidian/types.json`）」的键：
 * 登记过但 0 篇在使用 = 孤儿属性（用户明确口径）。
 * 只读合并，不写回登记表。
 */
export function mergeRegistry(
	index: Map<string, PropUsage>,
	registered: readonly string[],
): PropertyUniverse {
	const orphans: string[] = [];
	for (const raw of registered) {
		const k = String(raw ?? "").trim();
		if (!k || index.has(k)) continue;
		orphans.push(k);
	}
	orphans.sort((a, b) => a.localeCompare(b));
	const allKeys = Array.from(new Set([...index.keys(), ...registered.map((s) => String(s).trim()).filter(Boolean)]));
	allKeys.sort((a, b) => a.localeCompare(b));
	return { index, orphans, allKeys };
}

// ─────────────────────── 值归并（P2：高基数护栏，§5） ───────────────────────

/**
 * 值树节点：属性展开后的展示单元。
 * - `kind: "value"` = 叶子（一个具体值，可点开看文件）。
 * - `kind: "bucket"` = 中间桶（日期「年/年月」、数字「区间」、文本「其余 N」），可再展开。
 * 铁律：文件不跨兄弟重复计数——每个文件的值只落在一个精确桶里（年/月/区间/其余互斥）。
 */
export interface ValueNode {
	/** 属性内唯一 key（折叠状态用）。 */
	nodeKey: string;
	display: string;
	kind: "value" | "bucket";
	/** 该节点覆盖的文件数（叶子=值自身；桶=子节点之和）。 */
	count: number;
	/** 仅叶子：对应的原始值（含 files）。 */
	value?: PropValue;
	/** 仅桶：子节点。 */
	children?: ValueNode[];
}

export interface BucketOptions {
	/** 文本/链接值超过此数 → 只给 Top N + 「其余 N 个」（默认 20，§5）。 */
	maxFlat?: number;
	/** 数字值目标分桶数（默认 12，§5）。 */
	numberBuckets?: number;
}

function leafOf(v: PropValue, key: string): ValueNode {
	return { nodeKey: key, display: v.display, kind: "value", count: v.files.length, value: v };
}

/** 日期/日期时间：按 「年 → 年月」 两级桶（canon 形如 `2026-09-25T..`，非年份值入「其他」）。 */
function bucketDates(values: PropValue[]): ValueNode[] {
	const yearRe = /^\d{4}/;
	const byYear = new Map<string, PropValue[]>();
	for (const v of values) {
		const y = yearRe.test(v.canon) ? v.canon.slice(0, 4) : "其他";
		if (!byYear.has(y)) byYear.set(y, []);
		byYear.get(y)!.push(v);
	}
	const years = Array.from(byYear.keys()).sort();
	return years.map((y) => {
		const yrVals = byYear.get(y)!;
		const byMonth = new Map<string, PropValue[]>();
		for (const v of yrVals) {
			const m = y !== "其他" && /^\d{4}-\d{2}/.test(v.canon) ? v.canon.slice(0, 7) : "其他";
			if (!byMonth.has(m)) byMonth.set(m, []);
			byMonth.get(m)!.push(v);
		}
		const months = Array.from(byMonth.keys()).sort();
		const monthNodes = months.map((m) => ({
			nodeKey: "m:" + m,
			display: m,
			kind: "bucket" as const,
			count: byMonth.get(m)!.reduce((s, v) => s + v.files.length, 0),
			children: byMonth.get(m)!.map((v) => leafOf(v, "d:" + v.canon)),
		}));
		return {
			nodeKey: "y:" + y,
			display: y,
			kind: "bucket" as const,
			count: yrVals.reduce((s, v) => s + v.files.length, 0),
			children: monthNodes,
		};
	});
}

/** 数字：按整数区间分桶（≥13 个不同值才分，否则平铺；非数值入「其他」）。 */
function bucketNumbers(values: PropValue[], target: number): ValueNode[] {
	const nums = values
		.map((v) => ({ v, n: Number(v.canon) }))
		.filter((x) => Number.isFinite(x.n));
	const others = values.filter((v) => !Number.isFinite(Number(v.canon)));
	if (nums.length === 0) return others.map((v) => leafOf(v, "n:" + v.canon));
	const sorted = nums.slice().sort((a, b) => a.n - b.n);
	const min = sorted[0].n;
	const max = sorted[sorted.length - 1].n;
	if (sorted.length <= 12 || max === min) {
		const flat = sorted.map((x) => leafOf(x.v, "n:" + x.v.canon));
		return others.length ? [...flat, bucketOthers(others)] : flat;
	}
	const size = Math.max(1, Math.ceil((max - min) / target));
	const buckets = new Map<number, PropValue[]>();
	for (const x of sorted) {
		const b = Math.floor((x.n - min) / size);
		if (!buckets.has(b)) buckets.set(b, []);
		buckets.get(b)!.push(x.v);
	}
	const last = size > 0 ? Math.floor((max - min) / size) : 0;
	const out = Array.from(buckets.entries())
		.sort((a, b) => a[0] - b[0])
		.map(([b, bVals]) => {
			const lo = min + b * size;
			const hi = b === last ? max : min + (b + 1) * size - 1;
			return {
				nodeKey: "r:" + b,
				display: fmtNum(lo) + "–" + fmtNum(hi),
				kind: "bucket" as const,
				count: bVals.reduce((s, v) => s + v.files.length, 0),
				children: bVals.map((v) => leafOf(v, "n:" + v.canon)),
			};
		});
	return others.length ? [...out, bucketOthers(others)] : out;
}

function bucketOthers(rest: PropValue[]): ValueNode {
	return {
		nodeKey: "other",
		display: "其他 " + rest.length + " 个",
		kind: "bucket",
		count: rest.reduce((s, v) => s + v.files.length, 0),
		children: rest.map((v) => leafOf(v, "x:" + v.canon)),
	};
}

function fmtNum(n: number): string {
	return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

/** 文本/链接：≤ maxFlat 平铺；超过则按频率 Top N + 「其余 N 个」桶（§5）。 */
function bucketText(values: PropValue[], maxFlat: number): ValueNode[] {
	if (values.length <= maxFlat) return values.map((v) => leafOf(v, "t:" + v.canon));
	const byCount = values.slice().sort((a, b) => b.files.length - a.files.length || a.display.localeCompare(b.display));
	const top = byCount.slice(0, maxFlat);
	const rest = byCount.slice(maxFlat);
	const restNode: ValueNode = {
		nodeKey: "rest",
		display: "其余 " + rest.length + " 个",
		kind: "bucket",
		count: rest.reduce((s, v) => s + v.files.length, 0),
		children: rest.map((v) => leafOf(v, "t:" + v.canon)),
	};
	return [...top.map((v) => leafOf(v, "t:" + v.canon)), restNode];
}

/**
 * 把属性的「值列表」归并为可渲染的值树（P2 核心）。
 * 策略（§5）：
 *  - date/datetime → 年/年月 两级桶（值几乎与文件 1:1 时，平铺 351 行零信息）。
 *  - number → 整数区间桶（≥13 个不同值才分）。
 *  - text/link → 超 maxFlat 折成 Top N + 「其余 N 个」。
 *  - list → 元素已是独立值，平铺即可（上层已拆分）。
 * 纯函数，便于单测。
 */
export function buildValueTree(usage: PropUsage, opts: BucketOptions = {}): ValueNode[] {
	const maxFlat = opts.maxFlat ?? 20;
	const numberBuckets = opts.numberBuckets ?? 12;
	const vals = usage.values;
	if (vals.length === 0) return [];
	if (usage.kinds.size === 0) return vals.map((v) => leafOf(v, "t:" + v.canon));
	const hasDate = Array.from(usage.kinds).some((k) => k === "date" || k === "datetime");
	const hasNum = Array.from(usage.kinds).some((k) => k === "number");
	if (hasDate) return bucketDates(vals);
	if (hasNum) return bucketNumbers(vals, numberBuckets);
	return bucketText(vals, maxFlat);
}
