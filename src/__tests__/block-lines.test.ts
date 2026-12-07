import {
	appendBlockId,
	blockEndLine,
	displayLine,
	lineStillMatches,
	newBlockId,
	parseLines,
	pickLines,
	removeBlockId,
	type FileLines,
} from "../core/block-lines";

describe("行级索引：哪些行进索引", () => {
	it("跳过空行、单字符行与 --- 行，保留正文与列表项", () => {
		const text = ["---", "title: 甲", "---", "", "第一段话", "- 列表项", "好"].join("\n");
		const entries = parseLines(text);
		expect(entries.map((e) => e.lineNo)).toEqual([1, 4, 5]);
		expect(entries[1].text).toBe("第一段话");
	});

	it("行号是 0-based（与 metadataCache 的行号口径一致）", () => {
		expect(parseLines("甲乙\n丙丁")[1]).toEqual({ text: "丙丁", lineNo: 1 });
	});

	it("单字行进不了索引（照 a-outline：长度 <2 直接跳过）", () => {
		expect(parseLines("甲\n乙")).toEqual([]);
	});
});

describe("候选显示文本", () => {
	it("去掉列表符号、待办框、引用块前缀与行尾已有锚点", () => {
		expect(displayLine("- [ ] 待办事项")).toBe("待办事项");
		expect(displayLine("1. 有序项")).toBe("有序项");
		expect(displayLine("> 引用块里的内容")).toBe("引用块里的内容");
		expect(displayLine("正文一段 ^sb-abc123")).toBe("正文一段");
	});

	it("过长截断", () => {
		const long = "字".repeat(200);
		expect(displayLine(long, 10).endsWith("…")).toBe(true);
		expect(displayLine(long, 10).length).toBe(11);
	});
});

describe("行级匹配", () => {
	const files: [string, FileLines][] = [
		["a.md", { mtime: 1, entries: [{ text: "复利是世界第八大奇迹", lineNo: 0 }] }],
		["b.md", { mtime: 2, entries: [{ text: "知识管理", lineNo: 3 }] }],
	];

	it("按分数降序取前 N，打分返回 null 的丢弃", () => {
		const out = pickLines(files, 5, (t) => (t.includes("复利") ? 10 : t.includes("知识") ? 5 : null));
		expect(out.map((h) => h.path)).toEqual(["a.md", "b.md"]);
		expect(out[1].lineNo).toBe(3);
	});

	it("限制条数", () => {
		const out = pickLines(files, 1, () => 1);
		expect(out.length).toBe(1);
	});
});

describe("块 id", () => {
	it("sb- 前缀，6 位随机", () => {
		const id = newBlockId(new Set());
		expect(id.startsWith("sb-")).toBe(true);
		expect(id.length).toBe(9);
	});

	it("连续生成 200 个都不重复", () => {
		const seen = new Set<string>();
		for (let i = 0; i < 200; i++) seen.add(newBlockId(seen));
		expect(seen.size).toBe(200);
	});

	it("撞上已用 id 会换一个，且**不会死循环**（随机源被固定时）", () => {
		const orig = Math.random;
		Math.random = () => 0; // 每次都取到同一个字符
		const first = newBlockId(new Set());
		const second = newBlockId(new Set([first]));
		Math.random = orig;
		expect(first).toBe("sb-aaaaaa");
		expect(second).not.toBe(first);
	});
});

describe("把 id 追加到块末行", () => {
	it("正常追加：行尾加 ' ^id'", () => {
		expect(appendBlockId("甲\n乙\n", 1, "sb-abc123")).toBe("甲\n乙 ^sb-abc123\n");
	});

	it("该行已有锚点 → 不写（返回 null，交给调用方复用已有的）", () => {
		expect(appendBlockId("甲 ^sb-old\n", 0, "sb-new")).toBeNull();
	});

	it("行号越界 → 不写", () => {
		expect(appendBlockId("甲\n", 9, "sb-abc123")).toBeNull();
	});
});

describe("摘掉锚点（补锚点的撤销，G-2 必修①）", () => {
	it("只摘行尾那一枚，别的行原样", () => {
		expect(removeBlockId("甲\n乙 ^sb-abc123\n丙", "sb-abc123")).toBe("甲\n乙\n丙");
	});

	it("id 不在 → null（不写空内容）", () => {
		expect(removeBlockId("甲 ^sb-other\n", "sb-abc123")).toBeNull();
		expect(removeBlockId("甲\n", "")).toBeNull();
	});

	it("只摘第一处，保留其他锚点", () => {
		expect(removeBlockId("甲 ^sb-x\n乙 ^sb-x\n", "sb-x")).toBe("甲\n乙 ^sb-x\n");
	});
});

describe("块末行判定（id 必须落在块末，否则 Obsidian 不认）", () => {
	const sections = [
		{ type: "paragraph", position: { start: { line: 0 }, end: { line: 2 } } },
		{ type: "list", position: { start: { line: 4 }, end: { line: 6 } } },
	];

	it("段落 → 段末行", () => {
		expect(blockEndLine(sections, 1)).toBe(2);
	});

	it("列表项 → 本行（每行各自是块）", () => {
		expect(blockEndLine(sections, 5)).toBe(5);
	});

	it("不在任何 section 里 → 按本行处理", () => {
		expect(blockEndLine(sections, 99)).toBe(99);
	});
});

describe("行号漂移防护（G-1 必修①）：候选行是否还是当初那一行", () => {
	it("同一行 → true；补过锚点也算同一行", () => {
		expect(lineStillMatches("甲段\n乙段 ^sb-abc123", 1, "乙段")).toBe(true);
	});

	it("内容被换掉 / 行号越界 → false（宁可不写）", () => {
		expect(lineStillMatches("甲\n乙", 1, "丙")).toBe(false);
		expect(lineStillMatches("甲", 9, "甲")).toBe(false);
	});

	it("空白与列表符号差异不影响判定", () => {
		expect(lineStillMatches("-   列表项", 0, "- 列表项")).toBe(true);
	});
});
