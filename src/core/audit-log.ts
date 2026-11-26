// 写操作审计中枢：把插件内部所有「写/改/删/恢复/重组/批量」操作统一记录到
// .repo-dashboard/audit.json（与快照同根，受 storageDir 约束），便于事故复盘与容量审计。
// 设计原则：审计失败绝不影响业务；落盘异步 + 防抖；超过 MAX_ENTRIES 自动裁剪最旧（容量自愈）。

import { normalizePath } from "obsidian";
import { logError } from "./log";
import { swallow } from './/swallow'

const MAX_ENTRIES = 1000; // 内存与落盘上限，超出裁剪最旧
const FILE_NAME = "audit.json";
const FLUSH_DEBOUNCE = 800; // ms

export type AuditOp =
	| "file-write" // 文件内容写入/覆盖
	| "file-create" // 新建文件
	| "file-rename" // 重命名/移动
	| "file-delete" // 删除文件
	| "properties-apply" // 批量属性/标签写入
	| "properties-undo" // 批量属性/标签撤销
	| "reorg" // 重组（已含备份）
	| "recover" // 历史点恢复（已含备份）
	| "time-travel" // 时间旅行整库还原（已含备份）
	| "bulk-replace" // 批量替换
	| "auto-organize" // 自动分类与编号（移动 + 重命名，可整批撤销）
	| "numbering-cascade" // 单文件/文件夹的级联补齐编号（含父目录链补号）
	| "numbering-create" // 新建编号笔记 / 文件夹
	| "merge-dedupe" // 重复文件合并去重（冗余份移入回收站）
	| "refactor" // 笔记重构：拆分 / 移动 / 合并（合并会删除源文件）
	| "note-health" // 笔记体检：frontmatter 修复 + 文本格式校正（含备份）
	| "lint"; // 轻量排版整理：空行规范化 + 写入修改时间属性（含备份）

export interface AuditEntry {
	ts: string; // ISO 时间戳
	op: AuditOp;
	files: string[]; // 受影响文件（相对库根，最多记 50 个）
	ok: boolean;
	backupDir?: string; // 备份所在目录（若有）
	detail?: string; // 失败原因 / 摘要
}

class AuditLog {
	private adapter: any = null;
	private storageDir = "";
	private filePath = "";
	private entries: AuditEntry[] = [];
	private flushTimer: ReturnType<typeof setTimeout> | null = null;
	private loaded = false;
	// 启动窗口缓冲：init() 异步加载历史期间，record() 先入此缓冲，load() 完成后并入，
	// 避免被 load() 的「整体替换 entries」覆盖（M7）。
	private pending: AuditEntry[] = [];

	init(adapter: any, storageDir: string): void {
		this.adapter = adapter;
		const dir = storageDir || ".repo-dashboard";
		const newPath = normalizePath(`${dir}/${FILE_NAME}`);
		// 同目录且已加载：保留内存中的条目（含尚未落盘的），不重置、不重新加载，
		// 避免热重载 / 重复 onload 把未落盘的审计条目冲成空数组覆盖磁盘（S6 缺陷）。
		if (this.filePath === newPath && this.loaded) {
			this.scheduleFlush();
			return;
		}
		this.storageDir = dir;
		this.filePath = newPath;
		this.loaded = false;
		this.entries = [];
		this.pending = []; // 启动窗口内的记录先入缓冲，load 完成后并入
		// 异步加载历史，不阻塞调用方
		void this.load();
	}

	/** 日志文件相对库根的路径（用于 UI 展示「日志去哪了」）。 */
	get location(): string {
		return this.filePath;
	}

	private async load(): Promise<void> {
		if (!this.adapter) return;
		try {
			if (await this.adapter.exists(this.filePath)) {
				const raw = await this.adapter.read(this.filePath);
				const parsed = JSON.parse(raw);
				if (Array.isArray(parsed)) {
					this.entries = parsed.slice(-MAX_ENTRIES);
				}
			}
		} catch {
			this.entries = [];
		}
		// 并入启动窗口内缓冲的记录（M7）：缓冲中的新操作应排在历史之后
		if (this.pending.length) {
			this.entries = this.entries.concat(this.pending);
			this.pending = [];
			if (this.entries.length > MAX_ENTRIES) {
				this.entries = this.entries.slice(-MAX_ENTRIES);
			}
		}
		this.loaded = true;
		this.scheduleFlush();
	}

