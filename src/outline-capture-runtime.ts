/**
 * 「大纲条目自动收录」运行时（2026-10-14，用户场景驱动）。
 *
 * 入口：
 * 日期口径（**2026-10-23 用户定**，一句话：条目记的是「这一节产生的时间」，不是后续修改时间）：
 *  ① **导入/新建文件**（整篇进来，里面的大纲没有各自的时间信息）→ date = **文件的创建时间**：
 *     frontmatter 写了最初创建时间（`created` 等）就用它，否则用文件 ctime
 *     —— 对新导入的笔记来说，进库那一刻就是它的创建时间。
 *  ② **在文档里自己写/粘贴产生的新标题** → date = **这个标题被写下的那天**（不是文件的创建日：
 *     文件可能是几天前写的，但这一节是今天写的）。
 *  ③ 两种都不看**修改**：改已有标题的正文不会再冒出新条目，已有条目的日期也不会被刷新。
 *
 * 入口：
 *  ① **新建文件**（导入 md / Obsidian 内复制文件 / 同步落地）：vault.create → 防抖 5s
 *     聚合（一次批量导入多篇只弹一次框）→ 每篇扫大纲标题（H1–H6）→ 预览框（用户逐条勾选
 *     接受/拒绝，都留痕）→ 按标题建条目，date = 文件创建时间（见上）。
 *  ② **粘贴文本**（从别处复制一大段含多个标题的收录文本粘进文档）：editor-paste →
 *     只解析这段粘贴文本 → 有标题才动作；默认**静默收录 + 可撤销**（粘贴是强意图，
 *     弹窗会烦死），也可切「弹确认」或「关」。
 *  ③ **手动兜底**（关着 Obsidian 时导入的文件不会触发 create）：视图按钮按**文件创建时间**扫
 *     「某天创建且未收录」的文档 → 同一个预览框。
 *  ④ **编辑文档时补收新增标题**（2026-10-15 用户要求「手打/复制新建的大纲自动打上日期」）：
 *     vault.modify → 防抖 1.5s → 只把「当前还没收录过、也没拒绝过」的标题**静默**写进
 *     events.json（date = 当天）。这样手打的笔记边写边增量进时间轴，不会再冒出全量弹框。
 *     **绝不抢跑导入预览框**：文件还在 create 聚合窗口 / 正在弹框时，modify 不动作。
 *
 * 铁律（2026-10-15 修订）：
 *  - 旧版「完全不监听 modify」→ 手打的大纲永远进不来（只能靠导入弹框）。现改为**只收真正新增**的标题，
 *    已是增量、且被 filterCaptured + 处理历史双重去重，不会刷屏；
 *  - **标题级条目**，一篇文档 N 个标题 = N 条；
 *  - **只到日期**（YYYY-MM-DD）；
 *  - 写入前一律去重（文件路径 + 标题原文），宁可重复（可删）不可漏；
 *  - 静默收录必须可撤销（命令「撤销上次大纲收录」，会话内有效）。
 */
import { App, Editor, MarkdownView, Notice, TAbstractFile, TFile } from "obsidian";
import { EventsStore, ChangelogEvent } from "./events";
import { captureDateFor, dateKey } from "./utils/date";
import {
	parseCaptureHeadings,
	parseSections,
	filterCaptured,
	fileBirthDate,
	isAlreadyCaptured,
	candidatesToEntries,
	countSelectedWords,
	DEFAULT_CAPTURE_MAX_LEVEL,
	type CaptureCandidate,
	type CaptureHeading,
	type CaptureSection,
} from "./core/outline-capture";
import { OutlineCaptureModal } from "./ui/outline-capture-modal";
import { fmtCount } from "./ui/components";
import {
	CaptureHistoryStore,
	filterByHistory,
	handledKeys,
	type CaptureHistoryItem,
} from "./core/outline-capture-history";
import { isAutoBackupFile } from "./core/auto-backup";
import { memoryBaseline, type BaselineLike } from "./core/capture-baseline";
import { swallow } from './core/swallow'

