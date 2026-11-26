/**
 * 顺位编号引擎（纯函数，零 Obsidian 依赖，可独立单测）。
 *
 * 设计铁律（用户 2026-09-01 拍板）：
 *  ──「未编号文件 = 完全隐形」──
 *  1. 计算「最大编号 + 1」时，只统计**有合法编号**的兄弟项；未编号文件不占位、不影响结果。
 *  2. 批量重算时，未编号文件原地不动 —— 不会被塞号，也不会被「顺手整理」。
 *  3. 草稿 / 图片 / PDF / 任何非编号内容都不会污染编号系统，也不会导致编号跳变。
 *  4. 用户手动把某文件改成编号格式 → 它立刻进入编号系统；去掉编号 → 立刻退出。
 *
 * 编号形态（真实用户库样本）：
 *   A永久笔记/                       ← 编号根（root），本身不带号
 *     2古典与帝国/                   ← 深度 1 → 编号 1 段：2
 *       2.1封建郡县与中西结构/       ← 深度 2 → 编号 2 段：2.1
 *         2.1.1封建制（B）4万，4.md  ← 深度 3 → 编号 3 段：2.1.1
 *
 * 关键：**路径相对编号根的段数 == 编号段数**。这是最强的合法性判据。
 * 尾部的「（B）4万，4」是用户自己的评价（字数 / 高亮块数），属于标题的一部分，
 * 本模块从不解析、从不改动它 —— 只认文件名开头的那串「数字.数字…」。
 *
 * 两个互不干扰的动作：
 *   refix  —— 重算：只动「已合法编号」与「外来编号」的项，按父目录前缀校正（保末段）。
 *   assign —— 分配：只动「未编号」的项，取最大编号 + 1（max 只从已编号兄弟算）。
 */

// ──────────────────────────────── 类型 ────────────────────────────────

export interface NumberingOptions {
	/** 单段编号数值上限。超过该值不视为编号（可排除「2024年度总结」被误判为编号 2024）。默认 99。 */
	maxSegment: number;
	/** 编号与标题之间的分隔符，仅在「分配编号」时使用；重算时沿用文件原有分隔符。默认 ""（无空格）。 */
	separator: string;
	/** 文件夹是否纳入编号系统（决定子文件能否继承前缀）。默认 true。 */
	includeFolders: boolean;
	/**
	 * 「分配编号」时是否给**未编号文件夹**发号。默认 false。
	 * 安全考量：开启后，在编号根下执行一次分配，会把「素材」「附件」「临时」等
	 * 所有未编号文件夹一并改名成 1素材 / 2附件 —— 改动面过大且不可预期。
	 * 文件夹的号请通过显式操作（右键 → 为文件夹分配编号）获取。
	 * 已编号文件夹不受此开关影响，始终参与继承与校正。
	 */
	assignFolders: boolean;
}

export const DEFAULT_NUMBERING: NumberingOptions = {
	maxSegment: 99,
	separator: "",
	includeFolders: true,
	assignFolders: false,
};

/** 编号功能的完整配置：引擎选项 + 生效范围。 */
export interface NumberingConfig extends NumberingOptions {
	/** 编号根（文件夹路径数组）。空数组 = 不启用编号。不支持嵌套，嵌套的根会被忽略。 */
	roots: string[];
	/** 自动分类移动文件后，是否按新父目录重算编号（只作用于已编号项）。默认 true。 */
	renumberOnMove: boolean;
	/** 在 Obsidian 里手动拖拽/移动已编号文件后，是否自动按新父目录重挂前缀。默认 false（保守，避免意外改名）。 */
	renumberOnManualMove: boolean;
}

export const DEFAULT_NUMBERING_CONFIG: NumberingConfig = {
	...DEFAULT_NUMBERING,
	roots: [],
	renumberOnMove: true,
	renumberOnManualMove: false,
};

/** 编号解析结果。digits 为 null 表示「开头没有可识别的编号」——即隐形文件。 */
export interface ParsedName {
	digits: number[] | null;
	/** 去掉编号后的标题（原样保留，含用户尾部的评价如「（B）4万，4」） */
	title: string;
	/** 含前导点，如 ".md"；文件夹为空串 */
	ext: string;
	/** 编号与标题之间原有的分隔符（空格 / 连字符等），无则为空串 */
	sep: string;
}