	/** 记录一次写操作。files 仅取前 50 个避免审计文件膨胀。 */
	record(entry: Omit<AuditEntry, "ts">): void {
		const full: AuditEntry = {
			ts: new Date().toISOString(),
			...entry,
			files: (entry.files || []).slice(0, 50),
		};
		if (!this.loaded) {
			// 历史尚未加载完：先入缓冲，避免被 load() 的整体替换覆盖（M7）
			this.pending.push(full);
		} else {
			this.entries.push(full);
			if (this.entries.length > MAX_ENTRIES) {
				this.entries = this.entries.slice(-MAX_ENTRIES);
			}
		}
		this.scheduleFlush();
	}

	getEntries(): AuditEntry[] {
		return this.entries.slice();
	}

	getStats(): { total: number; recent24h: number; byOp: Record<string, number> } {
		const now = Date.now();
		const byOp: Record<string, number> = {};
		let recent24h = 0;
		for (const e of this.entries) {
			byOp[e.op] = (byOp[e.op] || 0) + 1;
			if (now - new Date(e.ts).getTime() < 86400000) recent24h++;
		}
		return { total: this.entries.length, recent24h, byOp };
	}

	async clear(): Promise<void> {
		this.entries = [];
		if (this.adapter && (await this.adapter.exists(this.filePath))) {
			await this.adapter.remove(this.filePath);
		}
	}

	private scheduleFlush(): void {
		if (!this.adapter) return;
		if (this.flushTimer) clearTimeout(this.flushTimer);
		this.flushTimer = setTimeout(() => void this.flush(), FLUSH_DEBOUNCE);
	}

	/**
	 * 落盘。对齐 SnapshotStore.writeJsonAtomic 的策略：
	 * 优先走「tmp → 删除旧档 → rename」的真原子路径；同步盘 rename 常失败时，
	 * 回退为「直接覆盖写 + 读回校验（最多 3 次）」。
	 *
	 * 旧实现是「先 remove 旧档，再 read(tmp) + write 回原路径」：remove 与 write
	 * 之间存在无保护窗口，一旦 read/write 失败（同步盘锁文件很常见），
	 * 旧审计记录已被删除而新数据未写入 → 全部丢失（S5 缺陷）。
	 * 而且 adapter 实际支持 rename，无需绕道 read+write。
	 */
	private async flush(): Promise<void> {
		if (!this.adapter || !this.loaded) return;
		const data = JSON.stringify(this.entries);
		const tmp = `${this.filePath}.tmp`;
		try {
			await this.adapter.write(tmp, data);
			try {
				if (await this.adapter.exists(this.filePath)) {
					await this.adapter.remove(this.filePath);
				}
			} catch (e) {
			  /* 旧档不存在或删除失败：继续尝试 rename */
			  swallow('core/audit-log:silent', e)
			}
			await this.adapter.rename(tmp, this.filePath);
			return;
		} catch {
			// 同步盘（OneDrive/iCloud）rename 常失败 → 直接覆盖写 + 读回校验
			let lastErr: unknown = null;
			for (let attempt = 0; attempt < 3; attempt++) {
				try {
					await this.adapter.write(this.filePath, data);
					const back = await this.adapter.read(this.filePath);
					if (JSON.parse(back)) {
						lastErr = null;
						break;
					}
				} catch (e) {
					lastErr = e;
					await new Promise((r) => setTimeout(r, 200));
				}
			}
			try {
				await this.adapter.remove(tmp);
			} catch (e) {
			  /* 临时文件残留不影响主流程 */
			  swallow('core/audit-log:silent', e)
			}
			if (lastErr) {
				// 落盘最终失败：上报错误日志面板，但绝不抛出、不影响业务
				logError(
					"[audit] 审计日志落盘失败",
					lastErr instanceof Error ? lastErr.message : String(lastErr),
				);
			}
		}
	}

	/** 卸载时清理：取消待执行的防抖 flush 定时器并立即落盘，避免插件关闭时未落盘的审计条目丢失（阶段 3 代码卫生）。 */
	async dispose(): Promise<void> {
		if (this.flushTimer) {
			clearTimeout(this.flushTimer);
			this.flushTimer = null;
		}
		await this.flush();
	}
}

export const auditLog = new AuditLog();
