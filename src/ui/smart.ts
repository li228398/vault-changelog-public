import { setEmojiIcon } from "./emoji-icon-map";
import type { FileChange } from "../models";
import { fmtCount } from "./components";
import { classifyChange } from "./classify";
import { ChangelogEventType, eventBadge } from "../events";
import { dateKey } from "../utils/date";
import { groupSum, sum, sumNet, topEntries } from "../utils/agg";

/** 按启发式分类统计变更类型出现次数（扩写 / 润色 / 删减 / 重构）。 */
function classifyCount(changes: FileChange[]): Map<string, number> {
	const m = new Map<string, number>();
	for (const c of changes) {
		const t = classifyChange(c);
		if (t) m.set(t.label, (m.get(t.label) ?? 0) + 1);
	}
	return m;
}

/** 按文档聚合「变动幅度」（|净字数|），用于找主角文档。 */
function absNetByPath(changes: FileChange[]): Map<string, number> {
	return groupSum(changes, (c) => c.path, (c) => Math.abs(c.netWords ?? 0));
}

/** 若路径命中事件徽章映射，在摘要行文字前插入徽章。 */
function prependBadge(
	lineEl: HTMLElement,
	path: string,
	map?: Map<string, ChangelogEventType>,
): void {
	if (!map) return;
	const t = map.get(path);
	if (!t) return;
	const txt = lineEl.querySelector(".vc-digest-txt");
	if (txt) txt.prepend(eventBadge(t));
}

/* ============================================================
 * 无 AI 智能化：纯规则/统计的摘要、异常检测、烂尾识别。
 * 输入全部来自现有 FileChange 数据，两套后端通用。
 * ============================================================ */

/**
 * 情境化默认视图：根据当前时间/场景自动决定看板打开时落地的月份与聚焦维度。
 * - 月初（≤3 日）：打开「上月」完整回顾，便于复盘刚结束的月份。
 * - 工作日早间（周一~周五 且 <12:00）：聚焦「本周」（高亮本周，便于快速看进度）。
 * - 周末 / 工作日晚间：月度汇总一览。
 */
export interface ContextualDefault {
	/** 看板默认落地月份 YYYY-MM */
	month: string;
	/** 本周一 YYYY-MM-DD；非本周聚焦时为 undefined（即不强制本周聚焦） */
	weekFilter?: string;
	/** 展示给用户的情境说明（看板顶部提示条文案） */
	hint: string;
}

export function computeContextualDefault(now: Date, curMonth: string): ContextualDefault {
	const pad = (n: number) => String(n).padStart(2, "0");
	const y = now.getFullYear();
	const m = now.getMonth(); // 0-based
	const day = now.getDate();
	const weekday = now.getDay(); // 0=周日, 6=周六
	const hour = now.getHours();
	const isWeekday = weekday >= 1 && weekday <= 5;
	const isMorning = hour < 12;

	// 月初前 3 天：回看上月完整复盘（当前月几乎无数据）
	if (day <= 3) {
		const prev = new Date(y, m - 1, 1);
		const month = `${prev.getFullYear()}-${pad(prev.getMonth() + 1)}`;
		return { month, hint: "↩️ 月初 · 已为你打开上月完整回顾" };
	}

	// 工作日早间：聚焦本周
	if (isWeekday && isMorning) {
		const diff = weekday === 0 ? -6 : 1 - weekday;
		const monday = new Date(y, m, day + diff);
		const weekFilter = `${monday.getFullYear()}-${pad(monday.getMonth() + 1)}-${pad(monday.getDate())}`;
		return { month: curMonth, weekFilter, hint: "🌅 工作日上午 · 已聚焦本周进展" };
	}

	// 周末 / 工作日晚间：月度汇总
	if (!isWeekday) {
		return { month: curMonth, hint: "🗓️ 周末 · 月度汇总一览" };
	}
	return { month: curMonth, hint: "🌆 工作日 · 月度汇总一览" };
}

