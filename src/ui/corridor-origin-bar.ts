// VC-28：从时光回廊的节点跳到月视图后，告诉用户「你为什么在这个月」，并给一条回路。
//
// 旧行为：点史记时间轴节点 / 徽章 → this.mode = "month" → doRender()，
// 月视图里没有任何来源痕迹，想回回廊只能自己再点分段按钮的「回廊」。
// 这条提示条只在本次跳转后的月视图出现，切模式 / 翻月 / 点今天就清掉，不落盘。
//
// 只依赖原生 DOM + 一个标签 + 两个回调，可在 jsdom 里真渲染验证「看得见、点得回」。

export function buildCorridorOriginBar(
	label: string,
	onBack: () => void,
	onClose: () => void,
): HTMLElement {
	const bar = document.createElement("div");
	bar.className = "vc-corridor-origin";
	bar.setAttribute("role", "status");

	const mark = document.createElement("span");
	mark.className = "vc-corridor-origin-mark";
	mark.textContent = "↩";
	mark.setAttribute("aria-hidden", "true");
	bar.appendChild(mark);

	const text = document.createElement("span");
	text.className = "vc-corridor-origin-text";
	text.textContent = "来自时光回廊 · " + (label || "某个节点");
	bar.appendChild(text);

	const back = document.createElement("button");
	back.className = "vc-corridor-origin-btn";
	back.type = "button";
	back.textContent = "回到回廊";
	back.setAttribute("title", "回到时光回廊继续看其它节点");
	back.addEventListener("click", onBack);
	bar.appendChild(back);

	const close = document.createElement("button");
	close.className = "vc-corridor-origin-close";
	close.type = "button";
	close.textContent = "✕";
	close.setAttribute("aria-label", "关闭这条来源提示");
	close.setAttribute("title", "关闭来源提示");
	close.addEventListener("click", onClose);
	bar.appendChild(close);

	return bar;
}
