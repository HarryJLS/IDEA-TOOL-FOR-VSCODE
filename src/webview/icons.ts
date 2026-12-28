// 文件树图标：按官方语言 / 框架 / JetBrains IDE（GoLand / IntelliJ IDEA /
// RustRover / PyCharm / WebStorm）风格生成 16x16 内联 SVG。
// 所有 SVG 仅使用纯色与多层路径（无 <defs>/id），避免大列表重复渲染时的 ID 冲突，
// 同时兼顾深色与浅色主题的辨识度。

const SVG_OPEN = '<svg viewBox="0 0 16 16" width="16" height="16"';

// ---------- Go (GoLand) ----------

/** Go 官方标志：左侧速度线 + 粗体 GO */
const ICON_GO =
  `${SVG_OPEN} fill="none">` +
  '<path d="M1.1 6.3h1.3M.8 8h1.5M1.3 9.7h1.2" stroke="#00add8" stroke-width="1.15" stroke-linecap="round"/>' +
  '<path d="M8.05 6.4a2.25 2.75 0 1 0 .15 3.2V8.1H6.2" stroke="#00add8" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<ellipse cx="12.4" cy="8" rx="2.05" ry="2.7" stroke="#00add8" stroke-width="1.45"/>' +
  '</svg>';

/** go.mod / go.work：Go 模块等距立方体 */
const ICON_GO_MOD =
  `${SVG_OPEN}>` +
  '<path d="M8 1.8 13.8 5 8 8.2 2.2 5z" fill="#5dc9e2"/>' +
  '<path d="M2.2 5 8 8.2v6L2.2 11z" fill="#00add8"/>' +
  '<path d="M13.8 5 8 8.2v6l5.8-3.2z" fill="#007d9c"/>' +
  '</svg>';

/** go.sum：Go 校验盾牌 */
const ICON_GO_SUM =
  `${SVG_OPEN}>` +
  '<path d="M8 1.7 13.2 3.8v4c0 3.1-2.1 5.4-5.2 6.5-3.1-1.1-5.2-3.4-5.2-6.5v-4z" fill="#00add8"/>' +
  '<path d="M5.6 8.1 7.3 9.8 10.6 6.3" fill="none" stroke="#fff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg>';

// ---------- Java / JVM (IntelliJ IDEA) ----------

/** Java 官方咖啡杯图标（橙色热气 + 蓝色杯身与杯碟） */
const ICON_JAVA =
  `${SVG_OPEN} fill="none">` +
  '<path d="M6.4 6.1c-.8-.9.9-1.7.1-3.1" stroke="#f06a24" stroke-width="1.35" stroke-linecap="round"/>' +
  '<path d="M9.1 5.8c-.7-.8.8-1.5.1-2.6" stroke="#f06a24" stroke-width="1.25" stroke-linecap="round"/>' +
  '<path d="M3.2 7.2h8v2.7a3.3 3.3 0 0 1-3.3 3.3H6.5a3.3 3.3 0 0 1-3.3-3.3V7.2z" fill="#538ec4"/>' +
  '<path d="M11.2 7.9h1.2a1.3 1.3 0 0 1 0 2.6h-1.2" stroke="#538ec4" stroke-width="1.35" stroke-linecap="round"/>' +
  '<path d="M2.4 14.2c2.8.8 7.2.8 10 0" stroke="#538ec4" stroke-width="1.25" stroke-linecap="round"/>' +
  '</svg>';

/** Kotlin 官方三色旗帜标 */
const ICON_KOTLIN =
  `${SVG_OPEN}>` +
  '<path d="M2.2 2.2h11.6L8 8l5.8 5.8H2.2z" fill="#7f52ff"/>' +
  '<path d="M8 2.2h5.8L2.2 13.8V8z" fill="#c711e1"/>' +
  '<path d="M8 2.2h5.8L8 8z" fill="#e44857"/>' +
  '</svg>';

/** Gradle 官方大象轮廓（IDEA 蓝绿色） */
const ICON_GRADLE =
  `${SVG_OPEN}>` +
  '<path d="M12.3 3.4c-.9 0-1.6.5-2 1.2-.8-.3-1.7-.4-2.6-.3-2.5.3-4.6 2-5.3 4.4-.2.7-.2 1.4-.1 2.1.1.7.5 1.8 1.2 1.8h1.4c.4 0 .7-.3.7-.7v-1.2h1.6v1.2c0 .4.3.7.7.7h1.4c.4 0 .7-.3.7-.7V9.7c.7-.3 1.3-.9 1.6-1.6.4.4 1 .5 1.6.3.9-.3 1.5-1.2 1.4-2.2-.1-1-.9-1.7-1.9-1.7-.4 0-.7.1-1 .3-.1-.8.4-1.4 1.1-1.4.4 0 .7.2.9.5l.8-.6c-.4-.7-1.2-1.1-2-1.1z" fill="#29b6a8"/>' +
  '<circle cx="10.4" cy="6.6" r=".65" fill="#1e1f22"/>' +
  '</svg>';

/** Maven 官方 M 图标（pom.xml） */
const ICON_MAVEN =
  `${SVG_OPEN} fill="none">` +
  '<path d="M2.4 13V3.2l5.6 6.2 5.6-6.2V13" stroke="#e05a47" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M8 9.4 13.6 3.2V13" stroke="#f28b30" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" opacity=".85"/>' +
  '</svg>';

/** Scala 官方三道红色斜条 */
const ICON_SCALA =
  `${SVG_OPEN}>` +
  '<path d="M3.2 4.3c3.5-.3 7-.9 9.6-2v2.4c-2.6 1.1-6.1 1.7-9.6 2zM3.2 8.1c3.5-.3 7-.9 9.6-2v2.4c-2.6 1.1-6.1 1.7-9.6 2zM3.2 11.9c3.5-.3 7-.9 9.6-2v2.4c-2.6 1.1-6.1 1.7-9.6 2z" fill="#de3423"/>' +
  '</svg>';

/** Groovy 官方星标 */
const ICON_GROOVY =
  `${SVG_OPEN}>` +
  '<path d="M8 2 9.7 6h4.5l-3.6 2.7 1.3 4.3L8 10.4 4.1 13l1.3-4.3L1.8 6h4.5z" fill="#4298b8"/>' +
  '</svg>';

/** XML（IDEA 橙色尖括号） */
const ICON_XML =
  `${SVG_OPEN} fill="none">` +
  '<path d="M5.4 4.2 2 8l3.4 3.8M10.6 4.2 14 8l-3.4 3.8" stroke="#f28b30" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M9.1 3.6 6.9 12.4" stroke="#f28b30" stroke-width="1.45" stroke-linecap="round" opacity=".8"/>' +
  '</svg>';

