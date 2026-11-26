/**
 * @jest-environment jsdom
 */

/**
 * 「仓库全历史变化」护栏（知识地图 ①.5，2026-10-30 新功能）。
 *
 * 规格：`WorkBuddy产出/新仓库变动插件设计/仓库全历史变化-功能规格.md`。
 *
 * 最容易被实现坏掉的是**累计语义**：规格明确写了「2025 累计 100、2026 当年 +30 → 2026 点必须是 130，不是 30」。
 * 这里就用这个例子当第一道闸。
 */

import { polyfillDom } from "./_sim-dom";
import { readFileSync } from "fs";
import { join } from "path";
import {
	buildMonthDays,
	buildRepoHistoryData,
	buildRepoHistorySeries,
	prevMonthOf,
	sameMonthLastYear,
} from "../core/repo-history-build";
import { buildRepoHistoryCard } from "../ui/repo-history-card";
import type { KmNote } from "../core/knowledge-map-build";

polyfillDom();

const NOW = new Date();
const THIS_YEAR = NOW.getFullYear();
const THIS_MONTH = NOW.getMonth() + 1;
const LAST_YEAR = THIS_YEAR - 1;

function ts(y: number, m: number, d = 5): number {
	return new Date(y, m - 1, d, 12, 0, 0).getTime();
}

function note(path: string, createdTs: number, words: number, tags: string[] = []): KmNote {
	return { path, wordCount: words, createdTs, tags } as unknown as KmNote;
}

/** 去年 100 篇（各 100 字，含 1 个「文章/政治」领域），今年 30 篇（各 200 字） */
function sampleNotes(): KmNote[] {
	const out: KmNote[] = [];
	for (let i = 0; i < 100; i++) {
		out.push(note(`去年/甲${i}.md`, ts(LAST_YEAR, 3, 5), 100, ["文章/政治/宪法"]));
	}
	for (let i = 0; i < 30; i++) {
		out.push(note(`今年/乙${i}.md`, ts(THIS_YEAR, 2, 8), 200, ["文章/历史/唐"]));
	}
	return out;
}

describe("累计语义（规格 §3.1 的硬口径）", () => {
	// 领域根必须显式给：空数组时 domainOf 会回退默认根「关键词」，这里的标签是「文章/…」
	const data = buildRepoHistoryData(sampleNotes(), { roots: ["文章"] });

	it("全史按年：去年 100、今年 130（不是 30）", () => {
		const r = buildRepoHistorySeries(data, { level: "all" }, "files");
		expect(r.points.map((p) => p.key)).toEqual([String(LAST_YEAR), String(THIS_YEAR)]);
		expect(r.points[0].cumFiles).toBe(100);
		expect(r.points[1].cumFiles).toBe(130);
		// 增量是当期新增，别和累计搞混
		expect(r.points[0].deltaFiles).toBe(100);
		expect(r.points[1].deltaFiles).toBe(30);
	});

	it("字数同样累计：去年 1万、今年 1.6万", () => {
		const r = buildRepoHistorySeries(data, { level: "all" }, "words");
		expect(r.points[0].cumWords).toBe(100 * 100);
		expect(r.points[1].cumWords).toBe(100 * 100 + 30 * 200);
	});

	it("下钻去年：曲线接在期初累计上（base=0，12 个月）", () => {
		const r = buildRepoHistorySeries(data, { level: "year", year: LAST_YEAR }, "files");
		expect(r.points.length).toBe(12);
		expect(r.baseFiles).toBe(0);
		const mar = r.points[2];
		expect(mar.key).toBe(`${LAST_YEAR}-03`);
		expect(mar.cumFiles).toBe(100); // 100 篇集中在 3 月
		expect(mar.deltaFiles).toBe(100);
		// 4 月起累计持平
		expect(r.points[3].cumFiles).toBe(100);
		expect(r.points[3].deltaFiles).toBe(0);
	});

	it("下钻今年：只到当前月（不画未来月份），期初 = 去年累计", () => {
		const r = buildRepoHistorySeries(data, { level: "year", year: THIS_YEAR }, "files");
		expect(r.points.length).toBe(THIS_MONTH);
		expect(r.baseFiles).toBe(100);
		expect(r.points[r.points.length - 1].cumFiles).toBe(130);
	});
});

