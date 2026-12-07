import { extractBlock } from "../core/block-extract";

describe("extractBlock：上方标题（G-3 回归）", () => {
	it("标题与段落之间隔空行时仍能取到 heading", () => {
		const content = ["# 第一章", "", "## 小节", "", "普通段落", "第二行"].join("\n");
		const r = extractBlock(content, 4);
		expect(r.heading).toBe("小节");
		expect(r.block).toBe("普通段落\n第二行");
	});

	it("没有任何标题时 heading 为 undefined", () => {
		const content = ["正文一", "", "正文二"].join("\n");
		expect(extractBlock(content, 2).heading).toBeUndefined();
	});

	it("跨过多个空行也能找到最近标题", () => {
		const content = ["## 远标题", "", "", "", "段落"].join("\n");
		expect(extractBlock(content, 4).heading).toBe("远标题");
	});
});
