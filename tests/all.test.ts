import { EN, ZH, describeDavFailure, resolveLang, t } from "../src/i18n";
import { base64Encode } from "../src/base64";
import {
  connectionId,
  isUsableConnection,
  MAX_SAVED_CONNECTIONS,
  parseSavedConnections,
  removeSavedConnection,
  sanitize,
  serverLabel,
  snapshotConnection,
  upsertSavedConnection,
} from "../src/connections";
import { formatModified, formatSize, isHiddenName, isMediaFile, isPlaylistFile, isSubtitleFile, isVideoFile } from "../src/media";
import { parsePropfindXml } from "../src/parse-propfind";
import {
  basename,
  collectionUrl,
  encodePath,
  authenticatedStreamUrl,
  hrefToPath,
  mediaUrl,
  normalizePath,
  parentPath,
  parsePastedLocation,
  stripPlaybackWrapper,
  titleFromUrl,
  urlBelongsTo,
  urlToPath,
} from "../src/paths";
import {
  curlConfigUserLine,
  detectSubtitleLang,
  matchSubtitles,
  MAX_AUTO_SUBTITLES,
  parsePreferredLangs,
  snapshotDirectory,
  tempSubtitlePath,
} from "../src/subtitles";
import { downloadFile, parseDownloadMetrics } from "../src/webdav";
import type { ConnectionConfig, SavedConnection } from "../src/types";

let failed = 0;
let passed = 0;

function assert(cond: unknown, message: string): void {
  if (cond) {
    passed += 1;
    return;
  }
  failed += 1;
  console.error(`FAIL ${message}`);
}

function eq<T>(actual: T, expected: T, message: string): void {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  if (same) {
    passed += 1;
    return;
  }
  failed += 1;
  console.error(`FAIL ${message}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`);
}

eq(resolveLang([]), "en", "empty locales is english");
eq(resolveLang(["en"]), "en", "english");
eq(resolveLang(["ja", "zh-Hans"]), "en", "non-chinese first is english");
eq(resolveLang(["zh-Hans"]), "zh", "zh-Hans");
eq(resolveLang(["zh-Hant"]), "zh", "zh-Hant");
eq(resolveLang(["zh_CN"]), "zh", "zh_CN underscore");
eq(resolveLang(["zh"]), "zh", "zh");
eq(t("connect"), "Connect", "t defaults to english without IINA locale");
(Object.keys(EN) as (keyof typeof EN)[]).forEach((key) => {
  assert(typeof ZH[key] === "string" && ZH[key].length > 0, "zh has " + key);
});
eq(
  describeDavFailure(0, "curl: (28) Operation timed out after 30005 milliseconds with 0 bytes received"),
  EN.errTimeout,
  "listing timeout is not a connect error",
);
eq(
  describeDavFailure(0, "curl: (28) Connection timed out after 15001 milliseconds"),
  EN.errConnect,
  "connection timed out stays a connect error",
);
eq(describeDavFailure(0, "Failed to connect: Connection refused"), EN.errConnect, "connection refused");

eq(normalizePath(""), "/", "empty path");
eq(normalizePath("webdav"), "/webdav", "relative path");
eq(normalizePath("/webdav/"), "/webdav", "trim slash");
eq(normalizePath("//a///b/"), "/a/b", "collapse slashes");
eq(parentPath("/a/b/c"), "/a/b", "parent");
eq(parentPath("/a"), "/", "parent of top");
eq(encodePath("/电影/Dune.mkv"), "/%E7%94%B5%E5%BD%B1/Dune.mkv", "encode path");

