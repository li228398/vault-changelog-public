/**
 * 字数范围分布图（横向条形图）
 *
 * 按字数区间统计 vault 中所有文件的分布。分桶口径与看板「仓库概况」中的
 * 字数分布卡片（BUCKETS）保持一致，便于两处直观对比。
 * 每行显示：区间名 + 横向进度条 + 文件数 + 百分比
 */

import { TFile } from "obsidian";

/** 字数区间定义 */
export interface WordRangeBucket {
	key: string; // 区间唯一键，用于筛选状态
	label: string; // 显示文本，如 "1 千 ~ 1 万"
	min: number; // 最小字数（含）
	max: number; // 最大字数（不含；Infinity 表示无上限）
	count: number; // 该区间文件数
	percent: number; // 占比百分比 (0-100)
}

/**
 * 统一字数分桶（与看板仓库概况卡片共用同一口径）。
 * 包含 0 字文件归入「<5k 字」档，使横条图与卡片完全对齐。
 */
export const WORD_BUCKETS: Omit<WordRangeBucket, "count" | "percent">[] = [
	{ key: "lt5k", label: "< 5k 字", min: 0, max: 5_000 },
	{ key: "5k10k", label: "5k ~ 1w 字", min: 5_000, max: 10_000 },
	{ key: "10k20k", label: "1w ~ 2w 字", min: 10_000, max: 20_000 },
	{ key: "20k50k", label: "2w ~ 5w 字", min: 20_000, max: 50_000 },
	{ key: "50k100k", label: "5w ~ 10w 字", min: 50_000, max: 100_000 },
	{ key: "gt100k", label: "10w 字以上", min: 100_000, max: Infinity },
];

/** 默认字数区间（= 统一分桶） */
const DEFAULT_BUCKETS = WORD_BUCKETS;

/** 区间对应的颜色（蓝→紫渐变，与仓库概况卡片配色统一） */
const BUCKET_COLORS = [
	// V9（2026-10-15）：色阶改走 CSS 令牌（值与原硬编码一致，视觉不变），
	// 定义在 styles.css 的 --vc-wr-1..6；换主题只需改一处。
	"var(--vc-wr-1)", // 蓝 - 小文件
	"var(--vc-wr-2)", // 蓝紫
	"var(--vc-wr-3)", // 紫
	"var(--vc-wr-4)", // 紫粉
	"var(--vc-wr-5)", // 粉
	"var(--vc-wr-6)", // 橙
];

/**
 * 从文件列表计算字数范围分布
 */
export function calcWordRangeDist(
	files: { path: string; words?: number }[],
): { buckets: WordRangeBucket[]; total: number; avgWords: number } {
	const buckets = DEFAULT_BUCKETS.map((b) => ({ ...b, count: 0, percent: 0 }));
	let totalWords = 0;
	let wordCounted = 0;

	for (const f of files) {
		const w = f.words ?? 0;
		totalWords += w;
		if (w > 0) wordCounted++;
		for (let i = 0; i < buckets.length; i++) {
			if (w >= buckets[i].min && w < buckets[i].max) {
				buckets[i].count++;
				break;
			}
		}
	}

	const total = files.length;
	const avgWords = wordCounted > 0 ? Math.round(totalWords / wordCounted) : 0;
	for (const b of buckets) b.percent = total > 0 ? (b.count / total) * 100 : 0;

	return { buckets, total, avgWords };
}

/**
 * 格式化数字（加逗号分隔）
 */
function fmt(n: number): string {
	return n.toLocaleString("zh-CN");
}

/**
 * 构建字数范围分布图的 DOM
 */
export function buildWordRangeDist(
	buckets: WordRangeBucket[],
	total: number,
	avgWords: number,
	onFileClick?: (path: string) => void,
): HTMLElement {
	const container = document.createElement("div");
	container.className = "vc-word-range-dist";

	const list = container.createDiv({ cls: "vc-wrd-list" });

	// 找最大 count 用于比例计算
	const maxCount = Math.max(...buckets.map((b) => b.count), 1);

	for (let i = 0; i < buckets.length; i++) {
		const b = buckets[i];
		if (b.count === 0 && i > 1) continue; // 跳过空的非首尾区间

		const row = list.createDiv({ cls: "vc-wrd-row" });

		// 左侧标签
		const label = row.createSpan({ cls: "vc-wrd-label", text: b.label });

		// 进度条容器
		const barWrap = row.createDiv({ cls: "vc-wrd-bar-wrap" });
		const pct = maxCount > 0 ? (b.count / maxCount) * 100 : 0;
		const bar = barWrap.createDiv({
			cls: "vc-wrd-bar",
			attr: { style: `width:${pct}%;background-color:${BUCKET_COLORS[i]}` },
		});

		// 右侧统计
		const stat = row.createSpan({ cls: "vc-wrd-stat" });
		stat.createSpan({ text: `${fmt(b.count)} 个` });
		stat.createSpan({ cls: "vc-wrd-pct", text: `${b.percent.toFixed(1)}%` });
	}

	// 底部汇总
	const summary = container.createDiv({ cls: "vc-wrd-summary" });
	summary.createSpan({ text: `共 ${fmt(total)} 个文件` });
	summary.createSpan({ text: " · " });
	summary.createSpan({ text: `平均 ${fmt(avgWords)} 字/篇` });

	return container;
}
