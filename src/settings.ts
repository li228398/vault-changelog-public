import { App, Notice, PluginSettingTab, Setting, TFile, normalizePath, setIcon } from "obsidian";
import { INCOMPLETE_VIEW_TYPE, TAG_TREE_VIEW_TYPE, DOC_DUP_VIEW_TYPE } from "./views/registry-constants";
import type VaultChangelog from "./main";
import type { HeatColorMode } from "./ui/components";
import type { ExportRecord } from "./ui/export-zip";
import type { MatchMode } from "./core/search-scan";
import type { ExprLevel } from "./core/search-expr";
import type { FilterChip } from "./core/search-filter";
import type { ChannelDef, ChannelMutedMap, ChannelSort } from "./core/channel-model";
import type { SearchFeedback } from "./core/search-feedback";
import { RepoDiffModal, CacheAdviceModal } from "./ui/repo-diff";
import { renderRoamScope } from "./ui/roam-scope";
import { renderFolderScope } from "./ui/folder-scope";
import { ReplaceModal } from "./ui/replace";
import { confirmAction } from "./ui/confirm";
import { renderDomainsPanel } from "./ui/domains-panel";
import { AutoOrganizeModal } from "./ui/auto-organize-modal";
import { RuleEditorModal, collectFolderPaths } from "./ui/rule-editor-modal";
import { FolderInputSuggest } from "./ui/folder-suggest";
import { describeMatch, type ClassifyRule } from "./core/auto-classify";
import {
	DEFAULT_CAPTURE_SETTINGS,
	ensureCaptureSettings,
	type CaptureSettings,
} from "./capture-inbox";
import { reconcileEmptyTabButtons } from "./ui/empty-tab-inbox-button";
// 块操作的首次引导（设置里打开总开关时立刻给一次）
import { maybeShowBlockGuide, resetBlockGuide } from "./ui/block-guide";
import { DEFAULT_NUMBERING_CONFIG, type NumberingConfig } from "./core/auto-number";
import { DOC_DUP_MIN_FLOOR } from "./core/doc-dup";
import { CHANGE_NAV_HIDE_MS, CHANGE_NAV_HIDE_MS_TOUCH } from "./core/change-thresholds";
import { clearBaselines } from "./core/stable-baseline";
import { getCrossDoc, type CrossBaselineWithHits } from "./ui/cross-doc";
import type { PropKind } from "./core/property-index";
import { setDefaultReadingPlanDays } from "./reading-status";
// 摘录自动分流的设置块：默认值与「逐字段兜底」都定义在 core/refactor-routing.ts，
// 保证「设置页读到的口径」与「执行层用的口径」是同一份，不会两处漂移。
import {
	DEFAULT_REFACTOR_PROFILE,
	DEFAULT_REFACTOR_ROUTING,
	SUB_TEMPLATE_FOLDER,
	normalizeRefactorRouting,
	parseTemplate,
	type RefactorRoutingProfile,
	type RefactorRoutingSettings,
} from "./core/refactor-routing";
import { collectLevelSections } from "./core/outline-sections";
import { FileSuggestModal } from "./commands/note-refactor";
import { swallow } from './core/swallow'

export type BackendStrategy = "auto" | "git" | "snapshot";

/** 自动分类 + 顺位编号的完整配置。 */
export interface AutoOrganizeSettings {
	/** 分类规则（数组顺序即优先级，先命中先移动） */
	rules: ClassifyRule[];
	numbering: NumberingConfig;
	/** 单次最多改动多少个条目（安全上限） */
	maxMoves: number;
}

/**
 * 未完成笔记的**自定义分组**（不是 Obsidian 文件夹）：一组匹配规则，命中的笔记归入该组。
 * 用于「平铺 / 分组」切换下的分类筛查（如「明清史」「待重写」这类自己的维度）。
 */
export interface NoteGroup {
	id: string;
	name: string;
	/** 组头强调色（CSS 颜色串；缺省走主题强调色） */
	color?: string;
	/** 标签规则（不含 #）。**支持含子标签**：#a/b 也算命中 #a（与标签树口径一致） */
	tags?: string[];
	/** 文件夹规则（相对 vault 根，含其子路径） */
	folders?: string[];
	/** 关键词规则（文件名或路径包含） */
	keywords?: string[];
	/** 排序（升序）。匹配也按此顺序取首个命中 —— 一篇只归一组，保证总数守恒 */
	order: number;
}

/**
 * 随机漫游笔记的范围：指定 / 排除 文件夹与标签。
 * 四项都为空 = 全库。标签匹配**含子标签**（填 种子数据 时 #种子数据/研究 也算命中）。
 */
export interface RoamScope {
	/** 只在这些文件夹内（含子路径）；空 = 不限 */
	includeFolders: string[];
	/** 排除这些文件夹（含子路径） */
	excludeFolders: string[];
	/** 只带这些标签；空 = 不限 */
	includeTags: string[];
	/** 排除带这些标签的笔记 */
	excludeTags: string[];
}

/**
 * 书架视图的工作范围：指定 / 排除文件夹。
 * 仅作用于书架及其全部统计（整理进度、阅读完成度、每月已读），不影响其它功能。
 * include 优先级高于 exclude（白名单内再命中 exclude 仍保留）。
 */
export interface BookshelfScope {
	/** 只在这些文件夹内（含子路径）；空 = 不限（用排除列表即可） */
	includeFolders: string[];
	/** 排除这些文件夹（含子路径）；适合临时文件、日记、素材、附件等不需要整理的目录 */
	excludeFolders: string[];
}

export interface IncompleteNotesSettings {
	/** 单篇目标字数（默认 20000），低于此值的笔记视为「未完成」 */
	targetWords: number;
	/** 排除的文件夹（相对 vault 根），其下笔记不计入达标考核，如 素材、附件、临时 */
	excludeFolders: string[];
	/** 排除的标签（不含 #），带这些标签的笔记不计入达标考核，如 日记、daily */
	excludeTags: string[];
	/** 本地手动忽略的笔记路径（用户确认「不再提示」的），不计入未达标 */
	ignoredPaths: string[];
	/**
	 * 顶部统计卡片是否收起（窄屏优先把高度让给笔记列表）。
	 * 视图内箭头切换后落盘，重开视图保持用户选择；缺省 false = 展开。
	 *
	 * @deprecated 2026-11-01 起「统计胶囊」并入头部卡，收起的是**整张头部卡**（含指标 + 筛选工具条），
	 * 新字段见 `headerCollapsed`。此字段保留只为兼容旧设置：读取时仍当作收起态兜底，写入时同步一份。
	 */
	cardsCollapsed?: boolean;
	/**
	 * 头部卡是否收起（2026-11-01）。
	 * 收起后卡片只剩标题一行（含「展开」按钮），指标胶囊与筛选工具条一起让位给列表。
	 */
	headerCollapsed?: boolean;
}

/** 用户备注的重要日期（在「按日期」树里命中文件加彩色竖条，并可看这批文件的活跃度） */
export interface ImportantDate {
	/** 稳定 id（用于颜色分配与去重） */
	id: string;
	/** 备注名（如「项目X启动」），可空 */
	label: string;
	/** 起：YYYY-MM-DD（含当天） */
	start: string;
	/** 止：YYYY-MM-DD；缺省 = 该日期起之后全部命中 */
	end?: string;
}

/** 增量导出·暂存区视图配置 */
export interface StagingSettings {
	/**
	 * 概览区（新增 / 修改 / 改名 / 已删除 / 净字数 / 已勾选 六张卡）是否收起。
	 * 视图内箭头切换后落盘，重开视图保持用户选择；缺省 false = 展开。
	 * 与「未完成笔记」的 cardsCollapsed 同构——窄屏侧栏把高度让给下方列表。
	 */
	summaryCollapsed?: boolean;
	/** 用户备注的重要日期列表 */
	importantDates?: ImportantDate[];
}

/** 读书日历视图配置（三处折叠状态落盘，重开视图保持用户选择） */
export interface ReadingCalendarSettings {
	/** 「读书日历」头卡是否收起（收起只留一行摘要）。缺省 false = 展开。 */
	headerCollapsed?: boolean;
	/** 月历是否收起为「本周」一行。缺省 false = 展开整月。 */
	calendarCollapsed?: boolean;
	/** 时间线统计行（完成度 / 进度 / 字数）是否收起。缺省 false = 展开。 */
	statsCollapsed?: boolean;
}

/** 待查片段（用于「找重复片段」：保存一段文本，之后可一键重跑检索其出现位置） */
export interface SavedPhrase {
	/** 稳定 id（删改用） */
	id: string;
	/** 片段原文（整串，不切词） */
	text: string;
	/** 保存时间 ISO */
	createdAt: string;
	/** 来源笔记路径（从编辑器选中文本保存时记录，便于回跳；旧数据可缺省） */
	sourcePath?: string;
	/** 备注名：片段原文太长时用它认人（可空） */
	note?: string;
}

export interface VaultChangelogSettings {
	/** 设置页上次停留的分区：切 tab 落盘，重开设置页回到这里而不是第一项。 */
	settingsTab?: string;
	// 后端策略：auto 自动探测 / git 强制 / snapshot 强制
	backendStrategy: BackendStrategy;
	// 月度目标（用于看板「写作画像」目标进度环 + 月末线性预测）
	monthlyWordGoal: number;
	// 月度新增文件数目标（与字数目标并存，可只设其一）
	monthlyFileGoal: number;
	// 情境化默认视图：打开看板时按时间/场景自动选择落地月份与聚焦维度
	contextualDefault: boolean;
	// 快照存储目录（相对 vault 根，须加入 .gitignore）
	storageDir: string;
	// 快照是否 gzip 压缩（pako，纯 JS）
	compressSnapshots: boolean;
	// 单文件保留快照上限
	maxSnapshots: number;
	// 月度保底版本覆盖的「最近自然月」窗口
	monthlyFloorMonths: number;
	// 单文件当日版本软上限
	dailySoftCap: number;
	// 智能保留
	pruneSmart: boolean;
	// 快照物理占用硬上限（MB）：超过后按「最旧可删版本优先」裁剪回上限内，受保留策略保护
	snapshotStorageCapMB: number;
	// 视为「重要版本」的改动行数阈值
	pruneSignificantLines: number;
	// 分级上限：最近 N 天内的历史版本不受上限约束
	recentKeepDays: number;
	// 看板「收件箱」中用户已选择「忽略」的提醒项 key 列表
	dismissedInbox: string[];
	// 仅追踪的扩展名（默认只追踪 .md）
	trackExtensions: string[];
	// 忽略的文件夹（相对 vault 根）
	ignoreFolders: string[];
	// 排除带这些 Obsidian 标签的文件
	excludedTags: string[];
	// 基线模式：scan 建立真实时间基线 / skip 仅记录未来变更
	baselineMode: "scan" | "skip";
	// 自动回收冗余基线
	autoPruneBaselines: boolean;
	// 陈旧提醒阈值（天）
	staleThresholdDays: number;
	// 收件箱：久未记录版本的天数阈值（原来硬编码 7）
	attentionStaleRecordDays: number;
	// 收件箱：本地缓存告警阈值（MB，原来硬编码 5）
	attentionCacheMb: number;
	// R-A 冷文件归档的目标目录（代码里原本完全没有「归档区」概念）
	coldArchiveFolder: string;
	// 启动时若检测到陈旧笔记，弹出提示
	staleReminderOnStartup: boolean;
	// 重复文件检测：是否纳入「近似重复」
	detectApproxDuplicates: boolean;
	// 近似重复的 Jaccard 相似度阈值（0~1）
	duplicateSimilarity: number;
	// 3.1a：重复检测近似比对的时间预算（毫秒），默认 15000；越大越准但越慢
	dupBucketBudgetMs: number;
	// 3.1b：重复检测结果落盘缓存开关，默认 true；关闭则每次全量重扫
	dupCacheEnabled: boolean;
	// 编年史 ledger（时光回廊数据地基）总开关，默认开。
	// 关掉后不再记录生命周期事实；已记录的按月分片保留，不会删除。
	chronicleEnabled: boolean;
	// 热力图固定分级阈值：4 个升序正整数
	heatThresholds: number[];
	// 热力图配色模式
	heatColorMode: HeatColorMode;
	// 打开看板时自动扫描近期相似文档，提示疑似合并/拆分/重组
	autoSuspectDetect: boolean;
	// 打开重复文件卡时是否自动跑 O(n²) 全库比对；默认关，改为手动「开始检测」
	dupAutoScan: boolean;
	// 变动浏览器是否显示合并/拆分/重组事件徽章
	explorerEventBadges: boolean;
	// 原生文件浏览器增强：文件夹/文件行追加字数·链接·已读进度（x/y）
	explorerEnhance: boolean;
	// 字数显示格式：full=完整数字（1,239,478）；short=缩写（1023.95w，小数点后两位）
	wordCountFormat: "full" | "short";
	// 整文件夹已读：给该文件夹行加醒目徽章（✓ + 强调色 + 行内高亮）
	explorerAllReadHighlight: boolean;
	// 文件浏览器：未完成笔记按进度四档着色（越接近目标越醒目；已读行不叠加，让 ✓ 说话）
	explorerIncompleteMark: boolean;
	// 文件浏览器：未完成笔记行尾显示进度百分比徽标（默认关：与着色信息重复，留给要数字的人）
	explorerIncompleteBadge: boolean;
	// 使用轨迹：记录文件打开次数/时间（纯本地）。总开关。
	usageTrack: boolean;
	// 文件浏览器：在文件行第二行显示用量痕迹（今日读过 / 常返 / 久未打开）
	explorerUsageTrace: boolean;
	// 文件浏览器：打开库时默认展开全部文件夹（子夹不用逐层点；手动折叠的会保持折叠）
	explorerAutoExpand: boolean;
	// 卡片工作台：收藏的导航条目（folder / tag / usage）
	cwFavorites: Array<{ kind: string; value: string }>;
	// 卡片工作台：卡片盒（保存的筛选视角 + 独立排序分组 + 手动增删）
	cwBoxes: CardBoxSettings[];
	// 卡片工作台：导航与卡片标题不截断（换行显示全名）。窄侧栏下会更占高度。
	cwFullNames: boolean;
	// 卡片工作台：打开视图后**后台预热**三插件联动数据（星标高亮块 / 收藏大纲 / 阅读路标），
	// 让点开联动行时秒出。预热延后 2.5s 且分批让位；关掉则完全按需（点开那一行才加载）。
	cwPreheatLinks: boolean;
	// 卡片工作台：批量模式下「点卡片」的语义。true（默认）= 打开笔记（勾选请点左上角
	// 小方块，或 Ctrl/Cmd+点、Shift 连选）；false = 旧行为（点卡片即勾选）。
	cwBatchClickOpen: boolean;
	// 大纲收录总开关（导入文件 / 粘贴文本 → 时间跨文档大纲条目）
	outlineCaptureEnabled: boolean;
	// 收录的最大标题层级（1–6，默认 3：H1–H3 视为一篇文章/章节；H4+ 多为文章内小节）
	outlineCaptureMaxLevel: number;
	// 粘贴收录方式：silent=静默收录+可撤销（默认）/ confirm=弹预览框 / off=关
	outlineCapturePasteMode: "silent" | "confirm" | "off";
	// 「改名算同一条」窗口（秒）：这段时间内改标题 = 覆盖原条目而不是新增；0 = 关闭（每次改名都新增）
	outlineCaptureRenameMergeSec: number;
	// 视图打磨（2026-10-15）：「时间跨文档大纲」侧栏视图的日历是否收起（视图内可切换，重启记住）。
	// 默认展开 —— 日历是选日期的主入口，收起后只能靠按钮挪天。
	outlineCalCollapsed: boolean;
	// 视图打磨（2026-10-15）：跨时间大纲里被用户折叠的文件分组（vault 相对路径）。
	// 视图重建后仍保持；切换日期不重置（同一文件点折叠一次就一直是折叠态，直到再点开）。
	outlineCollapsedFiles: string[];
	// 当日大纲的展示方式（2026-10-22）：file = 按文件分组（默认）/ timeline = 按收录时刻
	outlineGroupMode: "file" | "timeline";
	// 时间轴口径（2026-10-23）：recorded=收录时刻 / written=真实写作日（只读，快照证据）
	outlineTimelineBasis: "recorded" | "written";
	// 日期口径（2026-10-23）：created = 大纲自己的创建时间（默认）/ import = 文件进库那天
	outlineDateBasis: "created" | "import";
	// 大纲补录：扫描窗口（天）。默认 7 天，见 文档储存/2026-10-23/大纲补录与写作时间轴-实施规范.md
	outlineBackfillDays: number;
	// 卡片工作台：「属性」分区显示哪些 frontmatter 属性（有序，用户自选）。
	// 空 = 不显示该分区——不是全部属性都往导航里堆（用户 2026-10-13）。
	cwPropertyTree: string[];
	// 卡片工作台：隐藏的导航分区 id（folder/tag/usage/fav/box/links…）。缺省全显示。
	cwHiddenSections: string[];
	// 卡片工作台：持久化的折叠集合（分区 id 或 "folder:<路径>" / "tag:<路径>"）。
	cwCollapsed: string[];
	// 卡片工作台：单面板模式——只显示卡片区（导航收起）。窄侧栏/移动端必需，参考插件同款行为。
	cwNavCollapsed: boolean;
	// 卡片工作台：导航栏宽度（px，可拖拽调节；默认 240）。
	cwNavWidth: number;
	// 仓库优化模块（大库向）：正文搜索改用「按需扫描 + 内容 LRU 缓存 + 落盘缓存」，
	// 不建倒排索引（实测全库 83.6MB 扫描约 0.11s，而全量 bigram 倒排要 14.6GB 内存）。
	cwRepoOptimize: boolean;
	// 卡片工作台：搜索历史（最近在前，最多 10 条）。
	cwSearchHistory: string[];
	// 编辑器内联 diff
	editorInlineDiff: boolean;
	/**
	 * 2026-10-07：内联 diff 的视觉档位。
	 * - "full"（默认）：左侧强调条 + 淡背景（原来的样子）；
	 * - "slim"：**只左侧强调条**。为什么要有这一档：正文底色这个语义槽已经很挤
	 *   （跨文档虚线 / 本文重复三色 / 划线 / 当前行高亮都在往正文上铺），
	 *   且长文滚动时背景色块闪烁感强、移动端屏幕窄色块占比更大 ——
	 *   侧边条只占 3px，信息不丢但不抢阅读。
	 */
	editorDiffStyle?: "full" | "slim";
	// 编辑器内「重复片段」高亮：把**当前文档内部**重复出现的片段用区间底色标出（纯只读装饰，不改正文）
	// 2026-10-04 起**默认开启**：触发条件本就苛刻（忽略标点/空白/全半角/大小写后连续 ≥20 字、且出现 ≥2 次），
	// 关着反而让人以为功能没生效（用户实测"复制内容没有任何变化"）。
	docDupHighlight: boolean;
	// 重复片段判定阈值：归一化后连续多少个字符完全相同才算重复（默认 20）
	docDupMinLength: number;
	// 重复判重是否忽略双链 / 嵌入（默认 true，用户 2026-10-13 要求「双链这种需要忽略」）
	docDupIgnoreLinks: boolean;
	// 重复判重是否忽略**标题行 / 大纲**（默认 true，用户 2026-10-16：
	// 标题重复交给「超级大纲」那条线标，这里避让 —— 否则同一行会叠两套样式）
	docDupIgnoreHeadings: boolean;
	/** 跨文档「相似」片段的相似度阈值（0~1，默认 0.92，越大越严）。 */
	fragNearThreshold?: number;
	/** 跨文档「相似」片段的最小长度（默认 40，比"完全相同"高一倍 —— 短片段的相似几乎都是噪声）。 */
	fragNearMinLength?: number;
	// 手动忽略的重复片段：存**归一化文本的指纹**（不是位置）——
	// 位置会随编辑漂移，指纹只要"还是那句话"就一直有效，且与判重口径完全同源。
	docDupIgnored: { hash: string; preview: string }[];
	/**
	 * 跨文档重复的**基准清单**（用户手动标记的片段 + 上次扫描到的位置）。
	 * 刻意放设置里而不是另开文件：条目少（上限 2000 量级）、只存「文件+行号+短摘录」，
	 * 不存正文。**不主动扫描** —— 只有执行标记 / 重新扫描命令时才跑。
	 */
	crossDocBaselines?: CrossBaselineWithHits[];
	/**
	 * 已忽略的跨文档片段（2026-10-29 BH-38，用户选 B 口径）：
	 * 键是**基准归一化文本的指纹**，命中一次即「这段文字的所有出现都不再提示」
	 * （与 `docDupIgnored` 同一套 hashNormText 口径，不是「只忽略某一处」）。
	 * 只影响渲染与命中查询，**不删基准数据** —— 取消忽略后原样回来。
	 */
	crossDocIgnored?: { hash: string; preview: string }[];
	// 默认值由「关」改「开」时的一次性迁移标记（同 changeRulerSideMigrated）：迁过即永久尊重用户手动选择。
	docDupHighlightMigrated?: boolean;
	// 编辑器右侧「变更总览条」：按行号比例标出新增/修改的行（纯覆盖层，不改文档）
	editorChangeRuler: boolean;
	// 总览条贴哪一侧：left=编辑器左缘（默认，让开右侧的悬浮大纲 / minimap 等悬浮层） / right=右缘
	changeRulerSide: "left" | "right";
	// 总览条（与文档内行背景共用）的 diff 基线口径：lastStable=最近稳定版本（默认）/
	// prevStable=上一个稳定版本 / monthFirst=本月第一个版本（用户 2026-10-14）
	changeRulerBaseline?: "lastStable" | "prevStable" | "monthFirst";
	// 侧别迁移标记：2026-10-04 起默认侧别由「靠右」改为「靠左」（右侧常被悬浮大纲等插件占用）。
	// 用本标记保证只自动迁移一次 —— 迁过之后，用户在设置里的手动选择被永久尊重，不再被覆盖。
	changeRulerSideMigrated?: boolean;
	// 总览条精确模式：默认按行号比例（不随滚动跳动）；开启后按像素高度贴合原生滚动条（滚动中冻结）
	changeRulerPrecise: boolean;
	// 总览条「改动块合并」阈值（行）：两处改动之间只隔这么多行未变就并成一条色块。
	// 0 = 不合并（照实画）/ 1 = 默认 / 2 = 更激进。只影响总览条观感，真实行范围不变。
	changeRulerMergeGap: 0 | 1 | 2;
	// 总览条替代原生滚动条：隐藏编辑器原生滚动条（改用总览条拖动滚动）。默认关。
	changeRulerHideNativeScrollbar: boolean;
	// —— 标记层 / 章节 / 缩略图（2026-10-10）——
	/** 搜索命中标记（命令「把选中内容标为搜索命中」设置）是否显示。 */
	changeRulerMarkSearch: boolean;
	/** 待办标记：未勾选任务 + TODO/FIXME/XXX 关键字。 */
	changeRulerMarkTodo: boolean;
	/** 章节色带：按顶层标题分区铺淡底色。 */
	changeRulerSections: boolean;
	/** 文档缩略图：把条子加宽，按行长度画抽象缩略。 */
	changeRulerMinimap: boolean;
	/** 缩略图宽度（px）。 */
	changeRulerMinimapWidth: number;
	/** 悬停时显示该处改动首行内容预览。 */
	changeRulerPreview: boolean;
	/** 变更导航浮条（「↑ 3/12 ↓」）：off=关 / auto=触发式浮现、无操作后自动淡出（默认，延时见 core/change-thresholds）/ always=常驻。 */
	changeRulerNavBar?: "off" | "auto" | "always";
	/** 书签（按文件路径持久化；行文本锚定，行号漂移可归位）。 */
	changeRulerBookmarks: Record<string, { line: number; text: string }[]>;
	// 文档内时间旅行
	editorTimeTravel: boolean;
	// 时间旅行：在文档内写入隐藏时间戳注释（只管注释，不管新建文件的可见标记）
	editorTimeTravelEmbed: boolean;
	// 时间旅行：把隐藏时间戳注释渲染成可见的日期小药丸
	timeTravelMarkersVisible: boolean;
	// 新建文件时，在该文档正文顶部写入一行可见日期标记（> 📌 YYYY-MM-DD 新增 · 更好的仓库）
	// 与 editorTimeTravelEmbed 解耦：前者是「隐形、按需」，后者是「可见、全自动」，性质完全不同
	stampNewFileMarker: boolean;
	// 三.F 正向聚合：只看这些文件夹（逗号分隔）下的变动
	includeFolders: string;
	// 三.F 正向聚合：只看带这些标签的笔记变动
	includeTags: string;
	// 定时周报 / 月报推送
	weeklyReport: boolean;
	monthlyReport: boolean;
	lastWeeklyReport?: string;
	lastMonthlyReport?: string;
	// 周/月报「存为笔记」（默认开）：把富摘要写成 vault 里的笔记，而非只弹通知
	reportAsNote: boolean;
	// 周/月报笔记存放目录（相对仓库根，自动创建）
	reportFolder: string;
	// 存为笔记的同时是否仍弹 Notice
	reportAlsoNotice: boolean;
	// 大改 / 重构主动提醒（每天最多一次）
	bigEditRemind: boolean;
	// 大改判定阈值：单篇净字数绝对值
	bigEditWords: number;
	// 上次大改提醒时间（ISO，用于 24h 去重）
	lastBigEditRemindAt?: string;
	// 文档划线 <u> 的呈现样式：实线 / 虚线 / 荧光笔底纹
	underlineStyle: "line" | "dashed" | "marker";
	// 右侧栏「文档划线」列表里片段文字的字号
	underlineFontSize: "small" | "normal" | "large";
	// 列表里每段默认露出几行（2 / 3 / 5），更长的可点「展开全文」
	underlineClampRows: 2 | 3 | 5;
	// 批量操作撤销栈深度：最近多少批「批量属性/标签」可被撤销（1–10）
	bulkUndoDepth: number;
	// 上次打开插件的时间（ISO 时间戳）
	lastOpenAt?: string;
	// 最近导出记录（按日期区间）
	exportHistory: ExportRecord[];
	// 导出后自动写入导出日志文件
	logExportToLog: boolean;
	// 自定义导出目录
	exportDir: string;
	// 导出日志中是否包含被删除的文件记录
	logDeletedFiles: boolean;
	// 导出 ZIP 自动清理：保留最近 N 个
	maxExportZips: number;
	// —— 导出批次属性写入笔记（2026-10-15，方案 v2；默认关，需显式授权第二个受管字段）——
	// 导出后是否把「导出日期 · 版本号 · 字数」写进每篇被导出笔记的受管字段（可移植镜像）
	exportBatchFieldEnabled: boolean;
	// 受管字段名（默认「文件导出批次」）
	exportBatchFieldName: string;
	// 每篇只保留最近 N 条批次记录（超出丢最旧）
	exportBatchFieldKeep: number;
	// 事件存储（events.json）容量上限
	maxEvents: number;
	// 看板/面板标题使用衬线字体
	useSerifHeadings: boolean;
	// 整理计划列表（书架视图「整理计划」卡片）
	readingPlans: ReadingPlan[];
	// 当前选中的活跃计划 id
	activePlanId?: string;
	// 移动端「文件历史」版本链布局：compact=旧版紧凑列表（默认）/ event=对齐 Obsidian 同步版本历史的事件流高密度布局
	mobileHistoryLayout: "compact" | "event";
	// 标签树文档条：第三行其它标签显示模式（off=隐藏 / 3=最多3个 / all=全部换行）
	tagTreeOtherTags: "off" | "3" | "all";
	// 标签树文档条：是否显示条目间淡分隔线并加大行距
	tagTreeRowSeparator: boolean;
	// 标签树：专属命名空间根（如 关键词 / 高亮块），渲染时跳过该根、从二级展示，防单一根 + 海量子值坍缩
	tagTreeSkipRoots: string[];
	// 标签树：单分支直接子标签上限（兜底），超过则默认折叠 + 懒渲染
	tagTreeBranchCap: number;
	// 标签树：已折叠的标签 full 路径（含「无标签」），重开视图保持
	tagTreeCollapsedKeys?: string[];
	// 标签树：完全忽略的标签根（如 高亮块），从树中剔除，使文档标签与高亮块标签分开
	tagTreeIgnoreTags: string[];
	// 知识地图：领域分类标签根（可多个，逗号分隔）。根后第 1 段＝领域，第 2 段＝关键词
	kmTagRoots: string[];
	// 知识地图：增长折线图默认口径（monthly=月增量 / cumulative=累计）
	kmGrowthMode: "monthly" | "cumulative";
	// 局部关系（标签树聚焦模式）：关系来源开关与规模参数（2026-11-17）
	/** 旧的「每个标签一节」同标签笔记，默认关——已被「共享关键词」节吸收，避免重复 */
	showTagSiblings?: boolean;
	/** 是否显示共享关键词邻居（默认开，主力来源） */
	relShowKeyword?: boolean;
	/** 是否显示同领域弱关系（默认开，排最后）*/
	relShowDomain?: boolean;
	/** 是否显示出链/反链（默认开；用户不用双链时可关掉这份噪音） */
	relShowLinks?: boolean;
	/** 是否显示同批变更（共变，P2；默认开） */
	relShowCochange?: boolean;
	/** 共变扫描窗口（月），P2 用 */
	relCochangeMonths?: number;
	/** 单提交文件数超此值整条丢弃（批量/迁移噪音），P2 用 */
	relMaxFilesPerCommit?: number;
	/** 共同提交数下限，P2 用 */
	relMinShared?: number;
	// 自动分类 + 顺位编号
	autoOrganize: AutoOrganizeSettings;
	/** 摘录自动分流（按模板主题把日期汇总笔记的 H1 子树路由到主题收件箱） */
	refactorRouting: RefactorRoutingSettings;
	// 未完成笔记视图配置
	incompleteNotes: IncompleteNotesSettings;
	/** 增量导出·暂存区视图配置 */
	staging?: StagingSettings;
	/** 读书日历视图配置（三处折叠状态落盘，重开视图保持） */
	readingCalendar?: ReadingCalendarSettings;
	/**
	 * 各视图「头部卡」的收起状态（2026-11-02 统一入口，key = 视图短名）。
	 *
	 * 用途：头部统一走 `ui/header-card.ts` 后，每个视图都要一个落盘位。**不为每个视图新增
	 * 一个专属字段**（十个视图十个字段＝十处默认值 + 十处迁移），统一放这张表；老视图已有的
	 * 专属字段（`incompleteNotes.headerCollapsed` / `readingCalendar.headerCollapsed` /
	 * `staging.summaryCollapsed`）保持原样读取，不搬（用户已落盘的值不该因为重构而丢）。
	 */
	headCollapsed?: Record<string, boolean>;
	/** 待查片段清单（找重复片段用：保存一段文本，之后一键重跑检索其出现位置） */
	savedPhrases?: SavedPhrase[];
	/** 未完成笔记的自定义分组（空数组 = 尚未定义分组，分组视图里全部落在「未分组」） */
	incompleteGroups: NoteGroup[];
	/** 笔记路径 → 分组 id 的**手动固定**，优先于规则匹配（兜住规则覆盖不到的长尾特例） */
	pinnedGroups: Record<string, string>;
	/** 随机漫游笔记的范围（文件夹 / 标签的指定与排除） */
	roam: RoamScope;
	/**
	 * 2026-10-07：点击内联 diff 的变更行时，弹出「这段改了什么」小卡片。
	 * **默认关闭** —— 不打开就是原来的行为（只染色，点了没反应）。
	 * 打开后：点变更行显示这段的改前 / 改后 + 基线日期 + 复制按钮（只读，不改文档）。
	 */
	editorDiffTapPeek?: boolean;
	/** 随机漫游：防重复（本轮不重复）+ 越久未看权重越高。默认开；关 = 纯随机（旧行为）。 */
	roamSmart?: boolean;
	/** 随机漫游：每篇「上次被抽中」的时间戳（ms）——用于越久未看权重越高。 */
	roamSeen?: Record<string, number>;
	/** 随机漫游：本轮已抽中的路径（防重复）；一轮抽完自动清空重开。 */
	roamRound?: string[];
	/** 书架视图的工作范围：指定 / 排除文件夹。仅作用于书架及其全部统计。 */
	bookshelf: BookshelfScope;
	/** 属性浏览器的工作范围：指定 / 排除文件夹。仅作用于属性浏览器视图及其批量动作。 */
	propertyTreeScope: BookshelfScope;
	/** 属性浏览器：按名称忽略的属性（不在列表显示）。 */
	propertyTreeIgnored: string[];
	/** 属性浏览器：按类型忽略的属性（如 date/datetime）。 */
	propertyTreeIgnoredKinds: PropKind[];
	// 「插入阅读到」标记形态：callout=醒目可折叠块 / list=普通列表项 / heading=二级标题（进大纲可点击跳转，但会在光标处插入标题）
	readingMarkStyle: "callout" | "list" | "heading";
	// 缺「计划日期」时自动补的默认在读周期（天）：开始 / 已读日期 + N 天作为默认结束日期
	defaultReadingPlanDays: number;
	// 每日整理目标（篇）：书架「已读统计」卡里「今日整理」进度条的分母。
	// 0 = 不单独设目标（此时若存在有效整理计划，自动用计划的每日需求量 needPerDay 兜底）。
	dailyReadGoal: number;
	// 阅读会话采集（阅读详情"阶段二"）：自动记录每篇的阅读时长 / 次数 / 最后阅读时间（独立存储，不写 frontmatter）
	readingSessionEnabled: boolean;
	// 空闲封顶（分钟）：连续无输入超过此时长即停止累计，防挂机虚增
	readingIdleCapMin: number;
	// 阅读会话数据保留天数（独立存储，超期日文件自动裁剪，防膨胀）
	readingSessionRetentionDays: number;
	// 功能菜单「常用 · 快捷入口」置顶项：key 格式 view:<type> / modal:<id>
	pinned: string[];
	// 高级搜索：收藏的搜索式（命名 + 关键词 + 模式 + 筛选 chip）
	savedSearches: SavedSearch[];
	// 频道视图：自建频道（领域派生频道不落盘，每次按标签现算）
	channels?: ChannelDef[];
	// 频道视图：「不再推荐」排除表 —— channelId → [{path, until}]，30 天自动过期
	channelMuted?: ChannelMutedMap;
	// 频道视图：派生频道的排序偏好（派生频道每次重建，排序不能只存在对象上）
	channelPrefs?: Record<string, { sort?: ChannelSort }>;
	// 频道视图：每个频道被点开的累计次数（本机统计，帮用户看出自己常看哪几个）
	channelViewCounts?: Record<string, number>;
	// 频道视图：每篇文档被打开预览的累计次数（按路径，跨频道合并）
	channelPeekCounts?: Record<string, number>;
	// 频道视图：上次选中的频道 id（重开视图接着刷）
	channelLastId?: string;
	// 高级搜索：收藏的单条结果（被星标的笔记路径）
	favoriteNotes: FavoriteNote[];
	// 高级搜索：最近搜索历史（最新的在前；可置顶；去重、封顶）
	searchHistory: SearchHistoryItem[];
	/**
	 * 高级搜索：结果反馈（2026-10-06）。五项评判 = 置顶 / 收藏 / 稍后处理（**全局**）
	 * + 相关 / 不相关（**只对本次检索生效**，靠 queryHash 归因）。
	 * 语义与权重算法见 core/search-feedback.ts（纯函数，权重表有单测钉死）。
	 * 可选：旧 data.json 无此字段时按空数组处理。
	 */
	searchFeedback?: SearchFeedback[];
	// 高级搜索：复制结果的链接格式（wiki / path / md）
	copyFormat: CopyFormat;
	// 高级搜索：「复制全部」的范围（all / visible）
	copyScope: CopyScope;
	// 高级搜索：结果列表自动标注「内容完全相同」的重复项（默认关，怕吵的人关掉）
	searchResultDupMark?: boolean;
	// 高级搜索：手动忽略的重复结果组（按归一化文本指纹记住；与 docDupIgnored 同源算法但独立存储，不污染文档内重复语义）
	searchDupIgnored: { hash: string; preview: string }[];
	// 高级搜索：结果列表「近似重复」标重（相似但不完全一致也归为一组）。默认关——精确已覆盖多数场景，近似易误标且开销更大。
	searchResultDupNear?: boolean;
	// 近似重复相似度阈值（0~1，默认 0.9）。仅当 searchResultDupNear 开启时生效。
	searchResultDupNearThreshold?: number;
	/** 捕获箱（收件箱）配置：根目录 / 日期命名样式 / 同日多文件策略 / 全局落箱开关 */
	capture: CaptureSettings;
	// 任务中心：分组模式（按日期=**逐日分组**，组头形如「2026年10月5日 · 今天」/ 按文件聚合），视图内切换后记忆到这里
	taskCenterGroupMode: "date" | "file";
	// 任务中心：折叠状态跨会话记忆（显式折叠 / 显式展开的组 key）。空 = 按默认规则（未来日期组默认折叠）
	taskCenterCollapsedKeys?: string[];
	taskCenterExpandedKeys?: string[];
	// 任务中心顶部「全局中枢」展开状态（2026-11-26）：默认收起，只留一行摘要，
	// 避免四块卡（脉搏/泳道/矩阵/快捷入口）把下面的待办挤出首屏
	hubOverviewExpanded?: boolean;
	// 任务中心：内联日期属性 key 列表（有序=优先级），设置页可自由维护
	taskCenterInlineDateProps: string[];
	// 任务中心：已完成待办是否收进来（2026-10-23 用户拍板）。默认收 —— 沉底成默认折叠的组，
	// 不进「共 N 项 / 逾期 / 今天」统计；关掉就回到以前的"只看未完成"
	taskCenterShowDone?: boolean;
	// 任务中心：每篇笔记最多带多少条已完成（默认 20）：老笔记可能几十上百条，全摊会淹没真正待办
	taskCenterDonePerFile?: number;
	/** 首页：启动时在新标签打开首页（默认关）。已有首页标签不重复开。 */
	homeOpenOnStartup?: boolean;
	/** 首页：启动时在新标签打开首页（默认关）。已有首页标签不重复开。 */
	/** 智能自动补全：范围与触发 / 匹配 / 排序配置（旧数据缺省 → 由 normalizeCompletion 补默认）。 */
	completion?: CompletionSettings;
	/** 轻量排版整理（Linter）：空行规范化 + 写入修改时间属性（旧数据缺省 → 由 DEFAULT_LINT_SETTINGS 补默认）。 */
	linter?: LinterSettings;
	// ── 块操作（Notion 式块手柄，v1）──────────────────────────
	// **默认关**：不开就与以前完全一样（B0 拍板第 4 项）。设置页分区见 B6。
	blockOpsEnabled?: boolean;
	// 删除块要不要二次确认（B0 拍板第 2 项：要；动作条上是"点两下"，命令面板走确认弹窗）
	blockOpsConfirmDelete?: boolean;
	// 桌面手柄形态："row" = 行首小按钮（hover 出现，推右约 18px）/ "gutter" = 左侧独立列（不推文字）
	blockOpsDesktopStyle?: "row" | "gutter";
	// 移动端行首内联手柄（2026-10-20 改：不再单占左侧一列）：
	//   "all"     = 视口内每个块都画、始终可见（默认；当前块实心、其余淡显）
	//   "current" = 只画当前块
	//   "off"     = 不画（只剩命令面板入口）
	blockOpsMobileHandles?: "all" | "current" | "off";
	// 移动端手柄的触摸触发时机（2026-10-25 加，治"划过就误触"）：
	//   "release" = 抬手才开（默认）：按下只给反馈，抬手且没滑走才开条；手指一动就取消
	//   "press"   = 按下即开（旧行为）：响应最快，但滚动起手落在手柄上就会弹菜单
	blockOpsHandleTrigger?: "release" | "press";
	// 移动端手柄**轻点**行为（2026-10-25 加，可选）：
	//   "open"   = 轻点就开动作条（默认，现状）
	//   "cursor" = 淡档手柄（非当前块）轻点只把光标放进这一块；开条靠长按或先让它变当前块
	// 用途：手柄站在段落行首，想点"第一个字"时不至于弹出菜单。
	blockOpsHandleTap?: "open" | "cursor";
	// 旧的"开/关行首触摸带"（2026-10-20 前）：只在老库迁移时读一次，迁完即删
	blockOpsMobileBand?: boolean;
	// 多选上限（块数）；超过会拒绝并提示分批（报告 §4.6）
	blockOpsSelectLimit?: number;
	// 首次引导：开启后第一次进编辑器给一次浮动提示，看过就记标志
	blockOpsGuideSeen?: boolean;
	// 当前块指示器（2026-10-16 加）：**两个可叠加的独立开关**，不再是互斥三档。
	//   ① 微高亮底色（默认开）：一眼看清"要动的是哪一块"；
	//   ② 左侧竖条（默认关；基线已有 2px 细线，开启后加粗到 3px）：不想让编辑器背景被占
	//      （重复片段色块 / 划线 / 总览条行背景都要背景）时关掉底色即可，细线仍在。
	blockOpsFocusTint?: boolean;
	blockOpsFocusBar?: boolean;
	// 移动端「选段即弹」菜单（2026-10-16 加）：手机上选一段文字 → 贴底弹一条
	// 「复制 / 下划线 / 创建高亮块 / 基准片段 / 搜索 + ⋯ 更多」。**只在触摸设备生效**
	// （桌面选了字弹贴底菜单会挡住刚选的内容，桌面本来就有右键菜单）。
	selectionMenuOnSelect?: boolean;
	// 旧的三档字段（both / bar / off）：只在老库迁移时读一次，迁完即删（core/settings-migration）
	blockOpsFocusStyle?: "both" | "bar" | "off";
}

