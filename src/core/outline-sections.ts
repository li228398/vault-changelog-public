/**
 * 大纲文本的**纯函数**切片与标题工具。
 *
 * 为什么单独抽一个 core 模块（而不是继续放在 `commands/note-refactor.ts`）：
 *   `commands/note-refactor.ts` 顶部 import 了 `obsidian`（Modal / SuggestModal / TFile…），
 *   而「摘录自动分流」的核心必须能进 `__tests__` 单测 —— 一旦 import 了那条链，
 *   测试就得依赖 obsidian shim 里恰好有对应的桩。抽到这里后，本文件**零依赖**，
 *   任何拆分 / 路由逻辑都能被单测直接钉死。
 *
 * ⚠️ 本文件里的 `collectSubtree` / `collectLevelSections` / `applyRemovalsWithTrace` /
 *    `stripFrontmatter` / `sanitizeName` 是**从 note-refactor.ts 原样搬过来的**，
 *    行为必须与搬运前完全一致；`note-refactor.ts` 仍在 re-export 它们，
 *    因此所有既有调用点（含 `note-refactor-core.ts`）无需改动。
 */

// ─────────────────────────── 章节切片 ───────────────────────────

/** 给定标题起始行与层级，收集其子树：从该标题行起到「下一个层级 ≤ 当前层级」的标题之前（或 EOF）。 */
export function collectSubtree(
	lines: string[],
	startLine: number,
	level: number,
): { start: number; end: number } {
	let end = lines.length;
	for (let i = startLine + 1; i < lines.length; i++) {
		const m = lines[i].match(/^(#{1,6})\s/);
		if (m && m[1].length <= level) {
			end = i;
			break;
		}
	}
	return { start: startLine, end };
}

/**
 * 收集所有处于指定层级的标题及其子树区间（用于「按大纲等级拆分」与「按主题分流」）。
 * 某级标题会包含其下所有更低级标题，直到下一个层级 ≤ 它的标题为止。
 */
export function collectLevelSections(
	lines: string[],
	level: number,
): { start: number; end: number; title: string; text: string }[] {
	const heads: { level: number; startLine: number; text: string }[] = [];
	for (let i = 0; i < lines.length; i++) {
		const m = lines[i].match(/^(#{1,6})\s+(.*)$/);
		if (m) heads.push({ level: m[1].length, startLine: i, text: m[2].trim() });
	}
	const out: { start: number; end: number; title: string; text: string }[] = [];
	for (let i = 0; i < heads.length; i++) {
		if (heads[i].level !== level) continue;
		const { startLine } = heads[i];
		let end = lines.length;
		for (let j = i + 1; j < heads.length; j++) {
			if (heads[j].level <= level) {
				end = heads[j].startLine;
				break;
			}
		}
		out.push({ start: startLine, end, title: heads[i].text, text: lines.slice(startLine, end).join("\n") });
	}
	return out;
}

/** 把多个区间从原文中移除，并在每处插入 trace 行（用于批量替换）。 */
export function applyRemovalsWithTrace(
	lines: string[],
	removals: { start: number; end: number; trace: string }[],
): string {
	const sorted = [...removals].sort((a, b) => a.start - b.start);
	const out: string[] = [];
	let cursor = 0;
	for (const r of sorted) {
		out.push(...lines.slice(cursor, r.start));
		out.push(r.trace);
		cursor = r.end;
	}
	out.push(...lines.slice(cursor));
	return out
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.replace(/^\n+|\n+$/g, "");
}

/** 去掉可能带入的文本块前导 YAML frontmatter（源文档的元数据不应随拆分内容一起搬走）。 */
export function stripFrontmatter(s: string): string {
	// 前导 BOM 会让 /^---/ 失配 → 源 frontmatter 被当成正文带进目标笔记。先剥离 BOM。
	const src = s.startsWith("\uFEFF") ? s.slice(1) : s;
	return src.replace(/^---\n[\s\S]*?\n---\n?/, "").replace(/^\n+/, "");
}

/** 文件名消毒：去掉非法字符、压缩空白、限制长度。 */
export function sanitizeName(s: string): string {
	const cleaned = s.replace(/[\\/:*?"<>|#^[\]]/g, "_").replace(/\s+/g, " ").trim();
	return cleaned.slice(0, 80) || "拆分";
}

// ─────────────────────────── 标题层级工具（摘录分流新增） ───────────────────────────

/** ATX 标题行：最多 3 个前导空格 + `#`~`######` + 空白 + 文本 */
const ATX_RE = /^([ \t]{0,3})(#{1,6})([ \t]+)(.*)$/;

/** 某个标题行的层级；不是标题行则返回 null。 */
export function headingLevelOf(line: string): number | null {
	const m = ATX_RE.exec(line);
	return m ? m[2].length : null;
}

/**
 * 把一段文本里的**所有 ATX 标题**整体位移 `delta` 级，并钳制在 1–6。
 *
 * 为什么要位移：目标文件里批次标题占了 H2，被搬进来的内容必须落到 H3 及以下，
 * 否则折叠大纲时「批次标题包不住内容」，批次的边界就看不出来了。
 * 超界（原 H6 + 1 = H7）一律钳到 H6 —— Markdown 没有 H7，宁可轻微扁平也不能生成非法标题。
 */
export function shiftHeadings(text: string, delta: number): string {
	if (delta === 0) return text;
	return text
		.split("\n")
		.map((line) => {
			const m = ATX_RE.exec(line);
			if (!m) return line;
			const lvl = Math.min(6, Math.max(1, m[2].length + delta));
			return `${m[1]}${"#".repeat(lvl)}${m[3]}${m[4]}`;
		})
		.join("\n");
}

/**
 * 去掉一段文本里**第一个标题行**（连同它后面到下一个标题之前的正文整体保留）。
 *
 * 为什么需要：被移走的那一段自带 `# 联邦` 这个分组标题，而目标文件所在目录/文件名
 * 已经表达了主题；留着它会在目标文件里再造一个与模板重复的 H1（大纲插件全库查重会报）。
 */
export function dropFirstHeading(text: string): string {
	const lines = text.split("\n");
	const i = lines.findIndex((l) => ATX_RE.test(l));
	if (i < 0) return text;
	return [...lines.slice(0, i), ...lines.slice(i + 1)].join("\n");
}

/** 去掉首尾空行（不动内部空行）。 */
export function trimBlankEdges(text: string): string {
	return text.replace(/^\s*\n+/, "").replace(/\n+\s*$/, "");
}

/** 抽出文本里的全部标题文本（用于批次标题去重判定）。 */
export function collectHeadingTexts(text: string): string[] {
	const out: string[] = [];
	for (const line of text.split("\n")) {
		const m = ATX_RE.exec(line);
		if (m) out.push(m[4].trim());
	}
	return out;
}
