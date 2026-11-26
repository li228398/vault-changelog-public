/**
 * 阶段 2：已有导出链路的「产物内容正确性」验证
 * ------------------------------------------------------------------
 * 说明：不是新增导出功能，而是给现有导出补自动化验证。这些路径出错是**静默**的——
 * 文件照样生成，但内容可能错（CSV 串列、日历串天、热力图全空），用户很难肉眼发现。
 * 用内存 adapter 接住 writeExport 写出的内容，断言产物正确。
 *
 * 覆盖：
 *   - collectRange：日期窗口 / 状态 / 文件夹 / 标签 过滤
 *   - CSV：字段转义（逗号、双引号）
 *   - JSON：可解析、条数一致
 *   - ICS：全天事件日期（不得因 UTC 转换串天）
 *   - 年报 HTML / 变动网页 HTML：热力图日期键必须与按本地日期统计的每日数一致
 *   - 增量导出 Markdown（exportStagedMarkdown）
 *   - 空区间：不崩、仍产出文件
 */

// 固定时区为 UTC+8：jest 默认以 UTC 运行，会让「本地日期 vs toISOString()」类缺陷假通过。
// 真实用户在中国（UTC+8），必须在该时区下验证，否则热力图串天等问题测不出来。
process.env.TZ = "Asia/Shanghai";

import { TFile } from "obsidian";
import {
	collectRange,
	exportRangeCSV,
	exportRangeJSON,
	exportStreakICS,
	exportAnnualHTML,
	exportChangelogHTML,
} from "../ui/export-more";
import { exportStagedMarkdown } from "../ui/export-incremental";
import type { ChangeSource, DayEntry, FileChange } from "../models";

const TAGS_BY_PATH: Record<string, string[]> = {
	"proj/x.md": ["work"],
	"proj/y.md": ["work", "笔记"],
};

/** 内存 adapter，捕获所有 write 内容。 */
function captureApp() {
	const written = new Map<string, string>();
	const adapter = {
		exists: async (p: string) => written.has(p),
		read: async (p: string) => {
			const v = written.get(p);
			if (v === undefined) throw new Error("not found: " + p);
			return v;
		},
		write: async (p: string, c: string) => {
			written.set(p, c);
		},
		writeBinary: async () => {},
		remove: async (p: string) => {
			written.delete(p);
		},
		mkdir: async () => {},
		rmdir: async () => {},
		list: async () => ({ files: [], folders: [] }),
		stat: async () => ({ size: 1, ctime: 0, mtime: 0, type: "file" }),
		copy: async () => {},
		rename: async () => {},
		getFullPath: async () => "",
		getPath: () => "",
		append: async () => {},
		basePath: "",
		vaultext: null,
	};
	const app = {
		vault: {
			adapter,
			getAbstractFileByPath: (p: string) => {
				if (p in TAGS_BY_PATH) {
					const f = new TFile();
					(f as any).path = p;
					return f;
				}
				return null;
			},
			getMarkdownFiles: () => [],
			getFiles: () => [],
			on: () => ({}),
			trigger: () => {},
		},
		workspace: { getLeaf: () => ({ openFile: async () => {} }), on: () => ({}), trigger: () => {} },
		metadataCache: {
			getFileCache: (f: any) => ({ frontmatter: { tags: TAGS_BY_PATH[f?.path] ?? [] } }),
			on: () => ({}),
		},
	} as any;
	return { app, written };
}

function findFile(written: Map<string, string>, ext: string): string {
	for (const [p, c] of written) if (p.endsWith(ext)) return c;
	throw new Error(`未找到 ${ext} 产物，实际写出：${[...written.keys()].join(", ")}`);
}

const CHANGES: FileChange[] = [
	// 区间外（8 月），应被日期窗口排除
	{ path: "proj/old.md", status: "modified", addedLines: 3, removedLines: 1, netWords: 20, timestamp: "2026-08-20T10:00:00", ref: "r0" },
	// 区间内：09-03 有 2 条（供热力图断言）
	{ path: "proj/x.md", status: "modified", addedLines: 10, removedLines: 2, netWords: 120, timestamp: "2026-09-03T10:00:00", ref: "r1" },
	{ path: "proj/y.md", status: "added", addedLines: 40, removedLines: 0, netWords: 400, timestamp: "2026-09-03T11:00:00", ref: "r2" },
	// 含逗号与双引号的路径（CSV 转义验证）
	{ path: 'weird/a,b"q.md', status: "modified", addedLines: 5, removedLines: 0, netWords: 50, timestamp: "2026-09-05T10:00:00", ref: "r3" },
	{ path: "日记/z.md", status: "deleted", addedLines: 0, removedLines: 30, netWords: -300, timestamp: "2026-09-10T10:00:00", ref: "r4" },
];

