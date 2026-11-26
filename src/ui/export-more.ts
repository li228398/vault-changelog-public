// 增强导出门类（三.D）：在原有 Markdown / ZIP 之外，新增 CSV、JSON、HTML 自包含年报、iCal 写作日历。
// 全部基于 ChangeSource 的只读查询，写入 vault 的 .repo-dashboard/exports/ 目录，纯本地、无网络。

import { App, TFile, normalizePath, Notice } from "obsidian";
import type { ChangeSource, FileChange } from "../models";
import type { ExportRecord } from "./export-zip";
import { resolveExportDir, writeExport } from "./export";
import { dateKey } from "../utils/date";

interface RangeOpts {
	from: string; // YYYY-MM-DD
	to: string; // YYYY-MM-DD
	statuses?: string[]; // 为空表示不过滤（含删除）
	folders?: string[]; // 三.F 正向聚合：只含这些文件夹下的变动
	tags?: string[]; // 三.F 正向聚合：只含带这些标签的笔记变动
	/** 导出成功后回调，用于记录「最近导出」。 */
	onExported?: (rec: ExportRecord) => void;
	/** 自定义导出目录（相对 vault 根）；留空回退默认 .repo-dashboard/exports */
	exportDir?: string;
}

/** 把 from~to 跨月范围里的变动按状态 + 文件夹/标签过滤后收集出来。 */
export async function collectRange(
	app: App,
	src: ChangeSource,
	opts: RangeOpts,
): Promise<FileChange[]> {
	const { from, to, statuses, folders, tags } = opts;
	let out: FileChange[] = [];
	let [y, m] = from.slice(0, 7).split("-").map(Number);
	const end = to.slice(0, 7);
	for (;;) {
		const month = `${y}-${String(m).padStart(2, "0")}`;
		const changes = await src.getFileChanges({ month });
		for (const c of changes) {
			const day = c.timestamp.slice(0, 10);
			if (day < from || day > to) continue;
			if (statuses && statuses.length && !statuses.includes(c.status)) continue;
			out.push(c);
		}
		if (month >= end) break;
		m++;
		if (m > 12) {
			m = 1;
			y++;
		}
	}
	out.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
	if (folders?.length || tags?.length) {
		out = out.filter((c) => matchFilter(app, c, folders ?? [], tags ?? []));
	}
	return out;
}

