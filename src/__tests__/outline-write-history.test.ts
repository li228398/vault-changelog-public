/**
 * 「真实写作日」还原的护栏（2026-10-23）。
 *
 * 为什么值得单测：这是**推断**，不是记录。判错的代价是条目被挪到错误的那天（比不改更糟），
 * 所以每条规则都要钉死：只看有内容的版本、找不到就不给结论、没有快照后端就完全不动作。
 */
import { OutlineWriteHistory, type SnapshotHistoryLike } from "../core/outline-write-history";

interface FakeVer {
	ref: string;
	ts: string;
	text?: string;
	hasContent?: boolean;
	addedLines?: number;
}

/** 假快照后端：版本链按**倒序**给（与真实后端一致），内容按 ref 查。 */
function fakeBackend(versions: FakeVer[]): SnapshotHistoryLike {
	return {
		getFileHistory: async () =>
			[...versions]
				.reverse()
				.map((v) => ({
					ref: v.ref,
					timestamp: new Date(v.ts).getTime(),
					hasContent: v.hasContent ?? true,
					addedLines: v.addedLines,
				})),
		getFileContent: async (ref: string) => versions.find((v) => v.ref === ref)?.text ?? "",
	};
}

const V1: FakeVer = { ref: "r1", ts: "2026-10-05T10:00:00", text: "# 甲\n甲的正文" };
const V2: FakeVer = { ref: "r2", ts: "2026-10-07T21:00:00", text: "# 甲\n甲的正文\n# 乙\n乙的第一版" };
const V3: FakeVer = { ref: "r3", ts: "2026-10-09T09:00:00", text: "# 甲\n甲的正文\n# 乙\n乙的第一版\n又抄了一段" };

describe("outline-write-history · 真实写作日", () => {
	it("每个标题归到它**第一次出现**的那天，不是最后改的那天", async () => {
		const hist = new OutlineWriteHistory(fakeBackend([V1, V2, V3]));
		const map = await hist.firstWriteDates("笔记.md", ["甲", "乙", "丙"]);
		expect(map.get("甲")).toBe("2026-10-05");
		expect(map.get("乙")).toBe("2026-10-07"); // 乙 在 10-09 又被改写过，但首写是 10-07
		expect(map.has("丙")).toBe(false); // 从来没出现过 → 不给结论
	});

	it("版本链按升序返回（早 → 晚）", async () => {
		const hist = new OutlineWriteHistory(fakeBackend([V1, V2, V3]));
		const days = await hist.daysOf("笔记.md");
		expect(days.map((d) => d.date)).toEqual(["2026-10-05", "2026-10-07", "2026-10-09"]);
	});

	it("内容被回收的版本（hasContent=false / 空串）不参与推断", async () => {
		// 这一版里曾经出现过「丙」，但它的 blob 被保留策略回收了 —— 不能拿它当证据
		const ghost: FakeVer = { ref: "rg", ts: "2026-10-06T10:00:00", text: "# 丙\n丙的内容", hasContent: false };
		const empty: FakeVer = { ref: "re", ts: "2026-10-04T10:00:00", text: "" };
		const hist = new OutlineWriteHistory(fakeBackend([empty, ghost, V1]));
		const map = await hist.firstWriteDates("笔记.md", ["丙", "甲"]);
		expect(map.has("丙")).toBe(false); // 只有被回收的版本里有它 → 当没证据
		expect(map.get("甲")).toBe("2026-10-05");
	});

	it("没有快照后端 → 完全不动作（空 Map，不抛错）", async () => {
		const hist = new OutlineWriteHistory(null);
		expect(hist.available).toBe(false);
		expect(await hist.daysOf("笔记.md")).toEqual([]);
		expect((await hist.firstWriteDates("笔记.md", ["甲"])).size).toBe(0);
	});

	it("后端抛错 → 当作没有历史，不把错误抛给调用方", async () => {
		const bad: SnapshotHistoryLike = {
			getFileHistory: async () => {
				throw new Error("索引损坏");
			},
			getFileContent: async () => "",
		};
		const hist = new OutlineWriteHistory(bad);
		expect(await hist.daysOf("笔记.md")).toEqual([]);
	});

	it("同一天多次保存（多版本）不影响判定：取当天第一次出现", async () => {
		const a: FakeVer = { ref: "a1", ts: "2026-10-07T09:00:00", text: "# 甲\n只有甲" };
		const b: FakeVer = { ref: "a2", ts: "2026-10-07T18:00:00", text: "# 甲\n只有甲\n# 乙\n乙出现了" };
		const hist = new OutlineWriteHistory(fakeBackend([V1, a, b]));
		const map = await hist.firstWriteDates("笔记.md", ["乙"]);
		expect(map.get("乙")).toBe("2026-10-07");
	});
});
