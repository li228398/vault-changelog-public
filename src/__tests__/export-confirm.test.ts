/** 批次 5：导出确认卡 / 回执口径的纯函数回归（不构造 Obsidian Modal）。 */
import {
	baselineLabel,
	buildRangeExportPreview,
	buildStagedExportPreview,
	exportReceiptText,
} from "../ui/export-confirm";

describe("批次 5 · 导出确认卡与回执口径", () => {
	const base = "2026-11-07 14:22";

	it("增量确认卡列出篇数 / 基线 / 未勾选项 / 产物目录，主按钮带篇数", () => {
		const p = buildStagedExportPreview({
			format: "zip", count: 2, rest: 3, baselineText: base, exportDir: "导出目录",
		});
		expect(p.count).toBe(2);
		expect(p.confirmText).toBe("确认导出 2 篇");
		const s = p.summary.join("\n");
		expect(s).toContain("将导出 2 篇");
		expect(s).toContain(`基线 ${base} 不变`);
		expect(s).toContain("未勾选的 3 篇仍留在暂存区");
		expect(s).toContain("产物目录：导出目录");
		expect(s).not.toContain("基线推进到");
	});

	it("全选时确认卡不写「仍留在暂存区」，未设产物目录时如实说明", () => {
		const p = buildStagedExportPreview({
			format: "markdown", count: 4, rest: 0, baselineText: base, exportDir: "",
		});
		const s = p.summary.join("\n");
		expect(s).toContain("本次已全选");
		expect(s).not.toContain("仍留在暂存区");
		expect(s).toContain("未设置，走默认目录");
	});

	it("开启写回批次字段时确认卡明说会改 frontmatter", () => {
		const p = buildStagedExportPreview({
			format: "zip", count: 1, rest: 0, baselineText: base, exportDir: "x", batchFieldEnabled: true,
		});
		expect(p.summary.join("\n")).toContain("frontmatter");
	});

	it("区间确认卡不编造篇数，且写明基线不变", () => {
		const p = buildRangeExportPreview({
			format: "csv", from: "2026-11-01", to: "2026-11-10",
			statuses: ["新增", "修改"], exportDir: "导出目录", formatLabel: "CSV",
		});
		expect(p.count).toBe(0);
		expect(p.confirmText).toBe("确认导出");
		const s = p.summary.join("\n");
		expect(s).toContain("篇数以实际产物为准");
		expect(s).toContain("暂存区基线不变");
		expect(s).not.toContain("同步推进");
	});

	it("回执不再说「基线已推进」，有未导出项时点明去留", () => {
		expect(exportReceiptText(2, 3)).toContain("另 3 篇未导出，仍在暂存区");
		expect(exportReceiptText(2, 3)).toContain("导出时间轴");
		expect(exportReceiptText(2, 0)).not.toContain("仍在暂存区");
		expect(exportReceiptText(2, 3)).not.toContain("基线已推进");
	});

	it("baselineLabel 用本地时间且能兜住非法 ISO", () => {
		expect(baselineLabel("2026-11-07T14:22:00.000Z")).toMatch(/^2026-11-07 \d{2}:\d{2}$/);
		expect(baselineLabel("不是时间")).toBe("不是时间");
	});
});
