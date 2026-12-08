#!/usr/bin/env node
// AssemblyAI MCP server. Zero dependencies: hand-rolled JSON-RPC 2.0 over stdio + built-in fetch (Node >= 18).
// Data shape: Transcript = { id, status, text, utterances: [{ speaker, start, end, text }], audio_duration, error? }
import { createReadStream } from "node:fs";
import { mkdir, stat, writeFile, access } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve, basename } from "node:path";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { pipeline } from "node:stream/promises";
import { createInterface } from "node:readline";

const BASE_URL = (process.env.ASSEMBLYAI_BASE_URL || "https://api.assemblyai.com").replace(/\/+$/, "");
const DEFAULT_MODEL = "assemblyai-stt-3-7";
const POLL_MS = Number(process.env.ASSEMBLYAI_POLL_MS) || 3000;
const SERVER_INFO = { name: "assemblyai-podcast-transcribe", version: "0.1.0" };
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

class ToolError extends Error {}

function apiKey() {
  const key = (process.env.ASSEMBLYAI_API_KEY || "").trim();
  // An unexpanded placeholder means the client never substituted the plugin variable.
  if (!key || key.startsWith("${")) {
    throw new ToolError(
      "ASSEMBLYAI_API_KEY is not set. Add your AssemblyAI API key in the plugin settings (variable ASSEMBLYAI_API_KEY)."
    );
  }
  return key;
}

// ---------- HTTP ----------

