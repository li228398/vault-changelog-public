/**
 * @jest-environment jsdom
 */

/**
 * 读书日历打磨项（C/D/E/F/G）契约
 * ------------------------------------------------------------------
 * C 格子填充语义化：全读完打勾（原先只有灰色填充，读不出"读完了"）
 * D 两套百分比分开标注：完成度（格子口径）≠ 阅读进度（「阅读到」标记行）
 * E 筛选口径显式化：四个筛选的统计范围本就不同，不写明会被当成统计出错
 * F 顶部提示行动向：把「N 天前添加」换成「本月完成 / 在读 / 逾期」
 * G 逾期行当场处理：延期 7 天 / 标记已读（不用先跳去书架）
 *
 * 驱动方式同 sim-reading-calendar.test.ts：Object.create(prototype) 绕过 ItemView 构造。
 */

import { polyfillDom } from "./_sim-dom";
import { ReadingCalendarView } from "../views/reading-calendar-view";

polyfillDom();

function item(over: Partial<Record<string, unknown>> = {}): any {
	return {
		// extension 必填：renderTimelineRow 会用它挑图标
		file: { path: "库/笔记.md", basename: "笔记", extension: "md" },
		status: "在读",
		addedAt: "2026-09-10 10:00",
		dateKey: "2026-09-10",
		timeKey: "10:00",
		done: undefined,
		plan: undefined,
		words: 1000,
		progress: 50,
		hasTime: true,
		viaDone: false,
		overdue: false,
		...over,
	};
}

function makeView(over: Partial<Record<string, unknown>> = {}): any {
	const v = Object.create(ReadingCalendarView.prototype) as any;
	v.year = over.year ?? 2026;
	v.month = over.month ?? 9;
	v.calendarCollapsed = false;
	v.selectedDate = over.selectedDate ?? "2026-09-10";
	v.anchor = over.anchor ?? "added";
	v.filter = over.filter ?? "all";
	v.items = over.items ?? [];
	v.plugin = { focusBookshelfNote: () => {} };
	return v;
}

const root = () => document.createElement("div");

describe("C · 格子填充语义化", () => {
	it("全部读完 → 打勾；只在读 → 不打勾", () => {
		const v = makeView({
			items: [
				item({ dateKey: "2026-09-10", status: "已读" }),
				item({ dateKey: "2026-09-11", status: "在读" }),
			],
		});
		const r = root();
		v.renderCalendar(r);
		const cells = Array.from(r.querySelectorAll(".vc-rc-cell:not(.is-empty)"));
		expect(cells.length).toBe(30); // 2026-09
		// 空格子被 :not(.is-empty) 排除，故 index 0 = 1 号
		expect(cells[9].querySelector(".vc-rc-done-mark")).toBeTruthy();
		expect(cells[10].querySelector(".vc-rc-done-mark")).toBeNull();
	});
});

describe("D · 两套百分比分开标注", () => {
	it("格子提示显式写出「完成度」", () => {
		const v = makeView({});
		const parts = v.cellTitleParts([item({ status: "已读" }), item({ status: "在读" })]);
		expect(parts.join(" · ")).toContain("完成度 50%");
	});

	it("时间线同时给出「完成度」与「阅读进度」，不再只叫「平均进度」", () => {
		const v = makeView({
			items: [
				item({ status: "已读", progress: 100 }),
				item({ status: "在读", progress: 40 }),
			],
		});
		const r = root();
		v.renderTimeline(r);
		const chips = Array.from(r.querySelectorAll(".vc-rc-tl-stat")).map((e) =>
			(e as HTMLElement).textContent ?? "",
		);
		expect(chips.some((t) => t.includes("完成度"))).toBe(true);
		expect(chips.some((t) => t.includes("阅读进度"))).toBe(true);
		expect(chips.some((t) => t.includes("平均进度"))).toBe(false);
	});
});

