/**
 * 「大纲条目自动收录」的纯函数核心（2026-10-14，用户场景驱动）。
 *
 * 用户的两条真实路径：
 *  ① **导入/复制 md 文件**（含从 ima 等软件导出后放入库、Obsidian 内右键复制文件）：
 *     新文件落地 → 文件内所有大纲标题各建一条 ChangelogEvent，date = 文件 ctime 日（导入日）；
 *  ② **直接粘贴文本**（从别处复制一大段含多个标题的收录文本，粘进某篇文档）：
 *     粘贴文本里的标题各建一条，date = 当天，paths = 当前文档。
 *
 * 设计红线：
 *  - **标题级条目**，不是文档级——一篇导入笔记里 N 个文章大纲就要有 N 条
 *    （压成一条等于没收录，用户 2026-10-14 明确）；
 *  - **只到日期**：ChangelogEvent.date 本就是 YYYY-MM-DD，不引入时分秒；
 *  - 解析必须跳过 frontmatter 与代码围栏（里面的 `#` 不是标题）；
 *  - 去重按「文件路径 + 标题原文」精确匹配：宁可重复（用户可删）也不要漏。
 */

import { parseDomainMarker } from "./domain-usage";
import type { App, TFile } from "obsidian";
import { countWords } from "../backends/diff";
import { dateKey } from "../utils/date";

/** 默认收录的最大标题层级（H1–H3：文章/章节级；H4+ 多为文章内小节）。 */
export const DEFAULT_CAPTURE_MAX_LEVEL = 3;

/** 解析出的一个待收录标题。 */
export interface CaptureHeading {
	level: number;
	/** 标题原文（去掉 `#` 前缀与行尾闭合 `#`，trim 过） */
	title: string;
	/**
	 * 标题**自带的日期**（2026-10-22 新增）。仅当标题以严格日期开头时才填，
	 * 例：`## 2026-10-07 · 联邦` → `"2026-10-07"`。
	 * 为什么不一律用「收录那天」：日记/纪要的标题常自带业务日期，记到收录日会张冠李戴
	 * （测试库里 `2026-10-07 · 联邦` 被记成 10-22，就是这条）。缺省时仍回落到候选的 date。
	 */
	date?: string;
}

/** 标题开头的严格日期：2026-10-07 / 2026/10/07 / 2026.10.07 / 2026年10月7日。 */
const HEADING_DATE_RE = /^\s*(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})\s*日?/;

/**
 * 从标题里取业务日期（YYYY-MM-DD）；不严格/不合法返回 null。
 *
 * 刻意**只认标题开头**的完整年月日：正文标题里出现「10-07」「第 7 天」这类碎片一概不认，
 * 宁可退回收录日，也不要把条目随机挪到别的日期（时间类功能铁律：误归日比不归日更难发现）。
 */
