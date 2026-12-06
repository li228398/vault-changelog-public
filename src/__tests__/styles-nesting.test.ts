// styles.css 媒体查询嵌套护栏。
//
// 真实事故：src/styles.css 里 `@media (max-width: 640px)` 的一段移动端规则没有被闭合，
// 把紧随其后的「变动日历视图 + 旬报旬内日历」整段**桌面基础样式**吞进了媒体查询里。
// 该问题跨越多个提交都没被发现——因为构建（esbuild）不校验 CSS 语法，桌面端的表现只是
// 「样式静默失效」：旬报「旬内日历」10 个格子退化成纯文本竖排（用户截图反馈），
// 日历视图的 .vc-calendar-root 滚动容器 / .vc-cal-month 网格也一并失效。
//
// 这里做最小静态校验：
//  1) 整个文件花括号必须配平（有未闭合的 @media ⇒ 必有后续样式被误吞）；
//  2) 一批「桌面也必须生效」的基础选择器，至少要有一次定义位于所有 @media 之外。
import * as fs from "fs";
import * as path from "path";

const CSS_PATH = path.join(__dirname, "../styles.css");

interface Block {
	sel: string;
	/** 该块所处的 @media 条件；null = 不在任何媒体查询内。 */
	media: string | null;
	start: number;
	end: number;
}

