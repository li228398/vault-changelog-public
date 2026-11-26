// 编年史 ledger：时光回廊的数据地基。
//
// 为什么需要它（这是本模块存在的全部理由）：
//  1. 快照后端会主动裁剪历史 —— consolidatePastDays 让跨日只留当天最后一个版本，
//     enforceRetention 又限制每文件 50 版 / 90 天豁免。想靠快照回溯「某文件哪天诞生」，
//     90 天后必然出现空洞。
//  2. mtime 根本不落盘（移动端 getFileMtime 直接返回 null），日内粒度（写作时段）无从恢复。
//  3. 阅读状态没有任何台账，现有「借阅台账」是渲染时遍历 frontmatter 现场派生的 ——
//     用户手改一下日期，历史就跟着变。回顾型视图的过去必须不可变。
//
// 因此本模块独立于快照/审计，语义是「事实账本」而非「操作审计」：
//   - 只追加、永不裁剪（不设条数上限，按月分片控制单档体积）
//   - 落盘后即为历史，不随任何用户编辑而改变
//   - 与后端无关（Git / Snapshot 都走同一套 vault 事件钩子），移动端同样可用
//
// 与 audit.json 的区别（不要合并）：审计日志会被用户一键清空、有 1000 条上限、
// 记成败与备份目录，语义是「事故复盘」；编年史语义是「生命周期事实」，删了就再也补不回来。
//
// 铁律：只记路径 + 动作类型 + 数量，绝不记 `笔记状态`/`整理次数`/`#归档` 等私有字段内容。

import { normalizePath } from "obsidian";
import { logError } from "./log";
import { swallow } from './/swallow'

const DIR_NAME = "chronicle";
const FLUSH_DEBOUNCE = 800; // ms，与审计日志一致
/** 同文件编辑的节流窗口：5 分钟内只记一次活跃，避免打字过程把账本灌满。 */
const EDIT_THROTTLE_MS = 5 * 60 * 1000;
/** 节流表上限：超限时清理过期项，防止长会话 Map 无限增长。 */
const EDIT_THROTTLE_MAX = 2000;

export type ChronicleKind =
	| "file.new" // 新建笔记
	| "file.del" // 删除笔记
	| "file.ren" // 重命名/移动（o 为旧路径）
	| "act.edit" // 编辑活跃（h 为小时 0–23，供写作时段分布用）
	| "read.set" // 阅读状态变更（v 新值 / r 旧值）
	| "op.bulk" // 批量属性/标签（n 为影响文件数）
	| "op.replace" // 批量替换（n 为影响文件数）
	| "op.reorg" // 重组（n 为关联文件数）
	| "op.organize" // 自动分类与编号（n 为移动/重命名条目数）
	| "op.recover"; // 历史点恢复

export interface ChronicleRecord {
	/** epoch ms。账本的唯一时间真源，落盘后不可变。 */
	t: number;
	k: ChronicleKind;
	/** 文件路径（库内相对路径）。 */
	p?: string;
	/** 旧路径，仅 file.ren。 */
	o?: string;
	/** 新值，仅 read.set。 */
	v?: string;
	/** 旧值，仅 read.set。 */
	r?: string;
	/** 影响文件数，仅 op.*。 */
	n?: number;
	/** 小时 0–23，仅 act.edit。 */
	h?: number;
}

export interface ChronicleStats {
	total: number;
	monthKeys: string[];
	byKind: Record<string, number>;
	firstAt: number | null;
	lastAt: number | null;
}

export interface ChronicleConfig {
	enabled?: boolean;
	trackExtensions?: string[];
	ignoreFolders?: string[];
}

