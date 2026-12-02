"use strict";

// Multi-engine YouTube search & audio streaming resolver.
// Never hands raw googlevideo.com URLs directly to ffmpeg (which triggers
// HTTP 403 / TLS errors / static-ffmpeg SIGSEGV on cloud hosts like Render).
// Instead, audio is streamed through Node's local loopback HTTP proxy:
//   Engine 1: yt-dlp binary piped directly (`-o -`) with Deno/Node JS runtime
//   Engine 2: youtubei.js (Innertube multi-client)
//   Engine 3: Piped / Invidious API mirrors (if configured or reachable)
//   Engine 4: Automatic SoundCloud fallback by track title (optional)

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { pathToFileURL } = require("url");
const {
  registerChildStdoutStream,
  registerWebReaderStream,
  registerFileStream,
  proxyRemoteAudioUrl,
  TEMP_DIR
} = require("./local-audio");

let ytFileCounter = 0;

function extractVideoId(inputUrl) {
  if (!inputUrl || typeof inputUrl !== "string") return null;
  const trimmed = inputUrl.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;
  try {
    const u = new URL(trimmed);
    const host = u.hostname.replace(/^www\./, "").toLowerCase();
    if (host === "youtu.be") {
      const seg = u.pathname.split("/").filter(Boolean)[0];
      return seg && /^[A-Za-z0-9_-]{11}$/.test(seg) ? seg : null;
    }
    if (host.endsWith("youtube.com") || host.endsWith("youtube-nocookie.com")) {
      const v = u.searchParams.get("v");
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      const m = u.pathname.match(/^\/(?:shorts|live|embed|v)\/([A-Za-z0-9_-]{11})/);
      if (m) return m[1];
    }
  } catch (_) { }
  return null;
}

