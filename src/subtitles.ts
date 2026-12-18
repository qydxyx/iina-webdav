import { compareNames, extensionOf, isSubtitleFile, isVideoFile } from "./media";
import { basename, normalizePath, parentPath } from "./paths";
import type { DavItem, DirMediaSnapshot } from "./types";

export const MAX_AUTO_SUBTITLES = 8;

export interface MatchedSubtitle {
  path: string;
  name: string;
  ext: "srt" | "ass";
  tier: 0 | 1 | 2 | 3;
  lang: string;
}

const ZH_TOKENS = new Set([
  "zh",
  "zho",
  "chi",
  "chs",
  "cht",
  "sc",
  "tc",
  "cn",
  "gb",
  "big5",
  "zh-hans",
  "zh-hant",
  "zh-cn",
  "zh-tw",
  "zh-hk",
  "zh-sg",
  "chinese",
  "mandarin",
  "cantonese",
  "简",
  "繁",
  "中",
  "简中",
  "繁中",
  "简体",
  "繁体",
  "简体中文",
  "繁体中文",
  "中文",
  "中英",
  "简英",
  "繁英",
  "简日",
  "繁日",
  "双语",
  "特效",
]);

const EN_TOKENS = new Set(["en", "eng", "english", "en-us", "en-gb", "英", "英文", "英语"]);
const JA_TOKENS = new Set(["ja", "jp", "jpn", "japanese", "ja-jp", "日", "日文", "日语"]);
const KO_TOKENS = new Set(["ko", "kor", "korean", "ko-kr", "韩", "韩文", "韩语"]);

const DELIMITER_CHARS = new Set(["_", "-", " ", "(", "[", "（", "【"]);
const SEQUEL_OR_EPISODE_RE = /^(?:\d+|(?:part|pt|ep|episode|vol|disc|cd|season|s\d+e\d+|e\d+)\b)/i;

function stemOf(filename: string): string {
  const base = basename(filename);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

function normalizeStem(stem: string): string {
  return stem.normalize("NFC").toLowerCase();
}

function normalizePathKey(path: string): string {
  return normalizePath(path).normalize("NFC").toLowerCase();
}

/** Build a compact snapshot of same-directory subtitles and videos from a PROPFIND listing. */
export function snapshotDirectory(dirPath: string, items: DavItem[]): DirMediaSnapshot {
  const dir = normalizePath(dirPath);
  const subtitleSet = new Set<string>();
  const videoSet = new Set<string>();

  for (const item of items) {
    if (item.isDir) continue;
    const itemPath = normalizePath(item.path);
    if (parentPath(itemPath) !== dir) continue;
    if (isSubtitleFile(itemPath)) {
      subtitleSet.add(itemPath);
    } else if (isVideoFile(itemPath)) {
      videoSet.add(itemPath);
    }
  }

  if (subtitleSet.size === 0) {
    return { subtitles: [], videos: [] };
  }
  return {
    subtitles: Array.from(subtitleSet),
    videos: Array.from(videoSet),
  };
}

function classifySuffixMatch(baseNorm: string, subNorm: string): { tier: 0 | 1 | 2; suffix: string } | null {
  if (!baseNorm) return null;
  if (subNorm === baseNorm) {
    return { tier: 0, suffix: "" };
  }
  if (subNorm.startsWith(`${baseNorm}.`) && subNorm.length > baseNorm.length + 1) {
    return { tier: 1, suffix: subNorm.slice(baseNorm.length + 1) };
  }
  if (subNorm.startsWith(baseNorm) && subNorm.length > baseNorm.length) {
    const nextChar = subNorm[baseNorm.length];
    if (!DELIMITER_CHARS.has(nextChar)) return null;
    const rawSuffix = subNorm.slice(baseNorm.length);
    const trimmed = rawSuffix.replace(/^[\s_-]+/, "");
    if (!trimmed) return null;
    if ((nextChar === " " || nextChar === "-" || nextChar === "_") && SEQUEL_OR_EPISODE_RE.test(trimmed)) {
      return null;
    }
    return { tier: 2, suffix: rawSuffix };
  }
  return null;
}

function belongsToLongerSibling(subNorm: string, videoNorm: string, otherVideoStems: string[]): boolean {
  for (const otherNorm of otherVideoStems) {
    if (otherNorm.length <= videoNorm.length) continue;
    if (classifySuffixMatch(otherNorm, subNorm)) return true;
  }
  return false;
}

export function detectSubtitleLang(text: string): string {
  if (!text) return "";
  const normalized = text.normalize("NFC").toLowerCase();
  const coarse = normalized.split(/[._\s()[\]（）【】&+,/]+/).filter(Boolean);
  const tokens: string[] = [];
  for (const tok of coarse) {
    tokens.push(tok);
    if (tok.includes("-")) {
      for (const part of tok.split("-")) {
        if (part) tokens.push(part);
      }
    }
  }

  // Scan right-to-left: language tags appear near the end of subtitle filenames.
  for (let i = tokens.length - 1; i >= 0; i--) {
    const tok = tokens[i];
    if (ZH_TOKENS.has(tok)) return "zh";
    if (EN_TOKENS.has(tok)) return "en";
    if (JA_TOKENS.has(tok)) return "ja";
    if (KO_TOKENS.has(tok)) return "ko";
  }
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (/[简繁]|中文|中字|中英|双语/.test(tokens[i])) return "zh";
  }
  return "";
}

