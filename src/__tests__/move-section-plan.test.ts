// 「移动本节（含子树）」纯计划层单测（2026-11-11 加）。
// ------------------------------------------------------------------
// 只测"该算出什么坐标"，不碰编辑器：coord 一旦算错就是**整节内容丢失或粘连**，
// 这类错在 UI 上很难一眼看出（Ctrl+Z 能救，但用户未必知道要撤）。

import {
	buildMovePlan,
	headingLevelOf,
	sectionEndLine,
	subtreeEndLine,
	type MoveChange,
} from "../core/move-section-plan";

/** 按 CM6 语义应用 changes：坐标都是**改动前**原文的，升序、互不重叠。 */
function applyChanges(text: string, changes: MoveChange[]): string {
	const sorted = [...changes].sort((a, b) => a.from - b.from);
	let out = "";
	let cur = 0;
	for (const c of sorted) {
		out += text.slice(cur, c.from) + c.insert;
		cur = c.to;
	}
	return out + text.slice(cur);
}

const DOC = [
	"# 甲",
	"甲的正文",
	"## 甲一",
	"甲一的内容",
	"## 甲二",
	"甲二的内容",
	"# 乙",
	"乙的正文",
].join("\n");

describe("标题层级与范围（基础口径）", () => {
	it("headingLevelOf：只认行首 1–6 个 # + 空格", () => {
		expect(headingLevelOf("# 甲")).toBe(1);
		expect(headingLevelOf("### 甲")).toBe(3);
		expect(headingLevelOf("####### 甲")).toBe(0); // 7 个 # 不是标题
		expect(headingLevelOf("#甲")).toBe(0); // 缺空格不是标题
		expect(headingLevelOf("正文")).toBe(0);
	});

	it("sectionEndLine：到下一个同级或更高级标题为止（含子标题）", () => {
		// 「# 甲」占 0–6 行（不含 6）：中间两个 ## 都被包住
		expect(sectionEndLine(DOC.split("\n"), 0)).toBe(6);
		// 「## 甲一」只到下一个同级「## 甲二」
		expect(sectionEndLine(DOC.split("\n"), 2)).toBe(4);
		// 最后一个标题吃到文末
		expect(sectionEndLine(DOC.split("\n"), 6)).toBe(8);
	});

	it("subtreeEndLine：与 sectionEndLine 同口径（子树末尾 = 下一个同级或更高级之前）", () => {
		const lines = DOC.split("\n");
		expect(subtreeEndLine(lines, 2)).toBe(4);
		expect(subtreeEndLine(lines, 6)).toBe(8);
		expect(subtreeEndLine(lines, 1)).toBe(2); // 不是标题 → 只有自己
	});
});

describe("buildMovePlan：往下搬（目标在本节之后）", () => {
	it("把「# 甲」整棵子树搬到「# 乙」末尾，两段都在，顺序对", () => {
		const plan = buildMovePlan(DOC, 0, 6);
		expect(plan).not.toBeNull();
		const out = applyChanges(DOC, plan!.changes);
		expect(out.split("\n")).toEqual([
			"# 乙",
			"乙的正文",
			"# 甲",
			"甲的正文",
			"## 甲一",
			"甲一的内容",
			"## 甲二",
			"甲二的内容",
		]);
		// 没有空行、没有重复
		expect(out).not.toContain("\n\n");
		expect(out.match(/# 甲$/gm)?.length).toBe(1);
	});

	it("movedStart 指向搬完之后这一节的起点（能给光标用）", () => {
		const out = applyChanges(DOC, buildMovePlan(DOC, 0, 6)!.changes);
		const plan = buildMovePlan(DOC, 0, 6)!;
		expect(out.slice(plan.movedStart)).toMatch(/^# 甲/);
	});

	it("只搬一个子节：「## 甲一」搬到文末，不带走「## 甲二」", () => {
		const plan = buildMovePlan(DOC, 2, 6)!;
		const out = applyChanges(DOC, plan.changes);
		const lines = out.split("\n");
		expect(lines[lines.length - 2]).toBe("## 甲一");
		expect(lines[lines.length - 1]).toBe("甲一的内容");
		// 原位置只剩「# 甲」「甲的正文」「## 甲二」...
		expect(lines.slice(0, 4)).toEqual(["# 甲", "甲的正文", "## 甲二", "甲二的内容"]);
	});
});

describe("buildMovePlan：往上搬（目标在本节之前）", () => {
	it("把「## 甲二」搬到「# 甲」子树末尾 —— 落到甲一之后、仍在甲内部", () => {
		const plan = buildMovePlan(DOC, 4, 0)!;
		const out = applyChanges(DOC, plan.changes);
		expect(out.split("\n")).toEqual([
			"# 甲",
			"甲的正文",
			"## 甲一",
			"甲一的内容",
			"## 甲二",
			"甲二的内容",
			"# 乙",
			"乙的正文",
		]);
	});

	it("上移到紧邻上一节 = 原地不动 → 返回 null（不制造一次假撤销）", () => {
		// 「## 甲二」在 4，目标「## 甲一」的子树末尾就是 4 → 等于没动
		expect(buildMovePlan(DOC, 4, 2)).toBeNull();
	});
});

describe("buildMovePlan：拒绝的情况", () => {
	it("目标落在本节子树里 → null（搬进自己会丢内容）", () => {
		// 「# 甲」的子树含 0–5；拿「## 甲一」当目标必须拒绝
		expect(buildMovePlan(DOC, 0, 2)).toBeNull();
		expect(buildMovePlan(DOC, 0, 4)).toBeNull();
	});

	it("同一条标题当目标 → null", () => {
		expect(buildMovePlan(DOC, 6, 6)).toBeNull();
	});

	it("非标题行（源或目标）→ null", () => {
		expect(buildMovePlan(DOC, 1, 6)).toBeNull();
		expect(buildMovePlan(DOC, 0, 1)).toBeNull();
	});

	it("只有标题没有正文也能搬（只是空行才拒绝）", () => {
		const doc = "# 甲\n\n# 乙\n乙文";
		const plan = buildMovePlan(doc, 0, 2);
		expect(plan).not.toBeNull();
		expect(applyChanges(doc, plan!.changes)).toBe("# 乙\n乙文\n# 甲\n");
	});
});

describe("文末插入的换行处理（避免与上一行粘连）", () => {
	it("原文末尾没有换行 → 先补一个换行再插，且不硬加结尾换行", () => {
		const doc = "# 甲\n甲文\n# 乙\n乙文"; // 末行无换行
		const plan = buildMovePlan(doc, 0, 2)!;
		const out = applyChanges(doc, plan.changes);
		expect(out).toBe("# 乙\n乙文\n# 甲\n甲文");
		expect(out).not.toContain("乙文# 甲"); // 粘连的典型长相
	});

	it("原文末尾本来就有换行 → 不再多补（不产出空行）", () => {
		const doc = "# 甲\n甲文\n# 乙\n乙文\n";
		const plan = buildMovePlan(doc, 0, 2)!;
		const out = applyChanges(doc, plan.changes);
		expect(out).toBe("# 乙\n乙文\n# 甲\n甲文\n");
	});
});
