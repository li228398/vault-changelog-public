/** @jest-environment jsdom */
/**
 * 高级搜索视图 · 模块一（布尔构建器）：分词标签 / 赋逻辑 / 条件行 / 实时翻译
 * ------------------------------------------------------------------
 * 断言的「结构契约」：
 *   · 输入 → 常驻标签区出现分词标签；条件行与标签一一对应
 *   · 点标签 → 动作条（设为且 / 设为或 / 设为非）；赋逻辑后标签变色 + 翻译行更新
 *   · 多选相邻标签 →「合并为词组」（🔒 短语），翻译行出现「短语」
 *   · 表达式真正参与匹配（NOT 生效）
 */

import { AiSearchView } from "../views/ai-search-view";
import { polyfillDom } from "./_sim-dom";
import { swallow } from '../core/swallow'

polyfillDom();

function mkFiles(n = 4) {
	return Array.from({ length: n }, (_, i) => ({
		path: `书架/层0/note-${i}.md`,
		basename: `note-${i}`,
		extension: "md",
		name: `note-${i}.md`,
		parent: { path: "书架/层0" },
		stat: { mtime: Date.now() - i * 86400000, ctime: 0, size: 100 },
		__fm: { 阅读状态: "未读", 评分: 1, 阅读进度: 0 },
		__text: `正文 ${i} 联邦制 实践`,
	}));
}

function mockApp(files: any[]) {
	return {
		vault: {
			getMarkdownFiles: () => files,
			getAbstractFileByPath: (p: string) => files.find((f) => f.path === p) ?? null,
			cachedRead: async (f: any) => f?.__text ?? "",
			adapter: { exists: async () => false, read: async () => "", write: async () => {}, mkdir: async () => {} },
		},
		workspace: {
			getLeaf: () => ({ openFile: async () => {} }),
			iterateAllLeaves: () => {},
			setActiveLeaf: () => {},
			detachLeavesOfType: () => {},
		},
		metadataCache: { getFileCache: (f: any) => ({ frontmatter: f?.__fm ?? {} }) },
		fileManager: { processFrontMatter: async () => {} },
	} as any;
}

const opened: any[] = [];
afterEach(() => {
	while (opened.length) {
		const v = opened.pop();
		try {
			v?.onClose?.();
		} catch (e) {
		  /* 只关心清监听器 */
		  swallow('__tests__/ai-search-builder.test:silent', e)
		}
	}
});

async function openView(patch: any = {}): Promise<{ view: any; container: HTMLElement }> {
	const files = mkFiles();
	const app = mockApp(files);
	const plugin = {
		app,
		settings: { savedSearches: [], favoriteNotes: [], searchHistory: [], ignoreFolders: [".obsidian"], ...patch },
		saveSettings: async () => {},
	} as any;
	const view = new AiSearchView({} as any, plugin);
	(view as any).app = app;
	const container = document.createElement("div");
	const header = document.createElement("div");
	header.className = "view-header";
	const content = document.createElement("div");
	content.className = "view-content";
	container.appendChild(header);
	container.appendChild(content);
	(view as any).containerEl = container;
	(view as any).contentEl = content;
	(view as any).registerEvent = () => {};
	opened.push(view);
	await view.onOpen();
	await new Promise((r) => setTimeout(r, 30));
	return { view, container };
}

/** 模拟用户输入（输入框事件链：query 赋值 + 切词 + 刷新含义）。 */
function type(view: any, q: string) {
	view.query = q;
	view.syncTagsFromQuery();
	view.updateExplain();
}

const tags = (c: HTMLElement) => Array.from(c.querySelectorAll(".vc-search-tag")) as HTMLElement[];
const btn = (c: HTMLElement, text: string) =>
	(Array.from(c.querySelectorAll("button")) as HTMLElement[]).find((b) => (b.textContent ?? "").trim() === text);

