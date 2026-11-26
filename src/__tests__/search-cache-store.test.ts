/**
 * 搜索内容缓存落盘（2026-10-22 改 gzip）的护栏。
 *
 * 为什么值得单独测：
 *  ① 体积真正的省在哪里（明文 JSON → gzip），别再退回明文；
 *  ② 老库升级时 `content.json`（明文，实测 22.8MB）必须能读进来并在下一次写入后删掉，
 *     否则用户明明"优化了"磁盘还占着两份；
 *  ③ 缓存坏了只能当"没有缓存"，绝不能抛错把搜索弄挂。
 */
import { gzip } from "pako";
import {
	loadSearchCache,
	saveSearchCache,
	clearSearchCache,
	searchCacheSizeBytes,
} from "../core/search-cache-store";

/** 内存版 adapter：支持二进制读写 + stat（缓存存储用到的全部能力）。 */
function memAdapter() {
	const files = new Map<string, Uint8Array>();
	const enc = new TextEncoder();
	const put = (p: string, data: Uint8Array | string) => {
		files.set(p, typeof data === "string" ? enc.encode(data) : new Uint8Array(data));
	};
	return {
		files,
		put,
		text: (p: string) => (files.has(p) ? new TextDecoder().decode(files.get(p)!) : null),
		exists: async (p: string) => files.has(p),
		mkdir: async () => {},
		remove: async (p: string) => {
			files.delete(p);
		},
		read: async (p: string) => new TextDecoder().decode(files.get(p) ?? new Uint8Array()),
		write: async (p: string, d: string) => put(p, d),
		writeBinary: async (p: string, d: ArrayBuffer) => put(p, new Uint8Array(d)),
		readBinary: async (p: string) => {
			const body = files.get(p);
			if (!body) throw new Error("ENOENT");
			return body.slice().buffer;
		},
		stat: async (p: string) => {
			const body = files.get(p);
			return body ? { size: body.byteLength, mtime: 0, ctime: 0, type: "file" } : null;
		},
	};
}

const DIR = ".repo-dashboard/search-cache";
const GZ = `${DIR}/content.json.gz`;
const LEGACY = `${DIR}/content.json`;

describe("search-cache-store · gzip 落盘（2026-10-22）", () => {
	it("写出去的是 gzip，且明显小于明文 JSON；读回来一模一样", async () => {
		const adapter = memAdapter();
		const body = "重复的正文".repeat(2000); // 中文正文，压缩率高
		const files = { "a.md": [111, body] as [number, string] };
		expect(await saveSearchCache(adapter as never, files)).toBe(true);

		const raw = adapter.files.get(GZ)!;
		expect(raw[0]).toBe(0x1f); // gzip magic
		expect(raw[1]).toBe(0x8b);
		expect(raw.byteLength).toBeLessThan(JSON.stringify(body).length / 2);

		const back = await loadSearchCache(adapter as never);
		expect(back["a.md"]).toEqual([111, body]);
	});

	it("老库升级：能读旧的明文 content.json；下一次写入后旧文件被删掉", async () => {
		const adapter = memAdapter();
		adapter.put(LEGACY, JSON.stringify({ v: 1, files: { "x.md": [1, "旧缓存内容"] } }));

		const first = await loadSearchCache(adapter as never);
		expect(first["x.md"]).toEqual([1, "旧缓存内容"]);

		await saveSearchCache(adapter as never, first);
		expect(adapter.files.has(LEGACY)).toBe(false); // 迁移完就把 22MB 明文删了
		expect((await loadSearchCache(adapter as never))["x.md"]).toEqual([1, "旧缓存内容"]);
	});

	it("缓存损坏 / 版本不符 → 当作没有缓存，不抛错", async () => {
		const adapter = memAdapter();
		adapter.put(GZ, new Uint8Array([0x1f, 0x8b, 1, 2, 3])); // 假 gzip
		expect(await loadSearchCache(adapter as never)).toEqual({});

		adapter.put(GZ, gzip(JSON.stringify({ v: 99, files: { "a.md": [1, "x"] } })));
		expect(await loadSearchCache(adapter as never)).toEqual({});
	});

	it("体积统计把新旧两种文件都算上；清缓存两种都清", async () => {
		const adapter = memAdapter();
		adapter.put(LEGACY, JSON.stringify({ v: 1, files: {} }));
		adapter.put(GZ, new Uint8Array(10));
		expect(await searchCacheSizeBytes(adapter as never)).toBeGreaterThan(10);

		await clearSearchCache(adapter as never);
		expect(adapter.files.size).toBe(0);
		expect(await searchCacheSizeBytes(adapter as never)).toBe(0);
	});
});