/** 大量删除警示项。 */
export interface MassDeletion {
	path: string;
	/** 今日净减字数（正数表示减少量） */
	lost: number;
	/** 占该文档删除前总量的比例（0–1），无法估算时为 undefined */
	ratio?: number;
}

export interface MassDeletionOpts {
	/** 净减字数的绝对阈值（默认 200） */
	minLost?: number;
	/** 与该文档"单次删除量"历史均值比较的倍率；命中即判异常（独立于占比规则） */
	meanMult?: number;
	/** 用于估算历史删除均值的全量变更（缺省退化为 changes 本身） */
	history?: FileChange[];
}

/**
 * 异常删除检测：聚合"今日"每个文档的净字数，净减超绝对阈值且满足任一条件即判异常：
 *  规则A：占删除前总量 ≥30%（无总量信息时放宽到绝对阈值 3 倍）；
 *  规则B：今日删除量远超该文档历史"单次删除量"均值（meanMult 倍）→ 远超自身常态。
 * 命中后提醒用户检查（版本可恢复）。只看 modified（整文件 deleted 是明确操作）。
 */
export function detectMassDeletions(
	changes: FileChange[],
	todayStr: string,
	opts: MassDeletionOpts = {},
): MassDeletion[] {
	const { minLost = 200, meanMult = 3, history = changes } = opts;
	const byPath = new Map<string, { net: number; words?: number; removed: number }>();
	for (const c of changes) {
		if (c.timestamp.slice(0, 10) !== todayStr) continue;
		if (c.status !== "modified") continue;
		const o = byPath.get(c.path) ?? { net: 0, words: undefined, removed: 0 };
		o.net += c.netWords ?? 0;
		o.removed += c.removedLines;
		if (c.words !== undefined) o.words = c.words; // 该次变动后文件总字数，保留最后一次
		byPath.set(c.path, o);
	}

	// 历史"单次删除量"均值（按文档），用于检测"远超自身历史常态"的删除
	const histMean = new Map<string, { sum: number; n: number }>();
	for (const c of history) {
		if (c.status !== "modified") continue;
		if (c.timestamp.slice(0, 10) === todayStr) continue;
		const o = histMean.get(c.path) ?? { sum: 0, n: 0 };
		o.sum += c.removedLines;
		o.n += 1;
		histMean.set(c.path, o);
	}

	const out: MassDeletion[] = [];
	for (const [path, o] of byPath) {
		if (o.net >= 0) continue;
		const lost = -o.net;
		if (lost < minLost) continue;
		let ratio: number | undefined;
		if (o.words !== undefined) {
			const before = o.words + lost;
			ratio = before > 0 ? lost / before : undefined;
		}
		const byRatio = ratio !== undefined ? ratio >= 0.3 : lost >= minLost * 3;
		const hm = histMean.get(path);
		const byMean = !!hm && hm.n > 0 && o.removed > meanMult * (hm.sum / hm.n);
		if (byRatio || byMean) {
			out.push({ path, lost, ratio });
		}
	}
	return out.sort((a, b) => b.lost - a.lost);
}

/** 热点文档（按活跃度评分排序）。 */
export interface HotDoc {
	path: string;
	/** 编辑频率 × 时间衰减的活跃分（半衰期 14 天） */
	score: number;
	/** 统计窗口内的编辑次数 */
	edits: number;
}

/**
 * 计算文档"活跃分"：对每个变更按 0.5^(距今天数/半衰期) 加权累加，
 * 既反映编辑频率，又让近期编辑权重更高。返回活跃分最高的若干文档。
 */
export function computeHotDocs(
	changes: FileChange[],
	todayStr: string,
	halfLifeDays = 14,
	topN = 3,
): HotDoc[] {
	const byPath = new Map<string, { sum: number; n: number }>();
	const today = new Date(todayStr + "T00:00:00").getTime();
	for (const c of changes) {
		if (c.status === "deleted") continue;
		const d = new Date(c.timestamp.slice(0, 10) + "T00:00:00").getTime();
		const age = Math.max(0, (today - d) / 86400000);
		const w = Math.pow(0.5, age / halfLifeDays);
		const o = byPath.get(c.path) ?? { sum: 0, n: 0 };
		o.sum += w;
		o.n += 1;
		byPath.set(c.path, o);
	}
	return Array.from(byPath.entries())
		.map(([path, o]) => ({ path, score: o.sum, edits: o.n }))
		.sort((a, b) => b.score - a.score)
		.slice(0, topN);
}

