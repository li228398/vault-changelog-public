import * as fs from "fs";
import * as path from "path";

/**
 * VC-R0-A 护栏（2026-11-26）：看板不可见时不启动全库取数、离开时取消在跑的渲染链、关闭时释放缓存。
 * 纯源码断言即可锁住结构性约定，避免后续改动把守卫悄悄去掉。
 */
const viewSrc = fs.readFileSync(
	path.join(__dirname, "..", "views", "changelog-dashboard-view.ts"),
	"utf8",
);

describe("VC-R0-A 看板生命周期守卫", () => {
	it("提供 isShown 优先的可见性判断，不再只看 offsetParent", () => {
		expect(viewSrc).toContain("private isVisible(): boolean");
		expect(viewSrc).toContain('typeof el.isShown === "function"');
		expect(viewSrc).not.toContain("this.containerEl.offsetParent === null");
	});

	it("注册 active-leaf-change，离开时取消、回来时补渲染", () => {
		expect(viewSrc).toContain('on("active-leaf-change"');
		expect(viewSrc).toContain("this.renderSeq++");
		expect(viewSrc).toContain("this.scheduleRender(true)");
	});

	it("渲染序号在首个 await 之前分配，且每个重活 await 后都有短路", () => {
		const seqAt = viewSrc.indexOf("const seq = ++this.renderSeq;");
		const loadAt = viewSrc.indexOf("await loadMonth(");
		expect(seqAt).toBeGreaterThanOrEqual(0);
		expect(loadAt).toBeGreaterThan(seqAt);
		const guards = viewSrc.match(/if \(!this\.isCurrent\(seq\)\) return;/g) ?? [];
		expect(guards.length).toBeGreaterThanOrEqual(10);
	});

	it("分帧上屏同样受序号 + 关闭双重校验", () => {
		const guards = viewSrc.match(/if \(!this\.isCurrent\(seq\)\) return false;/g) ?? [];
		expect(guards.length).toBeGreaterThanOrEqual(4);
	});

	it("onClose 释放全库级缓存", () => {
		for (const line of [
			"this.hotColdPromise = null;",
			"this.monthAllCache = null;",
			"this.wordDataCache = null;",
			"this.dupCache = null;",
			"this.staleCacheBy.clear();",
			"this.lineageEdgesCache = null;",
		]) {
			expect(viewSrc).toContain(line);
		}
	});
});