describe("下钻卡的料：Top 领域 / 首次出现 / Top 笔记", () => {
	// 领域根必须显式给：空数组时 domainOf 会回退默认根「关键词」，这里的标签是「文章/…」
	const data = buildRepoHistoryData(sampleNotes(), { roots: ["文章"] });

	it("每年给出增长最快领域与首次出现的领域", () => {
		const r = buildRepoHistorySeries(data, { level: "all" }, "files");
		expect(r.points[0].topDomain?.name).toBe("政治");
		expect(r.points[0].topDomain?.delta).toBe(100);
		expect(r.points[0].domainAdded).toContain("政治");
		expect(r.points[1].topDomain?.name).toBe("历史");
	});

	it("Top 笔记按字数降序，最多 3 条", () => {
		const r = buildRepoHistorySeries(data, { level: "all" }, "words");
		const top = r.points[1].topNotes;
		expect(top.length).toBe(3);
		expect(top[0].wordDelta).toBe(200);
		expect(top[0].name.startsWith("乙")).toBe(true);
	});

	it("没有创建时间的笔记不计入曲线（只记数，不污染首月）", () => {
		const d = buildRepoHistoryData([
			note("有日期.md", ts(LAST_YEAR, 1, 3), 50),
			note("没日期.md", 0, 999),
		]);
		expect(d.totalFiles).toBe(1);
		expect(d.totalWords).toBe(50);
		expect(d.skipped).toBe(1);
	});

	it("空库不炸、不产出空年份", () => {
		const d = buildRepoHistoryData([]);
		const r = buildRepoHistorySeries(d, { level: "all" }, "files");
		expect(r.points.length).toBe(1);
		expect(r.totalFiles).toBe(0);
	});
});

describe("P2：日级下钻 / 跨月对比 / Top 笔记带时间", () => {
	const data = buildRepoHistoryData(sampleNotes(), { roots: ["文章"] });

	it("日级：该月逐日累计，新增集中在那一天", () => {
		const md = buildMonthDays(data, `${LAST_YEAR}-03`);
		expect(md.days.length).toBe(31); // 3 月是满月
		expect(md.days[0].cumFiles).toBe(0); // 1 号还没有
		expect(md.days[4].key).toBe(`${LAST_YEAR}-03-05`);
		expect(md.days[4].cumFiles).toBe(100); // 100 篇都在 3-05
		expect(md.days[4].deltaFiles).toBe(100);
		expect(md.deltaFiles).toBe(100);
	});

	it("Top 笔记带 ts（否则跳不到「创建那会儿」的版本）", () => {
		const md = buildMonthDays(data, `${LAST_YEAR}-03`);
		expect(md.topNotes.length).toBeGreaterThan(0);
		expect(md.topNotes[0].ts).toBe(ts(LAST_YEAR, 3, 5));
	});

	it("当月只画到今天；未来月份不画点", () => {
		const cur = buildMonthDays(data, `${THIS_YEAR}-${String(THIS_MONTH).padStart(2, "0")}`);
		expect(cur.days.length).toBe(NOW.getDate());
		expect(buildMonthDays(data, `${THIS_YEAR + 1}-01`).days.length).toBe(0);
	});

	it("日级序列的期初 = 上月末累计（曲线不从 0 起）", () => {
		const r = buildRepoHistorySeries(data, { level: "month", month: `${THIS_YEAR}-02` }, "files");
		expect(r.month).toBe(`${THIS_YEAR}-02`);
		expect(r.baseFiles).toBe(100);
		// 逐日点不该背 Top 领域 / Top 笔记（整月的在下钻卡里给一次）
		expect(r.points.every((p) => p.topNotes.length === 0)).toBe(true);
	});

	it("对比月键位：上月（跨年回退）/ 去年同月", () => {
		expect(prevMonthOf("2026-01")).toBe("2025-12");
		expect(prevMonthOf("2026-10")).toBe("2026-09");
		expect(sameMonthLastYear("2026-10")).toBe("2025-10");
	});

	it("年 → 月 → 日：月视图出现对比分段，摘要卡是「N 天」", () => {
		const el = buildRepoHistoryCard(data, { isMobile: false });
		(el.querySelectorAll(".vc-km-rh-hit")[0] as SVGRectElement).dispatchEvent(new MouseEvent("click"));
		const monthHits = el.querySelectorAll(".vc-km-rh-hit");
		(monthHits[2] as SVGRectElement).dispatchEvent(new MouseEvent("click"));
		expect(el.querySelector(".vc-km-rh-cmpbar")?.hasAttribute("hidden")).toBe(false);
		expect(el.querySelector(".vc-km-rh-crumbtext")?.textContent).toContain("天");
		expect(el.querySelector(".vc-km-rh-card")?.textContent).toContain("天");
	});

	it("选「上月」叠出对比虚线，摘要卡多一行对比", () => {
		const el = buildRepoHistoryCard(data, { isMobile: false });
		(el.querySelectorAll(".vc-km-rh-hit")[0] as SVGRectElement).dispatchEvent(new MouseEvent("click"));
		(el.querySelectorAll(".vc-km-rh-hit")[2] as SVGRectElement).dispatchEvent(new MouseEvent("click"));
		const cmp = [...el.querySelectorAll(".vc-km-rh-cmpbtn")].find((b) => b.textContent === "上月");
		(cmp as HTMLButtonElement).dispatchEvent(new MouseEvent("click"));
		expect(el.querySelector(".vc-km-rh-line-cmp")).not.toBeNull();
		expect(el.querySelector(".vc-km-rh-card")?.textContent).toContain("对比");
	});
});

