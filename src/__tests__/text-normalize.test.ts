/**
 * 文本格式校正 · 纯函数契约
 * ------------------------------------------------------------------
 * 样本取自真实库（PDF 复制进笔记后的乱格式）：
 *   `包括 以 政府 资金 直接投 资项 目`
 *   `企` ⏎ `业`
 * 铁律：只动正文，绝不动 frontmatter / 代码 / 行内代码 / 数学 / 链接 / HTML；
 * 健康文件零改动，且校正后幂等。
 */

import {
	collapseSpacesInLine,
	firstDiffLine,
	isStructuralLine,
	normalizeFormatText,
	shouldMergeLines,
	totalFormatChanges,
} from "../core/text-normalize";

describe("格式校正 · 安全档（CJK 空格 / 全角空格 / 零宽字符）", () => {
	it("CJK 之间半角空格 → 删（含连续命中）", () => {
		expect(normalizeFormatText("中 文 字").next).toBe("中文字");
		expect(normalizeFormatText("中 文 字").stats.cjkSpace).toBe(2);
	});

	it("真实样本：PDF 复制乱格式", () => {
		const r = normalizeFormatText("包括 以 政府 资金 直接投 资项 目");
		expect(r.next).toBe("包括以政府资金直接投资项目");
		expect(r.changed).toBe(true);
	});

	it("CJK 与标点之间也清理（项目 。 → 项目。）", () => {
		expect(normalizeFormatText("这是 项目 。").next).toBe("这是项目。");
	});

	it("数字 / 拉丁与 CJK 之间的空格【不动】（50 个州 / 第 1 条）", () => {
		expect(normalizeFormatText("50 个州").next).toBe("50 个州");
		expect(normalizeFormatText("第 1 条").next).toBe("第 1 条");
	});

	it("纯英文/西文的空格【不动】", () => {
		expect(normalizeFormatText("hello world foo bar").next).toBe("hello world foo bar");
	});

	it("全角空格 U+3000 在 CJK 之间 → 删", () => {
		const r = normalizeFormatText("中\u3000文");
		expect(r.next).toBe("中文");
		expect(r.stats.fullWidthSpace).toBe(1);
	});

	it("零宽字符 / BOM / 不换行空格在 CJK 之间 → 删", () => {
		expect(normalizeFormatText("中\u200b文").next).toBe("中文");
		expect(normalizeFormatText("中\ufeff文").next).toBe("中文");
		expect(normalizeFormatText("中\u00a0文").next).toBe("中文"); // nbsp 视作空格
	});

	it("零宽字符在任意位置都会被清掉", () => {
		expect(normalizeFormatText("abc\u200bdef").next).toBe("abcdef");
	});
});

describe("格式校正 · 排除区（绝不动不可动内容）", () => {
	// 正文用「多处空格」样本：既能证明正文被修，又能证明保护区没被动。
	const BODY = "中 国 人";
	const FIXED = "中国人";

	it("frontmatter 一律原样保留，只动正文", () => {
		expect(normalizeFormatText("---\n标题: 中 国\n---\n" + BODY + "\n").next).toBe(
			"---\n标题: 中 国\n---\n" + FIXED + "\n",
		);
	});

	it("代码围栏内不动", () => {
		expect(normalizeFormatText("```\n中 国 人\n```\n" + BODY).next).toBe(
			"```\n中 国 人\n```\n" + FIXED,
		);
	});

	it("~~~ 围栏同样受保护", () => {
		expect(normalizeFormatText("~~~js\n中 国 人\n~~~\n" + BODY).next).toBe(
			"~~~js\n中 国 人\n~~~\n" + FIXED,
		);
	});

	it("行内代码不动", () => {
		expect(normalizeFormatText("`中 国 人` " + BODY).next).toBe("`中 国 人` " + FIXED);
	});

	it("数学公式不动", () => {
		expect(normalizeFormatText("$中 国 人$ " + BODY).next).toBe("$中 国 人$ " + FIXED);
		expect(normalizeFormatText("$$a b$$").next).toBe("$$a b$$");
	});

	it("wiki 链接 / 行内链接 / URL 不动", () => {
		expect(normalizeFormatText("[[中 国 人]] " + BODY).next).toBe("[[中 国 人]] " + FIXED);
		expect(normalizeFormatText("[中 国 人](https://a.com/x) " + BODY).next).toBe(
			"[中 国 人](https://a.com/x) " + FIXED,
		);
		expect(normalizeFormatText("https://a.com/中").next).toBe("https://a.com/中");
	});

	it("HTML 标签自身不动", () => {
		expect(normalizeFormatText('<span title="中 国 人">x</span> ' + BODY).next).toBe(
			'<span title="中 国 人">x</span> ' + FIXED,
		);
	});
});

