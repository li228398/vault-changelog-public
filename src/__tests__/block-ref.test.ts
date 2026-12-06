import {
	BlockRefIndex,
	anchorAtEndOf,
	extractBlockRefs,
	parseGenericAnchors,
	parseHighlightBlocks,
	readGenericBody,
	replaceBlockBody,
	readHighlightBody,
	replaceHighlightBody,
} from "../core/block-ref";

/**
 * 回归护栏（2026-10-09）：锚点正则曾带 `^>` 前缀约束，
 * 而高亮块解析时会先 `replace(/^>\s?/, "")` 剥掉 `>` → 永远 exec 不到，
 * 表现为「行内块引用一直显示失效」。此前**没有任何测试覆盖**这一条，故钉住。
 */
describe("块引用锚点解析", () => {
	it("高亮块能解析出锚点与正文", () => {
		const content = `> [!highlight-夹地]\n> 标题\n> 正文第一行\n> 正文第二行\n> #标签1\n> ^hl-abc12`;
		const r = parseHighlightBlocks(content, "a.md", 1);
		expect(r).toHaveLength(1);
		expect(r[0].anchor).toBe("hl-abc12");
		expect(r[0].body).toContain("正文第一行");
		expect(r[0].theme).toBe("夹地");
	});

	it("普通段落结尾的 `^id` 也能当锚点（引用化给基准补锚点用）", () => {
		const content = `这是一段普通正文。\n\n另一段内容。 ^sb-xyz`;
		const r = parseGenericAnchors(content, "a.md", 1);
		expect(r.map((x) => x.anchor)).toEqual(["sb-xyz"]);
		expect(r[0].body).toBe("另一段内容。");
	});

	it("anchorAtEndOf 识别段尾锚点；没有则返回 null", () => {
		expect(anchorAtEndOf("正文内容。 ^sb-1")).toBe("sb-1");
		expect(anchorAtEndOf("正文内容。")).toBeNull();
	});

	it("索引同时收录两类锚点（高亮块优先，不互相覆盖）", () => {
		const idx = new BlockRefIndex();
		idx.setFile("a.md", 1, `> [!highlight]\n> 块内容\n> ^hl-a\n\n普通段落 ^sb-b`);
		expect(idx.get("hl-a")?.body).toContain("块内容");
		expect(idx.get("sb-b")?.body).toBe("普通段落");
		expect(idx.size).toBe(2);
	});
});

/** 第 4 步「双向同步」的反向索引：从基准能查到谁引用了它。 */
describe("反向引用索引", () => {
	it("extractBlockRefs 取到锚点与行号", () => {
		const c = `第一行\n见 ![[甲#^sb-a]] 和 ![[乙#^sb-b]]\n\n![[甲#^sb-a]]`;
		const r = extractBlockRefs(c, "x.md");
		expect(r.map((u) => u.anchor)).toEqual(["sb-a", "sb-b", "sb-a"]);
		expect(r.map((u) => u.line)).toEqual([2, 2, 4]);
		expect(r[0].path).toBe("x.md");
	});

	it("索引维护反向引用：重设内容 / 删除文件后清除", () => {
		const idx = new BlockRefIndex();
		idx.setFile("a.md", 1, "正文 ^sb-a");
		idx.setFile("b.md", 1, `引用 ![[a#^sb-a]] 与 ![[a#^sb-a]]`);
		expect(idx.refCount("sb-a")).toBe(2);
		expect(idx.refsOf("sb-a").map((u) => u.path)).toEqual(["b.md", "b.md"]);
		// b.md 改成不再引用 → 反向条目应清掉
		idx.setFile("b.md", 2, "没有引用了");
		expect(idx.refCount("sb-a")).toBe(0);
		// 再引用，然后删除该文件
		idx.setFile("b.md", 3, "![[a#^sb-a]]");
		expect(idx.refCount("sb-a")).toBe(1);
		idx.removeFile("b.md");
		expect(idx.refCount("sb-a")).toBe(0);
	});
});

