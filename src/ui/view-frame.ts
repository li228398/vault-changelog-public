/**
 * 视图布局骨架：「撑满内容区、只在内部滚」的**唯一**正确写法（2026-12-03）。
 *
 * 为什么需要它：
 * 以前每个视图自己写 `height: "100%"`。这个 100% 是相对 `.view-content` 的 content box 算的，
 * 而移动端 `.view-content` 上还有 `padding-bottom: var(--vc-bottom-safe)`（给原生浮动工具栏留位），
 * 于是「100% + 内层 flex:1」经常提前收口 —— 表现就是列表离底部很远就截断、或者底部被原生栏压住。
 * 这类问题每出现一次就要把十几个视图翻一遍（因为它只在某个视图的嵌套里错）。
 *
 * 规矩（三插件统一）：
 * 1. 视图根容器一律**不要**写 `height: 100%`，用 `fillViewFrame()`；
 * 2. 滚动的只能是内部列表容器（`flex: 1; min-height: 0; overflow-y: auto`）；
 * 3. 底部安全区只由 `.vc-owned-view > .view-content` 那条 CSS 负责，视图里**不许**再补 padding-bottom。
 */
export function fillViewFrame(el: HTMLElement): void {
	const s = el.style;
	s.display = "flex";
	s.flexDirection = "column";
	// 关键：flex:1 让这一层去填满父级剩余高度；min-height:0 允许它真正收缩，
	// 否则子元素撑高后父级只涨不缩，滚动容器就吃不到剩余空间。
	s.flex = "1 1 auto";
	s.minHeight = "0";
	s.width = "100%";
	s.overflow = "hidden";
}
