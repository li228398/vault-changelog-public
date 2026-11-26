/**
 * 摘录自动分流 · **纯计算核心**（零 Obsidian 依赖，可独立单测）。
 *
 * 解决什么问题：用户每天建一个「日期汇总笔记」，正文不分类、只用 H1 分主题
 * （`# 联邦` / `# 文史` / …）。本模块把每个 H1 子树**路由**到该主题专属的收件箱文件：
 *
 *     收件箱/联邦/联邦.md、收件箱/联邦/联邦-2.md …
 *
 * 设计边界（与 `commands/note-refactor-core.ts` 的分工）：
 *  - 本模块**只产出计划**（`RoutePlan`），一个字都不写盘；
 *  - 真正的读盘 / 写盘 / 回滚在后续的执行层，这样"算得对不对"能被单测钉死。
 *
 * 三条最容易做错的规则，都在这里定死：
 *  ① 被移内容的分组标题**丢掉**（它与目标目录名、模板里的 H1 重复），其余标题 **+1 级**
 *     塞进批次 H2 之下 —— 否则折叠大纲时批次包不住内容，且下一次按标题拆分必然拆错。
 *  ② 批次标题 = `<日期> · <主题>`：同一批会同时进多个主题文件，只写日期会产生多个
 *     完全相同的 H2（大纲插件是全库查重的，会当成跨文档重复报出来）。
 *  ③ 装填目标用**滚动查找 + 阈值滞后**：先看最新那个装不装得下，装不下才开新文件。
 *     若改成"最后一个满了就新建"，阈值附近会出现"每个批次都新建一个小文件"的爆炸。
 */

import { countWords } from "../backends/diff";
import { normPath, basenameOf, dirnameOf } from "./auto-number";
import {
	collectLevelSections,
	collectHeadingTexts,
	dropFirstHeading,
	shiftHeadings,
	stripFrontmatter,
	sanitizeName,
	trimBlankEdges,
} from "./outline-sections";

// ─────────────────────────── 配置 ───────────────────────────

/**
 * 一套分流配置 = 一次分流要用的全部参数。
 *
 * 为什么必须把它从设置里**拆成独立一层**（也就是「为什么以前缺多套配置」）：
 * 一级分流的每个口径都在这几个字段里，而「二级细分」不过是同一套机制**换一组参数再跑一遍**
 * （换模板 / 换路由根 / 换分组层级）。如果全局只有一份，跑二级就得先把一级的配置改掉，
 * 跑完再改回来 —— 改回之前一级处于"参数是二级的"这种半损坏状态，
 * 期间任何一次误执行都会把内容写错地方。多套配置就是让这两套参数**并存**。
 */
export interface RefactorRoutingProfile {
	/** 配置名（设置页与二级派生都用它做标识） */
	name: string;
	/** 模板文件路径（md）。正文只写 H1 + 主题名，其余内容忽略 */
	templatePath: string;
	/** 按哪一层级分组：1 = H1（默认）；二级细分常用 3 = H3 */
	groupLevel: number;
	/** 路由根（相对 vault 根）。主题目录与主题文件都建在它下面 */
	routeRoot: string;
	/** 目标字数阈值；<= 0 表示不限制 */
	targetWords: number;
	/** 阈值滞后比例（0.1 = 装到 110% 才算满），防"半满就废掉"与文件数失控 */
	hysteresis: number;
	/** 批次位置：bottom = 追加到末尾（默认）/ top = 新批次在最前 */
	insertPosition: "bottom" | "top";
	/** 是否插入批次标题（关掉时内容保持原级、直接接上，也不再写来源行） */
	insertBatchHeading: boolean;
	/** 未匹配主题怎么办：skip = 跳过并在计划里标出（默认）/ inbox = 落 `<routeRoot>/_未分类/` */
	unmatched: "skip" | "inbox";
	/** 主题别名：{ "联邦": ["联邦制", "1 联邦"] } */
	aliases: Record<string, string[]>;
	/** 例外：主题 → 基准文件路径（覆盖推导规则） */
	overrides: Record<string, string>;
}

export const DEFAULT_REFACTOR_PROFILE: RefactorRoutingProfile = {
	name: "一级分流",
	templatePath: "",
	groupLevel: 1,
	routeRoot: "收件箱",
	targetWords: 8000,
	hysteresis: 0.1,
	insertPosition: "bottom",
	insertBatchHeading: true,
	unmatched: "skip",
	aliases: {},
	overrides: {},
};

export interface RefactorRoutingSettings {
	enabled: boolean;
	/** 配置列表（第 1 套为默认）。**永不为空** —— 空则补一套默认，否则命令入口无参数可用 */
	profiles: RefactorRoutingProfile[];
	/** 当前使用 / 正在编辑第几套（越界自动收敛） */
	activeIndex: number;
	/** 撤销栈深度（执行层用；与具体配置无关） */
	undoDepth: number;
}