function monthKey(t: number): string {
	const d = new Date(t);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** 反序列化守卫：坏档里可能混入任意结构，逐条过滤而不是整体丢弃整月。 */
function isRecord(x: unknown): x is ChronicleRecord {
	if (!x || typeof x !== "object") return false;
	const r = x as Partial<ChronicleRecord>;
	return typeof r.t === "number" && Number.isFinite(r.t) && typeof r.k === "string";
}

class ChronicleLog {
	private adapter: any = null;
	private baseDir = "";
	private enabled = true;
	private trackExt: string[] = [];
	private ignoreFolders: string[] = [];
	/** 当前月份分片（记录总是写入"现在"，所以只有一份脏档）。 */
	private curKey = "";
	private cur: ChronicleRecord[] = [];
	private loaded = false;
	/** 启动窗口/跨月切换期间的缓冲，避免被 load 的整体替换覆盖（对齐 audit-log M7）。 */
	private pending: ChronicleRecord[] = [];
	private rotating = false;
	private flushTimer: ReturnType<typeof setTimeout> | null = null;
	private editAt = new Map<string, number>();

	init(adapter: any, storageDir: string): void {
		this.adapter = adapter;
		this.baseDir = normalizePath(`${storageDir || ".repo-dashboard"}/${DIR_NAME}`);
		this.curKey = monthKey(Date.now());
		this.cur = [];
		this.pending = [];
		this.loaded = false;
		this.rotating = false;
		this.editAt.clear();
		void this.ensureDir();
		void this.loadCur();
	}

	/**
	 * 建立分片目录。
	 * 这是「时光回廊一直是空的」的真因：`storageDir` 根目录由快照/事件存储 mkdir，
	 * 但 `chronicle/` 是自己的子目录，此前无人创建 —— 而 DataAdapter.write **不会**自动建父目录，
	 * 于是 flush 的 tmp 写入必抛、回退的覆盖写也必抛，账本一条都落不了盘。
	 * 落盘失败时内存里仍有记录（回廊当次会话能看到），重启即归零，所以表现为「一直空」。
	 */
	private async ensureDir(): Promise<void> {
		if (!this.adapter || !this.baseDir) return;
		try {
			if (!(await this.adapter.exists(this.baseDir))) {
				await this.adapter.mkdir(this.baseDir);
			}
		} catch (e) {
		  // 目录已存在 / 并发创建失败：不致命，flush 会按原策略重试并记录错误
		  swallow('core/chronicle:silent', e)
		}
	}

	configure(cfg: ChronicleConfig): void {
		if (typeof cfg.enabled === "boolean") this.enabled = cfg.enabled;
		if (cfg.trackExtensions) this.trackExt = cfg.trackExtensions.slice();
		if (cfg.ignoreFolders) this.ignoreFolders = cfg.ignoreFolders.slice();
	}

	// ── 语义化写入口（统一在此处补时间戳，调用方不必关心 t 字段） ──────────

	fileCreated(p: string): void {
		if (!this.shouldTrack(p)) return;
		this.record({ t: Date.now(), k: "file.new", p });
	}

	fileDeleted(p: string): void {
		if (!this.shouldTrack(p)) return;
		this.record({ t: Date.now(), k: "file.del", p });
	}

	fileRenamed(p: string, oldPath: string): void {
		if (!this.shouldTrack(p)) return;
		this.record({ t: Date.now(), k: "file.ren", p, o: oldPath });
	}

	/** 编辑活跃：同文件 5 分钟内只记一次，额外记录小时数供写作时段分布使用。 */
	fileEdited(p: string): void {
		if (!this.shouldTrack(p)) return;
		const now = Date.now();
		const last = this.editAt.get(p) ?? 0;
		if (now - last < EDIT_THROTTLE_MS) return;
		if (this.editAt.size >= EDIT_THROTTLE_MAX) {
			for (const [k, v] of this.editAt) {
				if (now - v >= EDIT_THROTTLE_MS) this.editAt.delete(k);
			}
			if (this.editAt.size >= EDIT_THROTTLE_MAX) this.editAt.clear();
		}
		this.editAt.set(p, now);
		this.record({ t: now, k: "act.edit", p, h: new Date(now).getHours() });
	}

	/** 阅读状态变更。v 为新状态、r 为旧状态，两者都有才能画出迁移轨迹。 */
	readingSet(p: string, to: string, from: string): void {
		if (!this.shouldTrack(p)) return;
		this.record({ t: Date.now(), k: "read.set", p, v: to, r: from });
	}

	opBulk(n: number): void {
		this.record({ t: Date.now(), k: "op.bulk", n });
	}

	opReplace(n: number): void {
		this.record({ t: Date.now(), k: "op.replace", n });
	}

	opReorg(n: number): void {
		this.record({ t: Date.now(), k: "op.reorg", n });
	}

	opOrganize(n: number): void {
		this.record({ t: Date.now(), k: "op.organize", n });
	}

	opRecover(p: string): void {
		if (!this.shouldTrack(p)) return;
		this.record({ t: Date.now(), k: "op.recover", p });
	}

	// ── 读取 ───────────────────────────────────────────────────────────

	/** 全量读取并按时间升序。分片逐月解析，单月坏档只跳过该月。 */
	async getAll(): Promise<ChronicleRecord[]> {
		const out: ChronicleRecord[] = [];
		if (!this.adapter) return out;
		const keys = new Set(await this.listShardKeys());
		if (this.curKey) keys.add(this.curKey);
		for (const k of Array.from(keys).sort()) {
			if (k === this.curKey) {
				out.push(...this.cur);
				continue;
			}
			try {
				const raw = await this.adapter.read(this.shardPath(k));
				const parsed = JSON.parse(raw);
				if (Array.isArray(parsed)) out.push(...parsed.filter(isRecord));
			} catch (e) {
			  // 单月损坏/不存在：跳过，不影响其余月份
			  swallow('core/chronicle:silent', e)
			}
		}
		// 尚未并入当前月的缓冲记录也要算进去（启动窗口内刚记下的事实）
		out.push(...this.pending);
		out.sort((a, b) => a.t - b.t);
		return out;
	}

	async getStats(): Promise<ChronicleStats> {
		const all = await this.getAll();
		const byKind: Record<string, number> = {};
		const months = new Set<string>();
		let firstAt: number | null = null;
		let lastAt: number | null = null;
		for (const r of all) {
			byKind[r.k] = (byKind[r.k] || 0) + 1;
			months.add(monthKey(r.t));
			if (firstAt === null || r.t < firstAt) firstAt = r.t;
			if (lastAt === null || r.t > lastAt) lastAt = r.t;
		}
		return {
			total: all.length,
			monthKeys: Array.from(months).sort(),
			byKind,
			firstAt,
			lastAt,
		};
	}

	async listShardKeys(): Promise<string[]> {
		if (!this.adapter) return [];
		try {
			const listed = await this.adapter.list(this.baseDir);
			const files: string[] = listed?.files ?? [];
			return files
				.map((f) => (f.split("/").pop() || "").replace(/\.json$/i, ""))
				.filter((k) => /^\d{4}-\d{2}$/.test(k));
		} catch {
			return [];
		}
	}

	// ── 内部 ───────────────────────────────────────────────────────────

	/** 扩展名/忽略文件夹过滤：与快照后端保持同一口径，避免账本里混入附件与插件数据。 */
	private shouldTrack(p: string): boolean {
		if (!p) return false;
		const lower = p.toLowerCase();
		for (const f of this.ignoreFolders) {
			const ff = f.toLowerCase().replace(/\/+$/, "");
			if (!ff) continue;
			if (lower === ff || lower.startsWith(ff + "/")) return false;
		}
		if (this.trackExt.length) {
			const ext = p.includes(".") ? p.split(".").pop()!.toLowerCase() : "";
			if (!this.trackExt.map((e) => e.toLowerCase()).includes(ext)) return false;
		}
		return true;
	}

	private shardPath(key: string): string {
		return `${this.baseDir}/${key}.json`;
	}

	private record(rec: ChronicleRecord): void {
		if (!this.enabled || !this.adapter) return;
		const mk = monthKey(rec.t);
		if (this.loaded && mk !== this.curKey) {
			// 跨月：当前分片已不属于"现在"，先落盘再切档
			this.loaded = false;
			void this.rotate(mk);
		}
		if (!this.loaded) {
			this.pending.push(rec);
			return;
		}
		this.cur.push(rec);
		this.scheduleFlush();
	}

	private async rotate(mk: string): Promise<void> {
		if (this.rotating) return; // 已有切换在跑：新记录留在 pending，由它统一并入
		this.rotating = true;
		try {
			await this.flush();
			this.curKey = mk;
			this.cur = [];
			await this.loadCur();
		} finally {
			this.rotating = false;
		}
	}

	private async loadCur(): Promise<void> {
		try {
			const p = this.shardPath(this.curKey);
			if (await this.adapter.exists(p)) {
				const parsed = JSON.parse(await this.adapter.read(p));
				if (Array.isArray(parsed)) this.cur = parsed.filter(isRecord);
			}
		} catch {
			this.cur = [];
		}
		if (this.pending.length) {
			this.cur.push(...this.pending);
			this.pending = [];
		}
		this.loaded = true;
		this.scheduleFlush();
	}

	private scheduleFlush(): void {
		if (!this.adapter) return;
		if (this.flushTimer) clearTimeout(this.flushTimer);
		this.flushTimer = setTimeout(() => void this.flush(), FLUSH_DEBOUNCE);
	}

	/**
	 * 落盘。对齐 AuditLog.flush 的原子策略：
	 * 优先「tmp → 删除旧档 → rename」；同步盘 rename 常失败时，
	 * 回退为「直接覆盖写 + 读回校验（最多 3 次）」。
	 */
	private async flush(): Promise<void> {
		if (!this.adapter || !this.loaded || !this.curKey) return;
		// 目录可能被用户手动清掉（或首次落盘早于 init 的异步建目录）→ 每次落盘前兜底确保
		await this.ensureDir();
		const path = this.shardPath(this.curKey);
		const data = JSON.stringify(this.cur);
		const tmp = `${path}.tmp`;
		try {
			await this.adapter.write(tmp, data);
			try {
				if (await this.adapter.exists(path)) await this.adapter.remove(path);
			} catch (e) {
			  /* 旧档不存在或删除失败：继续尝试 rename */
			  swallow('core/chronicle:silent', e)
			}
			await this.adapter.rename(tmp, path);
			return;
		} catch {
			// 同步盘（OneDrive/iCloud）rename 常失败 → 覆盖写 + 读回校验
			let lastErr: unknown = null;
			for (let attempt = 0; attempt < 3; attempt++) {
				try {
					await this.adapter.write(path, data);
					const back = await this.adapter.read(path);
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
			  swallow('core/chronicle:silent', e)
			}
			if (lastErr) {
				logError(
					"[chronicle] 编年史落盘失败",
					lastErr instanceof Error ? lastErr.message : String(lastErr),
				);
			}
		}
	}

	/** 卸载时清理：取消防抖定时器并立即落盘，避免关闭插件丢失刚记下的事实。 */
	async dispose(): Promise<void> {
		if (this.flushTimer) {
			clearTimeout(this.flushTimer);
			this.flushTimer = null;
		}
		await this.flush();
	}
}

export const chronicle = new ChronicleLog();
