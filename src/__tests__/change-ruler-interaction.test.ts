/** @jest-environment jsdom */
import * as fs from "fs";
import * as path from "path";
import { findBefore } from "../ui/change-peek";
// 变更总览条「交互 + 与内联 diff 联动」的渲染态测试。
//
// 关键回归（用户 2026-09-28 移动端反馈「点了一次就一直变得很宽」）：
//   触摸端没有 hover，但点按会合成 pointerenter/mouseenter 且往往不触发 leave，
//   旧实现（mouseenter 加宽 / mouseleave 复位）会让条子点一下后**永久加宽**。
//   现按 pointerType 判定：只有真正的鼠标才加宽。
jest.mock("@codemirror/view", () => ({
	EditorView: class {
		static scrollIntoView() {
			return {};
		}
	},
	ViewPlugin: { fromClass: () => ({}) },
	PluginValue: class {},
	ViewUpdate: class {},
}));

import {
	RulerStrip,
	ChangeRulerManager,
	pickNearestMark,
	pickNearestSegment,
} from "../ui/change-ruler";
import { polyfillDom } from "./_sim-dom";

beforeAll(() => polyfillDom());
// 联动高亮用 setTimeout 延时移除 class；用假定时器避免测试结束后仍留活动计时器。
beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

/** 造一个最小可用的 fake EditorView：只需 RulerStrip 会碰到的字段。 */
function makeView() {
	const dom = document.createElement("div");
	const scroller = document.createElement("div");
	Object.defineProperties(scroller, {
		offsetWidth: { value: 300, configurable: true },
		clientWidth: { value: 300, configurable: true },
		scrollHeight: { value: 3000, configurable: true },
		clientHeight: { value: 600, configurable: true },
	});
	const line = document.createElement("div");
	line.className = "cm-line";
	const view: any = {
		dom,
		scrollDOM: scroller,
		state: {
			doc: {
				lines: 5,
				line: (n: number) => ({ from: (n - 1) * 10, to: n * 10 - 1 }),
				toString: () => "a\nb\nc\nd\ne",
			},
		},
		lineBlockAt: () => ({ top: 0, height: 20 }),
		dispatch: jest.fn(),
		focus: jest.fn(),
		domAtPos: () => ({ node: line, offset: 0 }),
	};
	return { view, line };
}

function makeMgr(side: "left" | "right" = "right", extra: Record<string, unknown> = {}) {
	const plugin: any = {
		settings: { editorChangeRuler: true, changeRulerSide: side, ...extra },
		changeSource: null,
	};
	return new ChangeRulerManager(plugin);
}

/** 派发一个带 pointerType 的指针事件（jsdom 无 PointerEvent，手动补字段）。 */
function firePointer(el: HTMLElement, type: string, pointerType: string, clientY = 0) {
	const ev = new Event(type) as any;
	ev.pointerType = pointerType;
	ev.clientY = clientY;
	el.dispatchEvent(ev);
}

