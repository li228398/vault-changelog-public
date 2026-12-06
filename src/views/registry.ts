// 视图注册表：集中声明所有自定义视图类型与对应工厂，避免在 main.ts 中散落 registerView 调用。
// 仅导出 registerViews(plugin)，由 main.ts.onload 调用。
import type { WorkspaceLeaf } from "obsidian";
import type VaultChangelog from "../main";
import { ChangelogPanelView, PANEL_VIEW_TYPE } from "./changelog-panel-view";
import { HomeView, HOME_VIEW_TYPE } from "./home/home-view";
import { ChangelogDashboardView, DASHBOARD_VIEW_TYPE } from "./changelog-dashboard-view";
import { ChangelogExplorerView, EXPLORER_VIEW_TYPE } from "./changelog-explorer-view";
import { BookshelfView, BOOKSHELF_VIEW_TYPE } from "./bookshelf-view";
import { ReadingProfileView, READING_PROFILE_VIEW_TYPE } from "./reading-profile-view";
import { TagTreeView, TAG_TREE_VIEW_TYPE } from "./tag-tree-view";
import { CalendarView, CALENDAR_VIEW_TYPE } from "./calendar-view";
import { ReadingCalendarView, READING_CALENDAR_VIEW_TYPE } from "./reading-calendar-view";
import { IncompleteNotesView, INCOMPLETE_VIEW_TYPE } from "./incomplete-notes-view";
import { StagingView, STAGING_VIEW_TYPE } from "./staging-view";
import { AiSearchView, AI_SEARCH_VIEW_TYPE } from "./ai-search-view";
import { CaptureInboxView, CAPTURE_INBOX_VIEW_TYPE } from "./capture-inbox-view";
import { TaskCenterView, TASK_CENTER_VIEW_TYPE } from "./task-center-view";
import { UnderlineView, UNDERLINE_VIEW_TYPE } from "./underline-view";
import { DocDupView, DOC_DUP_VIEW_TYPE } from "./doc-dup-view";
import { PropertyTreeView, PROPERTY_TREE_VIEW_TYPE } from "./property-tree-view";
import { KnowledgeMapView, KNOWLEDGE_MAP_VIEW_TYPE } from "./knowledge-map-view";
import { OutlineByDateView, OUTLINE_BY_DATE_VIEW_TYPE } from "./outline-by-date-view";
import { CardWorkspaceView, CARD_WORKSPACE_VIEW_TYPE } from "./card-workspace-view";
import { SyncRefsView, SYNC_REFS_VIEW_TYPE } from "./sync-refs-view";
import { ChannelView, CHANNEL_VIEW_TYPE } from "./channel-view";

/** 本次运行实际注册过的视图类型，供 onunload 逐个 detach，避免手写清单漏项（X-2）。 */
export const REGISTERED_VIEW_TYPES: string[] = [];

/** 注册全部自定义视图到 Obsidian 工作区。 */
export function registerViews(plugin: VaultChangelog): void {
	const reg = (type: string, make: (leaf: WorkspaceLeaf) => any): void => {
		if (!REGISTERED_VIEW_TYPES.includes(type)) REGISTERED_VIEW_TYPES.push(type);
		plugin.registerView(type, (leaf) => {
			const view = make(leaf);
			view?.containerEl?.classList?.add("vc-owned-view");
			view?.containerEl?.setAttribute("data-vc-view-type", type);
			return view;
		});
	};
	reg(HOME_VIEW_TYPE, (leaf: WorkspaceLeaf) => new HomeView(leaf, plugin));
	reg(PANEL_VIEW_TYPE, (leaf: WorkspaceLeaf) => new ChangelogPanelView(leaf, plugin));
	reg(DASHBOARD_VIEW_TYPE, (leaf: WorkspaceLeaf) => new ChangelogDashboardView(leaf, plugin));
	reg(EXPLORER_VIEW_TYPE, (leaf: WorkspaceLeaf) => new ChangelogExplorerView(leaf, plugin));
	reg(BOOKSHELF_VIEW_TYPE, (leaf: WorkspaceLeaf) => new BookshelfView(leaf, plugin));
	reg(READING_PROFILE_VIEW_TYPE, (leaf: WorkspaceLeaf) => new ReadingProfileView(leaf, plugin));
	reg(TAG_TREE_VIEW_TYPE, (leaf: WorkspaceLeaf) => new TagTreeView(leaf, plugin));
	reg(CALENDAR_VIEW_TYPE, (leaf: WorkspaceLeaf) => new CalendarView(leaf, plugin));
	reg(READING_CALENDAR_VIEW_TYPE, (leaf: WorkspaceLeaf) => new ReadingCalendarView(leaf, plugin));
	reg(INCOMPLETE_VIEW_TYPE, (leaf: WorkspaceLeaf) => new IncompleteNotesView(leaf, plugin));
	reg(STAGING_VIEW_TYPE, (leaf: WorkspaceLeaf) => new StagingView(leaf, plugin));
	reg(AI_SEARCH_VIEW_TYPE, (leaf: WorkspaceLeaf) => new AiSearchView(leaf, plugin));
	reg(CAPTURE_INBOX_VIEW_TYPE, (leaf: WorkspaceLeaf) => new CaptureInboxView(leaf, plugin));
	reg(TASK_CENTER_VIEW_TYPE, (leaf: WorkspaceLeaf) => new TaskCenterView(leaf, plugin));
	reg(UNDERLINE_VIEW_TYPE, (leaf: WorkspaceLeaf) => new UnderlineView(leaf, plugin));
	reg(DOC_DUP_VIEW_TYPE, (leaf: WorkspaceLeaf) => new DocDupView(leaf, plugin));
	reg(PROPERTY_TREE_VIEW_TYPE, (leaf: WorkspaceLeaf) => new PropertyTreeView(leaf, plugin));
	reg(KNOWLEDGE_MAP_VIEW_TYPE, (leaf: WorkspaceLeaf) => new KnowledgeMapView(leaf, plugin));
	reg(OUTLINE_BY_DATE_VIEW_TYPE, (leaf: WorkspaceLeaf) => new OutlineByDateView(leaf, plugin));
	reg(CARD_WORKSPACE_VIEW_TYPE, (leaf: WorkspaceLeaf) => new CardWorkspaceView(leaf, plugin));
	reg(SYNC_REFS_VIEW_TYPE, (leaf: WorkspaceLeaf) => new SyncRefsView(leaf, plugin));
	reg(CHANNEL_VIEW_TYPE, (leaf: WorkspaceLeaf) => new ChannelView(leaf, plugin));
}
