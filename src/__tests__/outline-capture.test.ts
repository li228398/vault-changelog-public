/**
 * @jest-environment jsdom
 */
/**
 * 大纲收录纯函数测试（2026-10-14）。
 * 覆盖：标题解析（frontmatter/代码围栏/闭合 #/层级上限）、去重、候选→条目。
 */
import {
	parseCaptureHeadings,
	parseSections,
	mergeSectionRanges,
	countWordsInRanges,
	headingDate,
	fileBirthDate,
	filterCaptured,
	isAlreadyCaptured,
	candidatesToEntries,
	countCandidates,
	DEFAULT_CAPTURE_MAX_LEVEL,
	type CaptureCandidate,
} from "../core/outline-capture";
import { memoryBaseline, CaptureBaselineStore } from "../core/capture-baseline";
import { EventsStore } from "../events";
import { OutlineCaptureRuntime } from "../outline-capture-runtime";
import { OutlineCaptureModal } from "../ui/outline-capture-modal";
import { filterByHistory, handledKeys } from "../core/outline-capture-history";
import { polyfillDom } from "./_sim-dom";
import { Modal, TFile } from "obsidian";
import { captureDateFor, dateKey } from "../utils/date";

describe("outline-capture · 标题解析", () => {
	it("解析 ATX 标题，默认收到 H3", () => {
		const heads = parseCaptureHeadings(["# 文章甲", "## 小节", "### 要点", "正文"].join("\n"));
		expect(heads.map((h) => h.title)).toEqual(["文章甲", "小节", "要点"]);
		expect(DEFAULT_CAPTURE_MAX_LEVEL).toBe(3);
	});

	it("层级上限可调：maxLevel=2 时 H3 被跳过", () => {
		const heads = parseCaptureHeadings(["# A", "## B", "### C"].join("\n"), 2);
		expect(heads.map((h) => h.title)).toEqual(["A", "B"]);
	});

	it("frontmatter 里的 # 不算标题", () => {
		const text = ["---", "title: 笔记", "tags: [a]", "---", "# 真标题"].join("\n");
		expect(parseCaptureHeadings(text).map((h) => h.title)).toEqual(["真标题"]);
	});

	it("代码围栏里的 # 不算标题", () => {
		const text = ["```md", "# 假标题", "```", "## 真标题"].join("\n");
		expect(parseCaptureHeadings(text).map((h) => h.title)).toEqual(["真标题"]);
	});

	it("行尾闭合 # 去掉；# 后无空格不算标题", () => {
		const heads = parseCaptureHeadings(["## 闭合标题 ##", "#无空格", "##  多空格  "].join("\n"));
		expect(heads.map((h) => h.title)).toEqual(["闭合标题", "多空格"]);
	});

	it("空标题跳过；非标题文本不影响", () => {
		const heads = parseCaptureHeadings(["## ", "普通一行", "> 引用"].join("\n"));
		expect(heads).toEqual([]);
	});
});

describe("outline-capture · 标题自带日期（2026-10-22）", () => {
	it("认严格年月日开头的标题（- / . / 年月日 三种写法）", () => {
		expect(headingDate("2026-10-07 · 联邦")).toBe("2026-10-07");
		expect(headingDate("2026/1/5 周会")).toBe("2026-01-05");
		expect(headingDate("2026.12.31")).toBe("2026-12-31");
		expect(headingDate("2026年10月7日 纪要")).toBe("2026-10-07");
	});

	it("不严格 / 非法日期一律不认（宁可退回收录日）", () => {
		expect(headingDate("阶段 1：扫描")).toBeNull();
		expect(headingDate("10-07 写的东西")).toBeNull(); // 缺年份
		expect(headingDate("2026-02-30")).toBeNull(); // 不存在的日期
		expect(headingDate("1899-01-01")).toBeNull(); // 年份越界
		expect(headingDate("")).toBeNull();
	});

	it("导入的候选同时带 date 与 importDate（两个维度：大纲创建时间 / 文件进库那天）", () => {
		const entries = candidatesToEntries(
			[
				{
					filePath: "a.md",
					date: "2024-05-01", // 老文章自己的创建时间
					importDate: "2026-10-23", // 今天导入
					headings: [{ level: 2, title: "甲" }],
				},
			],
			1,
		);
		expect(entries[0].date).toBe("2024-05-01");
		expect(entries[0].importDate).toBe("2026-10-23");
	});

	it("非导入（粘贴 / 在文档里新写）不写 importDate", () => {
		const entries = candidatesToEntries([{ filePath: "a.md", date: TODAY, headings: [{ level: 2, title: "甲" }] }], 1);
		expect(entries[0].date).toBe(TODAY);
		expect(entries[0].importDate).toBeUndefined();
	});

	it("解析时挂上 date；写入时标题日期优先于候选日期", () => {
		const heads = parseCaptureHeadings("# 2026-10-07 · 联邦\n## 普通小节");
		expect(heads.map((h) => h.date)).toEqual(["2026-10-07", undefined]);
		const entries = candidatesToEntries([{ filePath: "a.md", date: "2026-10-22", headings: heads }], 1);
		expect(entries.map((e) => e.date)).toEqual(["2026-10-07", "2026-10-22"]);
	});
});

