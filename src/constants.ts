// ── YouTube ──────────────────────────────────────────────────────────────────
export const YouTube = {
  /** 12 hours - 1 second (720 minutes) */
  MAX_DURATION: 43_199,
  CATEGORY_ID: '20', // Gaming
  REDIRECT_URI: 'https://developers.google.com/oauthplayground',
  /** Default VOD split duration in seconds (max duration) */
  DEFAULT_SPLIT_DURATION: 43_199,
  /** YouTube title character limit */
  TITLE_MAX_LENGTH: 100,
} as const;

// ── VOD / Live Worker ────────────────────────────────────────────────────────
export const Vod = {
  LIVE_HEADROOM: 2,
  /** Minimum concurrent live workers regardless of tenant count; ensures adequate throughput for high-traffic channels */
  LIVE_MIN_CONCURRENCY: 50,
  DURATION_TOLERANCE_SECONDS: 1,
} as const;

// ── Chat Download ────────────────────────────────────────────────────────────
export const Chat = {
  BATCH_SIZE: 2500,
  RATE_LIMIT_MS: 70,
  MAX_RETRIES: 2,
  RETRY_DELAY_MS: 1_000,
} as const;

// ── HLS ──────────────────────────────────────────────────────────────────────
export const Hls = {
  POLL_INTERVAL_MS: 60_000,
  MAX_CONSECUTIVE_ERRORS: 12,
  NO_CHANGE_THRESHOLD: 10,
  SEGMENT_RETRY_ATTEMPTS: 2,
  SEGMENT_CONCURRENCY: 5,
} as const;

// ── Cache TTLs (seconds) ────────────────────────────────────────────────────
export const Cache = {
  /** 5 mins for individual details */
  DETAILS_TTL: 5 * 60,
  /** 5 mins for list queries */
  VOD_LIST_TTL: 5 * 60,
  /** 15 seconds for live status/duration */
  VOD_VOLATILE_TTL: 15,
  /** 1 day for emotes */
  EMOTE_TTL: 24 * 60 * 60,
  /** 1 day for badges */
  BADGES_TTL: 24 * 60 * 60,
  /** 3 days for chat cache */
  CHAT_TTL: 3 * 24 * 60 * 60,
  /** 5 mins for tenant list/detail cache */
  TENANT_LIST_TTL: 5 * 60,
  /** Cap paginated list cache to prevent tag explosion */
  MAX_PAGES: 10_000,
} as const;

// ── Cache Stale-While-Revalidate ────────────────────────────────────────────
export const CacheSwr = {
  /** Revalidate when 80% of TTL has elapsed */
  STALE_RATIO: 0.8,
  /** 5 minutes */
  FAILURES_TTL_MS: 5 * 60 * 1_000,
  /** Max revalidation failures before skipping retries */
  MAX_FAILURES: 3,
} as const;

// ── Cache Inflight Tracking ─────────────────────────────────────────────────
export const CacheInflight = {
  /** 30 seconds max for in-flight requests */
  TIMEOUT_MS: 30_000,
  /** Max concurrent in-flight requests per process */
  CACHE_MAX: 1000,
  /** 5s backoff window after fetch failure to avoid amplifying failures */
  FAILURE_BACKOFF_MS: 5000,
} as const;

// ── Config Cache ─────────────────────────────────────────────────────────────
export const ConfigCache = {
  /** 1 hour */
  TTL: 3600,
} as const;

// ── Cache Tag TTL Buffer ────────────────────────────────────────────────────
export const CacheTag = {
  /** 1 minute grace period past cache TTL */
  TTL_BUFFER_MS: 60_000,
} as const;

// ── Heuristic Routing ────────────────────────────────────────────────────────
export const Routing = {
  /** New internal IDs are below this threshold; legacy platform IDs are >= this */
  LEGACY_ID_THRESHOLD: 1_000_000,
} as const;

// ── Database ─────────────────────────────────────────────────────────────────
export const Db = {
  /** PostgreSQL integer column limit */
  INT32_MAX: 2_147_483_647,
  POOL_IDLE_TIMEOUT_MS: 15 * 60 * 1_000,
  POOL_MAX_PER_TENANT: 10,
  POOL_GLOBAL_MAX_CONNECTIONS: 800,
  POOL_CLEANUP_INTERVAL_MS: 5 * 60 * 1_000,
  QUERY_TIMEOUT_MS: 10_000,
} as const;

