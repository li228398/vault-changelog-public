// 纯函数单测用的最小 obsidian shim：仅提供被 import 但不实际调用的符号，
// 避免 jest 去加载真正的 obsidian 原生模块（它依赖 Electron/移动端环境）。

// Component / MarkdownRenderChild：阅读模式引用渲染会继承后者（postProcessor 只收它），
// 这里给最小实现（空生命周期方法 + containerEl），保证模块能被 import 而不报错。
class ComponentShim {
	load() {}
	unload() {}
	onload() {}
	onunload() {}
	addChild() {}
	removeChild() {}
	register() {}
	registerEvent() {}
}
class MarkdownRenderChildShim extends ComponentShim {
	constructor(containerEl) {
		super();
		this.containerEl = containerEl;
	}
}

module.exports = {
	Notice: class {
		constructor() {}
		// 导出/批量操作会先 new Notice(...) 再 .setMessage(...) 更新文案，桩需提供
		setMessage() {}
		hide() {}
	},
	TFile: class {},
	TFolder: class {},
	TAbstractFile: class {},
	MarkdownView: class {},
	ItemView: class {},
	WorkspaceLeaf: class {},
	// Modal 需带 open/close：真 Obsidian 有，桩缺失会让「spyOn(Modal.prototype,'open')」
	// 报「Property open does not exist」，也无法断言「点击是否真的打开了版本历史」。
	Modal: class {
		open() {}
		close() {}
		onOpen() {}
		onClose() {}
	},
	// 手动唤起补全弹层继承 SuggestModal：桩需提供 setPlaceholder/limit 等被写到的成员
	SuggestModal: class {
		constructor() {
			this.limit = 20;
		}
		setPlaceholder() {}
		setInstructions() {}
		open() {}
		close() {}
	},
	// 编辑器内补全基类：真 Obsidian 有，桩缺失会让 `extends EditorSuggest` 抛
	// 「Class extends value undefined」，连带引用它的模块无法在测试中加载。
	EditorSuggest: class {
		// 真 Obsidian 会把 app 挂到实例上（子类里用 this.app），桩要跟上
		constructor(app) {
			this.app = app;
			this.limit = 20;
			this.context = null;
		}
		close() {}
	},
	// 未完成笔记视图的输入建议基类：真 Obsidian 有，桩缺失会让 `extends AbstractInputSuggest`
	// 直接抛「Class extends value undefined」，连带整个视图/registry 无法在测试中加载。
	AbstractInputSuggest: class {},
	Plugin: class {
		registerEditorSuggest() {}
		registerEditorExtension() {}
	},
	PluginSettingTab: class {},
	Setting: class {
		constructor() {
			this.addText = () => this;
			this.addToggle = () => this;
			this.addButton = () => this;
			this.addDropdown = () => this;
			// 侧边小图标按钮：摘录自动分流设置区用它做「选择 / 打开 / 生成模板」
			this.addExtraButton = () => this;
			this.setName = () => this;
			this.setDesc = () => this;
			this.setHeading = () => this;
		}
	},
	Editor: class {},
	MarkdownFileInfo: class {},
	Component: ComponentShim,
	MarkdownRenderChild: MarkdownRenderChildShim,
	// 真 Obsidian 会把图标 SVG 插进元素；jsdom 里把图标名记到 data-icon 上，供测试校验「行的图标接线」。
	setIcon: (el, name) => {
		try {
			if (el && el.setAttribute) el.setAttribute("data-icon", String(name));
		} catch (e) {
			/* 桩的容错优先 */
		}
	},
	setTooltip: () => {},
	// 防抖包装：桩里退化成立即调用，保证 import 期与冒烟调用不炸。
	debounce: (fn) => fn,
	// 自由函数式元素构造（Obsidian 公共 API）：不挂父节点，返回新元素，供 buildDailyReportCard 等直接调用。
	createEl: (tag, opts) => {
		const el = document.createElement(tag);
		if (opts) {
			if (opts.text != null) el.textContent = String(opts.text);
			if (opts.cls) (Array.isArray(opts.cls) ? opts.cls : [opts.cls]).forEach((c) => c && el.classList.add(c));
			if (opts.attr) for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, String(v));
			if (opts.href != null) el.setAttribute("href", opts.href);
			if (opts.type != null) el.setAttribute("type", opts.type);
			if (opts.placeholder != null) el.setAttribute("placeholder", opts.placeholder);
			if (opts.title != null) el.setAttribute("title", opts.title);
		}
		return el;
	},
	createDiv: (cls, opts) => {
		const el = document.createElement("div");
		const o = typeof cls === "object" ? cls : opts;
		if (typeof cls === "string") el.classList.add(cls);
		else if (Array.isArray(cls)) cls.forEach((c) => c && el.classList.add(c));
		if (o) {
			if (o.text != null) el.textContent = String(o.text);
			if (o.cls) (Array.isArray(o.cls) ? o.cls : [o.cls]).forEach((c) => c && el.classList.add(c));
			if (o.attr) for (const [k, v] of Object.entries(o.attr)) el.setAttribute(k, String(v));
		}
		return el;
	},
	createSpan: (cls, opts) => {
		const el = document.createElement("span");
		const o = typeof cls === "object" ? cls : opts;
		if (typeof cls === "string") el.classList.add(cls);
		else if (Array.isArray(cls)) cls.forEach((c) => c && el.classList.add(c));
		if (o) {
			if (o.text != null) el.textContent = String(o.text);
			if (o.cls) (Array.isArray(o.cls) ? o.cls : [o.cls]).forEach((c) => c && el.classList.add(c));
			if (o.attr) for (const [k, v] of Object.entries(o.attr)) el.setAttribute(k, String(v));
		}
		return el;
	},
	// 单测用的极简 parseYaml：覆盖标量、行内列表 [a, b]、块列表（key: 后跟 - item）。
	parseYaml: (text) => {
		const unquote = (s) =>
			typeof s === "string" && s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0]
				? s.slice(1, -1)
				: s;
		const obj = {};
		let curList = null;
		for (const raw of String(text).split(/\r?\n/)) {
			const t = raw.trim();
			if (!t || t.startsWith("#")) continue;
			const li = raw.match(/^\s*-\s+(.*)$/);
			if (li) {
				if (curList) curList.push(unquote(li[1].trim()));
				continue;
			}
			const kv = raw.match(/^([^:]+):\s*(.*)$/);
			if (kv) {
				const key = kv[1].trim();
				const val = kv[2].trim();
				if (val === "") {
					curList = [];
					obj[key] = curList;
					continue;
				}
				if (val.startsWith("[")) {
					const inner = val.slice(1, -1).trim();
					curList = inner ? inner.split(",").map((s) => unquote(s.trim())).filter(Boolean) : [];
					obj[key] = curList;
					continue;
				}
				obj[key] = unquote(val);
				curList = null;
			}
		}
		return obj;
	},
	// SnapshotStore 构造函数会调用 normalizePath 规整路径；单元测试里用 identity 即可。
	normalizePath: (p) => p,
	DataAdapter: class {},
	// 导出链路用 `adapter instanceof FileSystemAdapter` 判断「是否写到 vault 外部」；
	// 桩缺失会让 instanceof 直接抛「Right-hand side is not callable」。这里给个空类，
	// 内存 adapter 判断为 false → 走 vault 内 adapter.write 分支，便于在测试中捕获产物。
	FileSystemAdapter: class {},
	Platform: { isMobile: false, isDesktop: true },
	// 右键 / 长按的「移到分组」菜单：桩记录条目便于断言菜单内容与点击后果，
	// 并用 Menu.__last 暴露最近一次实例（showAtMouseEvent / showAtPosition 均为空操作）。
	Menu: class MenuStub {
		constructor() {
			this.items = [];
			MenuStub.__last = this;
		}
		addItem(cb) {
			const item = {
				title: "",
				checked: false,
				disabled: false,
				handler: null,
				setTitle(t) {
					this.title = String(t);
					return this;
				},
				setChecked(v) {
					this.checked = !!v;
					return this;
				},
				setDisabled(v) {
					this.disabled = !!v;
					return this;
				},
				setIcon() {
					return this;
				},
				onClick(fn) {
					this.handler = fn;
					return this;
				},
			};
			cb(item);
			this.items.push(item);
			return item;
		}
		// 工具栏「⋯」菜单用分隔线分组（2026-10-23 按钮收敛）；桩里不用渲染，记个空实现即可
		addSeparator() {
			this.items.push({ title: "---", separator: true });
			return this;
		}
		showAtMouseEvent() {}
		showAtPosition() {}
		close() {}
	},
};
