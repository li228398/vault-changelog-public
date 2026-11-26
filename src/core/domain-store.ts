/**
 * 大纲领域词表（S1 · v5.1 定稿）。
 *
 * 唯一事实源：`.repo-dashboard/domains.json`，**不塞进 data.json**。
 * 理由（与本仓库 export-history-store / author-favorites 的血案一致）：
 * 用户资产与可变设置共用一份文件，会被设置保存竞态整体覆盖而丢失。
 *
 * 落盘契约：写入串行化 + tmp→rename 原子写 + 失败回退覆盖写并读回校验 +
 * `.bak` 保存「上一次有效版本」+ 损坏时从 .bak 恢复（不另存损坏归档）。
 * 编辑语义：id 只读、重命名把旧名自动存成别名、停用代替删除、合并不改正文。
 * 本模块**不碰任何笔记正文、不碰 events.json**。
 */
import { normalizePath, type DataAdapter } from "obsidian";
import { swallow } from './/swallow'

export const DOMAIN_STORE_VERSION = 1;
export const DOMAIN_FILE = "domains.json";
export const DOMAIN_BAK_FILE = "domains.json.bak";
export const DEFAULT_DOMAIN_DIR = ".repo-dashboard";

export interface Domain {
	/** 稳定锚点：正文 `%%hd-domain:<id>%%` 引用它，改名/停用/合并都不变 */
	id: string;
	name: string;
	aliases: string[];
	disabled: boolean;
	createdAt: number;
	/** 知识地图标签的单向投影；重命名不跟着改，老标签一个不动 */
	tag?: string;
	/** 合并去向：停用后视图把该领域的条目归到目标 id */
	mergedInto?: string;
}

export interface DomainRegistry {
	version: number;
	domains: Domain[];
}

const UNDO_LIMIT = 20;

function emptyRegistry(): DomainRegistry {
	return { version: DOMAIN_STORE_VERSION, domains: [] };
}

function sanitize(raw: unknown): DomainRegistry {
	const obj = raw as { domains?: unknown } | null;
	const arr = Array.isArray(obj?.domains) ? obj.domains : [];
	const seenIds = new Set<string>();
	const seenNames = new Set<string>();
	const domains: Domain[] = [];
	for (const item of arr) {
		const d = item as Partial<Domain> | null;
		if (!d || typeof d.id !== "string" || typeof d.name !== "string") continue;
		const id = d.id.trim();
		const name = d.name.trim();
		if (!id || !name || seenIds.has(id) || seenNames.has(name.toLowerCase())) continue;
		seenIds.add(id);
		seenNames.add(name.toLowerCase());
		const aliases = Array.isArray(d.aliases)
			? [...new Set(
				d.aliases
					.filter((a): a is string => typeof a === "string" && !!a.trim())
					.map((a) => a.trim())
					.filter((a) => a !== name),
			)]
			: [];
		const domain: Domain = {
			id,
			name,
			aliases,
			disabled: !!d.disabled,
			createdAt: typeof d.createdAt === "number" && Number.isFinite(d.createdAt)
				? d.createdAt
				: Date.now(),
		};
		if (typeof d.tag === "string" && d.tag.trim()) domain.tag = d.tag.trim();
		if (typeof d.mergedInto === "string" && d.mergedInto.trim()) domain.mergedInto = d.mergedInto.trim();
		domains.push(domain);
	}
	return { version: DOMAIN_STORE_VERSION, domains };
}