/** Properties / INI 配置文件（IDEA 键值条） */
const ICON_PROPERTIES =
  `${SVG_OPEN} fill="none">` +
  '<rect x="2" y="2.2" width="12" height="11.6" rx="1.6" stroke="#7f9cc0" stroke-width="1.2"/>' +
  '<path d="M4.3 5.4h2.5M4.3 8h2.5M4.3 10.6h2.5" stroke="#548af7" stroke-width="1.35" stroke-linecap="round"/>' +
  '<path d="M8.6 5.4h3.1M8.6 8h3.1M8.6 10.6h2.4" stroke="#9ea7b3" stroke-width="1.35" stroke-linecap="round"/>' +
  '</svg>';

/** SQL / 数据库圆柱（DataGrip / IDEA） */
const ICON_SQL =
  `${SVG_OPEN} fill="none">` +
  '<ellipse cx="8" cy="4.2" rx="5.2" ry="2" fill="#4ea1f3"/>' +
  '<path d="M2.8 4.2v7.6c0 1.1 2.3 2 5.2 2s5.2-.9 5.2-2V4.2" stroke="#4ea1f3" stroke-width="1.35"/>' +
  '<path d="M2.8 8c0 1.1 2.3 2 5.2 2s5.2-.9 5.2-2" stroke="#4ea1f3" stroke-width="1.25"/>' +
  '</svg>';

// ---------- Rust (RustRover) ----------

/** Rust 官方齿轮 + R 图标 */
const ICON_RUST =
  `${SVG_OPEN} fill="none">` +
  '<circle cx="8" cy="8" r="5.1" stroke="#e06c43" stroke-width="1.6"/>' +
  '<path d="M8 1v1.4M8 13.6V15M1 8h1.4M13.6 8H15M3.05 3.05l1 1M11.95 11.95l1 1M12.95 3.05l-1 1M4.05 11.95l-1 1" stroke="#e06c43" stroke-width="1.75" stroke-linecap="round"/>' +
  '<path d="M6.2 10.6V5.5h2.1a1.3 1.3 0 0 1 0 2.6H6.2M8.2 8.1l1.8 2.5" stroke="#e06c43" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg>';

/** Cargo.toml / Cargo.lock：RustRover 货箱图标 */
const ICON_CARGO =
  `${SVG_OPEN}>` +
  '<path d="M8 1.8 13.8 4.8 8 7.8 2.2 4.8z" fill="#f0a854"/>' +
  '<path d="M2.2 4.8 8 7.8v6.2L2.2 11z" fill="#d9822b"/>' +
  '<path d="M13.8 4.8 8 7.8v6.2L13.8 11z" fill="#b4631c"/>' +
  '<path d="M5.1 3.3 10.9 6.3" stroke="#fff" stroke-width="1.05" opacity=".55"/>' +
  '</svg>';

/** TOML 官方 [T] 图标 */
const ICON_TOML =
  `${SVG_OPEN} fill="none">` +
  '<path d="M4.2 3.1H2.4v9.8h1.8M11.8 3.1h1.8v9.8h-1.8" stroke="#8a97a6" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M5.6 5.3h4.8M8 5.3v5.7" stroke="#d96846" stroke-width="1.6" stroke-linecap="round"/>' +
  '</svg>';

// ---------- Python (PyCharm) ----------

/** Python 官方双蛇图标（蓝蛇 + 黄蛇，精确对应 PyCharm） */
const ICON_PYTHON =
  `${SVG_OPEN}>` +
  '<path d="M7.9 1.6c-2.6 0-2.5 1.1-2.5 1.1v1.2h2.6v.4H4.3s-2.5-.3-2.5 2.6c0 2.9 2.2 2.8 2.2 2.8h1.3V8.4s-.1-1.6 1.6-1.6h2.7s1.5 0 1.5-1.5V3.1s.2-1.5-3.2-1.5z" fill="#3b82c4"/>' +
  '<circle cx="6.5" cy="3.1" r=".65" fill="#fff"/>' +
  '<path d="M8.1 14.4c2.6 0 2.5-1.1 2.5-1.1v-1.2H8v-.4h3.7s2.5.3 2.5-2.6c0-2.9-2.2-2.8-2.2-2.8h-1.3v1.3s.1 1.6-1.6 1.6H6.4s-1.5 0-1.5 1.5v2.2s-.2 1.5 3.2 1.5z" fill="#ffd43b"/>' +
  '<circle cx="9.5" cy="12.9" r=".65" fill="#fff"/>' +
  '</svg>';

/** Jupyter Notebook (.ipynb) 官方橙色月弧标 */
const ICON_JUPYTER =
  `${SVG_OPEN}>` +
  '<path d="M3.2 6.6c1.2-1.5 3-2.3 4.8-2.3s3.6.8 4.8 2.3c-1.3-.9-3-1.4-4.8-1.4s-3.5.5-4.8 1.4z" fill="#f37626"/>' +
  '<path d="M3.2 9.4c1.2 1.5 3 2.3 4.8 2.3s3.6-.8 4.8-2.3c-1.3.9-3 1.4-4.8 1.4s-3.5-.5-4.8-1.4z" fill="#f37626"/>' +
  '<circle cx="12.5" cy="3.2" r="1.15" fill="#9ea7b3"/>' +
  '<circle cx="3.8" cy="12.9" r=".95" fill="#9ea7b3"/>' +
  '<circle cx="12.1" cy="13.2" r=".7" fill="#9ea7b3"/>' +
  '</svg>';

// ---------- Frontend (WebStorm) ----------

/** TypeScript 官方蓝色方标 + 矢量 TS */
const ICON_TS =
  `${SVG_OPEN}>` +
  '<rect x="1.5" y="1.5" width="13" height="13" rx="1.8" fill="#3178c6"/>' +
  '<path d="M4.1 8.2h3.7M5.95 8.2v4.3" fill="none" stroke="#fff" stroke-width="1.35" stroke-linecap="round"/>' +
  '<path d="M12.6 9c-.25-.55-.8-.85-1.5-.85-.85 0-1.4.4-1.4 1.05 0 .6.45.88 1.3 1.06l.45.11c.85.2 1.25.55 1.25 1.15 0 .78-.68 1.21-1.65 1.21-.8 0-1.4-.3-1.7-.88" fill="none" stroke="#fff" stroke-width="1.2" stroke-linecap="round"/>' +
  '</svg>';

