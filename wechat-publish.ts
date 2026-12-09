import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VAULT_ROOT = process.env.VAULT_ROOT
  ? path.resolve(process.env.VAULT_ROOT)
  : path.resolve(__dirname, "../../..");

const ARTICLES_DIR = path.join(VAULT_ROOT, "90-Archive", "30-Articles");
const TOOLS_DIR = path.join(VAULT_ROOT, "90-Archive", "40-Tools");
const ATTACHMENTS_DIR = path.join(VAULT_ROOT, "90-Archive", "80-Resources", "Attachments");
const TRASH_DIR = path.join(VAULT_ROOT, ".trash");
const CACHE_JSON_PATH = path.join(__dirname, "reports", "wechat_articles.json");

const SKIP_INDEX_DIRS = new Set([
  ".git",
  ".trash",
  ".obsidian",
  "node_modules",
  "99-Cold",
]);

interface ParsedDoc {
  raw: string;
  eol: "\r\n" | "\n";
  hasFm: boolean;
  fmLines: string[];
  fmMap: Map<string, string>;
  body: string;
}

interface RefIssue {
  line: number;
  rawMatch: string;
  target: string;
  reason: string;
  resolvedPath?: string;
}

interface ImageRef {
  rawMatch: string;
  target: string;
  alt: string;
  absPath: string;
}

interface VaultEntry {
  relPath: string;
  absPath: string;
  baseName: string;
  ext: string;
}

function loadEnv(envPath: string): void {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

function resolveVaultFile(inputPath: string): string {
  const abs = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(VAULT_ROOT, inputPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`找不到文件: ${abs}`);
  }
  return abs;
}

function parseDoc(content: string): ParsedDoc {
  const eol: "\r\n" | "\n" = content.includes("\r\n") ? "\r\n" : "\n";
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/);
  if (!match) {
    return {
      raw: content,
      eol,
      hasFm: false,
      fmLines: [],
      fmMap: new Map(),
      body: content,
    };
  }
  const fmText = match[1];
  const fmLines = fmText.split(/\r?\n/);
  const fmMap = new Map<string, string>();
  for (const line of fmLines) {
    const m = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (m) {
      let val = m[2].trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      fmMap.set(m[1], val);
    }
  }
  const body = content.slice(match[0].length);
  return {
    raw: content,
    eol,
    hasFm: true,
    fmLines,
    fmMap,
    body,
  };
}

function updateFrontmatter(content: string, updates: Record<string, string>): string {
  const parsed = parseDoc(content);
  const eol = parsed.eol;
  const lines = [...parsed.fmLines];

  for (const [key, value] of Object.entries(updates)) {
    const idx = lines.findIndex((l) => new RegExp(`^${key}\\s*:`).test(l));
    const formatted = `${key}: ${value}`;
    if (idx !== -1) {
      lines[idx] = formatted;
    } else {
      lines.push(formatted);
    }
  }

  return `---${eol}${lines.join(eol)}${eol}---${eol}${parsed.body.replace(/^\r?\n/, "")}`;
}

function walkVault(dir: string, out: VaultEntry[] = []): VaultEntry[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_INDEX_DIRS.has(entry.name)) continue;
    const absPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkVault(absPath, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      out.push({
        relPath: path.relative(VAULT_ROOT, absPath).replace(/\\/g, "/"),
        absPath,
        baseName: path.basename(entry.name, ext),
        ext,
      });
    }
  }
  return out;
}

function resolveNoteTarget(
  targetRaw: string,
  sourceAbsPath: string,
  mdEntries: VaultEntry[]
): VaultEntry | null {
  let clean = targetRaw.split("#")[0].split("^")[0].trim();
  if (!clean) return null;
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // keep raw if invalid URI encoding
  }
  const normalized = clean.replace(/\\/g, "/").replace(/^\.\//, "");
  const sourceDir = path.dirname(sourceAbsPath);

  // 1. Relative to current file
  const relCandidate = path.resolve(sourceDir, normalized);
  for (const cand of [relCandidate, `${relCandidate}.md`]) {
    const hit = mdEntries.find((e) => path.resolve(e.absPath) === cand);
    if (hit) return hit;
  }

  // 2. Relative to VAULT_ROOT
  const rootCandidate = path.resolve(VAULT_ROOT, normalized);
  for (const cand of [rootCandidate, `${rootCandidate}.md`]) {
    const hit = mdEntries.find((e) => path.resolve(e.absPath) === cand);
    if (hit) return hit;
  }

  // 3. Obsidian short-name match
  const shortName = path.basename(normalized, ".md");
  const candidates = mdEntries.filter((e) => e.baseName === shortName);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  // Prefer 90-Archive/30-Articles then 90-Archive/40-Tools
  const inArticles = candidates.find((c) => c.relPath.startsWith("90-Archive/30-Articles/"));
  if (inArticles) return inArticles;
  const inTools = candidates.find((c) => c.relPath.startsWith("90-Archive/40-Tools/"));
  return inTools ?? candidates[0];
}

function resolveImageTarget(
  targetRaw: string,
  sourceAbsPath: string,
  allEntries: VaultEntry[]
): string | null {
  let clean = targetRaw.split("|")[0].trim();
  if (!clean) return null;
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // ignore
  }
  const normalized = clean.replace(/\\/g, "/").replace(/^\.\//, "");
  const sourceDir = path.dirname(sourceAbsPath);

  const directCandidates = [
    path.resolve(sourceDir, normalized),
    path.resolve(VAULT_ROOT, normalized),
    path.resolve(ATTACHMENTS_DIR, normalized),
    path.resolve(ATTACHMENTS_DIR, path.basename(normalized)),
  ];
  for (const cand of directCandidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return cand;
    }
  }

  const base = path.basename(normalized);
  const hit = allEntries.find((e) => path.basename(e.absPath) === base);
  return hit ? hit.absPath : null;
}

