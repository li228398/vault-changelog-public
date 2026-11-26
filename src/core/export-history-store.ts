// 导出记录持久化存储（独立于 settings.data.json）。
//
// 旧实现把导出记录塞进 settings.exportHistory（与所有设置共用 data.json），存在三大丢失向量：
//   A. 硬上限 30 条（.slice(0,30)）静默丢最旧记录；
//   B. 仅 saveSettings() 整文件重写 data.json，无 tmp→rename / 重试 / journal，同步盘锁文件或写竞争即丢；
//   C. 与可变 settings 耦合，任何覆盖/重置 data.json 的路径都会连累导出记录。
//
// 本模块改为：独立文件 .repo-dashboard/export-history.json，采用与 audit/chronicle 一致的
// 原子写（tmp→rename，失败回退覆盖写+读回校验）+ 写入串行化 + dispose 落盘，且不再截断（只增不减）。

import { normalizePath } from "obsidian";
import type VaultChangelog from "../main";
import type { ExportRecord } from "../ui/export-zip";
import { swallow } from './/swallow'

const STORE_DIR = ".repo-dashboard";
const STORE_FILE = "export-history.json";

export class ExportHistoryStore {
	private records: ExportRecord[] = [];
	/** 串行化写入，避免并发 rename 竞态；永不 reject（失败仅 console.error），便于 void 调用方安全使用。 */
	private writePending: Promise<void> | null = null;
	private readonly adapter;
	private readonly basePath: string;

	constructor(private plugin: VaultChangelog) {
		this.adapter = plugin.app.vault.adapter;
		this.basePath = normalizePath(`${STORE_DIR}/${STORE_FILE}`);
	}

	/** 装载：优先读独立文件；不存在则从旧 settings.exportHistory 迁移一次并落盘，随后清空旧字段。 */
	async load(): Promise<void> {
		try {
			const raw = await this.adapter.read(this.basePath);
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed)) {
				this.records = parsed as ExportRecord[];
				return;
			}
		} catch (e) {
		  // 文件不存在或损坏 → 走迁移 / 空
		  swallow('core/export-history-store:silent', e)
		}
		const legacy = this.plugin.settings.exportHistory ?? [];
		if (legacy.length > 0) {
			this.records = legacy;
			this.plugin.settings.exportHistory = [];
			void this.plugin.saveSettings();
			await this.persist();
		}
	}

	getAll(): ExportRecord[] {
		return this.records;
	}

	/** 追加一条（不截断，只增不减）。 */
	async addRecord(rec: ExportRecord): Promise<void> {
		this.records = [rec, ...this.records];
		await this.persist();
	}

	async removeByArchivePath(archivePath: string): Promise<void> {
		const norm = normalizePath(archivePath);
		const next = this.records.filter((r) => normalizePath(r.archivePath ?? "") !== norm);
		if (next.length !== this.records.length) {
			this.records = next;
			await this.persist();
		}
	}

	async removeAt(index: number): Promise<void> {
		if (index < 0 || index >= this.records.length) return;
		this.records.splice(index, 1);
		await this.persist();
	}

	async clear(): Promise<void> {
		if (this.records.length === 0) return;
		this.records = [];
		await this.persist();
	}

	/** 归档存在性变化 → 仅打标记，不删记录（#bug 2026-08-07 契约）。 */
	async syncArchiveFlags(): Promise<void> {
		let changed = false;
		for (const rec of this.records) {
			if (!rec.archivePath) {
				if (rec.archivedMissing) {
					rec.archivedMissing = false;
					changed = true;
				}
				continue;
			}
			const exists = await this.adapter.exists(normalizePath(rec.archivePath));
			if (exists && rec.archivedMissing) {
				rec.archivedMissing = false;
				changed = true;
			} else if (!exists && !rec.archivedMissing) {
				rec.archivedMissing = true;
				changed = true;
			}
		}
		if (changed) await this.persist();
	}

	/** 卸载时确保最后一笔写入已落盘。 */
	async dispose(): Promise<void> {
		if (this.writePending) await this.writePending;
	}

	private async persist(): Promise<void> {
		const data = JSON.stringify(this.records);
		const tmp = this.basePath + ".tmp";
		const run = async (): Promise<void> => {
			try {
				await this.ensureDir();
				await this.adapter.write(tmp, data);
				try {
					if (await this.adapter.exists(this.basePath)) {
						await this.adapter.remove(this.basePath);
					}
				} catch (e) {
				  /* ignore */
				  swallow('core/export-history-store:silent', e)
				}
				await this.adapter.rename(tmp, this.basePath);
			} catch {
				// OneDrive 等同步盘 rename 常失败 → 直接覆盖写 + 读回校验
				let lastErr: unknown = null;
				for (let attempt = 0; attempt < 3; attempt++) {
					try {
						await this.adapter.write(this.basePath, data);
						const back = await this.adapter.read(this.basePath);
						JSON.parse(back); // 校验落盘内容可解析（损坏则抛异常进入重试）
						lastErr = null;
						break;
					} catch (e) {
						lastErr = e;
						await new Promise((r) => setTimeout(r, 200));
					}
				}
				try {
					await this.adapter.remove(tmp);
				} catch (e) {
				  /* ignore */
				  swallow('core/export-history-store:silent', e)
				}
				if (lastErr) throw lastErr;
			}
		};
		const prev = this.writePending ?? Promise.resolve();
		this.writePending = prev
			.then(run)
			.catch((e) => {
				console.error("[export-history] persist failed", e);
			});
		return this.writePending;
	}

	private async ensureDir(): Promise<void> {
		try {
			await this.adapter.mkdir(STORE_DIR);
		} catch (e) {
		  /* 已存在 */
		  swallow('core/export-history-store:silent', e)
		}
	}
}
