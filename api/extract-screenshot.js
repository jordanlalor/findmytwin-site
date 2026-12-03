// POST /api/extract-screenshot
// Body: { images: ["data:image/png;base64,...", ...] }  (1–6 images, each ≤ 8MB)
// Reads Spotify Wrapped / Audio Twin screenshots with Claude vision and returns
// whatever form fields it can confidently read. Images are processed in memory
// only — never stored or logged.

const MAX_IMAGES = 6;
const MAX_BYTES = 8 * 1024 * 1024;
const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];

const PROMPT = `You are reading a screenshot from Spotify — usually Spotify Wrapped 2026, or the in-app "Taste profile" screen (opened by
tapping your profile picture, top left), which lists the genres, artists and moods/vibes that shape your recommendations.
A Taste profile is a written paragraph (e.g. "Your music leans heavily toward EDM and dance pop, with a melodic, buoyant
electronic sound running through Kygo, Frank Walker…"). From it return:
  "tasteGenres": every genre/style it names, split into single genre names, most emphasized first
                 (e.g. ["EDM", "dance pop", "pop punk", "tropical house", "melodic bass", "alternative hip-hop", "country pop"]),
  "tasteArtists": every artist it names, in order,
  "tasteVibes": 3–8 short lowercase words describing the SOUND/feel (e.g. ["melodic", "buoyant", "punchy", "big choruses", "offbeat"]).
Also copy tasteGenres into "genres" and tasteArtists into "artists". Wrapped has many card types — e.g. the summary card
(Top Artists, Top Songs, Minutes Listened, Top Genre), "Your Top Moments" (top artist + fan percentile, top song + play count,
top podcast + fan percentile, top album + minutes), a minutes-listened card ("top X% of listeners"), "Listening Age"
(your musical age, and how it changed since last year), "Your top albums", "Top Playlists", the "Intro Track" (first song
you played this year), "Sound Status" (one of six statuses), "Listening Place" (a location whose vibe matches yours),
"Your Year as a Book" (a book title), "Time Machine" (past years), Top Artist Trading Cards (per-artist stats), Listening
Receipts (top items with monthly breakdowns), and the "Audio Twin" reveal (which describes ANOTHER listener: city, age,
star sign, most common time of day they listen, when they joined — plus a gift song from their top tracks).

Return ONLY a JSON object — no prose, no markdown fences. Include only keys whose values you can clearly read on THIS
screenshot. Never guess or invent values.

Possible keys:
{
  "screenType": "twin_reveal" | "wrapped_card" | "other",

  // Personal details (on a twin_reveal these describe the TWIN, not the user)
  "age": number, "country": string, "city": string,
  "sign": string (zodiac / star sign, e.g. "Leo"),
  "joinYear": number (year they joined Spotify),
  "listeningTime": string (most common time of day they listen, e.g. "late night", "morning"),

  // Audio Twin reveal only
  "connectArtists": array of strings (artists Spotify said connect the two of you),
  "sharedGenre": string, "overlapCount": number,
  "libraryArtist": string, "librarySong": string (the gift song from the twin's top tracks, "Title — Artist" if both shown),

  // The user's OWN Wrapped (never from a twin_reveal)
  "genres": array of strings (top genre(s), most important first),
  "artists": array of strings (top artists, in order),
  "songs": array of strings (top song titles, in order),
  "albums": array of strings (top albums, in order),
  "topPlaylists": array of strings (top playlists, in order),
  "podcasts": array of strings, "audiobooks": array of strings,
  "minutesListened": number,
  "listenerPercentile": string (e.g. "top 0.5%" of all listeners),
  "listeningAge": number,
  "listeningAgeChange": string (how the listening age changed since last year, e.g. "+3 years" or "was 31"),
  "listeningClub": string (Wrapped club / listening style / listening personality name),
  "topArtistFanPercentile": string (e.g. "top 0.5%"),
  "topSongPlays": number (play count of the #1 song),
  "topAlbumMinutes": number,
  "firstSong": string (Intro Track: first song played this year, "Title — Artist" if both shown),
  "yearAsBook": string (the "Your Year as a Book" title),
  "soundStatus": string, "listeningPlace": string, "timeMachine": string,

  "otherStats": object mapping a short lowercase label to a string or number for ANY other stat about the user that
                is clearly readable and not covered above. Use it to capture everything else. Omit if nothing.
}

Always include "screenType". If nothing is readable, return just {"screenType": "other"}.`;

const STRING_KEYS = ["country", "city", "sign", "sharedGenre", "libraryArtist", "librarySong", "listeningTime", "yearAsBook", "listeningAgeChange",
  "listenerPercentile", "listeningClub", "topArtistFanPercentile", "firstSong", "soundStatus", "listeningPlace", "timeMachine"];