function maskCodeSegments(markdown: string): { masked: string; blocks: string[] } {
  const blocks: string[] = [];
  // Mask fenced code blocks first
  let masked = markdown.replace(/```[\s\S]*?```/g, (m) => {
    const id = blocks.length;
    blocks.push(m);
    return `@@CODE_MASK_${id}@@`;
  });
  // Mask inline code
  masked = masked.replace(/`[^`\n]+`/g, (m) => {
    const id = blocks.length;
    blocks.push(m);
    return `@@CODE_MASK_${id}@@`;
  });
  return { masked, blocks };
}

function unmaskCodeSegments(text: string, blocks: string[]): string {
  return text.replace(/@@CODE_MASK_(\d+)@@/g, (_, idx) => blocks[Number(idx)] ?? "");
}

function loadWechatCacheMap(): Map<string, string> {
  const map = new Map<string, string>();
  if (!fs.existsSync(CACHE_JSON_PATH)) return map;
  try {
    const parsed = JSON.parse(fs.readFileSync(CACHE_JSON_PATH, "utf8"));
    if (!Array.isArray(parsed)) return map;
    for (const item of parsed) {
      const title = String(item?.title ?? "").trim();
      const url = String(item?.url ?? "").trim();
      if (!title || !url) continue;
      const key = normalizeTitle(title);
      if (key && !map.has(key)) {
        map.set(key, url);
      }
    }
  } catch {
    return map;
  }
  return map;
}

function resolveTargetWechatUrl(
  entry: VaultEntry,
  cacheMap: Map<string, string>
): { url: string | null; source: "frontmatter" | "cache" | "missing" } {
  const parsedTarget = parseDoc(fs.readFileSync(entry.absPath, "utf8"));
  const fmUrl = parsedTarget.fmMap.get("wechat_url")?.trim();
  if (fmUrl) {
    return { url: fmUrl, source: "frontmatter" };
  }
  const candidates = [entry.baseName, parsedTarget.fmMap.get("title") || ""];
  for (const cand of candidates) {
    const norm = normalizeTitle(cand);
    if (norm && cacheMap.has(norm)) {
      return { url: cacheMap.get(norm)!, source: "cache" };
    }
  }
  return { url: null, source: "missing" };
}

function resolveAndReplaceLinksInMemory(
  body: string,
  sourceAbsPath: string,
  mdEntries: VaultEntry[]
): { replacedBody: string; issues: RefIssue[]; replacedCount: number; cacheFallbacks: string[] } {
  const { masked, blocks } = maskCodeSegments(body);
  const issues: RefIssue[] = [];
  const cacheFallbacks: string[] = [];
  const cacheMap = loadWechatCacheMap();
  let replacedCount = 0;

  const getLineNumber = (offset: number): number =>
    masked.slice(0, offset).split(/\r?\n/).length;

  // 1. Replace Obsidian wikilinks [[target|alias]] (exclude ![[...]] images)
  let out = masked.replace(/(?<!!)\[\[([^\]]+)\]\]/g, (full, inner: string, offset: number) => {
    const pipeIdx = inner.indexOf("|");
    const targetPart = (pipeIdx !== -1 ? inner.slice(0, pipeIdx) : inner).trim();
    const aliasPart = (pipeIdx !== -1 ? inner.slice(pipeIdx + 1) : "").trim();
    const displayText = aliasPart || targetPart.split("#")[0].split("/").pop() || targetPart;

    const entry = resolveNoteTarget(targetPart, sourceAbsPath, mdEntries);
    if (!entry) {
      issues.push({
        line: getLineNumber(offset),
        rawMatch: full,
        target: targetPart,
        reason: "知识库中未找到对应的本地文档",
      });
      return full;
    }

    const resolved = resolveTargetWechatUrl(entry, cacheMap);
    if (!resolved.url) {
      issues.push({
        line: getLineNumber(offset),
        rawMatch: full,
        target: targetPart,
        resolvedPath: entry.relPath,
        reason: "目标文档 Frontmatter 缺少 wechat_url，且 wechat_articles.json 未匹配到",
      });
      return full;
    }

    if (resolved.source === "cache") {
      cacheFallbacks.push(entry.relPath);
    }
    replacedCount++;
    return `[${displayText}](${resolved.url})`;
  });

  // 2. Replace Markdown links [text](local.md) (exclude ![...](...) images and http/https/#/mailto)
  out = out.replace(/(?<!!)\[([^\]]+)\]\(([^)]+)\)/g, (full, label: string, href: string, offset: number) => {
    const trimmedHref = href.trim();
    if (
      /^https?:\/\//i.test(trimmedHref) ||
      trimmedHref.startsWith("#") ||
      /^mailto:/i.test(trimmedHref) ||
      /^obsidian:\/\//i.test(trimmedHref)
    ) {
      return full;
    }

    const targetNoHash = trimmedHref.split("#")[0].trim();
    if (!targetNoHash.toLowerCase().endsWith(".md") && targetNoHash.includes(".")) {
      return full;
    }

    const entry = resolveNoteTarget(trimmedHref, sourceAbsPath, mdEntries);
    if (!entry) {
      issues.push({
        line: getLineNumber(offset),
        rawMatch: full,
        target: trimmedHref,
        reason: "知识库中未找到对应的本地 Markdown 文档",
      });
      return full;
    }

    const resolved = resolveTargetWechatUrl(entry, cacheMap);
    if (!resolved.url) {
      issues.push({
        line: getLineNumber(offset),
        rawMatch: full,
        target: trimmedHref,
        resolvedPath: entry.relPath,
        reason: "目标文档 Frontmatter 缺少 wechat_url，且 wechat_articles.json 未匹配到",
      });
      return full;
    }

    if (resolved.source === "cache") {
      cacheFallbacks.push(entry.relPath);
    }
    replacedCount++;
    return `[${label}](${resolved.url})`;
  });

  return {
    replacedBody: unmaskCodeSegments(out, blocks),
    issues,
    replacedCount,
    cacheFallbacks: [...new Set(cacheFallbacks)],
  };
}

function collectBodyImages(
  body: string,
  sourceAbsPath: string,
  allEntries: VaultEntry[]
): { images: ImageRef[]; missing: Array<{ rawMatch: string; target: string }> } {
  const { masked } = maskCodeSegments(body);
  const images: ImageRef[] = [];
  const missing: Array<{ rawMatch: string; target: string }> = [];

  // ![[img.png]] or ![[img.png|width]]
  for (const m of masked.matchAll(/!\[\[([^\]]+)\]\]/g)) {
    const rawMatch = m[0];
    const target = m[1].split("|")[0].trim();
    const absPath = resolveImageTarget(target, sourceAbsPath, allEntries);
    if (!absPath) {
      missing.push({ rawMatch, target });
    } else {
      images.push({ rawMatch, target, alt: path.basename(target), absPath });
    }
  }

  // ![alt](path)
  for (const m of masked.matchAll(/!\[([^\]]*)\]\(([^)]+)\)/g)) {
    const rawMatch = m[0];
    const alt = m[1];
    const target = m[2].trim();
    if (/^https?:\/\//i.test(target)) continue;
    const absPath = resolveImageTarget(target, sourceAbsPath, allEntries);
    if (!absPath) {
      missing.push({ rawMatch, target });
    } else {
      images.push({ rawMatch, target, alt: alt || path.basename(target), absPath });
    }
  }

  return { images, missing };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------------------
// 公众号排版视觉常量（手机 375–414px 窄屏优先；兼顾微信深色模式自动转色）
// 深色模式规律（微信官方 mp-darkmode 算法）：带饱和度的主色及其 rgba 淡化版基本原样保留；
// 纯灰 / 纯白会被大幅改写（浅灰边框会被提亮成亮灰线，黑色低透明底会消失）。
// 因此装饰色一律用主色低透明度或 rgba(0,0,0,x) 阴影类，不用 !important（算法照样转色，无效）。
// 全文只有一个主色 WX_BRAND：标题、加粗、行内代码、链接、引用线、表格线、分割点全部由它派生。
// 换色只改这一处；选色要求：HSL 亮度 ≤ 40（深色模式下微信会自动提亮文字）且 > 22（作底色时不被改写）。
// ---------------------------------------------------------------------------
const WX_BRAND = "#d32f2f"; // 深红主色
const WX_TEXT = "#2c2c2c";
const WX_TEXT_SOFT = "#555555";
const WX_CAPTION = "#888888";
const WX_H4 = "#1a1a1a";
const WX_BRAND_RGB = (() => {
  const hex = WX_BRAND.replace("#", "");
  return [0, 2, 4].map((o) => parseInt(hex.slice(o, o + 2), 16)).join(", ");
})();
const wxTint = (alpha: number): string => `rgba(${WX_BRAND_RGB}, ${alpha})`;

const WX_BODY_FONT = `font-size: 16px; letter-spacing: 0.3px; line-height: 1.8; color: ${WX_TEXT};`;
const WX_LIST_FONT = `font-size: 16px; letter-spacing: 0.3px; line-height: 1.75; color: ${WX_TEXT};`;
const WX_MONO = "font-family: Menlo, Consolas, 'Courier New', monospace;";

function formatInlineMarkdown(
  text: string,
  imageUrlMap: Map<string, string>,
  options: { inList?: boolean } = {}
): string {
  const inlineCodeTokens: string[] = [];
  let work = text.replace(/`([^`\n]+)`/g, (_, code: string) => {
    const idx = inlineCodeTokens.length;
    inlineCodeTokens.push(
      `<code style="${WX_MONO} font-size: 14px; background-color: ${wxTint(0.07)}; color: ${WX_BRAND}; padding: 2px 5px; border-radius: 3px; word-break: break-word;">${escapeHtml(code)}</code>`
    );
    return `@@INLINECODE_${idx}@@`;
  });

  // Images inside inline text (protect with tokens before escapeHtml)
  const imageTokens: string[] = [];
  const buildImgHtml = (url: string, altText: string): string => {
    const cleanAlt = altText.trim();
    const showCaption =
      cleanAlt.length > 0 &&
      !/^pasted\s+image/i.test(cleanAlt) &&
      !/\.(png|jpe?g|gif|webp)$/i.test(cleanAlt);
    const captionHtml = showCaption
      ? `<p style="margin: 10px 0 0; font-size: 13px; letter-spacing: 0.2px; line-height: 1.6; color: ${WX_CAPTION}; text-align: center;">${escapeHtml(cleanAlt)}</p>`
      : "";
    return `<section style="text-align: center; margin: 24px 0;"><img src="${escapeHtml(url)}" alt="${escapeHtml(cleanAlt)}" style="max-width: 100%; height: auto; border-radius: 6px; border: 1px solid rgba(0, 0, 0, 0.08); box-shadow: 0 2px 10px rgba(0, 0, 0, 0.05); display: block; margin: 0 auto;" />${captionHtml}</section>`;
  };

  work = work.replace(/!\[\[([^\]]+)\]\]/g, (full, inner: string) => {
    const url = imageUrlMap.get(full) ?? "";
    const parts = inner.split("|");
    const alt = parts.length > 1 && !/^\d+$/.test(parts[1].trim()) ? parts[1].trim() : "";
    const idx = imageTokens.length;
    imageTokens.push(buildImgHtml(url, alt));
    return `@@IMG_${idx}@@`;
  });

  work = work.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (full, alt: string, src: string) => {
    const url = imageUrlMap.get(full) ?? src;
    const idx = imageTokens.length;
    imageTokens.push(buildImgHtml(url, alt));
    return `@@IMG_${idx}@@`;
  });

  // Links（微信会剥掉非 mp 域名的 href，保留视觉样式；长 URL 文本允许任意处折行）
  const linkTokens: string[] = [];
  work = work.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label: string, href: string) => {
    const idx = linkTokens.length;
    linkTokens.push(
      `<a href="${escapeHtml(href.trim())}" style="color: ${WX_BRAND}; text-decoration: none; border-bottom: 1px solid ${wxTint(0.5)}; word-break: break-word;">${escapeHtml(label)}</a>`
    );
    return `@@LINK_${idx}@@`;
  });

  work = escapeHtml(work);

  // Bold **text**：全文统一一种加粗 = 主色粗体、无胶囊（段内、整段、列表、引用、表格一致）
  work = work.replace(/\*\*([^*]+)\*\*/g, `<strong style="font-weight: 700; color: ${WX_BRAND};">$1</strong>`);

  // Italic *text*（颜色继承正文，避免硬编码灰色在深色模式下失配）
  work = work.replace(/\*([^*]+)\*/g, '<em style="font-style: italic;">$1</em>');

  work = work.replace(/@@IMG_(\d+)@@/g, (_, idx) => imageTokens[Number(idx)] ?? "");
  work = work.replace(/@@LINK_(\d+)@@/g, (_, idx) => linkTokens[Number(idx)] ?? "");
  work = work.replace(/@@INLINECODE_(\d+)@@/g, (_, idx) => inlineCodeTokens[Number(idx)] ?? "");
  return work;
}