// ── Kick API ─────────────────────────────────────────────────────────────────
export const Kick = {
  API_TIMEOUT_MS: 30_000,
  LIVE_API_TIMEOUT_MS: 30_000,
  API_BASE: 'https://kick.com',
  /** Web API host for the WebVideo list and the stream playback endpoint. */
  WEB_API_BASE: 'https://web.kick.com',
  SUBCATEGORIES_URL: 'https://kick.com/api/v1/subcategories',
  CHAT_BLOCK_DURATION_MS: 5 * 60 * 1000,
  CHAT_API_TIMEOUT_MS: 15_000,
  CHAT_FETCH_CONCURRENCY: 4,
  CHAT_FETCH_CHUNK_SIZE: 50, // Keep chunks manageable.
  CHAT_FETCH_STEP_SECONDS: 5,
  /** Global pace for Kick chat requests, shared across all worker instances via Redis. */
  CHAT_FETCH_LIMIT_POINTS: 40,
  CHAT_FETCH_LIMIT_DURATION_S: 10,
  /** Per-bucket 429 retry budget before the chat job fails (BullMQ then resumes from the last persisted offset). */
  CHAT_RETRY_MAX_ATTEMPTS: 6,
  CHAT_RETRY_BASE_DELAY_MS: 15_000,
  CHAT_RETRY_MAX_DELAY_MS: 120_000,
} as const;

// ── FlareSolverr ─────────────────────────────────────────────────────────────
export const Flaresolverr = {
  TIMEOUT_MS: 5 * 60 * 1_000,
  HEALTH_CACHE_TTL_MS: 30_000,
  /** Sessions per pool (shared and per-tenant). */
  SESSION_POOL_SIZE: 3,
  /** Prefix for all deterministic FlareSolverr session IDs owned by archive. */
  SESSION_ID_PREFIX: 'archive',
} as const;

// ── Encryption ───────────────────────────────────────────────────────────────
export const Encryption = {
  /** AES-256 requires exactly 32 bytes */
  KEY_LENGTH: 32,
  /** Recommended for GCM mode */
  IV_LENGTH: 12,
  AUTH_TAG_LENGTH: 16,
} as const;

// ── Cloudflare ───────────────────────────────────────────────────────────────
export const Cloudflare = {
  /** 7 days */
  IP_RANGES_TTL: 86_400 * 7,
} as const;

// ── Logs / Comments ──────────────────────────────────────────────────────────
export const Logs = {
  BUCKET_SIZE: 60,
  BUCKET_LIMIT: 10000,
  /** Minimum historical messages to pre-fill UI on scrub */
  TARGET_PAST: 20,
  /** Minimum future messages to prevent client API spam */
  TARGET_FUTURE: 30,
  /** Maximum buckets to scan in either direction (4 minutes) */
  MAX_EXPANSION: 4,
  /** Time padding for legacy VODs without started_at (milliseconds) */
  LEGACY_PADDING_MS: 30 * 24 * 60 * 60 * 1000,
} as const;

// ── Discord Alerts ───────────────────────────────────────────────────────────
export const DiscordAlert = {
  /** Max characters for embedded field values */
  FIELD_VALUE_TRUNCATE: 500,
  /** Retry attempts for Discord webhook requests */
  WEBHOOK_RETRY_ATTEMPTS: 6,
  /** Base delay for Discord webhook retries (ms) */
  WEBHOOK_RETRY_BASE_DELAY_MS: 2_000,
  /** Max delay for Discord webhook retries (ms) */
  WEBHOOK_RETRY_MAX_DELAY_MS: 30_000,
  /** Max concurrent in-flight requests per webhook URL */
  WEBHOOK_CONCURRENCY: 1,
  /** Discord webhook request timeout */
  WEBHOOK_TIMEOUT_MS: 30_000,
} as const;

// ── Token Health ─────────────────────────────────────────────────────────────
export const Token = {
  MAX_FAILURES: 3,
  TWITCH_FAILURE_KEY: 'twitch',
} as const;

