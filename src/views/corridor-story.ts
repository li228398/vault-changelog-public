// 时光回廊 · 史记三件套的**渲染层**（数据在 core/chronicle-story.ts）。
//
// 为什么拆出来：calendar-view.ts 已经 700+ 行，再把三块叙事 UI 塞进去会彻底读不动；
// 而这三块只依赖「纯数据 + 一个跳转回调」，是典型的可独立测试片段。
//
// 与既有回廊的视觉关系：回廊原来只有"徽章墙"（里程碑）。三块新面板排在徽章墙**之前**，
// 因为它们的阅读顺序是「先看这一年发生了什么 → 再看具体成就」——
// 用户原话：「把编年史从日志变成史记……一年只有 8 个点，但你记得住」。

import type { Beat, Concentration, Freshness } from "../core/chronicle-story";

/** 点时间轴 / 清单里的节点时跳回日历。 */
export interface StoryJump {
	dayKey?: string;
	monthKey?: string;
	/** VC-28：来源条显示「从哪个节点跳来」，不落盘。 */
	label?: string;
}

const KIND_LABEL: Record<Beat["kind"], string> = {
	burst: "爆发周",
	silent: "沉默月",
	bigday: "大改日",
};

function el(tag: string, cls: string, text?: string): HTMLElement {
	const e = document.createElement(tag);
	e.className = cls;
	if (text !== undefined) e.textContent = text;
	return e;
}

/** 渲染三块面板（时间轴 / 集中度 / 休眠带）。数据为空时自行降级为空态。 */
export function renderStoryPanels(
	host: HTMLElement,
	data: { beats: Beat[]; concentration: Concentration; freshness: Freshness },
	onJump: (jump: StoryJump) => void,
): void {
	renderTimeline(host, data.beats, onJump);
	renderConcentration(host, data.concentration);
	renderFreshness(host, data.freshness);
}

// ── ① 史记时间轴 ─────────────────────────────────────────────

function renderTimeline(host: HTMLElement, beats: Beat[], onJump: (j: StoryJump) => void): void {
	const block = el("div", "vc-story-block");
	const head = el("div", "vc-story-head");
	head.appendChild(el("span", "vc-story-step", "①"));
	head.appendChild(el("span", "vc-story-title", "史记 · 值得记住的节点"));
	head.appendChild(
		el("span", "vc-story-sub", beats.length ? `一年挑 ${beats.length} 个` : "还没攒够"),
	);
	block.appendChild(head);

	if (!beats.length) {
		block.appendChild(el("div", "vc-story-empty", "等账本攒满几周，这里会挑出第一个值得记住的日子。"));
		host.appendChild(block);
		return;
	}

	// 轴：按时间比例定位。首末跨度可能很大（跨年），用等比即可 —— 用户读的是"哪个月密集"。
	const axis = el("div", "vc-story-axis");
	axis.appendChild(el("div", "vc-story-axis-line"));
	const first = beats[0].at;
	const last = beats[beats.length - 1].at;
	const span = Math.max(1, last - first);
	for (const b of beats) {
		const pct = last === first ? 50 : ((b.at - first) / span) * 100;
		// VC-28：轴点原来只是 span + cursor:help，看着能点却点不动。
		// 用 div[role=button] 而非原生 button —— Obsidian 给 button 写死 30px 高，会把 12px 圆点撑变形。
		const dot = el("div", `vc-story-dot is-${b.kind}`);
		dot.style.left = `${Math.max(0, Math.min(100, pct))}%`;
		dot.title = `${b.label} · ${KIND_LABEL[b.kind]}\n${b.sentence}\n点击查看这个月的变动日历`;
		dot.setAttribute("role", "button");
		dot.setAttribute("tabindex", "0");
		dot.setAttribute("aria-label", `查看 ${b.label} ${KIND_LABEL[b.kind]}：${b.sentence}`);
		const jump: StoryJump = { dayKey: b.dayKey, monthKey: b.monthKey, label: `${KIND_LABEL[b.kind]} ${b.label}` };
		dot.addEventListener("click", () => onJump(jump));
		dot.addEventListener("keydown", (ev: KeyboardEvent) => {
			if (ev.key === "Enter" || ev.key === " " || ev.key === "Spacebar") {
				ev.preventDefault();
				onJump(jump);
			}
		});
		axis.appendChild(dot);
	}
	block.appendChild(axis);

	const list = el("div", "vc-story-list");
	for (const b of beats) {
		const row = document.createElement("button");
		row.type = "button";
		row.className = `vc-story-item is-${b.kind}`;
		row.appendChild(el("span", "vc-story-date", b.label));
		row.appendChild(el("span", `vc-story-kind is-${b.kind}`, KIND_LABEL[b.kind]));
		row.appendChild(el("span", "vc-story-say", b.sentence));
		row.title = `在变动日历里看这段（${b.label}）`;
		row.addEventListener("click", () =>
			onJump({ dayKey: b.dayKey, monthKey: b.monthKey, label: `${KIND_LABEL[b.kind]} ${b.label}` }));
		list.appendChild(row);
	}
	block.appendChild(list);
	host.appendChild(block);
}

