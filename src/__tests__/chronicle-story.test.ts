// 时光回廊 · 史记三件套（core/chronicle-story）单测
//
// 三条口径都是用户拍板的，测试锁的是「判定规则」而不是文案措辞：
//   ① 时间轴：每月最多一个节点（爆发周 > 大改日 > 沉默月），一年挑 limit 个，按时间排序
//   ② 集中度：前 10% 的文件贡献多少改动（至少 1 篇）
//   ③ 休眠带：累计出现过的文件里，本月没动的算休眠；最近 3 月 vs 前 3 月比趋势

import type { ChronicleKind, ChronicleRecord } from "../core/chronicle";
import {
	computeConcentration,
	computeFreshness,
	detectBeats,
	dayKeyOf,
	monthKeyOf,
} from "../core/chronicle-story";

/** 本地时间构造，避开时区把"某天"漂到前后一天。 */
function at(y: number, m: number, d: number, h = 10): number {
	return new Date(y, m - 1, d, h).getTime();
}

function rec(t: number, k: ChronicleKind = "act.edit", p?: string): ChronicleRecord {
	return p ? { t, k, p } : { t, k };
}

describe("史记 · 节拍识别", () => {
	it("空账本 → 没有节点", () => {
		expect(detectBeats([])).toEqual([]);
	});

	it("识别出爆发周 / 沉默月 / 大改日，并且按时间排序", () => {
		const recs: ChronicleRecord[] = [];
		// 1 月 5–11 日：连续 7 天每天 6 条 → 爆发周
		for (let d = 5; d <= 11; d++) {
			for (let i = 0; i < 6; i++) recs.push(rec(at(2026, 1, d, 9 + i), "act.edit", `a${d}.md`));
		}
		// 2 月：只有 1 条 → 沉默月
		recs.push(rec(at(2026, 2, 10), "act.edit", "b.md"));
		// 3 月 14 日：一天 20 条 → 大改日
		for (let i = 0; i < 20; i++) recs.push(rec(at(2026, 3, 14, 8 + (i % 10)), "act.edit", `c${i}.md`));

		const beats = detectBeats(recs);
		expect(beats.map((b) => b.kind)).toEqual(["burst", "silent", "bigday"]);
		// 时间升序
		expect(beats[0].at).toBeLessThan(beats[1].at);
		expect(beats[1].at).toBeLessThan(beats[2].at);
		// 每句人话都得带数字，不能空泛
		for (const b of beats) expect(b.sentence).toMatch(/\d/);
	});

	it("每月最多一个节点（同月既有爆发又有大改时只留优先级高的）", () => {
		const recs: ChronicleRecord[] = [];
		for (let d = 1; d <= 7; d++) {
			for (let i = 0; i < 8; i++) recs.push(rec(at(2026, 4, d, 9), "act.edit", `x${d}_${i}.md`));
		}
		const beats = detectBeats(recs);
		const april = beats.filter((b) => monthKeyOf(b.at) === "2026-04");
		expect(april.length).toBe(1);
		expect(april[0].kind).toBe("burst");
	});

	it("limit 生效，但节点仍按时间升序（不按重要度排）", () => {
		const recs: ChronicleRecord[] = [];
		// 6 个不同月份各有一次爆发
		for (let m = 1; m <= 6; m++) {
			for (let d = 1; d <= 7; d++) {
				for (let i = 0; i < 6; i++) recs.push(rec(at(2026, m, d, 9), "act.edit", `m${m}_${d}_${i}.md`));
			}
		}
		const beats = detectBeats(recs, 3);
		expect(beats.length).toBe(3);
		const times = beats.map((b) => b.at);
		expect(times).toEqual(times.slice().sort((a, b) => a - b));
	});

	it("只有零星几条记录时不硬凑节点（宁可空，也不编故事）", () => {
		const recs = [rec(at(2026, 5, 1), "act.edit", "a.md"), rec(at(2026, 5, 2), "act.edit", "b.md")];
		expect(detectBeats(recs)).toEqual([]);
	});

	it("日键 / 月键用本地时区（跨时区不串天）", () => {
		const t = at(2026, 1, 5, 23);
		expect(dayKeyOf(t)).toBe("2026-01-05");
		expect(monthKeyOf(t)).toBe("2026-01");
	});
});