// ── Monitor ──────────────────────────────────────────────────────────────────
export const Monitor = {
  TWITCH_BATCH_JOB_ID: 'monitor_twitch_batch',
  TENANT_POLL_INTERVAL_MS: 60_000,
  TWITCH_BATCH_POLL_INTERVAL_MS: 60_000,
  POLL_JITTER_RANGE: 0.4,
  /**
   * A stream has been live this long and its VOD object is still unresolvable
   * on the platform — treat the VOD as deleted and mark it offline.
   */
  LIVE_VOD_MISSING_GRACE_MS: 10 * 60_000,
} as const;

// ── Twitch API ───────────────────────────────────────────────────────────────
export const Twitch = {
  HELIX_BASE_URL: 'https://api.twitch.tv/helix',
  GQL_URL: 'https://gql.twitch.tv/gql',
  TOKEN_URL: 'https://id.twitch.tv/oauth2/token',
  USHER_BASE_URL: 'https://usher.ttvnw.net/vod',
  USHER_V2_BASE_URL: 'https://usher.ttvnw.net/vod/v2',
  USHER_ORIGIN: 'https://usher.ttvnw.net',
  GQL_CLIENT_ID: 'kimne78kx3ncx6brgo4mv6wki5h1ko',
  BACKUP_GQL_CLIENT_ID: 'kd1unb4b3q4t58fwlpcbzcbnm76a8fp',
  /** Max user_id query params per /streams request. */
  STREAMS_BATCH_SIZE: 100,
  /** Max `first` value per Helix /videos request. */
  VODS_PAGE_SIZE: 100,
  /** Helix /videos `type` filter for VODs only (excludes highlights and uploads). */
  VIDEO_TYPE_ARCHIVE: 'archive',
  /** Redis key for shared app access token */
  REDIS_TOKEN_KEY: 'twitch:app_token',
  /** Redis lock key for distributed token refresh */
  REDIS_LOCK_KEY: 'twitch:token:refreshing',
  /** Lock TTL in seconds */
  LOCK_TTL: 30,
  /** Twitch GraphQL request timeout */
  GQL_TIMEOUT_MS: 30_000,
} as const;

// ── Emote APIs ───────────────────────────────────────────────────────────────
export const Emote = {
  FFZ_API_BASE: 'https://api.frankerfacez.com/v1/room/id',
  BTTV_API_BASE: 'https://api.betterttv.net/3/cached',
  SEVENTV_API_BASE: 'https://7tv.io/v3',
} as const;

// ── HTTP / Retry ─────────────────────────────────────────────────────────────
export const Http = {
  DEFAULT_ATTEMPTS: 3,
  DEFAULT_BASE_DELAY_MS: 1_000,
  DEFAULT_MAX_DELAY_MS: 30_000,
  /**
   * Max concurrent connections for segment download agent.
   * HLS segment downloads are short-lived (~1s each) and highly concurrent —
   * a single video stream can have hundreds of segments fetched simultaneously.
   * The undici Agent reuses connections rapidly for these transient requests,
   * so the high ceiling does not hold persistent connections open.
   */
  SEGMENT_DOWNLOAD_MAX_CONNECTIONS: 5000,
  SEGMENT_DOWNLOAD_PIPELINING: 1,
  /** TCP connect timeout for default HTTP agent */
  CONNECT_TIMEOUT_MS: 30_000,
  /** Keep-alive timeout for persistent connection pools */
  KEEP_ALIVE_TIMEOUT_MS: 10_000,
  /** Stagger delay between tenant processing at startup */
  TENANT_STAGGER_MS: 500,
} as const;

// ── HTTP / Persistent Connection Pools ───────────────────────────────────────
export const HttpPools = {
  /** Max persistent connections for Twitch GraphQL API (chapters, comments, tokens) */
  TWITCH_GQL_MAX_CONNECTIONS: 200,
  /** Max persistent connections for Twitch Helix REST API */
  TWITCH_API_MAX_CONNECTIONS: 200,
  /** Max persistent connections for Twitch Usher (HLS playlists) */
  TWITCH_USHER_MAX_CONNECTIONS: 200,
  /** Max persistent connections for Discord webhook alerts */
  DISCORD_MAX_CONNECTIONS: 20,
} as const;

