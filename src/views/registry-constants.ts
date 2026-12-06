// 视图类型常量集中导出：供命令注册等处引用，避免直接 import 各 view 类造成的不确定性依赖。
// 这些常量与 views/registry.ts 中的注册一一对应。
export { HOME_VIEW_TYPE } from "./home/home-view";
export { PANEL_VIEW_TYPE } from "./changelog-panel-view";
export { DASHBOARD_VIEW_TYPE } from "./changelog-dashboard-view";
export { EXPLORER_VIEW_TYPE } from "./changelog-explorer-view";
export { BOOKSHELF_VIEW_TYPE } from "./bookshelf-view";
export { READING_PROFILE_VIEW_TYPE } from "./reading-profile-view";
export { TAG_TREE_VIEW_TYPE } from "./tag-tree-view";
export { CALENDAR_VIEW_TYPE } from "./calendar-view";
export { READING_CALENDAR_VIEW_TYPE } from "./reading-calendar-view";
export { INCOMPLETE_VIEW_TYPE } from "./incomplete-notes-view";
export { STAGING_VIEW_TYPE } from "./staging-view";
export { CAPTURE_INBOX_VIEW_TYPE } from "./capture-inbox-view";
export { TASK_CENTER_VIEW_TYPE } from "./task-center-view";
export { DOC_DUP_VIEW_TYPE } from "./doc-dup-view";
export { PROPERTY_TREE_VIEW_TYPE } from "./property-tree-view";
export { SYNC_REFS_VIEW_TYPE } from "./sync-refs-view";
export { CHANNEL_VIEW_TYPE } from "./channel-view";
// （原 CROSS_DOC_VIEW_TYPE 随独立视图一并移除：能力并入「重复片段 › 跨文档 › 手动基准」，2026-10-13）
