/**
 * 摘录自动分流 · 纯计算内核单测。
 *
 * 重点钉死四件最容易做错的事（做错了都是"用户内容跑到别处 / 下次拆不动"）：
 *  ① 标题处理三步：丢分组标题 + 其余 +1 级 + 批次标题（含 H6 钳位、空段跳过）
 *  ② 批次标题跨主题文件唯一（`日期 · 主题`），同文件重复才加 `(2)`
 *  ③ 滚动装填：最新那个装得下就追加，装不下才开新文件；阈值带滞后
 *  ④ 计划内的模拟状态：同一批里后面的段落必须看到前面写入造成的字数变化
 */

import {
	DEFAULT_REFACTOR_PROFILE,
	DEFAULT_REFACTOR_ROUTING,
	SUB_TEMPLATE_FOLDER,
	UNMATCHED_FOLDER,
	activeProfile,
	applySelection,
	buildBatchHeading,
	buildRemovals,
	buildRoutePlan,
	buildThemeIndex,
	candidatePathsForBase,
	composeTargetContent,
	countContentWords,
	deriveBasePath,
	deriveSubProfile,
	diffRoutePlans,
	findProfileIndex,
	matchTheme,
	normalizeRefactorProfile,
	normalizeRefactorRouting,
	normalizeTheme,
	overflowIndex,
	parseTemplate,
	planFill,
	renderBatchBlock,
	type RefactorRoutingProfile,
} from "../core/refactor-routing";
import { collectLevelSections } from "../commands/note-refactor";

function prof(patch: Partial<RefactorRoutingProfile> = {}): RefactorRoutingProfile {
	return { ...DEFAULT_REFACTOR_PROFILE, ...patch };
}

// ─────────────────────────── 模板 ───────────────────────────

describe("模板解析 · parseTemplate", () => {
	it("只认 H1：H2 与正文说明一律忽略", () => {
		const info = parseTemplate(
			[
				"# 联邦",
				"这里是给自己看的说明，不是主题",
				"## 联邦的子主题",
				"# 文史",
				"#联邦",
			].join("\n"),
		);
		expect(info.themes).toEqual(["联邦", "文史"]);
		expect(info.duplicates).toEqual([]);
	});

	it("归一化后重名要报出来（1 联邦 与 联邦 是同一主题）", () => {
		const info = parseTemplate(["# 联邦", "# 1 联邦"].join("\n"));
		expect(info.themes).toEqual(["联邦"]);
		expect(info.duplicates).toEqual(["联邦"]);
	});

	it("frontmatter 里的 # 不算主题", () => {
		const info = parseTemplate(["---", "tags: [#联邦]", "---", "# 联邦"].join("\n"));
		expect(info.themes).toEqual(["联邦"]);
	});
});

describe("主题名归一化 · normalizeTheme", () => {
	it("去标题标记与序号前缀", () => {
		expect(normalizeTheme("# 联邦")).toBe("联邦");
		expect(normalizeTheme("1. 联邦")).toBe("联邦");
		expect(normalizeTheme("1、联邦")).toBe("联邦");
		expect(normalizeTheme("1 联邦")).toBe("联邦");
		expect(normalizeTheme("  联  邦  ")).toBe("联 邦");
	});

	it("纯数字主题不会被序号前缀吃掉", () => {
		expect(normalizeTheme("1919")).toBe("1919");
		expect(normalizeTheme("2026")).toBe("2026");
	});
});

describe("主题匹配 · buildThemeIndex / matchTheme", () => {
	it("命中正式名与别名", () => {
		const idx = buildThemeIndex(["联邦", "文史"], { 联邦: ["联邦制", "1 联邦"] });
		expect(matchTheme("联邦", idx)).toBe("联邦");
		expect(matchTheme("联邦制", idx)).toBe("联邦");
		expect(matchTheme("1 联邦", idx)).toBe("联邦");
		expect(matchTheme("法国", idx)).toBeNull();
	});

	it("别名不覆盖另一个主题的正式名（先到先得）", () => {
		const idx = buildThemeIndex(["联邦", "文史"], { 文史: ["联邦"] });
		expect(matchTheme("联邦", idx)).toBe("联邦");
		expect(matchTheme("文史", idx)).toBe("文史");
	});
});

