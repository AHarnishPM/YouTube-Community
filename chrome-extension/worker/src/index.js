// Server side of the extension. It holds the YouTube API key and Firebase service account, so neither ships
// in the extension, and it's the only thing that can read or write the database.
import privacyPolicy from "./privacy.html";

// /videos/{videoId}, optionally followed by /content, /notes, /notes/{noteId}, or /transcript.
const VIDEO_PATH = /^\/videos\/([A-Za-z0-9_-]{11})(?:\/(content|notes|transcript)(?:\/([^/]+))?)?$/;

// How often comments are refreshed, by the video's age: new videos get comments quickly, so refresh them more.
const COMMENTS_REFRESH_SCHEDULE = [
  { videoAgeUnder: 60 * 60 * 1000, refreshEvery: 5 * 60 * 1000 }, // first hour: every 5 minutes
  { videoAgeUnder: 24 * 60 * 60 * 1000, refreshEvery: 30 * 60 * 1000 }, // first day: every 30 minutes
];
const COMMENTS_REFRESH_MS = 3 * 60 * 60 * 1000; // after that: every 3 hours
// A full rescan re-reads every comment, picking up new like counts and dropping deleted comments. Between
// full rescans, refreshes only add newly posted comments. YouTube's API policies also require stored API data
// to be refreshed or deleted within 30 days (see deleteExpiredData).
const FULL_RESCAN_MS = 3 * 24 * 60 * 60 * 1000;
const RETENTION_MS = 29 * 24 * 60 * 60 * 1000;
// Overlap the previous refresh slightly in case clocks disagree.
const CLOCK_SKEW_MS = 60 * 1000;

// Free Workers allow 50 outgoing requests per call, so long scans continue over several calls from the extension.
const PAGES_PER_CALL = 10;
const MAX_SCAN_PAGES = 100;
const ABANDONED_SCAN_MS = 10 * 60 * 1000;
// Stops refreshing (but keeps serving saved data) before the 10,000-unit daily YouTube quota runs out.
const DAILY_UNIT_BUDGET = 8000;

// Where each kind of expiring data lives under videos/{videoId}.
const EXPIRING_PATHS = {
  comments: ["comments"],
  commentScan: ["commentScan"],
  transcript: ["transcript"],
  chapters: ["chapters/creator", "chapters/auto"],
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/privacy") {
      return new Response(privacyPolicy, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }

    try {
      const match = url.pathname.match(VIDEO_PATH);
      if (!match) throw new HttpError(404, "not found");
      const [, videoId, action, noteId] = match;
      if (noteId !== undefined && action !== "notes") throw new HttpError(404, "not found");
      const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
      if (!(await allowed(env.REQUEST_LIMITER, ip))) throw new HttpError(429, "too many requests, try again in a minute");

      const route = `${request.method} ${action ?? ""}${noteId === undefined ? "" : "/{noteId}"}`;
      switch (route) {
        case "GET ":
          return json(await getVideo(env, videoId, ip));
        case "POST content":
          return json(await saveContent(env, videoId, request));
        case "GET notes":
          return json(await getNotes(env, videoId));
        case "POST notes":
          return json(await addNotes(env, videoId, request));
        case "DELETE notes/{noteId}":
          return json(await deleteNote(env, videoId, noteId, request));
        case "GET transcript":
          return json(await getTranscript(env, videoId, request));
        default:
          throw new HttpError(405, "method not allowed");
      }
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: "server error" }, 500);
    }
  },

  async scheduled(_event, env) {
    await deleteExpiredData(env);
  },
};

async function allowed(limiter, key) {
  if (!limiter) {
    console.warn("rate limiter binding is missing; check wrangler.toml");
    return true;
  }
  return (await limiter.limit({ key })).success;
}

// ---------- Firebase ----------

let cachedAccessToken = null;

