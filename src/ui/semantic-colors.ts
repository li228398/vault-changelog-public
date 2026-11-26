// V9（2026-10-15）：语义色的**代码侧唯一源**。
//
// 背景：这批打磨发现同一个概念在不同位置用了不同颜色 ——
//   文件行状态条里「修改」是 var(--vc-sediment)（沉积黄），
//   而暂存视图的「修改 N」计数徽标却用了 var(--vc-clay)（红土，那是「删除」的色）。
//   两个都是「修改」，颜色却一个是黄一个是红，用户扫一眼分不清「改了几篇」和「删了几篇」。
//
// 约定（与 styles.css 的 :root 注释同源）：
//   增 added = 苔藓 moss ｜ 变/修改 modified = 沉积黄 sediment ｜ 减/删除 deleted = 红土 clay ｜ 净 net = 琥珀 amber
//
// 代码里要用到语义色时**引用这里的常量**，不要再写 `var(--vc-clay)` 这种字面量，
// 免得下次又出现「同一概念两个色」。样式侧仍可继续直接用 CSS 变量（CSS 无法 import 本文件）。

export const SEMANTIC_COLOR = {
    /** 增：苔藓绿 */
    added: "var(--vc-moss)",
    /** 变 / 修改：沉积黄（**不要**用 clay，clay 是删除色） */
    modified: "var(--vc-sediment)",
    /** 减 / 删除：红土 */
    deleted: "var(--vc-clay)",
    /** 净字数等中性强调：琥珀 */
    net: "var(--vc-amber)",
} as const;

export type SemanticKind = keyof typeof SEMANTIC_COLOR;