/**
 * 编号状态：
 *  none    —— 无编号（隐形，不参与计算也不被改动）
 *  valid   —— 合法：段数 == 深度 且 前缀 == 父目录编号
 *  foreign —— 外来/错位编号：段数不符、前缀不符（如 3.2.1xxx 出现在 2.1 目录下）
 */
export type SeqState = "none" | "valid" | "foreign";

export interface PlanInputItem {
	/** 相对 vault 根的路径（用 / 分隔） */
	path: string;
	/** true = 文件（会拆扩展名）；false = 文件夹 */
	isFile: boolean;
}

export interface NumberPlanItem {
	/** 原完整路径 */
	path: string;
	/** 新完整路径 */
	newPath: string;
	from: string;
	to: string;
	seq: number[];
	reason: "refix" | "assign";
	/** true 表示期望编号已被占用，自动顺延到了下一个空号 */
	shifted: boolean;
}

export type SkipReason =
	| "out-of-root"
	| "unnumbered"
	| "no-parent-seq"
	| "over-limit"
	| "unchanged"
	/** 冻结项：调用侧要求保持原名、不重新编号（如「移动后不重编号」） */
	| "frozen";

export interface NumberPlan {
	items: NumberPlanItem[];
	skipped: { path: string; reason: SkipReason }[];
}

// ─────────────────────────── 路径小工具 ───────────────────────────

