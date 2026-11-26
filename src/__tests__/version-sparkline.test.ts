/**
 * @jest-environment jsdom
 */

/**
 * 单文件字数心电图（新功能一 P1，2026-10-30）护栏。
 *
 * 重点不是画得好不好看，而是**事件点判据**别写歪：
 *  - 大改 = 字数动得多或增删行多；
 *  - 静默 = 相邻两版隔得久（这条最容易漏，用户最想看的恰恰是它）；
 *  - 重构 = 字数几乎没变但删了不少行（"字数骗人"的那类改动）。
 */

import { polyfillDom } from "./_sim-dom";
import { readFileSync } from "fs";
import { join } from "path";
import { buildVersionSparkline, detectVersionEvents, SILENT_DAYS } from "../ui/version-sparkline";

import type { FileVersion } from "../models";

polyfillDom();

function ver(ref: string, dayOffset: number, words: number, added = 0, removed = 0): FileVersion {
	const d = new Date(2025, 0, 1 + dayOffset, 12, 0, 0);
	return { ref, timestamp: d.toISOString(), addedLines: added, removedLines: removed, words };
}

describe("事件点判据", () => {
	it("首个版本记「首次记录」", () => {
		const e = detectVersionEvents([ver("a", 0, 500)]);
		expect(e.map((x) => x.kind)).toEqual(["birth"]);
	});

	it("字数暴涨 → 大改", () => {
		const e = detectVersionEvents([ver("a", 0, 1000), ver("b", 3, 1600, 80, 5)]);
		expect(e.some((x) => x.kind === "big")).toBe(true);
	});

	it("隔了 60 天 → 静默（并带上天数）", () => {
		const e = detectVersionEvents([ver("a", 0, 800), ver("b", 60, 900, 5, 2)]);
		const silent = e.find((x) => x.kind === "silent");
		expect(silent).toBeTruthy();
		expect(silent?.days).toBeGreaterThanOrEqual(SILENT_DAYS);
		// 小改动不该同时被算成大改
		expect(e.some((x) => x.kind === "big")).toBe(false);
	});

	it("删 40 行但字数几乎没变 → 重构（不是大改）", () => {
		const e = detectVersionEvents([ver("a", 0, 1000), ver("b", 2, 1020, 0, 40)]);
		expect(e.some((x) => x.kind === "refactor")).toBe(true);
		expect(e.some((x) => x.kind === "big")).toBe(false);
	});

	it("日常小改不产生任何事件", () => {
		const e = detectVersionEvents([ver("a", 0, 1000), ver("b", 2, 1040, 6, 3)]);
		expect(e.map((x) => x.kind)).toEqual(["birth"]);
	});

	it("大改与静默可以同时命中（隔了很久又大改）", () => {
		const e = detectVersionEvents([ver("a", 0, 500), ver("b", 90, 1400, 120, 10)]);
		const kinds = e.map((x) => x.kind);
		expect(kinds).toContain("silent");
		expect(kinds).toContain("big");
	});
});

describe("P2：疑似合并/搬迁（字数腰斩 + 大量删行）", () => {
	it("字数腰斩且删 120 行 → move，且不再算成大改", () => {
		const e = detectVersionEvents([ver("a", 0, 5000), ver("b", 3, 1200, 5, 120)]);
		const kinds = e.map((x) => x.kind);
		expect(kinds).toContain("move");
		expect(kinds).not.toContain("big");
	});

	it("删得多但字数没腰斩 → 不算 move（那是普通大改）", () => {
		const e = detectVersionEvents([ver("a", 0, 5000), ver("b", 3, 4200, 5, 120)]);
		expect(e.some((x) => x.kind === "move")).toBe(false);
		expect(e.some((x) => x.kind === "big")).toBe(true);
	});

	it("字数腰斩但只删几行（如整段粗剪）→ 不算 move", () => {
		const e = detectVersionEvents([ver("a", 0, 5000), ver("b", 3, 1200, 5, 3)]);
		expect(e.some((x) => x.kind === "move")).toBe(false);
	});
});

