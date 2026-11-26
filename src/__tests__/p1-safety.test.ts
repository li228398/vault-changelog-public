/**
 * @jest-environment jsdom
 *
 * P1 安全加固的回归测试（v2026.11.03）
 * ------------------------------------------------------------------
 * 覆盖两处「会改写用户数据 / 改写用户 git 历史」的路径：
 *
 * ① **排版整理的基线守卫**（B2）：
 *    `next` 是用「之前读到的那份内容」算出来的。从 planLintFileLive 读盘到
 *    writeLintResult 写盘之间，文件可能又被改了（用户手改 / Obsidian Sync /
 *    手机端同步 / 另一个插件）→ 整篇覆写会**连用户那部分改动一起丢掉**。
 *    基线对不上就必须拒绝写入。
 *
 * ② **git 提交 / 推送的二次确认**（P1-3）：
 *    以前是「单击即执行」，没有确认、没有清单。真实库工作区常有大量未提交改动，
 *    一次误点就全提交了；push 更会把内容上传到远端。
 */
import { writeLintResult } from "../commands/linter";
import { buildPublishSection } from "../ui/components";
import { polyfillDom } from "./_sim-dom";

// Obsidian 把 createDiv/createSpan 注入到 HTMLElement 原型上，jsdom 里没有 → 必须补
polyfillDom();

// ─────────────────────────── ① 排版整理基线守卫 ───────────────────────────

function mkApp(content: string) {
	const file: any = { path: "a.md", name: "a.md", extension: "md", stat: { mtime: 0, ctime: 0 } };
	let disk = content;
	const app: any = {
		vault: {
			cachedRead: jest.fn(async () => disk),
			modify: jest.fn(async (_f: any, next: string) => {
				disk = next;
			}),
		},
		workspace: {
			// 非活动文件 → 走 vault.modify 分支
			getActiveViewOfType: jest.fn(() => null),
		},
	};
	return { app, file, getDisk: () => disk };
}

describe("排版整理 · 基线守卫（B2）", () => {
	it("基线与当前内容一致 → 正常写入", async () => {
		const h = mkApp("# 标题\n正文\n");
		const next = "# 标题\n正文\n\n";
		const ok = await writeLintResult(h.app, h.file, next, { baseContent: "# 标题\n正文\n" });
		expect(ok).toBe(true);
		expect(h.app.vault.modify).toHaveBeenCalledTimes(1);
		expect(h.getDisk()).toBe(next);
	});

	it("★ 基线与当前内容不一致（整理期间被改过）→ 拒绝写入，文件一字未改", async () => {
		const h = mkApp("# 标题\n正文\n");
		const stale = await writeLintResult(h.app, h.file, "# 标题\n正文\n\n", {
			baseContent: "# 标题\n**旧正文**\n", // 用户在这期间改了正文
		});
		expect(stale).toBe(false);
		expect(h.app.vault.modify).not.toHaveBeenCalled();
		expect(h.getDisk()).toBe("# 标题\n正文\n");
	});

	it("不传基线 → 行为不变（向后兼容：撤销路径仍可用）", async () => {
		const h = mkApp("# 标题\n正文\n");
		const ok = await writeLintResult(h.app, h.file, "# 标题\n正文\n\n");
		expect(ok).toBe(true);
		expect(h.getDisk()).toBe("# 标题\n正文\n\n");
	});

	it("内容没变（cur === next）→ 不写、不算失败", async () => {
		const h = mkApp("# 标题\n正文\n");
		const ok = await writeLintResult(h.app, h.file, "# 标题\n正文\n", {
			baseContent: "# 标题\n正文\n",
		});
		expect(ok).toBe(false);
		expect(h.app.vault.modify).not.toHaveBeenCalled();
	});
});

// ─────────────────────── ② git 提交/推送二次确认 ───────────────────────

function mkFile(path: string, status: any) {
	return {
		path,
		name: path.split("/").pop() ?? path,
		timestamp: "2026-11-03T10:00:00.000Z",
		status,
		addedLines: 3,
		removedLines: 1,
		netWords: 12,
	} as any;
}

