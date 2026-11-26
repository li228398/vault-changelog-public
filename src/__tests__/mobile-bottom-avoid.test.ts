// 移动端底部遮挡护栏（2026-10-27 建立 / 2026-10-28 S0 全面收口）。
//
// 真实问题：Obsidian 手机端底部有一条固定工具栏（`< > 🔍 ＋ ☰` 一排，实测 56–80px）再叠加设备
// 安全区，视图滚到底时最后一行被压住、点不到。人工验收 22 页里 10+ 个视图都命中
// （看板 / 变动日历 / 书架 / 变动浏览器 / 读书日历 / 未完成笔记 / 收件箱 / 文档标记 /
//  跨文档大纲 / 同步块）。
//
// 收口前：只有 8 个根类各自在 `@media` 里裸写 `calc(100px + env(...))`，另外 12 个视图 0 避让，
// 且断点混用 500 / 640。现在统一为：
//   ① 令牌 `--vc-bottom-safe`（唯一来源，定义在「设计令牌」块）
//   ② 文件末尾一个 `@media (max-width: 640px)` 区块，一次点名 20 个视图根类 + 2 个内层滚动体
// 这两条是护栏：令牌被改名 / 值被改小、或某视图被漏掉 / 有人又在别处裸写 100px，都会红。
import * as fs from "fs";
import * as path from "path";

const CSS_PATH = path.join(__dirname, "../styles.css");
const TOKEN = "--vc-bottom-safe";
const TOKEN_VALUE = "calc(100px + env(safe-area-inset-bottom, 0px))";

/**
 * registry.ts 注册 20 个视图：其中 18 个把 padding 打在视图根类上，
 * 另 2 个（卡片工作台 .vc-cw / 属性树 .vc-pt-root）根类 `overflow:hidden`，
 * padding 会被裁掉 → 打在内层滚动体 `.vc-cw-flow` / `.vc-pt-body` 上。合计 20 个选择器。
 */
const ROOTS = [
	// A 组：根类本身就是滚动容器
	".vc-panel",
	".vc-explorer",
	".vc-dashboard",
	".vc-calendar-root",
	".vc-reading-profile",
	".vc-km",
	".vc-tag-tree",
	".vc-task-root",
	// B 组：根类只是内容块，滚动交给外层 .view-content
	".vc-bookshelf-root",
	".vc-search-view",
	".vc-capture-view",
	".vc-sref-root",
	".vc-rc-root",
	".vc-inc-root",
	".vc-ul-root",
	".vc-dpr-root",
	".vc-outline-by-date-view",
	".vc-staging-root",
	// C 组：根类 overflow:hidden，padding 打在根上会被裁掉 → 必须打在内层滚动体
	".vc-cw-flow",
	".vc-pt-body",
];

function stripComments(css: string): string {
	return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

/** 取所有 `前缀 { ... }` 的块体（按大括号配平，能跳过嵌套）。 */
function blocksOf(css: string, prefix: string): string[] {
	const out: string[] = [];
	let from = 0;
	for (;;) {
		const at = css.indexOf(prefix, from);
		if (at < 0) break;
		const open = css.indexOf("{", at + prefix.length);
		if (open < 0) break;
		let depth = 0;
		let i = open;
		for (; i < css.length; i++) {
			if (css[i] === "{") depth++;
			else if (css[i] === "}") {
				depth--;
				if (depth === 0) break;
			}
		}
		out.push(css.slice(open + 1, i));
		from = i + 1;
	}
	return out;
}

describe("移动端底部避让（S0 统一收口）", () => {
	const css = stripComments(fs.readFileSync(CSS_PATH, "utf8"));

	it("令牌 --vc-bottom-safe 有定义，且值仍覆盖手机工具栏 + 安全区", () => {
		expect(css).toContain(`${TOKEN}: ${TOKEN_VALUE}`);
	});

	it("100px 裸值只在令牌里出现一次（不许再散落回各个 @media）", () => {
		const hits = css.split(TOKEN_VALUE).length - 1;
		expect(hits).toBe(1);
	});

	it("统一区块点名全部 20 个根类 / 内层滚动体，且都用 var(--vc-bottom-safe)", () => {
		const blocks = blocksOf(css, "@media (max-width: 640px)").filter((b) =>
			b.includes(`padding-bottom: var(${TOKEN})`),
		);
		expect(blocks.length).toBeGreaterThan(0);
		const merged = blocks.join("\n");
		for (const sel of ROOTS) {
			expect(merged).toContain(sel);
		}
		expect(ROOTS).toHaveLength(20);
	});
});
