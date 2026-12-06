import * as fs from "fs";
import * as path from "path";

const registerSrc = fs.readFileSync(path.join(__dirname, "..", "commands", "register.ts"), "utf8");
const dashSrc = fs.readFileSync(path.join(__dirname, "..", "views", "changelog-dashboard-view.ts"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "..", "..", "styles.css"), "utf8");

describe("VC-R4 仓库脉搏复制摘要（R-E 变动叙事：命令 + 剪贴板，不占视图）", () => {
	it("命令已注册：id 唯一、名字带插件前缀、走 buildRepoDigest + copyTextToClipboard", () => {
		const block = registerSrc.split('id: "copy-repo-digest"')[1]?.slice(0, 900) ?? "";
		expect(block).toContain('name: "更好的仓库：复制仓库脉搏摘要');
		expect(block).toContain("buildRepoDigest({");
		expect(block).toContain("copyTextToClipboard(digest.text)");
		expect(block).toContain("getFileChanges({ month })");
		expect(registerSrc.split('id: "copy-repo-digest"').length - 1).toBe(1);
	});

	it("命令不依赖看板是否打开：从 getApi 取数，不 getActiveViewOfType", () => {
		const block = registerSrc.split('id: "copy-repo-digest"')[1]?.slice(0, 900) ?? "";
		expect(block).not.toContain("getActiveViewOfType");
		expect(block).toContain("plugin.getApi()");
	});

	it("卡上复制按钮存在且复制的正是卡上 text（两处口径一致）", () => {
		expect(dashSrc).toContain('cls: "vc-repo-digest-copy", text: "复制摘要"');
		expect(dashSrc).toContain("copyTextToClipboard(digest.text)");
		expect(dashSrc).toContain('digestBody.createSpan({ cls: "vc-repo-digest-text", text: digest.text })');
	});

	it("有复制成功/失败反馈；CSS 样式存在且异常色不落卡片底", () => {
		expect(registerSrc).toContain("仓库脉搏摘要已复制到剪贴板");
		expect(registerSrc).toContain("复制失败，请检查浏览器剪贴板权限");
		expect(dashSrc).toContain("仓库脉搏摘要已复制");
		expect(css).toMatch(/\.vc-repo-digest-copy\s*\{[^}]*\}/);
		const copyBlock = css.match(/\.vc-repo-digest-copy\s*\{[^}]*\}/)?.[0] ?? "";
		expect(copyBlock).toContain("var(--background-secondary)");
		expect(copyBlock).not.toContain("var(--text-error)");
	});
});
