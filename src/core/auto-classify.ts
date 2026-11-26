/**
 * 自动分类引擎（纯函数，零 Obsidian 依赖，可独立单测）。
 *
 * 根据用户配置的规则，把笔记移动（重命名路径）到指定文件夹。
 * 只产出「移动计划」，不碰任何文件 —— 真正的写操作在 commands/auto-organize.ts。
 *
 * 安全设计：
 *  - 规则必须声明 scopes（生效范围）；不在任何 scope 内的文件**永远不会**被移动。
 *    这样「我自己分类的文件夹」只要不配规则，就完全不受插件干扰。
 *  - 目标已存在同名文件 → 跳过（绝不覆盖）。
 *  - 目标文件夹不存在 → 需显式开启 createTarget 才创建，否则跳过。
 *  - 文件夹不会被移动到自己的子目录里。
 *  - 单次移动数量上限，防误操作波及全库。
 */

import { normPath, basenameOf, dirnameOf, joinPath } from "./auto-number";

// ──────────────────────────────── 类型 ────────────────────────────────

export type MatchKind = "name-contains" | "name-regex" | "tag" | "property";

export interface NameContainsMatch {
	kind: "name-contains";
	/** 文件名（不含扩展名）包含其中任意一个关键词即命中 */
	keywords: string[];
	caseSensitive?: boolean;
}

export interface NameRegexMatch {
	kind: "name-regex";
	/** 作用于文件名（不含扩展名）的正则字符串 */
	pattern: string;
	flags?: string;
}

export interface TagMatch {
	kind: "tag";
	/** 标签名（可带 #，内部会归一化）。默认命中任意一个即可 */
	tags: string[];
	/** true = 必须同时含有全部标签 */
	requireAll?: boolean;
}

export interface PropertyMatch {
	kind: "property";
	key: string;
	value: string;
	/** eq = 值相等（默认）；contains = 值包含 */
	op?: "eq" | "contains";
}

export type ClassifyMatch =
	| NameContainsMatch
	| NameRegexMatch
	| TagMatch
	| PropertyMatch;

export interface ClassifyRule {
	id: string;
	name: string;
	enabled: boolean;
	/** 升序，小的先匹配 */
	order: number;
	/** 生效范围（文件夹路径数组，相对 vault 根）。空数组 = 全库 */
	scopes: string[];
	/** scope 是否含子文件夹；false 时只作用于 scope 的直接子项 */
	recurse: boolean;
	match: ClassifyMatch;
	/** 目标文件夹（相对 vault 根） */
	target: string;
	/** 目标文件夹不存在时是否创建 */
	createTarget: boolean;
}

/** 候选文件（调用侧负责采集 frontmatter 与标签） */
export interface ClassifyCandidate {
	path: string;
	isFile: boolean;
	/** 标签（不含 #，frontmatter tags + 正文 #tag 合并去重） */
	tags: string[];
	/** frontmatter 键值对 */
	props: Record<string, unknown>;
}

export interface ClassifyMove {
	path: string;
	/** 目标路径 */
	to: string;
	ruleId: string;
	ruleName: string;
}

export type ClassifySkipReason =
	| "out-of-scope"
	| "excluded-tag"
	| "no-match"
	| "already-there"
	| "target-exists"
	| "no-target"
	/** 目标路径已存在，但它是一个文件而非文件夹，不能作为移动目标目录 */
	| "target-is-file"
	| "into-self"
	| "bad-regex"
	| "limit";

export interface ClassifyPlan {
	moves: ClassifyMove[];
	skipped: { path: string; reason: ClassifySkipReason }[];
	/** 计划中需要新建的目标文件夹（去重、升序） */
	missingTargets: string[];
	/** 正则编译失败的规则 id */
	badRules: string[];
}

export interface ClassifyOptions {
	/** 带这些标签的文件不参与分类（安全网，对齐插件的 excludedTags） */
	excludedTags?: string[];
	/** 单次最多移动多少个条目，超出部分跳过。默认 200 */
	maxMoves?: number;
}

// ──────────────────────────── 小工具 ────────────────────────────