describe("变更总览条：交互与内联 diff 联动", () => {
	it("浮条：红色 −N 删除计数 + 「查看变更内容」按钮（2026-11-24）", () => {
		const { view } = makeView();
		const strip = new RulerStrip(view, makeMgr());
		strip.render([{ start: 0, end: 1, removed: 3 } as any], "基线");
		(strip as any).updateNav();
		const nav = (strip as any).navEl as HTMLElement;
		const del = nav.querySelector(".vc-crnav-del") as HTMLElement;
		expect(del.textContent).toBe("−3");
		expect(del.classList.contains("is-empty")).toBe(false);
		const peek = nav.querySelector(".vc-crnav-peek") as HTMLElement;
		expect(peek).toBeTruthy();
		expect(peek.getAttribute("aria-label")).toBe("查看变更内容");
	});

	it("pickNearestSegment 取段中心最近的一段（空序列返回 null）", () => {
		const segs = [
			{ top: 0, h: 10, start: 1, end: 1 },
			{ top: 100, h: 10, start: 9, end: 9 },
		];
		expect(pickNearestSegment(segs, 3)!.start).toBe(1);
		expect(pickNearestSegment(segs, 104)!.start).toBe(9);
		expect(pickNearestSegment([], 5)).toBeNull();
	});

	it("触摸 pointerenter 不加宽；鼠标 pointerenter 才加宽、离开复位", () => {
		const { view } = makeView();
		const strip = new RulerStrip(view, makeMgr());
		const el = strip.strip;
		const base = el.style.width;
		expect(base).not.toBe(""); // 构造期已设常态宽

		firePointer(el, "pointerenter", "touch");
		expect(el.style.width).toBe(base); // 触摸不加宽（回归点）

		firePointer(el, "pointerenter", "mouse");
		// 断言「比常态更宽」而非写死像素：宽度是会随可见性调参的值（2026-10-04 由 3→7 常态、9→12 悬停），
		// 这里要锁的是**交互契约**（鼠标悬停才加宽），不是某个具体数字
		expect(parseFloat(el.style.width)).toBeGreaterThan(parseFloat(base)); // 鼠标加宽
		expect(el.style.width).toBe("12px"); // 当前取值（改参数时同步此行注释）

		firePointer(el, "pointerleave", "mouse");
		expect(el.style.width).toBe(base); // 离开复位
	});

	it("触摸点按（enter→down→up→click）后条子仍为常态宽，不会被永久撑宽", () => {
		const { view } = makeView();
		const strip = new RulerStrip(view, makeMgr());
		strip.render([{ start: 0, end: 1 }], "基线");
		const el = strip.strip;
		const base = el.style.width;

		firePointer(el, "pointerenter", "touch");
		firePointer(el, "pointerdown", "touch");
		firePointer(el, "pointerup", "touch");
		expect(el.style.width).toBe(base);
	});

	it("点击某段：滚动定位 + 给对应行加联动高亮 class（与内联 diff 同一批行）", () => {
		const { view, line } = makeView();
		const strip = new RulerStrip(view, makeMgr());
		strip.render([{ start: 0, end: 1 }], "基线");
		// 注：strip 内除色块外还有一个常驻的视口滑块（.vc-ruler-viewport），故按「色块数」而非「子元素总数」断言
		expect(strip.strip.querySelectorAll(".vc-ruler-seg").length).toBe(1);
		expect(strip.strip.querySelector(".vc-ruler-seg")!.getAttribute("title")).toContain("行");

		const click = new Event("click") as any;
		click.clientY = 1;
		strip.strip.dispatchEvent(click);

		expect(view.dispatch).toHaveBeenCalled(); // 发生了滚动定位
		expect(line.classList.contains("vc-ediff-flash")).toBe(true); // 联动高亮
	});

	// —— 变更导航浮条（2026-10-25）：↑ 3 / 12 ↓ ——
	// 两处改动中间隔 3 行（> 合并阈值 1），不会被视觉合并成一段。
	const TWO = [{ start: 0, end: 0 }, { start: 4, end: 4 }];

	it("浮条：常驻模式直接给出「1 / 2」+ 行区间，点 ↓ 触发跳转", () => {
		const { view } = makeView();
		view.state.selection = { main: { head: 0 } };
		const strip = new RulerStrip(view, makeMgr("right", { changeRulerNavBar: "always" }));
		strip.render(TWO, "基线");

		const nav = view.dom.querySelector(".vc-crnav") as HTMLElement;
		expect(nav).toBeTruthy();
		expect(nav.style.display).toBe("flex"); // 常驻：渲染完就可见
		expect(nav.querySelector(".vc-crnav-count")!.textContent).toBe("1 / 2");
		expect(nav.querySelector(".vc-crnav-where")!.textContent).toContain("第 1");

		(nav.querySelector(".vc-crnav-next") as HTMLElement).dispatchEvent(new Event("click"));
		expect(view.dispatch).toHaveBeenCalled();
	});

	it("浮条：触发式（默认）渲染后不打扰；跳转后浮现，5 秒后自收", () => {
		const { view } = makeView();
		view.state.selection = { main: { head: 0 } };
		const strip = new RulerStrip(view, makeMgr());
		strip.render(TWO, "基线");

		const nav = view.dom.querySelector(".vc-crnav") as HTMLElement;
		expect(nav.style.display).toBe("none"); // auto：不主动弹

		strip.jumpByDir(1); // 跳到下一处
		expect(nav.style.display).toBe("flex");
		// fake view 的 dispatch 不会真的移动光标 → 序号仍按原光标行算，只要能显示即可
		expect(nav.querySelector(".vc-crnav-count")!.textContent).toMatch(/\/ 2$/);

		jest.advanceTimersByTime(5000);
		expect(nav.style.display).toBe("none"); // 超时自动淡出（桌面 5s）
	});

	it("浮条：命令钉住后不再自动收起；再钉一次恢复自动收起", () => {
		const { view } = makeView();
		view.state.selection = { main: { head: 0 } };
		const strip = new RulerStrip(view, makeMgr());
		strip.render(TWO, "基线");
		const nav = view.dom.querySelector(".vc-crnav") as HTMLElement;

		expect(strip.togglePinned()).toBe(true);
		expect(nav.style.display).toBe("flex");
		expect(nav.classList.contains("is-pinned")).toBe(true);

		jest.advanceTimersByTime(60000); // 钉住 → 多久都不收
		expect(nav.style.display).toBe("flex");

		expect(strip.togglePinned()).toBe(false);
		jest.advanceTimersByTime(5000);
		expect(nav.style.display).toBe("none");
	});

	it("命令护栏：没有改动时 hasChanges() 为 false（别让用户钉住个空气）", () => {
		const { view } = makeView();
		const strip = new RulerStrip(view, makeMgr());
		expect(strip.hasChanges()).toBe(false);
		strip.render(TWO, "基线");
		expect(strip.hasChanges()).toBe(true);
	});

	it("浮条：光标没换处数时不重复写 DOM（高频输入下不抖）", () => {
		const { view } = makeView();
		view.state.selection = { main: { head: 0 } };
		const strip = new RulerStrip(view, makeMgr());
		strip.render(TWO, "基线");
		const nav = view.dom.querySelector(".vc-crnav") as HTMLElement;
		const countEl = nav.querySelector(".vc-crnav-count") as HTMLElement;
		let writes = 0;
		const orig = countEl.setText.bind(countEl);
		(countEl as unknown as { setText: (t: string) => void }).setText = (t: string) => {
			writes++;
			orig(t);
		};
		// 签名未变 → updateNav 不应再写一次文案
		strip.togglePinned();
		strip.togglePinned();
		expect(writes).toBe(0);
	});

	it("浮条：关闭档 / 没有改动时不显示", () => {
		const { view } = makeView();
		view.state.selection = { main: { head: 0 } };
		const off = new RulerStrip(view, makeMgr("right", { changeRulerNavBar: "off" }));
		off.render(TWO, "基线");
		const nav = view.dom.querySelector(".vc-crnav") as HTMLElement;
		expect(nav.style.display).toBe("none");

		const { view: view2 } = makeView();
		const empty = new RulerStrip(view2, makeMgr("right", { changeRulerNavBar: "always" }));
		empty.render([], "基线");
		expect((view2.dom.querySelector(".vc-crnav") as HTMLElement).style.display).toBe("none");
	});
});