describe("outline-capture · 章节字数与区块指纹（2026-10-22）", () => {
	const md = ["# 甲", "导语三个词", "## 甲一", "子节正文若干字", "## 甲二", "又一段"].join("\n");

	it("章节字数 = 这一节（含子节、含标题行）的篇幅，不是标题本身的字数", () => {
		const secs = parseSections(md);
		expect(secs.map((s) => s.title)).toEqual(["甲", "甲一", "甲二"]);
		// 甲 包含它自己的导语 + 两个子节；必须明显大于「甲」这两个字
		const jia = secs[0];
		expect(jia.words).toBeGreaterThan(secs[1].words + secs[2].words);
		expect(jia.words).toBeGreaterThan(10);
	});

	it("区块指纹只看「自己那段」：新增子节不会改掉父节指纹（否则父节会被重复记一条）", () => {
		const before = parseSections("# 甲\n导语\n## 甲一\n子节");
		const after = parseSections("# 甲\n导语\n## 甲一\n子节\n## 甲二\n新加的子节");
		expect(after[0].hash).toBe(before[0].hash); // 父节指纹不变
		expect(after[1].hash).toBe(before[1].hash); // 旧子节也没变
		expect(after[2].hash).not.toBe(before[0].hash); // 新子节是新指纹
	});

	it("指纹忽略行尾空格与空行（格式化插件动这些不算改写）", () => {
		const a = parseSections("# 甲\n正文\n\n\n## 甲一\nx");
		const b = parseSections("# 甲\n正文   \n\n## 甲一\nx");
		expect(b[0].hash).toBe(a[0].hash);
	});

	it("正文怎么改都不影响指纹（2026-10-23 口径：修改不该让日期跳到今天）", () => {
		const a = parseSections("# 甲\n原文");
		const b = parseSections("# 甲\n原文 + 今天抄的一大段");
		expect(b[0].hash).toBe(a[0].hash);
	});

	it("标题改名 → 新指纹（算新的一节，会按新标题收一条）", () => {
		const a = parseSections("# 甲\n原文");
		const b = parseSections("# 甲（修订版）\n原文");
		expect(b[0].hash).not.toBe(a[0].hash);
	});

	it("合计去重：父节吃掉子节，直接相加会重复计，mergeSectionRanges 只留外层", () => {
		const secs = parseSections(md);
		const ranges = mergeSectionRanges(secs.map((s) => ({ line: s.line, end: s.end })));
		expect(ranges).toHaveLength(1); // 三条都被最外层 [line, end) 覆盖
		const lines = md.split(/\r?\n/);
		expect(countWordsInRanges(lines, ranges)).toBe(secs[0].words);
	});
});

describe("outline-capture · 收录日期回填（2026-10-22）", () => {
	it("关着软件写了几天才打开 → 记到文件最后修改那天，而不是打开那天", () => {
		const now = new Date(2026, 9, 22, 9, 0, 0).getTime();
		const threeDaysAgo = new Date(2026, 9, 19, 18, 30, 0).getTime();
		expect(captureDateFor(threeDaysAgo, now)).toBe("2026-10-19");
	});

	it("mtime 是今天 / 未来 / 非法 → 记今天", () => {
		const now = new Date(2026, 9, 22, 9, 0, 0).getTime();
		expect(captureDateFor(new Date(2026, 9, 22, 8, 0, 0).getTime(), now)).toBe("2026-10-22");
		expect(captureDateFor(new Date(2026, 9, 25).getTime(), now)).toBe("2026-10-22");
		expect(captureDateFor(0, now)).toBe("2026-10-22");
		expect(captureDateFor(Number.NaN, now)).toBe("2026-10-22");
	});
});

describe("outline-capture · 文件的创建时间（2026-10-23 用户口径）", () => {
	const file = (ctime: number) =>
		Object.assign(new TFile(), { path: "x.md", extension: "md", stat: { ctime } }) as any;
	const appWith = (fm: Record<string, unknown> | null) =>
		({
			metadataCache: { getFileCache: () => (fm ? { frontmatter: fm } : null) },
		}) as any;

	it("导入的文件带最初创建时间 → 用它（从别的库来的 md 常带 created）", () => {
		const f = file(new Date(2026, 9, 23).getTime()); // 文件系统 ctime = 导入日
		expect(fileBirthDate(appWith({ created: "2024-05-01" }), f)).toBe("2024-05-01");
		expect(fileBirthDate(appWith({ created_at: 1714000000000 }), f)).toBe("2024-04-25");
	});

	it("没有创建时间信息 → 用文件 ctime（新导入的笔记，导入进库那一刻就是它的创建时间）", () => {
		const f = file(new Date(2026, 9, 23, 9, 0).getTime());
		expect(fileBirthDate(appWith(null), f)).toBe("2026-10-23");
		expect(fileBirthDate(appWith({ title: "无关属性" }), f)).toBe("2026-10-23");
	});

	it("frontmatter 的值不合法 → 回落 ctime（不猜、不写一个不存在的日期）", () => {
		const f = file(new Date(2026, 9, 23).getTime());
		expect(fileBirthDate(appWith({ created: "不是日期" }), f)).toBe("2026-10-23");
		expect(fileBirthDate(appWith({ created: "2026-02-30" }), f)).toBe("2026-10-23");
	});
});