export const DEFAULT_REFACTOR_ROUTING: RefactorRoutingSettings = {
	enabled: false,
	profiles: [{ ...DEFAULT_REFACTOR_PROFILE }],
	activeIndex: 0,
	undoDepth: 3,
};

/** 未匹配主题的落点目录名（`unmatched === "inbox"` 时用）。下划线前缀 = 不进收件箱列表。 */
export const UNMATCHED_FOLDER = "_未分类";

/** 路由产物写在 frontmatter 上的标记键：收件箱视图据此跳过"已分类归档"，避免当"待分流"刷屏。 */
export const ROUTE_MARKER_KEY = "路由";

/** 数字兜底：非法值一律回落默认。 */
function numOr(v: unknown, d: number): number {
	return Number.isFinite(Number(v)) ? Number(v) : d;
}

/**
 * 单套配置兜底：逐字段补默认值。
 *
 * 为什么每次都要过一遍：`Object.assign` 是浅合并，老 data.json 里一个残缺对象
 * 会整体覆盖默认值，于是 `targetWords` 变成 undefined、`routeRoot` 变成空串，
 * 执行层会算出诡异路径却不报错。
 */
export function normalizeRefactorProfile(raw: unknown): RefactorRoutingProfile {
	const s = (raw && typeof raw === "object" ? raw : {}) as Partial<RefactorRoutingProfile>;
	const aliases = s.aliases && typeof s.aliases === "object" ? s.aliases : {};
	const overrides = s.overrides && typeof s.overrides === "object" ? s.overrides : {};
	return {
		name: String(s.name ?? "").trim() || DEFAULT_REFACTOR_PROFILE.name,
		templatePath: String(s.templatePath ?? "").trim(),
		groupLevel: Math.min(6, Math.max(1, Math.round(numOr(s.groupLevel, 1)))),
		routeRoot: normPath(String(s.routeRoot ?? "").trim()),
		targetWords: numOr(s.targetWords, DEFAULT_REFACTOR_PROFILE.targetWords),
		hysteresis: Math.max(0, numOr(s.hysteresis, DEFAULT_REFACTOR_PROFILE.hysteresis)),
		insertPosition: s.insertPosition === "top" ? "top" : "bottom",
		insertBatchHeading: s.insertBatchHeading !== false,
		unmatched: s.unmatched === "inbox" ? "inbox" : "skip",
		aliases: { ...aliases },
		overrides: { ...overrides },
	};
}

/**
 * 老 data.json 兜底 + **单份 → 多份的迁移**。
 *
 * 迁移规则：读不到 `profiles` 数组、但顶层有老版的扁平字段（`templatePath` / `routeRoot` …）时，
 * 把那些字段原样收成第 1 套配置。**不能丢**——用户可能已经在测试库里配好了模板与路由根，
 * 直接给默认值等于把他的配置清空。
 */
export function normalizeRefactorRouting(raw: unknown): RefactorRoutingSettings {
	const s = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown> & {
		profiles?: unknown;
		activeIndex?: unknown;
	};
	const legacyProfile = (): RefactorRoutingProfile => {
		const p = normalizeRefactorProfile(s);
		// 老版没有 name 字段；且 routeRoot 允许空（老默认值是「收件箱」，这里保持向后兼容）
		return {
			...p,
			name: typeof s.name === "string" && s.name.trim() ? s.name.trim() : "一级分流",
			routeRoot: p.routeRoot || DEFAULT_REFACTOR_PROFILE.routeRoot,
		};
	};

	const list = Array.isArray(s.profiles)
		? s.profiles.map((p) => normalizeRefactorProfile(p))
		: null;
	const profiles = list && list.length > 0 ? list : [legacyProfile()];

	const rawIndex = Math.round(numOr(s.activeIndex, 0));
	return {
		enabled: s.enabled === true,
		profiles,
		activeIndex: Math.min(profiles.length - 1, Math.max(0, rawIndex)),
		undoDepth: Math.min(10, Math.max(1, Math.round(numOr(s.undoDepth, DEFAULT_REFACTOR_ROUTING.undoDepth)))),
	};
}

/** 取「当前使用」的那套配置（下标越界时回落第 1 套）。 */
export function activeProfile(s: RefactorRoutingSettings): RefactorRoutingProfile {
	return s.profiles[s.activeIndex] ?? s.profiles[0] ?? { ...DEFAULT_REFACTOR_PROFILE };
}