describe("卡片交互（切度量 / 下钻 / 回退）", () => {
	function build(): HTMLElement {
		return buildRepoHistoryCard(buildRepoHistoryData(sampleNotes()), { isMobile: false });
	}

	it("渲染出折线 + 面积，默认不显示面包屑与摘要卡", () => {
		const el = build();
		expect(el.querySelector(".vc-km-rh-svg")).not.toBeNull();
		expect(el.querySelector(".vc-km-rh-line")?.getAttribute("points")?.length).toBeGreaterThan(0);
		expect(el.querySelector(".vc-km-rh-crumb")?.hasAttribute("hidden")).toBe(true);
		expect(el.querySelector(".vc-km-rh-card")).toBeNull();
		// 默认度量 = 文件数
		const on = [...el.querySelectorAll(".vc-km-rh-segbtn")].find((b) => b.classList.contains("is-on"));
		expect(on?.textContent).toBe("文件数");
	});

	it("点某年后：出现面包屑 + 摘要卡，点数变成该年月份数", () => {
		const el = build();
		const hits = [...el.querySelectorAll(".vc-km-rh-hit")];
		expect(hits.length).toBe(2);
		(hits[0] as SVGRectElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(el.querySelector(".vc-km-rh-crumb")?.hasAttribute("hidden")).toBe(false);
		expect(el.querySelector(".vc-km-rh-card")).not.toBeNull();
		expect(el.querySelectorAll(".vc-km-rh-hit").length).toBe(12);
		// 摘要卡必须有期初 → 期末这一行（"放大镜"的语义要说清）
		expect(el.querySelector(".vc-km-rh-card")?.textContent).toContain("→");
	});

	it("面包屑「全史」能回退，摘要卡随之消失", () => {
		const el = build();
		(el.querySelectorAll(".vc-km-rh-hit")[0] as SVGRectElement).dispatchEvent(
			new MouseEvent("click", { bubbles: true }),
		);
		(el.querySelector(".vc-km-rh-back") as HTMLElement).click();
		expect(el.querySelector(".vc-km-rh-crumb")?.hasAttribute("hidden")).toBe(true);
		expect(el.querySelector(".vc-km-rh-card")).toBeNull();
		expect(el.querySelectorAll(".vc-km-rh-hit").length).toBe(2);
	});

	it("切「字数」只重绘 SVG，不重建根节点", () => {
		const el = build();
		const before = el.querySelector(".vc-km-rh-line")?.getAttribute("points");
		const btns = [...el.querySelectorAll(".vc-km-rh-segbtn")] as HTMLElement[];
		btns[1].click();
		const after = el.querySelector(".vc-km-rh-line")?.getAttribute("points");
		expect(after).not.toBe(before);
		expect(el.isConnected || el.parentElement === null).toBe(true); // 根节点没被替换掉
		expect(btns[1].classList.contains("is-on")).toBe(true);
	});
});


describe("时间口径兜底（2026-10-30 用户实测的「图是空的」）", () => {
	it("ctime 被拷贝刷新时用更早的 mtime，整库不会挤在同一年", () => {
		const d = buildRepoHistoryData([
			// 文件其实 2 年前就存在，但被拷进库时 ctime 变成今天
			{
				path: "老笔记.md",
				wordCount: 500,
				createdTs: ts(THIS_YEAR, 10, 20),
				mtimeTs: ts(THIS_YEAR - 2, 5, 6),
				tags: [],
			} as unknown as KmNote,
		]);
		expect(d.months[0]).toBe(`${THIS_YEAR - 2}-05`);
		expect(buildRepoHistorySeries(d, { level: "all" }, "files").points.length).toBe(3);
	});

	it("库里只有 1 年记录时自动按月显示，并说明原因（不再是一个孤点）", () => {
		const d = buildRepoHistoryData([note("甲.md", ts(THIS_YEAR, 1, 5), 10), note("乙.md", ts(THIS_YEAR, 3, 5), 20)]);
		const el = buildRepoHistoryCard(d, { isMobile: false });
		// 年度视图只有 1 个点 → 自动切月，点数 = 当年已过月份
		expect(el.querySelectorAll(".vc-km-rh-hit").length).toBe(THIS_MONTH);
		expect(el.querySelector(".vc-km-rh-crumb")?.hasAttribute("hidden")).toBe(false);
		// 没有上一层可回 → 不显示「‹ 全史」
		expect(el.querySelector(".vc-km-rh-back")?.hasAttribute("hidden")).toBe(true);
		expect(el.querySelector(".vc-km-rh-crumbtext")?.textContent).toContain("已按月显示");
		// 兜底不弹摘要卡（那不是"下钻"，是展示方式）
		expect(el.querySelector(".vc-km-rh-card")).toBeNull();
	});
});


describe("实现护栏（防改成变形的画法）", () => {
	const src = readFileSync(join(__dirname, "..", "ui", "repo-history-card.ts"), "utf8");

	it("折线用 xMidYMid meet，不用 none（none 会把轴文字横向拉变形）", () => {
		expect(src).toContain('preserveAspectRatio: "xMidYMid meet"');
		expect(src).not.toContain('preserveAspectRatio: "none"');
	});

	it("口径必须写在卡片上（可见副标题 + 悬停完整说明），不能只藏在注释里", () => {
		expect(src).toContain('text: "累计 · 按文件最早可见时间"');
		expect(src).toContain("sub.title = subText");
	});
});
