"use strict";

// Local audio bridge for cloud hosts (Render / VPS) and Windows:
//   1. Loopback HTTP stream server (`http://127.0.0.1:<port>/stream/:id` and
//      `/file/:id` with full HTTP Range 206 support) so Node handles TLS,
//      cookies, redirects, YouTube/Innertube streams, and `yt-dlp -o -` pipes
//      while `ffmpeg` only reads from `127.0.0.1` or `file://`.
//   2. Fast concurrent file cache for SoundCloud fragmented HLS playlists
//      (`init.mp4` + `data*.m4s`) and direct audio files.

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const MAX_BYTES = 80 * 1024 * 1024;
const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "dule-audio-"));
let counter = 0;

// ---------------------------------------------------------------------------
// Loopback HTTP Stream & Range File Server (127.0.0.1 only)
// ---------------------------------------------------------------------------
const activeStreams = new Map();
const activeFiles = new Map();
let streamServer = null;
let streamServerPort = null;
let streamServerPromise = null;

function serveRangeFile(req, res, entry) {
  let stat;
  try {
    stat = fs.statSync(entry.filePath);
  } catch (_) {
    res.writeHead(404);
    res.end("File unavailable");
    return;
  }

  const total = stat.size;
  const contentType = entry.contentType || "application/octet-stream";
  const baseHeaders = {
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store"
  };

  if (req.method === "HEAD") {
    res.writeHead(200, { ...baseHeaders, "Content-Length": total });
    res.end();
    return;
  }

  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const m = String(rangeHeader).match(/^bytes=(\d*)-(\d*)$/i);
    if (!m) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return;
    }
    let start = m[1] ? parseInt(m[1], 10) : 0;
    let end = m[2] ? parseInt(m[2], 10) : total - 1;
    if (!m[1] && m[2]) {
      // Suffix range: bytes=-N
      const suffix = parseInt(m[2], 10);
      start = Math.max(0, total - suffix);
      end = total - 1;
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return;
    }
    end = Math.min(end, total - 1);
    const chunkLen = end - start + 1;
    res.writeHead(206, {
      ...baseHeaders,
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Content-Length": chunkLen
    });
    const rs = fs.createReadStream(entry.filePath, { start, end });
    rs.on("error", () => { if (!res.destroyed) res.destroy(); });
    res.on("close", () => { rs.destroy(); });
    rs.pipe(res);
    return;
  }

  res.writeHead(200, { ...baseHeaders, "Content-Length": total });
  const rs = fs.createReadStream(entry.filePath);
  rs.on("error", () => { if (!res.destroyed) res.destroy(); });
  res.on("close", () => { rs.destroy(); });
  rs.pipe(res);
}

function ensureStreamServer() {
  if (streamServerPort) return Promise.resolve(streamServerPort);
  if (streamServerPromise) return streamServerPromise;

  streamServerPromise = new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      try {
        const u = new URL(req.url || "/", "http://127.0.0.1");

        const fileMatch = u.pathname.match(/^\/file\/([a-f0-9]+)$/i);
        if (fileMatch) {
          const entry = activeFiles.get(fileMatch[1]);
          if (!entry) {
            res.writeHead(404);
            res.end("File expired");
            return;
          }
          serveRangeFile(req, res, entry);
          return;
        }

        const match = u.pathname.match(/^\/stream\/([a-f0-9]+)$/i);
        if (!match) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const entry = activeStreams.get(match[1]);
        if (!entry) {
          res.writeHead(404);
          res.end("Stream expired");
          return;
        }
        if (req.method === "HEAD") {
          res.writeHead(200, {
            "Content-Type": entry.contentType || "application/octet-stream",
            "Accept-Ranges": "none"
          });
          res.end();
          return;
        }
        if (entry.claimed) {
          res.writeHead(410);
          res.end("Stream already consumed");
          return;
        }
        entry.claimed = true;
        if (entry.unclaimedTimer) {
          clearTimeout(entry.unclaimedTimer);
          entry.unclaimedTimer = null;
        }
        activeStreams.delete(match[1]);
        entry.handler(req, res);
      } catch (err) {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    });

    srv.on("error", (err) => {
      streamServerPromise = null;
      reject(err);
    });

    srv.listen(0, "127.0.0.1", () => {
      streamServer = srv;
      const addr = srv.address();
      streamServerPort = addr && typeof addr === "object" ? addr.port : 0;
      if (typeof srv.unref === "function") srv.unref();
      console.log(`🎧 [local-audio] Loopback stream proxy listening on 127.0.0.1:${streamServerPort}`);
      resolve(streamServerPort);
    });
  });

  return streamServerPromise;
}