describe("outline-capture · 文件基线（2026-10-22）", () => {
	/** 极简内存 adapter：只实现 baseline 用到的 exists / read / write。 */
	function memAdapter() {
		const files = new Map<string, string>();
		return {
			exists: async (p: string) => files.has(p),
			read: async (p: string) => files.get(p) ?? "",
			write: async (p: string, data: string) => {
				files.set(p, data);
			},
			_raw: files,
		};
	}

	it("set/get 落盘可回读；prune 清掉已不存在的路径；rename 搬键", async () => {
		const adapter = memAdapter();
		const a = new CaptureBaselineStore(adapter as never, ".repo-dashboard");
		expect(await a.get("a.md")).toBeNull();
		await a.set("a.md", { mtime: 111, blocks: ["aaaaaaa", "bbbbbbb"] });
		await a.set("b.md", { mtime: 222, blocks: [] });
		expect(await a.get("a.md")).toEqual({ mtime: 111, blocks: ["aaaaaaa", "bbbbbbb"] });
		expect(await a.size()).toBe(2);

		// 换一个实例（模拟重启）——必须还能读回
		const b = new CaptureBaselineStore(adapter as never, ".repo-dashboard");
		expect((await b.get("b.md"))?.mtime).toBe(222);

		await b.rename("a.md", "sub/a2.md");
		expect(await b.get("a.md")).toBeNull();
		expect((await b.get("sub/a2.md"))?.blocks).toEqual(["aaaaaaa", "bbbbbbb"]);

		await b.prune(new Set(["sub/a2.md"]));
		expect(await b.size()).toBe(1);
		expect(await b.get("b.md")).toBeNull();
	});

	it("脏数据 / 旧版本不影响使用（整条丢弃 → 按「首次见到」重新登记）", async () => {
		const adapter = memAdapter();
		await adapter.write(
			".repo-dashboard/outline-capture-baseline.json",
			JSON.stringify({
				version: 2,
				files: { "x.md": 5, "y.md": { mtime: 7, blocks: ["ttttttt"] }, "z.md": { blocks: "oops" } },
			}),
		);
		const s = new CaptureBaselineStore(adapter as never, ".repo-dashboard");
		expect(await s.get("x.md")).toBeNull(); // 整条丢弃 → 按"首次见到"再登记
		expect((await s.get("y.md"))?.blocks).toEqual(["ttttttt"]);
		expect((await s.get("z.md"))?.blocks).toEqual([]);

		// v1（标题数组）格式不再解释 → 空基线（宁可全部重新登记一次，也不灌库）
		await adapter.write(
			".repo-dashboard/outline-capture-baseline.json",
			JSON.stringify({ version: 1, files: { "old.md": { mtime: 1, titles: ["A"] } } }),
		);
		const v1 = new CaptureBaselineStore(adapter as never, ".repo-dashboard");
		expect(await v1.get("old.md")).toBeNull();
	});
});

describe("outline-capture · 去重", () => {
	const existing = [{ paths: ["a.md"], note: "已收录的标题" }];

	it("同文件 + 同标题 → 已收录", () => {
		expect(isAlreadyCaptured(existing, "a.md", "已收录的标题")).toBe(true);
		expect(isAlreadyCaptured(existing, "b.md", "已收录的标题")).toBe(false);
		expect(isAlreadyCaptured(existing, "a.md", "别的标题")).toBe(false);
	});

	it("filterCaptured 只留未收录的", () => {
		const heads = [
			{ level: 1, title: "已收录的标题" },
			{ level: 1, title: "新标题" },
		];
		expect(filterCaptured(existing, "a.md", heads).map((h) => h.title)).toEqual(["新标题"]);
	});
});

describe("outline-capture · 候选 → 条目", () => {
	it("一条标题 = 一条条目，日期统一，id 唯一", () => {
		const cands: CaptureCandidate[] = [
			{
				filePath: "导入/笔记A.md",
				date: "2026-10-14",
				headings: [
					{ level: 1, title: "文章一" },
					{ level: 2, title: "文章二" },
				],
			},
			{ filePath: "导入/笔记B.md", date: "2026-10-14", headings: [{ level: 1, title: "文章三" }] },
		];
		const entries = candidatesToEntries(cands, 12345);
		expect(entries).toHaveLength(3);
		expect(entries.map((e) => e.note)).toEqual(["文章一", "文章二", "文章三"]);
		expect(entries.every((e) => e.date === "2026-10-14")).toBe(true);
		expect(entries.every((e) => e.paths.length === 1)).toBe(true);
		expect(entries.every((e) => e.type === "custom" && e.source === "manual")).toBe(true);
		expect(new Set(entries.map((e) => e.id)).size).toBe(3);
		expect(entries.every((e) => e.createdAt === 12345)).toBe(true);
	});

	it("countCandidates 汇总所有标题数", () => {
		const cands: CaptureCandidate[] = [
			{ filePath: "x.md", date: "2026-10-14", headings: [{ level: 1, title: "a" }, { level: 1, title: "b" }] },
			{ filePath: "y.md", date: "2026-10-14", headings: [{ level: 1, title: "c" }] },
		];
		expect(countCandidates(cands)).toBe(3);
	});
});


/** 内存版 EventsStore（结构对上即可，运行时只用 load/add/remove）。 */
function memEvents(initial: any[] = []) {
	let store = [...initial];
	return {
		load: async () => [...store],
		add: async (e: any) => {
			store.push(e);
		},
		remove: async (id: string) => {
			store = store.filter((x) => x.id !== id);
		},
		// 2026-10-31：改名合并会原地 update，不再新增
		update: async (id: string, patch: any) => {
			const i = store.findIndex((x) => x.id === id);
			if (i >= 0) store[i] = { ...store[i], ...patch };
		},
		_all: () => store,
	};
}

/**
 * 内存版处理历史存储（运行时只用 load / record / revoke）。
 * 传入 initial 可模拟「这条我之前拒绝过 / 收过」→ 用来验证不再重复弹。
 */
function memHistory(initial: any[] = []) {
	let store = [...initial];
	return {
		load: async () => [...store],
		record: async (items: any[]) => {
			store.push(...items);
		},
		revoke: async (it: any) => {
			const i = store.findIndex((x) => x.file === it.file && x.title === it.title && x.decision === it.decision && x.at === it.at);
			if (i < 0) return null;
			return store.splice(i, 1)[0];
		},
		_all: () => store,
	};
}