function renderCodeLineTokens(line: string, lang: string): string {
  const normalizedLang = lang.toLowerCase();
  const formatSpaces = (s: string): string =>
    escapeHtml(s.replace(/\t/g, "    ")).replace(/ /g, "&nbsp;");
  const span = (color: string, text: string): string =>
    `<span style="color: ${color};">${formatSpaces(text)}</span>`;

  if (!line.trim()) return "&nbsp;";

  const C_COMMENT = "#8c929c";
  const C_KEY = "#2b5b84";
  const C_STR = "#3b6e52";
  const C_NUM = "#7a5c32";

  // YAML: 仅高亮键名、注释、引号字符串、布尔/数字值，避免 |- 多行文本被误染红
  if (normalizedLang === "yaml" || normalizedLang === "yml") {
    if (/^\s*#/.test(line)) {
      return span(C_COMMENT, line);
    }
    const kvMatch = line.match(/^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(\s*:\s*)(.*)$/);
    if (kvMatch) {
      const [, prefix, key, colon, rest] = kvMatch;
      let restHtml = "";
      if (rest) {
        const trimmed = rest.trim();
        if (trimmed.startsWith("#")) {
          restHtml = span(C_COMMENT, rest);
        } else if (/^(true|false|null|~|-?\d+(?:\.\d+)?)$/i.test(trimmed)) {
          restHtml = span(C_NUM, rest);
        } else if (/^["'].*["']$/.test(trimmed)) {
          restHtml = span(C_STR, rest);
        } else if (/^[|>][+-]?$/.test(trimmed)) {
          restHtml = span(C_KEY, rest);
        } else {
          restHtml = formatSpaces(rest);
        }
      }
      return `${formatSpaces(prefix)}${span(C_KEY, key + colon)}${restHtml}`;
    }
    return formatSpaces(line);
  }

  // JSON: 键名石板蓝，字符串橄榄绿，数字/布尔暖棕
  if (normalizedLang === "json") {
    let out = "";
    let idx = 0;
    const tokenRe = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?/g;
    for (const m of line.matchAll(tokenRe)) {
      const start = m.index ?? 0;
      if (start > idx) {
        out += formatSpaces(line.slice(idx, start));
      }
      const full = m[0];
      if (m[1]) {
        if (m[2]) {
          out += `${span(C_KEY, m[1])}${formatSpaces(m[2])}`;
        } else {
          out += span(C_STR, full);
        }
      } else {
        out += span(C_NUM, full);
      }
      idx = start + full.length;
    }
    if (idx < line.length) {
      out += formatSpaces(line.slice(idx));
    }
    return out || "&nbsp;";
  }

  // Shell / Bash / Python / JS / TS / SQL 等通用克制高亮（零红色）
  if (
    ["bash", "sh", "zsh", "shell", "python", "py", "ts", "typescript", "js", "javascript", "sql"].includes(
      normalizedLang
    )
  ) {
    if (/^\s*(#|\/\/|--\s)/.test(line)) {
      return span(C_COMMENT, line);
    }
    const isCommentHashLang = ["bash", "sh", "zsh", "shell", "python", "py"].includes(normalizedLang);
    const tokenRe = isCommentHashLang
      ? /#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(def|class|return|import|from|as|if|elif|else|for|while|in|not|and|or|with|try|except|async|await|True|False|None|export|cd|ls|node|python3?|git|docker|curl|echo)\b|\b\d+(?:\.\d+)?\b/g
      : /\/\/.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(const|let|var|function|return|import|from|export|async|await|if|else|for|while|class|interface|type|new|try|catch|true|false|null|undefined|SELECT|FROM|WHERE|INSERT|UPDATE|DELETE|JOIN|ORDER|BY|LIMIT)\b|\b\d+(?:\.\d+)?\b/g;

    let out = "";
    let idx = 0;
    for (const m of line.matchAll(tokenRe)) {
      const start = m.index ?? 0;
      if (start > idx) {
        out += formatSpaces(line.slice(idx, start));
      }
      const full = m[0];
      if (full.startsWith("#") || full.startsWith("//")) {
        out += span(C_COMMENT, full);
      } else if (full.startsWith('"') || full.startsWith("'") || full.startsWith("`")) {
        out += span(C_STR, full);
      } else if (/^\d/.test(full) || /^(true|false|null|undefined|True|False|None)$/.test(full)) {
        out += span(C_NUM, full);
      } else {
        out += span(C_KEY, full);
      }
      idx = start + full.length;
    }
    if (idx < line.length) {
      out += formatSpaces(line.slice(idx));
    }
    return out || "&nbsp;";
  }

  return formatSpaces(line);
}

function renderCodeSnippetBlock(code: string, lang: string): string {
  const lines = code.replace(/\r?\n$/, "").split(/\r?\n/);
  const cleanLang = lang.trim();
  const showHeader = cleanLang.length > 0 && !/^(text|txt|plain)$/i.test(cleanLang);
  const headerHtml = showHeader
    ? `<section style="padding: 6px 14px; border-bottom: 1px solid rgba(0, 0, 0, 0.06); font-size: 12px; letter-spacing: 0.4px; color: #888888; ${WX_MONO}">${escapeHtml(cleanLang)}</section>`
    : "";
  const codeLines = lines
    .map(
      (line) =>
        `<p style="margin: 0; padding: 0; font-size: 13.5px; line-height: 1.65; color: #2e3440; white-space: nowrap; ${WX_MONO}">${renderCodeLineTokens(line, cleanLang)}</p>`
    )
    .join("");
  return `<section style="margin: 22px 0; border-radius: 6px; border: 1px solid rgba(0, 0, 0, 0.08); background-color: #faf8f5; overflow: hidden;">${headerHtml}<section style="overflow-x: auto; -webkit-overflow-scrolling: touch; padding: 12px 14px;">${codeLines}</section></section>`;
}

// 标题文本不走完整 inline 渲染，仅去掉加粗 / 行内代码标记
function cleanHeadingText(text: string): string {
  return escapeHtml(text.replace(/\*\*/g, "").replace(/`/g, ""));
}

interface ListNode {
  text: string;
  ordered: boolean;
  children: ListNode[];
}

const LIST_ITEM_RE = /^(\s*)([-*+]|\d+\.)\s+(.*)$/;

function indentWidth(ws: string): number {
  return ws.replace(/\t/g, "    ").length;
}

// 支持一级嵌套：缩进 ≥ 2 空格（或一个 Tab）视为子项，更深缩进并入第二级
function parseListBlock(lines: string[], start: number): { nodes: ListNode[]; next: number } {
  const nodes: ListNode[] = [];
  let i = start;
  while (i < lines.length) {
    const m = lines[i].match(LIST_ITEM_RE);
    if (m) {
      const node: ListNode = { text: m[3], ordered: /\d+\./.test(m[2]), children: [] };
      if (indentWidth(m[1]) >= 2 && nodes.length > 0) {
        nodes[nodes.length - 1].children.push(node);
      } else if (nodes.length > 0 && nodes[0].ordered !== node.ordered) {
        // 顶层有序 / 无序切换时拆成两个独立列表，避免编号被吞成圆点
        break;
      } else {
        nodes.push(node);
      }
      i++;
    } else if (lines[i].trim() === "" && i + 1 < lines.length && LIST_ITEM_RE.test(lines[i + 1])) {
      i++;
    } else {
      break;
    }
  }
  return { nodes, next: i };
}

function renderListNodes(nodes: ListNode[], imageUrlMap: Map<string, string>, depth: number): string {
  if (nodes.length === 0) return "";
  const ordered = nodes[0].ordered;
  const tag = ordered ? "ol" : "ul";
  const listStyleType = ordered ? "decimal" : depth === 0 ? "disc" : "circle";
  const listStyle =
    depth === 0
      ? `margin: 16px 0; padding-left: 1.5em; list-style-type: ${listStyleType};`
      : `margin: 6px 0 2px; padding-left: 1.4em; list-style-type: ${listStyleType};`;
  const liFont = depth === 0 ? WX_LIST_FONT : `font-size: 15px; letter-spacing: 0.3px; line-height: 1.75; color: ${WX_TEXT};`;
  const lis = nodes
    .map((node) => {
      const inner = formatInlineMarkdown(node.text, imageUrlMap, { inList: true });
      const childHtml = renderListNodes(node.children, imageUrlMap, depth + 1);
      return `<li style="margin: 6px 0; padding-left: 2px; ${liFont}"><span>${inner}</span>${childHtml}</li>`;
    })
    .join("");
  return `<${tag} style="${listStyle}">${lis}</${tag}>`;
}

function parseTableAlignments(separatorLine: string): Array<"left" | "center" | "right"> {
  return separatorLine
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => {
      const cell = c.trim();
      if (/^:-+:$/.test(cell)) return "center";
      if (/^-+:$/.test(cell)) return "right";
      return "left";
    });
}

function renderMarkdownToWechatHtml(
  markdown: string,
  imageUrlMap: Map<string, string>
): string {
  const lines = markdown.split(/\r?\n/);
  const htmlParts: string[] = [];
  let i = 0;

  const isImageLine = (s: string): boolean => /^\s*(?:!\[\[[^\]]+\]\]|!\[[^\]]*\]\([^)]+\))\s*$/.test(s);
  const isHrLine = (s: string): boolean => /^\s*(?:---|\*\*\*|___)\s*$/.test(s);
  // 文章首个元素若是标题，压缩顶部外边距，避免公众号标题区下方空出一大块
  const topMargin = (normal: number): number => (htmlParts.length === 0 ? 8 : normal);

  while (i < lines.length) {
    const line = lines[i];

    // Skip empty lines
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    const fenceMatch = line.match(/^```(.*)$/);
    if (fenceMatch) {
      const lang = fenceMatch[1].trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // consume closing ```
      htmlParts.push(renderCodeSnippetBlock(codeLines.join("\n"), lang));
      continue;
    }

    // Horizontal rule -> 居中三个红色小圆点（padding-left 抵消 letter-spacing 造成的视觉偏右）
    if (isHrLine(line)) {
      htmlParts.push(
        `<p style="text-align: center; color: ${WX_BRAND}; opacity: 0.6; font-size: 12px; line-height: 1; letter-spacing: 12px; padding-left: 12px; margin: 32px 0;">•••</p>`
      );
      i++;
      continue;
    }

    // Headings
    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const text = cleanHeadingText(hMatch[2].trim());
      if (level === 1 || level === 2) {
        // 色块随文字宽度自适应（inline-block），外层 section 负责上下留白
        htmlParts.push(
          `<section style="margin: ${topMargin(40)}px 0 20px; line-height: 0;"><h2 style="display: inline-block; max-width: 100%; box-sizing: border-box; font-size: 20px; font-weight: 700; color: #ffffff; line-height: 1.4; letter-spacing: 0.5px; margin: 0; padding: 8px 16px; background-color: ${WX_BRAND}; border-radius: 4px;"><span>${text}</span></h2></section>`
        );
      } else if (level === 3) {
        htmlParts.push(
          `<h3 style="font-size: 18px; font-weight: 700; color: ${WX_BRAND}; line-height: 1.4; margin: ${topMargin(32)}px 0 16px; padding-left: 12px; border-left: 4px solid ${WX_BRAND};"><span>${text}</span></h3>`
        );
      } else {
        // H4 方案 A：16px 深黑粗体 + 红色前导方块 ▪
        htmlParts.push(
          `<h4 style="font-size: 16px; font-weight: 700; color: ${WX_H4}; line-height: 1.5; margin: ${topMargin(26)}px 0 12px;"><span style="color: ${WX_BRAND}; margin-right: 8px;">▪</span><span>${text}</span></h4>`
        );
      }
      i++;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ""));
        i++;
      }
      const quoteFont = `font-size: 15px; letter-spacing: 0.3px; line-height: 1.75; color: ${WX_TEXT_SOFT};`;
      const innerHtml = quoteLines
        .filter((ql) => ql.trim() !== "")
        .map(
          (ql, idx) =>
            `<p style="margin: ${idx === 0 ? 0 : 8}px 0 0; ${quoteFont}">${formatInlineMarkdown(ql, imageUrlMap)}</p>`
        )
        .join("");
      htmlParts.push(
        `<blockquote style="margin: 24px 0; padding: 12px 16px; background-color: ${wxTint(0.05)}; border-left: 3px solid ${WX_BRAND}; border-radius: 0 6px 6px 0; ${quoteFont}">${innerHtml}</blockquote>`
      );
      continue;
    }

    // Markdown table（只画横线：表头红底 + 2px 红线，行间 1px 淡红线；窄屏下整表横向滑动）
    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const headerCells = line
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((c) => c.trim());
      const aligns = parseTableAlignments(lines[i + 1]);
      i += 2; // skip header & separator
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
        rows.push(
          lines[i]
            .trim()
            .replace(/^\||\|$/g, "")
            .split("|")
            .map((c) => c.trim())
        );
        i++;
      }
      const alignOf = (idx: number): string => aligns[idx] ?? "left";
      const ths = headerCells
        .map(
          (c, idx) =>
            `<th style="padding: 10px 8px; text-align: ${alignOf(idx)}; font-weight: 700; font-size: 14px; line-height: 1.5; color: ${WX_H4}; background-color: ${wxTint(0.08)}; border-bottom: 2px solid ${wxTint(0.6)}; white-space: nowrap; min-width: 3.5em;">${formatInlineMarkdown(c, imageUrlMap)}</th>`
        )
        .join("");
      const trs = rows
        .map(
          (r) =>
            `<tr>${r
              .map(
                (c, idx) =>
                  `<td style="padding: 9px 8px; text-align: ${alignOf(idx)}; font-size: 14px; line-height: 1.6; color: ${WX_TEXT}; border-bottom: 1px solid ${wxTint(0.18)}; vertical-align: top; min-width: 3.5em; word-break: normal; overflow-wrap: normal;">${formatInlineMarkdown(c, imageUrlMap)}</td>`
              )
              .join("")}</tr>`
        )
        .join("");
      htmlParts.push(
        `<section style="overflow-x: auto; margin: 24px 0; -webkit-overflow-scrolling: touch;"><table style="width: 100%; border-collapse: collapse; border-spacing: 0; font-size: 14px;"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></section>`
      );
      continue;
    }

    // Lists (unordered / ordered, one-level nesting by indentation; blank lines between items are tolerated)
    if (LIST_ITEM_RE.test(line)) {
      const { nodes, next } = parseListBlock(lines, i);
      htmlParts.push(renderListNodes(nodes, imageUrlMap, 0));
      i = next;
      continue;
    }

    // Standalone image line
    if (isImageLine(line)) {
      htmlParts.push(formatInlineMarkdown(line.trim(), imageUrlMap));
      i++;
      continue;
    }

    // Normal paragraph (collect consecutive plain lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^```/.test(lines[i]) &&
      !/^>\s?/.test(lines[i]) &&
      !LIST_ITEM_RE.test(lines[i]) &&
      !isImageLine(lines[i]) &&
      !isHrLine(lines[i])
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    const paraText = paraLines.join(" ");

    // 整段加粗（作者常用作小节引导句）：与段内加粗同色，仅顶部多留白以承担小标题职能
    const fullBold = paraText.match(/^\*\*([^*]+)\*\*$/);
    if (fullBold) {
      htmlParts.push(
        `<p style="margin: 26px 0 12px; ${WX_BODY_FONT}"><strong style="font-weight: 700; color: ${WX_BRAND};">${formatInlineMarkdown(fullBold[1], imageUrlMap)}</strong></p>`
      );
      continue;
    }

    htmlParts.push(`<p style="margin: 20px 0; ${WX_BODY_FONT}"><span>${formatInlineMarkdown(paraText, imageUrlMap)}</span></p>`);
  }

  return `<section style="padding: 0 6px; ${WX_BODY_FONT} word-break: break-word; overflow-wrap: break-word; font-family: -apple-system, BlinkMacSystemFont, 'Helvetica Neue', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif;">${htmlParts.join("")}</section>`;
}