describe("内联「否」语法（否词 = 整篇排除）", () => {
	it("「内阁制 否明朝」→ 明朝 被剥掉「否」前缀并标为非，翻译行写「整篇不含」", async () => {
		const { view, container } = await openView();
		type(view, "内阁制 否明朝");
		const leaves = (view as any).rows.filter((r: any) => r.kind === "leaf");
		expect(leaves.map((r: any) => r.text)).toEqual(["内阁制", "明朝"]);
		expect(leaves[0].not).toBe(false);
		expect(leaves[1].not).toBe(true);
		expect(container.textContent).toContain("整篇不含");
	});

	it("「否」单独成词 → 否定下一个词（否 明朝）", async () => {
		const { view } = await openView();
		type(view, "内阁制 否 明朝");
		const leaves = (view as any).rows.filter((r: any) => r.kind === "leaf");
		expect(leaves.map((r: any) => `${r.not ? "非:" : ""}${r.text}`)).toEqual(["内阁制", "非:明朝"]);
	});

	it("「否定 / 否决权」这类真词不被误判成排除词（防误伤白名单）", async () => {
		const { view } = await openView();
		type(view, "否定 否决权");
		const leaves = (view as any).rows.filter((r: any) => r.kind === "leaf");
		expect(leaves.map((r: any) => `${r.not ? "非:" : ""}${r.text}`)).toEqual(["否定", "否决权"]);
	});

	it("点标签上的逻辑字原地循环 且→或→非（「非」不用去贴底动作条找）", async () => {
		const { view } = await openView();
		type(view, "欧美");
		const clickOp = () =>
			(view.contentEl.querySelector(".vc-search-tag-op") as HTMLElement).dispatchEvent(
				new MouseEvent("click", { bubbles: true }),
			);
		const leaf = () => (view as any).rows.find((r: any) => r.kind === "leaf");
		clickOp();
		expect(leaf().connector).toBe("or");
		expect(leaf().not).toBe(false);
		clickOp();
		expect(leaf().not).toBe(true);
		clickOp();
		expect(leaf().not).toBe(false);
		expect(leaf().connector).toBe("and");
	});
});

describe("模块一：分词标签", () => {
	it("输入 → 常驻标签区出现分词标签，与条件行一一对应", async () => {
		const { view, container } = await openView();
		type(view, "小麦 抗旱 根系遗传");
		expect(tags(container).map((t) => t.textContent)).toEqual(
			expect.arrayContaining([expect.stringContaining("小麦")]),
		);
		expect(tags(container).length).toBe(3);
		expect(container.querySelectorAll(".vc-search-row").length).toBe(3);
	});

	it("首次进入：默认都是「且」，翻译行说明同时包含", async () => {
		const { view } = await openView();
		type(view, "小麦 抗旱");
		expect((view as any).explainEl.textContent).toContain("「小麦」 且 「抗旱」");
	});
});

describe("模块一：点选赋逻辑", () => {
	it("点标签 → 动作条含 设为且 / 设为或 / 设为非", async () => {
		const { view, container } = await openView();
		type(view, "小麦 抗旱");
		tags(container)[0].click();
		const bar = container.querySelector(".vc-search-tagactions") as HTMLElement;
		const texts = (Array.from(bar.querySelectorAll("button")) as HTMLElement[]).map((b) => b.textContent ?? "");
		expect(texts).toEqual(expect.arrayContaining(["设为且", "设为或", "设为非"]));
	});

	it("设为非 → 标签带 is-not，翻译行出现「整篇不含」", async () => {
		const { view, container } = await openView();
		type(view, "小麦 抗旱");
		tags(container)[1].click();
		btn(container.querySelector(".vc-search-tagactions") as HTMLElement, "设为非")!.click();
		expect(tags(container)[1].className).toContain("is-not");
		expect((view as any).explainEl.textContent).toContain("整篇不含");
	});

	it("设为或 → 翻译行出现「或」", async () => {
		const { view, container } = await openView();
		type(view, "小麦 抗旱");
		tags(container)[1].click();
		btn(container.querySelector(".vc-search-tagactions") as HTMLElement, "设为或")!.click();
		expect((view as any).explainEl.textContent).toContain("或");
	});
});

