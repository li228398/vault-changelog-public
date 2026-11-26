/**
 * 搜索：安全高亮 + 查询解析 + 匹配模式（纯函数，无需 DOM）
 * 重点守护两条铁律：
 *   ① 高亮必须**先转义再插 <mark>**（否则笔记正文里的 `<script>` 会变成真实节点）
 *   ② 「同段 / 同行」必须真的是"同一段落 / 同一行"，不能退化成"整篇都算命中"
 */

import {
	describeGroups,
	describeQuery,
	escapeHtml,
	findSnippets,
	highlightHtml,
	matchGroups,
	matchQuery,
	splitTerms,
	type KeywordGroups,
} from "../core/search-scan";

describe("搜索：安全与高亮", () => {
	it("escapeHtml 必须转义 < > &", () => {
		expect(escapeHtml("<script>&")).toBe("&lt;script&gt;&amp;");
	});

	it("★ 高亮先转义再插 mark：正文含 <script> 不得产生真实标签", () => {
		const html = highlightHtml("危险 <script>alert(1)</script> 文本", ["script"]);
		expect(html).not.toContain("<script>");
		expect(html).toContain("&lt;");
		expect(html).toContain("vc-search-hit");
	});

	it("高亮包裹命中词", () => {
		expect(highlightHtml("知识管理", ["管理"])).toBe(
			'知识<mark class="vc-search-hit">管理</mark>',
		);
	});
});

describe("搜索：查询解析", () => {
	it("空格分词，引号内视为一个短语", () => {
		expect(splitTerms('a "b c" d')).toEqual(["a", "b c", "d"]);
	});

	it("空查询不产生词", () => {
		expect(splitTerms("   ")).toEqual([]);
	});
});

describe("搜索：匹配模式", () => {
	it("all = 全部命中，any = 任一命中", () => {
		expect(matchQuery("甲乙丙", ["甲", "乙"], "all")).toBe(true);
		expect(matchQuery("甲丙", ["甲", "乙"], "all")).toBe(false);
		expect(matchQuery("甲丙", ["甲", "乙"], "any")).toBe(true);
	});

	it("block 同段：必须落在同一段落（空行分隔）", () => {
		expect(matchQuery("第一段有甲和乙", ["甲", "乙"], "block")).toBe(true);
		expect(matchQuery("第一段有甲\n\n第二段有乙", ["甲", "乙"], "block")).toBe(false);
	});

	it("line 同行：必须落在同一行", () => {
		expect(matchQuery("这一行有甲和乙", ["甲", "乙"], "line")).toBe(true);
		expect(matchQuery("这一行有甲\n下一行有乙", ["甲", "乙"], "line")).toBe(false);
	});

	it("section 同章节：必须落在同一标题小节内", () => {
		expect(matchQuery("## 甲节\n唯有甲\n## 乙节\n唯有乙", ["甲", "乙"], "section")).toBe(false);
		expect(matchQuery("## 一节\n这里有甲也有乙", ["甲", "乙"], "section")).toBe(true);
	});

	it("反契约：同段/同行不可退化成「整篇命中」", () => {
		const text = "甲在开头\n\n中间有很多内容\n\n乙在结尾";
		expect(matchQuery(text, ["甲", "乙"], "all")).toBe(true); // 整篇确实都有
		expect(matchQuery(text, ["甲", "乙"], "block")).toBe(false); // 但不同段 → 不命中
		expect(matchQuery(text, ["甲", "乙"], "line")).toBe(false);
	});

	it("空词表不命中", () => {
		expect(matchQuery("任意内容", [], "all")).toBe(false);
	});
});

describe("搜索：片段抽取", () => {
	it("返回命中位置，且可按位置复原命中词", () => {
		const s = findSnippets("前面一些文字，这里是命中词，后面一些文字", ["命中词"], 1, 5);
		expect(s.length).toBe(1);
		expect(s[0].text.slice(s[0].hitStart, s[0].hitStart + s[0].hitLength)).toBe("命中词");
	});

	it("无命中时返回空", () => {
		expect(findSnippets("完全没有相关内容", ["不存在"]).length).toBe(0);
	});
});

describe("搜索：含义说明", () => {
	it("未输入时给出引导语", () => {
		expect(describeQuery([], "all")).toContain("还没有输入");
	});

	it("全部 = 同时包含；任一 = 任意一个", () => {
		expect(describeQuery(["甲", "乙"], "all")).toContain("同时包含");
		expect(describeQuery(["甲", "乙"], "any")).toContain("任意一个");
	});

	it("同段 / 同行分别说明作用域", () => {
		expect(describeQuery(["甲", "乙"], "block")).toContain("同一段落");
		expect(describeQuery(["甲", "乙"], "line")).toContain("同一行");
	});

	it("引号短语被标为短语", () => {
		expect(describeQuery(["甲 乙"], "all")).toContain("短语");
	});
});

describe("搜索：布尔分组（AND/OR/NOT）", () => {
	const g = (all: string[], any: string[] = [], none: string[] = []): KeywordGroups => ({ all, any, none });

	it("三组皆空（仅筛选）→ 放行", () => {
		expect(matchGroups("任意内容", g([]), "all")).toBe(true);
	});

	it("all = AND：必须全部包含", () => {
		expect(matchGroups("甲和乙都在", g(["甲", "乙"]), "all")).toBe(true);
		expect(matchGroups("只有甲", g(["甲", "乙"]), "all")).toBe(false);
	});

	it("any = OR：任一包含即可（与 all 是 AND 关系）", () => {
		// 同时有 all 与 any：all 不满足则整体不命中
		expect(matchGroups("有甲也有丙", g(["甲"], ["丙"]), "all")).toBe(true);
		expect(matchGroups("这里有丙呢", g(["甲"], ["丙"]), "all")).toBe(false);
		// 仅 any：命中其一即可
		expect(matchGroups("这里有丙", g([], ["丙", "丁"]), "all")).toBe(true);
		expect(matchGroups("啥都没有", g([], ["丙", "丁"]), "all")).toBe(false);
	});

	it("none = NOT：含排除词则剔除，且不影响 OR", () => {
		expect(matchGroups("包含甲且无排除词", g(["甲"], [], ["戊"]), "all")).toBe(true);
		expect(matchGroups("包含甲且含戊", g(["甲"], [], ["戊"]), "all")).toBe(false);
		// none 永远最后按 AND 剔除，不参与 OR：any 命中但 none 命中 → 仍剔除
		expect(matchGroups("有丙也有戊", g([], ["丙"], ["戊"]), "all")).toBe(false);
	});

	it("含义说明覆盖三组", () => {
		const s = describeGroups(g(["甲"], ["丙"], ["戊"]), "all");
		expect(s).toContain("必须同时包含");
		expect(s).toContain("任一包含");
		expect(s).toContain("且排除");
	});
});