/** 极简 app：只需 vault.cachedRead / vault.getMarkdownFiles。 */
function memApp(files: Record<string, string> = {}) {
	return {
		vault: {
			cachedRead: async (f: any) => files[f.path] ?? "",
			getMarkdownFiles: () =>
				Object.keys(files).map((path) =>
					Object.assign(new TFile(), { path, extension: "md", stat: { ctime: Date.now() } }),
				),
		},
	};
}

const TODAY = dateKey(new Date());

/** 造一次粘贴并直接驱动运行时（onPaste 的第一个参数是 ClipboardEvent）。 */
function pasteTo(rt: OutlineCaptureRuntime, text: string, path = "导入/笔记.md"): void {
	const evt = { clipboardData: { getData: () => text } } as any;
	const view = { file: { path } } as any;
	rt.onPaste(evt, {} as any, view);
}

/**
 * 排空微任务。⚠️ 只能用 Promise.resolve 不能用 setTimeout：
 * create 用例开了 jest 假定时器，setTimeout 永远不会 resolve（会 5s 超时）。
 * 运行时的 await 链全是微任务（cachedRead / events.load / events.add），足够。
 */
const flush = async (): Promise<void> => {
	for (let i = 0; i < 25; i++) await Promise.resolve();
};

describe("outline-capture · 运行时", () => {
	it("粘贴含标题的文本 → 静默按标题收录，日期=当天", async () => {
		const ev = memEvents();
		const rt = new OutlineCaptureRuntime(memApp() as any, ev as any, memHistory() as any, () => ({
			outlineCapturePasteMode: "silent",
		}));
		pasteTo(rt, "# 文章一\n## 文章二\n正文");
		await flush();
		const all = ev._all();
		expect(all).toHaveLength(2);
		expect(all.map((e: any) => e.note)).toEqual(["文章一", "文章二"]);
		expect(all.every((e: any) => e.date === TODAY)).toBe(true);
		expect(all.every((e: any) => e.paths[0] === "导入/笔记.md")).toBe(true);
		expect(all.every((e: any) => e.type === "custom" && e.source === "manual")).toBe(true);
	});

	it("同一标题重复粘贴 → 去重，不重复收录", async () => {
		const ev = memEvents();
		const rt = new OutlineCaptureRuntime(memApp() as any, ev as any, memHistory() as any, () => ({}));
		pasteTo(rt, "# 文章一", "a.md");
		await flush();
		pasteTo(rt, "# 文章一", "a.md");
		await flush();
		expect(ev._all()).toHaveLength(1);
	});

	it("同标题但不同文件 → 各收各的", async () => {
		const ev = memEvents();
		const rt = new OutlineCaptureRuntime(memApp() as any, ev as any, memHistory() as any, () => ({}));
		pasteTo(rt, "# 文章一", "a.md");
		await flush();
		pasteTo(rt, "# 文章一", "b.md");
		await flush();
		expect(ev._all()).toHaveLength(2);
	});

	it("粘贴文本里没有标题 → 完全不动作", async () => {
		const ev = memEvents();
		const rt = new OutlineCaptureRuntime(memApp() as any, ev as any, memHistory() as any, () => ({}));
		pasteTo(rt, "只是一段普通文字，没有标题", "a.md");
		await flush();
		expect(ev._all()).toHaveLength(0);
	});

	it("粘贴收录=off 时不动作", async () => {
		const ev = memEvents();
		const rt = new OutlineCaptureRuntime(memApp() as any, ev as any, memHistory() as any, () => ({
			outlineCapturePasteMode: "off",
		}));
		pasteTo(rt, "# 文章一", "a.md");
		await flush();
		expect(ev._all()).toHaveLength(0);
	});

	it("总开关关掉时粘贴也不动作", async () => {
		const ev = memEvents();
		const rt = new OutlineCaptureRuntime(memApp() as any, ev as any, memHistory() as any, () => ({
			outlineCaptureEnabled: false,
		}));
		pasteTo(rt, "# 文章一", "a.md");
		await flush();
		expect(ev._all()).toHaveLength(0);
	});

	it("标题层级设置生效：maxLevel=2 时 H3 不收", async () => {
		const ev = memEvents();
		const rt = new OutlineCaptureRuntime(memApp() as any, ev as any, memHistory() as any, () => ({
			outlineCaptureMaxLevel: 2,
		}));
		pasteTo(rt, "# 甲\n## 乙\n### 丙", "a.md");
		await flush();
		expect(ev._all().map((e: any) => e.note)).toEqual(["甲", "乙"]);
	});

	it("粘贴收录=confirm → 弹预览框、不直接写入（用户还没确认）", async () => {
		const ev = memEvents();
		const rt = new OutlineCaptureRuntime(memApp() as any, ev as any, memHistory() as any, () => ({
			outlineCapturePasteMode: "confirm",
		}));
		const spy = jest.spyOn(Modal.prototype, "open");
		pasteTo(rt, "# 文章一", "a.md");
		await flush();
		expect(spy).toHaveBeenCalled();
		expect(ev._all()).toHaveLength(0);
		spy.mockRestore();
	});

	it("撤销上次收录：静默写入的条目被移除", async () => {
		const ev = memEvents();
		const rt = new OutlineCaptureRuntime(memApp() as any, ev as any, memHistory() as any, () => ({}));
		pasteTo(rt, "# 甲\n# 乙", "a.md");
		await flush();
		expect(ev._all()).toHaveLength(2);
		await rt.undoLast();
		expect(ev._all()).toHaveLength(0);
	});

	it("新建文件（create）：非 md 忽略；md 聚合防抖后弹预览框（未确认不写入）", async () => {
		jest.useFakeTimers();
		try {
			const ev = memEvents();
			const rt = new OutlineCaptureRuntime(
				memApp({ "导入/新笔记.md": "# 文章甲\n## 文章乙" }) as any,
				ev as any,
				memHistory() as any,
				() => ({}),
			);
			const spy = jest.spyOn(Modal.prototype, "open");
			rt.onFileCreate(Object.assign(new TFile(), { path: "x.txt", extension: "txt" }) as any);
			rt.onFileCreate(
				Object.assign(new TFile(), {
					path: "导入/新笔记.md",
					extension: "md",
					stat: { ctime: Date.now() },
				}) as any,
			);
			jest.advanceTimersByTime(5000);
			await flush();
			expect(spy).toHaveBeenCalledTimes(1);
			expect(ev._all()).toHaveLength(0); // 还没确认，不该写入
			spy.mockRestore();
		} finally {
			jest.useRealTimers();
		}
	});

	it("新建文件里已全部收录过 → 不弹框（不打扰）", async () => {
		jest.useFakeTimers();
		try {
			const ev = memEvents([{ id: "x", date: TODAY, paths: ["导入/新笔记.md"], note: "文章甲" }]);
			const rt = new OutlineCaptureRuntime(
				memApp({ "导入/新笔记.md": "# 文章甲" }) as any,
				ev as any,
				memHistory() as any,
				() => ({}),
			);
			const spy = jest.spyOn(Modal.prototype, "open");
			rt.onFileCreate(
				Object.assign(new TFile(), {
					path: "导入/新笔记.md",
					extension: "md",
					stat: { ctime: Date.now() },
				}) as any,
			);
			jest.advanceTimersByTime(5000);
			await flush();
			expect(spy).not.toHaveBeenCalled();
			spy.mockRestore();
		} finally {
			jest.useRealTimers();
		}
	});

	it("手动兜底：某天没有导入的文档 → 只提示不弹框", async () => {
		const ev = memEvents();
		const rt = new OutlineCaptureRuntime(memApp() as any, ev as any, memHistory() as any, () => ({}));
		const spy = jest.spyOn(Modal.prototype, "open");
		await rt.captureImportedOn("1999-01-01");
		expect(spy).not.toHaveBeenCalled();
		spy.mockRestore();
	});

	it("手动兜底：今天导入的文档 → 弹预览框（含其标题）", async () => {
		const ev = memEvents();
		const rt = new OutlineCaptureRuntime(
			memApp({ "导入/今天.md": "# 今日文章" }) as any,
			ev as any,
			memHistory() as any,
			() => ({}),
		);
		const spy = jest.spyOn(Modal.prototype, "open");
		await rt.captureImportedOn(TODAY);
		expect(spy).toHaveBeenCalledTimes(1);
		expect(ev._all()).toHaveLength(0);
		spy.mockRestore();
	});

	it("编辑文档时补收：只收「当前真正新增」的标题，已是增量的不是全量", async () => {
		jest.useFakeTimers();
		try {
			const ev = memEvents();
			// 文档当前有 A B C D E 五个标题
			const rt = new OutlineCaptureRuntime(
				memApp({ "笔记.md": "# A\n# B\n# C\n# D\n# E" }) as any,
				ev as any,
				memHistory() as any,
				() => ({}),
				// 2026-10-22 起「第一次见到的文件只登记基线、不产生条目」，
				// 这里要测的是增量收录，故把该文件的基线预置为「空标题集」（= 已知文件，尚无任何已收标题）
				memoryBaseline({ "笔记.md": [] }),
			);
			const f = Object.assign(new TFile(), { path: "笔记.md", extension: "md", stat: { ctime: Date.now() } }) as any;
			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			// 五个都没处理过 → 整批作为新增静默收录（增量：只收没见过的）
			expect(ev._all().map((e: any) => e.note).sort()).toEqual(["A", "B", "C", "D", "E"]);
		} finally {
			jest.useRealTimers();
		}
	});

	it("编辑文档时补收：已收过/已拒绝过的标题不再重复收（已收录的 A、已拒绝的 C 不重复）", async () => {
		jest.useFakeTimers();
		try {
			// A 之前已接受（在 events），C 之前已拒绝（在处理历史）
			const ev = memEvents([{ id: "x", date: TODAY, paths: ["笔记.md"], note: "A" }]);
			const hist = memHistory([{ file: "笔记.md", title: "C", decision: "rejected", at: 1 }]);
			const rt = new OutlineCaptureRuntime(
				memApp({ "笔记.md": "# A\n# B\n# C\n# D\n# E" }) as any,
				ev as any,
				hist as any,
				() => ({}),
				memoryBaseline({ "笔记.md": [] }),
			);
			const f = Object.assign(new TFile(), { path: "笔记.md", extension: "md", stat: { ctime: Date.now() } }) as any;
			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			// 终态：预置已收的 A 仍在；B/D/E 作为真正新增被收；已拒绝的 C 不再出现；A 不重复
			const notes = ev._all().map((e: any) => e.note);
			expect(notes.sort()).toEqual(["A", "B", "D", "E"]);
			expect(notes.filter((n: string) => n === "A")).toHaveLength(1); // A 未被重复收录
			expect(notes).not.toContain("C");
		} finally {
			jest.useRealTimers();
		}
	});

	it("基线（2026-10-22）：第一次见到的旧文件只登记标题、不产生条目；之后新增的才收", async () => {
		jest.useFakeTimers();
		try {
			const ev = memEvents();
			const baseline = memoryBaseline(); // 空 = 换机/整库拷贝后，这台设备从没见过这些文件
			let text = "# A\n# B\n# C";
			const app = {
				vault: {
					cachedRead: async () => text,
					// 库还没索引好 → prune 必须被跳过，否则刚登记的基线会被清掉
					getMarkdownFiles: () => [] as any[],
				},
			} as any;
			const rt = new OutlineCaptureRuntime(app, ev as any, memHistory() as any, () => ({}), baseline);
			const f = Object.assign(new TFile(), {
				path: "旧笔记.md",
				extension: "md",
				stat: { ctime: Date.now() - 30 * 86400000, mtime: Date.now() - 86400000 },
			}) as any;

			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all()).toHaveLength(0); // 关键：一条都不收
			expect((await baseline.get("旧笔记.md"))?.blocks).toHaveLength(3); // 但登记了三节的指纹

			// 之后真的新增了一节 → 只收这一条
			text = "# A\n# B\n# C\n## 今天新写的一节";
			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all().map((e: any) => e.note)).toEqual(["今天新写的一节"]);

			// 再改一次（无新增）→ 不重复收
			text = "# A\n# B\n# C\n## 今天新写的一节\n正文改动";
			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all()).toHaveLength(1);
		} finally {
			jest.useRealTimers();
		}
	});

	it("口径（2026-10-23）：只改已有标题的正文 → **不**再记一条（日期不该跳到今天）", async () => {
		jest.useFakeTimers();
		try {
			const ev = memEvents([{ id: "x", date: "2026-10-20", paths: ["笔记.md"], note: "甲" }]);
			let text = "# 甲\n旧内容\n# 乙\n内容";
			const baseline = memoryBaseline({ "笔记.md": parseSections(text).map((s) => s.hash) });
			const app = { vault: { cachedRead: async () => text, getMarkdownFiles: () => [] } } as any;
			const rt = new OutlineCaptureRuntime(app, ev as any, memHistory() as any, () => ({}), baseline);
			const f = Object.assign(new TFile(), { path: "笔记.md", extension: "md", stat: { mtime: Date.now() } }) as any;

			// 标题没变，往「甲」下面抄了一大段 → 按用户口径这不算"新写了一节"，不收
			text = "# 甲\n旧内容\n今天抄的一大段\n# 乙\n内容";
			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all()).toHaveLength(1);
			expect(ev._all()[0].date).toBe("2026-10-20"); // 原条目的日期不能被刷新
		} finally {
			jest.useRealTimers();
		}
	});

	it("口径（2026-10-23）：新增一个标题 → 才记一条，日期是它被写下的那天", async () => {
		jest.useFakeTimers();
		try {
			const ev = memEvents([{ id: "x", date: "2026-10-20", paths: ["笔记.md"], note: "甲" }]);
			let text = "# 甲\n旧内容";
			const baseline = memoryBaseline({ "笔记.md": parseSections(text).map((s) => s.hash) });
			const app = { vault: { cachedRead: async () => text, getMarkdownFiles: () => [] } } as any;
			const rt = new OutlineCaptureRuntime(app, ev as any, memHistory() as any, () => ({}), baseline);
			const f = Object.assign(new TFile(), { path: "笔记.md", extension: "md", stat: { mtime: Date.now() } }) as any;

			text = "# 甲\n旧内容\n# 乙\n今天新起的一节";
			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all().map((e: any) => e.note)).toEqual(["甲", "乙"]);
			expect(ev._all()[1].date).toBe(TODAY);
		} finally {
			jest.useRealTimers();
		}
	});

	it("编辑文档补收：导入预览框进行中（popupPaths）时不抢跑静默收录", async () => {
		// 模拟「文件已 import 弹框、用户还没决定」期间发生 modify：应完全不静默写入
		const ev = memEvents();
		const hist = memHistory();
		const rt: any = new OutlineCaptureRuntime(memApp() as any, ev as any, hist as any, () => ({}));
		rt.popupPaths.add("笔记.md"); // 正在弹框
		const f = Object.assign(new TFile(), { path: "笔记.md", extension: "md", stat: { ctime: Date.now() } }) as any;
		rt.onFileModify(f);
		await flush();
		expect(ev._all()).toHaveLength(0);
	});

	it("跳过「超级大纲」收藏备份快照：手动兜底不弹框、不收录", async () => {
		// 备份快照（含用户复制出的 -2/-3/-4 副本）带 outline-bookmark-backup 标记
		const backup = "---\noutline-bookmark-backup: true\n---\n\n# 大纲收藏备份\n## 测试1";
		const ev = memEvents();
		const rt = new OutlineCaptureRuntime(
			memApp({ "收件箱/2026/大纲收藏备份-4.md": backup }) as any,
			ev as any,
			memHistory() as any,
			() => ({}),
		);
		const spy = jest.spyOn(Modal.prototype, "open");
		await rt.captureImportedOn(TODAY);
		expect(spy).not.toHaveBeenCalled();
		expect(ev._all()).toHaveLength(0);
		spy.mockRestore();
	});

	it("编辑文档补收：收藏备份快照被重写也不触发静默收录", async () => {
		jest.useFakeTimers();
		try {
			const backup = "---\noutline-bookmark-backup: true\n---\n\n# 大纲收藏备份\n## 测试1";
			const ev = memEvents();
			const rt = new OutlineCaptureRuntime(
				memApp({ "收件箱/2026/大纲收藏备份.md": backup }) as any,
				ev as any,
				memHistory() as any,
				() => ({}),
			);
			const f = Object.assign(new TFile(), {
				path: "收件箱/2026/大纲收藏备份.md",
				extension: "md",
				stat: { ctime: Date.now() },
			}) as any;
			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all()).toHaveLength(0);
		} finally {
			jest.useRealTimers();
		}
	});
});

