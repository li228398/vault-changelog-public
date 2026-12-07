// 智能自动补全的护栏测试：分词 / 打分 / 围栏 / 抑制 / 排序 / 当前文档候选。
// 这些都是纯函数（core/completion 不依赖 obsidian），便于把「智能」的判定规则钉住，
// 防止后续调权重或改匹配策略时把「中文不弹」「代码块不弹」这类关键契约改坏。

import { TFile } from "obsidian";
import {
	BUILTIN_DICTIONARY,
	detectFence,
	detectFrontMatter,
	matchScore,
	naturalCompare,
	parseDictionary,
	parseFmValueLine,
	parseSuppressRules,
	rank,
	shouldSuppress,
	tokenize,
	type CompletionCandidate,
	type SuppressOptions,
} from "../core/completion";
import {
	buildDocCandidates,
	buildFrontMatterKeys,
	buildFrontMatterValues,
	buildSemanticCandidates,
} from "../ui/completion-suggest";

/** 造一个够用的假 plugin：语义 provider 只用到 vault 文件列表与已有设置。 */
function fakePlugin(
	files: { path: string; basename: string; mtime: number }[],
	over: Record<string, unknown> = {},
): any {
	const asFile = (f: { path: string; basename: string; mtime: number }) =>
		Object.assign(new TFile(), { path: f.path, basename: f.basename, stat: { mtime: f.mtime } });
	return {
		app: {
			vault: {
				getMarkdownFiles: () => files.map(asFile),
				getAbstractFileByPath: (p: string) => {
					const hit = files.find((f) => f.path === p);
					return hit ? asFile(hit) : null;
				},
			},
		},
		settings: {
			ignoreFolders: [],
			favoriteNotes: [],
			savedPhrases: [],
			staging: { importantDates: [] },
			...over,
		},
	};
}

function opts(over: Partial<SuppressOptions> = {}): SuppressOptions {
	return {
		minChars: 2,
		suppressDuringIme: true,
		suppressInCodeBlock: true,
		suppressInMath: true,
		suppressLinePrefixes: [">", "-", "+"],
		suppressLinePatterns: [/^---$/, /^\|/],
		...over,
	};
}

describe("智能补全：分词（中文无空格，走 bigram）", () => {
	it("中英混排：英文整词 + 中文 bigram 都要有", () => {
		const t = tokenize("我在做知识管理 Obsidian");
		expect(t).toContain("obsidian");
		expect(t).toContain("知识");
		expect(t).toContain("识管");
	});
	it("单字中文不丢", () => {
		expect(tokenize("我 a")).toContain("我");
	});
});

describe("智能补全：匹配打分", () => {
	it("前缀命中高于中途命中", () => {
		expect(matchScore("知识", "知识管理")).toBeGreaterThan(matchScore("知识", "我的知识库"));
	});
	it("完全不相关得 0（避免沾边就推荐）", () => {
		expect(matchScore("zzz", "知识管理")).toBe(0);
	});
	it("空输入得 0", () => {
		expect(matchScore("", "知识管理")).toBe(0);
	});
});

describe("智能补全：围栏判定", () => {
	it("三引号围栏内视为代码块", () => {
		expect(detectFence(["```", "const a = 1"], 1, 5).code).toBe(true);
	});
	it("行内代码：光标前奇数个反引号", () => {
		expect(detectFence(["a `b"], 0, 3).code).toBe(true);
	});
	it("$$ 围栏内视为公式块", () => {
		expect(detectFence(["$$", "x=1"], 1, 1).math).toBe(true);
	});
	it("普通正文既不在代码也不在公式", () => {
		const r = detectFence(["知识管理"], 0, 4);
		expect(r.code).toBe(false);
		expect(r.math).toBe(false);
	});
	it("混用 ``` 与 ~~~ 时按类型分别配对（G-1：合并计数会把开/关数成一对）", () => {
		// ``` 开、~~~ 关：旧的合并计数 = 2 → 误判「不在代码块内」，补全就会弹进代码里
		expect(detectFence(["```", "code", "~~~", "还在代码里"], 3, 2).code).toBe(true);
		expect(detectFence(["~~~", "code", "~~~", "已经关了"], 3, 2).code).toBe(false);
	});
});

