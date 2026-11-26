// applyReadingStatusFields：所有「属性编辑」入口共用的日期维护逻辑。
// 目的：确保无论从属性模态框 / 批量属性 / 书架改状态，只要设了「阅读状态」，
// 就会自动补 开始日期 / 添加时间 / 已读日期 / 默认计划，让读书日历能纳入这些笔记。
import { applyReadingStatusFields } from "../reading-status";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

describe("applyReadingStatusFields（属性入口共用的日期维护）", () => {
	it("进入在读：补 开始日期 / 阅读优先级 / 添加时间 / 默认计划", () => {
		const fm: Record<string, unknown> = {};
		applyReadingStatusFields(fm, "在读");
		expect(fm["阅读状态"]).toBe("在读");
		expect(String(fm["开始日期"])).toMatch(DATE_RE);
		expect(fm["阅读优先级"]).toBe("普通");
		expect(String(fm["添加时间"])).toMatch(DATETIME_RE);
		expect(String(fm["计划日期"])).toMatch(DATE_RE);
	});

	it("重新进入在读：保留已有 开始日期 / 添加时间（不刷新）", () => {
		const fm: Record<string, unknown> = {
			阅读状态: "在读",
			开始日期: "2026-08-01",
			添加时间: "2026-08-01 09:30",
			阅读优先级: "优先",
			计划日期: "2026-08-20",
		};
		applyReadingStatusFields(fm, "在读");
		expect(fm["开始日期"]).toBe("2026-08-01");
		expect(fm["添加时间"]).toBe("2026-08-01 09:30");
		expect(fm["阅读优先级"]).toBe("优先");
		expect(fm["计划日期"]).toBe("2026-08-20");
	});

	it("进入已读：补 已读日期，并把进度补满 100", () => {
		const fm: Record<string, unknown> = {};
		applyReadingStatusFields(fm, "已读");
		expect(fm["阅读状态"]).toBe("已读");
		expect(String(fm["已读日期"])).toMatch(DATE_RE);
		expect(fm["阅读进度"]).toBe(100);
		expect(String(fm["计划日期"])).toMatch(DATE_RE);
	});

	it("在读 → 已读：保留 开始日期，同时补 已读日期", () => {
		const fm: Record<string, unknown> = { 阅读状态: "在读", 开始日期: "2026-08-01" };
		applyReadingStatusFields(fm, "已读");
		expect(fm["阅读状态"]).toBe("已读");
		expect(fm["开始日期"]).toBe("2026-08-01");
		expect(String(fm["已读日期"])).toMatch(DATE_RE);
	});

	it("重置未读：删除 阅读状态 / 添加时间，保留日期历史", () => {
		const fm: Record<string, unknown> = {
			阅读状态: "在读",
			添加时间: "2026-08-01 09:30",
			开始日期: "2026-08-01",
			计划日期: "2026-08-20",
			阅读优先级: "优先",
		};
		applyReadingStatusFields(fm, "未读");
		expect(fm["阅读状态"]).toBeUndefined();
		expect(fm["添加时间"]).toBeUndefined();
		expect(fm["开始日期"]).toBe("2026-08-01");
		expect(fm["计划日期"]).toBe("2026-08-20");
	});

	it("重标已读：保留原始已读日期（不覆盖为今天）", () => {
		const fm: Record<string, unknown> = {
			阅读状态: "已读",
			已读日期: "2026-07-01",
			阅读进度: 100,
		};
		applyReadingStatusFields(fm, "已读");
		expect(fm["阅读状态"]).toBe("已读");
		// 关键：上周读完、今天才补标记，完成日应保留 2026-07-01，而非被改成今天。
		expect(fm["已读日期"]).toBe("2026-07-01");
		expect(fm["阅读进度"]).toBe(100);
	});

	it("已读 → 重新借阅（在读）：清掉残留已读日期，保留开始日期", () => {
		const fm: Record<string, unknown> = {
			阅读状态: "已读",
			开始日期: "2026-06-01",
			已读日期: "2026-07-01",
			阅读优先级: "优先",
		};
		applyReadingStatusFields(fm, "在读");
		expect(fm["阅读状态"]).toBe("在读");
		// 进入在读不应再挂着上一轮的完成日。
		expect(fm["已读日期"]).toBeUndefined();
		// 原有的开始日期（本轮最早借阅）保留。
		expect(fm["开始日期"]).toBe("2026-06-01");
		expect(String(fm["添加时间"])).toMatch(DATETIME_RE);
	});

	it("在读 → 已读（首次无完成日）：补齐已读日期为今天", () => {
		const fm: Record<string, unknown> = { 阅读状态: "在读", 开始日期: "2026-08-01" };
		applyReadingStatusFields(fm, "已读");
		expect(String(fm["已读日期"])).toMatch(DATE_RE);
		expect(fm["阅读进度"]).toBe(100);
	});
});