// 底部避让：桌面状态栏常被主题做成半透明浮层，正文从它后面穿过去。
// 用户 2026-10-25 截图：浮条「1 / 1 第 153–153 行」正压着状态栏的「2 条反向链接 / 5 个笔记属性」。
describe("变更总览条：底部状态栏避让", () => {
	function rect(top: number, bottom: number) {
		return () => ({ top, bottom, left: 0, right: 300, width: 300, height: bottom - top });
	}

	it("状态栏与编辑器底部重叠 30px → 条子 bottom 让出 30px（浮条同理）", () => {
		const { view } = makeView();
		const sb = document.createElement("div");
		sb.className = "status-bar";
		Object.defineProperty(sb, "getBoundingClientRect", {
			value: rect(570, 600),
			configurable: true,
		});
		document.body.appendChild(sb);
		// 编辑器与滚动区都到 600 → 基础 bottom=0，让位量完全来自状态栏重叠
		Object.defineProperty(view.dom, "getBoundingClientRect", {
			value: rect(0, 600),
			configurable: true,
		});
		Object.defineProperty(view.scrollDOM, "getBoundingClientRect", {
			value: rect(0, 600),
			configurable: true,
		});
		try {
			const strip = new RulerStrip(view, makeMgr());
			expect(strip.strip.style.bottom).toBe("30px");
		} finally {
			sb.remove();
		}
	});

	it("状态栏在编辑器下方（不重叠）→ 不让位", () => {
		const { view } = makeView();
		const sb = document.createElement("div");
		sb.className = "status-bar";
		Object.defineProperty(sb, "getBoundingClientRect", {
			value: rect(600, 630),
			configurable: true,
		});
		document.body.appendChild(sb);
		Object.defineProperty(view.dom, "getBoundingClientRect", {
			value: rect(0, 600),
			configurable: true,
		});
		Object.defineProperty(view.scrollDOM, "getBoundingClientRect", {
			value: rect(0, 600),
			configurable: true,
		});
		try {
			const strip = new RulerStrip(view, makeMgr());
			expect(strip.strip.style.bottom).toBe("0px");
		} finally {
			sb.remove();
		}
	});
});