const cfg: ConnectionConfig = {
  scheme: "https",
  host: "nas.local",
  port: "",
  path: "/webdav",
  username: "u",
  insecure: false,
};
eq(mediaUrl(cfg, "/webdav/a b.mkv"), "https://nas.local:443/webdav/a%20b.mkv", "media url");
eq(collectionUrl(cfg, "/webdav"), "https://nas.local:443/webdav/", "collection url");
assert(urlBelongsTo("https://nas.local:443/webdav/x.mkv", cfg), "url belongs with port");
assert(urlBelongsTo("https://nas.local/webdav/x.mkv", cfg), "url belongs without port");
eq(titleFromUrl("http://nas.local:5005/Sample%20Videos/01.%E6%A0%B7%E4%BE%8B.mp4"), "01.样例.mp4", "title from url");
eq(stripPlaybackWrapper("ffmpeg://http://u:p@nas.local:443/webdav/x.mkv"), "http://nas.local:443/webdav/x.mkv", "strip ffmpeg auth");
assert(urlBelongsTo("ffmpeg://https://u:p@nas.local:443/webdav/x.mkv", cfg), "url belongs ffmpeg");
eq(
  authenticatedStreamUrl("https://nas.local:443/webdav/x.mkv", cfg, "p@ss"),
  "https://u:p%40ss@nas.local:443/webdav/x.mkv",
  "authenticated stream url",
);
assert(isUsableConnection(cfg), "usable connection");
assert(!isUsableConnection(sanitize({ at: Date.now() } as Partial<ConnectionConfig>)), "hello payload is not usable");
eq(snapshotConnection(cfg).host, "nas.local", "snapshot host");

eq(connectionId(cfg), "https://u@nas.local:443", "connection id empty port");
eq(connectionId({ ...cfg, host: "NAS.Local", port: "443" }), "https://u@nas.local:443", "connection id casing and explicit port");
eq(connectionId({ ...cfg, scheme: "http" }), "http://u@nas.local:80", "connection id scheme");
eq(connectionId({ ...cfg, username: "v" }), "https://v@nas.local:443", "connection id username");

eq(serverLabel({ ...cfg, port: "5006" }), "https://u@nas.local:5006/webdav", "server label with user");
eq(
  serverLabel({ scheme: "http", host: "nas.local", port: "", path: "/", username: "", insecure: false }),
  "http://nas.local:80/",
  "server label anonymous root",
);

let savedList: SavedConnection[] = [];
savedList = upsertSavedConnection(savedList, cfg, 1000);
eq(savedList.length, 1, "first saved connection added");
eq(savedList[0].lastUsed, 1000, "lastUsed recorded");
savedList = upsertSavedConnection(savedList, { ...cfg, path: "/other" }, 2000);
eq(savedList.length, 1, "same identity updates instead of adding");
eq(savedList[0].path, "/other", "same identity path updated");
savedList = upsertSavedConnection(savedList, { ...cfg, username: "v" }, 3000);
eq(savedList.length, 2, "different username is a separate server");
eq(savedList[0].username, "v", "newest first");
savedList = upsertSavedConnection(savedList, cfg, 4000);
eq(savedList[0].username, "u", "reused server moves to front");
eq(savedList.length, 2, "reused server does not duplicate");

let many: SavedConnection[] = [];
for (let i = 0; i < 25; i++) {
  many = upsertSavedConnection(many, { ...cfg, username: `u${i}` }, i + 1);
}
eq(many.length, MAX_SAVED_CONNECTIONS, "saved connections capped");
eq(many[0].username, "u24", "newest saved first after cap");
eq(many[many.length - 1].username, "u5", "oldest saved evicted");

eq(removeSavedConnection(many, connectionId(many[many.length - 1])).length, 19, "remove matching saved connection");
eq(removeSavedConnection(many, "missing").length, 20, "remove unknown id keeps list");

eq(parseSavedConnections(""), [], "parse empty pref");
eq(parseSavedConnections("not json"), [], "parse invalid json");
eq(parseSavedConnections("{}"), [], "parse non-array");
eq(parseSavedConnections("[null,1,{\"host\":\"\"},{\"host\":\"  \"}]"), [], "parse junk entries");

const parsedDupes = parseSavedConnections(
  JSON.stringify([
    { ...cfg, path: "/old", lastUsed: 5 },
    { ...cfg, path: "/new", lastUsed: 9 },
  ]),
);
eq(parsedDupes.length, 1, "parse dedupes by identity");
eq(parsedDupes[0].path, "/new", "parse keeps newest duplicate");
eq(parsedDupes[0].lastUsed, 9, "parse keeps newest timestamp");

const parsedNoTime = parseSavedConnections(JSON.stringify([{ ...cfg, lastUsed: undefined }]));
eq(parsedNoTime.length, 1, "parse keeps entry without lastUsed");
eq(parsedNoTime[0].lastUsed, 0, "parse defaults missing lastUsed");
eq(parseSavedConnections(JSON.stringify([{ ...cfg, lastUsed: "soon" }]))[0].lastUsed, 0, "parse defaults invalid lastUsed");

