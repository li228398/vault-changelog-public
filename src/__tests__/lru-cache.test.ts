import { LruCache } from "../core/lru-cache";

describe("LruCache", () => {
	it("基础 get/set/has/delete", () => {
		const c = new LruCache<string, number>(3);
		expect(c.size).toBe(0);
		c.set("a", 1);
		expect(c.get("a")).toBe(1);
		expect(c.has("a")).toBe(true);
		expect(c.size).toBe(1);
		expect(c.delete("a")).toBe(true);
		expect(c.has("a")).toBe(false);
	});

	it("超过上限时淘汰最久未访问（FIFO 退化）", () => {
		const c = new LruCache<string, number>(3);
		c.set("a", 1);
		c.set("b", 2);
		c.set("c", 3);
		c.set("d", 4); // 淘汰 a
		expect(c.has("a")).toBe(false);
		expect(c.get("b")).toBe(2);
		expect(c.get("c")).toBe(3);
		expect(c.get("d")).toBe(4);
		expect(c.size).toBe(3);
	});

	it("访问即刷新到最新，改变淘汰顺序", () => {
		const c = new LruCache<string, number>(3);
		c.set("a", 1);
		c.set("b", 2);
		c.set("c", 3);
		c.get("a"); // a 变最新
		c.set("d", 4); // 应淘汰 b（最久未访问）
		expect(c.has("b")).toBe(false);
		expect(c.has("a")).toBe(true);
		expect(c.has("c")).toBe(true);
		expect(c.has("d")).toBe(true);
	});

	it("更新已有 key 不算新增，且不触发淘汰", () => {
		const c = new LruCache<string, number>(2);
		c.set("a", 1);
		c.set("b", 2);
		c.set("a", 10); // 更新而非新增
		c.set("c", 3); // 淘汰 b（最久未访问，a 刚被访问/更新过）
		expect(c.get("a")).toBe(10);
		expect(c.has("b")).toBe(false);
		expect(c.has("c")).toBe(true);
		expect(c.size).toBe(2);
	});
});