function clickBtn(root: HTMLElement, text: string): HTMLButtonElement {
	const btns = Array.from(root.querySelectorAll("button")) as HTMLButtonElement[];
	const hit = btns.find((b) => b.textContent?.includes(text));
	if (!hit) throw new Error("找不到按钮：" + text);
	return hit;
}

describe("发布到 Git · 二次确认（P1-3）", () => {
	it("★ 确认被拒 → 不执行任何 git 命令", async () => {
		const onCommit = jest.fn(async () => {});
		const onPush = jest.fn(async () => {});
		const confirm = jest.fn(async () => false);
		const el = buildPublishSection({
			workingFiles: [mkFile("A.md", "modified")],
			canPush: true,
			onCommit,
			onPush,
			confirm,
		});
		clickBtn(el, "仅提交").click();
		await new Promise((r) => setTimeout(r, 0));
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(onCommit).not.toHaveBeenCalled();
		expect(onPush).not.toHaveBeenCalled();
	});

	it("★ 推送确认被拒 → 既不提交也不推送", async () => {
		const onCommit = jest.fn(async () => {});
		const onPush = jest.fn(async () => {});
		const confirm = jest.fn(async () => false);
		const el = buildPublishSection({
			workingFiles: [mkFile("A.md", "modified")],
			canPush: true,
			onCommit,
			onPush,
			confirm,
		});
		clickBtn(el, "提交并推送").click();
		await new Promise((r) => setTimeout(r, 0));
		expect(onCommit).not.toHaveBeenCalled();
		expect(onPush).not.toHaveBeenCalled();
	});

	it("确认通过 → 正常提交", async () => {
		const onCommit = jest.fn(async () => {});
		const onPush = jest.fn(async () => {});
		const confirm = jest.fn(async () => true);
		const el = buildPublishSection({
			workingFiles: [mkFile("A.md", "modified")],
			canPush: true,
			onCommit,
			onPush,
			confirm,
		});
		clickBtn(el, "仅提交").click();
		await new Promise((r) => setTimeout(r, 0));
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(onCommit).toHaveBeenCalledTimes(1);
		expect(onPush).not.toHaveBeenCalled();
	});

	it("确认通过 + 推送 → 先提交再推送", async () => {
		const order: string[] = [];
		const onCommit = jest.fn(async () => {
			order.push("commit");
		});
		const onPush = jest.fn(async () => {
			order.push("push");
		});
		const confirm = jest.fn(async () => true);
		const el = buildPublishSection({
			workingFiles: [mkFile("A.md", "modified")],
			canPush: true,
			onCommit,
			onPush,
			confirm,
		});
		clickBtn(el, "提交并推送").click();
		await new Promise((r) => setTimeout(r, 0));
		expect(order).toEqual(["commit", "push"]);
	});

	it("确认回调必须收到「是否推送」标志与提交信息", async () => {
		const confirm = jest.fn(async () => true);
		const el = buildPublishSection({
			workingFiles: [mkFile("A.md", "modified")],
			canPush: true,
			onCommit: async () => {},
			onPush: async () => {},
			confirm,
		});
		const ta = el.querySelector("textarea") as HTMLTextAreaElement;
		ta.value = "docs: 更新周报";
		clickBtn(el, "提交并推送").click();
		await new Promise((r) => setTimeout(r, 0));
		expect(confirm).toHaveBeenCalledWith("docs: 更新周报", true);
	});

	it("没有传 confirm → 行为不变（旧调用方兼容）", async () => {
		const onCommit = jest.fn(async () => {});
		const el = buildPublishSection({
			workingFiles: [mkFile("A.md", "modified")],
			canPush: false,
			onCommit,
			onPush: async () => {},
		});
		clickBtn(el, "仅提交").click();
		await new Promise((r) => setTimeout(r, 0));
		expect(onCommit).toHaveBeenCalledTimes(1);
	});
});