/** 归一化标签：去 #、去首尾空白。不做大小写转换（Obsidian 标签大小写敏感）。 */
export function normalizeTag(raw: string): string {
	// 先 trim 再去 #：用户常粘贴成「  ##读书  」
	return (raw ?? "").trim().replace(/^#+/, "").trim();
}

/** 取不含扩展名的文件名（用于名称匹配） */
export function stemOf(path: string, isFile: boolean): string {
	const base = basenameOf(path);
	if (!isFile) return base;
	const i = base.lastIndexOf(".");
	return i <= 0 ? base : base.slice(0, i);
}

/** 把 frontmatter 的值摊平成字符串数组，便于统一比较 */
function flatten(v: unknown): string[] {
	if (v === null || v === undefined) return [];
	if (Array.isArray(v)) return v.flatMap((x) => flatten(x));
	if (typeof v === "object") return [JSON.stringify(v)];
	return [String(v)];
}

function compileRegex(rule: ClassifyRule): RegExp | null | undefined {
	if (rule.match.kind !== "name-regex") return undefined; // 不适用
	const m = rule.match;
	if (!m.pattern.trim()) return null;
	try {
		return new RegExp(m.pattern, (m.flags ?? "").replace(/[gy]/g, ""));
	} catch {
		return null;
	}
}

// ──────────────────────────── 匹配 ────────────────────────────

/** 判断文件是否落在规则的生效范围内。scopes 为空表示全库。 */
export function inScope(rule: ClassifyRule, path: string): boolean {
	const p = normPath(path);
	if (rule.scopes.length === 0) return true;
	for (const raw of rule.scopes) {
		const s = normPath(raw);
		if (!s) return true;
		if (p === s) return true;
		if (p.startsWith(s + "/")) {
			return rule.recurse ? true : dirnameOf(p) === s;
		}
	}
	return false;
}

/** 单条规则是否命中候选文件。regex 预编译结果通过 cache 传入，避免重复编译。 */
export function matchRule(
	rule: ClassifyRule,
	cand: ClassifyCandidate,
	regexCache?: Map<string, RegExp | null>,
): boolean {
	const m = rule.match;
	switch (m.kind) {
		case "name-contains": {
			const stem = stemOf(cand.path, cand.isFile);
			const hay = m.caseSensitive ? stem : stem.toLowerCase();
			return m.keywords.some((k) => {
				const kw = (k ?? "").trim();
				if (!kw) return false;
				return hay.includes(m.caseSensitive ? kw : kw.toLowerCase());
			});
		}
		case "name-regex": {
			let re: RegExp | null | undefined;
			if (regexCache) {
				if (!regexCache.has(rule.id)) {
					regexCache.set(rule.id, compileRegex(rule) ?? null);
				}
				re = regexCache.get(rule.id);
			} else {
				re = compileRegex(rule);
			}
			if (!re) return false;
			return re.test(stemOf(cand.path, cand.isFile));
		}
		case "tag": {
			const wanted = m.tags.map(normalizeTag).filter(Boolean);
			if (wanted.length === 0) return false;
			const have = new Set(cand.tags.map(normalizeTag));
			return m.requireAll
				? wanted.every((t) => have.has(t))
				: wanted.some((t) => have.has(t));
		}
		case "property": {
			const key = (m.key ?? "").trim();
			if (!key) return false;
			const raw = cand.props?.[key];
			if (raw === undefined || raw === null) return false;
			const vals = flatten(raw);
			const want = m.value ?? "";
			return m.op === "contains"
				? vals.some((v) => v.includes(want))
				: vals.some((v) => v === want);
		}
		default:
			return false;
	}
}

// ──────────────────────────── 计划 ────────────────────────────

export interface BuildClassifyInput {
	rules: ClassifyRule[];
	candidates: ClassifyCandidate[];
	/** 当前已存在的路径集合（文件与文件夹），用于目标同名检测 */
	existingPaths: Set<string> | string[];
	/** 当前已存在的文件夹集合，用于判断目标是否需要新建 */
	existingFolders: Set<string> | string[];
	opts?: ClassifyOptions;
}

/**
 * 生成分类计划（纯计算，不改动任何文件）。
 * 规则按 order 升序；命中即移动，stopHere 为真时不再匹配后续规则。
 */
export function buildClassifyPlan(input: BuildClassifyInput): ClassifyPlan {
	const opts = input.opts ?? {};
	const maxMoves = opts.maxMoves ?? 200;
	const excluded = new Set((opts.excludedTags ?? []).map(normalizeTag).filter(Boolean));

	const existing = new Set(
		Array.isArray(input.existingPaths)
			? input.existingPaths.map(normPath)
			: Array.from(input.existingPaths).map(normPath),
	);
	const folders = new Set(
		Array.isArray(input.existingFolders)
			? input.existingFolders.map(normPath)
			: Array.from(input.existingFolders).map(normPath),
	);

	const rules = [...input.rules]
		.filter((r) => r.enabled)
		.sort((a, b) => a.order - b.order);

	// 预编译正则并挑出非法规则
	const regexCache = new Map<string, RegExp | null>();
	const badRules: string[] = [];
	for (const r of rules) {
		if (r.match.kind !== "name-regex") continue;
		const re = compileRegex(r) ?? null;
		regexCache.set(r.id, re);
		if (!re) badRules.push(r.id);
	}

	const moves: ClassifyMove[] = [];
	const skipped: { path: string; reason: ClassifySkipReason }[] = [];
	const needCreate = new Set<string>();
	// 计划内新增的路径也要参与「目标已存在」检测，避免同批两个文件撞同一目标
	const planned = new Set<string>();

	for (const cand of input.candidates) {
		const path = normPath(cand.path);
		if (!path) continue;

		if (excluded.size > 0 && cand.tags.some((t) => excluded.has(normalizeTag(t)))) {
			skipped.push({ path, reason: "excluded-tag" });
			continue;
		}

		const applicable = rules.filter((r) => !badRules.includes(r.id) && inScope(r, path));
		if (applicable.length === 0) {
			skipped.push({ path, reason: "out-of-scope" });
			continue;
		}

		const hit = applicable.find((r) => matchRule(r, cand, regexCache));
		if (!hit) {
			skipped.push({ path, reason: "no-match" });
			continue;
		}

		const target = normPath(hit.target);
		if (!target) {
			skipped.push({ path, reason: "no-target" });
			continue;
		}
		// 不允许把文件夹移进自己的子树
		if (!cand.isFile && (target === path || target.startsWith(path + "/"))) {
			skipped.push({ path, reason: "into-self" });
			continue;
		}
		const to = joinPath(target, basenameOf(path));
		if (to === path) {
			skipped.push({ path, reason: "already-there" });
			continue;
		}
		if (existing.has(to) || planned.has(to)) {
			skipped.push({ path, reason: "target-exists" });
			continue;
		}
		// target 已存在但不是文件夹（是同名文件）→ 不能当作移动目标目录。
		// 否则会把笔记移进「某文件.md/笔记.md」这类非法路径，且执行期才发现失败。
		if (existing.has(target) && !folders.has(target)) {
			skipped.push({ path, reason: "target-is-file" });
			continue;
		}
		if (!folders.has(target) && !needCreate.has(target)) {
			if (!hit.createTarget) {
				skipped.push({ path, reason: "no-target" });
				continue;
			}
			needCreate.add(target);
		}
		if (moves.length >= maxMoves) {
			skipped.push({ path, reason: "limit" });
			continue;
		}

		moves.push({ path, to, ruleId: hit.id, ruleName: hit.name });
		planned.add(to);
	}

	return {
		moves,
		skipped,
		missingTargets: Array.from(needCreate).sort(),
		badRules,
	};
}

// ──────────────────────────── 规则工具 ────────────────────────────

let ruleSeq = 0;

/** 生成规则 id（不引入 crypto / uuid，纯本地自增 + 时间戳） */
export function newRuleId(): string {
	ruleSeq += 1;
	return `r${Date.now().toString(36)}${ruleSeq.toString(36)}`;
}

export const MATCH_KIND_LABEL: Record<MatchKind, string> = {
	"name-contains": "名称含关键词",
	"name-regex": "名称正则",
	tag: "标签",
	property: "属性",
};

/** 人类可读的规则摘要（用于列表与确认弹窗） */
export function describeMatch(m: ClassifyMatch): string {
	switch (m.kind) {
		case "name-contains":
			return `名称含 ${(m.keywords ?? []).filter(Boolean).join(" / ") || "（未填）"}`;
		case "name-regex":
			return `名称匹配 /${m.pattern || "（未填）"}/`;
		case "tag":
			return `标签 ${(m.tags ?? []).map(normalizeTag).filter(Boolean).map((t) => "#" + t).join(" / ") || "（未填）"}`;
		case "property":
			return `${m.key || "（未填属性名）"} ${m.op === "contains" ? "含" : "等于"} ${m.value || "（未填）"}`;
		default:
			return "未知条件";
	}
}

/** 规则是否填写完整（未填完整的规则不会被保存/启用） */
export function isRuleComplete(rule: ClassifyRule): boolean {
	if (!normPath(rule.target)) return false;
	const m = rule.match;
	switch (m.kind) {
		case "name-contains":
			return (m.keywords ?? []).some((k) => (k ?? "").trim().length > 0);
		case "name-regex":
			return (m.pattern ?? "").trim().length > 0;
		case "tag":
			return (m.tags ?? []).some((t) => normalizeTag(t).length > 0);
		case "property":
			return (m.key ?? "").trim().length > 0 && (m.value ?? "").length > 0;
		default:
			return false;
	}
}
