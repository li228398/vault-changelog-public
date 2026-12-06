import * as fs from "fs";
import * as path from "path";

/**
 * BH-21 护栏（2026-10-29）：变动浏览器头部三行重排。
 *
 * 按用户原始人工批注：
 *   「按月按日收敛为一个 / 第二行 2026年10月移到第一行 /
 *     全部变动新增删除收敛为一个，展开折叠 / 日志则和仓库diff收进更多菜单 /
 *     这些组成第二行，搜索栏单独组成第三行」
 *
 * 锁的契约（结构特征，不断言死像素）：
 *   · 三行容器齐备：导航行 / 工具行 / 搜索行；
 *   · 「按月 / 按日」不再是两颗独立按钮，而是合一开关；
 *   · 日志 / 仓库 Diff / 展开全部 从可见区收进更多菜单；
 *   · 状态筛选默认收起，点开才显示。
 */
const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");
const src = fs.readFileSync(
	path.join(__dirname, "..", "views", "changelog-explorer-view.ts"),
	"utf8",
);

describe("BH-21 变动浏览器头部三行重排", () => {
	it("三行容器齐备：导航行 / 工具行 / 搜索行", () => {
		expect(/\.vc-explorer \.vc-explorer-head\s*\{/.test(css)).toBe(true);
		expect(/\.vc-explorer \.vc-explorer-tools\s*\{/.test(css)).toBe(true);
		expect(/\.vc-explorer \.vc-explorer-searchrow\s*\{/.test(css)).toBe(true);
	});

	it("按月/按日不再各占一颗按钮（合成一个切换开关）", () => {
		expect(/monthTab/.test(src)).toBe(false);
		expect(/dayTab/.test(src)).toBe(false);
		expect(/vc-mode-btn/.test(src)).toBe(true);
	});

	it("日志 / 仓库 Diff 从可见区收进更多菜单", () => {
		expect(/text:\s*"仓库 Diff"/.test(src)).toBe(false);
		expect(/text:\s*"日志"/.test(src)).toBe(false);
		expect(/label:\s*"仓库 Diff"/.test(src)).toBe(true);
		expect(/label:\s*"每日变动日志"/.test(src)).toBe(true);
		expect(/openMoreMenu\(/.test(src)).toBe(true);
	});

	it("展开/折叠全部仍留在第二行可见，且是两颗固定语义图标钮（2026-12-05）", () => {
		// 文字二态钮（"展开全部 / 折叠全部" 同一颗）已废止：图标含义随状态翻转，用户点前猜不到。
		expect(/text:\s*this\.collapsed\.size > 0 \? "展开全部" : "折叠全部"/.test(src)).toBe(false);
		expect(/vc-fold-all-btn/.test(src)).toBe(true);
		expect(/ICON_EXPAND_ALL, "全部展开 · 文件夹"/.test(src)).toBe(true);
		expect(/ICON_COLLAPSE_ALL, "全部折叠 · 文件夹"/.test(src)).toBe(true);
	});

	it("状态筛选默认收起，点开才显示（且不是工具行的 flex item）", () => {
		expect(/vc-status-seg",\s*"is-hidden"/.test(src)).toBe(true);
		expect(
			/\.vc-explorer \.vc-status-seg\.is-hidden\s*\{\s*display:\s*none/.test(css),
		).toBe(true);
	});
});

/**
 * BH-18 护栏（2026-10-29）：按日简易月历的格子不再被「变动日历」大格子样式污染。
 *
 * 根因：`.vc-cal-cell` 被两个视图共用 —— 变动日历给的是「月历大格子」
 * （min-height 62px / padding / 边框 / 数字左对齐），变动浏览器用的是简易方格，
 * 后者被前者覆盖 → 无变动的日子也带框线与灰底、整片像表格，每格还被撑到 62px 高。
 */
describe("BH-18 按日简易月历格子不再被大格子样式污染", () => {
	it("格子高度回到正方形（min-height: 0），不再被撑到 62px", () => {
		expect(/\.vc-day-calendar \.vc-cal-cell\s*\{[^}]*min-height:\s*0/.test(css)).toBe(
			true,
		);
	});

	it("无变动的格子去掉表格框线与灰底", () => {
		expect(
			/\.vc-day-calendar \.vc-cal-cell\.off\s*\{[^}]*border:\s*none/.test(css),
		).toBe(true);
		expect(
			/\.vc-day-calendar \.vc-cal-cell\.off\s*\{[^}]*background:\s*transparent/.test(
				css,
			),
		).toBe(true);
	});

	it("数字回到居中（不再被大格子的 flex-start 覆盖）", () => {
		expect(
			/\.vc-day-calendar \.vc-cal-cell\s*\{[^}]*align-items:\s*center/.test(css),
		).toBe(true);
	});
});
