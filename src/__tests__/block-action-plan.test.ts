import {
	blockLinkText,
	blockTextOf,
	headingLinkText,
	handleIndentOffset,
	indentLineText,
	lineIndentLead,
	lineStarts,
	normalizeBlockEditText,
	planAnchor,
	planBatchDeletion,
	planBlockEdit,
	planDeletion,
	planIndent,
	type DeletePlan,
} from "../core/block-action-plan";

/** 把删除计划按"从后往前"应用到字符串（模拟 CM6 之外的字符串路径）。 */
function apply(content: string, plans: DeletePlan[]): string {
	let out = content;
	for (const p of [...plans].sort((a, b) => b.from - a.from)) {
		out = out.slice(0, p.from) + out.slice(p.to);
	}
	return out;
}

describe("标题链接文本（2026-11-01：标题不补块 id）", () => {
	test("标题 → [[笔记#标题]]，不写 ^anchor", () => {
		expect(headingLinkText("书/笔记.md", "读书笔记")).toBe("[[书/笔记#读书笔记]]");
		expect(headingLinkText("书/笔记.md", "读书笔记")).not.toContain("^");
	});

	test("去掉标题里会破坏链接语法的字符（| 会被当成别名分隔，[] 会提前闭合）", () => {
		expect(headingLinkText("a.md", "甲|乙")).toBe("[[a#甲乙]]");
		expect(headingLinkText("a.md", "甲[注]")).toBe("[[a#甲注]]");
	});

	test("与普通块链接对照：只有块才需要 ^id", () => {
		expect(blockLinkText("a.md", "abc")).toBe("[[a#^abc]]");
	});
});

describe("首行缩进（2026-10-20）", () => {
	test("缩进：补足两格全角空格；已够就原样返回", () => {
		expect(indentLineText("正文", true)).toBe("\u3000\u3000正文");
		expect(indentLineText("\u3000正文", true)).toBe("\u3000\u3000正文");
		expect(indentLineText("\u3000\u3000正文", true)).toBe("\u3000\u3000正文");
	});

	test("取消：删掉行首全部全角空格（普通文本不动）", () => {
		expect(indentLineText("\u3000\u3000正文", false)).toBe("正文");
		expect(indentLineText("\u3000\u3000\u3000正文", false)).toBe("正文");
		expect(indentLineText("正文", false)).toBe("正文");
	});

	test("列表项：缩进落在标记之后（推整行右移会破坏列表层级）", () => {
		expect(indentLineText("- 正文", true)).toBe("- \u3000\u3000正文");
		expect(indentLineText("1. 正文", true)).toBe("1. \u3000\u3000正文");
		expect(indentLineText("- \u3000\u3000正文", false)).toBe("- 正文");
	});

	test("lineIndentLead / handleIndentOffset：有缩进才借位", () => {
		expect(lineIndentLead("正文")).toBe(0);
		expect(lineIndentLead("\u3000\u3000正文")).toBe(2);
		expect(lineIndentLead("- \u3000正文")).toBe(1);
		expect(handleIndentOffset("正文")).toBe(0);
		expect(handleIndentOffset("\u3000\u3000正文")).toBe(2);
		expect(handleIndentOffset("- 正文")).toBe(0);
		expect(handleIndentOffset("- \u3000\u3000正文")).toBe(4);
	});

	test("planIndent：只改块起点那一行、升序、已是目标态的跳过", () => {
		const content = ["\u3000\u3000甲", "甲续", "", "乙", "", "\u3000\u3000丙"].join("\n");
		const plans = planIndent(
			content,
			[
				{ start: 0, end: 1 },
				{ start: 3, end: 3 },
				{ start: 5, end: 5 },
			],
			true,
		);
		expect(plans.map((p) => p.insert)).toEqual(["\u3000\u3000乙"]);
		expect(plans[0].from).toBe(content.indexOf("乙"));
		// 取消缩进：两段已缩进的都要改，且按 from 升序（CM6 单事务的坐标基准是改前原文）
		const off = planIndent(
			content,
			[
				{ start: 5, end: 5 },
				{ start: 0, end: 1 },
			],
			false,
		);
		expect(off.map((p) => p.insert)).toEqual(["甲", "丙"]);
		expect(off[0].from).toBeLessThan(off[1].from);
	});

	test("planIndent：越界块直接跳过（行号漂移的兜底）", () => {
		expect(planIndent("甲\n乙", [{ start: 9, end: 9 }], true)).toEqual([]);
	});
});

