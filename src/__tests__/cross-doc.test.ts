/**
 * 跨文档重复 · 纯逻辑契约（src/core/cross-doc.ts）
 * ------------------------------------------------------------------
 * 锁的是**会决定"报不报 / 报在哪"的口径**：
 *   · 归一化忽略空白与标点、全半角、大小写（跨文档要「同文」，不是"最长公共子串"）
 *   · 命中位置必须映射回**原文下标**（不映射就会拿归一化下标切正文 → 乱码）
 *   · 基准太短/太长一律拒建（4 字在中文里处处相同；整篇当基准毫无意义）
 *   · 软锚点找回：0→lost、1→静默跟随、≥2→ambiguous，**禁止瞎猜**
 */
import {
	CROSS_MAX_CHARS,
	CROSS_MIN_CHARS,
	findBaselineMatches,
	makeBaselineText,
	normalizeForMatch,
	resolveSoftAnchor,
} from "../core/cross-doc";

describe("跨文档 · 归一化", () => {
	it("忽略空白、标点、全半角与大小写", () => {
		expect(normalizeForMatch("郑州商城，AAAA。")).toBe(normalizeForMatch("郑州商城 aaaa"));
		expect(normalizeForMatch("ＡＢＣ　ｄｅｆ")).toBe("abcdef");
	});

	it("汉字与字母数字保留", () => {
		expect(normalizeForMatch(" CRISPR 与编辑 效率 ")).toBe("crispr与编辑效率");
	});
});

describe("跨文档 · 命中查找", () => {
	const doc = [
		"第一段讲背景。",
		"",
		"这里提到郑州商城的城墙规模很大并且保存完整。",
		"中间插入一句无关的话。",
		"末尾又说一次：郑州商城的城墙规模很大并且保存完整。",
	].join("\n");
	const NEEDLE = "郑州商城的城墙规模很大并且保存完整。";

	it("找出全部同文位置，且是**原文**区间（可直接切正文）", () => {
		const hits = findBaselineMatches(doc, normalizeForMatch(NEEDLE));
		expect(hits).toHaveLength(2);
		// 边界标点不计入命中区间：标点本就不参与比对，也不该被染色 / 删除
		for (const h of hits) expect(doc.slice(h.from, h.to)).toBe("郑州商城的城墙规模很大并且保存完整");
	});

	it("行号正确（1 起）", () => {
		const hits = findBaselineMatches(doc, normalizeForMatch(NEEDLE));
		expect(hits.map((h) => h.line).sort((a, b) => a - b)).toEqual([3, 5]);
	});

	it("标点与空白不同也算同文（这才是「同一段」的判据）", () => {
		const base = "郑州商城的城墙规模很大并且保存完整";
		const withPunct = "郑州商城，的城墙规模很大、并且 保存完整。";
		const hits = findBaselineMatches(withPunct, normalizeForMatch(base));
		expect(hits).toHaveLength(1);
		// 区间从首个命中字符连到末个命中字符 → 内部标点/空白自然被包含（那也是原文的一部分）；
		// 只有**末尾之后**的标点不计入（"不计入边界标点"指的就是这个）
		const got = withPunct.slice(hits[0].from, hits[0].to);
		expect(got.startsWith("郑州商城")).toBe(true);
		expect(got.endsWith("保存完整")).toBe(true);
		expect(got.replace(/\s+/g, "").replace(/[，、]/g, "")).toBe(base);
	});

	it("基准短于下限 → 不报（否则全库一片命中）", () => {
		expect(findBaselineMatches(doc, normalizeForMatch("郑州商城"))).toHaveLength(0);
	});

	it("无命中返回空数组", () => {
		expect(findBaselineMatches(doc, normalizeForMatch("完全不相干的另一段文字"))).toHaveLength(0);
	});
});

describe("跨文档 · 建基准的门槛", () => {
	it("太短 → 拒建并说明原因", () => {
		expect("error" in makeBaselineText("郑州商城")).toBe(true);
	});

	it("太长 → 拒建", () => {
		expect("error" in makeBaselineText("字".repeat(CROSS_MAX_CHARS + 1))).toBe(true);
	});

	it("长度合适 → 给出归一化文本", () => {
		const r = makeBaselineText("郑州商城的城墙规模很大并且保存完整。");
		expect("normText" in r).toBe(true);
		if ("normText" in r) expect(r.normText.length).toBeGreaterThanOrEqual(CROSS_MIN_CHARS);
	});

	it("空白内容 → 拒建", () => {
		expect("error" in makeBaselineText("   ")).toBe(true);
	});
});

describe("跨文档 · 软锚点找回", () => {
	const existing = ["库/甲.md", "库/乙.md", "别处/丙.md"];

	it("路径没变 → ok", () => {
		expect(resolveSoftAnchor("库/甲.md", existing)).toEqual({ status: "ok", path: "库/甲.md" });
	});

	it("被移动 / 改名（同 basename 唯一）→ 静默跟随", () => {
		expect(resolveSoftAnchor("旧目录/甲.md", existing)).toEqual({ status: "ok", path: "库/甲.md" });
	});

	it("多个同名候选 → ambiguous（不瞎猜）", () => {
		const r = resolveSoftAnchor("别处/甲.md", ["甲.md", "库/甲.md"]);
		expect(r.status).toBe("ambiguous");
		if (r.status === "ambiguous") expect(r.candidates).toHaveLength(2);
	});

	it("彻底找不到 → lost", () => {
		expect(resolveSoftAnchor("没了/丁.md", existing)).toEqual({ status: "lost" });
		expect(resolveSoftAnchor("库/甲.md", [])).toEqual({ status: "lost" });
	});
});