export function headingDate(title: string): string | null {
	const m = HEADING_DATE_RE.exec(title ?? "");
	if (!m) return null;
	const y = Number(m[1]);
	const mo = Number(m[2]);
	const d = Number(m[3]);
	if (!(y >= 2000 && y <= 2100) || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
	// 反查一次，挡掉 2026-02-30 这类"看着合法"的日期
	const dt = new Date(y, mo - 1, d);
	if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
	const p = (n: number) => String(n).padStart(2, "0");
	return `${y}-${p(mo)}-${p(d)}`;
}

/** S3：带领域隐藏标记的 H1 是「领域容器」；容忍 H1 与标记之间一个空行。 */
function isDomainH1(lines: string[], i: number): boolean {
	for (let k = 1; k <= 2; k++) {
		const l = lines[i + k];
		if (l === undefined) return false;
		if (l.trim() === "") continue;
		return parseDomainMarker(l) !== null;
	}
	return false;
}

/** 内部：逐行扫 ATX 标题（跳过 frontmatter 与代码围栏），带 0 基行号。 */
function scanHeadingLines(
	lines: string[],
	cap: number,
): Array<{ level: number; title: string; line: number }> {
	const out: Array<{ level: number; title: string; line: number }> = [];

	// frontmatter：仅当第 1 行就是 `---` 时，跳到收尾行
	let start = 0;
	if (lines.length > 0 && lines[0].trim() === "---") {
		for (let i = 1; i < lines.length; i++) {
			const t = lines[i].trim();
			if (t === "---" || t === "...") {
				start = i + 1;
				break;
			}
		}
	}

	let inFence = false;
	let fenceMark = "";
	for (let i = start; i < lines.length; i++) {
		const line = lines[i];
		const fence = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
		if (fence) {
			const mark = fence[1][0];
			if (!inFence) {
				inFence = true;
				fenceMark = mark;
			} else if (mark === fenceMark) {
				inFence = false;
				fenceMark = "";
			}
			continue;
		}
		if (inFence) continue;
		const m = /^[ \t]{0,3}(#{1,6})[ \t]+(.*?)\s*$/.exec(line);
		if (!m) continue;
		const level = m[1].length;
		if (level > cap) continue;
		// 行尾闭合 `## 标题 ##`：去掉尾部独立的一串 #
		const title = m[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
		if (!title) continue;
		// S3：领域 H1 只作容器，不收进当天条目；真有一篇叫《联邦司法》的文章不被误伤
		if (level === 1 && isDomainH1(lines, i)) continue;
		out.push({ level, title, line: i });
	}
	return out;
}

/**
 * 从一段文本里解析 ATX 标题（跳过 frontmatter 与代码围栏）。
 *
 * 刻意不支持 Setext（`===` / `---` 下划线式）：`---` 同时是分割线与 frontmatter
 * 边界，自作聪明会误判，宁缺勿错（与大纲插件 scanHeadings 同取舍）。
 */
export function parseCaptureHeadings(text: string, maxLevel = DEFAULT_CAPTURE_MAX_LEVEL): CaptureHeading[] {
	const cap = Math.max(1, Math.min(6, Math.round(maxLevel || DEFAULT_CAPTURE_MAX_LEVEL)));
	const out: CaptureHeading[] = [];
	for (const h of scanHeadingLines(text.split(/\r?\n/), cap)) {
		const own = headingDate(h.title);
		out.push(own ? { level: h.level, title: h.title, date: own } : { level: h.level, title: h.title });
	}
	return out;
}

/** frontmatter 里常见的「创建时间」字段名（2026-10-23 用户口径：文件最初的创建时间）。 */
const BIRTH_KEYS = ["created", "created_at", "createdAt", "created-on", "ctime", "创建时间"];

/** 把 frontmatter 里各种写法（Date / 时间戳 / 日期串）收敛成 YYYY-MM-DD；不合法返回 null。 */
function dateFromAny(v: unknown): string | null {
	if (!v) return null;
	if (v instanceof Date) return Number.isFinite(v.getTime()) ? dateKey(v) : null;
	if (typeof v === "number") return Number.isFinite(v) && v > 0 ? dateKey(new Date(v)) : null;
	if (typeof v !== "string") return null;
	const s = v.trim();
	const m = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/.exec(s);
	if (!m) return null;
	const y = Number(m[1]);
	const mo = Number(m[2]);
	const d = Number(m[3]);
	const dt = new Date(y, mo - 1, d);
	if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
	return dateKey(dt);
}

/**
 * 文件的「创建时间」（2026-10-23 用户口径，用来给导入/新建文件里的大纲定日期）：
 *
 *  ① frontmatter 写了创建时间（`created` / `created_at` / `ctime` …）→ **用它**。
 *     从别的库/软件导出的 md 常带这个，那才是它**最初**被创建的那天；
 *  ② 否则用文件系统 ctime。对"非 Obsidian 产生的笔记"（比如新粘进来的一段）来说，
 *     **导入进库的那一刻就是它的创建时间**，所以 ctime 正是我们要的。
 *
 * 拿不到 / 不合法 → null（调用方回落到当天）。只读，不改任何文件。
 */
export function fileBirthDate(app: App, f: TFile): string | null {
	const cache = (app as { metadataCache?: { getFileCache?: (f: TFile) => unknown } }).metadataCache;
	const fm = cache?.getFileCache?.(f) as { frontmatter?: Record<string, unknown> } | null | undefined;
	if (fm?.frontmatter) {
		for (const k of BIRTH_KEYS) {
			const hit = dateFromAny(fm.frontmatter[k]);
			if (hit) return hit;
		}
	}
	const ctime = (f as { stat?: { ctime?: number } }).stat?.ctime;
	return typeof ctime === "number" && Number.isFinite(ctime) && ctime > 0 ? dateKey(new Date(ctime)) : null;
}

/** 已有条目里「某文件 + 某标题」是否已收录（精确匹配，note 即标题原文）。 */
export function isAlreadyCaptured(
	existing: Array<{ paths?: string[]; note?: string }>,
	filePath: string,
	title: string,
): boolean {
	const want = title.trim();
	return existing.some((e) => (e.paths ?? []).includes(filePath) && (e.note ?? "").trim() === want);
}

/** 从候选标题里剔掉已收录的（按 文件+标题 去重）。 */
export function filterCaptured(
	existing: Array<{ paths?: string[]; note?: string }>,
	filePath: string,
	headings: CaptureHeading[],
): CaptureHeading[] {
	return headings.filter((h) => !isAlreadyCaptured(existing, filePath, h.title));
}

/** 去掉行尾空白与纯空行 —— 指纹/字数都按"规范化后的正文"算，格式化插件动空行不会误判成改写。 */
function normalizeBlock(text: string): string {
	return text
		.split(/\r?\n/)
		.map((l) => l.replace(/[ \t]+$/, ""))
		.filter((l) => l.trim() !== "")
		.join("\n");
}

/** 32 位 FNV-1a → 7 位 base36（约 780 亿取值；两节撞键的概率远低于"漏收一条"能容忍的程度）。 */
function fingerprint(s: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(36).padStart(7, "0");
}

/**
 * 一节（2026-10-22）：标题行 + 它下面的正文，直到下一个「层级 ≤ 自己」的标题行之前。
 *
 * 两个用途，缺一不可：
 *  1. **章节字数** —— 视图右侧显示的必须是这一节的篇幅，不是标题那几个字（用户 2026-10-22 报的 bug）；
 *  2. **区块指纹** —— `hash` 变了就说明这一节真被写过（新增标题 / 老标题下续写都算），
 *     这才是"今天到底写了哪几节"的判据。只比标题集合会漏掉"往老标题下面抄了一大段"。
 */
export interface CaptureSection extends CaptureHeading {
	/** 标题所在行号（0 基） */
	line: number;
	/** 本节结束行（= 下一个不深于自己的标题行；没有则文末），区间 [line, end) */
	end: number;
	/**
	 * 这一节的字数（含标题行、**含子节**；口径同 countWords：汉字逐字计 1，英文/数字按空白分词计 1）。
	 * 因此多个条目相加会重复计子节 —— 合计请用 `mergeSectionRanges` 去重后再算。
	 */
	words: number;
	/**
	 * 这一节的指纹：**只由层级 + 标题决定，不看正文**（2026-10-23 用户定口径）。
	 *
	 * 之前是「标题 + 规范化正文」，于是"在老标题下面改一段"会让指纹变 → 又记一条当天条目。
	 * 用户明确不要这个颗粒度：**条目记的是这一节「产生」的那天，像文件的创建时间；
	 * 之后修改正文不该让日期跳到今天。** 所以指纹只看标题，正文怎么改都不变。
	 * 标题改名会产生新指纹 → 算一个新标题（合理：那一节是新的）。
	 */
	hash: string;
}

/**
 * 把若干条目对应的行区间合并去重（父节吃掉了子节，直接相加会重复计字）。
 * 返回合并后的区间，交给调用方按原文切片重新计字。
 */
export function mergeSectionRanges(sections: Array<{ line: number; end: number }>): Array<[number, number]> {
	const sorted = [...sections].sort((a, b) => a.line - b.line);
	const out: Array<[number, number]> = [];
	for (const s of sorted) {
		const last = out[out.length - 1];
		if (last && s.line <= last[1]) last[1] = Math.max(last[1], s.end);
		else out.push([s.line, s.end]);
	}
	return out;
}

/** 按行区间统计字数（合计用；与 parseSections 的字数口径一致）。 */
export function countWordsInRanges(lines: string[], ranges: Array<[number, number]>): number {
	let total = 0;
	for (const [a, b] of ranges) {
		const normalized = normalizeBlock(lines.slice(a, b).join("\n")).replace(/^[ \t]{0,3}#{1,6}[ \t]+/, "");
		total += countWords(normalized);
	}
	return total;
}

/** 解析出所有"节"（层级、标题、行号、字数、指纹）。 */
export function parseSections(text: string, maxLevel = DEFAULT_CAPTURE_MAX_LEVEL): CaptureSection[] {
	const cap = Math.max(1, Math.min(6, Math.round(maxLevel || DEFAULT_CAPTURE_MAX_LEVEL)));
	const lines = text.split(/\r?\n/);
	const heads = scanHeadingLines(lines, cap);
	const out: CaptureSection[] = [];
	for (let i = 0; i < heads.length; i++) {
		const h = heads[i];
		// 区块结束行：下一个层级不深于当前标题的标题行；没有则到文末
		let end = lines.length;
		for (let j = i + 1; j < heads.length; j++) {
			if (heads[j].level <= h.level) {
				end = heads[j].line;
				break;
			}
		}
		const stripHash = (s: string) => s.replace(/^[ \t]{0,3}#{1,6}[ \t]+/, "");
		// 标题行去掉 `#` 前缀再计数，否则 `##` 会被当成一个英文词
		const fullText = stripHash(normalizeBlock(lines.slice(h.line, end).join("\n")));
		const own = headingDate(h.title);
		out.push({
			level: h.level,
			title: h.title,
			line: h.line,
			end,
			words: countWords(fullText),
			// 指纹只看「层级 + 标题」：正文（含子节正文）怎么改都不变 → 修改不会冒出新条目
			hash: fingerprint(`${h.level}|${h.title}`),
			...(own ? { date: own } : {}),
		});
	}
	return out;
}

/** 一条待收录记录（模态预览 / 收录执行共用）。 */
export interface CaptureCandidate {
	filePath: string;
	/**
	 * 归属日期 YYYY-MM-DD = **大纲自己的创建时间**：
	 * 导入文件取文件创建时间（frontmatter 优先），文档内新写的标题取写下的那天。
	 */
	date: string;
	/**
	 * **导入日**（2026-10-23 新增，只有"整篇文件进库"才填）：文件进入这个库的那天（ctime 日）。
	 * 为什么要单独存：一篇 2024 年写的老文章今天导入，`date` 记 2024（大纲自己的创建时间），
	 * 但"我今天导入了什么"这个信息不能丢 —— 它落在 `importDate` 上，视图可切换口径查看。
	 */
	importDate?: string;
	headings: CaptureHeading[];
}

/** 构造可写入 events 的记录（id 由调用方或 EventsStore 负责，这里给稳定随机 id）。 */
export interface CaptureEntry {
	id: string;
	date: string;
	/** 导入日（仅整篇文件进库时有）：见 CaptureCandidate.importDate */
	importDate?: string;
	paths: string[];
	note: string;
	/** 标题层级（H1–H6）：存下来视图才能显示 Hn 徽标（2026-10-15） */
	level?: number;
	type: "custom";
	source: "manual";
	createdAt: number;
}

let seq = 0;
function newId(): string {
	seq += 1;
	return `cap-${Date.now().toString(36)}-${seq.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** 候选 → ChangelogEvent 记录（一条标题一条）。 */
export function candidatesToEntries(cands: CaptureCandidate[], now = Date.now()): CaptureEntry[] {
	const out: CaptureEntry[] = [];
	for (const c of cands) {
		for (const h of c.headings) {
			out.push({
				id: newId(),
				// 标题自带日期优先（如 `## 2026-10-07 · 联邦`），否则用候选日期（文件创建时间 / 当天）
				date: h.date ?? c.date,
				// 导入日只在"整篇文件进库"时有；标题自带日期时不覆盖（那才是这一节的创建时间）
				...(c.importDate ? { importDate: c.importDate } : {}),
				paths: [c.filePath],
				note: h.title,
				// 2026-10-15：连层级一起存，视图显示 H1/H2/H3 徽标（老条目无此字段则不显）
				level: h.level,
				type: "custom",
				source: "manual",
				createdAt: now,
			});
		}
	}
	return out;
}

/** 候选里一共有多少条（模态标题「将收录 N 条」用）。 */
export function countCandidates(cands: CaptureCandidate[]): number {
	return cands.reduce((s, c) => s + c.headings.length, 0);
}

/**
 * 统计「本次收录」的章节字数（2026-11-10 信息提醒用）。
 *
 * 口径与视图 fillSectionWords 完全一致：按标题找到章节行区间，先合并去重
 * （父节含子节，直接相加会重复计字），再按区间计字。
 * 同名标题按出现顺序对号；返回 matched 供调用方判断要不要标「约」。
 */
export function countSelectedWords(
	text: string,
	headings: Array<{ title: string }>,
	maxLevel = DEFAULT_CAPTURE_MAX_LEVEL,
): { words: number; matched: number } {
	const lines = text.split(/\r?\n/);
	const sections = parseSections(text, maxLevel);
	const used = new Map<string, number>();
	const ranges: Array<{ line: number; end: number }> = [];
	let matched = 0;
	for (const h of headings) {
		const title = (h.title ?? "").trim();
		const nth = used.get(title) ?? 0;
		used.set(title, nth + 1);
		const same = sections.filter((s) => s.title === title);
		const sec = same.length > 0 ? same[Math.min(nth, same.length - 1)] : null;
		if (!sec) continue;
		ranges.push({ line: sec.line, end: sec.end });
		matched += 1;
	}
	return {
		words: ranges.length > 0 ? countWordsInRanges(lines, mergeSectionRanges(ranges)) : 0,
		matched,
	};
}
