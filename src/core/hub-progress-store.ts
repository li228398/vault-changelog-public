/**
 * 整理进度快照存储（与 hub-progress-trend.ts 配套）
 * ------------------------------------------------------------------
 * 单文件 JSON：`{ "points": ProgressPoint[] }`，同日覆盖，最多保留 180 天。
 * 只写本插件目录（manifest.dir 优先，回落 configDir/plugins/<id>），绝不碰其它插件。
 * 所有 IO 失败都吞掉并返回空/不写——中枢是锦上添花，不能因快照把界面带崩。
 */
import { normalizePath } from "obsidian";
import { swallow } from "./swallow";
import type { ProgressPoint } from "./hub-progress-trend";

const STORE_FILE = "hub-progress-history.json";
const MAX_POINTS = 180;

interface AdapterLike {
	exists(path: string): Promise<boolean>;
	read(path: string): Promise<string>;
	write(path: string, data: string): Promise<void>;
	mkdir(path: string): Promise<void>;
}

function storePath(app: any): string | null {
	const manifestDir = app?.plugins?.plugins?.["vault-changelog"]?.manifest?.dir
		?? app?.manifest?.dir;
	const configDir = app?.vault?.configDir ?? ".obsidian";
	const base = typeof manifestDir === "string" && manifestDir
		? manifestDir
		: normalizePath(`${configDir}/plugins/vault-changelog`);
	return normalizePath(`${base}/${STORE_FILE}`);
}

/** 读历史快照；任何失败返回 []（不伪造数据） */
export async function loadProgressHistory(app: any): Promise<ProgressPoint[]> {
	const adapter = app?.vault?.adapter as AdapterLike | undefined;
	const fp = storePath(app);
	if (!adapter || !fp) return [];
	try {
		if (!(await adapter.exists(fp))) return [];
		const raw = JSON.parse(await adapter.read(fp)) as any;
		const points = Array.isArray(raw?.points) ? raw.points : [];
		return points.filter((p: any) =>
			p && typeof p.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(p.day)
			&& typeof p.ratio === "number" && Number.isFinite(p.ratio),
		);
	} catch (e) {
		swallow("core/hub-progress-store:load", e);
		return [];
	}
}

/**
 * 写入今日快照（同日覆盖 + 裁剪到 180 天）。写失败静默，不影响调用方。
 * @returns 是否成功写入
 */
export async function saveTodaySnapshot(app: any, point: ProgressPoint): Promise<boolean> {
	const adapter = app?.vault?.adapter as AdapterLike | undefined;
	const fp = storePath(app);
	if (!adapter || !fp) return false;
	try {
		const existing = await loadProgressHistory(app);
		const filtered = existing.filter((p) => p.day !== point.day);
		filtered.push(point);
		filtered.sort((a, b) => a.day.localeCompare(b.day));
		const kept = filtered.slice(-MAX_POINTS);
		await adapter.write(fp, JSON.stringify({ points: kept }, null, 2));
		return true;
	} catch (e) {
		swallow("core/hub-progress-store:save", e);
		return false;
	}
}
