/**
 * VC-28 · 时光回廊增强护栏（2026-11-13）
 *
 * 沿用 vc-batch-e 的教训：能跑真实 DOM 的一律不退化成「只读源码字符串」。
 * 四件事：徽章分组读得懂 / 轴点点得动 / 来源条回得来 / 接线与样式没被改丢。
 *
 * @jest-environment jsdom
 */

import { readFileSync } from "fs";
import path from "path";
import { groupMilestones } from "../core/milestones";
import type { Milestone } from "../core/milestones";
import { renderStoryPanels } from "../views/corridor-story";
import type { Beat, Concentration, Freshness } from "../core/chronicle-story";
import { renderCorridorBadgeWall } from "../ui/corridor-badges";
import { buildCorridorOriginBar } from "../ui/corridor-origin-bar";

const SRC = path.resolve(__dirname, "..");
const read = (p: string) => readFileSync(path.join(SRC, p), "utf8").replace(/\r\n/g, "\n");

const beat = (over: Partial<Beat> = {}): Beat => ({
	kind: "burst",
	at: Date.UTC(2026, 2, 14),
	label: "03-08~03-14",
	sentence: "03-08 起的一周，42 条记录：动了 12 篇、新建 3 篇",
	weight: 44,
	count: 42,
	dayKey: "2026-03-14",
	...over,
});

const concentration = (): Concentration => ({
	totalFiles: 230, topPct: 10, topFiles: 23, topShare: 0.78,
	concentrated: true, sentence: "你以为在维护一个库，其实只在维护这 23 篇。",
});

const freshness = (): Freshness => ({
	months: [{ key: "2026-01", fresh: 12, revisit: 3, dormant: 5, total: 20 }],
	delta: 0, trend: "flat", sentence: "大体持平。", insufficient: true,
});

function mountStory(beats: Beat[]) {
	const host = document.createElement("div");
	const jumps: Array<{ dayKey?: string; monthKey?: string; label?: string }> = [];
	renderStoryPanels(host, { beats, concentration: concentration(), freshness: freshness() }, (j) => jumps.push(j));
	return { host, jumps };
}

const ms = (over: Partial<Milestone> = {}): Milestone => ({
	id: "seed", icon: "🌱", title: "第一颗种子", text: "账本里的第一篇新建笔记",
	at: Date.UTC(2026, 2, 14), ...over,
});

describe("VC-28 · groupMilestones（纯函数）", () => {
	it("按 at 是否为 null 分组，组内保持传入顺序", () => {
		const a = ms({ id: "a", at: 100 });
		const b = ms({ id: "b", at: null });
		const c = ms({ id: "c", at: 50 });
		expect(groupMilestones([a, b, c])).toEqual({ done: [a, c], locked: [b] });
	});

	it("空数组 / 全未点亮都不抛错", () => {
		expect(groupMilestones([])).toEqual({ done: [], locked: [] });
		expect(groupMilestones([ms({ at: null })]).done).toHaveLength(0);
	});
});

describe("VC-28 · 史记时间轴轴点", () => {
	it("轴点是 div[role=button]，带 tabindex 与 aria-label，不再只是 cursor:help 的 span", () => {
		const { host } = mountStory([beat()]);
		const dot = host.querySelector(".vc-story-dot") as HTMLElement;
		expect(dot.tagName).toBe("DIV");
		expect(dot.getAttribute("role")).toBe("button");
		expect(dot.getAttribute("tabindex")).toBe("0");
		expect(dot.getAttribute("aria-label")).toContain("查看 03-08~03-14");
		expect(dot.title).toContain("点击查看这个月的变动日历");
	});

	it("点轴点与点清单项跳到同一个月，且都带来源 label", () => {
		const { host, jumps } = mountStory([beat()]);
		const dot = host.querySelector(".vc-story-dot") as HTMLElement;
		const item = host.querySelector(".vc-story-item") as HTMLElement;
		dot.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(jumps[0]).toEqual({ dayKey: "2026-03-14", monthKey: undefined, label: "爆发周 03-08~03-14" });
		item.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(jumps[1]).toEqual(jumps[0]);
	});

	it("Enter / Space 键盘可达；普通键不触发", () => {
		const { host, jumps } = mountStory([beat()]);
		const dot = host.querySelector(".vc-story-dot") as HTMLElement;
		dot.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
		expect(jumps).toHaveLength(0);
		dot.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		dot.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
		expect(jumps).toHaveLength(2);
	});

	it("三块面板各带一个 ①②③ 序号，快速滑动能分辨读到第几块", () => {
		const { host } = mountStory([beat()]);
		expect(
			Array.from(host.querySelectorAll(".vc-story-step")).map((e) => e.textContent),
		).toEqual(["①", "②", "③"]);
	});
});