// ── HTTP / Server ────────────────────────────────────────────────────────────
export const Server = {
  /** 25MB request body limit */
  BODY_LIMIT: 25 * 1024 * 1024,
  /** 10KB response compression threshold */
  COMPRESSION_THRESHOLD: 10240,
  /** Grace period before force-exit on SIGTERM/SIGINT */
  SHUTDOWN_TIMEOUT_MS: 5_000,
  /** Health check endpoint timeout */
  HEALTH_TIMEOUT_MS: 30_000,
} as const;

// ── Redis ────────────────────────────────────────────────────────────────────
export const RedisBatch = {
  /** Pipeline chunk size for tag registration */
  CHUNK_SIZE: 50,
  /** SSCAN COUNT for tag invalidation iteration */
  SCAN_COUNT: 50,
} as const;

// ── Full-Text Search ─────────────────────────────────────────────────────────
export const Fts = {
  /** Max words in a single fts query to prevent massive tsquery strings */
  MAX_WORDS: 20,
} as const;

// ── Cache ────────────────────────────────────────────────────────────────────
export const CacheRefresh = {
  /** Pre-fetch threshold — refresh if TTL remaining is under 1 hour */
  TTL_REMAINING_THRESHOLD: 3_600,
} as const;

// ── Job IDs ────────────────────────────────────────────────────────────────────
export const Jobs = {
  LIVE_HLS_JOB_PREFIX: 'live_hls_',
  YOUTUBE_JOB_PREFIX: 'youtube_',
  VOD_JOB_PREFIX: 'vod_',
  CHAT_JOB_PREFIX: 'chat_',
  DMCA_JOB_PREFIX: 'dmca_',
  FINALIZE_JOB_PREFIX: 'finalize_',
  COPY_JOB_PREFIX: 'copy_',
  BACKFILL_JOB_PREFIX: 'backfill_',
  /** Number of most-recent finished jobs retained in standard VOD download queues for post-mortem debugging. */
  FINISHED_JOB_RETENTION_COUNT: 100,
  /** Finished jobs kept per queue for queues that had no retention limit (admin visibility without unbounded Redis growth). */
  ADMIN_VISIBLE_RETENTION_COUNT: 500,
  /** Max age (seconds) of finished jobs kept for admin visibility: 7 days. */
  ADMIN_VISIBLE_RETENTION_AGE_S: 7 * 24 * 60 * 60,
  /** Redis pub/sub channel the API uses to ask worker processes to cancel an active job. */
  CANCEL_CHANNEL: 'jobs:cancel',
  /** Cancel reason: live jobs stop recording and keep what was captured (convert + continue the pipeline). */
  CANCEL_REASON_STOP: 'stop',
  /** Cancel reason: abort the job outright and discard its work dir. */
  CANCEL_REASON_ABORT: 'abort',
  /** Max jobs returned per page by the admin jobs API. */
  ADMIN_LIST_MAX_LIMIT: 200,
} as const;

// ── Disk / tmp space ─────────────────────────────────────────────────────────
export const Disk = {
  /** How often the worker disk guard samples free space on TMP_PATH. */
  GUARD_INTERVAL_MS: 15_000,
  /** statfs results are cached this long so hot loops don't hammer the filesystem. */
  STAT_CACHE_MS: 5_000,
  /** How long a job sleeps between free-space checks while waiting for space. */
  WAIT_POLL_MS: 30_000,
  /** Longest delay between retries of a job parked because TMP_PATH was full. */
  MAX_DISK_FULL_DELAY_MS: 30 * 60_000,
  /** Resume paused workers only once free space is this much above the low threshold (hysteresis). */
  RESUME_MARGIN_GB: 5,
  /** Extra free space required on top of the segment size before an HLS -> MP4 conversion starts. */
  CONVERSION_HEADROOM_FACTOR: 1.05,
  /** How often the tmp janitor looks for orphaned work dirs. */
  JANITOR_INTERVAL_MS: 30 * 60_000,
  /** A work dir untouched for this long and not referenced by any queued/active job is deleted. */
  ORPHAN_MAX_AGE_HOURS: 24,
} as const;