eq(parseSavedConnections(JSON.stringify([{ host: "", lastUsed: 1 }])), [], "parse drops missing host");

const pasted = parsePastedLocation("https://192.168.1.10:5006/webdav/Movies");
eq(pasted, { scheme: "https", host: "192.168.1.10", port: "5006", path: "/webdav/Movies" }, "paste url");

const v6 = parsePastedLocation("http://[::1]:8080/dav");
eq(v6 && v6.host, "[::1]", "ipv6 host");

assert(isMediaFile("Dune.mkv"), "mkv is media");
assert(isMediaFile("track.FLAC"), "flac is media");
assert(!isMediaFile("notes.txt"), "txt is not media");
assert(isHiddenName(".DS_Store"), "hidden");
eq(formatSize(0), "0 B", "size 0");
eq(formatSize(1536), "1.50 KB", "size kb");
eq(formatSize(null), "—", "size null");
assert(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(formatModified("Mon, 18 Aug 2024 01:41:00 GMT")), "modified date");

eq(base64Encode(""), "", "b64 empty");
eq(base64Encode("f"), "Zg==", "b64 1");
eq(base64Encode("fo"), "Zm8=", "b64 2");
eq(base64Encode("foo"), "Zm9v", "b64 3");
eq(base64Encode("user:päss"), Buffer.from("user:päss", "utf8").toString("base64"), "b64 utf8");
eq(base64Encode("😀"), Buffer.from("😀", "utf8").toString("base64"), "b64 emoji");

const apache = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/webdav/</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>webdav</D:displayname>
        <D:resourcetype><D:collection/></D:resourcetype>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
  <D:response>
    <D:href>/webdav/Shows/</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>Shows</D:displayname>
        <D:resourcetype><D:collection/></D:resourcetype>
        <D:getlastmodified>Mon, 02 Nov 2024 13:10:00 GMT</D:getlastmodified>
      </D:prop>
    </D:propstat>
  </D:response>
  <D:response>
    <D:href>/webdav/Dune.mkv</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>Dune.mkv</D:displayname>
        <D:getcontentlength>123456</D:getcontentlength>
        <D:getlastmodified>Sun, 18 Aug 2024 01:41:00 GMT</D:getlastmodified>
        <D:resourcetype/>
      </D:prop>
    </D:propstat>
  </D:response>
  <D:response>
    <D:href>/webdav/.hidden.mkv</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>.hidden.mkv</D:displayname>
        <D:getcontentlength>1</D:getcontentlength>
        <D:resourcetype/>
      </D:prop>
    </D:propstat>
  </D:response>
</D:multistatus>`;

const listed = parsePropfindXml(apache, "https://nas.local", "/webdav");
eq(listed.length, 2, "skip self and hidden");
assert(listed[0].isDir && listed[0].name === "Shows", "dirs first");
assert(!listed[1].isDir && listed[1].name === "Dune.mkv", "file after dir");
eq(listed[1].size, 123456, "content length");

const nginx = `<?xml version="1.0" encoding="utf-8"?>
<multistatus xmlns="DAV:">
  <response>
    <href>/dav/%E7%94%B5%E5%BD%B1/foo.mp4</href>
    <propstat>
      <prop>
        <displayname><![CDATA[foo.mp4]]></displayname>
        <getcontentlength>42</getcontentlength>
        <resourcetype/>
      </prop>
    </propstat>
  </response>
