"use strict";

// Local audio bridge for cloud hosts (Render / VPS) and Windows:
//   1. Loopback HTTP stream server (`http://127.0.0.1:<port>/stream/:id`,
//      `/file/:id`, and `/hls/:id` with progressive streaming + HTTP Range 206)
//      so Node handles TLS, cookies, redirects, YouTube streams, and SoundCloud
//      HLS while `ffmpeg` only reads from `127.0.0.1` or `file://`.
//   2. Progressive HLS fetcher (`init.mp4` + segment 0 starts playback in ~0.5s
//      while remaining segments prefetch concurrently into a seekable cache file
//      so filters like Nightcore / Bassboost / seek also work cleanly).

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

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });

// ---------------------------------------------------------------------------
// Loopback HTTP Stream & Range File Server (127.0.0.1 only)
// ---------------------------------------------------------------------------
const activeStreams = new Map();
const activeFiles = new Map();
const activeHls = new Map();
let streamServer = null;
let streamServerPort = null;
let streamServerPromise = null;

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

async function serveProgressiveHls(req, res, entry) {
  // Once all segments have finished downloading to disk, serve with full Range support
  if (entry.done && !entry.error && entry.filePath && fs.existsSync(entry.filePath)) {
    serveRangeFile(req, res, entry);
    return;
  }

  if (req.method === "HEAD") {
    res.writeHead(200, {
      "Content-Type": entry.contentType,
      "Accept-Ranges": "none",
      "Cache-Control": "no-store"
    });
    res.end();
    return;
  }

  res.writeHead(200, {
    "Content-Type": entry.contentType,
    "Accept-Ranges": "none",
    "Cache-Control": "no-store"
  });

  let closed = false;
  res.on("close", () => { closed = true; });
  res.on("error", () => { closed = true; });

  try {
    let nextChunkIdx = 0;
    while (!closed && !res.destroyed) {
      while (nextChunkIdx < entry.chunks.length && !closed && !res.destroyed) {
        const buf = entry.chunks[nextChunkIdx++];
        if (buf && buf.length > 0) {
          const ok = res.write(buf);
          if (!ok && !closed && !res.destroyed) {
            await new Promise((r) => res.once("drain", r));
          }
        }
      }
      if (entry.done) break;
      await new Promise((r) => entry.waiters.push(r));
    }
  } catch (_) {
  } finally {
    if (!res.destroyed) res.end();
  }
}

