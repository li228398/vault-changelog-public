/**
 * S7 · 同步块视图护栏（2026-10-29，BH-47/48/49/50、BX-24/25）
 *
 * 核实结论：BH-49（3 行 clamp + 展开 N 字）、BX-24（路径 ellipsis）**早已做**，
 * 但**零测试覆盖** —— 纯 CSS + rAF 逻辑，改样式时没有任何东西会拦。
 * 这份测试就是给它们补锁，外加本次新修的三处：
 *  ① BH-48：「展开更多」按钮是最后一个还带描边+白底的卡片内按钮；
 *  ② BH-50：「高亮块」只收**被引用**的，文案必须写清口径；
 *  ③ BX-25：卡片间距 8→6、内距 14/16→12/14；
 *  ④ BX-24：引用行 `.vc-sref-ref` 原来截断后没有 title。
 */
import * as fs from "fs";
import * as path from "path";

const SRC = fs.readFileSync(path.join(__dirname, "../views/sync-refs-view.ts"), "utf8");
const CSS = fs.readFileSync(path.join(__dirname, "../styles.css"), "utf8");

/** 取某个类选择器的规则体（同类名唯一时够用）。 */
const ruleOf = (sel: string): string => {
	const i = CSS.indexOf(`\n${sel} {`);
	expect(i).toBeGreaterThan(-1);
	return CSS.slice(i, CSS.indexOf("}", i));
};

describe("BH-49 正文 3 行 + 「展开 N 字」", () => {
	it("正文用 -webkit-line-clamp: 3", () => {
		const rule = ruleOf(".vc-sref-body");
		expect(rule).toContain("-webkit-line-clamp: 3");
		expect(rule).toContain("overflow: hidden");
	});

	it("展开按钮文案是「展开 N 字」，且只在真的被截断时出现", () => {
		expect(SRC).toMatch(/展开 \$\{hidden\} 字/);
		expect(SRC).toMatch(/full > vis \+ 2/);
	});
});

describe("BH-48 卡片内动作按钮一律无框", () => {
	for (const sel of [".vc-sref-more", ".vc-sref-fold", ".vc-sref-more-btn"]) {
		it(`${sel} 没有 border`, () => {
			const rule = ruleOf(sel);
			expect(rule).not.toMatch(/border:\s*1px solid/);
		});
	}

	it("「展开更多」去框后仍是可点提示（hover 有底色）", () => {
		expect(CSS).toMatch(/\.vc-sref-more-btn:hover \{[^}]*background: var\(--background-modifier-hover\)/);
	});
});

describe("BH-47 收口（2026-10-30）：跳转收进 ⋯ 菜单", () => {
	it("卡片上不再有独立 ↗ 按钮（代码与 CSS 都清掉，别留着被误用）", () => {
		expect(SRC).not.toContain("vc-sref-jump");
		expect(CSS).not.toContain(".vc-sref-jump");
	});

	it("⋯ 菜单第一项仍是「跳转到基准」", () => {
		const menuBody = SRC.slice(SRC.indexOf("private openCardMenu"));
		expect(menuBody).toMatch(/setTitle\("跳转到基准"\)/);
		expect(menuBody.indexOf("跳转到基准")).toBeLessThan(menuBody.indexOf("复制嵌入"));
	});

	it("⋯ 常驻可见，触摸端还额外加底色（入口不因收起 ↗ 而消失）", () => {
		expect(CSS).toMatch(/@media \(hover: none\) \{\s*\.vc-sref-more \{/);
		// title / aria-label 点名"跳转"，补回可发现性
		expect(SRC).toContain("更多操作（含跳转到基准）");
	});
});

describe("BX-24 路径截断后能看到全名", () => {
	it("基准路径 ellipsis + title", () => {
		expect(ruleOf(".vc-sref-file")).toContain("text-overflow: ellipsis");
		expect(SRC).toMatch(/fileEl\.setAttribute\("title"/);
	});

	it("引用行（每条 use）也有 title —— 原来只有 ellipsis", () => {
		expect(SRC).toMatch(/row\.setAttribute\("title", `\$\{u\.path\} · 第 \$\{u\.line\} 行/);
	});
});

describe("BX-25 卡片间距 / 密度", () => {
	it("列表间距 6px、卡片内距 12/14", () => {
		expect(ruleOf(".vc-sref-list")).toContain("gap: var(--vc-space-6)");
		const card = ruleOf(".vc-sref-card");
		expect(card).toContain("padding: var(--vc-space-12) var(--vc-space-14)");
	});
});

describe("BH-50 「高亮块」口径 = 被引用的高亮块基准", () => {
	it("下拉与图例都写「高亮块引用」", () => {
		expect(SRC).toMatch(/label: "高亮块引用"/);
		expect(SRC).toMatch(/"高亮块引用",/);
	});

	it("卡片徽标有 title 解释「不是全库所有高亮块」", () => {
		expect(SRC).toMatch(/被引用的高亮块基准：笔记里用 @ 引用了它才算进来（不是全库所有高亮块）/);
	});

	it("空态文案说明「@ 引用即出现」", () => {
		expect(SRC).toMatch(/在任意笔记里用 @ 引用一个高亮块或段落/);
	});
});
