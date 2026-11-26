/**
 * 搜索表达式（布尔构建器）：求值 + 翻译（纯函数，无需 DOM）。
 * 重点守护两条铁律：
 *   ① 同层连接符 **AND 优先于 OR**（`A and B or C` = `(A and B) or C`）
 *   ② `not` 是操作数前缀（一元），可与 AND/OR 共存
 *   ③ 翻译与求值**同构**：人话里加括号的位置 = 引擎真实的结合方式
 */

import {
	describeExpr,
	emptyLevel,
	evaluateExprAgainstText,
	evaluateLevel,
	fromGroups,
	group,
	item,
	leaf,
	type ExprItem,
	type ExprLevel,
} from "../core/search-expr";

/** 快速构造一行（默认 AND、不否定）。 */
const L = (t: string, phrase = false): ExprItem => item(leaf(t, phrase));

describe("搜索表达式：求值", () => {
	it("空表达式不匹配（由调用方负责「无关键词」分支）", () => {
		expect(evaluateExprAgainstText(emptyLevel(), "任意内容")).toBe(false);
	});

	it("AND 链：必须全部命中", () => {
		const lvl: ExprLevel = { items: [L("小麦"), L("抗旱")] };
		expect(evaluateExprAgainstText(lvl, "小麦抗旱研究")).toBe(true);
		expect(evaluateExprAgainstText(lvl, "只有小麦")).toBe(false);
	});

	it("NOT：含排除词即不命中", () => {
		const lvl: ExprLevel = { items: [L("小麦"), item(leaf("根系遗传"), "and", true)] };
		expect(evaluateExprAgainstText(lvl, "小麦抗旱研究")).toBe(true);
		expect(evaluateExprAgainstText(lvl, "小麦根系遗传")).toBe(false);
	});

	it("OR：任一即可", () => {
		const lvl: ExprLevel = { items: [L("小麦"), item(leaf("玉米"), "or")] };
		expect(evaluateExprAgainstText(lvl, "玉米高产")).toBe(true);
		expect(evaluateExprAgainstText(lvl, "水稻高产")).toBe(false);
	});

	it("★ AND 优先于 OR：A and B or C", () => {
		const lvl: ExprLevel = { items: [L("A"), L("B"), item(leaf("C"), "or")] };
		expect(evaluateExprAgainstText(lvl, "A B")).toBe(true); // (A&&B)
		expect(evaluateExprAgainstText(lvl, "C")).toBe(true); // 或 C
		expect(evaluateExprAgainstText(lvl, "A")).toBe(false); // A 缺 B、且无 C
	});

	it("★ 组：(A or B) and C", () => {
		const g = group({ items: [L("A"), item(leaf("B"), "or")] });
		const lvl: ExprLevel = { items: [item(g, "and"), L("C")] };
		expect(evaluateExprAgainstText(lvl, "A C")).toBe(true);
		expect(evaluateExprAgainstText(lvl, "B C")).toBe(true);
		expect(evaluateExprAgainstText(lvl, "A")).toBe(false); // 缺 C
		expect(evaluateExprAgainstText(lvl, "A B")).toBe(false); // 缺 C
	});

	it("否定 + OR：A or not B", () => {
		const lvl: ExprLevel = { items: [L("A"), item(leaf("B"), "or", true)] };
		expect(evaluateExprAgainstText(lvl, "只有 A")).toBe(true); // A 命中
		expect(evaluateExprAgainstText(lvl, "只有 B")).toBe(false); // A 未命中且 B 命中 → !B=false
		expect(evaluateExprAgainstText(lvl, "C 而已")).toBe(true); // 不含 B
	});

	it("★ 「非」= 整篇排除：matchNot 让否定条件只在整篇上求值，不受窗口限制", () => {
		const lvl: ExprLevel = { items: [L("小麦"), item(leaf("根系遗传"), "and", true)] };
		const whole = "小麦抗旱研究。\n\n另见根系遗传章节。";
		// 未传 matchNot（窗口口径）：窗口内没有排除词即成立 —— 这是被废弃的旧语义
		expect(evaluateLevel(lvl, (l) => "小麦抗旱研究".includes(l.text))).toBe(true);
		// 传 matchNot（整篇口径）：整篇任一处出现排除词 → 整篇剔除，即使该窗口本身很干净
		expect(
			evaluateLevel(
				lvl,
				(l) => "小麦抗旱研究".includes(l.text),
				(l) => whole.includes(l.text),
			),
		).toBe(false);
		expect(
			evaluateLevel(
				lvl,
				(l) => "另见根系遗传章节。".includes(l.text),
				(l) => whole.includes(l.text),
			),
		).toBe(false);
	});

	it("短语（合并为词组）：整体匹配，内部不再切", () => {
		const lvl: ExprLevel = { items: [L("小麦 抗旱", true)] };
		expect(evaluateExprAgainstText(lvl, "研究小麦 抗旱的进展")).toBe(true);
		expect(evaluateExprAgainstText(lvl, "小麦和抗旱")).toBe(false);
	});

	it("大小写折叠：仅有英文字母时才折叠", () => {
		const lvl: ExprLevel = { items: [L("Wheat")] };
		expect(evaluateExprAgainstText(lvl, "study of wheat")).toBe(true);
	});
});

