/**
 * 文档划线（<u>…</u>）契约
 * - 定位：仅「当前文档内」值得注意的内容（全库级重要内容由高亮块插件负责）
 * - 提取要跳过代码块 / 行内代码
 * - toggle 防重复嵌套 <u><u>…</u></u>
 */

import {
	buildQuoteText,
	escapeCursorFromMarkup,
	extractMarkup,
	extractStrikethroughs,
	extractUnderlines,
	nearestHeading,
	removeMarkupAt,
	removeMarkupMany,
	toggleStrikethroughText,
	toggleUnderlineText,
	markupAt,
} from "../core/underline";

/**
 * 光标退出标记区间（2026-10-06 用户实测「点划线后源码仍露着」的第一手修法）：
 * 平台是把「光标所在那一行」的行内 HTML 摊开，跟点不点击无关。
 */
describe("光标退出标记区间", () => {
	it("光标在区间内（含标签）→ 退到区间末尾", () => {
		const s = "前<u>中</u>后";
		const it = extractUnderlines(s)[0];
		expect(escapeCursorFromMarkup(it.from, it.from, it.to)).toBe(it.to);
		expect(escapeCursorFromMarkup(it.from + 1, it.from, it.to)).toBe(it.to);
		expect(escapeCursorFromMarkup(it.to, it.from, it.to)).toBe(it.to);
	});

	it("光标已在区间外 → 不动它（返回 null）", () => {
		const s = "前<u>中</u>后";
		const it = extractUnderlines(s)[0];
		expect(escapeCursorFromMarkup(0, it.from, it.to)).toBeNull();
		expect(escapeCursorFromMarkup(it.to + 1, it.from, it.to)).toBeNull();
	});

	it("异常输入兜底为 null（不动光标）", () => {
		expect(escapeCursorFromMarkup(Number.NaN, 0, 5)).toBeNull();
	});
});

describe("文档划线 · 提取", () => {
	it("提取 <u> 内容并给出 1 起行号", () => {
		const content = "第一行\n第二行 <u>重点</u> 结尾\n第三行";
		const items = extractUnderlines(content);
		expect(items.length).toBe(1);
		expect(items[0].text).toBe("重点");
		expect(items[0].line).toBe(2);
	});

	it("跳过围栏代码块里的 <u>（那是示例代码，不是划线）", () => {
		const content = ["```html", "<u>示例</u>", "```", "正文 <u>真的划线</u>"].join("\n");
		const items = extractUnderlines(content);
		expect(items.length).toBe(1);
		expect(items[0].text).toBe("真的划线");
	});

	it("跳过行内代码里的 <u>", () => {
		const content = "代码 `<u>x</u>` 与划线 <u>y</u>";
		const items = extractUnderlines(content);
		expect(items.map((i) => i.text)).toEqual(["y"]);
	});

	it("没有划线时返回空数组", () => {
		expect(extractUnderlines("纯文本，没有标签").length).toBe(0);
	});

	it("from/to 精确覆盖整段 <u>…</u>（供逐条移除）", () => {
		const content = "前<u>中</u>后";
		const it = extractUnderlines(content)[0];
		expect(content.slice(it.from, it.to)).toBe("<u>中</u>");
	});
});

describe("文档划线 · toggle", () => {
	it("未划线 → 加上", () => {
		expect(toggleUnderlineText("重点")).toBe("<u>重点</u>");
	});

	it("已划线 → 去掉（toggle 回去）", () => {
		expect(toggleUnderlineText("<u>重点</u>")).toBe("重点");
	});

	it("重复点击不会嵌套成 <u><u>…</u></u>", () => {
		const once = toggleUnderlineText("重点");
		const twice = toggleUnderlineText(once);
		const thrice = toggleUnderlineText(twice);
		expect(once).toBe("<u>重点</u>");
		expect(twice).toBe("重点");
		expect(thrice).toBe("<u>重点</u>");
	});
});