const NUMBER_KEYS = ["age", "joinYear", "overlapCount", "minutesListened", "listeningAge", "topSongPlays", "topAlbumMinutes"];
const ARRAY_KEYS = ["genres", "artists", "connectArtists", "songs", "albums", "podcasts", "audiobooks", "topPlaylists", "tasteGenres", "tasteArtists", "tasteVibes"];
// Only ever about the user themself — never taken from a twin screen.
const SELF_ONLY = ["genres", "artists", "songs", "albums", "podcasts", "audiobooks", "minutesListened", "listenerPercentile",
  "listeningAge", "listeningClub", "topArtistFanPercentile", "topSongPlays", "topAlbumMinutes", "firstSong", "soundStatus",
  "listeningPlace", "timeMachine", "topPlaylists", "yearAsBook", "listeningAgeChange", "tasteGenres", "tasteArtists", "tasteVibes", "otherStats"];

function parseDataUrl(s) {
  if (typeof s !== "string") return null;
  const m = /^data:([a-z0-9.+\/-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(s);
  if (!m) return null;
  const data = m[2].replace(/\s/g, "");
  const bytes = Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
  return { mediaType: m[1].toLowerCase(), data, bytes };
}

// Keep only well-typed, reasonably sized values from the model's output.
function clean(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  if (["twin_reveal", "wrapped_card", "wrapped_summary", "other"].includes(raw.screenType)) out.screenType = raw.screenType;
  for (const k of STRING_KEYS) {
    if (typeof raw[k] === "string" && raw[k].trim()) out[k] = raw[k].trim().slice(0, 120);
  }
  for (const k of NUMBER_KEYS) {
    const n = typeof raw[k] === "string" ? Number(raw[k]) : raw[k];
    if (typeof n === "number" && Number.isFinite(n)) out[k] = Math.round(n);
  }
  for (const k of ARRAY_KEYS) {
    if (Array.isArray(raw[k])) {
      const arr = raw[k].filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim().slice(0, 120)).slice(0, 10);
      if (arr.length) out[k] = arr;
    }
  }
  // Catch-all for stats that don't have a column yet: up to 15 short label -> string/number pairs.
  if (raw.otherStats && typeof raw.otherStats === "object" && !Array.isArray(raw.otherStats)) {
    const other = {};
    for (const [k, v] of Object.entries(raw.otherStats).slice(0, 15)) {
      const key = String(k).trim().toLowerCase().slice(0, 40);
      if (!key) continue;
      if (typeof v === "number" && Number.isFinite(v)) other[key] = v;
      else if (typeof v === "string" && v.trim()) other[key] = v.trim().slice(0, 80);
    }
    if (Object.keys(other).length) out.otherStats = other;
  }
  return out;
}

function parseModelJson(text) {
  const t = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(t); } catch (_) {}
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a !== -1 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch (_) {} }
  return null;
}

async function extractOne(img, apiKey) {
  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 1500,
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } },
          { type: "text", text: PROMPT },
        ],
      }],
    }),
  });
  if (!resp.ok) throw new Error("anthropic " + resp.status);
  const json = await resp.json();
  const text = (json.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
  return clean(parseModelJson(text));
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  // Light abuse guard: browsers must call this from the site itself.
  const origin = req.headers.origin;
  if (origin) {
    let originHost = "";
    try { originHost = new URL(origin).host; } catch (_) {}
    if (originHost !== req.headers.host) return res.status(403).json({ error: "Forbidden" });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: "Server not configured" });

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (_) { body = null; } }
  const images = body && Array.isArray(body.images) ? body.images : null;
  if (!images || images.length === 0) return res.status(400).json({ error: "No images provided" });
  if (images.length > MAX_IMAGES) return res.status(400).json({ error: "Too many images (max " + MAX_IMAGES + ")" });

  const parsed = [];
  for (const s of images) {
    const img = parseDataUrl(s);
    if (!img || !ALLOWED_TYPES.includes(img.mediaType)) return res.status(400).json({ error: "Unsupported image" });
    if (img.bytes > MAX_BYTES) return res.status(413).json({ error: "Image too large (max 8MB)" });
    parsed.push(img);
  }

  const results = await Promise.all(parsed.map((img) => extractOne(img, apiKey).catch((e) => {
    console.error("extract failed:", e.message); // message only — never the image
    return {};
  })));

  // Merge: first non-null value wins. Personal details are bucketed by whose
  // screen they came from, so a twin screen + your own Wrapped don't mix:
  //   twin_reveal screens -> top-level keys (twin's details)
  //   other screens       -> `self` (your details) when a twin screen is also present
  const PERSONAL = ["age", "country", "city", "sign", "joinYear", "listeningTime"];
  const merged = {};
  const self = {};
  const isTwinReveal = results.some((r) => r.screenType === "twin_reveal");
  const put = (obj, k, v) => { if (obj[k] == null && v != null) obj[k] = v; };
  for (const r of results) {
    const twinScreen = r.screenType === "twin_reveal";
    for (const [k, v] of Object.entries(r)) {
      if (k === "screenType") continue;
      if (twinScreen && SELF_ONLY.includes(k)) continue; // the twin's own taste/stats aren't yours
      if (k === "otherStats") { merged.otherStats = Object.assign({}, v, merged.otherStats || {}); continue; }
      if (PERSONAL.includes(k) && isTwinReveal && !twinScreen) put(self, k, v);
      else put(merged, k, v);
    }
  }
  merged.isTwinReveal = isTwinReveal;
  if (Object.keys(self).length) merged.self = self;
  return res.status(200).json(merged);
};

module.exports.config = { maxDuration: 30 };