function newId(): string {
	return `d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export class DomainStore {
	private registry: DomainRegistry = emptyRegistry();
	private writePending: Promise<void> | null = null;
	private undoStack: string[] = [];
	private listeners = new Set<() => void>();
	private readonly basePath: string;
	private readonly bakPath: string;

	constructor(
		private adapter: DataAdapter,
		private storageDir: string = DEFAULT_DOMAIN_DIR,
	) {
		const dir = (storageDir || DEFAULT_DOMAIN_DIR).replace(/\/+$/, "");
		this.basePath = normalizePath(`${dir}/${DOMAIN_FILE}`);
		this.bakPath = normalizePath(`${dir}/${DOMAIN_BAK_FILE}`);
	}

	/** 装载：主文件优先；损坏或缺失时从 .bak 恢复并用恢复结果覆盖主文件。 */
	async load(): Promise<void> {
		let raw: string | null = null;
		try {
			if (await this.adapter.exists(this.basePath)) raw = await this.adapter.read(this.basePath);
		} catch (e) {
		  /* 不存在或读失败 → 走备份 */
		  swallow('core/domain-store:silent', e)
		}
		if (raw) {
			try {
				this.registry = sanitize(JSON.parse(raw));
				return;
			} catch (e) {
			  /* 损坏 → 走备份 */
			  swallow('core/domain-store:silent', e)
			}
		}
		try {
			if (await this.adapter.exists(this.bakPath)) {
				const back = await this.adapter.read(this.bakPath);
				this.registry = sanitize(JSON.parse(back));
				await this.persist();
				return;
			}
		} catch (e) {
		  /* 备份也坏 → 空表 */
		  swallow('core/domain-store:silent', e)
		}
		this.registry = emptyRegistry();
	}

	getAll(): Domain[] {
		return this.registry.domains.slice();
	}

	getActive(): Domain[] {
		return this.registry.domains.filter((d) => !d.disabled);
	}

	findById(id: string): Domain | undefined {
		return this.registry.domains.find((d) => d.id === id);
	}

	/** 含停用领域，按主名或别名精确查（历史仍可追溯）。 */
	resolveByName(name: string): Domain | undefined {
		const q = (name ?? "").trim();
		if (!q) return undefined;
		return this.registry.domains.find(
			(d) => d.name === q || d.aliases.some((a) => a === q),
		);
	}

	/** 停用后有合并去向时，返回最终归属的领域。 */
	resolveForView(id: string): Domain | undefined {
		let d = this.findById(id);
		const seen = new Set<string>();
		while (d?.mergedInto && !seen.has(d.id)) {
			seen.add(d.id);
			d = this.findById(d.mergedInto);
		}
		return d;
	}

	subscribe(cb: () => void): () => void {
		this.listeners.add(cb);
		return () => this.listeners.delete(cb);
	}

	private emit(): void {
		for (const cb of this.listeners) {
			try {
				cb();
			} catch (e) {
			  /* 一个订阅者出错不影响其它 */
			  swallow('core/domain-store:silent', e)
			}
		}
	}

	private assertNameFree(name: string, exceptId?: string): void {
		const q = name.trim().toLowerCase();
		const hit = this.registry.domains.find(
			(d) =>
				d.id !== exceptId &&
				(d.name.toLowerCase() === q || d.aliases.some((a) => a.toLowerCase() === q)),
		);
		if (hit) throw new Error(`已有同名或同别名的领域：${hit.name}`);
	}

	private async mutate(fn: (r: DomainRegistry) => void): Promise<void> {
		const before = JSON.stringify(this.registry);
		const draft = sanitize(JSON.parse(before));
		fn(draft);
		const after = JSON.stringify(draft);
		if (after === before) return;
		this.undoStack.push(before);
		if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
		this.registry = draft;
		await this.persist(before);
		this.emit();
	}

	async create(name: string, opts?: { tag?: string }): Promise<Domain> {
		const clean = (name ?? "").trim();
		if (!clean) throw new Error("领域名不能为空");
		this.assertNameFree(clean);
		const domain: Domain = {
			id: newId(),
			name: clean,
			aliases: [],
			disabled: false,
			createdAt: Date.now(),
		};
		if (opts?.tag?.trim()) domain.tag = opts.tag.trim();
		await this.mutate((r) => {
			r.domains.push(domain);
		});
		return domain;
	}

	/** 重命名：id/tag/正文全不动，旧名自动进别名（防手打旧名造变体）。 */
	async rename(id: string, newName: string): Promise<void> {
		const clean = (newName ?? "").trim();
		if (!clean) throw new Error("领域名不能为空");
		this.assertNameFree(clean, id);
		await this.mutate((r) => {
			const d = r.domains.find((x) => x.id === id);
			if (!d || d.name === clean) return;
			const old = d.name;
			d.name = clean;
			d.aliases = d.aliases.filter((a) => a !== clean);
			if (old !== clean && !d.aliases.includes(old)) d.aliases.push(old);
		});
	}

	async setDisabled(id: string, disabled: boolean): Promise<void> {
		await this.mutate((r) => {
			const d = r.domains.find((x) => x.id === id);
			if (d) d.disabled = !!disabled;
		});
	}

	/** 只影响之后新建的标签投影；老笔记 frontmatter 不动。 */
	async setTag(id: string, tag: string): Promise<void> {
		await this.mutate((r) => {
			const d = r.domains.find((x) => x.id === id);
			if (!d) return;
			if (tag.trim()) d.tag = tag.trim();
			else delete d.tag;
		});
	}

	/** 合并：A 停用并指向 B，A 的主名与别名并入 B，正文一字不改。 */
	async merge(fromId: string, toId: string): Promise<void> {
		if (fromId === toId) throw new Error("不能合并到自身");
		const from = this.findById(fromId);
		const to = this.findById(toId);
		if (!from || !to) throw new Error("领域不存在");
		if (to.disabled) throw new Error("目标领域已停用");
		await this.mutate((r) => {
			const a = r.domains.find((x) => x.id === fromId);
			const b = r.domains.find((x) => x.id === toId);
			if (!a || !b) return;
			a.disabled = true;
			a.mergedInto = toId;
			const carry = [a.name, ...a.aliases].filter((s) => s && s !== b.name);
			b.aliases = [...new Set([...b.aliases, ...carry])].filter((s) => s !== b.name);
		});
	}

	async addAlias(id: string, alias: string): Promise<void> {
		const clean = (alias ?? "").trim();
		if (!clean) throw new Error("别名不能为空");
		this.assertNameFree(clean, id);
		await this.mutate((r) => {
			const d = r.domains.find((x) => x.id === id);
			if (d && d.name !== clean && !d.aliases.includes(clean)) d.aliases.push(clean);
		});
	}

	async removeAlias(id: string, alias: string): Promise<void> {
		await this.mutate((r) => {
			const d = r.domains.find((x) => x.id === id);
			if (d) d.aliases = d.aliases.filter((a) => a !== alias);
		});
	}

	/** 别名升主名 = 一次重命名（旧主名自动进别名）。 */
	async promoteAlias(id: string, alias: string): Promise<void> {
		await this.rename(id, alias);
	}

	async undoLast(): Promise<boolean> {
		const before = this.undoStack.pop();
		if (!before) return false;
		try {
			this.registry = sanitize(JSON.parse(before));
			await this.persist();
			this.emit();
			return true;
		} catch {
			return false;
		}
	}

	canUndo(): boolean {
		return this.undoStack.length > 0;
	}

	exportRegistry(): string {
		return JSON.stringify(this.registry, null, 2);
	}

	/** 卸载时确保最后一笔写入落盘。 */
	async dispose(): Promise<void> {
		if (this.writePending) await this.writePending;
		this.listeners.clear();
	}

	private async persist(beforeForBak?: string): Promise<void> {
		const data = JSON.stringify(this.registry, null, 2);
		const tmp = this.basePath + ".tmp";
		const run = async (): Promise<void> => {
			try {
				await this.ensureDir();
				if (beforeForBak) await this.adapter.write(this.bakPath, beforeForBak);
				await this.adapter.write(tmp, data);
				try {
					if (await this.adapter.exists(this.basePath)) await this.adapter.remove(this.basePath);
				} catch (e) {
				  /* ignore */
				  swallow('core/domain-store:silent', e)
				}
				await this.adapter.rename(tmp, this.basePath);
			} catch {
				// OneDrive 等同步盘 rename 常失败 → 覆盖写 + 读回校验
				let lastErr: unknown = null;
				for (let attempt = 0; attempt < 3; attempt++) {
					try {
						await this.adapter.write(this.basePath, data);
						JSON.parse(await this.adapter.read(this.basePath));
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
				  swallow('core/domain-store:silent', e)
				}
				if (lastErr) throw lastErr;
			}
		};
		const prev = this.writePending ?? Promise.resolve();
		this.writePending = prev.then(run).catch((e) => {
			console.error("[domain-store] persist failed", e);
		});
		return this.writePending;
	}

	private async ensureDir(): Promise<void> {
		const dir = this.storageDir || DEFAULT_DOMAIN_DIR;
		try {
			await this.adapter.mkdir(normalizePath(dir));
		} catch (e) {
		  /* 目录已存在 */
		  swallow('core/domain-store:silent', e)
		}
	}
}
