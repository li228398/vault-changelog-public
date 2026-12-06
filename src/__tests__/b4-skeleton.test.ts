import * as fs from "fs";
import * as path from "path";

const ROOT = path.join(__dirname, "..");
const css = fs.readFileSync(path.join(ROOT, "styles.css"), "utf8");
const explorer = fs
	.readFileSync(path.join(ROOT, "views/changelog-explorer-view.ts"), "utf8")
	.replace(/\r\n/g, "\n");

describe("B4 · 261202 通用骨架与卡片收口", () => {
	it("底部安全区按注册入口统一命中，不再逐视图点名", () => {
		expect(css).toContain("body.is-mobile .vc-owned-view > .view-content");
		expect(css).not.toMatch(/\.vc-panel,\s*\n\s*\.vc-explorer,/);
	});

	it(".vc-card 悬浮不再整片位移", () => {
		expect(css).not.toMatch(/\.vc-card:hover\s*\{[^}]*translateY/);
	});

	it("文件夹行不再挂 ± diff 按钮", () => {
		expect(explorer).not.toContain("vc-tree-diff-btn");
	});

	it("B4b：划线更多图标 16px、计时不截断、按钮不溢出容器", () => {
		expect(css).toMatch(/\.vc-ul-more svg\s*\{[^}]*width:\s*16px/);
		expect(css).toMatch(/\.vc-rt-clock\s*\{[^}]*white-space:\s*nowrap/);
		expect(css).toMatch(/\.vc-rt-summary\.is-inline\s*\{[^}]*white-space:\s*normal/);
		expect(css).toMatch(/\.vc-export-staging-btn\s*\{[^}]*max-width:\s*100%/);
	});

	it("B4c：Lucide 名走 setIcon 不再当文字；提醒卡窄屏按钮下移", () => {
		const emoji = fs.readFileSync(path.join(ROOT, "ui/emoji-icon-map.ts"), "utf8");
		expect(emoji).toContain("setIcon(el, icon)");
		expect(css).toMatch(/\.vc-inbox-item\s*\{[^}]*grid-template-areas:\s*"ico mid"\s+"acts acts"/);
		expect(css).toMatch(/\.vc-inbox-ico svg\s*\{[^}]*width:\s*18px/);
	});
});