describe("格式校正 · 保守判定（避免误伤「标题 作者」整类）", () => {
	it("标题行内的空格类间隔不动（真实样本：标题/作者有意分隔）", () => {
		expect(normalizeFormatText("# 中国条块关系模式的特色与功能 周振超").next).toBe(
			"# 中国条块关系模式的特色与功能 周振超",
		);
		expect(normalizeFormatText("# 【吴玉军 刘娟娟】国家认同视域下的苏联解体原因探析及启示").next).toBe(
			"# 【吴玉军 刘娟娟】国家认同视域下的苏联解体原因探析及启示",
		);
	});

	it("短行里的单处空格不动；多处空格视为复制残留", () => {
		expect(normalizeFormatText("直接投 资").changed).toBe(false);
		expect(normalizeFormatText("直接投 资 项目").next).toBe("直接投资项目");
	});

	it("Tab / 不换行空格 无条件删（强残留信号）", () => {
		expect(normalizeFormatText("一、\t问题的提出").next).toBe("一、问题的提出");
		expect(normalizeFormatText("中\u00a0文").next).toBe("中文");
	});

	it("全角编号 `3．…` 视为结构行，不参与断行合并（实测误报）", () => {
		expect(shouldMergeLines("3．中国的中央和地方立法关系", "在依法治国的环境下")).toBe(false);
	});

	it("中文序号 / 枚举小标题 不合并（实测误报）", () => {
		expect(shouldMergeLines("第一，有利于激发基层社会活力", "中国国土面积广大")).toBe(false);
		expect(shouldMergeLines("一、中国央地关系的历史演变与制度逻辑", "以下从三个方面展开")).toBe(false);
		expect(shouldMergeLines("首先，需要厘清中央与地方的权力边界", "其次再谈财政关系")).toBe(false);
	});
});

describe("格式校正 · 中风险档（断行合并，默认关）", () => {
	const BROKEN = "的杂居与在中国的聚居而产生的不同结\n果，简单地认为美国的民族政策具有借鉴意义";

	it("默认【不合并】", () => {
		expect(normalizeFormatText(BROKEN).changed).toBe(false);
	});

	it("开启后合并真实断行", () => {
		const r = normalizeFormatText(BROKEN, { mergeBreaks: true });
		expect(r.next).toBe("的杂居与在中国的聚居而产生的不同结果，简单地认为美国的民族政策具有借鉴意义");
		expect(r.stats.mergedBreaks).toBe(1);
	});

	it("小标题 / 列表 / 键值行 / 短行 不合并（实测误报样本）", () => {
		expect(shouldMergeLines("title: 郡县制人事权", "在层级的官僚组织体系里面")).toBe(false);
		expect(shouldMergeLines("（三）地区性国家与联邦制国家的区别", "以上对意大利的")).toBe(false);
		expect(shouldMergeLines("1.实行地方自治的紧迫性", "全球化与地方化是")).toBe(false);
		expect(shouldMergeLines("- 列表项内容很长很长很长很长很长", "续行内容")).toBe(false);
		expect(shouldMergeLines("上一行很短", "下一行")).toBe(false);
	});

	it("前一行以句末标点收尾 → 不合并", () => {
		expect(shouldMergeLines("这是一句完整的话，长度足够二十个字符以上。", "下一段开头")).toBe(false);
	});

	it("前一行以逗号收尾且够长 → 合并", () => {
		expect(shouldMergeLines("这是一个很长的句子前半段长度超过二十个字符，", "后半段接在这里")).toBe(true);
	});

	it("结构行识别", () => {
		expect(isStructuralLine("# 标题")).toBe(true);
		expect(isStructuralLine("- 列表")).toBe(true);
		expect(isStructuralLine("> 引用")).toBe(true);
		expect(isStructuralLine("| a | b |")).toBe(true);
		expect(isStructuralLine("正文内容")).toBe(false);
	});
});

