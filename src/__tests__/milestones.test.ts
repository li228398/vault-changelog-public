// 时光回廊 · 里程碑规则引擎单测。
// 这些徽章会被用户当成「事实」来读，所以必须确定性：同样的账本永远得到同样的结果，
// 且样本不足时宁可不点亮（不编造结论）。
import { computeMilestones, longestStreak, busiestDay } from "../core/milestones";
import type { ChronicleKind, ChronicleRecord } from "../core/chronicle";

/** 本地时间构造时间戳：at(2026, 8, 30, 14) → 2026-08-30 14:00 */
function at(y: number, m: number, d: number, h = 10, min = 0): number {
	return new Date(y, m - 1, d, h, min, 0, 0).getTime();
}

function rec(t: number, k: ChronicleKind, extra: Partial<ChronicleRecord> = {}): ChronicleRecord {
	return { t, k, ...extra };
}

function find(ms: ReturnType<typeof computeMilestones>, id: string) {
	const m = ms.find((x) => x.id === id);
	if (!m) throw new Error("milestone not found: " + id);
	return m;
}

describe("时光回廊 · 里程碑规则引擎", () => {
	it("空账本：所有徽章都不点亮，且不崩", () => {
		const ms = computeMilestones([]);
		expect(ms.length).toBeGreaterThan(0);
		expect(ms.every((m) => m.at === null)).toBe(true);
		expect(find(ms, "seed").text).toContain("第一篇");
		expect(find(ms, "months").tag).toBe("0 个月");
	});

	it("首次类徽章：各自被对应类型的第一条记录点亮", () => {
		const t1 = at(2026, 8, 1, 9);
		const t2 = at(2026, 8, 5, 20);
		const t3 = at(2026, 8, 9, 11);
		const t4 = at(2026, 8, 12, 15);
		const ms = computeMilestones([
			rec(t1, "file.new", { p: "日记/甲.md" }),
			rec(t2, "read.set", { p: "书/乙.md", v: "在读", r: "未读" }),
			rec(t3, "op.bulk", { n: 12 }),
			rec(t4, "op.reorg", { n: 4 }),
		]);
		expect(find(ms, "seed").at).toBe(t1);
		expect(find(ms, "seed").text).toContain("甲");
		expect(find(ms, "first-read").at).toBe(t2);
		expect(find(ms, "first-read").text).toContain("未读 → 在读");
		expect(find(ms, "first-tidy").at).toBe(t3);
		expect(find(ms, "first-tidy").text).toContain("12");
		expect(find(ms, "first-reorg").at).toBe(t4);
		// 未达成的仍然返回，而不是消失
		expect(find(ms, "notes-100").at).toBeNull();
	});

	it("百篇筑基：第 100 篇才点亮，99 篇时给出进度", () => {
		const mk99 = Array.from({ length: 99 }, (_, i) =>
			rec(at(2026, 8, 1) + i, "file.new", { p: `n${i}.md` }),
		);
		const at99 = computeMilestones(mk99);
		expect(find(at99, "notes-100").at).toBeNull();
		expect(find(at99, "notes-100").tag).toBe("99 / 100");

		const the100th = rec(at(2026, 8, 1) + 999, "file.new", { p: "第一百.md" });
		const at100 = computeMilestones([...mk99, the100th]);
		expect(find(at100, "notes-100").at).toBe(the100th.t);
		expect(find(at100, "notes-100").text).toContain("第一百");
	});

	it("最长连击：取连续段最长的一段，不是总天数", () => {
		const recs = [
			rec(at(2026, 8, 1), "file.new"),
			rec(at(2026, 8, 2), "act.edit"),
			rec(at(2026, 8, 3), "act.edit"),
			// 8/4 断开
			rec(at(2026, 8, 5), "act.edit"),
			rec(at(2026, 8, 6), "act.edit"),
		];
		expect(longestStreak(recs).days).toBe(3);
		expect(find(computeMilestones(recs), "streak").tag).toBe("连续 3 天");
	});

	it("连续天数用 UTC 日差比较，不受夏令时影响", () => {
		// 同一天多条记录只算一天
		const recs = [
			rec(at(2026, 8, 1, 8), "act.edit"),
			rec(at(2026, 8, 1, 13), "act.edit"),
			rec(at(2026, 8, 1, 22), "act.edit"),
			rec(at(2026, 8, 2, 9), "act.edit"),
		];
		expect(longestStreak(recs).days).toBe(2);
	});

	it("最活跃的一天：取记录条数最多的日期", () => {
		const recs = [
			rec(at(2026, 8, 1, 9), "file.new"),
			rec(at(2026, 8, 3, 9), "file.new"),
			rec(at(2026, 8, 3, 10), "act.edit"),
			rec(at(2026, 8, 3, 11), "act.edit"),
		];
		expect(busiestDay(recs)).toEqual({ key: "2026-08-03", count: 3 });
		expect(find(computeMilestones(recs), "busiest").tag).toBe("3 条");
	});

	it("写作时段：样本不足 10 条不下结论，够了才算占比", () => {
		const few = Array.from({ length: 9 }, (_, i) =>
			rec(at(2026, 8, 1) + i, "act.edit", { h: 23 }),
		);
		const fewMs = find(computeMilestones(few), "hours");
		expect(fewMs.at).toBeNull();
		expect(fewMs.tag).toBe("9 / 10");

		// 7 条深夜 + 3 条清晨 → 深夜占 70%
		const enough = [
			...Array.from({ length: 7 }, (_, i) => rec(at(2026, 8, 1) + i, "act.edit", { h: 2 })),
			...Array.from({ length: 3 }, (_, i) => rec(at(2026, 8, 1) + 100 + i, "act.edit", { h: 8 })),
		];
		const enoughMs = find(computeMilestones(enough), "hours");
		expect(enoughMs.at).not.toBeNull();
		expect(enoughMs.text).toContain("深夜");
		expect(enoughMs.text).toContain("70%");
	});

	it("排序：已达成在前且按达成时间升序，未达成一律在后", () => {
		const t1 = at(2026, 8, 10);
		const t2 = at(2026, 8, 2);
		const ms = computeMilestones([
			rec(t1, "file.new", { p: "后.md" }),
			rec(t2, "read.set", { p: "先.md", v: "在读", r: "未读" }),
		]);
		const done = ms.filter((m) => m.at !== null).map((m) => m.at as number);
		expect(done).toEqual([...done].sort((a, b) => a - b));
		// 一旦出现未达成，其后必须全是未达成
		const firstLocked = ms.findIndex((m) => m.at === null);
		if (firstLocked >= 0) {
			expect(ms.slice(firstLocked).every((m) => m.at === null)).toBe(true);
		}
	});

	it("陪伴时长：按账本覆盖的自然月计数（跨年也正确）", () => {
		const ms = computeMilestones([
			rec(at(2025, 12, 31, 23), "file.new"),
			rec(at(2026, 1, 1, 0), "act.edit"),
			rec(at(2026, 3, 5), "act.edit"),
		]);
		expect(find(ms, "months").tag).toBe("3 个月");
	});
});