</multistatus>`;
const decoded = parsePropfindXml(nginx, "https://nas.local", "/dav/电影");
eq(decoded.length, 1, "namespaced-less xml");
eq(decoded[0].name, "foo.mp4", "cdata name");
eq(decoded[0].path, "/dav/电影/foo.mp4", "decoded href path");

import { debug, describeConn, error as logError, recentLogs, warn } from "../src/debug";

eq(describeConn(null), "<none>", "describeConn null");
eq(
  describeConn({ scheme: "http", host: "example.com", port: "8080", path: "/dav", username: "user", insecure: true }),
  "http://user@example.com:8080/dav insecure",
  "describeConn full",
);

// Test logging and recentLogs memory buffer
debug("test debug message");
warn("test warning message");
logError("test error message");
assert(recentLogs.length >= 3, "recentLogs records entries");
assert(recentLogs.some((l) => l.includes("[d]") && l.includes("test debug message")), "debug logged");
assert(recentLogs.some((l) => l.includes("[w]") && l.includes("test warning message")), "warn logged");
assert(recentLogs.some((l) => l.includes("[e]") && l.includes("test error message")), "error logged");

// Test that file logging never calls file.read
let readCalled = false;
let handleCalled = false;
let writeCalled = false;
let seekToEndCalled = false;
let closeCalled = false;
let handleWrittenData = "";

(globalThis as unknown as { iina: unknown }).iina = {
  console: {
    log: () => {},
    warn: () => {},
    error: () => {},
  },
  file: {
    exists: () => true,
    read: () => {
      readCalled = true;
      return "LARGE_FILE_CONTENT";
    },
    write: () => {
      writeCalled = true;
    },
    handle: () => {
      handleCalled = true;
      return {
        seekToEnd: () => {
          seekToEndCalled = true;
        },
        offset: () => 500,
        write: (data: string) => {
          handleWrittenData = data;
        },
        close: () => {
          closeCalled = true;
        },
      };
    },
  },
};

debug("append via handle test");
assert(!readCalled, "file.read is NEVER called during append");
assert(handleCalled, "file.handle is called during append");
assert(seekToEndCalled, "handle.seekToEnd is called");
assert(closeCalled, "handle.close is called");
assert(handleWrittenData.includes("append via handle test"), "data written via handle");

// Clean up global mock
delete (globalThis as unknown as { iina?: unknown }).iina;

// Subtitle extension & classification tests
assert(isSubtitleFile("Dune.srt"), "srt is subtitle");
assert(isSubtitleFile("Dune.SRT"), "SRT is subtitle");
assert(isSubtitleFile("Dune.ass"), "ass is subtitle");
assert(isSubtitleFile("Dune.ASS"), "ASS is subtitle");
assert(isSubtitleFile("/Movies/沙丘.zh.srt"), "full path srt is subtitle");
assert(!isSubtitleFile("Dune.vtt"), "vtt not supported");
assert(!isSubtitleFile("Dune.sub"), "sub not supported");
assert(!isSubtitleFile("Dune.sup"), "sup not supported");
assert(!isSubtitleFile(".hidden.srt"), "hidden srt ignored");
assert(!isSubtitleFile(".srt"), "dot-only srt ignored");
assert(isVideoFile("Dune.mkv"), "mkv is video");
assert(!isVideoFile("OST.flac"), "flac is not video");
assert(isPlaylistFile("list.m3u"), "m3u is playlist");
assert(isPlaylistFile("stream.m3u8"), "m3u8 is playlist");
assert(!isPlaylistFile("Dune.mkv"), "mkv is not playlist");

// Path, basename, and relative/special PROPFIND href tests
eq(basename("/Movies/100% Pure.srt"), "100% Pure.srt", "basename handles literal percent");
eq(hrefToPath("Dune.zh.srt", "https://nas.local", "/webdav/Movies"), "/webdav/Movies/Dune.zh.srt", "relative href");
eq(hrefToPath("./Dune%20Part%201.ass", "https://nas.local", "/webdav/Movies"), "/webdav/Movies/Dune Part 1.ass", "dot-relative encoded href");
eq(hrefToPath("Dune.srt", "https://nas.local", "/webdav/foo%20bar"), "/webdav/foo%20bar/Dune.srt", "basePath not double-decoded");
eq(
  hrefToPath("https://nas.local:5006/webdav/%E7%94%B5%E5%BD%B1/Movie%20%231%20100%25.srt", "https://nas.local:5006", "/webdav/电影"),
  "/webdav/电影/Movie #1 100%.srt",
  "full url href with CJK, hash, percent",
);
eq(
  urlToPath("ffmpeg://https://u:p%40ss@nas.local:5006/webdav/%E6%B2%99%E4%B8%98/Dune%20%5B4K%5D.mkv?token=1"),
  "/webdav/沙丘/Dune [4K].mkv",
  "urlToPath strips auth, wrapper, query and decodes",
);

const relativePropfind = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>.</D:href>
    <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
  </D:response>
  <D:response>
    <D:href>Dune.mkv</D:href>
    <D:propstat><D:prop><D:getcontentlength>1000</D:getcontentlength><D:resourcetype/></D:prop></D:propstat>
  </D:response>
  <D:response>
    <D:href>./Dune.zh.srt</D:href>
    <D:propstat><D:prop><D:getcontentlength>200</D:getcontentlength><D:resourcetype/></D:prop></D:propstat>
  </D:response>
  <D:response>
    <D:href>./Dune.vtt</D:href>
    <D:propstat><D:prop><D:getcontentlength>150</D:getcontentlength><D:resourcetype/></D:prop></D:propstat>
  </D:response>
</D:multistatus>`;
const relItems = parsePropfindXml(relativePropfind, "https://nas.local", "/webdav/Movies");
eq(relItems.length, 3, "relative propfind skips dot self");
const relSnap = snapshotDirectory("/webdav/Movies", relItems);
eq(relSnap.subtitles, ["/webdav/Movies/Dune.zh.srt"], "snapshot keeps only srt/ass");
eq(relSnap.videos, ["/webdav/Movies/Dune.mkv"], "snapshot records videos");