describe("配置 · 单套兜底 normalizeRefactorProfile", () => {
	it("空值 / 越界值都收敛到可用值", () => {
		const p = normalizeRefactorProfile(undefined);
		expect(p.routeRoot).toBe("");
		expect(p.groupLevel).toBe(1);
		expect(p.targetWords).toBe(8000);
		const t = normalizeRefactorProfile({ groupLevel: 99, routeRoot: "//x//", name: "  " });
		expect(t.groupLevel).toBe(6);
		expect(t.routeRoot).toBe("x");
		expect(t.name).toBe(DEFAULT_REFACTOR_PROFILE.name);
	});
});

describe("配置 · 多套与老数据迁移 normalizeRefactorRouting", () => {
	it("没有任何配置时补一套默认（列表永不为空）", () => {
		const s = normalizeRefactorRouting(undefined);
		expect(s.profiles).toHaveLength(1);
		expect(s.activeIndex).toBe(0);
		expect(activeProfile(s).routeRoot).toBe("收件箱");
		expect(s.undoDepth).toBe(3);
	});

	it("老的扁平字段被收成第 1 套配置（不能把用户已配好的模板清掉）", () => {
		const s = normalizeRefactorRouting({
			enabled: true,
			templatePath: "收件箱/_模板/主题模板.md",
			routeRoot: "收件箱",
			groupLevel: 1,
			targetWords: 6000,
			overrides: { 联邦: "归档/联邦总集.md" },
			undoDepth: 5,
		});
		expect(s.enabled).toBe(true);
		expect(s.undoDepth).toBe(5);
		const p = activeProfile(s);
		expect(p.templatePath).toBe("收件箱/_模板/主题模板.md");
		expect(p.targetWords).toBe(6000);
		expect(p.overrides).toEqual({ 联邦: "归档/联邦总集.md" });
	});

	it("多套配置逐套兜底，activeIndex 越界收敛", () => {
		const s = normalizeRefactorRouting({
			profiles: [{ name: "一级" }, { name: "二级", groupLevel: 3, routeRoot: "收件箱/联邦" }],
			activeIndex: 9,
		});
		expect(s.profiles).toHaveLength(2);
		expect(s.activeIndex).toBe(1);
		expect(activeProfile(s).routeRoot).toBe("收件箱/联邦");
		expect(s.profiles[0].targetWords).toBe(8000); // 逐套补默认
	});
});

describe("二级细分 · deriveSubProfile", () => {
	const base = prof({
		name: "一级分流",
		routeRoot: "收件箱",
		templatePath: "收件箱/_模板/主题模板.md",
		groupLevel: 1,
		overrides: { 联邦: "归档/联邦总集.md" },
		aliases: { 联邦: ["联邦制"] },
	});

	it("层级下移到「正文那一层」：插批次标题时 H1 → H3", () => {
		const h = deriveSubProfile(base, "收件箱/联邦/联邦.md");
		expect(h.level).toBe(3);
		expect(h.profile.groupLevel).toBe(3);
	});

	it("关掉批次标题时只降 1 级（H1 → H2）", () => {
		const h = deriveSubProfile({ ...base, insertBatchHeading: false }, "收件箱/联邦/联邦.md");
		expect(h.level).toBe(2);
	});

	it("路由根 = 源文件所在目录，模板落在该目录的 _模板 下", () => {
		const h = deriveSubProfile(base, "收件箱/联邦/联邦.md");
		expect(h.dir).toBe("收件箱/联邦");
		expect(h.profile.routeRoot).toBe("收件箱/联邦");
		expect(h.profile.templatePath).toBe(`收件箱/联邦/${SUB_TEMPLATE_FOLDER}/联邦-子主题.md`);
		expect(h.profile.name).toBe("一级分流 › 联邦");
	});

	it("别名与例外必须清空（继承下来会把二级主题指到一级落点）", () => {
		const h = deriveSubProfile(base, "收件箱/联邦/联邦.md");
		expect(h.profile.overrides).toEqual({});
		expect(h.profile.aliases).toEqual({});
	});

	it("库根文件派生不出二级（dir 为空，调用方据此拦下）", () => {
		expect(deriveSubProfile(base, "联邦.md").dir).toBe("");
	});

	it("层级钳在 H6（H5 + 2 不会变成 H7）", () => {
		const h = deriveSubProfile({ ...base, groupLevel: 5 }, "收件箱/联邦/联邦.md");
		expect(h.level).toBe(6);
	});
});

