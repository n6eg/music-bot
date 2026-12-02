"use strict";

// Pick an ffmpeg binary that can ACTUALLY decode audio on this host.
// On Render, the bundled ffmpeg-static binary passes `-version` but dies with
// SIGSEGV as soon as it decodes MP3/HLS. A functional test is therefore
// required; a version string alone is not enough.

const { execFileSync } = require("child_process");

function candidatePaths() {
  const list = [];

  if (process.env.FFMPEG_BIN && process.env.FFMPEG_BIN.trim()) list.push(process.env.FFMPEG_BIN.trim());
  if (process.env.FFMPEG_PATH && process.env.FFMPEG_PATH.trim()) list.push(process.env.FFMPEG_PATH.trim());

  // Linux: always prefer real system ffmpeg (installed via Docker/apt/nix with full
  // OpenSSL, CA certs, and glibc DNS) before bundled static builds.
  if (process.platform === "linux") {
    list.push("/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "ffmpeg");
    try { list.push(require("ffmpeg-static")); } catch (e) { }
    try { list.push(require("@ffmpeg-installer/ffmpeg").path); } catch (e) { }
  } else {
    try { list.push(require("ffmpeg-static")); } catch (e) { }
    list.push("ffmpeg");
    try { list.push(require("@ffmpeg-installer/ffmpeg").path); } catch (e) { }
  }

  return [...new Set(list.filter(Boolean))];
}

let selected = null;

function selectFfmpeg() {
  if (selected) return selected;

  const failures = [];
  for (const bin of candidatePaths()) {
    try {
      execFileSync(bin, ["-version"], {
        encoding: "utf8",
        timeout: 10000,
        stdio: ["ignore", "pipe", "pipe"]
      });

      // Functional decode test: generate a tiny PCM stream locally. This
      // catches SIGSEGV / illegal-instruction / empty-output binaries before playback.
      const pcm = execFileSync(bin, [
        "-v", "error", "-nostdin",
        "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
        "-t", "0.1", "-f", "s16le", "pipe:1"
      ], {
        encoding: "buffer",
        timeout: 15000,
        maxBuffer: 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"]
      });

      if (!Buffer.isBuffer(pcm) || pcm.length < 1024) {
        throw new Error(`decode test produced insufficient PCM (${pcm ? pcm.length : 0} bytes)`);
      }

      selected = bin;
      return bin;
    } catch (e) {
      failures.push(bin + ": " + String(e.message || e).slice(0, 200));
    }
  }

  throw new Error("No usable ffmpeg binary. Tried: " + failures.join(" | "));
}

module.exports = { candidatePaths, selectFfmpeg };