function base64url(data) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Signs in as the service account, which has full database access regardless of the security rules.
async function getAccessToken(env) {
  if (cachedAccessToken && Date.now() < cachedAccessToken.expiresAt) return cachedAccessToken.token;

  const account = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: account.client_email,
      scope: "https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    })
  );
  const pem = account.private_key.replace(/-----[^-]+-----|\s/g, "");
  const key = await crypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(atob(pem), (c) => c.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${header}.${claims}`));

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${base64url(signature)}`,
    }),
  });
  if (!res.ok) throw new Error(`service account sign-in failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  cachedAccessToken = { token: data.access_token, expiresAt: Date.now() + (data.expires_in - 60) * 1000 };
  return cachedAccessToken.token;
}

async function db(env, method, path, { body, query } = {}) {
  const url = new URL(`${env.FIREBASE_DATABASE_URL.replace(/\/$/, "")}/${path}.json`);
  for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${await getAccessToken(env)}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`database ${method} /${path} failed: ${res.status} ${await res.text()}`);
  return res.json();
}

// A root-level PATCH writes every listed path in one atomic update; null deletes a path.
const updatePaths = (env, updates) => db(env, "PATCH", "", { body: updates });

// ---------- YouTube Data API ----------

function quotaDay() {
  // YouTube's quota resets at midnight Pacific time.
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
}

async function youtube(env, resource, params) {
  const query = new URLSearchParams({ ...params, key: env.YOUTUBE_API_KEY });
  const res = await fetch(`https://www.googleapis.com/youtube/v3/${resource}?${query}`);
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(`YouTube ${resource} request failed: ${res.status} ${data?.error?.message ?? ""}`);
    err.reason = data?.error?.errors?.[0]?.reason;
    throw err;
  }
  return data;
}

// Resolves to undefined if the video doesn't exist. durationSeconds is null if it has no fixed length (live
// streams). Asking for both parts still costs 1 quota unit.
async function fetchVideoDetails(env, videoId) {
  const data = await youtube(env, "videos", {
    part: "contentDetails,snippet",
    id: videoId,
    fields: "items(contentDetails/duration,snippet/publishedAt)",
  });
  const item = data.items?.[0];
  if (!item) return undefined;
  const iso = item.contentDetails?.duration ?? "";
  const [, days, hours, minutes, seconds] = iso.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/) ?? [];
  const total = Number(days ?? 0) * 86400 + Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0);
  return { durationSeconds: total || null, videoPublishedAt: Date.parse(item.snippet?.publishedAt) || null };
}

function commentsRefreshMs(videoPublishedAt, now) {
  const age = videoPublishedAt ? now - videoPublishedAt : Infinity;
  return COMMENTS_REFRESH_SCHEDULE.find((step) => age < step.videoAgeUnder)?.refreshEvery ?? COMMENTS_REFRESH_MS;
}

// Matches m:ss, mm:ss, mmm:ss, and h:mm:ss, but not pieces of longer runs like 1:2:3:45.
const TIMESTAMP_PATTERN = /(?<![\d:])(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)(?![\d:])/g;

// Out-of-range matches are skipped since they're probably not timestamps (e.g. "9:45 am").
function firstTimestampSeconds(text, durationSeconds) {
  for (const [, hours, minutes, seconds] of text.matchAll(TIMESTAMP_PATTERN)) {
    if (hours !== undefined && Number(minutes) >= 60) continue;
    const total = Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds);
    if (durationSeconds === null || total <= durationSeconds) return total;
  }
  return null;
}

// False for comments that are only timestamps, like "1:30" or "2:15!!", which say nothing on screen.
function hasTextBesidesTimestamps(text) {
  return text.replace(TIMESTAMP_PATTERN, "").replace(/[\s\p{P}]/gu, "").length > 0;
}