// Subtitle language detection & preference parsing
eq(detectSubtitleLang("zh"), "zh", "lang zh");
eq(detectSubtitleLang("chs.default"), "zh", "lang chs");
eq(detectSubtitleLang("zh-Hans"), "zh", "lang zh-Hans");
eq(detectSubtitleLang("简体中文"), "zh", "lang chinese cjk");
eq(detectSubtitleLang("en.forced"), "en", "lang en");
eq(detectSubtitleLang("中国合伙人_BluRay.en"), "en", "right-to-left detects en over chinese movie title");
eq(detectSubtitleLang("中国合伙人_BluRay.简英"), "zh", "right-to-left detects zh suffix");
eq(detectSubtitleLang("ja"), "ja", "lang ja");
eq(parsePreferredLangs("eng,zho", "zh"), ["en", "zh"], "parsePreferredLangs respects slang order");
eq(parsePreferredLangs("", "zh"), ["zh"], "parsePreferredLangs falls back to plugin lang");

// Subtitle matching: exact, dot-suffix, delimiter-suffix, case-insensitivity, Unicode NFC/NFD
{
  const snap = {
    videos: ["/Movies/Dune.mkv"],
    subtitles: [
      "/Movies/Dune.en.srt",
      "/Movies/dune.SRT",
      "/Movies/Dune.zh.ass",
      "/Movies/Dune_chs.srt",
      "/Movies/Dune [TC].ass",
      "/Movies/Other.srt",
    ],
  };
  const zhMatches = matchSubtitles("/Movies/Dune.mkv", snap, ["zh"]);
  eq(
    zhMatches.map((m) => m.name),
    ["dune.SRT", "Dune.zh.ass", "Dune.en.srt", "Dune [TC].ass", "Dune_chs.srt"],
    "exact first, then dot-suffix zh before en, then delimiter-suffix",
  );
  eq(zhMatches[0].tier, 0, "exact match tier 0");
  eq(zhMatches[1].tier, 1, "dot suffix tier 1");
  eq(zhMatches[1].lang, "zh", "dot suffix lang zh");
  eq(zhMatches[2].lang, "en", "dot suffix lang en");
  eq(zhMatches[3].tier, 2, "bracket suffix tier 2");

  const enMatches = matchSubtitles("/Movies/Dune.mkv", snap, ["en"]);
  eq(enMatches[1].name, "Dune.en.srt", "english preference ranks en ahead of zh in same tier");
}

// Unicode NFD vs NFC normalization match
{
  const nfc = "/Movies/Café.mkv".normalize("NFC");
  const nfdSub = "/Movies/Café.zh.srt".normalize("NFD");
  const matches = matchSubtitles(nfc, { videos: [nfc], subtitles: [nfdSub] }, ["zh"]);
  eq(matches.length, 1, "NFC video matches NFD subtitle");
}