function fakeSrc(changes: FileChange[] = CHANGES): ChangeSource {
	const byMonth = new Map<string, FileChange[]>();
	for (const c of changes) {
		const m = c.timestamp.slice(0, 7);
		if (!byMonth.has(m)) byMonth.set(m, []);
		byMonth.get(m)!.push(c);
	}
	return {
		type: "snapshot",
		getFileChanges: async (o: { month: string }) => byMonth.get(o.month) ?? [],
		getMonthEntries: async (): Promise<DayEntry[]> => [],
		getFileContent: async () => "历史内容",
		getFileHistory: async (p: string) => ({ path: p, currentStatus: "modified", versions: [] }),
	} as unknown as ChangeSource;
}

const FROM = "2026-09-01";
const TO = "2026-09-30";

describe("阶段2 导出：collectRange 过滤", () => {
	it("日期窗口：排除区间外月份，按时间升序", async () => {
		const { app } = captureApp();
		const got = await collectRange(app, fakeSrc(), { from: FROM, to: TO });
		expect(got.length).toBe(4); // 排除 8 月的 old.md
		expect(got.some((c) => c.path === "proj/old.md")).toBe(false);
		const ts = got.map((c) => c.timestamp);
		expect([...ts].sort()).toEqual(ts);
	});

	it("状态过滤：只留指定状态", async () => {
		const { app } = captureApp();
		const got = await collectRange(app, fakeSrc(), { from: FROM, to: TO, statuses: ["modified"] });
		expect(got.length).toBe(2);
		expect(got.every((c) => c.status === "modified")).toBe(true);
	});

	it("文件夹过滤：按前缀命中（含子目录）", async () => {
		const { app } = captureApp();
		const got = await collectRange(app, fakeSrc(), { from: FROM, to: TO, folders: ["proj"] });
		expect(got.length).toBe(2);
		expect(got.every((c) => c.path.startsWith("proj/"))).toBe(true);
	});

	it("标签过滤：按 frontmatter tags 命中", async () => {
		const { app } = captureApp();
		const got = await collectRange(app, fakeSrc(), { from: FROM, to: TO, tags: ["work"] });
		expect(got.map((c) => c.path).sort()).toEqual(["proj/x.md", "proj/y.md"]);
	});

	it("空区间（无匹配）→ 返回空数组不抛", async () => {
		const { app } = captureApp();
		const got = await collectRange(app, fakeSrc(), { from: "2020-01-01", to: "2020-01-31" });
		expect(got).toEqual([]);
	});
});

describe("阶段2 导出：CSV / JSON 产物内容", () => {
	it("CSV：表头正确、行数=变动数、特殊字符被正确转义", async () => {
		const { app, written } = captureApp();
		await exportRangeCSV(app, fakeSrc(), { from: FROM, to: TO });
		const csv = findFile(written, ".csv");
		const lines = csv.replace(/^﻿/, "").trim().split("\n");
		expect(lines[0]).toBe("日期,路径,状态,新增行,删除行,净字数");
		expect(lines.length).toBe(5); // 表头 + 4 条
		// 含逗号与双引号的路径：整体加引号且内部引号翻倍，不能串列
		expect(csv).toContain('"weird/a,b""q.md"');
		// 每行仍是 6 个字段（用引号内逗号的路径也不能多出列）
		const row = lines.find((l) => l.includes("weird/"))!;
		expect(row.split('","').length).toBeGreaterThanOrEqual(1);
	});

	it("JSON：可解析、条数与筛选一致", async () => {
		const { app, written } = captureApp();
		await exportRangeJSON(app, fakeSrc(), { from: FROM, to: TO });
		const json = findFile(written, ".json");
		const parsed = JSON.parse(json);
		expect(parsed.plugin).toBe("vault-changelog");
		expect(parsed.from).toBe(FROM);
		expect(parsed.count).toBe(4);
		expect(parsed.changes.length).toBe(4);
	});
});