function getYtDlpBinaryPath() {
  try {
    const ytDir = path.join(path.dirname(require.resolve("@distube/yt-dlp")), "..", "bin");
    const ytBin = path.join(ytDir, process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
    if (fs.existsSync(ytBin)) return ytBin;
  } catch (_) { }
  return process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
}

function detectMimeFromChunks(chunks) {
  const head = Buffer.concat(chunks, Math.min(16, chunks.reduce((n, b) => n + b.length, 0)));
  if (head.length >= 4) {
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return "audio/webm";
    if (head[0] === 0x4f && head[1] === 0x67 && head[2] === 0x67 && head[3] === 0x53) return "audio/ogg";
    if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return "audio/mpeg";
  }
  if (head.length >= 8 && head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) {
    return "audio/mp4";
  }
  return "application/octet-stream";
}

function buildYtDlpBaseArgs({ cookiesFile, clientName, format, outputTarget }) {
  const args = [
    "--no-warnings",
    "--quiet",
    "--no-playlist",
    "--format", format || "ba[ext=webm]/ba[acodec=opus]/ba[vcodec=none]/ba/ba*",
    "-o", outputTarget
  ];

  if (globalThis.__ytdlpSupportsJsRuntimes) {
    const runtimes = [];
    if (process.platform !== "win32" && fs.existsSync("/usr/local/bin/deno")) {
      runtimes.push("deno:/usr/local/bin/deno");
    }
    runtimes.push(`node:${process.execPath}`);
    for (const rt of runtimes) {
      args.push("--js-runtimes", rt);
    }
  }
  if (globalThis.__ytdlpSupportsRemoteComponents) {
    args.push("--remote-components", "ejs:github");
  }
  if (cookiesFile) {
    args.push("--cookies", cookiesFile);
  }
  if (process.env.YTDLP_PROXY) {
    args.push("--proxy", process.env.YTDLP_PROXY);
  }
  if (clientName && clientName !== "default") {
    args.push("--extractor-args", `youtube:player_client=${clientName}`);
  }
  return args;
}

// ---------------------------------------------------------------------------
// Engine 1: yt-dlp direct pipe (`-o -`) via loopback HTTP
// ---------------------------------------------------------------------------
function runYtDlpPipeOnce(ytBin, videoUrl, { cookiesFile, clientName, timeoutMs = 25000 }) {
  return new Promise((resolve, reject) => {
    const args = buildYtDlpBaseArgs({
      cookiesFile,
      clientName,
      format: "ba[ext=webm]/ba[acodec=opus]/ba[vcodec=none]/ba/ba*",
      outputTarget: "-"
    });
    args.push(videoUrl);

    const proc = spawn(ytBin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });

    const initialChunks = [];
    let totalBytes = 0;
    let stderrText = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill("SIGKILL"); } catch (_) { }
      reject(new Error(`yt-dlp pipe timeout (${clientName || "default"})`));
    }, timeoutMs);

    const fail = (errMsg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (!proc.killed) proc.kill("SIGKILL"); } catch (_) { }
      reject(new Error(errMsg));
    };

    const succeed = async () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.stdout.removeListener("data", onData);
      proc.stdout.removeListener("end", onEnd);
      proc.removeListener("close", onClose);
      proc.removeListener("error", onErr);
      try { proc.stdout.pause(); } catch (_) { }
      try {
        const contentType = detectMimeFromChunks(initialChunks);
        const localUrl = await registerChildStdoutStream(proc, initialChunks, { contentType });
        resolve(localUrl);
      } catch (e) {
        try { proc.kill("SIGKILL"); } catch (_) { }
        reject(e);
      }
    };

    const onData = (chunk) => {
      if (settled) return;
      if (chunk && chunk.length > 0) {
        initialChunks.push(chunk);
        totalBytes += chunk.length;
        if (totalBytes >= 8192) {
          succeed();
        }
      }
    };

    const onEnd = () => {
      if (settled) return;
      if (totalBytes > 0) {
        succeed();
      } else {
        fail(stderrText.trim().slice(0, 300) || "yt-dlp produced 0 bytes");
      }
    };

    const onClose = (code) => {
      if (settled) return;
      if (code === 0 && totalBytes > 0) {
        succeed();
      } else {
        fail(stderrText.trim().slice(0, 300) || `yt-dlp exited with code ${code}`);
      }
    };

    const onErr = (err) => fail(err?.message || "yt-dlp spawn error");

    proc.stderr.on("data", (d) => {
      if (stderrText.length < 1500) stderrText += d.toString();
    });
    proc.stdout.on("data", onData);
    proc.stdout.on("end", onEnd);
    proc.on("close", onClose);
    proc.on("error", onErr);
  });
}