// 总览条靠左时的定位契约：左侧**只避让看得见行号的那一栏**。
// 原实现一刀切读整个 `.cm-gutters`，把我们自己的**块操作触摸带**（`.vc-bh-gutter`，触摸端 34px）
// 与主题的折叠栏也算进去 → 条子被推离屏幕左缘三十多像素（用户 2026-10-16 报「没贴边、左侧有空白」，
// 并实测「开行号后空白更宽」正好印证空白来自 gutter 宽度）。细口径见 change-ruler-gutter.test.ts。
describe("变更总览条：侧别定位", () => {
	/** 往 view.dom 挂一条 .cm-gutters（jsdom 的 offsetWidth 恒为 0，须显式定义）。
	 *  lineNoW > 0 才挂 `.cm-lineNumbers`，对应"开了行号"。 */
	function withGutter(view: any, gutW: number, lineNoW = 0) {
		const gut = document.createElement("div");
		gut.className = "cm-gutters";
		Object.defineProperty(gut, "offsetWidth", { value: gutW, configurable: true });
		if (lineNoW > 0) {
			const g = document.createElement("div");
			g.className = "cm-gutter cm-lineNumbers";
			const e = document.createElement("div");
			e.className = "cm-gutterElement cm-lineNumbers";
			Object.defineProperty(e, "offsetWidth", { value: lineNoW, configurable: true });
			g.appendChild(e);
			gut.appendChild(g);
		}
		view.dom.appendChild(gut);
	}

	it("靠左：只让开行号那一栏（不压数字），且不残留右侧锚定", () => {
		const { view } = makeView();
		withGutter(view, 62, 26); // gutter 共 62px（触摸带 34 + 行号 26 + 余量），行号自己只占 26px
		const strip = new RulerStrip(view, makeMgr("left"));
		expect(strip.strip.style.left).toBe("28px"); // 26 + 2，而不是 62 + 2
		expect(strip.strip.style.right).toBe("");
	});

	it("靠左但未显示行号栏：真贴边 2px（不再被触摸带 / 折叠栏顶开）", () => {
		const { view } = makeView();
		withGutter(view, 62); // 有 gutter、没有行号
		const strip = new RulerStrip(view, makeMgr("left"));
		expect(strip.strip.style.left).toBe("2px");
	});

	it("靠右仍避让原生滚动条宽度（既有行为不回退）", () => {
		const { view } = makeView();
		Object.defineProperties(view.scrollDOM, {
			offsetWidth: { value: 315, configurable: true },
			clientWidth: { value: 300, configurable: true },
		});
		const strip = new RulerStrip(view, makeMgr("right"));
		expect(strip.strip.style.right).toBe("17px"); // 15 + 2
		expect(strip.strip.style.left).toBe("");
	});

	it("侧别切换：切回右侧后 left 被清除，不会两侧同时锚定", () => {
		const { view } = makeView();
		withGutter(view, 62, 26);
		const strip = new RulerStrip(view, makeMgr("left"));
		expect(strip.strip.style.left).toBe("28px");

		const mgr = (strip as any).mgr;
		mgr.plugin.settings.changeRulerSide = "right";
		(strip as any).applyLayout();

		expect(strip.strip.style.left).toBe("");
		expect(strip.strip.style.right).toBe("2px"); // 无经典滚动条（0）+ 2
	});
});