describe("智能补全：抑制（「不弹」优先于「弹」）", () => {
	it("输入法组字期间不弹 —— 中文刚需", () => {
		expect(
			shouldSuppress({
				lines: ["知识"],
				line: 0,
				ch: 2,
				query: "知识",
				imeOn: true,
				opts: opts(),
			}),
		).toBe(true);
	});
	it("代码块内不弹", () => {
		expect(
			shouldSuppress({
				lines: ["```", "const 知识 = 1"],
				line: 1,
				ch: 10,
				query: "知识",
				imeOn: false,
				opts: opts(),
			}),
		).toBe(true);
	});
	it("行首为引用符时不弹", () => {
		expect(
			shouldSuppress({
				lines: ["> 引用知识"],
				line: 0,
				ch: 6,
				query: "知识",
				imeOn: false,
				opts: opts(),
			}),
		).toBe(true);
	});
	it("整行命中抑制模式（表格行）不弹", () => {
		expect(
			shouldSuppress({
				lines: ["| 知识 | 1 |"],
				line: 0,
				ch: 4,
				query: "知识",
				imeOn: false,
				opts: opts(),
			}),
		).toBe(true);
	});
	it("字数不足不弹", () => {
		expect(
			shouldSuppress({
				lines: ["知"],
				line: 0,
				ch: 1,
				query: "知",
				imeOn: false,
				opts: opts(),
			}),
		).toBe(true);
	});
	it("普通正文照常弹", () => {
		expect(
			shouldSuppress({
				lines: ["知识管理"],
				line: 0,
				ch: 4,
				query: "知识",
				imeOn: false,
				opts: opts(),
			}),
		).toBe(false);
	});
});

describe("智能补全：排序", () => {
	const cands: CompletionCandidate[] = [
		{ text: "知识管理", scope: "currentFile", prior: 0.9 },
		{ text: "我的知识库", scope: "currentFile", prior: 0.2 },
		{ text: "完全无关", scope: "currentFile", prior: 1 },
	];
	const rankOpts = {
		scopeWeights: { currentFile: 1 },
		minScore: 0.35,
		maxSuggestions: 10,
		fuzzy: true,
	};

	it("低于最小匹配分数的候选直接丢弃", () => {
		const r = rank(cands, "知识", rankOpts);
		expect(r.map((x) => x.text)).not.toContain("完全无关");
	});
	it("前缀命中排在前面", () => {
		const r = rank(cands, "知识", rankOpts);
		expect(r[0].text).toBe("知识管理");
	});
	it("条数上限生效", () => {
		const r = rank(cands, "知识", { ...rankOpts, maxSuggestions: 1 });
		expect(r.length).toBe(1);
	});
	it("关掉模糊匹配后只保留包含输入串的候选", () => {
		const r = rank(cands, "知识", { ...rankOpts, fuzzy: false });
		expect(r.every((x) => x.text.includes("知识"))).toBe(true);
	});
	it("同文本多来源合并，来源全部保留", () => {
		const dup: CompletionCandidate[] = [
			{ text: "知识管理", scope: "currentFile" },
			{ text: "知识管理", scope: "semantic" },
		];
		const r = rank(dup, "知识", { ...rankOpts, scopeWeights: { currentFile: 1, semantic: 0.8 } });
		expect(r.length).toBe(1);
		expect(r[0].scopes).toContain("currentFile");
		expect(r[0].scopes).toContain("semantic");
	});
});

