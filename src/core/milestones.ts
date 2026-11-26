// 时光回廊 · 里程碑：把编年史账本里的原子事实，折算成人看得懂的「成长节点」。
//
// 设计取向：
//  - 纯函数、确定性（规则引擎，无 AI、无随机），同样的账本永远得到同样的徽章。
//  - 只读账本，绝不去碰 frontmatter 私有字段。
//  - 未达成的徽章也要给出来（带进度或达成条件），这样它才是「目标」而不是「缺失」。

import type { ChronicleKind, ChronicleRecord } from "./chronicle";

export interface Milestone {
	id: string;
	icon: string;
	title: string;
	/** 已达成：一句事实描述；未达成：达成条件或当前进度。 */
	text: string;
	/** 达成时间（epoch ms）。null 表示尚未达成。 */
	at: number | null;
	/** 右上角小字，如「第 137 篇」「连续 9 天」。 */
	tag?: string;
}

function dayKey(t: number): string {
	const d = new Date(t);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** YYYY-MM-DD → UTC 零点毫秒。用 UTC 做日差比较，避开夏令时导致的 23/25 小时。 */
function dayNum(key: string): number {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
	if (!m) return 0;
	return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/** 文件名（去掉目录与扩展名），仅用于徽章文案，不落任何账本。 */
function basename(p?: string): string {
	if (!p) return "";
	const name = p.split("/").pop() || p;
	return name.replace(/\.[^.]+$/, "");
}

function bucketOfHour(h: number): string {
	if (h < 6) return "深夜";
	if (h < 12) return "清晨";
	if (h < 18) return "午后";
	return "晚上";
}

interface Streak {
	days: number;
	endKey: string;
}

/** 最长连续活跃：账本里有记录的「连续自然日」最长段。 */
export function longestStreak(recs: ChronicleRecord[]): Streak {
	const days = Array.from(new Set(recs.map((r) => dayKey(r.t)))).sort();
	if (!days.length) return { days: 0, endKey: "" };
	let best = 1;
	let cur = 1;
	let bestEnd = days[0];
	for (let i = 1; i < days.length; i++) {
		if (dayNum(days[i]) - dayNum(days[i - 1]) === 86400000) cur++;
		else cur = 1;
		if (cur > best) {
			best = cur;
			bestEnd = days[i];
		}
	}
	return { days: best, endKey: bestEnd };
}

/** 最活跃的一天：当天记录条数最多的日期。 */
export function busiestDay(recs: ChronicleRecord[]): { key: string; count: number } {
	const byDay = new Map<string, number>();
	for (const r of recs) {
		const k = dayKey(r.t);
		byDay.set(k, (byDay.get(k) ?? 0) + 1);
	}
	let key = "";
	let count = 0;
	for (const [k, v] of byDay) {
		if (v > count) {
			count = v;
			key = k;
		}
	}
	return { key, count };
}

/**
 * 计算全部里程碑。已达成在前（按达成时间升序，讲得出先后顺序），未达成在后。
 */
export function computeMilestones(recs: ChronicleRecord[]): Milestone[] {
	const sorted = recs.slice().sort((a, b) => a.t - b.t);
	const firstOf = (k: ChronicleKind): ChronicleRecord | undefined =>
		sorted.find((r) => r.k === k);
	const firstOfAny = (ks: ChronicleKind[]): ChronicleRecord | undefined =>
		sorted.find((r) => ks.includes(r.k));
	const listOf = (k: ChronicleKind): ChronicleRecord[] => sorted.filter((r) => r.k === k);

	const out: Milestone[] = [];

	// ── 第一次类 ──────────────────────────────────────────────
	const seed = firstOf("file.new");
	out.push(
		seed
			? {
					id: "seed",
					icon: "🌱",
					title: "第一颗种子",
					text: `《${basename(seed.p)}》成为账本里的第一篇新建笔记`,
					at: seed.t,
				}
			: {
					id: "seed",
					icon: "🌱",
					title: "第一颗种子",
					text: "新建第一篇笔记时点亮",
					at: null,
				},
	);

	const read = firstOf("read.set");
	out.push(
		read
			? {
					id: "first-read",
					icon: "📖",
					title: "翻开第一页",
					text: `《${basename(read.p)}》的状态第一次发生变化：${read.r ?? "未读"} → ${read.v ?? ""}`,
					at: read.t,
				}
			: {
					id: "first-read",
					icon: "📖",
					title: "翻开第一页",
					text: "第一次改变某篇笔记的阅读状态时点亮",
					at: null,
				},
	);

	const tidy = firstOfAny(["op.bulk", "op.replace"]);
	out.push(
		tidy
			? {
					id: "first-tidy",
					icon: "🧹",
					title: "第一次批量整理",
					text: `一次操作改动了 ${tidy.n ?? 0} 篇笔记`,
					at: tidy.t,
				}
			: {
					id: "first-tidy",
					icon: "🧹",
					title: "第一次批量整理",
					text: "执行批量属性或批量替换后点亮",
					at: null,
				},
	);

	const reorg = firstOf("op.reorg");
	out.push(
		reorg
			? {
					id: "first-reorg",
					icon: "🔀",
					title: "第一次重组",
					text: `把 ${reorg.n ?? 0} 篇笔记连到了一起`,
					at: reorg.t,
				}
			: {
					id: "first-reorg",
					icon: "🔀",
					title: "第一次重组",
					text: "执行一次笔记重组后点亮",
					at: null,
				},
	);

	// ── 累计类 ────────────────────────────────────────────────
	const created = listOf("file.new");
	const milestones100 = created[99];
	out.push(
		milestones100
			? {
					id: "notes-100",
					icon: "🏛️",
					title: "百篇筑基",
					text: `第 100 篇新建笔记是《${basename(milestones100.p)}》`,
					at: milestones100.t,
					tag: `已新建 ${created.length} 篇`,
				}
			: {
					id: "notes-100",
					icon: "🏛️",
					title: "百篇筑基",
					text: "累计新建 100 篇笔记时点亮",
					at: null,
					tag: `${created.length} / 100`,
				},
	);

	// ── 习惯类 ────────────────────────────────────────────────
	const streak = longestStreak(sorted);
	out.push(
		streak.days >= 2
			? {
					id: "streak",
					icon: "🔥",
					title: "最长连击",
					text: `连续 ${streak.days} 天都有动过仓库，结束于 ${streak.endKey}`,
					at: dayNum(streak.endKey),
					tag: `连续 ${streak.days} 天`,
				}
			: {
					id: "streak",
					icon: "🔥",
					title: "最长连击",
					text: "连续两天都有读写记录时点亮",
					at: null,
					tag: streak.days ? "连续 1 天" : "尚无记录",
				},
	);

	const busy = busiestDay(sorted);
	out.push(
		busy.count > 0
			? {
					id: "busiest",
					icon: "⚡",
					title: "最活跃的一天",
					text: `${busy.key} 这天，账本里留下了 ${busy.count} 条记录`,
					at: dayNum(busy.key),
					tag: `${busy.count} 条`,
				}
			: {
					id: "busiest",
					icon: "⚡",
					title: "最活跃的一天",
					text: "有任意一天的记录后点亮",
					at: null,
				},
	);

	// 写作时段：样本太少（<10 条编辑记录）时不下结论，避免"数据不够也要给个说法"。
	const edits = listOf("act.edit").filter((r) => typeof r.h === "number");
	if (edits.length >= 10) {
		const byBucket = new Map<string, number>();
		for (const r of edits) {
			const b = bucketOfHour(r.h as number);
			byBucket.set(b, (byBucket.get(b) ?? 0) + 1);
		}
		let top = "";
		let topN = 0;
		for (const [b, n] of byBucket) {
			if (n > topN) {
				topN = n;
				top = b;
			}
		}
		const pct = Math.round((topN / edits.length) * 100);
		out.push({
			id: "hours",
			icon: "🕰️",
			title: "写作时段",
			text: `你最常在${top}动笔，占全部编辑活跃记录的 ${pct}%`,
			at: edits[edits.length - 1].t,
			tag: `${top} ${pct}%`,
		});
	} else {
		out.push({
			id: "hours",
			icon: "🕰️",
			title: "写作时段",
			text: "再积累一些编辑记录，就能看出你惯常的写作时段",
			at: null,
			tag: `${edits.length} / 10`,
		});
	}

	// ── 陪伴时长 ──────────────────────────────────────────────
	const months = new Set(sorted.map((r) => dayKey(r.t).slice(0, 7)));
	out.push({
		id: "months",
		icon: "🗓️",
		title: "陪伴时长",
		text: months.size
			? `账本已经陪你走过了 ${months.size} 个月`
			: "账本还没有任何记录",
		at: months.size ? sorted[sorted.length - 1].t : null,
		tag: `${months.size} 个月`,
	});

	// 已达成在前（按达成时间升序，读起来有先后），未达成在后
	return out.sort((a, b) => {
		if (a.at === null && b.at === null) return 0;
		if (a.at === null) return 1;
		if (b.at === null) return -1;
		return a.at - b.at;
	});
}

/**
 * VC-28：把徽章分成「已点亮 / 待点亮」两组。
 * 旧视图混在一个 grid 里只靠 opacity 区分，快速滑动读不出状态；
 * 分组后视图能给每组一个带数量的文字标题（非颜色线索）。
 */
export function groupMilestones(list: Milestone[]): { done: Milestone[]; locked: Milestone[] } {
	const done: Milestone[] = [];
	const locked: Milestone[] = [];
	for (const m of list) (m.at === null ? locked : done).push(m);
	return { done, locked };
}
