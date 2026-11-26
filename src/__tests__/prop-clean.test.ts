/**
 * 异常属性判定契约（清理弹窗的属性口径）。
 * 关键：只判定、不改写；改写统一交给 bulk-props 引擎（含撤销）。
 */

import { flagAnomalousProps } from "../core/prop-clean";

describe("异常属性判定 flagAnomalousProps", () => {
	it("过长 + 只出现 1 次 → 命中（默认阈值 20，这里是 21 字）", () => {
		const out = flagAnomalousProps([{ name: "这是一个非常非常非常长的异常属性名称啊真的", count: 1 }]);
		expect(out.length).toBe(1);
		expect(out[0].reasons.join()).toContain("过长");
		expect(out[0].reasons.join()).toContain("只出现 1 次");
	});

	it("含标点或空格 → 命中", () => {
		const out = flagAnomalousProps([{ name: "某 属性，测试", count: 5 }]);
		expect(out[0].reasons).toContain("含标点或空格");
	});

	it("疑似机器自动生成（长十六进制 / base64 样 / 长数字串）→ 命中", () => {
		expect(flagAnomalousProps([{ name: "9f8e7d6c5b4a3210", count: 3 }])[0].reasons).toContain(
			"疑似自动生成",
		);
		expect(flagAnomalousProps([{ name: "202609301422", count: 3 }])[0].reasons).toContain(
			"疑似自动生成",
		);
	});

	it("正常常用属性且多次出现 → 不标可疑（防误伤）", () => {
		const entries = [
			{ name: "阅读状态", count: 120 },
			{ name: "评分", count: 80 },
			{ name: "计划日期", count: 60 },
		];
		expect(flagAnomalousProps(entries).length).toBe(0);
	});

	it("maxCount 传 0 → 不做次数判定（关掉复选框）", () => {
		const e = [{ name: "短属性", count: 1 }];
		expect(flagAnomalousProps(e, { maxCount: 1 }).length).toBe(1);
		expect(flagAnomalousProps(e, { maxCount: 0 }).length).toBe(0);
	});

	it("长度阈值可调", () => {
		const e = [{ name: "八个字左右的属性", count: 9 }];
		expect(flagAnomalousProps(e, { minLen: 5, maxCount: 0 }).length).toBe(1);
		expect(flagAnomalousProps(e, { minLen: 50, maxCount: 0 }).length).toBe(0);
	});

	it("按长度降序：最长的排最前", () => {
		const out = flagAnomalousProps([
			{ name: "短", count: 1 },
			{ name: "这是一个相当长的异常属性名称", count: 1 },
		]);
		expect(out[0].name).toBe("这是一个相当长的异常属性名称");
	});

	it("空属性名被跳过", () => {
		expect(flagAnomalousProps([{ name: "", count: 3 }]).length).toBe(0);
		expect(flagAnomalousProps([{ name: "   ", count: 3 }]).length).toBe(0);
	});
});
