/**
 * 异常标签判定契约（清理弹窗的口径来源）
 * 关键：判定是**纯函数**、不改写任何东西；改写统一交给 bulk-props 引擎（含撤销）。
 */

import { flagAnomalousTags, stripHash } from "../core/tag-clean";

describe("异常标签判定 flagAnomalousTags", () => {
	it("一整段话被写成标签 → 命中「过长」（默认阈值 20，这里是 25 字）", () => {
		const out = flagAnomalousTags([
			{ tag: "#蒸汽朋克代表着科学技术的萌芽开始蓬勃发展了", count: 3 },
		]);
		expect(out.length).toBe(1);
		expect(out[0].reasons.join()).toContain("过长");
		// 恰好等于阈值不算可疑（判据是「超过」）
		expect(
			flagAnomalousTags([{ tag: "#蒸汽朋克代表着科学技术的萌芽开始蓬勃发展", count: 3 }], {
				onlyOnce: false,
			}).length,
		).toBe(0);
	});

	it("含句子标点 + 只出现 1 次 → 同时命中两条原因", () => {
		const out = flagAnomalousTags([{ tag: "#这句话，其实是正文", count: 1 }]);
		expect(out[0].reasons).toContain("含标点");
		expect(out[0].reasons).toContain("只出现 1 次");
	});

	it("正常短标签、多次出现 → 不标可疑（防误伤）", () => {
		expect(flagAnomalousTags([{ tag: "#专题/待整理", count: 12 }]).length).toBe(0);
	});

	it("嵌套标签的 / 不算标点（曾误伤，已修）", () => {
		const out = flagAnomalousTags([{ tag: "#专题/子专题/细分", count: 8 }]);
		expect(out.length).toBe(0);
	});

	it("带 - 的规范标签不算标点（空格转 - 是合法形态）", () => {
		expect(flagAnomalousTags([{ tag: "#读书-笔记", count: 6 }]).length).toBe(0);
	});

	it("关掉「只出现 1 次」后，仅因次数少的不算可疑", () => {
		const e = [{ tag: "#短标签", count: 1 }];
		expect(flagAnomalousTags(e, { onlyOnce: true }).length).toBe(1);
		expect(flagAnomalousTags(e, { onlyOnce: false }).length).toBe(0);
	});

	it("长度阈值可调：调大后长标签不再命中", () => {
		const e = [{ tag: "#十个字符左右的标签名", count: 5 }];
		expect(flagAnomalousTags(e, { minLen: 5, onlyOnce: false }).length).toBe(1);
		expect(flagAnomalousTags(e, { minLen: 50, onlyOnce: false }).length).toBe(0);
	});

	it("按长度降序排：最长的排最前（最先看到最该删的）", () => {
		const out = flagAnomalousTags([
			{ tag: "#短的", count: 1 },
			{ tag: "#这是一个相当相当长的异常标签名称", count: 1 },
		]);
		expect(stripHash(out[0].tag)).toBe("这是一个相当相当长的异常标签名称");
	});

	it("空标签名被跳过", () => {
		expect(flagAnomalousTags([{ tag: "#", count: 2 }]).length).toBe(0);
	});
});

describe("stripHash", () => {
	it("去掉开头的 #（可能多个）", () => {
		expect(stripHash("#a/b")).toBe("a/b");
		expect(stripHash("##a")).toBe("a");
		expect(stripHash("a")).toBe("a");
	});
});