/** 疑似烂尾文档。 */
export interface AbandonedDraft {
	path: string;
	/** 距最后一次编辑的天数 */
	idleDays: number;
	/** 最近一次记录的总字数（未知则 undefined） */
	words?: number;
}

/**
 * 烂尾检测：近两月内新建（首条记录 status=added）、当前字数很少（<300）、
 * 且已 ≥7 天没有任何编辑的文档 → 疑似烂尾，提示"捡起来或归档"。
 */
export function detectAbandonedDrafts(
	changes: FileChange[],
	todayStr: string,
	idleDays = 7,
	maxWords = 300,
): AbandonedDraft[] {
	const byPath = new Map<string, FileChange[]>();
	for (const c of changes) {
		const arr = byPath.get(c.path);
		if (arr) arr.push(c);
		else byPath.set(c.path, [c]);
	}
	const today = new Date(todayStr + "T00:00:00");
	const out: AbandonedDraft[] = [];
	for (const [path, arr] of byPath) {
		arr.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
		const first = arr[0];
		const last = arr[arr.length - 1];
		if (first.status !== "added") continue; // 只看近两月新建的
		if (last.status === "deleted") continue; // 已删除的不算烂尾
		const lastDay = new Date(last.timestamp.slice(0, 10) + "T00:00:00");
		const idle = Math.floor((today.getTime() - lastDay.getTime()) / 86400000);
		if (idle < idleDays) continue;
		// 取最近一次已知总字数
		let words: number | undefined;
		for (let i = arr.length - 1; i >= 0; i--) {
			if (arr[i].words !== undefined) {
				words = arr[i].words;
				break;
			}
		}
		if (words !== undefined && words >= maxWords) continue;
		out.push({ path, idleDays: idle, words });
	}
	return out.sort((a, b) => b.idleDays - a.idleDays);
}

/** 今日聚焦摘要卡输入。 */
export interface DailyDigestOpts {
	/** 本月全部变更（未过滤） */
	monthChanges: FileChange[];
	/** 上月全部变更（用于跨月补齐近 7 日均值窗口） */
	prevChanges: FileChange[];
	todayStr: string; // YYYY-MM-DD
	massDeletions: MassDeletion[];
	abandoned: AbandonedDraft[];
	/** 热点文档（活跃分 Top），用于"当前热点"行 */
	hotDocs?: HotDoc[];
	/** 沉睡文档（>阈值天未动），用于"复活/归档"提醒 */
	sleeping?: { path: string; idleDays: number }[];
	onFileClick?: (path: string) => void;
	/** 点击异常删除行时打开版本历史（查看 diff / 恢复快照） */
	onHistoryClick?: (path: string) => void;
	/** 合并 / 拆分 / 重组 徽章映射（路径 → 类型），用于文件行旁显示小徽章 */
	pathEvents?: Map<string, ChangelogEventType>;
}

/**
 * 今日聚焦：模板化自然语言日报（无 AI）。
 * 内容：今日变更概览（净字数 + 对比近 7 日均值）→ 主要工作文档 →
 * 变更类型构成 → 异常删除警示 → 烂尾提醒。今日无数据时给轻量鼓励文案。
 */