// Multi-episode directory safety: NEVER load another episode's subtitle
{
  const multiEp = {
    videos: [
      "/TV/Show.S01E01.mkv",
      "/TV/Show.S01E02.mkv",
      "/TV/Ep1.mkv",
      "/TV/Ep10.mkv",
      "/TV/Dune.mkv",
      "/TV/Dune 2.mkv",
      "/TV/Show.mkv",
      "/TV/Show.Special.mkv",
    ],
    subtitles: [
      "/TV/Show.S01E02.zh.srt",
      "/TV/Ep10.srt",
      "/TV/Dune 2.zh.srt",
      "/TV/Show.Special.ass",
    ],
  };
  eq(matchSubtitles("/TV/Show.S01E01.mkv", multiEp, ["zh"]), [], "S01E01 does not load S01E02 subtitle");
  eq(matchSubtitles("/TV/Ep1.mkv", multiEp, ["zh"]), [], "Ep1 does not match Ep10.srt");
  eq(matchSubtitles("/TV/Dune.mkv", multiEp, ["zh"]), [], "Dune does not steal Dune 2.zh.srt");
  eq(matchSubtitles("/TV/Show.mkv", multiEp, ["zh"]), [], "Show does not steal Show.Special.ass");
  eq(matchSubtitles("/TV/Show.S01E02.mkv", multiEp, ["zh"]).map((m) => m.name), ["Show.S01E02.zh.srt"], "S01E02 loads its own subtitle");
  eq(matchSubtitles("/TV/Dune 2.mkv", multiEp, ["zh"]).map((m) => m.name), ["Dune 2.zh.srt"], "Dune 2 loads its own subtitle");
}

// Sequel number rejected in Tier 2 even if sequel video is absent
{
  const snap = {
    videos: ["/Movies/Dune.mkv", "/Movies/Other.mkv"],
    subtitles: ["/Movies/Dune 2.srt", "/Movies/Dune - 02.ass", "/Movies/Dune Part 2.srt"],
  };
  eq(matchSubtitles("/Movies/Dune.mkv", snap, ["zh"]), [], "numeric/part suffix rejected in multi-video dir");
}

// Single-video directory fallback when release names differ
{
  const singleMovie = {
    videos: ["/Movies/Dune (2021)/Dune.2021.2160p.REMUX.mkv"],
    subtitles: [
      "/Movies/Dune (2021)/Dune.2021.WEB-DL.en.srt",
      "/Movies/Dune (2021)/Dune.2021.WEB-DL.chs.ass",
    ],
  };
  const fallback = matchSubtitles("/Movies/Dune (2021)/Dune.2021.2160p.REMUX.mkv", singleMovie, ["zh"]);
  eq(
    fallback.map((m) => m.name),
    ["Dune.2021.WEB-DL.chs.ass", "Dune.2021.WEB-DL.en.srt"],
    "single-video directory falls back to differently-named subtitles ranked by lang",
  );
  eq(fallback[0].tier, 3, "fallback uses tier 3");
}

// Anime bracketed filenames in multi-episode dir
{
  const anime = {
    videos: [
      "/Anime/[VCB-Studio] Frieren [01][1080p].mkv",
      "/Anime/[VCB-Studio] Frieren [02][1080p].mkv",
    ],
    subtitles: [
      "/Anime/[VCB-Studio] Frieren [01][1080p].sc.ass",
      "/Anime/[VCB-Studio] Frieren [01][1080p].tc.ass",
      "/Anime/[VCB-Studio] Frieren [02][1080p].sc.ass",
    ],
  };
  eq(
    matchSubtitles("/Anime/[VCB-Studio] Frieren [01][1080p].mkv", anime, ["zh"]).map((m) => m.name),
    ["[VCB-Studio] Frieren [01][1080p].sc.ass", "[VCB-Studio] Frieren [01][1080p].tc.ass"],
    "anime episode 01 loads only episode 01 subtitles",
  );
}

// Cap at MAX_AUTO_SUBTITLES
{
  const manySubs = Array.from({ length: 12 }, (_, i) => `/Movies/Film.lang${i}.srt`);
  const capped = matchSubtitles("/Movies/Film.mkv", { videos: ["/Movies/Film.mkv"], subtitles: manySubs });
  eq(capped.length, MAX_AUTO_SUBTITLES, "matched subtitles capped at MAX_AUTO_SUBTITLES");
}

// Temp subtitle path and curl auth config helpers
{
  const p1 = tempSubtitlePath(3, 0, "../weird:name/沙丘?.ASS");
  assert(p1.startsWith("@tmp/webdav-sub-3-0-"), "temp sub prefix");
  assert(p1.endsWith(".ass"), "temp sub preserves ass extension");
  assert(!p1.includes(".."), "temp sub strips traversal");
  const line = curlConfigUserLine("alice", 'p"a\\ss\n123');
  eq(line, 'user = "alice:p\\"a\\\\ss123"\n', "curl config escapes quotes/backslashes and strips newlines");
  eq(parseDownloadMetrics("200:4096\n"), { status: 200, bytes: 4096 }, "parseDownloadMetrics ok");
  eq(parseDownloadMetrics("404:0"), { status: 404, bytes: 0 }, "parseDownloadMetrics 404");
  eq(parseDownloadMetrics("invalid"), { status: 0, bytes: 0 }, "parseDownloadMetrics invalid");
}