describe("配置查重 · findProfileIndex", () => {
	const a = prof({ name: "一级", routeRoot: "收件箱", templatePath: "a.md", groupLevel: 1 });

	it("同一「路由根 + 模板 + 层级」视为同一套（二级重复执行不会堆配置）", () => {
		const list = [a, prof({ name: "二级", routeRoot: "收件箱/联邦", templatePath: "b.md", groupLevel: 3 })];
		expect(findProfileIndex(list, { ...a, name: "改了名" })).toBe(0);
		expect(
			findProfileIndex(list, {
				...a,
				routeRoot: "收件箱/联邦",
				templatePath: "b.md",
				groupLevel: 3,
			}),
		).toBe(1);
		expect(findProfileIndex(list, prof({ routeRoot: "别的", templatePath: "c.md" }))).toBe(-1);
	});
});

// ─────────────────────────── 目标路径 ───────────────────────────

describe("目标路径 · deriveBasePath", () => {
	it("默认 <root>/<主题>/<主题>.md", () => {
		expect(deriveBasePath("收件箱", "联邦")).toBe("收件箱/联邦/联邦.md");
	});

	it("主题名含非法字符会被消毒（目录名与文件名一致）", () => {
		expect(deriveBasePath("收件箱", "联邦/制度")).toBe("收件箱/联邦_制度/联邦_制度.md");
	});

	it("overrides 覆盖推导规则，并补 .md", () => {
		const ov = { 联邦: "归档/联邦总集" };
		expect(deriveBasePath("收件箱", "联邦", ov)).toBe("归档/联邦总集.md");
	});
});

describe("候选与溢出序号 · overflowIndex / candidatePathsForBase", () => {
	const base = "收件箱/联邦/联邦.md";

	it("只认同名与同名-N", () => {
		expect(overflowIndex(base, base)).toBe(1);
		expect(overflowIndex(base, "收件箱/联邦/联邦-2.md")).toBe(2);
		expect(overflowIndex(base, "收件箱/联邦/我的笔记.md")).toBeNull();
		expect(overflowIndex(base, "收件箱/文史/联邦.md")).toBeNull();
		expect(overflowIndex(base, "收件箱/联邦/联邦-2 备用.md")).toBeNull();
	});

	it("数字感知排序：联邦-10 排在 联邦-2 之后", () => {
		const paths = [base, "收件箱/联邦/联邦-10.md", "收件箱/联邦/联邦-2.md"];
		expect(candidatePathsForBase(base, paths)).toEqual([
			base,
			"收件箱/联邦/联邦-2.md",
			"收件箱/联邦/联邦-10.md",
		]);
	});
});

// ─────────────────────────── 滚动装填 ───────────────────────────

