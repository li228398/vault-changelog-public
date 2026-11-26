// 全局默认落箱的拦截判定单测：窄触发的每条边界都要锁死，这是本功能唯一有侵入性的部分。
import {
	computeTargetName,
	decideRoute,
	dirnameOfPath,
	isPlaceholderName,
	looksLikeDailyNote,
	type RouteInput,
} from "../capture-route";

const base: RouteInput = {
	path: "会议.md",
	extension: "md",
	root: "收件箱",
	routeNewFiles: true,
	captureSources: [],
	ignoreFolders: [".obsidian", ".trash", ".repo-dashboard"],
};

const why = (o: Partial<RouteInput>): ReturnType<typeof decideRoute> =>
	decideRoute({ ...base, ...o });

describe("全局落箱 · 拦截判定", () => {
	it("总开关关闭时一律不拦", () => {
		expect(why({ routeNewFiles: false, path: "会议.md" })).toBe("disabled");
	});

	it("非 Markdown（附件 / 画布）不拦", () => {
		expect(why({ extension: "png", path: "图.png" })).toBe("not-markdown");
		expect(why({ extension: "canvas", path: "画布.canvas" })).toBe("not-markdown");
	});

	it("库根目录的 Markdown → 允许搬运（核心诉求）", () => {
		expect(why({ path: "会议.md" })).toBeNull();
	});

	it("已在捕获箱内 → 不拦（防止自搬自的死循环）", () => {
		expect(why({ path: "收件箱/2026/260926.md" })).toBe("already-in-box");
		expect(why({ path: "收件箱/260926.md" })).toBe("already-in-box");
	});

	it("忽略名单（插件私有目录等）→ 不拦", () => {
		expect(why({ path: ".obsidian/x.md" })).toBe("ignored-folder");
		expect(why({ path: ".repo-dashboard/snapshot.md" })).toBe("ignored-folder");
	});

	it("疑似日记名 → 不拦，避免截胡 Daily Notes", () => {
		expect(why({ path: "2026-09-26.md" })).toBe("daily-note");
		expect(why({ path: "2026-9-6 周记.md" })).toBe("daily-note");
	});

	it("非库根的普通子目录 → 不拦（窄触发，不惊扰既有目录习惯）", () => {
		expect(why({ path: "归档/会议.md" })).toBe("not-source");
		expect(why({ path: "项目A/子目录/想法.md" })).toBe("not-source");
	});

	it("不误伤与捕获箱同前缀的目录", () => {
		expect(why({ path: "收件箱备份/笔记.md" })).toBe("not-source");
	});

	it("显式配置的采集源（含子目录）→ 允许搬运", () => {
		expect(why({ path: "草稿/想法.md", captureSources: ["草稿"] })).toBeNull();
		expect(why({ path: "草稿/子/想法.md", captureSources: ["草稿"] })).toBeNull();
		expect(why({ path: "别处/想法.md", captureSources: ["草稿"] })).toBe("not-source");
	});

	it("超级大纲收藏备份快照 → 不搬（防'重建→再搬→-N 副本'死循环）", () => {
		// 该文件在库根、每次收藏变化都会被超级大纲重写；搬进捕获箱会生成数百个 -N 副本
		expect(why({ path: "大纲收藏备份.md", isAutoBackup: true })).toBe("auto-backup");
	});
});

describe("全局落箱 · 路径小工具", () => {
	it("取父目录，库根返回空串", () => {
		expect(dirnameOfPath("a/b/c.md")).toBe("a/b");
		expect(dirnameOfPath("c.md")).toBe("");
	});
});

describe("全局落箱 · 占位名识别", () => {
	it("Obsidian 默认名一律视为占位", () => {
		for (const s of ["Untitled", "untitled 2", "无标题", "未命名", "新建笔记", ""]) {
			expect(isPlaceholderName(s)).toBe(true);
		}
	});
	it("用户起的名字保留", () => {
		for (const s of ["会议纪要", "260926", "周报草稿"]) {
			expect(isPlaceholderName(s)).toBe(false);
		}
	});
});

describe("全局落箱 · 目标命名", () => {
	const now = new Date(2026, 8, 26);

	it("占位名 → 换成日期名", () => {
		expect(
			computeTargetName({
				stem: "Untitled",
				now,
				dateStyle: "YYMMDD",
				sameDayPolicy: "seq",
				existing: new Set(),
			}),
		).toBe("260926.md");
	});

	it("用户已起的名字 → 保留原名", () => {
		expect(
			computeTargetName({
				stem: "会议纪要",
				now,
				dateStyle: "YYMMDD",
				sameDayPolicy: "seq",
				existing: new Set(),
			}),
		).toBe("会议纪要.md");
	});

	it("重名不覆盖，顺延序号", () => {
		expect(
			computeTargetName({
				stem: "会议纪要",
				now,
				dateStyle: "YYMMDD",
				sameDayPolicy: "seq",
				existing: new Set(["会议纪要.md"]),
			}),
		).toBe("会议纪要-2.md");
	});

	it("日期名也已存在时顺延（同日多次新建）", () => {
		expect(
			computeTargetName({
				stem: "无标题",
				now,
				dateStyle: "YYMMDD",
				sameDayPolicy: "seq",
				existing: new Set(["260926.md"]),
			}),
		).toBe("260926-2.md");
	});
});

describe("全局落箱 · 日记名识别", () => {
	it("YYYY-MM-DD 家族视为日记", () => {
		expect(looksLikeDailyNote("2026-09-26")).toBe(true);
		expect(looksLikeDailyNote("2026-9-6")).toBe(true);
	});
	it("纯数字日期名（260926）不算日记，属于捕获箱命名", () => {
		expect(looksLikeDailyNote("260926")).toBe(false);
		expect(looksLikeDailyNote("会议纪要")).toBe(false);
	});
});