describe("blockTextOf：复制用剥离锚点，包下划线用原文", () => {
	const lines = ["第一段首行", "第一段末行 ^sb-abc123", "", "第二段"];

	it("多行块拼成一段（含换行）", () => {
		expect(blockTextOf(lines, 0, 1, false)).toBe("第一段首行\n第一段末行 ^sb-abc123");
	});

	it("复制用：去掉块末行的行尾锚点（不该把 ^sb- 复制走）", () => {
		expect(blockTextOf(lines, 0, 1)).toBe("第一段首行\n第一段末行");
	});

	it("包下划线用：保留锚点（否则刚补的锚点会被吃掉）", () => {
		expect(blockTextOf(lines, 0, 1, false)).toContain("^sb-abc123");
	});

	it("越界返回空串，不抛", () => {
		expect(blockTextOf(lines, 9, 10)).toBe("");
		expect(blockTextOf(lines, 2, 1)).toBe("");
	});
});

describe("blockLinkText：与引用化同形态（不带 !）", () => {
	it("去掉 .md，拼成 [[路径#^锚点]]", () => {
		expect(blockLinkText("库/笔记.md", "sb-abc123")).toBe("[[库/笔记#^sb-abc123]]");
	});

	it("路径本来没后缀也不动", () => {
		expect(blockLinkText("库/笔记", "hl-xyz")).toBe("[[库/笔记#^hl-xyz]]");
	});
});

describe("planAnchor：已有就复用，没有才补", () => {
	it("已有锚点 → 复用，行文本一个字都不改", () => {
		const lines = ["# 标题", "正文一段 ^sb-old111"];
		const p = planAnchor(lines, 1, 1);
		expect(p).toEqual({ id: "sb-old111", reused: true, lineText: "正文一段 ^sb-old111", lineNo: 1 });
	});

	it("没有锚点 → 补一个 sb- 前缀的，落在块末行", () => {
		const lines = ["段落首行", "段落末行"];
		const p = planAnchor(lines, 0, 1);
		expect(p?.reused).toBe(false);
		expect(p?.id.startsWith("sb-")).toBe(true);
		expect(p?.lineNo).toBe(1);
		expect(p?.lineText).toBe(`段落末行 ^${p?.id}`);
	});

	it("补的都是块末行（段落不落在段首）", () => {
		const lines = ["段落首行", "段落中间", "段落末行"];
		expect(planAnchor(lines, 0, 2)?.lineNo).toBe(2);
	});

	it("新 id 不与全文已有锚点撞车（在全文查重，不是只看当前行）", () => {
		const used = new Set<string>();
		for (let i = 0; i < 200; i++) {
			const p = planAnchor(["正文 ^sb-same00", "目标行"], 1, 1);
			expect(p?.reused).toBe(false);
			expect(p?.id).not.toBe("sb-same00");
			used.add(p!.id);
		}
		expect(used.size).toBe(200); // 200 次都不重复
	});

	it("越界 / 首尾颠倒 → null", () => {
		expect(planAnchor(["甲"], 9, 9)).toBeNull();
		expect(planAnchor(["甲", "乙"], 1, 0)).toBeNull();
	});
});

describe("planDeletion：删完不留空行", () => {
	it("删中间的块 → 连末行换行一起吃掉", () => {
		const content = "甲\n乙\n丙\n";
		const p = planDeletion(content, 1, 1)!;
		expect(p).toEqual({ from: 2, to: 4 });
		expect(apply(content, [p])).toBe("甲\n丙\n");
	});

	it("删多行的块 → 整段消失", () => {
		const content = "甲\n乙一\n乙二\n丙\n";
		const p = planDeletion(content, 1, 2)!;
		expect(apply(content, [p])).toBe("甲\n丙\n");
	});

	it("删到文末 → 吃前一行的换行（不留空行）", () => {
		const content = "甲\n乙\n";
		const p = planDeletion(content, 1, 1)!;
		expect(apply(content, [p])).toBe("甲\n");
	});

	it("删首块（后面还有内容）→ 正常吃掉自己的换行", () => {
		const content = "甲\n乙\n丙\n";
		const p = planDeletion(content, 0, 0)!;
		expect(apply(content, [p])).toBe("乙\n丙\n");
	});

	it("整篇只剩一块 → 全清", () => {
		const content = "甲\n乙";
		const p = planDeletion(content, 0, 1)!;
		expect(p).toEqual({ from: 0, to: content.length });
		expect(apply(content, [p])).toBe("");
	});

	it("CRLF 文档不留裸 \\r", () => {
		const content = "甲\r\n乙\r\n丙\r\n";
		const p = planDeletion(content, 1, 1)!;
		const out = apply(content, [p]);
		expect(out).toBe("甲\r\n丙\r\n");
		expect(out).not.toContain("\r\r");
	});

	it("越界 / 颠倒 → null", () => {
		expect(planDeletion("甲\n乙", 9, 9)).toBeNull();
		expect(planDeletion("甲\n乙", 1, 0)).toBeNull();
	});
});

