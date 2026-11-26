import { collapseVersions, alignTimes, mapLimit } from "../ui/time-travel";

describe("collapseVersions", () => {
	const v = (ts: string) => ({ timestamp: ts });

	it("同一自然日的多个版本只保留最后一个（日级聚合）", () => {
		const versions = [
			v("2026-09-01T10:00:00"),
			v("2026-09-01T11:00:00"),
			v("2026-09-01T12:00:00"),
		];
		const contents = ["a\nb", "a\nb\nc", "a\nb\nc"];
		const out = collapseVersions(versions, contents);
		expect(out).toHaveLength(1);
		expect(out[0].content).toBe("a\nb\nc");
		// introAt 取当天最后一个版本的时间戳
		expect(out[0].introAt).toBe(new Date("2026-09-01T12:00:00").getTime());
	});

	it("跨日的不同内容各自保留", () => {
		const versions = [v("2026-09-01T10:00:00"), v("2026-09-02T10:00:00")];
		const contents = ["a", "b"];
		const out = collapseVersions(versions, contents);
		expect(out.map((c) => c.content)).toEqual(["a", "b"]);
	});

	it("相邻内容完全相同（含跨日未改动）直接跳过，不新增 LCS 步", () => {
		const versions = [
			v("2026-09-01T10:00:00"),
			v("2026-09-02T10:00:00"),
			v("2026-09-03T10:00:00"),
		];
		const contents = ["a\nb", "a\nb", "a\nb"];
		const out = collapseVersions(versions, contents);
		expect(out).toHaveLength(1);
		expect(out[0].content).toBe("a\nb");
	});

	it("同日内容相同、跨日不同，则保留变化的那一天", () => {
		const versions = [
			v("2026-09-01T10:00:00"),
			v("2026-09-01T11:00:00"),
			v("2026-09-02T10:00:00"),
		];
		const contents = ["a", "a", "b"];
		const out = collapseVersions(versions, contents);
		expect(out.map((c) => c.content)).toEqual(["a", "b"]);
	});

	it("单版本直接透传", () => {
		const versions = [v("2026-09-01T10:00:00")];
		const contents = ["x\ny"];
		const out = collapseVersions(versions, contents);
		expect(out).toHaveLength(1);
		expect(out[0].content).toBe("x\ny");
	});
});

describe("alignTimes", () => {
	it("匹配行继承旧时间，新增行用 introducedAt", () => {
		const prevLines = ["x", "y", "z"];
		const prevTimes = [100, 200, 300];
		const curLines = ["x", "y2", "z"];
		const out = alignTimes(prevLines, prevTimes, curLines, 999);
		expect(out).toEqual([100, 999, 300]);
	});

	it("超大文件退化为全部视为新增", () => {
		const prev = new Array(2000).fill("a");
		const cur = new Array(2000).fill("b");
		const out = alignTimes(prev, prev.map(() => 1), cur, 5);
		expect(out.every((t) => t === 5)).toBe(true);
	});
});

describe("mapLimit（并发读版本内容用）", () => {
	it("保持返回顺序，且并发不超过 limit", async () => {
		const items = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
		let active = 0;
		let maxActive = 0;
		const out = await mapLimit(items, 3, async (n) => {
			active++;
			maxActive = Math.max(maxActive, active);
			await new Promise((r) => setTimeout(r, 1));
			active--;
			return n * 2;
		});
		expect(out).toEqual(items.map((n) => n * 2));
		expect(maxActive).toBeLessThanOrEqual(3);
	});

	it("空数组直接返回空数组", async () => {
		const out = await mapLimit([], 4, async (n: number) => n);
		expect(out).toEqual([]);
	});

	it("limit 大于元素数时仍全部处理", async () => {
		const out = await mapLimit([1, 2], 6, async (n) => n + 1);
		expect(out).toEqual([2, 3]);
	});
});