async function getAccessToken(): Promise<string> {
  loadEnv(path.join(VAULT_ROOT, ".env"));
  const appId = process.env.WECHAT_APPID?.trim();
  const appSecret = process.env.WECHAT_APPSECRET?.trim();
  if (!appId || !appSecret) {
    throw new Error("未在 .env 中找到 WECHAT_APPID 或 WECHAT_APPSECRET");
  }
  const url = `https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(
    appId
  )}&secret=${encodeURIComponent(appSecret)}`;
  const res = await fetch(url);
  const data = (await res.json()) as { access_token?: string; errcode?: number; errmsg?: string };
  if (!data.access_token) {
    throw new Error(`获取 access_token 失败: ${JSON.stringify(data)}`);
  }
  return data.access_token;
}

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  return "image/jpeg";
}

async function uploadBodyImage(accessToken: string, filePath: string): Promise<string> {
  const bytes = fs.readFileSync(filePath);
  const form = new FormData();
  form.append("media", new Blob([bytes], { type: getMimeType(filePath) }), path.basename(filePath));
  const res = await fetch(
    `https://api.weixin.qq.com/cgi-bin/media/uploadimg?access_token=${encodeURIComponent(accessToken)}`,
    { method: "POST", body: form }
  );
  const data = (await res.json()) as { url?: string; errcode?: number; errmsg?: string };
  if (!data.url) {
    throw new Error(`上传正文图片失败 (${path.basename(filePath)}): ${JSON.stringify(data)}`);
  }
  return data.url;
}

async function uploadCoverMaterial(accessToken: string, filePath: string): Promise<string> {
  const bytes = fs.readFileSync(filePath);
  const form = new FormData();
  form.append("media", new Blob([bytes], { type: getMimeType(filePath) }), path.basename(filePath));
  const res = await fetch(
    `https://api.weixin.qq.com/cgi-bin/material/add_material?access_token=${encodeURIComponent(accessToken)}&type=image`,
    { method: "POST", body: form }
  );
  const data = (await res.json()) as { media_id?: string; errcode?: number; errmsg?: string };
  if (!data.media_id) {
    throw new Error(`上传封面永久素材失败 (${path.basename(filePath)}): ${JSON.stringify(data)}`);
  }
  return data.media_id;
}

