// 日报生成（纯规则模板话术，无 AI）：把某一天的 FileChange 记录翻译成人话。
//
// 设计要点：
// - 本模块是**纯函数**，不碰 DOM、不碰 Obsidian API，输入 FileChange/ChangelogEvent，
//   输出结构化的 DailyReport（章节 + 文本行），便于渲染层复用与单测。
// - 所有措辞都是模板 + 阈值判断（与 smart.ts 的 buildDailyDigest 同一路数），
//   数据来自本地变动记录，不依赖任何模型服务。

import type { FileChange } from "../models";
import type { ChangelogEvent } from "../events";
import { EVENT_META } from "../events";
import { fmtCount } from "./components";
import { classifyChange } from "./classify";
import { detectMassDeletions } from "./smart";
import { dateKey } from "../utils/date";
import { countBy, groupSum, sumNet, topEntries } from "../utils/agg";

/** 报告中的一个章节。 */
export interface ReportSection {
	icon: string;
	title: string;
	lines: string[];
	/** 语气：普通 / 警示（异常删除）/ 建议（轻量提醒） */
	tone?: "normal" | "warn" | "hint";
}

export interface DailyReport {
	/** YYYY-MM-DD */
	date: string;
	/** 标题，如「7 月 31 日（周五）变动日报」 */
	title: string;
	/** 一句话总结（无变动时为鼓励文案） */
	headline: string;
	sections: ReportSection[];
	/** 当天没有任何变动记录 */
	isEmpty: boolean;
}

export interface DailyReportInput {
	/** 目标日期 YYYY-MM-DD */
	date: string;
	/** 目标日期所在月的全部变更（未经任何过滤） */
	monthChanges: FileChange[];
	/** 上一个月的全部变更，用于补齐「近 7 日 / 昨天」跨月窗口 */
	prevChanges: FileChange[];
	/** 全部事件（合并 / 拆分 / 重组 / 标记），内部按日期筛选 */
	events?: ChangelogEvent[];
}

const WEEKDAY = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** 去掉目录与 .md 后缀的文档名。 */
export function docName(path: string): string {
	return (path.split("/").pop() ?? path).replace(/\.md$/i, "");
}

function parseDay(date: string): Date {
	return new Date(date + "T00:00:00");
}

function shiftDay(date: string, delta: number): string {
	const d = parseDay(date);
	d.setDate(d.getDate() + delta);
	return dateKey(d);
}

/** 单个文档在当天的聚合结果。 */
interface DocSummary {
	path: string;
	name: string;
	edits: number;
	addedLines: number;
	removedLines: number;
	net: number;
	/** 当天曾以 added 状态出现（新建） */
	isNew: boolean;
	/** 当天末态为 deleted */
	isDeleted: boolean;
	/** 最后一次已知总字数 */
	words?: number;
	/** 变更类型标签（扩写 / 润色 / 删减 / 重构），仅修改类有 */
	tag?: string;
}

export function summarizeDocs(dayChanges: FileChange[]): DocSummary[] {
	const map = new Map<string, DocSummary>();
	// 时间升序，便于判定末态
	const sorted = [...dayChanges].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
	for (const c of sorted) {
		let s = map.get(c.path);
		if (!s) {
			s = {
				path: c.path,
				name: docName(c.path),
				edits: 0,
				addedLines: 0,
				removedLines: 0,
				net: 0,
				isNew: false,
				isDeleted: false,
			};
			map.set(c.path, s);
		}
		s.edits += 1;
		s.addedLines += c.addedLines;
		s.removedLines += c.removedLines;
		s.net += c.netWords ?? 0;
		if (c.status === "added") s.isNew = true;
		s.isDeleted = c.status === "deleted";
		if (c.words !== undefined) s.words = c.words;
	}
	for (const s of map.values()) {
		if (s.isNew || s.isDeleted) continue;
		const tag = classifyChange({
			path: s.path,
			status: "modified",
			addedLines: s.addedLines,
			removedLines: s.removedLines,
			netWords: s.net,
			timestamp: "",
			ref: "",
		});
		if (tag) s.tag = tag.label;
	}
	return Array.from(map.values()).sort((a, b) => Math.abs(b.net) - Math.abs(a.net));
}