export interface SubProfileHint {
	/** 派生出来的二级配置（尚未保存，调用方确认后再入库） */
	profile: RefactorRoutingProfile;
	/** 二级分组层级（= 一级内容搬过去之后所处的层级） */
	level: number;
	/** 二级模板路径（可能还没创建，调用方负责先建） */
	templatePath: string;
	/** 源文件所在目录（二级路由根）；为空表示文件在库根，二级不成立 */
	dir: string;
}

/** 文件名去扩展名（wikilink 与题名拼接都用它）。 */
function stemOf(path: string): string {
	return basenameOf(normPath(path)).replace(/\.md$/i, "");
}

/** 子模板目录名（下划线前缀 = 与主题目录区分开，也不会被当成主题）。 */
export const SUB_TEMPLATE_FOLDER = "_模板";

/**
 * 由一级配置派生「就当前文件做二级分流」的配置（纯函数，便于单测）。
 *
 * 三处必须这么算，否则二级会写错地方：
 *  ① **分组层级**：一级搬进去的内容整体降了级（批次标题占了 `groupLevel+1`，正文落在 `groupLevel+2`）；
 *     关掉批次标题时只降 1 级。二级要按**正文那一层**分组，否则会拆到批次标题上。
 *  ② **路由根** = 源文件所在目录：二级主题目录要建在该主题目录底下（`收件箱/联邦/<子主题>/…`）。
 *  ③ **别名与例外一律清空**：它们是上一级的东西，继承下来会把二级主题指到一级的落点上。
 */
export function deriveSubProfile(base: RefactorRoutingProfile, sourcePath: string): SubProfileHint {
	const dir = dirnameOf(normPath(sourcePath));
	const stem = stemOf(sourcePath);
	const level = Math.min(6, Math.max(1, base.groupLevel + (base.insertBatchHeading ? 2 : 1)));
	const templatePath = dir ? `${dir}/${SUB_TEMPLATE_FOLDER}/${stem}-子主题.md` : "";
	return {
		dir,
		level,
		templatePath,
		profile: {
			...base,
			name: `${base.name} › ${stem}`,
			groupLevel: level,
			routeRoot: dir,
			templatePath,
			aliases: {},
			overrides: {},
		},
	};
}

/** 已经有了等价的配置吗（同一路由根 + 同一模板 + 同一层级）——保存二级配置前先查重。 */
export function findProfileIndex(
	profiles: RefactorRoutingProfile[],
	probe: RefactorRoutingProfile,
): number {
	return profiles.findIndex(
		(p) =>
			normPath(p.routeRoot) === normPath(probe.routeRoot) &&
			normPath(p.templatePath) === normPath(probe.templatePath) &&
			p.groupLevel === probe.groupLevel,
	);
}

// ─────────────────────────── 模板解析 ───────────────────────────

export interface TemplateInfo {
	/** 归一化后的主题名（去重、保序 = 模态里的展示顺序） */
	themes: string[];
	/** 归一化后重名的主题（用于「检查模板」报错，不能运行时随机挑一个） */
	duplicates: string[];
}

/** 序号前缀：`1. 联邦` / `1、联邦` / `1 联邦` 都还原成 `联邦`。必须有分隔符，避免把「1919」吃掉。 */
const LEADING_NUMBER_RE = /^\d+\s*(?:[.、)）:：]\s*|\s+)(.+)$/;

