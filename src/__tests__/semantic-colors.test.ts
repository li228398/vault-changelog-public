// V9（2026-10-15）：锁定「语义色唯一源」这条约定，防止回退。
//
// 为什么值得一条测试：这轮修复的 bug 是「同一个『修改』概念，一处用沉积黄、一处用删除红」——
// 纯色值问题，肉眼在代码审查里极易漏过，只有在被断言锁住后才会在下次改动时报错。

import { SEMANTIC_COLOR } from "../ui/semantic-colors";

describe("语义色：唯一源", () => {
	test("增 / 变 / 减 / 净 各有独立变量，且修改不被写成删除色", () => {
		expect(SEMANTIC_COLOR.added).toBe("var(--vc-moss)");
		expect(SEMANTIC_COLOR.modified).toBe("var(--vc-sediment)");
		expect(SEMANTIC_COLOR.deleted).toBe("var(--vc-clay)");
		expect(SEMANTIC_COLOR.net).toBe("var(--vc-amber)");
	});

	test("四个语义槽互不相同（核心断言：改与删必须是两个色）", () => {
		const values = Object.values(SEMANTIC_COLOR);
		expect(new Set(values).size).toBe(values.length);
		expect(SEMANTIC_COLOR.modified).not.toBe(SEMANTIC_COLOR.deleted);
	});

	test("写法统一：都是 var(--vc-*) 形式，没有裸色值", () => {
		for (const v of Object.values(SEMANTIC_COLOR)) {
			expect(v).toMatch(/^var\(--vc-[a-z-]+\)$/);
		}
	});
});
