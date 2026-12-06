/**
 * UI 审查交接包 T5 S3 去噪音护栏（2026-11-28）。
 * 书架入口文案去 emoji，状态语气与命令面板 emoji 保留（不在本次范围）。
 */
import * as fs from "fs";
import * as path from "path";

const code = fs.readFileSync(
	path.join(__dirname, "..", "views", "bookshelf-view.ts"), "utf8");

describe("T5 S3 书架入口文案去 emoji", () => {
	test("四个入口去 emoji 换中性文字", () => {
		expect(code).toContain('tagHead.textContent = "标签筛选"');
		expect(code).toContain('wordHead.textContent = "字数区间"');
		expect(code).toContain('"连续打卡 "');
		expect(code).toContain('"断签 "');
	});

	test("旧 emoji 入口文案已清除", () => {
		expect(code).not.toContain("🏷️ 标签筛选");
		expect(code).not.toContain("📏 字数区间");
		expect(code).not.toContain("🔥 连续打卡");
		expect(code).not.toContain("💤 连续中断");
	});

	test("卡片图标已线性化；状态语气 emoji 也已在 V6a 清除", () => {
		// 2026-11-30 口径变更：buildCard 通道 emoji → Lucide（原 11-28 刻意保留 📊 的决定作废）。
		expect(code).toContain('icon: "bar-chart-3"');
		expect(code).not.toContain('icon: "📊"');
		// 2026-12-05 V6a：语气 emoji（✅ / 🎉 / 📖 / 📁）一并清掉——用户口径是「UI 里不要 emoji，要彩色线性图标」。
		expect(code).not.toContain("已达标 ✅");
		expect(code).not.toContain("📁 仓库根目录（散落笔记）");
	});
});