/** TypeScript 声明文件 (.d.ts)：深蓝 TS 边框标 */
const ICON_DTS =
  `${SVG_OPEN}>` +
  '<rect x="1.7" y="1.7" width="12.6" height="12.6" rx="1.8" fill="#1e3a5f" stroke="#539bf5" stroke-width="1.15"/>' +
  '<path d="M4.2 8.2h3.6M6 8.2v4.1" fill="none" stroke="#8cc4ff" stroke-width="1.3" stroke-linecap="round"/>' +
  '<path d="M12.5 9c-.25-.5-.78-.8-1.45-.8-.82 0-1.35.38-1.35 1 0 .58.44.85 1.26 1.03l.44.1c.82.2 1.2.54 1.2 1.12 0 .75-.65 1.16-1.6 1.16-.78 0-1.35-.28-1.65-.84" fill="none" stroke="#8cc4ff" stroke-width="1.15" stroke-linecap="round"/>' +
  '</svg>';

/** JavaScript 官方黄色方标 + 矢量 JS */
const ICON_JS =
  `${SVG_OPEN}>` +
  '<rect x="1.5" y="1.5" width="13" height="13" rx="1.8" fill="#f0d02b"/>' +
  '<path d="M7.5 8.1v3.05c0 .95-.55 1.5-1.45 1.5-.65 0-1.15-.3-1.4-.8" fill="none" stroke="#1e1f22" stroke-width="1.35" stroke-linecap="round"/>' +
  '<path d="M12.6 9c-.25-.55-.8-.85-1.5-.85-.85 0-1.4.4-1.4 1.05 0 .6.45.88 1.3 1.06l.45.11c.85.2 1.25.55 1.25 1.15 0 .78-.68 1.21-1.65 1.21-.8 0-1.4-.3-1.7-.88" fill="none" stroke="#1e1f22" stroke-width="1.2" stroke-linecap="round"/>' +
  '</svg>';

/** React 原子图标（JSX 青色 / TSX TypeScript 蓝色） */
function reactSvg(color: string): string {
  return (
    `${SVG_OPEN} fill="none">` +
    `<circle cx="8" cy="8" r="1.45" fill="${color}"/>` +
    `<ellipse cx="8" cy="8" rx="6.4" ry="2.45" stroke="${color}" stroke-width="1.15"/>` +
    `<ellipse cx="8" cy="8" rx="6.4" ry="2.45" stroke="${color}" stroke-width="1.15" transform="rotate(60 8 8)"/>` +
    `<ellipse cx="8" cy="8" rx="6.4" ry="2.45" stroke="${color}" stroke-width="1.15" transform="rotate(120 8 8)"/>` +
    '</svg>'
  );
}

const ICON_JSX = reactSvg('#61dafb');
const ICON_TSX = reactSvg('#4799e8');

/** Vue.js 官方双层 V 图标 */
const ICON_VUE =
  `${SVG_OPEN}>` +
  '<path d="M1.4 2.5h2.7L8 9.2l3.9-6.7h2.7L8 13.9z" fill="#41b883"/>' +
  '<path d="M4.1 2.5h2.3L8 5.3l1.6-2.8h2.3L8 9.2z" fill="#35495e"/>' +
  '</svg>';

/** Svelte 官方火焰 S 标 */
const ICON_SVELTE =
  `${SVG_OPEN}>` +
  '<path d="M12.5 3.6c-1.1-1.6-3.3-2.1-4.9-1.1L4.2 4.7a3.2 3.2 0 0 0-1.1 4.2c.2.4.5.7.8.9-.3.7-.3 1.5.1 2.2 1.1 1.6 3.3 2.1 4.9 1.1l3.4-2.2a3.2 3.2 0 0 0 1.1-4.2 2.9 2.9 0 0 0-.8-.9c.3-.7.3-1.5-.1-2.2z" fill="#ff3e00"/>' +
  '<path d="M7.2 11.7a1.7 1.7 0 0 1-2-.6 1.5 1.5 0 0 1 .4-2.1l2.8-1.8a.9.9 0 0 1 1.1.3.8.8 0 0 1-.2 1.1l-2.3 1.5c-.3.2-.4.6-.2.9s.6.4.9.2l2.3-1.5a2 2 0 0 0 .6-2.7 2.1 2.1 0 0 0-2.8-.7L5 8.1a.9.9 0 0 1-1.1-.3.8.8 0 0 1 .2-1.1l2.5-1.6a1.7 1.7 0 0 1 2 .6" fill="none" stroke="#fff" stroke-width="1.15" stroke-linecap="round"/>' +
  '</svg>';

/** Astro 官方星箭 A 标 */
const ICON_ASTRO =
  `${SVG_OPEN}>` +
  '<path d="M5.7 2.2h4.6l2.9 8.6-2.4-.9-1.2-3.7H6.4L5.2 9.9l-2.4.9z" fill="#ff5d01"/>' +
  '<path d="M6.4 10.9c.7.9 1.2 1.5 1.6 2.9.4-1.4.9-2 1.6-2.9-.9.4-2.3.4-3.2 0z" fill="#ff9e44"/>' +
  '</svg>';

/** HTML5 官方橙色盾牌 + 5 */
const ICON_HTML =
  `${SVG_OPEN}>` +
  '<path d="M2.4 1.8h11.2l-1 10.6L8 14.2l-4.6-1.8z" fill="#e44d26"/>' +
  '<path d="M8 2.8h4.6l-.8 8.9L8 13.1z" fill="#f16529"/>' +
  '<path d="M5.2 4.6h5.6l-.15 1.4H6.7l.15 1.5h3.7l-.3 3.4L8 11.6l-2.2-.7-.15-1.7h1.4l.08.8.87.26.87-.26.1-1.15H5.6z" fill="#fff"/>' +
  '</svg>';

/** CSS3 官方蓝色盾牌 + 3 */
const ICON_CSS =
  `${SVG_OPEN}>` +
  '<path d="M2.4 1.8h11.2l-1 10.6L8 14.2l-4.6-1.8z" fill="#264de4"/>' +
  '<path d="M8 2.8h4.6l-.8 8.9L8 13.1z" fill="#2965f1"/>' +
  '<path d="M5.1 4.6h5.8l-.15 1.4H6.6l.1 1.3h3.9l-.3 3.6L8 11.6l-2.3-.7-.15-1.7h1.4l.08.8.97.26.95-.26.12-1.3H5.5l-.12-1.35h3.9l.08-.95H5.25z" fill="#fff"/>' +
  '</svg>';

/** Sass / SCSS 官方粉色 S 徽标 */
const ICON_SASS =
  `${SVG_OPEN}>` +
  '<circle cx="8" cy="8" r="6.4" fill="#cf649a"/>' +
  '<path d="M10.4 5.7c-.4-.7-1.4-1-2.5-.8-1.4.2-2.5 1.1-2.5 2.1 0 .9.8 1.4 2.1 1.7 1.3.3 2.1.7 2.1 1.5 0 1-1.1 1.7-2.4 1.7-1.1 0-1.9-.4-2.2-1.1" fill="none" stroke="#fff" stroke-width="1.35" stroke-linecap="round"/>' +
  '</svg>';

