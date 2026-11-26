/**
 * 增量导出「批次属性写入笔记」纯函数内核（2026-10-15，方案 v2 / 里程碑 M1）。
 *
 * 目标：导出后把「导出日期 · 内容版本 · 当时字数」写进每篇被导出笔记的一个**受管字段**
 * （默认 `文件导出批次`），作为可移植 / 人可见 / 跨插件（超级大纲）可读 / 再导入判重的**只读镜像**。
 * 权威判重仍在导出记录层（`ExportRecordFile.versionAt`），本字段不当判重源。
 *
 * 本文件只放**纯函数**（不读盘、不依赖 obsidian），便于回归测试锁死：
 *  - `abbreviateWords` / `formatBatchEntry` / `parseBatchEntry`：条目编解码，口径对齐全站 k/w。
 *  - `appendAndTrim`：追加 + 按版本号去重 + 截断到最近 N 条。
 *  - `stripExportBatchField`：**解法①核心** —— 只删该受管字段块、其余一字不改，
 *    供快照后端在记录版本前归一，使"字段写入"不产生实质 diff（详见实施方案 §3）。
 *
 * 铁律：`stripExportBatchField` 任何异常/不确定都**原样返回**，绝不误伤正文或其它字段。
 */

/** 默认受管字段名（与方案一致，可在设置改）。 */
export const DEFAULT_EXPORT_BATCH_FIELD = "文件导出批次";
/** 默认只保留最近 N 条（超出丢最旧）。 */
export const DEFAULT_EXPORT_BATCH_KEEP = 20;

/**
 * 字数自适应缩写，口径对齐 `ui/components.ts` 的 `fmtCount`：
 *  - < 1000：原样（如 999）
 *  - [1000, 1w)：X.XXk（两位小数去尾零），如 2560 → 2.56k
 *  - >= 1w：X.XXw，如 10000 → 1w
 * 这里内联一份而不再造依赖：core 保持纯叶子模块，避免 core→ui 的引用/环。
 */
export function abbreviateWords(n: number): string {
	const sign = n < 0 ? "-" : "";
	const abs = Math.abs(n);
	if (!Number.isFinite(abs)) return "0";
	if (abs < 1000) return sign + String(abs);
	if (abs < 10000) return sign + (abs / 1000).toFixed(2).replace(/\.?0+$/, "") + "k";
	return sign + (abs / 10000).toFixed(2).replace(/\.?0+$/, "") + "w";
}

/**
 * 生成一条批次条目：`YYYY-MM-DD · v{N} · {W}字`。
 * versionNo 缺省（旧数据/无版本信息）时省略 `v{N}` 段，只留 `日期 · 字数`。
 */
export function formatBatchEntry(
	date: string,
	versionNo: number | undefined | null,
	words: number,
): string {
	const parts: string[] = [String(date)];
	if (versionNo != null && Number.isFinite(versionNo)) parts.push(`v${Math.round(versionNo)}`);
	parts.push(`${abbreviateWords(words)}字`);
	return parts.join(" · ");
}

export interface ParsedBatchEntry {
	/** YYYY-MM-DD；缺省为 ""。 */
	date: string;
	/** 版本号；缺省为 null。 */
	versionNo: number | null;
	/** 字数的缩写串（如 "1.2k"）；缺省为 ""。 */
	words: string;
}

/** 解析一条批次条目（宽松，用于读取 / 跨插件，不参与写入）。格式不符返回各段空值而非 null。 */
export function parseBatchEntry(entry: string): ParsedBatchEntry {
	const s = String(entry ?? "").trim();
	if (!s) return { date: "", versionNo: null, words: "" };
	const segs = s.split(/\s*·\s*/);
	const date = (segs.find((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.trim())) ?? "").trim();
	const vSeg = segs.find((x) => /^v\d+$/i.test(x.trim()));
	const versionNo = vSeg ? parseInt(vSeg.trim().slice(1), 10) : null;
	const wSeg = (segs.find((x) => /字$/.test(x.trim())) ?? "").trim();
	return { date, versionNo, words: wSeg.replace(/字$/, "") };
}

/**
 * 把 frontmatter 里的字段值统一成字符串数组（可能是数组 / 单串 / 缺失）。
 */