/** 规范化路径：反斜杠转正斜杠、去掉首尾斜杠与重复斜杠。 */
export function normPath(p: string): string {
	return (p ?? "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}

export function basenameOf(path: string): string {
	const p = normPath(path);
	const i = p.lastIndexOf("/");
	return i < 0 ? p : p.slice(i + 1);
}

export function dirnameOf(path: string): string {
	const p = normPath(path);
	const i = p.lastIndexOf("/");
	return i < 0 ? "" : p.slice(0, i);
}

export function joinPath(dir: string, name: string): string {
	const d = normPath(dir);
	return d ? `${d}/${name}` : name;
}

/**
 * 编号根自身可能带「隐含前导号」：例如根文件夹叫 `1城市规划…`，其名以数字开头，
 * 子孙本就该是 `1.1` / `1.2` / `1.3.x` —— 即「段数 == 相对根的段数 + 根号段数」。
 * 旧设计假设根不带号、根下第一层是单段（1 / 2 / 3），会把 `1.3` 这种「带根号的两段名」
 * 误判为 foreign 并在级联补齐时把 `1.3` 错改成 `3`、子项变成 `3.1`。
 * 这里取出根名开头的编号，作为全树继承的前缀；根名不带号（如 `R`、`我的库`）则返回 []，
 * 行为与旧设计完全一致（向后兼容）。
 */
export function rootSeqOf(root: string, opts: Partial<NumberingOptions> = {}): number[] {
	const name = basenameOf(normPath(root));
	if (!name) return [];
	return parseName(name, false, opts).digits ?? [];
}

/** root 为 "" 表示整库即编号根。item 等于 root 时返回 -1（根自身不参与编号）。 */
export function isUnderRoot(root: string, path: string): boolean {
	const r = normPath(root);
	const p = normPath(path);
	if (!r) return p.length > 0;
	return p.startsWith(r + "/");
}

/** 路径相对编号根的段数，即期望的编号段数。不在根下或即根本身返回 -1。 */
export function depthOf(root: string, path: string): number {
	const r = normPath(root);
	const p = normPath(path);
	if (!p) return -1;
	if (!r) return p.split("/").length;
	if (p === r) return -1;
	if (!p.startsWith(r + "/")) return -1;
	return p.slice(r.length + 1).split("/").length;
}

// ─────────────────────────── 名称解析 ───────────────────────────

/** 只拆分扩展名；文件夹不拆（避免「2.1.1」这类纯编号目录名被误当成扩展名）。 */
export function splitExt(name: string, isFile: boolean): { base: string; ext: string } {
	if (!isFile) return { base: name, ext: "" };
	const i = name.lastIndexOf(".");
	if (i <= 0) return { base: name, ext: "" };
	return { base: name.slice(0, i), ext: name.slice(i) };
}

/** 匹配开头的「数字.数字.数字…」+ 可选分隔符 + 剩余标题。 */
const SEQ_RE = /^(\d+(?:\.\d+)*)([ \t\-_–—]*)([\s\S]*)$/;

/**
 * 解析名称。只认**开头**的编号串；超限（如 2024）视为无编号 → 隐形。
 * 尾部的「（B）4万，4」等内容无条件留在 title 里，永不解析。
 */
export function parseName(
	name: string,
	isFile: boolean,
	opts: Partial<NumberingOptions> = {},
): ParsedName {
	const maxSegment = opts.maxSegment ?? DEFAULT_NUMBERING.maxSegment;
	const { base, ext } = splitExt(name, isFile);
	const m = SEQ_RE.exec(base);
	if (!m) return { digits: null, title: base, ext, sep: "" };
	const digits = m[1].split(".").map((s) => Number(s));
	const overLimit = digits.some((d) => !Number.isFinite(d) || d > maxSegment);
	return {
		digits: overLimit ? null : digits,
		title: m[3] ?? "",
		ext,
		sep: m[2] ?? "",
	};
}

export function formatSeq(seq: number[]): string {
	return seq.join(".");
}

/** 判定编号状态。parentSeq 为 null 表示该项在根下第一层（无前缀可校验）。 */
export function seqState(
	parsed: ParsedName,
	depth: number,
	parentSeq: number[] | null,
): SeqState {
	if (!parsed.digits) return "none";
	const d = parsed.digits;
	if (depth <= 0) return "foreign";
	if (d.length !== depth) return "foreign";
	const p = parentSeq ?? [];
	if (p.length !== d.length - 1) return "foreign";
	for (let i = 0; i < p.length; i++) {
		if (p[i] !== d[i]) return "foreign";
	}
	return "valid";
}

// ─────────────────────────── 名称合成 ───────────────────────────

/**
 * 套用新编号生成新名称。
 * - 已有编号（无论合法与否）→ 只替换编号段，沿用原有分隔符
 * - 无编号 → 前置新编号，使用配置的分隔符
 * - title（含尾部用户评价）与扩展名原样保留
 */
export function applySeq(
	name: string,
	isFile: boolean,
	seq: number[],
	opts: Partial<NumberingOptions> = {},
): string {
	const parsed = parseName(name, isFile, opts);
	const sep = parsed.sep || (opts.separator ?? DEFAULT_NUMBERING.separator);
	return `${formatSeq(seq)}${sep}${parsed.title}${parsed.ext}`;
}

/** 仅剥离开头的编号串，返回裸标题（用于「退出编号系统」）。 */
export function stripSeq(
	name: string,
	isFile: boolean,
	opts: Partial<NumberingOptions> = {},
): string {
	const parsed = parseName(name, isFile, opts);
	if (!parsed.digits) return name;
	return `${parsed.title}${parsed.ext}`;
}

// ─────────────────────────── 序号分配 ───────────────────────────

function sameSeq(a: number[], b: number[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

function hasSeq(used: number[][], seq: number[]): boolean {
	return used.some((s) => sameSeq(s, seq));
}

/**
 * 取「同目录、同前缀」下的最大末段 + 1；若该号已被占用则继续顺延。
 * 只统计 used 中「段数 == parentSeq.length + 1 且前缀相同」的项 —— 未编号的兄弟根本不在 used 里。
 */
export function allocTail(
	parentSeq: number[],
	used: number[][],
	opts: Partial<NumberingOptions> = {},
): number | null {
	const maxSegment = opts.maxSegment ?? DEFAULT_NUMBERING.maxSegment;
	let max = 0;
	for (const s of used) {
		if (s.length !== parentSeq.length + 1) continue;
		let ok = true;
		for (let i = 0; i < parentSeq.length; i++) {
			if (s[i] !== parentSeq[i]) {
				ok = false;
				break;
			}
		}
		if (ok) max = Math.max(max, s[s.length - 1]);
	}
	let tail = max + 1;
	while (hasSeq(used, [...parentSeq, tail])) tail++;
	if (tail > maxSegment) return null;
	return tail;
}

// ─────────────────────────── 计划生成 ───────────────────────────

export interface BuildPlanInput {
	/** 编号根路径（相对 vault 根）；"" 表示整库 */
	root: string;
	/** 参与计算的项（调用侧负责过滤：仅 .md 文件与文件夹，且排除忽略目录） */
	items: PlanInputItem[];
	/** refix = 重算已编号项；assign = 给未编号项分配新号 */
	mode: "refix" | "assign";
	/**
	 * 需要冻结的路径（保持原名、不重新编号），用于「移动后不重编号」：
	 * 这类项已被分类移动过，用户不希望它们在新位置被重新发号。
	 * 不传 = 不冻结任何项（默认行为不变）。
	 */
	frozen?: Set<string>;
	opts?: Partial<NumberingOptions>;
}

/**
 * 生成编号计划（纯计算，不改动任何文件）。
 *
 * 遍历顺序：深度升序 → 父目录先定号，子目录才能继承前缀。
 * 同深度按路径字典序，保证结果稳定可复现。
 *
 * - refix：跳过 none（隐形）；valid 且前缀已对的跳过（无需改动）；
 *          foreign 保留原末段、换成新父前缀，撞号则顺延。
 * - assign：只处理 none；已编号 / 外来编号一律不动。
 */
export function buildNumberPlan(input: BuildPlanInput): NumberPlan {
	const opts: NumberingOptions = { ...DEFAULT_NUMBERING, ...(input.opts ?? {}) };
	const root = normPath(input.root);
	// 根名开头的编号（如 `1城市规划…` → [1]）作为全树继承前缀；根名不带号则为 []（兼容旧行为）。
	const rootSeq = rootSeqOf(root, opts);

	const list = input.items
		.map((it) => ({ path: normPath(it.path), isFile: it.isFile }))
		.filter((it) => it.path.length > 0)
		.filter((it) => opts.includeFolders || it.isFile)
		.sort((a, b) => {
			const da = depthOf(root, a.path);
			const db = depthOf(root, b.path);
			if (da !== db) return da - db;
			return a.path.localeCompare(b.path);
		});

	// dirPath -> 该目录自身的编号（决定其直属子项的前缀）
	const seqByDir = new Map<string, number[]>();
	seqByDir.set(root, rootSeq);
	// dirPath -> 该目录下已占用的编号集合（含未改动项与新分配项，用于撞号检测）
	const usedByDir = new Map<string, number[][]>();

	const usedOf = (dir: string): number[][] => {
		let u = usedByDir.get(dir);
		if (!u) {
			u = [];
			usedByDir.set(dir, u);
		}
		return u;
	};

	// 预填：所有项已有的编号都算占用，避免新号撞上同目录既有编号
	for (const it of list) {
		const dir = dirnameOf(it.path);
		const parsed = parseName(basenameOf(it.path), it.isFile, opts);
		if (parsed.digits) usedOf(dir).push(parsed.digits);
	}

	const items: NumberPlanItem[] = [];
	const skipped: { path: string; reason: SkipReason }[] = [];
	const frozenSet: Set<string> = input.frozen ?? new Set();

	for (const it of list) {
		const depth = depthOf(root, it.path);
		if (depth <= 0) {
			skipped.push({ path: it.path, reason: "out-of-root" });
			continue;
		}
		const dir = dirnameOf(it.path);
		// 父目录未登记编号 = 该目录不在编号系统内（未编号文件夹 / 未纳入范围）→
		// 其整棵子树一律跳过，绝不擅自给「临时放进去的带编号笔记」改号。
		// 只有编号根（root）登记为 []，表示「根下第一层无前缀」。
		const parentSeq = seqByDir.get(dir);
		if (!parentSeq) {
			skipped.push({ path: it.path, reason: "no-parent-seq" });
			continue;
		}

		const oldName = basenameOf(it.path);
		const parsed = parseName(oldName, it.isFile, opts);
		// 冻结项：保持原名，不参与重新发号。
		// 带编号的仍登记 seq，供其子项继承前缀；未编号项则完全隐形（不占位、不占号）。
		if (frozenSet.has(it.path)) {
			if (parsed.digits) seqByDir.set(it.path, parsed.digits);
			skipped.push({ path: it.path, reason: "frozen" });
			continue;
		}
		// 段数判据里计入根号段数：根带「隐含前导号」时，期望段数 = 相对根段数 + 根号段数。
		const state = seqState(parsed, depth + rootSeq.length, parentSeq);

		let newSeq: number[] | null = null;
		let reason: "refix" | "assign" | null = null;
		let shifted = false;

		// ── 统一的状态分派 ──
		if (state === "foreign") {
			// 外来 / 错位编号：
			//  · refix 模式 → 一律重挂当前父目录前缀
			//  · assign 模式 → 文件夹必须重挂（否则其子树会继承错误前缀、子文件拿到错误编号或干脆被跳过）；
			//                  文件则保持「已编号不动」语义，原样登记（文件无子项，不会污染他人）
			if (input.mode === "refix" || !it.isFile) {
				const tail = parsed.digits![parsed.digits!.length - 1];
				const want = [...parentSeq, tail];
				if (hasSeq(usedOf(dir), want)) {
					const t = allocTail(parentSeq, usedOf(dir), opts);
					if (t === null) {
						skipped.push({ path: it.path, reason: "over-limit" });
						seqByDir.set(it.path, parsed.digits!);
						continue;
					}
					newSeq = [...parentSeq, t];
					shifted = true;
				} else {
					newSeq = want;
				}
				reason = "refix";
			} else {
				// assign 模式下的 foreign 文件：登记、不动
				seqByDir.set(it.path, parsed.digits!);
				skipped.push({ path: it.path, reason: "unchanged" });
				continue;
			}
		} else if (state === "none") {
			// 未编号：只有 assign 模式才发号；且未编号文件夹默认不发号（安全兜底）
			if (input.mode !== "assign") {
				// 铁律：未编号文件完全隐形 —— 不塞号、不占位、不登记（子树一并跳过）
				skipped.push({ path: it.path, reason: "unnumbered" });
				continue;
			}
			if (!it.isFile && !opts.assignFolders) {
				// 未编号文件夹默认不自动发号（避免一键把「素材/附件/临时」全改成 1素材 / 2附件）；
				// 且不登记编号 → 其内部文件也一并跳过，保持「未编号目录 = 系统外」。
				skipped.push({ path: it.path, reason: "unnumbered" });
				continue;
			}
			const tail = allocTail(parentSeq, usedOf(dir), opts);
			if (tail === null) {
				skipped.push({ path: it.path, reason: "over-limit" });
				continue;
			}
			newSeq = [...parentSeq, tail];
			reason = "assign";
		} else {
			// valid：前缀已自洽，登记供子项继承，无需改动
			seqByDir.set(it.path, parsed.digits!);
			skipped.push({ path: it.path, reason: "unchanged" });
			continue;
		}

		const to = applySeq(oldName, it.isFile, newSeq!, opts);
		if (to === oldName) {
			seqByDir.set(it.path, newSeq!);
			skipped.push({ path: it.path, reason: "unchanged" });
			continue;
		}

		// 更新占用：释放旧号，登记新号
		const used = usedOf(dir);
		if (parsed.digits) {
			const idx = used.findIndex((s) => sameSeq(s, parsed.digits!));
			if (idx >= 0) used.splice(idx, 1);
		}
		used.push(newSeq!);

		items.push({
			path: it.path,
			newPath: joinPath(dir, to),
			from: oldName,
			to,
			seq: newSeq!,
			reason: reason!,
			shifted,
		});
		seqByDir.set(it.path, newSeq!);
	}

	return { items, skipped };
}

/**
 * 便捷入口：给「单个新文件/新文件夹」计算顺位编号（最大编号 + 1）。
 * siblings 为该目录下的既有兄弟项名称；**未编号的兄弟完全隐形**，不参与 max 计算。
 * 返回 null 表示超出上限。
 */
export function nextSeqFor(
	siblings: { name: string; isFile: boolean }[],
	parentSeq: number[],
	opts: Partial<NumberingOptions> = {},
): number[] | null {
	const o: NumberingOptions = { ...DEFAULT_NUMBERING, ...opts };
	// 只收集「带编号」的兄弟：未编号的（digits === null）根本不进 used，天然隐形。
	// allocTail 内部再按「同前缀 + 同段数」过滤，因此其它层级的编号不会干扰结果。
	const used: number[][] = [];
	for (const s of siblings) {
		const parsed = parseName(s.name, s.isFile, o);
		if (parsed.digits) used.push(parsed.digits);
	}
	const tail = allocTail(parentSeq, used, o);
	if (tail === null) return null;
	return [...parentSeq, tail];
}
