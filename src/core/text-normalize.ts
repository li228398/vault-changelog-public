// 文本格式校正：修复 PDF 复制粘贴带来的「乱格式」。
//
// 事故形态（真实样本，Word/PDF 复制进笔记后常见）：
//   · CJK 之间被塞入半角空格：`包括 以 政府 资金 直接投 资项 目`
//   · 全角空格 U+3000 残留
//   · 零宽字符 / 换行残留：U+200B / U+200C / U+200D / U+FEFF / U+00A0
//   · 段落内被硬断行：`企` ⏎ `业`
//   · 行内连续多个空格：`枢密院  议事`（压成一个；保留行首缩进与行尾空白）
//
// 安全策略（铁律）：**只动正文**，一律跳过
//   frontmatter 块 / 代码围栏 / 行内代码 / 数学公式 / wiki 链接 / 行内链接 /
//   HTML 标签 / 裸 URL。宁可少改，绝不错改。
//
// 本模块是纯函数（仅 `type { App }`），便于单测。
//
// 规则分级：
//   · 安全档（默认开）：CJK 间半角空格、全角空格、零宽字符、行内连续空格压缩
//   · 中风险档（默认关）：段落内断行合并（歧义多，须逐条人工确认）

import type { App, TFile } from "obsidian";

/** 各类改动计数。 */
export interface FormatStats {
	/** 删掉的「CJK 之间」半角空格处数。 */
	cjkSpace: number;
	/** 删掉的全角空格（U+3000）处数。 */
	fullWidthSpace: number;
	/** 删除的零宽 / BOM / 不换行空格字符数。 */
	zeroWidth: number;
	/** 合并的异常断行处数。 */
	mergedBreaks: number;
	/** 压缩的「行内连续 2+ 个半角空格」处数。 */
	collapseSpaces: number;
}

/** 规则开关。 */
export interface FormatOptions {
	cjkSpace?: boolean;
	fullWidthSpace?: boolean;
	zeroWidth?: boolean;
	mergeBreaks?: boolean;
	/** 把行内连续 2+ 个半角空格压成一个（保留行首缩进与行尾空白）。 */
	collapseSpaces?: boolean;
}

export interface FormatFix {
	/** 校正后的整篇文本（changed=false 时与原文一致）。 */
	next: string;
	changed: boolean;
	stats: FormatStats;
}

// ── 正则 ────────────────────────────────────────────────────
const FM_RE = /^(---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/;
/** 汉字 + CJK 标点（U+3001–303F、全角标点/形式 U+FF01–FF65）；不含 U+3000 本身。 */
const CJK_CLASS = "[\\p{Script=Han}\\u3001-\\u303f\\uff01-\\uff65]";
/** CJK 之间的硬残留（Tab / 不换行空格）：几乎必是复制残留 → 无条件删。 */
const CJK_HARD_SPACE_RE = new RegExp(`(${CJK_CLASS})[\\t\\u00a0]+(?=${CJK_CLASS})`, "gu");
/**
 * CJK 之间的半角空格：**可能是有意分隔**（真实样本 `# …特色与功能 周振超`、`【吴玉军 刘娟娟】`
 * 都是「标题/作者」的分隔）。故仅在「非标题行」且「同行多处、或长行」时才删（见 normalizeFormatText）。
 */
const CJK_SPACE_RE = new RegExp(`(${CJK_CLASS})[ ]+(?=${CJK_CLASS})`, "gu");
/** CJK 之间夹全角空格。 */
const FW_SPACE_RE = new RegExp(`(${CJK_CLASS})\\u3000+(?=${CJK_CLASS})`, "gu");
const ZERO_WIDTH_RE = /[\u200b\u200c\u200d\ufeff]/g;
const FENCE_RE = /^\s*(```|~~~)/;

/** 前一行的收尾若命中，说明句子已结束 → 绝不合并。 */
const NO_MERGE_TAIL_RE = /[。！？…）」』】》」．]$/;
/** 前一行的收尾若命中，说明句子未完 → 可合并。 */
const MERGE_TAIL_RE = /[\p{Script=Han}，、；：]/u;
/** 后一行须以汉字 / 中文起笔括号开头。 */
const MERGE_HEAD_RE = /^[\p{Script=Han}（(「『【]/u;
/** 带括号编号的小标题，如「（三）…」。 */
const HEADING_LIKE_RE = /^[（(][一二三四五六七八九十百\d]+[）)]/;
const HAN_TAIL_RE = /\p{Script=Han}$/u;

/** 行内「不可动」片段：替换成哨兵，校正后再原样还原。 */
function protectInline(line: string): { text: string; store: string[] } {
	const store: string[] = [];
	const keep = (s: string) => `\u0001${store.push(s) - 1}\u0001`;
	const text = line
		.replace(/`[^`\n]*`/g, keep) // 行内代码
		.replace(/\$\$[^$]*\$\$/g, keep) // 块级数学
		.replace(/\$[^$\n]{1,60}\$/g, keep) // 行内数学（限长，避免误吃价格等）
		.replace(/!?\[\[[^\]\n]*\]\]/g, keep) // wiki 链接 / 嵌入
		.replace(/!?\[[^\]\n]*\]\([^)\n]*\)/g, keep) // markdown 链接 / 图片
		.replace(/<[^>\n]*>/g, keep) // HTML / autolink
		.replace(/https?:\/\/\S+/g, keep); // 裸 URL
	return { text, store };
}