/** Less 官方蓝色 {L} 标 */
const ICON_LESS =
  `${SVG_OPEN}>` +
  '<rect x="1.6" y="3.2" width="12.8" height="9.6" rx="1.8" fill="#2b5b9a"/>' +
  '<path d="M4.6 5.6c-.7 0-1 .4-1 1v.9c0 .4-.3.6-.7.7.4.1.7.3.7.7v.9c0 .6.3 1 1 1M11.4 5.6c.7 0 1 .4 1 1v.9c0 .4.3.6.7.7-.4.1-.7.3-.7.7v.9c0 .6-.3 1-1 1" fill="none" stroke="#9ec5fe" stroke-width="1.1" stroke-linecap="round"/>' +
  '<path d="M6.8 5.6v4.6h2.6" fill="none" stroke="#fff" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg>';

/** JSON 官方金色花括号（WebStorm / IDEA） */
const ICON_JSON =
  `${SVG_OPEN} fill="none">` +
  '<path d="M5.8 2.6h-.6c-1 0-1.5.55-1.5 1.55v1.55c0 .9-.5 1.45-1.45 1.75v1.1c.95.3 1.45.85 1.45 1.75v1.55c0 1 .5 1.55 1.5 1.55h.6" stroke="#e5b53a" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M10.2 2.6h.6c1 0 1.5.55 1.5 1.55v1.55c0 .9.5 1.45 1.45 1.75v1.1c-.95.3-1.45.85-1.45 1.75v1.55c0 1-.5 1.55-1.5 1.55h-.6" stroke="#e5b53a" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<circle cx="8" cy="6.4" r=".9" fill="#e5b53a"/>' +
  '<circle cx="8" cy="9.7" r=".9" fill="#e5b53a"/>' +
  '</svg>';

/** Node.js 官方绿色六边形（package.json） */
const ICON_NODE =
  `${SVG_OPEN}>` +
  '<path d="M8 1.5 13.7 4.75v6.5L8 14.5 2.3 11.25v-6.5z" fill="#5fa04e"/>' +
  '<path d="M8 4.4 11.1 6.2v3.6L8 11.6 4.9 9.8V6.2z" fill="none" stroke="#fff" stroke-width="1.2" opacity=".9"/>' +
  '</svg>';

/** npm 官方红色方标（package-lock.json / .npmrc） */
const ICON_NPM =
  `${SVG_OPEN}>` +
  '<rect x="1.8" y="1.8" width="12.4" height="12.4" rx="1.4" fill="#cb3837"/>' +
  '<path d="M4.2 11.6V4.4h7.6v7.2H9.6V6.6H7.8v5z" fill="#fff"/>' +
  '</svg>';

/** Yarn 官方蓝绿毛线球标 */
const ICON_YARN =
  `${SVG_OPEN}>` +
  '<circle cx="8" cy="8" r="6.3" fill="#2c8ebb"/>' +
  '<path d="M4.8 9.8c1-2.5 2.8-4.2 5.4-4.7M5.7 11.5c1.3-1.6 3.1-2.5 5.4-2.6M7.2 4.3c.4 1.6.1 3.4-1 5" fill="none" stroke="#fff" stroke-width="1.15" stroke-linecap="round"/>' +
  '</svg>';

/** pnpm 官方四格方块标 */
const ICON_PNPM =
  `${SVG_OPEN}>` +
  '<rect x="2.2" y="2.2" width="3.5" height="3.5" rx=".4" fill="#f9ad00"/>' +
  '<rect x="6.25" y="2.2" width="3.5" height="3.5" rx=".4" fill="#f9ad00"/>' +
  '<rect x="10.3" y="2.2" width="3.5" height="3.5" rx=".4" fill="#f9ad00"/>' +
  '<rect x="10.3" y="6.25" width="3.5" height="3.5" rx=".4" fill="#f9ad00"/>' +
  '<rect x="6.25" y="6.25" width="3.5" height="3.5" rx=".4" fill="#7c858f"/>' +
  '<rect x="2.2" y="10.3" width="3.5" height="3.5" rx=".4" fill="#7c858f"/>' +
  '<rect x="6.25" y="10.3" width="3.5" height="3.5" rx=".4" fill="#7c858f"/>' +
  '<rect x="10.3" y="10.3" width="3.5" height="3.5" rx=".4" fill="#7c858f"/>' +
  '</svg>';

/** Vite 官方紫蓝 V + 黄色闪电 */
const ICON_VITE =
  `${SVG_OPEN}>` +
  '<path d="M2 3.2 8 14l6-10.8L8 4.9z" fill="#646cff"/>' +
  '<path d="M9.6 1.8 5.8 7.5h2.4l-1.1 4.7 4.4-6.3H9l1.4-4.1z" fill="#ffca28"/>' +
  '</svg>';

/** ESLint 官方紫色六边形 + 内菱形 */
const ICON_ESLINT =
  `${SVG_OPEN}>` +
  '<path d="M8 1.5 13.7 4.75v6.5L8 14.5 2.3 11.25v-6.5z" fill="#4b32c3"/>' +
  '<path d="M8 4.4 11.1 6.2v3.6L8 11.6 4.9 9.8V6.2z" fill="#8080f2"/>' +
  '<path d="M8 5.9 9.8 8 8 10.1 6.2 8z" fill="#fff"/>' +
  '</svg>';

/** Tailwind CSS 官方双波浪 */
const ICON_TAILWIND =
  `${SVG_OPEN}>` +
  '<path d="M8 4.2c-1.8 0-2.9.9-3.3 2.7.7-.9 1.5-1.2 2.3-1 .5.1.9.5 1.3.9.7.7 1.5 1.4 3.1 1.4 1.8 0 2.9-.9 3.3-2.7-.7.9-1.5 1.2-2.3 1-.5-.1-.9-.5-1.3-.9C10.4 4.9 9.6 4.2 8 4.2zM4.6 8.2c-1.8 0-2.9.9-3.3 2.7.7-.9 1.5-1.2 2.3-1 .5.1.9.5 1.3.9.7.7 1.5 1.4 3.1 1.4 1.8 0 2.9-.9 3.3-2.7-.7.9-1.5 1.2-2.3 1-.5-.1-.9-.5-1.3-.9-.7-.7-1.5-1.4-3.1-1.4z" fill="#38bdf8"/>' +
  '</svg>';

