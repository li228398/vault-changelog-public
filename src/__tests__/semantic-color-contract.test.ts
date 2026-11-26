// V9（2026-10-15）：语义色的「样式契约」测试。
//
// 为什么不写 jsdom 交互测试：diff 的增/变/减配色是**CSS 层**的事（.is-added / .is-modified / .is-deleted），
// TS 侧只负责挂类名。要构造 RepoDiffModal 得先搭一整套 App/plugin mock，
// 而这条契约真正的失效方式只有一种 —— **有人把某个状态的色值改冲突了**（这轮修的就是：
// 暂存视图的「修改」曾误用删除色 clay）。所以直接读 styles.css 断言三个语义槽互不相同，
// 零 mock、毫秒级、并且真的拦得住回归。

import * as fs from "fs";
import * as path from "path";
import { SEMANTIC_COLOR } from "../ui/semantic-colors";

// 注意读的是**真源** src/styles.css（不是仓库根的构建产物）—— 改样式必须改真源，测试也一样。
const css = fs.readFileSync(path.resolve(__dirname, "../styles.css"), "utf8");

/** 取出某个类选择器规则体里的内容 */
function ruleBody(selector: string): string {
	const idx = css.indexOf(selector + " {");
	if (idx < 0) return "";
	const end = css.indexOf("}", idx);
	return css.slice(idx, end);
}

describe("语义色契约：增 / 变 / 减 三槽互不相同（V9 回归护栏）", () => {
	it("三条状态规则都存在且引用了各自的语义变量", () => {
		expect(ruleBody(".is-added")).toContain("var(--vc-moss)");
		expect(ruleBody(".is-modified")).toContain("var(--vc-sediment)");
		expect(ruleBody(".is-deleted")).toContain("var(--vc-clay)");
	});

	it("「修改」不得再用删除色（这轮修掉的 bug）", () => {
		expect(ruleBody(".is-modified")).not.toContain("--vc-clay");
	});

	it("代码侧唯一源与 CSS 保持一致", () => {
		expect(SEMANTIC_COLOR.added).toBe("var(--vc-moss)");
		expect(SEMANTIC_COLOR.modified).toBe("var(--vc-sediment)");
		expect(SEMANTIC_COLOR.deleted).toBe("var(--vc-clay)");
	});

	it("三个色值互不相同", () => {
		const a = ruleBody(".is-added").match(/var\(--vc-[a-z-]+\)/)?.[0];
		const m = ruleBody(".is-modified").match(/var\(--vc-[a-z-]+\)/)?.[0];
		const d = ruleBody(".is-deleted").match(/var\(--vc-[a-z-]+\)/)?.[0];
		expect(a).toBeDefined();
		expect(m).toBeDefined();
		expect(d).toBeDefined();
		expect(new Set([a, m, d]).size).toBe(3);
	});

	it("本轮新增的令牌都已落地（treemap 其他块 / 字数区间色阶 / 时间旅行绿）", () => {
		for (const name of ["--vc-tm-other", "--vc-wr-1", "--vc-wr-6", "--vc-tt-green"]) {
			expect(css).toContain(name + ":");
		}
	});
});