export function asStringList(v: unknown): string[] {
	if (Array.isArray(v)) return v.map((x) => String(x)).filter((x) => x.length > 0);
	if (v == null || v === "") return [];
	return [String(v)];
}

/**
 * 解析 frontmatter 字段值（数组 / 单串 / 缺失）→ 批次条目数组（旧→新）。
 * 供跨插件只读（T8：超级大纲读「文件导出批次」做再导入判重）；格式不符的条目退化为各段空值。
 */
export function parseBatchList(v: unknown): ParsedBatchEntry[] {
	return asStringList(v).map(parseBatchEntry);
}

/**
 * 追加一条批次条目并截断到最近 `keep` 条（旧→新正序，返回新数组）。
 *  - 去重口径：同 `versionNo` 只保留**最新**一次（重新导出同一版本 → 更新其日期/字数，不堆叠）；
 *    versionNo 缺失时按整串去重。
 *  - 截断：超过 keep 丢最旧。
 */
export function appendAndTrim(
	list: unknown,
	entry: string,
	keep: number = DEFAULT_EXPORT_BATCH_KEEP,
): string[] {
	const arr = asStringList(list);
	const parsed = parseBatchEntry(entry);
	let base = arr;
	if (parsed.versionNo != null) {
		base = arr.filter((e) => parseBatchEntry(e).versionNo !== parsed.versionNo);
	} else {
		base = arr.filter((e) => e !== entry);
	}
	base.push(entry);
	const k = Number.isFinite(keep) ? Math.max(1, Math.floor(keep)) : DEFAULT_EXPORT_BATCH_KEEP;
	return base.length > k ? base.slice(base.length - k) : base;
}

/** frontmatter 顶层键行正则（列 0；键名做正则转义）。 */
function keyLineRe(field: string): RegExp {
	return new RegExp("^" + field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*:");
}

/**
 * 从 Markdown 文本中**只删除** `field` 这一个 frontmatter 顶层键块，其余一字不改。
 * 用于解法①：快照后端记录版本前先归一新内容，若归一体与上一版逐字相同则判为"元数据写入、非实质改动"。
 *
 * 行为：
 *  - 只动文件最顶部 frontmatter（首个 `---` 到下一个 `---` 之间）；
 *  - 单行值（`field: x` / 内联列表）删该行；多行值（`field:` + 缩进子行）连子行一起删；
 *  - 删完若 frontmatter 变空 → 连首尾 `---` 一并移除，并吞掉一个前导空行（抵消 Obsidian 新建 frontmatter 的副作用）；
 *  - 无 frontmatter / 无该键 / frontmatter 未闭合 → **原样返回同一字符串**。
 */
export function stripExportBatchField(text: string, field: string = DEFAULT_EXPORT_BATCH_FIELD): string {
	const key = (field ?? "").trim();
	if (!key || typeof text !== "string" || text.length === 0) return text;
	const lines = text.split("\n");
	if ((lines[0] ?? "").trim() !== "---") return text; // 无 frontmatter
	let end = -1;
	for (let i = 1; i < lines.length; i++) {
		if (lines[i].trim() === "---") {
			end = i;
			break;
		}
	}
	if (end < 0) return text; // frontmatter 未闭合 → 不动
	const re = keyLineRe(key);
	let start = -1;
	for (let i = 1; i < end; i++) {
		if (re.test(lines[i])) {
			start = i;
			break;
		}
	}
	if (start < 0) return text; // 无该键 → 不动

	const colon = lines[start].indexOf(":");
	const after = lines[start].slice(colon + 1).trim();
	let blockEnd = start;
	if (after === "") {
		// 多行值：吃干净后续缩进子行（列表项 / 续行），直到下一个列 0 键或 frontmatter 结束
		let j = start + 1;
		while (j < end && /^\s+/.test(lines[j])) {
			blockEnd = j;
			j++;
		}
	}

	const fmRest = lines.slice(1, start).concat(lines.slice(blockEnd + 1, end));
	if (fmRest.length === 0) {
		// frontmatter 被清空 → 移除整块（含首尾 ---），并吞掉一个紧随的空行
		const rest = lines.slice(end + 1);
		if (rest[0] === "") rest.shift();
		return rest.join("\n");
	}
	// 保留：开 --- + 剩余 frontmatter 键 + 闭 --- 及其后正文
	return lines.slice(0, 1).concat(fmRest, lines.slice(end)).join("\n");
}