/** GraphQL 官方粉色六边形三角标 */
const ICON_GRAPHQL =
  `${SVG_OPEN} fill="none">` +
  '<path d="M8 2.1 13.1 5.05v5.9L8 13.9 2.9 10.95v-5.9z" stroke="#e535ab" stroke-width="1.15"/>' +
  '<path d="M8 2.1 13.1 10.95H2.9z" stroke="#e535ab" stroke-width="1.15" stroke-linejoin="round"/>' +
  '<circle cx="8" cy="2.1" r="1.1" fill="#e535ab"/>' +
  '<circle cx="13.1" cy="5.05" r="1.1" fill="#e535ab"/>' +
  '<circle cx="13.1" cy="10.95" r="1.1" fill="#e535ab"/>' +
  '<circle cx="8" cy="13.9" r="1.1" fill="#e535ab"/>' +
  '<circle cx="2.9" cy="10.95" r="1.1" fill="#e535ab"/>' +
  '<circle cx="2.9" cy="5.05" r="1.1" fill="#e535ab"/>' +
  '</svg>';

/** SVG 矢量文件：橙金矢量菱形 + 节点 */
const ICON_SVG =
  `${SVG_OPEN} fill="none">` +
  '<path d="M8 2.2 13.8 8 8 13.8 2.2 8z" stroke="#ffb13b" stroke-width="1.35"/>' +
  '<circle cx="8" cy="2.2" r="1.15" fill="#ffb13b"/>' +
  '<circle cx="13.8" cy="8" r="1.15" fill="#ffb13b"/>' +
  '<circle cx="8" cy="13.8" r="1.15" fill="#ffb13b"/>' +
  '<circle cx="2.2" cy="8" r="1.15" fill="#ffb13b"/>' +
  '<circle cx="8" cy="8" r="1.6" fill="#ffb13b"/>' +
  '</svg>';

// ---------- DevOps / Git / 文档 / 脚本 / 其他语言 ----------

/** Docker 官方鲸鱼 + 集装箱图标 */
const ICON_DOCKER =
  `${SVG_OPEN}>` +
  '<rect x="3.5" y="6.1" width="1.8" height="1.5" rx=".2" fill="#2496ed"/>' +
  '<rect x="5.7" y="6.1" width="1.8" height="1.5" rx=".2" fill="#2496ed"/>' +
  '<rect x="7.9" y="6.1" width="1.8" height="1.5" rx=".2" fill="#2496ed"/>' +
  '<rect x="5.7" y="4.2" width="1.8" height="1.5" rx=".2" fill="#2496ed"/>' +
  '<rect x="7.9" y="4.2" width="1.8" height="1.5" rx=".2" fill="#2496ed"/>' +
  '<rect x="7.9" y="2.3" width="1.8" height="1.5" rx=".2" fill="#2496ed"/>' +
  '<path d="M1.4 8.2h10.4c.7 0 1.4-.3 1.8-.9.4-.6.4-1.3.2-1.8.8.3 1.3 1 1.4 1.8.1.9-.2 1.8-.9 2.3-.9 2.4-3.1 3.7-6.1 3.7-3.9 0-6.5-1.9-6.8-5.1z" fill="#2496ed"/>' +
  '<circle cx="4.1" cy="10.1" r=".55" fill="#fff"/>' +
  '</svg>';

/** Git 官方橙红菱形分支标（.gitignore 等） */
const ICON_GIT =
  `${SVG_OPEN}>` +
  '<path d="M8 1.2 14.8 8 8 14.8 1.2 8z" fill="#f05032"/>' +
  '<path d="M6.4 3.6 10.4 7.6M8 5.2v5.3" stroke="#fff" stroke-width="1.2" stroke-linecap="round"/>' +
  '<circle cx="8" cy="5.4" r="1.15" fill="#fff"/>' +
  '<circle cx="8" cy="10.6" r="1.15" fill="#fff"/>' +
  '<circle cx="10.4" cy="7.8" r="1.15" fill="#fff"/>' +
  '</svg>';

/** Markdown 官方 M↓ 图标 */
const ICON_MARKDOWN =
  `${SVG_OPEN} fill="none">` +
  '<rect x="1.5" y="3.2" width="13" height="9.6" rx="1.6" stroke="#539bf5" stroke-width="1.3"/>' +
  '<path d="M3.6 10.3V5.7l1.8 2.2 1.8-2.2v4.6" stroke="#539bf5" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M11 5.7v4.3M9.5 8.6 11 10.2l1.5-1.6" stroke="#539bf5" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg>';

/** YAML 官方红粉 Y + 结构线 */
const ICON_YAML =
  `${SVG_OPEN} fill="none">` +
  '<path d="M2.2 3.5 4.8 7.6V12.5M7.4 3.5 4.8 7.6" stroke="#e05a5a" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M9.4 5h4.2M9.4 8h3.4M9.4 11h4.2" stroke="#cb6e4e" stroke-width="1.45" stroke-linecap="round"/>' +
  '</svg>';

/** Shell 脚本终端 >_ 图标（JetBrains 绿） */
const ICON_SHELL =
  `${SVG_OPEN}>` +
  '<rect x="1.6" y="2.5" width="12.8" height="11" rx="1.8" fill="#4eaa25"/>' +
  '<path d="M4.4 6 6.7 8 4.4 10M8.2 10.2h3.4" fill="none" stroke="#fff" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg>';

/** .env 环境变量：金色钥匙图标 */
const ICON_ENV =
  `${SVG_OPEN} fill="none">` +
  '<circle cx="5.4" cy="8" r="2.9" stroke="#e3b94b" stroke-width="1.55"/>' +
  '<path d="M8.3 8h5.7M11.6 8v2.2M13.6 8v1.7" stroke="#e3b94b" stroke-width="1.55" stroke-linecap="round"/>' +
  '</svg>';

/** Lock 锁文件：金色挂锁 */
const ICON_LOCK =
  `${SVG_OPEN} fill="none">` +
  '<path d="M5.2 7V5.3a2.8 2.8 0 0 1 5.6 0V7" stroke="#d4a73c" stroke-width="1.5" stroke-linecap="round"/>' +
  '<rect x="3.2" y="7" width="9.6" height="6.8" rx="1.5" fill="#d4a73c"/>' +
  '<circle cx="8" cy="10.4" r="1.05" fill="#1e1f22"/>' +
  '</svg>';

/** C / C++ / C# 六边形语言标 */
function hexLangSvg(bg: string, inner: string): string {
  return `${SVG_OPEN}><path d="M8 1.5 13.7 4.75v6.5L8 14.5 2.3 11.25v-6.5z" fill="${bg}"/>${inner}</svg>`;
}

const ICON_C = hexLangSvg(
  '#5c8dbc',
  '<path d="M10.2 6.1a2.7 2.7 0 1 0 0 3.8" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>',
);

