/**
 * 「库内概况」落盘缓存：失效签名与解析契约
 * ------------------------------------------------------------------
 * 这个缓存的**唯一价值**是「重启后第一次也秒开」，而它的**唯一风险**是
 * 「库变了却还在用上次的结果」。所以这里断言的重点是失效面：
 *   · 编辑任何一篇（mtime 变）、增删一篇（数量变）、改体积（体积变）
 *     → 签名必须变；
 *   · 改判重口径（最小长度 / 双链是否参与 / 忽略清单）→ 签名必须变；
 *   · 忽略清单是**集合**语义，顺序不同不该让缓存白白失效。
 * 解析侧一律「不对劲就 null」，宁可重扫也不能显示过期结果。
 */
import {
	encodeVaultDupCache,
	parseVaultDupCache,
	trimVaultDupHits,
	VAULT_DUP_CACHE_MAX_HITS,
	VAULT_DUP_CACHE_VERSION,
	vaultDupCacheMatches,
	vaultDupSignature,
	type VaultDupCache,
} from "../core/doc-dup-cache";

const base = {
	files: [
		{ mtime: 1_700_000_000_000, size: 1200 },
		{ mtime: 1_700_000_100_000, size: 3400 },
	],
	minLength: 20,
	ignoreLinks: true,
	ignored: [] as string[],
};

describe("库内概况缓存 · 失效签名", () => {
	it("同输入同签名（可复用）", () => {
		expect(vaultDupSignature(base)).toBe(vaultDupSignature({ ...base, files: [...base.files] }));
	});

	it("任何一篇被编辑（mtime 变）→ 签名变", () => {
		const edited = base.files.map((f, i) => (i === 0 ? { ...f, mtime: f.mtime + 1 } : f));
		expect(vaultDupSignature({ ...base, files: edited })).not.toBe(vaultDupSignature(base));
	});

	it("旧文件被编辑也算（不是只看最新 mtime）", () => {
		// 第一份 mtime 较小（较旧），仍然必须让签名失效 —— 这正是「不取 max」的理由
		const edited = [{ ...base.files[0], mtime: base.files[0].mtime + 5_000 }, base.files[1]];
		expect(edited[0].mtime).toBeLessThan(edited[1].mtime);
		expect(vaultDupSignature({ ...base, files: edited })).not.toBe(vaultDupSignature(base));
	});

	it("新增 / 删除一篇 → 签名变", () => {
		expect(vaultDupSignature({ ...base, files: [...base.files, { mtime: 1, size: 1 }] })).not.toBe(
			vaultDupSignature(base),
		);
		expect(vaultDupSignature({ ...base, files: [base.files[0]] })).not.toBe(vaultDupSignature(base));
	});

	it("体积变化（mtime 没变）→ 签名变", () => {
		const resized = base.files.map((f, i) => (i === 1 ? { ...f, size: f.size + 1 } : f));
		expect(vaultDupSignature({ ...base, files: resized })).not.toBe(vaultDupSignature(base));
	});

	it("改判重口径（最小长度 / 双链 / 忽略清单）→ 签名变", () => {
		expect(vaultDupSignature({ ...base, minLength: 40 })).not.toBe(vaultDupSignature(base));
		expect(vaultDupSignature({ ...base, ignoreLinks: false })).not.toBe(vaultDupSignature(base));
		expect(vaultDupSignature({ ...base, ignored: ["abc"] })).not.toBe(vaultDupSignature(base));
		expect(vaultDupSignature({ ...base, ignored: ["abc", "def"] })).not.toBe(
			vaultDupSignature({ ...base, ignored: ["abc"] }),
		);
	});

	it("忽略清单是集合语义：顺序不同不算变化", () => {
		expect(vaultDupSignature({ ...base, ignored: ["b", "a"] })).toBe(
			vaultDupSignature({ ...base, ignored: ["a", "b"] }),
		);
	});

	it("空库也给稳定签名（不会与「一篇都没删过」混淆）", () => {
		const empty = vaultDupSignature({ ...base, files: [] });
		expect(empty).toBe(vaultDupSignature({ ...base, files: [] }));
		expect(empty).not.toBe(vaultDupSignature(base));
	});
});

describe("库内概况缓存 · 落盘与解析", () => {
	const cache: VaultDupCache = {
		version: VAULT_DUP_CACHE_VERSION,
		sig: "sig-1",
		total: 800,
		hits: [{ path: "物理/开普勒.md", groups: 2, occ: 3 }],
	};

	it("编码 → 解析：条目与签名原样回来", () => {
		const back = parseVaultDupCache(encodeVaultDupCache(cache));
		expect(back).toEqual(cache);
	});

	it("版本不符 / 空 / 坏 JSON / 结构缺项 → 一律 null（调用方退回全量扫描）", () => {
		expect(parseVaultDupCache(null)).toBeNull();
		expect(parseVaultDupCache("")).toBeNull();
		expect(parseVaultDupCache("{ 不是 json")).toBeNull();
		expect(parseVaultDupCache(JSON.stringify({ ...cache, version: 99 }))).toBeNull();
		expect(parseVaultDupCache(JSON.stringify({ ...cache, sig: "" }))).toBeNull();
		expect(parseVaultDupCache(JSON.stringify({ ...cache, total: "800" }))).toBeNull();
		expect(parseVaultDupCache(JSON.stringify({ ...cache, hits: "x" }))).toBeNull();
	});

	it("坏条目被丢掉，好条目保留（不因一条坏数据整份作废）", () => {
		const raw = JSON.stringify({
			...cache,
			hits: [{ path: "a.md", groups: 1, occ: 1 }, { groups: 2 }, null, { path: "", groups: 1, occ: 1 }],
		});
		expect(parseVaultDupCache(raw)?.hits).toEqual([{ path: "a.md", groups: 1, occ: 1 }]);
	});

	it("匹配判定：签名一致才算命中", () => {
		expect(vaultDupCacheMatches(cache, "sig-1")).toBe(true);
		expect(vaultDupCacheMatches(cache, "sig-2")).toBe(false);
		expect(vaultDupCacheMatches(null, "sig-1")).toBe(false);
	});

	it("命中篇目上限：超出按「组数 → 处数」保留最严重的那些", () => {
		const many = Array.from({ length: VAULT_DUP_CACHE_MAX_HITS + 10 }, (_, i) => ({
			path: `f${i}.md`,
			groups: i,
			occ: 1,
		}));
		const kept = trimVaultDupHits(many);
		expect(kept).toHaveLength(VAULT_DUP_CACHE_MAX_HITS);
		expect(kept[0].groups).toBe(VAULT_DUP_CACHE_MAX_HITS + 9); // 组数最多的留下
		expect(trimVaultDupHits([{ path: "a.md", groups: 1, occ: 1 }])).toHaveLength(1);
	});
});