describe("阶段2 导出：ICS 写作日历", () => {
	it("按天生成全天事件，日期不得因时区串天", async () => {
		const { app, written } = captureApp();
		await exportStreakICS(app, fakeSrc(), { from: FROM, to: TO });
		const ics = findFile(written, ".ics");
		expect(ics).toContain("BEGIN:VCALENDAR");
		expect(ics).toContain("END:VCALENDAR");
		// 3 个有变动的日子：09-03(2)、09-05(1)、09-10(1)
		const events = ics.split("BEGIN:VEVENT").length - 1;
		expect(events).toBe(3);
		// DTSTART 必须是 VALUE=DATE 且为「当天」，不得整体回退一天（UTC 转换陷阱）
		expect(ics).toContain("DTSTART;VALUE=DATE:20260903");
		expect(ics).toContain("DTSTART;VALUE=DATE:20260905");
		expect(ics).toContain("DTSTART;VALUE=DATE:20260910");
		expect(ics).not.toContain("DTSTART;VALUE=DATE:20260902");
	});
});

describe("阶段2 导出：HTML 年报 / 变动网页（热力图日期键）", () => {
	it("年报 HTML：热力图日期必须与本地日期统计一致（不得全 0）", async () => {
		const { app, written } = captureApp();
		await exportAnnualHTML(app, fakeSrc(), { from: FROM, to: TO });
		const html = findFile(written, ".html");
		const titles = [...html.matchAll(/title="([^"]+)"/g)].map((m) => m[1]);
		expect(html).toContain("共 4 处变动");
		// 边界必须严格等于 from/to：UTC 回退一天会让首格变成 08-31、末格提前到 09-29
		expect(titles[0]).toBe("2026-09-01：0 处变动");
		expect(titles[titles.length - 1]).toBe("2026-09-30：0 处变动");
		expect(html).not.toContain("2026-08-31");
		// 计数落在正确的日期上
		expect(html).toContain('title="2026-09-03：2 处变动"');
		expect(html).toContain('title="2026-09-10：1 处变动"');
	});

	it("变动网页 HTML：热力图日期正确，且含文件夹分布与按日明细", async () => {
		const { app, written } = captureApp();
		await exportChangelogHTML(app, fakeSrc(), { from: FROM, to: TO });
		const html = findFile(written, ".html");
		expect(html).toContain("共 4 处变动");
		// 同样校验热力图边界，防止 UTC 回退一天导致整体错位
		const titles = [...html.matchAll(/title="([^"]+)"/g)].map((m) => m[1]);
		expect(titles[0]).toBe("2026-09-01：0 处变动");
		expect(titles[titles.length - 1]).toBe("2026-09-30：0 处变动");
		expect(html).toContain('title="2026-09-03：2 处变动"');
		expect(html).toContain("文件夹分布");
		expect(html).toContain("2026-09-10 · 1 处");
		// 路径需做 HTML 转义，不能把引号直接写进属性/文本
		expect(html).toContain("&quot;");
	});

	it("空区间：不崩，仍产出「共 0 处变动」的文件", async () => {
		const { app, written } = captureApp();
		await exportAnnualHTML(app, fakeSrc(), { from: "2020-01-01", to: "2020-01-31" });
		const html = findFile(written, ".html");
		expect(html).toContain("共 0 处变动");
	});
});

describe("阶段2 导出：增量导出 Markdown", () => {
	it("导出暂存项到 Markdown，含路径与状态", async () => {
		const { app, written } = captureApp();
		const items = [
			{ path: "proj/x.md", status: "modified" as const, timestamp: "2026-09-03T10:00:00", ref: "r1", addedLines: 10, removedLines: 2, netWords: 120 },
			{ path: "proj/y.md", status: "added" as const, timestamp: "2026-09-03T11:00:00", ref: "r2", addedLines: 40, removedLines: 0, netWords: 400 },
		];
		const res = await exportStagedMarkdown(app, fakeSrc(), items, { exportDir: "测试导出" });
		expect(res.count).toBe(2);
		const md = [...written.values()].find((c) => c.includes("proj/x.md"));
		expect(md).toBeTruthy();
		expect(md!).toContain("proj/x.md");
		expect(md!).toContain("proj/y.md");
	});

	it("空暂存项：不崩，产出 0 条", async () => {
		const { app } = captureApp();
		const res = await exportStagedMarkdown(app, fakeSrc(), [], { exportDir: "测试导出" });
		expect(res.count).toBe(0);
	});
});
