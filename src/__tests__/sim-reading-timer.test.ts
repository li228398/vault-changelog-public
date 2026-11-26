/**
 * @jest-environment jsdom
 */
/**
 * 读书日历 · 阅读明细计时器 UI 契约（2026-11-18）
 * 用 Object.create(prototype) 绕过 ItemView 构造，只注入 renderReadTimerCard/buildReadTimerBody 所需字段。
 */
import * as fs from "fs";
import { TFile } from "obsidian";
import { polyfillDom } from "./_sim-dom";
import { ReadingCalendarView } from "../views/reading-calendar-view";
import { newTimerState, startTimer, pauseTimer, type ReadingTimerState } from "../core/reading-log";

polyfillDom();

function makeFile(path: string): TFile {
	const f = Object.create(TFile.prototype) as any;
	f.path = path;
	f.basename = path.split("/").pop()!.replace(/\.md$/, "");
	f.extension = "md";
	return f as TFile;
}

function makeView(over: {
	state?: ReadingTimerState;
	collapsed?: boolean;
	doc?: string;
	log?: unknown[];
} = {}): any {
	const v = Object.create(ReadingCalendarView.prototype) as any;
	v.readTimer = over.state ?? newTimerState();
	v.readTimerCollapsed = over.collapsed ?? false;
	v.currentDocPath = over.doc ?? "";
	const file = over.doc ? makeFile(over.doc) : null;
	const frontmatter: Record<string, unknown> = {};
	if (over.log) frontmatter["阅读明细"] = over.log;
	v.app = {
		vault: {
			getAbstractFileByPath: (p: string) => (p === over.doc ? file : null),
		},
		metadataCache: {
			getFileCache: () => ({ frontmatter }),
		},
	};
	v.closed = false;
	return v;
}

const root = () => document.createElement("div");

describe("读书日历 · 阅读计时卡", () => {
	it("未开始态：三颗大按钮在，开始可用、暂停/停止禁用，时钟 00:00:00", () => {
		const v = makeView();
		const r = root();
		v.renderReadTimerCard(r);
		expect(r.querySelector(".vc-rt-card")).not.toBeNull();
		expect(r.querySelectorAll(".vc-rt-btn").length).toBe(3);
		const start = r.querySelector(".vc-rt-start") as HTMLButtonElement;
		const pause = r.querySelector(".vc-rt-pause") as HTMLButtonElement;
		const stop = r.querySelector(".vc-rt-stop") as HTMLButtonElement;
		expect(start.disabled).toBe(false);
		expect(pause.disabled).toBe(true);
		expect(stop.disabled).toBe(true);
		expect((r.querySelector(".vc-rt-clock") as HTMLElement).textContent).toBe("00:00:00");
	});

	it("计时中态：开始禁用、暂停/停止可用，状态徽标为「计时中」", () => {
		const v = makeView({ state: startTimer(newTimerState(), "a.md", Date.now() - 9000) });
		const r = root();
		v.renderReadTimerCard(r);
		const start = r.querySelector(".vc-rt-start") as HTMLButtonElement;
		const pause = r.querySelector(".vc-rt-pause") as HTMLButtonElement;
		const stop = r.querySelector(".vc-rt-stop") as HTMLButtonElement;
		expect(start.disabled).toBe(true);
		expect(pause.disabled).toBe(false);
		expect(stop.disabled).toBe(false);
		// 主 CTA 跟随「此刻最该点的按钮」：计时中是暂停，不是禁用的开始。
		expect(pause.classList.contains("mod-cta")).toBe(true);
		expect(start.classList.contains("mod-cta")).toBe(false);
		expect((r.querySelector(".vc-rt-state") as HTMLElement).textContent).toContain("计时中");
		expect((r.querySelector(".vc-rt-clock") as HTMLElement).textContent).not.toBe("00:00:00");
	});

	it("暂停态：开始按钮变「继续」可用、暂停禁用，停止可用", () => {
		let st = startTimer(newTimerState(), "a.md", 0);
		st = pauseTimer(st, 8000);
		const v = makeView({ state: st });
		const r = root();
		v.renderReadTimerCard(r);
		const start = r.querySelector(".vc-rt-start") as HTMLButtonElement;
		const pause = r.querySelector(".vc-rt-pause") as HTMLButtonElement;
		expect(start.textContent).toContain("继续");
		expect(start.disabled).toBe(false);
		expect(pause.disabled).toBe(true);
		expect((r.querySelector(".vc-rt-state") as HTMLElement).textContent).toContain("已暂停");
	});

	it("收起态：摘要并进标题行（一行），不渲染大按钮、不再有独立提示行", () => {
		const v = makeView({ collapsed: true, doc: "笔记A.md" });
		const r = root();
		v.renderReadTimerCard(r);
		const card = r.querySelector(".vc-rt-card") as HTMLElement;
		expect(card.classList.contains("is-collapsed")).toBe(true);
		const summary = r.querySelector(".vc-rt-summary.is-inline") as HTMLElement;
		expect(summary).not.toBeNull();
		expect(summary.textContent).toContain("未开始");
		expect(summary.textContent).toContain("笔记A");
		expect(summary.closest(".vc-card-head")).toBeTruthy();
		expect(card.querySelector(".vc-card-title")?.textContent).toBe("阅读计时");
		expect(r.querySelector(".vc-rt-btns")).toBeNull();
		// 卡体仍保留占位（让 buildCard 不显示「暂无数据」），但由 CSS 收掉整行。
		expect((r.querySelector(".vc-rt-collapsed") as HTMLElement).textContent).toBe("");
		const css = fs.readFileSync("src/styles.css", "utf8");
		expect(css).toContain(".vc-rt-card.is-collapsed .vc-card-body { display: none; }");
	});

	it("当前文档明细：渲染日期 / 进度 / 时长，最多 6 条且倒序", () => {
		const log = Array.from({ length: 8 }, (_, i) => ({
			日期: `2026-11-${String(i + 10).padStart(2, "0")} 09:00`,
			进度: i * 10,
			时长秒: 600 + i,
		}));
		const v = makeView({ doc: "书.md", log });
		const r = root();
		v.renderReadTimerCard(r);
		const rows = r.querySelectorAll(".vc-rt-detail-row");
		expect(rows.length).toBe(6);
		// 倒序：最新（第 8 条，日期 17 号）在最上
		expect((rows[0].querySelector(".vc-rt-d-date") as HTMLElement).textContent).toContain("2026-11-17");
		expect(r.querySelector(".vc-rt-detail-more")!.textContent).toContain("共 8 条");
	});

	it("无当前文档：明细区给引导文案而非空白", () => {
		const v = makeView({ doc: "" });
		const r = root();
		v.renderReadTimerCard(r);
		expect((r.querySelector(".vc-rt-detail-empty") as HTMLElement).textContent).toContain("打开一篇笔记");
	});
});
