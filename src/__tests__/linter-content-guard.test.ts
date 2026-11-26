/**
 * 排版整理 · 内容丢失安全闸（2026-10-24 数据事故的回归测试）
 * ------------------------------------------------------------------
 * 事故回放：一篇 546 行清单被写成 34 行。规则引擎（lintText）经实测不会截断，
 * 根因在写入路径读到半截内容就整篇写回。本测试锁死两条铁律：
 *   ① 排版整理结果绝不可能减少「非空行数」；
 *   ② 篇幅缩减超 30% 一律按异常拦截。
 */
import { looksLikeContentLoss } from "../commands/linter";
import { lintText } from "../core/linter";

const MTIME = new Date("2026-10-24T15:10:00").getTime();
const DEFAULT_RULES = {
	writeModified: true,
	writeCreated: true,
	propName: "修改",
	createdPropName: "创建",
	dateFormat: "minute" as const,
	blankAfterFrontmatter: true,
	blankBeforeHeading: true,
	blankAfterHeading: true,
	collapseBlankLines: true,
	trailingNewline: true,
	trimTrailingSpaces: true,
	collapseSpaces: true,
};

describe("内容丢失安全闸 · looksLikeContentLoss", () => {
	it("非空行数变少 → 判定丢失（半截内容写回的铁证）", () => {
		const full = Array.from({ length: 100 }, (_, i) => `第 ${i} 行内容`).join("\n");
		const half = full.split("\n").slice(0, 34).join("\n");
		expect(looksLikeContentLoss(full, half)).toBe(true);
	});

	it("排版整理的正常结果（非空行数不减）→ 放行", () => {
		const raw = "---\ntitle: A\n---\n\n\n\n# 标题\n正文  ";
		const r = lintText(raw, MTIME, DEFAULT_RULES);
		// 整理会压掉多余空行、修行尾空格、加文末换行，但非空行数只增不减
		expect(looksLikeContentLoss(raw, r.next)).toBe(false);
	});

	it("空参数不误判", () => {
		expect(looksLikeContentLoss("", "abc")).toBe(false);
		expect(looksLikeContentLoss("abc", "")).toBe(false);
	});

	it("篇幅缩减超 30%（病态多空行文件）→ 拦截", () => {
		const full = "x\n" + "\n".repeat(1000);
		const collapsed = "x\n";
		expect(looksLikeContentLoss(full, collapsed)).toBe(true);
	});
});

describe("lintText 不会截断内容（回归）", () => {
	it("547 行长文整理后非空行数不减、内容不丢", () => {
		const lines = ["# 标题"];
		for (let i = 0; i < 546; i++) lines.push(`第 ${i} 段正文，含中文与标点。`);
		const raw = lines.join("\n\n");
		const r = lintText(raw, MTIME, DEFAULT_RULES);
		const nonEmpty = (s: string) => s.split("\n").filter((l) => l.trim() !== "").length;
		expect(nonEmpty(r.next)).toBeGreaterThanOrEqual(nonEmpty(raw));
		expect(r.next).toContain("第 545 段正文，含中文与标点。");
		expect(r.next).toContain("# 标题");
		// 无 frontmatter 的文件会被补上属性块（符合预期），但正文一行不丢
		expect(r.next).toContain("第 0 段正文，含中文与标点。");
	});
});