describe("P2：缩放条（触摸端的可用路径）", () => {
	it("跨度很短不出现缩放条", () => {
		const el = buildVersionSparkline([ver("a", 0, 500), ver("b", 10, 900)], { onPick: () => {} });
		expect(el.querySelector(".vc-spark-zoom")?.hasAttribute("hidden")).toBe(true);
	});

	it("跨度超过半年出现缩放条，且有「近 3 月」按钮", () => {
		const el = buildVersionSparkline([ver("a", 0, 500), ver("b", 800, 900)], { onPick: () => {} });
		const bar = el.querySelector(".vc-spark-zoom");
		expect(bar?.hasAttribute("hidden")).toBe(false);
		const texts = [...el.querySelectorAll(".vc-spark-zoombtn")].map((b) => b.textContent);
		expect(texts).toContain("全部");
		expect(texts).toContain("近 3 月");
	});

	it("点「近 3 月」后只画窗口内的版本（点数变少、可再点「全部」还原）", () => {
		// 3 个版本：0 天 / 400 天 / 800 天 —— 近 3 月只该留最后一版（+ 前一版做接续）
		const vs = [ver("a", 0, 500), ver("b", 400, 900), ver("c", 800, 1200)];
		const el = buildVersionSparkline(vs, { onPick: () => {} });
		const before = el.querySelectorAll(".vc-spark-hit").length;
		const btn = [...el.querySelectorAll(".vc-spark-zoombtn")].find((b) => b.textContent === "近 3 月");
		(btn as HTMLButtonElement).dispatchEvent(new MouseEvent("click"));
		const after = el.querySelectorAll(".vc-spark-hit").length;
		expect(after).toBeLessThan(before);
		const all = [...el.querySelectorAll(".vc-spark-zoombtn")].find((b) => b.textContent === "全部");
		(all as HTMLButtonElement).dispatchEvent(new MouseEvent("click"));
		expect(el.querySelectorAll(".vc-spark-hit").length).toBe(before);
	});
});

describe("渲染与交互", () => {
	it("版本不足 2 个 → 给说明，不画空图", () => {
		const el = buildVersionSparkline([ver("a", 0, 500)], { onPick: () => {} });
		expect(el.querySelector("svg")).toBeNull();
		expect(el.textContent).toContain("只有 1 个版本");
	});

	it("没有字数数据 → 说明原因", () => {
		const el = buildVersionSparkline([ver("a", 0, 0), ver("b", 5, 0)], { onPick: () => {} });
		expect(el.querySelector("svg")).toBeNull();
		expect(el.textContent).toContain("没有字数数据");
	});

	it("有折线，点数据点回调对应版本", () => {
		const vs = [ver("a", 0, 500), ver("b", 10, 900, 40, 2), ver("c", 30, 1200, 30, 5)];
		const picked: string[] = [];
		const el = buildVersionSparkline(vs, { onPick: (v) => picked.push(v.ref) });
		expect(el.querySelector(".vc-spark-line")?.getAttribute("points")?.split(" ").length).toBe(3);
		const hits = el.querySelectorAll(".vc-spark-hit");
		expect(hits.length).toBe(3);
		(hits[1] as SVGCircleElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(picked).toEqual(["b"]);
	});

	it("图例只列出现过的事件类别", () => {
		const el = buildVersionSparkline([ver("a", 0, 1000), ver("b", 2, 1040, 6, 3)], { onPick: () => {} });
		const legend = el.querySelector(".vc-spark-legend");
		expect(legend?.textContent).toContain("首次记录");
		expect(legend?.textContent).not.toContain("大改");
	});
});


describe("实现护栏", () => {
	const src = readFileSync(join(__dirname, "..", "ui", "version-sparkline.ts"), "utf8");

	it("曲线用 xMidYMid meet（不用 none，否则轴文字横向变形）", () => {
		expect(src).toContain('preserveAspectRatio: "xMidYMid meet"');
		expect(src).not.toContain('preserveAspectRatio: "none"');
	});

	it("X 轴用真实时间（静默期才有意义），不是等距索引", () => {
		expect(src).toContain("(tsOf(ordered[i]) - t0) / span");
	});
});
