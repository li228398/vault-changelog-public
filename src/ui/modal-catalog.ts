// 模态 / 工具条目的统一目录：功能菜单从这里自动派生（与 commands/register.ts 的命令一一对应）。
// 打开策略：优先走命令（app.commands.executeCommandById），与命令面板行为完全一致；
// 无对应命令的少数模态用动态 import 直接实例化，避免顶层的重依赖拖累菜单模块与单测。
import type VaultChangelog from "../main";
import { Notice, MarkdownView } from "obsidian";

export type ModalGroup = "整理" | "重组" | "时间与历史" | "导出与查重" | "报告与分析" | "阅读";

export interface ModalMeta {
	/** 菜单内唯一 id。 */
	id: string;
	name: string;
	icon: string;
	group: ModalGroup;
	desc: string;
	/**
	 * "page" = 相当于视图的模态窗口（纯展示 / 浏览，未做成单独视图，如版本历史、变动日志、各类报告）；
	 * "tool" = 交互 / 动作型（编辑、导出等）。
	 * 功能菜单据此把模态分流到「模态页面」与「模态工具 · 主题」两个分区。
	 */
	kind: "page" | "tool";
	/** 对应的命令 id（Obsidian 命令面板同款逻辑）。 */
	commandId?: string;
	/** 仅当存在活动 Markdown 编辑器时可用（否则菜单给出友好提示，而不是静默无反应）。 */
	requiresEditor?: boolean;
	/** 无对应命令时直接实例化（动态 import，避免顶层重依赖）。 */
	open?: (plugin: VaultChangelog) => void;
}

const CMD_PREFIX = "vault-changelog:";

