/**
 * @jest-environment jsdom
 */

/**
 * 重要日期备注：区间解析 / 命中 / 调色板 / 活跃度，以及暂存区视图的 activityForDate（总/活）。
 *
 * 命中按「创建日」落在 [start, end]；end 缺省 = 该日期起之后全部。
 * 活跃度 = 总文件 / 活跃文件；活跃 = mtime 在近 90 天内有修改。
 */

import { polyfillDom } from "./_sim-dom";
import { TFile } from "obsidian";
import {
	rangeOf,
	matchImportant,
	colorForIndex,
	activityRatio,
	DATE_MARK_PALETTE,
} from "../ui/important-dates";
import { StagingView } from "../views/staging-view";

polyfillDom();

const day = (s: string) => new Date(`${s}T00:00:00`).getTime();

describe("important-dates 纯函数", () => {
	it("rangeOf：起止含端点；缺省 end = 正无穷（之后全部命中）", () => {
		const r1 = rangeOf({ id: "a", label: "", start: "2026-01-01", end: "2026-01-31" });
		expect(r1.startMs).toBe(day("2026-01-01"));
		expect(r1.endMs).toBe(new Date("2026-01-31T23:59:59.999").getTime());

		const r2 = rangeOf({ id: "b", label: "", start: "2026-06-01" });
		expect(r2.endMs).toBe(Number.POSITIVE_INFINITY);
	});

	it("matchImportant：区间内 / 区间外 / 单日 / 开区间", () => {
		const closed = { id: "a", label: "闭区间", start: "2026-01-01", end: "2026-01-31" };
		const open = { id: "b", label: "开区间", start: "2026-06-01" };

		expect(matchImportant(day("2026-01-15"), [closed])?.id).toBe("a");
		expect(matchImportant(day("2026-01-01"), [closed])?.id).toBe("a"); // 含起
		expect(matchImportant(day("2026-01-31"), [closed])?.id).toBe("a"); // 含止
		expect(matchImportant(day("2025-12-31"), [closed])).toBeNull();
		expect(matchImportant(day("2026-02-01"), [closed])).toBeNull();

		expect(matchImportant(day("2026-06-01"), [open])?.id).toBe("b");
		expect(matchImportant(day("2099-01-01"), [open])?.id).toBe("b"); // 之后全部
		expect(matchImportant(day("2026-05-31"), [open])).toBeNull();
	});

	it("colorForIndex：按下标取色，越界循环", () => {
		expect(colorForIndex(0)).toBe(DATE_MARK_PALETTE[0]);
		expect(colorForIndex(DATE_MARK_PALETTE.length)).toBe(DATE_MARK_PALETTE[0]);
		expect(colorForIndex(-1)).toBe(DATE_MARK_PALETTE[DATE_MARK_PALETTE.length - 1]);
	});

	it("activityRatio：总/活；活跃为 0 → ∞；总为 0 → 0", () => {
		expect(activityRatio(10, 4)).toBe(2.5);
		expect(activityRatio(10, 0)).toBe(Number.POSITIVE_INFINITY);
		expect(activityRatio(0, 0)).toBe(0);
	});
});

describe("StagingView.activityForDate：总/活 活跃度", () => {
	function mkView(entries: Array<[string, number]>, mtimes: Record<string, number>) {
		const view: any = Object.create(StagingView.prototype);
		view.dateEntries = new Map(entries);
		view.app = {
			vault: {
				getAbstractFileByPath: (p: string) => {
					const f: any = Object.create(TFile.prototype);
					f.stat = { mtime: mtimes[p] ?? 0 };
					return f;
				},
			},
		};
		return view;
	}

	it("区间内文件计入总数；近 90 天内有修改的才算活跃", () => {
		const now = Date.now();
		const view = mkView(
			[
				["a.md", day("2026-01-10")],
				["b.md", day("2026-01-20")],
				["c.md", day("2026-03-01")], // 不在区间
			],
			{ "a.md": now - 1000, "b.md": 0 /* 1970，远超 90 天 */, "c.md": now },
		);
		const r = view.activityForDate({ id: "x", label: "", start: "2026-01-01", end: "2026-01-31" });
		expect(r.total).toBe(2); // a、b 在区间
		expect(r.active).toBe(1); // 仅 a 近期改过
	});

	it("开区间（缺 end）：之后创建的文件全部计入", () => {
		const now = Date.now();
		const view = mkView(
			[
				["old.md", day("2020-01-01")], // 早于起，不计入
				["recent.md", day("2026-06-15")],
			],
			{ "old.md": now, "recent.md": now },
		);
		const r = view.activityForDate({ id: "x", label: "", start: "2026-06-01" });
		expect(r.total).toBe(1);
		expect(r.active).toBe(1);
	});
});
