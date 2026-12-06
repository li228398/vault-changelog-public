// 机器审查 P0 第二批（2026-11-14）回归护栏：双滚动 / 年度卡口径 / 设置 tab / 加宽死规则。
import * as fs from "fs";
import * as path from "path";
import { readEventDate } from "../views/bookshelf-view";

const ROOT = path.join(__dirname, "..");
// 源码是 CRLF，护栏断言一律先归一，避免跨行子串被 \r 打断。
const read = (rel: string): string =>
	fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const css = read("styles.css");

describe("P0-2 模态只留一个滚动体", () => {
	it("ModalShell 外层关滚动，唯一滚动落在 .vc-shell-body", () => {
		const s = read("ui/modal-shell.ts");
		expect(s).toContain('contentEl.style.setProperty("overflow", "hidden")');
		expect(s).toContain('body.style.setProperty("overflow-y", "auto")');
	});

	it("暂存区双栏关掉外层 body 滚动，左右两栏各自滚", () => {
		const s = read("ui/export-staging-modal.ts");
		expect(s).toContain('body.style.setProperty("overflow-y", "hidden")');
		expect(s).toContain('left.style.setProperty("overflow-y", "auto")');
		expect(s).toContain('right.style.setProperty("overflow-y", "auto")');
	});

	it("批量阅读状态模态外层关滚动", () => {
		// 2026-12-05 P3：该模态已收进 ModalShell，唯一滚动体（外层 overflow:hidden +
		// body overflow-y:auto）由外壳统一负责，不再自己搭壳。这里改为断言它确实走外壳。
		const src = read("ui/batch-reading-status-modal.ts");
		expect(src).toContain("extends ModalShell");
		expect(src).not.toContain('contentEl.style.setProperty("padding", "0")');
	});
});

describe("P0-5 已读年度卡与列表同源", () => {
	it("有已读日期时用它，不被 mtime 覆盖", () => {
		expect(
			readEventDate({ dates: { done: "2026-03-05" }, mtime: Date.parse("2026-11-01T12:00:00") }),
		).toBe("2026-03-05");
	});

	it("缺已读日期时回退 mtime，历史笔记不会从年度卡消失", () => {
		expect(readEventDate({ dates: {}, mtime: Date.parse("2026-03-05T12:00:00") })).toBe("2026-03-05");
	});

	it("两者都缺时返回空串，不凭空造日期", () => {
		expect(readEventDate({ dates: {} })).toBe("");
	});

	it("年度卡 / 事件流列表 / 每月已读三处都调同一个函数", () => {
		const s = read("views/bookshelf-view.ts");
		expect(s).toContain("readEventDate(b).startsWith(yearKey)");
		expect(s).toContain("const date = readEventDate(item)");
		expect(s).toContain("readEventDate(item).slice(0, 7)");
	});

	it("年度卡写明口径，避免与全库的「每月已读」被误读成同一个数", () => {
		expect(read("views/bookshelf-view.ts")).toContain(
			"顶部「每月已读」为全库口径",
		);
	});
});

describe("P0-7 设置 tab 窄屏不再折 5–6 行", () => {
	it("640px 断点内 tab 栏单行横向滚动、触摸目标 ≥40px", () => {
		const block = css.slice(css.lastIndexOf("@media (max-width: 640px)"));
		expect(block).toContain(".vc-set-tabs");
		expect(block).toContain("flex-wrap: nowrap");
		expect(block).toContain("overflow-x: auto");
		expect(block).toContain("min-height: 40px");
	});

	it("切 tab 记住当前分区，并把激活项滚进视野", () => {
		const s = read("settings.ts");
		expect(s).toContain("this.preferredTab = t.key");
		expect(s).toContain('btn.scrollIntoView({ block: "nearest", inline: "nearest" })');
	});
});

describe("P0-8 .vc-modal-wide 加宽规则不再是死规则", () => {
	it("选择器命中挂在 .modal 元素上的 class", () => {
		expect(css).toContain(".modal.vc-modal-wide.vc-error-log-modal");
		expect(css).not.toContain(".vc-modal-wide .modal {");
	});

	it("只有错误日志面板挂专属类，其它模态宽度不受影响", () => {
		expect(read("ui/error-log-panel.ts")).toContain('addClass("vc-error-log-modal")');
	});
});
