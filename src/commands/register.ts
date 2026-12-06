// 命令注册表：把 main.ts.onload 里散落的 28 个 addCommand 调用按域分组抽离，
// 降低 main.ts 体积、提升可维护性。仅导出 registerCommands(plugin)，由 main.ts 调用。
// 注意：本文件仅 `import type { VaultChangelog }`（类型导入，无运行时循环依赖）。
import { Editor, MarkdownView, MarkdownFileInfo, Notice, TFile } from "obsidian";
import type VaultChangelog from "../main";
import { buildRepoDigest } from "../core/repo-digest";
import { copyTextToClipboard } from "../ui/underline-menu";
import { monthKey } from "../utils/date";
import { swallow } from "../core/swallow";
import { AI_SEARCH_VIEW_TYPE } from "../views/ai-search-view";
import { KNOWLEDGE_MAP_VIEW_TYPE } from "../views/knowledge-map-view";
import { OUTLINE_BY_DATE_VIEW_TYPE } from "../views/outline-by-date-view";
import { CARD_WORKSPACE_VIEW_TYPE } from "../views/card-workspace-view";
import {
	PANEL_VIEW_TYPE,
	DASHBOARD_VIEW_TYPE,
	EXPLORER_VIEW_TYPE,
	BOOKSHELF_VIEW_TYPE,
	READING_PROFILE_VIEW_TYPE,
	READING_CALENDAR_VIEW_TYPE,
	TAG_TREE_VIEW_TYPE,
	CALENDAR_VIEW_TYPE,
	INCOMPLETE_VIEW_TYPE,
	STAGING_VIEW_TYPE,
	CAPTURE_INBOX_VIEW_TYPE,
	TASK_CENTER_VIEW_TYPE,
	HOME_VIEW_TYPE,
	DOC_DUP_VIEW_TYPE,
	SYNC_REFS_VIEW_TYPE,
	CHANNEL_VIEW_TYPE,
} from "../views/registry-constants";
import { createInCaptureBox, CaptureTitleModal } from "../capture-inbox";
import { markReadingProgress, jumpToLastRead, reconcileReadingProgress } from "./mark-progress";
import { dateKey } from "../utils/date";
import { emptyTaskLine, selectionToTaskLines } from "../core/quick-task";
import {
	DailyReportModal,
	PeriodReportModal,
	FileHistoryModal,
	ScopeDiffModal,
	StaleNotesModal,
	ErrorLogPanel,
	AuditLogModal,
	TimeTravelModal,
	DuplicateFilesModal,
	ChangelogLogModal,
	exportMonthMarkdown,
	ExportZipDialog,
	DocTimeTravelModal,
	openBulkPropsFor,
	undoBulk,
} from "./command-deps";
import { chronicle } from "../core/chronicle";
import { auditLog } from "../core/audit-log";
import { registerNoteRefactorCommands } from "./note-refactor";
import { NoteRefactorOutlineModal } from "./note-refactor-outline-modal";
import {
	runRouteFromActiveFile,
	runSubSplitFromActiveFile,
	undoLastRoute,
} from "./note-refactor-route";
import { undoLastExportBatch } from "./export-batch-write";
import { registerRoamCommands } from "./roam";
import { AutoOrganizeModal } from "../ui/auto-organize-modal";
import { FunctionMenuModal } from "../ui/function-menu-modal";
import { BatchReadingStatusModal } from "../ui/batch-reading-status-modal";
import { FrontmatterRepairModal } from "../ui/frontmatter-repair-modal";
import { NoteHealthModal } from "../ui/note-health-modal";
import { ExportStagingModal } from "../ui/export-staging-modal";
import { LinterModal } from "../ui/linter-modal";
import {
	planSingleNumbering,
	undoOrganize,
	assignNumberingCascade,
	createNumberedChild,
	confirmCascadeSteps,
} from "./auto-organize";
import { promptNewNumbered } from "../ui/new-numbered-modal";
import { confirmAction } from "../ui/confirm";
import { quickAddTask } from "../ui/task-quick-add";
import { ChangeLegendModal } from "../ui/change-legend-modal";
import { DomainInsertModal } from "../ui/domain-insert-modal";
import { undoLastDomainInsert } from "../core/domain-insert-undo";
import { DomainSummaryModal } from "../ui/domain-summary-modal";
import { FormatNormalizeModal } from "../ui/format-normalize-modal";
import { DomainVariantsModal } from "../ui/domain-variants-modal";
import { undoLastNormalizeBatch } from "../core/normalize-transaction";
import { CompletionManualModal } from "../ui/completion-suggest";
import { undoLint } from "./linter";

