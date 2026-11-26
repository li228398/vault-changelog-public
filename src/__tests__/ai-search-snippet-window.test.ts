/** @jest-environment jsdom */
/**
 * 高级搜索 · 收起态摘要「围绕命中取窗口」契约
 * ------------------------------------------------------------------
 * 真实问题（2026-09-28 用户反馈）：结果卡收起态直接渲染整段、由 CSS 截成 2 行，
 * 命中若落在段落后半段就被截掉 → 必须点「展开」才看得到命中（「命中位置不对」）。
 *
 * 契约：`hitWindowText` 把窗口移到命中处，命中出现在窗口前部（≈18 字前置上下文内），
 * 使命中在收起态的前两行内可见；两侧被截断时补省略号；无命中时原样返回。
 */
import { AiSearchView } from "../views/ai-search-view";
import { polyfillDom } from "./_sim-dom";

polyfillDom();

function mkView(): any {
	return Object.create(AiSearchView.prototype) as any;
}

describe("高级搜索 · 收起态摘要围绕命中取窗口", () => {
	it("命中在段落后半段时，窗口把命中挪到前部（收起两行内可见）", () => {
		const v = mkView();
		const para = "甲".repeat(300) + "联邦制" + "乙".repeat(200);
		const win = v.hitWindowText(para, ["联邦制"]);
		const i = win.indexOf("联邦制");
		expect(i).toBeGreaterThan(-1);
		expect(i).toBeLessThanOrEqual(20); // ≈18 字前置上下文
		expect(win.startsWith("…")).toBe(true);
		expect(win.endsWith("…")).toBe(true);
	});

	it("命中在段首：不加前置省略号", () => {
		const v = mkView();
		const win = v.hitWindowText("联邦制是复合制的一种", ["联邦制"]);
		expect(win.startsWith("…")).toBe(false);
		expect(win).toContain("联邦制");
	});

	it("没有命中时原样返回（不误裁）", () => {
		const v = mkView();
		expect(v.hitWindowText("完全无关的一段文字", ["X"])).toBe("完全无关的一段文字");
	});
});

describe("高级搜索 · 片段模式（整串短语检索）", () => {
	it("列出短语在正文中的**所有**出现位置（非重叠）", () => {
		const v = mkView();
		// 开头(0,1) xxx(2-4) 中间(5,6) xxx(7-9) 结尾(10,11) xxx(12-14)
		expect(v.findPhraseHits("开头xxx中间xxx结尾xxx", "xxx")).toEqual([2, 7, 12]);
	});

	it("含 ASCII 字母时大小写不敏感；中文不做折叠", () => {
		const v = mkView();
		expect(v.findPhraseHits("Hello hello", "hello")).toEqual([0, 6]);
	});

	it("空正文 / 空短语返回空数组（不误报）", () => {
		const v = mkView();
		expect(v.findPhraseHits("abc", "")).toEqual([]);
		expect(v.findPhraseHits("", "abc")).toEqual([]);
	});

	it("命中窗口包住命中处", () => {
		const v = mkView();
		const text = "甲".repeat(100) + "目标片段" + "乙".repeat(100);
		const win = v.phraseWindow(text, 100, 4);
		expect(win.indexOf("目标片段")).toBeGreaterThanOrEqual(0);
		expect(win.length).toBeLessThan(text.length);
	});
});