describe("outline-capture · 改名合并（2026-10-31 用户拍板 2 分钟）", () => {
	/** 造一个「已登记基线、正文可改」的运行时（正文用 {value} 包一层，方便模拟改名）。 */
	function makeRt(text: { value: string }, ev: any, settings: any = {}): OutlineCaptureRuntime {
		const app = { vault: { cachedRead: async () => text.value, getMarkdownFiles: () => [] } } as any;
		return new OutlineCaptureRuntime(
			app,
			ev as any,
			memHistory() as any,
			() => settings,
			// 基线预置为空标题集 = 已知文件、尚无已收标题（否则「第一次见到只登记不收」会挡住）
			memoryBaseline({ "笔记.md": [] }),
		);
	}
	const touch = (): any =>
		Object.assign(new TFile(), { path: "笔记.md", extension: "md", stat: { mtime: Date.now() } }) as any;

	it("打错字 → 2 分钟内连改两次，只留一条且是最后的名字（11 秒 3 条的血案）", async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date(2026, 9, 31, 10, 0, 0));
		try {
			const ev = memEvents();
			const text = { value: "# guidang" };
			const rt = makeRt(text, ev);
			const f = touch();

			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all().map((e: any) => e.note)).toEqual(["guidang"]);

			text.value = "# 归档";
			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all()).toHaveLength(1);
			expect(ev._all()[0].note).toBe("归档");

			text.value = "# 未归档";
			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all()).toHaveLength(1);
			expect(ev._all()[0].note).toBe("未归档");
			// 日期 / id 不许被改名带着漂：仍属于「这一节产生的那天」（= setSystemTime 那天）
			expect(ev._all()[0].date).toBe("2026-10-31");
		} finally {
			jest.useRealTimers();
		}
	});

	it("超过 2 分钟再改名 → 按真实改动留两条（历史不丢）", async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date(2026, 9, 31, 10, 0, 0));
		try {
			const ev = memEvents();
			const text = { value: "# 旧名字" };
			const rt = makeRt(text, ev);
			const f = touch();

			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all()).toHaveLength(1);

			jest.advanceTimersByTime(3 * 60 * 1000); // 3 分钟后
			text.value = "# 新名字";
			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all().map((e: any) => e.note)).toEqual(["旧名字", "新名字"]);
		} finally {
			jest.useRealTimers();
		}
	});

	it("旧标题还在正文里 → 不合并（那是真的另一节）", async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date(2026, 9, 31, 10, 0, 0));
		try {
			const ev = memEvents();
			const text = { value: "# 甲" };
			const rt = makeRt(text, ev);
			const f = touch();

			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all()).toHaveLength(1);

			text.value = "# 甲\n# 乙"; // 甲 还在 → 乙 是新增
			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all().map((e: any) => e.note).sort()).toEqual(["乙", "甲"]);
		} finally {
			jest.useRealTimers();
		}
	});

	it("设置项：窗口设成 0（关闭）→ 每次改名都新增，不再覆盖", async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date(2026, 9, 31, 10, 0, 0));
		try {
			const ev = memEvents();
			const text = { value: "# 旧" };
			const rt = makeRt(text, ev, { outlineCaptureRenameMergeSec: 0 });
			const f = touch();

			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all()).toHaveLength(1);

			text.value = "# 新";
			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all().map((e: any) => e.note)).toEqual(["旧", "新"]);
		} finally {
			jest.useRealTimers();
		}
	});

	it("设置项：窗口改成 10 分钟 → 3 分钟后改名仍算同一条（不再是写死的 2 分钟）", async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date(2026, 9, 31, 10, 0, 0));
		try {
			const ev = memEvents();
			const text = { value: "# 旧" };
			const rt = makeRt(text, ev, { outlineCaptureRenameMergeSec: 600 });
			const f = touch();

			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all()).toHaveLength(1);

			jest.advanceTimersByTime(3 * 60 * 1000);
			text.value = "# 新";
			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all()).toHaveLength(1);
			expect(ev._all()[0].note).toBe("新");
		} finally {
			jest.useRealTimers();
		}
	});

	it("一次编辑冒出多个新标题 → 不合并（真实批量新增）", async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date(2026, 9, 31, 10, 0, 0));
		try {
			const ev = memEvents();
			const text = { value: "# 草稿" };
			const rt = makeRt(text, ev);
			const f = touch();

			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all()).toHaveLength(1);

			text.value = "# 一\n# 二"; // 两个新标题同时出现
			rt.onFileModify(f);
			jest.advanceTimersByTime(1600);
			await flush();
			expect(ev._all()).toHaveLength(3);
		} finally {
			jest.useRealTimers();
		}
	});
});