async function createWechatDraft(
  accessToken: string,
  article: {
    title: string;
    content: string;
    thumb_media_id: string;
    digest?: string;
    author?: string;
    need_open_comment?: number;
    only_fans_can_comment?: number;
  }
): Promise<string> {
  const res = await fetch(
    `https://api.weixin.qq.com/cgi-bin/draft/add?access_token=${encodeURIComponent(accessToken)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ articles: [article] }),
    }
  );
  const data = (await res.json()) as { media_id?: string; errcode?: number; errmsg?: string };
  if (!data.media_id) {
    throw new Error(`推送公众号草稿箱失败: ${JSON.stringify(data)}`);
  }
  return data.media_id;
}

function stripProcessSuffix(baseName: string): string {
  return baseName
    .replace(/^(?:\d{6,10}_)?\d{4}-\d{2}-\d{2}_/, "")
    .replace(
      /[-_](初稿|草稿|大纲|审稿记录|终稿|成稿|r1|xhs|v\d+(?:_hy4std)?(?:_对比)?|二轮润色Prompt|小红书短文Prompt|(?:首图|封面|cover)(?:[-_](?:16x9|3x4|235x1|wechat|wide|xhs))?)$/i,
      ""
    )
    .trim();
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);
const WIDE_COVER_PLATFORMS = new Set(["x", "zhihu"]);

function isSameTopicName(entryBaseName: string, sourceBase: string, coreTopic: string): boolean {
  const entryCore = stripProcessSuffix(entryBaseName);
  return (
    entryCore === coreTopic ||
    (coreTopic.length >= 4 && entryBaseName.includes(coreTopic)) ||
    (entryCore.length >= 4 && sourceBase.includes(entryCore))
  );
}

function findProcessFiles(sourceAbsPath: string, allMd: VaultEntry[]): VaultEntry[] {
  const sourceBase = path.basename(sourceAbsPath, ".md");
  const coreTopic = stripProcessSuffix(sourceBase);
  const sourceResolved = path.resolve(sourceAbsPath);
  const processPattern =
    /([-_](初稿|草稿|大纲|审稿记录|r1|xhs|v\d+(?:_hy4std)?(?:_对比)?|二轮润色Prompt|小红书短文Prompt))$/i;

  return allMd.filter((entry) => {
    if (path.resolve(entry.absPath) === sourceResolved) return false;
    if (
      !entry.relPath.startsWith("10-Studio/") &&
      !entry.relPath.startsWith("30-AgentWrite/")
    ) {
      return false;
    }
    const sameTopic = isSameTopicName(entry.baseName, sourceBase, coreTopic);
    return sameTopic && (processPattern.test(entry.baseName) || entry.baseName !== sourceBase);
  });
}

function findDerivedGenImages(sourceAbsPath: string, allEntries: VaultEntry[]): VaultEntry[] {
  const sourceBase = path.basename(sourceAbsPath, ".md");
  const coreTopic = stripProcessSuffix(sourceBase);
  const sourceDirRel = path.relative(VAULT_ROOT, path.dirname(sourceAbsPath)).replace(/\\/g, "/");
  const inDedicatedTopicSubdir =
    (sourceDirRel.startsWith("10-Studio/") && sourceDirRel !== "10-Studio") ||
    (sourceDirRel.startsWith("30-AgentWrite/") && sourceDirRel !== "30-AgentWrite");
  const localGenDirPrefix = sourceDirRel === "." ? "生图/" : `${sourceDirRel}/生图/`;

  return allEntries.filter((entry) => {
    if (!IMAGE_EXTS.has(entry.ext)) return false;
    if (!entry.relPath.includes("/生图/") && !entry.relPath.startsWith("生图/")) {
      return false;
    }
    const inWorkspace =
      entry.relPath.startsWith("10-Studio/") || entry.relPath.startsWith("30-AgentWrite/");
    if (!inWorkspace && !entry.relPath.startsWith(localGenDirPrefix)) {
      return false;
    }
    if (inDedicatedTopicSubdir && entry.relPath.startsWith(localGenDirPrefix)) {
      return true;
    }
    return isSameTopicName(entry.baseName, sourceBase, coreTopic);
  });
}

function pickPlatformDerivedCover(platform: string, genImages: VaultEntry[]): string | null {
  if (genImages.length === 0) return null;
  if (WIDE_COVER_PLATFORMS.has(platform)) {
    const hit = genImages.find((e) => /(?:^|[-_])(16x9|16_9|wide)(?:$|[-_])/i.test(e.baseName));
    return hit ? hit.absPath : null;
  }
  if (platform === "xiaohongshu") {
    const hit = genImages.find((e) => /(?:^|[-_])(3x4|3_4|xhs|小红书)(?:$|[-_])/i.test(e.baseName));
    return hit ? hit.absPath : null;
  }
  return null;
}

function findDuplicateToolsDocs(sourceAbsPath: string, allMd: VaultEntry[]): VaultEntry[] {
  const coreTopic = stripProcessSuffix(path.basename(sourceAbsPath, ".md")).toLowerCase();
  const tokens = coreTopic.split(/[-_\s/]+/).filter((t) => t.length >= 2);
  return allMd.filter((entry) => {
    if (!entry.relPath.startsWith("90-Archive/40-Tools/")) return false;
    const targetName = entry.baseName.toLowerCase();
    if (targetName === coreTopic) return true;
    return tokens.some((t) => targetName.includes(t));
  });
}

function syncWechatCache(title: string, url: string): boolean {
  if (!url || !url.includes("mp.weixin.qq.com")) return false;
  fs.mkdirSync(path.dirname(CACHE_JSON_PATH), { recursive: true });
  let list: Array<{ title: string; url: string; update_time: number }> = [];
  if (fs.existsSync(CACHE_JSON_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(CACHE_JSON_PATH, "utf8"));
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  if (list.some((item) => item.url === url)) {
    return false;
  }
  list.unshift({
    title: title.trim(),
    url: url.trim(),
    update_time: Math.floor(Date.now() / 1000),
  });
  fs.writeFileSync(CACHE_JSON_PATH, JSON.stringify(list, null, 2), "utf8");
  return true;
}

function normalizeTitle(str: string): string {
  return str
    .toLowerCase()
    .replace(/^(?:\d{6,10}_)?\d{4}-\d{2}-\d{2}[_-]?/, "")
    .replace(/[\s\-_·—:：,，.。!！?？"'“”‘’()（）【】[\]《》/\\]/g, "");
}

async function fetchWechatTitle(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
    });
    const html = await res.text();
    if (html.includes("wappoc_appmsgcaptcha")) return null;
    const ogMatch = html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i);
    if (ogMatch && ogMatch[1].trim()) return ogMatch[1].trim();
    const msgMatch = html.match(/var\s+msg_title\s*=\s*['"]([^'"]+)['"]/);
    if (msgMatch && msgMatch[1].trim()) return msgMatch[1].trim();
    const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
    if (titleMatch && titleMatch[1].trim()) return titleMatch[1].trim();
  } catch {
    return null;
  }
  return null;
}

// 这三个平台在 @wechatsync/cli 独立 uploadImage() 接口或跨图床转存上存在兼容性问题，
// 改为把本地图片内嵌为 data URI 跳过 CLI 预上传，交给各平台 publish() 原生上传。
const DATA_URI_SYNC_PLATFORMS = new Set(["x", "bilibili", "douyin"]);
const XHS_TITLE_MAX_CHARS = 20;

function countChars(text: string): number {
  return [...text.trim()].length;
}

function getOptionalValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  const val = argv[idx + 1];
  return val.startsWith("--") ? undefined : val;
}

function parseSyncPlatforms(raw: string): string[] {
  const list = raw
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const unique = [...new Set(list)];
  if (unique.length === 0) {
    throw new Error("同步平台列表不能为空，例如 --sync zhihu,x");
  }
  return unique;
}

function readLocalWechatsyncToken(): string {
  const cfgPath = path.join(os.homedir(), ".wechatsync", "config.json");
  if (!fs.existsSync(cfgPath)) return "";
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as { token?: string };
    return typeof parsed?.token === "string" ? parsed.token.trim() : "";
  } catch {
    return "";
  }
}

function buildCleanMarkdownForSync(
  replacedBody: string,
  sourceAbsPath: string,
  allEntries: VaultEntry[],
  options: { embedImagesAsDataUri?: boolean } = {}
): string {
  const { masked, blocks } = maskCodeSegments(replacedBody);
  const dataUriCache = new Map<string, string>();

  const formatImageTarget = (absPath: string): string => {
    if (!options.embedImagesAsDataUri) {
      return absPath.replace(/\\/g, "/");
    }
    let uri = dataUriCache.get(absPath);
    if (!uri) {
      const mime = getMimeType(absPath);
      const b64 = fs.readFileSync(absPath).toString("base64");
      uri = `data:${mime};base64,${b64}`;
      dataUriCache.set(absPath, uri);
    }
    return uri;
  };

  let out = masked.replace(/!\[\[([^\]]+)\]\]/g, (full, inner: string) => {
    const parts = inner.split("|");
    const target = parts[0].trim();
    const second = parts.length > 1 ? parts[1].trim() : "";
    const alt = second && !/^\d+(?:x\d+)?$/i.test(second) ? second : "";
    const absPath = resolveImageTarget(target, sourceAbsPath, allEntries);
    if (!absPath) return full;
    return `![${alt}](${formatImageTarget(absPath)})`;
  });

  out = out.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (full, alt: string, href: string) => {
    const trimmed = href.trim();
    if (/^(?:https?:\/\/|data:)/i.test(trimmed)) return full;
    const absPath = resolveImageTarget(trimmed, sourceAbsPath, allEntries);
    if (!absPath) return full;
    return `![${alt}](${formatImageTarget(absPath)})`;
  });

  // @wechatsync/cli scans raw markdown without skipping code blocks/inline code;
  // break example local image syntax inside code segments to avoid false LOCAL_IMAGE_NOT_FOUND.
  const safeBlocks = blocks.map((block) =>
    block
      .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (full, alt: string, href: string) => {
        const trimmed = href.trim();
        if (/^(?:https?:\/\/|data:)/i.test(trimmed)) return full;
        return `!\u200B[${alt}](${href})`;
      })
      .replace(/<img([^>]+)src=(["'])([^"']+)\2([^>]*)>/gi, (full, before: string, q: string, src: string, after: string) => {
        const trimmed = src.trim();
        if (/^(?:https?:\/\/|data:)/i.test(trimmed)) return full;
        return `<\u200Bimg${before}src=${q}${src}${q}${after}>`;
      })
  );

  return `${unmaskCodeSegments(out, safeBlocks).trim()}\n`;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function extractCliImageFailures(preJsonStdout: string): string[] {
  if (!preJsonStdout.trim()) return [];
  const failures: string[] = [];
  for (const rawLine of stripAnsi(preJsonStdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.includes("✗ 失败:") || /图片上传完成:.*\b[1-9]\d*\s*失败/.test(line)) {
      failures.push(line);
    }
  }
  return failures;
}

interface WechatsyncCliJsonResult {
  success?: boolean;
  syncId?: string;
  title?: string;
  successCount?: number;
  failedCount?: number;
  results?: Array<Record<string, unknown>>;
  error?: string;
  errorDetail?: Record<string, unknown>;
  milestoneTip?: string;
}

function runWechatsyncBatch(params: {
  tmpMdPath: string;
  platforms: string[];
  title: string;
  coverAbsPath: string | null;
  token: string;
  wsPort: string;
}): Promise<{
  exitCode: number;
  parsed: WechatsyncCliJsonResult;
  stderr: string;
  imageFailures: string[];
}> {
  const args = [
    "sync",
    params.tmpMdPath,
    "-p",
    params.platforms.join(","),
    "-t",
    params.title,
    ...(params.coverAbsPath ? ["--cover", params.coverAbsPath] : []),
    "--json",
  ];

  return new Promise((resolve, reject) => {
    const child = spawn("wechatsync", args, {
      env: {
        ...process.env,
        WECHATSYNC_TOKEN: params.token,
        SYNC_WS_PORT: params.wsPort,
      },
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        reject(new Error("未找到全局 wechatsync 命令，请先运行 npm install -g @wechatsync/cli"));
      } else {
        reject(err);
      }
    });
    child.on("close", (code) => {
      const trimmed = stdout.trim();
      let parsed: WechatsyncCliJsonResult | null = null;
      let preJsonStdout = "";
      if (trimmed) {
        try {
          parsed = JSON.parse(trimmed) as WechatsyncCliJsonResult;
        } catch {
          const firstBrace = trimmed.indexOf("{");
          const lastBrace = trimmed.lastIndexOf("}");
          if (firstBrace !== -1 && lastBrace > firstBrace) {
            preJsonStdout = trimmed.slice(0, firstBrace);
            try {
              parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as WechatsyncCliJsonResult;
            } catch {
              parsed = null;
            }
          }
        }
      }
      if (!parsed) {
        parsed = {
          success: false,
          error: stderr.trim() || trimmed || `wechatsync 执行异常退出 (code=${code ?? -1})`,
        };
      }
      const imageFailures = extractCliImageFailures(preJsonStdout);
      resolve({ exitCode: code ?? 1, parsed, stderr: stderr.trim(), imageFailures });
    });
  });
}

interface SyncBatchSpec {
  platforms: string[];
  title: string;
  cleanMarkdown?: string;
  coverAbsPath?: string | null;
  imageMode?: "data-uri" | "upload-host";
}

async function syncToPlatformsWithTempFile(params: {
  cleanMarkdown: string;
  batches: SyncBatchSpec[];
  coverAbsPath: string | null;
  token: string;
  wsPort: string;
  warnings?: string[];
}): Promise<{
  success: boolean;
  wsPort: string;
  platforms: string[];
  results: Array<Record<string, unknown>>;
  errors: Array<{
    platforms: string[];
    error: string;
    errorDetail?: Record<string, unknown>;
    imageFailures?: string[];
  }>;
  warnings?: string[];
  milestoneTips: string[];
}> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wechat-publish-sync-"));
  const tmpMdPath = path.join(tmpDir, "article.md");
  fs.writeFileSync(tmpMdPath, params.cleanMarkdown, "utf8");

  const allResults: Array<Record<string, unknown>> = [];
  const errors: Array<{
    platforms: string[];
    error: string;
    errorDetail?: Record<string, unknown>;
    imageFailures?: string[];
  }> = [];
  const milestoneTips: string[] = [];

  try {
    for (let i = 0; i < params.batches.length; i += 1) {
      const batch = params.batches[i];
      let batchMdPath = tmpMdPath;
      if (batch.cleanMarkdown !== undefined && batch.cleanMarkdown !== params.cleanMarkdown) {
        batchMdPath = path.join(tmpDir, `article_batch_${i}.md`);
        fs.writeFileSync(batchMdPath, batch.cleanMarkdown, "utf8");
      }
      const batchCover =
        batch.coverAbsPath !== undefined ? batch.coverAbsPath : params.coverAbsPath;
      const { exitCode, parsed, imageFailures } = await runWechatsyncBatch({
        tmpMdPath: batchMdPath,
        platforms: batch.platforms,
        title: batch.title,
        coverAbsPath: batchCover,
        token: params.token,
        wsPort: params.wsPort,
      });

      if (imageFailures.length > 0) {
        errors.push({
          platforms: batch.platforms,
          error: "部分或全部本地图片上传失败（可能已生成缺图草稿）",
          imageFailures,
        });
      }

      if (Array.isArray(parsed.results)) {
        allResults.push(...parsed.results);
      } else if (!parsed.success || exitCode !== 0) {
        errors.push({
          platforms: batch.platforms,
          error: parsed.error || `同步失败 (exitCode=${exitCode})`,
          ...(parsed.errorDetail ? { errorDetail: parsed.errorDetail } : {}),
        });
      }

      if (parsed.milestoneTip) {
        milestoneTips.push(parsed.milestoneTip);
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const allPlatformResultsOk =
    allResults.length > 0 && allResults.every((r) => Boolean(r.success));
  return {
    success: errors.length === 0 && allPlatformResultsOk,
    wsPort: params.wsPort,
    platforms: params.batches.flatMap((b) => b.platforms),
    results: allResults,
    errors,
    ...(params.warnings && params.warnings.length > 0 ? { warnings: params.warnings } : {}),
    milestoneTips,
  };
}

function getArgValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

async function handlePublish(argv: string[]): Promise<void> {
  loadEnv(path.join(VAULT_ROOT, ".env"));

  const fileArg = getArgValue(argv, "--file");
  if (!fileArg) throw new Error("publish 模式必须指定 --file <markdown路径>");
  const dryRun = argv.includes("--dry-run");
  const autoArchive = argv.includes("--auto-archive");
  const noComment = argv.includes("--no-comment");
  const coverArg = getArgValue(argv, "--cover");
  const authorArg = getArgValue(argv, "--author");
  const digestArg = getArgValue(argv, "--digest");
  const previewOut = getArgValue(argv, "--preview-out");

  const hasSyncFlag = argv.includes("--sync");
  const syncArg = getOptionalValue(argv, "--sync");
  if (hasSyncFlag && !syncArg) {
    throw new Error("请为 --sync 指定目标平台，例如 --sync zhihu,x");
  }
  const syncOnly = argv.includes("--sync-only");
  const syncOnlyVal = syncOnly ? getOptionalValue(argv, "--sync-only") : undefined;
  const rawSyncPlatforms = syncArg ?? syncOnlyVal;
  if (syncOnly && !rawSyncPlatforms) {
    throw new Error("使用 --sync-only 时请指定目标平台，例如 --sync zhihu,x --sync-only 或 --sync-only zhihu,x");
  }
  const syncPlatforms = rawSyncPlatforms ? parseSyncPlatforms(rawSyncPlatforms) : [];
  const xhsTitleArg = getOptionalValue(argv, "--xhs-title");
  const xhsFileArg = getOptionalValue(argv, "--xhs-file");
  if (xhsFileArg && !syncPlatforms.includes("xiaohongshu")) {
    throw new Error("指定 --xhs-file 时，--sync 或 --sync-only 平台列表中必须包含 xiaohongshu");
  }

  const absFile = resolveVaultFile(fileArg);
  const raw = fs.readFileSync(absFile, "utf8");
  const parsed = parseDoc(raw);

  const allEntries = walkVault(VAULT_ROOT);
  const mdEntries = allEntries.filter((e) => e.ext === ".md");

  // 1. 内存副本链接替换与漏链拦截
  const { replacedBody, issues, replacedCount, cacheFallbacks } = resolveAndReplaceLinksInMemory(
    parsed.body,
    absFile,
    mdEntries
  );

  if (issues.length > 0) {
    console.error("❌ 检测到以下本地引用缺少 wechat_url 或无法解析，已阻断推送草稿箱：\n");
    for (const issue of issues) {
      console.error(
        `  - 第 ${issue.line} 行: ${issue.rawMatch}\n    目标: ${issue.target}${
          issue.resolvedPath ? ` (${issue.resolvedPath})` : ""
        }\n    原因: ${issue.reason}`
      );
    }
    process.exit(1);
  }

  // 2. 图片校验与封面图校验
  const { images, missing } = collectBodyImages(replacedBody, absFile, allEntries);
  if (missing.length > 0) {
    console.error("❌ 正文中存在找不到的本地图片，已阻断推送：\n");
    for (const m of missing) {
      console.error(`  - ${m.rawMatch} (目标: ${m.target})`);
    }
    process.exit(1);
  }

  const fmCover =
    coverArg ??
    parsed.fmMap.get("cover") ??
    parsed.fmMap.get("banner") ??
    parsed.fmMap.get("banner_path") ??
    parsed.fmMap.get("image");
  let coverAbsPath: string | null = null;
  if (fmCover) {
    coverAbsPath = resolveImageTarget(fmCover, absFile, allEntries);
    if (!coverAbsPath) {
      throw new Error(`指定的封面图不存在: ${fmCover}`);
    }
  } else if (images.length > 0) {
    coverAbsPath = images[0].absPath;
  } else if (!syncOnly) {
    console.error(
      "❌ 未找到封面图：请在 Frontmatter 中补充 `cover: 图片路径` 或在正文插入至少一张配图（微信草稿箱强制要求 thumb_media_id）。"
    );
    process.exit(1);
  }

  const title = parsed.fmMap.get("title") || path.basename(absFile, ".md");
  const author = (authorArg ?? parsed.fmMap.get("author") ?? process.env.WECHAT_AUTHOR ?? "").trim();
  const digest = (
    digestArg ??
    parsed.fmMap.get("digest") ??
    parsed.fmMap.get("description") ??
    parsed.fmMap.get("excerpt") ??
    ""
  ).trim();
  const fmCommentRaw = (
    parsed.fmMap.get("need_open_comment") ??
    parsed.fmMap.get("open_comment") ??
    ""
  )
    .trim()
    .toLowerCase();
  const needOpenComment =
    noComment || fmCommentRaw === "0" || fmCommentRaw === "false" ? 0 : 1;

  // 2.5 多平台同步预检（在推送公众号草稿之前拦截标题超长与环境变量缺失）
  let syncBatches: SyncBatchSpec[] = [];
  const syncWarnings: string[] = [];
  let wechatsyncToken = "";
  let wechatsyncPort = process.env.SYNC_WS_PORT?.trim() || "9527";
  let resolvedXhsTitle: string | undefined;
  let xhsAbsFile: string | undefined;
  let xhsCoverAbsPath: string | null = null;
  let xhsCleanMarkdown: string | undefined;

  const cleanSyncMarkdown =
    syncPlatforms.length > 0
      ? buildCleanMarkdownForSync(replacedBody, absFile, allEntries)
      : undefined;

  const derivedGenImages = findDerivedGenImages(absFile, allEntries);
  const resolvePlatformCover = (platform: string, fallbackCover: string | null): string | null =>
    pickPlatformDerivedCover(platform, derivedGenImages) ?? fallbackCover;

  const pushGroupedStandardBatches = (
    platforms: string[],
    getTitleFor: (p: string) => string,
    getCoverFor: (p: string) => string | null
  ): void => {
    const groups = new Map<string, { platforms: string[]; title: string; coverAbsPath: string | null }>();
    for (const p of platforms) {
      const pTitle = getTitleFor(p);
      const pCover = getCoverFor(p);
      const key = `${pTitle}\0${pCover ?? ""}`;
      const existing = groups.get(key);
      if (existing) {
        existing.platforms.push(p);
      } else {
        groups.set(key, { platforms: [p], title: pTitle, coverAbsPath: pCover });
      }
    }
    for (const grp of groups.values()) {
      syncBatches.push({
        platforms: grp.platforms,
        title: grp.title,
        coverAbsPath: grp.coverAbsPath,
        imageMode: "upload-host",
      });
    }
  };

  if (syncPlatforms.length > 0) {
    const dataUriPlatforms = syncPlatforms.filter((p) => DATA_URI_SYNC_PLATFORMS.has(p));
    const standardPlatforms = syncPlatforms.filter((p) => !DATA_URI_SYNC_PLATFORMS.has(p));

    if (xhsFileArg) {
      xhsAbsFile = resolveVaultFile(xhsFileArg);
      const xhsRaw = fs.readFileSync(xhsAbsFile, "utf8");
      const xhsParsed = parseDoc(xhsRaw);

      const xhsLinkCheck = resolveAndReplaceLinksInMemory(
        xhsParsed.body,
        xhsAbsFile,
        mdEntries
      );
      if (xhsLinkCheck.issues.length > 0) {
        console.error("❌ 小红书短稿检测到以下本地引用缺少 wechat_url 或无法解析，已阻断：\n");
        for (const issue of xhsLinkCheck.issues) {
          console.error(
            `  - 第 ${issue.line} 行: ${issue.rawMatch}\n    目标: ${issue.target}${
              issue.resolvedPath ? ` (${issue.resolvedPath})` : ""
            }\n    原因: ${issue.reason}`
          );
        }
        process.exit(1);
      }

      const xhsImgCheck = collectBodyImages(xhsLinkCheck.replacedBody, xhsAbsFile, allEntries);
      if (xhsImgCheck.missing.length > 0) {
        console.error("❌ 小红书短稿正文中存在找不到的本地图片，已阻断：\n");
        for (const m of xhsImgCheck.missing) {
          console.error(`  - ${m.rawMatch} (目标: ${m.target})`);
        }
        process.exit(1);
      }

      const xhsFmCover =
        xhsParsed.fmMap.get("cover") ??
        xhsParsed.fmMap.get("banner") ??
        xhsParsed.fmMap.get("banner_path") ??
        xhsParsed.fmMap.get("image");
      const xhsGenCover = pickPlatformDerivedCover("xiaohongshu", derivedGenImages);
      if (xhsFmCover) {
        xhsCoverAbsPath = resolveImageTarget(xhsFmCover, xhsAbsFile, allEntries);
        if (!xhsCoverAbsPath) {
          throw new Error(`小红书短稿指定的封面图不存在: ${xhsFmCover}`);
        }
      } else if (xhsGenCover) {
        xhsCoverAbsPath = xhsGenCover;
      } else if (xhsImgCheck.images.length > 0) {
        xhsCoverAbsPath = xhsImgCheck.images[0].absPath;
      } else {
        xhsCoverAbsPath = coverAbsPath;
      }

      xhsCleanMarkdown = buildCleanMarkdownForSync(
        xhsLinkCheck.replacedBody,
        xhsAbsFile,
        allEntries
      );
      if (/^\|.+\|\s*\n\|[\s:\-\|]+\|/m.test(xhsCleanMarkdown)) {
        console.warn("⚠️ 小红书短稿中仍含 Markdown 表格（编辑器可能无法识别，建议先将表格转为图片）");
      }

      const xhsDocTitle =
        xhsParsed.fmMap.get("short_title")?.trim() ||
        xhsParsed.fmMap.get("title")?.trim() ||
        path.basename(xhsAbsFile, ".md");
      resolvedXhsTitle = (xhsTitleArg ?? xhsDocTitle).trim();
      if (countChars(resolvedXhsTitle) > XHS_TITLE_MAX_CHARS) {
        throw new Error(
          `xiaohongshu 标题超过 ${XHS_TITLE_MAX_CHARS} 字限制（当前 ${countChars(
            resolvedXhsTitle
          )} 字）：「${resolvedXhsTitle}」。请缩短 --xhs-file 中的 title 或传 --xhs-title。`
        );
      }

      const otherStandardPlatforms = standardPlatforms.filter((p) => p !== "xiaohongshu");
      if (otherStandardPlatforms.length > 0) {
        pushGroupedStandardBatches(
          otherStandardPlatforms,
          () => title,
          (p) => resolvePlatformCover(p, coverAbsPath)
        );
      }
      syncBatches.push({
        platforms: ["xiaohongshu"],
        title: resolvedXhsTitle,
        cleanMarkdown: xhsCleanMarkdown,
        coverAbsPath: xhsCoverAbsPath,
        imageMode: "upload-host",
      });
    } else if (standardPlatforms.length > 0) {
      const fmShortTitle = parsed.fmMap.get("short_title")?.trim() || "";
      const explicitXhsTitle = (xhsTitleArg ?? fmShortTitle).trim();
      if (standardPlatforms.includes("xiaohongshu")) {
        resolvedXhsTitle = explicitXhsTitle || title;
        if (countChars(resolvedXhsTitle) > XHS_TITLE_MAX_CHARS) {
          if (explicitXhsTitle) {
            throw new Error(
              `xiaohongshu 标题超过 ${XHS_TITLE_MAX_CHARS} 字限制（当前 ${countChars(
                resolvedXhsTitle
              )} 字）：「${resolvedXhsTitle}」。请缩短 --xhs-title 或 Frontmatter 中的 short_title。`
            );
          }
          throw new Error(
            `目标平台包含 xiaohongshu，但文章标题「${title}」共 ${countChars(
              title
            )} 字（超过 ${XHS_TITLE_MAX_CHARS} 字限制）。请通过 --xhs-title 或 Frontmatter 的 short_title 指定 20 字以内的短标题。`
          );
        }
        pushGroupedStandardBatches(
          standardPlatforms,
          (p) => (p === "xiaohongshu" ? resolvedXhsTitle! : title),
          (p) => resolvePlatformCover(p, coverAbsPath)
        );
      } else {
        pushGroupedStandardBatches(
          standardPlatforms,
          () => title,
          (p) => resolvePlatformCover(p, coverAbsPath)
        );
      }
    }

    if (dataUriPlatforms.length > 0) {
      const dataUriCleanMarkdown = buildCleanMarkdownForSync(replacedBody, absFile, allEntries, {
        embedImagesAsDataUri: true,
      });
      for (const platform of dataUriPlatforms) {
        syncBatches.push({
          platforms: [platform],
          title,
          cleanMarkdown: dataUriCleanMarkdown,
          coverAbsPath: resolvePlatformCover(platform, coverAbsPath),
          imageMode: "data-uri",
        });
      }
    }

    if (syncPlatforms.includes("douyin")) {
      const { masked } = maskCodeSegments(replacedBody);
      if (/\*\*[^*]+\*\*/.test(masked) || /(?<!!)\[[^\]]+\]\(https?:\/\//i.test(masked)) {
        const warnMsg =
          "抖音图文编辑器可能拦截外链（<a>）或加粗（<strong>）节点并标黄提示“该文本类型暂不支持”，推送后请进草稿箱检查。";
        syncWarnings.push(warnMsg);
        console.warn(`⚠️ ${warnMsg}`);
      }
    }

    wechatsyncToken = process.env.WECHATSYNC_TOKEN?.trim() || readLocalWechatsyncToken();
    if (!dryRun && !wechatsyncToken) {
      throw new Error(
        "未在根目录 .env 中找到 WECHATSYNC_TOKEN（也未在 ~/.wechatsync/config.json 找到已配对 token），请先配置 WECHATSYNC_TOKEN 与 SYNC_WS_PORT"
      );
    }
  }

  if (dryRun) {
    let htmlLength = 0;
    if (!syncOnly) {
      const mockMap = new Map<string, string>();
      for (const img of images) {
        mockMap.set(img.rawMatch, `file://${img.absPath}`);
      }
      const html = renderMarkdownToWechatHtml(replacedBody, mockMap);
      htmlLength = html.length;
      if (previewOut) {
        const outAbs = path.isAbsolute(previewOut)
          ? previewOut
          : path.resolve(VAULT_ROOT, previewOut);
        fs.writeFileSync(outAbs, html, "utf8");
        console.log(`预览 HTML 已写入: ${outAbs}`);
      }
    }
    console.log(
      JSON.stringify(
        {
          mode: syncOnly ? "dry-run-sync-only" : "dry-run",
          title,
          ...(!syncOnly ? { author, digest: digest || null, needOpenComment, htmlLength } : {}),
          sourceFile: path.relative(VAULT_ROOT, absFile).replace(/\\/g, "/"),
          replacedLinks: replacedCount,
          cacheFallbacks,
          bodyImages: images.length,
          coverImage: coverAbsPath ? path.relative(VAULT_ROOT, coverAbsPath).replace(/\\/g, "/") : null,
          ...(syncPlatforms.length > 0
            ? {
                syncPlan: {
                  platforms: syncPlatforms,
                  wsPort: wechatsyncPort,
                  hasToken: Boolean(wechatsyncToken),
                  ...(resolvedXhsTitle ? { xhsTitle: resolvedXhsTitle } : {}),
                  ...(xhsAbsFile
                    ? {
                        xhsSourceFile: path.relative(VAULT_ROOT, xhsAbsFile).replace(/\\/g, "/"),
                        xhsCoverImage: xhsCoverAbsPath
                          ? path.relative(VAULT_ROOT, xhsCoverAbsPath).replace(/\\/g, "/")
                          : null,
                        xhsCleanMarkdownLength: xhsCleanMarkdown?.length ?? 0,
                      }
                    : {}),
                  batches: syncBatches.map((b) => {
                    const batchCover = b.coverAbsPath !== undefined ? b.coverAbsPath : coverAbsPath;
                    return {
                      platforms: b.platforms,
                      title: b.title,
                      imageMode: b.imageMode ?? "upload-host",
                      coverImage: batchCover
                        ? path.relative(VAULT_ROOT, batchCover).replace(/\\/g, "/")
                        : null,
                      ...(b.cleanMarkdown !== undefined ? { customMarkdown: true } : {}),
                    };
                  }),
                  ...(syncWarnings.length > 0 ? { warnings: syncWarnings } : {}),
                  cleanMarkdownLength: cleanSyncMarkdown?.length ?? 0,
                },
              }
            : {}),
        },
        null,
        2
      )
    );
    return;
  }

  if (syncOnly) {
    const syncResult = await syncToPlatformsWithTempFile({
      cleanMarkdown: cleanSyncMarkdown!,
      batches: syncBatches,
      coverAbsPath,
      token: wechatsyncToken,
      wsPort: wechatsyncPort,
      warnings: syncWarnings,
    });
    console.log(
      JSON.stringify(
        {
          status: syncResult.success ? "ok" : "failed",
          mode: "sync-only",
          title,
          ...(resolvedXhsTitle ? { xhsTitle: resolvedXhsTitle } : {}),
          replacedLinks: replacedCount,
          cacheFallbacks,
          bodyImages: images.length,
          coverImage: coverAbsPath ? path.relative(VAULT_ROOT, coverAbsPath).replace(/\\/g, "/") : null,
          sourceModified: false,
          sync: syncResult,
        },
        null,
        2
      )
    );
    if (!syncResult.success) {
      process.exitCode = 1;
    }
    return;
  }

  // 3. 上传图片与推送草稿箱
  const token = await getAccessToken();
  const imageUrlMap = new Map<string, string>();
  const uploadedCache = new Map<string, string>();
  for (const img of images) {
    let url = uploadedCache.get(img.absPath);
    if (!url) {
      url = await uploadBodyImage(token, img.absPath);
      uploadedCache.set(img.absPath, url);
    }
    imageUrlMap.set(img.rawMatch, url);
  }

  const thumbMediaId = await uploadCoverMaterial(token, coverAbsPath!);
  const html = renderMarkdownToWechatHtml(replacedBody, imageUrlMap);
  const draftMediaId = await createWechatDraft(token, {
    title,
    author: author || undefined,
    content: html,
    thumb_media_id: thumbMediaId,
    digest: digest || undefined,
    need_open_comment: needOpenComment,
    only_fans_can_comment: 0,
  });

  let archiveResult: Record<string, unknown> | undefined;
  if (autoArchive) {
    const destPath = path.join(ARTICLES_DIR, path.basename(absFile));
    if (fs.existsSync(destPath) && path.resolve(destPath) !== path.resolve(absFile)) {
      throw new Error(`自动归档失败，目标路径已存在同名文件: ${destPath}`);
    }
    const updated = updateFrontmatter(raw, { status: "true", share: "true" });
    fs.mkdirSync(ARTICLES_DIR, { recursive: true });
    fs.writeFileSync(absFile, updated, "utf8");
    if (path.resolve(destPath) !== path.resolve(absFile)) {
      fs.renameSync(absFile, destPath);
    }
    const processFiles = findProcessFiles(absFile, mdEntries);
    const processGenImages = findDerivedGenImages(absFile, allEntries);
    archiveResult = {
      archivedTo: path.relative(VAULT_ROOT, destPath).replace(/\\/g, "/"),
      frontmatterUpdates: { status: true, share: true, wechat_url_pending: true },
      processFiles: [...processFiles, ...processGenImages].map((p) => p.relPath),
      ...(processGenImages.length > 0
        ? { processGenImages: processGenImages.map((p) => p.relPath) }
        : {}),
    };
  }

  let syncResult:
    | Awaited<ReturnType<typeof syncToPlatformsWithTempFile>>
    | undefined;
  if (syncPlatforms.length > 0 && cleanSyncMarkdown !== undefined) {
    syncResult = await syncToPlatformsWithTempFile({
      cleanMarkdown: cleanSyncMarkdown,
      batches: syncBatches,
      coverAbsPath,
      token: wechatsyncToken,
      wsPort: wechatsyncPort,
      warnings: syncWarnings,
    });
  }

  const overallStatus = syncResult && !syncResult.success ? "partial" : "ok";
  console.log(
    JSON.stringify(
      {
        status: overallStatus,
        draftMediaId,
        title,
        author: author || null,
        digest: digest || null,
        needOpenComment,
        replacedLinks: replacedCount,
        cacheFallbacks,
        uploadedImages: uploadedCache.size,
        coverImage: coverAbsPath ? path.relative(VAULT_ROOT, coverAbsPath).replace(/\\/g, "/") : null,
        sourceModified: autoArchive,
        ...(archiveResult ? { archive: archiveResult } : {}),
        ...(syncResult ? { sync: syncResult } : {}),
      },
      null,
      2
    )
  );
  if (syncResult && !syncResult.success) {
    process.exitCode = 1;
  }
}