export function parsePreferredLangs(slang: string, fallbackLang: "zh" | "en"): string[] {
  const out: string[] = [];
  const push = (lang: string) => {
    if (lang && out.indexOf(lang) === -1) out.push(lang);
  };
  if (slang) {
    for (const raw of slang.split(/[,\s]+/)) {
      const detected = detectSubtitleLang(raw.trim());
      if (detected) push(detected);
    }
  }
  push(fallbackLang);
  return out;
}

function langRank(lang: string, preferredLangs: string[]): number {
  if (!lang || preferredLangs.length === 0) return preferredLangs.length;
  const idx = preferredLangs.indexOf(lang);
  return idx >= 0 ? idx : preferredLangs.length;
}

/**
 * Find matching `.srt` and `.ass` files in the same WebDAV directory as `videoPath`.
 *
 * Priority tiers:
 * - 0: exact stem match (`video.srt`, `video.ass`)
 * - 1: dot-separated suffix (`video.zh.srt`, `video.chs.ass`, `video.en.srt`)
 * - 2: delimiter-separated suffix (`video_zh.srt`, `video [CHS].ass`, `video-en.srt`)
 * - 3: single-video directory fallback (only when tiers 0-2 find nothing and no other videos exist in the dir)
 */
export function matchSubtitles(
  videoPath: string,
  snapshot: DirMediaSnapshot,
  preferredLangs: string[] = [],
): MatchedSubtitle[] {
  const normalizedVideo = normalizePath(videoPath);
  if (normalizedVideo === "/") return [];
  const videoDir = parentPath(normalizedVideo);
  const videoKey = normalizePathKey(normalizedVideo);
  const videoNorm = normalizeStem(stemOf(normalizedVideo));
  if (!videoNorm) return [];

  const otherVideoStems: string[] = [];
  for (const candidate of snapshot.videos || []) {
    const p = normalizePath(candidate);
    if (parentPath(p) !== videoDir) continue;
    if (normalizePathKey(p) === videoKey) continue;
    const stem = normalizeStem(stemOf(p));
    if (stem) otherVideoStems.push(stem);
  }

  const candidates: Array<{ path: string; name: string; ext: "srt" | "ass"; subNorm: string }> = [];
  const seen = new Set<string>();
  for (const subPath of snapshot.subtitles || []) {
    const p = normalizePath(subPath);
    if (parentPath(p) !== videoDir) continue;
    if (!isSubtitleFile(p)) continue;
    const key = normalizePathKey(p);
    if (seen.has(key)) continue;
    seen.add(key);
    const name = basename(p);
    const ext = extensionOf(name) as "srt" | "ass";
    candidates.push({ path: p, name, ext, subNorm: normalizeStem(stemOf(name)) });
  }

  if (candidates.length === 0) return [];

  const matched: MatchedSubtitle[] = [];
  for (const sub of candidates) {
    const hit = classifySuffixMatch(videoNorm, sub.subNorm);
    if (!hit) continue;
    if (belongsToLongerSibling(sub.subNorm, videoNorm, otherVideoStems)) continue;
    matched.push({
      path: sub.path,
      name: sub.name,
      ext: sub.ext,
      tier: hit.tier,
      lang: hit.tier === 0 ? "" : detectSubtitleLang(hit.suffix),
    });
  }

  if (matched.length === 0 && otherVideoStems.length === 0) {
    for (const sub of candidates) {
      matched.push({
        path: sub.path,
        name: sub.name,
        ext: sub.ext,
        tier: 3,
        lang: detectSubtitleLang(sub.subNorm),
      });
    }
  }

  matched.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    const langDiff = langRank(a.lang, preferredLangs) - langRank(b.lang, preferredLangs);
    if (langDiff !== 0) return langDiff;
    if (a.ext !== b.ext) return a.ext === "ass" ? -1 : 1;
    return compareNames(a.name, b.name);
  });

  return matched.slice(0, MAX_AUTO_SUBTITLES);
}

/** Build a safe, unique `@tmp/...` path for a downloaded subtitle, preserving its extension. */
export function tempSubtitlePath(seq: number, index: number, name: string): string {
  const ext = extensionOf(name) === "ass" ? "ass" : "srt";
  const safeStem = stemOf(name)
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 64) || "sub";
  return `@tmp/webdav-sub-${seq}-${index}-${safeStem}.${ext}`;
}

/** Format a curl `-K` config line for Basic auth, keeping credentials out of argv and safe across redirects. */
export function curlConfigUserLine(username: string, password: string): string {
  const escaped = `${username}:${password}`
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "")
    .replace(/\n/g, "");
  return `user = "${escaped}"\n`;
}