const ICON_CPP = hexLangSvg(
  '#3c78c8',
  '<path d="M8.3 6.1a2.5 2.5 0 1 0 0 3.8" fill="none" stroke="#fff" stroke-width="1.5" stroke-linecap="round"/>' +
    '<path d="M10.4 6.9v2.2M9.3 8h2.2" stroke="#fff" stroke-width="1.2" stroke-linecap="round"/>',
);

const ICON_CSHARP = hexLangSvg(
  '#9b4f96',
  '<path d="M8.1 6.1a2.5 2.5 0 1 0 0 3.8" fill="none" stroke="#fff" stroke-width="1.5" stroke-linecap="round"/>' +
    '<path d="M9.9 6.6v2.8M11.3 6.6v2.8M9.2 7.5h2.8M9.2 8.6h2.8" stroke="#fff" stroke-width=".95" stroke-linecap="round"/>',
);

/** PHP 官方紫色椭圆标 */
const ICON_PHP =
  `${SVG_OPEN}>` +
  '<ellipse cx="8" cy="8" rx="6.6" ry="4.4" fill="#777bb4"/>' +
  '<path d="M5.6 10.3V5.7h2a1.4 1.4 0 0 1 0 2.8h-2M9.8 10.3V5.7M9.8 7.8h1.5a1.1 1.1 0 0 1 1.1 1.1v1.4" fill="none" stroke="#fff" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg>';

/** Ruby 官方红宝石图标 */
const ICON_RUBY =
  `${SVG_OPEN}>` +
  '<path d="M4.6 2.5h6.8l2.8 3.6L8 13.7 1.8 6.1z" fill="#cc342d"/>' +
  '<path d="M4.6 2.5 8 6.1l3.4-3.6M1.8 6.1h12.4M5.4 6.1 8 13.7l2.6-7.6" fill="none" stroke="#ff9a96" stroke-width=".9" opacity=".65"/>' +
  '</svg>';

/** Swift 官方橙色雨燕标 */
const ICON_SWIFT =
  `${SVG_OPEN}>` +
  '<rect x="1.5" y="1.5" width="13" height="13" rx="2.8" fill="#f05138"/>' +
  '<path d="M12.2 11.2c-1.8 1.5-5.3 1.4-7.9-1.1 1.7.7 3.6.6 4.7-.3-1.8-1-3.3-2.7-4.1-4.5 1.4 1.2 3 2.1 4.4 2.5-.9-1.2-1.7-2.6-2-4 1.4 1.4 2.9 2.4 4.2 3.1.4-1 .2-2.2-.3-3.2 1.8 1.6 2.5 4.4 1.3 6.5.5.4.6.8.3 1.2-.2-.2-.4-.3-.6-.2z" fill="#fff"/>' +
  '</svg>';

/** Dart 官方双蓝飞镖标 */
const ICON_DART =
  `${SVG_OPEN}>` +
  '<path d="M4.3 4.3 9.7 2.2l4.1 4.1-2.1 5.4-5.4 2.1-4.1-4.1z" fill="#0175c2"/>' +
  '<path d="M4.3 4.3h5.9l3.6 3.6v4.3H9.5z" fill="#13b9fd"/>' +
  '<path d="M4.3 4.3 9.5 9.5v4.3L2.2 9.7z" fill="#00b4ab"/>' +
  '</svg>';

/** Protobuf 图标 */
const ICON_PROTO =
  `${SVG_OPEN} fill="none">` +
  '<path d="M3.2 4.5 8 1.8l4.8 2.7v7L8 14.2l-4.8-2.7z" stroke="#4e9af1" stroke-width="1.35" stroke-linejoin="round"/>' +
  '<path d="M3.2 4.5 8 7.3l4.8-2.8M8 7.3v6.9" stroke="#29beb0" stroke-width="1.25"/>' +
  '</svg>';

/** Makefile / CMake 构建齿轮 */
const ICON_BUILD =
  `${SVG_OPEN} fill="none">` +
  '<circle cx="8" cy="8" r="2.4" stroke="#e37933" stroke-width="1.45"/>' +
  '<path d="M8 2.1v1.7M8 12.2v1.7M2.1 8h1.7M12.2 8h1.7M3.8 3.8l1.2 1.2M11 11l1.2 1.2M12.2 3.8 11 5M5 11l-1.2 1.2" stroke="#e37933" stroke-width="1.5" stroke-linecap="round"/>' +
  '</svg>';

/** License 证书勋章 */
const ICON_LICENSE =
  `${SVG_OPEN}>` +
  '<circle cx="8" cy="6.2" r="4" fill="#e0b84c"/>' +
  '<circle cx="8" cy="6.2" r="2" fill="#fff" opacity=".45"/>' +
  '<path d="M5.6 9.5 4.7 14.3 8 12.6l3.3 1.7-.9-4.8" fill="#c99a2e"/>' +
  '</svg>';

/** 图片：相框 + 太阳 + 山形 */
const ICON_IMAGE =
  `${SVG_OPEN}>` +
  '<rect x="1.8" y="2.9" width="12.4" height="10.2" rx="1.6" fill="#a074c4"/>' +
  '<circle cx="5.6" cy="6.4" r="1.25" fill="#fff" opacity=".92"/>' +
  '<path d="M3.1 11.7 6.3 8.1l2 2 2.3-2.5 2.3 4.1z" fill="#fff" opacity=".72"/>' +
  '</svg>';

/** 压缩包：盒体 + 拉链 */
const ICON_ARCHIVE =
  `${SVG_OPEN}>` +
  '<rect x="2.2" y="2.6" width="11.6" height="2.8" rx="1" fill="#8c959f"/>' +
  '<path d="M3 6h10v6.6c0 .8-.6 1.4-1.4 1.4H4.4c-.8 0-1.4-.6-1.4-1.4z" fill="#8c959f" opacity=".82"/>' +
  '<rect x="7.1" y="6" width="1.8" height="3.8" rx=".4" fill="#fff" opacity=".68"/>' +
  '</svg>';

/** 文本 / 日志文档 */
const ICON_DOC =
  `${SVG_OPEN}>` +
  '<path d="M3.2 1.6h5.4l4.2 4v8.8H3.2z" fill="#8c959f"/>' +
  '<path d="M8.6 1.6v4h4.2" fill="#fff" opacity=".35"/>' +
  '<path d="M5.4 8.6h5.2M5.4 10.8h4" stroke="#fff" stroke-width="1.15" stroke-linecap="round" opacity=".82"/>' +
  '</svg>';

/** 未知类型兜底图标 */
const ICON_PLAIN =
  `${SVG_OPEN}>` +
  '<path d="M3.2 1.6h5.4l4.2 4v8.8H3.2z" fill="#8c959f"/>' +
  '<path d="M8.6 1.6v4h4.2" fill="#fff" opacity=".35"/>' +
  '</svg>';

