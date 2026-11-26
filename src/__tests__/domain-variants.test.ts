import {
	collectH1DomainTitles,
	buildVariantGroups,
	isPlausibleDomainTitle,
} from "../core/domain-variants";

const doc = (path: string, text: string) => ({ path, text });

describe("S6 变体体检 · 只扫像领域名的 H1", () => {
	it("书名 / 日期 / 长句 / 代码块 / frontmatter 一律排除", () => {
		expect(isPlausibleDomainTitle("联邦司法")).toBe(true);
		expect(isPlausibleDomainTitle("《法理中国论稿》")).toBe(false);
		expect(isPlausibleDomainTitle("2026-11-08 星期六")).toBe(false);
		expect(isPlausibleDomainTitle("这是一句很长很长的话，明显不是领域")).toBe(false);
		const lines = [
			"---", "title: 假领域", "---",
			"# 联邦司法",
			"# 《一本书》",
			"```md", "# 代码块里的假领域", "```",
			"## 联邦司法（H2 不算）",
		];
		const out = collectH1DomainTitles([doc("A.md", lines.join("\n"))]);
		expect(out.map((x) => x.name)).toEqual(["联邦司法"]);
		expect(out[0].files).toBe(1);
	});

	it("同名字跨文件累计篇数，同文件重复只算一次", () => {
		const out = collectH1DomainTitles([
			doc("A.md", "# 联邦司法\n# 联邦司法\n# 政治学"),
			doc("B.md", "# 联邦司法"),
		]);
		const by = new Map(out.map((x) => [x.name, x.files]));
		expect(by.get("联邦司法")).toBe(2);
		expect(by.get("政治学")).toBe(1);
	});

	it("疑似组：包含关系与共享词根都进组，只保留 ≥2 条", () => {
		const groups = buildVariantGroups([
			{ name: "政治", files: 9, paths: [] },
			{ name: "政治学", files: 3, paths: [] },
			{ name: "联邦司法", files: 5, paths: [] },
			{ name: "联邦法院", files: 2, paths: [] },
			{ name: "经济学", files: 1, paths: [] },
		]);
		const keys = groups.map((g) => [...g.items.map((i) => i.name)].sort());
		expect(keys.some((k) => k.includes("政治") && k.includes("政治学"))).toBe(true);
		expect(keys.some((k) => k.includes("联邦司法") && k.includes("联邦法院"))).toBe(true);
		expect(groups.every((g) => g.items.length >= 2)).toBe(true);
	});

	it("组内按篇数降序，主名（出现最多）排第一", () => {
		const groups = buildVariantGroups([
			{ name: "联邦司法制度", files: 1, paths: [] },
			{ name: "联邦司法", files: 12, paths: [] },
		]);
		expect(groups[0].items[0].name).toBe("联邦司法");
		expect(groups[0].key).toBe("联邦司法");
	});

	it("完全不相似的名字不并组", () => {
		const groups = buildVariantGroups([
			{ name: "联邦司法", files: 5, paths: [] },
			{ name: "唐诗", files: 3, paths: [] },
		]);
		expect(groups).toEqual([]);
	});
});
