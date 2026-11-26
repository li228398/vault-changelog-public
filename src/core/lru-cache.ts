/** 简易 LRU 缓存：超过上限时淘汰「最久未访问」的项（按访问顺序，而非插入顺序）。
 *  用于时间旅行等「单会话内多文件结果」场景，避免长会话 / 大库下无上限累积。 */
export class LruCache<K, V> {
	private map = new Map<K, V>();

	constructor(private readonly limit: number) {}

	get size(): number {
		return this.map.size;
	}

	has(key: K): boolean {
		return this.map.has(key);
	}

	get(key: K): V | undefined {
		const v = this.map.get(key);
		if (v === undefined) return undefined;
		// 访问即移到末尾（最新位置）→ 实现 LRU 而非 FIFO
		this.map.delete(key);
		this.map.set(key, v);
		return v;
	}

	set(key: K, value: V): void {
		if (this.map.has(key)) this.map.delete(key);
		this.map.set(key, value);
		if (this.map.size > this.limit) {
			// Map 迭代顺序 = 插入顺序，第一个即最久未访问
			const oldest = this.map.keys().next().value;
			if (oldest !== undefined) this.map.delete(oldest);
		}
	}

	delete(key: K): boolean {
		return this.map.delete(key);
	}

	clear(): void {
		this.map.clear();
	}
}