function buildPipeStrategies(cookiesFile) {
  const rawClients = String(
    process.env.YTDLP_FALLBACK_CLIENTS || "default,tv,mweb,android_vr,web_safari,ios"
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  // Always prefer native default (WebM/Opus with JS runtime) before mweb/ios
  const normalized = [];
  if (!rawClients.includes("default")) normalized.push("default");
  for (const c of rawClients) {
    if (!normalized.includes(c)) normalized.push(c);
  }

  const strategies = [];
  if (cookiesFile) {
    strategies.push({ cookiesFile, clientName: null });
    strategies.push({ cookiesFile, clientName: "tv" });
  }
  for (const c of normalized) {
    strategies.push({
      cookiesFile: null,
      clientName: c === "default" ? null : c
    });
  }
  return strategies;
}

function hasCookiesConfigured() {
  try {
    const extra = typeof globalThis.__ytdlpExtraFlags === "function" ? globalThis.__ytdlpExtraFlags() : null;
    if (extra && (extra.cookies || extra.cookiesFromBrowser)) return true;
  } catch (_) { }
  return false;
}

function isBotCheckCooldownActive() {
  return !hasCookiesConfigured() && Boolean(globalThis.__ytBotBlockedUntil && Date.now() < globalThis.__ytBotBlockedUntil);
}

async function tryYtDlpPipe(videoUrl) {
  const ytBin = getYtDlpBinaryPath();
  const extra = (typeof globalThis.__ytdlpExtraFlags === "function" ? globalThis.__ytdlpExtraFlags() : {}) || {};
  const cookiesFile = extra.cookies || null;

  if (!cookiesFile && globalThis.__ytBotBlockedUntil && Date.now() < globalThis.__ytBotBlockedUntil) {
    throw new Error("YouTube bot-check cooldown active");
  }

  const strategies = buildPipeStrategies(cookiesFile);
  const onCloud = process.env.RENDER === "true" || !!process.env.RENDER_EXTERNAL_URL;

  let lastErr = null;
  let unauthBotChecks = 0;
  for (const st of strategies) {
    try {
      const localUrl = await runYtDlpPipeOnce(ytBin, videoUrl, st);
      console.log(`✅ [youtube-engine] yt-dlp pipe (${st.clientName || "default"}, cookies=${!!st.cookiesFile}) streaming`);
      return localUrl;
    } catch (err) {
      lastErr = err;
      if (!st.cookiesFile && /sign in to confirm|not a bot|please sign in/i.test(String(err?.message || ""))) {
        unauthBotChecks++;
        if (onCloud || unauthBotChecks >= 2) {
          globalThis.__ytBotBlockedUntil = Date.now() + 30 * 60 * 1000;
          break;
        }
      }
    }
  }
  throw lastErr || new Error("yt-dlp pipe failed");
}

/**
 * Fallback helper: download a YouTube track to a temp file and return a
 * seekable URL (/file/:id on Windows, file:// on Linux). Useful if a video
 * only offers non-faststart MP4/M4A that fails when piped linearly.
 */
async function downloadYouTubeToLocalFile(videoUrl) {
  const ytBin = getYtDlpBinaryPath();
  const extra = (typeof globalThis.__ytdlpExtraFlags === "function" ? globalThis.__ytdlpExtraFlags() : {}) || {};
  const cookiesFile = extra.cookies || null;
  const strategies = buildPipeStrategies(cookiesFile);

  let lastErr = null;
  for (const st of strategies.slice(0, 3)) {
    const outTpl = path.join(TEMP_DIR, `yt-${process.pid}-${++ytFileCounter}.%(ext)s`);
    try {
      const downloadedPath = await new Promise((resolve, reject) => {
        const args = buildYtDlpBaseArgs({
          cookiesFile: st.cookiesFile,
          clientName: st.clientName,
          format: "ba[ext=webm]/ba[ext=m4a]/ba/ba*",
          outputTarget: outTpl
        });
        args.push("--print", "after_move:filepath", videoUrl);

        const proc = spawn(ytBin, args, {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true
        });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          try { proc.kill("SIGKILL"); } catch (_) { }
          reject(new Error("yt-dlp file download timeout"));
        }, 60000);

        proc.stdout.on("data", (d) => { stdout += d.toString(); });
        proc.stderr.on("data", (d) => { if (stderr.length < 1000) stderr += d.toString(); });
        proc.on("error", (err) => { clearTimeout(timer); reject(err); });
        proc.on("close", (code) => {
          clearTimeout(timer);
          const filePath = stdout.trim().split(/\r?\n/).pop();
          if (code === 0 && filePath && fs.existsSync(filePath)) {
            resolve(filePath);
          } else {
            reject(new Error(stderr.trim().slice(0, 250) || `yt-dlp exit ${code}`));
          }
        });
      });

      if (process.platform === "linux") {
        return pathToFileURL(downloadedPath).href;
      }
      return await registerFileStream(downloadedPath);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("yt-dlp local download failed");
}

// ---------------------------------------------------------------------------
// Engine 2: youtubei.js (Innertube)
// ---------------------------------------------------------------------------
let _ytjsModulePromise = null;
let _innertubePromise = null;
let _searchInnertubePromise = null;
let _shimConfigured = false;

async function loadYoutubeiModule() {
  if (_ytjsModulePromise) return _ytjsModulePromise;
  _ytjsModulePromise = (async () => {
    try {
      const mod = await import("youtubei.js");
      if (!_shimConfigured && mod.Platform && mod.Platform.shim) {
        mod.Platform.shim.eval = async (data, env) => {
          const output = String(data?.output || "");
          if (env && (env.n || env.sig) && /\bexportedVars\b/.test(output)) {
            const properties = [];
            if (env.n) properties.push(`n: exportedVars.nFunction(${JSON.stringify(String(env.n))})`);
            if (env.sig) properties.push(`sig: exportedVars.sigFunction(${JSON.stringify(String(env.sig))})`);
            if (properties.length > 0) {
              return new Function(`${output}\n;\nreturn { ${properties.join(", ")} }`)();
            }
          }
          return new Function(output)();
        };
        _shimConfigured = true;
      }
      return mod;
    } catch (err) {
      return null;
    }
  })();
  return _ytjsModulePromise;
}

async function getInnertubeSearchClient() {
  if (_searchInnertubePromise) return _searchInnertubePromise;
  _searchInnertubePromise = (async () => {
    const mod = await loadYoutubeiModule();
    if (!mod || !mod.Innertube) return null;
    try {
      const yt = await mod.Innertube.create({
        generate_session_locally: true,
        retrieve_player: false
      });
      return { yt, mod };
    } catch (err) {
      _searchInnertubePromise = null;
      return null;
    }
  })();
  return _searchInnertubePromise;
}

async function getInnertubeClient() {
  if (_innertubePromise) return _innertubePromise;
  _innertubePromise = (async () => {
    const mod = await loadYoutubeiModule();
    if (!mod || !mod.Innertube) return null;
    try {
      const yt = await mod.Innertube.create({
        generate_session_locally: true,
        retrieve_player: true
      });
      return { yt, mod };
    } catch (err) {
      _innertubePromise = null;
      return null;
    }
  })();
  return _innertubePromise;
}

async function searchWithYoutubei(query, limit = 5) {
  const ctx = await getInnertubeSearchClient();
  if (!ctx) return [];
  try {
    const res = await ctx.yt.search(query, { type: "video" });
    const list = Array.isArray(res?.videos)
      ? res.videos
      : (Array.isArray(res?.results) ? res.results : []);
    const out = [];
    for (const item of list) {
      const id = item?.id || item?.video_id;
      if (!id) continue;
      const title =
        (typeof item.title === "string" ? item.title : item.title?.text) ||
        item.headline ||
        id;
      const dur = Number(item.duration?.seconds) || 0;
      out.push({
        id,
        name: String(title),
        url: `https://www.youtube.com/watch?v=${id}`,
        duration: dur
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch (_) {
    return [];
  }
}

async function resolveYouTubeMetadataFallback(videoId) {
  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;

  // 1. youtubei.js lightweight metadata (no player JS download)
  try {
    const ctx = await getInnertubeSearchClient();
    if (ctx) {
      const info = await ctx.yt.getBasicInfo(videoId);
      const basic = info?.basic_info;
      if (basic?.title) {
        return {
          title: String(basic.title),
          duration: Number(basic.duration) || 0,
          thumbnail: basic.thumbnail?.[0]?.url || undefined,
          author: basic.author || undefined
        };
      }
    }
  } catch (_) { }

  // 2. YouTube oEmbed API (fast, never bot-checked)
  try {
    const data = await fetchJsonWithTimeout(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`,
      3500
    );
    if (data?.title) {
      return {
        title: String(data.title),
        duration: 0,
        thumbnail: data.thumbnail_url || undefined,
        author: data.author_name || undefined
      };
    }
  } catch (_) { }

  return null;
}

async function tryYoutubeiStream(videoId) {
  const ctx = await getInnertubeClient();
  if (!ctx) throw new Error("youtubei.js unavailable");
  const { yt } = ctx;
  const clients = ["ANDROID_VR", "TV", "IOS", "TV_EMBEDDED", "ANDROID", "WEB"];

  let lastErr = null;
  for (const clientName of clients) {
    try {
      const info = await yt.getBasicInfo(videoId, { client: clientName });
      const status = info?.playability_status?.status;
      if (status && status !== "OK") {
        throw new Error(`playability=${status} (${info?.playability_status?.reason || "blocked"})`);
      }

      const webStream = await info.download({
        type: "audio",
        quality: "best",
        format: "any",
        client: clientName
      });
      if (!webStream || typeof webStream.getReader !== "function") {
        throw new Error("no downloadable audio stream");
      }

      const reader = webStream.getReader();
      const first = await Promise.race([
        reader.read(),
        new Promise((_, rej) => setTimeout(() => rej(new Error("youtubei read timeout")), 6000))
      ]);
      if (!first || first.done || !first.value || first.value.length === 0) {
        try { reader.cancel().catch(() => { }); } catch (_) { }
        throw new Error("empty stream from youtubei");
      }

      const localUrl = await registerWebReaderStream(first.value, reader, {
        contentType: "application/octet-stream"
      });
      console.log(`✅ [youtube-engine] youtubei.js (${clientName}) streaming ${videoId}`);
      return localUrl;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("youtubei.js failed");
}

// ---------------------------------------------------------------------------
// Engine 3: Piped / Invidious API fallback
// ---------------------------------------------------------------------------
function getPipedInstances() {
  const raw = process.env.PIPED_INSTANCES || "https://pipedapi.kavin.rocks";
  return raw.split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
}

function getInvidiousInstances() {
  const raw = process.env.INVIDIOUS_INSTANCES || "";
  return raw.split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
}

async function fetchJsonWithTimeout(url, timeoutMs = 3500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function searchWithPiped(query, limit = 5) {
  for (const base of getPipedInstances()) {
    try {
      const data = await fetchJsonWithTimeout(
        `${base}/search?q=${encodeURIComponent(query)}&filter=videos`,
        3500
      );
      const items = Array.isArray(data?.items) ? data.items : [];
      const results = [];
      for (const item of items) {
        const id = extractVideoId(item?.url ? `https://youtube.com${item.url}` : "");
        if (!id) continue;
        results.push({
          id,
          name: item.title || id,
          url: `https://www.youtube.com/watch?v=${id}`,
          duration: Number(item.duration) || 0
        });
        if (results.length >= limit) break;
      }
      if (results.length > 0) return results;
    } catch (_) { }
  }
  return [];
}

async function tryPipedOrInvidiousStream(videoId) {
  let lastErr = null;
  for (const base of getPipedInstances()) {
    try {
      const data = await fetchJsonWithTimeout(`${base}/streams/${videoId}`, 3500);
      const audios = Array.isArray(data?.audioStreams)
        ? data.audioStreams.filter((a) => a && a.url).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))
        : [];
      for (const stream of audios.slice(0, 2)) {
        try {
          const proxied = await proxyRemoteAudioUrl(stream.url, {}, 6000);
          console.log(`✅ [youtube-engine] Piped (${base}) streaming ${videoId}`);
          return proxied;
        } catch (e) {
          lastErr = e;
        }
      }
    } catch (e) {
      lastErr = e;
    }
  }

  for (const base of getInvidiousInstances()) {
    try {
      const data = await fetchJsonWithTimeout(`${base}/api/v1/videos/${videoId}`, 3500);
      const audios = Array.isArray(data?.adaptiveFormats)
        ? data.adaptiveFormats
            .filter((f) => f && f.url && String(f.type || "").startsWith("audio/"))
            .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0))
        : [];
      for (const fmt of audios.slice(0, 2)) {
        try {
          const proxied = await proxyRemoteAudioUrl(fmt.url, {}, 6000);
          console.log(`✅ [youtube-engine] Invidious (${base}) streaming ${videoId}`);
          return proxied;
        } catch (e) {
          lastErr = e;
        }
      }
    } catch (e) {
      lastErr = e;
    }
  }

  throw lastErr || new Error("No Piped/Invidious instance succeeded");
}