// 相邻改动合并 + 悬停即时提示（2026-10-06）。
// 用户报「去掉高亮块格式后总览条出现两个有一定距离的绿条」→ 视觉上并成一条；
// 同时把「这块是哪几行 / 跟什么比 / 怎么跳」在悬停时即时说清（系统 title 要等约 1 秒且读不动）。
describe("变更总览条：相邻改动合并 + 悬停提示", () => {
	it("相邻改动合并成**一条**色块，但 parts 保留真实子区间（提示与联动按真实行给）", () => {
		const { view } = makeView();
		const strip = new RulerStrip(view, makeMgr("right"));
		strip.render([{ start: 2, end: 2 }, { start: 4, end: 4 }], "基线 2026-10-05 · v12");

		expect(strip.strip.querySelectorAll(".vc-ruler-seg").length).toBe(1);
		const segs = (strip as any).segments;
		expect([segs[0].start, segs[0].end]).toEqual([3, 5]); // 视觉上连成一段（1-based）
		expect(segs[0].parts.map((p: { start: number; end: number }) => [p.start, p.end])).toEqual([
			[3, 3],
			[5, 5],
		]);
		// 统计/文案按真实行数（2 行），不把中间那行没变的算进去
		expect(strip.strip.querySelector(".vc-ruler-seg")!.getAttribute("title")).toContain("2 行");
	});

	it("鼠标悬停：即时提示写明「哪几行 + 几行改动 + 基线」，色块加亮；离开后隐藏", () => {
		const { view } = makeView();
		const strip = new RulerStrip(view, makeMgr("right"));
		strip.render([{ start: 2, end: 2 }, { start: 4, end: 4 }], "基线 2026-10-05 · v12");
		const tip = view.dom.querySelector(".vc-ruler-tip") as HTMLElement;
		expect(tip).not.toBeNull();
		expect(tip.style.display).toBe("none"); // 没悬停就不显示

		firePointer(strip.strip, "pointermove", "mouse", 400);
		expect(tip.style.display).toBe("block");
		expect(tip.textContent).toContain("第 3 行、第 5 行");
		expect(tip.textContent).toContain("2 行改动");
		expect(tip.textContent).toContain("基线 2026-10-05 · v12");
		expect((strip as any).segments[0].el.classList.contains("is-hot")).toBe(true);

		firePointer(strip.strip, "pointerleave", "mouse");
		expect(tip.style.display).toBe("none");
		const hot = (strip as any).segments[0].el.classList.contains("is-hot");
		expect(hot).toBe(true); // 段对象仍是上一段；离开只收提示与宽度（不强行改色块状态）
	});
});

