// 批次 B（VC-01 / 15 / 19 / 26 / 30）回归护栏，2026-11-12。
import * as fs from "fs";
import * as path from "path";
import { formatPicked } from "../core/staging-selection";

const ROOT = path.join(__dirname, "..");
// 源码是 CRLF，护栏断言一律先归一，避免跨行子串被 \r 打断。
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const css = read("styles.css");
const menu = read("ui/function-menu-modal.ts");
const outline = read("views/outline-by-date-view.ts");
const staging = read("views/staging-view.ts");
// 复刻 fmtCount 的「两位小数 + 去尾零」口径，不引入 obsidian 依赖。
const compact = (n: number): string =>
	n >= 10000 ? `${(n / 10000).toFixed(2).replace(/\.?0+$/, "")}w` : String(n);

describe("VC-30 暂存区概览卡数字缩写", () => {
	it("小数值保持 picked/total 原样", () => {
		expect(formatPicked(220, 520, compact)).toBe("220/520");
	});

	it("大数值走缩写，不再撑破 92px 卡片", () => {
		expect(formatPicked(685910, 700000, compact)).toBe("68.59w/70w");
	});

	it("空列表显示破折号", () => {
		expect(formatPicked(0, 0, compact)).toBe("—");
	});

	it("净字数卡用 fmtCount，字号随视口收放", () => {
		expect(staging).toContain("fmtCount(net)");
		expect(staging).toContain("clamp(14px, 4vw, 18px)");
		// 2026-11-13：分母口径修正为「可导出项」（排除已删除）后，调用点收敛为 pickedStat，
		// 缩写器仍由 fmtCount 注入 —— 契约不变，断言跟着改口径。
		expect(staging).toContain("pickedStat(this.items, this.selected, fmtCount)");
	});
});

describe("VC-01 功能菜单星标按钮定形", () => {
	const pinBlock = menu.slice(menu.indexOf("const pin = row.createEl"), menu.indexOf("return row;"));

	it("JS 改用 CSS 类，星标块里不再内联 padding", () => {
		expect(pinBlock).toContain('pin.className = "vc-fm-pin"');
		expect(pinBlock).not.toContain('setProperty("padding"');
	});

	it("CSS 宽高同源，桌面 32 / 移动端 40", () => {
		expect(css).toMatch(/\.vc-fm-pin\s*\{[^}]*width: 32px !important[^}]*height: 32px !important/s);
		expect(css).toMatch(/\.vc-fm-pin\s*\{[^}]*width: 40px !important[^}]*height: 40px !important/s);
	});
});

describe("VC-15 标签树安全区落到内层滚动体", () => {
	it("根容器清掉 padding-bottom，滚动体接手安全区", () => {
		expect(css).toMatch(/\.vc-tag-tree\s*\{\s*padding-bottom: 0 !important/s);
		expect(css).toContain("padding-bottom: calc(var(--vc-bottom-safe) + 16px) !important");
	});
});

describe("VC-19 跨文档大纲移动端字号", () => {
	it("条目正文与字数按端分流（内联 !important，CSS 压不过）", () => {
		// 2026-11-29 用户反馈字体偏小：桌面 12→13px；2026-12-07 手机 14→15 落回五档字阶。
		expect(outline).toContain('isMobile() ? "15px" : "13px"');
		expect(outline).toContain('isMobile() ? "12px" : "11px"');
		expect(outline).toContain('from "../ui/responsive"');
	});
});

// 批次 B 的 VC-26 方案（窄屏压扁格子）已由批次 C 整批撤回：
// 用户 2026-11-12 真机三图确认那是回归而非优化，护栏迁至 vc-batch-c.test.ts。