/** 去掉注释（用空格占位保留行号），避免注释里的花括号干扰遍历。 */
function stripComments(css: string): string {
	return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

/** 遍历花括号，收集每个块的起始/结束下标与其所处的 @media。 */
function blocksOf(css: string): { blocks: Block[]; unbalanced: boolean } {
	const stack: Block[] = [];
	const blocks: Block[] = [];
	let seg = "";
	let extraClose = 0;
	for (let i = 0; i < css.length; i++) {
		const c = css[i];
		if (c === "{") {
			const sel = seg.trim();
			const parent = stack.length ? stack[stack.length - 1].media : null;
			const b: Block = {
				sel,
				media: sel.startsWith("@media") ? sel : parent,
				start: i,
				end: Number.MAX_SAFE_INTEGER,
			};
			stack.push(b);
			blocks.push(b);
			seg = "";
		} else if (c === "}") {
			const b = stack.pop();
			if (b) b.end = i;
			else extraClose++;
			seg = "";
		} else if (c === ";") {
			seg = "";
		} else {
			seg += c;
		}
	}
	return { blocks, unbalanced: stack.length > 0 || extraClose > 0 };
}

/**
 * 必须「桌面也生效」的基础选择器。
 * 注意：允许同名选择器另有 @media 内的覆写（移动端微调），但至少要有一份定义在 @media 之外。
 */
const DESKTOP_BASE_SELECTORS = [
	// 旬报弹窗内的旬内日历（事故现场：桌面端完全没有样式）
	".vc-decade-cal",
	".vc-decade-cal-title",
	".vc-decade-cal-grid",
	".vc-decade-cell",
	// 变动日历视图基础：滚动容器 / 月网格 / 年视图缩略月 / 图例
	".vc-calendar-root",
	".vc-cal-month",
	".vc-cal-wd",
	".vc-cal-cell",
	".vc-cal-legend",
	".vc-cal-year",
	".vc-cal-month-mini",
	// 侧边栏与时间旅行里同理属于「桌面基础布局」的规则
	".vc-tree-badges",
	".vc-tag-level",
	".vc-tag-count",
	".vc-tt-path",
	".vc-tt-row",
	// 书架仪表盘（事故现场：整段被 @media (max-width: 640px) 吞掉 → 桌面端完全没有样式，
	// 表现为「已读进度」标题数值粘连、进度条不可见、月度摘要「2026-08」与「9 篇」黏连）
	".vc-bs-topdash",
	".vc-bs-readprog",
	".vc-bs-readprog-head",
	".vc-bs-readprog-track",
	".vc-bs-monthly",
	".vc-bs-monthly-item",
	".vc-bs-monthly-stats",
	// 已读事件流（书架的另一种浏览范式）
	".vc-bs-stream",
	".vc-bs-stream-month",
	".vc-bs-stream-row",
	".vc-bs-scard",
	".vc-bs-scard-spine",
	".vc-bs-scard-main",
	".vc-bs-scard-top",
	".vc-bs-scard-title",
	".vc-bs-scard-date",
	".vc-bs-scard-meta",
	".vc-bs-scard-foot",
	".vc-bs-scard-jump",
	".vc-bs-stream-caret",
	// 高级搜索（视图）
	".vc-search-view",
	".vc-search-body",
	".vc-search-toolbar",
	".vc-search-inputrow",
	".vc-search-toolbtn",
	".vc-search-btnrow",
	".vc-search-advpanel",
	".vc-search-modesrow",
	".vc-search-mode",
	".vc-search-explain",
	".vc-search-status",
	".vc-search-meta",
	".vc-search-panel",
	".vc-search-preset",
	".vc-search-hit-snips",
	".vc-search-chips",
	".vc-search-chip",
	".vc-search-filterpanel",
	".vc-search-results",
	".vc-search-empty",
	".vc-search-empty-head",
	".vc-search-history",
	".vc-search-history-item",
	".vc-search-hist-item",
	".vc-search-hist-pin",
	".vc-search-hist-del",
	".vc-search-overflow",
	".vc-search-overflow-item",
	".vc-search-morebtn",
	".vc-search-suggest",
	".vc-search-suggest-item",
	// 🎲 随机漫游范围（设置页）——桌面基础样式，新写，必须防被 @media 吞
	".vc-roam-scope",
	".vc-roam-head",
	".vc-roam-chips",
	".vc-roam-chip",
	".vc-roam-input",
	".vc-roam-foot",
	".vc-roam-go",
	".vc-roam-again",
	".vc-roam-clear",
	".vc-roam-reset",
	".vc-roam-opt",
	".vc-roam-check",
	// 未完成笔记：拖拽归组的视觉反馈
	".vc-inc-row.is-dragging",
	".vc-inc-group.is-droptarget",
	// 文件浏览器：未完成笔记四档着色 + 行尾徽标 + 文件夹计数
	// （着色作用在 .nav-file-title-content 上 —— 与 .vc-expl-file-read 同一条经验：
	//   改 opacity 而不是 color，避免把彩虹文件夹/彩色文件名主题的色相抹成灰）
	".vc-expl-inc1 .nav-file-title-content",
	".vc-expl-inc2 .nav-file-title-content",
	".vc-expl-inc3 .nav-file-title-content",
	".vc-expl-inc4 .nav-file-title-content",
	".vc-expl-inc-badge",
	".vc-expl-inc-count",
	// 阅读详情模态（L3 试点：14 处内联下沉为基础样式，必须桌面生效）
	// 注：不列 ".vc-rd-modal" —— 它只作作用域前缀（`.vc-rd-modal .vc-rd-x`），不单独成选择器
	".vc-rd-title",
	".vc-rd-name",
	// 2026-12-02：Hero 三数字卡（.vc-rd-hero / .vc-rd-cell）随信息重排移除，
	// 换成副标题 + 状态圆点 + 两条统计条 —— 都是桌面基础样式，同样必须防被 @media 吞。
	".vc-rd-sub",
	".vc-rd-dot",
	".vc-rd-fields",
	".vc-rd-field",
	".vc-rd-field-lbl",
	".vc-rd-field-val",
	".vc-rd-field-note",
	".vc-rd-bar",
	".vc-rd-bar-track",
	".vc-rd-bar-fill",
	".vc-rd-bar-note",
	".vc-rd-tip",
	// 未完成笔记 · 自定义分组（L3 批次 2：21 处内联下沉为基础样式，必须桌面生效）
	// 注：不列只作作用域前缀的 .vc-ng
	".vc-ng-tagchips",
	".vc-ng-chip",
	".vc-ng-foot",
	".vc-ng-pickbtn",
	".vc-ng-unpinbtn",
	".vc-ng-row",
	".vc-ng-stripe",
	".vc-ng-main",
	".vc-ng-rowact",
	".vc-ng-add",
	// Frontmatter 体检与修复（模态）
	".vc-fmfix-desc",
	".vc-fmfix-row",
	".vc-fmfix-status",
	".vc-fmfix-list",
	".vc-fmfix-item",
	".vc-fmfix-path",
	".vc-fmfix-detail",
	".vc-fmfix-foot",
	// 笔记体检（格式校正 + 元数据修复）
	".vc-nh-desc",
	".vc-nh-opts",
	".vc-nh-opt",
	".vc-nh-fmt",
	".vc-nh-scanrow",
	".vc-nh-status",
	".vc-nh-list",
	".vc-nh-item",
	".vc-nh-head",
	".vc-nh-badge",
	".vc-nh-path",
	".vc-nh-detail",
	".vc-nh-sample",
	".vc-nh-before",
	".vc-nh-after",
	".vc-nh-act",
	".vc-nh-more",
	".vc-nh-foot",
	// 文件夹范围点选（设置页通用）——桌面基础样式，新写，必须防被 @media 吞
	".vc-scope-box",
	".vc-scope-item",
	".vc-scope-chips",
	".vc-scope-chip",
	".vc-scope-input",
	".vc-search-hit-card",
	".vc-search-hit-name",
	".vc-search-more",
	".vc-search-hit-fav",
	".vc-search-hit-headings",
	".vc-search-hit-heading",
	".vc-search-hit-badges",
	".vc-search-hit-badge",
	".vc-search-title-lv",
	".vc-search-hit-sub",
	".vc-search-hit-path",
	".vc-search-resultsbar",
	".vc-search-filegroup",
	".vc-search-filegroup-name",
	".vc-search-filegroup-path",
	".vc-search-filegroup-toggle",
	".vc-search-filegroup-count",
	".vc-search-hit-expand",
	".vc-search-hit-headfill",
	".vc-search-saved",
	// 零手打筛选控件（C4）——桌面基础样式，新写，必须防被 @media 吞
	".vc-search-valuewrap",
	".vc-search-seg",
	".vc-search-seg-btn",
	".vc-search-slider",
	".vc-search-date",
	".vc-search-relpresets",
	".vc-search-saved-name",
	".vc-search-saved-sum",
	".vc-search-saved-del",
	".vc-search-saved-warn",
	".vc-search-saved-clean",
	".vc-search-folderchip-warn",
	".vc-search-tab",
	// 关键词布尔分组面板（AND/OR/NOT）——桌面基础样式，新写，必须防被 @media 吞
	".vc-search-cardhead",
	".vc-search-cardhead-title",
	".vc-search-daterow",
	".vc-search-folders",
	".vc-search-folderchip",
	".vc-search-kwpanel",
	".vc-search-kwgroup",
	".vc-search-kwlabel",
	".vc-search-kwchips",
	".vc-search-kwinput",
	".vc-search-kwchip",
	".vc-search-kwchip-x",
	// 模块一：分词标签 + 条件行（布尔构建器）——桌面基础样式，新写，必须防被 @media 吞
	".vc-search-tags",
	".vc-search-tagrow",
	".vc-search-tag",
	".vc-search-tagactions",
	".vc-search-rows",
	".vc-search-row",
	".vc-search-row-text",
	".vc-search-row-btn",
	".vc-search-rows-head",
	".vc-search-row-check",
	".vc-search-row-grouptoggle",
	".vc-search-snack",
	".vc-search-snack-undo",
	".vc-search-actionbar",
	".vc-search-translate",
	".vc-search-translate-seg",
	".vc-search-actions",
	".vc-search-go",
	".vc-search-clearall",
	// 书架浏览模式切换（书架 / 已读事件流）——事故预防：整段样式若被 @media 吞掉，
	// 按钮会退化成浏览器默认样式，且「选中态」看不出区别 → 用户以为按钮没意义
	".vc-bs-mode-row",
	".vc-bs-mode-btn",
	// 书架基础样式（工具条 / 文件夹树 / 书卡）——同一事故的更大一段：
	// 5757 行打开的 @media 曾一直延伸到「书架仪表盘」之前，把整段吞进移动端媒体查询。
	".vc-bookshelf-root",
	".vc-bs-toolbar-row",
	".vc-bs-search",
	".vc-bs-tree",
	".vc-book-row",
	// 「久未动」标记胶囊（书卡顶部，桌面基础样式，新写，必须防被 @media 吞）
	".vc-book-idle",
	// 图书馆「缺失能力」补充卡（待整理队列 / 借阅历史 / 高频访问榜）：
	// 曾分别误留在两段 @media (max-width: 640px) 内 → 桌面端完全没样式。
	".vc-bs-queue",
	".vc-bs-hist",
	".vc-bs-hot",
	// 「已筛选 X ✕」回显条（桌面基础样式，新写，必须防被 @media 吞）
	".vc-bs-filterbar",
	".vc-bs-filterbar-clear",
	// 知识矩形树图（知识地图模块 ②.5，2026-10-16）——桌面基础样式，新写，必须防被 @media 吞
	".vc-km-tm-sec",
	".vc-km-tm-head",
	".vc-km-tm-title",
	".vc-km-tm-sub",
	".vc-km-tm-body",
	".vc-km-tm-empty",
	".vc-km-tm-domain",
	".vc-km-tm-domain-head",
	".vc-km-tm-domain-name",
	".vc-km-tm-domain-n",
	".vc-km-tm-kws",
	".vc-km-tm-kw",
	".vc-km-tm-kw-name",
	".vc-km-tm-kw-n",
	".vc-km-tm-foot",
	".vc-km-tm-modal-sub",
	".vc-km-tm-modal-close",
	// 按日期大纲：文件分组头（2026-10-22 新增组名/元信息类名，桌面基础样式，防被 @media 吞）
	".vc-obd-group-head",
	".vc-obd-group-name",
	".vc-obd-group-meta",
	".vc-obd-item",
	".vc-obd-item-jump",
	".vc-obd-item-wc",
	".vc-obd-item-file",
	// 当日时间轴（2026-10-22）——桌面基础布局，新写，必须防被 @media 吞
	".vc-obd-tl-row",
	".vc-obd-tl-time",
	".vc-obd-tl-rail",
	".vc-obd-tl-dot",
	".vc-obd-tl-body",
	".vc-obd-tl-head",
	// .vc-obd-tl-list 只有 `.is-collapsed` 复合态（无独立基础规则），故不入护栏
	// 清理可疑条目（模态，2026-10-22）
	".vc-obd-clean-tip",
	".vc-obd-clean-list",
	".vc-obd-clean-row",
	".vc-obd-clean-foot",
	// 变更导航浮条（编辑器内覆盖层，2026-10-25）——桌面基础样式，新写，必须防被 @media 吞
	".vc-crnav",
	".vc-crnav-btn",
	".vc-crnav-count",
	".vc-crnav-where",
	// 文档标记：批量勾选与批量条（2026-11-01）——桌面基础样式，新写，必须防被 @media 吞
	".vc-ul-check",
	".vc-ul-selbar",
	".vc-ul-selbar-fill",
	".vc-ul-selcount",
	".vc-ul-row.is-checked",
	// 视图头部卡（2026-11-01，ui/header-card.ts）——桌面基础样式，新写，必须防被 @media 吞
	".vc-hcard",
	".vc-hcard-head",
	".vc-hcard-icon",
	".vc-hcard-title",
	".vc-hcard-sum",
	".vc-hcard-acts",
	".vc-hcard-body",
	".vc-inc-tb",
	// 频道视图（2026-11-22）：双栏 + 卡片流 + 定义面板，桌面基础样式必须生效
	".vc-ch",
	".vc-ch-nav",
	".vc-ch-nav-row",
	".vc-ch-nav-name",
	".vc-ch-nav-count",
	".vc-ch-main",
	".vc-ch-top",
	".vc-ch-sort-btn",
	".vc-ch-flow",
	".vc-ch-card",
	".vc-ch-card-title",
	".vc-ch-card-excerpt",
	".vc-ch-card-meta",
	".vc-ch-card-tags",
	".vc-ch-acts",
	".vc-ch-act",
	".vc-ch.is-peek",
	".vc-ch-peek",
	".vc-ch-peek-title",
	".vc-ch-peek-acts",
	".vc-ch-peek-body",
	".vc-ch-modal .vc-ch-msrc",
	".vc-ch-modal .vc-ch-msrc-card",
	".vc-ch-modal .vc-ch-mchip",
	".vc-ch-modal .vc-ch-mfoot",
];

describe("styles.css：媒体查询嵌套护栏", () => {
	const css = stripComments(fs.readFileSync(CSS_PATH, "utf8"));
	const { blocks, unbalanced } = blocksOf(css);

	it("花括号配平（存在未闭合的 @media 就会把后续桌面样式整段吞掉）", () => {
		expect(unbalanced).toBe(false);
	});

	it.each(DESKTOP_BASE_SELECTORS)("%s 至少有一次定义在所有 @media 之外", (sel) => {
		// 选择器定义 = 出现位置之后（允许空白/换行）紧跟 `{` 或 `,`（分组选择器）
		const hits: number[] = [];
		let i = -1;
		while ((i = css.indexOf(sel, i + 1)) !== -1) {
			const rest = css.slice(i + sel.length, i + sel.length + 200);
			if (/^[^\S\n]*[,{]/.test(rest)) hits.push(i);
		}
		expect(hits.length).toBeGreaterThan(0);

		const topLevel = hits.filter((h) =>
			blocks.filter((b) => b.start < h && b.end > h).every((b) => b.media === null),
		);
		// 失败信息里带上行号与所处的 @media，直接可跳到现场
		if (topLevel.length === 0) {
			const detail = hits
				.map((h) => {
					const enc = blocks.filter((b) => b.start < h && b.end > h && b.media);
					return `L${lineOf(css, h)}${enc.length ? `（在 ${enc[enc.length - 1].media} 内）` : ""}`;
				})
				.join("、");
			throw new Error(`${sel} 没有 @media 外的定义 → 桌面端样式会静默失效：${detail}`);
		}
	});
});

function lineOf(css: string, index: number): number {
	return css.slice(0, index).split("\n").length;
}

// 注释配平护栏（2026-10-16 新增，与本文件上面的 @media 护栏同一族）。
//
// 真实事故：`.vc-chpeek` 之后残留了一段**丢了开头 `/*` 的注释尾巴**（只剩三行正文 + 结尾 `*/`）。
// esbuild 不校验 CSS，浏览器把它当选择器前缀，一路吞到下一个 `{` —— 于是紧跟其后的
// `.theme-dark { --vc-xdup: … }` 整条规则**被丢弃**，表现为「我新写的暗色主题覆盖怎么不生效」
//（出图实测：变量仍是旧值 #6f93ab，改成 9cc3dc 也白改）。
// 教训与未闭合 @media 完全一样：**一个字符的失衡，后面若干条样式静默失效**。
test("styles.css 注释必须配平：不得出现没有开头的注释尾巴（游离的 */）", () => {
	const css = fs.readFileSync(CSS_PATH, "utf8");
	let depth = 0;
	const stray: number[] = [];
	for (let i = 0; i < css.length; i++) {
		if (css[i] === "/" && css[i + 1] === "*") {
			depth++;
			i++;
		} else if (css[i] === "*" && css[i + 1] === "/") {
			// depth===0 才是"游离的"（没有对应开头的结尾）
			if (depth === 0) stray.push(lineOf(css, i));
			depth--;
			i++;
		}
	}
	expect(stray).toEqual([]);
	expect(depth).toBe(0);
});