/** 文件夹前缀 + 标签匹配（与看板 buildFilterCard 逻辑一致）。 */
function matchFilter(
	app: App,
	c: FileChange,
	folders: string[],
	tags: string[],
): boolean {
	if (folders.length) {
		const ok = folders.some(
			(f) => c.path === f || c.path.startsWith(f.endsWith("/") ? f : f + "/"),
		);
		if (!ok) return false;
	}
	if (tags.length) {
		const file = app.vault.getAbstractFileByPath(c.path);
		let fileTags: string[] = [];
		if (file instanceof TFile) {
			const raw = app.metadataCache.getFileCache(file)?.frontmatter?.tags;
			if (Array.isArray(raw)) fileTags = raw.map(String);
			else if (typeof raw === "string") fileTags = raw.split(/\s+/).filter(Boolean);
		}
		const norm = fileTags.map((t) => t.replace(/^#/, "").toLowerCase());
		if (!tags.some((t) => norm.includes(t.toLowerCase()))) return false;
	}
	return true;
}

/** 写文本文件到导出目录并提示（支持外部绝对路径，不污染仓库）。 */
async function writeText(app: App, name: string, text: string, dir?: string): Promise<string> {
	const outDir = resolveExportDir(app, dir);
	const res = await writeExport(app, outDir, name, text);
	new Notice(
		res.external
			? `Vault Changelog：已导出到仓库外部 ${res.archivePath}`
			: `Vault Changelog：已导出 ${res.archivePath}`,
	);
	return res.archivePath;
}

const STATUS_CN: Record<string, string> = {
	added: "新增",
	modified: "修改",
	deleted: "删除",
	renamed: "重命名",
	moved: "移动",
};

/** CSV：表格分析友好，含日期/路径/状态/行与字数。 */
export async function exportRangeCSV(
	app: App,
	src: ChangeSource,
	opts: RangeOpts,
): Promise<void> {
	const changes = await collectRange(app, src, opts);
	const header = "日期,路径,状态,新增行,删除行,净字数";
	const rows = changes.map((c) => {
		const net = c.netWords ?? 0;
		return [
			c.timestamp.slice(0, 10),
			`"${c.path.replace(/"/g, '""')}"`,
			STATUS_CN[c.status] ?? c.status,
			c.addedLines ?? 0,
			c.removedLines ?? 0,
			net,
		].join(",");
	});
	const csv = [header, ...rows].join("\n");
	const name = `变动_${opts.from}_${opts.to}.csv`;
	const path = await writeText(app, name, "﻿" + csv, opts.exportDir); // BOM 便于 Excel 识别中文
	opts.onExported?.({
		from: opts.from,
		to: opts.to,
		at: new Date().toISOString(),
		count: changes.length,
		archivePath: path,
		format: "csv",
	});
}

/** JSON：完整结构化数据，供外部程序 / Dataview 风格二次处理。 */
export async function exportRangeJSON(
	app: App,
	src: ChangeSource,
	opts: RangeOpts,
): Promise<void> {
	const changes = await collectRange(app, src, opts);
	const payload = {
		plugin: "vault-changelog",
		from: opts.from,
		to: opts.to,
		statuses: opts.statuses ?? "all",
		count: changes.length,
		changes,
	};
	const name = `变动_${opts.from}_${opts.to}.json`;
	const path = await writeText(app, name, JSON.stringify(payload, null, 2), opts.exportDir);
	opts.onExported?.({
		from: opts.from,
		to: opts.to,
		at: new Date().toISOString(),
		count: changes.length,
		archivePath: path,
		format: "json",
	});
}

/** iCal（.ics）：把有变动的日子作为全天事件，生成写作打卡日历。 */
export async function exportStreakICS(
	app: App,
	src: ChangeSource,
	opts: RangeOpts,
): Promise<void> {
	const changes = await collectRange(app, src, opts);
	const days = new Map<string, number>();
	for (const c of changes) {
		const d = c.timestamp.slice(0, 10);
		days.set(d, (days.get(d) ?? 0) + 1);
	}
	const lines: string[] = [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Vault Changelog//Writing Streak//CN",
		"CALSCALE:GREGORIAN",
	];
	for (const [day, n] of [...days.entries()].sort()) {
		lines.push("BEGIN:VEVENT");
		lines.push(`UID:vc-${day}@vault-changelog`);
		lines.push(`DTSTART;VALUE=DATE:${day.replace(/-/g, "")}`);
		lines.push(`SUMMARY:Vault Changelog 写作打卡（${n} 处变动）`);
		lines.push("END:VEVENT");
	}
	lines.push("END:VCALENDAR");
	const name = `写作日历_${opts.from}_${opts.to}.ics`;
	const path = await writeText(app, name, lines.join("\r\n"), opts.exportDir);
	opts.onExported?.({
		from: opts.from,
		to: opts.to,
		at: new Date().toISOString(),
		count: days.size,
		archivePath: path,
		format: "ics",
	});
}

/** HTML 自包含年报：内联样式，含概览、活跃热力图、高产文件榜。 */
export async function exportAnnualHTML(
	app: App,
	src: ChangeSource,
	opts: RangeOpts,
): Promise<void> {
	const changes = await collectRange(app, src, opts);
	const daily = new Map<string, number>();
	for (const c of changes) {
		const d = c.timestamp.slice(0, 10);
		daily.set(d, (daily.get(d) ?? 0) + 1);
	}

	let adds = 0;
	let mods = 0;
	let dels = 0;
	let netWords = 0;
	for (const c of changes) {
		if (c.status === "added") adds++;
		else if (c.status === "modified") mods++;
		else if (c.status === "deleted") dels++;
		netWords += c.netWords || 0;
	}

	// 高产文件榜（按变动次数）
	const byFile = new Map<string, number>();
	for (const c of changes) byFile.set(c.path, (byFile.get(c.path) ?? 0) + 1);
	const top = [...byFile.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);

	// 热力图：按天画方块，强度 = 当日变动数
	const maxCount = Math.max(1, ...daily.values());
	const cells: string[] = [];
	let cur = new Date(opts.from + "T00:00:00");
	const end = new Date(opts.to + "T00:00:00");
	while (cur <= end) {
		// 必须用本地日期键：cur 由 "YYYY-MM-DDT00:00:00"（本地）构造，toISOString() 会转 UTC，
		// 东八区下整体回退一天 → 热力图起始格跑出范围、末日丢失、每天方块错位一天。
		const key = dateKey(cur);
		const n = daily.get(key) ?? 0;
		const opacity = n === 0 ? 0.08 : 0.2 + 0.8 * (n / maxCount);
		cells.push(
			`<div class="cell" title="${key}：${n} 处变动" style="background:rgba(46,160,67,${opacity.toFixed(2)})"></div>`,
		);
		cur.setDate(cur.getDate() + 1);
	}

	const topRows = top
		.map(
			([p, n], i) =>
				`<tr><td>${i + 1}</td><td class="path">${escapeHtml(p)}</td><td>${n}</td></tr>`,
		)
		.join("");

	const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Vault Changelog 变动年报 ${opts.from} ~ ${opts.to}</title>
<style>
body{font-family:-apple-system,"PingFang SC",Segoe UI,sans-serif;background:#f6f7f9;color:#222;margin:0;padding:32px;}
.wrap{max-width:860px;margin:0 auto;background:#fff;border-radius:12px;padding:28px 32px;box-shadow:0 2px 12px rgba(0,0,0,.06);}
h1{margin:0 0 4px;font-size:22px;}
.sub{color:#888;margin-bottom:20px;font-size:13px;}
.cards{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:24px;}
.card{flex:1;min-width:120px;background:#f4f8f4;border:1px solid #e3efe3;border-radius:10px;padding:14px 16px;}
.card .n{font-size:24px;font-weight:700;color:#2ea043;}
.card .l{font-size:12px;color:#667;}
.heat{display:flex;flex-wrap:wrap;gap:3px;margin:8px 0 4px;}
.cell{width:13px;height:13px;border-radius:3px;}
table{width:100%;border-collapse:collapse;font-size:13px;margin-top:8px;}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #eee;}
th{color:#888;font-weight:600;}
.path{font-family:ui-monospace,Menlo,monospace;font-size:12px;word-break:break-all;}
.sec{margin-top:24px;}
</style></head>
<body><div class="wrap">
<h1>Vault Changelog 变动年报</h1>
<div class="sub">${escapeHtml(opts.from)} ~ ${escapeHtml(opts.to)} ｜ 共 ${changes.length} 处变动</div>
<div class="cards">
<div class="card"><div class="n">${adds}</div><div class="l">新增</div></div>
<div class="card"><div class="n">${mods}</div><div class="l">修改</div></div>
<div class="card"><div class="n">${dels}</div><div class="l">删除</div></div>
<div class="card"><div class="n">${netWords}</div><div class="l">净字数</div></div>
<div class="card"><div class="n">${daily.size}</div><div class="l">写作天数</div></div>
</div>
<div class="sec"><h3>每日活跃热力图</h3><div class="heat">${cells.join("")}</div></div>
<div class="sec"><h3>高产文件榜（Top 15）</h3>
<table><thead><tr><th>#</th><th>路径</th><th>变动次数</th></tr></thead><tbody>${topRows}</tbody></table>
</div>
</div></body></html>`;

	const name = `变动年报_${opts.from}_${opts.to}.html`;
	const path = await writeText(app, name, html, opts.exportDir);
	opts.onExported?.({
		from: opts.from,
		to: opts.to,
		at: new Date().toISOString(),
		count: changes.length,
		archivePath: path,
		format: "html-web",
	});
}

function escapeHtml(s: string): string {
	return s.replace(/[&<>"']/g, (c) =>
		c === "&"
			? "&amp;"
			: c === "<"
				? "&lt;"
				: c === ">"
					? "&gt;"
					: c === '"'
						? "&quot;"
						: "&#39;",
	);
}

/** 顶层文件夹（用于导出网页的文件夹分布）。 */
function topFolder(path: string): string {
	const norm = path.replace(/\\/g, "/");
	const i = norm.lastIndexOf("/");
	return i >= 0 ? norm.slice(0, i) : "(根)";
}

/**
 * 导出「变动网页」：把 from~to 的变动生成单文件、自包含的分享页（可发布到任意静态托管）。
 * 在年报 HTML 基础上增强：概览卡 + 每日热力图 + 文件夹分布条 + 按日分组的变动明细。
 */
export async function exportChangelogHTML(
	app: App,
	src: ChangeSource,
	opts: RangeOpts,
): Promise<void> {
	const changes = await collectRange(app, src, opts);

	let adds = 0;
	let mods = 0;
	let dels = 0;
	let netWords = 0;
	const daily = new Map<string, number>();
	const byFile = new Map<string, number>();
	const byFolder = new Map<string, number>();
	for (const c of changes) {
		const d = c.timestamp.slice(0, 10);
		daily.set(d, (daily.get(d) ?? 0) + 1);
		byFile.set(c.path, (byFile.get(c.path) ?? 0) + 1);
		const f = topFolder(c.path);
		byFolder.set(f, (byFolder.get(f) ?? 0) + 1);
		if (c.status === "added") adds++;
		else if (c.status === "modified") mods++;
		else if (c.status === "deleted") dels++;
		netWords += c.netWords || 0;
	}

	const maxCount = Math.max(1, ...daily.values());
	const cells: string[] = [];
	let cur = new Date(opts.from + "T00:00:00");
	const end = new Date(opts.to + "T00:00:00");
	while (cur <= end) {
		// 必须用本地日期键：cur 由 "YYYY-MM-DDT00:00:00"（本地）构造，toISOString() 会转 UTC，
		// 东八区下整体回退一天 → 热力图起始格跑出范围、末日丢失、每天方块错位一天。
		const key = dateKey(cur);
		const n = daily.get(key) ?? 0;
		const opacity = n === 0 ? 0.08 : 0.2 + 0.8 * (n / maxCount);
		cells.push(
			`<div class="cell" title="${key}：${n} 处变动" style="background:rgba(46,160,67,${opacity.toFixed(2)})"></div>`,
		);
		cur.setDate(cur.getDate() + 1);
	}

	// 文件夹分布条（Top 8）
	const folderTotal = changes.length || 1;
	const folderRows = [...byFolder.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 8)
		.map(([f, n]) => {
			const pct = Math.round((n / folderTotal) * 100);
			return `<div class="frow"><span class="fl">${escapeHtml(f)}</span><span class="ft"><span class="fbar" style="width:${pct}%"></span></span><span class="fv">${n} · ${pct}%</span></div>`;
		})
		.join("");

	// 按日分组的变动明细
	const byDay = new Map<string, FileChange[]>();
	for (const c of changes) {
		const d = c.timestamp.slice(0, 10);
		if (!byDay.has(d)) byDay.set(d, []);
		byDay.get(d)!.push(c);
	}
	const dayBlocks = [...byDay.entries()]
		.sort((a, b) => (a[0] < b[0] ? 1 : -1))
		.map(([day, list]) => {
			const rows = list
				.map((c) => {
					const st = STATUS_CN[c.status] ?? c.status;
					const cls = c.status === "added" ? "add" : c.status === "deleted" ? "del" : "mod";
					return `<li class="${cls}"><span class="st">${st}</span><span class="p">${escapeHtml(c.path)}</span><span class="w">${c.netWords ?? 0} 字</span></li>`;
				})
				.join("");
			return `<div class="day"><div class="dh">${day} · ${list.length} 处</div><ul>${rows}</ul></div>`;
		})
		.join("");

	const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Vault Changelog 变动网页 ${opts.from} ~ ${opts.to}</title>
<style>
body{font-family:-apple-system,"PingFang SC",Segoe UI,sans-serif;background:#f6f7f9;color:#222;margin:0;padding:32px;}
.wrap{max-width:880px;margin:0 auto;background:#fff;border-radius:12px;padding:28px 32px;box-shadow:0 2px 12px rgba(0,0,0,.06);}
h1{margin:0 0 4px;font-size:22px;}
.sub{color:#888;margin-bottom:20px;font-size:13px;}
.cards{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:24px;}
.card{flex:1;min-width:110px;background:#f4f8f4;border:1px solid #e3efe3;border-radius:10px;padding:14px 16px;}
.card .n{font-size:24px;font-weight:700;color:#2ea043;}
.card .l{font-size:12px;color:#667;}
.heat{display:flex;flex-wrap:wrap;gap:3px;margin:8px 0 4px;}
.cell{width:13px;height:13px;border-radius:3px;}
.sec{margin-top:24px;}
.sec h3{font-size:15px;margin:0 0 8px;}
.frow{display:grid;grid-template-columns:160px 1fr 90px;gap:8px;align-items:center;font-size:13px;margin:4px 0;}
.fl{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#445;}
.ft{background:#eef3ee;border-radius:5px;height:10px;overflow:hidden;}
.fbar{display:block;height:100%;background:#2ea043;}
.fv{color:#889;text-align:right;font-size:12px;}
.day{margin:14px 0;border-top:1px solid #f0f0f0;padding-top:10px;}
.dh{font-weight:600;font-size:14px;color:#334;margin-bottom:6px;}
ul{list-style:none;margin:0;padding:0;}
li{display:flex;gap:10px;align-items:center;padding:4px 6px;border-radius:6px;font-size:13px;}
li.add{background:#f0f9f1;} li.del{background:#fdf0f0;} li.mod{background:#f7f7f7;}
.st{width:36px;font-size:12px;color:#667;}
.p{font-family:ui-monospace,Menlo,monospace;font-size:12px;word-break:break-all;flex:1;}
.w{color:#889;font-size:12px;white-space:nowrap;}
</style></head>
<body><div class="wrap">
<h1>Vault Changelog 变动网页</h1>
<div class="sub">${escapeHtml(opts.from)} ~ ${escapeHtml(opts.to)} ｜ 共 ${changes.length} 处变动 ｜ 可发布到任意静态托管</div>
<div class="cards">
<div class="card"><div class="n">${adds}</div><div class="l">新增</div></div>
<div class="card"><div class="n">${mods}</div><div class="l">修改</div></div>
<div class="card"><div class="n">${dels}</div><div class="l">删除</div></div>
<div class="card"><div class="n">${netWords}</div><div class="l">净字数</div></div>
<div class="card"><div class="n">${daily.size}</div><div class="l">写作天数</div></div>
</div>
<div class="sec"><h3>每日活跃热力图</h3><div class="heat">${cells.join("")}</div></div>
${folderRows ? `<div class="sec"><h3>文件夹分布</h3>${folderRows}</div>` : ""}
<div class="sec"><h3>变动明细（按日）</h3>${dayBlocks}</div>
</div></body></html>`;

	const name = `变动网页_${opts.from}_${opts.to}.html`;
	const path = await writeText(app, name, html, opts.exportDir);
	opts.onExported?.({
		from: opts.from,
		to: opts.to,
		at: new Date().toISOString(),
		count: changes.length,
		archivePath: path,
		format: "html-web",
	});
}