function ensureStreamServer() {
  if (streamServerPort) return Promise.resolve(streamServerPort);
  if (streamServerPromise) return streamServerPromise;

  streamServerPromise = new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      try {
        const u = new URL(req.url || "/", "http://127.0.0.1");

        const hlsMatch = u.pathname.match(/^\/hls\/([a-f0-9]+)$/i);
        if (hlsMatch) {
          const entry = activeHls.get(hlsMatch[1]);
          if (!entry) {
            res.writeHead(404);
            res.end("HLS stream expired");
            return;
          }
          serveProgressiveHls(req, res, entry);
          return;
        }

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
        if (entry.spoolDone && entry.spoolPath && fs.existsSync(entry.spoolPath)) {
          serveRangeFile(req, res, { filePath: entry.spoolPath, contentType: entry.contentType });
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
        entry.handler(req, res, () => {
          if (!entry.spoolDone) activeStreams.delete(match[1]);
        });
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

/**
 * Register a live audio stream handler served over http://127.0.0.1:<port>/stream/:id.
 */
async function registerStream(handler, options = {}) {
  const port = await ensureStreamServer();
  const id = crypto.randomBytes(10).toString("hex");
  const entry = {
    id,
    handler,
    contentType: options.contentType || "application/octet-stream",
    claimed: false,
    unclaimedTimer: null,
    spoolPath: null,
    spoolDone: false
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
  return { url: `http://127.0.0.1:${port}/stream/${id}`, entry };
}

/**
 * Serve an already-started child process (whose stdout was paused after
 * receiving `initialChunks`) cleanly to ffmpeg via loopback HTTP, while
 * spooling to a temp file so filters/seek can replay it cleanly.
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

  const spoolPath = path.join(TEMP_DIR, `pipe-${process.pid}-${++counter}.bin`);
  let spoolFd = null;
  let spoolBytes = 0;
  try {
    spoolFd = fs.openSync(spoolPath, "w");
  } catch (_) {
    spoolFd = null;
  }

  const writeSpool = (buf) => {
    if (spoolFd === null || !buf || !buf.length) return;
    if (spoolBytes + buf.length > MAX_BYTES) {
      try { fs.closeSync(spoolFd); } catch (_) { }
      spoolFd = null;
      try { fs.unlinkSync(spoolPath); } catch (_) { }
      return;
    }
    try {
      fs.writeSync(spoolFd, buf);
      spoolBytes += buf.length;
    } catch (_) { }
  };

  const { url, entry } = await registerStream((req, res, cleanup) => {
    res.writeHead(200, {
      "Content-Type": options.contentType || "application/octet-stream",
      "Accept-Ranges": "none",
      "Cache-Control": "no-store"
    });

    for (const buf of initialChunks) {
      if (buf && buf.length > 0) {
        writeSpool(buf);
        if (!res.destroyed) res.write(buf);
      }
    }

    const closeSpool = (ok) => {
      if (spoolFd !== null) {
        try { fs.closeSync(spoolFd); } catch (_) { }
        spoolFd = null;
        if (ok && spoolBytes > 0) {
          entry.spoolPath = spoolPath;
          entry.spoolDone = true;
          const keepTimer = setTimeout(() => activeStreams.delete(entry.id), 30 * 60 * 1000);
          if (typeof keepTimer.unref === "function") keepTimer.unref();
        } else {
          try { fs.unlinkSync(spoolPath); } catch (_) { }
          cleanup();
        }
      } else {
        cleanup();
      }
    };

    if (!childProc.stdout || childProc.stdout.destroyed || childProc.stdout.readableEnded) {
      res.end();
      closeSpool(true);
      killChild();
      return;
    }

    res.on("close", () => {
      if (!res.writableFinished) {
        closeSpool(false);
        killChild();
      }
    });
    res.on("error", () => {
      closeSpool(false);
      killChild();
    });

    childProc.stdout.on("data", (chunk) => {
      writeSpool(chunk);
      if (!res.destroyed) {
        const ok = res.write(chunk);
        if (!ok) childProc.stdout.pause();
      }
    });
    res.on("drain", () => {
      if (childProc.stdout && !childProc.stdout.destroyed) childProc.stdout.resume();
    });
    childProc.stdout.on("end", () => {
      closeSpool(true);
      if (!res.destroyed) res.end();
    });
    childProc.stdout.on("error", () => {
      closeSpool(false);
      if (!res.destroyed) res.end();
      killChild();
    });
    childProc.stdout.resume();
  }, {
    contentType: options.contentType || "application/octet-stream",
    onUnclaimed: () => {
      if (spoolFd !== null) {
        try { fs.closeSync(spoolFd); } catch (_) { }
        spoolFd = null;
        try { fs.unlinkSync(spoolPath); } catch (_) { }
      }
      killChild();
    }
  });

  return url;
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

  const { url } = await registerStream(async (req, res, cleanup) => {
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
    } finally {
      cancelReader();
      cleanup();
      if (!res.destroyed) res.end();
    }
  }, {
    contentType: options.contentType || "application/octet-stream",
    onUnclaimed: cancelReader
  });

  return url;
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
// File-cached / Progressive HLS & direct downloader (concurrent + retry)
// ---------------------------------------------------------------------------
function fetchBuffer(url, redirects = 0, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch (e) { reject(e); return; }
    const isHttps = target.protocol === "https:";
    const lib = isHttps ? https : http;
    const req = lib.get(target, {
      agent: isHttps ? httpsAgent : httpAgent,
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

async function fetchBufferWithRetry(url, retries = 3, timeoutMs = 15000) {
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fetchBuffer(url, 0, timeoutMs);
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 250 * attempt));
      }
    }
  }
  throw lastErr || new Error("download failed");
}

function cleanLines(text) {
  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

async function resolveHlsPlaylist(playlistUrl, depth = 0) {
  if (depth > 3) throw new Error("HLS playlist too deep");
  const text = (await fetchBufferWithRetry(playlistUrl, 3, 12000)).toString("utf8");
  const lines = cleanLines(text);

  if (lines.some((l) => l.startsWith("#EXT-X-STREAM-INF"))) {
    const i = lines.findIndex((l) => l.startsWith("#EXT-X-STREAM-INF"));
    const variant = lines.slice(i + 1).find((l) => !l.startsWith("#"));
    if (!variant) throw new Error("master playlist has no variant");
    return resolveHlsPlaylist(new URL(variant, playlistUrl).href, depth + 1);
  }

  if (lines.some((l) => /^#EXT-X-KEY:METHOD=(?!NONE)/i.test(l))) {
    throw new Error("encrypted HLS is not supported");
  }

  const segments = lines.filter((l) => !l.startsWith("#")).map((s) => new URL(s, playlistUrl).href);
  if (!segments.length) throw new Error("empty HLS playlist");

  const mapLine = lines.find((l) => l.startsWith("#EXT-X-MAP"));
  const mapUri = mapLine && (mapLine.match(/URI="([^"]+)"/) || [])[1];
  const initUrl = mapUri ? new URL(mapUri, playlistUrl).href : null;

  return { segments, initUrl };
}

/**
 * Progressive HLS streamer: fetches `init.mp4` + segment 0 immediately (~400ms)
 * and returns a loopback URL right away while fetching the rest concurrently
 * in the background and caching to disk for filter/seek replays.
 */
async function streamHlsProgressive(playlistUrl) {
  const { segments, initUrl } = await resolveHlsPlaylist(playlistUrl);
  const ext = initUrl ? ".m4a" : ".ts";
  const contentType = initUrl ? "audio/mp4" : "video/mp2t";
  const filePath = path.join(TEMP_DIR, "hls-" + process.pid + "-" + (++counter) + ext);

  // Fetch init + first segment in parallel before returning URL to ffmpeg
  const [initBuf, seg0] = await Promise.all([
    initUrl ? fetchBufferWithRetry(initUrl, 3, 12000) : Promise.resolve(null),
    fetchBufferWithRetry(segments[0], 3, 15000)
  ]);

  const port = await ensureStreamServer();
  const id = crypto.randomBytes(10).toString("hex");
  const entry = {
    id,
    filePath,
    contentType,
    chunks: [],
    done: false,
    error: null,
    waiters: []
  };

  const wakeWaiters = () => {
    while (entry.waiters.length > 0) {
      const fn = entry.waiters.shift();
      try { fn(); } catch (_) { }
    }
  };

  if (initBuf) entry.chunks.push(initBuf);
  entry.chunks.push(seg0);

  const ttlTimer = setTimeout(() => activeHls.delete(id), 30 * 60 * 1000);
  if (typeof ttlTimer.unref === "function") ttlTimer.unref();
  activeHls.set(id, entry);

  // Background worker downloads remaining segments concurrently and appends in order
  (async () => {
    const fd = fs.openSync(filePath, "w");
    try {
      if (initBuf) fs.writeSync(fd, initBuf);
      fs.writeSync(fd, seg0);

      if (segments.length > 1) {
        const remaining = segments.length - 1;
        const results = new Array(remaining);
        const CONCURRENCY = 8;
        let nextDownloadIdx = 0;
        let nextEmitIdx = 0;

        const flushInOrder = () => {
          while (nextEmitIdx < remaining && results[nextEmitIdx]) {
            const buf = results[nextEmitIdx];
            results[nextEmitIdx] = null; // allow GC after writing to file + stream
            fs.writeSync(fd, buf);
            entry.chunks.push(buf);
            nextEmitIdx++;
            wakeWaiters();
          }
        };

        async function worker() {
          while (true) {
            const i = nextDownloadIdx++;
            if (i >= remaining) break;
            const buf = await fetchBufferWithRetry(segments[i + 1], 3, 15000);
            results[i] = buf;
            flushInOrder();
          }
        }

        const workers = [];
        for (let w = 0; w < Math.min(CONCURRENCY, remaining); w++) {
          workers.push(worker());
        }
        await Promise.all(workers);
        flushInOrder();
      }
      entry.done = true;
      wakeWaiters();
    } catch (err) {
      entry.error = err;
      entry.done = true;
      wakeWaiters();
    } finally {
      try { fs.closeSync(fd); } catch (_) { }
      // Free in-memory chunks after active readers finish draining
      if (!entry.error && fs.existsSync(filePath)) {
        const gcTimer = setTimeout(() => { entry.chunks = []; }, 60000);
        if (typeof gcTimer.unref === "function") gcTimer.unref();
      }
    }
  })();

  console.log(`[local-audio] Progressive HLS ready (1/${segments.length} segments): http://127.0.0.1:${port}/hls/${id}`);
  return `http://127.0.0.1:${port}/hls/${id}`;
}

async function downloadHlsToPath(playlistUrl) {
  const { segments, initUrl } = await resolveHlsPlaylist(playlistUrl);
  const ext = initUrl ? ".m4a" : ".ts";
  const file = path.join(TEMP_DIR, "hls-" + process.pid + "-" + (++counter) + ext);

  const initPromise = initUrl
    ? fetchBufferWithRetry(initUrl, 3, 12000)
    : Promise.resolve(null);

  const segBuffers = new Array(segments.length);
  const CONCURRENCY = 10;
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= segments.length) break;
      segBuffers[idx] = await fetchBufferWithRetry(segments[idx], 3, 15000);
    }
  }

  const workers = [];
  for (let w = 0; w < Math.min(CONCURRENCY, segments.length); w++) workers.push(worker());
  const [initBuf] = await Promise.all([initPromise, ...workers]);

  const fd = fs.openSync(file, "w");
  try {
    if (initBuf) fs.writeSync(fd, initBuf);
    for (let i = 0; i < segBuffers.length; i++) {
      if (!segBuffers[i]) throw new Error(`missing HLS segment ${i}`);
      fs.writeSync(fd, segBuffers[i]);
    }
  } finally {
    fs.closeSync(fd);
  }
  return file;
}

function extensionFor(url, buffer) {
  const fromUrl = (url.split("?")[0].match(/\.[a-z0-9]{2,5}$/i) || [])[0];
  if (fromUrl && !/\.m3u8$/i.test(fromUrl)) return fromUrl.toLowerCase();
  if (buffer.length > 4 && buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) return ".mp3";
  if (buffer.length > 4 && buffer[0] === 0x66 && buffer[1] === 0x74 && buffer[2] === 0x79 && buffer[3] === 0x70) return ".m4a";
  return ".bin";
}

async function downloadRemoteAudio(remoteUrl) {
  if (typeof remoteUrl !== "string" || !/^https?:\/\//i.test(remoteUrl)) return remoteUrl;

  if (/\.m3u8(?:\?|$)/i.test(remoteUrl)) {
    return streamHlsProgressive(remoteUrl);
  }

  const buf = await fetchBufferWithRetry(remoteUrl, 3, 20000);
  const file = path.join(TEMP_DIR, "audio-" + process.pid + "-" + (++counter) + extensionFor(remoteUrl, buf));
  fs.writeFileSync(file, buf);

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
  if (!plugin || plugin.__localAudioPatched) return plugin;
  const original = plugin.getStreamURL.bind(plugin);
  plugin.getStreamURL = async function (song) {
    const remote = await original(song);
    try {
      cleanupOldFiles();
      if (typeof remote === "string" && /\.m3u8(?:\?|$)/i.test(remote)) {
        return await streamHlsProgressive(remote);
      }
      if (typeof remote === "string" && /^https?:\/\//i.test(remote)) {
        return await proxyRemoteAudioUrl(remote);
      }
      return remote;
    } catch (e) {
      console.warn("[local-audio] SoundCloud bridge failed, falling back:", e.message);
      try {
        if (typeof remote === "string" && /\.m3u8(?:\?|$)/i.test(remote)) {
          const file = await downloadHlsToPath(remote);
          return process.platform === "linux" ? pathToFileURL(file).href : await registerFileStream(file);
        }
      } catch (_) { }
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
  streamHlsProgressive,
  patchSoundCloudPlugin,
  TEMP_DIR
};