/** 智能自动补全的「范围」：勾选即启用，未勾选的 provider 不注册、不建索引。 */
export type CompletionScopeId =
	| "currentFile"
	| "vault"
	| "dictionary"
	| "semantic"
	| "frontmatterKey"
	| "frontmatterValue"
	| "tag"
	| "searchTerm"
	| "blockRef";

/** 范围清单（设置页据此渲染多选；ready=false 表示 provider 尚未落地；icon 用于候选左侧图标）。 */
export const COMPLETION_SCOPES: {
	id: CompletionScopeId;
	label: string;
	desc: string;
	/** 候选左侧图标（Lucide 名，与 Obsidian 内置图标同源） */
	icon: string;
	ready: boolean;
}[] = [
	{
		id: "currentFile",
		label: "当前文档",
		desc: "正在编辑的这篇里的词与小节标题",
		icon: "file-text",
		ready: true,
	},
	{
		id: "vault",
		label: "全库",
		desc: "全库笔记的词（含文件名与标题）；首次会后台建一次索引，之后按改动增量更新",
		icon: "library",
		ready: true,
	},
	{
		id: "dictionary",
		label: "自定义词典",
		desc: "你指定的词典文件（可含 显示=>插入、别名、$END$ 光标位）；内置词典开箱可用",
		icon: "book-open",
		ready: true,
	},
	{
		id: "semantic",
		label: "语义实体（插件数据）",
		desc: "最近改动 / 在读 / 收藏 / 待查片段 / 重要日期 —— Various Complements 给不出",
		icon: "sparkles",
		ready: true,
	},
	{
		id: "frontmatterKey",
		label: "frontmatter 键",
		desc: "全库出现过的键名（不只当前文件）",
		icon: "braces",
		ready: true,
	},
	{
		id: "frontmatterValue",
		label: "frontmatter 值",
		desc: "该键在全库的高频取值",
		icon: "type",
		ready: true,
	},
	{ id: "tag", label: "标签", desc: "全库标签（含子标签）", icon: "hash", ready: true },
	{
		id: "searchTerm",
		label: "搜索词",
		desc: "搜索历史与保存的检索式（仅搜索框内）—— 需接管 Obsidian 搜索框，暂不落地",
		icon: "search",
		ready: false,
	},
	{
		id: "blockRef",
		label: "行内块引用",
		desc: "打 @ 搜全库块并插入 [[文件#^锚点]]，正文里直接铺开引用内容（不撑成块级嵌入）",
		icon: "link",
		ready: true,
	},
];

/** 范围 → 图标（候选列表左侧那枚，用来一眼区分来源）。 */
export const COMPLETION_SCOPE_ICONS: Record<CompletionScopeId, string> = Object.fromEntries(
	COMPLETION_SCOPES.map((s) => [s.id, s.icon]),
) as Record<CompletionScopeId, string>;

export interface CompletionSettings {
	/** 总开关 */
	enabled: boolean;
	/** 启用的范围 */
	scopes: CompletionScopeId[];
	autoTrigger: boolean;
	delayMs: number;
	/** 最少几个字才触发（中文默认 2） */
	minChars: number;
	/** 输入法组字期间不弹（中文刚需） */
	suppressDuringIme: boolean;
	suppressInCodeBlock: boolean;
	suppressInMath: boolean;
	/** 行首命中这些前缀则不弹（| 分隔） */
	suppressLinePrefixes: string;
	/** 整行命中这些正则则不弹（每行一条） */
	suppressLinePatterns: string;
	maxSuggestions: number;
	fuzzy: boolean;
	minScore: number;
	/** 各范围权重 0~1（用于排序第 5 维） */
	scopeWeights: Record<CompletionScopeId, number>;
	/** 语义补全的显式触发前缀（默认 /）；留空表示不用前缀触发 */
	semanticPrefix: string;
	/** 语义实体是否也参与普通输入的自动补全（默认否 —— 避免无差别打扰） */
	semanticAutoTrigger: boolean;
	/** 词典文件路径（每行一条，相对 vault 根） */
	dictionaryPaths: string;
	/** 内置词典（callout 片段 / frontmatter 模板…），保证开箱就有用 */
	builtinDictionary: boolean;
	/** 词典列分隔符（默认 |） */
	dictionaryColDelim: string;
	/** 显示文本 → 插入文本 的分隔符（默认 =>） */
	dictionaryInsertDelim: string;
	/** 插入后光标落点的占位符（默认 $END$） */
	dictionaryCaretSymbol: string;
	/** 块引用的显式触发前缀（默认 @）；留空表示不用前缀触发 */
	blockRefPrefix: string;
	/** 是否把 ![[文件#^锚点]] 在编辑器里渲染成引用正文（关掉则保持原生链接样式） */
	blockRefRender: boolean;
	/** 检测到 Various Complements 时自动让位（通用词范围不抢它的触发） */
	yieldToVariousComplements: boolean;
	forceOverride: boolean;
	disableOnMobile: boolean;
}

export const DEFAULT_COMPLETION: CompletionSettings = {
	enabled: true,
	// 已落地：当前文档 + 全库 + 词典 + 语义 + frontmatter 键值 + 标签 + 块引用
	scopes: [
		"currentFile",
		"vault",
		"dictionary",
		"semantic",
		"frontmatterKey",
		"frontmatterValue",
		"tag",
		"blockRef",
	],
	autoTrigger: true,
	delayMs: 120,
	minChars: 1,
	suppressDuringIme: true,
	suppressInCodeBlock: true,
	suppressInMath: true,
	// `#` 必须留着：否则在「## 小节标题」里打字也会被弹补全
	suppressLinePrefixes: ">|-|+|#",
	suppressLinePatterns: "^---$|^\\|",
	maxSuggestions: 8,
	fuzzy: true,
	minScore: 0.35,
	scopeWeights: {
		currentFile: 1,
		semantic: 0.85,
		frontmatterKey: 0.9,
		frontmatterValue: 0.9,
		searchTerm: 0.8,
		dictionary: 0.7,
		tag: 0.6,
		vault: 0.5,
		blockRef: 0.9,
	},
	semanticPrefix: "/",
	semanticAutoTrigger: false,
	blockRefPrefix: "@",
	blockRefRender: true,
	dictionaryPaths: "",
	builtinDictionary: true,
	dictionaryColDelim: "|",
	dictionaryInsertDelim: "=>",
	dictionaryCaretSymbol: "$END$",
	yieldToVariousComplements: true,
	forceOverride: false,
	// 默认在手机端也启用（弹窗已限宽）；如不想要可在设置里打开「手机上禁用」。
	disableOnMobile: false,
};

/** 兼容：旧 data.json 没有 completion 字段时按默认补齐（不报错、不丢用户已配项）。 */
export function normalizeCompletion(raw: unknown): CompletionSettings {
	const r = (raw ?? {}) as Partial<CompletionSettings>;
	const scopes = Array.isArray(r.scopes) ? r.scopes : DEFAULT_COMPLETION.scopes;
	return {
		...DEFAULT_COMPLETION,
		...r,
		scopes: scopes.filter((s): s is CompletionScopeId =>
			COMPLETION_SCOPES.some((x) => x.id === s),
		),
		scopeWeights: { ...DEFAULT_COMPLETION.scopeWeights, ...(r.scopeWeights ?? {}) },
	};
}

export interface ReadingPlan {
	id: string;
	name: string;
	deadline: string;
	targetCount: number;
	createdAt: string;
	baselineRead: number;
	recordedRead: number;
	checkins: string[];
}

/** 搜索历史上限。 */
export const HISTORY_MAX = 12;

/** 一条搜索历史。 */
export interface SearchHistoryItem {
	text: string;
	/** 置顶：始终排在前面，不被新搜索挤下去。 */
	pinned?: boolean;
}

/** 兼容迁移：旧数据里 searchHistory 是 string[]，统一成 SearchHistoryItem[]。 */
export function normalizeSearchHistory(raw: unknown): SearchHistoryItem[] {
	if (!Array.isArray(raw)) return [];
	const out: SearchHistoryItem[] = [];
	for (const it of raw) {
		if (typeof it === "string") {
			if (it.trim()) out.push({ text: it.trim() });
		} else if (it && typeof it === "object") {
			const t = typeof (it as SearchHistoryItem).text === "string" ? (it as SearchHistoryItem).text.trim() : "";
			if (t) out.push({ text: t, pinned: !!(it as SearchHistoryItem).pinned });
		}
	}
	return out.slice(0, HISTORY_MAX);
}

/** 复制结果的链接格式：wiki = [[文件名]]；path = 完整路径；md = [文件名](路径)。 */
export type CopyFormat = "wiki" | "path" | "md";
/** 「复制全部」的范围：all = 全部命中；visible = 当前已显示。 */
export type CopyScope = "all" | "visible";

/** 收藏的搜索式（沉淀检索习惯）：一键恢复当时的关键词 + 匹配模式 + 筛选 chip。 */
export interface SavedSearch {
	id: string;
	name: string;
	query: string;
	mode: MatchMode;
	chips: FilterChip[];
	/** 布尔分组：任一包含（OR）关键词 */ any?: string[];
	/** 布尔分组：排除（NOT）关键词 */ none?: string[];
	/** 布尔构建器（模块一）的表达式树（新格式；旧数据无此字段时由 any/none 还原）。 */
	expr?: ExprLevel;
	/** 全段匹配：要求每个窗口（行/段/章节）都满足条件，而非"存在某个窗口满足"。仅窗口模式生效。 */
	fullScope?: boolean;
}

/** 收藏的单条结果（沉淀内容偏好）：被星标的笔记路径与收藏时间。 */
export interface FavoriteNote {
	path: string;
	addedAt: string;
}

/** 修改时间属性的书写格式（`core/linter.ts` 的 `LintDateFormat`）。 */
export type LintDateFormatSetting = "minute" | "datetime" | "date" | "iso";

/**
 * 轻量排版整理（Linter）配置：空行规范化 + 写入修改时间属性，每条规则独立开关。
 * 与「笔记体检」的分工：体检修 PDF 复制带来的乱格式（空格 / 断行），
 * 这里修结构层面的排版（属性块与标题之间、标题与正文之间、连续空行、文末换行）。
 */
/** 「补充属性」一条：排版整理时自动补进 frontmatter 的自定义属性（可为空值）。 */
export interface LintExtraPropSetting {
	/** 属性名（frontmatter 顶层键）。 */
	key: string;
	/** 默认值；允许空串（写成 `键:`）。 */
	value: string;
	/** 已有该键时是否覆盖；false = 只补缺失（默认）。 */
	overwrite: boolean;
}

export interface LinterSettings {
	/** 总开关：关掉后不再自动整理（手动命令仍可跑）。默认关 —— 装上就改文件太危险。 */
	enabled: boolean;
	/**
	 * 自动整理的触发时机：
	 *   · "save"  = 每次保存（Obsidian 默认自动保存，等于边打字边整理，会打断输入）；
	 *   · "exit"  = 离开（切换走 / 关掉）这篇笔记、且这篇被编辑过时，才整理这一篇。
	 * 默认 "exit"：借鉴官方 Linter 的体验——没改过的笔记不动，改过的笔记在退出（真正关闭）时一次性整理，
	 * 不干扰打字手感、也不打断阅读。
	 * ⚠️ 旧数据（没有 autoMode 字段）**一律落到 "exit"**，不再按 autoOnSave 反推 ——
	 * 见 normalizeLinterSettings 里 2026-10-28 / 10-29 的两次修正说明。
	 */
	autoMode: "save" | "exit";
	/** @deprecated 仅用于旧数据兼容，已被 autoMode 取代。 */
	autoOnSave: boolean;
	/** 把文件修改时间写进 frontmatter 属性。 */
	writeModified: boolean;
	/** 把文件创建时间写进 frontmatter 属性（仅缺时补，不覆盖既有值）。 */
	writeCreated: boolean;
	/** 修改时间写入的属性名（默认 `modified`；与官方 Linter 同时装时建议错开）。 */
	propName: string;
	/** 创建时间写入的属性名（默认 `created`）。 */
	createdPropName: string;
	/** 时间书写格式，默认 `minute` = `YYYY-MM-DD HH:mm`。 */
	dateFormat: LintDateFormatSetting;
	/** 属性块（`---`）与正文 / 标题之间补一个空行。 */
	blankAfterFrontmatter: boolean;
	/** 正文结尾与下一个标题之间补一个空行。 */
	blankBeforeHeading: boolean;
	/** 标题与正文之间补一个空行。 */
	blankAfterHeading: boolean;
	/** 连续空行压成一个（跳过代码围栏）。 */
	collapseBlankLines: boolean;
	/** 文末恰好一个换行（缺了补、多了删）。 */
	trailingNewline: boolean;
	/** 删除行尾多余空格（保留 Markdown「行尾两空格 = 硬换行」的写法）。 */
	trimTrailingSpaces: boolean;
	/** 行内连续多个半角空格压成一个（保留行首缩进与行尾空白）。 */
	collapseSpaces: boolean;
	/** 额外补充的自定义属性（如 阅读状态；可空值）。默认空。 */
	extraProps: LintExtraPropSetting[];
	/** 忽略的文件夹（含子路径），点选添加。 */
	ignoreFolders: string[];
	/** 同时继承全局「忽略的文件夹」（追踪与后端分区里的那份）。 */
	inheritGlobalIgnore: boolean;
}

export const DEFAULT_LINT_SETTINGS: LinterSettings = {
	enabled: false,
	autoMode: "exit",
	autoOnSave: true,
	writeModified: true,
	writeCreated: true,
	propName: "修改",
	createdPropName: "创建",
	dateFormat: "minute",
	blankAfterFrontmatter: true,
	blankBeforeHeading: true,
	blankAfterHeading: true,
	collapseBlankLines: true,
	trailingNewline: true,
	trimTrailingSpaces: true,
	collapseSpaces: true,
	extraProps: [],
	ignoreFolders: [],
	inheritGlobalIgnore: true,
};

/** 排版整理设置兜底：旧数据 / 半截数据逐字段补默认，保证每条规则都读得到布尔值。 */
export function normalizeLinterSettings(raw: unknown): LinterSettings {
	const s = (raw && typeof raw === "object" ? raw : {}) as Partial<LinterSettings>;
	const bool = (v: unknown, d: boolean): boolean => (typeof v === "boolean" ? v : d);
	const name = String(s.propName ?? DEFAULT_LINT_SETTINGS.propName).trim();
	const folders = Array.isArray(s.ignoreFolders)
		? s.ignoreFolders.map((f) => String(f ?? "").trim()).filter(Boolean)
		: [];
	const fmt = s.dateFormat;
	// 旧数据没有 autoMode：一律按新默认 "exit"（「退出笔记时整理」）。
	// ⚠️ 2026-10-28 修正（验收 BH-11）：旧逻辑把「显式关过保存后整理」(autoOnSave=false) 映射成
	// **"save"** —— 等于把用户关掉的开关又打开，正是用户抱怨「打开文档就自己排版、打断阅读」的来源。
	// 现在 legacy 数据只会落到更保守的 "exit"，绝不会被强制回到边打字边整理。
	const autoMode: "save" | "exit" =
		s.autoMode === "save" || s.autoMode === "exit" ? s.autoMode : DEFAULT_LINT_SETTINGS.autoMode;
	return {
		enabled: bool(s.enabled, DEFAULT_LINT_SETTINGS.enabled),
		autoMode,
		autoOnSave: bool(s.autoOnSave, DEFAULT_LINT_SETTINGS.autoOnSave),
		writeModified: bool(s.writeModified, DEFAULT_LINT_SETTINGS.writeModified),
		writeCreated: bool(s.writeCreated, DEFAULT_LINT_SETTINGS.writeCreated),
		propName: name || DEFAULT_LINT_SETTINGS.propName,
		createdPropName:
			String(s.createdPropName ?? DEFAULT_LINT_SETTINGS.createdPropName).trim() ||
			DEFAULT_LINT_SETTINGS.createdPropName,
		dateFormat:
			fmt === "minute" || fmt === "datetime" || fmt === "date" || fmt === "iso"
				? fmt
				: DEFAULT_LINT_SETTINGS.dateFormat,
		blankAfterFrontmatter: bool(s.blankAfterFrontmatter, DEFAULT_LINT_SETTINGS.blankAfterFrontmatter),
		blankBeforeHeading: bool(s.blankBeforeHeading, DEFAULT_LINT_SETTINGS.blankBeforeHeading),
		blankAfterHeading: bool(s.blankAfterHeading, DEFAULT_LINT_SETTINGS.blankAfterHeading),
		collapseBlankLines: bool(s.collapseBlankLines, DEFAULT_LINT_SETTINGS.collapseBlankLines),
		trailingNewline: bool(s.trailingNewline, DEFAULT_LINT_SETTINGS.trailingNewline),
		trimTrailingSpaces: bool(s.trimTrailingSpaces, DEFAULT_LINT_SETTINGS.trimTrailingSpaces),
		collapseSpaces: bool(s.collapseSpaces, DEFAULT_LINT_SETTINGS.collapseSpaces),
		extraProps: Array.isArray(s.extraProps)
			? s.extraProps
					.map((p) => ({
						key: String(p?.key ?? "").trim(),
						value: String(p?.value ?? ""),
						overwrite: p?.overwrite === true,
					}))
					.filter((p) => p.key.length > 0)
			: [],
		ignoreFolders: folders,
		inheritGlobalIgnore: bool(s.inheritGlobalIgnore, DEFAULT_LINT_SETTINGS.inheritGlobalIgnore),
	};
}

// 功能菜单默认置顶项：首次安装 / 老数据迁移时的「常用 · 快捷入口」默认内容。
// 用户可在菜单内点击星标固定 / 取消，或一键重置回此默认。
export const DEFAULT_PINNED: string[] = [
	"view:vault-changelog-dashboard",        // 主页 / 看板
	"view:vault-changelog-panel",            // 桌面端 ribbon「仓库仪表盘」实际打开的面板
	"view:vault-changelog-reading-profile",  // 降级：阅读画像
	"view:vault-changelog-calendar",         // 降级：变动日历
	"view:vault-changelog-reading-calendar", // 降级：读书日历
	"view:vault-changelog-incomplete-notes",// 降级：未完成笔记
	"view:vault-changelog-staging",          // 降级：增量导出·暂存区
	"view:vault-changelog-capture-inbox",    // 捕获箱 · 待分流（新建默认落箱的最高频入口）
];

/**
 * 卡片工作台导航分区元数据。视图与设置页共用同一份，避免「设置里能关、视图里不认」两处漂移。
 * 新增分区时先在这里登记，再在视图里接渲染。
 */
export const CW_NAV_SECTIONS: Array<{ id: string; label: string }> = [
	{ id: "reading", label: "在读" },
	{ id: "folder", label: "文件夹" },
	{ id: "tag", label: "标签" },
	{ id: "property", label: "属性" },
	{ id: "plugin-links", label: "三插件联动" },
	{ id: "task", label: "有未完成任务" },
	{ id: "recent", label: "最近编辑" },
	{ id: "usage", label: "工作轨迹" },
	{ id: "fav", label: "收藏" },
	{ id: "box", label: "卡片盒" },
	{ id: "links", label: "双链" },
	// 2026-11-05：原先「文件」列表不在这张表里 → 设置页关不掉、且「折叠全部」也折不掉
	// （用户问"为什么进来文件默认展开"，根因就是它从来没进过折叠集合）。登记后两处都生效。
	{ id: "files", label: "文件列表" },
];

/**
 * 卡片工作台：卡片盒（保存的筛选视角）。
 * 用宽松字符串类型，避免 settings 反向依赖 card-source（保持依赖单向）。
 */
export interface CardBoxSettings {
	id: string;
	name: string;
	source: { kind: string; value?: string; includeSubs?: boolean };
	sortField: string;
	sortDir: string;
	groupDim: string;
	/** 手动加入（即使不在范围内也显示） */
	added: string[];
	/** 手动移出（即使范围内也不显示） */
	removed: string[];
}

