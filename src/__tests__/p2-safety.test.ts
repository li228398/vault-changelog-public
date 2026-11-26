/**
 * P2 安全加固的回归测试（v2026.11.03）
 * ------------------------------------------------------------------
 * ① **撤销排版整理的 mtime 守卫**：
 *    排版整理之后你又编辑过这篇的话，撤销会把你的新编辑一起抹掉 → 整篇还原 = 真破坏。
 *    所以撤销前必须比对"整理完成时的 mtime"，对不上的**跳过**（宁可不撤，也不吞掉你的编辑）。
 *
 * ② **批量清理的数量上限 + 二次确认**。
 */
import fs from "fs";
import path from "path";
import { TFile } from "obsidian";
import { undoLint } from "../commands/linter";
import { lintText } from "../core/linter";

const SRC = path.resolve(__dirname, "..");

function readSrc(rel: string): string {
	return fs.readFileSync(path.join(SRC, rel), "utf8");
}

// ───────────────── ① 撤销排版整理的 mtime 守卫 ─────────────────

function mkPlugin(opts: { mtime: number; current: string }) {
	// 必须是真 TFile 实例：undoLint 内部用 `file instanceof TFile` 判存在
	const file = new TFile() as any;
	file.path = "a.md";
	file.name = "a.md";
	file.extension = "md";
	file.stat = { mtime: opts.mtime, ctime: opts.mtime };
	let disk = opts.current;
	const app: any = {
		vault: {
			cachedRead: jest.fn(async () => disk),
			modify: jest.fn(async (_f: any, next: string) => {
				disk = next;
			}),
			getAbstractFileByPath: jest.fn(() => file),
		},
		workspace: { getActiveViewOfType: jest.fn(() => null) },
	};
	const plugin: any = {
		app,
		lastLintUndo: {
			items: [{ path: "a.md", before: "整理前的内容\n", mtimeAfter: 1000 }],
		},
		linter: { markSelfWrite: jest.fn() },
	};
	return { plugin, file, getDisk: () => disk };
}

describe("撤销排版整理 · mtime 守卫（P2）", () => {
	it("★ 整理之后文件又被改过 → 跳过，不把你的新编辑回滚掉", async () => {
		const h = mkPlugin({ mtime: 1000 + 5000, current: "你后来改的内容\n" });
		await undoLint(h.plugin);
		expect(h.plugin.app.vault.modify).not.toHaveBeenCalled();
		expect(h.getDisk()).toBe("你后来改的内容\n");
	});

	it("整理之后没再改过 → 正常还原", async () => {
		const h = mkPlugin({ mtime: 1000, current: "整理后的内容\n" });
		await undoLint(h.plugin);
		expect(h.plugin.app.vault.modify).toHaveBeenCalledTimes(1);
		expect(h.getDisk()).toBe("整理前的内容\n");
	});

	it("mtime 差异在 1 秒容差内（文件系统精度参差）→ 视为没改", async () => {
		const h = mkPlugin({ mtime: 1000 + 900, current: "整理后的内容\n" });
		await undoLint(h.plugin);
		expect(h.plugin.app.vault.modify).toHaveBeenCalledTimes(1);
		expect(h.getDisk()).toBe("整理前的内容\n");
	});

	it("没有 mtime 基线的旧记录 → 保持旧行为（能还原）", async () => {
		const h = mkPlugin({ mtime: 999999, current: "整理后的内容\n" });
		h.plugin.lastLintUndo.items = [{ path: "a.md", before: "整理前的内容\n" }];
		await undoLint(h.plugin);
		expect(h.plugin.app.vault.modify).toHaveBeenCalledTimes(1);
		expect(h.getDisk()).toBe("整理前的内容\n");
	});

	it("整理记录里必须带 mtime 基线（否则撤销无法判断）", () => {
		const src = readSrc("commands/linter.ts");
		expect(src).toMatch(/mtimeAfter\?: number/);
		expect(src).toMatch(/mtimeAfter:\s*file\.stat\?\.mtime/);
	});
});

// ───────────────── ② 批量清理的上限 + 二次确认 ─────────────────

describe("批量清理 · 上限 + 二次确认（P2）", () => {
	it("必须有单批上限常量", () => {
		const src = readSrc("views/capture-inbox-view.ts");
		expect(src).toMatch(/CLEANUP_BATCH_LIMIT\s*=\s*\d+/);
		expect(src).toMatch(/paths\.length > CLEANUP_BATCH_LIMIT/);
	});

	it("必须走 confirmAction 二次确认，且确认被拒就不删", () => {
		const src = readSrc("views/capture-inbox-view.ts");
		const fn = src.slice(src.indexOf("private async batchCleanupSelected"));
		expect(fn).toContain("confirmAction");
		expect(fn).toMatch(/if \(!confirmed\) return;/);
		// 确认必须发生在删除之前（锚点用真实调用，注释里也出现了 vault.delete 字样）
		expect(fn.indexOf("confirmAction")).toBeLessThan(fn.indexOf("await this.app.vault.delete"));
	});

	it("确认文案要说清是「进回收站、可恢复」（不能写成永久删除）", () => {
		const src = readSrc("views/capture-inbox-view.ts");
		const fn = src.slice(src.indexOf("private async batchCleanupSelected"));
		expect(fn).toContain("可恢复");
	});
// ───────────────── M6 · 排版整理不覆盖手写属性 ─────────────────

describe("排版整理 · 不覆盖手写属性（M6）", () => {
	const MTIME = new Date("2026-11-03T10:00:00").getTime();
	const RULES = {
		writeModified: true,
		writeCreated: false,
		propName: "修改",
		createdPropName: "创建",
		dateFormat: "minute" as const,
		blankAfterFrontmatter: true,
		blankBeforeHeading: true,
		blankAfterHeading: true,
		collapseBlankLines: true,
		trailingNewline: true,
		trimTrailingSpaces: true,
		collapseSpaces: true,
	};

	it("★ 已有「修改」属性 → 绝不覆盖你手写的值", () => {
		const raw = "---\n修改: 2020-01-01 我自己写的\n---\n\n正文\n";
		const r = lintText(raw, MTIME, RULES);
		expect(r.next).toContain("修改: 2020-01-01 我自己写的");
		expect(r.next).not.toContain("2026-11-03 10:00");
	});

	it("缺失「修改」属性 → 才写入文件修改时间", () => {
		const raw = "---\ntitle: A\n---\n\n正文\n";
		const r = lintText(raw, MTIME, RULES);
		expect(r.next).toContain("修改:");
		expect(r.next).toContain("2026-11-03 10:00");
	});

	it("已有「修改」属性 → 不产生任何无谓改动（幂等）", () => {
		const raw = "---\n修改: 2020-01-01\n---\n\n正文\n";
		const r = lintText(raw, MTIME, RULES);
		expect(r.changed).toBe(false);
	});

	it("规则实现：修改属性必须走 onlyIfMissing", () => {
		const src = readSrc("core/linter.ts");
		expect(src).toMatch(/writeModified[\s\S]{0,900}onlyIfMissing: true/);
	});
});

});