function restoreInline(line: string, store: string[]): string {
	if (!store.length) return line;
	return line.replace(/\u0001(\d+)\u0001/g, (_, i: string) => store[Number(i)] ?? "");
}

/**
 * 把一行里「连续 2 个及以上的半角空格」压成一个（内部实现，调用方须已做行内保护）。
 *
 * ⚠️ 三条边界（漏一条就会错改）：
 *  1) **行首缩进原样保留** —— markdown 的列表嵌套、缩进代码块靠前导空格表意；
 *  2) **行尾空白原样保留** —— 「行尾两个空格 = 硬换行」是有意写法；
 *  3) 只压**半角空格**，不碰 Tab（Tab 是缩进风格，另有规则）。
 * 单个空格不动 —— 所以「标题 作者」这类单空格分隔不会被破坏。
 */
function collapseInner(text: string): { text: string; count: number } {
	const trailing = /[ \t]*$/.exec(text)?.[0] ?? "";
	const body = text.slice(0, text.length - trailing.length);
	const lead = /^[ \t]*/.exec(body)?.[0] ?? "";
	const mid = body.slice(lead.length);
	let count = 0;
	const collapsed = mid.replace(/ {2,}/g, () => {
		count++;
		return " ";
	});
	return { text: lead + collapsed + trailing, count };
}

/**
 * 单行「压缩连续空格」，自带行内代码保护 —— 供 `linter.ts` 等外部复用。
 * 保证不会压到行内代码 / 数学 / 链接里的空格。
 */
export function collapseSpacesInLine(line: string): { text: string; count: number } {
	const { text: guarded, store } = protectInline(line);
	const r = collapseInner(guarded);
	return { text: restoreInline(r.text, store), count: r.count };
}

