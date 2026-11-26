/**
 * 笔记体检 · 扫描/修复数据层集成（无 DOM）
 * ------------------------------------------------------------------
 * 用假 app 验证：扫描只读、只挑出真有问题的文件；修复顺序（元数据 → 格式）正确；
 * 健康文件既不进扫描结果、修复也不改动它。对应模态里的「一键/逐条」共用逻辑。
 */

import { scanFormatIssues, normalizeFormatText } from "../core/text-normalize";
import { scanFrontmatterIssues, repairFrontmatterText } from "../core/frontmatter-repair";

function fakeApp(files: Record<string, string>) {
	return {
		vault: {
			getMarkdownFiles: () => Object.keys(files).map((p) => ({ path: p })),
			cachedRead: async (f: { path: string }) => files[f.path] ?? "",
			read: async (f: { path: string }) => files[f.path] ?? "",
		},
	} as any;
}

const HEALTHY = "---\n创建: 2024-04-22\ntags: [a]\n---\n健康的一段中文正文。\n";

const FM_BROKEN =
	"---\n{}\n创建: 四月 22日 2024, 10:37:52 上午，星期一\n---\n正文内容。\n";

const FMT_BROKEN = "---\n创建: 2024-04-22\n---\n包括 以 政府 资金 直接投 资项 目\n";

describe("笔记体检 · 扫描", () => {
	it("格式扫描只挑出真有格式问题的文件", async () => {
		const app = fakeApp({ "healthy.md": HEALTHY, "fmt.md": FMT_BROKEN, "fm.md": FM_BROKEN });
		const items = await scanFormatIssues(app, { mergeBreaks: false });
		expect(items.map((i) => i.path)).toEqual(["fmt.md"]);
		expect(items[0].stats.cjkSpace).toBeGreaterThan(0);
	});

	it("元数据扫描只挑出 frontmatter 损坏的文件", async () => {
		const app = fakeApp({ "healthy.md": HEALTHY, "fmt.md": FMT_BROKEN, "fm.md": FM_BROKEN });
		const items = await scanFrontmatterIssues(app, "datetime");
		expect(items.map((i) => i.path)).toEqual(["fm.md"]);
		expect(items[0].droppedEmptyRoot).toBe(1);
		expect(items[0].dates.map((d) => d.key)).toEqual(["创建"]);
	});

	it("扫描只读：不改动传入的任何内容", async () => {
		const files = { "fmt.md": FMT_BROKEN, "fm.md": FM_BROKEN };
		const app = fakeApp(files);
		const before = JSON.stringify(files);
		await scanFormatIssues(app);
		await scanFrontmatterIssues(app);
		expect(JSON.stringify(files)).toBe(before);
	});
});

describe("笔记体检 · 修复顺序（元数据 → 格式）", () => {
	/** 复刻模态 applyFix 的顺序：先修 frontmatter，再校正文本格式。 */
	function applyFix(raw: string, fmt: "datetime" | "date" | "iso" = "datetime"): string {
		let next = raw;
		const f = repairFrontmatterText(raw, fmt);
		if (f.changed) next = f.next;
		const ff = normalizeFormatText(next, { mergeBreaks: false });
		if (ff.changed) next = ff.next;
		return next;
	}

	it("两类问题叠加的文件一次修好", () => {
		const raw = "---\n{}\n创建: 四月 22日 2024, 10:37:52 上午，星期一\n---\n中 国 人\n";
		const out = applyFix(raw);
		expect(out).toBe("---\n创建: 2024-04-22 10:37:52\n---\n中国人\n");
	});

	it("健康文件零改动，且修复幂等", () => {
		expect(applyFix(HEALTHY)).toBe(HEALTHY);
		const once = applyFix(FM_BROKEN);
		expect(applyFix(once)).toBe(once);
		const once2 = applyFix(FMT_BROKEN);
		expect(applyFix(once2)).toBe(once2);
	});

	it("日期写法可选 date / iso", () => {
		expect(applyFix(FM_BROKEN, "date")).toContain("创建: 2024-04-22");
		expect(applyFix(FM_BROKEN, "iso")).toContain("创建: 2024-04-22T10:37:52");
	});
});