describe("events · 文件改名迁移（2026-10-22）", () => {
	/** EventsStore 用到的 adapter 子集：exists / read / write / mkdir / stat。 */
	function memAdapter() {
		const files = new Map<string, string>();
		return {
			files,
			exists: async (p: string) => files.has(p),
			read: async (p: string) => files.get(p) ?? "",
			write: async (p: string, d: string) => {
				files.set(p, d);
			},
			mkdir: async () => {},
			stat: async (p: string) => {
				const body = files.get(p);
				if (body === undefined) return null;
				return { mtime: body.length + 1, size: body.length, ctime: 0, type: "file" };
			},
		};
	}

	it("改名 → 命中条目的 paths 跟着换；没命中不写盘", async () => {
		const adapter = memAdapter();
		const store = new EventsStore(adapter as never, ".repo-dashboard");
		await store.add({
			id: "1",
			date: "2026-10-22",
			paths: ["旧/笔记.md"],
			note: "甲",
			type: "custom",
			source: "manual",
			createdAt: 1,
		} as never);
		await store.add({
			id: "2",
			date: "2026-10-22",
			paths: ["别的.md"],
			note: "乙",
			type: "custom",
			source: "manual",
			createdAt: 2,
		} as never);

		expect(await store.renamePath("旧/笔记.md", "新/笔记.md")).toBe(1);
		const all = await store.load();
		expect(all.find((e) => e.id === "1")?.paths).toEqual(["新/笔记.md"]);
		expect(all.find((e) => e.id === "2")?.paths).toEqual(["别的.md"]);

		const before = adapter.files.get(".repo-dashboard/events.json") ?? "";
		expect(await store.renamePath("不存在.md", "x.md")).toBe(0);
		expect(adapter.files.get(".repo-dashboard/events.json")).toBe(before);
	});
});