describe("文档删除线 · 提取", () => {
	it("提取 ~~ 内容并给出 1 起行号", () => {
		const items = extractStrikethroughs("第一行\n第二行 ~~废话~~ 结尾");
		expect(items.length).toBe(1);
		expect(items[0].text).toBe("废话");
		expect(items[0].kind).toBe("strike");
		expect(items[0].line).toBe(2);
	});

	it("跳过围栏代码块里的 ~~", () => {
		const content = ["```", "~~示例~~", "```", "正文 ~~真删除线~~"].join("\n");
		const items = extractStrikethroughs(content);
		expect(items.length).toBe(1);
		expect(items[0].text).toBe("真删除线");
	});

	it("跳过行内代码里的 ~~", () => {
		const content = "代码 `~~x~~` 与删除线 ~~y~~";
		expect(extractStrikethroughs(content).map((i) => i.text)).toEqual(["y"]);
	});

	it("跳过数学块 $$…$$ 里的 ~~（数学里可能出现）", () => {
		const content = ["$$", "a ~~ b", "$$", "正文 ~~真删除线~~"].join("\n");
		const items = extractStrikethroughs(content);
		expect(items.length).toBe(1);
		expect(items[0].text).toBe("真删除线");
	});

	it("下划线 <u> 不被当成删除线", () => {
		const content = "<u>划线</u> 与 ~~删除线~~";
		const items = extractStrikethroughs(content);
		expect(items.length).toBe(1);
		expect(items[0].text).toBe("删除线");
	});
});

describe("文档删除线 · toggle", () => {
	it("未标记 → 加上", () => {
		expect(toggleStrikethroughText("废话")).toBe("~~废话~~");
	});
	it("已标记 → 去掉", () => {
		expect(toggleStrikethroughText("~~废话~~")).toBe("废话");
	});
	it("重复点击不会嵌套", () => {
		const once = toggleStrikethroughText("废话");
		const twice = toggleStrikethroughText(once);
		expect(once).toBe("~~废话~~");
		expect(twice).toBe("废话");
	});
});

/**
 * 点击命中判定（2026-10-06 起「点标记 = 弹动作条」的前提）：
 * 判错了就等于"点了没反应"或"点 A 弹出 B 的动作"。
 * 划线与删除线**共用**同一套命中（用户 2026-10-06 追加：「可以按照你的建议删除线也接」）。
 */
describe("文档标记 · 点击命中", () => {
	const content = "前 <u>甲</u> 中 <u>乙</u> 后";

	it("点在内文 / 标签上都命中同一处", () => {
		const raw = content.indexOf("<u>甲</u>");
		expect(markupAt(content, raw)?.text).toBe("甲"); // 开标签上
		expect(markupAt(content, raw + 3)?.text).toBe("甲"); // 内文
		expect(markupAt(content, raw + "<u>甲</u>".length)?.text).toBe("甲"); // 闭标签末尾
	});

	it("点在两处划线之间的普通文字 → 不命中（不该弹动作条）", () => {
		const between = content.indexOf(" 中 ");
		expect(markupAt(content, between + 2)).toBeNull();
	});

	it("没有划线时任何位置都不命中", () => {
		expect(markupAt("纯文本", 1)).toBeNull();
	});

	it("删除线同样命中（返回 kind=strike，供按钮文案切成「移除删除线」）", () => {
		const s = "前 ~~废话~~ 后";
		const hit = markupAt(s, s.indexOf("废话"));
		expect(hit?.kind).toBe("strike");
		expect(hit?.text).toBe("废话");
	});

	it("划线与删除线并存时各命中各的（不串）", () => {
		const both = "<u>划线</u> 与 ~~删除线~~";
		expect(markupAt(both, both.indexOf("划线"))?.kind).toBe("u");
		expect(markupAt(both, both.indexOf("删除线"))?.kind).toBe("strike");
	});
});

/**
 * 引用复制（2026-10-06 用户要求）：大纲名称 + 划线内容，且**大纲名不带 #**。
 * 参照古籍 App 的引用复制：粘出去要能看出"这段出自哪一节"。
 */