describe("滚动装填 · planFill", () => {
	const base = "收件箱/联邦/联邦.md";
	const second = "收件箱/联邦/联邦-2.md";

	it("还没有候选 → 建基准文件", () => {
		const d = planFill({
			basePath: base,
			batchWords: 100,
			wordsOf: () => undefined,
			existingPaths: [],
			limit: 1000,
			hysteresis: 0,
		});
		expect(d).toMatchObject({ action: "create", path: base, currentWords: 0, afterWords: 100 });
	});

	it("最新那个装得下 → 追加它（不是「最后一个满了就新建」）", () => {
		const words = new Map([
			[base, 900],
			[second, 0],
		]);
		const d = planFill({
			basePath: base,
			batchWords: 50,
			wordsOf: (p) => words.get(p),
			existingPaths: [base, second],
			limit: 1000,
			hysteresis: 0,
		});
		expect(d).toMatchObject({ action: "append", path: second, currentWords: 0, afterWords: 50 });
	});

	it("装不下 → 开下一个序号", () => {
		const words = new Map([[base, 980]]);
		const d = planFill({
			basePath: base,
			batchWords: 50,
			wordsOf: (p) => words.get(p),
			existingPaths: [base],
			limit: 1000,
			hysteresis: 0,
		});
		expect(d).toMatchObject({ action: "create", path: second });
	});

	it("滞后：阈值 1000 + 0.1 → 装到 1100 仍算装得下（避免半满就废掉）", () => {
		const words = new Map([[base, 1000]]);
		const withLag = planFill({
			basePath: base,
			batchWords: 50,
			wordsOf: (p) => words.get(p),
			existingPaths: [base],
			limit: 1000,
			hysteresis: 0.1,
		});
		expect(withLag).toMatchObject({ action: "append", path: base });
		const noLag = planFill({
			basePath: base,
			batchWords: 50,
			wordsOf: (p) => words.get(p),
			existingPaths: [base],
			limit: 1000,
			hysteresis: 0,
		});
		expect(noLag).toMatchObject({ action: "create", path: second });
	});

	it("单段本身超过阈值 → 整段进新文件，不切碎", () => {
		const d = planFill({
			basePath: base,
			batchWords: 9000,
			wordsOf: () => undefined,
			existingPaths: [],
			limit: 1000,
			hysteresis: 0.1,
		});
		expect(d).toMatchObject({ action: "create", path: base, afterWords: 9000 });
	});

	it("limit <= 0 表示不限：一律追加到最新那个", () => {
		const words = new Map([
			[base, 99999],
			[second, 1],
		]);
		const d = planFill({
			basePath: base,
			batchWords: 99999,
			wordsOf: (p) => words.get(p),
			existingPaths: [base, second],
			limit: 0,
			hysteresis: 0,
		});
		expect(d.action).toBe("append");
		expect(d.path).toBe(second);
	});

	it("新文件名不与已存在路径冲突（有 联邦-5 时空缺号也不会撞）", () => {
		const paths = [base, "收件箱/联邦/联邦-5.md"];
		const d = planFill({
			basePath: base,
			batchWords: 1,
			wordsOf: () => 99999,
			existingPaths: paths,
			limit: 10,
			hysteresis: 0,
		});
		expect(d).toMatchObject({ action: "create", path: "收件箱/联邦/联邦-6.md" });
	});
});

// ─────────────────────────── 批次标题与批次块 ───────────────────────────

describe("批次标题 · buildBatchHeading", () => {
	it("日期 · 主题，跨文件唯一（不写来源，避免同批进多个主题文件时撞车）", () => {
		expect(buildBatchHeading("2026-10-08", "联邦", [])).toBe("## 2026-10-08 · 联邦");
	});

	it("同文件已有同名标题 → 加 (2)", () => {
		expect(buildBatchHeading("2026-10-08", "联邦", ["2026-10-08 · 联邦"])).toBe(
			"## 2026-10-08 · 联邦 (2)",
		);
		expect(
			buildBatchHeading("2026-10-08", "联邦", [
				"2026-10-08 · 联邦",
				"2026-10-08 · 联邦 (2)",
			]),
		).toBe("## 2026-10-08 · 联邦 (3)");
	});
});

