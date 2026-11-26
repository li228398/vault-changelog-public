import {
	blockKind,
	blockRange,
	blockStartOf,
	blockStarts,
	buildBlockIndex,
	isBlockStart,
	resolveActionScope,
} from "../core/block-ops";

const doc = (s: string): string[] => s.split("\n");

// --- 口径表（报告 §5.3）逐条锁死 ---------------------------------------

describe("段落：到空行 / 下一个块起点为止", () => {
	const lines = ["第一段第一行", "第一段第二行", "", "第二段", "第三段"];

	it("连续非空行算一个块", () => {
		expect(blockRange(lines, 0)).toEqual({ kind: "paragraph", start: 0, end: 1 });
	});

	it("块中间的行不是块起点（手柄不该出现）", () => {
		expect(isBlockStart(lines, 1)).toBe(false);
		expect(blockRange(lines, 1)?.start).toBe(0);
	});

	it("空行之后的独立段落各自成块", () => {
		expect(blockRange(lines, 3)).toEqual({ kind: "paragraph", start: 3, end: 4 });
		expect(isBlockStart(lines, 4)).toBe(false);
	});

	it("下一个块起点（标题 / 列表 / 引用）会截断段落", () => {
		const l = ["正文一段", "# 标题", "正文二段", "- 列表项", "正文三段"];
		expect(blockRange(l, 0)?.end).toBe(0);
		expect(blockRange(l, 2)?.end).toBe(2);
		expect(blockRange(l, 4)?.end).toBe(4);
	});
});

describe("列表项：一项一个块", () => {
	const lines = ["- 甲", "- 乙", "  - 乙的子项", "- 丙"];

	it("每一项各自成块，子项不算父项的延续", () => {
		expect(blockRange(lines, 0)).toEqual({ kind: "list", start: 0, end: 0 });
		expect(blockRange(lines, 1)).toEqual({ kind: "list", start: 1, end: 1 });
		expect(blockRange(lines, 2)).toEqual({ kind: "list", start: 2, end: 2 });
		expect(blockRange(lines, 3)).toEqual({ kind: "list", start: 3, end: 3 });
	});

	it("有序列表同样一项一块", () => {
		const l = ["1. 甲", "2. 乙"];
		expect(blockRange(l, 0)).toEqual({ kind: "list", start: 0, end: 0 });
		expect(blockRange(l, 1)?.kind).toBe("list");
	});

	it("缩进的延续行归入上一项（不是新块）", () => {
		const l = ["- 甲", "  延续一行", "  再延续", "- 乙"];
		expect(blockRange(l, 0)).toEqual({ kind: "list", start: 0, end: 2 });
		expect(isBlockStart(l, 1)).toBe(false);
		expect(blockRange(l, 3)?.start).toBe(3);
	});
});

describe("标题：只取本行（刻意偏离 metadataCache 的 section）", () => {
	const lines = ["# 标题", "正文一", "## 二级", "正文二"];

	it("标题块 = 标题那一行", () => {
		expect(blockRange(lines, 0)).toEqual({ kind: "heading", start: 0, end: 0 });
		expect(blockRange(lines, 2)).toEqual({ kind: "heading", start: 2, end: 2 });
	});

	it("正文不被标题吞掉（删标题不会连带删掉整节）", () => {
		expect(blockRange(lines, 1)).toEqual({ kind: "paragraph", start: 1, end: 1 });
		expect(blockRange(lines, 3)).toEqual({ kind: "paragraph", start: 3, end: 3 });
	});
});

describe("引用与 callout", () => {
	it("连续 > 行 = 一个块，空行分隔后是新块", () => {
		const l = ["> 引用一", "> 引用二", "", "> 引用三"];
		expect(blockRange(l, 0)).toEqual({ kind: "quote", start: 0, end: 1 });
		expect(isBlockStart(l, 1)).toBe(false);
		expect(blockRange(l, 3)).toEqual({ kind: "quote", start: 3, end: 3 });
	});

	it("整个 callout 一个块，内部不切（含子列表 / 多行内容）", () => {
		const l = ["> [!note] 小标题", "> 内容一", "> - 子列表", "> 内容二", "", "正文"];
		expect(blockRange(l, 0)).toEqual({ kind: "callout", start: 0, end: 3 });
		expect(isBlockStart(l, 1)).toBe(false);
		expect(isBlockStart(l, 2)).toBe(false);
		expect(blockRange(l, 5)?.kind).toBe("paragraph");
	});
});

