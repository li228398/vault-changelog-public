// 全局「展开全部 / 折叠全部」的**固定语义**按钮对（2026-12-03 用户裁决）。
//
// 背景：以前为了省空间把两颗收敛成一颗，靠"当前状态"决定点下去是展开还是折叠 ——
// 用户实测反馈「点展开也能折叠，不符合图标含义」「有时候点了没反应」。
// 一颗按钮两种语义，用户永远猜不到点下去会发生什么，图标也就失去意义。
//
// 现在的规矩（三插件统一）：
//   1. **两颗独立**，图标/文案/动作永远固定：向外箭头=展开，向内箭头=折叠；
//   2. 当前没意义的那一颗**置灰禁用**（`disabled`），而不是换语义或者静默无反应；
//   3. 两颗都必须带 title（手机没有 hover，纯图标靠 aria-label 说明）。
//
// 视图只需提供「现在能不能展开 / 能不能折叠」两个布尔，不要自己写图标与条件。

import { ICON_COLLAPSE_ALL, ICON_EXPAND_ALL } from "./icon-button";
import type { ViewHeaderButtonSpec } from "./view-header";

export interface ExpandCollapseSpec {
	/** 现在有折叠项可展开吗（全展开时为 false → 「展开全部」置灰）。 */
	canExpand: boolean;
	/** 现在有展开项可折叠吗（全折叠时为 false → 「折叠全部」置灰）。 */
	canCollapse: boolean;
	onExpand: () => void;
	onCollapse: () => void;
	/** 悬停说明，可各自覆盖（例如「展开到值级，不展开文件」）。 */
	expandTitle?: string;
	collapseTitle?: string;
	/** data-* 前缀，默认 `expand-collapse`；测试用它定位。 */
	datasetKey?: string;
}

/** 生成一对固定语义的头部图标按钮（直接 spread 进 `buttons: [...]`）。 */
export function expandCollapseButtons(spec: ExpandCollapseSpec): ViewHeaderButtonSpec[] {
	const key = spec.datasetKey ?? "expand-collapse";
	return [
		{
			icon: ICON_EXPAND_ALL,
			title: spec.expandTitle ?? "展开全部",
			disabled: !spec.canExpand,
			dataset: { vcHead: `${key}-expand` },
			onClick: spec.onExpand,
		},
		{
			icon: ICON_COLLAPSE_ALL,
			title: spec.collapseTitle ?? "折叠全部",
			disabled: !spec.canCollapse,
			dataset: { vcHead: `${key}-collapse` },
			onClick: spec.onCollapse,
		},
	];
}
