// 命令注册所需的 UI 依赖集中再导出，避免在 register.ts 中出现一长串零散 import。
// 仅做 re-export，不引入新逻辑；所有符号仍来自其原始定义模块。
export { DailyReportModal } from "../ui/daily-report-modal";
export { PeriodReportModal } from "../ui/period-report-modal";
export { FileHistoryModal } from "../ui/file-history-modal";
export { ScopeDiffModal } from "../ui/scope-diff-modal";
export { StaleNotesModal } from "../ui/stale-notes-modal";
export { ErrorLogPanel } from "../ui/error-log-panel";
export { AuditLogModal } from "../ui/audit-log-modal";
export { TimeTravelModal } from "../ui/time-travel-modal";
export { DuplicateFilesModal } from "../ui/duplicate-files-modal";
export { ChangelogLogModal } from "../ui/changelog-log-modal";
export { exportMonthMarkdown } from "../ui/export";
export { ExportZipDialog } from "../ui/export-zip";
export { DocTimeTravelModal } from "../ui/time-travel";
export { openBulkPropsFor } from "../ui/bulk-props-modal";
export { undoBulk } from "./bulk-props";