// One page is up to 100 top-level comments, newest first, and costs 1 quota unit. Only comments published at
// or after sinceMs (if set) count; reachedSince means older ones started appearing, so the scan can stop.
async function fetchCommentsPage(env, videoId, durationSeconds, pageToken, sinceMs) {
  const params = {
    part: "snippet",
    videoId,
    maxResults: "100",
    order: "time",
    textFormat: "plainText",
    fields: "nextPageToken,items(id,snippet(totalReplyCount,topLevelComment/snippet(authorDisplayName,textDisplay,likeCount,publishedAt)))",
  };
  if (pageToken) params.pageToken = pageToken;
  const data = await youtube(env, "commentThreads", params);
  const items = data.items ?? [];

  const newItems = sinceMs
    ? items.filter((item) => Date.parse(item.snippet.topLevelComment.snippet.publishedAt) >= sinceMs)
    : items;
  const comments = newItems
    .map((item) => {
      const comment = item.snippet.topLevelComment.snippet;
      return {
        id: item.id,
        author: comment.authorDisplayName,
        text: comment.textDisplay,
        timestamp: firstTimestampSeconds(comment.textDisplay, durationSeconds),
        likeCount: comment.likeCount,
        replyCount: item.snippet.totalReplyCount,
        publishedAt: comment.publishedAt,
      };
    })
    .filter((c) => c.timestamp !== null && hasTextBesidesTimestamps(c.text));

  return { comments, scanned: newItems.length, reachedSince: newItems.length < items.length, nextPageToken: data.nextPageToken ?? null };
}

// ---------- GET /videos/{id} ----------

// Firebase returns a stored list as an object instead of an array when it has gaps, so accept either.
const asList = (value) => (Array.isArray(value) ? value : Object.values(value ?? {}));
const mergeById = (...lists) => [...new Map(lists.flatMap(asList).map((c) => [c.id, c])).values()];

// Returns the saved timestamped comments, refreshing them first if they're due (see COMMENTS_REFRESH_SCHEDULE).
// scanning: true means the scan isn't finished and the extension should call again for more.
// nextRefreshAt: when asking again could bring new comments, so the extension can check while the video plays.
async function getVideo(env, videoId, ip) {
  const [storedComments, storedScan, expiry] = await Promise.all([
    db(env, "GET", `videos/${videoId}/comments`),
    db(env, "GET", `videos/${videoId}/commentScan`),
    db(env, "GET", `expiry/${videoId}`),
  ]);
  // Comments saved before the Worker existed have no fullScanAt; rescan them.
  const stored = storedComments?.fullScanAt === undefined ? null : storedComments;
  const now = Date.now();
  const view = (scan, saved = stored) => ({
    comments: mergeById(saved?.items, scan?.items),
    scanning: Boolean(scan),
    nextRefreshAt: saved && !scan ? saved.fetchedAt + commentsRefreshMs(saved.videoPublishedAt, now) : null,
    transcriptFetchedAt: expiry?.transcript ?? null,
    chaptersFetchedAt: expiry?.chapters ?? null,
  });

  let scan = storedScan && now - storedScan.updatedAt < ABANDONED_SCAN_MS ? storedScan : null;
  if (!scan) {
    if (stored && now - stored.fetchedAt < commentsRefreshMs(stored.videoPublishedAt, now)) return view(null);
    const full = !stored || now - stored.fullScanAt > FULL_RESCAN_MS;
    // Full scans are the expensive kind (up to 100 quota units), so they get their own tighter limit.
    if (full && !(await allowed(env.SCAN_LIMITER, ip))) return view(null);
    if (!(await hasQuota(env))) return view(null);

    // Comments saved before publish dates were tracked have no videoPublishedAt, so look it up once.
    let details = { durationSeconds: stored?.durationSeconds ?? null, videoPublishedAt: stored?.videoPublishedAt };
    if (full || !details.videoPublishedAt) {
      details = await fetchVideoDetails(env, videoId);
      if (details === undefined) throw new HttpError(404, "video not found");
      await spendQuota(env, 1);
    }
    scan = {
      startedAt: now,
      full,
      sinceMs: full ? 0 : stored.fetchedAt - CLOCK_SKEW_MS,
      durationSeconds: details.durationSeconds,
      videoPublishedAt: details.videoPublishedAt,
      pages: 0,
      scanned: 0,
      items: [],
    };
  } else if (!(await hasQuota(env))) {
    return view(null);
  }

  let done = false;
  let pagesThisCall = 0;
  try {
    while (!done && pagesThisCall < PAGES_PER_CALL) {
      const page = await fetchCommentsPage(env, videoId, scan.durationSeconds ?? null, scan.pageToken, scan.sinceMs || null);
      pagesThisCall++;
      scan.items = mergeById(scan.items, page.comments);
      scan.scanned += page.scanned;
      scan.pages++;
      scan.pageToken = page.nextPageToken;
      done = !page.nextPageToken || page.reachedSince || scan.pages >= MAX_SCAN_PAGES;
    }
  } catch (err) {
    if (err.reason !== "commentsDisabled") throw err;
    scan.items = [];
    done = true;
  } finally {
    if (pagesThisCall > 0) await spendQuota(env, pagesThisCall);
  }

  if (!done) {
    await updatePaths(env, {
      [`videos/${videoId}/commentScan`]: { ...scan, updatedAt: Date.now() },
      [`expiry/${videoId}/commentScan`]: scan.startedAt,
    });
    return view(scan);
  }

  const fullScanAt = scan.full ? scan.startedAt : stored.fullScanAt;
  const saved = {
    fetchedAt: scan.startedAt,
    fullScanAt,
    durationSeconds: scan.durationSeconds ?? null,
    videoPublishedAt: scan.videoPublishedAt ?? null,
    scannedCount: scan.full ? scan.scanned : stored.scannedCount + scan.scanned,
    items: scan.full ? scan.items : mergeById(stored.items, scan.items),
  };
  await updatePaths(env, {
    [`videos/${videoId}/comments`]: saved,
    [`videos/${videoId}/commentScan`]: null,
    [`expiry/${videoId}/comments`]: fullScanAt,
    [`expiry/${videoId}/commentScan`]: null,
  });
  return view(null, saved);
}