export const DEFAULT_SETTINGS: VaultChangelogSettings = {
	backendStrategy: "auto",
	monthlyWordGoal: 10000,
	monthlyFileGoal: 0,
	contextualDefault: true,
	storageDir: ".repo-dashboard",
	compressSnapshots: true,
	maxSnapshots: 50,
	dailySoftCap: 20,
	monthlyFloorMonths: 20,
	pruneSmart: true,
	snapshotStorageCapMB: 200,
	pruneSignificantLines: 100,
	recentKeepDays: 90,
	dismissedInbox: [],
	trackExtensions: ["md"],
	ignoreFolders: [".obsidian", ".trash", ".repo-dashboard"],
	excludedTags: [],
	baselineMode: "scan",
	autoPruneBaselines: true,
	staleThresholdDays: 30,
	attentionStaleRecordDays: 7,
	attentionCacheMb: 5,
	coldArchiveFolder: "归档",
	staleReminderOnStartup: false,
	detectApproxDuplicates: true,
	duplicateSimilarity: 0.9,
	dupBucketBudgetMs: 15000,
	dupCacheEnabled: true,
	chronicleEnabled: true,
	heatThresholds: [4, 9, 19, 49],
	heatColorMode: "spectral",
	autoSuspectDetect: true,
	dupAutoScan: false,
	explorerEventBadges: true,
	explorerEnhance: true,
	wordCountFormat: "short",
	explorerAllReadHighlight: true,
	explorerIncompleteMark: true,
	explorerIncompleteBadge: false,
	usageTrack: true,
	explorerUsageTrace: true,
	explorerAutoExpand: true,
	cwFavorites: [],
	cwBoxes: [],
	cwFullNames: false,
	cwPreheatLinks: true,
	cwBatchClickOpen: true,
	outlineCaptureEnabled: true,
	outlineCaptureMaxLevel: 3,
	outlineCapturePasteMode: "silent",
	outlineCaptureRenameMergeSec: 120,
	outlineCalCollapsed: false,
	outlineCollapsedFiles: [],
	outlineGroupMode: "file",
	outlineTimelineBasis: "recorded",
	outlineDateBasis: "created",
	outlineBackfillDays: 7,
	cwPropertyTree: [],
	cwHiddenSections: [],
	cwCollapsed: [],
	cwNavCollapsed: false,
	cwNavWidth: 240,
	cwRepoOptimize: true,
	cwSearchHistory: [],
	editorInlineDiff: false,
	editorDiffStyle: "full",
	docDupHighlight: true,
	docDupMinLength: 20,
	docDupIgnoreLinks: true,
	docDupIgnoreHeadings: true,
	fragNearThreshold: 0.92,
	fragNearMinLength: 40,
	docDupIgnored: [],
	crossDocBaselines: [],
	crossDocIgnored: [],
	editorChangeRuler: false,
	changeRulerSide: "left",
	changeRulerBaseline: "lastStable",
	changeRulerPrecise: false,
	changeRulerMergeGap: 1,
	changeRulerHideNativeScrollbar: false,
	changeRulerMarkSearch: true,
	changeRulerMarkTodo: true,
	changeRulerSections: false,
	changeRulerMinimap: false,
	changeRulerMinimapWidth: 64,
	changeRulerPreview: true,
	changeRulerNavBar: "auto",
	changeRulerBookmarks: {},
	editorTimeTravel: false,
	editorTimeTravelEmbed: false,
	timeTravelMarkersVisible: false,
	stampNewFileMarker: false,
	includeFolders: "",
	includeTags: "",
	weeklyReport: false,
	homeOpenOnStartup: false,
	monthlyReport: false,
	reportAsNote: true,
	reportFolder: "_仓库周报",
	reportAlsoNotice: true,
	bigEditRemind: true,
	bigEditWords: 500,
	underlineStyle: "line",
	underlineFontSize: "normal",
	underlineClampRows: 2,
	bulkUndoDepth: 5,
	lastOpenAt: undefined,
	exportHistory: [],
	logExportToLog: true,
	exportDir: "仓库变动导出",
	logDeletedFiles: false,
	maxExportZips: 20,
	exportBatchFieldEnabled: false,
	exportBatchFieldName: "文件导出批次",
	exportBatchFieldKeep: 20,
	maxEvents: 500,
	useSerifHeadings: false,
	readingPlans: [],
	activePlanId: undefined,
	mobileHistoryLayout: "compact",
	tagTreeOtherTags: "all",
	tagTreeRowSeparator: false,
	tagTreeSkipRoots: ["关键词"],
	tagTreeBranchCap: 50,
	tagTreeCollapsedKeys: [],
	tagTreeIgnoreTags: ["高亮块"],
	// 知识地图默认同时识别「文章/」与「关键词/」两套体系，兼容旧数据与未来体系
	kmTagRoots: ["文章", "关键词"],
	kmGrowthMode: "monthly",
	// 局部关系：同标签默认关（被共享关键词吸收），其余来源默认开
	showTagSiblings: false,
	relShowKeyword: true,
	relShowDomain: true,
	relShowLinks: true,
	relShowCochange: true,
	relCochangeMonths: 12,
	relMaxFilesPerCommit: 20,
	relMinShared: 2,
	incompleteGroups: [],
	pinnedGroups: {},
	roam: { includeFolders: [], excludeFolders: [], includeTags: [], excludeTags: [] },
	roamSmart: true,
	roamSeen: {},
	roamRound: [],
	bookshelf: { includeFolders: [], excludeFolders: [] },
	propertyTreeScope: { includeFolders: [], excludeFolders: [] },
	propertyTreeIgnored: [],
	propertyTreeIgnoredKinds: [],
	incompleteNotes: {
		targetWords: 20000,
		excludeFolders: [],
		excludeTags: [],
		ignoredPaths: [],
		cardsCollapsed: false,
		headerCollapsed: false,
	},
	staging: { summaryCollapsed: false, importantDates: [] },
	readingCalendar: { headerCollapsed: false, calendarCollapsed: false, statsCollapsed: false },
	headCollapsed: {},
	savedPhrases: [],
	readingMarkStyle: "callout",
	defaultReadingPlanDays: 30,
	dailyReadGoal: 0,
	readingSessionEnabled: true,
	readingIdleCapMin: 5,
	readingSessionRetentionDays: 180,
	pinned: DEFAULT_PINNED,
	savedSearches: [],
	channels: [],
	channelMuted: {},
	channelPrefs: {},
	channelViewCounts: {},
	channelPeekCounts: {},
	channelLastId: "",
	favoriteNotes: [],
	searchHistory: [],
	searchFeedback: [],
	editorDiffTapPeek: false,
	copyFormat: "wiki",
	copyScope: "all",
	searchResultDupMark: false,
	searchDupIgnored: [],
	searchResultDupNear: false,
	searchResultDupNearThreshold: 0.9,
	autoOrganize: {
		rules: [],
		numbering: { ...DEFAULT_NUMBERING_CONFIG },
		maxMoves: 200,
	},
	refactorRouting: { ...DEFAULT_REFACTOR_ROUTING },
	capture: { ...DEFAULT_CAPTURE_SETTINGS, dismissed: [], captureSources: [] },
	taskCenterGroupMode: "date",
	taskCenterInlineDateProps: ["due", "scheduled", "start", "created"],
	taskCenterShowDone: true,
	taskCenterDonePerFile: 20,
	hubOverviewExpanded: false,
	completion: DEFAULT_COMPLETION,
	linter: { ...DEFAULT_LINT_SETTINGS, ignoreFolders: [] },
	// 块操作：默认关（B0 拍板），其余默认值与报告 §9 一致
	blockOpsEnabled: false,
	blockOpsConfirmDelete: true,
	blockOpsDesktopStyle: "row",
	blockOpsMobileHandles: "all",
	blockOpsHandleTrigger: "release",
	blockOpsHandleTap: "open",
	blockOpsSelectLimit: 200,
	blockOpsGuideSeen: false,
	blockOpsFocusTint: true,
	blockOpsFocusBar: false,
	// 移动端选段即弹菜单（2026-10-16）：触摸设备上选一段字就贴底弹一条，默认开
	selectionMenuOnSelect: true,
};

export class VaultChangelogSettingTab extends PluginSettingTab {
	plugin: VaultChangelog;
	private preferredTab?: string;
	constructor(app: App, plugin: VaultChangelog) {
		super(app, plugin);
		this.plugin = plugin;
	}

	/** 清除之前搜索留下的高亮 <mark>，恢复原始文本（避免重复包裹） */
	private clearSearchMarks(root: HTMLElement): void {
		root.querySelectorAll("mark.vc-set-hit").forEach((m) => {
			const parent = m.parentNode;
			if (!parent) return;
			parent.replaceChild(document.createTextNode(m.textContent || ""), m);
			parent.normalize();
		});
	}

	/** 在 el 的名称 / 说明文本节点里，把命中关键词包成 <mark class="vc-set-hit"> */
	private highlightSettingText(el: HTMLElement, query: string): void {
		if (!query) return;
		const q = query.toLowerCase();
		const targets = [
			el.querySelector(".setting-item-name"),
			el.querySelector(".setting-item-description"),
		].filter((x): x is HTMLElement => !!x);
		for (const t of targets) {
			const walker = document.createTreeWalker(t, NodeFilter.SHOW_TEXT);
			const nodes: Text[] = [];
			let n: Node | null;
			while ((n = walker.nextNode())) nodes.push(n as Text);
			for (const node of nodes) {
				const text = node.nodeValue || "";
				const lower = text.toLowerCase();
				if (!lower.includes(q)) continue;
				const frag = document.createDocumentFragment();
				let i = 0;
				while (i < text.length) {
					const j = lower.indexOf(q, i);
					if (j < 0) {
						frag.appendChild(document.createTextNode(text.slice(i)));
						break;
					}
					frag.appendChild(document.createTextNode(text.slice(i, j)));
					const mark = document.createElement("mark");
					mark.className = "vc-set-hit";
					mark.textContent = text.slice(j, j + query.length);
					frag.appendChild(mark);
					i = j + query.length;
				}
				node.parentNode?.replaceChild(frag, node);
			}
		}
	}

	/**
	 * 三句话上手（2026-11-21 · 三插件统一格式）：① 它帮你做什么 ② 第一步点哪 ③ 三个词什么意思。
	 * 刻意不做分步教程——教程用一次就烦；这里只放「读完就能动手」的三行。
	 */
	private renderGettingStarted(containerEl: HTMLElement): void {
		const box = containerEl.createDiv({ cls: "vc-gs" });
		box.createEl("div", { cls: "vc-gs-title", text: "🚀 三句话上手" });
		const rows: Array<[string, string]> = [
			["① 它帮你做什么", "给整个笔记库记账：每天哪些文件增删改、净增多少字，能回看任意一天，也能查重与整理。"],
			["② 第一步点哪", "命令面板搜「今天」看当日概览；或点左侧「仓库仪表盘」看全局。"],
			["③ 三个词什么意思", "变动 = 一次文件增删改记录；快照 = 某一刻的全库基线；时间胶囊 = 可回溯的历史版本。"],
		];
		for (const [k, v] of rows) {
			const row = box.createDiv({ cls: "vc-gs-row" });
			row.createEl("span", { cls: "vc-gs-k", text: k });
			row.createEl("span", { cls: "vc-gs-v", text: v });
		}
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.addClass("vc-settings");

		this.renderGettingStarted(containerEl);

		containerEl.createEl("p", {
			cls: "vc-set-intro",
			text: "配置仓库变动追踪、书架阅读、快照存储、时间旅行、导出与报告。改动自动保存；部分设置（如忽略文件夹 / 存储目录）修改后需重启插件或重建基线才生效。",
		});

		const tabs: { key: string; label: string; render: (b: HTMLElement) => void }[] = [
			{ key: "track", label: "追踪与后端", render: (b) => this.renderTrackSection(b) },
			{ key: "storage", label: "快照与存储", render: (b) => this.renderStorageSection(b) },
			{ key: "bookshelf", label: "书架与阅读", render: (b) => this.renderBookshelfSection(b) },
			{ key: "timetravel", label: "时间旅行", render: (b) => this.renderTimeTravelSection(b) },
			{ key: "docdup", label: "🔁 重复片段", render: (b) => this.renderDocDupSection(b) },
			{ key: "organize", label: "🗂️ 整理与编号", render: (b) => this.renderOrganizeSection(b) },
			{ key: "incomplete", label: "未完成笔记", render: (b) => this.renderIncompleteSection(b) },
			{ key: "linter", label: "🧹 排版整理", render: (b) => this.renderLinterSection(b) },
			{ key: "export", label: "导出", render: (b) => this.renderExportSection(b) },
			{ key: "report", label: "报告与外观", render: (b) => this.renderReportSection(b) },
			{ key: "explorer", label: "📂 文件浏览器增强", render: (b) => this.renderExplorerSection(b) },
		{ key: "cardws", label: "🗂️ 卡片工作台", render: (b) => this.renderCardWorkspaceSection(b) },
			{ key: "completion", label: "⌨️ 智能补全", render: (b) => this.renderCompletionSection(b) },
			{ key: "km", label: "🗺️ 知识地图", render: (b) => this.renderKnowledgeMapSection(b) },
			{ key: "outlinecap", label: "大纲收录", render: (b) => this.renderOutlineCaptureSection(b) },
			{ key: "domains", label: "🏷️ 大纲领域", render: (b) => this.renderDomainsSection(b) },
			{ key: "blockops", label: "🧩 块操作", render: (b) => this.renderBlockOpsSection(b) },
			];

			/**
			* 两级分区（2026-11-17，2.0 批 2）：17 个分区收成 7 组。
			*
			* 为什么是"两级"而不是"合并成 7 个 render 函数"：17 个 render 各自带着自己的
			* 设置项与联动逻辑，硬并成 7 个函数等于重写一遍设置页，回归风险远大于收益；
			* 而用户真正的痛点是"17 颗 tab 在窄屏里要横滚才能找到"，两级导航直接解决这一点。
			*
			* 组的划分依据是「我想改什么」，不是「插件有什么模块」：
			* 追踪（什么算变动）→ 存储（占多少空间）→ 整理（怎么清理）→ 阅读 →
			* 视图与编辑 → 时间与报告 → 大纲联动。
			*
			* 兼容：一级 key 只是组标识；二级仍用原来的分区 key，所以
			* `openSettingsTab("bookshelf")` / `"linter"` / `"blockops"` / `"incomplete"`
			* 这些外部入口一个都不用改（见主文件的 openSettingsTab）。
			*/
			const GROUPS: Array<{ key: string; label: string; tabs: string[] }> = [
			{ key: "g-track", label: "📦 追踪", tabs: ["track", "explorer"] },
			{ key: "g-storage", label: "💾 存储", tabs: ["storage"] },
			{ key: "g-tidy", label: "🧹 整理", tabs: ["organize", "linter", "docdup", "incomplete"] },
			{ key: "g-read", label: "📚 阅读", tabs: ["bookshelf"] },
			{ key: "g-view", label: "🗂️ 视图与编辑", tabs: ["cardws", "km", "blockops", "completion"] },
			{ key: "g-time", label: "🕰️ 时间与报告", tabs: ["timetravel", "export", "report"] },
			{ key: "g-outline", label: "🌿 大纲联动", tabs: ["outlinecap", "domains"] },
			];
			/** 组内分区顺序以 GROUPS 为准；找不到归属时落到第一组，避免整页空白。 */
			const groupOf = (tabKey: string) => GROUPS.find((g) => g.tabs.includes(tabKey)) ?? GROUPS[0];
			let activeKey = this.preferredTab ?? this.plugin.settings.settingsTab ?? "track";
			// 记住的分区 key 可能来自旧版本（已下线），落到第一个分区，别让用户开出一片空白
			if (!tabs.some((t) => t.key === activeKey)) activeKey = "track";
			let activeGroup = groupOf(activeKey).key;
			let searchQuery = "";

		// 设置搜索：跨全部分组按「名称 / 说明 / 关键词」过滤设置项。
		const searchWrap = containerEl.createDiv({ cls: "vc-set-search" });
		const searchIcon = searchWrap.createEl("span", { cls: "vc-set-search-icon" });
		setIcon(searchIcon, "search");
		const searchInput = searchWrap.createEl("input", {
			cls: "vc-set-search-input",
			attr: {
				type: "text",
				placeholder: "搜索设置项（名称 / 说明 / 关键词）…",
				"aria-label": "搜索设置",
			},
		});
		const clearBtn = searchWrap.createEl("button", { cls: "vc-set-search-clear" });
		clearBtn.setAttribute("aria-label", "清除搜索");
		setIcon(clearBtn, "x");
		clearBtn.style.display = "none";

		// 全局「恢复默认设置」：一键回到出厂配置（仓库变动数据不受影响），二次确认防误触
		const restoreBtn = searchWrap.createEl("button", { cls: "vc-set-restore", text: "恢复默认" });
		restoreBtn.title = "把所有设置恢复为出厂默认（仓库变动数据不受影响）";
		restoreBtn.addEventListener("click", () => {
			void confirmAction(this.app, "将把所有设置项重置为出厂默认，此操作不可撤销。\n你的仓库变动数据不受影响。", {
				title: "恢复默认设置",
				confirmText: "恢复默认",
				cancelText: "取消",
			}).then(async (ok) => {
				if (!ok) return;
				this.plugin.settings = structuredClone(DEFAULT_SETTINGS);
				await this.plugin.saveSettings();
				new Notice("已恢复默认设置");
				this.display();
			});
		});

		const tabBar = containerEl.createDiv({ cls: "vc-set-tabs" });
		// 二级分区条：组内只有 1 个分区时整条隐藏（避免出现一颗孤零零的 tab）
		const subBar = containerEl.createDiv({ cls: "vc-set-subtabs" });
		const bodyEl = containerEl.createDiv({ cls: "vc-set-body" });

		// 搜索模式下已把全部 tab 渲染进 bodyEl 的标记，避免每次按键都整体重渲染。
		let searchRendered = false;

		/** 选中一个二级分区。外部 openSettingsTab(key) 走的是同一份 key，无需改调用方。 */
		const selectTab = (t: { key: string }) => {
			activeKey = t.key;
			activeGroup = groupOf(t.key).key;
			this.preferredTab = t.key;
			this.plugin.settings.settingsTab = t.key;
			void this.plugin.saveSettings();
			renderGroupBar();
			renderSubBar();
			draw();
		};

		const draw = () => {
			bodyEl.empty();
			const t = tabs.find((x) => x.key === activeKey);
			if (t) t.render(bodyEl);
			tabBar.querySelectorAll<HTMLElement>(".vc-set-tab").forEach((el) => {
				el.toggleClass("is-active", el.dataset.group === activeGroup);
			});
		};

		/** 一级条：7 个组。切组时当前分区不在组内就落到该组第一个分区。 */
		const renderGroupBar = () => {
			if (!tabBar.childElementCount) {
				GROUPS.forEach((g) => {
					const btn = tabBar.createEl("button", { cls: "vc-set-tab", text: g.label });
					btn.dataset.group = g.key;
					btn.addEventListener("click", () => {
						// 搜索态下点分组：退出搜索、回到该组（否则会看到"点了一下没反应"）
						if (searchQuery) {
							searchQuery = "";
							searchInput.value = "";
						}
						const next = g.tabs.includes(activeKey) ? activeKey : g.tabs[0];
						selectTab({ key: next });
					});
				});
			}
			tabBar.querySelectorAll<HTMLElement>(".vc-set-tab").forEach((el) => {
				el.toggleClass("is-active", el.dataset.group === activeGroup);
			});
		};

		/** 二级条：当前组内的分区，顺序以 GROUPS 为准。 */
		const renderSubBar = () => {
			subBar.empty();
			const g = GROUPS.find((x) => x.key === activeGroup) ?? GROUPS[0];
			subBar.toggleClass("is-hidden", g.tabs.length <= 1);
			if (g.tabs.length <= 1) return;
			g.tabs.forEach((key) => {
				const item = tabs.find((x) => x.key === key);
				if (!item) return;
				const btn = subBar.createEl("button", {
					cls: "vc-set-subtab" + (key === activeKey ? " is-active" : ""),
					text: item.label,
				});
				btn.dataset.key = key;
				btn.addEventListener("click", () => {
					if (searchQuery) {
						searchQuery = "";
						searchInput.value = "";
					}
					if (activeKey === key) return;
					selectTab(item);
					btn.scrollIntoView({ block: "nearest", inline: "nearest" });
				});
			});
		};

		// 按关键字过滤：命中跨所有分组，仅显示匹配的设置项 / 子区块。
		const applySearch = () => {
			const query = searchQuery.trim().toLowerCase();
			if (!query) {
				searchRendered = false;
				clearBtn.style.display = "none";
				renderSubBar();
				draw();
				return;
			}
			clearBtn.style.display = "";
			// 搜索本来就是跨全部分区的，二级条此时没有意义
			subBar.addClass("is-hidden");
			if (!searchRendered) {
				searchRendered = true;
				bodyEl.empty();
				tabs.forEach((t) => t.render(bodyEl));
				bodyEl.createDiv({ cls: "vc-set-search-empty", text: "没有找到匹配的设置项。" });
			}
			let hits = 0;
			this.clearSearchMarks(bodyEl);
			bodyEl.querySelectorAll<HTMLElement>(".setting-item, .vc-subsection").forEach((el) => {
				const hit = (el.textContent ?? "").toLowerCase().includes(query);
				el.toggleClass("is-search-miss", !hit);
				if (hit) {
					// P2（2026-11-14）：.vc-subsection 是分组容器，把它的 textContent 也计一项
					// 会和「可见设置项」对不上；只数真正可见的叶子节点。
					if (el.matches(".setting-item") && !el.closest(".vc-subsection.is-search-miss")) hits++;
					this.highlightSettingText(el, query);
				}
			});
			// 分组标题：其后到下一个标题之间没有任何命中时一并隐藏。
			bodyEl.querySelectorAll<HTMLElement>("h2.vc-set-h2").forEach((h) => {
				let any = false;
				let n = h.nextElementSibling;
				while (n && !n.matches("h2.vc-set-h2")) {
					if (n.matches(".setting-item, .vc-subsection") && !n.classList.contains("is-search-miss")) {
						any = true;
						break;
					}
					n = n.nextElementSibling;
				}
				h.toggleClass("is-search-miss", !any);
			});
			const emptyEl = bodyEl.querySelector<HTMLElement>(".vc-set-search-empty");
			if (emptyEl) {
				emptyEl.textContent = hits === 0 ? "没有找到匹配的设置项。" : `找到 ${hits} 项匹配。`;
				emptyEl.toggleClass("is-visible", true);
			}
			};

		renderGroupBar();
		renderSubBar();

		searchInput.addEventListener("input", () => {
			searchQuery = searchInput.value;
			applySearch();
		});
		clearBtn.addEventListener("click", () => {
			searchQuery = "";
			searchInput.value = "";
			searchInput.focus();
			applySearch();
		});

		draw();
	}