describe("outline-capture · 增量去重（组合 filterCaptured + 处理历史）", () => {
	it("已接受 A、已拒绝 C → 同一文档再扫只留 B/D/E（不是全量重弹）", () => {
		const existing = [{ id: "x", date: TODAY, paths: ["f.md"], note: "A" }]; // A 已收录
		const hist = [{ file: "f.md", title: "C", decision: "rejected", at: 1 }]; // C 已拒绝
		const current = parseCaptureHeadings("# A\n# B\n# C\n# D\n# E", 3);
		// 第一步：剔除已收录（events）
		const afterEvents = filterCaptured(existing, "f.md", current);
		// 第二步：剔除已拒绝（处理历史）—— 这就是「不再重复弹」的实现点
		const fresh = filterByHistory([{ filePath: "f.md", date: TODAY, headings: afterEvents }], handledKeys(hist));
		expect(fresh[0].headings.map((h: any) => h.title).sort()).toEqual(["B", "D", "E"]);
	});
});


/** 构造预览框并补齐 Obsidian Modal 注入的运行时字段，再调 onOpen。 */
async function openCaptureModal(
	cands: any[],
	onDone: (r: any) => void,
	opts?: any,
): Promise<HTMLElement> {
	const m: any = new OutlineCaptureModal({} as any, cands, "2026-10-15", onDone, opts);
	const content = document.createElement("div");
	m.contentEl = content;
	m.modalEl = document.createElement("div");
	m.titleEl = document.createElement("div");
	m.close = () => {};
	m.open = () => {};
	m.onOpen();
	return content;
}

