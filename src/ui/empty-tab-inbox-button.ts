/**
 * 原生空白标签页注入「新建收件箱笔记」按钮。
 *
 * 设计要点（避坑）：
 *  - 只「新增」一个按钮，**绝不修改**原生「新建笔记」按钮（用户硬性约束）。
 *  - 复用已有的 `createInCaptureBox`：在新标签打开 收件箱/<YYYY>/<YYMMDD>.md，
 *    原空白标签页保持空态（仍显示本按钮），符合「新建」语义。
 *  - 用 MutationObserver 监听 `.empty-state` 出现再注入，rAF 合并避免高频扫描。
 *  - 每个空态用 `data-vc-inbox-btn` 标记，已注入的跳过，杜绝重复按钮。
 *  - 多个空标签页各自注入一个（每个空 leaf 都有自己的 `.empty-state`）。
 *  - 设置关闭时主动移除已注入的按钮，回到纯原生行为。
 *  - 卸载时断开 observer，避免泄漏 / 跨 reload 重复监听。
 *
 * 注意：目标选择器是 `.workspace .view-content .empty-state`（即「无文件打开」的空态，
 * 原生按钮文案为「新建笔记 / Create new note」）。若某 Obsidian 版本把新标签渲染成
 * 另一种 welcome 视图（不含 `.empty-state`），按钮不会显示——此时需调整选择器。
 */

import type VaultChangelog from "../main";
import { createInCaptureBox, ensureCaptureSettings } from "../capture-inbox";

const MARK = "data-vc-inbox-btn";

/** 重新对账：按当前设置，决定注入按钮还是清理已注入的按钮。 */
export function reconcileEmptyTabButtons(plugin: VaultChangelog): void {
	const cfg = ensureCaptureSettings(plugin.settings);
	const enabled = cfg.showInboxButtonOnEmptyTab !== false;

	if (!enabled) {
		// 关闭：移除全部已注入按钮，回到纯原生空态
		document
			.querySelectorAll<HTMLElement>(`[${MARK}]`)
			.forEach((b) => b.remove());
		return;
	}

	const contents = document.querySelectorAll<HTMLElement>(
		".workspace .view-content",
	);
	contents.forEach((vc) => {
		const empty = vc.querySelector<HTMLElement>(".empty-state");
		if (!empty) return;
		// 已注入过则跳过（防重复）
		if (empty.querySelector(`[${MARK}]`)) return;

		const container =
			empty.querySelector<HTMLElement>(".empty-state-container") ?? empty;

		const btn = document.createElement("button");
		btn.className = "empty-state-action vc-inbox-act";
		btn.setAttribute(MARK, "1");
		btn.textContent = "新建收件箱笔记";
		btn.addEventListener("click", (ev) => {
			ev.preventDefault();
			void createInCaptureBox(plugin);
		});

		container.appendChild(btn);
	});
}

/** 注册原生空白标签页的「新建收件箱笔记」按钮。 */
export function registerEmptyTabInboxButton(plugin: VaultChangelog): void {
	let scheduled = false;
	const schedule = (): void => {
		if (scheduled) return;
		scheduled = true;
		requestAnimationFrame(() => {
			scheduled = false;
			reconcileEmptyTabButtons(plugin);
		});
	};

	// 只在「新增节点里出现 .empty-state」时才触发，避免编辑时高频全量扫描
	const observer = new MutationObserver((muts) => {
		for (const m of muts) {
			for (const n of m.addedNodes) {
				if (
					n instanceof HTMLElement &&
					(n.classList.contains("empty-state") ||
						n.querySelector?.(".empty-state"))
				) {
					schedule();
					return;
				}
			}
		}
	});
	observer.observe(document.body, { childList: true, subtree: true });
	plugin.register(() => observer.disconnect());

	// 初始注入（onload 时 workspace 可能已就绪）+ 布局变化后重新对账
	plugin.app.workspace.onLayoutReady(schedule);
	plugin.registerEvent(
		plugin.app.workspace.on("layout-change", () => schedule()),
	);
	schedule();
}