describe("智能补全：自然序（数字感知，2026-10-31 收口）", () => {
	it("数字段按数值比较：1 排在 10 之前（第1章 同理）", () => {
		expect(naturalCompare("1城市规划包括其它杂谈", "10法律法规")).toBeLessThan(0);
		expect(naturalCompare("第1章", "第10章")).toBeLessThan(0);
		expect(naturalCompare("10", "1")).toBeGreaterThan(0);
	});
	it("相同前缀返回 0，纯文字不退化成乱序", () => {
		expect(naturalCompare("城市", "城市")).toBe(0);
		expect(["b", "a"].sort(naturalCompare)).toEqual(["a", "b"]);
	});
	it("排序同分时「1…」压过「10… / 11…」—— 否则用户看到先出 10/11", () => {
		// 「1城市…」「10法规…」「11常识」的 matchScore 都是 0.7（前缀命中 + 位置 1 + bigram 覆盖 0），
		// 同分若不决胜 → 退化成扫描顺序，正是用户投诉的"输入 1 先出 10/11/12"。
		const cands: CompletionCandidate[] = [
			{ text: "10法律法规", scope: "currentFile" },
			{ text: "11常识", scope: "currentFile" },
			{ text: "1城市规划包括其它杂谈", scope: "currentFile" },
		];
		const r = rank(cands, "1", {
			scopeWeights: { currentFile: 1 },
			minScore: 0.35,
			maxSuggestions: 10,
			fuzzy: true,
		});
		expect(r[0].text).toBe("1城市规划包括其它杂谈");
	});
});

describe("智能补全：抑制规则解析", () => {
	it("前缀按 | 切分，坏正则被忽略而不是让设置崩掉", () => {
		const r = parseSuppressRules(">|-", "^---$\n(((坏正则");
		expect(r.prefixes).toEqual([">", "-"]);
		expect(r.patterns.length).toBe(1);
	});
});

describe("智能补全：当前文档候选", () => {
	it("英文词与中文段都能提取，小标题置顶", () => {
		const items = buildDocCandidates(
			"我在做知识管理，也在用 Obsidian。\n知识管理很重要。",
			["知识管理"],
		);
		expect(items[0].text).toBe("知识管理");
		expect(items.some((i) => i.text === "Obsidian")).toBe(true);
	});
	it("超长中文段按 4 字滑窗取，不产出整句候选", () => {
		const long = "这是一段非常长的中文内容没有任何标点符号分隔需要被切成较短的候选片段";
		const items = buildDocCandidates(long, []);
		expect(items.every((i) => i.text.length <= 10)).toBe(true);
	});
	it("候选数量有上限（防止大文档候选爆炸）", () => {
		const big = Array.from({ length: 2000 }, (_, i) => `词条${i} `).join("");
		expect(buildDocCandidates(big, []).length).toBeLessThanOrEqual(200);
	});
});

describe("智能补全：语义实体候选（插件独有，Various Complements 拿不到）", () => {
	const now = Date.now();
	const day = 86_400_000;

	it("最近改动：越新排越前，且带天数说明", () => {
		const items = buildSemanticCandidates(
			fakePlugin([
				{ path: "旧.md", basename: "旧", mtime: now - 20 * day },
				{ path: "新.md", basename: "新", mtime: now - day },
			]),
		);
		const recent = items.filter((i) => (i.desc ?? "").includes("最近改动"));
		expect(recent[0].text).toBe("新");
		expect(recent[0].freshness ?? 0).toBeGreaterThan(recent[1].freshness ?? 0);
	});

	it("7 天内改动的语义权重明显高于更早的", () => {
		const items = buildSemanticCandidates(
			fakePlugin([
				{ path: "a.md", basename: "a", mtime: now - 2 * day },
				{ path: "b.md", basename: "b", mtime: now - 25 * day },
			]),
		);
		const a = items.find((i) => i.text === "a");
		const b = items.find((i) => i.text === "b");
		expect(a?.semantic ?? 0).toBeGreaterThan(b?.semantic ?? 0);
	});

	it("收藏笔记进入候选并标注来源", () => {
		const items = buildSemanticCandidates(
			fakePlugin([{ path: "x.md", basename: "x", mtime: now }], {
				favoriteNotes: [{ path: "x.md", addedAt: new Date().toISOString() }],
			}),
		);
		expect(items.some((i) => i.text === "x" && i.desc === "已收藏")).toBe(true);
	});

	it("待查片段：显示用备注名，插入仍用原文", () => {
		const items = buildSemanticCandidates(
			fakePlugin([], {
				savedPhrases: [{ id: "p1", text: "很长的原文片段", note: "重复段落", createdAt: "" }],
			}),
		);
		const hit = items.find((i) => i.desc === "待查片段");
		expect(hit?.display).toBe("重复段落");
		expect(hit?.text).toBe("很长的原文片段");
	});

	it("重要日期批次名进入候选", () => {
		const items = buildSemanticCandidates(
			fakePlugin([], {
				staging: { importantDates: [{ id: "d1", label: "项目X启动", start: "2026-01-01" }] },
			}),
		);
		expect(items.some((i) => i.text === "项目X启动")).toBe(true);
	});

	it("忽略文件夹里的笔记不进语义候选", () => {
		const items = buildSemanticCandidates(
			fakePlugin([{ path: "归档/旧.md", basename: "旧", mtime: now }], {
				ignoreFolders: ["归档"],
			}),
		);
		expect(items.some((i) => i.text === "旧")).toBe(false);
	});
});

