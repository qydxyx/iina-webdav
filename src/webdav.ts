import { base64Encode } from "./base64";
import { debug, error as logError, warn } from "./debug";
import { describeDavFailure, t } from "./i18n";
import { MAX_DIR_DEPTH, MAX_PLAYLIST_ITEMS, isMediaFile } from "./media";
import { collectionUrl, mediaUrl, normalizePath } from "./paths";
import { parsePropfindXml } from "./parse-propfind";
import { curlConfigUserLine, snapshotDirectory } from "./subtitles";
import type { ConnectionConfig, DavItem, DirMediaSnapshot } from "./types";

const MAX_SUBTITLE_BYTES = 52428800; // 50 MB safety cap
const MAX_SNAPSHOT_DIRS = 128;

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:displayname/>
    <d:getcontentlength/>
    <d:getlastmodified/>
    <d:resourcetype/>
  </d:prop>
</d:propfind>
`;

export class WebDavError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
    this.name = "WebDavError";
  }
}

function curlArgs(cfg: ConnectionConfig, password: string, url: string, bodyPath: string): string[] {
  const args = [
    "-sS",
    "-g",
    "--connect-timeout",
    "15",
    // shortcut: 120s listing cap, raise if AList/115 folders still time out
    "--max-time",
    "120",
    "-X",
    "PROPFIND",
    "-H",
    "Depth: 1",
    "-H",
    "Content-Type: application/xml; charset=utf-8",
    "--data-binary",
    `@${bodyPath}`,
    "-w",
    "\n__CURL_HTTP_CODE__:%{http_code}",
    url,
  ];
  if (cfg.insecure) args.unshift("-k");
  if (cfg.username) {
    args.splice(args.length - 1, 0, "-H", `Authorization: Basic ${base64Encode(`${cfg.username}:${password}`)}`);
  }
  return args;
}

function splitCurlOutput(stdout: string): { body: string; status: number } {
  const marker = "\n__CURL_HTTP_CODE__:";
  const idx = stdout.lastIndexOf(marker);
  if (idx < 0) {
    const fallback = stdout.match(/__CURL_HTTP_CODE__:(\d+)/);
    return { body: stdout, status: fallback ? parseInt(fallback[1], 10) : 0 };
  }
  const body = stdout.slice(0, idx);
  const status = parseInt(stdout.slice(idx + marker.length).trim(), 10);
  return { body, status: isNaN(status) ? 0 : status };
}

export async function listDirectory(
  cfg: ConnectionConfig,
  path: string,
  password: string,
): Promise<DavItem[]> {
  const { file, utils } = iina;
  const listedPath = normalizePath(path);
  const url = collectionUrl(cfg, listedPath);
  const bodyFile = "@tmp/propfind.xml";
  file.write(bodyFile, PROPFIND_BODY);
  const bodyPath = utils.resolvePath(bodyFile);

  debug("PROPFIND", url, cfg.insecure ? "insecure" : "tls", cfg.username ? "basic" : "anon");
  const result = await utils.exec("/usr/bin/curl", curlArgs(cfg, password, url, bodyPath));
  if (result.status !== 0 && !result.stdout) {
    logError("curl failed", result.status, result.stderr);
    throw new WebDavError(describeDavFailure(0, result.stderr || t("curlExit", { status: result.status })));
  }

  const { body, status } = splitCurlOutput(result.stdout || "");
  debug("PROPFIND result", { url, curl: result.status, http: status, bytes: (body || "").length });
  if (status !== 207 && status !== 200) {
    warn("PROPFIND http", status, (result.stderr || body || "").slice(0, 300));
    throw new WebDavError(describeDavFailure(status, result.stderr || body), status);
  }

  const items = parsePropfindXml(body, collectionUrl(cfg, "/").replace(/\/$/, ""), listedPath);
  debug("listed", listedPath, items.length, "items");
  return items;
}

export interface DownloadResult {
  ok: boolean;
  status: number;
  bytes: number;
}

function safeDelete(virtPath: string): void {
  try {
    if (iina.file.exists(virtPath)) iina.file.delete(virtPath);
  } catch {
    // ignore cleanup errors
  }
}

export function parseDownloadMetrics(stdout: string): { status: number; bytes: number } {
  const trimmed = (stdout || "").trim();
  const idx = trimmed.lastIndexOf(":");
  if (idx < 0) return { status: 0, bytes: 0 };
  const status = parseInt(trimmed.slice(0, idx), 10);
  const bytes = parseInt(trimmed.slice(idx + 1), 10);
  return {
    status: isNaN(status) ? 0 : status,
    bytes: isNaN(bytes) ? 0 : bytes,
  };
}

export async function downloadFile(
  cfg: ConnectionConfig,
  path: string,
  password: string,
  destVirtPath: string,
): Promise<DownloadResult> {
  const { file, utils } = iina;
  const url = mediaUrl(cfg, path);
  const destPath = utils.resolvePath(destVirtPath);
  const args = [
    "-sS",
    "-g",
    "-L",
    "--connect-timeout",
    "15",
    "--max-time",
    "30",
    "--max-filesize",
    String(MAX_SUBTITLE_BYTES),
    "-o",
    destPath,
    "-w",
    "%{http_code}:%{size_download}",
    url,
  ];
  if (cfg.insecure) args.unshift("-k");

  let authVirtPath = "";
  if (cfg.username) {
    authVirtPath = `@tmp/webdav-auth-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.cfg`;
    file.write(authVirtPath, curlConfigUserLine(cfg.username, password));
    args.splice(args.length - 1, 0, "-K", utils.resolvePath(authVirtPath));
  }

  try {
    debug("GET", url);
    const result = await utils.exec("/usr/bin/curl", args);
    const { status, bytes } = parseDownloadMetrics(result.stdout || "");
    const ok = result.status === 0 && status >= 200 && status < 300 && bytes > 0 && file.exists(destVirtPath);
    if (!ok) {
      warn("download failed", { path, curl: result.status, http: status, bytes, err: (result.stderr || "").slice(0, 200) });
      safeDelete(destVirtPath);
      return { ok: false, status, bytes };
    }
    debug("GET ok", path, bytes, "bytes");
    return { ok: true, status, bytes };
  } catch (error) {
    warn("download error", path, String(error));
    safeDelete(destVirtPath);
    return { ok: false, status: 0, bytes: 0 };
  } finally {
    if (authVirtPath) safeDelete(authVirtPath);
  }
}

export async function collectMedia(
  cfg: ConnectionConfig,
  path: string,
  password: string,
  recursive: boolean,
): Promise<{ urls: string[]; truncated: boolean; dirSnapshots: Record<string, DirMediaSnapshot> }> {
  const urls: string[] = [];
  const dirSnapshots: Record<string, DirMediaSnapshot> = {};
  let snapshotCount = 0;
  let truncated = false;

  async function walk(dir: string, depth: number): Promise<void> {
    if (urls.length >= MAX_PLAYLIST_ITEMS) {
      truncated = true;
      return;
    }
    const items = await listDirectory(cfg, dir, password);
    if (snapshotCount < MAX_SNAPSHOT_DIRS) {
      dirSnapshots[dir] = snapshotDirectory(dir, items);
      snapshotCount += 1;
    }
    const files = items.filter((item) => !item.isDir && isMediaFile(item.name));
    const dirs = items.filter((item) => item.isDir);

    files.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" }));
    for (const fileItem of files) {
      if (urls.length >= MAX_PLAYLIST_ITEMS) {
        truncated = true;
        return;
      }
      urls.push(mediaUrl(cfg, fileItem.path));
    }

    if (!recursive || depth >= MAX_DIR_DEPTH) return;
    dirs.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" }));
    for (const dirItem of dirs) {
      if (urls.length >= MAX_PLAYLIST_ITEMS) {
        truncated = true;
        return;
      }
      await walk(dirItem.path, depth + 1);
    }
  }

  debug("collectMedia start", path, recursive ? "recursive" : "flat");
  await walk(normalizePath(path), 1);
  debug("collectMedia done", urls.length, truncated ? "truncated" : "ok");
  return { urls, truncated, dirSnapshots };
}

export { mediaUrl };