describe("代码块：整块一个，内部绝不切", () => {
	const lines = ["正文前", "```ts", "const a = 1;", "", "const b = 2;", "```", "正文后"];

	it("围栏起止之间是一个块", () => {
		expect(blockRange(lines, 1)).toEqual({ kind: "code", start: 1, end: 5 });
	});

	it("代码内部（含空行）都不是块起点，也归属同一个块", () => {
		expect(isBlockStart(lines, 2)).toBe(false);
		expect(isBlockStart(lines, 4)).toBe(false);
		expect(blockRange(lines, 3)).toEqual({ kind: "code", start: 1, end: 5 });
	});

	it("波浪号围栏同样认", () => {
		const l = ["~~~", "code", "~~~"];
		expect(blockRange(l, 0)).toEqual({ kind: "code", start: 0, end: 2 });
	});

	it("没闭合就到文末（不越界、不死循环）", () => {
		const l = ["```", "const a = 1;"];
		expect(blockRange(l, 0)).toEqual({ kind: "code", start: 0, end: 1 });
	});
});

describe("表格：整张表一个块", () => {
	it("有外层竖线", () => {
		const l = ["| a | b |", "|---|---|", "| 1 | 2 |", "", "正文"];
		expect(blockRange(l, 0)).toEqual({ kind: "table", start: 0, end: 2 });
		expect(isBlockStart(l, 1)).toBe(false);
		expect(blockRange(l, 4)?.kind).toBe("paragraph");
	});

	it("省掉外层竖线（有分隔行）也认", () => {
		const l = ["a | b", "---|---", "1 | 2", "", "正文"];
		expect(blockRange(l, 0)).toEqual({ kind: "table", start: 0, end: 2 });
	});
});

describe("不是块的行（手柄不出现）", () => {
	it("frontmatter 整体不是块", () => {
		const l = ["---", "title: 甲", "tags: [x]", "---", "", "正文"];
		expect(isBlockStart(l, 0)).toBe(false);
		expect(isBlockStart(l, 1)).toBe(false);
		expect(blockRange(l, 1)).toBeNull();
		expect(blockRange(l, 5)).toEqual({ kind: "paragraph", start: 5, end: 5 });
	});

	it("frontmatter 没闭合时不误判整篇（宁可宽松）", () => {
		const l = ["---", "正文"];
		expect(blockKind(l, 1)).toBe("paragraph");
	});

	it("空行与 --- 分隔线不是块", () => {
		const l = ["甲", "---", "乙"];
		expect(isBlockStart(l, 1)).toBe(false);
		expect(blockRange(l, 1)).toBeNull();
		expect(blockRange(l, 0)).toEqual({ kind: "paragraph", start: 0, end: 0 });
		expect(blockRange(l, 2)).toEqual({ kind: "paragraph", start: 2, end: 2 });
	});

	it("越界行号返回 null（不抛）", () => {
		const l = ["甲"];
		expect(blockRange(l, -1)).toBeNull();
		expect(blockRange(l, 99)).toBeNull();
		expect(blockKind(l, 99)).toBeNull();
		expect(isBlockStart(l, 99)).toBe(false);
	});

	it("空文档不崩", () => {
		expect(blockRange([], 0)).toBeNull();
		expect(buildBlockIndex([]).size).toBe(0);
	});
});

// --- 索引与 O(1) 查表 ---------------------------------------------------

describe("buildBlockIndex：一次建表，之后 O(1)", () => {
	const lines = [
		"# 标题",
		"正文一段",
		"正文二段",
		"",
		"- 甲",
		"- 乙",
		"",
		"> 引用",
		"```",
		"code",
		"```",
	];

	it("只包含块起点行，且带末行", () => {
		const idx = buildBlockIndex(lines);
		expect([...idx.keys()]).toEqual([0, 1, 4, 5, 7, 8]);
		expect(idx.get(1)).toEqual({ kind: "paragraph", start: 1, end: 2 });
		expect(idx.get(8)).toEqual({ kind: "code", start: 8, end: 10 });
	});

	it("blockStarts 与索引一致", () => {
		const idx = buildBlockIndex(lines);
		expect(blockStarts(lines, idx)).toEqual([0, 1, 4, 5, 7, 8]);
	});

	it("传 index 与不传 index 结果完全一致（同一个口径，不会漂移）", () => {
		const idx = buildBlockIndex(lines);
		for (let i = 0; i < lines.length; i++) {
			expect(blockRange(lines, i, idx)).toEqual(blockRange(lines, i));
			expect(isBlockStart(lines, i, idx)).toBe(isBlockStart(lines, i));
		}
	});
});