describe("E · 筛选口径显式化（收敛为单个循环按钮）", () => {
	it("四个筛选芯片收敛成 1 个循环按钮（顶部不再折成三四行）", () => {
		const v = makeView({ filter: "reading", items: [item({ status: "在读" })] });
		const r = root();
		v.renderHeader(r);
		const chips = Array.from(r.querySelectorAll(".vc-rc-chip")) as HTMLElement[];
		expect(chips.length).toBe(1);
		// T5 S1：口径从 title 提到按钮文字——手机无 hover 也要看懂范围
		// V4：⇄ 字符换成图标，按钮文字只留口径本身（图标不产生文本）
		expect(chips[0].textContent).toContain("全库");
		// 当前口径 + 下一个口径仍写进 title（桌面 hover 看详情）
		expect(chips[0].getAttribute("title")).toContain("全库");
		expect(chips[0].getAttribute("title")).toContain("已完成");
	});

	it("点击循环按钮 → 切到下一个口径（全部→在读）并重渲染", () => {
		const v = makeView({ filter: "all", items: [item({ status: "在读" })] });
		let rendered = 0;
		v.doRender = () => {
			rendered++;
		};
		const r = root();
		v.renderHeader(r);
		const chip = r.querySelector(".vc-rc-chip") as HTMLElement;
		expect(chip.textContent).toBe("全部 · 当天");
		chip.click();
		expect(v.filter).toBe("reading");
		expect(rendered).toBe(1);
	});

	it("卡头一句摘要带本月三件套；body 第一行是月份 + 筛选 + 导航", () => {
		const v = makeView({ items: [item({ status: "在读" })] });
		const r = root();
		v.renderHeader(r);
		// 2026-11-02 改：三件套从「body 第二行」升到卡头摘要（.vc-hcard-sum），
		// 这样收起时不用另开一行也能看到，正是用户要的「只保留 10月·完成·在读·逾期」。
		const sum = r.querySelector(".vc-hcard-sum") as HTMLElement;
		expect(sum.textContent).toContain("完成");
		expect(sum.textContent).toContain("9月");
		const topRow = r.querySelector(".vc-rc-toprow") as HTMLElement;
		expect(topRow).toBeTruthy();
		expect(topRow.querySelector(".vc-rc-month-big")).toBeTruthy();
		expect(topRow.querySelector(".vc-rc-chip")).toBeTruthy();
		// 摘要不在 body 里（body 收起后仍能读到它）
		expect(topRow.querySelector(".vc-hcard-sum")).toBeNull();
	});

	it("副标题写明统计范围", () => {
		const v = makeView({ filter: "reading", items: [item({ status: "在读" })] });
		const r2 = root();
		v.renderTimeline(r2);
		expect((r2.querySelector(".vc-rc-tl-sub") as HTMLElement).textContent).toBe("在读（全库）");
	});
});

describe("H · 时间线「单日 / 本周」范围切换", () => {
	it("默认单日：只显示选中日记录，胶囊是「M月D日 周X」，无按天分隔", () => {
		const v = makeView({
			selectedDate: "2026-09-10",
			items: [
				item({ dateKey: "2026-09-10", status: "在读" }),
				item({ dateKey: "2026-09-12", status: "在读" }),
			],
		});
		const r = root();
		v.renderTimeline(r);
		expect(r.querySelectorAll(".vc-rc-tl-row").length).toBe(1);
		expect(r.querySelectorAll(".vc-rc-tl-dayhead").length).toBe(0);
		expect((r.querySelector(".vc-rc-datepill") as HTMLElement).textContent).toBe("9月10日 周四");
	});

	it("切到本周：并入整周（周日→周六）记录、按天分组、胶囊显示区间", () => {
		const v = makeView({
			selectedDate: "2026-09-10", // 周四 → 本周 = 9/6(周日) – 9/12(周六)
			items: [
				item({ dateKey: "2026-09-06", status: "在读" }), // 周日（含）
				item({ dateKey: "2026-09-10", status: "在读" }), // 周四（含）
				item({ dateKey: "2026-09-12", status: "在读" }), // 周六（含）
				item({ dateKey: "2026-09-13", status: "在读" }), // 下周日（不含）
			],
		});
		v.weekScope = true;
		v.doRender = () => {};
		const r = root();
		v.renderTimeline(r);
		expect(r.querySelectorAll(".vc-rc-tl-row").length).toBe(3); // 下周日那条被排除
		expect(r.querySelectorAll(".vc-rc-tl-dayhead").length).toBe(3); // 3 天各一个分隔标题
		expect((r.querySelector(".vc-rc-datepill") as HTMLElement).textContent).toBe("9月6日 – 9月12日");
		expect((r.querySelector(".vc-rc-tl-sub") as HTMLElement).textContent).toContain("本周");
	});

	it("范围控件「单日 / 本周」，点「本周」进入周视图（weekScope=true）", () => {
		const v = makeView({ selectedDate: "2026-09-10", items: [item({ dateKey: "2026-09-10" })] });
		v.doRender = () => {};
		const r = root();
		v.renderTimeline(r);
		const btns = Array.from(r.querySelectorAll(".vc-rc-scope-btn")) as HTMLElement[];
		expect(btns.map((b) => b.textContent)).toEqual(["单日", "本周"]);
		btns[1].click();
		expect(v.weekScope).toBe(true);
	});

	it("逾期筛选下不出现范围控件（跨月总账，按周裁没有意义）", () => {
		const v = makeView({ filter: "overdue", items: [item({ overdue: true })] });
		const r = root();
		v.renderTimeline(r);
		expect(r.querySelectorAll(".vc-rc-scope-btn").length).toBe(0);
	});
});

