/**
 * Frontmatter 体检与修复 · 纯函数契约
 * ------------------------------------------------------------------
 * 样本全部取自真实受损笔记（库里上千篇同一形状）：
 *   ---
 *   {}
 *   创建: 四月 22日 2024, 10:37:52 上午，星期一
 *   ---
 * 铁律：只改该改的——`{}` 根节点行删掉、本地化日期规范化，
 * 其它键、缩进结构、顺序、换行风格一律保持；健康文件必须零改动且幂等。
 */

import {
	frontmatterBlock,
	formatStamp,
	parseLocalizedDateMs,
	repairFrontmatterText,
} from "../core/frontmatter-repair";

const parts = (ms: number) => {
	const d = new Date(ms);
	return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()];
};

const SAMPLE = [
	"---",
	"{}",
	"创建: 四月 22日 2024, 10:37:52 上午，星期一",
	"更新: 七月 31日 2024, 11:37:08 晚上，星期三",
	"---",
	"",
	"# 君主性恶论",
	"正文",
].join("\n");

describe("Frontmatter 修复 · 本地化日期解析", () => {
	it("中文月份 + 时段 + 星期（真实样本）", () => {
		expect(parts(parseLocalizedDateMs("四月 22日 2024, 10:37:52 上午，星期一")!)).toEqual([
			2024, 4, 22, 10, 37, 52,
		]);
	});

	it("晚上 / 下午 = 24 小时制 +12", () => {
		expect(parts(parseLocalizedDateMs("七月 31日 2024, 11:37:08 晚上，星期三")!)).toEqual([
			2024, 7, 31, 23, 37, 8,
		]);
		expect(new Date(parseLocalizedDateMs("四月 1日 2024, 1:05:06 下午")!).getHours()).toBe(13);
	});

	it("早上 / 凌晨 的 12 点归零", () => {
		expect(new Date(parseLocalizedDateMs("三月 11日 2026, 7:38:01 早上，星期三")!).getHours()).toBe(7);
		expect(new Date(parseLocalizedDateMs("三月 11日 2026, 12:00:00 凌晨")!).getHours()).toBe(0);
	});

	it("十二月的歧义：十二 ≠ 二", () => {
		const d = new Date(parseLocalizedDateMs("十二月 1日 2025, 1:00:00 下午")!);
		expect([d.getMonth() + 1, d.getHours()]).toEqual([12, 13]);
	});

	it("秒与星期可缺省；中英文逗号都接受", () => {
		expect(parseLocalizedDateMs("五月 3日 2026, 9:35 上午")).not.toBeNull();
		expect(parseLocalizedDateMs("五月 3日 2026，9:35:00 上午，星期日")).not.toBeNull();
	});

	it("不是这种形状 → null（绝不能误伤正常值）", () => {
		expect(parseLocalizedDateMs("2024-04-22")).toBeNull();
		expect(parseLocalizedDateMs("2024-04-22T10:37:52")).toBeNull();
		expect(parseLocalizedDateMs("在读取")).toBeNull();
		expect(parseLocalizedDateMs("[a, b]")).toBeNull();
		expect(parseLocalizedDateMs("")).toBeNull();
	});
});

describe("Frontmatter 修复 · 三种书写格式", () => {
	const ms = parseLocalizedDateMs("四月 22日 2024, 10:37:52 上午")!;
	it("datetime 默认", () => {
		expect(formatStamp(ms)).toBe("2024-04-22 10:37:52");
		expect(formatStamp(ms, "datetime")).toBe("2024-04-22 10:37:52");
	});
	it("date / iso", () => {
		expect(formatStamp(ms, "date")).toBe("2024-04-22");
		expect(formatStamp(ms, "iso")).toBe("2024-04-22T10:37:52");
	});
});

describe("Frontmatter 修复 · 文本重写", () => {
	it("删掉 {} 行 + 规范化日期（真实样本），正文不动", () => {
		const r = repairFrontmatterText(SAMPLE);
		expect(r.changed).toBe(true);
		expect(r.droppedEmptyRoot).toBe(1);
		expect(r.dates.map((d) => d.key)).toEqual(["创建", "更新"]);
		expect(r.next).toContain("创建: 2024-04-22 10:37:52");
		expect(r.next).toContain("更新: 2024-07-31 23:37:08");
		expect(r.next).not.toContain("{}");
		expect(r.next).toContain("# 君主性恶论\n正文");
	});

	it("只剩 {} 的块：整块删掉，不留空 ---/---", () => {
		const r = repairFrontmatterText("---\n{}\n---\n\n**关键词：**社会主义\n");
		expect(r.changed).toBe(true);
		expect(r.next).not.toContain("---");
		expect(r.next.trimStart().startsWith("**关键词：**")).toBe(true);
	});

	it("格式可切换", () => {
		expect(repairFrontmatterText(SAMPLE, "date").next).toContain("创建: 2024-04-22");
		expect(repairFrontmatterText(SAMPLE, "iso").next).toContain("创建: 2024-04-22T10:37:52");
	});

	it("保留其它键 / 缩进结构 / 顺序", () => {
		const raw = [
			"---",
			"{}",
			"阅读状态: 在读",
			"创建: 四月 1日 2024, 1:05:06 下午",
			"标签:",
			"  - a",
			"  - b",
			"---",
			"X",
		].join("\n");
		const r = repairFrontmatterText(raw);
		expect(r.next).toContain("阅读状态: 在读");
		expect(r.next).toContain("创建: 2024-04-01 13:05:06");
		expect(r.next).toContain("标签:\n  - a\n  - b");
		// 顺序不变：阅读状态在创建之前
		expect(r.next.indexOf("阅读状态")).toBeLessThan(r.next.indexOf("创建:"));
	});

	it("CRLF 换行风格保持", () => {
		const r = repairFrontmatterText("---\r\n{}\r\n创建: 四月 1日 2024, 1:05:06 下午\r\n---\r\nX");
		expect(r.next).toContain("\r\n创建: 2024-04-01 13:05:06");
	});

	it("健康文件零改动，且修复后幂等", () => {
		expect(repairFrontmatterText("---\n创建: 2024-04-22\ntags: [a, b]\n---\n正文").changed).toBe(false);
		expect(repairFrontmatterText("# 标题\n正文").changed).toBe(false);
		const once = repairFrontmatterText(SAMPLE).next;
		const twice = repairFrontmatterText(once);
		expect(twice.changed).toBe(false);
		expect(twice.next).toBe(once);
	});

	it("frontmatterBlock 抽取块原文（备份用）", () => {
		expect(frontmatterBlock(SAMPLE)).toContain("{}");
		expect(frontmatterBlock(SAMPLE)).toContain("四月 22日 2024");
		expect(frontmatterBlock("# 无属性")).toBe("");
	});
});