// ---------------------------------------------------------------------------
// Search helper for helpers.js fallback
// ---------------------------------------------------------------------------
async function searchYouTubeFallback(query, limit = 5) {
  const ytjs = await searchWithYoutubei(query, limit);
  if (ytjs.length > 0) return ytjs;
  const piped = await searchWithPiped(query, limit);
  if (piped.length > 0) return piped;
  return [];
}

// ---------------------------------------------------------------------------
// Unified Multi-Engine Patch for DisTube YtDlpPlugin
// ---------------------------------------------------------------------------
const _streamUrlOverrides = new Map();

function setStreamUrlOverride(songUrl, localUrl) {
  if (!songUrl || !localUrl) return;
  _streamUrlOverrides.set(songUrl, localUrl);
  const timer = setTimeout(() => _streamUrlOverrides.delete(songUrl), 60000);
  if (typeof timer.unref === "function") timer.unref();
}

function patchYtDlpPlugin(ytdlpPlugin, soundCloudPlugin) {
  if (!ytdlpPlugin || ytdlpPlugin.__multiEnginePatched) return ytdlpPlugin;
  const originalResolve = typeof ytdlpPlugin.resolve === "function"
    ? ytdlpPlugin.resolve.bind(ytdlpPlugin)
    : null;
  const originalGetStreamURL = ytdlpPlugin.getStreamURL.bind(ytdlpPlugin);

  if (originalResolve) {
    ytdlpPlugin.resolve = async function (url, options = {}) {
      const videoId = extractVideoId(url);
      if (videoId && isBotCheckCooldownActive()) {
        const fastMeta = await resolveYouTubeMetadataFallback(videoId);
        if (fastMeta?.title) {
          const { Song } = require("distube");
          return new Song({
            plugin: ytdlpPlugin,
            source: "youtube",
            playFromSource: true,
            id: videoId,
            name: fastMeta.title,
            url: `https://www.youtube.com/watch?v=${videoId}`,
            thumbnail: fastMeta.thumbnail,
            duration: fastMeta.duration || 0,
            uploader: fastMeta.author ? { name: fastMeta.author } : undefined
          }, options);
        }
      }
      try {
        return await originalResolve(url, options);
      } catch (err) {
        if (!videoId) throw err;
        const meta = await resolveYouTubeMetadataFallback(videoId);
        if (!meta?.title) throw err;
        const { Song } = require("distube");
        console.log(`[youtube-engine] yt-dlp resolve blocked/failed; using metadata fallback for ${videoId}: ${meta.title}`);
        return new Song({
          plugin: ytdlpPlugin,
          source: "youtube",
          playFromSource: true,
          id: videoId,
          name: meta.title,
          url: `https://www.youtube.com/watch?v=${videoId}`,
          thumbnail: meta.thumbnail,
          duration: meta.duration || 0,
          uploader: meta.author ? { name: meta.author } : undefined
        }, options);
      }
    };
  }

  ytdlpPlugin.getStreamURL = async function (song) {
    if (!song?.url) throw new Error("Cannot get stream URL from invalid song");

    if (_streamUrlOverrides.has(song.url)) {
      const override = _streamUrlOverrides.get(song.url);
      _streamUrlOverrides.delete(song.url);
      return override;
    }

    const videoId = extractVideoId(song.url);
    if (!videoId) {
      const remote = await originalGetStreamURL(song);
      if (typeof remote === "string" && /^https?:\/\//i.test(remote)) {
        try {
          if (/\.m3u8(?:\?|$)/i.test(remote)) {
            return await require("./local-audio").downloadRemoteAudio(remote);
          }
          return await proxyRemoteAudioUrl(remote);
        } catch (_) {
          return remote;
        }
      }
      return remote;
    }

    const errors = [];

    // 1. yt-dlp binary piped stdout (WebM/Opus preferred, Deno/Node JS runtime)
    if (!isBotCheckCooldownActive()) {
      try {
        return await tryYtDlpPipe(song.url);
      } catch (e1) {
        errors.push(`yt-dlp: ${e1.message}`);
      }
    }

    // 2 & 3. Skip slow youtubei base.js download & Piped mirrors when YouTube
    // bot-check cooldown is active and SoundCloud fallback is available.
    if (!isBotCheckCooldownActive() || !soundCloudPlugin) {
      try {
        return await tryYoutubeiStream(videoId);
      } catch (e2) {
        errors.push(`youtubei: ${e2.message}`);
      }

      try {
        return await tryPipedOrInvidiousStream(videoId);
      } catch (e3) {
        errors.push(`piped/invidious: ${e3.message}`);
      }
    }

    // 4. SoundCloud automatic fallback so playback succeeds even if YouTube bans host IP
    if (soundCloudPlugin && (song.name || song.metadata?.originalQuery)) {
      try {
        console.log(`[youtube-engine] Falling back to SoundCloud for "${song.name || song.metadata?.originalQuery}"`);
        const { searchSoundCloudBest } = require("./helpers");
        const scTrack = await searchSoundCloudBest(soundCloudPlugin, [
          song.metadata?.originalQuery,
          song.name
        ]);
        if (scTrack?.url) {
          const scStreamUrl = await soundCloudPlugin.getStreamURL(scTrack);
          if (scStreamUrl) {
            console.log(`✅ [youtube-engine] Playing SoundCloud fallback: "${scTrack.name}"`);
            return scStreamUrl;
          }
        }
      } catch (e4) {
        errors.push(`soundcloud-fallback: ${e4.message}`);
      }
    }

    throw new Error(`تعذر استخراج الصوت من يوتيوب (${errors.join(" | ").slice(0, 220)})`);
  };

  ytdlpPlugin.__multiEnginePatched = true;
  return ytdlpPlugin;
}

