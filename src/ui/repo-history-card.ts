/**
 * 「仓库全历史变化」图表卡片（知识地图新模块，2026-10-30）。
 *
 * 规格：`WorkBuddy产出/新仓库变动插件设计/仓库全历史变化-功能规格.md`。
 * 数据层见 `src/core/repo-history-build.ts`（纯函数，输入 `KmNote[]`，零 IO）。
 *
 * 形态：
 *  - **P1**：一条累计折线 —— 全史按**年**（用户 2026-10-28 拍板「默认年粒度」），点某年 → 下钻到该年 **12 个月**；
 *    顶部可切 **文件数 / 字数**；下钻后底部出摘要卡（期初/期末/本期新增/最快领域/Top 笔记）。
 *  - **P2（2026-10-30）**：
 *    ① **日级下钻**：年 → 月 → 日三层（月视图再往下点一格，X 轴换成该月逐日）；
 *    ② **跨月对比**：月视图里可叠一条「上月 / 去年同月」的虚线（两边都从各自期初起算，比形状不比绝对值）；
 *    ③ **Top 笔记跳版本**：摘要卡里的 Top3 点开 = 打开版本历史并**定位到该篇被创建那会儿**的版本
 *       （P1 只打开文件；`ts` 由数据层在 `TopNote` 里带出来）。
 *
 * 三个实现要点：
 *  ① **切换度量 / 下钻 / 对比都不回调视图**：数据早就算好了，重绘只发生在组件内部 ——
 *     知识地图每次 refresh 要全库扫一遍，不能因为切个按钮就再扫一次。
 *  ② 折线用 `preserveAspectRatio="xMidYMid meet"`（不是 `none`）：`none` 会把轴文字横向拉变形，
 *     这是本项目折线图踩过的坑，`km-domain-growth.ts` 已定调，这里沿用。
 *  ③ 累计语义：下钻时 Y 轴**从期初累计起**（不是从 0），否则整段曲线贴在顶上像一条直线；
 *     但**开了跨月对比就改成画增量**（各自期初 = 0），否则两条累计线永远分不开。
 */

import { setIcon } from "obsidian";
import { drawHGrid, svgEl } from "./svg";
import {
	buildMonthDays,
	buildRepoHistorySeries,
	prevMonthOf,
	sameMonthLastYear,
	type HistoryMetric,
	type HistoryScope,
	type MonthDays,
	type RepoHistoryData,
	type RepoHistoryResult,
	type TopNote,
} from "../core/repo-history-build";

const W = 720;
const H_DESKTOP = 200;
const H_MOBILE = 240;
const PAD_L = 34;
const PAD_R = 12;
const PAD_T = 14;
const PAD_B = 22;
const MAX_X_LABELS = 8;

/** 跨月对比的三种档位 */
type CompareMode = "off" | "prev" | "yoy";

export interface RepoHistoryCardOptions {
	isMobile?: boolean;
	/** 下钻卡里的「在变动面板里看这段时间」（不传则不显示该按钮） */
	onOpenPanel?: () => void;
	/** 点 Top 笔记打开（无版本记录时的兜底） */
	onOpenNote?: (path: string) => void;
	/**
	 * 点 Top 笔记 → 打开版本历史并定位到**该篇被创建那会儿**的版本（P2）。
	 * 不传则退化为 `onOpenNote`。
	 */
	onOpenNoteVersion?: (path: string, ts: number) => void;
}

function fmtN(n: number): string {
	const v = Math.round(n);
	if (v >= 10000) {
		const s = (v / 10000).toFixed(1).replace(/\.0$/, "");
		return `${s}万`;
	}
	if (v >= 1000) return `${(v / 1000).toFixed(1).replace(/\.0$/, "")}k`;
	return String(v);
}

const metricUnit = (m: HistoryMetric): string => (m === "files" ? "篇" : "字");

/** 带符号的增量文案（对比行用；0 也写出来，表示"持平"） */
function signed(n: number, unit: string): string {
	const v = Math.round(n);
	return `${v > 0 ? "+" : v < 0 ? "−" : "±"}${fmtN(Math.abs(v))}${unit}`;
}

/**
 * 建卡片。返回根元素；内部状态（度量 / 下钻层级 / 对比档）自管，不惊动视图。
 */
