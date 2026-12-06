// 搜索内容缓存的**落盘**存储（2026-09-21 建，2026-10-22 改 gzip 压缩）
// ------------------------------------------------------------------
// 背景（实测）：用户真实库 1418 篇，首次检索 24.3s，其中 **读盘 24251ms / 匹配仅 64ms**
// → 瓶颈 100% 是"逐个读 1418 个小文件"，且提高并发也几乎无效（每文件固定开销）。
// 对策：把正文按 `path -> [mtime, content]` **一次性落盘**，之后只需
//   **顺序读一个大文件**（比上千次小随机读快一个数量级）+ 按 mtime **增量**补读变动文件。
//
// 体积（2026-10-22 用户提"缓存体积优化"）：纯 JSON 明文实测 **22.8MB**（测试库 251 篇就已 22.8MB，
// 真实库更大）。全文 JSON 里路径/字段/中文高度重复，gzip 能压掉 70% 左右 → 落盘改成 `.json.gz`。
// pako 本来就在依赖里（主包已打包），不新增依赖、不改搜索速度（解压 1418 篇约几十毫秒）。
// 旧明文文件会在下一次成功写入后自动删除（读到旧格式仍能正常用，不会丢缓存）。
//
// 安全：读写全部 try/catch；损坏/失败一律当作"无缓存"，不影响搜索功能。
import type { DataAdapter } from "obsidian";
import { gzip, ungzip } from "pako";
import { swallow } from './/swallow'

const CACHE_DIR = ".repo-dashboard/search-cache";
/** 新格式（gzip 压缩的 JSON）。 */
const CACHE_FILE = `${CACHE_DIR}/content.json.gz`;
/** 旧格式（明文 JSON，2026-10-22 前）：只读兼容 + 迁移后删除。 */
const LEGACY_FILE = `${CACHE_DIR}/content.json`;
const CACHE_VERSION = 1;

/** 缓存条目：[mtime, 正文]。 */
export type CacheEntry = [number, string];

interface CacheFile {
	v: number;
	files: Record<string, CacheEntry>;
}

function parsePayload(raw: string): Record<string, CacheEntry> {
	const parsed = JSON.parse(raw) as CacheFile | null;
	if (!parsed || typeof parsed !== "object" || !parsed.files) return {};
	if (parsed.v !== CACHE_VERSION) return {};
	return parsed.files;
}

/** 读 gzip 二进制；不是 gzip（旧明文被改名）时按文本解。 */
function decodeBinary(buf: ArrayBuffer): string {
	const bytes = new Uint8Array(buf);
	if (bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
		return new TextDecoder().decode(ungzip(bytes));
	}
	return new TextDecoder().decode(bytes);
}

/**
 * 载入缓存；不存在/损坏/失败都返回空对象（绝不抛给调用方）。
 * 命中旧明文格式时也照常返回 —— 下一次 persist 会写成 gzip 并删掉旧文件。
 */
export async function loadSearchCache(
	adapter: DataAdapter,
): Promise<Record<string, CacheEntry>> {
	try {
		if (await adapter.exists(CACHE_FILE)) {
			const buf = await adapter.readBinary(CACHE_FILE);
			return parsePayload(decodeBinary(buf));
		}
		if (await adapter.exists(LEGACY_FILE)) {
			return parsePayload(await adapter.read(LEGACY_FILE));
		}
		return {};
	} catch {
		return {};
	}
}

/**
 * 异步 gzip（01-7）：`JSON.stringify` + `pako.gzip` 原来都在主线程同步跑，
 * 整库几十 MB 时搜索框每敲一次都可能卡一下。Electron 支持 CompressionStream，
 * 优先用它把压缩挪出主线程；老环境（或测试环境）回退 pako。
 */
async function gzipAsync(text: string): Promise<Uint8Array> {
	try {
		const cs = new CompressionStream("gzip");
		const stream = new Blob([text]).stream().pipeThrough(cs);
		return new Uint8Array(await new Response(stream).arrayBuffer());
	} catch {
		return gzip(text);
	}
}
/** 写入缓存（gzip）。目录不存在时先创建（DataAdapter.write 不会自动建父目录）。 */
export async function saveSearchCache(
	adapter: DataAdapter,
	files: Record<string, CacheEntry>,
): Promise<boolean> {
	try {
		const dirExists = await adapter.exists(CACHE_DIR);
		if (!dirExists) await adapter.mkdir(CACHE_DIR);
		const payload: CacheFile = { v: CACHE_VERSION, files };
		const packed = await gzipAsync(JSON.stringify(payload));
		await adapter.writeBinary(CACHE_FILE, packed.buffer as ArrayBuffer);
		// 迁移完成：旧明文（22.8MB 那种）留着只是白占空间
		try {
			if (await adapter.exists(LEGACY_FILE)) await adapter.remove(LEGACY_FILE);
		} catch (e) {
		  /* 删不掉不影响 */
		  swallow('core/search-cache-store:silent', e)
		}
		return true;
	} catch {
		return false;
	}
}

/** 缓存占用字节数（供设置页「缓存统计」并入总量 —— 以前这块 20MB+ 完全没被统计到）。 */
export async function searchCacheSizeBytes(adapter: DataAdapter): Promise<number> {
	let total = 0;
	for (const p of [CACHE_FILE, LEGACY_FILE]) {
		try {
			const st = await adapter.stat(p);
			if (st && typeof st.size === "number") total += st.size;
		} catch (e) {
		  /* 不存在/读不到就是 0 */
		  swallow('core/search-cache-store:silent', e)
		}
	}
	return total;
}

/** 清除缓存文件（"重建缓存"用）。新旧两种格式都清。 */
export async function clearSearchCache(adapter: DataAdapter): Promise<void> {
	for (const p of [CACHE_FILE, LEGACY_FILE]) {
		try {
			if (await adapter.exists(p)) await adapter.remove(p);
		} catch (e) {
		  /* 忽略 */
		  swallow('core/search-cache-store:silent', e)
		}
	}
}

export const SEARCH_CACHE_FILE = CACHE_FILE;