export function buildDailyDigest(opts: DailyDigestOpts): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-digest";

	const todayChanges = opts.monthChanges.filter(
		(c) => c.timestamp.slice(0, 10) === opts.todayStr,
	);

	// —— 近 7 日均值（不含今天；跨月用上月数据补齐窗口）——
	const dayNet = groupSum(
		[...opts.monthChanges, ...opts.prevChanges].filter(
			(c) => c.timestamp.slice(0, 10) < opts.todayStr,
		),
		(c) => c.timestamp.slice(0, 10),
		(c) => c.netWords ?? 0,
	);
	const today0 = new Date(opts.todayStr + "T00:00:00");
	let win = 0;
	for (let i = 1; i <= 7; i++) {
		win += dayNet.get(dateKey(new Date(today0.getTime() - i * 86400000))) ?? 0;
	}
	const avg7 = win / 7;

	const line = (icon: string, text: string, cls = ""): HTMLElement => {
		const el = wrap.createDiv({ cls: "vc-digest-line" + (cls ? " " + cls : "") });
		el.createSpan({ cls: "vc-digest-ico", text: icon });
		el.createSpan({ cls: "vc-digest-txt", text });
		return el;
	};

	if (!todayChanges.length) {
		line("🌙", "今天还没有变更记录。写 100 字也是好的开始。");
	} else {
		// ① 概览：变更数 + 净字数 + 与近 7 日均值对比
		const net = sumNet(todayChanges);
		const files = new Set(todayChanges.map((c) => c.path)).size;
		let cmp = "";
		if (avg7 > 0 && net > 0) {
			const diff = Math.round(((net - avg7) / avg7) * 100);
			if (Math.abs(diff) >= 15) {
				cmp = diff > 0 ? `，高于近 7 日均值 ${diff}%` : `，低于近 7 日均值 ${-diff}%`;
			} else {
				cmp = "，与近 7 日节奏持平";
			}
		}
		line(
			"📝",
			`今天共 ${files} 个文档、${todayChanges.length} 处变更，净${
				net >= 0 ? "增" : "减"
			} ${fmtCount(Math.abs(net))} 字${cmp}。`,
		);

		// ② 主要工作文档：按 |netWords| 占比找主角
		const byPath = absNetByPath(todayChanges);
		const totalAbs = sum(Array.from(byPath.values()));
		if (totalAbs > 0) {
			const [topPath, topAbs] = topEntries(byPath, 1)[0];
			const pct = Math.round((topAbs / totalAbs) * 100);
			if (pct >= 40 && byPath.size > 1) {
			const name = topPath.split("/").pop() ?? topPath;
			const el = line("🎯", `主要在《${name.replace(/\.md$/i, "")}》上工作（占今日变动 ${pct}%）。`);
			prependBadge(el, topPath, opts.pathEvents);
			if (opts.onFileClick) {
				el.classList.add("vc-clickable");
				el.addEventListener("click", () => opts.onFileClick!(topPath));
			}
			}
		}

		// ③ 变更类型构成（启发式分类）
		const typeCount = classifyCount(todayChanges);
		if (typeCount.size) {
			const parts = topEntries(typeCount, typeCount.size);
			const main = parts[0][0];
			line(
				"🧭",
				`今日以${main}为主（${parts.map(([k, v]) => `${k} ${v}`).join(" · ")}）。`,
			);
		}

		// ③-b 热点文档（活跃分 Top）：突出当前高活跃度的文档
		if (opts.hotDocs && opts.hotDocs.length) {
			const names = opts.hotDocs
				.slice(0, 2)
				.map((h) => `《${(h.path.split("/").pop() ?? h.path).replace(/\.md$/i, "")}》`);
		const el = line("🔥", `当前热点：${names.join("")}最近很活跃。`);
		prependBadge(el, opts.hotDocs![0].path, opts.pathEvents);
		if (opts.onFileClick) {
			el.classList.add("vc-clickable");
			el.addEventListener("click", () => opts.onFileClick!(opts.hotDocs![0].path));
		}
		}
	}

	// ④ 异常删除警示（无论今日是否有其他变更都展示）
	for (const m of opts.massDeletions.slice(0, 3)) {
		const name = m.path.split("/").pop() ?? m.path;
		const pct = m.ratio !== undefined ? `，约占原文 ${Math.round(m.ratio * 100)}%` : "";
		const el = line(
			"⚠️",
			`《${name.replace(/\.md$/i, "")}》今日净减 ${fmtCount(m.lost)} 字${pct}，若非有意请查看版本历史 / 恢复快照。`,
			"vc-digest-warn",
		);
	// 优先打开版本历史（查看 diff / 恢复），否则退化为打开文档
	prependBadge(el, m.path, opts.pathEvents);
	if (opts.onHistoryClick) {
		el.classList.add("vc-clickable");
		el.addEventListener("click", () => opts.onHistoryClick!(m.path));
	} else if (opts.onFileClick) {
		el.classList.add("vc-clickable");
		el.addEventListener("click", () => opts.onFileClick!(m.path));
	}
	}

	// ⑤ 烂尾提醒（最多 2 条，避免说教感）
	for (const a of opts.abandoned.slice(0, 2)) {
		const name = a.path.split("/").pop() ?? a.path;
		const el = line(
			"🌱",
			`《${name.replace(/\.md$/i, "")}》新建后 ${a.idleDays} 天没动了${
				a.words !== undefined ? `（仅 ${fmtCount(a.words)} 字）` : ""
			}，捡起来写两句或归档？`,
			"vc-digest-hint",
		);
		if (opts.onFileClick) {
			el.classList.add("vc-clickable");
			el.addEventListener("click", () => opts.onFileClick!(a.path));
		}
	}

	// ⑥ 沉睡文档（>阈值天未动）：复活 / 归档建议
	for (const s of opts.sleeping ?? []) {
		const name = s.path.split("/").pop() ?? s.path;
		const el = line(
			"💤",
			`《${name.replace(/\.md$/i, "")}》已 ${s.idleDays} 天没动过，翻出来改改或归档？`,
			"vc-digest-hint",
		);
		if (opts.onFileClick) {
			el.classList.add("vc-clickable");
			el.addEventListener("click", () => opts.onFileClick!(s.path));
		}
	}

	return wrap;
}