async function api(method, path, { json, timeoutMs = 60_000 } = {}) {
  const key = apiKey();
  for (let attempt = 0; ; attempt++) {
    const headers = { authorization: key };
    const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
    if (json !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(json);
    }
    let res;
    try {
      res = await fetch(BASE_URL + path, init);
    } catch (e) {
      if (attempt < 2) { await sleep(1000 * (attempt + 1)); continue; }
      throw new ToolError(`Network error calling AssemblyAI (${method} ${path}): ${e.cause?.code || e.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      const wait = Number(res.headers.get("retry-after")) || 2 ** attempt;
      await res.body?.cancel();
      await sleep(Math.min(wait, 30) * 1000);
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw new ToolError(httpErrorMessage(res.status, text, method, path));
    return { text, contentType: res.headers.get("content-type") || "" };
  }
}

function httpErrorMessage(status, text, method, path) {
  let detail = text.slice(0, 500);
  try { detail = JSON.parse(text).error || detail; } catch {}
  if (status === 401) return `AssemblyAI rejected the API key (401): ${detail}. Check ASSEMBLYAI_API_KEY in the plugin settings.`;
  if (status === 403) return `AssemblyAI refused the request (403): ${detail}. (Uploaded files can only be used with an API key from the same project that uploaded them; the EU and US endpoints are separate.)`;
  if (status === 404) return `Not found (404) for ${method} ${path}: ${detail}`;
  return `AssemblyAI error ${status} on ${method} ${path}: ${detail}`;
}

// Upload via node:http(s) with pipeline(): real backpressure, constant memory for multi-GB files.
// (fetch() with a stream body buffered the whole file in memory in testing.)
async function uploadFile(path, size) {
  const key = apiKey();
  const url = new URL(BASE_URL + "/v2/upload");
  const request = url.protocol === "http:" ? httpRequest : httpsRequest;
  for (let attempt = 0; ; attempt++) {
    const result = await new Promise((ok, no) => {
      const req = request(url, {
        method: "POST",
        headers: { authorization: key, "content-type": "application/octet-stream", "content-length": size },
        timeout: 5 * 60_000, // socket idle timeout, not total time
      }, (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (data += c));
        res.on("end", () => ok({ status: res.statusCode, text: data, retryAfter: Number(res.headers["retry-after"]) || 0 }));
        res.on("error", no);
      });
      req.on("timeout", () => req.destroy(new Error("upload stalled (no data for 5 minutes)")));
      pipeline(createReadStream(path), req).catch(no); // also resolves on early 4xx replies
      req.on("error", no);
    }).catch((e) => ({ networkError: e }));
    if (result.networkError) {
      if (attempt < 2) { await sleep(1000 * (attempt + 1)); continue; }
      throw new ToolError(`Network error uploading to AssemblyAI: ${result.networkError.code || result.networkError.message}`);
    }
    if ((result.status === 429 || result.status >= 500) && attempt < 3) { await sleep(Math.min(result.retryAfter || 2 ** attempt, 30) * 1000); continue; }
    if (result.status !== 200) throw new ToolError(httpErrorMessage(result.status, result.text, "POST", "/v2/upload"));
    return JSON.parse(result.text);
  }
}

const apiJson = async (...a) => JSON.parse((await api(...a)).text);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Transcript data shape ----------

function toTranscript(raw) {
  const t = {
    id: raw.id,
    status: raw.status,
    text: raw.text ?? null,
    utterances: (raw.utterances || []).map((u) => ({ speaker: u.speaker, start: u.start, end: u.end, text: u.text })),
    audio_duration: raw.audio_duration ?? null,
  };
  if (raw.error) t.error = raw.error;
  return t;
}

const clock = (ms) => {
  const s = Math.floor(ms / 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
};

function formatSpeakers(t) {
  if (!t.utterances.length) return t.text ?? "";
  return t.utterances.map((u) => `[${clock(u.start)}] Speaker ${u.speaker}: ${u.text}`).join("\n");
}

async function render(t, format, charsPerCaption) {
  if (format === "json") return JSON.stringify(t, null, 2);
  if (format === "text") return t.text ?? "";
  if (format === "srt" || format === "vtt") {
    const q = charsPerCaption ? `?chars_per_caption=${Number(charsPerCaption)}` : "";
    return (await api("GET", `/v2/transcript/${encodeURIComponent(t.id)}/${format}${q}`)).text;
  }
  return formatSpeakers(t);
}

// ---------- Tools ----------

const FORMATS = ["speakers", "text", "srt", "vtt", "json"];
const formatProp = {
  type: "string", enum: FORMATS, default: "speakers",
  description: "speakers = '[hh:mm:ss] Speaker A: ...' lines (default); text = plain text; srt/vtt = subtitles; json = {id,status,text,utterances,audio_duration,error?}.",
};
const outputProps = {
  output_path: { type: "string", description: "Optional file path to save the result to (recommended for long transcripts). The result is then summarized instead of returned in full." },
  overwrite: { type: "boolean", default: false, description: "Allow output_path to replace an existing file." },
  chars_per_caption: { type: "integer", minimum: 1, description: "srt/vtt only: max characters per caption." },
};

const TOOLS = [
  {
    name: "transcribe_audio",
    description:
      "Transcribe an audio/video file (local path or http(s) URL) with AssemblyAI and return the transcript. Speaker labels are ON by default so multi-speaker podcasts come back as 'Speaker A/B/...'. Local files are uploaded from disk. Waits for completion up to wait_seconds; if still processing, returns the transcript id so you can call get_transcript later.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Local file path (absolute or ~/...) or public http(s) URL of the audio/video." },
        speaker_labels: { type: "boolean", default: true, description: "Label who is speaking. Leave on for podcasts/interviews." },
        speakers_expected: { type: "integer", minimum: 1, description: "Exact number of speakers, only if you are certain. Cannot be combined with min_speakers/max_speakers." },
        min_speakers: { type: "integer", minimum: 1, description: "Lower bound on speakers (use when the exact count is unsure)." },
        max_speakers: { type: "integer", minimum: 1, description: "Upper bound on speakers. Setting it too high can over-split speakers." },
        language_code: { type: "string", description: "e.g. 'en_us'. Omit for the default (English) or set language_detection." },
        language_detection: { type: "boolean", default: false, description: "Auto-detect the spoken language." },
        speech_model: { type: "string", default: DEFAULT_MODEL, description: "AssemblyAI speech model, e.g. assemblyai-stt-3-7 (default) or universal-2. Use 'default' to let AssemblyAI choose." },
        wait_seconds: { type: "integer", minimum: 0, maximum: 3600, default: 120, description: "How long to wait for completion before returning the id for later pickup." },
        format: formatProp,
        ...outputProps,
      },
      required: ["source"],
    },
  },
  {
    name: "get_transcript",
    description: "Fetch a transcript by id from AssemblyAI in the requested format (speaker-labeled lines by default). If it is not completed yet, returns its status.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Transcript id." }, format: formatProp, ...outputProps },
      required: ["id"],
    },
  },
  {
    name: "list_transcripts",
    description: "List recent AssemblyAI transcripts (newest first): id, status, created, completed, audio_url, error. (The list endpoint does not return duration; use get_transcript with format json.)",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 200, default: 10 },
        status: { type: "string", enum: ["queued", "processing", "completed", "error"] },
      },
    },
  },
];

const text = (s) => ({ content: [{ type: "text", text: s }] });

function resolveLocal(source) {
  let p = source.startsWith("file://") ? decodeURIComponent(new URL(source).pathname) : source;
  if (p === "~" || p.startsWith("~/")) p = homedir() + p.slice(1);
  return resolve(p);
}

async function upload(path) {
  let st;
  try { st = await stat(path); } catch {
    throw new ToolError(`File not found or not readable: ${path}. The plugin can only read files on the machine it runs on; try a public URL instead.`);
  }
  if (!st.isFile()) throw new ToolError(`Not a file: ${path}`);
  if (st.size === 0) throw new ToolError(`File is empty: ${path}`);
  if (st.size > 2.2 * 1024 ** 3) throw new ToolError(`File is ${(st.size / 1024 ** 3).toFixed(2)} GB; AssemblyAI's upload limit is 2.2 GB. Compress or split it.`);
  const out = await uploadFile(path, st.size);
  if (!out.upload_url) throw new ToolError("AssemblyAI upload returned no upload_url.");
  return out.upload_url;
}

async function saveOutput(args, content) {
  if (!args.output_path) return null;
  const p = resolveLocal(args.output_path);
  if (!args.overwrite) {
    const exists = await access(p).then(() => true, () => false);
    if (exists) throw new ToolError(`${p} already exists. Pass overwrite: true or choose another output_path.`);
  }
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, content, "utf8");
  return p;
}

async function deliver(t, args) {
  const format = args.format || "speakers";
  if (!FORMATS.includes(format)) throw new ToolError(`format must be one of ${FORMATS.join(", ")}`);
  const body = await render(t, format, args.chars_per_caption);
  const saved = await saveOutput(args, body);
  const speakers = [...new Set(t.utterances.map((u) => u.speaker))];
  const head = `Transcript ${t.id} completed. Duration: ${t.audio_duration ?? "?"}s. Speakers: ${speakers.length ? speakers.join(", ") : "none labeled"}.`;
  if (saved) return text(`${head}\nSaved ${format} output (${body.length} chars) to ${saved}`);
  return text(`${head}\n\n${body}`);
}

function pendingMessage(t) {
  return `Transcript ${t.id} is still ${t.status}. Check later with get_transcript {"id":"${t.id}"}.`;
}

async function fetchTranscript(id) {
  if (!/^[\w-]{8,64}$/.test(id)) throw new ToolError(`Invalid transcript id: ${id}`);
  return toTranscript(await apiJson("GET", `/v2/transcript/${id}`));
}

async function transcribeAudio(args, progress) {
  if (!args.source || typeof args.source !== "string") throw new ToolError("source is required (file path or URL).");
  apiKey(); // fail fast, before touching the disk or the network
  const wantLabels = args.speaker_labels !== false;
  const { speakers_expected: exact, min_speakers: min, max_speakers: max } = args;
  if (exact != null && (min != null || max != null)) throw new ToolError("Use either speakers_expected or min_speakers/max_speakers, not both.");
  if ((exact != null || min != null || max != null) && !wantLabels) throw new ToolError("Speaker counts require speaker_labels to be true.");
  if (min != null && max != null && min > max) throw new ToolError("min_speakers must be <= max_speakers.");

  let audioUrl = args.source;
  if (/^https?:\/\//i.test(args.source)) {
    // remote URL: AssemblyAI downloads it itself
  } else {
    const path = resolveLocal(args.source);
    progress?.(`Uploading ${basename(path)}...`);
    audioUrl = await upload(path);
  }

  const params = { audio_url: audioUrl, speaker_labels: wantLabels };
  if (exact != null) params.speakers_expected = exact;
  if (min != null || max != null) {
    params.speaker_options = {};
    if (min != null) params.speaker_options.min_speakers_expected = min;
    if (max != null) params.speaker_options.max_speakers_expected = max;
  }
  if (args.language_code) params.language_code = args.language_code;
  if (args.language_detection) params.language_detection = true;
  const model = args.speech_model ?? DEFAULT_MODEL;
  if (model !== "default") params.speech_models = [model];

  const created = await apiJson("POST", "/v2/transcript", { json: params });
  let t = toTranscript(created);
  progress?.(`Submitted transcript ${t.id}; waiting for completion...`);

  const deadline = Date.now() + (args.wait_seconds ?? 120) * 1000;
  while (t.status !== "completed" && t.status !== "error") {
    if (Date.now() >= deadline) return text(pendingMessage(t));
    await sleep(POLL_MS);
    t = await fetchTranscript(t.id);
  }
  if (t.status === "error") throw new ToolError(`Transcription failed for ${t.id}: ${t.error || "unknown error"}`);
  return deliver(t, args);
}

async function getTranscript(args) {
  const t = await fetchTranscript(String(args.id || ""));
  if (t.status === "error") throw new ToolError(`Transcript ${t.id} failed: ${t.error || "unknown error"}`);
  if (t.status !== "completed") return text(pendingMessage(t));
  return deliver(t, args);
}

async function listTranscripts(args) {
  const q = new URLSearchParams({ limit: String(args.limit ?? 10) });
  if (args.status) q.set("status", args.status);
  const res = await apiJson("GET", `/v2/transcript?${q}`);
  const rows = (res.transcripts || []).map(({ id, status, created, completed, audio_url, error }) => ({ id, status, created, completed, audio_url, error }));
  return text(JSON.stringify(rows, null, 2));
}

const HANDLERS = { transcribe_audio: transcribeAudio, get_transcript: getTranscript, list_transcripts: listTranscripts };

// ---------- JSON-RPC over stdio ----------

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const reply = (id, result) => send({ id, result });
const fail = (id, code, message) => send({ id, error: { code, message } });

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  try {
    switch (method) {
      case "initialize": {
        const asked = params?.protocolVersion;
        return reply(id, {
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
      }
      case "ping": return reply(id, {});
      case "tools/list": return reply(id, { tools: TOOLS });
      case "tools/call": {
        const fn = HANDLERS[params?.name];
        if (!fn) return fail(id, -32602, `Unknown tool: ${params?.name}`);
        const token = params?._meta?.progressToken;
        let n = 0;
        const progress = token === undefined ? undefined : (message) =>
          send({ method: "notifications/progress", params: { progressToken: token, progress: ++n, message } });
        try {
          return reply(id, await fn(params.arguments || {}, progress));
        } catch (e) {
          const message = e instanceof ToolError ? e.message : `Unexpected error: ${e?.message || e}`;
          return reply(id, { isError: true, content: [{ type: "text", text: message }] });
        }
      }
      default:
        if (isRequest) fail(id, -32601, `Method not found: ${method}`); // notifications are ignored
    }
  } catch (e) {
    if (isRequest) fail(id, -32603, String(e?.message || e));
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return fail(null, -32700, "Parse error"); }
  handle(msg);
});
rl.on("close", () => process.exit(0));
process.on("unhandledRejection", (e) => console.error("unhandledRejection:", e));
