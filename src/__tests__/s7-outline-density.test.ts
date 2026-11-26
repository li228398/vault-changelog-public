/**
 * S7 · 跨文档大纲「密度」护栏（2026-10-29，BH-43 / BH-44 / BX-20 / BX-21 / BX-22）
 *
 * 用户验收原话：「行高偏大（28 条约 1700px → 900px）」「H2/H3 无缩进层级」
 * 「顶部纯图标没有语义」「底部空白浪费」。
 *
 * 真渲染实测（400px 侧栏，深色）：
 *  · 条目 `.vc-obd-item` **44px → 33px**（长标题从折 2–3 行改成单行省略）
 *  · 组头 `.vc-obd-group-head` **86.8px → 36px**（两行/三行 → 单行）
 *  · 28 条 + 2 组头：约 1400px → 约 996px
 *  · 缩进 12px/级 → **16px/级**（H1=6 / H2=22 / H3=38，窄栏里才看得出层级）
 *  · 手机顶部三个按钮**保留文字标签**（原来 `display:none` 只剩图标）
 *
 * 两个真因都是「非显然」的，容易被后来的改动无意改回去：
 *  ① 行高不是 padding 大，而是**标题不截断**（`pre-wrap` 换行）；
 *  ② 行高还有一半来自 **Obsidian 给原生 button 写死的 30px**（`↗` 跳转按钮）。
 */
import * as fs from "fs";
import * as path from "path";

const SRC = fs.readFileSync(path.join(__dirname, "../views/outline-by-date-view.ts"), "utf8");
const CSS = fs.readFileSync(path.join(__dirname, "../styles.css"), "utf8");

describe("2026-11-25：条目标题最多两行（取代 BX-22 的单行省略）", () => {
	it("标题不再内联 nowrap/ellipsis；两行 clamp 由 CSS 接管，全文仍进 title", () => {
		// 用户手机实测：单行省略会把长条目裁掉并撑出横向滚动条；两行 clamp 更可读。
		expect(SRC).toMatch(/whiteSpace: "normal"/);
		expect(SRC).not.toMatch(/whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis"/);
		expect(CSS).toMatch(/\.vc-obd-item-title \{[^}]*-webkit-line-clamp: 2/);
		expect(CSS).toMatch(/\.vc-obd-item \{[^}]*overflow-x: hidden/);
		expect(SRC).toMatch(/note\.title =\s*\n?\s*\(ev\.note \?\? "（空条目）"\)/);
	});

	it("行内 ↗ 按钮是**宽高一起写死的方形**（防 Obsidian 的 30px 默认 height，也防手机 40px 触摸规则撑成竖条）", () => {
		// 2026-10-31：原来只锁 height，手机上被「触摸目标 ≥40px」撑成 23×40 竖条。
		// 现在宽高同源 —— 谁再动高度，宽度也跟着变，不会再变竖。
		expect(CSS).toMatch(/\.vc-obd-item-jump \{[^}]*width: 22px/);
		expect(CSS).toMatch(/\.vc-obd-item-jump \{[^}]*height: 22px/);
		expect(CSS).toMatch(/\.vc-obd-item-jump \{[^}]*min-height: 22px/);
		// 手机放大成 28×28（用户 2026-10-31 拍板）
		expect(CSS).toMatch(
			/@media \(max-width: 640px\), \(pointer: coarse\) \{[\s\S]*?\.vc-obd-item-jump \{[^}]*width: 28px/,
		);
	});
});

describe("组头：单行（原来两行 + ＋ 换行 = 86.8px）", () => {
	it("组头 flex-wrap 是 nowrap", () => {
		expect(SRC).toMatch(/flexWrap: "nowrap"/);
		expect(SRC).not.toMatch(/flexWrap: "wrap"/);
	});

	it("文档名占剩余宽度并单行省略，不再 100% 独占一行", () => {
		expect(SRC).toMatch(/flex: "1 1 auto",\s*\n\s*minWidth: "0",\s*\n\s*whiteSpace: "nowrap"/);
		expect(SRC).not.toMatch(/flex: "1 1 100%"/);
	});

	it("完整路径写进 title（截断后仍能看到全名）", () => {
		expect(SRC).toMatch(/name\.title = file/);
	});
});

describe("BH-44 底部留白有解释", () => {
	it("列表末尾有「共 N 条大纲 · 已到末尾」", () => {
		expect(SRC).toMatch(/vc-obd-end/);
		expect(SRC).toMatch(/已到末尾/);
		expect(CSS).toMatch(/\.vc-obd-end \{/);
	});
});

describe("BX-21 层级缩进 16px/级", () => {
	it("缩进步长是 16（不是看不出来的 12）", () => {
		expect(SRC).toMatch(/Math\.min\(lvRaw - 1, 3\) \* 16/);
	});
});

describe("BX-20 手机顶部按钮保留文字", () => {
	it("不再用 display:none 隐藏 label", () => {
		expect(CSS).not.toMatch(/body\.is-mobile \.vc-outline-by-date-view \.vc-obd-btn-label \{\s*display: none/);
	});

	it("手机 label 显示且不换行", () => {
		expect(CSS).toMatch(/body\.is-mobile \.vc-outline-by-date-view \.vc-obd-btn-label \{[^}]*display: inline/);
		expect(CSS).toMatch(/body\.is-mobile \.vc-outline-by-date-view \.vc-obd-btn-label \{[^}]*white-space: nowrap/);
	});
});

/**
 * BX-27 统一视图头部（2026-10-30）：一行 = 概要 + 直给 + ⋯。
 *
 * 真渲染实测 360px 侧栏：旧两行 70px → 新一行 30px。护栏锁三件事，
 * 都是"改着改着就会退回去"的地方：
 *  ① `.vc-vh` 一旦允许 `flex-wrap: wrap`，360px 下必然回到两行（病根复发）；
 *  ② `button` 不写死 `height`，会吃 Obsidian 的 30px 基线把整行顶高（组头 86.8px 的同款血案）；
 *  ③ 概要漏掉 ellipsis 三件套任一件 → 长文案换行，头部又变两行。
 */
describe("BX-27 统一头部：只有一行、不会自己长高", () => {
	it(".vc-vh 不换行、高度只有一档 30px", () => {
		expect(CSS).toMatch(/\.vc-vh \{[^}]*flex-wrap: nowrap/);
		expect(CSS).toMatch(/\.vc-vh \{[^}]*min-height: 30px/);
	});

	it("按钮高度写死 24px（防 Obsidian 的 button 30px 基线撑高整行）", () => {
		expect(CSS).toMatch(/\.vc-vh-btn \{[^}]*height: 24px/);
		expect(CSS).toMatch(/\.vc-vh-btn \{[^}]*min-height: 24px/);
	});

	it("概要单行省略三件套齐全（漏一件就换行）", () => {
		expect(CSS).toMatch(/\.vc-vh-sum \{[^}]*overflow: hidden/);
		expect(CSS).toMatch(/\.vc-vh-sum \{[^}]*white-space: nowrap/);
		expect(CSS).toMatch(/\.vc-vh-sum \{[^}]*text-overflow: ellipsis/);
	});
});
