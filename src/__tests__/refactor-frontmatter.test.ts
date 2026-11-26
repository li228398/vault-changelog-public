import {
	inheritableFrontMatterYaml,
	mergeSourceMetaIntoTarget,
	upsertFrontmatter,
} from "../commands/note-refactor";

describe("笔记重构 frontmatter 继承", () => {
	test("拆分新文件继承源标签/状态，排除私有与追踪字段", () => {
		const src = `---
tags: [a, b]
阅读状态: 在读
评分: 5
笔记状态: 私密
来源: old.md
---
# 标题
正文`;
		const out = inheritableFrontMatterYaml(src);
		expect(out).toContain('tags: ["a", "b"]');
		expect(out).toContain('阅读状态: "在读"');
		expect(out).toContain('评分: "5"');
		expect(out).not.toContain("笔记状态");
		expect(out).not.toContain("来源");
	});

	test("源 frontmatter 为块列表时也能继承 tags", () => {
		const src = `---
tags:
  - a
  - b
---
body`;
		expect(inheritableFrontMatterYaml(src)).toContain('tags: ["a", "b"]');
	});

	test("源无 frontmatter 时返回空串", () => {
		expect(inheritableFrontMatterYaml("# 无 frontmatter\n正文")).toBe("");
	});

	test("合并：源 tags 并入目标（并集），目标缺失安全键补齐，目标原有字段保留", () => {
		const target = `---
tags: [a]
评分: 3
自定义: 保留
---
目标正文`;
		const srcFm = { tags: ["b", "a"], 阅读状态: "已读" } as any;
		const out = mergeSourceMetaIntoTarget(target, srcFm);
		expect(out).toContain('tags: ["a", "b"]');
		expect(out).toContain("评分: 3"); // 目标原有评分不被源覆盖
		expect(out).toContain('阅读状态: "已读"'); // 源补齐
		expect(out).toContain("自定义: 保留"); // 目标自定义字段保留
		expect(out).toContain("目标正文");
	});

	test("合并：源无 frontmatter 时原样返回目标", () => {
		const target = `---
tags: [a]
---
正文`;
		expect(mergeSourceMetaIntoTarget(target, undefined)).toBe(target);
	});

	test("合并：目标无 frontmatter 时也能补建（源 tags）", () => {
		const target = `目标正文`;
		const out = mergeSourceMetaIntoTarget(target, { tags: ["x"] } as any);
		expect(out).toContain('tags: ["x"]');
		expect(out).toContain("目标正文");
	});
});

describe("upsertFrontmatter：前导 BOM 不应叠出第二块 frontmatter", () => {
	const fmDelims = (s: string) => s.split("\n").filter((l) => l.trim() === "---").length;
	// 用 fromCharCode 构造，避免源码里混入不可见字符
	const BOM = String.fromCharCode(0xfeff);

	test("带 BOM + 已有 frontmatter：写进原块，不新增第二块", () => {
		const out = upsertFrontmatter(BOM + "---\ntags: [a]\n---\n正文", "来源", "old.md");
		expect(out.startsWith(BOM)).toBe(true); // BOM 原样留在最前
		expect(fmDelims(out)).toBe(2); // 只有开 + 闭两个 ---
		expect(out).toContain('来源: "old.md"');
		expect(out).toContain("tags: [a]"); // 原有字段不丢
		expect(out).toContain("正文");
	});

	test("带 BOM + 无 frontmatter：补建一块，BOM 仍在最前", () => {
		const out = upsertFrontmatter(BOM + "# 标题\n正文", "来源", "old.md");
		expect(out.startsWith(BOM + "---\n")).toBe(true);
		expect(fmDelims(out)).toBe(2);
		expect(out).toContain("# 标题\n正文");
	});

	test("无 BOM 常规：append=false 覆盖同名属性", () => {
		const out = upsertFrontmatter('---\n来源: "a.md"\n---\n正文', "来源", "b.md");
		expect(fmDelims(out)).toBe(2);
		expect(out).toContain('来源: "b.md"');
		expect(out).not.toContain("a.md");
	});

	test("append=true 把新值拼到已有值之后", () => {
		const out = upsertFrontmatter('---\n来源: "a.md"\n---\n正文', "来源", "b.md", true);
		expect(out).toContain('来源: "a.md; b.md"');
	});
});