/** 注册全部命令面板命令。保持「更好的仓库：」前缀分组，不改动用户既有热键。 */
export function registerCommands(plugin: VaultChangelog): void {
	// ── 诊断类（按需触发，绝不自动写盘）────────────────────────────
	// 「某个文件夹行完全没有装饰」这类症状靠读代码猜不出来（2026-10-12 连续猜错三轮：
	// 主题 / 替换型插件 / data-path 挂点，最后靠自证诊断才定位）。这个命令把每个条目的
	// 路径解析 / 标题元素 / 数据命中写成 JSON，直接点名断在哪一环。
	plugin.addCommand({
		id: "debug-explorer-decor",
		name: "更好的仓库：诊断：文件浏览器装饰（写 explorer-debug.json）",
		callback: async () => {
			const enh = plugin.explorerEnhance;
			if (!enh) {
				new Notice("文件浏览器增强未启用（设置 → 文件浏览器增强）", 5000);
				return;
			}
			try {
				const r = await enh.dumpDiagnostics();
				new Notice(
					`诊断已写入 ${r.file}\n共 ${r.total} 个条目，异常 ${r.bad} 个`,
					8000,
				);
			} catch (e) {
				new Notice(`诊断失败：${e instanceof Error ? e.message : String(e)}`, 8000);
			}
		},
	});
	// ── 视图打开类 ───────────────────────────────────────────────
	plugin.addCommand({
		id: "open-home",
		name: "更好的仓库：打开首页",
		callback: () => void plugin.activateView(HOME_VIEW_TYPE).catch(() => {}),
	});
	plugin.addCommand({
		id: "open-changelog-panel",
		name: "更好的仓库：打开变动面板（右侧栏）",
		callback: () => void plugin.activateView(PANEL_VIEW_TYPE, "right").catch(() => {}),
	});
	plugin.addCommand({
		id: "open-changelog-dashboard",
		name: "更好的仓库：打开 仓库仪表盘 看板",
		callback: () => void plugin.activateView(DASHBOARD_VIEW_TYPE).catch(() => {}),
	});
	plugin.addCommand({
		id: "open-changelog-explorer",
		name: "更好的仓库：打开变动浏览器（左侧栏）",
		callback: () => void plugin.activateView(EXPLORER_VIEW_TYPE, "left").catch(() => {}),
	});
	plugin.addCommand({
		id: "open-bookshelf",
		name: "更好的仓库：打开仓库书架（整理视图）",
		callback: () => void plugin.activateView(BOOKSHELF_VIEW_TYPE).catch(() => {}),
	});
	plugin.addCommand({
		id: "open-reading-profile",
		name: "更好的仓库：打开阅读画像",
		callback: () => void plugin.activateView(READING_PROFILE_VIEW_TYPE).catch(() => {}),
	});
	plugin.addCommand({
		id: "open-reading-calendar",
		name: "更好的仓库：打开读书日历（左侧栏）",
		callback: () => void plugin.activateView(READING_CALENDAR_VIEW_TYPE, "left").catch(() => {}),
	});
	plugin.addCommand({
		id: "open-tag-tree",
		name: "更好的仓库：打开标签树浏览器（左侧栏）",
		callback: () => void plugin.activateView(TAG_TREE_VIEW_TYPE, "left").catch(() => {}),
	});
	plugin.addCommand({
		id: "open-calendar",
		name: "更好的仓库：打开变动日历（月/年热力视图）",
		callback: () => void plugin.activateView(CALENDAR_VIEW_TYPE).catch(() => {}),
	});
	plugin.addCommand({
		id: "open-incomplete-notes",
		name: "更好的仓库：打开未完成笔记（右侧栏）",
		callback: () => void plugin.activateView(INCOMPLETE_VIEW_TYPE, "right").catch(() => {}),
	});
	plugin.addCommand({
		id: "open-staging-view",
		name: "更好的仓库：打开 增量导出 · 暂存区 视图",
		callback: () => void plugin.activateView(STAGING_VIEW_TYPE, "right").catch(() => {}),
	});
	plugin.addCommand({
		id: "open-capture-inbox",
		name: "更好的仓库：打开收件箱（待分流）",
		callback: () => void plugin.activateView(CAPTURE_INBOX_VIEW_TYPE).catch(() => {}),
	});
	plugin.addCommand({
		id: "open-task-center",
		name: "更好的仓库：打开全局中枢（全局待办 + 三插件概览）",
		callback: () => void plugin.activateView(TASK_CENTER_VIEW_TYPE).catch(() => {}),
	});

	/**
	 * 快速插入待办（2026-10-23 用户拍板）。
	 *
	 * 任务真源在正文，命令只负责把 `- [ ]` 行写进当前笔记：
	 *  - 带 `[created:: 今天]` → 任务中心的主分组日期取它，新任务直接落进「今天」组；
	 *  - 插在光标所在行的**下一行**（不让任务挤进句子中间），缩进沿用当前行，顺手能写成子任务。
	 */
	const insertTask = (editor: Editor, mode: "empty" | "selection"): void => {
		const today = dateKey(new Date());
		const sel = mode === "selection" ? (editor.getSelection?.() ?? "") : "";
		if (sel.trim()) {
			editor.replaceSelection(selectionToTaskLines(sel, { today }).join("\n"));
			return;
		}
		const cur = editor.getCursor();
		const curLine = editor.getLine(cur.line) ?? "";
		const indent = /^(\s*)/.exec(curLine)?.[1] ?? "";
		editor.replaceRange(`\n${indent}${emptyTaskLine(today)}`, { line: cur.line, ch: curLine.length });
		// 光标停在 `- [ ] ` 之后：直接打标题，日期已等在行尾
		editor.setCursor({ line: cur.line + 1, ch: indent.length + "- [ ] ".length });
	};

	plugin.addCommand({
		id: "quick-task-insert",
		name: "更好的仓库：插入待办（带今天日期）",
		editorCallback: (editor) => insertTask(editor, "empty"),
	});

	plugin.addCommand({
		id: "quick-task-from-selection",
		name: "更好的仓库：把选中文本转成待办（带今天日期）",
		editorCallback: (editor) => insertTask(editor, "selection"),
	});
	// 2026-11-01：上面两条是"一键今天"，这条是"要挑到期日"的那一档（弹窗输入内容 + 日期）。
	// 与任务中心工具行的「＋ 新任务」是同一个入口，格式构造统一走 core/quick-task.ts。
	plugin.addCommand({
		id: "quick-task-new",
		name: "更好的仓库：新建任务（可选到期日）",
		callback: () => void quickAddTask(plugin),
	});
	plugin.addCommand({
		id: "open-sync-refs",
		name: "更好的仓库：打开同步块管理（全库块引用 · 断链扫描）",
		callback: () => void plugin.activateView(SYNC_REFS_VIEW_TYPE).catch(() => {}),
	});
	plugin.addCommand({
		id: "open-knowledge-map",
		name: "更好的仓库：打开知识地图（分类可视化 · 领域生命周期）",
		callback: () => void plugin.activateView(KNOWLEDGE_MAP_VIEW_TYPE).catch(() => {}),
	});
	plugin.addCommand({
		id: "open-channel-view",
		name: "更好的仓库：打开频道（选一个主题一条条刷）",
		callback: () => void plugin.activateView(CHANNEL_VIEW_TYPE).catch(() => {}),
	});
	plugin.addCommand({
		id: "channel-next",
		name: "更好的仓库：频道 · 下一个频道",
		callback: () => void cycleChannel(plugin, 1),
	});
	plugin.addCommand({
		id: "channel-prev",
		name: "更好的仓库：频道 · 上一个频道",
		callback: () => void cycleChannel(plugin, -1),
	});
	plugin.addCommand({
		id: "open-cross-doc",
		name: "更好的仓库：跨文档重复 · 手动基准（在「重复片段」视图里管理）",
		callback: () => {
			void plugin.activateView(DOC_DUP_VIEW_TYPE, "right").catch(() => {});
			// 视图可能刚创建：下一帧再把二级页签切到「手动基准」（并入原独立视图，2026-10-13）
			window.setTimeout(() => {
				const leaf = plugin.app.workspace.getLeavesOfType(DOC_DUP_VIEW_TYPE)[0];
				const v = leaf?.view as unknown as { openBaselines?: () => void } | undefined;
				v?.openBaselines?.();
			}, 60);
		},
	});
	plugin.addCommand({
		id: "open-outline-by-date",
		name: "更好的仓库：打开时间跨文档大纲（右侧栏 · 按日期聚合的跨文件大纲）",
		callback: () => void plugin.activateView(OUTLINE_BY_DATE_VIEW_TYPE, "right").catch(() => {}),
	});
	plugin.addCommand({
		id: "undo-last-outline-capture",
		name: "更好的仓库：撤销上次大纲收录（自动收录的条目）",
		callback: () => void plugin.outlineCapture?.undoLast(),
	});
	// 补录条目（2026-10-23）：按快照里的真实写作日补漏；先扫描、预览逐条确认、才写
	plugin.addCommand({
		id: "outline-backfill-entries",
		name: "更好的仓库：补录大纲条目（按真实写作日，先预览）",
		callback: () => {
			void plugin
				.activateView(OUTLINE_BY_DATE_VIEW_TYPE, "right")
				.then(() => {
					// activateView 只返回 void：拿 leaf 再取视图实例，调它的补录入口
					const leaf = plugin.app.workspace.getLeavesOfType(OUTLINE_BY_DATE_VIEW_TYPE)[0];
					const v = leaf?.view as { openBackfill?: () => Promise<void> } | undefined;
					void v?.openBackfill?.();
				})
				.catch(() => {});
		},
	});
	plugin.addCommand({
		id: "undo-last-export-batch",
		name: "更好的仓库：撤销上次导出批次写入（写进笔记的那个字段）",
		callback: () => void undoLastExportBatch(plugin.app),
	});
	plugin.addCommand({
		id: "open-card-workspace",
		name: "更好的仓库：打开卡片工作台（左侧栏）",
		callback: () => void plugin.activateView(CARD_WORKSPACE_VIEW_TYPE, "left").catch(() => {}),
	});
	plugin.addCommand({
		id: "open-card-workspace-main",
		name: "更好的仓库：打开卡片工作台（主区大面板）",
		callback: () => void plugin.activateView(CARD_WORKSPACE_VIEW_TYPE).catch(() => {}),
	});
	// 捕获箱新建：落于 收件箱/<YYYY>/<YYMMDD>[-标题].md，目录按需创建，同日重名顺延
	plugin.addCommand({
		id: "create-capture-note",
		name: "更好的仓库：新建收件箱文档（今日）",
		callback: () => void createInCaptureBox(plugin),
	});
	plugin.addCommand({
		id: "create-capture-note-titled",
		name: "更好的仓库：新建收件箱文档（指定标题）",
		callback: () =>
			new CaptureTitleModal(plugin.app, "生成形如 260926-会议纪要.md 的文件名", (title) => {
				void createInCaptureBox(plugin, { title });
			}).open(),
	});
	// Frontmatter 体检：修复被误写成「本地化长日期」的属性值 + 清掉 `{}` 根节点行
	// （后者会让整块 frontmatter 成为非法 YAML → 阅读状态/进度等属性整体读不到）。
	plugin.addCommand({
		id: "repair-frontmatter",
		name: "更好的仓库：体检并修复 Frontmatter（本地化日期 / 空 {} 根节点）",
		callback: () => new FrontmatterRepairModal(plugin.app, plugin).open(),
	});
	// 笔记体检：元数据（同上）+ 文本格式校正（PDF 复制乱格式），支持一键 / 逐条修复 + 预览 + 备份。
	plugin.addCommand({
		id: "note-health",
		name: "更好的仓库：笔记体检（格式校正 + 元数据修复，可一键/逐条）",
		callback: () => new NoteHealthModal(plugin.app, plugin).open(),
	});

	// 排版整理（轻量 Linter）：空行规范化 + 写入修改时间属性，每条规则可独立开关。
	plugin.addCommand({
		id: "open-linter",
		name: "更好的仓库：排版整理（空行 / 修改时间属性）",
		callback: () => new LinterModal(plugin.app, plugin).open(),
	});
	plugin.addCommand({
		id: "lint-current-note",
		name: "更好的仓库：排版整理当前笔记",
		editorCallback: (editor: Editor, view: MarkdownView | MarkdownFileInfo) => {
			const file = (view as MarkdownView)?.file;
			if (!file) {
				new Notice("请先打开一个 Markdown 笔记");
				return;
			}
			void plugin.linter
				.run(file)
				.then((ok) => new Notice(ok ? "已整理当前笔记" : "当前笔记无需整理"))
				.catch((e) => new Notice(`整理失败：${String((e as Error)?.message ?? e)}`));
		},
	});
	plugin.addCommand({
		id: "undo-lint",
		name: "更好的仓库：撤销上一次排版整理",
		callback: () => void undoLint(plugin),
	});

	// ── 中心功能菜单 / 引导 ───────────────────────────────────
	plugin.addCommand({
		id: "open-function-menu",
		name: "更好的仓库：仓库与书架：功能菜单（查看全部视图与模态）",
		callback: () => new FunctionMenuModal(plugin).open(),
	});
	plugin.addCommand({
		id: "open-advanced-search",
		name: "更好的仓库：打开高级搜索（正文 / 同段 / 同行 + 复制）",
		callback: () => void plugin.activateView(AI_SEARCH_VIEW_TYPE).catch(() => {}),
	});
	// 选中一段文本 → 存入高级搜索「待查片段」：之后可一键找出它在库里出现的所有位置（找重复片段）
	plugin.addCommand({
		id: "add-selection-to-saved-phrase",
		name: "更好的仓库：把选中的文本加入待查片段（找重复片段）",
		editorCallback: (editor: Editor, view: MarkdownView | MarkdownFileInfo) => {
			const sel = editor.getSelection?.() ?? "";
			if (!sel || !sel.trim()) {
				new Notice("更好的仓库：请先在编辑器里选中一段文本");
				return;
			}
			const path = (view as MarkdownView)?.file?.path;
			void plugin.addSavedPhrase(sel, { sourcePath: path }).then((r) => {
				if (!r.ok) {
					new Notice(`更好的仓库：${r.reason ?? "保存失败"}`);
					return;
				}
				new Notice(r.truncated ? "已加入待查片段（超长部分已截断）" : "已加入待查片段");
			});
		},
	});
	// 重复片段：一个页面看四种重复（2026-10-13 重组）——本文档自相似 + 库内概况 + 跨文档自动扫描 + 跨文档手动基准
	plugin.addCommand({
		id: "open-doc-dup",
		name: "更好的仓库：重复片段（文档内 / 跨文档重复，可去重与引用化）",
		callback: () => {
			void plugin.activateView(DOC_DUP_VIEW_TYPE, "right").catch(() => {});
			// 编辑器内高亮默认关闭 → 明确说清"为什么正文里没颜色"，否则用户会以为功能坏了
			if (!plugin.settings.docDupHighlight) {
				new Notice(
					"「重复片段」已开在右侧栏。编辑器内的底色高亮默认关闭 —— 点视图右上「高亮：关」或执行命令「开 / 关 编辑器内重复片段高亮」即可开启。",
				);
			}
		},
	});
	// 一键开 / 关编辑器内重复片段高亮：默认关（避免在所有笔记里铺底色），但开关藏设置页时用户找不到
	plugin.addCommand({
		id: "toggle-doc-dup-highlight",
		name: "更好的仓库：开 / 关 编辑器内重复片段高亮",
		callback: () => {
			const on = !plugin.settings.docDupHighlight;
			plugin.settings.docDupHighlight = on;
			plugin.settings.docDupHighlightMigrated = true; // 显式选择后，日后升级不再自动改回来
			void plugin.saveSettings().then(() => {
				if (on) plugin.docDup?.scheduleActive();
				else plugin.docDup?.clearAll();
				new Notice(on ? "已开启：编辑器内重复片段高亮" : "已关闭：编辑器内重复片段高亮");
			});
		},
	});
	// 变更高亮图例与帮助：用大白话解释绿/黄含义与「为什么没亮」，直接预防「以为是 bug」的误解
	plugin.addCommand({
		id: "change-legend",
		name: "更好的仓库：变更高亮 · 图例与帮助",
		callback: () => new ChangeLegendModal(plugin.app).open(),
	});

	// ── 阅读进度类（编辑器内） ──────────────────────────────────
	plugin.addCommand({
		id: "mark-reading-progress",
		name: "更好的仓库：标记阅读进度（插入阅读到）",
		editorCallback: (_editor: Editor, _view: MarkdownView | MarkdownFileInfo) => void markReadingProgress(plugin),
	});
	plugin.addCommand({
		id: "jump-to-last-read",
		name: "更好的仓库：跳到上次阅读位置",
		editorCallback: (_editor: Editor, _view: MarkdownView | MarkdownFileInfo) => void jumpToLastRead(plugin),
	});
	plugin.addCommand({
		id: "reconcile-reading-progress",
		name: "更好的仓库：校准阅读进度（按标记实际位置重算）",
		editorCallback: (_editor: Editor, _view: MarkdownView | MarkdownFileInfo) => void reconcileReadingProgress(plugin),
	});
	plugin.addCommand({
		id: "batch-switch-reading-status",
		name: "更好的仓库：批量切换阅读状态",
		callback: () => new BatchReadingStatusModal(plugin).open(),
	});

	// ── 报告 / 日志类 ───────────────────────────────────────────
	plugin.addCommand({
		id: "open-daily-report",
		name: "更好的仓库：生成变动日报（今日小结）",
		callback: () => {
			if (!plugin.changeSource) return new Notice("后端未就绪");
			new DailyReportModal(plugin.app, plugin, plugin.dayKey(new Date())).open();
		},
	});
	plugin.addCommand({
		id: "open-period-report",
		name: "更好的仓库：生成变动旬报（上/中/下旬小结）",
		callback: () => {
			if (!plugin.changeSource) return new Notice("后端未就绪");
			new PeriodReportModal(plugin.app, plugin, plugin.dayKey(new Date())).open();
		},
	});
	plugin.addCommand({
		id: "open-changelog-log",
		name: "更好的仓库：打开变动日志（每日变动记录）",
		callback: () => {
			if (!plugin.changeSource) return new Notice("后端未就绪");
			void plugin.openChangelogLog();
		},
	});
	plugin.addCommand({
		id: "refresh-changelog",
		name: "更好的仓库：刷新变动数据",
		callback: () => {
			plugin.store.refresh();
			new Notice("仓库仪表盘 已刷新");
		},
	});
	plugin.addCommand({
		id: "export-changelog",
		name: "更好的仓库：导出变动文档（Markdown）",
		callback: async () => {
			if (plugin.changeSource) {
				await exportMonthMarkdown(
					plugin.changeSource,
					plugin.store.getState(),
					plugin.app,
					plugin.settings.exportDir,
					(rec) => {
						rec.operator = "命令";
						void plugin.recordExport(rec);
					},
				);
				new Notice("仓库仪表盘：已导出本月变动");
			}
		},
	});
	plugin.addCommand({
		id: "export-changelog-zip",
		name: "更好的仓库：导出变动文档（ZIP，按日期区间）",
		callback: () => {
			if (plugin.changeSource) {
				new ExportZipDialog(
					plugin.app,
					plugin.changeSource,
					plugin.store.getState().selectedMonth,
					plugin.exportHistory.getAll(),
					(rec) => {
						rec.operator = "命令";
						void plugin.recordExport(rec);
					},
					{
						logExportToLog: plugin.settings.logExportToLog,
						logDeletedFiles: plugin.settings.logDeletedFiles,
					},
				).open();
			}
		},
	});

	plugin.addCommand({
		id: "export-incremental-staging",
		name: "更好的仓库：增量导出（暂存区）",
		callback: () => {
			if (!plugin.changeSource) return new Notice("后端未就绪");
			new ExportStagingModal(
				plugin.app,
				plugin,
				plugin.changeSource,
				plugin.staging,
			).open();
		},
	});

	// ── 历史 / Diff 类 ──────────────────────────────────────────
	plugin.addCommand({
		id: "open-file-history",
		name: "更好的仓库：打开当前文件版本历史与 Diff",
		callback: () => {
			const view = plugin.app.workspace.getActiveViewOfType(MarkdownView);
			const file = view?.file;
			if (!file) return new Notice("请先打开一个 Markdown 文件");
			if (!plugin.changeSource) return new Notice("后端未就绪");
			new FileHistoryModal(plugin.app, plugin.changeSource, file.path, plugin.store).open();
		},
	});
	plugin.addCommand({
		id: "open-repo-diff",
		name: "更好的仓库：打开仓库级变动列表（Diff 总览）",
		callback: () => {
			if (!plugin.changeSource) return new Notice("后端未就绪");
			new ScopeDiffModal(plugin.app, plugin.changeSource, plugin.store, "").open();
		},
	});
	plugin.addCommand({
		id: "open-time-travel",
		name: "更好的仓库：时间旅行（预览/导出/还原整库到某日）",
		callback: () => {
			if (!plugin.changeSource) return new Notice("后端未就绪");
			new TimeTravelModal(
				plugin.app,
				plugin.changeSource,
				plugin.settings.storageDir,
				plugin.snapshot ?? undefined,
			).open();
		},
	});
	plugin.addCommand({
		id: "time-travel-doc",
		name: "更好的仓库：时间旅行：本文档（按行回溯新增内容）",
		callback: () => {
			const file = plugin.app.workspace.getActiveViewOfType(MarkdownView)?.file;
			if (!file) return new Notice("请先打开一个 Markdown 文件");
			if (!plugin.timeTravel.isEnabled()) return new Notice("请在设置中开启「文档内时间旅行查看」");
			new DocTimeTravelModal(plugin, file.path, plugin.timeTravel).open();
		},
	});
	plugin.addCommand({
		id: "clear-time-travel-markers",
		name: "更好的仓库：清除时间旅行时间戳",
		callback: async () => {
			const file = plugin.app.workspace.getActiveViewOfType(MarkdownView)?.file;
			if (!file) return new Notice("请先打开一个 Markdown 文件");
			const ok = await plugin.timeTravel.clearMarkers(file.path);
			new Notice(ok ? "已清除本文档的时间戳注释。" : "本文档没有可清除的时间戳注释。");
		},
	});
	plugin.addCommand({
		id: "check-stale-notes",
		name: "更好的仓库：检查陈旧笔记",
		callback: () => {
			if (!plugin.changeSource) return new Notice("后端未就绪");
			new StaleNotesModal(plugin.app, plugin.changeSource, plugin.settings.staleThresholdDays).open();
		},
	});

	// ── 维护 / 诊断类 ───────────────────────────────────────────
	plugin.addCommand({
		id: "index-health-check",
		name: "更好的仓库：索引体检（检查自愈状态与冗余备份）",
		callback: async () => {
			const store = plugin.snapshot ?? new (await import("../backends/snapshot-store")).SnapshotStore(
				plugin.app.vault.adapter,
				plugin.settings.storageDir,
				plugin.settings.compressSnapshots,
			);
			try {
				const d = await store.diagnose();
				const status = d.healthy
					? "索引健康 ✅"
					: d.corruptBuckets > 0
						? `${d.corruptBuckets} 个分片桶损坏（无 journal 可恢复）⚠️`
						: `索引经自愈重建 ${d.recoveredCount} 个文件（数据可能不完整）⚠️`;
				new Notice(
					`仓库仪表盘：${status}\n已索引文件 ${d.fileCount} · 增量 journal ${d.journalLines} 行` +
						(d.corruptBuckets > 0 ? `\n损坏桶：${d.corruptBuckets} 个（相关文件历史已丢失）` : ""),
					8000,
				);
			} catch (e) {
				new Notice(`仓库仪表盘：索引体检失败 — ${String(e)}`);
			}
		},
	});
	plugin.addCommand({
		id: "rebuild-baseline",
		name: "更好的仓库：重建基线快照（重新扫描所有文件）",
		callback: async () => {
			// 2026-11-20 审计 S3：重建会清空版本索引，且会触发孤儿整理，必须二次确认。
			if (
				!(await confirmAction(
					plugin.app,
					"确定重建基线快照？这会清除当前版本索引并重新扫描全库，旧快照条目将不再被引用。",
					{ confirmText: "重建基线", cancelText: "取消" },
				))
			)
				return;
			if (plugin.snapshot) {
				await plugin.snapshot.rebuildBaseline();
				plugin.store.refresh();
				new Notice("仓库仪表盘：已重建基线快照");
			}
		},
	});
	plugin.addCommand({
		id: "detect-duplicate-files",
		name: "更好的仓库：检测重复/相似文件",
		callback: () => {
			new DuplicateFilesModal(plugin.app, {
				includeApproximate: plugin.settings.detectApproxDuplicates,
				similarityThreshold: plugin.settings.duplicateSimilarity,
				timeBudgetMs: plugin.settings.dupBucketBudgetMs,
				cacheEnabled: plugin.settings.dupCacheEnabled,
			}).open();
		},
	});
	plugin.addCommand({
		id: "open-error-log",
		name: "更好的仓库：打开错误与运行日志",
		callback: () => new ErrorLogPanel(plugin.app).open(),
	});

	// ── 批量属性 / 标签类 ───────────────────────────────────────
	plugin.addCommand({
		id: "bulk-props-current-folder",
		name: "更好的仓库：批量添加属性/标签（当前文件所在文件夹）",
		callback: () => {
			const file = plugin.app.workspace.getActiveFile();
			if (!file) return new Notice("没有打开的笔记，无法定位文件夹。");
			const folder = file.parent;
			openBulkPropsFor(plugin, folder ? [folder] : [file]);
		},
	});
	plugin.addCommand({
		id: "bulk-props-current-file",
		name: "更好的仓库：批量添加属性/标签（仅当前打开的笔记）",
		callback: () => {
			const file = plugin.app.workspace.getActiveFile();
			if (!file) return new Notice("没有打开的笔记。");
			openBulkPropsFor(plugin, [file]);
		},
	});
	plugin.addCommand({
		id: "bulk-props-undo",
		name: "更好的仓库：撤销上次批量操作（可连按，逐批回退）",
		callback: async () => {
			// 从撤销栈弹出栈顶一条（而非"只存一条、撤销即清空"）→ 连按本命令可继续往回退
			const top = plugin.popBulkUndo();
			if (!top) {
				return new Notice("没有可撤销的批量操作记录。");
			}
			const rec = top.record;
			const restored = await undoBulk(plugin.app, rec, top.req);
			const label = rec.label;
			// 审计闭环：撤销本身也是一次写操作（把 frontmatter 回滚），必须留痕。
			// 只记路径，不记字段名/值，避免私有字段内容进账本。
			auditLog.record({
				op: "properties-undo",
				files: rec.snapshots.map((s) => s.path),
				ok: restored > 0,
				detail: `撤销「${label}」：还原 ${restored} 篇`,
			});
			// 报告剩余可撤销批次：连按本命令即可继续往回退
			const left = plugin.bulkUndoStack.length;
			new Notice(
				`↩ 已撤销「${label}」，还原 ${restored} 篇笔记。` +
					(left > 0 ? `还可撤销 ${left} 批（再按一次继续回退）。` : "撤销栈已空。"),
				8000,
			);
		},
	});

	// ── 编号：级联补齐 / 新建编号子项 ─────────────────────────
	plugin.addCommand({
		id: "assign-numbering-cascade",
		name: "更好的仓库：分配编号（级联补齐父目录）",
		callback: async () => {
			const file = plugin.app.workspace.getActiveFile();
			if (!file) return new Notice("请先打开一个笔记。");
			const cfg = plugin.settings.autoOrganize?.numbering;
			if (!cfg || cfg.roots.length === 0) {
				return new Notice("尚未配置编号根，请先在「设置 → 整理与编号」里添加。");
			}
			const res = await assignNumberingCascade(plugin, file.path, cfg, (s) =>
				confirmCascadeSteps(plugin, s),
			);
			if (!res.ok) return new Notice(res.reason ?? "已取消。");
			new Notice(`已分配编号：${res.path}`);
		},
	});
	plugin.addCommand({
		id: "new-numbered-note-here",
		name: "更好的仓库：在此新建编号笔记",
		callback: async () => {
			const file = plugin.app.workspace.getActiveFile();
			if (!file || !file.parent) {
				return new Notice("请先打开一个笔记以定位父文件夹。");
			}
			const cfg = plugin.settings.autoOrganize?.numbering;
			if (!cfg || cfg.roots.length === 0) {
				return new Notice("尚未配置编号根，请先在「设置 → 整理与编号」里添加。");
			}
			const title = await promptNewNumbered(plugin.app, {
				title: "新建编号笔记",
				placeholder: "输入标题（不要填编号）",
			});
			if (title === null) return;
			const res = await createNumberedChild(
				plugin,
				file.parent.path,
				cfg,
				true,
				title,
				(s) => confirmCascadeSteps(plugin, s),
			);
			if (!res.ok) return new Notice(res.reason ?? "已取消。");
			new Notice(`已新建编号笔记：${res.path}`);
		},
	});
	plugin.addCommand({
		id: "new-numbered-folder-here",
		name: "更好的仓库：在此新建编号文件夹",
		callback: async () => {
			const file = plugin.app.workspace.getActiveFile();
			if (!file || !file.parent) {
				return new Notice("请先打开一个笔记以定位父文件夹。");
			}
			const cfg = plugin.settings.autoOrganize?.numbering;
			if (!cfg || cfg.roots.length === 0) {
				return new Notice("尚未配置编号根，请先在「设置 → 整理与编号」里添加。");
			}
			const title = await promptNewNumbered(plugin.app, {
				title: "新建编号文件夹",
				placeholder: "输入标题（不要填编号）",
			});
			if (title === null) return;
			const res = await createNumberedChild(
				plugin,
				file.parent.path,
				cfg,
				false,
				title,
				(s) => confirmCascadeSteps(plugin, s),
			);
			if (!res.ok) return new Notice(res.reason ?? "已取消。");
			new Notice(`已新建编号文件夹：${res.path}`);
		},
	});

	// ── 兼容旧命令 id（避免老用户热键/书签失效） ───────────────
	// ── 整理台 / 编号类 ───────────────────────────────────────
	plugin.addCommand({
		id: "open-organize",
		name: "更好的仓库：打开整理台（自动分类 / 顺位编号）",
		callback: () => {
			new AutoOrganizeModal(plugin).open();
		},
	});
	plugin.addCommand({
		id: "organize-current-file",
		name: "更好的仓库：为当前笔记分配编号",
		callback: async () => {
			const file = plugin.app.workspace.getActiveFile();
			if (!(file instanceof TFile)) return new Notice("请先打开一篇笔记。");
			const cfg = plugin.settings.autoOrganize;
			if ((cfg.numbering.roots ?? []).length === 0) {
				return new Notice("请先在「设置 → 整理与编号」里配置编号根文件夹。");
			}
			const res = planSingleNumbering(plugin.app, file, cfg.numbering);
			if (!res.ok) return new Notice(res.reason);
			const ok = await confirmAction(
				plugin.app,
				`即将把\n${res.from}\n重命名为\n${res.to}\n（编号 ${res.seq.join(".")}）\n\n只改名、不改动内容，已编号的文件不受影响。`,
				{ title: "分配编号", confirmText: "重命名", cancelText: "取消" },
			);
			if (!ok) return;
			plugin.suppressRenameRenumber = true;
			try {
				await plugin.app.fileManager.renameFile(file, res.to);
				new Notice(`已分配编号 ${res.seq.join(".")}`);
				plugin.store.refresh();
			} catch (e) {
				new Notice("分配失败：" + (e instanceof Error ? e.message : String(e)));
			} finally {
				plugin.suppressRenameRenumber = false;
			}
		},
	});
	plugin.addCommand({
		id: "organize-undo",
		name: "更好的仓库：撤销上次整理",
		callback: async () => {
			const rec = plugin.lastOrganizeRecord;
			if (!rec) return new Notice("没有可撤销的整理记录。");
			const ok = await confirmAction(
				plugin.app,
				`确定撤销「${rec.label}」？\n将把 ${rec.applied.length} 项还原到整理前的路径。\n（此次新建的空目录会保留，需手动删除）`,
				{ title: "撤销整理", confirmText: "撤销", cancelText: "取消" },
			);
			if (!ok) return;
			plugin.suppressRenameRenumber = true;
			try {
				const n = await undoOrganize(plugin.app, rec);
				plugin.lastOrganizeRecord = null;
				new Notice(`↩ 已撤销「${rec.label}」，还原 ${n} 项。`);
				plugin.store.refresh();
			} catch (e) {
				new Notice("撤销失败：" + (e instanceof Error ? e.message : String(e)));
			} finally {
				plugin.suppressRenameRenumber = false;
			}
		},
	});

	plugin.addCommand({
		id: "open-changelog-log-legacy",
		name: "更好的仓库：打开变动日志（兼容旧热键）",
		callback: () => {
			if (!plugin.changeSource) return new Notice("后端未就绪");
			void plugin.openChangelogLog();
		},
	});

	// 数据中心：查看写操作审计日志（重组/恢复/时间旅行/批量属性/批量替换）
	plugin.addCommand({
		id: "open-audit-log",
		name: "更好的仓库：查看操作审计日志",
		callback: () => {
			new AuditLogModal(plugin.app).open();
		},
	});

	// 数据中心：编年史 ledger 自检（时光回廊数据地基是否真的在记录）
	plugin.addCommand({
		id: "chronicle-stats",
		name: "更好的仓库：查看编年史统计",
		callback: async () => {
			const s = await chronicle.getStats();
			if (!s.total) {
				new Notice(
					"编年史暂无记录。开启后，新建/编辑/删除笔记、改变阅读状态、执行批量与重组操作都会写入账本。",
				);
				return;
			}
			const label: Record<string, string> = {
				"file.new": "新建",
				"file.del": "删除",
				"file.ren": "重命名",
				"act.edit": "编辑活跃",
				"read.set": "阅读变迁",
				"op.bulk": "批量属性",
				"op.replace": "批量替换",
				"op.reorg": "重组",
				"op.recover": "历史恢复",
			};
			const top = Object.entries(s.byKind)
				.sort((a, b) => b[1] - a[1])
				.slice(0, 5)
				.map(([k, v]) => `${label[k] ?? k} ${v}`)
				.join(" · ");
			const from = s.firstAt ? new Date(s.firstAt).toLocaleDateString() : "-";
			new Notice(
				`编年史：${s.total} 条 · 覆盖 ${s.monthKeys.length} 个月 · 始于 ${from}｜${top}`,
			);
		},
	});

	// 数据中心：清理冗余自动备份（_重组备份/_恢复备份/time-travel backup-*）
	plugin.addCommand({
		id: "clean-redundant-backups",
		name: "更好的仓库：清理冗余备份",
		callback: async () => {
			try {
				const removed = await plugin.cleanRedundantBackups();
				new Notice(
					removed > 0
						? `已清理 ${removed} 份过期备份（保留每个目录最近 3 份）`
						: "没有需要清理的过期备份",
				);
			} catch (e) {
				new Notice("清理备份失败：" + (e instanceof Error ? e.message : String(e)));
			}
		},
	});

	// 智能补全：手动唤起（移动端默认不自动弹，这条命令是它唯一的补全入口）
	plugin.addCommand({
		id: "completion-manual",
		name: "更好的仓库：手动唤起补全",
		editorCallback: (editor: Editor) => {
			const modal = new CompletionManualModal(plugin.app, editor, plugin);
			void modal
				.load()
				.catch(() => undefined)
				.then(() => modal.open());
		},
	});

	// 笔记重构（拆分 / 移动 / 合并，命令面板，仅 Markdown 编辑器激活时可用）
	registerNoteRefactorCommands(plugin);
	// 笔记重构 · 大纲视图（整篇大纲树 + 勾选 + 选目标笔记；与原光标模态并存，零回归）
	plugin.addCommand({
		id: "refactor-outline-view",
		name: "更好的仓库：笔记重构 · 大纲选择",
		editorCallback: (editor: Editor, view: MarkdownView | MarkdownFileInfo) => {
			const file = view.file;
			if (!file) {
				new Notice("请先打开一个笔记");
				return;
			}
			new NoteRefactorOutlineModal(plugin, file).open();
		},
	});
	// 摘录自动分流：把「日期汇总笔记」的 H1 子树按模板主题路由进主题收件箱
	// （`收件箱/联邦/联邦.md`…；超过目标字数自动开 `-2`）。见 文档储存/2026-10-08 方案 §7。
	plugin.addCommand({
		id: "refactor-route-split",
		name: "更好的仓库：摘录自动分流（当前文档）",
		editorCallback: () => {
			void runRouteFromActiveFile(plugin);
		},
	});
	// 二级细分：在已有的主题累积文件里再分一层（换模板 + 换路由根 + 层级下移，复用同一套机制）
	plugin.addCommand({
		id: "refactor-route-subsplit",
		name: "更好的仓库：就当前文件做二级分流（子主题）",
		editorCallback: () => {
			void runSubSplitFromActiveFile(plugin);
		},
	});
	// 分流是"一次动 1 源 + N 目标"的批量写，必须留一键回退；深度见设置 undoDepth
	plugin.addCommand({
		id: "refactor-route-undo",
		name: "更好的仓库：撤销上次摘录分流",
		callback: () => {
			void undoLastRoute(plugin);
		},
	});
	// 随机漫游笔记（按文件夹 / 标签范围随机打开一篇）
	registerRoamCommands(plugin);

	// S2 大纲领域：单一命令「先搜后建」，写入 H1 + 隐藏标记，留可撤销快照
	plugin.addCommand({
		id: "insert-outline-domain",
		name: "更好的仓库：插入大纲领域（先搜已有，再决定新建）",
		editorCallback: (editor: Editor, view: MarkdownView | MarkdownFileInfo) => {
			const file = (view as MarkdownView)?.file;
			if (!file) return new Notice("请先打开一个 Markdown 笔记");
			new DomainInsertModal(plugin.app, plugin, file, editor).open();
		},
	});
	plugin.addCommand({
		id: "undo-last-outline-domain-insert",
		name: "更好的仓库：撤销上次插入大纲领域",
		callback: () => {
			void undoLastDomainInsert(plugin.app, plugin.settings.storageDir)
				.then((r) => new Notice(r.message, 6000));
		},
	});
	plugin.addCommand({
		id: "open-domain-summary",
		name: "更好的仓库：大纲领域汇总（按领域看条目）",
		callback: () => new DomainSummaryModal(plugin.app, plugin).open(),
	});
	// S4：格式归一是写正文命令，闸门全在弹窗里（预览 / 备份 / 冻结 / 整批撤销）
	plugin.addCommand({
		id: "format-normalize",
		name: "更好的仓库：格式归一（先预览再批量改）",
		callback: () => new FormatNormalizeModal(plugin.app, plugin).open(),
	});
	plugin.addCommand({
		id: "undo-last-format-normalize",
		name: "更好的仓库：撤销上次格式归一（整批还原）",
		callback: () => {
			void undoLastNormalizeBatch(plugin.app, plugin.events, plugin.settings.storageDir)
				.then((r) => new Notice(r.message, 8000));
		},
	});
	// S6：变体体检只写词表 aliases，正文一字不动；闸门在弹窗里（二次确认 + 整批撤销）
	plugin.addCommand({
		id: "domain-variants",
		name: "更好的仓库：领域变体体检（只写词表别名，正文不动）",
		callback: () => new DomainVariantsModal(plugin.app, plugin).open(),
	});
	// VC-R4（R-E 变动叙事）：复制本月仓库脉搏摘要到剪贴板，不占视图、不依赖看板是否打开。
	plugin.addCommand({
		id: "copy-repo-digest",
		name: "更好的仓库：复制仓库脉搏摘要（本月仓库变化一句话）",
		callback: async () => {
			try {
				const now = new Date();
				const month = monthKey(now);
				const changes = (await plugin.getApi().getFileChanges({ month })) ?? [];
				const digest = buildRepoDigest({ changes, month, todayISO: dateKey(now) });
				const ok = await copyTextToClipboard(digest.text);
				new Notice(ok ? "仓库脉搏摘要已复制到剪贴板" : "复制失败，请检查浏览器剪贴板权限", 5000);
			} catch (e) {
				swallow("commands/copy-repo-digest", e);
				new Notice("复制仓库脉搏失败，详情见控制台", 5000);
			}
		},
	});
}

/**
 * 切换频道（命令用）：视图没开就先开，再让视图自己换 → 保证「命令 → 有反应」，
 * 而不是"视图没开时静默什么都不发生"。
 */
async function cycleChannel(plugin: VaultChangelog, dir: 1 | -1): Promise<void> {
	try {
		await plugin.activateView(CHANNEL_VIEW_TYPE);
		const leaf = plugin.app.workspace.getLeavesOfType(CHANNEL_VIEW_TYPE)[0];
		const view = leaf?.view as unknown as { cycleChannel?: (d: 1 | -1) => void } | undefined;
		view?.cycleChannel?.(dir);
	} catch (e) {
		// 打开失败时不弹错（命令面板不该因视图异常中断），但必须留痕，便于排查
		console.warn("[vault-changelog] 切换频道失败", e);
	}
}