describe("批次块 · renderBatchBlock（标题处理三步）", () => {
	const section = ["# 联邦", "", "## 立法权归属", "参议院与联邦院的内容", "### 细目", "x"].join("\n");

	it("丢掉分组标题 + 其余标题 +1 级 + 批次标题与来源行", () => {
		const built = renderBatchBlock(section, {
			theme: "联邦",
			dateISO: "2026-10-08",
			sourceNote: "源自 260926 · 第 1–6 行",
			insertBatchHeading: true,
		});
		expect(built.block).toBe(
			[
				"## 2026-10-08 · 联邦",
				"> 源自 260926 · 第 1–6 行",
				"",
				"### 立法权归属",
				"参议院与联邦院的内容",
				"#### 细目",
				"x",
			].join("\n"),
		);
	});

	it("关掉批次标题时不位移、也不写来源行", () => {
		const built = renderBatchBlock(section, {
			theme: "联邦",
			dateISO: "2026-10-08",
			sourceNote: "源自 260926",
			insertBatchHeading: false,
		});
		expect(built.block).toBe(["## 立法权归属", "参议院与联邦院的内容", "### 细目", "x"].join("\n"));
	});

	it("H6 + 1 钳到 H6（Markdown 没有 H7）", () => {
		const built = renderBatchBlock(["# 联邦", "###### 最深层", "x"].join("\n"), {
			theme: "联邦",
			dateISO: "2026-10-08",
			insertBatchHeading: true,
		});
		expect(built.block).toContain("###### 最深层");
	});

	it("只有个光秃秃的分组标题 → empty（不搬空段）", () => {
		const built = renderBatchBlock("# 联邦", {
			theme: "联邦",
			dateISO: "2026-10-08",
			insertBatchHeading: true,
		});
		expect(built.empty).toBe(true);
		expect(built.words).toBe(0);
	});

	it("字数按最终写入的正文算（不含分组标题文字）", () => {
		const built = renderBatchBlock(["# 联邦", "四个汉字"].join("\n"), {
			theme: "联邦",
			dateISO: "2026-10-08",
			insertBatchHeading: true,
		});
		expect(built.words).toBe(4);
	});
});

describe("写入目标文件 · composeTargetContent", () => {
	it("追加到底部", () => {
		expect(composeTargetContent("## 旧批次\n旧内容\n", "## 新批次\n新内容", "bottom")).toBe(
			"## 旧批次\n旧内容\n\n## 新批次\n新内容\n",
		);
	});

	it("插到最前时落在 frontmatter 之后", () => {
		const existing = ["---", "路由: 联邦", "---", "", "## 旧批次", "旧内容"].join("\n");
		expect(composeTargetContent(existing, "## 新批次\n新内容", "top")).toBe(
			["---", "路由: 联邦", "---", "", "## 新批次", "新内容", "", "## 旧批次", "旧内容", ""].join(
				"\n",
			),
		);
	});

	it("空文件直接写块", () => {
		expect(composeTargetContent("", "## 新批次\n新内容", "bottom")).toBe("## 新批次\n新内容\n");
	});
});

describe("字数口径 · countContentWords", () => {
	it("去 frontmatter 后再数", () => {
		expect(countContentWords("---\n来源: a.md\n---\n中文四字")).toBe(4);
	});
});

// ─────────────────────────── 计划生成（端到端） ───────────────────────────

