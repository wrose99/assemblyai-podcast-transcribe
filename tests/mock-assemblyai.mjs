// Local stand-in for api.assemblyai.com, shaped from the official OpenAPI. Tests only.
import { createServer } from "node:http";

export function startMock({ goodKey = "test-key", pollsBeforeDone = 2 } = {}) {
  const log = { upload: null, submits: [], gets: 0 };
  let polls = 0;
  const utterances = [
    { speaker: "A", start: 250, end: 4000, text: "Welcome to the show.", words: [] },
    { speaker: "B", start: 4100, end: 65000, text: "Thanks for having me.", words: [] },
  ];
  const server = createServer(async (req, res) => {
    const send = (code, body, type = "application/json") => { res.writeHead(code, { "content-type": type }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
    if (req.headers.authorization !== goodKey) { req.resume(); return send(401, { error: "Authentication error, API token missing/invalid" }); }
    const url = new URL(req.url, "http://x");
    if (req.method === "POST" && url.pathname === "/v2/upload") {
      let bytes = 0;
      for await (const c of req) bytes += c.length;
      log.upload = { bytes, cl: req.headers["content-length"], ct: req.headers["content-type"] };
      return bytes ? send(200, { upload_url: "https://cdn.assemblyai.com/upload/abc" }) : send(422, "Upload failed", "text/plain");
    }
    if (req.method === "POST" && url.pathname === "/v2/transcript") {
      let b = ""; for await (const c of req) b += c;
      const body = JSON.parse(b); log.submits.push(body);
      return send(200, { id: "11111111-2222-3333-4444-555555555555", status: "queued", audio_url: body.audio_url, text: null, utterances: null, audio_duration: null });
    }
    if (req.method === "GET" && url.pathname === "/v2/transcript") {
      return send(200, { page_details: { limit: 10 }, transcripts: [{ id: "11111111-2222-3333-4444-555555555555", resource_url: "u", status: "completed", created: "2026-12-05T10:00:00", completed: "2026-12-05T10:05:00", audio_url: "https://x/a.mp3", error: null }] });
    }
    const m = url.pathname.match(/^\/v2\/transcript\/([^/]+)(?:\/(srt|vtt))?$/);
    if (req.method === "GET" && m) {
      if (m[2] === "srt") return send(200, "1\n00:00:00,250 --> 00:00:04,000\nWelcome to the show.\n", "text/plain");
      if (m[2] === "vtt") return send(200, "WEBVTT\n\n00:00.250 --> 00:04.000\nWelcome to the show.\n", "text/plain");
      log.gets++;
      if (m[1] === "99999999-0000-0000-0000-000000000000") return send(200, { id: m[1], status: "error", error: "Transcoding failed. File type text/html is not supported" });
      const done = ++polls > pollsBeforeDone;
      return send(200, done
        ? { id: m[1], status: "completed", text: "Welcome to the show. Thanks for having me.", utterances, audio_duration: 65, words: [{}] }
        : { id: m[1], status: "processing", text: null, utterances: null, audio_duration: null });
    }
    send(404, { error: "Not found" });
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ server, log, url: `http://127.0.0.1:${server.address().port}`, resetPolls: () => (polls = 0), finish: () => (polls = 1e9) })));
}