/** 取某月截至 dayOfMonth（自然日）的净字数累计，用于跨月同比的"同期"基准。 */
export function samePeriodNet(changes: FileChange[], month: string, dayOfMonth: number): number {
	const [y, m] = month.split("-").map(Number);
	const cap = Math.min(dayOfMonth, new Date(y, m, 0).getDate());
	let s = 0;
	for (const c of changes) {
		const d = c.timestamp.slice(0, 10);
		if (!d.startsWith(month)) continue;
		const day = Number(d.slice(8, 10));
		if (day <= cap) s += c.netWords ?? 0;
	}
	return s;
}

/** 返回 dateStr 距 todayStr 的天数（dateStr 更早则为正）。 */
export function daysAgo(dateStr: string, todayStr: string): number {
	const t = new Date(todayStr + "T00:00:00").getTime();
	const d = new Date(dateStr.slice(0, 10) + "T00:00:00").getTime();
	return Math.round((t - d) / 86400000);
}

/** 月末线性预测输入。 */
export interface ForecastOpts {
	/** 本月累计净字数（截至今天） */
	net: number;
	/** 本月新增文件数（截至今天，status==="added" 计数） */
	files: number;
	/** 月度净字数目标（0=未设） */
	goalWord: number;
	/** 月度新增文件数目标（0=未设） */
	goalFile: number;
	todayStr: string;
	month: string;
	/** 过去 3 个月同期净字数均值（无目标时做同比；<=0 或 undefined 则跳过） */
	yoyBaseline?: number;
}

/**
 * 月末线性预测（无 AI）：按"当月已过天数的日均"外推整月。
 * 优先级：字数目标 > 文件数目标 > 无目标时同比过去 3 个月同期均值。
 * 数据不足（前两天 / 没有任何进度方向）返回空串。
 */