describe("模块一：合并为词组（替代分词错误）", () => {
	it("多选相邻标签 → 合并为一个短语标签（🔒），标签数减少", async () => {
		const { view, container } = await openView();
		type(view, "小麦 抗旱 根系遗传");
		btn(container, "多选")!.click();
		tags(container)[0].click();
		tags(container)[1].click();
		btn(container, "合并为词组")!.click();
		expect(view.rows.length).toBe(2);
		expect(view.rows[0].phrase).toBe(true);
		expect((view as any).explainEl.textContent).toContain("短语");
	});
});

describe("阶段3：合并为组（替代括号）+ 撤销", () => {
	const pickTwo = (container: HTMLElement) => {
		btn(container, "多选行")!.click();
		const checks = () => Array.from(container.querySelectorAll(".vc-search-row-check")) as HTMLElement[];
		checks()[0].click();
		checks()[1].click();
	};

	it("多选行 → 合并为组（默认组内 OR），翻译出现「或」", async () => {
		const { view, container } = await openView();
		type(view, "小麦 抗旱 根系遗传");
		pickTwo(container);
		btn(container, "合并为组")!.click();
		expect(view.rows.length).toBe(2);
		expect(view.rows[0].kind).toBe("group");
		expect(view.rows[0].children.length).toBe(2);
		expect(view.rows[0].innerOr).toBe(true);
		expect(view.explainEl.textContent).toContain("或");
	});

	it("取消组 → 摊平回顶层", async () => {
		const { view, container } = await openView();
		type(view, "小麦 抗旱 根系遗传");
		pickTwo(container);
		btn(container, "合并为组")!.click();
		expect(view.rows.length).toBe(2);
		btn(container, "取消组")!.click();
		expect(view.rows.length).toBe(3);
		expect(view.rows.every((r: any) => r.kind === "leaf")).toBe(true);
	});

	it("撤销：合并为组后点提示条「撤销」可回退", async () => {
		const { view, container } = await openView();
		type(view, "小麦 抗旱 根系遗传");
		pickTwo(container);
		btn(container, "合并为组")!.click();
		expect(view.rows.length).toBe(2);
		btn(container.querySelector(".vc-search-snack") as HTMLElement, "撤销")!.click();
		expect(view.rows.length).toBe(3);
	});
});

describe("模块一：表达式参与匹配", () => {
	it("NOT 生效：排除含该词的笔记", async () => {
		const { view, container } = await openView();
		type(view, "联邦制 实践");
		await view.run();
		expect(view.matches.length).toBe(4); // 4 篇都含 联邦制 实践
		tags(container)[1].click();
		btn(container.querySelector(".vc-search-tagactions") as HTMLElement, "设为非")!.click();
		await new Promise((r) => setTimeout(r, 20));
		await view.run();
		expect(view.matches.length).toBe(0); // 全部含「实践」→ 被排除
	});
});

describe("模块一：作用域说明", () => {
	it("作用域=同行 → 翻译行提示须落在同一行内", async () => {
		const { view } = await openView();
		type(view, "小麦 抗旱");
		view.mode = "line";
		view.updateExplain();
		expect(view.explainEl.textContent).toContain("须落在同一行内");
	});
});

