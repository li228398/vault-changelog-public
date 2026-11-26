import {
	sumNet,
	sum,
	groupSum,
	countBy,
	dayOf,
	netByDay,
	uniquePaths,
	topEntries,
	topByAbs,
} from "../utils/agg";
import type { FileChange } from "../models";

function fc(p: Partial<FileChange>): FileChange {
	return {
		path: "a.md",
		timestamp: "2026-07-31T10:00:00",
		status: "modified",
		addedLines: 0,
		removedLines: 0,
		netWords: 0,
		...p,
	} as FileChange;
}

describe("agg 聚合工具", () => {
	describe("sumNet / sum", () => {
		it("sumNet 累加净字数，缺省按 0 处理", () => {
			const list = [fc({ netWords: 10 }), fc({ netWords: -4 }), fc({})];
			expect(sumNet(list)).toBe(6);
		});
		it("sumNet 忽略 NaN / 非数字（否则 UI 会显示 -NaN）", () => {
			const list = [fc({ netWords: 10 }), fc({ netWords: NaN }), fc({ netWords: undefined })];
			expect(sumNet(list)).toBe(10);
		});
		it("sum 对数字数组累加", () => {
			expect(sum([3, 5])).toBe(8);
			expect(sum([])).toBe(0);
		});
	});

	describe("groupSum", () => {
		it("按 key 分组累加数值，返回 Map", () => {
			const list = [
				fc({ path: "x.md", netWords: 5 }),
				fc({ path: "x.md", netWords: 3 }),
				fc({ path: "y.md", netWords: 2 }),
			];
			const m = groupSum(list, (c) => c.path, (c) => c.netWords ?? 0);
			expect(m instanceof Map).toBe(true);
			expect(m.get("x.md")).toBe(8);
			expect(m.get("y.md")).toBe(2);
		});
	});

	describe("countBy", () => {
		it("按 key 计数，返回 Map", () => {
			const list = [
				fc({ status: "added" }),
				fc({ status: "modified" }),
				fc({ status: "added" }),
			];
			expect(countBy(list, (c) => c.status)).toEqual(
				new Map([
					["added", 2],
					["modified", 1],
				]),
			);
		});
	});

	describe("dayOf", () => {
		it("从 timestamp 提取日期", () => {
			expect(dayOf(fc({ timestamp: "2026-07-31T23:59:59" }))).toBe("2026-07-31");
		});
		it("timestamp 缺失返回空串而非崩溃", () => {
			expect(dayOf(fc({ timestamp: undefined }))).toBe("");
		});
	});

	describe("netByDay / netByPath", () => {
		it("netByDay 按日累加净字数（Map）", () => {
			const list = [
				fc({ timestamp: "2026-07-31T01:00:00", netWords: 4 }),
				fc({ timestamp: "2026-07-31T02:00:00", netWords: -1 }),
				fc({ timestamp: "2026-08-01T01:00:00", netWords: 9 }),
			];
			expect(netByDay(list).get("2026-07-31")).toBe(3);
			expect(netByDay(list).get("2026-08-01")).toBe(9);
		});
	});

	describe("uniquePaths", () => {
		it("uniquePaths 返回去重计数（number）", () => {
			expect(uniquePaths([fc({ path: "a" }), fc({ path: "a" }), fc({ path: "b" })])).toBe(2);
		});
	});

	describe("topEntries / topByAbs", () => {
		it("topEntries 取前 N 个按值降序", () => {
			const m = new Map([
				["a", 1],
				["b", 9],
				["c", 4],
			]);
			expect(topEntries(m, 2)).toEqual([
				["b", 9],
				["c", 4],
			]);
		});
		it("topByAbs 取绝对值最大的前 N 个", () => {
			const m = new Map([
				["a", -9],
				["b", 3],
				["c", 7],
			]);
			expect(topByAbs(m, 2)).toEqual([
				["a", -9],
				["c", 7],
			]);
		});
	});
});
