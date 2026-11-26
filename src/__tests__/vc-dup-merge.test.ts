/** @jest-environment jsdom */
/**
 * VC-25 机器审查第 1 轮转任务：装饰区间「同行重叠 / 紧邻合并」回归护栏。
 *
 * 起因：判重算法把一段连续文字切成互相重叠的短组，旧 planDocDupMarks 只按 from 升序
 * 「丢弃交叠」，长片段被截短、相邻碎片各画一色 → 用户 p15「重复片段被拆得稀碎」。
 * 真实库取证：截图原文 18 区间含 8 对重叠，合并后 6 条；最密文档 136→112。
 *
 * 关键边界：跨段落的两处独立重复**绝不合并**，否则中间空行也被涂色，反而更糊。
 */
import { planDocDupMarks, DOC_DUP_MERGE_GAP, DocDupManager } from "../ui/doc-dup-decor";
import { polyfillDom } from "./_sim-dom";

polyfillDom();

type Range = [number, number];

function group(id: string, ranges: Range[], line = 1): any {
	return {
		id,
		normText: "重".repeat(24),
		rawText: "重".repeat(24),
		chars: 24,
		occurrences: ranges.map(([from, to]) => ({
			from, to, line, endLine: line,
			raw: "", singleLine: true, pickText: "", multiLine: false,
		})),
	};
}

function result(groups: any[]): any {
	return { groups, truncated: false, normChars: 1000 };
}

function lineText(n: number): string {
	return "甲".repeat(n);
}

describe("VC-25 · 同行重叠 / 紧邻区间合并", () => {
	it("合并上限是 8 字（与取证口径一致）", () => {
		expect(DOC_DUP_MERGE_GAP).toBe(8);
	});

	it("重叠区间合并成一条，且 to 扩展到最长片段（旧实现会截短）", () => {
		const r = result([group("a", [[0, 30]]), group("b", [[10, 45]])]);
		const marks = planDocDupMarks(r, lineText(50));
		expect(marks).toHaveLength(1);
		expect(marks[0].from).toBe(0);
		expect(marks[0].to).toBe(45);
		expect(marks[0].cls).toBe("vc-dupfrag vc-dupfrag-1");
		expect(marks[0].title).toContain("含 2 段");
	});

	it("同一行内间隔 ≤8 字且只有标点 → 合并", () => {
		const r = result([group("a", [[0, 30]]), group("b", [[33, 60]])]);
		const content = lineText(30) + "，，，" + "乙".repeat(27);
		const marks = planDocDupMarks(r, content);
		expect(marks).toHaveLength(1);
		expect(marks[0].to).toBe(60);
	});

	it("间隔里含换行 → 不合并（两处独立重复不能被连成一片）", () => {
		const r = result([group("a", [[0, 30]]), group("b", [[32, 60]])]);
		const content = lineText(30) + "\n\n" + "乙".repeat(28);
		const marks = planDocDupMarks(r, content);
		expect(marks).toHaveLength(2);
		expect(marks[0].to).toBe(30);
		expect(marks[1].from).toBe(32);
	});

	it("间隔 >8 字 → 不合并", () => {
		const r = result([group("a", [[0, 30]]), group("b", [[45, 70]])]);
		const marks = planDocDupMarks(r, lineText(80));
		expect(marks).toHaveLength(2);
	});

	it("不传正文时退化为「只吸收重叠」，旧调用方（单测 / 侧栏）行为不变", () => {
		expect(planDocDupMarks(result([group("a", [[0, 30]]), group("b", [[10, 40]])]))).toHaveLength(1);
		expect(planDocDupMarks(result([group("a", [[0, 30]]), group("b", [[33, 60]])]))).toHaveLength(2);
	});

	it("6 区间含 4 对重叠 → 合并后 2 条，且仍按 from 升序不交叠", () => {
		const r = result([
			group("a", [[0, 30]]), group("b", [[5, 25]]), group("c", [[8, 28]]),
			group("d", [[12, 32]]), group("e", [[10, 40]]), group("f", [[100, 130]]),
		]);
		const marks = planDocDupMarks(r, lineText(140));
		expect(marks).toHaveLength(2);
		for (let i = 1; i < marks.length; i++) {
			expect(marks[i - 1].from).toBeLessThan(marks[i].from);
			expect(marks[i - 1].to).toBeLessThanOrEqual(marks[i].from);
		}
	});
});

describe("VC-25 · 真实管线不误连", () => {
	const ACTIVE = "笔记.md";
	const SENTENCE = "这一段文字是用来测试文档内重复片段高亮的它足够长以便超过默认阈值";

	function mkPlugin(): any {
		return {
			settings: { docDupHighlight: true, docDupMinLength: 20, trackExtensions: ["md"] },
			app: { workspace: { getLeavesOfType: () => [], getActiveViewOfType: () => ({ file: { path: ACTIVE } }) } },
			addStatusBarItem: () => document.createElement("div"),
		};
	}

	it("两段重复之间隔着换行 → 下发仍是 2 个装饰，不是 1 条连片", () => {
		const mgr = new DocDupManager(mkPlugin() as never);
		const dispatched: any[] = [];
		const view = {
			state: { doc: { toString: () => `${SENTENCE}\n\n${SENTENCE}` } },
			dispatch: (tr: any) => dispatched.push(tr),
		};
		(mgr as unknown as { apply: (p: string, v: unknown) => void }).apply(ACTIVE, view);
		const effects = dispatched[0].effects;
		const set = Array.isArray(effects) ? effects[0].value : effects.value;
		expect(set.size).toBe(2);
	});
});
