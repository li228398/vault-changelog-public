// VC-28：时光回廊的「里程碑徽章墙」渲染层（2026-11-13）。
//
// 为什么从 calendar-view.ts 拆出来：旧版把已达成 / 未达成徽章混在一个 grid 里，
// 只靠 `opacity: 0.62` + 左边框颜色区分状态 —— 快速滑动时读不出「哪些已经拿到」，
// 这正是用户在高级搜索按文件聚合时反馈过的同一类问题（没有非颜色线索）。
// 现在拆成「已点亮 / 待点亮」两组，每组给文字标题 + 数量 + 状态角标；
// 已点亮卡还能点回它发生的那个月，与史记时间轴共用同一条跳转回路。
//
// 只依赖原生 DOM + 纯数据 + 一个跳转回调，可在 jsdom 里真渲染验证。

import { groupMilestones, type Milestone } from "../core/milestones";

export function renderCorridorBadgeWall(
	host: HTMLElement,
	milestones: Milestone[],
	onJump: (at: number, label: string) => void,
): void {
	const { done, locked } = groupMilestones(milestones);
	const sections = [
		{
			label: "已点亮",
			hint: "已经发生的成长节点，点卡片可回到那个月",
			items: done,
			isLocked: false,
		},
		{
			label: "待点亮",
			hint: "还没达成，文字里写了条件",
			items: locked,
			isLocked: true,
		},
	];

	for (const s of sections) {
		if (!s.items.length) continue;

		const gh = document.createElement("div");
		gh.className = "vc-corridor-grouphead" + (s.isLocked ? " is-locked" : "");
		const mark = document.createElement("span");
		mark.className = "vc-corridor-groupmark";
		mark.textContent = s.isLocked ? "○" : "●";
		mark.setAttribute("aria-hidden", "true");
		gh.appendChild(mark);
		const groupLabel = document.createElement("span");
		groupLabel.className = "vc-corridor-grouplabel";
		groupLabel.textContent = s.label + " " + s.items.length + " 枚";
		gh.appendChild(groupLabel);
		const hint = document.createElement("span");
		hint.className = "vc-corridor-grouphint";
		hint.textContent = s.hint;
		gh.appendChild(hint);
		host.appendChild(gh);

		const grid = document.createElement("div");
		grid.className = "vc-corridor-grid";
		host.appendChild(grid);
		for (const m of s.items) buildBadge(grid, m, s.isLocked, onJump);
	}
}

function buildBadge(
	grid: HTMLElement,
	m: Milestone,
	isLocked: boolean,
	onJump: (at: number, label: string) => void,
): void {
	const card = document.createElement("div");
	card.className = "vc-corridor-badge" + (isLocked ? " is-locked" : "");

	const head = document.createElement("div");
	head.className = "vc-corridor-badge-head";
	const ico = document.createElement("span");
	ico.className = "vc-corridor-badge-icon";
	ico.textContent = m.icon;
	head.appendChild(ico);
	const title = document.createElement("span");
	title.className = "vc-corridor-badge-title";
	title.textContent = m.title;
	head.appendChild(title);
	const state = document.createElement("span");
	state.className = "vc-corridor-badge-state" + (isLocked ? " is-locked" : "");
	state.textContent = isLocked ? "待点亮" : "已点亮";
	head.appendChild(state);
	card.appendChild(head);

	const text = document.createElement("div");
	text.className = "vc-corridor-badge-text";
	text.textContent = m.text;
	card.appendChild(text);

	const dateStr = m.at ? new Date(m.at).toLocaleDateString() : "";
	const foot = document.createElement("div");
	foot.className = "vc-corridor-badge-foot";
	foot.textContent = m.at && m.tag ? dateStr + " · " + m.tag : dateStr || m.tag || "";
	card.appendChild(foot);

	// 未点亮卡不设 role/tabindex：它不是按钮，不能把键盘焦点骗进去。
	// 已点亮卡用 div[role=button] 而非原生 button —— Obsidian 给所有 button 写死 30px 高，
	// 多行徽章会被压扁（规范 §9 的平台陷阱）。
	if (!isLocked && m.at !== null) {
		card.classList.add("is-jumpable");
		card.setAttribute("role", "button");
		card.setAttribute("tabindex", "0");
		card.setAttribute("aria-label", "回到「" + m.title + "」发生的月份");
		card.title = "在变动日历里看「" + m.title + "」发生的月份";
		const go = (): void => onJump(m.at as number, "徽章「" + m.title + "」");
		card.addEventListener("click", go);
		card.addEventListener("keydown", (ev: KeyboardEvent) => {
			if (ev.key === "Enter" || ev.key === " " || ev.key === "Spacebar") {
				ev.preventDefault();
				go();
			}
		});
	}

	grid.appendChild(card);
}