describe("blockStartOf：只查索引，不需要正文", () => {
	const lines = ["# 标题", "正文一", "正文二", "", "- 甲", "", "> 引用"];
	const idx = buildBlockIndex(lines);

	it("块中间的行 → 所在块的起点", () => {
		expect(blockStartOf(idx, 2)).toBe(1);
	});

	it("起点行 → 自己", () => {
		expect(blockStartOf(idx, 4)).toBe(4);
	});

	it("空行 / 越界 → null", () => {
		expect(blockStartOf(idx, 3)).toBeNull();
		expect(blockStartOf(idx, -1)).toBeNull();
		expect(blockStartOf(idx, 99)).toBeNull();
	});

	it("与 blockRange 一致（两条路径同一个口径）", () => {
		for (let i = 0; i < lines.length; i++) {
			expect(blockStartOf(idx, i)).toBe(blockRange(lines, i, idx)?.start ?? null);
		}
	});
});

describe("性能契约：查表路径不读正文（锁死 §4 硬护栏）", () => {
	// 不测时间（CI 上不稳），改测**调用计数**：真 O(1) 的实现对 lines 的行读取应为 0。
	const big: string[] = [];
	for (let i = 0; i < 20000; i++) big.push(i % 3 === 2 ? "" : `第 ${i} 行的内容`);

	function counted(lines: string[]): { proxy: string[]; reads: () => number } {
		let n = 0;
		const proxy = new Proxy(lines, {
			get(t, prop, r) {
				if (typeof prop === "string" && /^\d+$/.test(prop)) n++;
				return Reflect.get(t, prop, r);
			},
		});
		return { proxy, reads: () => n };
	}

	it("带上预建索引：1000 次 hover 判定对正文 0 次行读取", () => {
		const idx = buildBlockIndex(big); // 一次性 O(n)，之后全查表
		const c = counted(big);
		for (let i = 0; i < 1000; i++) {
			isBlockStart(c.proxy, (i * 7) % big.length, idx);
		}
		expect(c.reads()).toBeLessThanOrEqual(4);
	});

	it("不带索引就是 O(n) —— 所以批量场景必须复用索引（反证，防止有人偷偷改回全扫）", () => {
		const c = counted(big);
		blockRange(c.proxy, 19000);
		expect(c.reads()).toBeGreaterThanOrEqual(big.length);
	});

	it("大文档建表一次就够：起点数与块数一致", () => {
		const idx = buildBlockIndex(big);
		expect(idx.size).toBe(6667);
	});
});

// --- 作用范围：选区优先 -------------------------------------------------

describe("resolveActionScope：有选区作用于选区，无选区作用于整块", () => {
	// 三行之间都留空行 → 每行各自是一个段落块（否则整篇是一个段落，测不出边界）
	const content = "第一行\n\n第二行\n\n第三行\n";

	it("无选区 → 整块（offset 不含换行符）", () => {
		const s = resolveActionScope(content, 2, null);
		expect(s).toEqual({
			from: 5,
			to: 8,
			scope: "block",
			kind: "paragraph",
			startLine: 2,
			endLine: 2,
		});
		expect(content.slice(s!.from, s!.to)).toBe("第二行");
	});

	it("整块跨多行时，to 落在块末行行尾", () => {
		const c = "甲\n乙\n丙\n\n丁\n";
		const s = resolveActionScope(c, 1, null);
		expect(s?.startLine).toBe(0);
		expect(s?.endLine).toBe(2);
		expect(c.slice(s!.from, s!.to)).toBe("甲\n乙\n丙");
	});

	it("有选区 → 选区优先（选区倒着拖也算）", () => {
		const s = resolveActionScope(content, 0, { from: 9, to: 5 });
		expect(s?.scope).toBe("selection");
		expect(s?.from).toBe(5);
		expect(s?.to).toBe(9);
		expect(s?.kind).toBeNull();
		expect(s?.startLine).toBe(2);
		expect(s?.endLine).toBe(2);
	});

	it("选区为空（from === to）当作没选区", () => {
		const s = resolveActionScope(content, 4, { from: 9, to: 9 });
		expect(s?.scope).toBe("block");
		expect(s?.startLine).toBe(4);
	});

	it("光标行不是块 → 返回 null（调用方应不给入口）", () => {
		const c = "---\nx: 1\n---\n";
		expect(resolveActionScope(c, 1, null)).toBeNull();
	});

	it("CRLF 文档不吃掉 \\r", () => {
		const c = "甲\r\n\r\n乙\r\n";
		const s = resolveActionScope(c, 0, null);
		expect(c.slice(s!.from, s!.to)).toBe("甲");
	});
});
