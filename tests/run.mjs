// End-to-end checks: spawn the real MCP server over stdio, talk JSON-RPC, hit a local mock API.
// Usage: node tests/run.mjs
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, writeFile, readFile, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { startMock } from "./mock-assemblyai.mjs";

const SERVER = new URL("../server/index.mjs", import.meta.url).pathname;

function client(env) {
  const p = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map(); const notes = []; let nextId = 1; let stderr = "";
  p.stderr.on("data", (d) => (stderr += d));
  createInterface({ input: p.stdout }).on("line", (l) => {
    const m = JSON.parse(l);
    if (m.id != null && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } else notes.push(m);
  });
  const rpc = (method, params) => new Promise((ok) => { const id = nextId++; pending.set(id, ok); p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  const call = async (name, args, meta) => (await rpc("tools/call", { name, arguments: args, ...(meta && { _meta: meta }) })).result;
  return { p, rpc, call, notes, stderr: () => stderr, close: () => p.stdin.end() };
}
const body = (r) => r.content[0].text;
let passed = 0;
const ok = (name) => { passed++; console.log("PASS", name); };

const dir = await mkdtemp(join(tmpdir(), "aai-"));
const audio = join(dir, "ep1.mp3"); await writeFile(audio, Buffer.alloc(1024 * 1024, 1));

// 1. protocol
{
  const c = client({});
  const init = await c.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  assert.equal(init.result.serverInfo.name, "assemblyai-podcast-transcribe"); assert.ok(init.result.capabilities.tools);
  const list = await c.rpc("tools/list", {});
  assert.deepEqual(list.result.tools.map((t) => t.name), ["transcribe_audio", "get_transcript", "list_transcripts"]);
  assert.equal((await c.rpc("nope", {})).error.code, -32601);
  assert.deepEqual((await c.rpc("ping", {})).result, {});
  const unk = await c.rpc("tools/call", { name: "zzz", arguments: {} }); assert.equal(unk.error.code, -32602);
  ok("initialize / tools/list / ping / unknown method / unknown tool"); c.close();
}
// 2. missing key (and unexpanded placeholder) => clean tool error, no crash
for (const env of [{}, { ASSEMBLYAI_API_KEY: "${ASSEMBLYAI_API_KEY}" }]) {
  const c = client(env);
  const r = await c.call("transcribe_audio", { source: audio });
  assert.equal(r.isError, true); assert.match(body(r), /ASSEMBLYAI_API_KEY is not set/);
  const r2 = await c.call("list_transcripts", {}); assert.equal(r2.isError, true);
  assert.equal((await c.rpc("ping", {})).result !== undefined, true, "server still alive");
  ok(`missing key -> clean error (${env.ASSEMBLYAI_API_KEY ?? "unset"})`); c.close();
}
// 3. bad key against mock => 401 message, key not echoed
const mock = await startMock({ goodKey: "test-key" });
{
  const c = client({ ASSEMBLYAI_API_KEY: "wrong-key-123", ASSEMBLYAI_BASE_URL: mock.url });
  const r = await c.call("list_transcripts", {});
  assert.equal(r.isError, true); assert.match(body(r), /rejected the API key \(401\)/); assert.ok(!body(r).includes("wrong-key-123"));
  const r2 = await c.call("transcribe_audio", { source: audio });
  assert.equal(r2.isError, true); assert.match(body(r2), /401/);
  ok("bad key -> 401 clean error, key not leaked"); c.close();
}
// 4. happy path: local upload (streamed), speaker labels default, polling, speakers format
{
  const c = client({ ASSEMBLYAI_API_KEY: "test-key", ASSEMBLYAI_BASE_URL: mock.url, ASSEMBLYAI_POLL_MS: "50" });
  const r = await c.call("transcribe_audio", { source: audio, speakers_expected: 2 }, { progressToken: "p1" });
  assert.ok(!r.isError, body(r));
  assert.equal(mock.log.upload.bytes, 1024 * 1024); assert.equal(mock.log.upload.cl, String(1024 * 1024)); assert.equal(mock.log.upload.ct, "application/octet-stream");
  const sent = mock.log.submits.at(-1);
  assert.deepEqual(sent, { audio_url: "https://cdn.assemblyai.com/upload/abc", speaker_labels: true, speakers_expected: 2, speech_models: ["assemblyai-stt-3-7"] });
  assert.match(body(r), /\[00:00:00\] Speaker A: Welcome to the show\./); assert.match(body(r), /\[00:00:04\] Speaker B: Thanks for having me\./);
  assert.match(body(r), /Speakers: A, B/);
  assert.ok(c.notes.some((n) => n.method === "notifications/progress" && n.params.progressToken === "p1"));
  ok("local file upload streamed from disk, speaker_labels defaults true, polls to completion, speaker lines"); 
  // output_path + overwrite protection
  mock.resetPolls();
  const out = join(dir, "sub", "ep1.txt");
  const s = await c.call("transcribe_audio", { source: audio, output_path: out, format: "text" });
  assert.match(body(s), /Saved text output/); assert.equal(await readFile(out, "utf8"), "Welcome to the show. Thanks for having me.");
  mock.resetPolls();
  const again = await c.call("transcribe_audio", { source: audio, output_path: out }); assert.equal(again.isError, true); assert.match(body(again), /already exists/);
  ok("output_path writes file, refuses overwrite");
  // URL source passes through, no upload; range options map to speaker_options
  mock.log.upload = null; mock.resetPolls();
  await c.call("transcribe_audio", { source: "https://example.com/a.mp3", min_speakers: 2, max_speakers: 4, speech_model: "default", speaker_labels: true });
  assert.equal(mock.log.upload, null);
  assert.deepEqual(mock.log.submits.at(-1), { audio_url: "https://example.com/a.mp3", speaker_labels: true, speaker_options: { min_speakers_expected: 2, max_speakers_expected: 4 } });
  ok("URL source skips upload; min/max -> speaker_options; speech_model=default omits param");
  // validation
  assert.equal((await c.call("transcribe_audio", { source: audio, speakers_expected: 2, max_speakers: 3 })).isError, true);
  assert.equal((await c.call("transcribe_audio", { source: audio, speaker_labels: false, speakers_expected: 2 })).isError, true);
  const nf = await c.call("transcribe_audio", { source: join(dir, "missing.mp3") }); assert.match(body(nf), /File not found/);
  ok("argument validation + missing file error");
  // wait_seconds=0 -> pending message with id
  mock.resetPolls();
  const pend = await c.call("transcribe_audio", { source: "https://example.com/a.mp3", wait_seconds: 0 });
  assert.match(body(pend), /still queued\. Check later with get_transcript/);
  ok("timeout -> returns id + status for later pickup");
  // get_transcript formats
  const id = "11111111-2222-3333-4444-555555555555";
  mock.finish();
  for (const [format, re] of [["srt", /00:00:00,250 -->/], ["vtt", /^WEBVTT/m], ["text", /^Welcome to the show\. Thanks/m], ["speakers", /Speaker A:/]]) {
    const g = await c.call("get_transcript", { id: "11111111-2222-3333-4444-555555555555", format }); assert.match(body(g), re, format);
  }
    const j = await c.call("get_transcript", { id, format: "json" });
  const shape = JSON.parse(body(j).slice(body(j).indexOf("{")));
  assert.deepEqual(Object.keys(shape), ["id", "status", "text", "utterances", "audio_duration"]);
  assert.deepEqual(Object.keys(shape.utterances[0]), ["speaker", "start", "end", "text"]);
  ok("get_transcript: speakers/text/srt/vtt/json (json matches Transcript shape, no words)");
  const err = await c.call("get_transcript", { id: "99999999-0000-0000-0000-000000000000" }); assert.equal(err.isError, true); assert.match(body(err), /Transcoding failed/);
  assert.equal((await c.call("get_transcript", { id: "../etc" })).isError, true);
  ok("transcript error status surfaced; bad id rejected");
  const l = await c.call("list_transcripts", { limit: 5 }); const rows = JSON.parse(body(l));
  assert.deepEqual(Object.keys(rows[0]), ["id", "status", "created", "completed", "audio_url", "error"]);
  ok("list_transcripts"); c.close();
}
// 5. large file streams without buffering (2 GB sparse file; server RSS stays small)
{
  const big = join(dir, "big.wav"); await writeFile(big, ""); await truncate(big, 2000 * 1024 * 1024);
  const c = client({ ASSEMBLYAI_API_KEY: "test-key", ASSEMBLYAI_BASE_URL: mock.url, ASSEMBLYAI_POLL_MS: "20" });
  mock.resetPolls();
  let peak = 0; const t = setInterval(async () => { try { const s = await readFile(`/proc/${c.p.pid}/status`, "utf8"); peak = Math.max(peak, Number(s.match(/VmHWM:\s+(\d+)/)[1])); } catch {} }, 50);
  const r = await c.call("transcribe_audio", { source: big }); clearInterval(t);
  assert.ok(!r.isError, body(r)); assert.equal(mock.log.upload.bytes, 2000 * 1024 * 1024);
  const s = await readFile(`/proc/${c.p.pid}/status`, "utf8"); peak = Math.max(peak, Number(s.match(/VmHWM:\s+(\d+)/)[1]));
  assert.ok(peak < 200 * 1024, `peak RSS ${peak} kB`);
  ok(`2 GB upload streamed; server peak RSS ${(peak / 1024).toFixed(0)} MB`); c.close();
}
mock.server.close();
console.log(`\n${passed} checks passed`);
process.exit(0);