describe("计划生成 · buildRoutePlan", () => {
	const TEMPLATE = ["# 联邦", "# 文史", "# 欧盟"].join("\n");
	const SOURCE = [
		"# 联邦",
		"## 立法权归属",
		"联邦立法权的内容",
		"# 文史",
		"## 民国学术",
		"文史内容",
		"# 法国",
		"未匹配的内容",
	].join("\n");

	function plan(patch: Partial<RefactorRoutingProfile> = {}) {
		return buildRoutePlan({
			sourcePath: "收件箱/2026/260926.md",
			lines: SOURCE.split("\n"),
			dateISO: "2026-10-08",
			templateContent: TEMPLATE,
			profile: prof(patch),
			existingPaths: [],
		});
	}

	it("逐主题路由；未匹配的跳过并列出；模板里没出现的主题标为 unused", () => {
		const p = plan();
		expect(p.items.map((i) => [i.theme, i.action, i.targetPath])).toEqual([
			["联邦", "create", "收件箱/联邦/联邦.md"],
			["文史", "create", "收件箱/文史/文史.md"],
			[null, "skip", ""],
		]);
		expect(p.items[2].skipReason).toBe("unmatched");
		expect(p.unmatchedTitles).toEqual(["法国"]);
		expect(p.unusedThemes).toEqual(["欧盟"]);
		expect(p.createCount).toBe(2);
		expect(p.appendCount).toBe(0);
		expect(p.missingFolders).toEqual(["收件箱/文史", "收件箱/联邦"]);
		// 口径：整段写进去的内容都算（含子标题文字与 `###` 标记本身），
		// 与 `countContentWords(目标文件全文)` 一致 —— 两边口径不同会让阈值判断漂移。
		// ### 立法权归属(5) + 联邦立法权的内容(8) = 13。
		// 2026-11-17 统一字数口径后 `###` 不再算 1 个词：旧口径按空白切词，会把 markdown
		// 语法符号也当成词（这是缺陷，不是特性），改成共享件后与看板「净字数」同源。
		expect(p.items[0].words).toBe(13);
		expect(p.items[1].words).toBe(8); // ### 民国学术(4) + 文史内容(4)；`###` 不算词（同上去口径统一）
		expect(p.totalWords).toBe(21); // 13 + 8（口径统一后 markdown 符号不再计数）
	});

	it("未匹配落 _未分类（unmatched = inbox）", () => {
		const p = plan({ unmatched: "inbox" });
		expect(p.items[2]).toMatchObject({
			action: "create",
			targetPath: `收件箱/${UNMATCHED_FOLDER}/${UNMATCHED_FOLDER}.md`,
		});
		expect(p.createCount).toBe(3);
	});

	it("模拟状态：同一批里的第二段能看到第一段写进去的字数", () => {
		const doc = ["# 联邦", "第一段内容", "# 联邦", "第二段内容"].join("\n");
		const p = buildRoutePlan({
			sourcePath: "a.md",
			lines: doc.split("\n"),
			dateISO: "2026-10-08",
			templateContent: "# 联邦",
			profile: prof(),
			existingPaths: [],
		});
		expect(p.items).toHaveLength(2);
		expect(p.items[0]).toMatchObject({
			action: "create",
			targetPath: "收件箱/联邦/联邦.md",
			currentWords: 0,
			afterWords: 5,
		});
		// 第二段直接追加到刚建出来的同一个文件，且看得到第一段的 5 字
		expect(p.items[1]).toMatchObject({
			action: "append",
			targetPath: "收件箱/联邦/联邦.md",
			currentWords: 5,
		});
		expect(p.createCount).toBe(1);
		expect(p.appendCount).toBe(1);
	});

	it("阈值真的会触发开新文件（同一批内）", () => {
		const doc = ["# 联邦", "一二三四五", "# 联邦", "六七八九十"].join("\n");
		const p = buildRoutePlan({
			sourcePath: "a.md",
			lines: doc.split("\n"),
			dateISO: "2026-10-08",
			templateContent: "# 联邦",
			profile: prof({ targetWords: 5, hysteresis: 0 }),
			existingPaths: [],
		});
		expect(p.items[1]).toMatchObject({
			action: "create",
			targetPath: "收件箱/联邦/联邦-2.md",
		});
		expect(p.createCount).toBe(2);
	});

	it("已有文件按现有字数判断追加还是新建；批次标题跟着去重", () => {
		const doc = "# 联邦\n新内容四个字";
		const p = buildRoutePlan({
			sourcePath: "a.md",
			lines: doc.split("\n"),
			dateISO: "2026-10-09",
			templateContent: "# 联邦",
			profile: prof(),
			existingPaths: ["收件箱/联邦/联邦.md"],
			existingWords: new Map([["收件箱/联邦/联邦.md", 100]]),
			existingHeadings: new Map([["收件箱/联邦/联邦.md", ["2026-10-09 · 联邦"]]]),
		});
		expect(p.items[0]).toMatchObject({
			action: "append",
			targetPath: "收件箱/联邦/联邦.md",
			currentWords: 100,
			afterWords: 106,
		});
	});

	it("空段（光秃秃的 H1）不产生写入", () => {
		const p = buildRoutePlan({
			sourcePath: "a.md",
			lines: ["# 联邦", "# 文史", "内容"],
			dateISO: "2026-10-08",
			templateContent: TEMPLATE,
			profile: prof(),
			existingPaths: [],
		});
		expect(p.items[0]).toMatchObject({ action: "skip", skipReason: "empty" });
		expect(p.items[1].action).toBe("create");
	});

	it("模板归一化重名会带出来（模态据此报错，不静默挑一个）", () => {
		const p = buildRoutePlan({
			sourcePath: "a.md",
			lines: ["# 联邦", "内容"],
			dateISO: "2026-10-08",
			templateContent: ["# 联邦", "# 1 联邦"].join("\n"),
			profile: prof(),
			existingPaths: [],
		});
		expect(p.templateDuplicates).toEqual(["联邦"]);
	});
});