// 视口指示滑块（Overview Ruler 的「我在哪」反馈）：随滚动移动、不拦截交互、长期存在（render 清色块时不被删）。
describe("变更总览条：视口指示滑块", () => {
	it("构造即存在、pointer-events:none（不拦截点击 / 悬停）", () => {
		const { view } = makeView();
		const strip = new RulerStrip(view, makeMgr("right"));
		const vp = strip.strip.querySelector(".vc-ruler-viewport") as HTMLElement;
		expect(vp).not.toBeNull();
		expect(vp.style.pointerEvents).toBe("none");
	});

	it("render 清空色块时不被删除（长期存活的兄弟层，而非每次重建）", () => {
		const { view } = makeView();
		const strip = new RulerStrip(view, makeMgr("right"));
		(strip as any).render([{ start: 0, end: 2, dup: false }], "基线");
		expect(strip.strip.querySelectorAll(".vc-ruler-seg").length).toBe(1);
		expect(strip.strip.querySelector(".vc-ruler-viewport")).not.toBeNull();

		(strip as any).render([], "基线");
		expect(strip.strip.querySelectorAll(".vc-ruler-seg").length).toBe(0);
		expect(strip.strip.querySelector(".vc-ruler-viewport")).not.toBeNull();
	});

	it("精确模式下滑块按像素比例更新（top = scrollTop/scrollHeight × 条高）", () => {
		const { view } = makeView();
		const mgr = makeMgr("right");
		(mgr as any).plugin.settings.changeRulerPrecise = true; // 精确模式
		const strip = new RulerStrip(view, mgr);
		(strip as any).render([{ start: 0, end: 2, dup: false }], "基线");
		// jsdom 下 clientHeight 恒 0，会让 updateViewport 直接 return；显式 mock 出条高与滚动比例
		Object.defineProperty(strip.strip, "clientHeight", { value: 100, configurable: true });
		const sc = view.scrollDOM as any;
		Object.defineProperty(sc, "scrollHeight", { value: 1000, configurable: true });
		Object.defineProperty(sc, "clientHeight", { value: 200, configurable: true });
		Object.defineProperty(sc, "scrollTop", { value: 400, configurable: true });
		(strip as any).updateViewport();
		const vp = strip.strip.querySelector(".vc-ruler-viewport") as HTMLElement;
		// top = 400/1000 × 100 = 40；h = 200/1000 × 100 = 20
		expect(vp.style.top).toBe("40px");
		expect(vp.style.height).toBe("20px");
	});

	it("行号模式下滑块与标记同坐标系（按行号比例，而非像素比例）", () => {
		// 回归：2026-10-07 用户反馈「映射位置不准」。旧实现滑块恒用 scrollTop/scrollHeight
		//（像素比例），而标记按「行号/总行数」分布 —— 行高不均匀（标题/代码块/图片行更高）时
		// 两个坐标系错位，滑块滚到哪儿都对不上标记。
		const { view } = makeView();
		const strip = new RulerStrip(view, makeMgr("right")); // 默认 = 行号模式
		(strip as any).render([{ start: 0, end: 2, dup: false }], "基线");
		Object.defineProperty(strip.strip, "clientHeight", { value: 100, configurable: true });
		// mock 文档 100 行；可见范围是第 51–60 行（visibleRanges 给的是文档位置，lineAt 换算行号）
		const docLines: any[] = [];
		for (let i = 1; i <= 100; i++) {
			docLines.push({ number: i, from: (i - 1) * 10, to: i * 10 - 1 });
		}
		(view as any).state = {
			doc: {
				lines: 100,
				lineAt: (pos: number) => docLines[Math.min(99, Math.max(0, Math.floor(pos / 10)))],
				line: (n: number) => docLines[n - 1],
			},
		};
		(view as any).visibleRanges = [{ from: 500, to: 599 }]; // → 第 51–60 行
		(strip as any).updateViewport();
		const vp = strip.strip.querySelector(".vc-ruler-viewport") as HTMLElement;
		// top = (51-1)/100 × 100 = 50；h = 10/100 × 100 = 10
		expect(vp.style.top).toBe("50px");
		expect(vp.style.height).toBe("10px");
	});
});

