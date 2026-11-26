// 轻量排版整理（Linter）：把 Markdown 里最常见的排版毛病规范化。
//
// 与 `text-normalize.ts` 的分工：
//   · text-normalize 修「PDF 复制带来的乱格式」（空格 / 零宽字符 / 异常断行）；
//   · 本模块修「结构层面的空行与属性」（属性块与标题之间、标题与正文之间、
//     连续空行、文末换行、行尾空格、写入修改时间属性）。
//
// 铁律（与 text-normalize 一致）：**只动正文里的空行与属性**，一律跳过
//   frontmatter 块内部 / 代码围栏内部。**宁可少改，绝不错改**。
//
// 本模块是纯函数（仅 `import type`），便于单测。幂等：对已整理过的文本再跑一次，changed=false。

import type { App, TFile } from "obsidian";
import { collapseSpacesInLine } from "./text-normalize";

/** 修改时间写入属性时的书写格式。 */
export type LintDateFormat =
	/** `YYYY-MM-DD HH:mm`（默认，分钟级，跨设备同步时最稳） */
	| "minute"
	/** `YYYY-MM-DD HH:mm:ss` */
	| "datetime"
	/** `YYYY-MM-DD` */
	| "date"
	/** `YYYY-MM-DDTHH:mm:ss`（ISO 风格，Obsidian 也能解析） */
	| "iso";

const p2 = (n: number): string => String(n).padStart(2, "0");

/** 按指定格式书写时间戳（本地时区，绝不用 toISOString —— 会掉到东八区前一天）。 */
export function formatMtime(ms: number, fmt: LintDateFormat = "minute"): string {
	const d = new Date(ms);
	const date = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
	if (fmt === "date") return date;
	const hm = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
	if (fmt === "minute") return `${date} ${hm}`;
	const hms = `${hm}:${p2(d.getSeconds())}`;
	return fmt === "iso" ? `${date}T${hms}` : `${date} ${hms}`;
}

/** 规则开关：每一条都可独立开闭。 */
export interface LintRules {
	/**
	 * 把文件修改时间写进 frontmatter 属性（属性名见 `LintOptions.propName`）。
	 *
	 * v2026.11.03（M6）：**仅当属性缺失时才写**，绝不覆盖你手写的值。
	 * 以前每次整理都会把 `修改` 的值盖成文件 mtime —— 你手写的「最后修改日期」会被静默毁掉。
	 * 需要"自动更新修改时间"的话，把属性名改成一个专属名（如 `自动修改`）即可。
	 */
	writeModified: boolean;
	/** 把文件创建时间写进 frontmatter 属性（属性名见 `LintOptions.createdPropName`）。仅缺时补、绝不覆盖既有值。 */
	writeCreated: boolean;
	/**
	/** 属性块（`---`）与正文/标题之间补一个空行。 */
	blankAfterFrontmatter: boolean;
	/** 正文结尾与下一个标题之间补一个空行。 */
	blankBeforeHeading: boolean;
	/** 标题与正文之间补一个空行。 */
	blankAfterHeading: boolean;
	/** 连续空行压成一个（跳过代码围栏）。 */
	collapseBlankLines: boolean;
	/** 文末恰好一个换行（缺了补、多了删）。 */
	trailingNewline: boolean;
	/** 删除行尾多余空格（保留 Markdown「行尾两空格 = 硬换行」的写法）。 */
	trimTrailingSpaces: boolean;
	/** 行内连续多个半角空格压成一个（保留行首缩进与行尾空白，跳过代码围栏）。 */
	collapseSpaces: boolean;
}

/**
 * 「补充属性」：排版整理时可自动补进 frontmatter 的自定义属性（如 `阅读状态`）。
 * 特意允许**空值**：写成 `阅读状态:` —— 先把字段占住，值你之后手填 / 由别的流程填。
 */
export interface LintExtraProp {
	/** 属性名（frontmatter 顶层键）。 */
	key: string;
	/** 默认值；允许空串（写成一个空值 `键:`）。 */
	value: string;
	/** 已有该键时是否覆盖：false = 只在缺失时补（默认，安全）；true = 总是覆盖为上面的值。 */
	overwrite: boolean;
}