async function hasQuota(env) {
  const used = (await db(env, "GET", `quota/${quotaDay()}`)) ?? 0;
  return used + PAGES_PER_CALL + 1 <= DAILY_UNIT_BUDGET;
}

const spendQuota = (env, units) => updatePaths(env, { [`quota/${quotaDay()}`]: { ".sv": { increment: units } } });

// ---------- POST /videos/{id}/content ----------

const MAX_BODY_CHARS = 4_000_000;

function readNumber(value, { positive = false } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || (positive && value === 0)) {
    throw new HttpError(400, "invalid number");
  }
  return value;
}

function readString(value, maxLength, { optional = false } = {}) {
  if (optional && value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) throw new HttpError(400, "invalid text");
  return value;
}

function readArray(value, maxLength) {
  if (!Array.isArray(value) || value.length > maxLength) throw new HttpError(400, "invalid list");
  return value;
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY_CHARS) throw new HttpError(413, "request too large");
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

// Rebuilds the data from known fields only, so nothing unexpected can be written to the database.
function cleanTranscript(transcript) {
  if (transcript === null) return null;
  if (typeof transcript?.autoGenerated !== "boolean") throw new HttpError(400, "invalid transcript");
  return {
    languageCode: readString(transcript.languageCode, 35),
    autoGenerated: transcript.autoGenerated,
    lines: readArray(transcript.lines, 50000).map((line) => ({
      start: readNumber(line?.start),
      duration: readNumber(line?.duration),
      text: readString(line?.text, 2000),
    })),
  };
}

function cleanChapters(list) {
  return readArray(list, 500).map((chapter) => {
    const cleaned = { title: readString(chapter?.title, 300), start: readNumber(chapter?.start) };
    if (chapter.duration !== undefined) cleaned.duration = readNumber(chapter.duration);
    return cleaned;
  });
}

