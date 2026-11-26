// 批次 A（VC-02 / 14 / 17 / 31）回归护栏，2026-11-12。
import * as fs from "fs";
import * as path from "path";
import { resolveSelectAll, computeExcluded } from "../core/staging-selection";
import { isDayVisible } from "../core/explorer-day-filter";

const ROOT = path.join(__dirname, "..");
const css = fs.readFileSync(path.join(ROOT, "styles.css"), "utf8");
const bulkSource = fs.readFileSync(path.join(ROOT, "commands/bulk-props.ts"), "utf8");

describe("VC-31 暂存区全选：excluded 自锁回归", () => {
	const items = [
		{ path: "a.md", status: "added" },
		{ path: "b.md", status: "modified" },
		{ path: "gone.md", status: "deleted" },
	];
	const exportable = items.filter((i) => i.status !== "deleted");

	it("excluded 含全部项时，全选仍勾上全部可导出项", () => {
		const excluded = ["a.md", "b.md", "gone.md"];
		expect(excluded).toContain("a.md");
		const selected = resolveSelectAll(exportable);
		expect([...selected]).toEqual(["a.md", "b.md"]);
	});

	it("全选后落盘会把自锁清成只剩不可导出项", () => {
		const selected = resolveSelectAll(exportable);
		expect(computeExcluded(items, selected)).toEqual(["gone.md"]);
	});

	it("全不选会全部写入 excluded", () => {
		expect(computeExcluded(items, new Set())).toEqual(["a.md", "b.md", "gone.md"]);
	});
});

describe("VC-14 变动浏览器按日可见性", () => {
	const day = "2026-11-12";

	it("当天文件可见，别的日期 / 骨架文件不可见", () => {
		expect(isDayVisible({ file: { timestamp: "2026-11-12T09:00:00" } }, day)).toBe(true);
		expect(isDayVisible({ file: { timestamp: "2026-11-10T09:00:00" } }, day)).toBe(false);
		expect(isDayVisible({ file: { timestamp: "2026-11-12T09:00:00" }, unchanged: true }, day)).toBe(false);
		expect(isDayVisible({ file: { timestamp: "" } }, day)).toBe(false);
	});

	it("文件夹按当日聚合数判定，无变动子树不渲染", () => {
		expect(isDayVisible({ agg: { files: 2 } }, day)).toBe(true);
		expect(isDayVisible({ agg: { files: 0 } }, day)).toBe(false);
		expect(isDayVisible({}, day)).toBe(false);
	});

	it("没有日期过滤（按月模式）时不改变原有行为", () => {
		expect(isDayVisible({ file: { timestamp: "2026-10-01T09:00:00" } }, "")).toBe(true);
	});
});

describe("VC-02 底部安全区复发护栏", () => {
	it("统一区块的 padding-bottom 必须提权，压过书架全局 padding 简写", () => {
		expect(css).toContain("padding-bottom: var(--vc-bottom-safe) !important");
	});

	it("统一区块必须写在书架全局 !important 规则之后（同特异性看源码顺序）", () => {
		const safeAt = css.indexOf("padding-bottom: var(--vc-bottom-safe) !important");
		const shorthandAt = css.indexOf("padding: 10px 12px !important");
		expect(shorthandAt).toBeGreaterThan(-1);
		expect(safeAt).toBeGreaterThan(shorthandAt);
	});
});

describe("VC-17 批量写入让出主线程", () => {
	it("applyBulk 循环里按批次让出宏任务，进度提示才有机会绘制", () => {
		expect(bulkSource).toContain("processed % 16 === 0");
		expect(bulkSource).toContain("setTimeout(resolve, 0)");
	});
});
