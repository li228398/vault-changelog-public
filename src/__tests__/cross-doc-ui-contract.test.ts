// 跨文档行内伪双链的**结构契约**（2026-10-06）
// 用源码断言而非 DOM 测试：Widget 是 CodeMirror 虚拟内容，jsdom 跑不出真实编辑器行为；
// 但"绝不能往正文里插字符"这条契约必须钉死 —— 改成真插 wikilink 会污染笔记、脏化 git diff。
import * as fs from "fs";
import * as path from "path";

const UI = path.join(__dirname, "../ui/cross-doc.ts");
const read = (): string => fs.readFileSync(UI, "utf8");

describe("跨文档：行内伪双链（不改正文）", () => {
	it("必须是 Widget 虚拟内容，绝不 insertText / 改 document", () => {
		const src = read();
		expect(src).not.toMatch(/\.insertText\(/);
		expect(src).not.toMatch(/\bdispatch\(\s*\{\s*changes:/);
		expect(src).not.toMatch(/replaceSelection\(/);
	});

	it("用 Decoration.widget 挂行尾，且带 side（落在行尾而非行首）", () => {
		const src = read();
		expect(src).toMatch(/Decoration\.widget\(/);
		expect(src).toMatch(/side:\s*1/);
	});

	it("widget 必须放行鼠标事件（默认忽略事件= 点不动）", () => {
		expect(read()).toMatch(/ignoreEvent\(event: Event\)/);
	});

	it("跳转与本文重复视图同口径（openLinkText + 编辑/阅读双模式）", () => {
		const src = read();
		expect(src).toMatch(/openLinkText\(/);
		expect(src).toMatch(/setEphemeralState\(/);
		expect(src).toMatch(/setCursor\(/);
	});

	it("位置漂移被夹紧而非抛错（越界跳过 + 取min）", () => {
		const src = read();
		expect(src).toMatch(/lineNo > doc\.lines/);
		expect(src).toMatch(/Math\.min\(/);
	});

	it("扫描时把全文字符下标转成行内相对偏移", () => {
		expect(read()).toMatch(/lastIndexOf\("\\n"/);
	});
});