describe("阶段5：贴底栏 + 翻译行交叉高亮", () => {
	it("翻译行渲染可点片段；点击片段给对应条件行加 is-flash", async () => {
		const { view, container } = await openView();
		type(view, "小麦 抗旱");
		const segs = Array.from(container.querySelectorAll(".vc-search-translate-seg")) as HTMLElement[];
		expect(segs.length).toBe(2);
		segs[0].click();
		expect(container.querySelectorAll(".vc-search-row.is-flash").length).toBe(1);
	});

	it("清空需二次确认：第一次变「确认清空？」，第二次才清空", async () => {
		const { view, container } = await openView();
		type(view, "小麦 抗旱");
		expect(view.rows.length).toBe(2);
		const clr = btn(container, "清空")!;
		clr.click();
		expect(clr.textContent).toBe("确认清空？");
		expect(view.rows.length).toBe(2); // 首次点击不清空
		clr.click();
		expect(view.rows.length).toBe(0);
		expect(view.query).toBe("");
	});

	it("贴底栏含「检索」按钮", async () => {
		const { container } = await openView();
		expect(btn(container, "检索")).toBeTruthy();
	});
});

describe("作用域语义（同段）", () => {
	const setup = async () => {
		const { view, container } = await openView();
		type(view, "英国 内阁 明朝");
		// 把第 3 个标签「明朝」设为「或」
		tags(container)[2].click();
		btn(container.querySelector(".vc-search-tagactions") as HTMLElement, "设为或")!.click();
		return view;
	};

	it("同段：(英国 且 内阁) 或 明朝 —— 英国与内阁必须在同一段", async () => {
		const view = await setup();
		view.mode = "block";
		const m = (c: string) => view.exprMatches(c, view.buildExpr());
		expect(m("英国内阁制。\n\n明朝的制度。")).toBe(true); // 同段 英国+内阁
		expect(m("英国。\n\n内阁。")).toBe(false); // 分处两段且无明朝 → 不中
		expect(m("英国内阁。\n\n明朝。")).toBe(true); // 明朝命中
	});

	it("对照：全文模式下 英国与内阁可跨段", async () => {
		const { view } = await openView();
		type(view, "英国 内阁");
		view.mode = "all";
		const m = (c: string) => view.exprMatches(c, view.buildExpr());
		expect(m("英国。\n\n内阁。")).toBe(true);
	});

	it("翻译行会标明同段", async () => {
		const view = await setup();
		view.mode = "block";
		view.updateExplain();
		expect(view.explainEl.textContent).toContain("须落在同一段落内");
		expect(view.explainEl.textContent).toContain("或"); // (英国 且 内阁) 或 明朝
	});

	it("★ 同段 + 非：排除词按整篇判定，不因某个窗口干净而放行", async () => {
		const { view, container } = await openView();
		type(view, "英国 内阁");
		tags(container)[1].click();
		btn(container.querySelector(".vc-search-tagactions") as HTMLElement, "设为非")!.click();
		view.mode = "block";
		const m = (c: string) => view.exprMatches(c, view.buildExpr());
		// 旧语义（窗口内求值）：首段有英国、无内阁 → 命中；新语义：整篇出现内阁 → 整篇剔除
		expect(m("英国的政治制度。\n\n内阁由首相领导。")).toBe(false);
		expect(m("英国的政治制度。\n\n君主与议会。")).toBe(true);
	});

	it("对照：全文模式下「非」同样是整篇排除", async () => {
		const { view, container } = await openView();
		type(view, "英国 内阁");
		tags(container)[1].click();
		btn(container.querySelector(".vc-search-tagactions") as HTMLElement, "设为非")!.click();
		view.mode = "all";
		const m = (c: string) => view.exprMatches(c, view.buildExpr());
		expect(m("英国。\n\n内阁。")).toBe(false);
	});

	it("说明文案：有「非」时标明「按整篇排除」", async () => {
		const { view, container } = await openView();
		type(view, "英国 内阁");
		tags(container)[1].click();
		btn(container.querySelector(".vc-search-tagactions") as HTMLElement, "设为非")!.click();
		view.mode = "block";
		view.updateExplain();
		const t = view.explainEl.textContent ?? "";
		expect(t).toContain("整篇不含");
		expect(t).toContain("「非」按整篇排除");
		expect(t).toContain("须落在同一段落内");
	});
});

