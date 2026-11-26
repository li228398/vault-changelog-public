import {
	extractFileFragments,
	groupFragments,
	splitParas,
	type FragFileIndex,
} from "../core/fragment-index";

/** 归一化后 > 20 字，保证超过默认阈值。 */
const P = "这是一段用于测试跨文档片段重复索引的正文它足够长以便超过默认的最小长度阈值";
const MIN = 20;

function fileOf(path: string, content: string, mtime = 1): FragFileIndex {
	return { path, mtime, items: extractFileFragments(content, path, MIN) };
}

describe("跨文档片段索引 · 切段", () => {
	it("按空行切段并给出原文 offset", () => {
		const c = `第一段内容。\n\n第二段内容。`;
		const ps = splitParas(c);
		expect(ps).toHaveLength(2);
		expect(c.slice(ps[0].from, ps[0].to)).toBe("第一段内容。");
		expect(c.slice(ps[1].from, ps[1].to)).toBe("第二段内容。");
	});
});

describe("跨文档片段索引 · 单篇提取", () => {
	it("普通段落会被提取，且带行号", () => {
		const items = extractFileFragments(`开头。\n\n${P}\n\n结尾。`, "a.md", MIN);
		expect(items).toHaveLength(1);
		expect(items[0].line).toBe(3);
	});

	it("**只存指纹与位置**——不存正文 / 归一化文本（体积纪律，v5）", () => {
		const items = extractFileFragments(`${P}\n\n其它。`, "a.md", MIN);
		expect(Object.keys(items[0]).sort()).toEqual(["from", "hash", "line", "to"]);
	});

	it("太短的段落不算（低于阈值）；原文长度不够时直接早退，不做归一化", () => {
		expect(extractFileFragments("太短了。", "a.md", MIN)).toHaveLength(0);
	});

	it("标题行开头的段跳过（标题重复是噪声）", () => {
		expect(extractFileFragments(`## ${P}`, "a.md", MIN)).toHaveLength(0);
	});

	it("frontmatter 里的段跳过", () => {
		expect(extractFileFragments(`---\n${P}\n---\n\n正文。`, "a.md", MIN)).toHaveLength(0);
	});

	it("围栏代码块里的段跳过", () => {
		expect(extractFileFragments(`\`\`\`\n${P}\n\`\`\`\n\n正文。`, "a.md", MIN)).toHaveLength(0);
	});

	it("标点 / 全半角差异归一化后指纹相同", () => {
		const a = extractFileFragments(`${P}，`, "a.md", MIN)[0];
		const b = extractFileFragments(`${P}!`, "b.md", MIN)[0];
		expect(a.hash).toBe(b.hash);
	});
});

describe("跨文档片段索引 · 汇总成组", () => {
	it("同一段出现在两个文件 → 成组（files=2）", () => {
		const g = groupFragments([
			fileOf("a.md", `${P}\n\n独有内容A。`),
			fileOf("b.md", `${P}\n\n独有内容B。`),
		]);
		expect(g).toHaveLength(1);
		expect(g[0].files).toBe(2);
		expect(g[0].locs).toHaveLength(2);
	});

	it("同一段只在**同一个文件**内出现两次 → 不成组（那是「本文重复」的地盘）", () => {
		expect(groupFragments([fileOf("a.md", `${P}\n\n${P}`)])).toHaveLength(0);
	});

	it("双链文字不参与跨文档判重（默认口径，用户 2026-10-13）", () => {
		// 只有链接不同的两段：剔除双链后没有有效内容 → 不成组
		const onlyLinks = "[[笔记甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥]]";
		expect(groupFragments([fileOf("a.md", onlyLinks), fileOf("b.md", onlyLinks)])).toHaveLength(0);
		// 正文相同、链接不同 → 仍算重复（链接文字不计入指纹）
		const a = `${P} [[笔记甲]]`;
		const b = `${P} [[另一篇完全不同的笔记]]`;
		const g = groupFragments([fileOf("a.md", a), fileOf("b.md", b)]);
		expect(g).toHaveLength(1);
	});

	it("组内位置按「文件路径 → 起点」稳定排序", () => {
		const g = groupFragments([
			fileOf("z.md", `无关。\n\n${P}`),
			fileOf("a.md", `${P}\n\n无关。`),
		]);
		expect(g[0].locs.map((l) => l.path)).toEqual(["a.md", "z.md"]);
	});

	it("多组时按「涉及文件数 → 出现处数」降序", () => {
		const one = P;
		const two = `${P}另外`;
		const g = groupFragments([
			fileOf("a.md", `${two}\n\n${one}`),
			fileOf("b.md", `${two}\n\n${one}`),
			fileOf("c.md", `${two}`),
		]);
		// two 涉及 3 个文件，one 只涉及 2 个
		expect(g[0].files).toBe(3);
		expect(g[1].files).toBe(2);
	});
});
