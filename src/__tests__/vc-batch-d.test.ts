/**
 * @jest-environment jsdom
 */
import * as fs from "fs";
import * as path from "path";
import { polyfillDom } from "./_sim-dom";
import { fileDateBuckets, type CardItem } from "../core/card-source";
import { sortTaskDateKeys } from "../views/task-center-view";

polyfillDom();

const SRC = path.resolve(__dirname, "..");
const read = (rel: string): string => fs.readFileSync(path.join(SRC, rel), "utf8");

/** 用本地中午构造时间，避开时区把日期推到前一天。 */
function card(over: Partial<CardItem> = {}): CardItem {
	return {
		path: "a.md",
		title: "a",
		folder: "",
		mtime: 0,
		ctime: 0,
		words: 100,
		tags: [],
		...over,
	} as CardItem;
}

describe("261111 视图侧批次 D · 纯函数护栏", () => {
	it("VC-12：文件区按创建时间产出年 / 月 / 日三级桶，倒序且未标日期沉底", () => {
		const items = [
			card({ path: "new.md", ctime: new Date(2026, 10, 12, 12).getTime() }),
			card({ path: "old.md", ctime: new Date(2026, 9, 2, 12).getTime() }),
			card({ path: "none.md", ctime: 0, mtime: 0 }),
		];
		const buckets = fileDateBuckets(items);
		const keys = buckets.map((b) => b.key);
		expect(keys.slice(0, 3)).toEqual(["y:2026", "m:2026-11", "d:2026-11-12"]);
		expect(keys).toContain("m:2026-10");
		expect(keys[keys.length - 1]).toBe("__none__");
		expect(buckets.find((b) => b.key === "y:2026")?.items).toHaveLength(2);
	});

	it("VC-10：日期组先今天 / 未来近→远，再逾期近→旧，不把远期任务顶到最前", () => {
		expect(
			sortTaskDateKeys(
				["2026-10-02", "2026-10-09", "2026-10-05", "2026-09-28", "2026-10-06"],
				"2026-10-05",
			),
		).toEqual(["2026-10-05", "2026-10-06", "2026-10-09", "2026-10-02", "2026-09-28"]);
	});
});

describe("261111 视图侧批次 D · 源码与样式契约", () => {
	it("CSS 覆盖：选中态、文件组头、属性值 chip、失效条目、浮条关闭键都落地", () => {
		const css = read("styles.css");
		expect(css).toContain(".vc-search-toolbtn.is-active,");
		expect(css).toContain(".vc-search-filegroup {");
		expect(css).toContain(".vc-pt-value-row .vc-pt-name.vc-pt-value-chip {");
		expect(css).toContain(".vc-obd-item-wc.is-stale {");
		expect(css).toContain(".vc-crnav-close {");
	});

	it("VC-07/08 防回归：组头底色不再与卡片同色，选中态有 aria-pressed 兜底", () => {
		const css = read("styles.css");
		// 病根：2026-11-13 真渲染实测组头 background 与命中卡片同为 #ffffff / #1e1e1e，
		// 组头只有 24.6px + 4px 细条 → 吸顶了也看不出换文件。
		expect(css).toContain(".vc-search-toolbtn[aria-pressed=\"true\"]");
		expect(css).toContain(".vc-search-filegroup-icon");
		expect(css).toContain(
			"color-mix(in srgb, var(--interactive-accent) 12%, var(--background-primary))",
		);
		// 只取批次 D 那个组头规则块本身，别扫到文件后面的其它规则
		const start = css.lastIndexOf(".vc-search-filegroup {");
		const block = css.slice(start, css.indexOf("}", start));
		expect(block).toContain("background: var(--background-secondary);");
		expect(block).not.toContain("background: var(--background-primary);");
	});

	it("TS 契约：8 条 VC 的关键入口都在源码里", () => {
		const ai = read("views/ai-search-view.ts");
		expect(ai).toContain("✓ 仅搜标题");
		expect(ai).toContain('setAttribute("aria-pressed"');

		const cardView = read("views/card-workspace-view.ts");
		expect(cardView).toContain("fileDateBuckets(shown)");
		expect(cardView).toContain("共 ${formatWords(totalWords, \"short\")} 字");

		const settings = read("settings.ts");
		expect(settings).toContain("tagTreeCollapsedKeys");
		expect(settings).toContain("何时出现：当前编辑器有改动");

		const tagTree = read("views/tag-tree-view.ts");
		// 2026-11-14：折叠全部的键集合收敛到纯函数 collectCollapseKeys（含「无标签」组），
		// 真正的行为断言在 vc-weak-assertions.test.ts，这里只锁入口没被绕开。
		expect(tagTree).toContain("export function collectCollapseKeys");
		expect(tagTree).toContain("collectCollapseKeys(this.allRoots)");
		expect(tagTree).toContain("persistCollapsed()");

		const propTree = read("views/property-tree-view.ts");
		expect(propTree).toContain("vc-pt-value-chip");

		const outline = read("views/outline-by-date-view.ts");
		expect(outline).toContain("markStaleWordCount");
		expect(outline).toContain("重新扫描这篇");
		expect(outline).toContain("点条目处理");

		const ruler = read("ui/change-ruler.ts");
		expect(ruler).toContain("vc-crnav-close");
		expect(ruler).toContain("dismissNav()");
		expect(ruler).toContain("showNav(true)");
	});
});