describe("命中段落挑选（让每个关键词都露面）", () => {
	it("前几段只含同一个词时，也要让另一个词露面", async () => {
		const { view } = await openView();
		const content = "联邦制 A。\n\n联邦制 B。\n\n联邦制 C。\n\n欧盟 D。\n\n联邦制 E。";
		const out = view.matchingParagraphs(content, ["联邦制", "欧盟"], 3);
		expect(out.length).toBe(3);
		// 旧行为：按文档顺序取前 3 段 → 全都是「联邦制」，用户会以为「欧盟」没生效
		expect(out.some((p: any) => p.text.includes("欧盟"))).toBe(true);
	});

	it("同时含多个词的段优先展示", async () => {
		const { view } = await openView();
		const content = "联邦制 A。\n\n联邦制与欧盟的关系。\n\n欧盟 B。";
		const out = view.matchingParagraphs(content, ["联邦制", "欧盟"], 1);
		expect(out[0].text).toContain("联邦制与欧盟");
	});

	it("展示顺序仍按正文顺序", async () => {
		const { view } = await openView();
		const content = "联邦制 A。\n\n联邦制 B。\n\n欧盟 C。\n\n联邦制 D。";
		const out = view.matchingParagraphs(content, ["联邦制", "欧盟"], 3);
		const offs = out.map((p: any) => p.offset);
		expect(offs).toEqual([...offs].sort((a, b) => a - b));
		expect(out[0].text).toContain("联邦制 A");
	});
});

describe("全段匹配（阶段3）", () => {
	const build = async (mode: string, fullScope: boolean) => {
		const { view } = await openView();
		type(view, "英国 内阁");
		view.mode = mode;
		view.fullScope = fullScope;
		return view;
	};

	it("全段：每段都要满足条件（对照：默认只要存在一段满足）", async () => {
		const some = await build("block", false);
		const every = await build("block", true);
		const both = "英国内阁制。\n\n英国内阁与议会。";
		const mixed = "英国内阁制。\n\n明朝的制度。";
		expect(some.exprMatches(both, some.buildExpr())).toBe(true);
		expect(some.exprMatches(mixed, some.buildExpr())).toBe(true); // 存在一段满足即可
		expect(every.exprMatches(both, every.buildExpr())).toBe(true);
		expect(every.exprMatches(mixed, every.buildExpr())).toBe(false); // 有一段不满足 → 整篇剔除
	});

	it("全段会跳过空窗口（否则永远不可能成立）", async () => {
		const view = await build("line", true);
		expect(view.exprMatches("英国内阁\n\n英国内阁", view.buildExpr())).toBe(true); // 中间空行被跳过
		expect(view.exprMatches("英国内阁\n只提英国", view.buildExpr())).toBe(false);
	});

	it("全文模式下「全段」不生效", async () => {
		const view = await build("all", true);
		expect(view.exprMatches("英国。\n\n内阁。", view.buildExpr())).toBe(true);
	});

	it("开关按钮：全文模式禁用；同段下可点，说明文案标注「每段都满足」", async () => {
		const { view, container } = await openView();
		type(view, "英国 内阁");
		const full = btn(container, "全段") as HTMLButtonElement;
		expect(full).toBeTruthy();
		expect(full.disabled).toBe(true); // 默认全文 → 无意义，禁用
		(btn(container, "同段") as HTMLButtonElement).click();
		expect(full.disabled).toBe(false);
		full.click();
		expect(view.fullScope).toBe(true);
		expect(full.classList.contains("is-active")).toBe(true);
		expect(view.explainEl.textContent).toContain("每段都满足");
	});
});