// Saves a transcript and/or chapters the extension read from YouTube. A missing field means it couldn't be
// fetched, so the saved copy is kept; a null transcript or empty chapter list means the video has none.
async function saveContent(env, videoId, request) {
  // Only accept data for videos the Worker has confirmed exist (when it first fetched their comments).
  const expiry = await db(env, "GET", `expiry/${videoId}`);
  if (!expiry?.comments && !expiry?.commentScan) throw new HttpError(409, "load the video's comments first");

  const body = await readJson(request);
  const now = Date.now();
  const updates = {};
  if (body.transcript !== undefined) {
    const transcript = cleanTranscript(body.transcript);
    updates[`videos/${videoId}/transcript`] = transcript && { ...transcript, fetchedAt: now };
    updates[`expiry/${videoId}/transcript`] = now;
  }
  if (body.chapters !== undefined) {
    for (const kind of ["creator", "auto"]) {
      const items = cleanChapters(body.chapters?.[kind]);
      updates[`videos/${videoId}/chapters/${kind}`] = items.length > 0 ? { fetchedAt: now, items } : null;
    }
    updates[`expiry/${videoId}/chapters`] = now;
  }
  if (Object.keys(updates).length > 0) await updatePaths(env, updates);
  return { saved: Object.keys(updates).filter((path) => path.startsWith("videos/")).length };
}

// ---------- Community notes: /videos/{id}/notes ----------

// Partners send this as "Authorization: Bearer <NOTES_TOKEN>" to add or delete notes and to read transcripts.
function requirePartnerToken(env, request) {
  const token = (request.headers.get("Authorization") ?? "").replace(/^Bearer /, "");
  const encoder = new TextEncoder();
  const [given, expected] = [encoder.encode(token), encoder.encode(env.NOTES_TOKEN ?? "")];
  if (!env.NOTES_TOKEN || given.length !== expected.length || !crypto.subtle.timingSafeEqual(given, expected)) {
    throw new HttpError(401, "wrong or missing NOTES_TOKEN");
  }
}

// Usable as a database key: Firebase keys can't contain . $ # [ ] /
const NOTE_ID_PATTERN = /^[A-Za-z0-9_:-]{1,128}$/;
const MAX_SOURCES = 5;

function readNoteId(value) {
  if (typeof value !== "string" || !NOTE_ID_PATTERN.test(value)) {
    throw new HttpError(400, "invalid note id: use 1-128 letters, digits, _ - or :");
  }
  return value;
}

// Only http(s) links, since the extension shows them as clickable links.
function readUrl(value) {
  const text = readString(value, 2000);
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new HttpError(400, "invalid source url");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new HttpError(400, "source urls must be http or https");
  return url.href;
}

function cleanSources(list) {
  if (list === undefined) return undefined;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_SOURCES) {
    throw new HttpError(400, `sources must be a list of 1-${MAX_SOURCES} sources`);
  }
  return list.map((source) => {
    const cleaned = { title: readString(source?.title, 300), url: readUrl(source?.url) };
    if (source.revision_id !== undefined) {
      if (!Number.isSafeInteger(source.revision_id) || source.revision_id < 0) throw new HttpError(400, "invalid revision_id");
      cleaned.revision_id = source.revision_id;
    }
    return cleaned;
  });
}

// GET: the video's notes, earliest first. Public, since the extension shows them to everyone.
async function getNotes(env, videoId) {
  const stored = await db(env, "GET", `videos/${videoId}/communityNotes`);
  const notes = Object.entries(stored ?? {})
    .map(([id, note]) => {
      const view = { id, text: note.text, start: note.start, duration: note.duration, sources: asList(note.sources) };
      if (note.author) view.author = note.author;
      return view;
    })
    .sort((a, b) => a.start - b.start);
  return { notes };
}