function handleArchive(argv: string[]): void {
  const fileArg = getArgValue(argv, "--file");
  const mode = getArgValue(argv, "--mode");
  const wechatUrlArg = getArgValue(argv, "--wechat-url");
  const targetDirArg = getArgValue(argv, "--target-dir");
  const dryRun = argv.includes("--dry-run");
  const forceNew = argv.includes("--force-new");

  if (!fileArg) throw new Error("archive 模式必须指定 --file <markdown路径>");
  if (mode !== "public" && mode !== "internal") {
    throw new Error("archive 模式必须指定 --mode public 或 --mode internal");
  }

  const absFile = resolveVaultFile(fileArg);
  const raw = fs.readFileSync(absFile, "utf8");
  const parsed = parseDoc(raw);

  const allEntries = walkVault(VAULT_ROOT);
  const allMd = allEntries.filter((e) => e.ext === ".md");
  const processFiles = findProcessFiles(absFile, allMd);
  const processGenImages = findDerivedGenImages(absFile, allEntries);
  const allProcessRelPaths = [...processFiles, ...processGenImages].map((p) => p.relPath);

  if (mode === "public") {
    const wechatUrl = wechatUrlArg || parsed.fmMap.get("wechat_url") || "";
    if (wechatUrl && !wechatUrl.includes("mp.weixin.qq.com")) {
      throw new Error(`提供的 wechat-url 格式不正确: ${wechatUrl}`);
    }

    const destPath = path.join(ARTICLES_DIR, path.basename(absFile));
    if (fs.existsSync(destPath) && path.resolve(destPath) !== path.resolve(absFile)) {
      throw new Error(`目标归档路径已存在同名文件: ${destPath}`);
    }

    const updates: Record<string, string> = {
      status: "true",
      share: "true",
    };
    if (wechatUrl) {
      updates.wechat_url = wechatUrl;
    }

    if (!dryRun) {
      const updated = updateFrontmatter(raw, updates);
      fs.mkdirSync(ARTICLES_DIR, { recursive: true });
      fs.writeFileSync(absFile, updated, "utf8");
      if (path.resolve(destPath) !== path.resolve(absFile)) {
        fs.renameSync(absFile, destPath);
      }
      if (wechatUrl) {
        const title = parsed.fmMap.get("title") || path.basename(absFile, ".md");
        syncWechatCache(title, wechatUrl);
      }
    }

    console.log(
      JSON.stringify(
        {
          mode: dryRun ? "dry-run" : "archived",
          exportType: "public",
          frontmatterUpdates: {
            status: true,
            share: true,
            ...(wechatUrl ? { wechat_url: wechatUrl } : { wechat_url_pending: true }),
          },
          destPath: path.relative(VAULT_ROOT, destPath).replace(/\\/g, "/"),
          processFiles: allProcessRelPaths,
          ...(processGenImages.length > 0
            ? { processGenImages: processGenImages.map((p) => p.relPath) }
            : {}),
        },
        null,
        2
      )
    );
    return;
  }

  // internal mode -> 90-Archive/40-Tools/
  const duplicateCandidates = findDuplicateToolsDocs(absFile, allMd);
  const destFolder = targetDirArg ? path.join(TOOLS_DIR, targetDirArg) : TOOLS_DIR;
  const destPath = path.join(destFolder, path.basename(absFile));

  if (duplicateCandidates.length > 0 && !forceNew && !dryRun) {
    console.log(
      JSON.stringify(
        {
          status: "needs_merge_check",
          message:
            "在 90-Archive/40-Tools/ 下发现同主题候选主档，请先核对并将增量合并到已有主档；若确认需新建独立主档请加 --force-new。",
          duplicateCandidates: duplicateCandidates.map((d) => d.relPath),
          processFiles: allProcessRelPaths,
          ...(processGenImages.length > 0
            ? { processGenImages: processGenImages.map((p) => p.relPath) }
            : {}),
        },
        null,
        2
      )
    );
    return;
  }

  if (fs.existsSync(destPath) && path.resolve(destPath) !== path.resolve(absFile) && !dryRun) {
    throw new Error(`目标归档路径已存在同名文件: ${destPath}`);
  }

  if (!dryRun) {
    const updated = updateFrontmatter(raw, {
      status: "true",
      share: "false",
    });
    fs.mkdirSync(destFolder, { recursive: true });
    fs.writeFileSync(absFile, updated, "utf8");
    if (path.resolve(destPath) !== path.resolve(absFile)) {
      fs.renameSync(absFile, destPath);
    }
  }

  console.log(
    JSON.stringify(
      {
        mode: dryRun ? "dry-run" : "archived",
        exportType: "internal",
        frontmatterUpdates: { status: true, share: false },
        destPath: path.relative(VAULT_ROOT, destPath).replace(/\\/g, "/"),
        duplicateCandidates: duplicateCandidates.map((d) => d.relPath),
        processFiles: allProcessRelPaths,
        ...(processGenImages.length > 0
          ? { processGenImages: processGenImages.map((p) => p.relPath) }
          : {}),
      },
      null,
      2
    )
  );
}

