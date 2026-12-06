import * as fs from "fs";
import * as path from "path";

/**
 * VC-R2-A 护栏：今日行动清单两颗出口（去做 / 稍后）与阻塞块视觉规范。
 */
const viewSrc = fs.readFileSync(path.join(__dirname, "..", "ui", "hub-overview.ts"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "..", "..", "styles.css"), "utf8");

describe("VC-R2-A 中枢行动清单", () => {
	it("每行都有「去做 / 稍后」，稍后写按天 localStorage 并当天过滤", () => {
		expect(viewSrc).toContain('text: "去做"');
		expect(viewSrc).toContain('text: "稍后"');
		expect(viewSrc).toContain("snoozeStorageKey(dateKey(new Date()))");
		expect(viewSrc).toContain("filterSnoozedItems(buildActionItems(lane), snoozed)");
		expect(viewSrc).toContain("window.localStorage.setItem(snoozeKey");
	});

	it("阻塞项独立成块，为 0 时整块不渲染", () => {
		expect(viewSrc).toContain("const renderBlockers = () => {");
		expect(viewSrc).toContain("if (blockers <= 0) return;");
		expect(viewSrc).toContain('row("逾期阅读", lane.vault.overdueReading)');
		expect(viewSrc).toContain('row("逾期待办", lane.vault.overdueTodo ?? 0)');
		expect(viewSrc).toContain('row("待复习到期", lane.highlight.dueReview)');
	});

	it("阻塞数字用 error 色，卡片不用红底", () => {
		const blockCard = css.match(/\.vc-hub-blockers\s*\{[^}]*\}/)?.[0] ?? "";
		expect(blockCard).toContain("background: var(--background-primary)");
		expect(css).toMatch(/\.vc-hub-blockers-v\s*\{[^}]*color:\s*var\(--text-error\)/);
	});
});
