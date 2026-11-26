/**
 * S4 写正文闸门：整批撤销 + 冻结异常自动恢复（S0 回滚演练查出的那个缺口）。
 *
 * - 快照独立落盘 `.repo-dashboard/normalize-batch-undo.json`，不进 data.json；
 * - 撤销前**先全量校验**所有文件仍是归一后的内容，有一篇被改过就整批拒绝（绝不半还原）；
 * - 冻结自动收录用 try/finally 保证恢复原值，且不 saveSettings，避免把临时值写进配置。
 */
import { App, TFile, normalizePath, type DataAdapter } from "obsidian";
import type { EventsStore } from "../events";
import { swallow } from './/swallow'

export const NORMALIZE_UNDO_FILE = "normalize-batch-undo.json";

export interface NormalizeFileSnapshot {
	path: string;
	before: string;
	after: string;
}

export interface NormalizeEventPatch {
	id: string;
	levelBefore?: number;
	levelAfter?: number;
}

export interface NormalizeBatchRecord {
	id: string;
	at: number;
	files: NormalizeFileSnapshot[];
	eventPatches: NormalizeEventPatch[];
	/** 冻结前的设置值，仅作诊断留痕；恢复由 finally 用局部变量完成。 */
	captureEnabledBefore: boolean | undefined;
}

export class NormalizeTransactionStore {
	private readonly file: string;

	constructor(private adapter: DataAdapter, storageDir = ".repo-dashboard") {
		const dir = (storageDir || ".repo-dashboard").replace(/\/+$/, "");
		this.file = normalizePath(`${dir}/${NORMALIZE_UNDO_FILE}`);
	}

	get filePath(): string {
		return this.file;
	}

	async save(rec: NormalizeBatchRecord): Promise<void> {
		await this.adapter.write(this.file, JSON.stringify(rec));
	}

	async load(): Promise<NormalizeBatchRecord | null> {
		try {
			if (!(await this.adapter.exists(this.file))) return null;
			const raw = JSON.parse(await this.adapter.read(this.file)) as Partial<NormalizeBatchRecord>;
			if (!Array.isArray(raw.files)) return null;
			const files = raw.files.filter(
				(f): f is NormalizeFileSnapshot =>
					!!f && typeof f.path === "string" &&
					typeof f.before === "string" && typeof f.after === "string",
			);
			return {
				id: typeof raw.id === "string" ? raw.id : "",
				at: typeof raw.at === "number" ? raw.at : 0,
				files,
				eventPatches: Array.isArray(raw.eventPatches) ? raw.eventPatches : [],
				captureEnabledBefore: raw.captureEnabledBefore,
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
		  swallow('core/normalize-transaction:silent', e)
		}
	}
}

/**
 * 冻结自动收录：`outline-capture-runtime.enabled()` 实时读设置，所以临时置 false 即冻结。
 * finally 无条件恢复，哪怕写入中途抛异常也不会把用户的收录开关永久关掉。
 */
export async function withCaptureFrozen<T>(
	settings: { outlineCaptureEnabled?: boolean },
	fn: () => Promise<T>,
): Promise<T> {
	const before = settings.outlineCaptureEnabled;
	settings.outlineCaptureEnabled = false;
	try {
		return await fn();
	} finally {
		settings.outlineCaptureEnabled = before;
	}
}

export interface UndoResult {
	ok: boolean;
	message: string;
}

export async function undoLastNormalizeBatch(
	app: App,
	events: EventsStore,
	storageDir: string,
): Promise<UndoResult> {
	try {
		const store = new NormalizeTransactionStore(app.vault.adapter, storageDir);
		const rec = await store.load();
		if (!rec || !rec.files.length) {
			return { ok: false, message: "没有可撤销的格式归一批次" };
		}
		const targets: Array<{ f: TFile; before: string }> = [];
		for (const s of rec.files) {
			const f = app.vault.getAbstractFileByPath(s.path);
			if (!(f instanceof TFile)) {
				return { ok: false, message: `原文件已不存在或已改名：${s.path}` };
			}
			const now = await app.vault.read(f);
			if (now !== s.after) {
				return {
					ok: false,
					message: `${s.path} 在归一后又被改过，为避免覆盖你的编辑，整批撤销已取消（一篇都没还原）`,
				};
			}
			targets.push({ f, before: s.before });
		}
		for (const t of targets) await app.vault.modify(t.f, t.before);
		if (rec.eventPatches.length) {
			await events.updateMany(rec.eventPatches.map((p) => ({
				id: p.id,
				patch: { level: p.levelBefore },
			})));
		}
		await store.clear();
		return {
			ok: true,
			message: `已整批撤销 ${targets.length} 篇，正文与条目层级都回到归一前`,
		};
	} catch (e) {
		return { ok: false, message: `撤销失败：${e instanceof Error ? e.message : String(e)}` };
	}
}
