// 字数紧凑格式的口径契约。
// 这条规则是用户 2026-09-23 明确指定的（并给了 6367 → "6.36k" 的例子），
// 它是跨视图（书卡 / 读书日历）的公共口径，所以把边界锁死，避免后续被"顺手改成四舍五入"。
import { formatWordCount } from "../utils/format";

describe("formatWordCount：字数紧凑格式", () => {
	it("三位数以内精确展示", () => {
		expect(formatWordCount(0)).toBe("0");
		expect(formatWordCount(850)).toBe("850");
		expect(formatWordCount(999)).toBe("999");
	});

	it("超过三位数折算为 k，截断到小数点后两位并去掉尾零", () => {
		expect(formatWordCount(1000)).toBe("1k");
		expect(formatWordCount(1200)).toBe("1.2k");
		// 用户指定的样例：6367 → 6.36k（截断，而非四舍五入成 6.37k）
		expect(formatWordCount(6367)).toBe("6.36k");
		expect(formatWordCount(6399)).toBe("6.39k");
	});

	it("百万级折算为 M，避免出现 1000k", () => {
		expect(formatWordCount(1_000_000)).toBe("1M");
		expect(formatWordCount(1_234_567)).toBe("1.23M");
	});

	it("非法 / 非正输入返回 0，不产生 NaN", () => {
		expect(formatWordCount(-5)).toBe("0");
		expect(formatWordCount(NaN)).toBe("0");
		expect(formatWordCount(Infinity)).toBe("0");
	});
});