let _warmupStarted = false;
function warmupAudioEngines(soundCloudPlugin) {
  if (_warmupStarted) return;
  _warmupStarted = true;

  // 1. Pre-warm SoundCloud client_id so first search has zero scrape delay
  if (soundCloudPlugin?.soundcloud?.api?.getClientId) {
    soundCloudPlugin.soundcloud.api.getClientId()
      .then(() => console.log("✅ [warmup] SoundCloud client ready"))
      .catch(() => { });
  }

  // 2. Pre-warm lightweight youtubei search client (no player JS download)
  getInnertubeSearchClient().catch(() => { });

  // 3. On Render without cookies, probe YouTube once in background so the first
  //    -play command never waits 20-30s discovering datacenter bot-check.
  const onCloud = process.env.RENDER === "true" || !!process.env.RENDER_EXTERNAL_URL;
  if (onCloud && !hasCookiesConfigured()) {
    const ytBin = getYtDlpBinaryPath();
    const args = ["--no-warnings", "--quiet", "--skip-download", "--simulate"];
    if (globalThis.__ytdlpSupportsJsRuntimes) args.push("--js-runtimes", `node:${process.execPath}`);
    args.push("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    const proc = spawn(ytBin, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    proc.stderr.on("data", (d) => { if (stderr.length < 800) stderr += d.toString(); });
    const t = setTimeout(() => { try { proc.kill("SIGKILL"); } catch (_) { } }, 10000);
    if (typeof t.unref === "function") t.unref();
    proc.on("close", (code) => {
      clearTimeout(t);
      if (code !== 0 && /sign in to confirm|not a bot|please sign in/i.test(stderr)) {
        globalThis.__ytBotBlockedUntil = Date.now() + 30 * 60 * 1000;
        console.log("⚡ [warmup] YouTube bot-check detected on host; fast SoundCloud routing enabled");
      }
    });
    proc.on("error", () => clearTimeout(t));
  }
}

module.exports = {
  extractVideoId,
  searchYouTubeFallback,
  downloadYouTubeToLocalFile,
  setStreamUrlOverride,
  warmupAudioEngines,
  patchYtDlpPlugin
};
