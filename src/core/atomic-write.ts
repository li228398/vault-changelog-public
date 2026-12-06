/**
 * 原子落盘（2026-12-06，轨道 B-3）。
 *
 * 背景：本插件里 events.json、判重缓存这类「整份 JSON 覆盖写」原来都直接
 * `adapter.write(path, text)`。写到一半断掉（程序崩溃 / 移动端被系统杀 / 同步盘张冠李戴）
 * 就会留下半截 JSON，下次读的时候 `JSON.parse` 抛错，读方 catch 后返回空 —— 接着
 * 下一次写入把「空」当成真数据落盘，原始内容彻底没了。02 高亮块那边已经踩过这个坑。
 *
 * 做法与 `backends/snapshot-store.ts` 里既有的 `writeJsonAtomic` 对齐：
 *   写 tmp → 删旧 → rename；rename 不可用（OneDrive / 移动端常见）或适配器根本没提供
 *   rename，就退回覆盖写，覆盖后读回校验，最多 3 次。
 *
 * 适配器只要满足 `AtomicAdapter` 即可（判重扫描用的是只有 read/write 的窄接口），
 * 缺哪个能力就跳过哪一步，不做假设、不乱抛。
 *
 * 注意：**只用于插件数据目录里的 JSON / 纯文本**。vault 里的 .md 不走这里 ——
 * tmp+rename 会让 Obsidian 看到「删除 + 新建」，打断文件缓存与变更追踪。
 */
import { swallow } from "./swallow";

/** 原子写需要的最小能力集（缺的项自动降级）。 */
export interface AtomicAdapter {
	write: (path: string, data: string) => Promise<void>;
	read?: (path: string) => Promise<string>;
	exists?: (path: string) => boolean | Promise<boolean>;
	remove?: (path: string) => Promise<void>;
	rename?: (from: string, to: string) => Promise<void>;
}

export type AtomicVerify = "none" | "json";

export interface AtomicWriteOptions {
	/** 写后读回校验：`json` 要求读回来的内容能 JSON.parse（适配器没有 read 时不生效） */
	verify?: AtomicVerify;
	/** 临时文件后缀，默认 `.tmp` */
	tmpSuffix?: string;
}

async function safeExists(adapter: AtomicAdapter, path: string): Promise<boolean> {
	if (!adapter.exists) return false;
	try {
		return await adapter.exists(path);
	} catch (e) {
		swallow("core/atomic-write:exists", e);
		return false;
	}
}

async function verifyWritten(
	adapter: AtomicAdapter,
	path: string,
	verify: AtomicVerify,
): Promise<void> {
	if (verify === "none" || !adapter.read) return;
	const back = await adapter.read(path);
	if (verify === "json") JSON.parse(back);
}

/** 原子写纯文本；rename 不可用时回退「覆盖写 + 读回校验」，仍失败才抛。 */
export async function writeTextAtomic(
	adapter: AtomicAdapter,
	path: string,
	data: string,
	opts: AtomicWriteOptions = {},
): Promise<void> {
	const verify = opts.verify ?? "none";
	const tmp = path + (opts.tmpSuffix ?? ".tmp");

	if (adapter.rename) {
		try {
			await adapter.write(tmp, data);
			if (adapter.remove && (await safeExists(adapter, path))) {
				try {
					await adapter.remove(path);
				} catch (e) {
					// 删不掉旧文件 → rename 大概率也失败，交给外层 fallback
					swallow("core/atomic-write:pre-remove", e);
				}
			}
			await adapter.rename(tmp, path);
			return;
		} catch (e) {
			// tmp 写失败 / rename 不可用 → 覆盖写兜底
			swallow("core/atomic-write:fallback", e);
		}
	}

	let lastErr: unknown = null;
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			await adapter.write(path, data);
			await verifyWritten(adapter, path, verify);
			lastErr = null;
			break;
		} catch (e) {
			lastErr = e;
			await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
		}
	}
	if (adapter.rename && adapter.remove) {
		try {
			if (await safeExists(adapter, tmp)) await adapter.remove(tmp);
		} catch (e) {
			swallow("core/atomic-write:cleanup", e);
		}
	}
	if (lastErr) throw lastErr;
}

/** 原子写 JSON（默认带读回 parse 校验）。 */
export async function writeJsonAtomic(
	adapter: AtomicAdapter,
	path: string,
	obj: unknown,
): Promise<void> {
	await writeTextAtomic(adapter, path, JSON.stringify(obj), { verify: "json" });
}