async function handleFillUrl(argv: string[]): Promise<void> {
  const urlArg = getArgValue(argv, "--url");
  const titleArg = getArgValue(argv, "--title");
  const fileArg = getArgValue(argv, "--file");
  const dryRun = argv.includes("--dry-run");

  if (!urlArg || !urlArg.includes("mp.weixin.qq.com")) {
    throw new Error("fill-url 模式必须提供有效的 --url <https://mp.weixin.qq.com/s/...>");
  }

  let targetAbsPath: string | null = null;
  let resolvedTitle = titleArg?.trim() || "";

  if (fileArg) {
    targetAbsPath = resolveVaultFile(fileArg);
  } else {
    if (!resolvedTitle) {
      resolvedTitle = (await fetchWechatTitle(urlArg)) || "";
    }
    if (!resolvedTitle) {
      throw new Error(
        "无法从公众号链接自动提取标题（可能触发微信验证码拦截），请补充 --title <文章标题> 或 --file <本地路径>"
      );
    }

    const searchDirs = ["90-Archive/30-Articles/", "10-Studio/", "30-AgentWrite/"];
    const candidates = walkVault(VAULT_ROOT).filter(
      (e) => e.ext === ".md" && searchDirs.some((d) => e.relPath.startsWith(d))
    );
    const normTarget = normalizeTitle(resolvedTitle);

    const exactMatches: VaultEntry[] = [];
    const fuzzyMatches: Array<{ entry: VaultEntry; score: number }> = [];

    for (const entry of candidates) {
      const parsed = parseDoc(fs.readFileSync(entry.absPath, "utf8"));
      if (parsed.fmMap.get("wechat_url")) continue;
      const fmTitle = parsed.fmMap.get("title") || "";
      const normFile = normalizeTitle(entry.baseName);
      const normFm = normalizeTitle(fmTitle);

      if (normFile === normTarget || (normFm && normFm === normTarget)) {
        exactMatches.push(entry);
      } else if (
        normTarget.length >= 4 &&
        (normFile.includes(normTarget) ||
          normTarget.includes(normFile) ||
          (normFm && (normFm.includes(normTarget) || normTarget.includes(normFm))))
      ) {
        const refLen = Math.max(normFile.length, normFm.length || 0, normTarget.length);
        const minLen = Math.min(normFile.length || normTarget.length, normTarget.length);
        fuzzyMatches.push({ entry, score: minLen / refLen });
      }
    }

    if (exactMatches.length === 1) {
      targetAbsPath = exactMatches[0].absPath;
    } else if (exactMatches.length > 1) {
      throw new Error(
        `标题「${resolvedTitle}」匹配到多篇候选文章，请用 --file 明确指定：\n` +
          exactMatches.map((m) => `  - ${m.relPath}`).join("\n")
      );
    } else if (fuzzyMatches.length > 0) {
      fuzzyMatches.sort((a, b) => b.score - a.score);
      if (fuzzyMatches.length === 1 || fuzzyMatches[0].score - fuzzyMatches[1].score >= 0.15) {
        targetAbsPath = fuzzyMatches[0].entry.absPath;
      } else {
        throw new Error(
          `标题「${resolvedTitle}」模糊匹配到多篇相近文章，请用 --file 明确指定：\n` +
            fuzzyMatches.slice(0, 5).map((m) => `  - ${m.entry.relPath}`).join("\n")
        );
      }
    } else {
      throw new Error(`未在 30-Articles / 10-Studio / 30-AgentWrite 中找到缺 wechat_url 的匹配文章: 「${resolvedTitle}」`);
    }
  }

  const raw = fs.readFileSync(targetAbsPath, "utf8");
  const parsed = parseDoc(raw);
  const title = parsed.fmMap.get("title") || resolvedTitle || path.basename(targetAbsPath, ".md");
  const relPath = path.relative(VAULT_ROOT, targetAbsPath).replace(/\\/g, "/");
  const inArticles = relPath.startsWith("90-Archive/30-Articles/");
  const destPath = inArticles
    ? targetAbsPath
    : path.join(ARTICLES_DIR, path.basename(targetAbsPath));

  if (!dryRun) {
    const updated = updateFrontmatter(raw, {
      status: "true",
      share: "true",
      wechat_url: urlArg.trim(),
    });
    fs.writeFileSync(targetAbsPath, updated, "utf8");
    if (!inArticles && path.resolve(destPath) !== path.resolve(targetAbsPath)) {
      if (fs.existsSync(destPath)) {
        throw new Error(`归档目标已存在同名文件: ${destPath}`);
      }
      fs.mkdirSync(ARTICLES_DIR, { recursive: true });
      fs.renameSync(targetAbsPath, destPath);
    }
    syncWechatCache(title, urlArg.trim());
  }

  console.log(
    JSON.stringify(
      {
        mode: dryRun ? "dry-run" : "updated",
        title,
        sourcePath: relPath,
        finalPath: path.relative(VAULT_ROOT, destPath).replace(/\\/g, "/"),
        wechat_url: urlArg.trim(),
        cacheUpdated: !dryRun,
      },
      null,
      2
    )
  );
}