export function forecastMonthText(o: ForecastOpts): string {
	if (!o.todayStr.startsWith(o.month)) return "";
	const dayOfMonth = Number(o.todayStr.slice(8, 10));
	const [y, m] = o.month.split("-").map(Number);
	const daysInMonth = new Date(y, m, 0).getDate();
	if (dayOfMonth < 3) return ""; // 前两天样本太少，不预测

	if (o.goalWord > 0 && o.net > 0) {
		const projected = Math.round((o.net / dayOfMonth) * daysInMonth);
		const rate = Math.min(999, Math.round((projected / o.goalWord) * 100));
		return `按当前节奏本月预计 +${fmtCount(projected)} 字，达标率 ${rate}%。`;
	}
	if (o.goalFile > 0 && o.files > 0) {
		const projected = Math.round((o.files / dayOfMonth) * daysInMonth);
		const rate = Math.min(999, Math.round((projected / o.goalFile) * 100));
		return `按当前节奏本月预计新增 ${projected} 篇，达标率 ${rate}%。`;
	}
	if (o.yoyBaseline !== undefined && o.yoyBaseline > 0 && o.net !== 0) {
		const diff = o.net - o.yoyBaseline;
		const pct = Math.round((diff / o.yoyBaseline) * 100);
		if (Math.abs(pct) < 5) {
			return `本月进度与过去 3 个月同期均值基本持平（净增 ${fmtCount(o.net)} 字）。`;
		}
		const dir = pct > 0 ? "快" : "慢";
		return `本月进度比过去 3 个月同期均值${dir} ${Math.abs(pct)}%（净增 ${fmtCount(o.net)} 字）。`;
	}
	return "";
}

/** 本周回顾摘要卡输入。 */
export interface WeeklyDigestOpts {
	/** 最近 7 天（含今天）的变更 */
	weekChanges: FileChange[];
	/** 上一周（8–14 天前）变更，用于周环比 */
	prevWeekChanges?: FileChange[];
	todayStr: string;
	/** 热点文档路径集合，命中的主文档加 🔥 */
	hotPaths?: Set<string>;
	onFileClick?: (path: string) => void;
	/** 合并 / 拆分 / 重组 徽章映射（路径 → 类型），用于文件行旁显示小徽章 */
	pathEvents?: Map<string, ChangelogEventType>;
}

/** 周报的一行（结构化，供 DOM 与 Markdown 两套渲染共用，避免两处重复维护） */
export interface DigestLine {
	icon: string;
	text: string;
	/** 关联文件路径（可多条，用于渲染徽章） */
	paths?: string[];
}

/**
 * 本周回顾的**数据模型**（纯模板规则，无 AI）：
 * 概览 → 周环比（对比上周）→ 主要文档 → 类型构成 → 写作节奏。
 * 单一真相源：`buildWeeklyDigest`(DOM 看板卡) 与 `buildWeeklyDigestMd`(存为笔记) 都基于它。
 */