export function buildRepoHistoryCard(data: RepoHistoryData, opts: RepoHistoryCardOptions = {}): HTMLElement {
	const root = document.createElement("div");
	root.className = "vc-km-rh";

	let metric: HistoryMetric = "files";
	let scope: HistoryScope = { level: "all" };
	let compare: CompareMode = "off";

	// ── 头部：标题 + 口径 + 度量分段 +（月视图才出现）对比分段 ──
	const head = document.createElement("div");
	head.className = "vc-km-rh-head";
	const ico = head.createSpan({ cls: "vc-km-rh-icon" });
	setIcon(ico, "chart-line");
	const titleWrap = head.createDiv({ cls: "vc-km-rh-titles" });
	titleWrap.createSpan({ cls: "vc-km-rh-title", text: "仓库全历史变化" });
	// 口径必须写在明面上：字数是"按创建日归集"，不是逐日快照（用户会按字面理解）。
	// 窄栏会省略号截断，所以完整口径同时进 title。
	const subText =
		"每个点 = 截至该时刻的累计总量。时间取「创建时间与最后修改时间中较早的那个」——" +
		"文件被拷贝/同步进库时创建时间会被刷成导入那一刻（整库挤在同一两个月），取较早者才能还原真实历史；" +
		"字数按各篇**当前字数**归集到那个月份（仓库没有逐日字数快照，所以早期偏高、近期偏低）。" +
		"年 → 月 → 日可逐层下钻；月视图还能叠一条「上月 / 去年同月」对比线。";
	const sub = titleWrap.createSpan({ cls: "vc-km-rh-sub", text: "累计 · 按文件最早可见时间" });
	sub.title = subText;

	const seg = head.createDiv({ cls: "vc-km-rh-seg" });
	const btnFiles = seg.createEl("button", { cls: "vc-km-rh-segbtn", text: "文件数" });
	const btnWords = seg.createEl("button", { cls: "vc-km-rh-segbtn", text: "字数" });
	btnFiles.type = "button";
	btnWords.type = "button";
	root.appendChild(head);

	// 对比分段：只在「月视图」出现 —— 全史/年视图叠另一条累计线没有可比性
	const cmpBar = document.createElement("div");
	cmpBar.className = "vc-km-rh-cmpbar";
	cmpBar.createSpan({ cls: "vc-km-rh-cmplabel", text: "对比" });
	const cmpBtns: Array<{ mode: CompareMode; el: HTMLButtonElement; text: string }> = [];
	for (const [mode, text] of [
		["off", "关"],
		["prev", "上月"],
		["yoy", "去年同月"],
	] as Array<[CompareMode, string]>) {
		const b = cmpBar.createEl("button", { cls: "vc-km-rh-cmpbtn", text });
		b.type = "button";
		cmpBtns.push({ mode, el: b, text });
	}
	root.appendChild(cmpBar);

	// ── 面包屑（只有下钻时可见） ──
	const crumb = document.createElement("div");
	crumb.className = "vc-km-rh-crumb";
	const back = crumb.createEl("button", { cls: "vc-km-rh-back" });
	back.type = "button";
	const backIco = back.createSpan({ cls: "vc-km-rh-backico" });
	setIcon(backIco, "chevron-left");
	back.createSpan({ text: "上一级" });
	back.title = "回到上一层";
	// 分隔符：不加的话「全史 2025 年」读起来像"全史里的 2025 年"，而不是「全史 › 2025」
	const crumbSep = crumb.createSpan({ cls: "vc-km-rh-crumbsep", text: "›" });
	const crumbText = crumb.createSpan({ cls: "vc-km-rh-crumbtext" });
	root.appendChild(crumb);

	const plot = document.createElement("div");
	plot.className = "vc-km-rh-plot";
	root.appendChild(plot);

	const tip = document.createElement("div");
	tip.className = "vc-km-rh-tip";
	tip.style.display = "none";
	plot.appendChild(tip);

	const cardHost = document.createElement("div");
	cardHost.className = "vc-km-rh-cardhost";
	root.appendChild(cardHost);

	const paint = (): void => {
		// 全史只有 1 年时，年度视图就是一个**孤点**（2026-10-30 用户实测：整库 ctime 被拷贝刷新到同一年）。
		// 这种情况自动按月展示 —— 至少能看出"月份之间的成长"，而不是一张空图。
		const singleYear = scope.level === "all" && data.years.length < 2;
		const eff: HistoryScope = singleYear ? { level: "year", year: data.years[0] } : scope;
		const result = buildRepoHistorySeries(data, eff, metric);

		// 日级（P2）：逐日序列与整月摘要都要一份；跨月对比再算一份对比较月
		const isDay = eff.level === "month";
		const md: MonthDays | undefined = isDay && eff.month ? buildMonthDays(data, eff.month) : undefined;
		const cmpMonth: string | undefined = isDay && eff.month && compare !== "off"
			? compare === "prev"
				? prevMonthOf(eff.month)
				: sameMonthLastYear(eff.month)
			: undefined;
		const cmpMd: MonthDays | undefined = cmpMonth ? buildMonthDays(data, cmpMonth) : undefined;

		const showCrumb = eff.level !== "all";
		crumb.toggleAttribute("hidden", !showCrumb);
		// 单年兜底时不显示「上一级」：没有上一层可回
		back.toggleAttribute("hidden", singleYear);
		crumbSep.toggleAttribute("hidden", singleYear);
		cmpBar.toggleAttribute("hidden", !isDay || singleYear);

		const totalNow = metric === "files" ? result.totalFiles : result.totalWords;
		crumbText.textContent = !showCrumb
			? ""
			: singleYear
				? `库里只有 ${data.years[0]} 年记录 · 已按月显示`
				: `${crumbPath(eff)}（累计 ${fmtN(totalNow)}${metricUnit(metric)}）`;

		btnFiles.classList.toggle("is-on", metric === "files");
		btnWords.classList.toggle("is-on", metric === "words");
		for (const b of cmpBtns) b.el.classList.toggle("is-on", b.mode === compare);
		// 「关」在没得比时也点得动（就是回到单线），但对比结果为空时给个说明
		plot.querySelector("svg")?.remove();
		cardHost.empty();
		drawPlot(result, md, cmpMd, cmpMonth);
		if (isDay && !singleYear) drawMonthCard(result, md, cmpMd, cmpMonth);
		else if (eff.level === "year" && !singleYear) drawYearCard(result);
	};

	const crumbPath = (eff: HistoryScope): string => {
		if (eff.level === "month" && eff.month) {
			const [y, m] = eff.month.split("-");
			return `${y} 年 › ${Number(m)} 月 · ${buildMonthDays(data, eff.month).days.length} 天`;
		}
		if (eff.level === "year") return `${eff.year} 年`;
		return "";
	};

	const drawPlot = (
		result: RepoHistoryResult,
		md?: MonthDays,
		cmpMd?: MonthDays,
		cmpMonth?: string,
	): void => {
		const isMobile = !!opts.isMobile;
		const H = isMobile ? H_MOBILE : H_DESKTOP;
		const chartW = W - PAD_L - PAD_R;
		const chartH = H - PAD_T - PAD_B;
		const baseY = PAD_T + chartH;

		const svg = svgEl("svg", {
			viewBox: `0 0 ${W} ${H}`,
			class: "vc-km-rh-svg",
			// 不用 "none"：会把轴文字横向拉变形（km-domain-growth 已定调）
			preserveAspectRatio: "xMidYMid meet",
		});
		plot.insertBefore(svg, tip);

		const pts = result.points;
		const n = pts.length;
		const xAt = (i: number): number => (n <= 1 ? PAD_L + chartW / 2 : PAD_L + (i / (n - 1)) * chartW);

		// 对比模式：两条线都画**增量**（各自期初 = 0），否则两条累计线永远分不开
		const cmpOn = !!cmpMd && cmpMd.days.length > 0;
		const rawOf = (p: { cumFiles: number; cumWords: number }): number =>
			metric === "files" ? p.cumFiles : p.cumWords;
		const baseOf = (b: { baseFiles: number; baseWords: number }): number =>
			metric === "files" ? b.baseFiles : b.baseWords;
		const pick = (p: (typeof pts)[number]): number =>
			cmpOn ? rawOf(p) - baseOf(result) : rawOf(p);
		const cmpPick = (d: { cumFiles: number; cumWords: number }): number =>
			rawOf(d) - baseOf(cmpMd!);

		// 下钻到年/月时 Y 轴从期初累计起 —— 否则整段曲线贴在顶上，看不出增长形状
		const floor = cmpOn ? 0 : result.level === "all" ? 0 : baseOf(result);
		const top = Math.max(
			floor + 1,
			...pts.map(pick),
			...(cmpOn ? cmpMd!.days.map(cmpPick) : []),
		);
		const span = Math.max(1, top - floor);
		const yOf = (v: number): number => baseY - ((v - floor) / span) * chartH;

		drawHGrid(svg, {
			// drawHGrid 的 v 是 0..maxV 的相对量；这里传 span，再映射回 [floor, top]
			maxV: span,
			ticks: 4,
			x1: PAD_L,
			x2: PAD_L + chartW,
			yOf: (v: number) => yOf(floor + v),
			fmt: (v: number) => fmtN(floor + v),
			gridClass: "vc-km-rh-grid",
			axisClass: "vc-km-rh-axis",
		});

		// X 轴标签抽稀
		const step = Math.max(1, Math.ceil(n / MAX_X_LABELS));
		for (let i = 0; i < n; i += step) {
			svg.appendChild(
				svgEl(
					"text",
					{ x: xAt(i), y: H - 8, class: "vc-km-rh-axis", "text-anchor": "middle" },
					pts[i].label,
				),
			);
		}

		// 面积 + 折线
		const linePts = pts.map((p, i) => `${xAt(i).toFixed(1)},${yOf(pick(p)).toFixed(1)}`).join(" ");
		if (n >= 2) {
			const area = `${PAD_L.toFixed(1)},${baseY.toFixed(1)} ${linePts} ${xAt(n - 1).toFixed(1)},${baseY.toFixed(1)}`;
			svg.appendChild(svgEl("polygon", { class: "vc-km-rh-area", points: area }));
		}
		svg.appendChild(svgEl("polyline", { class: "vc-km-rh-line", points: linePts, fill: "none" }));

		// 对比线（虚线）：按「几号」对齐，长月/短月各自到头即止
		if (cmpOn) {
			const cDays = cmpMd!.days;
			const denom = Math.max(1, Math.max(n, cDays.length) - 1);
			const cxAt = (day: number): number => PAD_L + ((day - 1) / denom) * chartW;
			const cLine = cDays
				.map((d) => `${cxAt(d.day).toFixed(1)},${yOf(cmpPick(d)).toFixed(1)}`)
				.join(" ");
			svg.appendChild(svgEl("polyline", { class: "vc-km-rh-line-cmp", points: cLine, fill: "none" }));
			for (const d of cDays) {
				svg.appendChild(
					svgEl("circle", {
						cx: cxAt(d.day),
						cy: yOf(cmpPick(d)),
						r: 1.8,
						class: "vc-km-rh-dot-cmp",
					}),
				);
			}
		}

		// 数据点：点数少时全画（否则一两个点时折线几乎看不见）；
		// 末点单独放大一圈 —— 用户最先看的是"现在总共多少"，得有个落点。
		const dots = svgEl("g", { class: "vc-km-rh-dots" });
		for (let i = 0; i < n; i++) {
			dots.appendChild(
				svgEl("circle", {
					cx: xAt(i),
					cy: yOf(pick(pts[i])),
					r: i === n - 1 ? 3.5 : n <= 14 ? 2.5 : 2,
					class: "vc-km-rh-dot",
					"data-i": String(i),
				}),
			);
		}
		svg.appendChild(dots);

		// 悬停竖线 + 热区
		const hover = svgEl("line", { class: "vc-km-rh-hover", x1: 0, x2: 0, y1: PAD_T, y2: baseY });
		hover.style.display = "none";
		svg.appendChild(hover);
		const hits = svgEl("g", { class: "vc-km-rh-hits" });
		for (let i = 0; i < n; i++) {
			const w = n <= 1 ? chartW : chartW / Math.max(1, n - 1);
			const rect = svgEl("rect", {
				x: xAt(i) - w / 2,
				y: PAD_T,
				width: Math.max(w, 8),
				height: chartH,
				fill: "transparent",
				class: "vc-km-rh-hit",
				"data-i": String(i),
			});
			rect.addEventListener("mouseenter", () => {
				const p = pts[i];
				hover.setAttribute("x1", String(xAt(i)));
				hover.setAttribute("x2", String(xAt(i)));
				hover.style.display = "";
				const cmpSame = cmpOn ? cmpMd!.days.find((d) => d.key === p.key) : undefined;
				const cmpText = cmpOn
					? cmpSame
						? ` · 对比月同期 ${signed(cmpPick(cmpSame), metricUnit(metric))}`
						: " · 对比月无此日"
					: "";
				tip.textContent =
					`${p.key} · 累计 ${fmtN(rawOf(p))}${metricUnit(metric)} · 本期 +${fmtN(
						metric === "files" ? p.deltaFiles : p.deltaWords,
					)}${metricUnit(metric)}${cmpText}${canDrill(result.level) ? "（点击下钻）" : ""}`;
				tip.style.display = "";
				const pct = ((xAt(i) - PAD_L) / chartW) * 100;
				tip.style.left = `${Math.min(88, Math.max(4, pct))}%`;
			});
			rect.addEventListener("mouseleave", () => {
				hover.style.display = "none";
				tip.style.display = "none";
			});
			rect.addEventListener("click", () => {
				// 全史层：点年份 → 下钻到该年 12 个月；年层：点月份 → 下钻到该月逐日（P2）；日层不再下钻
				if (result.level === "all") {
					const y = Number(pts[i].key);
					if (!Number.isFinite(y)) return;
					scope = { level: "year", year: y };
				} else if (result.level === "year" && /^\d{4}-\d{2}$/.test(pts[i].key)) {
					scope = { level: "month", month: pts[i].key };
				} else {
					return;
				}
				tip.style.display = "none";
				paint();
			});
			hits.appendChild(rect);
		}
		svg.appendChild(hits);
	};

	/** 年视图摘要卡（P1 原有） */
	const drawYearCard = (result: RepoHistoryResult): void => {
		const card = cardHost.createDiv({ cls: "vc-card vc-km-rh-card" });
		const ch = card.createDiv({ cls: "vc-card-head" });
		const ci = ch.createSpan({ cls: "vc-card-icon" });
		setIcon(ci, "calendar-range");
		ch.createSpan({ cls: "vc-card-title", text: `${result.year} 年 · ${result.points.length} 个月` });
		ch.createSpan({ cls: "vc-km-rh-cardtag", text: `+${fmtN(result.deltaFiles)} 篇` });

		const rows = card.createDiv({ cls: "vc-km-rh-kv" });
		const add = (k: string, v: string): void => {
			const line = rows.createDiv({ cls: "vc-km-rh-kvline" });
			line.createSpan({ cls: "vc-km-rh-k", text: k });
			line.createSpan({ cls: "vc-km-rh-v", text: v });
		};
		const endFiles = result.baseFiles + result.deltaFiles;
		const endWords = result.baseWords + result.deltaWords;
		add("文件数", `${fmtN(result.baseFiles)} → ${fmtN(endFiles)}（+${fmtN(result.deltaFiles)}）`);
		add("字数", `${fmtN(result.baseWords)} → ${fmtN(endWords)}（+${fmtN(result.deltaWords)}）`);

		const last = result.points[result.points.length - 1];
		if (last?.topDomain) add("增长最快领域", `${last.topDomain.name} +${last.topDomain.delta} 篇`);
		if (last?.domainAdded.length) {
			const names = last.domainAdded.slice(0, 3).join("、");
			const more = last.domainAdded.length > 3 ? ` 等 ${last.domainAdded.length} 个` : "";
			add("首次出现的领域", names + more);
		}
		if (last?.topNotes.length) addTopNotes(card, last.topNotes);

		if (opts.onOpenPanel) {
			const foot = card.createDiv({ cls: "vc-km-rh-foot" });
			const b = foot.createEl("button", { cls: "vc-km-rh-open" });
			b.type = "button";
			const bi = b.createSpan({ cls: "vc-km-rh-backico" });
			setIcon(bi, "external-link");
			b.createSpan({ text: "在变动面板里看这段时间" });
			b.addEventListener("click", () => opts.onOpenPanel?.());
		}
	};

	/** 月视图（逐日）摘要卡：整月统计 + 对比行 */
	const drawMonthCard = (
		result: RepoHistoryResult,
		md: MonthDays | undefined,
		cmpMd: MonthDays | undefined,
		cmpMonth: string | undefined,
	): void => {
		if (!md || !result.month) return;
		const [y, m] = result.month.split("-");
		const card = cardHost.createDiv({ cls: "vc-card vc-km-rh-card" });
		const ch = card.createDiv({ cls: "vc-card-head" });
		const ci = ch.createSpan({ cls: "vc-card-icon" });
		setIcon(ci, "calendar-day");
		ch.createSpan({ cls: "vc-card-title", text: `${y} 年 ${Number(m)} 月 · ${md.days.length} 天` });
		ch.createSpan({ cls: "vc-km-rh-cardtag", text: `+${fmtN(md.deltaFiles)} 篇` });

		const rows = card.createDiv({ cls: "vc-km-rh-kv" });
		const add = (k: string, v: string): void => {
			const line = rows.createDiv({ cls: "vc-km-rh-kvline" });
			line.createSpan({ cls: "vc-km-rh-k", text: k });
			line.createSpan({ cls: "vc-km-rh-v", text: v });
		};
		add("文件数", `${fmtN(md.baseFiles)} → ${fmtN(md.baseFiles + md.deltaFiles)}（+${fmtN(md.deltaFiles)}）`);
		add("字数", `${fmtN(md.baseWords)} → ${fmtN(md.baseWords + md.deltaWords)}（+${fmtN(md.deltaWords)}）`);
		if (md.topDomain) add("增长最快领域", `${md.topDomain.name} +${md.topDomain.delta} 篇`);
		if (md.domainAdded.length) {
			const names = md.domainAdded.slice(0, 3).join("、");
			const more = md.domainAdded.length > 3 ? ` 等 ${md.domainAdded.length} 个` : "";
			add("首次出现的领域", names + more);
		}
		if (cmpMd && cmpMonth) {
			const dF = md.deltaFiles - cmpMd.deltaFiles;
			const dW = md.deltaWords - cmpMd.deltaWords;
			// 标签只写「对比」：`.vc-km-rh-k` 只有 68px 底宽，写「对比 2026-09」会把值挤歪（真渲染复现过）
			add(
				"对比",
				`${cmpMonth}：本篇 ${signed(md.deltaFiles, "篇")} / 对比月 ${signed(cmpMd.deltaFiles, "篇")}` +
					`（差 ${signed(dF, "篇")} · 字数差 ${signed(dW, "字")}）`,
			);
		}
		if (md.topNotes.length) addTopNotes(card, md.topNotes);

		if (opts.onOpenPanel) {
			const foot = card.createDiv({ cls: "vc-km-rh-foot" });
			const b = foot.createEl("button", { cls: "vc-km-rh-open" });
			b.type = "button";
			const bi = b.createSpan({ cls: "vc-km-rh-backico" });
			setIcon(bi, "external-link");
			b.createSpan({ text: "在变动面板里看这段时间" });
			b.addEventListener("click", () => opts.onOpenPanel?.());
		}
	};

	/** Top3 笔记列表（P2：点开 = 版本历史并定位到创建那会儿） */
	const addTopNotes = (card: HTMLElement, notes: TopNote[]): void => {
		const box = card.createDiv({ cls: "vc-km-rh-notes" });
		box.createDiv({ cls: "vc-km-rh-k", text: "本期字数 Top3" });
		for (const nt of notes) {
			const b = box.createEl("button", { cls: "vc-km-rh-note" });
			b.type = "button";
			b.createSpan({ cls: "vc-km-rh-notename", text: nt.name });
			b.createSpan({ cls: "vc-km-rh-noteval", text: `${fmtN(nt.wordDelta)} 字` });
			b.title = opts.onOpenNoteVersion
				? `${nt.path}\n点开版本历史并定位到它出现在这段时间的版本`
				: nt.path;
			b.addEventListener("click", () => {
				if (opts.onOpenNoteVersion) opts.onOpenNoteVersion(nt.path, nt.ts);
				else opts.onOpenNote?.(nt.path);
			});
		}
	};

	btnFiles.addEventListener("click", () => {
		if (metric === "files") return;
		metric = "files";
		paint();
	});
	btnWords.addEventListener("click", () => {
		if (metric === "words") return;
		metric = "words";
		paint();
	});
	for (const b of cmpBtns) {
		b.el.addEventListener("click", () => {
			if (compare === b.mode) return;
			compare = b.mode;
			paint();
		});
	}
	back.addEventListener("click", () => {
		if (scope.level === "month") {
			scope = { level: "year", year: Number(scope.month!.slice(0, 4)) };
		} else if (scope.level === "year") {
			scope = { level: "all" };
		} else {
			return;
		}
		paint();
	});

	paint();
	return root;
}

/** 还能不能再往下钻（日层到底了） */
function canDrill(level: RepoHistoryResult["level"]): boolean {
	return level !== "month";
}