function handleAudit(argv: string[]): void {
  const daysRaw = getArgValue(argv, "--days");
  const days = daysRaw ? Number(daysRaw) : undefined;
  if (daysRaw && (!Number.isFinite(days) || (days ?? 0) <= 0)) {
    throw new Error("--days 必须为正整数，例如 --days 7 或 --days 30");
  }

  const cutoffMs = days ? Date.now() - days * 24 * 60 * 60 * 1000 : 0;
  const allMd = walkVault(VAULT_ROOT).filter(
    (e) => e.ext === ".md" && e.relPath.startsWith("90-Archive/30-Articles/")
  );

  const missing: Array<{
    title: string;
    relPath: string;
    date: string;
    status: string;
    share: string;
  }> = [];

  for (const entry of allMd) {
    const content = fs.readFileSync(entry.absPath, "utf8");
    const parsed = parseDoc(content);
    const wechatUrl = parsed.fmMap.get("wechat_url")?.trim() ?? "";
    if (wechatUrl) continue;

    const share = parsed.fmMap.get("share") ?? "";
    const status = parsed.fmMap.get("status") ?? "";
    const fmDate = parsed.fmMap.get("date")?.slice(0, 10) ?? "";
    const stat = fs.statSync(entry.absPath);
    const parsedTime = fmDate ? Date.parse(fmDate) : NaN;
    const refTime = Number.isFinite(parsedTime) ? parsedTime : stat.mtimeMs;

    if (cutoffMs > 0 && refTime < cutoffMs) continue;

    missing.push({
      title: parsed.fmMap.get("title") || entry.baseName,
      relPath: entry.relPath,
      date: fmDate || new Date(stat.mtimeMs).toISOString().slice(0, 10),
      status,
      share,
    });
  }

  missing.sort((a, b) => b.date.localeCompare(a.date));
  console.log(
    JSON.stringify(
      {
        days: days ?? "all",
        missingCount: missing.length,
        articles: missing,
      },
      null,
      2
    )
  );
}

function handleProcessFiles(argv: string[]): void {
  const fileArg = getArgValue(argv, "--file");
  if (!fileArg) throw new Error("process-files 模式必须指定 --file <markdown路径>");
  const absFile = resolveVaultFile(fileArg);
  const allEntries = walkVault(VAULT_ROOT);
  const allMd = allEntries.filter((e) => e.ext === ".md");
  const processMd = findProcessFiles(absFile, allMd);
  const processGenImages = findDerivedGenImages(absFile, allEntries);
  console.log(
    JSON.stringify(
      {
        sourceFile: path.relative(VAULT_ROOT, absFile).replace(/\\/g, "/"),
        processFiles: [...processMd, ...processGenImages].map((p) => p.relPath),
        processMdFiles: processMd.map((p) => p.relPath),
        processGenImages: processGenImages.map((p) => p.relPath),
      },
      null,
      2
    )
  );
}

function handleTrash(argv: string[]): void {
  const filesIdx = argv.indexOf("--files");
  if (filesIdx === -1 || filesIdx + 1 >= argv.length) {
    throw new Error("trash 模式必须指定 --files <path1> <path2> ...");
  }
  const targets = argv.slice(filesIdx + 1).filter((a) => !a.startsWith("--"));
  if (targets.length === 0) {
    throw new Error("未提供待移入 .trash 的文件路径");
  }

  fs.mkdirSync(TRASH_DIR, { recursive: true });
  const moved: Array<{ from: string; to: string }> = [];
  const genDirsToPrune = new Set<string>();

  for (const t of targets) {
    const abs = resolveVaultFile(t);
    const rel = path.relative(VAULT_ROOT, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`禁止移动知识库目录之外的文件: ${abs}`);
    }
    const parentDir = path.dirname(abs);
    if (path.basename(parentDir) === "生图") {
      genDirsToPrune.add(parentDir);
    }
    let dest = path.join(TRASH_DIR, path.basename(abs));
    if (fs.existsSync(dest)) {
      const ext = path.extname(abs);
      const base = path.basename(abs, ext);
      dest = path.join(TRASH_DIR, `${base}_${Date.now()}${ext}`);
    }
    fs.renameSync(abs, dest);
    moved.push({
      from: rel.replace(/\\/g, "/"),
      to: path.relative(VAULT_ROOT, dest).replace(/\\/g, "/"),
    });
  }

  const removedEmptyDirs: string[] = [];
  for (const dir of genDirsToPrune) {
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir);
      removedEmptyDirs.push(path.relative(VAULT_ROOT, dir).replace(/\\/g, "/"));
    }
  }

  console.log(
    JSON.stringify(
      {
        status: "ok",
        moved,
        ...(removedEmptyDirs.length > 0 ? { removedEmptyDirs } : {}),
      },
      null,
      2
    )
  );
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    console.log(`用法:
  node wechat-publish.ts publish --file <path> [--cover <path>] [--author <name>] [--digest <text>] [--no-comment] [--auto-archive] [--sync <platforms>] [--sync-only [platforms]] [--xhs-title <title>] [--xhs-file <path>] [--dry-run] [--preview-out <htmlPath>]
  node wechat-publish.ts archive --file <path> --mode <public|internal> [--wechat-url <url>] [--target-dir <subdir>] [--dry-run] [--force-new]
  node wechat-publish.ts fill-url --url <wechat_url> [--title <title>] [--file <path>] [--dry-run]
  node wechat-publish.ts audit [--days <7|30>]
  node wechat-publish.ts process-files --file <path>
  node wechat-publish.ts trash --files <path1> [path2 ...]`);
    return;
  }

  if (command === "publish") {
    await handlePublish(rest);
  } else if (command === "archive") {
    handleArchive(rest);
  } else if (command === "fill-url") {
    await handleFillUrl(rest);
  } else if (command === "audit") {
    handleAudit(rest);
  } else if (command === "process-files") {
    handleProcessFiles(rest);
  } else if (command === "trash") {
    handleTrash(rest);
  } else {
    throw new Error(`未知子命令: ${command}`);
  }
}

main().catch((err) => {
  console.error("执行失败:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