describe("史记 · 改动集中度", () => {
	it("10 篇里前 10%（1 篇）占 77% → 判定为高度集中", () => {
		const recs: ChronicleRecord[] = [];
		for (let i = 0; i < 30; i++) recs.push(rec(at(2026, 1, 1 + (i % 20)), "act.edit", "热.md"));
		for (let f = 0; f < 9; f++) recs.push(rec(at(2026, 1, 2 + f), "act.edit", `冷${f}.md`));

		const c = computeConcentration(recs);
		expect(c.totalFiles).toBe(10);
		expect(c.topFiles).toBe(1); // ceil(10 × 10%)
		expect(Math.round(c.topShare * 100)).toBe(77);
		expect(c.concentrated).toBe(true);
		expect(c.sentence).toContain("1 篇");
	});

	it("改动摊得很平时结论反过来说（不硬讲扎心故事）", () => {
		const recs: ChronicleRecord[] = [];
		for (let f = 0; f < 20; f++) recs.push(rec(at(2026, 1, 1 + f), "act.edit", `f${f}.md`));
		const c = computeConcentration(recs);
		expect(c.concentrated).toBe(false);
		expect(c.sentence).toContain("平");
	});

	it("act.edit 太少时退回全部记录（样本太小不下结论）", () => {
		const recs: ChronicleRecord[] = [
			rec(at(2026, 1, 1), "act.edit", "a.md"),
			rec(at(2026, 1, 2), "file.new", "b.md"),
			rec(at(2026, 1, 3), "read.set", "b.md"),
		];
		const c = computeConcentration(recs);
		expect(c.totalFiles).toBe(2); // a + b 都有 p
	});

	it("没有带路径的记录 → 空结论", () => {
		const c = computeConcentration([rec(at(2026, 1, 1), "op.bulk")]);
		expect(c.totalFiles).toBe(0);
		expect(c.sentence).toContain("还没有");
	});
});

describe("史记 · 新鲜度 / 休眠带", () => {
	it("新料 / 回访 / 休眠三段各自算对", () => {
		const recs: ChronicleRecord[] = [
			rec(at(2026, 1, 5), "act.edit", "a.md"),
			rec(at(2026, 1, 6), "act.edit", "b.md"),
			rec(at(2026, 2, 5), "act.edit", "a.md"),
			rec(at(2026, 3, 5), "act.edit", "c.md"),
		];
		const f = computeFreshness(recs);
		expect(f.months.map((m) => m.key)).toEqual(["2026-01", "2026-02", "2026-03"]);
		expect(f.months[0]).toMatchObject({ fresh: 2, revisit: 0, dormant: 0, total: 2 });
		expect(f.months[1]).toMatchObject({ fresh: 0, revisit: 1, dormant: 1, total: 2 });
		expect(f.months[2]).toMatchObject({ fresh: 1, revisit: 0, dormant: 2, total: 3 });
	});

	it("不足 3 个月时不下趋势结论（老实说样本不够）", () => {
		const recs: ChronicleRecord[] = [
			rec(at(2026, 1, 5), "act.edit", "a.md"),
			rec(at(2026, 2, 5), "act.edit", "b.md"),
		];
		const f = computeFreshness(recs);
		expect(f.insufficient).toBe(true);
		expect(f.trend).toBe("flat");
		expect(f.sentence).toContain("不够长");
	});

	it("只收新料、不回访 → 休眠带变厚（这就是用户说的那种情况）", () => {
		const recs: ChronicleRecord[] = [];
		// 六个月，每月只有一个新文件动过，从不回访
		for (let m = 1; m <= 6; m++) recs.push(rec(at(2026, m, 5), "act.edit", `n${m}.md`));
		const f = computeFreshness(recs);
		expect(f.months.length).toBe(6);
		expect(f.trend).toBe("thicker");
		expect(f.delta).toBeGreaterThan(0.05);
		expect(f.sentence).toContain("休眠带在变厚");
	});

	it("回访变多 → 休眠带收窄", () => {
		const recs: ChronicleRecord[] = [];
		// 1 月铺 10 篇；2–3 月只动 1 篇（9 篇休眠）；4–6 月十篇全动（休眠归零）
		for (let i = 0; i < 10; i++) recs.push(rec(at(2026, 1, 1 + i), "file.new", `r${i}.md`));
		for (const m of [2, 3]) recs.push(rec(at(2026, m, 5), "act.edit", "r0.md"));
		for (let m = 4; m <= 6; m++) {
			for (let i = 0; i < 10; i++) recs.push(rec(at(2026, m, 1 + i), "act.edit", `r${i}.md`));
		}
		const f = computeFreshness(recs);
		expect(f.trend).toBe("thinner");
		expect(f.delta).toBeLessThan(-0.03);
	});

	it("恒定回访（每月都碰同样的几篇）→ 判持平，不硬报趋势", () => {
		const recs: ChronicleRecord[] = [];
		for (let i = 0; i < 10; i++) recs.push(rec(at(2026, 1, 1 + i), "file.new", `s${i}.md`));
		for (let m = 2; m <= 6; m++) {
			for (let i = 0; i < 5; i++) recs.push(rec(at(2026, m, 1 + i), "act.edit", `s${i}.md`));
		}
		const f = computeFreshness(recs);
		expect(f.trend).toBe("flat");
		expect(f.sentence).toContain("持平");
	});

	it("months 参数限制回看窗口", () => {
		const recs: ChronicleRecord[] = [];
		for (let m = 1; m <= 8; m++) recs.push(rec(at(2026, m, 5), "act.edit", `w${m}.md`));
		expect(computeFreshness(recs, 3).months.length).toBe(3);
	});
});
