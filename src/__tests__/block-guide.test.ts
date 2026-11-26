/**
 * @jest-environment jsdom
 */

// 块操作首次引导 · 契约
// ------------------------------------------------------------------
// 这是个**默认关**的新功能：用户打开它时本来就不知道手柄长什么样，所以要给一次说明；
// 但每次打开笔记都弹一遍就是骚扰。故锁死四条：
//   关着不弹 / 看过不弹 / 同时只有一个 / 点「知道了」写标志（之后永不再弹）

import { polyfillDom } from "./_sim-dom";
import {
	dismissBlockGuide,
	isBlockGuideOpen,
	maybeShowBlockGuide,
	resetBlockGuide,
} from "../ui/block-guide";

polyfillDom();

function mkPlugin(over: Record<string, unknown> = {}) {
	return {
		settings: { blockOpsEnabled: true, blockOpsGuideSeen: false, ...over },
		saveSettings: jest.fn(async () => {}),
	} as any;
}

const guideEl = (): HTMLElement | null => document.querySelector(".vc-bguide");

afterEach(() => {
	void dismissBlockGuide(mkPlugin()); // 清掉可能残留的浮层
	document.body.innerHTML = "";
});

describe("何时弹", () => {
	it("总开关关着 → 不弹（等于没这个功能）", () => {
		maybeShowBlockGuide(mkPlugin({ blockOpsEnabled: false }));
		expect(guideEl()).toBeNull();
		expect(isBlockGuideOpen()).toBe(false);
	});

	it("开启且没看过 → 弹一次", () => {
		maybeShowBlockGuide(mkPlugin());
		expect(guideEl()).not.toBeNull();
		expect(isBlockGuideOpen()).toBe(true);
	});

	it("已经看过 → 不弹", () => {
		maybeShowBlockGuide(mkPlugin({ blockOpsGuideSeen: true }));
		expect(guideEl()).toBeNull();
	});

	it("连调多次只弹一个（active-leaf-change 触发很频繁）", () => {
		const p = mkPlugin();
		maybeShowBlockGuide(p);
		maybeShowBlockGuide(p);
		maybeShowBlockGuide(p);
		expect(document.querySelectorAll(".vc-bguide").length).toBe(1);
	});

	it("文案说明两个入口（悬停手柄 / 命令面板）", () => {
		maybeShowBlockGuide(mkPlugin());
		const text = guideEl()?.textContent ?? "";
		expect(text).toContain("悬停");
		expect(text).toContain("块操作 · 当前块");
	});
});

describe("关掉时写标志", () => {
	it("点「知道了」→ 移除浮层 + 记「看过」+ 落盘", async () => {
		const p = mkPlugin();
		maybeShowBlockGuide(p);
		const ok = guideEl()?.querySelector<HTMLButtonElement>(".vc-bguide-ok");
		expect(ok).toBeTruthy();
		ok?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		await Promise.resolve();
		expect(guideEl()).toBeNull();
		expect(p.settings.blockOpsGuideSeen).toBe(true);
		expect(p.saveSettings).toHaveBeenCalled();
	});

	it("点 ✕ 同样写标志（不是只藏起来）", async () => {
		const p = mkPlugin();
		maybeShowBlockGuide(p);
		guideEl()
			?.querySelector<HTMLButtonElement>(".vc-bguide-close")
			?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		await Promise.resolve();
		expect(guideEl()).toBeNull();
		expect(p.settings.blockOpsGuideSeen).toBe(true);
	});

	it("同一会话里关掉后再调 → 不再弹（读的是刚写的标志）", async () => {
		const p = mkPlugin();
		maybeShowBlockGuide(p);
		await dismissBlockGuide(p);
		maybeShowBlockGuide(p);
		expect(guideEl()).toBeNull();
	});

	it("幂等：重复 dismiss 不炸、不重复落盘", async () => {
		const p = mkPlugin();
		maybeShowBlockGuide(p);
		await dismissBlockGuide(p);
		await dismissBlockGuide(p);
		expect(p.saveSettings).toHaveBeenCalledTimes(1);
	});
});

describe("设置页的「再看一次」", () => {
	it("复位标志（不立刻弹，下次进编辑器才弹）", async () => {
		const p = mkPlugin({ blockOpsGuideSeen: true });
		await resetBlockGuide(p);
		expect(p.settings.blockOpsGuideSeen).toBe(false);
		expect(p.saveSettings).toHaveBeenCalled();
		expect(guideEl()).toBeNull();
	});
});