export const MODAL_CATALOG: ModalMeta[] = [
	// ── 整理（均为交互 / 动作型工具）─────────────────────────
	{ id: "auto-organize", name: "自动分类与编号", icon: "list-tree", group: "整理", kind: "tool", desc: "按规则把笔记移动到目标文件夹并重排编号。", commandId: "open-organize" },
	{ id: "bulk-props-file", name: "批量属性/标签·当前笔记", icon: "tags", group: "整理", kind: "tool", desc: "给当前打开的笔记批量加属性或标签。", commandId: "bulk-props-current-file" },
	{ id: "bulk-props-folder", name: "批量属性/标签·当前文件夹", icon: "folder", group: "整理", kind: "tool", desc: "给当前笔记所在文件夹批量加属性或标签。", commandId: "bulk-props-current-folder" },
	{ id: "note-properties", name: "笔记属性", icon: "file-text", group: "整理", kind: "tool", desc: "查看/编辑当前笔记的仪表盘属性。", open: (p) => {
		const file = p.app.workspace.getActiveFile();
		if (!file) { new Notice("请先打开一个笔记"); return; }
		void import("./note-properties-modal").then((m) => new m.NotePropertiesModal(p.app, file).open());
	} },
	{ id: "replace", name: "批量替换", icon: "replace", group: "整理", kind: "tool", desc: "跨笔记批量替换文本（数据中心留痕）。", open: (p) => {
		void import("./replace").then((m) => new m.ReplaceModal(p.app, p).open());
	} },
	{ id: "note-health", name: "笔记体检（格式校正 + 元数据）", icon: "stethoscope", group: "整理", kind: "tool", desc: "扫描并修复被写坏的属性（本地化日期 / 空 {} 根节点）与 PDF 复制带来的乱格式（多余空格 / 异常断行），支持一键或逐条修复、预览与自动备份。", commandId: "note-health" },
	{ id: "repair-frontmatter", name: "Frontmatter 体检与修复", icon: "file-check", group: "整理", kind: "tool", desc: "只修属性：把本地化长日期值规范化，并清掉让整块 frontmatter 变非法 YAML 的 {} 根节点行。", commandId: "repair-frontmatter" },
	{ id: "linter", name: "排版整理（空行 / 修改时间属性）", icon: "sparkles", group: "整理", kind: "tool", desc: "自动规范空行并把修改时间写进属性，每条规则可独立开关，支持全库扫描预览与批量写回。", commandId: "open-linter" },
	// ── 重组（拆分 / 合并 / 移动）：独立成组，避免埋在「整理」里找不到 ──────────
	{ id: "note-refactor", name: "笔记重构：拆分/合并/移动", icon: "git-branch", group: "重组", kind: "tool", desc: "在编辑器中按大纲拆分、移动或合并笔记，自动留「来源/拆分至/移动至」痕迹。", commandId: "split-merge-note", requiresEditor: true },
	{ id: "clean-backups", name: "清理冗余备份", icon: "eraser", group: "重组", kind: "tool", desc: "清理重组 / 恢复 / 时间旅行产生的冗余自动备份。", commandId: "clean-redundant-backups" },
	// ── 时间与历史 ─────────────────────────────────────────
	{ id: "time-travel", name: "时间旅行", icon: "history", group: "时间与历史", kind: "page", desc: "预览/导出/还原整库到某日状态。", commandId: "open-time-travel" },
	{ id: "file-history", name: "文件版本历史", icon: "file-clock", group: "时间与历史", kind: "page", desc: "查看当前文件的历次版本与 Diff。", commandId: "open-file-history" },
	{ id: "repo-diff", name: "仓库级变动对比", icon: "git-compare", group: "时间与历史", kind: "page", desc: "整库变动列表与 Diff 总览。", open: (p) => {
		void import("./repo-diff").then((m) => new m.RepoDiffModal(p.app, p).open());
	} },
	{ id: "changelog-log", name: "变动日志", icon: "scroll-text", group: "时间与历史", kind: "page", desc: "每日变动记录明细。", commandId: "open-changelog-log" },
	// ── 导出与查重 ─────────────────────────────────────────
	{ id: "export-zip", name: "导出变动文档（ZIP）", icon: "package", group: "导出与查重", kind: "tool", desc: "按日期区间导出变动文档为 ZIP。", commandId: "export-changelog-zip" },
	{ id: "export-staging", name: "增量导出（暂存区）", icon: "download", group: "导出与查重", kind: "tool", desc: "把选定变更导出到暂存区。", commandId: "export-incremental-staging" },
	{ id: "detect-duplicates", name: "检测重复/相似文件", icon: "copy-check", group: "导出与查重", kind: "page", desc: "扫描库内重复或高度相似笔记。", commandId: "detect-duplicate-files" },
	{ id: "check-stale", name: "检查陈旧笔记", icon: "archive", group: "导出与查重", kind: "page", desc: "找出长期未变动的笔记。", commandId: "check-stale-notes" },
	// ── 报告与分析 ─────────────────────────────────────────
	{ id: "daily-report", name: "变动日报", icon: "newspaper", group: "报告与分析", kind: "page", desc: "生成本日变动小结。", commandId: "open-daily-report" },
	{ id: "period-report", name: "变动旬报", icon: "bar-chart", group: "报告与分析", kind: "page", desc: "生成上/中/下旬变动小结。", commandId: "open-period-report" },
	{ id: "audit-log", name: "操作审计日志", icon: "shield-check", group: "报告与分析", kind: "page", desc: "查看写入类操作的审计账本。", commandId: "open-audit-log" },
	{ id: "error-log", name: "错误与运行日志", icon: "terminal", group: "报告与分析", kind: "page", desc: "查看插件运行与错误日志。", commandId: "open-error-log" },
	// ── 阅读（均为交互 / 动作型工具）─────────────────────────
	{ id: "mark-progress", name: "标记阅读进度", icon: "book-marked", group: "阅读", kind: "tool", desc: "在光标处插入阅读进度标记。", commandId: "mark-reading-progress", requiresEditor: true },
	{ id: "jump-last-read", name: "跳到上次阅读位置", icon: "bookmark", group: "阅读", kind: "tool", desc: "跳转到上次标记的阅读位置。", commandId: "jump-to-last-read", requiresEditor: true },
	{ id: "batch-reading-status", name: "批量切换阅读状态", icon: "book-copy", group: "阅读", kind: "tool", desc: "把所选范围（当前文件夹/整库）的笔记统一设为在读/已读/未读。", commandId: "batch-switch-reading-status" },
	{ id: "roam", name: "随机漫游笔记", icon: "shuffle", group: "阅读", kind: "tool", desc: "按范围直接随机打开一篇笔记（漫游范围在 设置 → 书架与阅读 里配置）。", commandId: "roam-random-note" },
];

/** 打开一个模态条目：优先走命令，否则走直接实例化。 */
export function openModal(plugin: VaultChangelog, item: ModalMeta): void {
	if (item.commandId) {
		if (item.requiresEditor && !plugin.app.workspace.getActiveViewOfType(MarkdownView)) {
			new Notice("请先打开一个 Markdown 笔记编辑器");
			return;
		}
		void (plugin.app as any).commands.executeCommandById(CMD_PREFIX + item.commandId);
		return;
	}
	item.open?.(plugin);
}