// ---------- 文件名与扩展名映射 ----------

/** 精确完整文件名 → 图标 SVG（键全小写） */
const NAME_ICONS: Record<string, string> = {
  // Go
  'go.mod': ICON_GO_MOD,
  'go.work': ICON_GO_MOD,
  'go.sum': ICON_GO_SUM,
  'go.work.sum': ICON_GO_SUM,

  // Java / JVM
  'pom.xml': ICON_MAVEN,
  mvnw: ICON_MAVEN,
  'mvnw.cmd': ICON_MAVEN,
  'build.gradle': ICON_GRADLE,
  'build.gradle.kts': ICON_GRADLE,
  'settings.gradle': ICON_GRADLE,
  'settings.gradle.kts': ICON_GRADLE,
  gradlew: ICON_GRADLE,
  'gradlew.bat': ICON_GRADLE,

  // Rust
  'cargo.toml': ICON_CARGO,
  'cargo.lock': ICON_CARGO,
  'rust-toolchain': ICON_RUST,
  'rust-toolchain.toml': ICON_RUST,
  'rustfmt.toml': ICON_TOML,
  'clippy.toml': ICON_TOML,

  // Python
  'pyproject.toml': ICON_TOML,
  'requirements.txt': ICON_PYTHON,
  pipfile: ICON_PYTHON,
  'pipfile.lock': ICON_LOCK,
  'poetry.lock': ICON_LOCK,
  'uv.lock': ICON_LOCK,
  '.python-version': ICON_PYTHON,

  // Frontend
  'package.json': ICON_NODE,
  'package-lock.json': ICON_NPM,
  '.npmrc': ICON_NPM,
  'yarn.lock': ICON_YARN,
  '.yarnrc': ICON_YARN,
  '.yarnrc.yml': ICON_YARN,
  'pnpm-lock.yaml': ICON_PNPM,
  'pnpm-workspace.yaml': ICON_PNPM,
  'tsconfig.json': ICON_TS,
  'jsconfig.json': ICON_JS,
  '.nvmrc': ICON_NODE,
  '.node-version': ICON_NODE,

  // DevOps / Git / 通用
  dockerfile: ICON_DOCKER,
  '.dockerignore': ICON_DOCKER,
  'docker-compose.yml': ICON_DOCKER,
  'docker-compose.yaml': ICON_DOCKER,
  'compose.yml': ICON_DOCKER,
  'compose.yaml': ICON_DOCKER,
  '.gitignore': ICON_GIT,
  '.gitattributes': ICON_GIT,
  '.gitmodules': ICON_GIT,
  '.gitkeep': ICON_GIT,
  '.editorconfig': ICON_PROPERTIES,
  '.env': ICON_ENV,
  makefile: ICON_BUILD,
  'cmakelists.txt': ICON_BUILD,
  license: ICON_LICENSE,
  'license.md': ICON_LICENSE,
  'license.txt': ICON_LICENSE,
  readme: ICON_MARKDOWN,
  'readme.md': ICON_MARKDOWN,
  gemfile: ICON_RUBY,
  rakefile: ICON_RUBY,
};

/** 扩展名 → 图标 SVG（键为小写、不含点） */
const EXT_ICONS: Record<string, string> = {
  // Go
  go: ICON_GO,
  mod: ICON_GO_MOD,
  sum: ICON_GO_SUM,

  // Java / JVM
  java: ICON_JAVA,
  kt: ICON_KOTLIN,
  kts: ICON_KOTLIN,
  gradle: ICON_GRADLE,
  groovy: ICON_GROOVY,
  scala: ICON_SCALA,
  sbt: ICON_SCALA,
  xml: ICON_XML,
  xsd: ICON_XML,
  xsl: ICON_XML,
  xslt: ICON_XML,
  plist: ICON_XML,
  xaml: ICON_XML,
  properties: ICON_PROPERTIES,
  sql: ICON_SQL,

  // Rust
  rs: ICON_RUST,
  toml: ICON_TOML,

  // Python
  py: ICON_PYTHON,
  pyi: ICON_PYTHON,
  pyw: ICON_PYTHON,
  ipynb: ICON_JUPYTER,

  // Frontend
  ts: ICON_TS,
  mts: ICON_TS,
  cts: ICON_TS,
  tsx: ICON_TSX,
  js: ICON_JS,
  mjs: ICON_JS,
  cjs: ICON_JS,
  jsx: ICON_JSX,
  vue: ICON_VUE,
  svelte: ICON_SVELTE,
  astro: ICON_ASTRO,
  html: ICON_HTML,
  htm: ICON_HTML,
  css: ICON_CSS,
  scss: ICON_SASS,
  sass: ICON_SASS,
  less: ICON_LESS,
  json: ICON_JSON,
  jsonc: ICON_JSON,
  json5: ICON_JSON,
  graphql: ICON_GRAPHQL,
  gql: ICON_GRAPHQL,
  svg: ICON_SVG,

  // 其他语言
  c: ICON_C,
  h: ICON_C,
  cc: ICON_CPP,
  cpp: ICON_CPP,
  cxx: ICON_CPP,
  hpp: ICON_CPP,
  hh: ICON_CPP,
  hxx: ICON_CPP,
  cs: ICON_CSHARP,
  php: ICON_PHP,
  rb: ICON_RUBY,
  swift: ICON_SWIFT,
  dart: ICON_DART,
  proto: ICON_PROTO,

  // 配置 / 脚本 / 文档 / 媒体
  yaml: ICON_YAML,
  yml: ICON_YAML,
  ini: ICON_PROPERTIES,
  conf: ICON_PROPERTIES,
  cfg: ICON_PROPERTIES,
  env: ICON_ENV,
  lock: ICON_LOCK,
  dockerfile: ICON_DOCKER,

  md: ICON_MARKDOWN,
  markdown: ICON_MARKDOWN,
  mdx: ICON_MARKDOWN,
  rst: ICON_DOC,
  adoc: ICON_DOC,
  txt: ICON_DOC,
  log: ICON_DOC,
  csv: ICON_DOC,

  sh: ICON_SHELL,
  bash: ICON_SHELL,
  zsh: ICON_SHELL,
  fish: ICON_SHELL,
  ps1: ICON_SHELL,
  bat: ICON_SHELL,
  cmd: ICON_SHELL,

  png: ICON_IMAGE,
  jpg: ICON_IMAGE,
  jpeg: ICON_IMAGE,
  gif: ICON_IMAGE,
  ico: ICON_IMAGE,
  webp: ICON_IMAGE,
  bmp: ICON_IMAGE,
  avif: ICON_IMAGE,

  zip: ICON_ARCHIVE,
  tar: ICON_ARCHIVE,
  gz: ICON_ARCHIVE,
  tgz: ICON_ARCHIVE,
  rar: ICON_ARCHIVE,
  '7z': ICON_ARCHIVE,
  jar: ICON_ARCHIVE,
  war: ICON_ARCHIVE,
  vsix: ICON_ARCHIVE,
};