describe("智能补全：frontmatter 判定（全库维度，VC 只能补当前文件）", () => {
	it("两个 --- 之间才算 frontmatter", () => {
		const lines = ["---", "status: 在读", "---", "正文"];
		expect(detectFrontMatter(lines, 1).inFrontMatter).toBe(true);
	});
	it("围栏行本身不算，围栏之后也不算", () => {
		const lines = ["---", "status: 在读", "---", "正文"];
		expect(detectFrontMatter(lines, 0).inFrontMatter).toBe(false);
		expect(detectFrontMatter(lines, 3).inFrontMatter).toBe(false);
	});
	it("首行不是 --- 或缺少结束围栏 → 不是 frontmatter", () => {
		expect(detectFrontMatter(["正文"], 0).inFrontMatter).toBe(false);
		expect(detectFrontMatter(["---", "a: 1"], 1).inFrontMatter).toBe(false);
	});

	it("补值：光标在冒号之后才解析出键与已输入的值", () => {
		const r = parseFmValueLine("status: 在读", 9);
		expect(r?.key).toBe("status");
		expect(r?.query).toBe("在");
	});
	it("光标还在键那一侧 → 不是补值（应走补键）", () => {
		expect(parseFmValueLine("status: 在读", 6)).toBeNull();
	});
	it("还没写冒号 → 不是补值", () => {
		expect(parseFmValueLine("status", 6)).toBeNull();
	});
});

describe("智能补全：frontmatter 键 / 值候选", () => {
	/** 造一个只提供 frontmatter 的假 app。 */
	const fmApp = (map: Record<string, Record<string, unknown>>): any => {
		const files = Object.keys(map).map((p) =>
			Object.assign(new TFile(), {
				path: p,
				basename: p.replace(/\.md$/, ""),
				stat: { mtime: 0 },
			}),
		);
		return {
			vault: { getMarkdownFiles: () => files },
			metadataCache: { getFileCache: (f: any) => ({ frontmatter: map[f.path] }) },
		};
	};

	it("键：汇总全库，用得多的排前面", () => {
		const items = buildFrontMatterKeys(
			fmApp({ "a.md": { tags: [], status: "在读" }, "b.md": { tags: [] } }),
		);
		const tags = items.find((i) => i.text === "tags");
		const status = items.find((i) => i.text === "status");
		expect(tags?.desc).toContain("2 篇");
		expect(status?.desc).toContain("1 篇");
		expect(tags?.prior ?? 0).toBeGreaterThan(status?.prior ?? 0);
	});
	it("键：跳过 Obsidian 注入的 position", () => {
		const items = buildFrontMatterKeys(fmApp({ "a.md": { position: {}, tags: [] } }));
		expect(items.some((i) => i.text === "position")).toBe(false);
	});
	it("值：按出现次数排序", () => {
		const items = buildFrontMatterValues(
			fmApp({ "a.md": { status: "已读" }, "b.md": { status: "在读" }, "c.md": { status: "已读" } }),
			"status",
		);
		expect(items[0].text).toBe("已读");
		expect(items[1].text).toBe("在读");
	});
	it("值：数组会摊平，嵌套对象跳过", () => {
		const items = buildFrontMatterValues(
			fmApp({ "a.md": { tags: ["甲", "乙"], meta: { x: 1 } } }),
			"tags",
		);
		expect(items.map((i) => i.text)).toEqual(expect.arrayContaining(["甲", "乙"]));
		const meta = buildFrontMatterValues(fmApp({ "a.md": { meta: { x: 1 } } }), "meta");
		expect(meta.length).toBe(0);
	});
});

