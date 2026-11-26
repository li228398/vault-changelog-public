/**
 * 增量导出「批次属性写入笔记」纯函数测试（2026-10-15，方案 v2 / M1）。
 * 覆盖：条目编解码、追加/去重/截断、normalizer（解法①核心）三条护栏。
 */
import {
	abbreviateWords,
	formatBatchEntry,
	parseBatchEntry,
	appendAndTrim,
	asStringList,
	stripExportBatchField,
	DEFAULT_EXPORT_BATCH_FIELD,
	DEFAULT_EXPORT_BATCH_KEEP,
} from "../core/export-batch-field";

describe("export-batch-field · 条目编解码", () => {
	it("abbreviateWords 口径对齐 fmtCount（<1k 原样 / k / w，去尾零）", () => {
		expect(abbreviateWords(999)).toBe("999");
		expect(abbreviateWords(1240)).toBe("1.24k");
		expect(abbreviateWords(2560)).toBe("2.56k");
		expect(abbreviateWords(12000)).toBe("1.2w");
		expect(abbreviateWords(0)).toBe("0");
	});

	it("formatBatchEntry：日期 · 版本 · 字数", () => {
		expect(formatBatchEntry("2026-10-15", 7, 1240)).toBe("2026-10-15 · v7 · 1.24k字");
		expect(formatBatchEntry("2026-10-15", 1, 800)).toBe("2026-10-15 · v1 · 800字");
	});

	it("formatBatchEntry：缺 versionNo 时省略 v 段", () => {
		expect(formatBatchEntry("2026-10-15", undefined, 800)).toBe("2026-10-15 · 800字");
		expect(formatBatchEntry("2026-10-15", null, 800)).toBe("2026-10-15 · 800字");
	});

	it("parseBatchEntry 往返：日期与版本号可还原", () => {
		const e = formatBatchEntry("2026-10-15", 7, 1240);
		const p = parseBatchEntry(e);
		expect(p.date).toBe("2026-10-15");
		expect(p.versionNo).toBe(7);
		expect(p.words).toBe("1.24k");
	});

	it("parseBatchEntry 对空/异常输入宽松不抛", () => {
		expect(parseBatchEntry("")).toEqual({ date: "", versionNo: null, words: "" });
		expect(parseBatchEntry("随便一句")).toEqual({ date: "", versionNo: null, words: "" });
	});

	it("asStringList：数组 / 单串 / 空 归一并过滤空串", () => {
		expect(asStringList(["a", "b"])).toEqual(["a", "b"]);
		expect(asStringList("a")).toEqual(["a"]);
		expect(asStringList(undefined)).toEqual([]);
		expect(asStringList(["a", "", "b"])).toEqual(["a", "b"]);
	});
});

describe("export-batch-field · appendAndTrim", () => {
	it("空列表 → 仅新条目", () => {
		expect(appendAndTrim(undefined, "2026-10-15 · v1 · 800字", 20)).toEqual(["2026-10-15 · v1 · 800字"]);
	});

	it("追加且保持旧→新正序", () => {
		const out = appendAndTrim(["2026-10-14 · v1 · 800字"], "2026-10-15 · v2 · 820字", 20);
		expect(out).toEqual(["2026-10-14 · v1 · 800字", "2026-10-15 · v2 · 820字"]);
	});

	it("同 versionNo 重新导出 → 更新该条（不堆叠）", () => {
		const out = appendAndTrim(
			["2026-10-14 · v1 · 800字", "2026-10-15 · v2 · 820字"],
			"2026-10-16 · v2 · 900字",
			20,
		);
		expect(out).toEqual(["2026-10-14 · v1 · 800字", "2026-10-16 · v2 · 900字"]);
	});

	it("超过 keep → 只留最近 keep 条（丢最旧）", () => {
		const list = ["v1", "v2", "v3"].map((v) => `2026-10-1${v[1]} · ${v} · 100字`);
		const out = appendAndTrim(list, "2026-10-20 · v4 · 100字", 3);
		expect(out).toHaveLength(3);
		expect(out[out.length - 1]).toBe("2026-10-20 · v4 · 100字");
		expect(out).not.toContain("2026-10-11 · v1 · 100字");
	});

	it("keep 非法 → 退回默认 20", () => {
		const out = appendAndTrim([], "x", 0);
		expect(out).toEqual(["x"]);
		expect(DEFAULT_EXPORT_BATCH_KEEP).toBe(20);
	});
});

describe("export-batch-field · stripExportBatchField（解法① normalizer）", () => {
	it("多行列表块：只删该字段，其它键与正文不动", () => {
		const text = [
			"---",
			"title: 笔记",
			"文件导出批次:",
			'  - "2026-10-15 · v7 · 1.2k字"',
			'  - "2026-10-16 · v8 · 1.2k字"',
			"tags: [a]",
			"---",
			"",
			"# 正文",
		].join("\n");
		const out = stripExportBatchField(text);
		expect(out).toBe(["---", "title: 笔记", "tags: [a]", "---", "", "# 正文"].join("\n"));
	});

	it("单行内联列表：删该行即可", () => {
		const text = ["---", "文件导出批次: [\"a\"]", "title: 笔记", "---", "# 正文"].join("\n");
		expect(stripExportBatchField(text)).toBe(["---", "title: 笔记", "---", "# 正文"].join("\n"));
	});

	it("字段是唯一键 → 移除整个 frontmatter 并吞掉一个前导空行", () => {
		const text = ["---", "文件导出批次:", '  - "2026-10-15 · v7 · 124字"', "---", "", "# 标题"].join("\n");
		expect(stripExportBatchField(text)).toBe("# 标题");
	});

	it("无该字段 → 原样返回同一字符串", () => {
		const text = ["---", "title: 笔记", "---", "# 正文"].join("\n");
		expect(stripExportBatchField(text)).toBe(text);
	});

	it("无 frontmatter → 原样返回", () => {
		const text = "# 正文\n没有 frontmatter";
		expect(stripExportBatchField(text)).toBe(text);
	});

	it("护栏：正文/代码块里出现同名行也不动（只扫 frontmatter）", () => {
		const text = ["---", "title: 笔记", "---", "", "```yaml", "文件导出批次:", "  - x", "```", "# 正文"].join("\n");
		expect(stripExportBatchField(text)).toBe(text);
	});

	it("幂等：strip(strip(x)) === strip(x)", () => {
		const text = ["---", "title: 笔记", "文件导出批次:", '  - "2026-10-15 · v7 · 124字"', "---", "", "# 正文"].join("\n");
		const once = stripExportBatchField(text);
		expect(stripExportBatchField(once)).toBe(once);
	});

	it("自定义字段名生效", () => {
		const text = ["---", "我的字段: 1", "其它: 2", "---", "正文"].join("\n");
		expect(stripExportBatchField(text, "我的字段")).toBe(["---", "其它: 2", "---", "正文"].join("\n"));
	});

	it("解法①语义：写字段前后的差异被完全归一（old 有字段 / new 无字段 → 归一相等）", () => {
		const before = ["---", "title: 笔记", "---", "", "# 正文"].join("\n");
		const after = [
			"---",
			"title: 笔记",
			"文件导出批次:",
			'  - "2026-10-15 · v1 · 124字"',
			"---",
			"",
			"# 正文",
		].join("\n");
		expect(stripExportBatchField(after)).toBe(stripExportBatchField(before));
		expect(stripExportBatchField(after)).toBe(before);
	});

	it("默认字段名常量为 文件导出批次", () => {
		expect(DEFAULT_EXPORT_BATCH_FIELD).toBe("文件导出批次");
	});
});
