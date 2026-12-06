// 收件箱 · 待分流（TAB 主视图）契约护栏。
//
// 真实问题（2026-09-28 重构）：收件箱原为**右侧栏**视图，且样式全部由 `vis()` 内联写入，
// 导致：移动端无法用 @media 覆写（内联 !important 压不过）、按钮触摸目标只有约 24px、
// 改成 TAB 后底部会被 Obsidian 移动端导航条遮挡。
//
// 护栏：
//  ① catalog 里收件箱的 side 必须是 "main"（TAB，不再停靠右侧栏）；
//  ② 移动端 @media 内：根容器带 100px 底部安全区、按钮触摸目标 ≥40px；
//  ③ 搜索输入框 font-size 16px（防 iOS 聚焦缩放）。
import * as fs from "fs";
import * as path from "path";
import { VIEW_CATALOG } from "../views/catalog";
import { CAPTURE_INBOX_VIEW_TYPE } from "../views/capture-inbox-view";

const CSS_PATH = path.join(__dirname, "../styles.css");
const MOBILE = "@media (max-width: 500px)";

function stripComments(css: string): string {
	return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

/**
 * 取 .vc-capture-* 之后的那个 @media 块（即本次为收件箱追加的移动端区块），
 * 避免误命中文件里更早出现的其它 @media (max-width: 500px) 块。
 */
function captureMobileCss(css: string): string {
	const start = css.indexOf(".vc-capture-view");
	if (start < 0) return "";
	const at = css.indexOf(MOBILE, start);
	return at < 0 ? "" : css.slice(at);
}

describe("收件箱 · 待分流（TAB 主视图）契约", () => {
	const css = stripComments(fs.readFileSync(CSS_PATH, "utf8"));
	const mobileCss = captureMobileCss(css);

	it("catalog 里收件箱是主视图 side=main（从右侧栏改为 TAB）", () => {
		const meta = VIEW_CATALOG.find((v) => v.type === CAPTURE_INBOX_VIEW_TYPE);
		expect(meta).toBeTruthy();
		expect(meta!.side).toBe("main");
	});

	it("移动端：根容器带底部安全区（TAB 视图会被底部工具栏遮挡）", () => {
		// 2026-10-28 S0：100px 裸值已收口到令牌 --vc-bottom-safe，统一区块在文件末尾
		expect(css).toContain("--vc-bottom-safe: calc(100px + env(safe-area-inset-bottom, 0px))");
		expect(/padding-bottom:\s*var\(--vc-bottom-safe\)/.test(css)).toBe(true);
		// X-01（261202）：收件箱走 registry 通用骨架，由 .vc-owned-view > .view-content 统一覆盖
		expect(
			/body\.is-mobile \.vc-owned-view > \.view-content\s*\{[^}]*padding-bottom:\s*var\(--vc-bottom-safe\)/.test(
				css,
			),
		).toBe(true, "收件箱应被通用骨架统一覆盖");
		expect(mobileCss).not.toBe("");
	});

	it("移动端：按钮触摸目标 ≥40px", () => {
		expect(/\.vc-capture-btn\s*\{[^}]*min-height:\s*40px/.test(mobileCss)).toBe(
			true,
			"移动端 .vc-capture-btn 触摸目标需 ≥40px",
		);
	});

	it("搜索输入框 font-size 16px（防 iOS 聚焦缩放）", () => {
		expect(/\.vc-capture-search\s*\{[^}]*font-size:\s*16px/.test(css)).toBe(true);
	});

	// 回归：收件箱改 TAB 后，仪表盘入口仍硬编码 activateView(..., "right")，
	// 导致用户点了却仍旧开在右侧栏。扫源码禁止再出现这种调用。
	it("没有任何入口再把收件箱开进侧栏（activateView 不得传 \"right\"）", () => {
		const bad = walkTs(path.join(__dirname, "..")).filter((f) =>
			/activateView\(\s*CAPTURE_INBOX_VIEW_TYPE\s*,\s*["']right["']/.test(
				fs.readFileSync(f, "utf8"),
			),
		);
		expect(bad.map((f) => path.basename(f))).toEqual([]);
	});
});

/** 递归收集 .ts 源码（跳过 __tests__，避免扫到本文件里的正则字面量）。 */
function walkTs(dir: string): string[] {
	const out: string[] = [];
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) {
			if (e.name === "__tests__") continue;
			out.push(...walkTs(p));
		} else if (e.name.endsWith(".ts")) {
			out.push(p);
		}
	}
	return out;
}

describe("2026-11-27 收件箱视觉优化：CTA 描边 / 分组卡 / 标题元信息分行", () => {
	const CSS = fs.readFileSync(CSS_PATH, "utf8").replace(/\r\n/g, "\n");

	it("CTA 改为描边幽灵，不再整屏紫块（hover 才填充）", () => {
		expect(CSS).toMatch(/\.vc-capture-btn\.vc-capture-cta \{[^}]*background: transparent/);
		expect(CSS).toMatch(/\.vc-capture-btn\.vc-capture-cta:hover[^}]*background: var\(--interactive-accent\)/);
	});

	it("分组是卡片容器：有背景 / 圆角 / 内边距", () => {
		expect(CSS).toMatch(/\.vc-capture-group \{[^}]*background: var\(--background-secondary\)/);
		expect(CSS).toMatch(/\.vc-capture-group \{[^}]*border-radius:/);
	});

	it("标题加粗、元信息降调，且 main 内纵向分行", () => {
		expect(CSS).toMatch(/\.vc-capture-name \{[^}]*font-weight: 600/);
		expect(CSS).toMatch(/\.vc-capture-main \{[^}]*flex-direction: column/);
	});
});
