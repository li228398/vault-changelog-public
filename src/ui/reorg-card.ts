// 看板「重组 · 合并 · 拆分」卡片：列出手动/已确认事件，并提供
// 「手动标记」「自动检测」入口；自动检测出的「疑似」事件自带「确认 / 忽略」。

import { App } from "obsidian";
import { ChangelogEvent, EVENT_META, eventBadge } from "../events";
import { MarkEventModal } from "./mark-event-modal";

export interface ReorgCallbacks {
	onAdd: (ev: ChangelogEvent) => void;
	onDelete: (id: string) => void;
	onDetect: () => void;
	onConfirm: (ev: ChangelogEvent) => void;
	onIgnore: (ev: ChangelogEvent) => void;
}

export interface ReorgState {
	// null = 尚未检测；[] = 已检测但无结果；非空 = 疑似列表
	suspected: ChangelogEvent[] | null;
	detecting: boolean;
}

export function buildReorgCard(
	app: App,
	month: string,
	events: ChangelogEvent[],
	state: ReorgState,
	cbs: ReorgCallbacks,
): HTMLElement {
	const wrap = document.createElement("div");
	wrap.className = "vc-reorg";

	// 顶栏操作：手动标记 + 自动检测
	const head = wrap.createDiv({ cls: "vc-reorg-head" });
	const addBtn = head.createEl("button", {
		cls: "vc-card-action-btn",
		text: "+ 手动标记",
	});
	addBtn.addEventListener("click", () => {
		new MarkEventModal(app, month + "-01", cbs.onAdd).open();
	});
	const detectBtn = head.createEl("button", {
		cls: "vc-card-action-btn",
		text: "🔍 自动检测",
	});
	if (state.detecting) {
		detectBtn.disabled = true;
		detectBtn.textContent = "检测中…";
	} else {
		detectBtn.addEventListener("click", () => cbs.onDetect());
	}

	// 已记录事件（手动 + 自动已确认/已忽略）——按月过滤，忽略项不展示
	const monthEvents = events.filter(
		(e) => e.status !== "ignored" && e.date.slice(0, 7) === month,
	);
	const list = wrap.createDiv({ cls: "vc-reorg-list" });
	if (monthEvents.length === 0) {
		const empty = list.createDiv({ cls: "vc-reorg-empty" });
		empty.textContent = "本月暂无合并 / 拆分 / 重组记录";
	}
	for (const ev of monthEvents) {
		list.appendChild(buildEventRow(ev, cbs.onDelete));
	}

	// 疑似检测区
	const suspectSection = wrap.createDiv({ cls: "vc-reorg-suspected" });
	const tip = suspectSection.createDiv({ cls: "vc-reorg-suspect-tip" });
	if (state.detecting) {
		tip.textContent = "正在扫描 vault 内近期相似文档…";
	} else if (state.suspected === null) {
		tip.textContent = "点击「🔍 自动检测」可扫描近期疑似合并 / 拆分 / 重组。";
	} else {
		const suspectedThisMonth = state.suspected.filter(
			(e) => e.date.slice(0, 7) === month,
		);
		if (suspectedThisMonth.length === 0) {
			tip.textContent = "未检测到本月疑似合并 / 拆分 / 重组。";
		} else {
			tip.textContent = `检测到 ${suspectedThisMonth.length} 条疑似（仅供参考，确认后才会落标记）：`;
			for (const ev of suspectedThisMonth) {
				suspectSection.appendChild(buildSuspectRow(ev, cbs));
			}
		}
	}

	return wrap;
}

/** 已记录事件行：类型徽章 + 日期 + 涉及文件 + 删除。 */
function buildEventRow(ev: ChangelogEvent, onDelete: (id: string) => void): HTMLElement {
	const row = document.createElement("div");
	row.className = "vc-reorg-row";

	const meta = row.createDiv({ cls: "vc-reorg-meta" });
	const top = meta.createDiv({ cls: "vc-reorg-top" });
	top.appendChild(eventBadge(ev.type));
	const date = top.createSpan({ cls: "vc-reorg-date", text: ev.date });
	if (ev.source === "auto") {
		top.createSpan({ cls: "vc-reorg-tag", text: "自动" });
	}
	if (ev.note) {
		meta.createDiv({ cls: "vc-reorg-note", text: ev.note });
	} else {
		meta.createDiv({
			cls: "vc-reorg-note",
			text: EVENT_META[ev.type].label,
		});
	}
	const paths = meta.createDiv({ cls: "vc-reorg-paths" });
	for (const p of ev.paths) {
		paths.createSpan({ cls: "vc-reorg-path", text: p });
	}

	const del = row.createEl("button", { cls: "vc-reorg-del", text: "×" });
	del.setAttribute("aria-label", "删除该记录");
	del.addEventListener("click", () => onDelete(ev.id));
	return row;
}

/** 疑似事件行：类型徽章 + 说明 + 确认/忽略。绝不直接落标记。 */
function buildSuspectRow(
	ev: ChangelogEvent,
	cbs: ReorgCallbacks,
): HTMLElement {
	const row = document.createElement("div");
	row.className = "vc-reorg-row vc-reorg-suspect";

	const meta = row.createDiv({ cls: "vc-reorg-meta" });
	const top = meta.createDiv({ cls: "vc-reorg-top" });
	top.appendChild(eventBadge(ev.type));
	top.createSpan({ cls: "vc-reorg-date", text: ev.date });
	top.createSpan({ cls: "vc-reorg-suspect-flag", text: "疑似" });
	meta.createDiv({ cls: "vc-reorg-note", text: ev.note ?? EVENT_META[ev.type].label });
	const paths = meta.createDiv({ cls: "vc-reorg-paths" });
	for (const p of ev.paths) {
		paths.createSpan({ cls: "vc-reorg-path", text: p });
	}

	const actions = row.createDiv({ cls: "vc-reorg-suspect-actions" });
	const confirm = actions.createEl("button", {
		cls: "vc-reorg-confirm",
		text: "确认",
	});
	confirm.addEventListener("click", () => cbs.onConfirm(ev));
	const ignore = actions.createEl("button", {
		cls: "vc-reorg-ignore",
		text: "忽略",
	});
	ignore.addEventListener("click", () => cbs.onIgnore(ev));
	return row;
}