describe("格式校正 · 幂等与工具函数", () => {
	it("健康文件零改动", () => {
		expect(normalizeFormatText("# 标题\n正常的一段中文正文。").changed).toBe(false);
		expect(normalizeFormatText("").changed).toBe(false);
	});

	it("校正后幂等（第二遍零改动）", () => {
		const once = normalizeFormatText("包括 以 政府 资金 直接投 资项 目").next;
		const twice = normalizeFormatText(once);
		expect(twice.changed).toBe(false);
		expect(twice.next).toBe(once);
	});

	it("CRLF 换行风格保持", () => {
		const r = normalizeFormatText("中 国 人\r\n第二行");
		expect(r.next).toBe("中国人\r\n第二行");
		expect(r.next.includes("\r\n")).toBe(true);
	});

	it("totalFormatChanges 汇总", () => {
		expect(
			totalFormatChanges({ cjkSpace: 2, fullWidthSpace: 1, zeroWidth: 1, mergedBreaks: 0, collapseSpaces: 3 }),
		).toBe(7);
	});

	it("firstDiffLine 定位首个变更行", () => {
		const d = firstDiffLine("第一行\n中 国\n第三行", "第一行\n中国\n第三行");
		expect(d.before).toBe("中 国");
		expect(d.after).toBe("中国");
	});
});

describe("格式校正 · 行内连续空格压缩（安全档，默认开）", () => {
	it("连续 2+ 个半角空格 → 一个", () => {
		expect(normalizeFormatText("枢密院  议事").next).toBe("枢密院 议事");
		expect(normalizeFormatText("hello   world").next).toBe("hello world");
		const r = normalizeFormatText("a    b     c");
		expect(r.next).toBe("a b c");
		expect(r.stats.collapseSpaces).toBe(2); // 两处「2+ 空格段」各计一次
	});

	it("单个空格【不动】（不误伤「标题 作者」）", () => {
		expect(normalizeFormatText("枢密院 议事").changed).toBe(false);
		expect(collapseSpacesInLine("a b c").count).toBe(0);
	});

	it("行首缩进原样保留（列表嵌套 / 缩进代码块）", () => {
		expect(normalizeFormatText("  - 子项  内容").next).toBe("  - 子项 内容");
		expect(collapseSpacesInLine("    code   here").text).toBe("    code here");
	});

	it("行尾两个空格（硬换行）原样保留", () => {
		expect(collapseSpacesInLine("文字  ").text).toBe("文字  ");
		expect(collapseSpacesInLine("文字   ").text).toBe("文字   ");
	});

	it("Tab 不受影响（只压半角空格）", () => {
		expect(collapseSpacesInLine("a\t\tb").text).toBe("a\t\tb");
	});

	it("行内代码 / 数学 / 链接里的连续空格【不动】", () => {
		expect(collapseSpacesInLine("`a   b`").text).toBe("`a   b`");
		expect(normalizeFormatText("$a   b$").next).toBe("$a   b$");
		expect(normalizeFormatText("[[a   b]]").next).toBe("[[a   b]]");
	});

	it("可关闭", () => {
		expect(normalizeFormatText("a    b", { collapseSpaces: false }).changed).toBe(false);
	});

	it("幂等：压过之后第二遍零改动", () => {
		const once = normalizeFormatText("a    b     c").next;
		expect(normalizeFormatText(once).changed).toBe(false);
	});
});