describe("引用复制 · 大纲名称", () => {
	it("取标记上方最近的标题，去掉 # 与结尾闭合 #", () => {
		const content = ["# 第一章", "正文", "## 2.1 治理体系 ##", "正文 <u>综上所述</u>"].join("\n");
		expect(nearestHeading(content, 4)).toBe("2.1 治理体系");
	});

	it("标记就写在标题行里 → 取该行标题", () => {
		expect(nearestHeading("## 标题里有 <u>划线</u>", 1)).toBe("标题里有 <u>划线</u>");
	});

	it("代码块里的 # 不算大纲（别把示例代码当章节名）", () => {
		const content = ["```", "# 这不是标题", "```", "正文 <u>划线</u>"].join("\n");
		expect(nearestHeading(content, 4)).toBeUndefined();
	});

	it("上方没有标题 → undefined（由文件名兜底）", () => {
		expect(nearestHeading("正文 <u>划线</u>", 1)).toBeUndefined();
	});

	it("拼装：大纲名 + 换行 + 内容（不带 #）", () => {
		expect(buildQuoteText("2.1 治理体系", "综上所述", "笔记")).toBe("2.1 治理体系\n综上所述");
	});

	it("没有标题时用文件名兜底，不留空的第一行", () => {
		expect(buildQuoteText(undefined, "综上所述", "笔记")).toBe("笔记\n综上所述");
	});

	it("标题与文件名都没有 → 只给内容", () => {
		expect(buildQuoteText(undefined, "综上所述")).toBe("综上所述");
	});
});

/** 移除一处标记：去标签留文字；下标过期时宁可不动（绝不改错正文）。 */
describe("移除划线", () => {
	it("去掉 <u></u> 保留文字", () => {
		const content = "前<u>中</u>后";
		const it = extractUnderlines(content)[0];
		expect(removeMarkupAt(content, it)).toBe("前中后");
	});

	it("删除线同理（去 ~~）", () => {
		const content = "前~~中~~后";
		const it = extractStrikethroughs(content)[0];
		expect(removeMarkupAt(content, it)).toBe("前中后");
	});

	it("下标过期的旧快照 → 返回 null（不误改正文）", () => {
		const content = "前<u>中</u>后";
		const it = extractUnderlines(content)[0];
		expect(removeMarkupAt(content, { ...it, from: 0, to: 1 })).toBeNull();
		expect(removeMarkupAt(content, { ...it, from: 100, to: 200 })).toBeNull();
	});
});

/**
 * 批量移除（2026-11-01 侧栏批量复选框）：一次算出新正文。
 * 关键在「从后往前改」—— 前面标记的下标不能被后面的改动带偏。
 */
describe("批量移除标记", () => {
	it("多处一起去掉标签、保留文字（下划线 + 删除线混排）", () => {
		const content = "甲<u>乙</u>丙~~丁~~戊<u>己</u>";
		const res = removeMarkupMany(content, extractMarkup(content));
		expect(res.content).toBe("甲乙丙丁戊己");
		expect(res.removed).toBe(3);
		expect(res.missing).toBe(0);
	});

	it("只处理被点名的那些（勾选的子集），其余标记原样留着", () => {
		const content = "A<u>一</u>B<u>二</u>C";
		const all = extractMarkup(content);
		const res = removeMarkupMany(content, [all[1]]);
		expect(res.content).toBe("A<u>一</u>B二C");
		expect(res.removed).toBe(1);
	});

	it("同一段文字出现两次：按行号区分，只删勾中的那一处", () => {
		const content = "<u>一样</u>\n<u>一样</u>";
		const all = extractMarkup(content);
		const res = removeMarkupMany(content, [all[1]]);
		expect(res.content).toBe("<u>一样</u>\n一样");
		expect(res.removed).toBe(1);
	});

	it("下标过期 / 内容已变 → 记为 missing，不误改正文", () => {
		const stale = extractMarkup("前<u>中</u>后")[0];
		const res = removeMarkupMany("完全换掉的内容", [stale]);
		expect(res.content).toBe("完全换掉的内容");
		expect(res.removed).toBe(0);
		expect(res.missing).toBe(1);
	});
});