// POST: adds a list of notes. A note with an id replaces the saved note with that id, so pushing the same file
// again updates its notes instead of adding copies. A note without an id gets a random one. If any note is
// invalid, none are saved.
async function addNotes(env, videoId, request) {
  requirePartnerToken(env, request);

  const notes = readArray(await readJson(request), 200).map((note) => {
    const cleaned = {
      text: readString(note?.text, 1000),
      start: readNumber(note?.start),
      duration: readNumber(note?.duration, { positive: true }),
    };
    const author = readString(note.author, 100, { optional: true });
    if (author) cleaned.author = author;
    const sources = cleanSources(note.sources);
    if (sources) cleaned.sources = sources;
    const id = note.id === undefined ? crypto.randomUUID() : readNoteId(note.id);
    return { id, note: cleaned };
  });
  const ids = notes.map((n) => n.id);
  if (new Set(ids).size !== ids.length) throw new HttpError(400, "the same note id appears twice");
  if (notes.length === 0) return { ids: [], replaced: [] };

  // Replaced notes keep their original createdAt.
  const existing = (await db(env, "GET", `videos/${videoId}/communityNotes`)) ?? {};
  const updates = {};
  const replaced = [];
  for (const { id, note } of notes) {
    if (existing[id]) {
      replaced.push(id);
      note.createdAt = existing[id].createdAt ?? { ".sv": "timestamp" };
      note.updatedAt = { ".sv": "timestamp" };
    } else {
      note.createdAt = { ".sv": "timestamp" };
    }
    updates[`videos/${videoId}/communityNotes/${id}`] = note;
  }
  await updatePaths(env, updates);
  return { ids, replaced };
}

// DELETE /videos/{id}/notes/{noteId}
async function deleteNote(env, videoId, encodedNoteId, request) {
  requirePartnerToken(env, request);
  let noteId;
  try {
    noteId = readNoteId(decodeURIComponent(encodedNoteId));
  } catch (err) {
    throw err instanceof HttpError ? err : new HttpError(400, "invalid note id");
  }
  const path = `videos/${videoId}/communityNotes/${noteId}`;
  if ((await db(env, "GET", path, { query: { shallow: "true" } })) === null) throw new HttpError(404, "no note with that id");
  await updatePaths(env, { [path]: null });
  return { deleted: noteId };
}

// ---------- GET /videos/{id}/transcript ----------

// The transcript the extension saved for this video, for partners building notes offline.
async function getTranscript(env, videoId, request) {
  requirePartnerToken(env, request);
  const [transcript, fetchedAt] = await Promise.all([
    db(env, "GET", `videos/${videoId}/transcript`),
    db(env, "GET", `expiry/${videoId}/transcript`),
  ]);
  if (transcript) return { transcript: { ...transcript, lines: asList(transcript.lines) } };
  throw new HttpError(
    404,
    fetchedAt ? "this video has no transcript on YouTube" : "no transcript saved yet: open the video with the extension first"
  );
}

// ---------- Daily cleanup ----------

// Deletes YouTube data that hasn't been refreshed in 29 days. Community notes are never deleted.
async function deleteExpiredData(env) {
  const cutoff = Date.now() - RETENTION_MS;
  const updates = {};
  for (const [kind, paths] of Object.entries(EXPIRING_PATHS)) {
    // startAt=0 skips videos that don't have this kind of data at all.
    const expired = await db(env, "GET", "expiry", {
      query: { orderBy: JSON.stringify(kind), startAt: "0", endAt: String(cutoff), limitToFirst: "1000" },
    });
    for (const videoId of Object.keys(expired ?? {})) {
      for (const path of paths) updates[`videos/${videoId}/${path}`] = null;
      updates[`expiry/${videoId}/${kind}`] = null;
    }
  }

  const quota = await db(env, "GET", "quota", { query: { shallow: "true" } });
  for (const day of Object.keys(quota ?? {})) {
    if (day < quotaDay()) updates[`quota/${day}`] = null;
  }

  if (Object.keys(updates).length > 0) await updatePaths(env, updates);
  console.log(`cleanup removed ${Object.keys(updates).length} entries`);
}
