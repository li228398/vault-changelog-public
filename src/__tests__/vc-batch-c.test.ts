// 批次 C（VC-26 复发 / 03 / 05 / 09 / 32）回归护栏，2026-11-12。
import * as fs from "fs";
import * as path from "path";

const ROOT = path.join(__dirname, "..");
// 源码是 CRLF，护栏断言一律先归一，避免跨行子串被 \r 打断。
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const css = read("styles.css");
const bookshelf = read("views/bookshelf-view.ts");
const capture = read("views/capture-inbox-view.ts");
const staging = read("views/staging-view.ts");
const outline = read("views/outline-by-date-view.ts");

describe("VC-26 读书日历恢复正方形", () => {
	it("窄屏不再把 JS 的 1/1 压扁（含 500px 极窄断点）", () => {
		expect(css).toContain("aspect-ratio: 1 / 1 !important");
		expect(css).not.toContain("1 / 0.68");
		expect(css).not.toContain("1 / 0.72");
		const narrow = css.slice(css.indexOf("@media (max-width: 500px)"));
		expect(narrow).toMatch(/\.vc-rc-cell \{[^}]*aspect-ratio: 1 \/ 1 !important/s);
	});

	it("老 WebView 有 vw 兜底，角标不再被裁", () => {
		expect(css).toContain("@supports not (aspect-ratio: 1 / 1)");
		expect(css).toContain("calc((100vw - 24px) / 7)");
		expect(css).toContain(".vc-rc-cell:nth-child(7n) .vc-rc-count");
	});

	it("格子溢出收回 hidden，填充不会串到相邻格", () => {
		expect(css).toMatch(/\.vc-rc-cell \{[^}]*overflow: hidden !important/s);
	});
});

describe("VC-03 书架分组头两行制", () => {
	it("进度拆成 X/Y 与 已读 N% 两行", () => {
		expect(bookshelf).toContain('l1.className = "vc-bs-folder-prog-l1"');
		expect(bookshelf).toContain('l2.className = "vc-bs-folder-prog-l2"');
		expect(css).toContain(".vc-bs-folder-prog-l1");
		expect(css).toContain(".vc-bs-folder-prog-l2");
	});

	it("文件夹名两行 clamp", () => {
		expect(css).toMatch(/\.vc-bs-folder-name \{[^}]*-webkit-line-clamp: 2/s);
	});
});

describe("VC-05 已读事件流文档条两行制", () => {
	it("第一行只放文档名，日期落到信息行", () => {
		expect(bookshelf).toContain("top.append(title);");
		expect(bookshelf).toContain("foot.appendChild(dateEl);");
	});

	it("信息行允许两行", () => {
		expect(css).toMatch(/\.vc-bs-scard-meta \{[^}]*-webkit-line-clamp: 2/s);
	});
});

describe("VC-09 收件箱独立可折叠卡片头", () => {
	const barBlock = css.slice(css.indexOf(".vc-capture-bar {"), css.indexOf(".vc-capture-bar-row {"));

	it("不再 sticky", () => {
		expect(barBlock).not.toContain("position: sticky");
		expect(barBlock).toContain("flex-direction: column");
	});

	it("折叠状态统一落 headCollapsed", () => {
		expect(capture).toContain('isHeadCollapsed(this.plugin, "captureInbox")');
		expect(capture).toContain('setHeadCollapsed(this.plugin, "captureInbox", next)');
		expect(css).toContain(".vc-capture-bar.is-head-collapsed");
	});
});

describe("VC-32 暂存区日期分组总控", () => {
	it("卡头有展开 / 折叠两颗纯图标按钮（2026-12-02 图标化，钩子类保留）", () => {
		expect(staging).toContain('"vc-staging-expandall"');
		expect(staging).toContain('"vc-staging-collapseall"');
		expect(staging).toContain("ICON_EXPAND_ALL");
		expect(staging).toContain("ICON_COLLAPSE_ALL");
		expect(staging).toContain("this.bucketCollapsed.clear()");
		expect(staging).toContain("for (const bucket of STAGING_DATE_BUCKETS)");
	});

	it("不动「共 N 项」文案", () => {
		expect(staging).toContain('cls: "vc-staging-count"');
		expect(css).toContain(".vc-staging-expandall");
	});
});

describe("VC-23 本文档筛选从 ⋯ 放出来", () => {
	it("头部第二行有全库 / 本文档分段控件", () => {
		expect(outline).toContain('cls: "vc-obd-scope-row"');
		expect(outline).toContain('addScope("全库", "all"');
		expect(outline).toContain('addScope("本文档", "current"');
		expect(outline).toContain('b.setAttribute("aria-pressed"');
		expect(css).toContain(".vc-obd-scope-btn.is-active");
	});

	it("不往 .vc-obd-head 里塞按钮（BX-27 一行契约）", () => {
		const head = outline.slice(
			outline.indexOf("buildViewHeader(root, {"),
			outline.indexOf("VC-23（2026-11-12）"),
		);
		expect(head).not.toContain("vc-obd-scope");
	});
});