	// ── 分区：追踪与后端 ──
	private renderTrackSection(body: HTMLElement): void {
		body.createEl("h2", {
			text: "📦 追踪与后端",
			cls: "vc-set-h2",
		}).setAttribute("title", "类 git 的本地变动追踪：基线、快照、陈旧/重复、热力图与时间旅行。");

		new Setting(body)
			.setName("后端策略")
			.setDesc(
				"自动：桌面且有 git 仓库时用 Git，否则用本地快照。强制 Git：无 git 时降级为快照并提示。强制快照：始终本地快照。",
			)
			.addDropdown((dd) => {
				dd.addOption("auto", "自动探测")
					.addOption("git", "强制 Git")
					.addOption("snapshot", "强制快照")
					.setValue(this.plugin.settings.backendStrategy)
					.onChange(async (value) => {
						this.plugin.settings.backendStrategy = value as BackendStrategy;
						await this.plugin.saveSettings();
						await this.plugin.reconcileBackend();
					});
			});

		new Setting(body)
			.setName("基线模式")
			.setDesc(
				"扫描：导入时为已有文件建立真实时间基线快照（桌面端用文件修改时间，移动端用导入时刻）。跳过：不回溯历史，仅记录安装后的变更。",
			)
			.addDropdown((dd) => {
				dd.addOption("scan", "扫描（建立基线）")
					.addOption("skip", "跳过（仅记录未来）")
					.setValue(this.plugin.settings.baselineMode)
					.onChange(async (value) => {
						this.plugin.settings.baselineMode = value as "scan" | "skip";
						await this.plugin.saveSettings();
						});
						});

						new Setting(body)
						.setName("移动端「文件历史」布局")
						.setDesc(
						"紧凑列表：沿用原版竖向版本列表。同步事件流：对齐 Obsidian 同步版本历史的横向事件流，信息密度更高（仅移动端生效，桌面端始终为紧凑列表）。",
						)
						.addDropdown((dd) => {
						dd.addOption("compact", "紧凑列表（默认）")
						.addOption("event", "同步事件流")
						.setValue(this.plugin.settings.mobileHistoryLayout)
						.onChange(async (value) => {
							this.plugin.settings.mobileHistoryLayout = value as
								| "compact"
								| "event";
							await this.plugin.saveSettings();
						});
						});

						new Setting(body)
						.setName("忽略的文件夹")
			.setDesc(
				"逗号分隔，相对 vault 根，如 .obsidian,.trash,附件。这些文件夹下的文件不被追踪。",
			)
			.addText((text) => {
				text
					.setPlaceholder(".obsidian, .trash, .repo-dashboard")
					.setValue(this.plugin.settings.ignoreFolders.join(", "))
					.onChange(async (value) => {
						this.plugin.settings.ignoreFolders = value
							.split(",")
							.map((s) => s.trim())
							.filter(Boolean);
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("排除带指定标签的文件")
			.setDesc(
				"逗号分隔的 Obsidian 标签，如 archive,draft。带这些标签的 .md 文件不被追踪（frontmatter 与行内 #tag 均识别）。",
			)
			.addText((text) => {
				text
					.setPlaceholder("archive, draft")
					.setValue(this.plugin.settings.excludedTags.join(", "))
					.onChange(async (value) => {
						this.plugin.settings.excludedTags = value
							.split(",")
							.map((s) => s.trim())
							.filter(Boolean);
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("陈旧笔记阈值（天）")
			.setDesc("超过该天数没有任何变动的笔记会被标记为「陈旧」，在「检查陈旧笔记」中列出。")
			.addText((text) => {
				text
					.setPlaceholder("30")
					.setValue(String(this.plugin.settings.staleThresholdDays))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.staleThresholdDays =
							Number.isFinite(n) && n > 0
								? Math.floor(n)
								: DEFAULT_SETTINGS.staleThresholdDays;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("收件箱 · 久未记录版本（天）")
			.setDesc("多少天没有打过快照就提醒一次。默认 7 天；嫌吵可调大。")
			.addText((text) => {
				text
					.setPlaceholder("7")
					.setValue(String(this.plugin.settings.attentionStaleRecordDays ?? 7))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.attentionStaleRecordDays =
							Number.isFinite(n) && n > 0
								? Math.floor(n)
								: DEFAULT_SETTINGS.attentionStaleRecordDays;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("收件箱 · 缓存告警阈值（MB）")
			.setDesc("本地缓存超过该体积才提醒收缩。默认 5 MB；大库可调大以免一直报。")
			.addText((text) => {
				text
					.setPlaceholder("5")
					.setValue(String(this.plugin.settings.attentionCacheMb ?? 5))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.attentionCacheMb =
							Number.isFinite(n) && n > 0
								? Math.floor(n)
								: DEFAULT_SETTINGS.attentionCacheMb;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("R-A · 冷文件归档目录")
			.setDesc("从冷热分区里归档长期未动的笔记时移到这里。默认「归档」。归档后可用「撤销整理」一键还原。")
			.addText((text) => {
				text
					.setPlaceholder("归档")
					.setValue(this.plugin.settings.coldArchiveFolder ?? "归档")
					.onChange(async (value) => {
						this.plugin.settings.coldArchiveFolder =
							value.trim() || DEFAULT_SETTINGS.coldArchiveFolder;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("检测近似重复文件")
			.setDesc(
				"开启后在「检测重复/相似文件」中同时列出内容高度相似（行级相似度超阈值）但未完全一致的笔记；关闭则只列内容完全一致的精确重复。",
			)
			.addToggle((tg) =>
				tg
					.setValue(this.plugin.settings.detectApproxDuplicates)
					.onChange(async (v) => {
						this.plugin.settings.detectApproxDuplicates = v;
						await this.plugin.saveSettings();
					}),
			);
		new Setting(body)
			.setName("近似重复相似度阈值")
			.setDesc(
				"行级 Jaccard 相似度达到该值即视为近似重复（0~1，默认 0.9）。仅当上方「检测近似重复文件」开启时生效。",
			)
			.addText((text) =>
				text
					.setPlaceholder("0.92")
					.setValue(String(this.plugin.settings.duplicateSimilarity))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.duplicateSimilarity =
							Number.isFinite(n) && n > 0 && n <= 1
								? n
								: DEFAULT_SETTINGS.duplicateSimilarity;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(body)
			.setName("重复检测分桶时间预算(ms)")
			.setDesc(
				"近似比对阶段的单次时间预算（毫秒，默认 15000）。值越大比对越充分、结果可能更准确，但大仓库扫描越久；值过小会提前降级为仅保留精确重复。建议 5000~60000。",
			)
			.addText((text) =>
				text
					.setPlaceholder("15000")
					.setValue(String(this.plugin.settings.dupBucketBudgetMs))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.dupBucketBudgetMs =
							Number.isFinite(n) && n >= 1000 && n <= 60000
								? Math.floor(n)
								: DEFAULT_SETTINGS.dupBucketBudgetMs;
						await this.plugin.saveSettings();
					}),
			);
		new Setting(body)
			.setName("重复检测结果落盘缓存")
			.setDesc(
				"开启后把重复检测结果写入 .repo-dashboard/_vc_dup_cache.json（按文件数+最大修改时间签名），重开插件免全库重扫（最长 15s）；关闭则每次都重新扫描。",
			)
			.addToggle((tg) =>
				tg
					.setValue(this.plugin.settings.dupCacheEnabled)
					.onChange(async (v) => {
						this.plugin.settings.dupCacheEnabled = v;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(body)
			.setName("记录编年史（时光回廊数据地基）")
			.setDesc(
				"开启后，插件会把笔记的新建/删除/重命名/编辑活跃、阅读状态变迁、批量与重组操作，按月写入 .repo-dashboard/chronicle/ 下的只追加账本，供「时光回廊」回顾使用。快照历史会被自动裁剪（90 天 / 每文件 50 版），只有这份账本会一直保留。关闭不会删除已有记录。",
			)
			.addToggle((tg) =>
				tg
					.setValue(this.plugin.settings.chronicleEnabled)
					.onChange(async (v) => {
						this.plugin.settings.chronicleEnabled = v;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(body)
			.setName("启动时检查陈旧笔记")
			.setDesc("开启后，每次启动若检测到陈旧笔记会弹出提示。")
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.staleReminderOnStartup)
					.onChange(async (value) => {
						this.plugin.settings.staleReminderOnStartup = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("热力图分级阈值")
			.setDesc(
				"固定分级的 4 个上界（升序正整数，逗号分隔）：蓝 ≤a、绿 ≤b、黄 ≤c、橙 ≤d，超过 d 为红。默认「4,9,19,49」。修改后立即生效。",
			)
			.addText((text) => {
				text
					.setPlaceholder("4,9,19,49")
					.setValue(this.plugin.settings.heatThresholds.join(","))
					.onChange(async (value) => {
						const parsed = value
							.split(",")
							.map((s) => Number(s.trim()))
							.filter((n) => Number.isFinite(n) && n > 0);
						const ok =
							parsed.length === 4 &&
							parsed.every((n, i) => i === 0 || n > parsed[i - 1]);
						this.plugin.settings.heatThresholds = ok
							? parsed.map((n) => Math.floor(n))
							: DEFAULT_SETTINGS.heatThresholds;
						await this.plugin.saveSettings();
					});
			});
		new Setting(body)
			.setName("热力图配色模式")
			.setDesc(
				"蓝绿黄橙红：原配色，五档纯色。跟随 Obsidian：使用 Obsidian 主题强调色并按强度做透明度分级，随主题切换。",
			)
			.addDropdown((dd) => {
				dd.addOption("spectral", "蓝绿黄橙红（原配色）")
					.addOption("obsidian", "跟随 Obsidian 强调色")
					.setValue(this.plugin.settings.heatColorMode)
					.onChange(async (value) => {
						this.plugin.settings.heatColorMode = value as HeatColorMode;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("打开看板自动检测疑似重组")
			.setDesc(
				"开启后，打开「更好的仓库」看板时会自动扫描 vault 内近 7 天内容高度相似的文档，提示疑似「合并 / 拆分 / 重组」。这些仅为「疑似」建议，不会自动改动文件或落徽章，需你手动「确认」才会记录、或「忽略」以不再提示。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.autoSuspectDetect)
					.onChange(async (value) => {
						this.plugin.settings.autoSuspectDetect = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("重复文件卡自动扫描")
			.setDesc(
				"默认关闭。开启后，点开「重复文件」卡会立即跑一次全库近似比对（O(n²)，大库可能耗时数秒）；关闭时只显示缓存结果，需点卡片里的「开始检测」才扫描。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.dupAutoScan)
					.onChange(async (value) => {
						this.plugin.settings.dupAutoScan = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("文件树显示重组徽章")
			.setDesc(
				"开启后，左侧「变动文件」树中涉及已确认合并 / 拆分 / 重组的文档旁会显示对应徽章（🔀 合并 / ✂️ 拆分 / 🧩 重组）。",
			)
			.addToggle((toggle) => {
				toggle
				.setValue(this.plugin.settings.explorerEventBadges)
				.onChange(async (value) => {
					this.plugin.settings.explorerEventBadges = value;
					await this.plugin.saveSettings();
				});
				});

				}

	// ── 分区：文件浏览器增强 ──
	private renderExplorerSection(body: HTMLElement): void {
		body.createEl("h2", {
			text: "📂 文件浏览器增强",
			cls: "vc-set-h2",
		}).setAttribute(
			"title",
			"原生文件树（左栏文件资源管理器）每行的字数、链接数、已读进度与样式增强；可替代 novel-word-count。",
		);

		new Setting(body)
			.setName("原生文件浏览器增强")
			.setDesc(
				"开启后，左侧原生文件树里每个文件夹/文件行会追加字数、链接数、已读进度（x/y）。文件夹第二行＝子文件夹数｜字数｜链接数（为 0 的项不显示）；文件行加「字数」+ 已读样式（✓ 淡显）。替换 novel-word-count 用。首次需后台扫全库数真字数，之后按修改时间增量。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.explorerEnhance)
					.onChange(async (value) => {
						this.plugin.settings.explorerEnhance = value;
						await this.plugin.saveSettings();
						this.plugin.applyExplorerEnhance();
					});
			});

		new Setting(body)
			.setName("字数显示格式")
			.setDesc("完整＝1,239,478；缩写＝1023.95w（万，小数点后两位）。")
			.addDropdown((dd) => {
				dd.addOption("short", "缩写（1023.95w）");
				dd.addOption("full", "完整（1,239,478）");
				dd.setValue(this.plugin.settings.wordCountFormat);
				dd.onChange(async (value) => {
					this.plugin.settings.wordCountFormat = value as "full" | "short";
					await this.plugin.saveSettings();
					this.plugin.applyExplorerEnhance();
				});
			});

		new Setting(body)
			.setName("整文件夹已读加醒目标记")
			.setDesc(
				"某文件夹下所有 md 均已读时，给该文件夹行加强调色 ✓ + 行内高亮（空文件夹不算），便于一眼看出哪些目录已读完。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.explorerAllReadHighlight)
					.onChange(async (value) => {
						this.plugin.settings.explorerAllReadHighlight = value;
						await this.plugin.saveSettings();
						this.plugin.applyExplorerEnhance();
					});
			});

		// 未完成笔记标记：口径完全沿用「未完成笔记」那一节（目标字数 / 排除文件夹 / 标签），
		// 不在文件浏览器里另造一套 —— 否则两处数字对不上，只会被当成 bug。
		new Setting(body)
			.setName("未完成笔记 · 进度着色")
			.setDesc(
				"按「离目标字数还有多远」分四档给文件名上色：越接近完成越醒目。" +
					"已读的行不叠色（✓ 已经代表读完了，两个完成语义打架会看不清）。" +
					"排除掉的文件夹 / 标签完全不打标记。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.explorerIncompleteMark)
					.onChange(async (value) => {
						this.plugin.settings.explorerIncompleteMark = value;
						await this.plugin.saveSettings();
						this.plugin.applyExplorerEnhance();
					});
			});

		new Setting(body)
			.setName("未完成笔记 · 进度徽标")
			.setDesc(
				"在文件名行尾显示「45%」这类小徽标。默认关闭 —— 着色已经能看出进度，" +
					"徽标留给想要精确数字的场景。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.explorerIncompleteBadge)
					.onChange(async (value) => {
						this.plugin.settings.explorerIncompleteBadge = value;
						await this.plugin.saveSettings();
						this.plugin.applyExplorerEnhance();
					});
			});

		new Setting(body)
			.setName("使用轨迹采集")
			.setDesc(
				"记录每篇笔记的打开次数与最近打开时间（纯本地，存 .repo-dashboard/usage.json，不入云）。" +
					"供文件树痕迹与后续「工作轨迹」使用；关闭后不再记录，已有数据保留。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.usageTrack)
					.onChange(async (value) => {
						this.plugin.settings.usageTrack = value;
						await this.plugin.saveSettings();
						this.plugin.usage?.setEnabled(value);
					});
			});

		new Setting(body)
			.setName("文件浏览器 · 使用痕迹")
			.setDesc("在文件行第二行显示用量痕迹：今日读过 / 常返 / 久未打开。")
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.explorerUsageTrace)
					.onChange(async (value) => {
						this.plugin.settings.explorerUsageTrace = value;
						await this.plugin.saveSettings();
						this.plugin.applyExplorerEnhance();
					});
			});

		new Setting(body)
			.setName("默认展开全部文件夹")
			.setDesc(
				"打开库时自动展开文件树的所有层级，子文件夹不再需要逐层点开（社区文件浏览器的默认行为）。" +
					"你一旦手动折叠过某个文件夹，就不再自动展开，完全按你的手动状态来。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.explorerAutoExpand !== false)
					.onChange(async (value) => {
						this.plugin.settings.explorerAutoExpand = value;
						await this.plugin.saveSettings();
						this.plugin.applyExplorerEnhance();
					});
			});
	}

	// ── 分区：卡片工作台 ──
	private renderCardWorkspaceSection(body: HTMLElement): void {
		body.createEl("h2", {
			text: "🗂️ 卡片工作台",
			cls: "vc-set-h2",
		}).setAttribute("title", "左侧导航 + 卡片流的工作台：文件夹 / 标签 / 在读 / 任务 / 工作轨迹等分区。");

		new Setting(body)
			.setName("仓库优化模块（大库必开）")
			.setDesc(
				"卡片工作台的正文搜索改用「按需扫描 + 内容缓存」：边打字边出结果，内存占用低。" +
					"关闭后会退回旧的「全库倒排索引」方案 —— 该方案实测在 800+ 篇的库里要占十几 GB 内存，会把 Obsidian 撑爆，仅建议 300 篇以内的小库关闭。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.cwRepoOptimize !== false)
					.onChange(async (value) => {
						this.plugin.settings.cwRepoOptimize = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("显示完整名称（不截断）")
			.setDesc(
				"导航的文件夹 / 标签名与卡片标题换行显示全名，不用省略号。窄侧栏下会更占高度，适合名字长的库。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.cwFullNames)
					.onChange(async (value) => {
						this.plugin.settings.cwFullNames = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("后台预热联动数据")
			.setDesc(
				"打开卡片工作台 2.5 秒后，在后台静默加载「三插件联动」的三个源（星标高亮块 / 收藏大纲 / 阅读路标），" +
					"点开联动行时直接秒出。预热分批让位、关掉视图即取消；若机器上明显卡顿，可关掉改为按需加载。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.cwPreheatLinks !== false)
					.onChange(async (value) => {
						this.plugin.settings.cwPreheatLinks = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("批量模式：点卡片 = 打开笔记")
			.setDesc(
				"开启时，批量模式下点卡片仍然是打开笔记，勾选请点卡片左上角的小方块" +
					"（或 Ctrl/Cmd + 点、Shift 连选）——不会出现「开了批量就点不开笔记、只能去更多菜单里找新标签页」。" +
					"关掉则退回旧习惯：点卡片就是勾选/取消。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.cwBatchClickOpen !== false)
					.onChange(async (value) => {
						this.plugin.settings.cwBatchClickOpen = value;
						await this.plugin.saveSettings();
					});
			});

		body.createEl("h3", { text: "显示哪些导航分区", cls: "vc-set-h3" });
		body.createEl("p", {
			text: "关掉不用的分区，导航栏才不会被撑爆。只影响卡片工作台的导航栏，不影响各独立视图。",
			cls: "setting-item-description",
		});
		for (const sec of CW_NAV_SECTIONS) {
			const hidden = this.plugin.settings.cwHiddenSections;
			new Setting(body)
				.setName(sec.label)
				.addToggle((toggle) => {
					toggle
						.setValue(!hidden.includes(sec.id))
						.onChange(async (value) => {
							this.plugin.settings.cwHiddenSections = value
								? hidden.filter((s) => s !== sec.id)
								: [...hidden, sec.id];
							await this.plugin.saveSettings();
						});
				});
		}

		// 「属性」分区：用户自选哪些 frontmatter 属性进来做属性树（不是全部属性）
		body.createEl("h3", { text: "属性分区 · 选择显示哪些属性", cls: "vc-set-h3" });
		body.createEl("p", {
			text:
				"勾选后，这些属性会以「属性 → 值」的树形进入卡片工作台导航的「属性」分区，点值即筛选出带该属性的笔记。" +
				"只放你关心的属性——全部属性堆进导航会撑爆它。",
			cls: "setting-item-description",
		});
		const propBox = body.createDiv({ cls: "vc-cw-prop-box" });
		const drawProps = (candidates: Array<{ name: string; count: number }>): void => {
			propBox.empty();
			const chosen = this.plugin.settings.cwPropertyTree;
			const chosenSet = new Set(chosen);
			const shown = new Set<string>();
			for (const c of candidates) {
				shown.add(c.name);
				const row = propBox.createDiv({ cls: "vc-cw-prop-row" });
				const cb = row.createEl("input", { type: "checkbox" });
				cb.checked = chosenSet.has(c.name);
				cb.addEventListener("change", () => {
					const cur = this.plugin.settings.cwPropertyTree;
					this.plugin.settings.cwPropertyTree = cb.checked
						? [...cur.filter((x) => x !== c.name), c.name]
						: cur.filter((x) => x !== c.name);
					void this.plugin.saveSettings();
				});
				row.createSpan({ cls: "vc-cw-prop-name", text: c.name });
				row.createSpan({ cls: "vc-cw-prop-count", text: `${c.count} 篇` });
			}
			// 已选但不在候选里的（手动添加 / 扫描前选的）也要能看见和移除
			for (const name of chosen) {
				if (shown.has(name)) continue;
				const row = propBox.createDiv({ cls: "vc-cw-prop-row" });
				const cb = row.createEl("input", { type: "checkbox" });
				cb.checked = true;
				cb.addEventListener("change", () => {
					this.plugin.settings.cwPropertyTree = this.plugin.settings.cwPropertyTree.filter(
						(x) => x !== name,
					);
					void this.plugin.saveSettings();
					drawProps(candidates);
				});
				row.createSpan({ cls: "vc-cw-prop-name", text: name });
				row.createSpan({ cls: "vc-cw-prop-count", text: "手动添加" });
			}
			if (!candidates.length && !chosen.length) {
				propBox.createDiv({
					cls: "setting-item-description",
					text: "点下方「扫描库中的属性」列出候选，或直接手动输入属性名。",
				});
			}
		};
		drawProps([]);
		new Setting(body)
			.setName("扫描库中的属性")
			.setDesc("列出全库 frontmatter 里实际出现的属性（按出现篇数降序），勾选即加入。")
			.addButton((b) =>
				b.setButtonText("扫描").onClick(async () => {
					const n = new Notice("正在扫描全库属性…", 0);
					try {
						const c = await this.scanVaultPropNames();
						drawProps(c);
						new Notice(`扫描完成，找到 ${c.length} 个属性`);
					} catch (e) {
						new Notice("扫描失败：" + (e instanceof Error ? e.message : String(e)));
					} finally {
						n.hide();
					}
				}),
			);
		const addRow = body.createDiv({ cls: "vc-cw-prop-add" });
		const nameIn = addRow.createEl("input", { type: "text", placeholder: "属性名（如 作者）" });
		addRow
			.createEl("button", { cls: "mod-cta", text: "添加" })
			.addEventListener("click", () => {
				const name = nameIn.value.trim();
				if (!name) return;
				const cur = this.plugin.settings.cwPropertyTree;
				if (!cur.includes(name)) this.plugin.settings.cwPropertyTree = [...cur, name];
				void this.plugin.saveSettings();
				nameIn.value = "";
				drawProps(this.lastPropCandidates);
			});
	}

	/** 扫描全库 frontmatter 实际出现的属性键（含 Obsidian 原生属性登记表 types.json），按篇数降序。 */
	private lastPropCandidates: Array<{ name: string; count: number }> = [];
	private async scanVaultPropNames(): Promise<Array<{ name: string; count: number }>> {
		const app = this.plugin.app;
		const counts = new Map<string, number>();
		const bump = (name: string): void => {
			if (!name) return;
			counts.set(name, (counts.get(name) ?? 0) + 1);
		};
		try {
			for (const f of app.vault.getMarkdownFiles()) {
				const fm = app.metadataCache.getFileCache(f)?.frontmatter;
				if (!fm) continue;
				for (const k of Object.keys(fm)) bump(k);
			}
		} catch (e) {
		  /* 扫描失败就只用登记表 */
		  swallow('settings:silent', e)
		}
		try {
			const dir = app.vault.configDir || ".obsidian";
			const p = `${dir}/types.json`;
			if (await app.vault.adapter.exists(p)) {
				const raw = await app.vault.adapter.read(p);
				const obj = JSON.parse(raw) as Record<string, unknown>;
				for (const k of Object.keys(obj ?? {})) bump(k);
			}
		} catch (e) {
		  /* 没有登记表/读不到就算了 */
		  swallow('settings:silent', e)
		}
		this.lastPropCandidates = [...counts.entries()]
			.map(([name, count]) => ({ name, count }))
			.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
			.slice(0, 60);
		return this.lastPropCandidates;
	}

	// ── 分区：书架与阅读 ──
	private renderBookshelfSection(body: HTMLElement): void {
		body.createEl("h2", {
			text: "📚 书架与阅读",
			cls: "vc-set-h2",
		}).setAttribute("title", "类图书馆的笔记整理：月度目标、借阅状态、阅读画像与书架整理。");

		new Setting(body)
			.setName("月度净字数目标")
			.setDesc(
				"看板「写作画像」目标进度环的月度目标值（净字数）。达到后环显示为完成态。",
			)
			.addText((text) => {
				text
					.setPlaceholder("10000")
					.setValue(String(this.plugin.settings.monthlyWordGoal))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.monthlyWordGoal = Number.isFinite(n) && n > 0
							? Math.floor(n)
							: DEFAULT_SETTINGS.monthlyWordGoal;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("默认在读周期（天）")
			.setDesc(
				"标记「在读 / 已读」且未手填「计划日期」时，自动补的默认结束日期 = 开始 / 已读日期 + N 天。改这里即可全局调整，无需重部署；手填的计划日期不受影响。",
			)
			.addText((text) => {
				text
					.setPlaceholder("30")
					.setValue(String(this.plugin.settings.defaultReadingPlanDays))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.defaultReadingPlanDays = Number.isFinite(n) && n > 0
							? Math.floor(n)
							: DEFAULT_SETTINGS.defaultReadingPlanDays;
						setDefaultReadingPlanDays(this.plugin.settings.defaultReadingPlanDays);
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("每日整理目标（篇）")
			.setDesc(
				"书架「已读统计」卡里「今日整理」进度条的分母（今日整理篇数 / 每日目标）。填 0 = 不单独设目标：此时若存在有效的整理计划，自动改用计划的「每天需要整理 N 本」当分母；两者都没有就不显示这条进度条。",
			)
			.addText((text) => {
				text
					.setPlaceholder("5")
					.setValue(String(this.plugin.settings.dailyReadGoal))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.dailyReadGoal =
							Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
						await this.plugin.saveSettings();
						this.plugin.bookshelfRefresh?.();
					});
			});

		new Setting(body)
			.setName("阅读会话采集")
			.setDesc(
				"开启后自动记录每篇的「阅读时长 / 阅读次数 / 最后阅读时间」（微信读书式计时器：失焦、有弹窗、切到别的笔记时暂停；连续无输入超过下方封顶时长即停止累计）。数据独立存于 .repo-dashboard/reading-sessions/，**不写笔记 frontmatter**（避免全库 mtime 变动触发重建索引）。「阅读详情」与「已读事件流」会显示这些真实数据。",
			)
			.addToggle((toggle) => {
				toggle.setValue(this.plugin.settings.readingSessionEnabled).onChange(async (value) => {
					this.plugin.settings.readingSessionEnabled = value;
					await this.plugin.saveSettings();
					this.plugin.reconfigureReadingSession();
				});
			});

		new Setting(body)
			.setName("阅读会话 · 空闲封顶（分钟）")
			.setDesc(
				"连续无输入（键盘 / 鼠标 / 滚动 / 触摸）超过该时长即停止累计，防「挂着不动」虚增阅读时长。默认 5 分钟。",
			)
			.addText((text) => {
				text.setPlaceholder("5").setValue(String(this.plugin.settings.readingIdleCapMin)).onChange(async (value) => {
					const n = Number(value);
					this.plugin.settings.readingIdleCapMin = Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_SETTINGS.readingIdleCapMin;
					await this.plugin.saveSettings();
					this.plugin.reconfigureReadingSession();
				});
			});

		new Setting(body)
			.setName("阅读会话 · 保留天数")
			.setDesc("阅读会话数据只保留最近 N 天，超期日文件自动裁剪（防膨胀）。默认 180 天。修改后下次落盘生效。")
			.addText((text) => {
				text.setPlaceholder("180").setValue(String(this.plugin.settings.readingSessionRetentionDays)).onChange(async (value) => {
					const n = Number(value);
					this.plugin.settings.readingSessionRetentionDays =
						Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_SETTINGS.readingSessionRetentionDays;
					await this.plugin.saveSettings();
					this.plugin.reconfigureReadingSession();
				});
			});

		new Setting(body)
			.setName("月度新增文件数目标")
			.setDesc(
				"与「月度净字数目标」并存：设了文件数目标后，看板进度环与月末预测会改用新增文件数口径；两者都设则同时展示。留 0 表示不设。",
			)
			.addText((text) => {
				text
					.setPlaceholder("0")
					.setValue(String(this.plugin.settings.monthlyFileGoal))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.monthlyFileGoal = Number.isFinite(n) && n > 0
							? Math.floor(n)
							: 0;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("情境化默认视图")
			.setDesc(
				"开启后，每次打开看板会按当前时间/场景自动选择落地月份与聚焦维度：月初自动打开上月完整回顾；工作日早间聚焦本周；周末与工作日其他时段展示月度汇总。关闭则始终打开本月。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.contextualDefault)
					.onChange(async (value) => {
						this.plugin.settings.contextualDefault = value;
						await this.plugin.saveSettings();
						});
						});

						// 书架范围：**点选文件夹**（不手打路径，避免输错成库里不存在的目录而静默失效）
						const bsBox = body.createDiv({ cls: "vc-scope-box" });
						renderFolderScope(bsBox, this.app, this.plugin.settings.bookshelf, {
							includeName: "书架范围 · 仅统计这些文件夹（可选）",
							includeDesc:
								"白名单：仅这些文件夹（含子路径）下的笔记纳入书架与全部统计（整理进度、阅读完成度、每月已读）。留空 = 不限（用下方排除列表即可）。可与排除列表共用：include 优先级更高，命中白名单的即便也落在排除列表里仍保留。",
							excludeName: "书架范围 · 排除这些文件夹",
							excludeDesc:
								"黑名单：这些文件夹（含子路径）下的笔记不纳入书架与全部统计。适合临时文件、日记、素材、附件等不需要整理的目录。输入文件夹名即出建议，点选加入。",
							includeEmpty: "不限（全库）",
							excludeEmpty: "不排除",
							onChange: () => {
								void this.plugin.saveSettings();
								this.plugin.bookshelfRefresh();
							},
						});

						new Setting(body)
						.setName("「插入阅读到」标记形态")
						.setDesc(
						"「更好的仓库：标记阅读进度（插入阅读到）」在正文插入的标记样式。callout：醒目可折叠块「> [!note] 📖 阅读到：N（P%）」（默认，最直观）。list：普通列表项「- 📖 阅读到：...」。heading：二级标题「## 📖 阅读到：...」，会出现在右侧大纲面板、可点击直接跳到上次阅读位置，但会在光标处插入一个标题、与文档标题层级混排。三种形态对行号/进度计算无影响，且互相兼容（旧标记仍能被识别、跳转）。",
						)
						.addDropdown((dd) => {
						dd.addOption("callout", "醒目块 callout（默认）")
							.addOption("list", "列表项 list")
							.addOption("heading", "标题 heading（进大纲可跳转）")
							.setValue(this.plugin.settings.readingMarkStyle ?? "callout")
							.onChange(async (value) => {
								this.plugin.settings.readingMarkStyle = value as
									| "callout"
									| "list"
									| "heading";
								await this.plugin.saveSettings();
							});
						});

						new Setting(body)
							.setName("任务中心 · 默认分组方式")
							.setDesc(
								"按日期：逐日分组（组头形如「2026年10月5日 · 今天」），顺序为逾期（最早的在前）→ 今天 → 未来（近的在前）→ 无日期 → 收件箱待分流（默认）；按文件：按笔记聚合，组头为笔记名。视图内也可临时切换，切换后记忆到这里。",
							)
							.addDropdown((dd) =>
								dd
									.addOption("date", "按日期")
									.addOption("file", "按文件")
									.setValue(this.plugin.settings.taskCenterGroupMode)
									.onChange(async (v) => {
										this.plugin.settings.taskCenterGroupMode = v as "date" | "file";
										await this.plugin.saveSettings();
									}),
							);

						new Setting(body)
							.setName("任务中心 · 显示已完成")
							.setDesc(
								"开启后，笔记里已勾选的 - [x] 会收进任务中心最底部的「已完成」组（默认折叠，不进「共 N 项 / 逾期 / 今天」统计）。关闭则回到「只看未完成」。",
							)
							.addToggle((t) =>
								t
									.setValue(this.plugin.settings.taskCenterShowDone !== false)
									.onChange(async (v) => {
										this.plugin.settings.taskCenterShowDone = v;
										await this.plugin.saveSettings();
									}),
							);

						new Setting(body)
							.setName("任务中心 · 每篇最多带几条已完成")
							.setDesc(
								"默认 20。老笔记可能压着几十上百条已勾选项，全摊出来会淹没真正待办；取文件靠后的 N 条（勾完的任务一般留在原处）。填 0 等于不显示已完成。",
							)
							.addText((t) =>
								t
									.setPlaceholder("20")
									.setValue(String(this.plugin.settings.taskCenterDonePerFile ?? 20))
									.onChange(async (v) => {
										const n = Number(v.trim());
										this.plugin.settings.taskCenterDonePerFile =
											Number.isFinite(n) && n >= 0 ? Math.min(200, Math.round(n)) : 20;
										await this.plugin.saveSettings();
									}),
							);

						new Setting(body)
							.setName("任务中心 · 内联日期属性")
							.setDesc(
								"解析哪些 Dataview 风格内联日期，如 [due::2024-09-10]、[created::2024-09-10]。每行一个属性名（不区分大小写），顺序即优先级；主分组日期取排在最前的那个。可改成你自己的 key，如 日期、完成日。只认列表内的 key，不会扫到非任务的其它 `::` 属性。",
							)
							.addTextArea((t) => {
								t.inputEl.setAttribute("rows", "4");
								t.setValue(this.plugin.settings.taskCenterInlineDateProps.join("\n")).onChange(
									async (v) => {
										this.plugin.settings.taskCenterInlineDateProps = v
											.split(/[\n,，]/)
											.map((s) => s.trim())
											.filter(Boolean);
										await this.plugin.saveSettings();
									},
								);
							})
							.addButton((btn) =>
								btn.setButtonText("恢复默认").onClick(async () => {
									const ok = await confirmAction(
										this.app,
										"把「任务中心内联日期属性」恢复为默认的 due / scheduled / start / created？已输入的自定义 key 会被覆盖。",
										{ title: "恢复默认属性名", confirmText: "恢复默认", cancelText: "取消" },
									);
									if (!ok) return;
									this.plugin.settings.taskCenterInlineDateProps = [
										"due",
										"scheduled",
										"start",
										"created",
									];
									await this.plugin.saveSettings();
									this.display();
								}),
							);

		// 🎲 随机漫游笔记：范围（指定 / 排除 文件夹与标签）——左侧 ribbon 图标直接随机打开一篇
		body.createEl("h3", {
			cls: "vc-subsection",
			text: "🎲 随机漫游笔记",
		}).setAttribute(
			"title",
			"按范围随机打开一篇笔记。左侧 shuffle 图标（或命令「随机漫游笔记」）会直接随机打开一篇，不弹窗。",
		);
		const roamBox = body.createDiv({ cls: "vc-roam-scope" });
		const drawRoam = () => {
			roamBox.empty();
			renderRoamScope(roamBox, this.app, this.plugin, drawRoam);
		};
		drawRoam();
						}

	// ── 分区：快照与存储 ──
	private renderStorageSection(body: HTMLElement): void {
		body.createEl("h2", {
			text: "🗄️ 快照与存储",
			cls: "vc-set-h2",
		}).setAttribute("title", "快照保留策略、本地缓存管理与全库查找替换。");

		new Setting(body)
			.setName("单文件快照保留上限")
			.setDesc(
				"仅统计跨日版本（当日多版本为临时版本不计入）。超过后按「智能保留」策略清理：优先删最老且改动小的版本，改动大的旧版本予以保留；最早的基线版本永不删除。",
			)
			.addText((text) => {
				text
					.setPlaceholder("50")
					.setValue(String(this.plugin.settings.maxSnapshots))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.maxSnapshots =
							Number.isFinite(n) && n > 0
								? Math.floor(n)
								: DEFAULT_SETTINGS.maxSnapshots;
						await this.plugin.saveSettings();
						this.plugin.enforceRetentionNow();
					});
			});

		new Setting(body)
			.setName("近期保底天数（分级上限）")
			.setDesc(
				"分级保留：最近 N 天内的历史版本不受「单文件快照保留上限」约束，始终完整保留；仅对该窗口之前的老版本执行清理。设为 0 关闭。",
			)
			.addText((text) => {
				text
					.setPlaceholder("90")
					.setValue(String(this.plugin.settings.recentKeepDays))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.recentKeepDays =
							Number.isFinite(n) && n >= 0
								? Math.floor(n)
								: DEFAULT_SETTINGS.recentKeepDays;
						await this.plugin.saveSettings();
						this.plugin.enforceRetentionNow();
					});
			});

		new Setting(body)
			.setName("月度保底覆盖月数")
			.setDesc(
				"每个自然月至少保留 1 个版本（不受「单文件保留快照上限」约束），但仅对最近 N 个自然月生效；更早月份的月度保底会被释放。每个自然年仍保底 1 个版本。",
			)
			.addText((text) => {
				text
					.setPlaceholder("20")
					.setValue(String(this.plugin.settings.monthlyFloorMonths))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.monthlyFloorMonths =
							Number.isFinite(n) && n >= 1
								? Math.floor(n)
								: DEFAULT_SETTINGS.monthlyFloorMonths;
						await this.plugin.saveSettings();
						this.plugin.enforceRetentionNow();
					});
			});

		new Setting(body)
			.setName("智能保留重要版本")
			.setDesc(
				"开启后，超出保留上限时优先删除最老且改动小的版本；若最老版本改动较大则跳过、删除次老的旧版本。关闭则始终删除最老的旧版本（基线始终保留）。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.pruneSmart)
					.onChange(async (value) => {
						this.plugin.settings.pruneSmart = value;
						await this.plugin.saveSettings();
						this.plugin.enforceRetentionNow();
					});
			});

		new Setting(body)
			.setName("重要版本改动阈值（行）")
			.setDesc(
				"单次改动行数（增+删）达到该值即视为「重要版本」受保护，不被智能清理删除；文件「创建」版本始终视为重要。仅当开启智能保留时生效。",
			)
			.addText((text) => {
				text
					.setPlaceholder("100")
					.setValue(String(this.plugin.settings.pruneSignificantLines))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.pruneSignificantLines =
							Number.isFinite(n) && n > 0
								? Math.floor(n)
								: DEFAULT_SETTINGS.pruneSignificantLines;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("单文件当日版本软上限")
			.setDesc(
				"同一天内的中间版本超过该值时丢弃最旧的中间版本（始终保留基线与当前最新），防止极端高频编辑当天占用过多空间。设为 0 关闭。",
			)
			.addText((text) => {
				text
					.setPlaceholder("20")
					.setValue(String(this.plugin.settings.dailySoftCap))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.dailySoftCap =
							Number.isFinite(n) && n >= 0
								? Math.floor(n)
								: DEFAULT_SETTINGS.dailySoftCap;
						await this.plugin.saveSettings();
					});
			});

		// 快照物理占用硬上限（容量自动裁剪兜底）
		new Setting(body)
			.setName("快照占用硬上限（MB）")
			.setDesc(
				"快照物理体积超过该值时，自动按「最旧可删版本优先」裁剪回上限内（始终保护基线、最新版本与保留策略锚点）。设为 0 表示不限制。",
			)
			.addSlider((slider) =>
				slider
					.setLimits(0, 2000, 50)
					.setValue(this.plugin.settings.snapshotStorageCapMB)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.snapshotStorageCapMB = value;
						await this.plugin.saveSettings();
						this.plugin.enforceRetentionNow();
					}),
			);

		// ===== 本地缓存管理 =====
		const cacheSetting = new Setting(body)
			.setName("本地快照缓存")
			.setDesc(
				"快照模式在本地存储文件历史快照。下面显示占用空间，可清理不再被引用的孤立快照或清空全部缓存（清空后下次打开会重新扫描建立基线）。",
			);
		const sizeSpan = cacheSetting.descEl.createSpan({
			cls: "vc-cache-size",
		});
		sizeSpan.setText("计算中…");
		const healthSpan = cacheSetting.descEl.createSpan({
			cls: "vc-cache-health",
		});
		healthSpan.setText("");
		cacheSetting.addButton((btn) =>
			btn			.setButtonText("清理孤立快照").onClick(async () => {
				// 2026-11-20 审计 S3：相邻的「清空缓存」有确认，这个反而没有。
				if (
					!(await confirmAction(
						this.app,
						"确定清理孤立快照？不再被引用的快照会被移入 snapshots/_orphans/ 隔离区（不永久删除）。",
						{ confirmText: "清理孤立快照", cancelText: "取消" },
					))
				)
					return;
				const n = await this.plugin.pruneCache();
				new Notice(`仓库仪表盘：清理（隔离）了 ${n} 个孤立快照`);
				await refreshCacheSize();
			}),
		);
		new Setting(body)
			.setName("自动回收冗余基线")
			.setDesc(
				"开启后，每次启动的「每日整理」与首次全量扫描完成时，会自动清理「仅含 1 个扫描基线、从未改动」的文件快照，显著缩减缓存；关闭则只能手动点「清理冗余基线」。",
			)
			.addToggle((tg) =>
				tg
					.setValue(this.plugin.settings.autoPruneBaselines)
					.onChange(async (value) => {
						this.plugin.settings.autoPruneBaselines = value;
						await this.plugin.saveSettings();
					}),
			);

		cacheSetting.addButton((btn) =>
			btn
				.setButtonText("清理冗余基线")
				.onClick(async () => {
					if (
						!(await confirmAction(
							this.app,
							"删除「仅含 1 个扫描基线、从未改动」的文件的快照？可显著缩减缓存，且不影响有编辑历史的文件。建议同时将「基线模式」设为「跳过」以防重新生成。",
						))
					)
						return;
					const r = await this.plugin.pruneRedundantBaselines();
					new Notice(
						`仓库仪表盘：清理了 ${r.files} 个冗余基线，回收 ${formatBytes(r.bytes)}`,
					);
					await refreshCacheSize();
				}),
		);
		cacheSetting.addButton((btn) =>
			btn
				.setButtonText("清空全部缓存")
				.setWarning()
				.onClick(async () => {
					if (
						!(await confirmAction(
							this.app,
							"确定清空全部本地快照缓存？整库还原备份、时间胶囊和替换撤销清单会保留，之后会重新扫描建立基线。",
							{ confirmText: "清空全部缓存", cancelText: "取消" },
						))
					)
						return;
					await this.plugin.clearCache();
					new Notice("仓库仪表盘：已清空本地缓存");
					this.plugin.store.refresh();
					await refreshCacheSize();
				}),
		);
		const refreshCacheSize = async () => {
			const stats = await this.plugin.getCacheStats();
			sizeSpan.setText(
				`当前占用 ${formatBytes(stats.totalBytes)}` +
					`（索引 ${formatBytes(stats.indexBytes)}，` +
					`快照 ${stats.blobCount} 个 / ${formatBytes(stats.blobBytes)}）`,
			);
			try {
				const d = await this.plugin.getDiagnose();
				healthSpan.empty();
				const tag = healthSpan.createSpan({
					cls: d.healthy ? "vc-health-ok" : "vc-health-warn",
					text: d.healthy
						? "索引健康 ✅"
						: d.corruptBuckets > 0
							? `${d.corruptBuckets} 个分片桶损坏 ⚠️`
							: `索引经自愈重建 ${d.recoveredCount} 个文件 ⚠️`,
				});
				tag.title = `已索引 ${d.fileCount} 个文件 · 增量 journal ${d.journalLines} 行` +
					(d.corruptBuckets > 0 ? ` · 有 ${d.corruptBuckets} 个分片桶损坏且无 journal 可恢复` : "");
			} catch {
				healthSpan.setText("");
			}
		};
		void refreshCacheSize();

		// ===== 备份管理（自动备份冗余清理） =====
		const backupSetting = body.createEl("div", { cls: "vc-subsection" });
		backupSetting.createEl("h4", { text: "自动备份管理", cls: "vc-subsection-title" });
		const backupDesc = backupSetting.createEl("p", {
			cls: "vc-setting-desc",
			text: "重组、历史恢复、时间旅行会在库内生成自动备份。下面是各备份目录占用，可清理过期备份（按「超 30 天 + 每目录保留最近 3 份」策略）。",
		});
		const backupSizeSpan = backupSetting.createEl("div", { cls: "vc-backup-size" });
		const refreshBtn = backupSetting.createEl("button", {
			text: "刷新备份占用",
			cls: "mod-cta",
		});
		refreshBtn.addEventListener("click", async () => {
			const stats = await this.plugin.getBackupStats();
			const rows = stats.items
				.filter((i) => i.count > 0)
				.map((i) => `${i.dir}：${i.count} 份 / ${formatBytes(i.bytes)}`)
				.join("；");
			backupSizeSpan.setText(
				stats.totalCount > 0
					? `合计 ${stats.totalCount} 份 / ${formatBytes(stats.totalBytes)}（${rows}）`
					: "当前无自动备份",
			);
		});
		const cleanBtn = backupSetting.createEl("button", {
			text: "清理过期备份",
			cls: "mod-warning",
		});
		cleanBtn.addEventListener("click", async () => {
			if (
				!(await confirmAction(
					this.app,
					"清理「超过 30 天」且「超出每目录最近 3 份」的自动备份？此操作不可撤销。",
					{ confirmText: "清理过期备份", cancelText: "取消" },
				))
			)
				return;
			const removed = await this.plugin.cleanRedundantBackups();
			new Notice(
				removed > 0
					? `仓库仪表盘：已清理 ${removed} 份过期备份`
					: "没有需要清理的过期备份",
			);
		});

		cacheSetting.addButton((btn) =>
			btn
				.setButtonText("全量仓库 Diff")
				.setTooltip("对比当前全部被追踪文件与历史锚点（最早基线/指定日期）的整体变化")
				.onClick(() => {
					new RepoDiffModal(this.app, this.plugin).open();
				}),
		);
		cacheSetting.addButton((btn) =>
			btn
				.setButtonText("缓存优化建议")
				.setTooltip("分析缓存占用并给出可执行的清理建议")
				.onClick(() => {
					new CacheAdviceModal(this.app, this.plugin).open();
				}),
		);

		const cacheListEl = cacheSetting.descEl.createDiv({
			cls: "vc-cache-list",
		});
		const renderCacheList = async () => {
			cacheListEl.empty();
			let files: Awaited<ReturnType<VaultChangelog["getCacheFileList"]>> = [];
			try {
				files = await this.plugin.getCacheFileList();
			} catch (e) {
			  /* 列表失败忽略 */
			  swallow('settings:silent', e)
			}
			if (files.length === 0) {
				cacheListEl.createSpan({
					cls: "vc-cache-empty",
					text: "（无缓存文件）",
				});
				return;
			}
			for (const f of files) {
				const row = cacheListEl.createDiv({ cls: "vc-cache-row" });
				row.createSpan({ cls: "vc-cache-name", text: f.name });
				const meta = row.createSpan({ cls: "vc-cache-meta" });
				const tag =
					f.kind === "index"
						? "索引"
						: f.referenced
							? "有效"
							: "孤儿";
				meta.setText(`${formatBytes(f.size)} · ${tag}`);
				if (!f.referenced) meta.addClass("vc-cache-orphan");
				row.createEl("button", {
					cls: "vc-cache-del",
					text: "删除",
				}).addEventListener("click", async () => {
					const warn =
						f.kind === "index"
							? "确定删除索引文件？将丢失全部历史记录（下次打开会重建基线）。"
							: f.referenced
								? "该快照仍被历史引用，删除后对应版本可能无法还原。确定删除？"
								: "确定删除该孤儿快照文件？";
					if (!(await confirmAction(this.app, warn))) return;
					await this.plugin.removeCacheFile(f.path);
					new Notice("仓库仪表盘：已删除 " + f.name);
					await renderCacheList();
					await refreshCacheSize();
				});
			}
		};
		void renderCacheList();

		// ===== 全库查找 / 替换 =====
		new Setting(body)
			.setName("全库查找 / 替换（仅 Markdown）")
			.setDesc(
				"对全部 Markdown 文件执行查找替换。执行前自动打快照兜底，并生成可撤销清单；可在下方「撤销上次替换」还原。",
			)
			.addButton((btn) =>
				btn
					.setButtonText("打开查找替换")
					.setTooltip("对全部 Markdown 文件执行查找/替换（带预览与撤销）")
					.onClick(() => {
						new ReplaceModal(this.app, this.plugin).open();
					}),
			);

		let undoState = "";
		const undoSetting = new Setting(body)
			.setName("撤销上次替换")
			.setDesc("将最近一次全库替换逐文件还原为替换前内容。")
			.addButton((btn) =>
				btn
					.setButtonText("撤销上次替换")
					.setTooltip("读取最近一份撤销清单并逐文件还原")
					.setWarning()
					.onClick(async () => {
						btn.setButtonText("处理中…").setDisabled(true);
						try {
							const msg = await ReplaceModal.undoLastReplace(
								this.app,
								this.plugin.settings.storageDir,
							);
							undoState = msg;
							new Notice("仓库仪表盘：" + msg);
						} catch (e) {
							undoState = "撤销失败：" + (e instanceof Error ? e.message : String(e));
							new Notice(undoState);
						} finally {
							btn.setButtonText("撤销上次替换").setDisabled(false);
							undoHint.setText(undoState);
						}
					}),
			);
		const undoHint = undoSetting.descEl.createSpan({ cls: "vc-replace-undo-state" });

		// ===== 事件存储容量上限 =====
		new Setting(body)
			.setName("事件记录容量上限")
			.setDesc(
				"events.json 中最多保留 N 条合并/拆分/重组事件，超出自动裁剪最旧记录，防止极端情况下文件膨胀。设为 0 表示不限制。默认 500。",
			)
			.addText((txt) =>
				txt
					.setPlaceholder("500")
					.setValue(String(this.plugin.settings.maxEvents))
					.onChange(async (value) => {
						const n = parseInt(value, 10);
						this.plugin.settings.maxEvents = isNaN(n) || n < 0 ? 500 : n;
						await this.plugin.saveSettings();
					}),
			);

		// ===== 标签树显示 =====
		body.createEl("h2", {
			text: "🏷️ 标签树",
			cls: "vc-set-h2",
		}).setAttribute("title", "标签树文档条的版本号、其它标签与行距显示。");

		new Setting(body)
			.setName("文档条显示其它标签")
			.setDesc(
				"标签树文档条第三行以小字 chip 显示该文件除当前标签分支外的其它标签（帮助识别跨标签共享）。隐藏：不显示；显示 3 个：最多 3 个再 +N；全部：完整显示并自动换行（不裁断）。",
			)
			.addDropdown((dd) => {
				dd.addOption("off", "隐藏")
					.addOption("3", "显示 3 个")
					.addOption("all", "全部（自动换行）")
					.setValue(this.plugin.settings.tagTreeOtherTags)
					.onChange(async (value) => {
						this.plugin.settings.tagTreeOtherTags = value as
							| "off"
							| "3"
							| "all";
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("文档条分隔线")
			.setDesc(
				"开启后，标签树文档条之间加一条淡分隔线并加大行距，便于区分相邻笔记；关闭则为紧凑无分隔线排版。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.tagTreeRowSeparator)
					.onChange(async (value) => {
						this.plugin.settings.tagTreeRowSeparator = value;
						await this.plugin.saveSettings();
						// 排版开关必须立即重排，否则要等下次刷新才生效（旧实现同样不实时）
						this.refreshTagTreeViews();
					});
			});

		new Setting(body)
			.setName("标签树：专属命名空间根（从二级展示）")
			.setDesc(
				"逗号分隔的标签根，如「关键词,高亮块」。这些根只作命名空间，渲染时跳过、直接展示二级（领域/子值），避免单一根 + 海量子值把标签树坍缩成稀疏大分支。与高亮块插件的「高亮块/」专属标签同理。",
			)
			.addText((t) =>
				t.setPlaceholder("关键词,高亮块")
					.setValue((this.plugin.settings.tagTreeSkipRoots ?? []).join(","))
					.onChange(async (v) => {
						this.plugin.settings.tagTreeSkipRoots = v
							.split(/[,，]/)
							.map((s) => s.trim())
							.filter(Boolean);
						await this.plugin.saveSettings();
						this.refreshTagTreeViews();
					}),
			);

		new Setting(body)
			.setName("标签树：单分支子标签上限")
			.setDesc(
				"某标签的直接子标签超过此数时默认折叠 + 懒渲染（兜底；与上面从二级展示互补，应对二级本身也极多的情况）。",
			)
			.addText((t) =>
				t.setPlaceholder("50")
					.setValue(String(this.plugin.settings.tagTreeBranchCap ?? 50))
					.onChange(async (v) => {
						const n = parseInt(v, 10);
						this.plugin.settings.tagTreeBranchCap = Number.isFinite(n) && n > 0 ? n : 50;
						await this.plugin.saveSettings();
						this.refreshTagTreeViews();
					}),
			);

		new Setting(body)
			.setName("标签树：忽略标签（完全排除）")
			.setDesc(
				"逗号分隔的标签根，如「高亮块」。这些根及其全部子孙从标签树中彻底剔除，使文档标签与高亮块等专属插件标签分开显示。优先级高于上面的「从二级展示」。",
			)
			.addText((t) =>
				t.setPlaceholder("高亮块")
					.setValue((this.plugin.settings.tagTreeIgnoreTags ?? []).join(","))
					.onChange(async (v) => {
						this.plugin.settings.tagTreeIgnoreTags = v
							.split(/[,，]/)
							.map((s) => s.trim())
							.filter(Boolean);
						await this.plugin.saveSettings();
						this.refreshTagTreeViews();
					}),
			);
	}

	// ── 分区：知识地图 ──
	private renderKnowledgeMapSection(body: HTMLElement): void {
		body.createEl("h2", {
			text: "🗺️ 知识地图",
			cls: "vc-set-h2",
		}).setAttribute("title", "知识地图的领域分类标签根。");

		new Setting(body)
			.setName("知识地图：标签根（领域分类）")
			.setDesc(
				"逗号分隔的标签根，如「文章,关键词」。知识地图只把以这些根开头的标签当作分类骨架：根后第 1 段＝领域，第 2 段＝关键词（如 `文章/政治/宪法` → 领域＝政治、关键词＝宪法）。你的库若用 `文章/领域/关键词` 体系，填「文章」即可立刻复用全部笔记；留空则回退默认「关键词」。改动即时重绘。",
			)
			.addText((t) =>
				t.setPlaceholder("文章,关键词")
					.setValue((this.plugin.settings.kmTagRoots ?? []).join(","))
					.onChange(async (v) => {
						this.plugin.settings.kmTagRoots = v
							.split(/[,，]/)
							.map((s) => s.trim().replace(/\/+$/, ""))
							.filter(Boolean);
						await this.plugin.saveSettings();
						this.plugin.store.refresh();
					}),
			);

		new Setting(body)
			.setName("知识地图：增长图默认口径")
			.setDesc(
				"「各领域笔记增长」多重折线图的默认口径：月增量＝每月新建篇数（看节奏）；累计＝至今存量（看积累）。" +
					"在图表头部可随时切换，这里只决定下次打开时的默认值。",
			)
			.addDropdown((d) => {
				d.addOption("monthly", "月增量")
					.addOption("cumulative", "累计")
					.setValue(this.plugin.settings.kmGrowthMode ?? "monthly")
					.onChange(async (v) => {
						this.plugin.settings.kmGrowthMode = v === "cumulative" ? "cumulative" : "monthly";
						await this.plugin.saveSettings();
						this.plugin.store.refresh();
					});
					});

					// ── 局部关系（标签树聚焦模式里那张卡）──
					body.createEl("h3", { text: "局部关系（标签树聚焦模式）", cls: "vc-set-h3" }).setAttribute(
					"title",
					"聚焦当前笔记后，这张卡会列出它周围的邻居笔记。来源可开关，空来源自动隐藏。",
					);
					const relToggle = (
					name: string,
					desc: string,
					key: "showTagSiblings" | "relShowKeyword" | "relShowDomain" | "relShowLinks" | "relShowCochange",
					): void => {
					new Setting(body)
					.setName(name)
					.setDesc(desc)
					.addToggle((t) =>
						t.setValue(this.plugin.settings[key] ?? false).onChange(async (v) => {
							this.plugin.settings[key] = v;
							await this.plugin.saveSettings();
							this.refreshTagTreeViews();
						}),
					);
					};
					relToggle(
					"局部关系：共享关键词邻居",
					"按 `关键词/领域/关键词` 标签的共享数排序邻居，行内显示共享了哪几个关键词。主力来源，默认开。",
					"relShowKeyword",
					);
					relToggle(
					"局部关系：同领域弱关系",
					"领域相同但没有共享关键词的笔记，排最后、标注「同领域：X」。默认开。",
					"relShowDomain",
					);
					relToggle(
					"局部关系：出链 / 反链",
					"基于 `[[双链]]` 的关系。你若不用双链，这一节恒空，可关掉减少噪音。",
					"relShowLinks",
					);
					relToggle(
					"局部关系：同批变更（共变）",
					"同一次提交里一起改动的笔记（近 12 个月，排除批量提交）。零维护，默认开。",
					"relShowCochange",
					);
					relToggle(
					"局部关系：旧的「同标签」节",
					"每个标签各一节的旧形态，默认关——已被「共享关键词」吸收。只有非层级标签（如 #待整理）才需要打开。",
					"showTagSiblings",
					);
					}

					/**
					* 🧩 块操作（2026-10-16 新增，**默认关**）。
	 *
	 * 这是本插件第一个"编辑器里的鼠标交互"类功能，所以设置项只对准三件事：
	 * **形态 / 入口 / 危险动作**，而不是堆功能开关：
	 *   ① 总开关（关 = 完全无感，等于没装这个功能）
	 *   ② 桌面形态：行首小按钮（把这行文字推右约 18px）vs 左侧独立带（不推文字，多一列）
	 *   ③ 移动端手柄显示（2026-10-20 改：行首内联手柄，始终可见 / 仅当前块 / 关）
	 *   ④ 删除二次确认（默认要，配合 Ctrl+Z）
	 *   ⑤ 多选上限（超了拒绝并提示分批，报告 §4.6）
	 */
	private renderBlockOpsSection(body: HTMLElement): void {
		body.createEl("h2", { text: "🧩 块操作", cls: "vc-set-h2" }).setAttribute(
			"title",
			"类 Notion 的块手柄：悬停行首 → 复制块内容 / 复制块链接 / 加下划线 / 标跨文档基线 / 多选 / 删除块。",
		);

		body.createEl("p", {
			cls: "setting-item-description",
			text:
				"默认关闭。开启后鼠标悬停在某一行行首会出现手柄（点它弹出动作条）；" +
				"移动端则是在每个段落行首画一条手柄（始终可见，不占左侧栏），按下再松开才开（防滚动误触）。" +
				"也可以随时用命令面板的「块操作 · 当前块…」对光标所在块操作；" +
				"只想改这一段正文，用「块编辑 · 当前块…」或动作条里的「编辑块内容」（不用在行首点光标）。",
		});

		// G-2 必修②：写锁只在**当前这一端**的进程内生效，跨端并发挡不住，必须写清而不是假装安全
		body.createEl("p", {
			cls: "setting-item-description",
			text:
				"多端写风险：块引用与跨文档基线会在「基准」那一处做写回。本插件的写锁只在当前这一端的进程内生效 —— " +
				"PC 与手机（或同步盘）同时在线、又同时改同一处基准时，仍可能丢一次改动。" +
				"改完一处先等同步落盘，再动另一端的同一段。",
		});

		new Setting(body)
			.setName("启用块操作")
			.setDesc("总开关。关闭时完全不出现手柄与触摸带，也不会接管任何点击（与以前完全一样）。")
			.addToggle((toggle) => {
				toggle.setValue(this.plugin.settings.blockOpsEnabled === true).onChange(async (value) => {
					this.plugin.settings.blockOpsEnabled = value;
					await this.plugin.saveSettings();
					// 刚打开 → 立刻给一次引导（看完就记标志，之后不再弹）
					if (value) maybeShowBlockGuide(this.plugin);
				});
			});

		new Setting(body)
			.setName("桌面手柄形态")
			.setDesc(
				"行首小按钮：手柄出现在该行行首，悬停时把这行文字推右约 18px（默认，看起来最自然）；" +
					"左侧独立带：在行号栏外侧多一列窄带，不推文字，但多占一条栏（和行号并排会显得挤）。",
			)
			.addDropdown((d) => {
				d.addOption("row", "行首小按钮（推荐）");
				d.addOption("gutter", "左侧独立带（不推文字）");
				d.setValue(this.plugin.settings.blockOpsDesktopStyle ?? "row").onChange(async (v) => {
					this.plugin.settings.blockOpsDesktopStyle = v === "gutter" ? "gutter" : "row";
					await this.plugin.saveSettings();
				});
			});

		new Setting(body)
			.setName("移动端手柄显示")
			.setDesc(
				"移动端没有悬停，手柄直接画在段落行首（不再单占左侧一列，把宽度还给正文）：" +
					"始终可见 = 每个块都画一条（当前块实心、其余淡显，默认）；仅当前块 = 只在刚操作的那一块出现；" +
					"关 = 只剩命令面板入口。轻按手柄（抬手时）开动作条；按住 350ms 连选区间。",
			)
			.addDropdown((d) => {
				d.addOption("all", "始终可见（推荐）");
				d.addOption("current", "仅当前块");
				d.addOption("off", "关闭（只用命令面板）");
				d.setValue(this.plugin.settings.blockOpsMobileHandles ?? "all").onChange(async (v) => {
					this.plugin.settings.blockOpsMobileHandles =
						v === "current" ? "current" : v === "off" ? "off" : "all";
					await this.plugin.saveSettings();
				});
			});

		new Setting(body)
			.setName("移动端手柄触发时机")
			.setDesc(
				"抬手才开（推荐）：手指按在手柄上只是变个按下态，**松开时才弹动作条**，" +
					"手指一动就算滚动、什么都不弹 —— 滚动时划过手柄不会再误触，滑动也不再被吃掉。" +
					"按下即开：原来的行为，响应最快，但滚动起手落在手柄上就会弹菜单。",
			)
			.addDropdown((d) => {
				d.addOption("release", "抬手才开（推荐，防误触）");
				d.addOption("press", "按下即开（旧行为）");
				d.setValue(this.plugin.settings.blockOpsHandleTrigger ?? "release").onChange(
					async (v) => {
						this.plugin.settings.blockOpsHandleTrigger = v === "press" ? "press" : "release";
						await this.plugin.saveSettings();
					},
				);
			});

		new Setting(body)
			.setName("移动端手柄轻点行为")
			.setDesc(
				"轻点即开（默认，现状）：碰一下手柄就弹动作条。" +
					"**淡档轻点只落光标（推荐给「总点到第一个字」的人）**：非当前块那些淡色手柄，" +
					"轻点只把光标放进这一块（不弹条），它随即变实心，再轻点才开条；" +
					"想一步开条就**长按**（多选态下长按仍是连选区间）。当前块那颗实心手柄不受影响。",
			)
			.addDropdown((d) => {
				d.addOption("open", "轻点即开动作条（默认）");
				d.addOption("cursor", "淡档轻点只落光标，长按才开条");
				d.setValue(this.plugin.settings.blockOpsHandleTap ?? "open").onChange(async (v) => {
					this.plugin.settings.blockOpsHandleTap = v === "cursor" ? "cursor" : "open";
					await this.plugin.saveSettings();
				});
			});

		new Setting(body)
			.setName("移动端选段即弹菜单")
			.setDesc(
				"手机上选好一段文字就贴底弹出一条菜单（复制 / 下划线 / 创建高亮块 / 基准片段 / 搜索，" +
					"其余收进「⋯ 更多」）。**只在触摸设备生效** —— 桌面选了字弹贴底菜单会挡住刚选的内容，" +
					"桌面本来也有右键菜单。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.selectionMenuOnSelect !== false)
					.onChange(async (value) => {
						this.plugin.settings.selectionMenuOnSelect = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("当前块指示器 · 微高亮底色")
			.setDesc(
				"动作条打开时，给被操作的那一块加一层很淡的琥珀底，一眼看清「要动的是哪一块」（默认开）。" +
					"关掉后完全不要底色 —— 编辑器背景在本插件里是稀缺资源（重复片段色块 / 划线 / 总览条行背景都要用）。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.blockOpsFocusTint !== false)
					.onChange(async (value) => {
						this.plugin.settings.blockOpsFocusTint = value;
						await this.plugin.saveSettings();
						this.plugin.applyBlockOpsFocus();
					});
			});

		new Setting(body)
			.setName("当前块指示器 · 左侧竖条")
			.setDesc(
				"默认已有一条 2px 细左线；打开后加粗到 3px。可与上面的底色**叠加**：" +
					"嫌只有底色不够醒目就打开它；只想要竖条、不要底色就把上面的底色关掉（细线仍在）。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.blockOpsFocusBar === true)
					.onChange(async (value) => {
						this.plugin.settings.blockOpsFocusBar = value;
						await this.plugin.saveSettings();
						this.plugin.applyBlockOpsFocus();
					});
			});

	new Setting(body)
		.setName("删除块要二次确认")
			.setDesc(
				"开启时动作条里的「删除块」要点两下才执行（移动端没有确认弹窗，这样最稳）。删除后可用 Ctrl+Z 撤销。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.blockOpsConfirmDelete !== false)
					.onChange(async (value) => {
						this.plugin.settings.blockOpsConfirmDelete = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("多选上限（块）")
			.setDesc(
				"一次批量操作最多选多少块。超过会拒绝并提示分批 —— 一次删掉几百块的代价不在手柄，而在整篇 diff / 备份。",
			)
			.addSlider((slider) => {
				slider
					.setLimits(20, 1000, 20)
					.setValue(this.plugin.settings.blockOpsSelectLimit ?? 200)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.blockOpsSelectLimit = Math.max(20, Math.round(value));
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("再看看新手指引")
			.setDesc(
				this.plugin.settings.blockOpsGuideSeen === true
					? "引导已经看过了。点按钮会让下次进入编辑器时再提示一次。"
					: "还没看过引导 —— 下次进入编辑器会自动提示一次。",
			)
			.addButton((btn) => {
				btn.setButtonText("再看一次").onClick(async () => {
					await resetBlockGuide(this.plugin);
					new Notice("下次进入编辑器时会再提示一次");
					this.display();
				});
			});
	}

	/** 由视图 / 提示的「去设置」调用：直接跳到块操作分区。 */
	public revealBlockOps(): void {
		this.preferredTab = "blockops";
		this.display();
	}

	// ── 分区：大纲收录 ──
	private renderDomainsSection(body: HTMLElement): void {
		renderDomainsPanel(body, {
			app: this.app,
			store: this.plugin.domains,
			readContents: async () => {
				const files = this.app.vault.getMarkdownFiles().slice(0, 3000);
				return Promise.all(files.map(async (f) => {
					try { return await this.app.vault.cachedRead(f); } catch { return ""; }
				}));
			},
			onExport: (text: string) => {
				void (async () => {
					try {
						const dir = (this.plugin.settings.storageDir || ".repo-dashboard").replace(/\/+$/, "");
						const out = normalizePath(`${dir}/domains-export.json`);
						await this.app.vault.adapter.write(out, text);
						new Notice(`已导出领域词表到 ${out}`);
					} catch (e) {
						new Notice(`导出失败：${e instanceof Error ? e.message : String(e)}`);
					}
				})();
			},
		});
	}

	private renderOutlineCaptureSection(body: HTMLElement): void {
		body.createEl("h2", {
			text: "大纲收录",
			cls: "vc-set-h2",
		}).setAttribute("title", "把导入/粘贴进来的大纲自动收进「时间跨文档大纲」。");

		body.createEl("p", {
			cls: "setting-item-description",
			text:
				"两条自动路径：① 导入或复制 md 文件进库 → 弹一次预览框，把文档里的每个大纲标题收成一条条目（日期=文件导入日）；" +
				"② 从别处复制一大段含多个标题的文本粘进笔记 → 直接按标题收录（日期=当天，可撤销）。" +
				"收录的条目出现在「时间跨文档大纲」视图里；关着 Obsidian 时导入的文件，用该视图头部的「＋ 收录这天的导入」补收。",
		});

		new Setting(body)
			.setName("启用大纲自动收录")
			.setDesc("总开关。关掉后两条自动路径都不工作（手动按钮与命令仍可用）。")
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.outlineCaptureEnabled !== false)
					.onChange(async (value) => {
						this.plugin.settings.outlineCaptureEnabled = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("收录的标题层级")
			.setDesc(
				"默认 H1–H3（一篇文章/章节一级）。收 H4+ 会把文章内的小节也拆成条目，一般太碎；" +
					"如果你的收录笔记把文章放在 H4 以下，就调大这个值。",
			)
			.addDropdown((d) => {
				for (let l = 1; l <= 6; l++) d.addOption(String(l), `H1–H${l}`);
				d.setValue(String(this.plugin.settings.outlineCaptureMaxLevel ?? 3)).onChange(async (v) => {
					const n = Number(v);
					this.plugin.settings.outlineCaptureMaxLevel = Number.isFinite(n) ? Math.max(1, Math.min(6, n)) : 3;
					await this.plugin.saveSettings();
				});
			});

		new Setting(body)
			.setName("改名合并窗口")
			.setDesc(
				"刚收进一条大纲后的这段时间内，如果又改了它的标题，就覆盖那一条而不是新增（打拼音没上屏、选错词、手滑都算）。" +
					"默认 2 分钟。放到最长也解决不了「停手很久才改」——那种情况会作为历史留下两条，可在视图里用「清理失效条目」删掉旧的。",
			)
			.addDropdown((d) => {
				d.addOption("0", "关闭（每次改名都新增）")
					.addOption("60", "1 分钟")
					.addOption("120", "2 分钟（默认）")
					.addOption("300", "5 分钟")
					.addOption("600", "10 分钟")
					.setValue(String(this.plugin.settings.outlineCaptureRenameMergeSec ?? 120))
					.onChange(async (v) => {
						const n = Number(v);
						this.plugin.settings.outlineCaptureRenameMergeSec =
							Number.isFinite(n) && n >= 0 ? Math.floor(n) : 120;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("粘贴收录方式")
			.setDesc(
				"静默收录 + 可撤销（默认）：粘含标题的文本就直接收录，Notice 提示，可用命令「撤销上次大纲收录」一键撤回；" +
					"弹预览框：每次粘贴都先勾选再收录（最稳但最烦）；关掉：粘贴不收录（只收导入的文件）。",
			)
			.addDropdown((d) => {
				d.addOption("silent", "静默收录 + 可撤销")
					.addOption("confirm", "弹预览框")
					.addOption("off", "关掉")
					.setValue(this.plugin.settings.outlineCapturePasteMode ?? "silent")
					.onChange(async (v) => {
						this.plugin.settings.outlineCapturePasteMode =
							v === "confirm" || v === "off" ? v : "silent";
						await this.plugin.saveSettings();
					});
			});

	}

	// ── 分区：时间旅行 ──
	private renderTimeTravelSection(body: HTMLElement): void {
		body.createEl("h2", {
			text: "⏳ 时间旅行",
			cls: "vc-set-h2",
		}).setAttribute("title", "编辑器中按行回溯内容引入时间。");

		new Setting(body)
			.setName("编辑器内联 diff 标记")
			.setDesc(
				"开启后，在正在编辑的笔记里用左侧绿色强调条标出「自上次被本插件记录的版本以来」新增 / 修改的行（GitLens 式，纯本地变动追踪，与 git 同步无关）。关闭则移除全部标记。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.editorInlineDiff)
					.onChange(async (value) => {
						this.plugin.settings.editorInlineDiff = value;
						await this.plugin.saveSettings();
						if (!value) this.plugin.editorDiff?.clearAll();
					});
			});

		new Setting(body)
			.setName("变更行样式")
		.setDesc(
			"标准 = 左侧强调条 + 淡背景；轻量 = 只留左侧强调条。" +
				"正文底色这个语义槽已经很挤（跨文档虚线 / 本文重复 / 划线 / 当前行高亮都在用），" +
				"长文滚动时背景色块也闪烁感强 —— 觉得吵就选轻量，信息不丢但不抢阅读。",
		)
		.addDropdown((dd) => {
			dd.addOption("full", "标准（侧边条 + 背景）");
			dd.addOption("slim", "轻量（只侧边条）");
			dd.setValue(this.plugin.settings.editorDiffStyle ?? "full");
			dd.onChange(async (value) => {
				this.plugin.settings.editorDiffStyle = value === "slim" ? "slim" : "full";
				await this.plugin.saveSettings();
				// 立即生效：对当前活动编辑器重挂容器类
				this.plugin.editorDiff?.refreshSlimStyle();
			});
		});

		new Setting(body)
		.setName("点击变更行看这段改了什么")
		.setDesc(
			"打开后，点击正文里被标记为改动的那些行，会弹出一个小卡片：显示这段的" +
				"「改前 / 改后」内容、基线日期，并可一键复制。小卡片只读、不修改笔记。" +
				"默认关闭 —— 不打开就是现在的行为（点了没有任何反应）。",
		)
		.addToggle((toggle) => {
			toggle
				.setValue(this.plugin.settings.editorDiffTapPeek === true)
				.onChange(async (value) => {
					this.plugin.settings.editorDiffTapPeek = value;
					await this.plugin.saveSettings();
					if (!value) this.plugin.editorDiff?.closePeek();
				});
		});


	new Setting(body)
		.setName("编辑器右侧变更总览条")
			.setDesc(
				"开启后，在编辑区右侧边缘显示一条细长总览条：绿色色块 =「自上次被本插件记录的版本以来」新增 / 修改的行，按行号比例定位（与 VS Code 概览标尺同款，位置稳定不随滚动跳动），点击色块可跳转到对应位置。仅在实时预览 / 源码模式有效（阅读模式没有编辑器）。纯覆盖层，不会改动文档内容。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.editorChangeRuler)
					.onChange(async (value) => {
						this.plugin.settings.editorChangeRuler = value;
						await this.plugin.saveSettings();
						if (value) this.plugin.changeRuler?.scheduleActive();
						else this.plugin.changeRuler?.clearAll();
					});
			});

		new Setting(body)
			.setName("总览条位置")
			.setDesc(
				"总览条贴在编辑区的哪一侧。默认靠左：右侧常被悬浮大纲 / minimap 这类悬浮层占用，放左边不会打架。两侧定位都会自动让开原生滚动条 / 行号栏，切换立即生效、无需重启。",
			)
			.addDropdown((dd) => {
				dd.addOption("left", "靠左（默认，避让行号栏）")
					.addOption("right", "靠右（避让原生滚动条）")
					.setValue(this.plugin.settings.changeRulerSide ?? "left")
					.onChange(async (value) => {
						this.plugin.settings.changeRulerSide =
							value === "left" ? "left" : "right";
						// 用户显式选择后置位迁移标记：以后升级不会再自动把他改回左侧
						this.plugin.settings.changeRulerSideMigrated = true;
						await this.plugin.saveSettings();
						this.plugin.changeRuler?.scheduleAll();
					});
			});

		new Setting(body)
		.setName("总览条基线")
		.setDesc(
			"总览条的绿条 =「当前内容相对基线改了什么」。基线选哪个版本：\n" +
				"· 最近稳定版本（默认）：昨日或更早的最近一次记录 —— 每天打开看到的是「今天改了什么」；\n" +
				"· 上一个稳定版本：再往前一次记录 —— 想覆盖「昨天那一轮 + 今天」的全部改动时用；\n" +
				"· 本月第一个版本：本月最早的一次记录 —— 看「这个月从月初到现在」的累计改动。\n" +
				"切换立即生效（文档内行背景与总览条共用同一基线，会一起变）；条子悬停提示里能看到当前基线的日期与版本号。",
		)
		.addDropdown((dd) => {
			dd.addOption("lastStable", "最近稳定版本（默认）")
				.addOption("prevStable", "上一个稳定版本")
				.addOption("monthFirst", "本月第一个版本")
				.setValue(this.plugin.settings.changeRulerBaseline ?? "lastStable")
				.onChange(async (value) => {
					this.plugin.settings.changeRulerBaseline = value as VaultChangelogSettings["changeRulerBaseline"];
					await this.plugin.saveSettings();
					// 基线口径变了：冻结缓存全部作废，两套可视化一起重算
					clearBaselines();
					this.plugin.changeRuler?.scheduleAll();
					this.plugin.editorDiff?.scheduleActive();
				});
		});

	new Setting(body)
		.setName("总览条精确模式（像素贴合滚动条）")
			.setDesc(
				"默认关闭：按行号比例定位，不随滚动跳动。开启后改为按像素高度对齐原生滚动条（位置与原生滑块逐像素一致），但滚动中会被「冻结」到上次文档编辑时的快照，直到文档再次改动才重算——仅在行高差异极大的文档（满屏大图 / 长代码块）下才需要。",
			)
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.changeRulerPrecise === true)
					.onChange(async (value) => {
						this.plugin.settings.changeRulerPrecise = value;
						await this.plugin.saveSettings();
						this.plugin.changeRuler?.scheduleActive();
					}),
			);

		new Setting(body)
			.setName("总览条：改动块合并")
			.setDesc(
				"两处改动之间只隔这么几行没变时，并成一条色块显示。行级 diff 会在「恰好与基线相同」的行上断开，" +
					"于是一次逻辑连续的编辑（例如去掉高亮块格式仅保留正文）常被切成两条绿条 —— 默认隔 1 行以内合并，就是这个原因。" +
					"只影响色块条数：行的真实范围不变，悬停提示与联动高亮始终按真实行给。切换立即生效。",
			)
			.addDropdown((dd) =>
				dd
					.addOption("0", "不合并（照实画）")
					.addOption("1", "隔 1 行以内合并（默认）")
					.addOption("2", "隔 2 行以内合并")
					.setValue(String(this.plugin.settings.changeRulerMergeGap ?? 1))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.changeRulerMergeGap = n === 0 || n === 2 ? n : 1;
						await this.plugin.saveSettings();
						this.plugin.changeRuler?.scheduleAll();
					}),
			);

		new Setting(body)
			.setName("总览条：隐藏原生滚动条")
			.setDesc(
				"开启后隐藏编辑器右侧的原生滚动条，由变更总览条接管滚动定位（拖动总览条即可滚动文档）。" +
					"默认关；设为「靠左」时总览条在左缘，隐藏原生滚动条可让右侧更干净。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.changeRulerHideNativeScrollbar === true)
					.onChange(async (value) => {
						this.plugin.settings.changeRulerHideNativeScrollbar = value;
						await this.plugin.saveSettings();
						this.plugin.applyHideNativeScrollbar();
					});
			});

		body.createEl("h3", { text: "总览条：标记层与缩略图", cls: "vc-set-h2" });

		new Setting(body)
			.setName("搜索命中标记")
			.setDesc("用命令「总览条 · 把选中内容标为搜索命中」后，全文命中处在总览条上标蓝点（点蓝点可跳转）。")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.changeRulerMarkSearch !== false).onChange(async (v) => {
					this.plugin.settings.changeRulerMarkSearch = v;
					await this.plugin.saveSettings();
					this.plugin.changeRuler?.scheduleAll();
				}),
			);

		new Setting(body)
			.setName("待办标记")
			.setDesc("未勾选任务（- [ ]）与 TODO / FIXME / XXX 关键字在总览条上标橙点。")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.changeRulerMarkTodo === true).onChange(async (v) => {
					this.plugin.settings.changeRulerMarkTodo = v;
					await this.plugin.saveSettings();
					this.plugin.changeRuler?.scheduleAll();
				}),
			);

		new Setting(body)
			.setName("章节色带")
			.setDesc("按顶层标题（H1~H3）把总览条分区，交替铺极淡底色。")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.changeRulerSections === true).onChange(async (v) => {
					this.plugin.settings.changeRulerSections = v;
					await this.plugin.saveSettings();
					this.plugin.changeRuler?.scheduleAll();
				}),
			);

		new Setting(body)
			.setName("悬停内容预览")
			.setDesc("悬停某处改动时，额外显示该处首行文本摘要（默认开）。")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.changeRulerPreview !== false).onChange(async (v) => {
					this.plugin.settings.changeRulerPreview = v;
					await this.plugin.saveSettings();
					this.plugin.changeRuler?.scheduleAll();
				}),
			);

		new Setting(body)
			.setName("变更导航浮条")
			.setDesc(
				"在编辑区底部居中显示一条「↑ 3 / 12 ↓」：告诉你当前在第几处改动、共几处，" +
					"点箭头就在改动之间跳（等同于 Alt+↑/↓）。\n" +
					`· 触发式（默认）：按 Alt+↑/↓、点总览条色块、或光标进入某处改动时浮现，${CHANGE_NAV_HIDE_MS / 1000} 秒无操作自动淡出` +
					`（手机 ${CHANGE_NAV_HIDE_MS_TOUCH / 1000} 秒）；鼠标停在浮条上则保持（正在看就不收）。想长时间看着时不用改这一档，` +
					"直接执行命令「变更导航：钉住 / 取消钉住浮条」即可（钉住只作用于当前编辑器）。\n" +
					"· 常驻：只要有改动就一直显示（会挡住底部约一行正文），且只在正在编辑的那一栏出现。\n" +
					"· 关闭：不显示。\n" +
					"需要先开启上面的「编辑器右侧变更总览条」——浮条读的就是那条色块的块数与位置。\n" +
				"何时出现：当前编辑器有改动，且这里不是「关闭」；触发式靠跳转 / 点色块 / 光标进改动 / 钉住，常驻靠编辑器聚焦。" +
				"浮条右侧 ✕ 只关闭本次，不改设置；切文件、重新算出改动或下次主动触发会再出现。",
			)
			.addDropdown((dd) =>
				dd
					.addOption("auto", `触发式：浮现后 ${CHANGE_NAV_HIDE_MS / 1000} 秒无操作自动淡出（默认）`)
					.addOption("always", "常驻显示")
					.addOption("off", "关闭")
					.setValue(this.plugin.settings.changeRulerNavBar ?? "auto")
					.onChange(async (value) => {
						this.plugin.settings.changeRulerNavBar =
							value === "off" || value === "always" ? value : "auto";
						await this.plugin.saveSettings();
						this.plugin.changeRuler?.scheduleAll();
					}),
			);

		new Setting(body)
			.setName("文档缩略图")
			.setDesc("把总览条加宽，按每行长度画抽象缩略（标题更深），点缩略定位。开启后改动色块改为最右侧窄带。")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.changeRulerMinimap === true).onChange(async (v) => {
					this.plugin.settings.changeRulerMinimap = v;
					await this.plugin.saveSettings();
					this.plugin.changeRuler?.scheduleAll();
				}),
			);

		new Setting(body)
			.setName("缩略图宽度（px）")
			.setDesc("缩略图模式的条子宽度，40~240。")
			.addSlider((sl) =>
				sl
					.setLimits(40, 240, 8)
					.setValue(Number(this.plugin.settings.changeRulerMinimapWidth) || 64)
					.setDynamicTooltip()
					.onChange(async (v) => {
						this.plugin.settings.changeRulerMinimapWidth = v;
						await this.plugin.saveSettings();
						this.plugin.changeRuler?.scheduleAll();
					}),
			);

		new Setting(body)
			.setName("文档内时间旅行查看")
			.setDesc(
				"开启后，可用命令「时间旅行：本文档」在编辑中的笔记里按行回溯新增内容的时间：拖日期滑块，晚于该日才新增的行在文档内原地绿色高亮；也可切到「回溯视图」按选定日期查看当日文档样貌。需该文件已有版本历史（快照/提交）。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.editorTimeTravel)
					.onChange(async (value) => {
						this.plugin.settings.editorTimeTravel = value;
						await this.plugin.saveSettings();
						if (!value) this.plugin.timeTravel?.clearActive();
					});
			});

		new Setting(body)
			.setName("内嵌时间戳注释")
			.setDesc(
				"开启后，时间旅行会把时间戳写成文档内的隐藏 HTML 注释（<!-- vc:YYYY-MM-DD -->），重算时直接解析注释得出每行的归属时间，减少缓存与计算压力。注意：注释会真实写进 md 源文件，且在 Git 后端下会作为真实改动进入 git 历史。本开关只管这类「隐形注释」，不影响新建文件的可见标记。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.editorTimeTravelEmbed)
					.onChange(async (value) => {
						this.plugin.settings.editorTimeTravelEmbed = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("新建文件时写入可见日期标记")
			.setDesc(
				"开启后，插件首次追踪到某个新文件时，会自动在其正文顶部写入一行可见标记「> 📌 YYYY-MM-DD 新增 · 更好的仓库」，记录该文件首次进入追踪的日期。与「内嵌时间戳注释」互不相干，可单独开关。注意：会改动笔记正文，且该标记对所有人可见。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.stampNewFileMarker)
					.onChange(async (value) => {
						this.plugin.settings.stampNewFileMarker = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(body)
			.setName("时间戳可见药丸")
			.setDesc(
				"需先开启「内嵌时间戳注释」。开启后，编辑模式下那些隐藏的时间戳注释会被原地渲染成低调的日期小药丸（📌 07-29），方便一眼看到每个块的「引入日期」。文档源码仍是隐藏注释，不污染正文与导出。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.timeTravelMarkersVisible)
					.onChange(async (value) => {
						this.plugin.settings.timeTravelMarkersVisible = value;
						this.plugin.timeTravel.setMarkersVisible(value);
						await this.plugin.saveSettings();
					});
			});
	}

	// ── 分区：重复片段（本文重复） ──
	private renderDocDupSection(body: HTMLElement): void {
		body.createEl("h2", {
			text: "🔁 重复片段",
			cls: "vc-set-h2",
		}).setAttribute("title", "当前文档内部的重复片段（含段间部分重复）。");

		new Setting(body)
			.setName("编辑器内高亮重复片段")
			.setDesc(
				"开启后，在正在编辑的笔记里把「本文内部」重复出现的片段用区间底色标出（紫 / 青 / 粉，纯只读装饰，不改正文）。与「编辑器内联 diff」刻意区分：那个标的是「与上一版基线重复」（琥珀），这里标的是「文档自己跟自己重复」。关闭则移除全部高亮。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.docDupHighlight)
					.onChange(async (value) => {
						this.plugin.settings.docDupHighlight = value;
						await this.plugin.saveSettings();
						if (!value) this.plugin.docDup?.clearAll();
						else this.plugin.docDup?.scheduleActive();
					});
			});

		new Setting(body)
			.setName("判定阈值（字符）")
			.setDesc(
				`忽略标点 / 空白 / 全半角 / 大小写后，连续多少个字符完全相同才算「重复片段」。默认 20；下限 ${DOC_DUP_MIN_FLOOR} —— 调得越小越容易误报：4 字时「郑州商城」这类常用短语会被整段判出来，8 字时短词重复会刷屏（实测学术长笔记单篇能出几百组），低于下限会自动按 ${DOC_DUP_MIN_FLOOR} 处理。改动后下一次判重生效。`,
			)
			.addText((text) =>
				text
					.setPlaceholder("20")
					.setValue(String(this.plugin.settings.docDupMinLength))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.docDupMinLength =
							Number.isFinite(n) && n >= DOC_DUP_MIN_FLOOR && n <= 200
								? Math.floor(n)
								: DEFAULT_SETTINGS.docDupMinLength;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(body)
		.setName("双链不参与判重")
		.setDesc(
			"默认开（用户 2026-10-13 要求「双链这种需要忽略」）：正文里的 [[双链]] / ![[嵌入]] 整段剔除，链接文字也不参与比对。" +
				"否则「同一段话在不同文件里指向不同链接」会被误判，纯导航链接也会造成大片假重复。" +
				"关掉后下一次判重 / 重扫索引生效（跨文档索引会自动重建一次）。",
		)
		.addToggle((toggle) => {
			toggle
				.setValue(this.plugin.settings.docDupIgnoreLinks !== false)
				.onChange(async (value) => {
					this.plugin.settings.docDupIgnoreLinks = value;
					await this.plugin.saveSettings();
					// 口径变了：让编辑器内高亮与跨文档索引都重算
					this.plugin.docDup?.scheduleActive();
					void this.plugin.fragIndex?.invalidate();
				});
		});

	new Setting(body)
		.setName("标题行（大纲）不参与判重")
		.setDesc(
			"默认开（用户 2026-10-16）：「重复片段」标的是正文重复，而**标题重复已由「超级大纲」那条线标**" +
				"（琥珀波浪线 + ×N 全库角标）。两边都标会在同一行叠出两套样式，所以这里避让大纲 ——" +
				"标题行整行不参与判重（跨文档清单、本文档内高亮、手动基准的命中一起生效），" +
				"标题也不能再被标成基准片段。关掉后重新显示标题重复（下一次判重 / 重扫索引生效）。" +
				"注意：改完会自动重扫一次基准命中；老库里**已经存下来的标题命中**要等这次重扫跑完才消失。",
		)
		.addToggle((toggle) => {
			toggle
				.setValue(this.plugin.settings.docDupIgnoreHeadings !== false)
				.onChange(async (value) => {
					this.plugin.settings.docDupIgnoreHeadings = value;
					await this.plugin.saveSettings();
					// 口径变了：编辑器内高亮、跨文档索引、**手动基准的命中**都要重算
					this.plugin.docDup?.scheduleActive();
					void this.plugin.fragIndex?.invalidate();
					// 手动基准命中是落盘存的（不重扫会留着已删掉的标题命中）
					void getCrossDoc(this.plugin)
						.rescanAll()
						.catch(() => undefined);
				});
		});

	new Setting(body)
		.setName("跨文档「相似」片段 · 相似度阈值")
			.setDesc(
				"「重复片段」清单切到「相似」时的判定线（0~1，越大越严）。默认 0.92 —— 与文件级近似判重同源；" +
					"调到 0.99 几乎只认一字之差，调到 0.85 会明显变多（可能刷屏）。建议先按默认看结果，觉得漏了再往下调。",
			)
			.addText((text) =>
				text
					.setPlaceholder("0.92")
					.setValue(String(this.plugin.settings.fragNearThreshold ?? 0.92))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.fragNearThreshold =
							Number.isFinite(n) && n >= 0.8 && n <= 0.99
								? Math.round(n * 100) / 100
								: DEFAULT_SETTINGS.fragNearThreshold;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(body)
			.setName("跨文档「相似」片段 · 最小长度（字符）")
			.setDesc(
				"低于这个长度的段落不参与「相似」判定。默认 40 —— 比「完全相同」的阈值高一倍，" +
					"因为短片段的『相似』几乎都是噪声（调低会出天量结果）。",
			)
			.addText((text) =>
				text
					.setPlaceholder("40")
					.setValue(String(this.plugin.settings.fragNearMinLength ?? 40))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.fragNearMinLength =
							Number.isFinite(n) && n >= 20 && n <= 400
								? Math.floor(n)
								: DEFAULT_SETTINGS.fragNearMinLength;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(body)
			.setName("搜索结果自动标重")
			.setDesc(
				"开启后，普通搜索结果里「内容完全相同」的条目会自动标「重 ×N」徽标，并可在 ⋯ 菜单忽略或追查。默认关：结果多时较吵，且两篇都引用同一句释义等合法同文会被误标，按需开启。",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.searchResultDupMark ?? false)
					.onChange(async (value) => {
						this.plugin.settings.searchResultDupMark = value;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(body)
			.setName("搜索结果「近似重复」标重")
			.setDesc(
				"在「内容完全相同」之外，把相似度达到阈值的条目也归为一组（重叠系数 ≥ 阈值）。默认关：近似易误标且开销更大；仅在精确重复不够用时开启。",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.searchResultDupNear ?? false)
					.onChange(async (value) => {
						this.plugin.settings.searchResultDupNear = value;
						await this.plugin.saveSettings();
					}),
			)
			.addText((text) =>
				text
					.setPlaceholder("0.9")
					.setValue(String(this.plugin.settings.searchResultDupNearThreshold ?? 0.9))
					.onChange(async (value) => {
						const n = Number(value);
						this.plugin.settings.searchResultDupNearThreshold =
							Number.isFinite(n) && n > 0 && n <= 1
								? n
								: DEFAULT_SETTINGS.searchResultDupNearThreshold;
						await this.plugin.saveSettings();
					}),
			);

		const ignored = this.plugin.settings.docDupIgnored ?? [];
		new Setting(body)
			.setName("已手动忽略的重复片段")
			.setDesc(
				`当前 ${ignored.length} 条。忽略按片段内容记住（归一化文本指纹），因此片段前后加字、挪位置、改标点都不会让它重新出现；清空后立即恢复显示。`,
			)
			.addButton((btn) =>
				btn
					.setButtonText(ignored.length ? `清空（${ignored.length}）` : "暂无")
					.setDisabled(!ignored.length)
					.onClick(async () => {
						const ok = await confirmAction(
							this.app,
							`清空全部 ${ignored.length} 条「已手动忽略的重复片段」？清空后这些片段会重新出现在重复片段视图。`,
							{ title: "清空忽略记录", confirmText: "清空", cancelText: "取消" },
						);
						if (!ok) return;
						this.plugin.settings.docDupIgnored = [];
						await this.plugin.saveSettings();
						this.plugin.docDup?.scheduleActive();
						this.display();
					}),
			);

		const searchDupIgnored = this.plugin.settings.searchDupIgnored ?? [];
		new Setting(body)
			.setName("已忽略的搜索结果重复")
			.setDesc(
				`当前 ${searchDupIgnored.length} 条。忽略按内容记住（归一化文本指纹），清空后立即恢复标重。`,
			)
			.addButton((btn) =>
				btn
					.setButtonText(searchDupIgnored.length ? `清空（${searchDupIgnored.length}）` : "暂无")
					.setDisabled(!searchDupIgnored.length)
					.onClick(async () => {
						const ok = await confirmAction(
							this.app,
							`清空全部 ${searchDupIgnored.length} 条「已忽略的搜索结果重复」？清空后这些结果会重新标重。`,
							{ title: "清空搜索忽略记录", confirmText: "清空", cancelText: "取消" },
						);
						if (!ok) return;
						this.plugin.settings.searchDupIgnored = [];
						await this.plugin.saveSettings();
						this.display();
					}),
			);

		new Setting(body)
			.setName("打开「重复片段」视图")
			.setDesc(
				"右侧栏一个页面看四种重复：本文档（当前文档内部 / 库内哪些文档有重复）与跨文档（自动扫描出的相同片段 / 手动标记的基准）。",
			)
			.addButton((btn) =>
				btn.setButtonText("打开").onClick(() => {
					void this.plugin.activateView(DOC_DUP_VIEW_TYPE, "right").catch(() => {});
				}),
			);
	}

	// ── 分区：报告与外观 ──
	private renderReportSection(body: HTMLElement): void {
		body.createEl("h2", {
			text: "📝 报告与外观",
			cls: "vc-set-h2",
		}).setAttribute("title", "定时推送与标题字体。");

		new Setting(body)
			.setName("启动时打开首页")
			.setDesc("默认关。开启后布局就绪时在新标签打开「首页」，让你一进来就看到今日行动；已有首页标签则不重复打开。")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.homeOpenOnStartup === true).onChange(async (v) => {
					this.plugin.settings.homeOpenOnStartup = v;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(body)
			.setName("定时周报推送")
			.setDesc("开启后，每隔约 7 天启动插件时推送一条近期变动摘要通知。")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.weeklyReport)
					.onChange(async (v) => {
						this.plugin.settings.weeklyReport = v;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(body)
			.setName("定时月报推送")
			.setDesc("开启后，每隔约 30 天启动插件时推送一条月度变动摘要通知。")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.monthlyReport)
					.onChange(async (v) => {
						this.plugin.settings.monthlyReport = v;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(this.containerEl)
			.setName("报告存为笔记")
			.setDesc("周报 / 月报生成后写入 vault 里的笔记（可回看、可检索），而不是只弹一条通知。")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.reportAsNote)
					.onChange(async (v) => {
						this.plugin.settings.reportAsNote = v;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(this.containerEl)
			.setName("报告存放目录")
			.setDesc("相对仓库根；目录不存在时自动创建。")
			.addText((tx) =>
				tx
					.setPlaceholder("_仓库周报")
					.setValue(this.plugin.settings.reportFolder)
					.onChange(async (v) => {
						this.plugin.settings.reportFolder = v.trim() || "_仓库周报";
						await this.plugin.saveSettings();
					}),
			);

		new Setting(this.containerEl)
			.setName("存为笔记时仍弹通知")
			.setDesc("写入笔记的同时，仍弹一条摘要通知。")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.reportAlsoNotice)
					.onChange(async (v) => {
						this.plugin.settings.reportAlsoNotice = v;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(this.containerEl)
			.setName("大改 / 重构主动提醒")
			.setDesc("检测到单篇净字数变动超阈值的「大改」时，每天汇总提醒一次。")
			.addToggle((t) =>
				t
					.setValue(this.plugin.settings.bigEditRemind)
					.onChange(async (v) => {
						this.plugin.settings.bigEditRemind = v;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(this.containerEl)
			.setName("大改阈值（净字数）")
			.setDesc("单篇变动的净字数绝对值达到此值即算「大改」。")
			.addText((tx) =>
				tx
					.setPlaceholder("500")
					.setValue(String(this.plugin.settings.bigEditWords))
					.onChange(async (v) => {
						const n = Number(v);
						this.plugin.settings.bigEditWords =
							Number.isFinite(n) && n > 0 ? Math.round(n) : 500;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(this.containerEl)
			.setName("文档划线样式")
			.setDesc("正文里 <u> 的呈现方式（仅当前文档内值得注意的内容，区别于高亮块）。")
			.addDropdown((d) =>
				d
					.addOption("line", "实线（高亮色下划线）")
					.addOption("dashed", "虚线")
					.addOption("marker", "荧光笔底纹")
					.setValue(this.plugin.settings.underlineStyle)
					.onChange(async (v) => {
						this.plugin.settings.underlineStyle = v as "line" | "dashed" | "marker";
						this.plugin.applyUnderlineStyle();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(this.containerEl)
			.setName("划线片段字号")
			.setDesc("右侧栏「文档划线」列表里片段文字的大小。")
			.addDropdown((d) =>
				d
					.addOption("small", "小（12px）")
					.addOption("normal", "中（13px）")
					.addOption("large", "大（15px）")
					.setValue(this.plugin.settings.underlineFontSize)
					.onChange(async (v) => {
						this.plugin.settings.underlineFontSize = v as "small" | "normal" | "large";
						this.plugin.applyUnderlineStyle();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(this.containerEl)
			.setName("划线片段默认显示行数")
			.setDesc("列表里每段默认露出几行；更长的片段可点「展开（N 字）」。")
			.addDropdown((d) =>
				d
					.addOption("2", "2 行")
					.addOption("3", "3 行")
					.addOption("5", "5 行")
					.setValue(String(this.plugin.settings.underlineClampRows))
					.onChange(async (v) => {
						const n = Number(v);
						this.plugin.settings.underlineClampRows = n === 3 || n === 5 ? n : 2;
						this.plugin.applyUnderlineStyle();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(this.containerEl)
			.setName("批量操作撤销栈深度")
			.setDesc("最近多少批「批量属性/标签」操作可被撤销。撤销命令可连按，逐批往回退。范围 1–10。")
			.addText((tx) =>
				tx
					.setPlaceholder("5")
					.setValue(String(this.plugin.settings.bulkUndoDepth))
					.onChange(async (v) => {
						const n = Number(v);
						this.plugin.settings.bulkUndoDepth = Number.isFinite(n)
							? Math.max(1, Math.min(10, Math.round(n)))
							: 5;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(body)
			.setName("衬线标题字体")
			.setDesc(
				"开启后，看板与面板的节标题 / 卡片标题使用衬线字体，呈现「时间地层」的厚重书卷观感；默认关闭（无衬线），保证信息密度下的清晰易读。",
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.useSerifHeadings)
					.onChange(async (value) => {
						this.plugin.settings.useSerifHeadings = value;
						await this.plugin.saveSettings();
						document.body.classList.toggle("vc-serif-headings", value);
					});
			});
	}

	// ── 分区：整理与编号 ──
	private renderOrganizeSection(body: HTMLElement): void {
		body.createEl("h2", {
			text: "🗂️ 整理与编号",
			cls: "vc-set-h2",
		}).setAttribute(
			"title",
			"按规则自动把笔记移动到指定文件夹，并为文件夹 / 文件维护顺位编号。全程只移动与改名，不删不改内容。",
		);

		// ===== 捕获箱（收件箱）=====
		body.createEl("h4", { text: "收件箱（新建默认落这里）", cls: "vc-subsection-title" });
		const cap = ensureCaptureSettings(this.plugin.settings);

		new Setting(body)
			.setName("收件箱根目录")
			.setDesc("新建的笔记默认落到这里，并按年份自动分子目录（年份目录只在真正落文件时才创建）。")
			.addText((t) =>
				t.setValue(cap.root).onChange(async (v) => {
					cap.root = v.trim() || DEFAULT_CAPTURE_SETTINGS.root;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(body)
			.setName("日期命名")
			.setDesc("箱内新笔记的文件名开头格式。")
			.addDropdown((d) =>
				d
					.addOption("YYMMDD", "260926（YYMMDD）")
					.addOption("YYYYMMDD", "20260926（YYYYMMDD）")
					.setValue(cap.dateStyle)
					.onChange(async (v) => {
						cap.dateStyle = v === "YYYYMMDD" ? "YYYYMMDD" : "YYMMDD";
						await this.plugin.saveSettings();
					}),
			);

		new Setting(body)
			.setName("同日多个新文件")
			.setDesc("同一天再新建时的命名方式，绝不覆盖已有文件。")
			.addDropdown((d) =>
				d
					.addOption("seq", "序号：260926-2")
					.addOption("time", "时分：260926-1430")
					.setValue(cap.sameDayPolicy)
					.onChange(async (v) => {
						cap.sameDayPolicy = v === "time" ? "time" : "seq";
						await this.plugin.saveSettings();
					}),
			);

		new Setting(body)
			.setName("新建笔记自动落收件箱（默认关闭，推荐用「新建收件箱文档」显式创建）")
			.setDesc(
				"关闭（默认）时不会自动截获任何笔记——其它插件生成的文档不会被搬走，避免「搬走→重生成」死循环；需要收件箱笔记时用命令「新建收件箱文档」或空标签页按钮。打开后才会拦截「库根目录」下新建的 Markdown 并搬进收件箱（占位名改日期名、已起名保留原名；不拦存量/日记）。",
			)
			.addToggle((t) =>
				t.setValue(cap.routeNewFiles).onChange(async (v) => {
					cap.routeNewFiles = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(body)
			.setName("笔记重构（拆分）产生的新文件落入收件箱")
			.setDesc(
				"开启后，拆分出来的碎片直接进收件箱年份目录，随后可在收件箱里逐篇预览分类建议 / 手动归位，不必当场决定落点。默认关闭（落在源笔记同级目录）。",
			)
			.addToggle((t) =>
				t.setValue(cap.splitToCapture).onChange(async (v) => {
					cap.splitToCapture = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(body)
			.setName("原生空白标签页显示「新建收件箱笔记」")
			.setDesc(
				"在 Obsidian 原生空白标签页（无文件打开的空态）额外加一个「新建收件箱笔记」按钮，和 ribbon / 命令复用同一逻辑，直接在收件箱/年份目录落下当日文档。只新增入口、不改动原生「新建笔记」按钮；关掉即回到纯原生空态。",
			)
			.addToggle((t) =>
				t.setValue(cap.showInboxButtonOnEmptyTab).onChange(async (v) => {
					cap.showInboxButtonOnEmptyTab = v;
					await this.plugin.saveSettings();
					// 立即对账：开启则补注入，关闭则移除已注入按钮
					reconcileEmptyTabButtons(this.plugin);
				}),
			);

		new Setting(body)
			.setName("中转站子文件夹")
			.setDesc(
				"收件箱视图分「未处理 / 已处理」两段：处理过的笔记会挪进这个子文件夹（默认 收件箱/中转站/<去向>），" +
					"已处理段里可一键「送到目标」真正移出、或「放回」重新待分流。留空则用默认「中转站」。",
			)
			.addText((t) => {
				t.setPlaceholder("中转站");
				t.setValue(cap.waystation);
				t.onChange(async (v) => {
					const nv = (v ?? "").trim();
					if (!nv) {
						t.setPlaceholder("中转站");
						return;
					}
					cap.waystation = nv;
					await this.plugin.saveSettings();
				});
			});

		this.renderRefactorRoutingSection(body);

		const ao = this.ensureAutoOrganize();

		new Setting(body)
			.setName("整理台")
			.setDesc(
				"预览并执行「自动分类 / 重算编号 / 分配编号」，执行完可整批撤销。所有操作都只移动与改名，绝不删除或修改笔记内容。",
			)
			.addButton((btn) =>
				btn
					.setButtonText("打开整理台")
					.setCta()
					.onClick(() => new AutoOrganizeModal(this.plugin).open()),
			);

		// ===== 顺位编号 =====
		body.createEl("h4", { text: "顺位编号", cls: "vc-subsection-title" });

		// 编号根：chip 列表展示已选文件夹（可 ✕ 移除）+ 点选输入框。
		// 只允许「点选」而非手打：避免输错成库里不存在的路径而静默失效（那是「不在编号根内」的常见来源）。
		// chip 会换行铺满，移动端可点，不再出现「框太小只能看到一个」的问题。
		const renderNumberingRoots = (host: HTMLElement): void => {
			const draw = (): void => {
				host.empty();
				const item = host.createDiv({ cls: "setting-item vc-scope-item" });
				const info = item.createDiv({ cls: "setting-item-info" });
				info.createDiv({ cls: "setting-item-name", text: "编号根" });
				info.createDiv({
					cls: "setting-item-description",
					text:
						"可选。显式指定哪些文件夹是编号根；留空则自动发现所有「以数字开头的顶层文件夹」作为编号根（如 1城市规划、6民本），无需手动配置。" +
						"点输入框选择文件夹加入（可加多个），点 chip 上的 ✕ 移除。" +
						"例：根「1城市规划」下，子目录编为 1.1、1.2，再下一级为 1.3.1。",
				});
				const ctl = item.createDiv({ cls: "setting-item-control vc-scope-ctl" });
				const chips = ctl.createDiv({ cls: "vc-scope-chips" });
				if (!ao.numbering.roots.length) {
					chips.createSpan({ cls: "vc-scope-empty", text: "未配置（自动发现数字开头的顶层文件夹）" });
				}
				for (const v of ao.numbering.roots) {
					const chip = chips.createSpan({ cls: "vc-scope-chip" });
					chip.createSpan({ text: v });
					const x = chip.createSpan({ cls: "vc-scope-chip-x", text: "✕" });
					x.setAttribute("role", "button");
					x.setAttribute("aria-label", `移除 ${v}`);
					x.addEventListener("click", () => {
						ao.numbering.roots = ao.numbering.roots.filter((y) => y !== v);
						void this.plugin.saveSettings();
						draw();
					});
				}
				const input = ctl.createEl("input", { cls: "vc-scope-input" });
				input.type = "text";
				input.placeholder = "输入文件夹名，点选加入…";
				input.setAttribute("aria-label", "添加编号根");
				new FolderInputSuggest(this.app, input, (f) => {
					const p = String(f?.path ?? "")
						.trim()
						.replace(/^\.\//, "")
						.replace(/\/+$/, "");
					if (!p || ao.numbering.roots.includes(p)) return;
					ao.numbering.roots.push(p);
					void this.plugin.saveSettings();
					draw();
				});
			};
			draw();
		};
		renderNumberingRoots(body);

		new Setting(body)
			.setName("编号分隔符")
			.setDesc(
				"编号与标题之间的字符。重算已有编号时会沿用文件原本的分隔符，这里只影响「分配编号」新生成的编号。",
			)
			.addDropdown((dd) =>
				dd
					.addOption("none", "无空格（2.1.1封建制）")
					.addOption("space", "空格（2.1.1 封建制）")
					.addOption("dash", "连字符（2.1.1-封建制）")
					.addOption("under", "下划线（2.1.1_封建制）")
					.setValue(sepKey(ao.numbering.separator))
					.onChange(async (v) => {
						ao.numbering.separator = SEP_VALUE[v] ?? "";
						await this.plugin.saveSettings();
					}),
			);

		new Setting(body)
			.setName("单段编号上限")
			.setDesc(
				"任何一段编号超过该值就不再被视为编号。默认 99，可避免「2024年度总结」被误判成编号 2024。改大后这类名字会进入编号系统，请谨慎。",
			)
			.addText((t) =>
				t.setValue(String(ao.numbering.maxSegment)).onChange(async (v) => {
					const n = Number(v);
					ao.numbering.maxSegment =
						Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_NUMBERING_CONFIG.maxSegment;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(body)
			.setName("移动后自动重算编号")
			.setDesc(
				"自动分类把文件移到新文件夹后，按新父目录重挂编号。**只作用于已经有编号的文件**，未编号文件不会被自动上号。",
			)
			.addToggle((tg) =>
				tg.setValue(ao.numbering.renumberOnMove).onChange(async (v) => {
					ao.numbering.renumberOnMove = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(body)
			.setName("手动移动后自动重算编号")
			.setDesc(
				"在 Obsidian 里直接拖拽 / 移动一篇「已经带编号」的笔记到别的文件夹后，自动按新父目录重挂前缀（保留原末段）。默认关闭；只动已编号文件，绝不给未编号文件发号，且绝不会覆盖同名文件。",
			)
			.addToggle((tg) =>
				tg.setValue(ao.numbering.renumberOnManualMove).onChange(async (v) => {
					ao.numbering.renumberOnManualMove = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(body)
			.setName("文件夹纳入编号")
			.setDesc(
				"开启：文件夹与文件共用同一套序列，按层级深度递增（2 → 2.1 → 2.1.1）。关闭：只给文件编号，文件夹不参与，其下子文件也会因没有前缀可继承而跳过。",
			)
			.addToggle((tg) =>
				tg.setValue(ao.numbering.includeFolders).onChange(async (v) => {
					ao.numbering.includeFolders = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(body)
			.setName("分配时给文件夹发号")
			.setDesc(
				"**建议保持关闭**。开启后，一次「分配编号」会把「素材」「附件」「临时」等所有未编号文件夹一并改名为 1素材 / 2附件，改动面很大。需要给文件夹编号时临时打开即可。",
			)
			.addToggle((tg) =>
				tg.setValue(ao.numbering.assignFolders).onChange(async (v) => {
					ao.numbering.assignFolders = v;
					await this.plugin.saveSettings();
				}),
			);

		// ===== 分类规则 =====
		body.createEl("h4", { text: "分类规则", cls: "vc-subsection-title" });
		const rulesEl = body.createDiv({ cls: "vc-rule-list" });
		const refreshRules = () => this.renderRuleList(rulesEl, this.ensureAutoOrganize(), refreshRules);
		refreshRules();

		new Setting(body)
			.setName("新增规则")
			.setDesc(
				"规则按列表顺序匹配，命中即移动，可通过上下箭头调整优先级。规则必须声明「生效范围」，不在范围内的文件永远不会被移动 —— 你自己分类的文件夹只要不配规则就完全不受干扰。",
			)
			.addButton((btn) =>
				btn.setButtonText("+ 新建规则").onClick(() => {
					new RuleEditorModal(this.app, null, collectFolderPaths(this.app), (rule) => {
						const cfg = this.ensureAutoOrganize();
						cfg.rules.push(rule);
						renumberRules(cfg.rules);
						void this.plugin.saveSettings();
						refreshRules();
					}).open();
				}),
			);

		new Setting(body)
			.setName("单次最多改动")
			.setDesc(
				"一次整理最多移动 / 重命名多少个条目，超出部分保持不动并在预览里标出。防止误操作波及全库。默认 200。",
			)
			.addText((t) =>
				t.setPlaceholder("200").setValue(String(ao.maxMoves)).onChange(async (v) => {
					const n = parseInt(v, 10);
					ao.maxMoves = isNaN(n) || n <= 0 ? 200 : n;
					await this.plugin.saveSettings();
				}),
			);
	}

	/** 老 data.json 可能没有 autoOrganize 或其子字段，这里补齐后再用。 */
	private ensureAutoOrganize(): AutoOrganizeSettings {
		const s = this.plugin.settings;
		if (!s.autoOrganize) {
			s.autoOrganize = {
				rules: [],
				numbering: { ...DEFAULT_NUMBERING_CONFIG },
				maxMoves: 200,
			};
		}
		const ao = s.autoOrganize;
		if (!Array.isArray(ao.rules)) ao.rules = [];
		if (!ao.numbering) ao.numbering = { ...DEFAULT_NUMBERING_CONFIG };
		if (!Array.isArray(ao.numbering.roots)) ao.numbering.roots = [];
		if (typeof ao.numbering.maxSegment !== "number") {
			ao.numbering.maxSegment = DEFAULT_NUMBERING_CONFIG.maxSegment;
		}
		if (typeof ao.numbering.renumberOnManualMove !== "boolean") {
			ao.numbering.renumberOnManualMove = DEFAULT_NUMBERING_CONFIG.renumberOnManualMove;
		}
		if (typeof ao.maxMoves !== "number") ao.maxMoves = 200;
		return ao;
	}

	/** 渲染规则列表：序号 + 启用 + 名称 + 条件摘要 + 上移/下移/编辑/删除 */
	private renderRuleList(
		container: HTMLElement,
		ao: AutoOrganizeSettings,
		refresh: () => void,
	): void {
		container.empty();
		if (ao.rules.length === 0) {
			const empty = container.createDiv();
			empty.textContent = "还没有规则。点下方「+ 新建规则」创建第一条。";
			empty.style.setProperty("font-size", "12px", "important");
			empty.style.setProperty("opacity", "0.6", "important");
			empty.style.setProperty("padding", "6px 0 10px");
			return;
		}

		ao.rules.forEach((rule, idx) => {
			const row = container.createDiv();
			row.style.setProperty("display", "flex");
			row.style.setProperty("flex-wrap", "wrap");
			row.style.setProperty("align-items", "center");
			row.style.setProperty("gap", "4px 8px");
			row.style.setProperty("padding", "8px 10px");
			row.style.setProperty("margin-bottom", "6px");
			row.style.setProperty("border-radius", "8px", "important");
			row.style.setProperty(
				"border",
				"1px solid var(--background-modifier-border)",
				"important",
			);
			row.style.setProperty("background", "var(--background-secondary)", "important");
			if (!rule.enabled) row.style.setProperty("opacity", "0.55", "important");

			const box = row.createEl("input", { type: "checkbox" });
			box.checked = rule.enabled;
			box.title = rule.enabled ? "已启用，点击停用" : "已停用，点击启用";
			box.style.setProperty("cursor", "pointer", "important");
			box.style.setProperty("flex-shrink", "0");
			box.addEventListener("change", () => {
				rule.enabled = box.checked;
				void this.plugin.saveSettings();
				refresh();
			});

			const idxEl = row.createSpan();
			idxEl.textContent = String(idx + 1);
			idxEl.style.setProperty("font-size", "11px", "important");
			idxEl.style.setProperty("opacity", "0.5", "important");
			idxEl.style.setProperty("min-width", "14px");

			const main = row.createDiv();
			main.style.setProperty("flex", "1 1 220px");
			main.style.setProperty("min-width", "0");
			const nameEl = main.createDiv();
			nameEl.textContent = rule.name || "（未命名规则）";
			nameEl.style.setProperty("font-size", "13px", "important");
			nameEl.style.setProperty("font-weight", "600", "important");
			nameEl.style.setProperty("color", "var(--text-normal)", "important");
			const descEl = main.createDiv();
			descEl.textContent = `${describeMatch(rule.match)}　→　${rule.target || "（未填目标）"}`;
			descEl.style.setProperty("font-size", "11px", "important");
			descEl.style.setProperty("opacity", "0.7", "important");
			const scopeEl = main.createDiv();
			scopeEl.textContent =
				rule.scopes.length === 0
					? "范围：全库"
					: `范围：${rule.scopes.join("、")}${rule.recurse ? "（含子文件夹）" : "（仅直接子项）"}`;
			scopeEl.style.setProperty("font-size", "11px", "important");
			scopeEl.style.setProperty("opacity", "0.55", "important");

			const actions = row.createDiv();
			actions.style.setProperty("display", "flex");
			actions.style.setProperty("gap", "4px");
			actions.style.setProperty("flex-shrink", "0");

			const iconBtn = (icon: string, title: string, onClick: () => void, disabled = false) => {
				const b = actions.createEl("button");
				setIcon(b, icon);
				b.title = title;
				b.style.setProperty("cursor", disabled ? "not-allowed" : "pointer", "important");
				b.style.setProperty("padding", "3px");
				b.style.setProperty("background", "transparent", "important");
				b.style.setProperty("border", "none", "important");
				b.style.setProperty("color", "var(--text-muted)", "important");
				if (disabled) b.style.setProperty("opacity", "0.35", "important");
				else b.addEventListener("click", onClick);
				return b;
			};

			iconBtn("arrow-up", "上移（提高优先级）", () => {
				if (idx === 0) return;
				const [r] = ao.rules.splice(idx, 1);
				ao.rules.splice(idx - 1, 0, r);
				renumberRules(ao.rules);
				void this.plugin.saveSettings();
				refresh();
			}, idx === 0);

			iconBtn("arrow-down", "下移（降低优先级）", () => {
				if (idx === ao.rules.length - 1) return;
				const [r] = ao.rules.splice(idx, 1);
				ao.rules.splice(idx + 1, 0, r);
				renumberRules(ao.rules);
				void this.plugin.saveSettings();
				refresh();
			}, idx === ao.rules.length - 1);

			iconBtn("pencil", "编辑", () => {
				new RuleEditorModal(this.app, rule, collectFolderPaths(this.app), (next) => {
					ao.rules[idx] = next;
					renumberRules(ao.rules);
					void this.plugin.saveSettings();
					refresh();
				}).open();
			});

			iconBtn("trash", "删除", () => {
				void confirmAction(this.app, `确定删除规则「${rule.name || "未命名规则"}」？`, {
					confirmText: "删除",
					cancelText: "取消",
				}).then((ok) => {
					if (!ok) return;
					ao.rules.splice(idx, 1);
					renumberRules(ao.rules);
					void this.plugin.saveSettings();
					refresh();
				});
			});
		});
	}

	// ── 分区：导出 ──
	private renderExportSection(body: HTMLElement): void {
		body.createEl("h2", {
			text: "📤 导出",
			cls: "vc-set-h2",
		}).setAttribute("title", "导出范围、格式与落盘管理。");

		const exportDir = (this.plugin.settings.exportDir ?? "").trim();
		const isAbs =
			/^[a-zA-Z]:[\\/]/.test(exportDir) || exportDir.startsWith("/");
		const fileMgmtSetting = new Setting(body).setName("导出文件管理");
		if (isAbs) {
			fileMgmtSetting.setDesc(
				`当前导出目录为外部绝对路径（${exportDir}），请在文件管理器中手动管理。`,
			);
		} else {
			const dirPath = normalizePath(exportDir || "仓库变动导出");
			const fileListEl = fileMgmtSetting.descEl.createDiv({ cls: "vc-export-files" });
			const renderFileList = async () => {
				fileListEl.empty();
				let files: string[] = [];
				try {
					const adapter = this.app.vault.adapter;
					if (await adapter.exists(dirPath)) {
						const entries = (await adapter.list(dirPath)).files as string[];
						files = entries
							.filter((f) => f !== normalizePath(dirPath + "/_导出日志.md"))
							.map((f) => f.replace(/^.*[/\\]/, ""))
							.sort();
					}
				} catch (e) {
				  /* ignore */
				  swallow('settings:silent', e)
				}
				if (files.length === 0) {
					fileListEl.createSpan({
						cls: "vc-export-hint",
						text: "暂无导出文件",
					});
					return;
				}
				files.forEach((name) => {
					const row = fileListEl.createDiv({ cls: "vc-export-hist-row" });
					row.createSpan({ text: name });
					row.createEl("button", {
						cls: "vc-cache-del",
						text: "删除",
					}).addEventListener("click", async () => {
						if (!(await confirmAction(this.app, `确定删除导出文件「${name}」？此操作不可恢复。`, { confirmText: "删除", cancelText: "取消" }))) return;
						const target = normalizePath(dirPath + "/" + name);
						try {
							const adapter = this.app.vault.adapter;
							if (await adapter.exists(target)) {
								await adapter.remove(target);
							}
							await this.plugin.exportHistory.removeByArchivePath(target);
							new Notice(`已删除：${name}`);
							await renderFileList();
						} catch (e) {
							new Notice("删除失败：" + String(e));
						}
					});
				});
			};
			void renderFileList();
			fileMgmtSetting.addButton((btn) =>
				btn.setButtonText("清空全部导出文件").onClick(async () => {
					if (!(await confirmAction(this.app, `确定删除「${dirPath}」下全部导出文件？此操作不可恢复。`, { confirmText: "清空全部", cancelText: "取消" }))) return;
					try {
						const adapter = this.app.vault.adapter;
						if (await adapter.exists(dirPath)) {
							const entries = (await adapter.list(dirPath)).files as string[];
							for (const f of entries) {
								if (f !== normalizePath(dirPath + "/_导出日志.md")) {
									await adapter.remove(f);
								}
							}
						}
						await this.plugin.exportHistory.clear();
						new Notice("已清空全部导出文件");
						await renderFileList();
					} catch (e) {
						new Notice("清空失败：" + String(e));
					}
				}),
			);
		}

		const history = this.plugin.exportHistory.getAll();
		const histSetting = new Setting(body).setName("最近导出记录");
		const histListEl = histSetting.descEl.createDiv({ cls: "vc-export-history" });
		const renderHistoryList = () => {
			histListEl.empty();
			if (history.length === 0) {
				histListEl.createSpan({
					cls: "vc-export-hint",
					text: "暂无导出记录",
				});
				return;
			}
			histListEl.createEl("div", {
				cls: "vc-export-history-title",
				text: "按日期区间导出后自动记录，便于避免重复导出相交区间",
			});
			history.forEach((h, idx) => {
				const row = histListEl.createDiv({ cls: "vc-export-hist-row" });
				row.createSpan({
					text: `${h.from} → ${h.to}（${h.count} 个文档，${h.at.slice(0, 10)} ${h.at.slice(11, 16)}）`,
				});
				row.createEl("button", {
					cls: "vc-cache-del",
					text: "×",
				}).addEventListener("click", async () => {
					await this.plugin.exportHistory.removeAt(idx);
					renderHistoryList();
				});
			});
		};
		renderHistoryList();
		histSetting.addButton((btn) =>
			btn.setButtonText("清空记录").onClick(async () => {
				if (!(await confirmAction(this.app, "确定清空全部导出记录？", { confirmText: "清空记录", cancelText: "取消" }))) return;
				await this.plugin.exportHistory.clear();
				renderHistoryList();
			}),
		);

		new Setting(body)
			.setName("导出日志写入 vault")
			.setDesc(
				"开启后，每次成功导出都会向导出目录内的「_导出日志.md」追加一条类 git log 风格的记录（含日期范围、文件数、归档路径），可被 Obsidian 时间线 / 搜索查看。默认开启。",
			)
			.addToggle((tg) =>
				tg
					.setValue(this.plugin.settings.logExportToLog)
					.onChange(async (value) => {
						this.plugin.settings.logExportToLog = value;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(body)
			.setName("日志包含删除的文件")
			.setDesc(
				"默认关闭：导出日志只记录新增 / 修改文件，不提已删除文件。开启后，若导出范围含被删除文件，也会在日志中标注删除数量。",
			)
			.addToggle((tg) =>
				tg
					.setValue(this.plugin.settings.logDeletedFiles)
					.onChange(async (value) => {
						this.plugin.settings.logDeletedFiles = value;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(body)
			.setName("导出 ZIP 自动清理")
			.setDesc(
				"保留最近 N 个导出 ZIP（按文件名日期排序），超出自动删除最旧的文件，避免 exports 目录无限累积。设为 0 表示不限制。默认 20。",
			)
			.addText((txt) =>
				txt
					.setPlaceholder("20")
					.setValue(String(this.plugin.settings.maxExportZips))
					.onChange(async (value) => {
						const n = parseInt(value, 10);
						this.plugin.settings.maxExportZips = isNaN(n) || n < 0 ? 20 : n;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(body)
			.setName("自定义导出目录")
			.setDesc(
				"导出文件（Markdown / ZIP / CSV / JSON / iCal / HTML）的落盘位置。可填「绝对路径」导出到仓库外部、不污染 vault；或填相对 vault 根的路径（默认「仓库变动导出」）。移动端不支持绝对路径，会自动回退默认目录。修改后下次导出生效。",
			)
			.addText((txt) =>
				txt
					.setPlaceholder("仓库变动导出")
					.setValue(this.plugin.settings.exportDir)
					.onChange(async (value) => {
						const v = value.trim();
						const clean = v
							? normalizePath(v.replace(/^[/\\]+|[/\\]+$/g, ""))
							: "仓库变动导出";
						this.plugin.settings.exportDir = clean;
						const isAbsolute =
							/^[a-zA-Z]:[\\/]/.test(clean) || clean.startsWith("/");
						if (!isAbsolute && !this.plugin.settings.ignoreFolders.includes(clean)) {
							if (!this.plugin.settings.ignoreFolders.some((f) =>
								clean === f || clean.startsWith(f + "/"),
							)) {
								this.plugin.settings.ignoreFolders = [
									...this.plugin.settings.ignoreFolders,
									clean,
								];
							}
						}
						await this.plugin.saveSettings();
						}),
						);

						// —— 导出批次属性写入笔记（受管字段，默认关）——
						new Setting(body)
						.setName("导出批次写入笔记")
						.setDesc(
						"导出后，把「导出日期 · 版本号 · 当时字数」写进每篇被导出笔记的一个 frontmatter 受管字段" +
						"（可移植 / 人可见 / 供超级大纲等跨插件读取的只读镜像；权威判重仍在导出记录层）。" +
						"⚠️ 这会修改被导出笔记的内容；Obsidian Sync / git 用户会因此产生冲突或提交噪音。" +
						"写坏可一键撤销：命令面板搜「撤销上次导出批次写入」。",
						)
						.addToggle((tg) =>
						tg.setValue(this.plugin.settings.exportBatchFieldEnabled).onChange(async (value) => {
						if (value) {
							const ok = await confirmAction(
								this.app,
								"开启后，每次导出都会修改被导出笔记的 frontmatter（新增/更新一个受管字段）。" +
									"确定开启吗？（写坏可在命令面板「撤销上次导出批次写入」回退）",
								{ title: "授权写入笔记", confirmText: "开启", cancelText: "取消" },
							);
							if (!ok) {
								tg.setValue(false);
								return;
							}
						}
						this.plugin.settings.exportBatchFieldEnabled = value;
						await this.plugin.saveSettings();
						}),
						);

						new Setting(body)
						.setName("批次字段名")
						.setDesc(
						"受管字段名（默认「文件导出批次」）。仅这一个字段会被写入，绝不触碰其它字段；改名只影响以后写入，不影响已写好的旧字段。",
						)
						.addText((txt) =>
						txt
						.setPlaceholder("文件导出批次")
						.setValue(this.plugin.settings.exportBatchFieldName || "文件导出批次")
						.onChange(async (value) => {
							this.plugin.settings.exportBatchFieldName = value.trim() || "文件导出批次";
							await this.plugin.saveSettings();
						}),
						);

						new Setting(body)
						.setName("每篇保留条数")
						.setDesc("每篇笔记最多保留最近 N 条批次记录（同一版本重复导出会更新而非堆叠），超出丢最旧。默认 20。")
						.addText((txt) =>
						txt
						.setPlaceholder("20")
						.setValue(String(this.plugin.settings.exportBatchFieldKeep))
						.onChange(async (value) => {
							const n = parseInt(value, 10);
							this.plugin.settings.exportBatchFieldKeep = isNaN(n) || n < 1 ? 20 : n;
							await this.plugin.saveSettings();
						}),
						);
						}

						// ── 分区：摘录自动分流 ──
	/**
	 * 「日期汇总笔记 → 主题收件箱」的设置区。
	 *
	 * 为什么设置项要跟执行层共用 `normalizeRefactorRouting`：`Object.assign` 是浅合并，
	 * 老 data.json 里一个残缺对象会整体覆盖默认值；两处各写一套兜底必然漂移。
	 *
	 * **配置（profile）**：本区下面所有参数都属于「当前这套配置」，不是全局参数。
	 * 一级分流与二级细分并存的意义就在这里（见 `RefactorRoutingProfile` 的注释）。
	 */
	private renderRefactorRoutingSection(body: HTMLElement): void {
		const cfg: RefactorRoutingSettings = normalizeRefactorRouting(
			this.plugin.settings.refactorRouting,
		);
		const prof: RefactorRoutingProfile = cfg.profiles[cfg.activeIndex] ?? cfg.profiles[0];
		const save = async (): Promise<void> => {
			this.plugin.settings.refactorRouting = cfg;
			await this.plugin.saveSettings();
		};

		new Setting(body).setName("摘录自动分流").setHeading();

		new Setting(body)
			.setName("启用")
			.setDesc(
				"开启后可执行两条命令：「摘录自动分流（当前文档）」把当天摘录里按 H1 分好的各主题子树路由进" +
					"「<路由根>/<主题>/」下的累积文件；「就当前文件做二级分流」在这些累积文件里再分一层子主题。默认关闭。",
			)
			.addToggle((t) =>
				t.setValue(cfg.enabled).onChange(async (v) => {
					cfg.enabled = v;
					await save();
				}),
			);

		// ── 配置管理：一级 / 二级并存 ──
		new Setting(body)
			.setName("配置")
			.setDesc(
				`本插件可并存多套配置（当前共 ${cfg.profiles.length} 套）。下面所有参数都属于「当前这套」；` +
					"二级细分会自动派生并登记一套「<上级> › <文件名>」，之后可在这里直接切换使用。",
			)
			.addDropdown((d) => {
				cfg.profiles.forEach((p, i) => d.addOption(String(i), p.name));
				d.setValue(String(cfg.activeIndex)).onChange(async (v) => {
					cfg.activeIndex = Number(v) || 0;
					await save();
					this.display();
				});
			})
			.addExtraButton((b) =>
				b
					.setIcon("plus")
					.setTooltip("新建一套空白配置")
					.onClick(async () => {
						cfg.profiles = [
							...cfg.profiles,
							{
								...DEFAULT_REFACTOR_PROFILE,
								name: `配置 ${cfg.profiles.length + 1}`,
								templatePath: "",
								routeRoot: "",
							},
						];
						cfg.activeIndex = cfg.profiles.length - 1;
						await save();
						new Notice("已新建一套配置，请填模板文件与路由根。");
						this.display();
					}),
			)
			.addExtraButton((b) =>
				b
					.setIcon("copy")
					.setTooltip("复制当前配置")
					.onClick(async () => {
						cfg.profiles = [
							...cfg.profiles,
							{ ...prof, name: `${prof.name} 副本` },
						];
						cfg.activeIndex = cfg.profiles.length - 1;
						await save();
						this.display();
					}),
			)
			.addExtraButton((b) =>
				b
					.setIcon("trash-2")
					.setTooltip(cfg.profiles.length > 1 ? "删除当前配置" : "至少保留一套配置")
					.onClick(async () => {
						if (cfg.profiles.length <= 1) {
							new Notice("至少保留一套配置。");
							return;
						}
						cfg.profiles = cfg.profiles.filter((_, i) => i !== cfg.activeIndex);
						cfg.activeIndex = Math.max(0, cfg.activeIndex - 1);
						await save();
						this.display();
					}),
			);

		new Setting(body)
			.setName("配置名")
			.setDesc("只用于在命令入口选配置时区分（例如「一级分流」「二级：联邦」）。")
			.addText((text) =>
				text.setValue(prof.name).onChange(async (v) => {
					prof.name = v.trim() || DEFAULT_REFACTOR_PROFILE.name;
					await save();
				}),
			);

		new Setting(body)
			.setName("按哪一层级分组")
			.setDesc(
				"1 = 按 H1 分组（一级分流默认）；二级细分要按「正文那一层」分组 —— 一级插了批次标题时" +
					"内容是 H3、没插时是 H2。命令「就当前文件做二级分流」会自动算好，通常不用手改。",
			)
			.addDropdown((d) => {
				for (let i = 1; i <= 6; i++) d.addOption(String(i), `H${i}`);
				d.setValue(String(prof.groupLevel)).onChange(async (v) => {
					prof.groupLevel = Number(v) || 1;
					await save();
				});
			});

		new Setting(body)
			.setName("模板文件")
			.setDesc(
				"自己维护的一个 Markdown 文件，正文只写「# 主题名」，一行一个（其余内容会被忽略，可当注释用）。" +
					"主题名同时作为目标文件夹名。建议放在「收件箱/_模板/」下，方便被统一排除。",
			)
			.addText((text) =>
				text
					.setPlaceholder("收件箱/_模板/主题模板.md")
					.setValue(prof.templatePath)
					.onChange(async (v) => {
						prof.templatePath = v.trim();
						await save();
					}),
			)
			.addExtraButton((b) =>
				b
					.setIcon("folder-open")
					.setTooltip("选择一个已存在的模板文件")
					.onClick(() => {
						new FileSuggestModal(this.plugin.app, "", (f) => {
							prof.templatePath = f.path;
							void save().then(() => this.display());
						}).open();
					}),
			)
			.addExtraButton((b) =>
				b
					.setIcon("file-text")
					.setTooltip("打开模板文件")
					.onClick(() => {
						const f = this.plugin.app.vault.getAbstractFileByPath(prof.templatePath);
						if (f instanceof TFile) void this.plugin.app.workspace.getLeaf(false).openFile(f);
						else new Notice("模板文件还不存在，可用右侧「生成」按钮建一个。");
					}),
			)
			.addExtraButton((b) =>
				b
					.setIcon("wand-2")
					.setTooltip("用当前文档的 H1 生成模板（快速起手）")
					.onClick(() => void this.generateTemplateFromActive(prof, save)),
			);

		new Setting(body)
			.setName("检查模板")
			.setDesc("解析模板里的主题；归一化后重名的主题（如「联邦」与「1 联邦」）会导致落点歧义，必须改掉。")
			.addButton((b) =>
				b.setButtonText("检查").onClick(async () => {
					const f = this.plugin.app.vault.getAbstractFileByPath(prof.templatePath);
					if (!(f instanceof TFile)) {
						new Notice("模板文件不存在，请先指定。");
						return;
					}
					const info = parseTemplate(await this.plugin.app.vault.cachedRead(f));
					const dup = info.duplicates.length
						? `\n⚠️ 重名主题：${info.duplicates.join("、")}`
						: "";
					new Notice(`解析到 ${info.themes.length} 个主题：\n${info.themes.join("、")}${dup}`, 10000);
				}),
			);

		new Setting(body)
			.setName("路由根目录")
			.setDesc("主题文件夹与主题文件都建在它下面。默认「收件箱」，与捕获箱共根。")
			.addText((text) =>
				text.setValue(prof.routeRoot).onChange(async (v) => {
					prof.routeRoot = v.trim() || DEFAULT_REFACTOR_PROFILE.routeRoot;
					await save();
				}),
			);

		new Setting(body)
			.setName("目标字数")
			.setDesc(
				"单个目标文件超过它就先开新文件（默认 8000）。0 = 不限制。" +
					"统计口径是「去掉 frontmatter 后的正文」，与捕获箱 / 快照的字数口径一致。",
			)
			.addText((text) =>
				text.setValue(String(prof.targetWords)).onChange(async (v) => {
					const n = Number(v);
					if (Number.isFinite(n)) {
						prof.targetWords = n;
						await save();
					}
				}),
			);

		new Setting(body)
			.setName("插入批次标题")
			.setDesc(
				"每次追加前插入一行「## 日期 · 主题」，用来分隔不同批次的摘录；来源信息会作为引用行写在它下面。" +
					"关掉则直接接上内容（不插标题、也不写来源行）。",
			)
			.addToggle((t) =>
				t.setValue(prof.insertBatchHeading).onChange(async (v) => {
					prof.insertBatchHeading = v;
					await save();
				}),
			);

		new Setting(body)
			.setName("新批次位置")
			.setDesc("「收件箱」语义下新批次放最前更像日志；默认追加到末尾（与既有拆分/移动行为一致）。")
			.addDropdown((d) =>
				d
					.addOption("bottom", "追加到末尾")
					.addOption("top", "新批次在最前")
					.setValue(prof.insertPosition)
					.onChange(async (v) => {
						prof.insertPosition = v === "top" ? "top" : "bottom";
						await save();
					}),
			);

		new Setting(body)
			.setName("未匹配主题")
			.setDesc("文档里出现模板之外的主题时：跳过并在确认页标红（默认）；或落进 <路由根>/_未分类/。")
			.addDropdown((d) =>
				d
					.addOption("skip", "跳过并提示")
					.addOption("inbox", "落进 _未分类")
					.setValue(prof.unmatched)
					.onChange(async (v) => {
						prof.unmatched = v === "inbox" ? "inbox" : "skip";
						await save();
					}),
			);

		new Setting(body)
			.setName("撤销栈深度")
			.setDesc("保留最近几次分流可回退（1–10，默认 3）。快照只存在内存里，重启后失效。")
			.addText((text) =>
				text.setValue(String(cfg.undoDepth)).onChange(async (v) => {
					const n = Number(v);
					if (Number.isFinite(n)) {
						cfg.undoDepth = Math.max(1, Math.min(10, Math.round(n)));
						await save();
					}
				}),
			);

		// 弹窗里「改目标」攒下来的例外映射：能看能清，否则用户会不知道为什么落点变了
		const ovKeys = Object.keys(prof.overrides);
		new Setting(body)
			.setName("已记住的目标落点")
			.setDesc(
				ovKeys.length === 0
					? "暂无。在分流的确认页点「改目标」会写进这里，之后同一主题一直用它。"
					: ovKeys.map((k) => `# ${k} → ${prof.overrides[k]}`).join("\n"),
			)
			.addButton((b) =>
				b
					.setButtonText("全部清除")
					.setDisabled(ovKeys.length === 0)
					.onClick(async () => {
						prof.overrides = {};
						await save();
						this.display();
					}),
			);

		new Setting(body)
			.setName("① 未完成笔记：排除收件箱")
			.setDesc(
				`把「${prof.routeRoot}」整个加进「未完成笔记 → 排除的文件夹」。` +
					"否则源文档、主题文件、模板都会被当成「还没写够长的笔记」列出来。",
			)
			.addButton((b) =>
				b.setButtonText("一键排除").onClick(async () => {
					const inc = this.ensureIncompleteNotes();
					if (inc.excludeFolders.includes(prof.routeRoot)) {
						new Notice(`「${prof.routeRoot}」已经在排除列表里了。`);
					} else {
						inc.excludeFolders = [...inc.excludeFolders, prof.routeRoot];
						await this.plugin.saveSettings();
						new Notice(`已把「${prof.routeRoot}」加入未完成笔记的排除文件夹。`);
						this.display();
					}
				}),
			);

		new Setting(body)
			.setName("② 大纲插件：忽略模板目录")
			.setDesc(
				"重复标题检测是**大纲插件**（heading-duplicate-detector）的功能，本插件不替你改它的配置。" +
					"请到那边的「忽略文件夹 / 忽略文件」里加上下面这条模式，点右侧可复制。",
			)
			.addButton((b) =>
				b.setButtonText("复制模式").onClick(async () => {
					const pattern = `${prof.routeRoot}/_模板`;
					try {
						await navigator.clipboard.writeText(pattern);
						new Notice(`已复制：${pattern}　粘贴到大纲插件的忽略范围里即可。`);
					} catch {
						new Notice(`请手动填写：${pattern}`, 10000);
					}
				}),
			);
	}

	/** 用当前文档里该层级的小标题生成/覆盖模板文件（快捷起手；用户之后可自由改）。 */
	private async generateTemplateFromActive(
		profile: RefactorRoutingProfile,
		save: () => Promise<void>,
	): Promise<void> {
		const app = this.plugin.app;
		const src = app.workspace.getActiveFile();
		const level = Math.min(6, Math.max(1, profile.groupLevel));
		if (!src) {
			new Notice(`请先打开一个已按「# 主题」分好 H${level} 的文档。`);
			return;
		}
		const themes = collectLevelSections((await app.vault.read(src)).split("\n"), level).map(
			(s) => s.title,
		);
		if (themes.length === 0) {
			new Notice(`当前文档没有 H${level} 小标题，生成不了模板。`);
			return;
		}
		const root = profile.routeRoot || DEFAULT_REFACTOR_PROFILE.routeRoot;
		const dir = `${root}/${SUB_TEMPLATE_FOLDER}`;
		if (!(await app.vault.adapter.exists(dir))) await app.vault.createFolder(dir);
		const path = `${dir}/主题模板.md`;
		const content = `${themes.map((t) => `# ${t}`).join("\n\n")}\n`;
		const existing = app.vault.getAbstractFileByPath(path);
		if (existing instanceof TFile) await app.vault.modify(existing, content);
		else await app.vault.create(path, content);
		profile.templatePath = path;
		await save();
		new Notice(`已生成模板（${themes.length} 个主题）：${path}`, 8000);
		this.display();
	}

	// ── 分区：未完成笔记 ──
	private ensureIncompleteNotes(): IncompleteNotesSettings {
		const s = this.plugin.settings;
		if (!s.incompleteNotes) {
			s.incompleteNotes = {
				targetWords: 20000,
				excludeFolders: [],
				excludeTags: [],
				ignoredPaths: [],
				cardsCollapsed: false,
				headerCollapsed: false,
			};
		}
		return s.incompleteNotes;
	}

	private renderIncompleteSection(body: HTMLElement): void {
		body.createEl("h2", {
			text: "📝 未完成笔记",
			cls: "vc-set-h2",
		}).setAttribute(
			"title",
			"帮你记住「开了头但还没写到目标字数」的笔记，避免半途而废、浪费文件数量。可设定目标字数、排除某些文件夹（如 素材/附件/临时）与标签（如 日记）。",
		);

		const cfg = this.ensureIncompleteNotes();

		new Setting(body)
			.setName("目标字数（每篇）")
			.setDesc("低于此字数的笔记视为「未完成」。默认 20000（约 2w 字）。可在 1~1000000 间调整。")
			.addText((t) =>
				t.setPlaceholder("20000").setValue(String(cfg.targetWords)).onChange(async (v) => {
					const n = Number(v);
					cfg.targetWords = Number.isFinite(n) && n > 0 ? Math.floor(n) : 20000;
					await this.plugin.saveSettings();
					this.refreshIncompleteViews();
				}),
			);

		new Setting(body)
			.setName("排除的文件夹")
			.setDesc("每行一个文件夹（相对 vault 根），其下笔记不要求达标，如 素材、附件、临时。也支持逗号分隔。")
			.addTextArea((t) => {
				t.inputEl.setAttribute("rows", "3");
				t.setValue(cfg.excludeFolders.join("\n")).onChange(async (v) => {
					cfg.excludeFolders = v
						.split(/[\n,，]/)
						.map((s) => s.trim())
						.filter(Boolean);
					await this.plugin.saveSettings();
					this.refreshIncompleteViews();
				});
			});

		new Setting(body)
			.setName("排除的标签")
			.setDesc("每行一个标签（不带 #），带这些标签的笔记不要求达标，如 日记、daily。也支持逗号分隔。")
			.addTextArea((t) => {
				t.inputEl.setAttribute("rows", "3");
				t.setValue(cfg.excludeTags.join("\n")).onChange(async (v) => {
					cfg.excludeTags = v
						.split(/[\n,，]/)
						.map((s) => s.trim().replace(/^#/, ""))
						.filter(Boolean);
					await this.plugin.saveSettings();
					this.refreshIncompleteViews();
				});
			});

		const ignored = cfg.ignoredPaths;
		new Setting(body)
			.setName("已忽略的笔记")
			.setDesc(
				`在视图里点「忽略」的笔记会进入此列表，不再计入未达标。当前共 ${ignored.length} 篇。` +
					(ignored.length ? "点下方按钮可一次性恢复全部。" : ""),
			)
			.addButton((btn) =>
				btn
					.setButtonText(ignored.length ? "恢复全部已忽略" : "暂无已忽略")
					.setDisabled(ignored.length === 0)
					.onClick(async () => {
						cfg.ignoredPaths = [];
						await this.plugin.saveSettings();
						this.display();
						this.refreshIncompleteViews();
					}),
			);
	}

	// ── 分区：排版整理（轻量 Linter）──
	private renderLinterSection(body: HTMLElement): void {
		const cfg = normalizeLinterSettings(this.plugin.settings.linter);
		// 所有改动先落回 cfg 再保存，避免读写两处不同步
		const patch = async (fn: (c: LinterSettings) => void) => {
			fn(cfg);
			this.plugin.settings.linter = cfg;
			await this.plugin.saveSettings();
		};

		body.createEl("h2", {
			text: "🧹 排版整理",
			cls: "vc-set-h2",
		}).setAttribute(
			"title",
			"轻量 Linter：规范空行，并把「修改 / 创建」时间写进属性（默认属性名「修改」「创建」，每条规则可独立开关）。默认「退出笔记时」整理——编辑过的笔记在离开时才一次性整理，不打断打字。首次自动运行会提示，之后仅在实质改动时轻提示。",
		);

		new Setting(body)
			.setName("总开关")
			.setDesc(
				"开启后按下面的规则整理笔记（默认「退出笔记时」整理被编辑过的那一篇）。默认是关闭的 —— 这项功能会直接改写你的笔记，建议先在几篇上试过、确认效果再开。手动命令与「排版整理」面板不受此开关限制，随时可跑。",
			)
			.addToggle((t) =>
				t.setValue(cfg.enabled).onChange((v) => void patch((c) => { c.enabled = v; })),
			);

		new Setting(body)
			.setName("自动整理时机")
			.setDesc(
				"退出笔记时（默认）：切走或关掉一篇「被编辑过」的笔记时才整理它；没编辑过的笔记不动，打字时绝不打断你——对标官方 Linter 的体验。" +
				"保存时：每次保存（Obsidian 默认自动保存，等于边打字边整理，会打断输入，已被上面的默认取代，仅留给需要即时改写的人）。总开关关闭时不生效。",
			)
			.addDropdown((dd) =>
				dd
					.addOption("exit", "退出笔记时（推荐，不打断打字）")
					.addOption("save", "保存时（边打字边整理）")
					.setValue(cfg.autoMode)
					.onChange((value) =>
						void patch((c) => {
							c.autoMode = value === "save" ? "save" : "exit";
						}),
					),
			);

		new Setting(body)
			.setName("写入修改时间属性")
			.setDesc(
				"把文件的最后修改时间写进 frontmatter。已存在同名属性则更新其值；值没变就不会动文件（防止「写完又触发下一次整理」的死循环）。",
			)
			.addToggle((t) =>
				t.setValue(cfg.writeModified).onChange((v) => void patch((c) => { c.writeModified = v; })),
			);

		new Setting(body)
			.setName("修改时间属性名")
			.setDesc(
				"修改时间写进哪个属性（默认 修改）。⚠️ 现在**只在属性缺失时补写**，不会覆盖你手写的值；" +
					"想要「每次整理都自动更新修改时间」，把这个属性名改成专属名（如 自动修改）即可。" +
					"若同时装了官方 Linter 插件，建议两边错开名字，避免两套规则互相覆盖。",
			)
			.addText((text) =>
				text
					.setPlaceholder("修改")
					.setValue(cfg.propName)
					.onChange((v) =>
						void patch((c) => {
							c.propName = String(v ?? "").trim() || DEFAULT_LINT_SETTINGS.propName;
						}),
					),
			);

		new Setting(body)
			.setName("写入创建时间属性")
			.setDesc(
				"把文件的创建时间写进 frontmatter（取文件真实创建时间 file.stat.ctime）。仅当该属性缺失时才补，绝不覆盖你已填的创建时间。用于弥补「只有最近编辑时间、没有创建时间」的情况。",
			)
			.addToggle((t) =>
				t.setValue(cfg.writeCreated).onChange((v) => void patch((c) => { c.writeCreated = v; })),
			);

		new Setting(body)
			.setName("创建时间属性名")
			.setDesc(
				"创建时间写进哪个属性（默认 创建）。同样建议与官方 Linter 错开名字，避免两套规则互相覆盖。",
			)
			.addText((text) =>
				text
					.setPlaceholder("创建")
					.setValue(cfg.createdPropName)
					.onChange((v) =>
						void patch((c) => {
							c.createdPropName = String(v ?? "").trim() || DEFAULT_LINT_SETTINGS.createdPropName;
						}),
					),
			);


		new Setting(body)
			.setName("时间格式")
			.setDesc("写入的时间串样式。分钟级最短，也最不容易因跨设备同步产生噪音。")
			.addDropdown((dd) =>
				dd
					.addOption("minute", "YYYY-MM-DD HH:mm")
					.addOption("datetime", "YYYY-MM-DD HH:mm:ss")
					.addOption("date", "YYYY-MM-DD")
					.addOption("iso", "YYYY-MM-DDTHH:mm:ss")
					.setValue(cfg.dateFormat)
					.onChange((v) =>
						void patch((c) => {
							c.dateFormat = v as LinterSettings["dateFormat"];
						}),
					),
			);

		body.createEl("h3", { text: "空行与空白", cls: "vc-set-h2" });

		const blankRules: Array<{ key: keyof LinterSettings; name: string; desc: string }> = [
			{
				key: "blankAfterFrontmatter",
				name: "属性块与正文之间补空行",
				desc: "属性块的结束 `---` 后面紧接着标题或正文时，补一个空行。",
			},
			{
				key: "blankBeforeHeading",
				name: "标题前补空行（正文结尾 → 下一个标题）",
				desc: "上一个标题的正文写完后直接顶着下一个标题时，中间补一个空行。",
			},
			{
				key: "blankAfterHeading",
				name: "标题后补空行（标题 → 正文）",
				desc: "标题下面直接跟正文时，补一个空行。列表、表格、代码块一律不插空行，不会被拆断。",
			},
			{
				key: "collapseBlankLines",
				name: "连续空行压成一个",
				desc: "两个及以上连续空行压成一个。代码块内部的空行原样保留。",
			},
			{
				key: "trailingNewline",
				name: "文末恰好一个换行",
				desc: "文件结尾缺换行则补上，多余空行则删掉。",
			},
			{
				key: "trimTrailingSpaces",
				name: "删除行尾多余空格",
				desc: "清掉每行末尾的空格与 Tab。Markdown 里「行尾两个空格 = 强制换行」是有意写法，会保留。",
			},
			{
				key: "collapseSpaces",
				name: "行内连续空格压成一个",
				desc: "把行内连续两个及以上的半角空格压成一个（如「枢密院  议事」→「枢密院 议事」）。保留行首缩进与行尾空白，行内代码 / 公式 / 链接里的空格不动。",
			},
		];
		for (const r of blankRules) {
			new Setting(body)
				.setName(r.name)
				.setDesc(r.desc)
				.addToggle((t) =>
					t.setValue(cfg[r.key] as boolean).onChange((v) =>
						void patch((c) => {
							(c as unknown as Record<string, boolean>)[r.key] = v;
						}),
					),
				);
		}

		body.createEl("h3", { text: "补充属性", cls: "vc-set-h2" });

		body.createDiv({
			cls: "setting-item-description",
			text: "排版整理时自动补进 frontmatter 的自定义属性（如 阅读状态）。值可留空（写成 阅读状态:），之后再手填。默认只在缺失时补、不覆盖已有值。",
		});
		const extraBox = body.createDiv({ cls: "vc-extra-list" });
		const drawExtra = (): void => {
			extraBox.empty();
			cfg.extraProps.forEach((p, i) => {
				const row = extraBox.createDiv({ cls: "vc-extra-row" });
				const kIn = row.createEl("input", { cls: "vc-extra-key" });
				kIn.type = "text";
				kIn.placeholder = "属性名（如 阅读状态）";
				kIn.value = p.key;
				kIn.addEventListener("change", () => {
					cfg.extraProps[i].key = kIn.value.trim();
					this.plugin.settings.linter = cfg;
					void this.plugin.saveSettings();
					drawExtra();
				});
				const vIn = row.createEl("input", { cls: "vc-extra-val" });
				vIn.type = "text";
				vIn.placeholder = "值（可留空）";
				vIn.value = p.value;
				vIn.addEventListener("change", () => {
					cfg.extraProps[i].value = vIn.value;
					this.plugin.settings.linter = cfg;
					void this.plugin.saveSettings();
				});
				const ow = row.createEl("label", { cls: "vc-extra-ow" });
				const owIn = ow.createEl("input");
				owIn.type = "checkbox";
				owIn.checked = p.overwrite;
				ow.createSpan({ text: "覆盖已有" });
				owIn.addEventListener("change", () => {
					cfg.extraProps[i].overwrite = owIn.checked;
					this.plugin.settings.linter = cfg;
					void this.plugin.saveSettings();
				});
				const del = row.createEl("button", { cls: "vc-extra-del", text: "✕" });
				del.addEventListener("click", () => {
					cfg.extraProps.splice(i, 1);
					this.plugin.settings.linter = cfg;
					void this.plugin.saveSettings();
					drawExtra();
				});
			});
			const add = extraBox.createEl("button", { cls: "mod-cta", text: "＋ 添加属性" });
			add.addEventListener("click", () => {
				cfg.extraProps.push({ key: "", value: "", overwrite: false });
				this.plugin.settings.linter = cfg;
				void this.plugin.saveSettings();
				drawExtra();
			});
		};
		drawExtra();

		body.createEl("h3", { text: "忽略范围", cls: "vc-set-h2" });

		new Setting(body)
			.setName("继承全局忽略文件夹")
			.setDesc(
				"勾选后，自动排除「追踪与后端 → 忽略的文件夹」里列出的目录（如导出目录、回收站），避免把插件自身产物也整理一遍。",
			)
			.addToggle((t) =>
				t.setValue(cfg.inheritGlobalIgnore).onChange((v) => void patch((c) => { c.inheritGlobalIgnore = v; })),
			);

		// 忽略的文件夹：点选加入 / 点 ✕ 移除（复用 FolderInputSuggest + vc-scope-chip）
		const item = body.createDiv({ cls: "setting-item vc-scope-item" });
		const info = item.createDiv({ cls: "setting-item-info" });
		info.createDiv({ cls: "setting-item-name", text: "忽略的文件夹" });
		info.createDiv({
			cls: "setting-item-description",
			text: "这些文件夹（含子路径）下的笔记不会被排版整理。点下方输入框选择文件夹加入，点 chip 上的 ✕ 移除。",
		});
		const ctl = item.createDiv({ cls: "setting-item-control vc-scope-ctl" });
		const chips = ctl.createDiv({ cls: "vc-scope-chips" });
		const drawIgnore = (): void => {
			chips.empty();
			if (!cfg.ignoreFolders.length) {
				chips.createSpan({ cls: "vc-scope-empty", text: "未配置（不排除任何文件夹）" });
			}
			for (const v of cfg.ignoreFolders) {
				const chip = chips.createSpan({ cls: "vc-scope-chip" });
				chip.createSpan({ text: v });
				const x = chip.createSpan({ cls: "vc-scope-chip-x", text: "✕" });
				x.setAttribute("role", "button");
				x.setAttribute("aria-label", `移除 ${v}`);
				x.addEventListener("click", () => {
					cfg.ignoreFolders = cfg.ignoreFolders.filter((y) => y !== v);
					this.plugin.settings.linter = cfg;
					void this.plugin.saveSettings();
					drawIgnore();
				});
			}
			const input = ctl.createEl("input", { cls: "vc-scope-input" });
			input.type = "text";
			input.placeholder = "输入文件夹名，点选加入…";
			input.setAttribute("aria-label", "添加忽略文件夹");
			new FolderInputSuggest(this.app, input, (f) => {
				const p = String(f?.path ?? "")
					.trim()
					.replace(/^\.\//, "")
					.replace(/\/+$/, "");
				if (!p || cfg.ignoreFolders.includes(p)) return;
				cfg.ignoreFolders.push(p);
				this.plugin.settings.linter = cfg;
				void this.plugin.saveSettings();
				drawIgnore();
			});
		};
		drawIgnore();
	}

	/** 智能自动补全：范围多选 + 触发抑制 + 匹配与排序（方案见 文档储存/2026-09-29）。 */
	private renderCompletionSection(body: HTMLElement): void {
		const plugin = this.plugin;
		const s = normalizeCompletion(plugin.settings.completion);
		const patch = async (fn: (c: CompletionSettings) => void) => {
			const c = normalizeCompletion(plugin.settings.completion);
			fn(c);
			plugin.settings.completion = c;
			await plugin.saveSettings();
		};
		const num = (v: string, min: number, max: number, fallback: number): number => {
			const n = Number(String(v).trim());
			if (!Number.isFinite(n)) return fallback;
			return Math.min(max, Math.max(min, n));
		};

		body.createEl("p", {
			cls: "vc-set-intro",
			text:
				"IDE 式自动补全：勾选要启用的「范围」，未勾选的范围完全不参与（不建索引、不弹建议）。" +
				"已开放：当前文档、语义实体（最近改动 / 在读 / 收藏 / 待查片段 / 重要日期）、frontmatter 键与值、自定义词典；" +
				"全库词 / 标签 / 搜索词待后续版本。装了 Various Complements 时会让出通用词范围，只在它覆盖不到处补。",
		});

		new Setting(body)
			.setName("启用智能补全")
			.setDesc("关闭后编辑器内不再弹出任何补全建议。")
			.addToggle((t) =>
				t.setValue(s.enabled).onChange((v) => void patch((c) => (c.enabled = v))),
			);

		// ── 范围多选 ──
		const box = body.createDiv({ cls: "vc-comp-scopes" });
		box.createDiv({ cls: "vc-set-sub", text: "补全范围（可多选）" });
		for (const sc of COMPLETION_SCOPES) {
			const row = box.createDiv({ cls: "vc-comp-scope" });
			const cb = row.createEl("input", { type: "checkbox" });
			cb.checked = s.scopes.includes(sc.id);
			cb.disabled = !sc.ready;
			const label = row.createDiv({ cls: "vc-comp-scope-label" });
			label.createSpan({ text: sc.label });
			label.createEl("span", {
				cls: "vc-comp-scope-desc",
				text: sc.ready ? sc.desc : `${sc.desc} · 开发中，暂不可选`,
			});
			cb.addEventListener("change", () =>
				void patch((c) => {
					const set = new Set(c.scopes);
					if (cb.checked) set.add(sc.id);
					else set.delete(sc.id);
					c.scopes = [...set];
				}),
			);
		}

		// ── 触发 ──
		body.createEl("h3", { cls: "vc-set-h3", text: "触发" });
		new Setting(body)
			.setName("输入时自动弹出")
			.setDesc("关闭后可用命令「更好的仓库：手动唤起补全」或给它绑热键来唤起。")
			.addToggle((t) =>
				t.setValue(s.autoTrigger).onChange((v) => void patch((c) => (c.autoTrigger = v))),
			);
		new Setting(body)
			.setName("触发延迟（毫秒）")
			.setDesc("连续打字时不急着弹，停手后才出建议。")
			.addText((tx) =>
				tx
					.setValue(String(s.delayMs))
					.onChange((v) => void patch((c) => (c.delayMs = num(v, 0, 1000, 120)))),
			);
		new Setting(body)
			.setName("最少触发字数")
			.setDesc("低于该字数不弹（中文建议 2）。")
			.addText((tx) =>
				tx
					.setValue(String(s.minChars))
					.onChange((v) => void patch((c) => (c.minChars = num(v, 1, 10, 2)))),
			);

		new Setting(body)
			.setName("语义实体触发前缀")
			.setDesc(
				"输入该前缀后只补全「插件语义实体」（最近改动 / 在读 / 收藏 / 待查片段 / 重要日期）。留空表示不用前缀触发。",
			)
			.addText((tx) =>
				tx
					.setValue(s.semanticPrefix)
					.onChange((v) => void patch((c) => (c.semanticPrefix = v.trim()))),
			);
		new Setting(body)
			.setName("语义实体也参与普通输入")
			.setDesc(
				"打开后，不打前缀时语义实体也会混进普通补全（更方便，但也更吵，默认关）。",
			)
			.addToggle((t) =>
				t
					.setValue(s.semanticAutoTrigger)
					.onChange((v) => void patch((c) => (c.semanticAutoTrigger = v))),
			);

		// ── 抑制（「不弹」优先） ──
		body.createEl("h3", { cls: "vc-set-h3", text: "抑制规则（命中即不弹）" });
		new Setting(body)
			.setName("输入法组字期间不弹")
			.setDesc("中文刚需：拼音打字过程中不弹建议，避免疯狂闪烁。")
			.addToggle((t) =>
				t
					.setValue(s.suppressDuringIme)
					.onChange((v) => void patch((c) => (c.suppressDuringIme = v))),
			);
		new Setting(body)
			.setName("代码块内不弹")
			.addToggle((t) =>
				t
					.setValue(s.suppressInCodeBlock)
					.onChange((v) => void patch((c) => (c.suppressInCodeBlock = v))),
			);
		new Setting(body)
			.setName("公式块内不弹")
			.addToggle((t) =>
				t
					.setValue(s.suppressInMath)
					.onChange((v) => void patch((c) => (c.suppressInMath = v))),
			);
		new Setting(body)
			.setName("行首禁用字符")
			.setDesc("用 | 分隔；行首命中这些字符时不弹（默认覆盖引用、列表、表格）。")
			.addText((tx) =>
				tx
					.setValue(s.suppressLinePrefixes)
					.onChange((v) => void patch((c) => (c.suppressLinePrefixes = v))),
			);
		new Setting(body)
			.setName("整行抑制模式")
			.setDesc("每行一条正则，整行命中则不弹（默认：frontmatter 分隔行、表格行）。")
			.addTextArea((tx) =>
				tx
					.setValue(s.suppressLinePatterns)
					.onChange((v) => void patch((c) => (c.suppressLinePatterns = v))),
			);

		// ── 匹配与排序 ──
		body.createEl("h3", { cls: "vc-set-h3", text: "匹配与排序" });
		new Setting(body)
			.setName("模糊匹配")
			.setDesc("关闭后只保留「包含输入串」的候选。")
			.addToggle((t) =>
				t.setValue(s.fuzzy).onChange((v) => void patch((c) => (c.fuzzy = v))),
			);
		new Setting(body)
			.setName("最小匹配分数")
			.setDesc("0~1，低于该分数的候选直接丢弃，避免沾边就推荐。")
			.addText((tx) =>
				tx
					.setValue(String(s.minScore))
					.onChange((v) => void patch((c) => (c.minScore = num(v, 0, 1, 0.35)))),
			);
		new Setting(body)
			.setName("建议条数上限")
			.addText((tx) =>
				tx
					.setValue(String(s.maxSuggestions))
					.onChange((v) => void patch((c) => (c.maxSuggestions = num(v, 3, 30, 8)))),
			);

		// ── 自定义词典 ──
		body.createEl("h3", { cls: "vc-set-h3", text: "自定义词典" });
		body.createEl("p", {
			cls: "vc-comp-tip",
			text:
				"每行一条，列用 | 分隔：显示文本 => 插入文本 | 别名1,别名2 | 说明。" +
				"以 # 开头是注释；+= 开头是隐藏条目（只作别名映射，不在建议里出现）；" +
				"插入文本里的 \\n 会转成换行，$END$ 是补全后的光标落点。",
		});
		new Setting(body)
			.setName("启用内置词典")
			.setDesc("callout 片段与 frontmatter 模板，装好就能用，不必先自己建词典。")
			.addToggle((t) =>
				t
					.setValue(s.builtinDictionary)
					.onChange((v) => void patch((c) => (c.builtinDictionary = v))),
			);
		new Setting(body)
			.setName("词典文件路径")
			.setDesc("每行一条，相对 vault 根（如 _Privates/词典.md）。文件改动会自动热重载。")
			.addTextArea((tx) =>
				tx
					.setValue(s.dictionaryPaths)
					.onChange((v) => void patch((c) => (c.dictionaryPaths = v))),
			);
		new Setting(body)
			.setName("列分隔符")
			.addText((tx) =>
				tx
					.setValue(s.dictionaryColDelim)
					.onChange((v) => void patch((c) => (c.dictionaryColDelim = v || "|"))),
			);
		new Setting(body)
			.setName("显示 → 插入 分隔符")
			.addText((tx) =>
				tx
					.setValue(s.dictionaryInsertDelim)
					.onChange((v) => void patch((c) => (c.dictionaryInsertDelim = v || "=>"))),
			);
		new Setting(body)
			.setName("光标位符号")
			.addText((tx) =>
				tx
					.setValue(s.dictionaryCaretSymbol)
					.onChange((v) => void patch((c) => (c.dictionaryCaretSymbol = v || "$END$"))),
			);
		new Setting(body)
			.setName("立即重载词典")
			.setDesc("改完词典文件点一下立刻生效（正常情况下文件一改也会自动重载）。")
			.addButton((btn) =>
				btn.setButtonText("重载").onClick(() => {
					plugin.completionSuggest?.clearDictCache();
					new Notice("词典已重载");
				}),
			);

		// ── 共存与移动端 ──
		body.createEl("h3", { cls: "vc-set-h3", text: "与 Various Complements 共存" });
		new Setting(body)
			.setName("检测到 Various Complements 时自动让位")
			.setDesc("装了它且我们只开了通用词范围时，不再抢它的触发，只在它覆盖不到处补。")
			.addToggle((t) =>
				t
					.setValue(s.yieldToVariousComplements)
					.onChange((v) => void patch((c) => (c.yieldToVariousComplements = v))),
			);
		new Setting(body)
			.setName("强制覆盖（不让它位）")
			.setDesc("即使装了 Various Complements 也照常弹出，可能两个浮层同时出现。")
			.addToggle((t) =>
				t
					.setValue(s.forceOverride)
					.onChange((v) => void patch((c) => (c.forceOverride = v))),
			);
		new Setting(body)
			.setName("移动端禁用自动弹出")
			.setDesc("移动端键盘空间宝贵，默认不自动弹；需要时用命令「更好的仓库：手动唤起补全」。")
			.addToggle((t) =>
				t
					.setValue(s.disableOnMobile)
					.onChange((v) => void patch((c) => (c.disableOnMobile = v))),
			);
	}

	/** 设置变动后，刷新已打开的未完成笔记视图。 */
	private refreshIncompleteViews(): void {
		try {
			const leaves = this.app.workspace.getLeavesOfType(INCOMPLETE_VIEW_TYPE);
			for (const l of leaves) {
				const v = l.view as unknown as { refresh?: () => void };
				if (v && typeof v.refresh === "function") v.refresh();
			}
		} catch (e) {
		  /* 视图未打开时忽略 */
		  swallow('settings:silent', e)
		}
	}

	/** 设置变动后，刷新已打开的标签树视图（「文档条分隔线」等排版开关需立即重排）。 */
	private refreshTagTreeViews(): void {
		try {
			const leaves = this.app.workspace.getLeavesOfType(TAG_TREE_VIEW_TYPE);
			for (const l of leaves) {
				const v = l.view as unknown as { refresh?: () => void };
				if (v && typeof v.refresh === "function") v.refresh();
			}
		} catch (e) {
		  /* 视图未打开时忽略 */
		  swallow('settings:silent', e)
		}
	}

	/** 由视图「设置」按钮调用：直接跳到未完成笔记配置分区。 */
	public revealIncomplete(): void {
		this.preferredTab = "incomplete";
		this.display();
	}
}

/** 编号分隔符下拉的 key → 实际字符。空字符串不放进 dropdown value（Obsidian 下拉对空值不友好）。 */
const SEP_VALUE: Record<string, string> = {
	none: "",
	space: " ",
	dash: "-",
	under: "_",
};

function sepKey(sep: string): string {
	for (const [k, v] of Object.entries(SEP_VALUE)) {
		if (v === sep) return k;
	}
	return "none";
}

/** 规则顺序以数组下标为准，同步回 order 字段供引擎排序。 */
function renumberRules(rules: ClassifyRule[]): void {
	rules.forEach((r, i) => {
		r.order = i;
	});
}

export function formatBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	const kb = n / 1024;
	if (kb < 1024) return `${kb.toFixed(1)} KB`;
	const mb = kb / 1024;
	if (mb < 1024) return `${mb.toFixed(2)} MB`;
	return `${(mb / 1024).toFixed(2)} GB`;
}
