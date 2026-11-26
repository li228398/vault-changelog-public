/**
 * 导出重复判定（T7，2026-10-15）护栏：纯函数 findOverlappingExport + 预警文案。
 *
 * 契约（从看板遗留逻辑抽到 ui/export-dup.ts 后锁死）：
 *  - 区间不重叠 → 不算重复；
 *  - 区间重叠 + 老记录（无 files 指纹）→ exact=false（只敢说"疑似重复"）；
 *  - 区间重叠 + 文件集合与末态版本时间**完全一致** → exact=true（确实没变）；
 *  - 任一文件末态变了 / 文件数不同 → 不算重复（用户就是改了才重导，不能误报）。
 */
import { findOverlappingExport, dupNoticeText, type DupCheckResult } from "../ui/export-dup";
import type { ExportRecord } from "../ui/export-zip";

/** 造一条导出记录（区间 10-01 → 10-07，最新在前时放数组头部）。 */
function rec(over: Partial<ExportRecord>): ExportRecord {
	return {
		from: "2026-10-01",
		to: "2026-10-07",
		at: "2026-10-07T10:00:00.000Z",
		count: 2,
		...over,
	};
}

const FILES = [
	{ path: "a.md", versionAt: "2026-10-05T00:00:00.000Z", versionNo: 3 },
	{ path: "b.md", versionAt: "2026-10-06T00:00:00.000Z", versionNo: 1 },
];

describe("findOverlappingExport · 区间 + 内容指纹两层判重", () => {
	it("区间不重叠 → 不算重复", () => {
		const history = [rec({ from: "2026-09-01", to: "2026-09-10", files: FILES })];
		expect(findOverlappingExport(history, "2026-10-01", "2026-10-07")).toBeNull();
	});

	it("区间重叠 + 老记录无 files 指纹 → 疑似重复（exact=false）", () => {
		const history = [rec({})]; // 无 files
		const res = findOverlappingExport(history, "2026-10-05", "2026-10-10");
		expect(res).not.toBeNull();
		expect(res!.exact).toBe(false);
	});

	it("区间重叠 + 指纹完全一致 → 真的重复（exact=true）", () => {
		const history = [rec({ files: FILES })];
		const fps = new Map([
			["a.md", "2026-10-05T00:00:00.000Z"],
			["b.md", "2026-10-06T00:00:00.000Z"],
		]);
		const res = findOverlappingExport(history, "2026-10-01", "2026-10-07", fps);
		expect(res).not.toBeNull();
		expect(res!.exact).toBe(true);
	});

	it("某文件末态变过 → 不算重复（不误报）", () => {
		const history = [rec({ files: FILES })];
		const fps = new Map([
			["a.md", "2026-10-09T00:00:00.000Z"], // a 又改过
			["b.md", "2026-10-06T00:00:00.000Z"],
		]);
		expect(findOverlappingExport(history, "2026-10-01", "2026-10-10", fps)).toBeNull();
	});

	it("文件数不同 → 不算重复（内容集合变了）", () => {
		const history = [rec({ files: FILES })];
		const fps = new Map([["a.md", "2026-10-05T00:00:00.000Z"]]);
		expect(findOverlappingExport(history, "2026-10-01", "2026-10-10", fps)).toBeNull();
	});

	it("多条重叠时返回最新一条（history 时间倒序，先撞上的就是最新）", () => {
		const newer = rec({ at: "2026-10-10T10:00:00.000Z", count: 9 });
		const older = rec({ at: "2026-09-20T10:00:00.000Z", count: 1 });
		const res = findOverlappingExport([newer, older], "2026-10-05", "2026-10-08");
		expect(res!.record.count).toBe(9);
	});

	it("本次不传指纹（整月导出）→ 只做区间预筛，exact=false", () => {
		const history = [rec({ files: FILES })];
		const res = findOverlappingExport(history, "2026-10-01", "2026-10-07");
		expect(res!.exact).toBe(false);
	});
});

describe("dupNoticeText · 预警文案", () => {
	const base: DupCheckResult = {
		record: rec({ at: "2026-10-07T10:00:00.000Z" }),
		exact: true,
	};

	it("精确重复：说「完全一样」，并带上上次导出日期", () => {
		const t = dupNoticeText(base);
		expect(t).toContain("2026-10-07");
		expect(t).toContain("完全一样");
	});

	it("仅区间重叠：措辞留余地（「若期间没有新改动」），不武断说重复", () => {
		const t = dupNoticeText({ ...base, exact: false });
		expect(t).toContain("重叠");
		expect(t).toContain("若期间没有新改动");
		expect(t).not.toContain("完全一样");
	});
});
