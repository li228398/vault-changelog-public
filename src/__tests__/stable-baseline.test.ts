// 共享冻结基线（core/stable-baseline）单测：图例文案、基线冻结、null 不冻结、git 后端取值。
// 该模块对 main 只做 `import type`，无 obsidian / codemirror 运行时依赖，可直接在 node 环境跑。

import {
	getStableBaseline,
	baselineLabel,
	isBaselineFrozen,
	invalidateBaseline,
	clearBaselines,
	localDateKey,
} from "../core/stable-baseline";
import {
	selectStableBaseline,
	selectPrevStableBaseline,
	selectMonthFirstBaseline,
} from "../core/baseline-select";

/** 本地时区的「N 天前」日期键（避免 toISOString 的 UTC 偏移串天）。 */
function dayKey(daysAgo: number): string {
	const d = new Date();
	d.setDate(d.getDate() - daysAgo);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 本月 1 号的日期键（月初跑测试时"N 天前"会掉到上个月，这里要一个稳定的本月锚点）。 */
function monthFirstKey(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-01`;
}

/** 构造最小 fake 插件；content 挂在 cs 上便于用例中途替换。 */
function makePlugin(versions: any[], content: Record<string, string>, type = "snapshot") {
	const cs: any = {
		type,
		calls: 0,
		content,
		async getFileHistory() {
			cs.calls++;
			return { path: "note.md", currentStatus: "modified", versions };
		},
		async getFileContent(ref: string) {
			return cs.content[ref] ?? "";
		},
	};
	return { plugin: { changeSource: cs } as any, cs };
}

describe("localDateKey", () => {
	it("按本地时区取日期（不受 toISOString 的 UTC 偏移影响）", () => {
		const d = new Date(2026, 8, 17, 0, 30); // 本地 2026-09-17 00:30
		expect(localDateKey(d)).toBe("2026-09-17");
	});
});

describe("baselineLabel", () => {
	it("日期与版本号都在时都显示", () => {
		expect(
			baselineLabel({ ref: "r1", content: "", day: "2026-09-16", versionNo: 12 }),
		).toBe("基线 2026-09-16 · v12");
	});

	it("缺版本号时只显示日期", () => {
		expect(baselineLabel({ ref: "r1", content: "", day: "2026-09-16" })).toBe("基线 2026-09-16");
	});

	it("日期与版本号都缺时退回 ref", () => {
		expect(baselineLabel({ ref: "r1", content: "" })).toBe("基线 r1");
	});
});

describe("selectStableBaseline", () => {
	it("一并返回 timestamp 与 versionNo（旧实现只返回 ref，导致图例无日期可显示）", () => {
		const versions = [
			{ ref: "today", timestamp: dayKey(0) + "T10:00:00", versionNo: 9, hasContent: true },
			{ ref: "yest", timestamp: dayKey(1) + "T23:00:00", versionNo: 7, hasContent: true },
		];
		const sel = selectStableBaseline(versions, dayKey(0));
		expect(sel).not.toBeNull();
		expect(sel!.ref).toBe("yest"); // 跳过当日临时快照
		expect(sel!.timestamp).toBe(dayKey(1) + "T23:00:00");
		expect(sel!.versionNo).toBe(7);
	});
});

describe("getStableBaseline", () => {
	beforeEach(() => clearBaselines());

	it("基线口径 prevStable：取「上一个」稳定日版本（再往前一个历史日）", async () => {
		const { plugin } = makePlugin(
			[
				{ ref: "today", timestamp: dayKey(0) + "T10:00:00", versionNo: 9, hasContent: true },
				{ ref: "yest", timestamp: dayKey(1) + "T23:00:00", versionNo: 7, hasContent: true },
				{ ref: "d2", timestamp: dayKey(2) + "T23:00:00", versionNo: 5, hasContent: true },
			],
			{ yest: "a\nb", d2: "a", today: "a\nb\nc" },
		) as any;
		plugin.settings = { changeRulerBaseline: "prevStable" };
		const bl = await getStableBaseline(plugin, "note.md");
		expect(bl!.ref).toBe("d2");
		expect(bl!.versionNo).toBe(5);
	});

	it("基线口径 monthFirst：取本月最早的可读版本", async () => {
		// ⚠️ 不能用 dayKey(6) 当「本月最早」：月初（比如 1 号）跑测试时，6 天前已经掉到上个月，
		// 于是本月只剩今天一条 → 期望 first、实得 today，红得莫名其妙。改用「本月 1 号」这个锚点。
		const firstDay = monthFirstKey();
		const today = dayKey(0);
		const { plugin } = makePlugin(
			[
				{ ref: "today", timestamp: today + "T10:00:00", versionNo: 9, hasContent: true },
				{ ref: "first", timestamp: firstDay + "T08:00:00", versionNo: 3, hasContent: true },
				{ ref: "old", timestamp: dayKey(40) + "T08:00:00", versionNo: 1, hasContent: true },
			],
			{ today: "x", first: "x", old: "x" },
		) as any;
		plugin.settings = { changeRulerBaseline: "monthFirst" };
		const bl = await getStableBaseline(plugin, "note.md");
		// 本月最早 = 月初 1 号；今天正好是 1 号时它就是 today（跟着日期断言，别钉死 ref）
		expect(bl!.day).toBe(firstDay < today ? firstDay : today);
		expect(bl!.day).not.toBe(dayKey(40)); // 40 天前是上个月，不算
	});

	it("本月还没有任何记录 → monthFirst 退回默认口径，总览条不空着", async () => {
		const { plugin } = makePlugin(
			[{ ref: "old", timestamp: dayKey(40) + "T08:00:00", versionNo: 1, hasContent: true }],
			{ old: "a" },
		) as any;
		plugin.settings = { changeRulerBaseline: "monthFirst" };
		const bl = await getStableBaseline(plugin, "note.md");
		expect(bl!.ref).toBe("old");
	});


	it("快照后端取稳定日版本，并带出日期 / 版本号", async () => {
		const { plugin } = makePlugin(
			[
				{ ref: "today", timestamp: dayKey(0) + "T10:00:00", versionNo: 9, hasContent: true },
				{ ref: "yest", timestamp: dayKey(1) + "T23:00:00", versionNo: 7, hasContent: true },
			],
			{ yest: "a\nb", today: "a\nb\nc" },
		);
		const bl = await getStableBaseline(plugin, "note.md");
		expect(bl).not.toBeNull();
		expect(bl!.ref).toBe("yest");
		expect(bl!.content).toBe("a\nb");
		expect(bl!.day).toBe(dayKey(1));
		expect(bl!.versionNo).toBe(7);
		expect(baselineLabel(bl!)).toBe(`基线 ${dayKey(1)} · v7`);
	});

	it("git 后端取「工作区之后的第一个真实提交」", async () => {
		const { plugin } = makePlugin(
			[
				{ ref: "WORKING", timestamp: dayKey(0) + "T10:00:00", versionNo: 10, hasContent: true },
				{ ref: "commit1", timestamp: dayKey(2) + "T10:00:00", versionNo: 8, hasContent: true },
			],
			{ commit1: "a\nb" },
			"git",
		);
		const bl = await getStableBaseline(plugin, "note.md");
		expect(bl).not.toBeNull();
		expect(bl!.ref).toBe("commit1");
		expect(bl!.versionNo).toBe(8);
	});

	it("冻结：第二次调用不再回查 getFileHistory（避免基线随快照每 3s 前移）", async () => {
		const { plugin, cs } = makePlugin(
			[{ ref: "yest", timestamp: dayKey(1) + "T23:00:00", versionNo: 7, hasContent: true }],
			{ yest: "a\nb" },
		);
		await getStableBaseline(plugin, "note.md");
		expect(cs.calls).toBe(1);

		// 模拟快照后端把历史前移：冻结后应完全忽略
		cs.getFileHistory = async () => ({
			path: "note.md",
			currentStatus: "modified",
			versions: [{ ref: "newbase", timestamp: dayKey(1) + "T23:00:00", hasContent: true }],
		});
		cs.content = { newbase: "completely\ndifferent" };

		const again = await getStableBaseline(plugin, "note.md");
		expect(cs.calls).toBe(1);
		expect(again!.ref).toBe("yest");
		expect(isBaselineFrozen("note.md")).toBe(true);
	});

	it("取不到基线时不冻结，后续有历史可正常取到", async () => {
		const { plugin, cs } = makePlugin([], {});
		expect(await getStableBaseline(plugin, "note.md")).toBeNull();
		expect(isBaselineFrozen("note.md")).toBe(false);

		cs.getFileHistory = async () => ({
			path: "note.md",
			currentStatus: "modified",
			versions: [
				{ ref: "yest", timestamp: dayKey(1) + "T23:00:00", versionNo: 7, hasContent: true },
			],
		});
		cs.content = { yest: "a\nb" };

		const bl = await getStableBaseline(plugin, "note.md");
		expect(bl).not.toBeNull();
		expect(bl!.ref).toBe("yest");
	});

	it("invalidateBaseline 后重新取最新稳定版本（切换 / 关闭文件语义）", async () => {
		const { plugin, cs } = makePlugin(
			[{ ref: "yest", timestamp: dayKey(1) + "T23:00:00", versionNo: 7, hasContent: true }],
			{ yest: "a\nb" },
		);
		await getStableBaseline(plugin, "note.md");
		expect(isBaselineFrozen("note.md")).toBe(true);

		cs.getFileHistory = async () => ({
			path: "note.md",
			currentStatus: "modified",
			versions: [
				{ ref: "yest2", timestamp: dayKey(1) + "T23:30:00", versionNo: 8, hasContent: true },
			],
		});
		cs.content = { yest2: "a\nb\nc" };

		invalidateBaseline("note.md");
		const bl = await getStableBaseline(plugin, "note.md");
		expect(bl!.ref).toBe("yest2");
		expect(bl!.versionNo).toBe(8);
	});

	it("内容已被回收（hasContent===false）的版本跳过，不误判为基线", async () => {
		const { plugin } = makePlugin(
			[
				{ ref: "gone", timestamp: dayKey(1) + "T23:00:00", versionNo: 7, hasContent: false },
				{ ref: "old", timestamp: dayKey(5) + "T23:00:00", versionNo: 3, hasContent: true },
			],
			{ gone: "", old: "a" },
		);
		const bl = await getStableBaseline(plugin, "note.md");
		expect(bl).not.toBeNull();
		expect(bl!.ref).toBe("old");
	});

	it("冻结缓存有上限：超出后淘汰最早的一条（防长会话无界增长）", async () => {
		// MAX_FROZEN 未导出，取 60 > 50 验证淘汰确实发生
		const versions = [
			{ ref: "yest", timestamp: dayKey(1) + "T23:00:00", versionNo: 7, hasContent: true },
		];
		for (let i = 0; i < 60; i++) {
			const { plugin } = makePlugin(versions, { yest: "a\nb" });
			await getStableBaseline(plugin, `note-${i}.md`);
		}
		expect(isBaselineFrozen("note-0.md")).toBe(false); // 最早冻结的已被淘汰
		expect(isBaselineFrozen("note-59.md")).toBe(true); // 最近冻结的仍在
	});
});
