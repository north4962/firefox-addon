// 動作確認用のローカルサーバー（拡張機能には含めない）
//   node test/server.mjs
//   → http://localhost:8765/
// localhost と 127.0.0.1 は別オリジンになるので、これでクロスオリジン音源を再現する。
import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const PORT = 8765;
const here = path.dirname(fileURLToPath(import.meta.url));

/** 正弦波の WAV（16bit モノラル）を生成する */
function makeWav(freq, seconds = 20, rate = 22050) {
  const samples = seconds * rate;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 0.2 * 32767), 44 + i * 2);
  }
  return buf;
}

const wavCache = new Map();
function wav(freq) {
  if (!wavCache.has(freq)) wavCache.set(freq, makeWav(freq));
  return wavCache.get(freq);
}

/** Range リクエスト対応で Buffer を返す */
function sendMedia(req, res, body, headers) {
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (range) {
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
    res.writeHead(206, {
      ...headers,
      "Content-Range": `bytes ${start}-${end}/${body.length}`,
      "Content-Length": end - start + 1,
    });
    res.end(req.method === "HEAD" ? undefined : body.subarray(start, end + 1));
  } else {
    res.writeHead(200, { ...headers, "Content-Length": body.length });
    res.end(req.method === "HEAD" ? undefined : body);
  }
}

const files = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/frame.html": ["frame.html", "text/html; charset=utf-8"],
  "/engine.js": ["../content/engine.js", "text/javascript; charset=utf-8"],
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);

    // /tone.wav?f=440        … 正弦波（?cors を付けると Access-Control-Allow-Origin: *）
    if (url.pathname === "/tone.wav") {
      const freq = Number(url.searchParams.get("f")) || 440;
      const headers = { "Content-Type": "audio/wav", "Accept-Ranges": "bytes" };
      if (url.searchParams.has("cors")) headers["Access-Control-Allow-Origin"] = "*";
      return sendMedia(req, res, wav(freq), headers);
    }

    // /redirect.wav?f=… … 127.0.0.1（別オリジン・CORS なし）へリダイレクト
    if (url.pathname === "/redirect.wav") {
      const freq = Number(url.searchParams.get("f")) || 440;
      res.writeHead(302, { Location: `http://127.0.0.1:${PORT}/tone.wav?f=${freq}` });
      return res.end();
    }

    const file = files[url.pathname];
    if (file) {
      try {
        const body = await readFile(path.join(here, file[0]));
        res.writeHead(200, { "Content-Type": file[1], "Cache-Control": "no-store" });
        return res.end(body);
      } catch {
        // fall through
      }
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  })
  .listen(PORT, () => {
    console.log(`test server: http://localhost:${PORT}/`);
  });