export interface LintOptions extends LintRules {
	/** 修改时间写入的属性名（默认 `modified`）。 */
	propName: string;
	/** 创建时间写入的属性名（默认 `created`）。 */
	createdPropName: string;
	/** 时间书写格式，默认 `minute` = `YYYY-MM-DD HH:mm`。 */
	dateFormat: LintDateFormat;
	/** 额外要补充的自定义属性（默认空数组）。 */
	extraProps: LintExtraProp[];
}

export const DEFAULT_LINT_RULES: LintRules = {
	writeModified: true,
	writeCreated: true,
	blankAfterFrontmatter: true,
	blankBeforeHeading: true,
	blankAfterHeading: true,
	collapseBlankLines: true,
	trailingNewline: true,
	trimTrailingSpaces: true,
	collapseSpaces: true,
};

export const DEFAULT_LINT_OPTIONS: LintOptions = {
	...DEFAULT_LINT_RULES,
	propName: "修改",
	createdPropName: "创建",
	dateFormat: "minute",
	extraProps: [],
};

export interface LintResult {
	/** 整理后的整篇文本（changed=false 时与原文一致）。 */
	next: string;
	changed: boolean;
	/** 本次实际生效的规则（中文短语，供预览与提示用）。 */
	fixes: string[];
}

// ── 正则 ────────────────────────────────────────────────────
/** 整篇文本开头的 frontmatter 块：头（`---` 行）、体、尾（`---` 行及换行）。 */
const FM_RE = /^(---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/;
/** 属性块内单独的 `{}` / `{ }` 行 —— js-yaml `dump({})` 残留，会让整块属性失效。 */
const EMPTY_ROOT_RE = /^\{\s*\}$/;
/** 代码围栏起止行。 */
const FENCE_RE = /^\s*(```|~~~)/;
/** 标题行：必须顶格（`#### ` 缩进后就不是标题了）。 */
const HEADING_RE = /^#{1,6}\s/;
/**
 * 高亮块 callout 起始行：`> [!highlight-主题]`（高亮块插件在正文里的实体）。
 * 容错：允许行首最多 3 空格、`>` 后任意空白；主题名可空（`[!highlight]`）。
 * 命中后整块（直到第一个非 `>` 行）跳过一切正文规则——块内原样保留。
 */
const HIGHLIGHT_CALLOUT_RE = /^ {0,3}>\s*\[!highlight/i;

function isHeading(s: string): boolean {
	return HEADING_RE.test(s);
}

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 顶层 `键: 值`（不匹配缩进行 / 序列项）。 */
function topKeyLine(key: string): RegExp {
	return new RegExp(`^([ \\t]*)${escapeRe(key)}([ \\t]*):(.*)$`);
}

/** 拼一行 `键: 值`；值为空串时写成 `键:`（空值占位，供之后手填）。 */
function kvLine(key: string, value: string): string {
	return value === "" ? `${key}:` : `${key}: ${value}`;
}

/**
 * 删除属性块内独立的 `{}` 空根节点行（纯函数，只动属性块、不碰正文）。
 * 它是非法 YAML：后面再跟任何 `键: 值` 都会让 Obsidian 属性面板整体读不出来。
 */
function stripEmptyFrontmatterRoot(raw: string): { text: string; changed: boolean } {
	const m = raw.match(FM_RE);
	if (!m) return { text: raw, changed: false };
	const body = m[2];
	const nl = body.includes("\r\n") ? "\r\n" : "\n";
	const lines = body.split(/\r?\n/);
	const kept = lines.filter((line) => !EMPTY_ROOT_RE.test(line.trim()));
	if (kept.length === lines.length) return { text: raw, changed: false };
	const rest = raw.slice(m[1].length + body.length + m[3].length);
	return { text: `${m[1]}${kept.join(nl)}${m[3]}${rest}`, changed: true };
}

/**
 * 把一个顶层属性写进 frontmatter（纯函数）。
 *   · 已有该顶层键 → 就地换值（缩进与注释保留）；`opts.onlyIfMissing` 为真时改为「已有则不动」；
 *   · 没有 → 追加到属性块末尾；整篇没有属性块 → 在最前面新建一块；
 *   · 值未变化时返回原文本（幂等，防止「写完触发下一次整理」的回环）。
 * 值允许空串 → 写成 `键:`（空值占位，如 `阅读状态:`）。
 */
export function setModifiedProp(
	raw: string,
	propName: string,
	value: string,
	opts?: { onlyIfMissing?: boolean },
): string {
	const key = String(propName ?? "").trim();
	if (!key) return raw;
	const text = String(raw ?? "");
	const nl = text.includes("\r\n") ? "\r\n" : "\n";
	const m = text.match(FM_RE);
	if (!m) {
		const block = `---${nl}${kvLine(key, value)}${nl}---${nl}`;
		// 正文开头若已有内容，交给 blankAfterFrontmatter 补空行；这里只管建块。
		return block + text;
	}
	const head = m[1];
	const body = m[2];
	const tail = m[3];
	const lines = body.split(/\r?\n/);
	const kv = topKeyLine(key);
	let hit = -1;
	for (let i = 0; i < lines.length; i++) {
		const t = lines[i].trim();
		if (t.startsWith("#")) continue; // 注释行不算
		if (kv.test(lines[i])) {
			hit = i;
			break;
		}
	}
	const rest = text.slice(head.length + body.length + tail.length);
	if (hit >= 0) {
		if (opts?.onlyIfMissing) return text; // 已有该键 → 不覆盖（默认策略：只补缺失）
		const cur = (lines[hit].match(kv)?.[3] ?? "").trim();
		if (cur === value) return text; // 已是目标值 → 不动
		lines[hit] = lines[hit].replace(
			kv,
			(_s, ind: string) => `${ind}${key}:${value === "" ? "" : " " + value}`,
		);
		return `${head}${lines.join(nl)}${tail}${rest}`;
	}
	// 追加到末尾：块内末尾的空行保留在键之后，避免把注释挤到孤零零一行。
	// 但空属性块（如刚删掉 `{}` 根节点）没有内容可保留，别把空行又塞回键后面。
	const tailBlanks: string[] = [];
	while (lines.length && lines[lines.length - 1].trim() === "") {
		tailBlanks.unshift(lines.pop() as string);
	}
	const keepTailBlanks = lines.some((l) => l.trim() !== "");
	lines.push(kvLine(key, value), ...(keepTailBlanks ? tailBlanks : []));
	return `${head}${lines.join(nl)}${tail}${rest}`;
}

/**
 * 去掉行尾空白。Markdown 的「行尾恰好两个空格 = 硬换行」是有意写法，保留之。
 */
function trimEndSpaces(line: string, nextLine: string | undefined): string {
	const m = line.match(/[ \t]+$/);
	if (!m) return line;
	const isHardBreak = m[0] === "  " && nextLine !== undefined && nextLine.trim() !== "";
	return isHardBreak ? line : line.replace(/[ \t]+$/, "");
}

/**
 * 整理一篇笔记的排版（纯函数）。
 * 处理顺序：写属性 → 行尾空格 → 连续空行折叠 → 标题前后补空行 → 文末换行。
 * 代码围栏内部一律原样保留；frontmatter 块内部除「写属性」外一律不动。
 */
export function lintText(
	raw: string,
	mtimeMs: number | null | undefined,
	opts?: Partial<LintOptions>,
	ctimeMs?: number | null | undefined,
): LintResult {
	const o: LintOptions = { ...DEFAULT_LINT_OPTIONS, ...(opts ?? {}) };
	const text = String(raw ?? "");
	const fixes: string[] = [];
	let work = text;

	// ⓪ 先清掉非法 YAML 根节点 `{}`。不清理的话，后面无论怎么写属性，
	// Obsidian 属性面板都读不到（用户报的「{} 导致属性无法正确显示」）。
	const cleanedRoot = stripEmptyFrontmatterRoot(text);
	if (cleanedRoot.changed) {
		work = cleanedRoot.text;
		fixes.push("修复属性块空根节点 {}");
	}

	// ① 修改时间属性
	// v2026.11.03（M6）：改为**仅缺失时才写** —— 以前每次整理都把 `修改` 的值盖成文件 mtime，
	// 你手写的「最后修改日期」会被静默毁掉。宁可不更新，也不动你的手写数据。
	// 需要"自动更新修改时间" → 在设置里把这个属性名改成专属名（如 `自动修改`）。
	if (o.writeModified) {
		const key = String(o.propName ?? "").trim();
		if (key && typeof mtimeMs === "number" && Number.isFinite(mtimeMs) && mtimeMs > 0) {
			const value = formatMtime(mtimeMs, o.dateFormat);
			const after = setModifiedProp(work, key, value, { onlyIfMissing: true });
			if (after !== work) {
				work = after;
				fixes.push(`写入属性 ${key}`);
			}
		}
	}


	// ①c 创建时间属性：仅当属性缺失时补（绝不覆盖用户已填/历史已有的创建时间）。
	// 值取文件真实创建时间 file.stat.ctime；移动端可能为 null → 该条规则静默跳过。
	if (o.writeCreated) {
		const key = String(o.createdPropName ?? "").trim();
		if (key && typeof ctimeMs === "number" && Number.isFinite(ctimeMs) && ctimeMs > 0) {
			const value = formatMtime(ctimeMs, o.dateFormat);
			const after = setModifiedProp(work, key, value, { onlyIfMissing: true });
			if (after !== work) {
				work = after;
				fixes.push(`写入属性 ${key}`);
			}
		}
	}

	// ①b 补充自定义属性（如 阅读状态；允许空值）——默认「只补缺失、不覆盖已有」
	if (Array.isArray(o.extraProps) && o.extraProps.length) {
		for (const p of o.extraProps) {
			const k = String(p?.key ?? "").trim();
			if (!k) continue;
			const after = setModifiedProp(work, k, String(p?.value ?? ""), {
				onlyIfMissing: p?.overwrite !== true,
			});
			if (after !== work) {
				work = after;
				fixes.push(`补充属性 ${k}`);
			}
		}
	}

	const fm = work.match(FM_RE);
	const prefix = fm ? fm[0] : "";
	const body = fm ? work.slice(fm[0].length) : work;
	const nl = body.includes("\r\n") ? "\r\n" : "\n";
	const lines = body.split(/\r?\n/);

	// ② 空行 / 行尾空格
	const out: string[] = [];
	let inFence = false;
	let fenceMark = "";
	// 高亮块 callout 整块保护（三插件铁律：任何按行改写的工具必须按整块保护高亮块）。
	// 高亮块的正文是插件的数据源（卡片/FSRS/合成都读它），且视图数据来自缓存——
	// 文档被改一个字都可能造成「缓存与文档不一致」。块内一律原样吐出。
	let inHighlightBlock = false;
	const mark = (label: string): void => {
		if (!fixes.includes(label)) fixes.push(label);
	};

	for (let i = 0; i < lines.length; i++) {
		let line = lines[i];
		if (FENCE_RE.test(line)) {
			const m = line.trimStart().startsWith("~~~") ? "~~~" : "```";
			if (!inFence) {
				inFence = true;
				fenceMark = m;
			} else if (fenceMark === m) {
				inFence = false;
			}
			out.push(line);
			continue;
		}
		if (inFence) {
			out.push(line);
			continue;
		}
		// —— 高亮块 callout：从 `> [!highlight-主题]` 行开始，到第一个非 `>` 行结束 ——
		if (inHighlightBlock) {
			if (/^ {0,3}>/.test(line)) {
				out.push(line); // 块内原样保留（正文 / `> ^hl-xxx` 锚点 / 空引用行）
				continue;
			}
			inHighlightBlock = false; // 块结束，本行继续走下面的常规规则
		} else if (HIGHLIGHT_CALLOUT_RE.test(line)) {
			inHighlightBlock = true;
			// 属性块后紧跟高亮块：空行补在块外（块前），不影响块内容
			if (fm && o.blankAfterFrontmatter && i === 0) {
				out.push("");
				mark("属性块后补空行");
			}
			out.push(line);
			continue;
		}
		if (o.trimTrailingSpaces) {
			const t = trimEndSpaces(line, lines[i + 1]);
			if (t !== line) {
				mark("删除行尾空格");
				line = t;
			}
		}
		if (o.collapseSpaces) {
			// 自带行内代码保护；只压行内连续 2+ 个半角空格，行首缩进 / 行尾空白原样保留。
			const r = collapseSpacesInLine(line);
			if (r.text !== line) {
				mark("压缩连续空格");
				line = r.text;
			}
		}
		const blank = line.trim() === "";
		const head = isHeading(line);
		const prev = out.length ? out[out.length - 1] : undefined;

		// 连续空行 → 压成一个
		if (blank && o.collapseBlankLines && prev !== undefined && prev.trim() === "") {
			mark("合并连续空行");
			continue;
		}
		// 属性块之后：第一行若非空 → 补一个空行
		if (fm && o.blankAfterFrontmatter && i === 0 && !blank) {
			out.push("");
			mark("属性块后补空行");
		}
		// 标题之前：上一行非空 → 补一个空行
		if (head && o.blankBeforeHeading && prev !== undefined && prev.trim() !== "") {
			out.push("");
			mark("标题前补空行");
		}
		// 标题之后：上一行是标题且本行非空 → 补一个空行
		if (!blank && o.blankAfterHeading && prev !== undefined && isHeading(prev)) {
			out.push("");
			mark("标题后补空行");
		}
		out.push(line);
	}

	// ③ 文末恰好一个换行
	let joined = out.join(nl);
	if (o.trailingNewline) {
		const trimmed = joined.replace(/(\r?\n)+$/, "");
		if (trimmed !== joined) mark("规整文末换行");
		joined = trimmed.length ? trimmed + nl : trimmed;
	}

	const next = prefix + joined;
	const changed = next !== text;
	return { next: changed ? next : text, changed, fixes };
}

export interface LintScanItem {
	path: string;
	/** 生效的规则列表。 */
	fixes: string[];
	/** 原文 / 整理后（整篇，供备份与预览）。 */
	before: string;
	after: string;
	/** 首个变化行（预览用）。 */
	sampleBefore: string;
	sampleAfter: string;
}

/** 取首个发生变化的行（before/after），供预览。 */
export function firstDiffLine(before: string, after: string): { before: string; after: string } {
	const a = before.split(/\r?\n/);
	const b = after.split(/\r?\n/);
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) {
		if (a[i] !== b[i]) return { before: a[i], after: b[i] };
	}
	return { before: a[n - 1] ?? "", after: b[n - 1] ?? "" };
}

/**
 * 扫描全库中需要整理的文件（只读，不改任何文件）。
 * 修改时间取 `file.stat.mtime`（移动端可能为 null → 该条规则静默跳过）。
 * 并发 24 批量读，避免上千篇时卡住。
 */
export async function scanLintIssues(
	app: App,
	opts: Partial<LintOptions> & { ignoreFolders?: string[] } = {},
	onProgress?: (done: number, total: number) => void,
	files?: TFile[],
): Promise<LintScanItem[]> {
	const list = files && files.length ? files : app.vault.getMarkdownFiles();
	const skipped = new Set((opts.ignoreFolders ?? []).map((f) => String(f).trim()).filter(Boolean));
	const out: LintScanItem[] = [];
	const BATCH = 24;
	for (let i = 0; i < list.length; i += BATCH) {
		const slice = list.slice(i, i + BATCH);
		const raws = await Promise.all(slice.map((f) => app.vault.cachedRead(f).catch(() => "")));
		slice.forEach((f, k) => {
			if (skipped.size && isPathIgnored(f.path, skipped)) return;
			const raw = raws[k] ?? "";
			const fix = lintText(raw, f.stat?.mtime ?? null, opts, f.stat?.ctime ?? null);
			if (!fix.changed) return;
			const d = firstDiffLine(raw, fix.next);
			out.push({
				path: f.path,
				fixes: fix.fixes,
				before: raw,
				after: fix.next,
				sampleBefore: d.before,
				sampleAfter: d.after,
			});
		});
		onProgress?.(Math.min(i + BATCH, list.length), list.length);
	}
	return out;
}

/** 路径是否落在忽略名单内（含子路径）。 */
export function isPathIgnored(path: string, ignoreFolders: Iterable<string>): boolean {
	const p = String(path ?? "").replace(/^\.\//, "").replace(/^\/+/, "");
	for (const raw of ignoreFolders) {
		const f = String(raw ?? "").trim().replace(/^\.\//, "").replace(/\/+$/, "");
		if (!f) continue;
		if (p === f || p.startsWith(f + "/")) return true;
	}
	return false;
}