/** 设置里与本功能相关的字段（集中一处，避免散读）。 */
export interface OutlineCaptureSettings {
	outlineCaptureEnabled?: boolean;
	outlineCaptureMaxLevel?: number;
	outlineCapturePasteMode?: "silent" | "confirm" | "off";
	/** 「改名算同一条」窗口（秒）：0 = 关闭；缺省按 DEFAULT_RENAME_MERGE_SEC */
	outlineCaptureRenameMergeSec?: number;
}

/** create 聚合防抖：批量导入多篇时，只弹一次框。 */
const CREATE_DEBOUNCE_MS = 5000;
/** modify 防抖：编辑文档时同一文件 1.5s 内只扫一次新增标题。 */
const MODIFY_DEBOUNCE_MS = 1500;
/**
 * 「改名算同一条」窗口默认值（秒，2026-10-31 用户拍板 2 分钟；设置项可改，0 = 关闭）。
 *
 * 为什么需要：判据是「层级+标题」指纹，改标题就是新指纹 → 每次改名各写一条。
 * 实测血案：打拼音 `# guidang` 被保存收录，改成 `# 归档`、又改成 `# 未归档`，
 * **11 秒内留下 3 条**（前两条在正文里已不存在，字数只能显示「已失效」）。
 * 窗口内的改名视为打字/手滑的中间态 → 原地改那一条，不新增；超过窗口按真实改动留历史。
 */
export const DEFAULT_RENAME_MERGE_SEC = 120;

export class OutlineCaptureRuntime {
	private pending = new Map<string, TFile>();
	private timer: number | null = null;
	/** 正在走导入预览框的文件路径：modify 期间不抢跑静默收录。 */
	private popupPaths = new Set<string>();
	/** modify 防抖计时器（按文件路径）。 */
	private modifyTimers = new Map<string, number>();
	/** 上次（静默或确认）收录的条目 id，供「撤销上次收录」 */
	private lastCaptureIds: string[] = [];

	/** 文件基线：第一次见到的文件只登记、不产生条目（见 core/capture-baseline.ts）。 */
	private baseline: BaselineLike;

	constructor(
		private app: App,
		private events: EventsStore,
		/** 处理历史（同意/拒绝都留痕）：只写 outline-capture-history.json，不碰大纲条目 */
		private history: CaptureHistoryStore,
		private getSettings: () => OutlineCaptureSettings,
		/** 可选注入（生产走落盘实现；单测可传 memoryBaseline 预置"已知文件"） */
		baseline?: BaselineLike,
	) {
		this.baseline = baseline ?? memoryBaseline();
	}

	// ── 设置读取（带缺省，老 data.json 没有这些键也能跑）──

	private enabled(): boolean {
		return this.getSettings().outlineCaptureEnabled !== false;
	}

	private maxLevel(): number {
		const v = this.getSettings().outlineCaptureMaxLevel;
		return typeof v === "number" && v >= 1 && v <= 6 ? Math.round(v) : DEFAULT_CAPTURE_MAX_LEVEL;
	}

	private pasteMode(): "silent" | "confirm" | "off" {
		const v = this.getSettings().outlineCapturePasteMode;
		return v === "confirm" || v === "off" ? v : "silent";
	}

	/**
	 * 「改名算同一条」窗口（毫秒）。0 = 关闭（每次改名都新增一条）。
	 * ⚠️ 用 `??` 不用 `||`：0 是**有效值**（表示关闭），`||` 会把它当成没设。
	 */
	private renameMergeMs(): number {
		const v = this.getSettings().outlineCaptureRenameMergeSec ?? DEFAULT_RENAME_MERGE_SEC;
		if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return DEFAULT_RENAME_MERGE_SEC * 1000;
		return Math.round(v) * 1000;
	}

	/**
	 * S2：插入领域标题前后各调一次，把该文件「当前已有的标题指纹」登记为已知，
	 * 让静默收录不把领域 H1 当成新条目（等价于写入期间的冻结，但不改用户设置）。
	 * 与 S3 的解析期豁免叠加双保险。
	 */
	public async acknowledgeCurrentHeadings(file: TFile): Promise<void> {
		try {
			const sections = await this.sectionsOf(file);
			await this.baseline.set(file.path, {
				mtime: file.stat?.mtime ?? Date.now(),
				blocks: sections.map((s) => s.hash),
			});
		} catch (e) {
		  /* 基线登记失败不阻断插入：S3 的解析期豁免仍会挡住领域 H1 */
		  swallow('outline-capture-runtime:silent', e)
		}
	}