/** 主题名归一化：去标题标记、去序号前缀、压缩空白。 */
export function normalizeTheme(raw: string): string {
	let s = (raw ?? "").trim();
	s = s.replace(/^#{1,6}\s*/, ""); // 容忍调用方直接丢标题行进来
	const m = LEADING_NUMBER_RE.exec(s);
	if (m && m[1].trim()) s = m[1];
	return s.replace(/\s+/g, " ").trim();
}

/** 解析模板文件：只认 H1，其余内容（注释、说明）全部忽略。 */
export function parseTemplate(content: string): TemplateInfo {
	const themes: string[] = [];
	const seen = new Set<string>();
	const duplicates: string[] = [];
	for (const line of stripFrontmatter(content ?? "").split("\n")) {
		// 只认 ATX H1（恰好一个 #）。`#联邦`（无空格）在 Obsidian 里不是标题，这里也不认。
		const m = /^[ \t]{0,3}#(?!#)[ \t]+(.*)$/.exec(line);
		if (!m) continue;
		const name = normalizeTheme(m[1]);
		if (!name) continue;
		if (seen.has(name)) {
			if (!duplicates.includes(name)) duplicates.push(name);
			continue;
		}
		seen.add(name);
		themes.push(name);
	}
	return { themes, duplicates };
}

export interface ThemeIndex {
	themes: string[];
	/** 归一化写法（含别名）→ 规范主题名 */
	lookup: Map<string, string>;
}

/** 预建主题查找表（含别名）。一次分流里只建一次，避免每段都重算。 */
export function buildThemeIndex(
	themes: string[],
	aliases: Record<string, string[]> = {},
): ThemeIndex {
	const lookup = new Map<string, string>();
	const normalized: string[] = [];
	for (const t of themes) {
		const canon = normalizeTheme(t);
		if (!canon) continue;
		if (!normalized.includes(canon)) normalized.push(canon);
		if (!lookup.has(canon)) lookup.set(canon, canon);
		const extra = aliases[canon] ?? aliases[t] ?? [];
		for (const a of extra) {
			const na = normalizeTheme(a);
			// 先到先得：别名不得覆盖另一个主题的正式名，否则两个主题会指向同一个目标
			if (na && !lookup.has(na)) lookup.set(na, canon);
		}
	}
	return { themes: normalized, lookup };
}

/** 一个分组标题命中哪个主题（归一化后比对 + 别名兜底）；未命中返回 null。 */
export function matchTheme(rawHeading: string, index: ThemeIndex): string | null {
	const n = normalizeTheme(rawHeading);
	if (!n) return null;
	return index.lookup.get(n) ?? null;
}

// ─────────────────────────── 目标路径 ───────────────────────────

function withMdExt(p: string): string {
	return /\.md$/i.test(p) ? p : `${p}.md`;
}

/**
 * 推导某主题的**基准文件**路径（未超阈值时优先写它）。
 * 默认 `<routeRoot>/<主题>/<主题>.md`；`overrides[主题]` 存在时以它为准。
 */
export function deriveBasePath(
	routeRoot: string,
	theme: string,
	overrides: Record<string, string> = {},
): string {
	const canon = normalizeTheme(theme);
	const ov = overrides[canon] ?? overrides[theme];
	if (ov && normPath(ov)) return withMdExt(normPath(ov));
	const seg = sanitizeName(canon);
	const root = normPath(routeRoot) || DEFAULT_REFACTOR_PROFILE.routeRoot;
	return `${root}/${seg}/${seg}.md`;
}

/** 未匹配主题的基准文件（`unmatched === "inbox"` 时）。 */
export function unmatchedBasePath(routeRoot: string): string {
	const root = normPath(routeRoot) || DEFAULT_REFACTOR_PROFILE.routeRoot;
	return `${root}/${UNMATCHED_FOLDER}/${UNMATCHED_FOLDER}.md`;
}

interface StemExt {
	stem: string;
	ext: string;
}

function splitMd(p: string): StemExt {
	const m = /^(.*?)(\.md)$/i.exec(p);
	return m ? { stem: m[1], ext: m[2] } : { stem: p, ext: ".md" };
}

/** 基准文件与它的溢出兄弟：`联邦.md`(n=1) → `联邦-2.md`(n=2) → `联邦-3.md`(n=3)。 */
export function siblingBasePath(basePath: string, n: number): string {
	const { stem, ext } = splitMd(normPath(basePath));
	return n <= 1 ? `${stem}${ext}` : `${stem}-${n}${ext}`;
}

/**
 * `path` 是不是 `basePath` 的装填候选；是则返回它的序号（基准 = 1），否则 null。
 * 只认「同名」与「同名-N」两种命名 —— 用户自己写在主题目录里的别的笔记，
 * 绝不能被当装填目标（那等于往用户的笔记里偷偷追加内容）。
 */
export function overflowIndex(basePath: string, path: string): number | null {
	const base = normPath(basePath);
	const p = normPath(path);
	if (!base || dirnameOf(p) !== dirnameOf(base)) return null;
	const { ext } = splitMd(base);
	// ⚠️ 基准名要取 basename 再剥扩展名：stem 含目录，拿它比文件名永远不相等。
	const baseName = basenameOf(base);
	const baseStem = baseName.slice(0, baseName.length - ext.length);
	const name = basenameOf(p);
	if (!name.toLowerCase().endsWith(ext.toLowerCase())) return null;
	const fileStem = name.slice(0, name.length - ext.length);
	if (fileStem === baseStem) return 1;
	const m = new RegExp(`^${escapeRegExp(baseStem)}-(\\d+)$`).exec(fileStem);
	return m ? Number(m[1]) : null;
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 该主题当前已有的装填候选，按序号升序（**数字感知**：`-10` 排在 `-2` 之后）。 */
export function candidatePathsForBase(
	basePath: string,
	existingPaths: Iterable<string>,
): string[] {
	const found: { n: number; path: string }[] = [];
	for (const p of existingPaths) {
		const n = overflowIndex(basePath, p);
		if (n === null) continue;
		found.push({ n, path: normPath(p) });
	}
	found.sort((a, b) => a.n - b.n);
	return found.map((f) => f.path);
}

// ─────────────────────────── 滚动装填 ───────────────────────────

export interface FillDecision {
	action: "append" | "create";
	path: string;
	/** 目标文件装填前的字数 */
	currentWords: number;
	/** 装填后的字数 */
	afterWords: number;
}

/**
 * 决定这一批内容写到哪里。
 *
 * 从**最后一个候选往前**找第一个「装得下」的：常见情形下等价于「最新那个能装就追加，
 * 装不进才新建」，但写成查找后，用户手动删掉中间某个文件、或手动调整过顺序都不会出错。
 * 阈值乘 (1 + hysteresis)：见文件头 ③。
 */
export function planFill(args: {
	basePath: string;
	batchWords: number;
	/** 目标文件当前字数；返回 undefined 表示该路径不存在 */
	wordsOf: (path: string) => number | undefined;
	existingPaths: Iterable<string>;
	limit: number;
	hysteresis: number;
}): FillDecision {
	const candidates = candidatePathsForBase(args.basePath, args.existingPaths);
	const cap =
		args.limit > 0 ? args.limit * (1 + Math.max(0, args.hysteresis)) : Number.POSITIVE_INFINITY;

	for (let i = candidates.length - 1; i >= 0; i--) {
		const path = candidates[i];
		const cur = args.wordsOf(path) ?? 0;
		if (cur + args.batchWords <= cap) {
			return { action: "append", path, currentWords: cur, afterWords: cur + args.batchWords };
		}
	}

	// 都装不下（或还没有任何候选）→ 开新文件。序号取已有序号的最大值 + 1，并避开已占用路径。
	const last = candidates.length > 0 ? candidates[candidates.length - 1] : "";
	const lastN = last ? (overflowIndex(args.basePath, last) ?? candidates.length) : 0;
	const taken = new Set<string>();
	for (const p of args.existingPaths) taken.add(normPath(p));
	let n = lastN + 1;
	let path = siblingBasePath(args.basePath, n);
	while (taken.has(path)) {
		n += 1;
		path = siblingBasePath(args.basePath, n);
	}
	return { action: "create", path, currentWords: 0, afterWords: args.batchWords };
}

// ─────────────────────────── 批次块 ───────────────────────────

/** 批次标题行：`## 2026-10-08 · 联邦`；同文件重复时自动加 ` (2)`、` (3)`。 */
export function buildBatchHeading(
	dateISO: string,
	theme: string,
	existingHeadings: Iterable<string>,
): string {
	const base = `${dateISO} · ${normalizeTheme(theme)}`;
	const taken = new Set(existingHeadings);
	if (!taken.has(base)) return `## ${base}`;
	let i = 2;
	while (taken.has(`${base} (${i})`)) i += 1;
	return `## ${base} (${i})`;
}

export interface BatchBlockOptions {
	theme: string;
	/** `YYYY-MM-DD` */
	dateISO: string;
	/** 来源注记，如 `源自 260926 · 第 12–48 行`；不插批次标题时不写 */
	sourceNote?: string;
	/** 目标文件已有的标题文本（批次标题去重） */
	existingHeadings?: Iterable<string>;
	insertBatchHeading: boolean;
}

export interface BatchBlock {
	/** 批次标题行（`## …`）；未插标题时为 null */
	heading: string | null;
	/** 要写进目标文件的完整块（已去首尾空行） */
	block: string;
	/** 这一批的净字数（按最终写入的正文算） */
	words: number;
	/** 正文为空（只有个光秃秃的分组标题）→ 不该搬 */
	empty: boolean;
}

/**
 * 把源文档里的一个分组段落，转成要写进目标文件的批次块（文件头 ① 的实现）。
 * `insertBatchHeading = false` 时：不插标题、不位移、也不写来源行，只丢掉分组标题后原样接上。
 */
export function renderBatchBlock(sectionText: string, opts: BatchBlockOptions): BatchBlock {
	const stripped = trimBlankEdges(dropFirstHeading(sectionText));
	const body = opts.insertBatchHeading ? shiftHeadings(stripped, 1) : stripped;
	if (!body.trim()) {
		return { heading: null, block: "", words: 0, empty: true };
	}

	const words = countWords(body);
	const parts: string[] = [];
	let heading: string | null = null;
	if (opts.insertBatchHeading) {
		heading = buildBatchHeading(opts.dateISO, opts.theme, opts.existingHeadings ?? []);
		parts.push(heading);
		if (opts.sourceNote) parts.push(`> ${opts.sourceNote}`);
		parts.push("");
	}
	parts.push(body);
	return { heading, block: trimBlankEdges(parts.join("\n")), words, empty: false };
}

/** 目标文件已有内容 + 新块 → 新内容。`top` 时插在 frontmatter 之后、旧内容之前。 */
export function composeTargetContent(
	existing: string,
	block: string,
	position: "top" | "bottom",
): string {
	const ex = (existing ?? "").replace(/\r\n/g, "\n");
	const add = trimBlankEdges(block);
	if (!ex.trim()) return `${add}\n`;
	if (position === "top") {
		const fm = /^---\n[\s\S]*?\n---/.exec(ex);
		if (!fm) return `${add}\n\n${ex.replace(/\n+$/, "")}\n`;
		const rest = ex.slice(fm[0].length).replace(/^\n+/, "");
		return rest.trim()
			? `${fm[0]}\n\n${add}\n\n${rest.replace(/\n+$/, "")}\n`
			: `${fm[0]}\n\n${add}\n`;
	}
	return `${ex.replace(/\n+$/, "")}\n\n${add}\n`;
}

/** 目标文件字数口径：去 frontmatter 后再数（frontmatter 不是内容，且 `合并自` 会随批次增长）。 */
export function countContentWords(content: string): number {
	return countWords(stripFrontmatter(content ?? ""));
}

// ─────────────────────────── 计划生成 ───────────────────────────

export type RouteSkipReason =
	/** 分组标题不在模板主题里（且 unmatched = "skip"） */
	| "unmatched"
	/** 只有个光秃秃的分组标题，没有正文可搬 */
	| "empty"
	/** 用户在确认页把它取消勾选了 */
	| "deselected"
	/** 落点就是源文档自己（会把内容写回源文件再删掉，等于丢内容） */
	| "self";

export interface RoutePlanItem {
	sectionIndex: number;
	/**
	 * 段的**稳定标识**（`标题#同名序号`）。
	 *
	 * 为什么不用 sectionIndex 做比对：它是"本文档 H1 列表里的下标"，
	 * 用户在弹窗打开期间在文档前面插了一个新 H1，所有下标就会整体错位，
	 * 于是「确认的是甲段、比的是乙段」。稳定标识按标题+同名序号取，插删不影响。
	 */
	sectionKey: string;
	/** 源文档里的分组标题原文 */
	sectionTitle: string;
	/** 命中主题（未匹配且落 _未分类 时为 null） */
	theme: string | null;
	basePath: string;
	targetPath: string;
	action: "append" | "create" | "skip";
	/** 该段在源文档里的行区间（左闭右开，与 `collectLevelSections` 一致）；执行层据此算 removals */
	startLine: number;
	endLine: number;
	/** 已经合成好的批次块（执行层直接写这份字节，做到「确认的是 A，执行的是 A」） */
	block: string;
	words: number;
	currentWords: number;
	afterWords: number;
	skipReason?: RouteSkipReason;
}

export interface RoutePlan {
	items: RoutePlanItem[];
	/** 模板里的主题（模态按此顺序展示） */
	themes: string[];
	/** 模板里归一化后重名的主题（必须报错，不能随便挑一个） */
	templateDuplicates: string[];
	/** 模板里有、但本文档没出现的主题（模态里灰显） */
	unusedThemes: string[];
	/** 本文档里没匹配上主题的分组标题 */
	unmatchedTitles: string[];
	appendCount: number;
	createCount: number;
	totalWords: number;
	/** 执行时需要新建的目录（去重升序） */
	missingFolders: string[];
}

export interface BuildRoutePlanInput {
	/** 源文档路径（写进来源注记） */
	sourcePath: string;
	lines: string[];
	/** `YYYY-MM-DD`；由调用方注入，便于单测 */
	dateISO: string;
	templateContent: string;
	/** 用哪套配置跑（一级 / 二级都只是"一套配置"，见 `RefactorRoutingProfile`） */
	profile: RefactorRoutingProfile;
	/** 全库已存在的路径（文件 + 文件夹），相对 vault 根 */
	existingPaths: string[];
	/** 已存在文件的当前字数（`countContentWords` 的结果） */
	existingWords?: Map<string, number>;
	/** 已存在文件的标题文本（批次标题去重） */
	existingHeadings?: Map<string, string[]>;
}

/**
 * 生成完整分流计划（纯计算，不碰任何文件）。
 *
 * ⚠️ 内部维护**模拟状态**：前面几段写进某个目标文件后，该文件的字数与标题要跟着变，
 * 否则同一批里后面的段落会拿旧字数去判断阈值（表现为"该新建却没新建"）。
 */
export function buildRoutePlan(input: BuildRoutePlanInput): RoutePlan {
	// 仍然过一遍兜底：调用方可能是"派生出来的二级配置"或手写的草稿，
	// 字段缺失时宁愿回落默认，也别拿 undefined 去算路径
	const prof = normalizeRefactorProfile(input.profile);
	const template = parseTemplate(input.templateContent);
	const index = buildThemeIndex(template.themes, prof.aliases);
	const sections = collectLevelSections(input.lines, prof.groupLevel);

	const existing = new Set<string>();
	for (const p of input.existingPaths) existing.add(normPath(p));
	const simWords = new Map<string, number>();
	for (const [k, v] of input.existingWords ?? []) simWords.set(normPath(k), v);
	const simHeadings = new Map<string, string[]>();
	for (const [k, v] of input.existingHeadings ?? []) simHeadings.set(normPath(k), [...v]);

	const wordsOf = (p: string): number | undefined => {
		const key = normPath(p);
		return existing.has(key) ? (simWords.get(key) ?? 0) : undefined;
	};

	const sourceName = basenameOf(input.sourcePath);
	const sourceKey = normPath(input.sourcePath);
	const items: RoutePlanItem[] = [];
	const usedThemes = new Set<string>();
	const unmatchedTitles: string[] = [];
	const missing = new Set<string>();
	/** 同名标题的序号（用于拼出稳定标识，见 `RoutePlanItem.sectionKey`） */
	const titleSeq = new Map<string, number>();
	let appendCount = 0;
	let createCount = 0;
	let totalWords = 0;

	sections.forEach((sec, i) => {
		const theme = matchTheme(sec.title, index);
		if (theme) usedThemes.add(theme);
		const titleKey = (sec.title ?? "").trim();
		const seq = titleSeq.get(titleKey) ?? 0;
		titleSeq.set(titleKey, seq + 1);
		const sectionKey = `${titleKey}#${seq}`;

		const skipped = !theme && prof.unmatched === "skip";
		const basePath = theme
			? deriveBasePath(prof.routeRoot, theme, prof.overrides)
			: unmatchedBasePath(prof.routeRoot);

		if (!theme) unmatchedTitles.push(sec.title);

		const built = renderBatchBlock(sec.text, {
			theme: theme ?? UNMATCHED_FOLDER,
			dateISO: input.dateISO,
			sourceNote: `源自 ${sourceName} · 第 ${sec.start + 1}–${sec.end} 行`,
			existingHeadings: simHeadings.get(basePath) ?? [],
			insertBatchHeading: prof.insertBatchHeading,
		});

		if (skipped || built.empty) {
			items.push({
				sectionIndex: i,
				sectionKey,
				sectionTitle: sec.title,
				theme,
				basePath,
				targetPath: "",
				action: "skip",
				startLine: sec.start,
				endLine: sec.end,
				block: "",
				words: built.words,
				currentWords: 0,
				afterWords: 0,
				skipReason: built.empty ? "empty" : "unmatched",
			});
			return;
		}

		const decision = planFill({
			basePath,
			batchWords: built.words,
			wordsOf,
			existingPaths: existing,
			limit: prof.targetWords,
			hysteresis: prof.hysteresis,
		});

		// ⚠️ 自指拦截：落点就是源文档本身时，执行层会「先写目标、再改源文档」，两次写同一个文件，
		// 第二次把第一次写进去的内容整个覆盖成"只有留痕行的空壳" —— 等于把这段内容删干净。
		// 二次细分（路由根设在某个主题目录里）很容易撞上这条，必须在计划阶段就拦死。
		const key = normPath(decision.path);
		if (key === sourceKey) {
			items.push({
				sectionIndex: i,
				sectionKey,
				sectionTitle: sec.title,
				theme,
				basePath,
				targetPath: "",
				action: "skip",
				startLine: sec.start,
				endLine: sec.end,
				block: "",
				words: built.words,
				currentWords: 0,
				afterWords: 0,
				skipReason: "self",
			});
			return;
		}

		// 更新模拟状态，供同一批里后面的段落使用
		if (decision.action === "create") {
			existing.add(key);
			createCount += 1;
			const dir = dirnameOf(key);
			if (dir && !existing.has(dir)) missing.add(dir);
		} else {
			appendCount += 1;
		}
		simWords.set(key, decision.afterWords);
		simHeadings.set(key, [
			...(simHeadings.get(key) ?? []),
			...collectHeadingTexts(built.block),
		]);
		totalWords += built.words;

		items.push({
			sectionIndex: i,
			sectionKey,
			sectionTitle: sec.title,
			theme,
			basePath,
			targetPath: decision.path,
			action: decision.action,
			startLine: sec.start,
			endLine: sec.end,
			block: built.block,
			words: built.words,
			currentWords: decision.currentWords,
			afterWords: decision.afterWords,
		});
	});

	return {
		items,
		themes: index.themes,
		templateDuplicates: template.duplicates,
		unusedThemes: index.themes.filter((t) => !usedThemes.has(t)),
		unmatchedTitles,
		appendCount,
		createCount,
		totalWords,
		missingFolders: Array.from(missing).sort(),
	};
}

/**
 * 按用户的勾选过滤计划：没勾的项降级为 `skip`（reason = `deselected`），并重算汇总。
 *
 * 为什么要专门一步而不是让执行层各自判断勾选：
 * 执行与「计划一致性比对」必须看**同一份**过滤后的计划，
 * 否则用户在弹窗里取消了一段、系统却还拿原计划去比对，会报出根本不存在的"漂移"。
 */
export function applySelection(plan: RoutePlan, selected: Iterable<string>): RoutePlan {
	const sel = new Set(selected);
	const items = plan.items.map((it) =>
		it.action !== "skip" && !sel.has(it.sectionKey)
			? {
					...it,
					action: "skip" as const,
					targetPath: "",
					block: "",
					skipReason: "deselected" as const,
					currentWords: 0,
					afterWords: 0,
				}
			: it,
	);

	let appendCount = 0;
	let createCount = 0;
	let totalWords = 0;
	const dirs = new Set<string>();
	for (const it of items) {
		if (it.action === "skip") continue;
		if (it.action === "create") {
			createCount += 1;
			// 这里把 create 用到的目录全列出来（含已存在的）：执行层本来就会先查存在性，
			// 多列几个只是多一次 exists 判断，胜在不必重算一次 existingPaths。
			const d = dirnameOf(it.targetPath);
			if (d) dirs.add(d);
		} else {
			appendCount += 1;
		}
		totalWords += it.words;
	}

	return {
		...plan,
		items,
		appendCount,
		createCount,
		totalWords,
		missingFolders: Array.from(dirs).sort(),
	};
}

/** 计划的一致性签名：**只看"去哪、怎么去"**，不含字数与块内容。 */
function planSignature(item: RoutePlanItem): string {
	return `${item.action}|${item.basePath}|${item.targetPath}`;
}

export interface RoutePlanDrift {
	sectionKey: string;
	sectionTitle: string;
	approved: string;
	live: string;
}

/**
 * 比较「用户确认的计划」与「执行前重新算出来的计划」。
 *
 * 为什么要比：弹窗打开期间目标文件可能被别的会话 / 外部编辑器改过，
 * 于是同一个段落可能从"追加到 联邦.md"变成"新建 联邦-2.md"。
 * 这时**不能猜**——必须中止让用户重新确认，否则就成了「确认的是 A，执行的是 A′」。
 *
 * 刻意**不比较**批次标题后缀（`(2)`）：那是同一落点的无害差异，
 * 目标文件里多了一个同名批次标题时自动加后缀，属于预期行为。
 */
export function diffRoutePlans(approved: RoutePlan, live: RoutePlan): RoutePlanDrift[] {
	const liveByKey = new Map(live.items.map((i) => [i.sectionKey, i]));
	const out: RoutePlanDrift[] = [];
	for (const a of approved.items) {
		const l = liveByKey.get(a.sectionKey);
		if (!l) {
			out.push({
				sectionKey: a.sectionKey,
				sectionTitle: a.sectionTitle,
				approved: planSignature(a),
				live: "（该段已消失）",
			});
			continue;
		}
		if (planSignature(a) !== planSignature(l)) {
			out.push({
				sectionKey: a.sectionKey,
				sectionTitle: a.sectionTitle,
				approved: planSignature(a),
				live: planSignature(l),
			});
		}
	}
	return out;
}

/**
 * wikilink 用的文件名（去 `.md`）。
 * ⚠️ 必须自己剥扩展名：`core/auto-number` 的 `basenameOf` **保留**扩展名，
 * 而 `commands/note-refactor` 里的同名函数是**去掉**的（同名不同义，别混用）。
 * 留痕行要的是后者那种写法（`[[联邦-2]]`），否则链接虽然能开，但与既有痕迹格式不一致。
 */
function wikiName(path: string): string {
	return basenameOf(path).replace(/\.md$/i, "");
}

/** 把计划里"要搬走的段"翻成源文档的移除指令（含指向实际落点的留痕行）。 */
export function buildRemovals(
	items: RoutePlanItem[],
): { start: number; end: number; trace: string }[] {
	return items
		.filter((i) => i.action !== "skip")
		.map((i) => ({
			start: i.startLine,
			end: i.endLine,
			// 留痕指向**实际落点**（可能是 联邦-2），不是主题名 —— 否则回头找不到东西去哪了
			trace: `> 本段已拆分至 [[${wikiName(i.targetPath)}]]`,
		}));
}
