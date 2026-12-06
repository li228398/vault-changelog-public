/**
 * UI 审查交接包 T2 回归护栏（2026-11-28）。
 * BUG-08 日期归一化（真修）+ BUG-10 占比取整（复测后确认原本正确，锁死防回退）
 * + BUG-03/04/06 修法契约（源码特征断言，DOM 层靠真机验收）。
 */
import { normalizeDateKey } from "../utils/date";
import * as fs from "fs";
import * as path from "path";

const src = (rel: string) =>
	fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

describe("BUG-08 借阅日期归一化（连续天数不再静默归零）", () => {
	test("ISO 时间戳 → YYYY-MM-DD", () => {
		expect(normalizeDateKey("2026-11-28T10:00:00")).toBe("2026-11-28");
	});
	test("YYYY/MM/DD 斜杠写法 → 连字符", () => {
		expect(normalizeDateKey("2026/11/28")).toBe("2026-11-28");
	});
	test("带 Z 的 ISO → 本地日期键", () => {
		const key = normalizeDateKey("2026-11-28T00:30:00Z");
		expect(/^\d{4}-\d{2}-\d{2}$/.test(key)).toBe(true);
	});
	test("单位数月份补零", () => {
		expect(normalizeDateKey("2026/1/5")).toBe("2026-01-05");
	});
	test("纯日期保持不变", () => {
		expect(normalizeDateKey("2026-11-28")).toBe("2026-11-28");
	});
	test("无效输入返回空串，不抛错", () => {
		expect(normalizeDateKey("")).toBe("");
		expect(normalizeDateKey("not-a-date")).toBe("");
		expect(normalizeDateKey(undefined)).toBe("");
		expect(normalizeDateKey(2026)).toBe("");
	});
	test("阅读画像 buildStreak 已改用归一化（不再 slice(0,10)）", () => {
		const code = src("views/reading-profile-view.ts");
		expect(code).toContain("normalizeDateKey(r.dates.start)");
		expect(code).toContain("normalizeDateKey(r.dates.done)");
		expect(code).not.toMatch(/dates\.start!\.slice\(0,\s*10\)/);
	});
});

describe("BUG-03 仪表盘渲染期数据变更不被指纹吞掉", () => {
	test("lastRenderFp 仅在无脏标志时写入", () => {
		const code = src("views/changelog-dashboard-view.ts");
		expect(code).toMatch(/if\s*\(!this\.renderDirty\)\s*this\.lastRenderFp\s*=\s*this\.stateFp\(\)/);
	});
	test("历史修复仍在：isRendering 置脏 + finally 补渲染 + 防抖", () => {
		const code = src("views/changelog-dashboard-view.ts");
		expect(code).toContain("this.renderDirty = true");
		expect(code).toContain("void this.scheduleRender()");
		expect(code).toContain("if (!force && fp === this.lastRenderFp) return");
	});
});

describe("BUG-04 搜索框光标与折叠态", () => {
	test("保存 selectionStart 并在重建后还原", () => {
		const code = src("views/changelog-explorer-view.ts");
		expect(code).toContain("this.searchSelStart = search.selectionStart");
		expect(code).toContain("search.setSelectionRange(pos, pos)");
		expect(code).not.toContain("search.setSelectionRange(search.value.length, search.value.length)");
	});
	test("折叠展开只在开始搜索那一刻做一次", () => {
		const code = src("views/changelog-explorer-view.ts");
		expect(code).toContain("if (!this.searchCollapseCleared)");
		expect(code).toContain("this.searchCollapseCleared = false");
	});
});

describe("BUG-06 版本下钻偏差阈值", () => {
	test("超过 7 天时提示并打开当前版本", () => {
		const code = src("views/knowledge-map-view.ts");
		expect(code).toContain("MAX_VERSION_DELTA_MS = 7 * 24 * 60 * 60 * 1000");
		expect(code).toContain("bestDelta > MAX_VERSION_DELTA_MS");
		expect(code).toContain("该时间点无快照，显示当前版本");
	});
});

describe("BUG-09 死字段删除 / BUG-10 占比口径锁死", () => {
	test("dateBasis 死字段已清理", () => {
		const code = src("views/outline-by-date-view.ts");
		expect(code).not.toContain("dateBasis");
	});
	test("占比余数用 100 - 同一取整值（和为 100，复测确认非 bug）", () => {
		const code = src("views/corridor-story.ts");
		expect(code).toMatch(/const pct = Math\.round\(c\.topShare \* 100\)/);
		expect(code).toContain("${100 - pct}%");
	});
});
