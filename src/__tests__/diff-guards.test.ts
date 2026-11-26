import { diffLinesStructured, type DiffHunk } from "../backends/diff";
import {
	LARGE_FILE_LINES,
	HISTORY_DIFF_MAX_CHARS,
	HISTORY_DIFF_MAX_LINES,
	REPO_DIFF_MAX_CELLS,
	REPO_DIFF_MAX_CHARS,
} from "../backends/diff-guards";

describe("diff 护栏常量（V5 统一到 diff-guards.ts）", () => {
	it("三套阈值取值与审查报告一致", () => {
		expect(LARGE_FILE_LINES).toBe(10000);
		expect(HISTORY_DIFF_MAX_CHARS).toBe(200_000);
		expect(HISTORY_DIFF_MAX_LINES).toBe(4000);
		expect(REPO_DIFF_MAX_CELLS).toBe(4_000_000);
		expect(REPO_DIFF_MAX_CHARS).toBe(80_000);
	});
});

describe("diffLinesStructured 数据形状（V3 空绿格根因的回归护栏）", () => {
	function firstChange(oldText: string, newText: string): DiffHunk | undefined {
		return diffLinesStructured(oldText, newText).find((h) => h.type === "change");
	}

	it("纯删除块：new 是空串而非 undefined（渲染层据此显示灰底占位，而非空绿格）", () => {
		const h = firstChange("a\nb", "a");
		expect(h).toBeDefined();
		expect(h!.old).toBe("b");
		// 关键：是 "" 不是 undefined；旧代码用 `h.new === undefined` 判断会恒不成立，
		// 导致纯删除右栏拿到空绿格。V3 已改真值判断。
		expect(h!.new).toBe("");
	});

	it("纯新增块：old 是空串而非 undefined", () => {
		const h = firstChange("a", "a\nb");
		expect(h).toBeDefined();
		expect(h!.old).toBe("");
		expect(h!.new).toBe("b");
	});

	it("相等行 type 为 equal 且 old/new 一致", () => {
		const hunks = diffLinesStructured("x", "x");
		expect(hunks).toHaveLength(1);
		expect(hunks[0].type).toBe("equal");
		expect(hunks[0].old).toBe("x");
		expect(hunks[0].new).toBe("x");
	});
});