describe("I · 格子边界与半格填充", () => {
	it("50% 完成度 → 贴边平铺 + 顶端圆角 + 高度=50%，水位线仍保留", () => {
		const v = makeView({
			items: [
				item({ dateKey: "2026-09-10", status: "已读" }),
				item({ dateKey: "2026-09-10", status: "在读" }),
			],
		});
		const r = root();
		v.renderCalendar(r);
		const cells = Array.from(r.querySelectorAll(".vc-rc-cell:not(.is-empty)")) as HTMLElement[];
		const fill = cells[9].querySelector(".vc-rc-fill") as HTMLElement;
		expect(fill).toBeTruthy();
		// 1 已读 / 2 总计 = 50% → 向下取整落在 50%（旧版四舍五入会虚高成 60%）
		expect(fill.style.height).toBe("50%");
		expect(fill.style.left).toBe("0px");
		expect(fill.style.right).toBe("0px");
		expect(fill.style.bottom).toBe("0px");
		expect(fill.style.borderRadius).toBe("4px 4px 0 0");
		expect(fill.style.boxShadow).toContain("inset");
	});

	it("完成度向下取整：≤60%→50%、61–70%→60%、71–80%→70%、全读完→100%", () => {
		// 同日若干「已读 / 在读」组合 → 该格填充高度
		const fillFor = (done: number, reading: number): string => {
			const items = [
				...Array.from({ length: done }, () => item({ dateKey: "2026-09-10", status: "已读" })),
				...Array.from({ length: reading }, () => item({ dateKey: "2026-09-10", status: "在读" })),
			];
			const v = makeView({ items });
			const r = root();
			v.renderCalendar(r);
			const cells = Array.from(r.querySelectorAll(".vc-rc-cell:not(.is-empty)")) as HTMLElement[];
			const fill = cells[9].querySelector(".vc-rc-fill") as HTMLElement | null;
			return fill ? fill.style.height : "";
		};

		expect(fillFor(1, 1)).toBe("50%"); // 50% → 50%（用户要的「一半就填一半」）
		expect(fillFor(2, 1)).toBe("60%"); // 67% → 60%（不超过 70 就填 60）
		expect(fillFor(3, 1)).toBe("70%"); // 75% → 70%
		expect(fillFor(9, 1)).toBe("80%"); // 90% → 80%（宁少勿多）
		expect(fillFor(4, 0)).toBe("100%"); // 100% 必须满格，否则像统计出错
		expect(fillFor(0, 1)).toBe(""); // 0%：一天没读完任何一本 → 不画填充
	});

	it("每个格子都有可见格线（右侧/底部，走 box-shadow 且用主题原色）", () => {
		const v = makeView({ items: [item({ dateKey: "2026-09-10" })] });
		const r = root();
		v.renderCalendar(r);
		const cells = Array.from(r.querySelectorAll(".vc-rc-cell:not(.is-empty)")) as HTMLElement[];
		expect(cells[9].style.boxShadow).toContain("var(--background-modifier-border)");
		// 多条阴影必须用逗号分隔：用空格会拼成非法值被 CSSOM 丢弃（曾经的 bug）
		expect(cells[9].style.boxShadow).toContain(",");
	});

	it("逾期 + 选中同一格：红框与左竖条并存且格线仍在（不再被空格拼接弄丢）", () => {
		const v = makeView({
			selectedDate: "2026-09-10",
			items: [item({ dateKey: "2026-09-10", overdue: true })],
		});
		const r = root();
		v.renderCalendar(r);
		const cell = (r.querySelectorAll(".vc-rc-cell:not(.is-empty)") as any)[9] as HTMLElement;
		const shadow = cell.style.boxShadow;
		expect(shadow).toContain("var(--vc-clay)"); // 逾期红框
		expect(shadow).toContain("var(--vc-moss)"); // 选中左竖条
		expect(shadow).toContain("var(--background-modifier-border)"); // 格线
	});
});