describe("搜索表达式：翻译（人话）", () => {
	it("场景一：小麦 AND 抗旱 NOT 根系遗传", () => {
		const lvl: ExprLevel = {
			items: [L("小麦"), L("抗旱"), item(leaf("根系遗传"), "and", true)],
		};
		expect(describeExpr(lvl)).toBe("「小麦」 且 「抗旱」 且 整篇不含 「根系遗传」");
	});

	it("场景二：(小麦 OR 玉米) AND 抗旱", () => {
		const g = group({ items: [L("小麦"), item(leaf("玉米"), "or")] });
		const lvl: ExprLevel = { items: [item(g, "and"), L("抗旱")] };
		expect(describeExpr(lvl)).toBe("(「小麦」 或 「玉米」) 且 「抗旱」");
	});

	it("AND 链在 OR 语境下会被加括号（暴露真实优先级）", () => {
		const lvl: ExprLevel = { items: [L("A"), L("B"), item(leaf("C"), "or")] };
		expect(describeExpr(lvl)).toBe("(「A」 且 「B」) 或 「C」");
	});

	it("短语标注", () => {
		expect(describeExpr({ items: [L("小麦 抗旱", true)] })).toBe("短语「小麦 抗旱」");
	});

	it("空表达式给出提示语", () => {
		expect(describeExpr(emptyLevel())).toContain("无关键词");
	});
});

describe("搜索表达式：由旧分组迁移", () => {
	it("all→AND 链；any→OR 组；none→NOT", () => {
		const lvl = fromGroups({ all: ["小麦"], any: ["玉米", "水稻"], none: ["根系遗传"] });
		const s = describeExpr(lvl);
		expect(s).toContain("「小麦」");
		expect(s).toContain("(「玉米」 或 「水稻」)");
		expect(s).toContain("整篇不含 「根系遗传」");
	});

	it("迁移后的求值等价于旧语义", () => {
		const lvl = fromGroups({ all: ["小麦"], any: ["玉米", "水稻"], none: ["根系遗传"] });
		expect(evaluateExprAgainstText(lvl, "小麦 玉米 无禁词")).toBe(true);
		expect(evaluateExprAgainstText(lvl, "小麦 水稻 无禁词")).toBe(true);
		expect(evaluateExprAgainstText(lvl, "小麦 根系遗传")).toBe(false); // 命中排除
		expect(evaluateExprAgainstText(lvl, "玉米 无禁词")).toBe(false); // 缺 all 的「小麦」
	});
});