// ── ② 改动集中度 ─────────────────────────────────────────────

function renderConcentration(host: HTMLElement, c: Concentration): void {
	const block = el("div", "vc-story-block");
	const head = el("div", "vc-story-head");
	head.appendChild(el("span", "vc-story-step", "②"));
	head.appendChild(el("span", "vc-story-title", "改动集中度"));
	head.appendChild(el("span", "vc-story-sub", `按编辑活跃计 · 前 ${c.topPct}%`));
	block.appendChild(head);

	if (!c.totalFiles) {
		block.appendChild(el("div", "vc-story-empty", "还没有能统计改动的文件。"));
		host.appendChild(block);
		return;
	}

	const pct = Math.round(c.topShare * 100);
	const big = el("div", "vc-story-bigrow");
	big.appendChild(el("span", `vc-story-big${c.concentrated ? " is-hot" : ""}`, `${pct}%`));
	const meta = el("div", "vc-story-bigmeta");
	meta.appendChild(el("div", "vc-story-bigline", `前 ${c.topPct}% 的文件（${c.topFiles} 篇）贡献的改动`));
	meta.appendChild(
		el(
			"div",
			"vc-story-bigline is-dim",
			`其余 ${c.totalFiles - c.topFiles} 篇分担 ${100 - pct}%`,
		),
	);
	big.appendChild(meta);
	block.appendChild(big);

	const bar = el("div", "vc-story-bar");
	bar.title = `前 ${c.topPct}% 占 ${pct}%`;
	const top = el("div", "vc-story-bar-top");
	top.style.width = `${Math.max(2, pct)}%`;
	bar.appendChild(top);
	block.appendChild(bar);

	block.appendChild(el("div", "vc-story-say", c.sentence));
	host.appendChild(block);
}

// ── ③ 新鲜度 / 休眠带 ────────────────────────────────────────

function renderFreshness(host: HTMLElement, f: Freshness): void {
	const block = el("div", "vc-story-block");
	const head = el("div", "vc-story-head");
	head.appendChild(el("span", "vc-story-step", "③"));
	head.appendChild(el("span", "vc-story-title", "库在变新鲜还是变旧"));
	// 图例放标题右侧：三色块各一行会重复 6 次，太吵
	const legend = el("span", "vc-story-legend");
	for (const [cls, label] of [
		["is-fresh", "新料"],
		["is-revisit", "回访"],
		["is-dormant", "休眠"],
	] as const) {
		const item = el("span", "vc-story-legend-item");
		item.appendChild(el("i", `vc-story-swatch ${cls}`));
		item.appendChild(document.createTextNode(label));
		legend.appendChild(item);
	}
	head.appendChild(legend);
	block.appendChild(head);

	if (!f.months.length) {
		block.appendChild(el("div", "vc-story-empty", "账本里还没有带文件的记录。"));
		host.appendChild(block);
		return;
	}

	const wrap = el("div", "vc-story-fresh");
	for (const m of f.months) {
		const row = el("div", "vc-fresh-row");
		row.appendChild(el("span", "vc-fresh-month", m.key.slice(5)));
		const bar = el("div", "vc-fresh-bar");
		bar.title = `${m.key}：新料 ${m.fresh} · 回访 ${m.revisit} · 休眠 ${m.dormant}`;
		const total = Math.max(1, m.total);
		for (const [cls, n] of [
			["is-fresh", m.fresh],
			["is-revisit", m.revisit],
			["is-dormant", m.dormant],
		] as const) {
			const seg = el("i", `vc-fresh-seg ${cls}`);
			seg.style.width = `${(n / total) * 100}%`;
			bar.appendChild(seg);
		}
		row.appendChild(bar);
		row.appendChild(
			el("span", "vc-fresh-num", `新 ${m.fresh} · 回 ${m.revisit} · 眠 ${m.dormant}`),
		);
		wrap.appendChild(row);
	}
	block.appendChild(wrap);
	block.appendChild(el("div", `vc-story-say${f.trend === "thicker" ? " is-warn" : ""}`, f.sentence));
	host.appendChild(block);
}


