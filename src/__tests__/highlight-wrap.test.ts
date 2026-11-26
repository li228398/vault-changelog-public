// 「创建高亮块」的跨插件契约 · 2026-10-16 改版：委托对方命令
// ------------------------------------------------------------------
// v1 在这里钉过对方写盘格式（blockToCallout / generateBlockId / themeNameToCalloutSuffix）
// 的逐字输出 —— 那种"两份实现"的契约已经删掉：现在只把文本范围交给对方的
// 「创建高亮块」命令，格式由对方一份实现负责。
// 本文件现在只锁三件事：命令 id 形态、准入判定（哪些块不该交出去）、以及"不静默失败"。

import { HIGHLIGHT_ADD_COMMAND_ID, highlightWrapBlockedReason } from "../core/highlight-wrap";
import { HIGHLIGHT_PLUGIN_ID } from "../core/plugin-links";

describe("对方命令 id", () => {
	it("带插件 id 前缀（Obsidian 注册时自动加前缀，写错就永远查不到这条命令）", () => {
		expect(HIGHLIGHT_ADD_COMMAND_ID).toBe(`${HIGHLIGHT_PLUGIN_ID}:highlight-blocks-add`);
	});
});

describe("置灰原因（§10#3 不静默失败）", () => {
	const LINES = ["# 标题", "", "正文", "> [!note] 已有 callout", "> 内容"];

	it("空块 → 拒绝并说明", () => {
		expect(highlightWrapBlockedReason(LINES, 1, 1, "paragraph")).toContain("空");
	});

	it("已是 Callout → 拒绝（高亮块也是 callout，套进去会造出菜单删不掉的东西）", () => {
		expect(highlightWrapBlockedReason(LINES, 3, 4, "callout")).toContain("Callout");
	});

	it("普通块 / 引用块 → 放行（其余交给对方的创建框判断）", () => {
		expect(highlightWrapBlockedReason(LINES, 2, 2, "paragraph")).toBeNull();
		expect(highlightWrapBlockedReason(LINES, 2, 2, "quote")).toBeNull();
	});

	it("范围无效 → 拒绝", () => {
		expect(highlightWrapBlockedReason(LINES, 0, 99, "paragraph")).toBeTruthy();
		expect(highlightWrapBlockedReason(LINES, 9, 1, "paragraph")).toBeTruthy();
		expect(highlightWrapBlockedReason(LINES, -1, 0, "paragraph")).toBeTruthy();
	});
});