const findBtn = (content: HTMLElement, label: string): HTMLButtonElement => {
	const btn = Array.from(content.querySelectorAll<HTMLButtonElement>("button")).find(
		(b) => b.textContent === label,
	);
	if (!btn) throw new Error(`找不到按钮：${label}`);
	return btn;
};

describe("outline-capture · 预览框交互", () => {
	beforeAll(() => {
		// jsdom 原生没有 Obsidian 注入到 HTMLElement 原型上的 createDiv / empty / setText 等方法
		polyfillDom();
	});

	it("点「取消」= 全部记为拒绝（不再重复弹）", async () => {
		const cands = [
			{
				filePath: "收件箱/笔记.md",
				date: "2026-10-15",
				headings: [
					{ level: 1, title: "标题甲" },
					{ level: 2, title: "标题乙" },
				],
			},
		];
		let done: any = null;
		const content = await openCaptureModal(cands, (r: any) => (done = r));
		findBtn(content, "取消").click();
		expect(done).not.toBeNull();
		expect(done.selected).toHaveLength(0);
		expect(done.rejected).toHaveLength(1);
		expect(done.rejected[0].headings.map((h: any) => h.title)).toEqual(["标题甲", "标题乙"]);
	});

	it("点「收录勾选项」= 全部记为接受", async () => {
		const cands = [
			{ filePath: "收件箱/笔记.md", date: "2026-10-15", headings: [{ level: 1, title: "标题甲" }] },
		];
		let done: any = null;
		const content = await openCaptureModal(cands, (r: any) => (done = r));
		findBtn(content, "收录勾选项").click();
		expect(done.selected).toHaveLength(1);
		expect(done.rejected).toHaveLength(0);
		expect(done.selected[0].headings[0].title).toBe("标题甲");
	});

	it("取消勾选部分标题后点「收录勾选项」= 勾选的收下、其余拒绝", async () => {
		const cands = [
			{
				filePath: "收件箱/笔记.md",
				date: "2026-10-15",
				headings: [
					{ level: 1, title: "标题甲" },
					{ level: 2, title: "标题乙" },
				],
			},
		];
		let done: any = null;
		const content = await openCaptureModal(cands, (r: any) => (done = r));
		// 取消第一个标题的勾选（按出现顺序第一个 .vc-cap-head input）
		const firstHeadCb = content.querySelector<HTMLInputElement>(".vc-cap-head input")!;
		firstHeadCb.checked = false;
		firstHeadCb.dispatchEvent(new Event("change"));
		findBtn(content, "收录勾选项").click();
		expect(done.selected[0].headings.map((h: any) => h.title)).toEqual(["标题乙"]);
		expect(done.rejected[0].headings.map((h: any) => h.title)).toEqual(["标题甲"]);
	});
});

