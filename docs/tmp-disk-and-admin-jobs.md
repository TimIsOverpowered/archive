# Tmp disk safety and the admin jobs API

## Why tmp fills up

A live stream's HLS segments sit in `TMP_PATH/<tenantId>/<vodId>` for the whole
stream. When it ends, ffmpeg remuxes them into an MP4 next to them, so peak usage
is about **2× the stream size**. That work dir then stays until YouTube upload and
finalize finish, which run one at a time by default
(`YOUTUBE_UPLOAD_CONCURRENCY=1`, `VOD_FINALIZE_FILE_CONCURRENCY=1`), so several
finished streams can each hold 2× their size while they wait in line.

## Pipeline order: storage first, then uploads

For tenants with `saveMP4: true`, a fresh live recording or VOD download now runs:

```
download/record -> convert (SSD) -> finalize: move MP4 (+HLS) to VOD_PATH, delete tmp
                                  -> YouTube game uploads -> YouTube VOD upload   (read from VOD_PATH)
```

Before, finalize ran last, so each VOD sat on the SSD (at up to 2× its size) until all
its uploads finished. Now the SSD only holds streams that are recording or converting.

- Uploads read the archived MP4 from `VOD_PATH`. Trims, game clips and >12 h splits are
  written to `TMP_PATH/<tenant>/<vod>/` (SSD) and deleted after each upload.
- Videos longer than YouTube's limit (VOD or game) are cut **one part at a time**
  straight from the source: cut part 1, upload, delete, cut part 2, ... At most one
  part (≤ 12 h) is on the SSD. A game that spans the whole VOD is uploaded from the
  source without trimming.
- Before every cut (and before DMCA blackout/mute), the worker checks that the output
  fits while leaving `TMP_LOW_FREE_GB` free. If not, the job is delayed **without
  writing anything** (2, 4, 8 … up to 30 min; `diskFullDelays` in the job data counts
  them). If it could never fit on the disk, the job fails once with the reason.
  Parts after the first wait in place instead, so a restart never re-uploads parts
  that are already on YouTube.
- A failed ffmpeg cut deletes its partial output.
- Each uploaded part's YouTube video ID is saved in the job's data (`uploadedParts`)
  the moment the upload finishes. If the job fails later and retries, those parts are
  not cut or uploaded again; they're only written to the database.
- A tenant's database pool stays open while any of its jobs is running, so long
  uploads no longer fail with "driver has already been destroyed".
- If finalize can't reach storage, it retries with backoff and the uploads wait. After
  the last attempt the tmp files are **kept** (they may be the only copy): fix the
  mount, then retry the finalize job from the admin jobs API and the uploads continue.
- Admin YouTube/game re-uploads and the download+upload pipeline read an MP4 that is
  already in storage directly, instead of copying it back onto the SSD first.
  DMCA processing and the plain "download" route still copy to tmp (DMCA writes new files).
- Unchanged (original order): tenants with `saveMP4: false`, `LIVE` recordings from the
  live callback, DMCA-processed uploads, and HLS-only sources that need converting.

## What the workers do now

| Situation | Behaviour |
| --- | --- |
| Free space < `TMP_LOW_FREE_GB` | Disk guard stops standard-VOD, DMCA, file-copy and backfill workers from picking up new jobs. Jobs stay queued. Discord alert. |
| Free space < `TMP_CRITICAL_FREE_GB` | Also stops new live jobs from starting. Running live jobs pause writing and **catch up later from the platform's VOD playlist**, so nothing is lost. Discord alert with `@here`. |
| A write or ffmpeg hits `ENOSPC` anyway | The job is moved back to *delayed* (doesn't use up an attempt) and its work dir is **kept**. Before, it failed, retried and then deleted the partial recording. |
| Before HLS -> MP4 conversion | Waits until free space ≥ segments size + 5% instead of failing halfway. |
| After conversion, tenant has `saveHLS: false` | Segments are deleted right away, so tmp holds 1× instead of 2× while waiting for upload. |
| Finalize, tmp and storage on the same filesystem | MP4 is moved with `rename` (instant, no second copy). |
| Orphaned work dirs | Every 30 min, dirs untouched for 24 h that no unfinished or failed job references are deleted. |

YouTube upload and finalize are never paused: they are what frees space.

Live catch-up depends on the platform keeping the VOD playlist. Twitch does. For
Kick it depends on what the source URL points to; check it before relying on it.

### Sizing rule of thumb

Free tmp space needs to be at least:
`largest single live stream × 2 + (number of streams that can end at the same time) × typical stream size`.
If every live stream is waiting for space at once, nothing frees space by itself;
the jobs wait (no data is lost while Twitch keeps the VODs) until you add space
or remove something.

### Config

```env
TMP_LOW_FREE_GB=50
TMP_CRITICAL_FREE_GB=10
```

## Admin jobs API

All routes need the admin API key (`Authorization: Bearer archive_...` or
`X-API-Key`). Base path: `/api/v1`.

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/admin/jobs/queues` | Every queue (including `vod_standard_<tenantId>`) with counts per state and `isPaused` |
| GET | `/admin/jobs?queue=&state=&tenantId=&vodId=&start=&limit=` | List jobs newest first. `state` is comma-separated: `active, waiting, waiting-children, prioritized, delayed, failed, completed`. Paging (`start`) only applies when `queue` is given. |
| GET | `/admin/jobs/:queue/:jobId` | Detail: data, options, progress, logs, stacktrace, return value, parent, `cancelAck` |
| POST | `/admin/jobs/:queue/:jobId/retry` | Retry a failed or completed job |
| POST | `/admin/jobs/:queue/:jobId/promote` | Run a delayed job now (including one waiting for disk) |
| POST | `/admin/jobs/:queue/:jobId/cancel` | Body `{ "mode": "stop" \| "abort" }`. Active jobs only. `stop` on a live job ends recording and continues the pipeline with what was captured; `abort` fails it and deletes its tmp files. Returns 202; `cancelAck` on the detail shows when a worker picked it up. |
| DELETE | `/admin/jobs/:queue/:jobId` | Remove a non-running job (409 if active: cancel first) |
| POST | `/admin/jobs/queues/:queue/pause` / `resume` | Global queue pause. While paused, the enqueue helper **skips** new jobs for that queue rather than queueing them. |
| POST | `/admin/jobs/queues/:queue/clean` | Body `{ "state": "completed" \| "failed", "graceMs": 0, "limit": 1000 }` |
| GET | `/admin/system/tmp` | Tmp free space, pressure level, and work dirs sorted by size |
| POST | `/admin/system/tmp/cleanup` | Body `{ "maxAgeHours": 24 }`. Run the orphan janitor now |

`/api/v1/health` now also reports `tmpDisk` and returns `degraded` at critical pressure.

### Job retention

Queues that kept finished jobs forever (YouTube, finalize, DMCA, copy, chat) now
keep the last 500 or 7 days. `vod_live` and `monitor` still remove jobs as soon as
they finish, so a failed live job won't appear in the list after it fails for the
last time. Keeping them would change monitor behaviour: `handleOffline` marks a VOD
offline when it finds an exhausted failed live job, where today it re-queues.
