// 块操作「首次引导」（报告 §10#1）：开启后第一次进编辑器给**一次**浮动提示，
// 看过就记标志、永不再出现 —— 不每次刷屏。
//
// 为什么必须记住"看过"：这是一个**默认关**的新功能，用户开它的时候本来就不知道
// 手柄长什么样；但每次打开笔记都弹一遍就成了骚扰。所以只给一次，并且给一个明确的
// "知道了"出口（读屏用户也需要有个按钮可点，不能靠点空白消失）。

import type VaultChangelog from "../main";

const CLS = "vc-bguide";

let openEl: HTMLElement | null = null;

/** 关掉引导并记"看过"（幂等）。 */
export async function dismissBlockGuide(plugin: VaultChangelog): Promise<void> {
	if (openEl) {
		openEl.remove();
		openEl = null;
	}
	if (plugin.settings.blockOpsGuideSeen === true) return;
	plugin.settings.blockOpsGuideSeen = true;
	await plugin.saveSettings();
}

/** 设置页的「再看一次引导」：只复位标志，下次进编辑器就会再弹一次。 */
export async function resetBlockGuide(plugin: VaultChangelog): Promise<void> {
	plugin.settings.blockOpsGuideSeen = false;
	await plugin.saveSettings();
}

/**
 * 该不该弹：**开启 && 没看过 && 现在没弹**。
 * 触发点由宿主决定（进编辑器 / 刚在设置里打开开关）。
 */
export function maybeShowBlockGuide(plugin: VaultChangelog): void {
	if (plugin.settings.blockOpsEnabled !== true) return;
	if (plugin.settings.blockOpsGuideSeen === true) return;
	if (openEl) return;
	show(plugin);
}

function show(plugin: VaultChangelog): void {
	const el = document.body.createDiv({ cls: CLS });
	el.setAttribute("role", "status");
	el.setAttribute("aria-live", "polite");

	const text = el.createDiv({ cls: `${CLS}-text` });
	text.setText(
		"块操作已开启 —— 鼠标悬停在某一行行首会出现手柄；移动端轻按段落行首的手柄（按下再松开）。" +
			"也可以用命令面板里的「块操作 · 当前块…」；想直接改某段正文，用「块编辑 · 当前块…」或动作条里的「编辑块内容」。",
	);

	const ok = el.createEl("button", { cls: `${CLS}-ok`, text: "知道了" });
	ok.setAttribute("type", "button");
	ok.addEventListener("click", (ev: MouseEvent) => {
		ev.preventDefault();
		ev.stopPropagation();
		void dismissBlockGuide(plugin);
	});

	const close = el.createEl("button", { cls: `${CLS}-close` });
	close.setAttribute("type", "button");
	close.setAttribute("aria-label", "关闭");
	close.setText("✕");
	close.addEventListener("click", (ev: MouseEvent) => {
		ev.preventDefault();
		ev.stopPropagation();
		void dismissBlockGuide(plugin);
	});

	openEl = el;
}

/** 仅供测试：当前是否正显示。 */
export function isBlockGuideOpen(): boolean {
	return openEl !== null;
}
