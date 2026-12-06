// 视图展示元数据（功能菜单从这里自动派生，不引入任何视图类，便于单测与解耦）。
// 注意：type 字符串必须与各 view 文件中的 *_VIEW_TYPE 常量保持一致。
export type ViewSide = "main" | "left" | "right";

/** 视图按用途分三组（追踪 / 阅读 / 整理）：功能菜单据此出 Tab，不再按展示位置分。 */
export type ViewGroup = "首页" | "追踪" | "阅读" | "整理";

export interface ViewMeta {
	/** 与 registerView 使用的 type 一致。 */
	type: string;
	/** 菜单显示名。 */
	name: string;
	/** Obsidian/lucide 图标名。 */
	icon: string;
	/** 展示位置：主视图 / 左侧栏 / 右侧栏。 */
	side: ViewSide;
	/** ☰ 视图切换器里的打开位置（缺省跟 side）；卡片工作台在主区/侧栏两种形态间切换用。 */
	switcherSide?: ViewSide;
	/** 用途分组（功能菜单 Tab）。展示位置仍保留在 side，行内徽标会带「主 / 左 / 右」。 */
	group: ViewGroup;
	/** 一句话说明，补足"记不清功能"的缺口。 */
	desc: string;
}

export const VIEW_CATALOG: ViewMeta[] = [
	{ type: "vault-changelog-home", name: "首页", icon: "house", side: "main", group: "首页", desc: "开机落点：搜索、脉搏、最近文件、快捷入口。" },
	{ type: "vault-changelog-dashboard", name: "仓库仪表盘 / 看板", icon: "layout-grid", side: "main", group: "追踪", desc: "全库变动总览、幅度分布、导出历史时间轴。" },
	{ type: "vault-changelog-calendar", name: "变动日历", icon: "calendar-range", side: "main", group: "追踪", desc: "按月热力、日/年视图切换的变动日历。" },
	{ type: "vault-changelog-bookshelf", name: "仓库书架", icon: "books", side: "main", group: "阅读", desc: "按阅读状态/优先级整理笔记，联动阅读画像。" },
	{ type: "vault-changelog-reading-profile", name: "阅读画像", icon: "book-open", side: "main", group: "阅读", desc: "9 模块阅读统计卡，状态/优先级联动书架。" },
	{ type: "vault-changelog-explorer", name: "变动浏览器", icon: "list-tree", side: "left", group: "追踪", desc: "左侧栏：按文件/文件夹浏览每日变动。" },
	{ type: "vault-changelog-reading-calendar", name: "读书日历", icon: "calendar-clock", side: "left", group: "阅读", desc: "左侧栏：读书进度与完成度月历。" },
	{ type: "vault-changelog-tag-tree", name: "标签树", icon: "tags", side: "left", group: "整理", desc: "左侧栏：按标签层级浏览笔记。" },
	{ type: "vault-changelog-panel", name: "变动面板", icon: "scroll-text", side: "right", group: "追踪", desc: "右侧栏：当日变动速览与快捷操作。" },
	{ type: "vault-changelog-ai-search", name: "高级搜索", icon: "search", side: "main", group: "追踪", desc: "全库正文检索（任一/全部/同段/同行），点结果跳到命中处，支持复制。" },
	{ type: "vault-changelog-incomplete-notes", name: "未完成笔记", icon: "clipboard-list", side: "right", group: "整理", desc: "右侧栏：距目标字数差距、继续创作。" },
	{ type: "vault-changelog-staging", name: "增量导出 · 暂存区", icon: "layers", side: "right", group: "整理", desc: "常驻视图：自上次导出以来的增量变动、行内 diff 预览与一键导出。" },
	{ type: "vault-changelog-capture-inbox", name: "收件箱 · 待分流", icon: "inbox", side: "main", group: "整理", desc: "主标签页：新建默认落进收件箱（收件箱/年份/260926.md），扁平列出待分流笔记、支持搜索/批量勾选与自动分流预览。" },
	{ type: "vault-changelog-task-center", name: "全局中枢", icon: "check-square", side: "main", group: "整理", desc: "主标签页：全局待办聚合 + 三插件中枢（脉搏/阻塞/行动清单/整理质量）—— 笔记里的 - [ ] 待办 / 阅读逾期 / 收件箱待分流 / 阅读计划临期，可勾选回写笔记。" },
	// 文档划线：**仅当前文档**值得注意的内容（区别于高亮块插件的"全库级重要内容"）
	{ type: "vault-changelog-underlines", name: "文档划线", icon: "underline", side: "right", group: "整理", desc: "右侧栏：列出当前文档里用 <u> 划线的段落，可点击跳转、逐条移除。" },
	// 重复片段：一个页面看全部四种重复（2026-10-13 重组）——本文档（当前文档/库内概况）+ 跨文档（自动扫描/手动基准）
	{ type: "vault-changelog-doc-dup", name: "重复片段", icon: "copy", side: "right", group: "追踪", desc: "右侧栏：顶部两级切换 —— 本文档（当前文档内部重复 / 库内哪些文档有重复）与跨文档（自动扫描出的相同片段 / 你手动标记的基准）。可去重、引用化、追查。" },
	// 属性浏览器：**全库级**属性浏览（属性→值→文件）；只读，不写文件；顶部两张卡可筛选（总属性数 / 0 笔记孤儿属性）
	{ type: "vault-changelog-property-tree", name: "属性浏览器", icon: "table-properties", side: "left", group: "追踪", desc: "左侧栏：全库属性总览 —— 属性→值→文件三级树，顶部两张卡（总属性数 / 0 笔记孤儿属性）可筛选。" },
	// 知识地图：全库知识分类可视化 + 数据分析（领域生命周期/趋势），主轴为 `关键词/` 标签层级
	{ type: "vault-changelog-knowledge-map", name: "知识地图", icon: "map", side: "main", group: "追踪", desc: "主视图：以 `关键词/` 标签层级聚合全库知识 —— 领域集合卡、生命周期堆叠条与趋势线，点击下钻到关键词/文件。" },
	// （原独立视图「跨文档基准」2026-10-13 并入「重复片段 › 跨文档 › 手动基准」，不再单独占目录）
	{ type: "vault-changelog-outline-by-date", name: "时间跨文档大纲", icon: "calendar-days", side: "left", group: "追踪", desc: "左侧栏：日历只切日期，选中某天展示「那一天」的跨文件大纲树（顶层=文件、二层=当天条目），可当天的文件下新建带隐藏日期标记的条目。" },
	// 卡片工作台（P1 骨架）：左导航树 + 右卡片流，参考 Obsidian Card Workspace
	{ type: "vault-changelog-card-workspace", name: "卡片工作台", icon: "layout-panel-left", side: "main", switcherSide: "left", group: "整理", desc: "主视图：左导航树（全库/文件夹/标签/工作轨迹）+ 右卡片流，可按最近编辑/创建/引用次数/打开次数排序与分组。" },
	// 同步块管理：全库同步块（块引用）全景 + 失效引用扫描（2026-10-17 P2 骨架）
	{ type: "vault-changelog-sync-refs", name: "同步块管理", icon: "link", side: "main", group: "追踪", desc: "主视图：全库同步块全景 —— 每个基准被几处引用、散落在哪些笔记、哪些引用已断链，可跳转修复。" },
	// 频道视图（2026-11-22）：左侧频道 + 右侧文档流，选一个主题一条条刷
	{ type: "vault-changelog-channel", name: "频道", icon: "rss", side: "main", group: "阅读", desc: "主视图：左频道 + 右文档流 —— 领域频道自动跟着 `关键词/<领域>` 标签走，也可自建组合条件；每条只有打开 / 稍后 / 不再推荐三个出口。" },
];
