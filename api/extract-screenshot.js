// POST /api/extract-screenshot
// Body: { images: ["data:image/png;base64,...", ...] }  (1–3 images, each ≤ 8MB)
// Reads Spotify Wrapped / Audio Twin screenshots with Claude vision and returns
// whatever form fields it can confidently read. Images are processed in memory
// only — never stored or logged.

const MAX_IMAGES = 3;
const MAX_BYTES = 8 * 1024 * 1024;
const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];

const PROMPT = `You are reading a screenshot from Spotify Wrapped. It may be a Wrapped summary (the user's own top artists/genres) or an "Audio Twin" reveal screen (describing another listener who is the user's audio twin), or something else.

Return ONLY a JSON object — no prose, no markdown fences. Include only keys whose values you can clearly read on the screenshot. Omit any key you cannot find or are not confident about. Never guess or invent values.

Possible keys:
{
  "screenType": "twin_reveal" | "wrapped_summary" | "other",
  "age": number,
  "country": string,
  "city": string,
  "sign": string (zodiac / star sign, e.g. "Leo"),
  "joinYear": number (year they joined Spotify),
  "genres": array of strings (the user's OWN top genres — only from a Wrapped summary, never the twin's),
  "artists": array of strings (the user's OWN top artists — only from a Wrapped summary, never the twin's),
  "connectArtists": array of strings (artists Spotify said connect the two of you, on an Audio Twin screen),
  "sharedGenre": string (the genre Spotify said you share with your twin),
  "overlapCount": number (number of shared top artists Spotify showed),
  "libraryArtist": string (an artist from the twin's library, if shown),
  "librarySong": string (a song from the twin's library, if shown)
}

On an Audio Twin reveal, age/country/city/sign/joinYear describe the TWIN, not the user.

Always include "screenType". If nothing else is readable, return just {"screenType": "other"}.`;

const STRING_KEYS = ["country", "city", "sign", "sharedGenre", "libraryArtist", "librarySong"];
const NUMBER_KEYS = ["age", "joinYear", "overlapCount"];
const ARRAY_KEYS = ["genres", "artists", "connectArtists"];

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
  if (["twin_reveal", "wrapped_summary", "other"].includes(raw.screenType)) out.screenType = raw.screenType;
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
      max_tokens: 1024,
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
  const PERSONAL = ["age", "country", "city", "sign", "joinYear"];
  const merged = {};
  const self = {};
  const isTwinReveal = results.some((r) => r.screenType === "twin_reveal");
  const put = (obj, k, v) => { if (obj[k] == null && v != null) obj[k] = v; };
  for (const r of results) {
    const twinScreen = r.screenType === "twin_reveal";
    for (const [k, v] of Object.entries(r)) {
      if (k === "screenType") continue;
      if (twinScreen && (k === "artists" || k === "genres")) continue; // twin's own taste isn't a form field
      if (PERSONAL.includes(k) && isTwinReveal && !twinScreen) put(self, k, v);
      else put(merged, k, v);
    }
  }
  merged.isTwinReveal = isTwinReveal;
  if (Object.keys(self).length) merged.self = self;
  return res.status(200).json(merged);
};

module.exports.config = { maxDuration: 30 };
