// 日报纯函数单测。daily-report.ts 自身是纯函数（依赖 models/events 类型、
// components.fmtCount、classify.classifyChange、smart.detectMassDeletions、
// date.dateKey、agg.*），全部不依赖 Obsidian 运行环境，可直接测。
// 注意：detectMassDeletions 仅对 status==="modified" 的大段负净字数生效，
// 因此"值得注意"用例用 modified 构造（status=deleted 已在概况的"删除 N 篇"表达）。
import { buildDailyReport, reportToMarkdown, docName } from "../ui/daily-report";
import type { FileChange } from "../models";
import type { ChangelogEvent } from "../events";

function fc(p: Partial<FileChange>): FileChange {
	return {
		path: "changelog/2026-07-31/note.md",
		timestamp: "2026-07-31T10:00:00",
		status: "modified",
		addedLines: 0,
		removedLines: 0,
		netWords: 0,
		...p,
	} as FileChange;
}

describe("buildDailyReport", () => {
	it("空日：产出 isEmpty=true 的兜底文案（不崩、不抛）", () => {
		const r = buildDailyReport({
			date: "2026-07-31",
			monthChanges: [],
			prevChanges: [],
			events: [],
		});
		expect(r.date).toBe("2026-07-31");
		expect(r.isEmpty).toBe(true);
		expect(typeof r.headline === "string").toBe(true);
		expect(Array.isArray(r.sections)).toBe(true);
	});

	it("有新增文件 → 概况含『新建』且逐篇含『今天新建』", () => {
		const r = buildDailyReport({
			date: "2026-07-31",
			monthChanges: [
				fc({ path: "changelog/2026-07-31/new.md", status: "added", netWords: 120 }),
			],
			prevChanges: [],
			events: [],
		});
		const all = JSON.stringify(r);
		expect(all).toContain("新建");
		expect(all).toContain("今天新建");
	});

	it("大规模删除(modified 大段负净) → 产生『值得注意』章节（tone=warn）", () => {
		const r = buildDailyReport({
			date: "2026-07-31",
			monthChanges: [
				fc({
					path: "changelog/2026-07-31/big.md",
					status: "modified",
					netWords: -600,
					words: 100,
					removedLines: 30,
				}),
			],
			prevChanges: [],
			events: [],
		});
		const warn = r.sections.find((s) => s.tone === "warn");
		expect(warn).toBeDefined();
		expect(warn!.title).toContain("值得注意");
	});

	it("含事件 → 概况含事件类型描述", () => {
		const events: ChangelogEvent[] = [
			{
				id: "evt-1",
				type: "merge",
				date: "2026-07-31",
				paths: ["changelog/2026-07-31/note.md"],
				createdAt: 1,
				source: "auto",
				status: "pending",
			},
		];
		const r = buildDailyReport({
			date: "2026-07-31",
			monthChanges: [fc({ netWords: 50 })],
			prevChanges: [],
			events,
		});
		const all = JSON.stringify(r);
		expect(all).toContain("合并");
		expect(all).toContain("涉及 1 个文档");
	});

	it("月底变动应计入『放进本月看』聚合视角", () => {
		const r = buildDailyReport({
			date: "2026-07-31",
			monthChanges: [fc({ netWords: 80 })],
			prevChanges: [fc({ path: "changelog/2026-07-30/old.md", netWords: 20 })],
			events: [],
		});
		expect(r.sections.some((s) => s.title.includes("本月"))).toBe(true);
	});
});

describe("reportToMarkdown", () => {
	it("空报告也能输出非空 markdown 串", () => {
		const md = reportToMarkdown(
			buildDailyReport({ date: "2026-07-31", monthChanges: [], prevChanges: [], events: [] }),
		);
		expect(typeof md).toBe("string");
		expect(md.length).toBeGreaterThan(0);
		expect(md).toContain("#");
	});
});

describe("docName", () => {
	it("从仓库路径提取文件名（去掉 .md）", () => {
		expect(docName("changelog/2026-07-31/my-note.md")).toBe("my-note");
		expect(docName("a/b/c.md")).toBe("c");
	});
});
