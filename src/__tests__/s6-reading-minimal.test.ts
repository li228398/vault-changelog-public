/**
 * S6+ · 读书日历「极简」护栏（2026-10-29 立，2026-11-02 换实现后改写）
 *
 * 用户原话：「希望上边的头部区域可以直接收起到极简，只保留 10月·完成9·在读5·逾期5
 * 和显示日历，把阅读概况也收起」。
 *
 * 2026-11-02 头部统一到 `buildHeaderCard`（在此之前是自己搭的 .vc-card + ▾极简 按钮 +
 * 二十多行内联样式）。三条护栏的**意图不变**，只是实现从"内联藏一行"变成"组件收整块 body"：
 *   ① 收起时阅读概况不再渲染（省掉整块计算，而不只是视觉隐藏）；
 *   ② 摘要里恒带月份（收起后它是唯一上下文来源）；
 *   ③ 收起动作由头部卡提供，并且状态能落盘。
 */
import * as fs from "fs";
import * as path from "path";

const SRC = fs.readFileSync(path.join(__dirname, "../views/reading-calendar-view.ts"), "utf8");

describe("读书日历：收起 = 极简", () => {
	it("收起态不再渲染阅读概况", () => {
		expect(SRC).toMatch(/if \(!this\.headerCollapsed\) this\.renderReadingOverview\(headerBody\)/);
	});

	it("摘要行恒带月份（9月 · 完成 N · 在读 N · 逾期 N）", () => {
		expect(SRC).toMatch(/summary: \{ text: `\$\{this\.month\}月 · \$\{hintText\}`/);
	});

	it("收起由头部卡组件提供，并写回 headerCollapsed", () => {
		expect(SRC).toMatch(/buildHeaderCard\(root, \{/);
		expect(SRC).toMatch(/onToggleCollapsed: \(collapsed: boolean\) => \{\s*this\.headerCollapsed = collapsed;/);
	});
});