/** 复合文件名规则（在完整名之后、普通扩展名之前匹配） */
function matchPatternIcon(lower: string): string | undefined {
  if (lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts')) {
    return ICON_DTS;
  }
  if (lower.startsWith('dockerfile.') || lower.endsWith('.dockerfile')) {
    return ICON_DOCKER;
  }
  if (
    (lower.startsWith('docker-compose.') || lower.startsWith('compose.')) &&
    (lower.endsWith('.yml') || lower.endsWith('.yaml'))
  ) {
    return ICON_DOCKER;
  }
  if (lower.startsWith('.env.')) {
    return ICON_ENV;
  }
  if (lower.startsWith('tsconfig.') && lower.endsWith('.json')) {
    return ICON_TS;
  }
  if (lower.startsWith('vite.config.')) {
    return ICON_VITE;
  }
  if (lower.startsWith('eslint.config.') || lower.startsWith('.eslintrc')) {
    return ICON_ESLINT;
  }
  if (lower.startsWith('tailwind.config.')) {
    return ICON_TAILWIND;
  }
  if (lower.startsWith('requirements') && lower.endsWith('.txt')) {
    return ICON_PYTHON;
  }
  return undefined;
}

/** 取扩展名；以点开头的隐藏文件返回空串，交给文件名映射处理 */
function extOf(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx <= 0 ? '' : name.slice(idx + 1).toLowerCase();
}

/** 根据文件名返回官方风格的文件图标 SVG */
export function fileIcon(name: string): string {
  const lower = name.toLowerCase();
  return NAME_ICONS[lower] ?? matchPatternIcon(lower) ?? EXT_ICONS[extOf(lower)] ?? ICON_PLAIN;
}

// ---------- 文件夹图标（JetBrains New UI 风格） ----------

/** 目录默认色（JetBrains 暖黄） */
const DEFAULT_DIR_COLOR = '#d8a94e';

/** 常见目录名 → 语义主题色（贴合 IDEA Sources / Tests / Resources 区分） */
const DIR_COLORS: Record<string, string> = {
  src: '#548af7',
  cmd: '#42a5d6',
  pkg: '#42a5d6',
  internal: '#42a5d6',
  crates: '#e07a52',
  config: '#7f9cc0',
  configs: '#7f9cc0',
  conf: '#7f9cc0',
  '.config': '#7f9cc0',
  test: '#62a558',
  tests: '#62a558',
  '__tests__': '#62a558',
  spec: '#62a558',
  specs: '#62a558',
  e2e: '#62a558',
  docs: '#4f9cf0',
  doc: '#4f9cf0',
  documentation: '#4f9cf0',
  scripts: '#42c8d6',
  bin: '#42c8d6',
  api: '#b07cf0',
  assets: '#a074c4',
  static: '#a074c4',
  public: '#a074c4',
  resources: '#a074c4',
  images: '#a074c4',
  img: '#a074c4',
  media: '#a074c4',
  node_modules: '#7a8189',
  vendor: '#7a8189',
  dist: '#7a8189',
  build: '#7a8189',
  out: '#7a8189',
  target: '#7a8189',
  '.github': '#e37933',
  '.git': '#e37933',
  '.vscode': '#4f9cf0',
  '.idea': '#4f9cf0',
};

/** 统一细描边、半透明底色与前盖的双色文件夹，不依赖重复 SVG id。 */
function folderClosedSvg(color: string): string {
  return `${SVG_OPEN} fill="none" aria-hidden="true">` +
    `<path d="M1.5 5V3.8a1 1 0 0 1 1-1h3.1l1.5 1.5h6.4a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V5Z" fill="${color}" fill-opacity=".18" stroke="${color}" stroke-width="1.1" stroke-linejoin="round"/>` +
    `<path d="M1.8 6h12.4v6a.7.7 0 0 1-.7.7h-11a.7.7 0 0 1-.7-.7Z" fill="${color}" fill-opacity=".38"/>` +
    `<path d="M2.5 6h11" stroke="${color}" stroke-opacity=".7" stroke-linecap="round"/>` + '</svg>';
}

function folderOpenSvg(color: string): string {
  return `${SVG_OPEN} fill="none" aria-hidden="true">` +
    `<path d="M1.5 11.8v-8a1 1 0 0 1 1-1h3.1l1.5 1.5h6.1a1 1 0 0 1 1 1v1.2" fill="${color}" fill-opacity=".18" stroke="${color}" stroke-width="1.1" stroke-linejoin="round"/>` +
    `<path d="M3.6 6.5h10.6a.7.7 0 0 1 .7.9l-1.4 4.9a1 1 0 0 1-1 .7h-10a.9.9 0 0 1-.9-1.2l1.1-4.5a1 1 0 0 1 .9-.8Z" fill="${color}" fill-opacity=".42" stroke="${color}" stroke-width="1.1" stroke-linejoin="round"/>` + '</svg>';
}

/** 分支节点使用同一套 16px 线性图标，颜色由主题语义变量提供。 */
export function branchIcon(current = false): string {
  return `${SVG_OPEN} fill="none" aria-hidden="true">` +
    '<path d="M4 5v6M11.5 5.5v1A3.5 3.5 0 0 1 8 10H4" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/>' +
    '<circle cx="4" cy="3.5" r="1.6" stroke="currentColor" stroke-width="1.25"/>' +
    '<circle cx="4" cy="12.5" r="1.6" stroke="currentColor" stroke-width="1.25"/>' +
    `<circle cx="11.5" cy="4" r="1.6" stroke="currentColor" stroke-width="1.25"${current ? ' fill="currentColor"' : ''}/>` + '</svg>';
}

/** 按颜色缓存文件夹图标对，避免大文件树渲染时重复拼接相同 SVG 字符串 */
const FOLDER_ICON_CACHE = new Map<string, { closed: string; open: string }>();

/** 根据目录名返回折叠 / 展开两套图标 */
export function folderIconPair(name: string): { closed: string; open: string } {
  const color = DIR_COLORS[name.toLowerCase()] ?? DEFAULT_DIR_COLOR;
  let pair = FOLDER_ICON_CACHE.get(color);
  if (!pair) {
    pair = { closed: folderClosedSvg(color), open: folderOpenSvg(color) };
    FOLDER_ICON_CACHE.set(color, pair);
  }
  return pair;
}