async function runAsyncTests(): Promise<void> {
  const virtualFs = new Map<string, string>();
  const execCalls: Array<{ bin: string; args: string[] }> = [];
  let nextExecResult = { status: 0, stdout: "200:128", stderr: "" };
  let createDestOnExec = true;

  (globalThis as unknown as { iina: unknown }).iina = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    file: {
      exists: (p: string) => virtualFs.has(p),
      write: (p: string, content: string) => {
        virtualFs.set(p, content);
      },
      delete: (p: string) => {
        virtualFs.delete(p);
      },
    },
    utils: {
      resolvePath: (p: string) => `/resolved/${p}`,
      exec: async (bin: string, args: string[]) => {
        execCalls.push({ bin, args });
        const oIdx = args.indexOf("-o");
        if (createDestOnExec && oIdx >= 0 && args[oIdx + 1]) {
          const virt = args[oIdx + 1].replace(/^\/resolved\//, "");
          virtualFs.set(virt, "SUBTITLE_BYTES");
        }
        return nextExecResult;
      },
    },
  };

  // Successful authenticated download with insecure TLS and CJK/special chars
  const authCfg: ConnectionConfig = {
    scheme: "https",
    host: "nas.local",
    port: "5006",
    path: "/webdav",
    username: "alice",
    insecure: true,
  };
  const dest1 = "@tmp/webdav-sub-1-0-test.srt";
  const res1 = await downloadFile(authCfg, "/webdav/电影/Movie #1 [4K].zh.srt", 's"ec\\ret', dest1);
  eq(res1, { ok: true, status: 200, bytes: 128 }, "downloadFile succeeds on HTTP 200");
  assert(virtualFs.has(dest1), "downloaded subtitle retained on disk");
  eq(execCalls.length, 1, "one curl call made");
  const args1 = execCalls[0].args;
  assert(args1.includes("-k"), "insecure flag passed");
  assert(args1.includes("-L"), "follow redirects flag passed");
  assert(args1.includes("-g"), "globoff flag passed");
  assert(args1.includes("-K"), "auth config passed via -K");
  assert(
    args1[args1.length - 1] === "https://nas.local:5006/webdav/%E7%94%B5%E5%BD%B1/Movie%20%231%20%5B4K%5D.zh.srt",
    "subtitle URL properly percent-encoded",
  );
  // Ensure temp auth config was deleted after download
  assert(
    Array.from(virtualFs.keys()).every((k) => !k.includes("webdav-auth-")),
    "temp auth config cleaned up after success",
  );

  // Failed HTTP 404 download cleans up both dest and auth config
  nextExecResult = { status: 0, stdout: "404:20", stderr: "" };
  const dest2 = "@tmp/webdav-sub-2-0-missing.srt";
  const res2 = await downloadFile(authCfg, "/webdav/missing.srt", "pw", dest2);
  eq(res2, { ok: false, status: 404, bytes: 20 }, "downloadFile fails on HTTP 404");
  assert(!virtualFs.has(dest2), "failed subtitle dest deleted");
  assert(
    Array.from(virtualFs.keys()).every((k) => !k.includes("webdav-auth-")),
    "temp auth config cleaned up after failure",
  );

  // Anonymous download does not create auth config
  nextExecResult = { status: 0, stdout: "200:64", stderr: "" };
  const anonCfg: ConnectionConfig = { ...authCfg, username: "", insecure: false };
  const dest3 = "@tmp/webdav-sub-3-0-anon.ass";
  const res3 = await downloadFile(anonCfg, "/webdav/anon.ass", "", dest3);
  eq(res3, { ok: true, status: 200, bytes: 64 }, "anonymous downloadFile succeeds");
  const args3 = execCalls[2].args;
  assert(!args3.includes("-K"), "no -K for anonymous connection");
  assert(!args3.includes("-k"), "no -k when insecure is false");

  delete (globalThis as unknown as { iina?: unknown }).iina;
}

runAsyncTests()
  .then(() => {
    console.log(`${passed} passed, ${failed} failed`);
    if (failed) process.exit(1);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