describe("后台自动补全", () => {
	it("输入即匹配历史（↺）与收藏搜索式（★）", async () => {
		const { view, container } = await openView({
			searchHistory: [{ text: "联邦制 实践" }, { text: "明朝 内阁" }],
			savedSearches: [{ id: "s1", name: "联邦制研究", query: "联邦制", mode: "all", chips: [] }],
		});
		view.query = "联邦";
		view.updateSuggest();
		const box = container.querySelector(".vc-search-suggest") as HTMLElement;
		expect(box.style.display).not.toBe("none");
		const texts = Array.from(box.querySelectorAll(".vc-search-suggest-text")).map((e) => e.textContent ?? "");
		expect(texts).toContain("联邦制 实践"); // 历史
		expect(texts).toContain("联邦制研究"); // 收藏搜索式
	});

	it("采用历史补全 → 填入搜索框", async () => {
		const { view } = await openView({ searchHistory: [{ text: "明朝 内阁" }] });
		view.query = "明朝";
		view.updateSuggest();
		view.suggestIdx = 0;
		view.acceptSuggest();
		expect(view.query).toBe("明朝 内阁");
	});

	it("空输入不弹补全", async () => {
		const { view, container } = await openView({ searchHistory: [{ text: "明朝 内阁" }] });
		view.query = "";
		view.updateSuggest();
		expect((container.querySelector(".vc-search-suggest") as HTMLElement).style.display).toBe("none");
	});
});

describe("搜索历史管理（置顶 / 删除 / 清空）", () => {
	const histOf = (c: HTMLElement) =>
		Array.from(c.querySelectorAll(".vc-search-hist-item")) as HTMLElement[];
	const byText = (c: HTMLElement, text: string) =>
		histOf(c).find((el) => (el.textContent ?? "").includes(text))!;

	it("置顶：条目排到最前并带 📌，可再取消", async () => {
		const { view, container } = await openView({ searchHistory: [{ text: "甲" }, { text: "乙" }] });
		view.renderEmptyState();
		(byText(container, "甲").querySelector(".vc-search-hist-pin") as HTMLElement).click();
		// 2026-11-30：置顶标记改由 .is-pinned class 表达（emoji 前缀已移除）。
		expect(histOf(container)[0].classList.contains("is-pinned")).toBe(true);
		(byText(container, "甲").querySelector(".vc-search-hist-pin") as HTMLElement).click();
		expect(histOf(container)[0].classList.contains("is-pinned")).toBe(false);
	});

	it("删除单条", async () => {
		const { view, container } = await openView({ searchHistory: [{ text: "甲" }, { text: "乙" }] });
		view.renderEmptyState();
		(byText(container, "甲").querySelector(".vc-search-hist-del") as HTMLElement).click();
		expect(view.plugin.settings.searchHistory.map((h: any) => h.text)).toEqual(["乙"]);
	});

	it("清空历史", async () => {
		const { view, container } = await openView({ searchHistory: [{ text: "甲" }] });
		view.renderEmptyState();
		btn(container, "清空历史")!.click();
		expect(view.plugin.settings.searchHistory.length).toBe(0);
	});
});

describe("空态筛选入口（无历史时给一键直达按钮）", () => {
	it("无历史时渲染「按条件浏览」，点击展开高级面板", async () => {
		const { view, container } = await openView({ searchHistory: [] });
		view.renderEmptyState();
		const browse = btn(container, "按条件浏览")!;
		expect(browse).toBeTruthy();
		expect(browse.getAttribute("title")).toContain("筛选");
		browse.click();
		expect(view.advPanelEl.style.display).not.toBe("none");
	});

	it("有历史时不重复渲染浏览按钮（历史本身就是入口）", async () => {
		const { view, container } = await openView({ searchHistory: [{ text: "甲" }] });
		view.renderEmptyState();
		expect(btn(container, "按条件浏览")).toBeFalsy();
	});
});