describe("VC-28 · 徽章墙分组", () => {
	it("两组标题带数量，文字角标不再只靠 opacity", () => {
		const host = document.createElement("div");
		renderCorridorBadgeWall(host, [
			ms({ id: "a", title: "已达成 A" }),
			ms({ id: "b", title: "已达成 B" }),
			ms({ id: "c", title: "待达成 C", at: null }),
		], () => {});
		const groups = Array.from(host.querySelectorAll(".vc-corridor-grouphead"));
		expect(groups.map((g) => g.textContent)).toEqual([
			expect.stringContaining("已点亮 2 枚"),
			expect.stringContaining("待点亮 1 枚"),
		]);
		expect(groups[1].className).toContain("is-locked");
		const states = Array.from(host.querySelectorAll(".vc-corridor-badge-state")).map((e) => e.textContent);
		expect(states).toEqual(["已点亮", "已点亮", "待点亮"]);
		expect(host.querySelectorAll(".vc-corridor-badge.is-locked").length).toBe(1);
	});

	it("已点亮徽章可点且键盘可达，未点亮卡不骗键盘焦点", () => {
		const host = document.createElement("div");
		const jumps: Array<[number, string]> = [];
		renderCorridorBadgeWall(host, [
			ms({ id: "a", title: "百篇筑基", at: 1000 }),
			ms({ id: "b", title: "尚未", at: null }),
		], (at, label) => jumps.push([at, label]));
		const cards = Array.from(host.querySelectorAll(".vc-corridor-badge")) as HTMLElement[];
		expect(cards[0].getAttribute("role")).toBe("button");
		expect(cards[0].getAttribute("tabindex")).toBe("0");
		expect(cards[0].getAttribute("aria-label")).toContain("百篇筑基");
		expect(cards[1].hasAttribute("role")).toBe(false);
		expect(cards[1].hasAttribute("tabindex")).toBe(false);

		cards[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
		cards[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		cards[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(jumps).toEqual([[1000, "徽章「百篇筑基」"], [1000, "徽章「百篇筑基」"]]);
	});

	it("空账本不渲染空壳分组", () => {
		const host = document.createElement("div");
		renderCorridorBadgeWall(host, [], () => {});
		expect(host.children.length).toBe(0);
	});
});

describe("VC-28 · 回廊来源条", () => {
	it("写明来自哪个节点，两颗按钮各自触发回调", () => {
		let back = 0;
		let close = 0;
		const bar = buildCorridorOriginBar("爆发周 03-08~03-14", () => back++, () => close++);
		expect(bar.getAttribute("role")).toBe("status");
		expect(bar.textContent).toContain("来自时光回廊 · 爆发周 03-08~03-14");
		expect(bar.textContent).toContain("回到回廊");
		const closeBtn = bar.querySelector(".vc-corridor-origin-close") as HTMLElement;
		expect(closeBtn.getAttribute("aria-label")).toContain("关闭");
		(bar.querySelector(".vc-corridor-origin-btn") as HTMLElement)
			.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		closeBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(back).toBe(1);
		expect(close).toBe(1);
	});

	it("label 为空时也不出现 undefined / NaN", () => {
		const bar = buildCorridorOriginBar("", () => {}, () => {});
		expect(bar.textContent).toContain("来自时光回廊 · 某个节点");
		expect(bar.textContent).not.toContain("undefined");
	});
});

describe("VC-28 · 接线与样式契约", () => {
	it("月视图接上来源条，回廊不再自己画 badge grid", () => {
		const src = read("views/calendar-view.ts");
		expect(src).toContain("buildCorridorOriginBar(");
		expect(src).toContain("renderCorridorBadgeWall(");
		expect(src).toContain("this.corridorOrigin = jump.label ?? key");
		expect(src).toContain("vc-corridor-overview-label");
		expect(src).not.toContain("const grid = body.createDiv({ cls: \"vc-corridor-grid\" });");
	});

	it("切模式 / 翻月 / 点今天都会清掉来源，不落盘", () => {
		const src = read("views/calendar-view.ts");
		expect(src.match(/this\.corridorOrigin = null;/g)?.length).toBeGreaterThanOrEqual(6);
	});

	it("样式含分组 / 角标 / 来源条 / 移动端 40px 触摸目标", () => {
		const css = read("styles.css");
		for (const k of [
			".vc-corridor-grouphead", ".vc-corridor-badge-state", ".vc-corridor-origin",
			".vc-story-step", ".vc-story-dot::after",
		]) expect(css).toContain(k);
		expect(css).toContain(".vc-corridor-origin-close { width: 40px !important; height: 40px !important;");
		expect(css).toContain(".vc-story-dot::after { inset: -14px; }");
	});
});
