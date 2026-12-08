---
name: assemblyai-podcast-transcribe
description: Use when the user drops, sends, or links an audio or video file (podcast episode, interview, meeting recording) and wants a transcript, speaker-labeled transcript, or subtitles (SRT/VTT), or asks about a past AssemblyAI transcript.
---

# AssemblyAI transcription

Tools (MCP server `assemblyai`, unofficial community plugin):

- `transcribe_audio` — file path or URL in, transcript out. Speaker labels are ON by default.
- `get_transcript` — fetch a transcript by id as `speakers`, `text`, `srt`, `vtt`, or `json`.
- `list_transcripts` — recent transcripts (id, status, created).

## When to use

- The user attaches or links audio/video and wants a transcript, "who said what", or captions.
- The user asks to re-export a transcript (subtitles, plain text) or to check on one that was still processing.

## How

1. Call `transcribe_audio` with the file's local path or the URL. Keep `speaker_labels` on (podcasts have multiple speakers). If the user says how many people speak, pass `speakers_expected`; if unsure, pass `min_speakers`/`max_speakers` instead.
2. If the result says the transcript is still processing, tell the user the id and check back with `get_transcript` — do not wait in a loop.
3. Long transcripts: offer to save to a file (`output_path`) instead of pasting everything in chat. For subtitles use format `srt` or `vtt`.
4. Speakers come back as "Speaker A", "Speaker B". If the user names them, say the mapping is from them, not from the audio.

## Rules

- Never invent, fill in, or "clean up" transcript content. Quote only what a tool returned. If a tool errors, report the error as is.
- If the file path is not readable by the tool (not found), ask the user for a URL or to re-send the file; do not guess.
- If `ASSEMBLYAI_API_KEY` is missing or rejected, tell the user to set or fix the key in the plugin settings.
