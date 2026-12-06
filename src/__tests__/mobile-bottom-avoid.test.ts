// 移动端底部遮挡护栏（2026-10-27 建立 / 2026-10-28 S0 收口 / 2026-12-02 X-01 通用骨架）。
//
// 真实问题：Obsidian 手机端底部有一条固定工具栏（`< > 🔍 ＋ ☰` 一排，实测 56–80px）再叠加设备
// 安全区，视图滚到底时最后一行被压住、点不到。人工验收 22 页里 10+ 个视图都命中。
//
// 收口前：只有 8 个根类各自裸写 `calc(100px + env(...))`，另外 12 个视图 0 避让。
// 2026-10-28 改为「令牌 + 20 个根类逐个点名」；2026-12-02 再收口为通用骨架：
//   ① 令牌 `--vc-bottom-safe`（唯一来源）
//   ② registry.ts 给每个视图 containerEl 加 `.vc-owned-view`，底部让位统一打在
//      `.vc-owned-view > .view-content` 上，新视图接注册即自动继承；
//   ③ 只有根 `overflow:hidden` 的 C 组仍单独打在内层滚动体 `.vc-cw-flow` / `.vc-pt-body`。
// 护栏：令牌被改名/改小、通用入口被删、C 组兜底丢失，都会红。
import * as fs from "fs";
import * as path from "path";

const CSS_PATH = path.join(__dirname, "../styles.css");
const TOKEN = "--vc-bottom-safe";
const TOKEN_VALUE = "calc(100px + env(safe-area-inset-bottom, 0px))";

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

describe("移动端底部避让（通用骨架收口）", () => {
	const css = stripComments(fs.readFileSync(CSS_PATH, "utf8"));

	it("令牌 --vc-bottom-safe 有定义，且值仍覆盖手机工具栏 + 安全区", () => {
		expect(css).toContain(`${TOKEN}: ${TOKEN_VALUE}`);
	});

	it("100px 裸值只在令牌里出现一次（不许再散落回各个 @media）", () => {
		const hits = css.split(TOKEN_VALUE).length - 1;
		expect(hits).toBe(1);
	});

	it("统一区块按注册入口命中所有视图，C 组内层滚动体单独兜底", () => {
		const blocks = blocksOf(css, "@media (max-width: 640px)").filter((b) =>
			b.includes(`padding-bottom: var(${TOKEN})`),
		);
		expect(blocks.length).toBeGreaterThan(0);
		const merged = blocks.join("\n");
		// 所有走 registry 的视图（containerEl 带 vc-owned-view）统一由 .view-content 让位
		expect(merged).toContain("body.is-mobile .vc-owned-view > .view-content");
		// 根 overflow:hidden 的 C 组仍必须单独打在内层滚动体
		expect(merged).toContain(".vc-cw-flow");
		expect(merged).toContain(".vc-pt-body");
	});
});
