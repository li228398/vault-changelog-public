/**
 * 属性值归一化与匹配（P0 E1 契约）。
 *
 * 修的是缺陷 C1/C2：UI 显示值与引擎判定值必须同源；列表必须逐元素匹配，
 * 不能用 `String(list)` 拼接（`["a"]` 恰等于 `"a"` → 误命中；`["a","b"]` → 永不命中）。
 */
import {
	canonicalScalar,
	inferKind,
	scalarMatches,
	valueElements,
	valueMatches,
} from "../core/property-index";

describe("canonicalScalar：同值归一", () => {
	it("数字与数字字符串同值", () => {
		expect(canonicalScalar(7)).toBe(canonicalScalar("7"));
		expect(canonicalScalar(7)).toBe("7");
	});

	it("日期三写法同值（Date / 2026-9-25 / 2026-09-25）", () => {
		const d = new Date(2026, 8, 25); // 本地时间 2026-09-25
		expect(canonicalScalar(d)).toBe("2026-09-25");
		expect(canonicalScalar("2026-9-25")).toBe("2026-09-25");
		expect(canonicalScalar("2026-09-25")).toBe("2026-09-25");
	});

	it("链接取目标：[[X]] / [[X|别名]] / [[X#标题]] → X", () => {
		expect(canonicalScalar("[[某笔记]]")).toBe("某笔记");
		expect(canonicalScalar("[[某笔记|别名]]")).toBe("某笔记");
		expect(canonicalScalar("[[某笔记#段落]]")).toBe("某笔记");
	});

	it("布尔与字符串同值", () => {
		expect(canonicalScalar(true)).toBe(canonicalScalar("true"));
		expect(canonicalScalar(false)).toBe("false");
	});

	it("大小写默认区分", () => {
		expect(canonicalScalar("是")).not.toBe(canonicalScalar("True"));
		expect(scalarMatches("是", "True")).toBe(false);
	});
});

describe("valueMatches：逐元素匹配（修 C2）", () => {
	it("valueElements 拆列表", () => {
		expect(valueElements(["a", "b"])).toEqual(["a", "b"]);
		expect(valueElements("a")).toEqual(["a"]);
		expect(valueElements(undefined)).toEqual([]);
		expect(valueElements(null)).toEqual([]);
	});

	it("多值列表命中任一元素（旧实现 String(['a','b'])='a,b' 永不命中）", () => {
		expect(valueMatches(["a", "b"], "a")).toBe(true);
		expect(valueMatches(["a", "b"], "b")).toBe(true);
		expect(valueMatches(["a", "b"], "c")).toBe(false);
	});

	it("单元素列表不再被 String() 拼接成标量而误判", () => {
		expect(valueMatches(["a"], "a")).toBe(true);
		expect(valueMatches(["a"], "a,b")).toBe(false);
	});

	it("exact 模式按原文精确（不做归一）", () => {
		expect(scalarMatches("2026-9-25", "2026-09-25", "exact")).toBe(false);
		expect(scalarMatches("2026-9-25", "2026-09-25", "canonical")).toBe(true);
	});
});

describe("inferKind", () => {
	it("基本类型推断", () => {
		expect(inferKind(7)).toBe("number");
		expect(inferKind(true)).toBe("boolean");
		expect(inferKind("2026-09-25")).toBe("date");
		expect(inferKind("2026-09-25 10:30")).toBe("datetime");
		expect(inferKind("[[X]]")).toBe("link");
		expect(inferKind(["a"])).toBe("list");
		expect(inferKind("普通文本")).toBe("text");
	});
});