// ─────────────────────── 计划一致性 与 移除指令（执行层用） ───────────────────────

describe("计划一致性 · diffRoutePlans", () => {
	const doc = ["# 联邦", "内容一二三", "# 法国", "不匹配的段"].join("\n");
	const base = "收件箱/联邦/联邦.md";

	function make(patch: Partial<RefactorRoutingProfile>, extra: Record<string, unknown> = {}) {
		return buildRoutePlan({
			sourcePath: "收件箱/2026/260926.md",
			lines: doc.split("\n"),
			dateISO: "2026-10-08",
			templateContent: "# 联邦",
			profile: prof(patch),
			existingPaths: [base],
			...extra,
		});
	}

	it("同样输入 → 无漂移", () => {
		expect(diffRoutePlans(make({}), make({}))).toEqual([]);
	});

	it("落点从「追加」变「新建」→ 报漂移（不猜，交用户重确认）", () => {
		const words = new Map([[base, 100]]);
		const approved = make({ targetWords: 0 }, { existingWords: words }); // 不限 → 追加
		const live = make({ targetWords: 1, hysteresis: 0 }, { existingWords: words }); // 装不下 → 新建
		const drift = diffRoutePlans(approved, live);
		expect(drift).toHaveLength(1);
		expect(drift[0].approved).toContain("append");
		expect(drift[0].live).toContain("create");
	});

	it("目标路径被 overrides 改了 → 报漂移", () => {
		const approved = make({});
		const live = make({ overrides: { 联邦: "归档/联邦总集" } });
		const drift = diffRoutePlans(approved, live);
		expect(drift.map((d) => d.sectionKey)).toEqual(["联邦#0"]);
	});

	it("段落消失（源文档被改短）→ 报漂移", () => {
		const approved = make({});
		const live = buildRoutePlan({
			sourcePath: "收件箱/2026/260926.md",
			lines: ["# 法国", "不匹配的段"],
			dateISO: "2026-10-08",
			templateContent: "# 联邦",
			profile: prof(),
			existingPaths: [base],
		});
		expect(diffRoutePlans(approved, live)[0].live).toBe("（该段已消失）");
	});
});