describe("变更总览条：联动高亮的时长与驻留（2026-10-07）", () => {
	const UI_RULER = path.join(__dirname, "../ui/change-ruler.ts");
	const UI_SETTINGS = path.join(__dirname, "../settings.ts");

	it("触摸端默认时长比鼠标端长（没有 hover，只有一次机会看清）", () => {
		const src = fs.readFileSync(UI_RULER, "utf8");
		expect(src).toMatch(/FLASH_MS_TOUCH\s*=\s*2500/);
		expect(src).toMatch(/FLASH_MS_MOUSE\s*=\s*1200/);
		// 默认值必须按 TOUCH 分流，不能写死一个数
		expect(src).toMatch(/ms\s*=\s*TOUCH\s*\?\s*FLASH_MS_TOUCH\s*:\s*FLASH_MS_MOUSE/);
	});

	it("点击跳转用驻留高亮：不设定时器，等用户主动滚动才熄灭", () => {
		const src = fs.readFileSync(UI_RULER, "utf8");
		// sticky 分支：加入 stickyFlash 而不是 setTimeout
		expect(src).toMatch(/if\s*\(sticky\)\s*\{[\s\S]{0,220}stickyFlash\.push/);
		// jumpTo / jumpByDir 都走驻留
		expect(src).toMatch(/flashLines\(seg\.start, seg\.end, undefined, true\)/);
		// 滚动时清除
		expect(src).toMatch(/this\.stickyFlash\.length && Date\.now\(\) > this\.stickyUntil/);
	});

	it("跳转自带滚动必须被忽略，否则刚跳过去就被自己清掉", () => {
		const src = fs.readFileSync(UI_RULER, "utf8");
		expect(src).toMatch(/JUMP_SETTLE_MS/);
		expect(src).toMatch(/this\.stickyUntil = Date\.now\(\) \+ JUMP_SETTLE_MS/);
	});
});

// ── 点变更行「看这段改了什么」（2026-10-07，同一套 diff 体系）──
describe("变更行点击详情：改前匹配与开关契约", () => {
	const UI_DIFF = path.join(__dirname, "../ui/editor-diff.ts");
	const UI_SETTINGS = path.join(__dirname, "../settings.ts");

	it("改了几个字 → 能找回基线里的旧行", () => {
		const base = "明朝的海禁政策相当严格\n郑和下西洋\n白银流入";
		expect(findBefore(base, ["明朝的海禁政策非常严格"])).toBe("明朝的海禁政策相当严格");
	});

	it("完全不同 → 判定为新增（返回空，不瞎猜）", () => {
		expect(findBefore("明朝的海禁政策相当严格", ["清初迁界禁海"])).toBe("");
	});

	it("空输入不抛错", () => {
		expect(findBefore("", ["任意"])).toBe("");
		expect(findBefore("有基线", [])).toBe("");
	});

	it("给了行号锚定 → 同款短行优先匹配点击位置附近（2026-11-24）", () => {
		const target = "戊己庚辛壬癸子丑";
		const filler = Array.from({ length: 30 }, (_, i) => `填充行${i}`).join("\n");
		// 第 1 行和第 32 行是同款短行；hintLine=32 时窗口只覆盖后半段，应命中第 32 行
		const base = `${target}\n${filler}\n${target}`;
		expect(findBefore(base, [`${target}改`], 32)).toBe(target);
	});

	it("部分行匹配不上时保留 …… 占位，改前/改后逐行对齐", () => {
		const base = "明朝的海禁政策相当严格\n郑和下西洋";
		const out = findBefore(base, ["明朝的海禁政策非常严格", "完全新写的一行"], 1);
		expect(out.split("\n")).toEqual(["明朝的海禁政策相当严格", "……"]);
	});

	it("默认必须关闭：不打开 = 原行为（点了没反应）", () => {
		expect(fs.readFileSync(UI_SETTINGS, "utf8")).toMatch(/editorDiffTapPeek: false/);
	});

	it("关闭时不挂回调 —— 编辑器上不存在 __vcDiffTapPeek", () => {
		const src = fs.readFileSync(UI_DIFF, "utf8");
		expect(src).toMatch(/delete\s*\(view as any\)\.__vcDiffTapPeek/);
	});
});

// 标记层 / 章节色带（2026-10-10 需求 ①②④⑤⑥⑨）：新增层不得破坏既有渲染契约。
describe("变更总览条：标记层与章节色带渲染", () => {
	it("只有标记、没有改动时也显示条子，并画出标记", () => {
		const { view } = makeView();
		const strip = new RulerStrip(view, makeMgr("right"));
		strip.render([], "基线", { marks: [{ line: 2, kind: "bookmark", label: "目标行" }] });
		expect(strip.strip.style.display).toBe("block");
		const marks = strip.strip.querySelectorAll(".vc-ruler-mark");
		expect(marks.length).toBe(1);
		expect(marks[0].getAttribute("title")).toContain("书签");
	});

	it("章节色带只在偶数段铺（交替分区）", () => {
		const { view } = makeView();
		const strip = new RulerStrip(view, makeMgr("right"));
		strip.render([{ start: 0, end: 1 }], "基线", {
			sections: [
				{ line: 1, level: 1 },
				{ line: 3, level: 1 },
				{ line: 5, level: 1 },
			],
		});
		expect(strip.strip.querySelectorAll(".vc-ruler-section").length).toBe(2);
	});

	it("空 ranges 且无标记 → 隐藏（既有契约不回退）", () => {
		const { view } = makeView();
		const strip = new RulerStrip(view, makeMgr("right"));
		strip.render([], "基线");
		expect(strip.strip.style.display).toBe("none");
	});

	it("pickNearestMark 取中心最近的一条", () => {
		const ms = [
			{ line: 1, kind: "search" as const, top: 0, h: 10 },
			{ line: 9, kind: "todo" as const, top: 100, h: 10 },
		];
		expect(pickNearestMark(ms, 3)!.line).toBe(1);
		expect(pickNearestMark(ms, 104)!.line).toBe(9);
		expect(pickNearestMark([], 5)).toBeNull();
	});
});

describe("变更导航浮条 · VC-34 关闭本次", () => {
	it("✕ 只关闭本次浮条，不改设置；下次主动触发还能出现", () => {
		const { view } = makeView();
		view.state.selection = { main: { head: 0 } };
		const mgr = makeMgr();
		const strip = new RulerStrip(view, mgr);
		strip.render([{ start: 0, end: 0 }, { start: 4, end: 4 }], "基线");
		const nav = view.dom.querySelector(".vc-crnav") as HTMLElement;
		const close = nav.querySelector(".vc-crnav-close") as HTMLElement;
		expect(close).toBeTruthy();

		strip.togglePinned();
		expect(nav.style.display).toBe("flex");
		close.dispatchEvent(new Event("click"));
		expect(nav.style.display).toBe("none");
		expect(mgr.navMode()).toBe("auto");
		expect(strip.isPinned()).toBe(false);

		strip.jumpByDir(1);
		expect(nav.style.display).toBe("flex");
	});
});

describe("VC-34 导航 ✕ 只关本次，上下文变了重新出现", () => {
	it("✕ 后同签名重算仍不弹；文档头变了（切文件 / 重算）再跳就恢复可见", () => {
		const TWO = [{ start: 0, end: 0 }, { start: 4, end: 4 }];
		const { view } = makeView();
		view.state.selection = { main: { head: 0 } };
		const strip = new RulerStrip(view, makeMgr());
		strip.render(TWO, "基线");

		const nav = view.dom.querySelector(".vc-crnav") as HTMLElement;
		expect(nav).toBeTruthy();
		strip.jumpByDir(1);
		expect(nav.style.display).toBe("flex");

		(nav.querySelector(".vc-crnav-close") as HTMLElement).dispatchEvent(
			new MouseEvent("click", { bubbles: true, cancelable: true }),
		);
		expect(nav.style.display).toBe("none");

		// 同一套改动再重算：签名没变，不应该偷偷复活
		strip.render(TWO, "基线");
		expect(nav.style.display).toBe("none");

		// 切文件 / 重算改动：文档头变了 → navContextSig 变化 → 解除本次关闭
		view.state.doc.toString = () => "全新的一行\nb\nc\nd\ne";
		strip.render(TWO, "基线");
		strip.jumpByDir(1);
		expect(nav.style.display).toBe("flex");
		// 底层状态确实被解除，而不是靠用户操作绕过判断
		expect((strip as any).navDismissed).toBe(false);
	});
});
