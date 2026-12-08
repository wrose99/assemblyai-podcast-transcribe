# AssemblyAI Podcast Transcribe (unofficial)

> **Unofficial community plugin.** Not made, endorsed, or supported by AssemblyAI. It calls the public AssemblyAI API with your own API key. "AssemblyAI" is a trademark of its owner.

Drop a podcast episode, interview, or meeting recording (a local file path or a public URL) into your agent and get back a **multi-speaker transcript**:

```
[00:00:00] Speaker A: Welcome to the show.
[00:00:04] Speaker B: Thanks for having me.
```

- Speaker labels are **on by default**. You can give the exact speaker count or a range.
- Local files are streamed from disk to AssemblyAI. No public link is needed.
- Output formats: speaker-labeled text, plain text, SRT, VTT, or JSON. Any of them can be saved to a file.
- Zero dependencies: a small Node.js (18+) MCP server plus one skill.

## Install

**Cursor:** add this repository as a plugin (Customize → Plugins, or from cursor.directory), then set `ASSEMBLYAI_API_KEY` when asked.

**Other Agent Plugins clients:** this repo is an [Agent Plugin](https://agent-plugins.org): `plugin.json`, `mcp.json`, and `skills/` at the root.

Requires Node.js 18 or newer on the machine that runs the plugin.

## Set your API key

The plugin declares one secret variable, `ASSEMBLYAI_API_KEY`. Get a key from your AssemblyAI dashboard and set it in the plugin's settings (in Cursor: Dashboard → Plugins → Configure). The key is never stored in this repository. `mcp.json` only contains the `${ASSEMBLYAI_API_KEY}` placeholder.

If the key is missing or rejected, the tools return a clear error instead of crashing.

## Tools

### `transcribe_audio`
Transcribe a local file or URL and wait for the result.

| Param | Default | Notes |
| --- | --- | --- |
| `source` | required | Local path (absolute, `~/…`, `file://…`) or public `http(s)` URL |
| `speaker_labels` | `true` | Label who is speaking |
| `speakers_expected` | — | Exact speaker count. Only use it when you're sure, and don't combine it with min/max |
| `min_speakers` / `max_speakers` | — | Speaker range when you're unsure of the exact count |
| `language_code` | — | e.g. `en_us` |
| `language_detection` | `false` | Auto-detect the spoken language |
| `speech_model` | `assemblyai-stt-3-7` | Or `universal-2`; `default` lets AssemblyAI choose |
| `wait_seconds` | `120` | If the transcript is still processing after this, the tool returns its id so you can fetch it later |
| `format` | `speakers` | `speakers`, `text`, `srt`, `vtt`, `json` |
| `output_path` | — | Save the result to this file instead of returning it in full |
| `overwrite` | `false` | Allow `output_path` to replace an existing file |
| `chars_per_caption` | — | SRT/VTT only |

### `get_transcript`
Fetch a transcript by `id` in any `format`. It takes the same `output_path`, `overwrite`, and `chars_per_caption` options. If the transcript isn't finished, it returns the current status.

### `list_transcripts`
Recent transcripts: id, status, created, completed, audio_url, error. Params: `limit` (1–200, default 10) and `status`. AssemblyAI's list endpoint doesn't return duration. Use `get_transcript` with `format: json` for that.

## Notes and limits

- **Subtitles have no speaker names.** AssemblyAI's SRT/VTT exports contain only text and timing. Use the `speakers` format (or `json`) to see who said what.
- **File size:** AssemblyAI accepts local uploads up to **2.2 GB** and audio from 160 ms to 10 hours.
- **Long files:** if transcription takes longer than `wait_seconds`, call `get_transcript` with the returned id later.
- **Diarization quality** is best when each speaker talks for at least about 30 seconds and there's little cross-talk.
- **Local paths** must be readable on the machine where the plugin's MCP server runs.
- **EU data residency / testing:** set `ASSEMBLYAI_BASE_URL` (e.g. `https://api.eu.assemblyai.com`). Keys and uploads are region-specific.
- Usage is billed to your AssemblyAI account.

## Development

```
node tests/run.mjs
```

This runs the real MCP server over stdio against a local mock of the API. No key is needed.

## License

MIT © William Rose
