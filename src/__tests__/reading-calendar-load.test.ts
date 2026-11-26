/**
 * 读书日历 · 加载链路测试（不依赖真实 Obsidian 运行环境）。
 * 用 Object.create 绕过 ItemView 构造（避免 containerEl 依赖），直接驱动 loadAll 数据管线，
 * 验证：① 带「阅读状态 + 添加时间」的笔记被纳入；② 已读但无添加时间的笔记以「已读日期」兜底进入；
 * ③ 无阅读状态 / 在读无日期的笔记被跳过；④ 正文「阅读到」标记行能解析进度。
 */
import { ReadingCalendarView } from "../views/reading-calendar-view";

function mockApp() {
	const files = [
		{ path: "a.md", basename: "a", extension: "md", stat: { size: 100 } }, // 在读 + 添加时间
		{ path: "b.md", basename: "b", extension: "md", stat: { size: 200 } }, // 无阅读状态 → 跳过
		{ path: "c.md", basename: "c", extension: "md", stat: { size: 50 } }, // 已读但无添加时间 → 用已读日期兜底进入
		{ path: "d.md", basename: "d", extension: "md", stat: { size: 80 } }, // 在读但无添加时间/开始日期 → 跳过
	];
	return {
		vault: {
			getMarkdownFiles: () => files,
			cachedRead: async () => "前文\n📖 阅读到：10（30%）\n后文",
		},
		metadataCache: {
			getFileCache: (file: any) => {
				if (file.path === "a.md")
					return { frontmatter: { "阅读状态": "在读", "添加时间": "2026-08-15 09:30", "计划日期": "2026-09-01" } };
				if (file.path === "b.md") return { frontmatter: {} };
				if (file.path === "c.md")
					return { frontmatter: { "阅读状态": "已读", "已读日期": "2026-08-20" } };
				if (file.path === "d.md")
					return { frontmatter: { "阅读状态": "在读" } }; // 在读但既无添加时间也无开始日期
				return { frontmatter: {} };
			},
		},
	} as any;
}

function makeView(): any {
	// 绕过 ItemView 构造，仅取原型方法 + 手动注入字段
	const v = Object.create(ReadingCalendarView.prototype) as any;
	v.plugin = {} as any;
	v.app = mockApp();
	v.items = [];
	v.closed = false;
	v.loadError = null;
	return v;
}

describe("读书日历 · loadAll 数据管线", () => {
	it("带「阅读状态 + 添加时间」的笔记被纳入", async () => {
		const v = makeView();
		await v.loadAll();
		const a = v.items.find((i: any) => i.file.path === "a.md");
		expect(a).toBeDefined();
		expect(a.status).toBe("在读");
		expect(a.dateKey).toBe("2026-08-15");
		expect(a.timeKey).toBe("09:30");
		expect(a.viaDone).toBe(false);
	});

	it("已读但无添加时间的笔记，用「已读日期」兜底进入（修掉不进日历的缺陷）", async () => {
		const v = makeView();
		await v.loadAll();
		const c = v.items.find((i: any) => i.file.path === "c.md");
		expect(c).toBeDefined();
		expect(c.status).toBe("已读");
		expect(c.viaDone).toBe(true);
		expect(c.dateKey).toBe("2026-08-20"); // 兜底到已读日期
		expect(c.timeKey).toBe("00:00");
		expect(c.hasTime).toBe(false);
		expect(c.done).toBe("2026-08-20");
	});

	it("正文「阅读到」标记行解析出进度 30%", async () => {
		const v = makeView();
		await v.loadAll();
		const a = v.items.find((i: any) => i.file.path === "a.md");
		expect(a.progress).toBe(30);
	});

	it("无阅读状态 / 在读无日期的笔记被跳过（不抛错）", async () => {
		const v = makeView();
		await expect(v.loadAll()).resolves.toBeUndefined();
		expect(v.items.map((i: any) => i.file.path)).not.toContain("b.md");
		expect(v.items.map((i: any) => i.file.path)).not.toContain("d.md");
		// c 现已兜底进入，不在「跳过」之列
		expect(v.items.map((i: any) => i.file.path)).toContain("c.md");
	});
});