/** 是否「结构行」（标题/列表/引用/表格/围栏/分隔线/HTML/链接定义/键值行）—— 断行合并必须跳过。 */
export function isStructuralLine(s: string): boolean {
	const t = s.trim();
	if (!t) return true;
	if (/^#{1,6}\s/.test(t)) return true; // 标题
	if (/^[-*+]\s/.test(t)) return true; // 无序列表
	if (/^\d+[.)、．。]\s?/.test(t)) return true; // 有序列表（含全角 `．` `。`）
	if (/^[①-⑳]\s?/.test(t)) return true; // 圈号列表
	if (HEADING_LIKE_RE.test(t)) return true; // （三）小标题
	// 中文序号 / 枚举小标题：`一、…`、`第一，…`、`其一，…`、`首先，…`
	if (/^[一二三四五六七八九十]{1,3}[、．.]\s?/.test(t)) return true;
	if (/^第[一二三四五六七八九十百零]{1,3}[，,、．.：:]\s?/.test(t)) return true;
	if (/^其[一二三四五六七八九十]{1,2}[，,、．.：:]\s?/.test(t)) return true;
	if (/^(首先|其次|再次|最后|再者|另外|此外|总之|综上)[，,、：:]\s?/.test(t)) return true;
	if (/^>\s?/.test(t)) return true; // 引用
	if (/^\||\|$/.test(t)) return true; // 表格
	if (/^(`{3,}|~{3,})/.test(t)) return true; // 代码围栏
	if (/^[-*_]{3,}\s*$/.test(t)) return true; // 分隔线
	if (/^<[^>]+>/.test(t)) return true; // HTML
	if (/^\[[^\]]*\]:/.test(t)) return true; // 链接定义
	if (t.length <= 24 && /^[^\s:：]{1,12}[：:]\s*\S/.test(t)) return true; // 短键值行
	return false;
}

/** 相邻两行是否应合并（保守：过长/过短/结构行/句末标点一律不合并）。 */
export function shouldMergeLines(prev: string, next: string): boolean {
	const a = prev.trim();
	const b = next.trim();
	if (!a || !b) return false;
	if (isStructuralLine(prev) || isStructuralLine(next)) return false;
	if (NO_MERGE_TAIL_RE.test(a)) return false; // 句子已结束
	if (!MERGE_TAIL_RE.test(a)) return false; // 前一行须以汉字或未完标点收尾
	if (!MERGE_HEAD_RE.test(b)) return false; // 后一行须以汉字起笔
	if (a.length < 12) return false; // 过短多为小标题（带标记的小标题已由 isStructuralLine 拦掉）
	if (!HAN_TAIL_RE.test(a) && !/[，、；：]$/.test(a)) return false;
	return true;
}

/**
 * 校正整篇文本的格式（纯函数）。frontmatter 一律原样保留。
 * 幂等：对已校正文本再跑一次，changed=false。
 */
export function normalizeFormatText(raw: string, opts: FormatOptions = {}): FormatFix {
	const o: Required<FormatOptions> = {
		cjkSpace: true,
		fullWidthSpace: true,
		zeroWidth: true,
		mergeBreaks: false,
		collapseSpaces: true,
		...opts,
	};
	const text = String(raw ?? "");
	const fm = text.match(FM_RE);
	const prefix = fm ? fm[0] : "";
	const body = fm ? text.slice(fm[0].length) : text;
	const nl = body.includes("\r\n") ? "\r\n" : "\n";
	const lines = body.split(/\r?\n/);
	const stats: FormatStats = { cjkSpace: 0, fullWidthSpace: 0, zeroWidth: 0, mergedBreaks: 0, collapseSpaces: 0 };

	const processed: string[] = [];
	let inFence = false;
	let fenceMark = "";
	for (const line of lines) {
		if (FENCE_RE.test(line)) {
			const mark = line.trimStart().startsWith("~~~") ? "~~~" : "```";
			if (!inFence) {
				inFence = true;
				fenceMark = mark;
			} else if (fenceMark === mark) {
				inFence = false;
			}
			processed.push(line);
			continue;
		}
		if (inFence) {
			processed.push(line);
			continue;
		}
		const { text: guarded, store } = protectInline(line);
		let t = guarded;
		if (o.zeroWidth) {
			t = t.replace(ZERO_WIDTH_RE, () => {
				stats.zeroWidth++;
				return "";
			});
		}
		// 标题行（`# …`）里的间隔多是有意为之（「标题 作者」）→ 空格类规则一律跳过。
		const isHeading = /^\s*#{1,6}\s/.test(t);
		if (o.fullWidthSpace && !isHeading) {
			t = t.replace(FW_SPACE_RE, (_m, g1: string) => {
				stats.fullWidthSpace++;
				return g1;
			});
		}
		if (o.cjkSpace) {
			// Tab / 不换行空格：无条件删。
			t = t.replace(CJK_HARD_SPACE_RE, (_m, g1: string) => {
				stats.cjkSpace++;
				return g1;
			});
			// 半角空格：正文中多处出现（或长行）才认定为复制残留，避免误伤「标题 作者」。
			const hits = (t.match(CJK_SPACE_RE) || []).length;
			if (!isHeading && !(hits <= 1 && t.trim().length < 24)) {
				t = t.replace(CJK_SPACE_RE, (_m, g1: string) => {
					stats.cjkSpace++;
					return g1;
				});
			}
		}
		// 连续 2+ 个半角空格压成一个。放在 CJK 规则**之后**：CJK 之间的空格已被上一步整段删除，
		// 这里只收拾剩下的（英文词间、标点旁、中英混排等）。行首缩进与行尾空白由 collapseInner 保留。
		if (o.collapseSpaces) {
			const r = collapseInner(t);
			if (r.count > 0) {
				stats.collapseSpaces += r.count;
				t = r.text;
			}
		}
		processed.push(restoreInline(t, store));
	}

	let out = processed;
	if (o.mergeBreaks) {
		const merged: string[] = [];
		for (const line of processed) {
			const prev = merged[merged.length - 1];
			if (prev !== undefined && shouldMergeLines(prev, line)) {
				merged[merged.length - 1] = prev.replace(/[ \t]+$/, "") + line.trimStart();
				stats.mergedBreaks++;
			} else {
				merged.push(line);
			}
		}
		out = merged;
	}

	const next = prefix + out.join(nl);
	const changed = next !== text;
	return { next: changed ? next : text, changed, stats };
}

/** 总改动处数。 */
export function totalFormatChanges(s: FormatStats): number {
	return s.cjkSpace + s.fullWidthSpace + s.zeroWidth + s.mergedBreaks + s.collapseSpaces;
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

export interface FormatScanItem {
	path: string;
	stats: FormatStats;
	/** 首个变更行的原文 / 校正后（预览用）。 */
	sampleBefore: string;
	sampleAfter: string;
}

/**
 * 扫描全库，返回存在格式问题的笔记（只读，不改任何文件）。
 * 并发 24 批量读，避免上千篇时卡住。
 */
export async function scanFormatIssues(
	app: App,
	opts: FormatOptions = {},
	onProgress?: (done: number, total: number) => void,
	files?: TFile[],
): Promise<FormatScanItem[]> {
	const list = files && files.length ? files : app.vault.getMarkdownFiles();
	const out: FormatScanItem[] = [];
	const BATCH = 24;
	for (let i = 0; i < list.length; i += BATCH) {
		const slice = list.slice(i, i + BATCH);
		const raws = await Promise.all(slice.map((f) => app.vault.cachedRead(f).catch(() => "")));
		slice.forEach((f, k) => {
			const raw = raws[k] ?? "";
			const fix = normalizeFormatText(raw, opts);
			if (!fix.changed) return;
			const d = firstDiffLine(raw, fix.next);
			out.push({ path: f.path, stats: fix.stats, sampleBefore: d.before, sampleAfter: d.after });
		});
		onProgress?.(Math.min(i + BATCH, list.length), list.length);
	}
	return out;
}
