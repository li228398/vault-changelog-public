/**
 * @jest-environment jsdom
 */

// 变更总览条「靠左避让宽度」的口径护栏。
//
// 真实事故（2026-10-16 用户报「位置不对、没有贴边，左侧有空白区域」）：
// 原实现一刀切读**整个** `.cm-gutters` 的 offsetWidth，而 gutter 里除了行号栏，还有
// 我们自己的**块操作触摸带**（`.vc-bh-gutter`，触摸端 34px）与主题的折叠栏 —— 于是条子
// 被推到正文左边三十多像素处，屏幕最左侧空出一条。用户实测「开行号后空白更宽」正好印证。
//
// 现在的口径：**只避让看得见行号的那一栏；没开行号 → 0 → 真贴边。**
// 代价知情后接受：贴着边时条子会压住触摸带左侧几像素（拖柄点阵在带子正中，仍点得到）。

import { lineNumberGutterW } from "../ui/change-ruler";

/** jsdom 没有布局，offsetWidth 恒为 0 —— 只能这样注入。 */
function withWidth(el: HTMLElement, w: number): HTMLElement {
	Object.defineProperty(el, "offsetWidth", { value: w, configurable: true });
	return el;
}

function makeDom(html: string): HTMLElement {
	const root = document.createElement("div");
	root.innerHTML = html;
	document.body.appendChild(root);
	return root;
}

afterEach(() => {
	document.body.innerHTML = "";
});

test("没有 .cm-gutters → 0", () => {
	const dom = makeDom(`<div class="cm-editor"><div class="cm-scroller"><div class="cm-content"></div></div></div>`);
	expect(lineNumberGutterW(dom)).toBe(0);
});

test("只有触摸带 / 折叠栏，没有行号 → 0（真贴边）", () => {
	const dom = makeDom(
		`<div class="cm-editor"><div class="cm-scroller">
			<div class="cm-gutters" style="width:62px">
				<div class="cm-gutter vc-bh-gutter"><div class="cm-gutterElement"></div></div>
				<div class="cm-gutter cm-foldGutter"><div class="cm-gutterElement"></div></div>
			</div>
			<div class="cm-content"></div>
		</div></div>`,
	);
	const gutters = dom.querySelector(".cm-gutters") as HTMLElement;
	withWidth(gutters, 62); // 整条 gutter 62px：旧口径会把条子推到 62+2
	expect(lineNumberGutterW(dom)).toBe(0);
});

test("开了行号 → 只避让行号那一栏的宽度（不是整条 gutter）", () => {
	const dom = makeDom(
		`<div class="cm-editor"><div class="cm-scroller">
			<div class="cm-gutters" style="width:96px">
				<div class="cm-gutter vc-bh-gutter"><div class="cm-gutterElement"></div></div>
				<div class="cm-gutter cm-lineNumbers"><div class="cm-gutterElement cm-lineNumbers"></div></div>
			</div>
			<div class="cm-content"></div>
		</div></div>`,
	);
	withWidth(dom.querySelector(".cm-gutters") as HTMLElement, 96);
	withWidth(dom.querySelector(".cm-lineNumbers") as HTMLElement, 28);
	expect(lineNumberGutterW(dom)).toBe(28);
});

test("类名只挂在 .cm-gutter 上（另一种 CM6 形态）也能量到", () => {
	const dom = makeDom(
		`<div class="cm-editor"><div class="cm-scroller">
			<div class="cm-gutters">
				<div class="cm-gutter cm-lineNumbers"><div class="cm-gutterElement">1</div></div>
			</div>
		</div></div>`,
	);
	withWidth(dom.querySelector(".cm-lineNumbers") as HTMLElement, 24);
	expect(lineNumberGutterW(dom)).toBe(24);
});

test("行号元素存在但宽 0（主题把行号藏了）→ 0", () => {
	const dom = makeDom(
		`<div class="cm-editor"><div class="cm-scroller">
			<div class="cm-gutters"><div class="cm-gutter"><div class="cm-gutterElement cm-lineNumbers"></div></div></div>
		</div></div>`,
	);
	expect(lineNumberGutterW(dom)).toBe(0);
});

test("异常宽度夹在 120 以内（否则条子会被推到屏幕中间）", () => {
	const dom = makeDom(
		`<div class="cm-editor"><div class="cm-scroller">
			<div class="cm-gutters"><div class="cm-gutter"><div class="cm-gutterElement cm-lineNumbers"></div></div></div>
		</div></div>`,
	);
	withWidth(dom.querySelector(".cm-lineNumbers") as HTMLElement, 400);
	expect(lineNumberGutterW(dom)).toBe(120);
});