/**
 * Register a local file served over http://127.0.0.1:<port>/file/:id with full
 * HTTP Range (206) and reconnect support across Windows and Linux.
 */
async function registerFileStream(filePath, options = {}) {
  const port = await ensureStreamServer();
  const id = crypto.randomBytes(10).toString("hex");
  const ttl = Number(options.ttlMs) || 30 * 60 * 1000;
  const entry = {
    filePath,
    contentType: options.contentType || mimeForExtension(path.extname(filePath)),
    timer: null
  };

  entry.timer = setTimeout(() => {
    activeFiles.delete(id);
  }, ttl);
  if (typeof entry.timer.unref === "function") entry.timer.unref();

  activeFiles.set(id, entry);
  return `http://127.0.0.1:${port}/file/${id}`;
}

function mimeForExtension(ext) {
  switch (String(ext || "").toLowerCase()) {
    case ".mp3": return "audio/mpeg";
    case ".m4a":
    case ".mp4": return "audio/mp4";
    case ".webm": return "audio/webm";
    case ".ogg":
    case ".opus": return "audio/ogg";
    case ".wav": return "audio/wav";
    case ".ts": return "video/mp2t";
    default: return "application/octet-stream";
  }
}

/**
 * Register a one-shot live audio stream handler served over
 * http://127.0.0.1:<port>/stream/:id.
 */
async function registerStream(handler, options = {}) {
  const port = await ensureStreamServer();
  const id = crypto.randomBytes(10).toString("hex");
  const entry = {
    handler,
    contentType: options.contentType || "application/octet-stream",
    claimed: false,
    unclaimedTimer: null
  };

  const ttl = Number(options.unclaimedTimeoutMs) || 60000;
  entry.unclaimedTimer = setTimeout(() => {
    const cur = activeStreams.get(id);
    if (cur && !cur.claimed) {
      activeStreams.delete(id);
      if (typeof options.onUnclaimed === "function") {
        try { options.onUnclaimed(); } catch (_) { }
      }
    }
  }, ttl);
  if (typeof entry.unclaimedTimer.unref === "function") entry.unclaimedTimer.unref();

  activeStreams.set(id, entry);
  return `http://127.0.0.1:${port}/stream/${id}`;
}

/**
 * Serve an already-started child process (whose stdout was paused after
 * receiving `initialChunks`) cleanly to ffmpeg via loopback HTTP.
 */
async function registerChildStdoutStream(childProc, initialChunks, options = {}) {
  let finished = false;
  const killChild = () => {
    if (finished) return;
    finished = true;
    try {
      if (childProc && !childProc.killed) childProc.kill("SIGKILL");
    } catch (_) { }
  };

  return registerStream((req, res) => {
    res.writeHead(200, {
      "Content-Type": options.contentType || "application/octet-stream",
      "Accept-Ranges": "none",
      "Cache-Control": "no-store"
    });

    for (const buf of initialChunks) {
      if (buf && buf.length > 0 && !res.destroyed) {
        res.write(buf);
      }
    }

    if (!childProc.stdout || childProc.stdout.destroyed || childProc.stdout.readableEnded) {
      res.end();
      killChild();
      return;
    }

    res.on("close", () => {
      if (!res.writableFinished) killChild();
    });
    res.on("error", killChild);

    childProc.stdout.on("error", () => {
      if (!res.destroyed) res.end();
      killChild();
    });
    childProc.stdout.pipe(res);
    childProc.stdout.resume();
  }, {
    contentType: options.contentType || "application/octet-stream",
    onUnclaimed: killChild
  });
}

/**
 * Serve a Web ReadableStream reader (already verified with `firstChunk`)
 * over loopback HTTP with proper backpressure & cancellation.
 */
async function registerWebReaderStream(firstChunk, reader, options = {}) {
  let cancelled = false;
  const cancelReader = () => {
    if (cancelled) return;
    cancelled = true;
    try { reader.cancel().catch(() => { }); } catch (_) { }
  };

  return registerStream(async (req, res) => {
    res.writeHead(200, {
      "Content-Type": options.contentType || "application/octet-stream",
      "Accept-Ranges": "none",
      "Cache-Control": "no-store"
    });

    res.on("close", () => {
      if (!res.writableFinished) cancelReader();
    });
    res.on("error", cancelReader);

    try {
      if (firstChunk && firstChunk.length > 0 && !res.destroyed) {
        res.write(Buffer.from(firstChunk));
      }
      while (!cancelled && !res.destroyed) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length > 0 && !res.destroyed) {
          const ok = res.write(Buffer.from(value));
          if (!ok && !res.destroyed) {
            await new Promise((r) => res.once("drain", r));
          }
        }
      }
    } catch (_) {
      // Upstream closed or aborted
    } finally {
      cancelReader();
      if (!res.destroyed) res.end();
    }
  }, {
    contentType: options.contentType || "application/octet-stream",
    onUnclaimed: cancelReader
  });
}

