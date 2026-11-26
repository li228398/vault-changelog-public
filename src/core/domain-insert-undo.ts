/**
 * S2 撤销：插入领域前的正文快照，独立落盘（不进 `data.json`，避免设置保存竞态覆盖）。
 *
 * 基线守卫：插入之后这篇文档又被改过就**拒绝还原**，绝不覆盖用户编辑。
 * 撤销把正文整段还原，收藏 / 路标的行号也随之回到原位。
 */
import { App, TFile, normalizePath, type DataAdapter } from "obsidian";
import { swallow } from './/swallow'

export const DOMAIN_INSERT_UNDO_FILE = "domain-insert-undo.json";

export interface DomainInsertUndoRecord {
	path: string;
	before: string;
	after: string;
	at: number;
	domainId: string;
	domainName: string;
}

export class DomainInsertUndoStore {
	private readonly file: string;

	constructor(private adapter: DataAdapter, storageDir = ".repo-dashboard") {
		const dir = (storageDir || ".repo-dashboard").replace(/\/+$/, "");
		this.file = normalizePath(`${dir}/${DOMAIN_INSERT_UNDO_FILE}`);
	}

	get filePath(): string {
		return this.file;
	}

	async save(rec: DomainInsertUndoRecord): Promise<void> {
		await this.adapter.write(this.file, JSON.stringify(rec));
	}

	async load(): Promise<DomainInsertUndoRecord | null> {
		try {
			if (!(await this.adapter.exists(this.file))) return null;
			const raw = JSON.parse(await this.adapter.read(this.file)) as Partial<DomainInsertUndoRecord>;
			if (typeof raw.path !== "string" || typeof raw.before !== "string" || typeof raw.after !== "string") {
				return null;
			}
			return {
				path: raw.path,
				before: raw.before,
				after: raw.after,
				at: typeof raw.at === "number" ? raw.at : 0,
				domainId: typeof raw.domainId === "string" ? raw.domainId : "",
				domainName: typeof raw.domainName === "string" ? raw.domainName : "领域",
			};
		} catch {
			return null;
		}
	}

	async clear(): Promise<void> {
		try {
			if (await this.adapter.exists(this.file)) await this.adapter.remove(this.file);
		} catch (e) {
		  /* 删除失败不影响主流程 */
		  swallow('core/domain-insert-undo:silent', e)
		}
	}
}

export interface UndoDomainInsertResult {
	ok: boolean;
	message: string;
}

export async function undoLastDomainInsert(
	app: App,
	storageDir: string,
): Promise<UndoDomainInsertResult> {
	// 整段兜底：命令在「没有活动笔记 / 数据目录未就绪」时也必须安静返回，
	// 不能把异常抛成未接住的 Promise 拒绝（命令逐条触发守卫会判真缺陷）。
	try {
		const store = new DomainInsertUndoStore(app.vault.adapter, storageDir);
		const rec = await store.load();
		if (!rec) return { ok: false, message: "没有可撤销的领域插入" };
		const f = app.vault.getAbstractFileByPath(rec.path);
		if (!(f instanceof TFile)) {
			return { ok: false, message: `原文件已不存在或已改名：${rec.path}` };
		}
		let now = "";
		try {
			now = await app.vault.read(f);
		} catch (e) {
			return { ok: false, message: `读取文件失败：${String(e)}` };
		}
		if (now !== rec.after) {
			return {
				ok: false,
				message: "这篇文档在插入后又被改过，为避免覆盖你的编辑，已拒绝撤销（可手动删掉那两行）",
			};
		}
		await app.vault.modify(f, rec.before);
		await store.clear();
		return { ok: true, message: `已撤销「${rec.domainName}」的插入，收藏行号也随正文回到原位` };
	} catch (e) {
		return { ok: false, message: `撤销失败：${e instanceof Error ? e.message : String(e)}` };
	}
}
