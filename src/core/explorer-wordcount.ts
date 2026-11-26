import { normalizePath, type App, type TFile } from "obsidian";
import { countWords } from "../backends/diff";
import { swallow } from './/swallow'

/**
 * 真字数扫描器（对标 novel-word-count 的做法）。
 * - 首次全库扫一遍数真字数；之后只重算 mtime 变化的文件（增量）。
 * - 结果缓存到 `.repo-dashboard/explorer-wordcount.json`，重启只读盘。
 * - 只读不改文件，报错静默跳过。
 */

const CACHE_PATH = ".repo-dashboard/explorer-wordcount.json";

interface CacheEntry {
	w: number;
	m: number;
}

export class ExplorerWordScanner {
	private entries = new Map<string, CacheEntry>();

	constructor(private app: App) {}

	async loadCache(): Promise<void> {
		try {
			const raw = await this.app.vault.adapter.read(normalizePath(CACHE_PATH));
			const obj = JSON.parse(raw) as Record<string, CacheEntry>;
			for (const [k, v] of Object.entries(obj)) this.entries.set(k, v);
		} catch (e) {
		  /* 无缓存，首次全量扫 */
		  swallow('core/explorer-wordcount:silent', e)
		}
	}

	getMap(): Map<string, number> {
		const out = new Map<string, number>();
		for (const [k, v] of this.entries) out.set(k, v.w);
		return out;
	}

	get(path: string): number {
		return this.entries.get(path)?.w ?? 0;
	}

	async scanAll(onProgress?: (done: number, total: number) => void): Promise<number> {
		const files = this.app.vault.getFiles().filter((f): f is TFile => f.extension === "md");
		const total = files.length;
		let i = 0;
		let done = 0;
		const worker = async (): Promise<void> => {
			for (;;) {
				const idx = i++;
				if (idx >= files.length) return;
				const f = files[idx];
				const cached = this.entries.get(f.path);
				if (cached && cached.m === f.stat.mtime) {
					done++;
					onProgress?.(done, total);
					continue;
				}
				try {
					const content = await this.app.vault.cachedRead(f);
					this.entries.set(f.path, { w: countWords(content), m: f.stat.mtime });
				} catch (e) {
				  /* 读取失败：跳过，不写缓存 */
				  swallow('core/explorer-wordcount:silent', e)
				}
				done++;
				onProgress?.(done, total);
				if (done % 50 === 0) await this.saveCache();
			}
		};
		await Promise.all(Array.from({ length: 8 }, () => worker()));
		await this.saveCache();
		return total;
	}

	async updateOne(path: string, content: string, mtime: number): Promise<void> {
		this.entries.set(path, { w: countWords(content), m: mtime });
		await this.saveCache();
	}

	remove(path: string): void {
		if (this.entries.delete(path)) void this.saveCache();
	}

	private async saveCache(): Promise<void> {
		const obj: Record<string, CacheEntry> = {};
		for (const [k, v] of this.entries) obj[k] = v;
		try {
			await this.app.vault.adapter.write(normalizePath(CACHE_PATH), JSON.stringify(obj));
		} catch (e) {
		  /* 缓存写失败不致命 */
		  swallow('core/explorer-wordcount:silent', e)
		}
	}
}