describe("planBatchDeletion：升序、非重叠（CM6 单次事务的硬要求）", () => {
	const content = "甲\n乙\n丙\n丁\n戊\n";

	it("多块按 from 升序返回", () => {
		const plans = planBatchDeletion(content, [
			{ start: 3, end: 3 },
			{ start: 1, end: 1 },
		]);
		expect(plans.map((p) => p.from)).toEqual([...plans.map((p) => p.from)].sort((a, b) => a - b));
		expect(apply(content, plans)).toBe("甲\n丙\n戊\n");
	});

	it("相邻块一起删：不越界、不错位", () => {
		const plans = planBatchDeletion(content, [
			{ start: 1, end: 1 },
			{ start: 2, end: 2 },
		]);
		expect(apply(content, plans)).toBe("甲\n丁\n戊\n");
	});

	it("重叠的块丢掉后一个（不让 CM6 抛异常）", () => {
		const plans = planBatchDeletion(content, [
			{ start: 1, end: 2 },
			{ start: 2, end: 3 },
		]);
		expect(plans.length).toBe(1);
		expect(apply(content, plans)).toBe("甲\n丁\n戊\n");
	});

	it("无效行号被跳过（不影响其它块）", () => {
		const plans = planBatchDeletion(content, [{ start: 99, end: 99 }, { start: 0, end: 0 }]);
		expect(plans.length).toBe(1);
		expect(apply(content, plans)).toBe("乙\n丙\n丁\n戊\n");
	});
});

describe("lineStarts（offset 基准）", () => {
	it("每行起始 offset，末尾换行会多出一个空行起点", () => {
		expect(lineStarts("甲\n乙\n")).toEqual([0, 2, 4]);
		expect(lineStarts("甲\n乙")).toEqual([0, 2]);
		expect(lineStarts("")).toEqual([0]);
	});
});

describe("块编辑（2026-10-25）", () => {
	const doc = ["# 标题", "", "第一段首行", "第一段末行 ^sb-abc123", "", "- 列表项"].join("\n");

	it("区间精确覆盖块各行，**不含块末换行**（否则保存一次多一个空行）", () => {
		const p = planBlockEdit(doc, 2, 3)!;
		expect(p.text).toBe("第一段首行\n第一段末行 ^sb-abc123");
		// 原文即所见：行尾锚点必须一起摊进弹窗，不能被剥掉
		expect(p.text).toContain("^sb-abc123");
		expect(doc.slice(p.from, p.to)).toBe(p.text);
		// 紧随其后就是空行那个 \n —— 说明没有把换行吃进区间
		expect(doc[p.to]).toBe("\n");
	});

	it("单行块（标题 / 列表项）只覆盖这一行", () => {
		const p = planBlockEdit(doc, 5, 5)!;
		expect(p.text).toBe("- 列表项");
		expect(doc.slice(p.from, p.to)).toBe("- 列表项");
	});

	it("越界 / 行号颠倒 → null（行号漂移的兜底，绝不写错块）", () => {
		expect(planBlockEdit(doc, 9, 9)).toBeNull();
		expect(planBlockEdit(doc, 3, 1)).toBeNull();
		expect(planBlockEdit(doc, -1, 0)).toBeNull();
	});

	it("归一化：统一 CRLF、去掉末尾多余换行；**行首全角缩进与行尾两空格保留**", () => {
		expect(normalizeBlockEditText("甲\r\n乙\r\n\r\n")).toBe("甲\n乙");
		expect(normalizeBlockEditText("\u3000\u3000缩进段  ")).toBe("\u3000\u3000缩进段  ");
		expect(normalizeBlockEditText("甲\n乙")).toBe("甲\n乙");
	});
});


describe("planBatchDeletion：文末相邻块（G-3 回归）", () => {
	it("无结尾换行时选中文末两块，两块都要删掉（曾只删掉第一块）", () => {
		const content = "甲段\n乙段";
		const plans = planBatchDeletion(content, [
			{ start: 0, end: 0 },
			{ start: 1, end: 1 },
		]);
		expect(plans.length).toBe(1);
		expect(apply(content, plans)).toBe("");
	});

	it("有结尾换行时同样只出 1 个 plan，且删干净", () => {
		const content = "甲段\n乙段\n";
		const plans = planBatchDeletion(content, [
			{ start: 0, end: 0 },
			{ start: 1, end: 1 },
		]);
		expect(plans.length).toBe(1);
		expect(apply(content, plans)).toBe("");
	});

	it("只有文末那一块时仍只删自己（不吃上一块）", () => {
		const content = "甲段\n乙段";
		expect(apply(content, planBatchDeletion(content, [{ start: 1, end: 1 }]))).toBe("甲段");
	});
});
