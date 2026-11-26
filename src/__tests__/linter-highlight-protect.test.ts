/**
 * 排版整理 · 高亮块 callout 整块保护（三插件铁律回归）
 * ------------------------------------------------------------------
 * 铁律：任何按行改写的工具必须按整块保护高亮块。高亮块的正文是插件的数据源
 * （卡片 / FSRS / 合成读它），且视图数据来自缓存——文档被改一个字都可能造成
 * 「缓存与文档不一致」。因此 `> [!highlight-主题]` 到下一个非 `>` 行之间，
 * 排版整理一律原样保留（含 `> ^hl-xxx` 锚点行）；块外正文照常整理。
 */
import { lintText } from "../core/linter";

const MTIME = new Date("2026-10-24T15:00:00").getTime();
const RULES = {
	writeModified: false,
	writeCreated: false,
	blankAfterFrontmatter: true,
	blankBeforeHeading: true,
	blankAfterHeading: true,
	collapseBlankLines: true,
	trailingNewline: true,
	trimTrailingSpaces: true,
	collapseSpaces: true,
};

const run = (raw: string) => lintText(raw, MTIME, RULES);

describe("排版整理 · 高亮块整块保护", () => {
	const raw = [
		"---",
		"title: 测试",
		"---",
		"# 章节",
		"> [!highlight-帝国]",
		"> 这一改革  深刻改变了法国  高度中央集权的传统。",
		"> ^hl-1785388041-jlnk7",
		"",
		"普通正文  也有双空格。",
	].join("\n");

	it("callout 正文双空格原样保留（不被压缩）", () => {
		const r = run(raw);
		expect(r.next).toContain("> 这一改革  深刻改变了法国  高度中央集权的传统。");
	});

	it("callout 起始行与锚点行原样保留", () => {
		const r = run(raw);
		expect(r.next).toContain("> [!highlight-帝国]");
		expect(r.next).toContain("> ^hl-1785388041-jlnk7");
	});

	it("块外正文照常整理（双空格被压成一个）", () => {
		const r = run(raw);
		expect(r.next).toContain("普通正文 也有双空格。");
	});

	it("块内不插任何空行、结构行数不变", () => {
		const r = run(raw);
		const blockLines = r.next.split("\n").filter((l) => l.startsWith(">"));
		expect(blockLines).toEqual([
			"> [!highlight-帝国]",
			"> 这一改革  深刻改变了法国  高度中央集权的传统。",
			"> ^hl-1785388041-jlnk7",
		]);
	});

	it("幂等：保护过的文本再跑一次零改动", () => {
		const once = run(raw).next;
		expect(run(once).changed).toBe(false);
	});

	it("属性块后紧跟高亮块：空行补在块外，块内容不动", () => {
		const r = run("---\ntitle: A\n---\n> [!highlight-x]\n> 内容  带双空格\n> ^hl-1");
		expect(r.next).toContain("---\n\n> [!highlight-x]");
		expect(r.next).toContain("> 内容  带双空格");
		expect(r.next).toContain("> ^hl-1");
	});

	it("块在第一个非 > 行处结束，后续行照常整理", () => {
		const r = run("> [!highlight-x]\n> 块内  双空格\n普通行  双空格\n> [!highlight-y]\n> 第二块  内容");
		expect(r.next).toContain("> 块内  双空格");
		expect(r.next).toContain("普通行 双空格");
		expect(r.next).toContain("> 第二块  内容");
	});

	it("一篇文章多个高亮块都受保护", () => {
		const raw2 = [
			"# 标题",
			"> [!highlight-a]",
			"> 甲  内容",
			"> ^hl-a",
			"",
			"中间  正文",
			"",
			"> [!highlight-b]",
			"> 乙  内容",
			"> ^hl-b",
		].join("\n");
		const r = run(raw2);
		expect(r.next).toContain("> 甲  内容");
		expect(r.next).toContain("> 乙  内容");
		expect(r.next).toContain("中间 正文");
	});

	it("围栏里的 callout 不算块起始（围栏优先，且状态不泄漏）", () => {
		const raw3 = [
			"```markdown",
			"> [!highlight-假块]",
			"> 围栏内  不该被当块",
			"```",
			"围栏外  正常行",
		].join("\n");
		const r = run(raw3);
		expect(r.next).toContain("> [!highlight-假块]");
		expect(r.next).toContain("> 围栏内  不该被当块");
		// 围栏关闭后普通行照常整理 → 证明块状态没有从围栏里泄漏出来
		expect(r.next).toContain("围栏外 正常行");
	});

	it("锚点行带行尾空格也原样保留", () => {
		const r = run("> [!highlight-x]\n> 内容\n> ^hl-abc   ");
		expect(r.next).toContain("> ^hl-abc   ");
	});

	it("块内空引用行 `>` 不结束块、不被删", () => {
		const r = run("> [!highlight-x]\n> 第一段\n>\n> 第二段  双空格\n> ^hl-x");
		expect(r.next).toContain(">\n> 第二段  双空格");
	});
});