describe("移除指令 · buildRemovals", () => {
	it("跳过不搬的段，留痕指向**实际落点**（可能是 -2）", () => {
		const p = buildRoutePlan({
			sourcePath: "收件箱/2026/260926.md",
			lines: ["# 联邦", "第一段", "# 法国", "不匹配"],
			dateISO: "2026-10-08",
			templateContent: "# 联邦",
			profile: prof({ targetWords: 0 }),
			existingPaths: ["收件箱/联邦/联邦.md", "收件箱/联邦/联邦-2.md"],
			existingWords: new Map([
				["收件箱/联邦/联邦.md", 99999],
				["收件箱/联邦/联邦-2.md", 0],
			]),
		});
		const rem = buildRemovals(p.items);
		expect(rem).toHaveLength(1);
		expect(rem[0]).toMatchObject({ start: 0, end: 2 });
		// 限流传到 联邦-2 → 留痕必须写 联邦-2，否则回头查不出内容去哪了
		expect(rem[0].trace).toBe("> 本段已拆分至 [[联邦-2]]");
	});
});

describe("勾选过滤 · applySelection", () => {
	const build = () =>
		buildRoutePlan({
			sourcePath: "收件箱/2026/260926.md",
			lines: ["# 联邦", "联邦内容", "# 文史", "文史内容"],
			dateISO: "2026-10-08",
			templateContent: ["# 联邦", "# 文史"].join("\n"),
			profile: prof(),
			existingPaths: [],
		});

	it("没勾的段降级为 skip（deselected），执行层与汇总都只看勾选的", () => {
		const plan = build();
		const onlyFirst = applySelection(plan, ["联邦#0"]);
		expect(onlyFirst.items[0].action).toBe("create");
		expect(onlyFirst.items[1]).toMatchObject({
			action: "skip",
			skipReason: "deselected",
			targetPath: "",
			block: "",
		});
		expect(onlyFirst.createCount).toBe(1);
		expect(onlyFirst.appendCount).toBe(0);
		expect(onlyFirst.missingFolders).toEqual(["收件箱/联邦"]);
	});

	it("全不勾 → 一份空计划（不会误写任何文件）", () => {
		const none = applySelection(build(), []);
		expect(none.items.every((i) => i.action === "skip")).toBe(true);
		expect(none.createCount + none.appendCount).toBe(0);
	});

	it("勾选不影响原始计划（返回的是副本）", () => {
		const plan = build();
		applySelection(plan, []);
		expect(plan.items[1].action).toBe("create");
	});
});

describe("自指拦截（二次细分的前提）", () => {
	it("落点就是源文档本身 → skip/self（否则执行层会把刚写的内容覆盖掉）", () => {
		// 模拟「在 收件箱/联邦/联邦.md 里再按 H3 细分」：路由根 = 收件箱/联邦，
		// 主题 = 联邦 → 基准文件正是源文档自己
		const p = buildRoutePlan({
			sourcePath: "收件箱/联邦/联邦.md",
			lines: ["# 联邦", "## 批", "### 立法权", "内容"],
			dateISO: "2026-10-08",
			templateContent: "# 联邦",
			profile: prof(),
			existingPaths: ["收件箱/联邦/联邦.md"],
		});
		expect(p.items[0]).toMatchObject({ action: "skip", skipReason: "self" });
		// 一条都不许写：否则阶段 1 写目标、阶段 2 改源文档会把内容抹掉
		expect(p.createCount + p.appendCount).toBe(0);
	});
});

// ─────────────────────────── 抽出模块后的回归护栏 ───────────────────────────

describe("outline-sections 抽取后 note-refactor 的既有导出仍然可用", () => {
	it("collectLevelSections 从 commands/note-refactor 仍可导入且行为不变", () => {
		const lines = ["# A", "a", "## B", "b", "# C", "c"];
		const secs = collectLevelSections(lines, 1);
		expect(secs.map((s) => s.title)).toEqual(["A", "C"]);
		// end 是「下一个同/更高级标题的行号」，左闭右开（与 note-refactor 既有语义一致）
		expect(secs[0]).toMatchObject({ start: 0, end: 4 });
	});
});