/**
 * Verify a remote audio URL using Node's fetch (200/206 + first bytes),
 * then expose it through loopback HTTP so ffmpeg never opens external HTTPS.
 */
async function proxyRemoteAudioUrl(remoteUrl, extraHeaders = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(remoteUrl, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        ...extraHeaders
      }
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok || !res.body) {
    try { res.body?.cancel?.(); } catch (_) { }
    throw new Error(`HTTP ${res.status}`);
  }

  const reader = res.body.getReader();
  const firstTimer = setTimeout(() => {
    try { reader.cancel().catch(() => { }); } catch (_) { }
  }, timeoutMs);

  let first;
  try {
    first = await reader.read();
  } finally {
    clearTimeout(firstTimer);
  }

  if (first.done || !first.value || first.value.length === 0) {
    try { reader.cancel().catch(() => { }); } catch (_) { }
    throw new Error("Empty remote audio stream");
  }

  const contentType = res.headers.get("content-type") || "application/octet-stream";
  return registerWebReaderStream(first.value, reader, { contentType });
}

// ---------------------------------------------------------------------------
// File-cached HLS / direct downloader (concurrent + retry)
// ---------------------------------------------------------------------------
function fetchBuffer(url, redirects = 0, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch (e) { reject(e); return; }
    const lib = target.protocol === "https:" ? https : http;
    const req = lib.get(target, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" }
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, target).href;
        if (redirects >= 5) { reject(new Error("too many redirects")); return; }
        fetchBuffer(next, redirects + 1, timeoutMs).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error("HTTP " + res.statusCode));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) {
          req.destroy(new Error("download too large"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error("download timeout")));
  });
}

async function fetchBufferWithRetry(url, retries = 3, timeoutMs = 20000) {
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fetchBuffer(url, 0, timeoutMs);
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 300 * attempt));
      }
    }
  }
  throw lastErr || new Error("download failed");
}

function cleanLines(text) {
  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

async function downloadHlsToPath(playlistUrl, depth = 0) {
  if (depth > 3) throw new Error("HLS playlist too deep");
  console.log("[local-audio] downloading HLS:", new URL(playlistUrl).host);
  const text = (await fetchBufferWithRetry(playlistUrl, 3, 15000)).toString("utf8");
  const lines = cleanLines(text);

  // Master playlist: pick the first variant.
  if (lines.some((l) => l.startsWith("#EXT-X-STREAM-INF"))) {
    const i = lines.findIndex((l) => l.startsWith("#EXT-X-STREAM-INF"));
    const variant = lines.slice(i + 1).find((l) => !l.startsWith("#"));
    if (!variant) throw new Error("master playlist has no variant");
    return downloadHlsToPath(new URL(variant, playlistUrl).href, depth + 1);
  }

  if (lines.some((l) => /^#EXT-X-KEY:METHOD=(?!NONE)/i.test(l))) {
    throw new Error("encrypted HLS is not supported");
  }

  const segments = lines.filter((l) => !l.startsWith("#"));
  if (!segments.length) throw new Error("empty HLS playlist");

  // SoundCloud serves fragmented MP4 (init.mp4 + data000.m4s ...). The init
  // segment from EXT-X-MAP MUST be prepended or ffmpeg reports "Invalid data".
  const mapLine = lines.find((l) => l.startsWith("#EXT-X-MAP"));
  const mapUri = mapLine && (mapLine.match(/URI="([^"]+)"/) || [])[1];
  console.log("[local-audio] HLS segments:", segments.length, "init:", !!mapUri);

  const ext = mapUri ? ".m4a" : ".ts";
  const file = path.join(TEMP_DIR, "hls-" + process.pid + "-" + (++counter) + ext);

  const initPromise = mapUri
    ? fetchBufferWithRetry(new URL(mapUri, playlistUrl).href, 3, 15000)
    : Promise.resolve(null);

  const segBuffers = new Array(segments.length);
  const CONCURRENCY = 6;
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= segments.length) break;
      const segUrl = new URL(segments[idx], playlistUrl).href;
      segBuffers[idx] = await fetchBufferWithRetry(segUrl, 3, 20000);
    }
  }

  const workers = [];
  const workerCount = Math.min(CONCURRENCY, segments.length);
  for (let w = 0; w < workerCount; w++) workers.push(worker());

  const [initBuf] = await Promise.all([initPromise, ...workers]);

  const fd = fs.openSync(file, "w");
  let bytes = 0;
  try {
    if (initBuf) {
      bytes += initBuf.length;
      fs.writeSync(fd, initBuf);
    }
    for (let i = 0; i < segBuffers.length; i++) {
      const chunk = segBuffers[i];
      if (!chunk) throw new Error(`missing HLS segment ${i}`);
      bytes += chunk.length;
      fs.writeSync(fd, chunk);
    }
  } finally {
    fs.closeSync(fd);
  }
  console.log("[local-audio] HLS done:", bytes, "bytes");
  return file;
}

