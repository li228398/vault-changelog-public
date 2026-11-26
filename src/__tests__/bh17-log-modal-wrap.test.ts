import * as fs from "fs";
import * as path from "path";

/**
 * BH-17 护栏（2026-10-29）：日志页按钮允许换行。
 *
 * 用户原始批注：「日志页面按钮允许换行，不要都塞进一行导致横向滚动」。
 *
 * 现场核验（360px 窄屏真渲染）：「每日变动日志」弹窗顶部
 * 「从 [日期] 至 [日期] [应用范围]」原本锁死一行，两个 date input（各约 150px）
 * 加文字与按钮总宽超过模态宽 →「应用范围」按钮被右侧裁掉，必须横向滚动才能点到。
 *
 * 契约：三行容器都必须 flex-wrap: wrap，日期输入可伸缩（min-width: 0）不再按内容硬撑。
 */
const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");

describe("BH-17 每日变动日志弹窗按钮允许换行", () => {
	it("日期范围行允许换行（应用范围不再被裁掉）", () => {
		expect(/\.vc-log-range\s*\{[^}]*flex-wrap:\s*wrap/.test(css)).toBe(true);
	});

	it("操作行允许换行", () => {
		expect(/\.vc-log-actions\s*\{[^}]*flex-wrap:\s*wrap/.test(css)).toBe(true);
	});

	it("标题行允许换行", () => {
		expect(/\.vc-log-header\s*\{[^}]*flex-wrap:\s*wrap/.test(css)).toBe(true);
	});

	it("日期输入可伸缩，不再按内容宽硬撑", () => {
		expect(/\.vc-log-date-input\s*\{[^}]*min-width:\s*0/.test(css)).toBe(true);
	});
});
