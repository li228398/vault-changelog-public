/**
 * 阅读计划：指标计算 + 自动打卡（2026-09-21 修复后的回归护栏）
 * 锁住两类曾被真实踩到的问题：
 *   ① 新建计划（无打卡记录）时 broken 被算成 3651 天；
 *   ② 打卡用"已读总数净增"判定，导致"今天确实读完了却不打卡"。
 */

import { computePlanStats, syncPlanCheckins } from "../reading-plan";
import type { ReadingPlan } from "../settings";

function mkPlan(patch: Partial<ReadingPlan> = {}): ReadingPlan {
	return {
		id: "p1",
		name: "测试计划",
		deadline: "2999-12-31",
		targetCount: 30,
		createdAt: "2026-01-01",
		baselineRead: 0,
		recordedRead: 0,
		checkins: [],
		...patch,
	};
}

/** 相对今天的第 n 天（负=过去），本地时区 YYYY-MM-DD。 */
function dayOffset(n: number): string {
	const d = new Date();
	d.setDate(d.getDate() + n);
	const p = (x: number) => String(x).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

describe("computePlanStats：连续 / 中断天数", () => {
	const today = dayOffset(0);

	it("★ 从未打卡（新建计划）时 broken 必须是 0，不能是 3651", () => {
		const s = computePlanStats(mkPlan({ checkins: [] }), 0, today);
		expect(s.broken).toBe(0);
		expect(s.streak).toBe(0);
	});

	it("checkins 缺失（旧数据）也不抛错，broken 为 0", () => {
		const s = computePlanStats(
			mkPlan({ checkins: undefined as unknown as string[] }),
			0,
			today,
		);
		expect(s.broken).toBe(0);
	});

	it("今天已打卡 → 计算连续天数", () => {
		const s = computePlanStats(
			mkPlan({ checkins: [dayOffset(0), dayOffset(-1), dayOffset(-2)] }),
			1,
			today,
		);
		expect(s.todayChecked).toBe(true);
		expect(s.streak).toBe(3);
		expect(s.broken).toBe(0);
	});

	it("中断天数含今天，且不会超过「计划已存在天数」", () => {
		const s = computePlanStats(
			mkPlan({ checkins: [dayOffset(-5)], createdAt: dayOffset(-10) }),
			1,
			today,
		);
		// 今天与前 1~4 天都没打卡，第 5 天前打过 → 中断 5 天
		expect(s.broken).toBe(5);
		expect(s.broken).toBeLessThanOrEqual(11); // 受创建日上限约束
	});

	it("今日还需 = 日均需要 − 今日已完成（按实际完成数，不是总数净增）", () => {
		const plan = mkPlan({ deadline: dayOffset(10), targetCount: 20, checkins: [] });
		const s = computePlanStats(plan, 5, today, 2);
		expect(s.needPerDay).toBeGreaterThan(0);
		expect(s.todayNeedMore).toBe(Math.max(0, s.needPerDay - 2));
	});
});

describe("syncPlanCheckins：打卡口径", () => {
	function mkPlugin(plan: ReadingPlan) {
		const settings = { readingPlans: [plan] };
		const plugin = {
			settings,
			saveSettings: async () => {
				/* noop */
			},
		};
		return plugin as never;
	}

	it("今天确实有笔记被读完 → 打卡", async () => {
		const plan = mkPlan();
		const changed = await syncPlanCheckins(mkPlugin(plan), 3, 1);
		expect(changed).toBe(true);
		expect(plan.checkins.length).toBe(1);
	});

	it("★ 今天没有读完任何笔记 → 不打卡（即便已读总数是净增）", async () => {
		const plan = mkPlan({ recordedRead: 0 });
		// readLen=5 比 recordedRead 大（净增 5），但今天一本都没读完
		const changed = await syncPlanCheckins(mkPlugin(plan), 5, 0);
		expect(changed).toBe(false);
		expect(plan.checkins.length).toBe(0);
	});

	it("同一天重复调用不会重复打卡", async () => {
		const plan = mkPlan();
		const plugin = mkPlugin(plan);
		await syncPlanCheckins(plugin, 1, 1);
		const again = await syncPlanCheckins(plugin, 2, 1);
		expect(again).toBe(false);
		expect(plan.checkins.length).toBe(1);
	});

	it("checkins 缺失时不抛错并自动补齐", async () => {
		const plan = mkPlan({
			checkins: undefined as unknown as string[],
		});
		await syncPlanCheckins(mkPlugin(plan), 1, 1);
		expect(Array.isArray(plan.checkins)).toBe(true);
	});
});