function extensionFor(url, buffer) {
  const fromUrl = (url.split("?")[0].match(/\.[a-z0-9]{2,5}$/i) || [])[0];
  if (fromUrl && !/\.m3u8$/i.test(fromUrl)) return fromUrl.toLowerCase();
  if (buffer.length > 4 && buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) return ".mp3";
  if (buffer.length > 4 && buffer[0] === 0x66 && buffer[1] === 0x74 && buffer[2] === 0x79 && buffer[3] === 0x70) return ".m4a";
  return ".bin";
}

/**
 * Download an HLS playlist or direct audio file to a local temp file and
 * return a DisTube-compatible URL:
 *   - Linux: `file://...` (zero-overhead local file read)
 *   - Windows/others: `http://127.0.0.1:<port>/file/:id` (Range-capable HTTP;
 *     avoids DisTube's `file:///C:/...` -> `/C:/...` Windows path bug)
 */
async function downloadRemoteAudio(remoteUrl) {
  if (typeof remoteUrl !== "string" || !/^https?:\/\//i.test(remoteUrl)) return remoteUrl;

  let file;
  if (/\.m3u8(?:\?|$)/i.test(remoteUrl)) {
    file = await downloadHlsToPath(remoteUrl);
  } else {
    const buf = await fetchBufferWithRetry(remoteUrl, 3, 25000);
    file = path.join(TEMP_DIR, "audio-" + process.pid + "-" + (++counter) + extensionFor(remoteUrl, buf));
    fs.writeFileSync(file, buf);
  }

  if (process.platform === "linux") {
    return pathToFileURL(file).href;
  }
  return registerFileStream(file);
}

function cleanupOldFiles(maxAgeMs = 6 * 60 * 60 * 1000) {
  const now = Date.now();
  try {
    for (const name of fs.readdirSync(TEMP_DIR)) {
      const full = path.join(TEMP_DIR, name);
      try { if (now - fs.statSync(full).mtimeMs > maxAgeMs) fs.unlinkSync(full); } catch (e) { }
    }
  } catch (e) { }
}

function patchSoundCloudPlugin(plugin) {
  // Always bridge SoundCloud streams through Node (HLS concurrent cache or
  // loopback HTTP) so ffmpeg never stalls on CDN TLS/HLS or dies on Render.
  if (!plugin || plugin.__localAudioPatched) return plugin;
  const original = plugin.getStreamURL.bind(plugin);
  plugin.getStreamURL = async function (song) {
    const remote = await original(song);
    try {
      cleanupOldFiles();
      const local = await downloadRemoteAudio(remote);
      if (local !== remote) {
        console.log("[local-audio] SoundCloud stream ready locally:", local.startsWith("http") ? "loopback-file" : path.basename(local));
      }
      return local;
    } catch (e) {
      console.warn("[local-audio] SoundCloud download failed, trying loopback proxy:", e.message);
      if (typeof remote === "string" && /^https?:\/\//i.test(remote) && !/\.m3u8(?:\?|$)/i.test(remote)) {
        try {
          return await proxyRemoteAudioUrl(remote);
        } catch (_) { }
      }
      return remote;
    }
  };
  plugin.__localAudioPatched = true;
  return plugin;
}

module.exports = {
  ensureStreamServer,
  registerStream,
  registerFileStream,
  registerChildStdoutStream,
  registerWebReaderStream,
  proxyRemoteAudioUrl,
  downloadRemoteAudio,
  patchSoundCloudPlugin,
  TEMP_DIR
};