export function buildWeeklyDigestModel(opts: WeeklyDigestOpts): DigestLine[] {
	const out: DigestLine[] = [];
	const line = (icon: string, text: string, paths?: string[]): void => {
		out.push({ icon, text, paths });
	};

	const net = sumNet(opts.weekChanges);
	const addedFiles = opts.weekChanges.filter((c) => c.status === "added").length;
	const editedFiles = new Set(
		opts.weekChanges.filter((c) => c.status === "modified").map((c) => c.path),
	).size;
	const edits = opts.weekChanges.length;
	if (!edits) {
		line("🌙", "本周还没有变更记录。周末写点什么都好。");
		return out;
	}
	line(
		"📊",
		`本周共 ${editedFiles} 个文档在改、${addedFiles} 篇新建、${edits} 处变更，净${
			net >= 0 ? "增" : "减"
		} ${fmtCount(Math.abs(net))} 字。`,
	);

	// 周环比（对比上周同期）
	if (opts.prevWeekChanges && opts.prevWeekChanges.length) {
		const prevNet = sumNet(opts.prevWeekChanges);
		if (prevNet !== 0) {
			const diff = Math.round(((net - prevNet) / Math.abs(prevNet)) * 100);
			if (Math.abs(diff) >= 10) {
				line(
					"🔁",
					`相较上周（净${prevNet >= 0 ? "+" : ""}${fmtCount(prevNet)} 字），${
						diff > 0 ? "更高产" : "略少产"
					}了 ${Math.abs(diff)}%。`,
				);
			} else {
				line(
					"🔁",
					`与上周节奏基本持平（上周净${prevNet >= 0 ? "+" : ""}${fmtCount(prevNet)} 字）。`,
				);
			}
		}
	}

	// 主要文档（按 |netWords| 取 Top2，命中热点加 🔥）
	const ranked = topEntries(absNetByPath(opts.weekChanges), 2);
	if (ranked.length) {
		const names = ranked
			.map(([p]) => {
				const nm = (p.split("/").pop() ?? p).replace(/\.md$/i, "");
				const fire = opts.hotPaths && opts.hotPaths.has(p) ? "🔥" : "";
				return `《${nm}》${fire}`;
			})
			.join("、");
		line(
			"🎯",
			`本周重头戏：${names}。`,
			ranked.map(([p]) => p),
		);
	}

	// 类型构成（启发式分类）
	const typeCount = classifyCount(opts.weekChanges);
	if (typeCount.size) {
		line(
			"🧭",
			`本周以${topEntries(typeCount, typeCount.size)
				.map(([k, v]) => `${k}${v}`)
				.join(" · ")}为主。`,
		);
	}

	// 写作节奏小结（纯规则，无 AI）：本周写作天数 + 最长连续空窗 + 对比上周净字数
	const activeDays = [
		...new Set(opts.weekChanges.map((c) => c.timestamp.slice(0, 10))),
	].sort();
	const writingDays = activeDays.length;
	// 最长空窗 = 相邻写作日之间的"中间空天数" 与 "距今天空窗" 的较大者
	let longestGap = 0;
	for (let i = 1; i < activeDays.length; i++) {
		const emptyBetween = daysAgo(activeDays[i - 1], activeDays[i]) - 1; // 中间没写的天数
		if (emptyBetween > longestGap) longestGap = emptyBetween;
	}
	if (activeDays.length && activeDays[activeDays.length - 1] !== opts.todayStr) {
		const emptyToToday = daysAgo(activeDays[activeDays.length - 1], opts.todayStr) - 1;
		if (emptyToToday > longestGap) longestGap = emptyToToday;
	}
	const gapText = writingDays <= 1 ? "未分散到多天" : `最长连续空窗 ${longestGap} 天`;
	line("📆", `写作节奏：本周动笔 ${writingDays} 天，${gapText}。`);

	if (opts.prevWeekChanges && opts.prevWeekChanges.length) {
		const prevNet = sumNet(opts.prevWeekChanges);
		const diff = net - prevNet;
		const sign = diff >= 0 ? "+" : "";
		line("⚖️", `对比上周净字数 ${sign}${fmtCount(diff)} 字（上周净${prevNet >= 0 ? "+" : ""}${fmtCount(prevNet)} 字）。`);
	}

	return out;
}

/** 周报（DOM 版，用于看板卡片） */
export function buildWeeklyDigest(opts: WeeklyDigestOpts): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-digest";
	for (const l of buildWeeklyDigestModel(opts)) {
		const el = wrap.createDiv({ cls: "vc-digest-line" });
		el.createSpan({ cls: "vc-digest-ico" }); setEmojiIcon(el.lastElementChild as HTMLElement, l.icon);
		el.createSpan({ cls: "vc-digest-txt", text: l.text });
		// 徽章挂在带文件路径的行（如「重头戏」）上，与旧实现一致
		for (const p of l.paths ?? []) prependBadge(el, p, opts.pathEvents);
	}
	return wrap;
}

/** 周报（Markdown 版，用于「存为笔记」） */
export function buildWeeklyDigestMd(opts: WeeklyDigestOpts, title: string): string {
	const lines = buildWeeklyDigestModel(opts);
	const body = lines.map((l) => `- ${l.icon} ${l.text}`).join("\n");
	return `# ${title}\n\n${body}\n\n> 由更好的仓库自动生成（纯规则，无 AI）。\n`;
}
