// 时间旅行时间戳「清除」入口的纯文本逻辑（不拉起 CodeMirror / Obsidian，独立可测）。
import { MARKER_RE, clearTimestampComments } from "../core/marker-text";

describe("clearTimestampComments（清除时间戳注释）", () => {
	it("剥离单行时间戳注释", () => {
		expect(clearTimestampComments("line1\n<!-- vc:2026-07-29 -->\nline2")).toBe(
			"line1\nline2",
		);
	});

	it("保留普通注释与正文", () => {
		const input = "<!-- vc:2026-07-29 -->\n正文\n<!-- 普通注释 -->\n更多";
		expect(clearTimestampComments(input)).toBe("正文\n<!-- 普通注释 -->\n更多");
	});

	it("无注释时原样返回", () => {
		expect(clearTimestampComments("a\nb")).toBe("a\nb");
	});

	it("剥离多行时间戳注释", () => {
		const input = "<!-- vc:2026-01-01 -->\na\n<!-- vc:2026-02-02 -->\nb";
		expect(clearTimestampComments(input)).toBe("a\nb");
	});

	it("兼容 CRLF 行尾", () => {
		const input = "<!-- vc:2026-07-29 -->\r\nline1\r\n<!-- vc:2026-08-01 -->\r\nline2";
		expect(clearTimestampComments(input)).toBe("line1\nline2");
	});

	it("MARKER_RE 只匹配独立成行的时间戳注释", () => {
		expect(MARKER_RE.test("<!-- vc:2026-07-29 -->")).toBe(true);
		expect(MARKER_RE.test("  <!-- vc:2026-07-29 -->  ")).toBe(true);
		expect(MARKER_RE.test("正文 <!-- vc:2026-07-29 -->")).toBe(false);
		expect(MARKER_RE.test("<!-- vc:2026-7-9 -->")).toBe(false);
		expect(MARKER_RE.test("<!-- vc:2026-07-29 --> 多余")).toBe(false);
	});
});