/** 截至 date（含）的连续记录天数。 */
function streakUntil(daysWithData: Set<string>, date: string): number {
	let n = 0;
	let cur = date;
	while (daysWithData.has(cur)) {
		n += 1;
		cur = shiftDay(cur, -1);
	}
	return n;
}

/** 时段名（用于「最集中在下午」这类描述）。 */
function periodName(hour: number): string {
	if (hour < 6) return "凌晨";
	if (hour < 12) return "上午";
	if (hour < 14) return "中午";
	if (hour < 18) return "下午";
	if (hour < 23) return "晚上";
	return "深夜";
}

function hhmm(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "";
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 生成某一天的日报（纯规则，无 AI）。 */
export function buildDailyReport(input: DailyReportInput): DailyReport {
	const { date, monthChanges, prevChanges } = input;
	const dayChanges = monthChanges.filter((c) => c.timestamp.slice(0, 10) === date);
	const d = parseDay(date);
	const title = `${d.getMonth() + 1} 月 ${d.getDate()} 日（${WEEKDAY[d.getDay()]}）变动日报`;
	const all = [...prevChanges, ...monthChanges];
	const perDay = groupSum(all, (c) => c.timestamp.slice(0, 10), (c) => c.netWords ?? 0);
	const daysWithData = new Set(all.map((c) => c.timestamp.slice(0, 10)));

	// —— 参照系：昨天 / 近 7 日均值（均不含当天）——
	const yesterday = shiftDay(date, -1);
	const yNet = perDay.get(yesterday) ?? 0;
	let win = 0;
	let winDays = 0;
	for (let i = 1; i <= 7; i++) {
		const key = shiftDay(date, -i);
		const v = perDay.get(key);
		if (v !== undefined) winDays += 1;
		win += v ?? 0;
	}
	const avg7 = win / 7;

	const sections: ReportSection[] = [];

	// ============ 空日：也要说人话 ============
	if (!dayChanges.length) {
		const past = Array.from(daysWithData)
			.filter((x) => x < date)
			.sort();
		const lastDay = past[past.length - 1];
		const lines: string[] = ["这一天没有留下任何变动记录。"];
		if (lastDay) {
			const gap = Math.round(
				(parseDay(date).getTime() - parseDay(lastDay).getTime()) / 86400000,
			);
			const lastDocs = all
				.filter((c) => c.timestamp.slice(0, 10) === lastDay)
				.map((c) => docName(c.path));
			const uniq = Array.from(new Set(lastDocs)).slice(0, 2);
			lines.push(
				`上一次动笔是 ${gap} 天前的 ${lastDay}${
					uniq.length ? `，当时在写《${uniq.join("》《")}》` : ""
				}。`,
			);
		}
		if (winDays > 0) {
			lines.push(`近 7 天里有 ${winDays} 天有记录，日均净${avg7 >= 0 ? "增" : "减"} ${fmtCount(Math.abs(Math.round(avg7)))} 字。`);
		}
		lines.push("空白也是节奏的一部分，明天写 100 字就能接上。");
		sections.push({ icon: "moon", title: "今天没有变动", lines });
		return {
			date,
			title,
			headline: "这一天是空白页 —— 没有任何文档发生变动。",
			sections,
			isEmpty: true,
		};
	}

	// ============ ① 概况 ============
	const docs = summarizeDocs(dayChanges);
	const fileCount = docs.length;
	const edits = dayChanges.length;
	let gain = 0;
	let loss = 0;
	for (const c of dayChanges) {
		const n = c.netWords ?? 0;
		if (n > 0) gain += n;
		else loss += -n;
	}
	const net = gain - loss;
	const newCount = docs.filter((x) => x.isNew).length;
	const delCount = docs.filter((x) => x.isDeleted).length;
	const modCount = fileCount - newCount - delCount;

	const headline = `这一天你在 ${fileCount} 个文档上留下 ${edits} 处变动，净${
		net >= 0 ? "增" : "减"
	} ${fmtCount(Math.abs(net))} 字。`;

	const overview: string[] = [];
	overview.push(
		`共 ${fileCount} 个文档发生变动，累计 ${edits} 处记录：新建 ${newCount} 篇、修改 ${modCount} 篇、删除 ${delCount} 篇。`,
	);
	overview.push(
		`字数上写进 ${fmtCount(gain)} 字、删掉 ${fmtCount(loss)} 字，净${
			net >= 0 ? "增" : "减"
		} ${fmtCount(Math.abs(net))} 字。`,
	);
	// 与近 7 日均值对比
	if (avg7 !== 0) {
		const diff = Math.round(((net - avg7) / Math.abs(avg7)) * 100);
		if (Math.abs(diff) < 15) {
			overview.push(`产出与近 7 日均值（${fmtCount(Math.round(avg7))} 字/天）基本持平，节奏稳定。`);
		} else {
			overview.push(
				`比近 7 日均值（${fmtCount(Math.round(avg7))} 字/天）${
					diff > 0 ? "高" : "低"
				} ${Math.abs(diff)}%。`,
			);
		}
	}
	// 与昨天对比
	if (yNet !== 0) {
		const dd = net - yNet;
		if (Math.abs(dd) < Math.max(50, Math.abs(yNet) * 0.1)) {
			overview.push(`和昨天（净${yNet >= 0 ? "+" : "−"}${fmtCount(Math.abs(yNet))} 字）差不多。`);
		} else {
			overview.push(
				`相比昨天（净${yNet >= 0 ? "+" : "−"}${fmtCount(Math.abs(yNet))} 字）${
					dd > 0 ? "多" : "少"
				}了 ${fmtCount(Math.abs(dd))} 字。`,
			);
		}
	} else if (daysWithData.has(yesterday)) {
		overview.push("昨天有改动但净字数持平，今天有实质增减。");
	} else {
		overview.push("昨天没有记录，今天重新接上了。");
	}
	const streak = streakUntil(daysWithData, date);
	if (streak >= 2) {
		overview.push(`这是连续第 ${streak} 天有记录。`);
	}
	sections.push({ icon: "bar-chart-3", title: "今天发生了什么", lines: overview });

	// ============ ② 节奏（时间线） ============
	const stamps = dayChanges
		.map((c) => c.timestamp)
		.filter((t) => !Number.isNaN(new Date(t).getTime()))
		.sort();
	if (stamps.length) {
		const rhythm: string[] = [];
		const first = stamps[0];
		const last = stamps[stamps.length - 1];
		const spanH = (new Date(last).getTime() - new Date(first).getTime()) / 3600000;
		if (hhmm(first) && hhmm(last)) {
			rhythm.push(
				spanH >= 1
					? `从 ${hhmm(first)} 写到 ${hhmm(last)}，前后跨度约 ${spanH.toFixed(1)} 小时。`
					: `所有变动集中在 ${hhmm(first)}–${hhmm(last)} 这一小段时间内，是一次集中冲刺。`,
			);
		}
		// 时段分布
		const byPeriod = countBy(stamps, (t) => periodName(new Date(t).getHours()));
		const byHour = countBy(stamps, (t) => String(new Date(t).getHours()));
		const topPeriod = topEntries(byPeriod, 1)[0];
		const [topHourKey, topHourN] = topEntries(byHour, 1)[0];
		const hour = Number(topHourKey);
		rhythm.push(
			`${topPeriod[0]}最活跃（${topPeriod[1]} 处变动），其中 ${String(hour).padStart(
				2,
				"0",
			)}:00–${String(hour + 1).padStart(2, "0")}:00 一小时内就有 ${topHourN} 处。`,
		);
		if (byPeriod.size >= 3) {
			rhythm.push(
				`全天分散在 ${topEntries(byPeriod, byPeriod.size)
					.map(([k, v]) => `${k} ${v}`)
					.join(" · ")}，属于随手记录型的一天。`,
			);
		}
		sections.push({ icon: "timer", title: "写作节奏", lines: rhythm });
	}

	// ============ ③ 变动构成 ============
	const typeCount = new Map<string, number>();
	for (const c of dayChanges) {
		const t = classifyChange(c);
		if (t) typeCount.set(t.label, (typeCount.get(t.label) ?? 0) + 1);
	}
	if (typeCount.size) {
		const parts = topEntries(typeCount, typeCount.size);
		const compose: string[] = [];
		compose.push(
			`修改类变动以「${parts[0][0]}」为主：${parts.map(([k, v]) => `${k} ${v} 处`).join(" · ")}。`,
		);
		const explain: Record<string, string> = {
			扩写: "今天的主旋律是往里加内容，篇幅在长大。",
			润色: "今天主要在打磨措辞，字数变化不大但文字更顺了。",
			删减: "今天在做减法，砍掉了不少内容。",
			重构: "今天在搬动结构 —— 内容总量没怎么变，但顺序和组织改了。",
		};
		if (explain[parts[0][0]]) compose.push(explain[parts[0][0]]);
		sections.push({ icon: "compass", title: "变动的性质", lines: compose });
	}

	// ============ ④ 逐篇详情 ============
	const evMap = new Map<string, string>();
	for (const ev of input.events ?? []) {
		if (ev.date !== date || ev.status === "ignored") continue;
		for (const p of ev.paths) evMap.set(p, EVENT_META[ev.type].label);
	}
	const details: string[] = [];
	for (const s of docs) {
		const badge = evMap.has(s.path) ? `【${evMap.get(s.path)}】` : "";
		if (s.isDeleted) {
			details.push(
				`${badge}《${s.name}》被删除${s.net < 0 ? `，带走约 ${fmtCount(-s.net)} 字` : ""}（版本历史里还能找回）。`,
			);
		} else if (s.isNew) {
			details.push(
				`${badge}《${s.name}》今天新建，写下 ${fmtCount(Math.max(0, s.net))} 字${
					s.edits > 1 ? `，之后又改了 ${s.edits - 1} 次` : ""
				}。`,
			);
		} else {
			const dir = s.net >= 0 ? "净增" : "净减";
			details.push(
				`${badge}《${s.name}》${s.tag ? s.tag + "：" : ""}+${s.addedLines} 行 / −${
					s.removedLines
				} 行，${dir} ${fmtCount(Math.abs(s.net))} 字（${s.edits} 次记录）。`,
			);
		}
	}
	sections.push({ icon: "file-text", title: "逐篇说明", lines: details });

	// ============ ⑤ 值得注意 ============
	const notes: string[] = [];
	const mass = detectMassDeletions(monthChanges, date, { history: all });
	for (const m of mass.slice(0, 3)) {
		const pct = m.ratio !== undefined ? `，约占原文 ${Math.round(m.ratio * 100)}%` : "";
		notes.push(
			`《${docName(m.path)}》今天净减 ${fmtCount(m.lost)} 字${pct} —— 若不是有意精简，建议打开版本历史核对。`,
		);
	}
	// 单篇占比过高
	const totalAbs = docs.reduce((s, x) => s + Math.abs(x.net), 0);
	if (totalAbs > 0 && docs.length > 1) {
		const top = docs[0];
		const pct = Math.round((Math.abs(top.net) / totalAbs) * 100);
		if (pct >= 60) {
			notes.push(`今天 ${pct}% 的字数变化都集中在《${top.name}》上，其余文档只是顺手改了改。`);
		}
	}
	// 新建但很短
	for (const s of docs.filter((x) => x.isNew && x.net > 0 && x.net < 120).slice(0, 2)) {
		notes.push(`《${s.name}》新建后只写了 ${fmtCount(s.net)} 字，还是个开头，别忘了接着写。`);
	}
	// 事件说明
	for (const ev of input.events ?? []) {
		if (ev.date !== date || ev.status === "ignored") continue;
		notes.push(
			`标记了一次「${EVENT_META[ev.type].label}」，涉及 ${ev.paths.length} 个文档${
				ev.note ? `：${ev.note}` : ""
			}。`,
		);
	}
	if (notes.length) {
		sections.push({ icon: "alert-triangle", title: "值得注意", lines: notes, tone: "warn" });
	}

	// ============ ⑥ 放进本月看 ============
	const monthNet = sumNet(monthChanges.filter((c) => c.timestamp.slice(0, 10) <= date));
	const monthDays = new Set(
		monthChanges
			.map((c) => c.timestamp.slice(0, 10))
			.filter((x) => x <= date),
	).size;
	const ctx: string[] = [];
	ctx.push(
		`本月截至今天累计净${monthNet >= 0 ? "增" : "减"} ${fmtCount(Math.abs(monthNet))} 字，共 ${monthDays} 天有记录。`,
	);
	if (monthNet !== 0 && net !== 0) {
		const share = Math.round((net / monthNet) * 100);
		if (share > 0 && share <= 100) {
			ctx.push(`今天一天就贡献了本月 ${share}% 的净增量。`);
		}
	}
	const dayOfMonth = Number(date.slice(8, 10));
	if (monthDays > 0 && dayOfMonth >= 3) {
		const rate = Math.round((monthDays / dayOfMonth) * 100);
		ctx.push(`本月出勤率 ${rate}%（${dayOfMonth} 天里写了 ${monthDays} 天）。`);
	}
	sections.push({ icon: "calendar-days", title: "放进本月看", lines: ctx, tone: "hint" });

	return { date, title, headline, sections, isEmpty: false };
}

/** 把日报序列化为 Markdown（用于复制 / 存为笔记）。 */
export function reportToMarkdown(r: DailyReport): string {
	const out: string[] = [];
	out.push(`# ${r.date} ${r.title}`);
	out.push("");
	out.push(`> ${r.headline}`);
	out.push("");
	for (const s of r.sections) {
		out.push(`## ${s.icon} ${s.title}`);
		for (const l of s.lines) out.push(`- ${l}`);
		out.push("");
	}
	out.push("---");
	out.push("*由 Vault Changelog 依据本地变动记录自动生成（纯规则统计，不含 AI）。*");
	return out.join("\n");
}

// ============ 旬报（上/中/下旬，每 10 天一份小结） ============

/** 旬类型：上旬(1-10) / 中旬(11-20) / 下旬(21-月底)。 */
export type PeriodKind = "early" | "mid" | "late";

export interface PeriodInput {
	/** 锚定日期（取其所在年月的某一旬）YYYY-MM-DD */
	anchor: string;
	/** 指定旬（不传则按 anchor 日期自动判定所在旬） */
	kind?: PeriodKind;
	/** 该月全部变更（未经过滤） */
	monthChanges: FileChange[];
	/** 全部事件（合并 / 拆分 / 重组 / 标记） */
	events?: ChangelogEvent[];
}

/** 给定年-月与旬类型，返回该旬的起止日期（含）。下旬到当月最后一天。 */
export function periodRange(yearMonth: string, kind: PeriodKind): { from: string; to: string; label: string } {
	const [y, m] = yearMonth.split("-").map(Number);
	const isLeap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
	const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
	const ranges: Record<PeriodKind, [number, number]> = {
		early: [1, 10],
		mid: [11, 20],
		late: [21, daysInMonth],
	};
	const [start, end] = ranges[kind];
	const from = `${yearMonth}-${String(start).padStart(2, "0")}`;
	const to = `${yearMonth}-${String(end).padStart(2, "0")}`;
	const label = kind === "early" ? "上旬" : kind === "mid" ? "中旬" : "下旬";
	return { from, to, label };
}

/** 按 anchor 日期所在旬自动判定类型。 */
export function periodKindOf(date: string): PeriodKind {
	const day = Number(date.slice(8, 10));
	if (day <= 10) return "early";
	if (day <= 20) return "mid";
	return "late";
}

/**
 * 生成某旬的变动小结（纯规则，无 AI），输出与 DailyReport 同构，便于复用渲染与 Markdown 序列化。
 * 相对日报：去掉「昨天/近7日」对照，改为「旬内日均」「与上一旬对比」「旬内活跃天数」。
 */
export function buildPeriodReport(input: PeriodInput): DailyReport {
	const { anchor, monthChanges, events } = input;
	const ym = anchor.slice(0, 7);
	const kind = input.kind ?? periodKindOf(anchor);
	const { from, to, label } = periodRange(ym, kind);
	const title = `${Number(ym.slice(5, 7))} 月 ${label}（${from} ~ ${to}）变动小结`;

	const inPeriod = monthChanges.filter((c) => {
		const d = c.timestamp.slice(0, 10);
		return d >= from && d <= to;
	});

	const sections: ReportSection[] = [];
	if (!inPeriod.length) {
		sections.push({
			icon: "moon",
			title: `${label}没有变动`,
			lines: [`${from} 至 ${to} 这 ${label}没有留下任何变动记录，是个安静的旬。`],
		});
		return { date: from, title, headline: `${label}是空白页 —— 没有任何文档发生变动。`, sections, isEmpty: true };
	}

	const docs = summarizeDocs(inPeriod);
	const fileCount = docs.length;
	const edits = inPeriod.length;
	let gain = 0;
	let loss = 0;
	for (const c of inPeriod) {
		const n = c.netWords ?? 0;
		if (n > 0) gain += n;
		else loss += -n;
	}
	const net = gain - loss;
	const newCount = docs.filter((x) => x.isNew).length;
	const delCount = docs.filter((x) => x.isDeleted).length;
	const modCount = fileCount - newCount - delCount;

	const daysSet = new Set(inPeriod.map((c) => c.timestamp.slice(0, 10)));
	const days = daysSet.size;
	const spanDays = Math.round(
		(new Date(to).getTime() - new Date(from).getTime()) / 86400000,
	) + 1;
	const avgPerDay = net / days;

	const headline = `${label}你在 ${fileCount} 个文档上留下 ${edits} 处变动，净${
		net >= 0 ? "增" : "减"
	} ${fmtCount(Math.abs(net))} 字（共 ${days} 天有记录）。`;

	const overview: string[] = [];
	overview.push(
		`共 ${fileCount} 个文档发生变动，累计 ${edits} 处记录：新建 ${newCount} 篇、修改 ${modCount} 篇、删除 ${delCount} 篇。`,
	);
	overview.push(
		`字数上写进 ${fmtCount(gain)} 字、删掉 ${fmtCount(loss)} 字，净${
			net >= 0 ? "增" : "减"
		} ${fmtCount(Math.abs(net))} 字。`,
	);
	overview.push(
		`${label}共 ${spanDays} 天，其中 ${days} 天有记录，出勤率 ${Math.round((days / spanDays) * 100)}%，日均净${
			avgPerDay >= 0 ? "增" : "减"
		} ${fmtCount(Math.abs(Math.round(avgPerDay)))} 字。`,
	);
	sections.push({ icon: "bar-chart-3", title: `${label}发生了什么`, lines: overview });

	// 逐篇详情（复用日报逻辑）
	const evMap = new Map<string, string>();
	for (const ev of events ?? []) {
		if (ev.status === "ignored") continue;
		for (const p of ev.paths) evMap.set(p, EVENT_META[ev.type].label);
	}
	const details: string[] = [];
	for (const s of docs) {
		const badge = evMap.has(s.path) ? `【${evMap.get(s.path)}】` : "";
		if (s.isDeleted) {
			details.push(
				`${badge}《${s.name}》被删除${s.net < 0 ? `，带走约 ${fmtCount(-s.net)} 字` : ""}（版本历史里还能找回）。`,
			);
		} else if (s.isNew) {
			details.push(
				`${badge}《${s.name}》本旬新建，写下 ${fmtCount(Math.max(0, s.net))} 字${
					s.edits > 1 ? `，之后又改了 ${s.edits - 1} 次` : ""
				}。`,
			);
		} else {
			const dir = s.net >= 0 ? "净增" : "净减";
			details.push(
				`${badge}《${s.name}》${s.tag ? s.tag + "：" : ""}+${s.addedLines} 行 / −${
					s.removedLines
				} 行，${dir} ${fmtCount(Math.abs(s.net))} 字（${s.edits} 次记录）。`,
			);
		}
	}
	sections.push({ icon: "file-text", title: "逐篇说明", lines: details });

	// 值得注意（复用批量删除检测，按月数据、按旬区间）
	const notes: string[] = [];
	const mass = detectMassDeletions(monthChanges, to, { history: monthChanges }).filter((m) => {
		// 仅保留本旬内发生的净减
		return inPeriod.some((c) => c.path === m.path && c.timestamp.slice(0, 10) >= from);
	});
	for (const m of mass.slice(0, 3)) {
		const pct = m.ratio !== undefined ? `，约占原文 ${Math.round(m.ratio * 100)}%` : "";
		notes.push(
			`《${docName(m.path)}》本旬净减 ${fmtCount(m.lost)} 字${pct} —— 若不是有意精简，建议打开版本历史核对。`,
		);
	}
	if (docs.length > 1) {
		const top = docs[0];
		const totalAbs = docs.reduce((s, x) => s + Math.abs(x.net), 0);
		const pct = Math.round((Math.abs(top.net) / totalAbs) * 100);
		if (pct >= 60) {
			notes.push(`本旬 ${pct}% 的字数变化集中在《${top.name}》上，其余文档只是顺手改了改。`);
		}
	}
	if (notes.length) sections.push({ icon: "alert-triangle", title: "值得注意", lines: notes, tone: "warn" });

	return { date: from, title, headline, sections, isEmpty: false };
}
