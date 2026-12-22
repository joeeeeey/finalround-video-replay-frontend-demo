# Screenpipe Replay Frontend Demo

Minimal static demo that loads `days.json`, fetches `frames-YYYY-MM-DD.jsonl`, renders a real‑time (UTC) timeline, and plays MP4 segments via CDN.

## Quick Start (no server)

Open in a modern browser via file URL:

```
file:///ABSOLUTE_PATH/tools/screenpipe-uploader/video-replay-frontend-demo/index.html?project-id=YOUR_PROJECT_ID&cdn=YOUR_CLOUDFRONT_DOMAIN
```

Example:

```
file:///.../video-replay-frontend-demo/index.html?project-id=1930ac95-e458-427c-b72f-52f504502e58&cdn=d340disq61lpxl.cloudfront.net
```

Notes:
- Static page; fetches CDN assets via CORS. No local server required.
- Optional: `python3 -m http.server 8080` → open `http://localhost:8080`.

## UI Flow

1) Enter CDN and Project ID (or use URL params `?cdn=...&project-id=...`).
2) Click “Load Days” → populates the day dropdown and shows `days.json`.
3) Click “Load Frames” → fetches frames JSONL and builds segments.
4) Interact:
   - Click timeline bands or a “Test Point” chip to jump.
   - Use “Jump to ISO time (UTC)” to seek to an instant.

## Timeline Behavior

- Timeline represents real‑world UTC time; blue/yellow bands are coverage windows.
- The currently playing segment shows a small triangle marker above it.
- Hover shows an immediate tooltip (no delay) with filename, coverage, and duration.
- Clicking an uncovered (black) region pops an alert “No coverage at this time”.

## Duration Handling (Bandwidth‑friendly)

- Metadata is loaded lazily only when a segment actually plays (`preload=metadata`, `crossOrigin=anonymous`).
- If `manifest/video-chunks.json` exists, durations are read from it (O(1) lookup); otherwise we fall back to video metadata or a 60s default.
- No bulk requests on page load; only the active video is fetched.

## Sparse Frames Interpolation

- If a file has only two frame points (start/end), the app inserts N evenly spaced interior points to improve seek accuracy.
- N defaults to 8 and is configurable via URL param `interp` (0 disables interpolation):
  - `...?interp=12` → insert 12 points
  - `...?interp=0` → disable interpolation

## URL Parameters

- `project-id`: Project prefix (UUID)
- `cdn`: CloudFront domain (e.g., `dxxxx.cloudfront.net`)
- `interp`: integer in [0, 100], default 8 (sparse frame interpolation count)

## Data Endpoints

- Days: `https://{cdn}/{project_id}/manifest/days.json`
- Frames: `https://{cdn}/{project_id}/data/frames-YYYY-MM-DD.jsonl`
- Video duration manifest (optional): `https://{cdn}/{project_id}/manifest/video-chunks.json`
- MP4: `https://{cdn}/{project_id}/data/{file}`

## How Jump to ISO Works

- Input ISO-8601 UTC (e.g., `2025-10-13T00:00:00Z`).
- Binary-search over `segments[]` (min/max of frames per file) to locate the covering file.
- If found, set `<video src>` and seek by ratio of frame index to duration. If not, alert “No coverage at this time”.

## License

This project is licensed under MITNC-1.0 (MIT + NO CLAUDE). See [LICENSE](LICENSE).