describe("智能补全：自定义词典解析", () => {
	const OPTS = { colDelim: "|", insertDelim: "=>" };

	it("显示 / 插入 / 别名 / 说明 四列都能拆出来", () => {
		const r = parseDictionary("co-note => > [!NOTE] $END$ | 重点,笔记 | 重点块", OPTS);
		expect(r.length).toBe(1);
		expect(r[0].display).toBe("co-note");
		expect(r[0].insert).toBe("> [!NOTE] $END$");
		expect(r[0].aliases).toEqual(["重点", "笔记"]);
		expect(r[0].desc).toBe("重点块");
	});
	it("没有 => 时显示与插入相同", () => {
		const r = parseDictionary("术语", OPTS);
		expect(r[0].display).toBe("术语");
		expect(r[0].insert).toBe("术语");
	});
	it("注释行与空行被忽略", () => {
		const r = parseDictionary("# 注释\n\n术语\n", OPTS);
		expect(r.length).toBe(1);
		expect(r[0].display).toBe("术语");
	});
	it("+= 开头是隐藏条目（只作别名映射）", () => {
		const r = parseDictionary("+= 长文本 => 短别名", OPTS);
		expect(r[0].hidden).toBe(true);
		expect(r[0].display).toBe("长文本");
	});
	it("\\n 转成真换行，$END$ 保留为光标位符号", () => {
		const r = parseDictionary("co => > [!NOTE]\\n> $END$", OPTS);
		expect(r[0].insert).toBe("> [!NOTE]\n> $END$");
		expect(r[0].insert).toContain("$END$");
	});
	it("内置词典本身能被解析，且含 callout 片段", () => {
		const r = parseDictionary(BUILTIN_DICTIONARY, OPTS);
		expect(r.length).toBeGreaterThan(5);
		expect(r.some((e) => e.display === "co-note")).toBe(true);
		// 内置条目必须真的能换行，否则插入会变成一行死文本
		expect(r.find((e) => e.display === "co-note")?.insert).toContain("\n");
	});
});

describe("智能补全：词典条目作用域（第 4 列）", () => {
	const OPTS = { colDelim: "|", insertDelim: "=>" };

	it("第 4 列 fm / body 能被解析出来", () => {
		const r = parseDictionary(
			"模板 => ---\\ntitle: $END$ | 书模板 | 读书模板 | fm\n片段 => > [!NOTE] $END$ | 重点 | 提示块 | body",
			OPTS,
		);
		expect(r[0].scope).toBe("fm");
		expect(r[1].scope).toBe("body");
	});

	it("不写第 4 列 = 都生效", () => {
		expect(parseDictionary("术语", OPTS)[0].scope).toBeUndefined();
	});

	it("内置的 frontmatter 模板必须标 fm，否则会被插进正文破坏文档", () => {
		const r = parseDictionary(BUILTIN_DICTIONARY, OPTS);
		expect(r.find((e) => e.display === "fm-book")?.scope).toBe("fm");
	});
});

describe("智能补全：抑制正则无状态", () => {
	it("解析出的正则不带 g / y，连续匹配结果稳定", () => {
		const r = parseSuppressRules("", "知识");
		expect(r.patterns[0].flags).not.toMatch(/[gy]/);
		expect(r.patterns[0].test("知识管理")).toBe(r.patterns[0].test("知识管理"));
	});
});

describe("智能补全：frontmatter 列表项补的是值", () => {
	it("有父键：回溯出父键与正在输入的值", () => {
		const r = parseFmValueLine("  - 读书", 6, ["---", "tags:"]);
		expect(r?.key).toBe("tags");
		expect(r?.query).toBe("读书");
	});
	it("没有父键：返回 null（不该退化成补键）", () => {
		expect(parseFmValueLine("  - 读书", 6, ["---"])).toBeNull();
	});
	it("父键缩进不小于列表项时不串到别的键", () => {
		expect(parseFmValueLine("  - 读书", 6, ["---", "    other:"])).toBeNull();
	});
});
