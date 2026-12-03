// GET /api/profiles
// Serves the public profile list from Vercel's edge cache so Supabase sends the data
// roughly once per cache window instead of once per visitor (Supabase free-plan egress is 5 GB/month).
// Only the same public columns the page already read directly — no contact details.

const SUPABASE_URL = "https://izzjhqygytwgzghsskkt.supabase.co";
const SUPABASE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || "sb_publishable_WlI3ip5ddAYWT_elkPBVAw_7JXujcsQ";
const COLUMNS = "id,code,gender,age,country,city,sign,join_year,genres,artists,songs,public_spotify,minutes_listened,top_albums,listening_age,listening_club,listening_time,listener_percentile,first_song,sound_status,listening_place,time_machine,top_playlists,year_as_book,taste_genres,taste_artists,taste_vibes";
const PAGE = 1000;

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }
  try {
    let out = [];
    for (let from = 0; ; from += PAGE) {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/profiles?select=${COLUMNS}&order=id.asc`, {
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, Range: `${from}-${from + PAGE - 1}` },
      });
      if (!r.ok) throw new Error("supabase " + r.status);
      const rows = await r.json();
      out = out.concat(rows);
      if (rows.length < PAGE) break;
    }
    // Browsers always revalidate; Vercel's CDN keeps it 2 min and serves a stale copy up to 10 min while refreshing.
    res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
    res.setHeader("CDN-Cache-Control", "public, s-maxage=120, stale-while-revalidate=600");
    res.setHeader("Vercel-CDN-Cache-Control", "public, s-maxage=120, stale-while-revalidate=600");
    return res.status(200).json(out);
  } catch (e) {
    console.error("profiles failed:", e.message);
    res.setHeader("Cache-Control", "no-store");
    return res.status(502).json({ error: "Could not load profiles" });
  }
};