describe("移动端「⋯」菜单化", () => {
	it("⋯ 可开合溢出菜单，含 收藏此搜索 / 仅看收藏 / 新词默认", async () => {
		const { container } = await openView();
		const more = btn(container, "⋯")!;
		expect(more).toBeTruthy();
		more.click();
		const box = container.querySelector(".vc-search-overflow") as HTMLElement;
		expect(box.style.display).not.toBe("none");
		const texts = Array.from(box.querySelectorAll("button")).map((b) => b.textContent ?? "");
		expect(texts.some((t) => t.includes("收藏此搜索"))).toBe(true);
		expect(texts.some((t) => t.includes("仅看收藏"))).toBe(true);
		expect(texts.some((t) => t.includes("新词默认"))).toBe(true);
		more.click();
		expect((container.querySelector(".vc-search-overflow") as HTMLElement).style.display).toBe("none");
	});

	it("菜单里勾选 2 个条件后动态出现「合并为组」", async () => {
		const { view, container } = await openView();
		type(view, "小麦 抗旱");
		btn(container, "⋯")!.click();
		btn(container, "多选行（组）")!.click(); // 通过菜单开启行多选
		const checks = () => Array.from(container.querySelectorAll(".vc-search-row-check")) as HTMLElement[];
		checks()[0].click();
		checks()[1].click();
		const texts = Array.from(
			(container.querySelector(".vc-search-overflow") as HTMLElement).querySelectorAll("button"),
		).map((b) => b.textContent ?? "");
		expect(texts).toContain("合并为组");
	});
});

describe("阶段6：无障碍 + 移动端", () => {
	it("标签 chip：role=button + aria-label + 可聚焦", async () => {
		const { view, container } = await openView();
		type(view, "小麦 抗旱");
		const chip = tags(container)[0];
		expect(chip.getAttribute("role")).toBe("button");
		expect(chip.getAttribute("aria-label")).toContain("小麦");
		expect(chip.tabIndex).toBe(0);
	});

	it("条件行：role=group + data-id", async () => {
		const { view, container } = await openView();
		type(view, "小麦 抗旱");
		const row = container.querySelector(".vc-search-row") as HTMLElement;
		expect(row.getAttribute("role")).toBe("group");
		expect(row.getAttribute("data-id")).toBeTruthy();
	});

	it("翻译行 aria-live=polite", async () => {
		const { container } = await openView();
		expect(container.querySelector(".vc-search-translate")?.getAttribute("aria-live")).toBe("polite");
	});

	it("键盘：Enter 激活标签 → 出现动作条", async () => {
		const { view, container } = await openView();
		type(view, "小麦 抗旱");
		tags(container)[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		const bar = container.querySelector(".vc-search-tagactions") as HTMLElement;
		expect(bar.style.display).not.toBe("none");
	});
});

describe("模块二：文件范围限制器", () => {
	it("默认折叠：只显示卡片头，预设（更多条件）不渲染", async () => {
		const { container } = await openView();
		expect(container.querySelector(".vc-search-cardhead-title")?.textContent).toContain("文件范围");
		expect(container.querySelectorAll(".vc-search-preset").length).toBe(0);
	});

	it("展开后出现 文件夹 / 创建时间 / 修改时间 三节", async () => {
		const { view, container } = await openView();
		view.filterCollapsed = false;
		view.buildFilterPanel();
		const labels = Array.from(container.querySelectorAll(".vc-search-panel-label")).map((e) => e.textContent ?? "");
		expect(labels.some((t) => t.includes("文件夹范围"))).toBe(true);
		expect(labels.some((t) => t.includes("创建时间"))).toBe(true);
		expect(labels.some((t) => t.includes("修改时间"))).toBe(true);
	});

	it("摘要：加入文件夹 chip 后卡片头显示数量", async () => {
		const { view, container } = await openView();
		view.chips = [{ id: "p1", kind: "path", value: "书架/层0", or: true }];
		view.buildFilterPanel();
		expect(container.querySelector(".vc-search-cardhead-sum")?.textContent).toContain("1 个文件夹");
	});

	it("文件夹多选＝任一命中（OR）", async () => {
		const { view } = await openView();
		view.chips = [
			{ id: "p1", kind: "path", value: "书架/层0", or: true },
			{ id: "p2", kind: "path", value: "书架/不存在", or: true },
		];
		await view.run();
		expect(view.matches.length).toBe(4); // 层0 前缀命中全部 4 篇
	});
});