describe("F · 顶部提示行动向", () => {
	it("显示「本月完成 / 在读 / 逾期」三件套", () => {
		const v = makeView({
			items: [
				item({ status: "已读", done: "2026-09-05" }),
				item({ status: "在读" }),
				item({ status: "在读", overdue: true }),
			],
		});
		const r = root();
		v.renderHeader(r);
		expect((r.querySelector(".vc-hcard-sum") as HTMLElement).textContent).toBe(
			"9月 · 完成 1 · 在读 2 · 逾期 1",
		);
	});

	it("原「距上次添加」降级进 tooltip，信息不丢", () => {
		const v = makeView({ items: [item({ dateKey: "2026-09-10", addedAt: "2026-09-10 10:00" })] });
		const r = root();
		v.renderHeader(r);
		const sum = r.querySelector(".vc-hcard-sum") as HTMLElement;
		expect(sum.getAttribute("title")).toContain("距上次添加");
	});

	it("头卡收起：整块 body 收起（含月份行），摘要仍在卡头（把高度让给时间线）", () => {
		const v = makeView({ items: [item({ status: "在读" })] });
		v.headerCollapsed = true;
		const r = root();
		v.renderHeader(r);
		// 2026-11-02 改：不再用内联 display:none 藏 topRow，而是组件层面 .is-collapsed 收整块 body
		expect(r.querySelector(".vc-hcard")?.classList.contains("is-collapsed")).toBe(true);
		expect((r.querySelector(".vc-hcard-sum") as HTMLElement).textContent).toBe(
			"9月 · 完成 0 · 在读 1 · 逾期 0",
		);
		// 收起按钮由组件提供，文案是中文短语而不是符号
		const toggle = r.querySelector(".vc-hcard-toggle") as HTMLElement;
		expect(toggle.textContent).toContain("展开");
	});

	it("点收起按钮 → headerCollapsed 落盘（重开视图保持）", () => {
		const v = makeView({ items: [item({ status: "在读" })] });
		const saved: boolean[] = [];
		v.plugin = { settings: { readingCalendar: {} }, saveSettings: async () => {} };
		v.persistCollapse = () => saved.push(v.headerCollapsed);
		// 收起回调会顺带重绘整个视图（日历要一起收），这里的裸视图没有 contentEl → 打桩
		v.doRender = () => {};
		const r = root();
		v.renderHeader(r);
		(r.querySelector(".vc-hcard-toggle") as HTMLElement).dispatchEvent(new MouseEvent("click"));
		expect(v.headerCollapsed).toBe(true);
		expect(saved).toEqual([true]);
	});
});

describe("H · 时间线统计行可收起", () => {
	it("收起后 .vc-rc-tl-stats display=none，列表仍在", () => {
		const v = makeView({ items: [item({ status: "在读" })] });
		v.statsCollapsed = true;
		const r = root();
		v.renderTimeline(r);
		const stats = r.querySelector(".vc-rc-tl-stats") as HTMLElement;
		expect(stats).toBeTruthy();
		expect(stats.style.getPropertyValue("display")).toBe("none");
		// 收起统计不应把列表也藏掉
		expect(r.querySelector(".vc-rc-tl-statstoggle")).toBeTruthy();
	});
});

describe("G · 条目交互收敛为「更多」菜单", () => {
	it("每行只有一个 ⋯ 按钮，逾期动作收进菜单（不再平铺按钮）", () => {
		const v = makeView({ items: [item({ status: "在读", overdue: true })] });
		const r = root();
		v.renderTimeline(r);
		const more = r.querySelectorAll(".vc-rc-tl-more");
		expect(more.length).toBe(1);
		expect((more[0] as HTMLElement).textContent).toBe("⋯");
		// 旧的平铺动作按钮与定位按钮已移除
		expect(r.querySelectorAll(".vc-rc-tl-act").length).toBe(0);
		expect(r.querySelectorAll(".vc-rc-tl-locate").length).toBe(0);
	});

	it("非逾期行同样只有一个 ⋯（书架定位 / 打开笔记都在菜单里）", () => {
		const v = makeView({ items: [item({ status: "在读", overdue: false })] });
		const r = root();
		v.renderTimeline(r);
		expect(r.querySelectorAll(".vc-rc-tl-more").length).toBe(1);
		expect(r.querySelectorAll(".vc-rc-tl-act").length).toBe(0);
	});
});

describe("J · 日历收起态进一步压缩（给时间线让空间）", () => {
	it("收起时隐藏筛选 chips 与星期表头，仅保留一周 7 格", () => {
		const v = makeView({ items: [item({ dateKey: "2026-09-10" })] });
		v.calendarCollapsed = true;
		const r = root();
		v.renderCalendar(r);
		expect((r.querySelector(".vc-rc-anchor-row") as HTMLElement).style.getPropertyValue("display")).toBe(
			"none",
		);
		expect((r.querySelector(".vc-rc-wd") as HTMLElement).style.getPropertyValue("display")).toBe("none");
		// 折叠态仍是一整周 7 格
		expect(r.querySelectorAll(".vc-rc-cell").length).toBe(7);
	});
});