	// ── 入口 ①：新建文件 ──

	/** 由 main.ts 的 vault.on("create") 调用（md 才收；防抖聚合后弹一次框）。 */
	onFileCreate(f: TAbstractFile): void {
		if (!this.enabled()) return;
		if (!(f instanceof TFile) || f.extension !== "md") return;
		this.pending.set(f.path, f);
		if (this.timer !== null) clearTimeout(this.timer);
		// 用全局 setTimeout 而非 window.*：Obsidian 渲染进程与单测（node）都有它，
		// 而 node 环境没有 window（写 window 会让测试直接 ReferenceError）。
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.flushPending();
		}, CREATE_DEBOUNCE_MS) as unknown as number;
	}

	private async flushPending(): Promise<void> {
		if (this.pending.size === 0) return;
		const files = [...this.pending.values()];
		this.pending.clear();
		try {
			const existing = await this.events.load();
			const cands: CaptureCandidate[] = [];
			for (const f of files) {
				if (await this.isAutoBackup(f)) continue; // 收藏备份快照（含其副本）不当"新大纲"弹框
				const heads = filterCaptured(existing, f.path, await this.headingsOf(f, existing));
				if (heads.length === 0) continue;
				// date = **文件的创建时间**（2026-10-23 用户口径）：frontmatter 有最初的创建时间就用它，
				// 否则用文件 ctime（对新导入的笔记来说，导入进库那一刻就是它的创建时间）。
				// importDate = **进库那天**（ctime 日），供视图「按导入日看」——"我今天导入了什么"不能丢。
				cands.push({
					filePath: f.path,
					date: this.birthDateOf(f),
					importDate: dateKey(new Date(f.stat.ctime)),
					headings: heads,
				});
			}
			if (cands.length === 0) return; // 全是无标题文档 / 已收录过 → 不打扰
			// 处理历史：拒过 / 收过的标题不再重复打扰（只读历史文件）
			const fresh = await this.dropHandled(cands);
			if (fresh.length === 0) return; // 全都处理过 → 不打扰
			const defaultDate = this.birthDateOf(files[0]);
			// 标记这些文件正在走预览框：期间若触发 modify，不抢跑静默收录
			fresh.forEach((c) => this.popupPaths.add(c.filePath));
			try {
				await this.openModal(fresh, defaultDate);
			} finally {
				fresh.forEach((c) => this.popupPaths.delete(c.filePath));
			}
		} catch (e) {
			console.warn("[大纲收录] 新建文件处理失败", e);
		}
	}

	// ── 入口 ④：编辑文档时补收新增标题（静默、增量、带当天日期）──

	/**
	 * 由 main.ts 的 vault.on("modify") 调用。防抖后只把「当前还没收录过、也没拒绝过」
	 * 的标题静默写进 events.json（date = 当天）。
	 * 不抢跑导入预览框：文件还在 create 聚合窗口（pending）或正在弹框（popupPaths）时不动作。
	 */
	onFileModify(f: TAbstractFile): void {
		if (!this.enabled()) return;
		if (!(f instanceof TFile) || f.extension !== "md") return;
		if (this.pending.has(f.path) || this.popupPaths.has(f.path)) return;
		if (this.modifyTimers.has(f.path)) clearTimeout(this.modifyTimers.get(f.path)!);
		this.modifyTimers.set(
			f.path,
			setTimeout(() => {
				this.modifyTimers.delete(f.path);
				void this.scanNewHeadings(f as TFile);
			}, MODIFY_DEBOUNCE_MS) as unknown as number,
		);
	}

	/**
	 * 扫描某文档「新产生的节」并静默收录（增量，不弹框）。
	 *
	 * 口径（**2026-10-23 用户定**）：条目记的是**这一节产生的那天**，像文件的创建时间；
	 * 之后修改这一节的正文**不再**产生新条目、日期也不跳到今天。
	 * 用户的颗粒度是"大纲产生的时间"，不是"大纲内部块什么时候被改动过"。
	 *
	 * 判据是**标题指纹**（`CaptureSection.hash` = 层级 + 标题，不看正文）：
	 *  - 新增一个标题 → 新指纹 → 收；
	 *  - 改已有标题的正文 / 格式化动空行 → 指纹不变 → 不收（这是本轮修正的重点）；
	 *  - 改名 → 新指纹 → 当新的一节收；
	 *  - 整库拷贝 / 换机同步 → 第一次见到这个文件，只登记基线、一条都不收（2026-10-22 血案的第一道闸）。
	 *
	 * 日期用 `captureDateFor(mtime)`：优先文件最后修改日，"关着 Obsidian 写了几天"能补录到真实那天，
	 * 而不是全堆到打开软件的那天。想更准（还原到真正写下那天）用视图的「按写作日重排」。
	 *
	 * 去重按「文件 + 标题」全局唯一：同一节一辈子只记一条。
	 */
	private async scanNewHeadings(file: TFile): Promise<void> {
		try {
			if (await this.isAutoBackup(file)) return; // 备份快照重写 ≠ 新大纲
			const mtime = file.stat?.mtime ?? Date.now();
			const sections = await this.sectionsOf(file);
			const base = await this.baseline.get(file.path);
			if (!base) {
				// 第一次见到这个文件：只登记它现在有哪些区块，一条都不收
				if (sections.length > 0) {
					await this.baseline.set(file.path, { mtime, blocks: sections.map((s) => s.hash) });
				}
				// 顺手清掉改名/删除留下的死键（只在登记时做，频率极低）。
				// `alive.size > 0` 是防呆：库还没索引好（或单测的假 vault）时别把整份基线清空。
				const alive = new Set(this.app.vault.getMarkdownFiles().map((f) => f.path));
				if (alive.size > 0) await this.baseline.prune(alive);
				return;
			}
			if (sections.length === 0) return;

			const known = new Set(base.blocks);
			const existing = await this.events.load();
			const date = captureDateFor(mtime);
			// 口径（2026-10-23 用户定）：条目 = **这一节产生的那天**（像文件的创建时间）。
			// 指纹只由「层级 + 标题」决定，所以修改正文不会让它再冒出来；
			// 再按「文件 + 标题」去重，保证同一节一辈子只记一条，日期不随之后的修改漂移。
			const fresh: CaptureSection[] = sections
				.filter((s) => !known.has(s.hash))
				.filter((s) => !isAlreadyCaptured(existing, file.path, s.title));

			if (fresh.length > 0) {
				// 先看是不是「刚收完就改标题」（2 分钟内）→ 原地改名，不新增第二条
				const renamed = await this.mergeRecentRename(file, date, sections, fresh);
				if (!renamed) {
					const kept = await this.dropHandled([{ filePath: file.path, date, headings: fresh }]);
					if (kept.length > 0) await this.write(kept, []);
				}
			}

			// 不管收没收都回写基线（否则同一区块会反复进入 fresh）；只有集合真变了才写盘
			const cur = sections.map((s) => s.hash);
			if (cur.length !== base.blocks.length || cur.some((h, i) => h !== base.blocks[i])) {
				await this.baseline.set(file.path, { mtime, blocks: cur });
			}
		} catch (e) {
			console.warn("[大纲收录] 修改检测失败", e);
		}
	}

	/**
	 * 「刚收完 2 分钟内又把标题改了」→ 当成同一条，原地改名（2026-10-31 用户拍板）。
	 *
	 * 只改 `note` / `level`，`id` `date` `createdAt` 一概不动 —— 这一节仍然属于它产生的那天。
	 * 四条**全中**才合并，任一不中就按真实新增处理（宁可多一条可删，不可把两节并成一节）：
	 *  ① 同文件、同一天、同层级；
	 *  ② 旧条目建于窗口内（`createdAt`），且不是未来时间（时钟回拨保护）；
	 *  ③ 旧标题在**当前正文里已不存在**（被改名或删除；还活着就是真的另一节）；
	 *  ④ 本次只冒出一个新标题（一次编辑里冒出多个 = 真实批量新增，不合并）。
	 *
	 * 返回 true = 已合并，调用方不要再写新条目。
	 */
	private async mergeRecentRename(
		file: TFile,
		date: string,
		sections: CaptureSection[],
		fresh: CaptureSection[],
	): Promise<boolean> {
		if (fresh.length !== 1) return false; // ④
		const mergeMs = this.renameMergeMs();
		if (mergeMs <= 0) return false; // 设置里关掉了（每次改名都算新的一节）
		const s = fresh[0];
		const now = Date.now();
		const live = new Set(sections.map((x) => x.title));
		const existing = await this.events.load();
		const target = existing.find((e) => {
			if ((e.paths?.[0] ?? "") !== file.path) return false; // ①
			if (e.date !== date) return false; // ①
			if ((e.level ?? 1) !== s.level) return false; // ①
			const born = typeof e.createdAt === "number" ? e.createdAt : 0;
			if (!born || born > now || now - born > mergeMs) return false; // ②
			const old = (e.note ?? "").trim();
			return old.length > 0 && old !== s.title && !live.has(old); // ③
		});
		if (!target) return false;
		try {
			await this.events.update(target.id, { note: s.title, level: s.level });
		} catch (e) {
			console.warn("[大纲收录] 改名合并失败，退回按新增处理", e);
			return false;
		}
		return true;
	}

	/**
	 * 文件改名：条目与基线的路径一起搬（2026-10-22）。
	 * 不搬的后果：视图里那一条还指着旧路径 → 点「↗」打不开，且新路径会被当"首次见到"白丢一次增量。
	 */
	async onFileRename(f: TAbstractFile, oldPath: string): Promise<void> {
		if (!(f instanceof TFile) || f.extension !== "md" || f.path === oldPath) return;
		try {
			await this.events.renamePath(oldPath, f.path);
			await this.baseline.rename?.(oldPath, f.path);
		} catch (e) {
			console.warn("[大纲收录] 改名迁移失败", e);
		}
	}

	// ── 入口 ②：粘贴文本 ──

	/** 由 main.ts 的 workspace.on("editor-paste") 调用。只解析**粘贴的这段文本**，不读文档。 */
	onPaste(evt: ClipboardEvent, _editor: Editor, view: MarkdownView): void {
		if (!this.enabled()) return;
		const mode = this.pasteMode();
		if (mode === "off") return;
		const file = view?.file;
		if (!file) return;
		let text = "";
		try {
			text = evt?.clipboardData?.getData("text/plain") ?? "";
		} catch {
			text = "";
		}
		if (!text.trim()) return;
		const heads = parseCaptureHeadings(text, this.maxLevel());
		if (heads.length === 0) return; // 粘的不是大纲内容 → 完全不动作
		void this.captureFromPaste(file.path, heads, mode);
	}

	private async captureFromPaste(
		path: string,
		heads: CaptureHeading[],
		mode: "silent" | "confirm",
	): Promise<void> {
		try {
			const existing = await this.events.load();
			const kept = filterCaptured(existing, path, heads);
			if (kept.length === 0) return;
			const date = dateKey(new Date());
			if (mode === "confirm") {
				const fresh = await this.dropHandled([{ filePath: path, date, headings: kept }]);
				if (fresh.length > 0) await this.openModal(fresh, date);
				return;
			}
			await this.write([{ filePath: path, date, headings: kept }]);
		} catch (e) {
			console.warn("[大纲收录] 粘贴处理失败", e);
		}
	}

	// ── 入口 ③：手动兜底（视图按钮）──

	/**
	 * 收录「ctime 落在指定日期、且有未收录标题」的文档。
	 * 关着 Obsidian 时导入的文件没有 create 事件，就靠这个补；同步落地导致 ctime
	 * 不是导入日的，也能在这里改日期后补收。
	 */
	async captureImportedOn(date: string): Promise<void> {
		if (!this.enabled()) {
			new Notice("大纲自动收录已在设置里关闭");
			return;
		}
		const files = this.app.vault.getMarkdownFiles().filter((f) => this.birthDateOf(f) === date);
		if (files.length === 0) {
			// 口径说明（2026-10-23）：这里按「**文件创建时间**」找，不是按"哪天导入进库"。
			// 带最初创建时间的老文件会归到它自己的那天，所以选今天经常是空的 —— 说清楚，别让人以为坏了。
			new Notice(
				`${date} 没有创建时间落在这一天的文档（老文件已按它自己的创建时间归到对应日期；想补收请切到文件创建那天）`,
			);
			return;
		}
		try {
			const existing = await this.events.load();
			const cands: CaptureCandidate[] = [];
			for (const f of files) {
				if (await this.isAutoBackup(f)) continue; // 收藏备份快照不当"新大纲"补收
				const heads = filterCaptured(existing, f.path, await this.headingsOf(f, existing));
				if (heads.length === 0) continue;
				cands.push({ filePath: f.path, date, headings: heads });
			}
			if (cands.length === 0) {
				new Notice("这些文档没有可收录的新标题（可能都已收录过）");
				return;
			}
			const fresh = await this.dropHandled(cands);
			if (fresh.length === 0) {
				new Notice("这些标题都已处理过（在弹窗的「处理历史」里可查看 / 撤销）");
				return;
			}
			await this.openModal(fresh, date);
		} catch (e) {
			console.warn("[大纲收录] 手动收录失败", e);
		}
	}

	// ── 公共：撤销 ──

	/** 撤销上次收录（静默/确认写入的那批）。会话内有效，重启后清零。 */
	async undoLast(): Promise<void> {
		if (this.lastCaptureIds.length === 0) {
			new Notice("没有可撤销的收录");
			return;
		}
		const ids = this.lastCaptureIds;
		this.lastCaptureIds = [];
		let done = 0;
		for (const id of ids) {
			try {
				await this.events.remove(id);
				done++;
			} catch (e) {
			  /* 单条失败不阻断其余 */
			  swallow('outline-capture-runtime:silent', e)
			}
		}
		new Notice(`已撤销 ${done} 条收录`);
	}

	// ── 内部 ──

	/**
	 * 是否是「超级大纲」自动维护的收藏备份文件（frontmatter 带 `outline-bookmark-backup: true`）。
	 * 逻辑抽到 core/auto-backup.ts，与捕获箱分流共用同一判定。
	 */
	private isAutoBackup(f: TFile): Promise<boolean> {
		return isAutoBackupFile(this.app, f);
	}

	/**
	 * 文件的创建时间（2026-10-23 用户口径）：frontmatter 有最初创建时间就用它，否则 ctime。
	 * 取不到（诡异文件系统）时回落当天 —— 宁可记"今天"也不要记成一个不存在的日期。
	 */
	private birthDateOf(f: TFile): string {
		return fileBirthDate(this.app, f) ?? dateKey(new Date());
	}

	/** 读文档里**全部**节（标题 + 字数 + 指纹），不做任何去重 —— 基线与增量对比都基于这一份。 */
	private async sectionsOf(f: TFile): Promise<CaptureSection[]> {
		let text = "";
		try {
			text = await this.app.vault.cachedRead(f);
		} catch {
			return [];
		}
		return parseSections(text, this.maxLevel());
	}

	/** 读文档正文解析标题（cachedRead：编辑中的文档也能拿到最新内容）。 */
	private async headingsOf(f: TFile, existing: ChangelogEvent[]): Promise<CaptureHeading[]> {
		let text = "";
		try {
			text = await this.app.vault.cachedRead(f);
		} catch {
			return [];
		}
		return filterCaptured(existing, f.path, parseCaptureHeadings(text, this.maxLevel()));
	}

	/**
	 * 写盘：勾选的写进 events.json（接受），**没勾的也记一笔「拒绝」**——
	 * 用户 2026-10-15 明确要求：不论同意还是拒绝都要留痕，免得同一个候选反复弹。
	 * ⚠️ 历史只写 outline-capture-history.json；不搬移 / 不改写 / 不删除任何大纲条目。
	 */
	private async write(
		selected: CaptureCandidate[],
		rejected: CaptureCandidate[] = [],
		opts: { detail?: boolean } = {},
	): Promise<void> {
		if (selected.length === 0 && rejected.length === 0) return;
		const entries = candidatesToEntries(selected);
		for (const e of entries) {
			await this.events.add(e as ChangelogEvent);
		}
		this.lastCaptureIds = entries.map((e) => e.id);

		const at = Date.now();
		const records: CaptureHistoryItem[] = [];
		let i = 0;
		for (const c of selected) {
			for (const h of c.headings) {
				records.push({ file: c.filePath, title: h.title, decision: "accepted", at, eventId: entries[i]?.id });
				i++;
			}
		}
		for (const c of rejected) {
			for (const h of c.headings) {
				records.push({ file: c.filePath, title: h.title, decision: "rejected", at });
			}
		}
		await this.history.record(records);

		if (entries.length > 0) {
			const day = selected[0]?.date ?? "";
			// 只有「预览确认」的批量收录才读正文算字数：静默增量（编辑 / 粘贴）频率高，
			// 给它加一次整篇解析会拖慢打字；当天字数本来就在视图头部常驻显示。
			const words = opts.detail ? await this.wordsOfSelected(selected) : null;
			const wordPart = words === null
				? ""
				: ` · ${words.missing > 0 ? "约 " : ""}${fmtCount(words.words)} 字`;
			new Notice(
				`已收录 ${this.fileCountOf(selected)} 篇文档 · ${entries.length} 条大纲${wordPart}（${day}）。` +
				"想撤回：命令面板搜「撤销上次大纲收录」。",
			);
		} else {
			new Notice(`已记下 ${records.length} 条「不收录」的决定，以后不再重复提示。`);
		}
	}

	/** 本次收录涉及几篇文档（按路径去重，同一篇的多个标题只算一篇）。 */
	private fileCountOf(selected: CaptureCandidate[]): number {
		return new Set(selected.map((c) => c.filePath)).size;
	}

	/** 预览确认后的批量收录：按章节区间合并去重算本次字数，口径与视图头部一致。 */
	private async wordsOfSelected(selected: CaptureCandidate[]): Promise<{ words: number; missing: number }> {
		const byPath = new Map<string, CaptureHeading[]>();
		for (const c of selected) byPath.set(c.filePath, [...(byPath.get(c.filePath) ?? []), ...c.headings]);
		let words = 0;
		let missing = 0;
		for (const [p, heads] of byPath) {
			const f = this.app.vault.getAbstractFileByPath(p);
			if (!(f instanceof TFile)) { missing += 1; continue; }
			let text = "";
			try { text = await this.app.vault.cachedRead(f); } catch { missing += 1; continue; }
			const r = countSelectedWords(text, heads, this.maxLevel());
			words += r.words;
			if (r.matched < heads.length) missing += 1;
		}
		return { words, missing };
	}

	/** 统一开预览框：带上历史（供查看 / 撤销），并把「没勾的」作为拒绝回传。 */
	private async openModal(cands: CaptureCandidate[], defaultDate: string): Promise<void> {
		const history = await this.historyItems();
		new OutlineCaptureModal(this.app, cands, defaultDate, (r) => void this.write(r.selected, r.rejected, { detail: true }), {
			history,
			onRevoke: (it) => void this.revokeHistory(it),
		}).open();
	}

	/** 候选里剔掉「收过或拒过」的标题 —— 这就是"不再重复弹"的实现点。 */
	private async dropHandled(cands: CaptureCandidate[]): Promise<CaptureCandidate[]> {
		try {
			return filterByHistory(cands, handledKeys(await this.history.load()));
		} catch {
			return cands;
		}
	}

	/** 处理历史（供弹窗展示）。 */
	async historyItems(): Promise<CaptureHistoryItem[]> {
		try {
			return await this.history.load();
		} catch {
			return [];
		}
	}

	/**
	 * 撤销一条处理记录（用户从弹窗历史里主动点的，绝不自动）：
	 *  - 撤销「拒绝」：只删这条历史 → 该标题下次会重新出现在弹窗里；
	 *  - 撤销「接受」：删历史 + 删掉当时写入的那一条条目（id 记在 eventId）。
	 * 两种都只作用于这一条，不批量。
	 */
	async revokeHistory(item: CaptureHistoryItem): Promise<void> {
		const removed = await this.history.revoke(item);
		if (!removed) {
			new Notice("该记录已不在历史里");
			return;
		}
		if (removed.decision === "accepted" && removed.eventId) {
			await this.events.remove(removed.eventId);
			new Notice(`已撤销收录并删除该条目：${removed.title}`);
			return;
		}
		new Notice(`已撤销该次「不收录」：${removed.title}（下次会重新提示）`);
	}
}