/** 第 4 步「任一处改 → 写回基准」的纯逻辑。 */
describe("就地编辑：段落正文读写", () => {
	it("readGenericBody 取段落正文（不含锚点），无锚点则 null", () => {
		expect(readGenericBody("前段\n\n正文内容。 ^sb-1", "a.md", "sb-1")).toBe("正文内容。");
		expect(readGenericBody("正文内容。", "a.md", "sb-1")).toBeNull();
	});

	it("replaceBlockBody 替换整段并保留段尾锚点", () => {
		const c = "前段\n\n旧正文 ^sb-9\n\n后段";
		expect(replaceBlockBody(c, "sb-9", "新正文")).toBe("前段\n\n新正文 ^sb-9\n\n后段");
	});

	it("多行段落整体替换", () => {
		const c = "甲\n\n第一行\n第二行 ^sb-9\n\n乙";
		expect(replaceBlockBody(c, "sb-9", "X\nY")).toBe("甲\n\nX\nY ^sb-9\n\n乙");
	});

	it("锚点不在段末 / 段落是 callout / 锚点不存在 → 返回 null（宁可不动，不可改错）", () => {
		expect(replaceBlockBody("甲 ^sb-1\n乙", "sb-1", "x")).toBeNull();
		expect(replaceBlockBody("> [!highlight]\n> 正文\n> ^hl-1", "hl-1", "x")).toBeNull();
		expect(replaceBlockBody("没有这个锚点", "sb-x", "x")).toBeNull();
	});
});

/**
 * 高亮块基准就地编辑（2026-11-30）：改基准 → 所有引用一起变。
 * 结构安全契约：callout 头 / 标签行 / 锚点行必须原样保留；嵌套 callout 宁可放弃。
 */
describe("就地编辑：高亮块 callout 正文读写", () => {
	const CALLOUT = `> [!highlight-夹地]\n> 标题\n> 正文第一行\n> 正文第二行\n> #标签1 #标签2\n> ^hl-abc12`;

	it("readHighlightBody 取正文，不含头 / 标签 / 锚点", () => {
		expect(readHighlightBody(CALLOUT, "hl-abc12")).toBe("标题\n正文第一行\n正文第二行");
	});

	it("锚点不存在 / 不是高亮块 callout → null", () => {
		expect(readHighlightBody(CALLOUT, "hl-other")).toBeNull();
		expect(readHighlightBody("> [!note]\n> 随便写\n> ^hl-abc12", "hl-abc12")).toBeNull();
	});

	it("replaceHighlightBody 只换正文，保留头 / 标签 / 锚点原样", () => {
		const next = replaceHighlightBody(CALLOUT, "hl-abc12", "新正文第一行\n新正文第二行");
		expect(next).not.toBeNull();
		const out = next!.split("\n");
		expect(out[0]).toBe("> [!highlight-夹地]");
		expect(out[1]).toBe("> 新正文第一行");
		expect(out[2]).toBe("> 新正文第二行");
		expect(out[3]).toBe("> #标签1 #标签2");
		expect(out[4]).toBe("> ^hl-abc12");
	});

	it("多行正文 + 尾随空白被压平，不引入多余空行", () => {
		const next = replaceHighlightBody(CALLOUT, "hl-abc12", "  单行正文  \n\n");
		expect(next!.split("\n")).toEqual([
			"> [!highlight-夹地]", "> 单行正文", "> #标签1 #标签2", "> ^hl-abc12",
		]);
	});

	it("嵌套 callout 放弃写入（返回 null）", () => {
		const nested = `> [!highlight]\n> 外层\n> [!note]\n> 内层\n> ^hl-x`;
		expect(replaceHighlightBody(nested, "hl-x", "新")).toBeNull();
	});

	it("锚点不在 callout 内 → null", () => {
		const broken = `> [!highlight]\n> 正文\n> ^hl-y\n普通正文 ^hl-z`;
		expect(replaceHighlightBody(broken, "hl-z", "新")).toBeNull();
	});
});
