// Fetches league games + standings from ONE (vole.one.co.il) and writes ../data.json
// No dependencies. Node 20+ (built-in fetch).
const fs = require("fs/promises");
const path = require("path");
const { buildIcs } = require("./build-ics");
const { fetchIfaGames, attachIfa } = require("./ifa");

const ROOT = path.join(__dirname, "..");
const CONFIG = require(path.join(ROOT, "config.json"));
const LEAGUE_ID = CONFIG.leagueId;
const BASE = "https://vole.one.co.il";
const ROUNDS_API = `${BASE}/api/leagues/rounds?league_id=${LEAGUE_ID}`;
const STANDINGS_API = `${BASE}/api/leagues/standings?league_id=${LEAGUE_ID}`;

// ONE is sometimes unreachable from GitHub for a minute or two (mostly on the hour); five attempts over ~2 minutes so one hiccup does not fail the whole run
async function fetchJson(url, attempt = 1) {
  let res;
  try {
    res = await fetch(url, {
      headers: {
        "user-agent": "Mozilla/5.0",
        accept: "application/json,text/plain,*/*",
        referer: `${BASE}/league/${LEAGUE_ID}`,
      },
      signal: AbortSignal.timeout(15000),
    });
    if ((res.status >= 500 || res.status === 429) && attempt < 5) throw new Error(`HTTP ${res.status}`);
  } catch (e) {
    if (attempt >= 5) throw e;
    console.warn(`fetch attempt ${attempt} failed (${String(e.cause?.code || e.message || e)}), retrying`);
    await new Promise((r) => setTimeout(r, attempt * 8000));
    return fetchJson(url, attempt + 1);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url} | ${text.slice(0, 160)}`);
  return JSON.parse(text);
}

const games = (j) => (Array.isArray(j) ? j : Array.isArray(j?.games) ? j.games : []);

function cleanName(s) {
  if (!s) return "";
  // ONE names carry stray quotes like  מ.כ קרית חיים "שמשון
  // 24/11/2026: ONE started writing "גליל-גולן" with a hyphen; a hyphen between two words becomes a space, so the
  // team still matches config.team.match (short abbreviations like "י-ם" have one letter on a side and are kept)
  return String(s).replace(/["״]/g, "").replace(/([א-ת]{2})-(?=[א-ת]{2})/g, "$1 ").replace(/\s+/g, " ").trim();
}

function normTeam(side) {
  const t = side?.team || {};
  return {
    id: t._id ?? null,
    pid: t.provider?.id ?? null,
    name: cleanName(t.provider?.name ?? t.one?.name),
  };
}

function normGoal(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizeGame(g) {
  return normalizeGameBase(g);
}
function normalizeGameBase(g) {
  const hg = normGoal(g?.home?.goals);
  const ag = normGoal(g?.away?.goals);
  return {
    id: g?._id ?? null,
    date: g?.date ?? null,
    round: (g?.round?.number ?? 0) + 1,
    finished: !!g?.is_finished || (hg !== null && ag !== null),
    home: { ...normTeam(g?.home), goals: hg },
    away: { ...normTeam(g?.away), goals: ag },
  };
}

async function main() {
  let previous0 = null;
  try { previous0 = JSON.parse(await fs.readFile(path.join(ROOT, "data.json"), "utf8")); } catch {}
  const prevByRound = new Map();
  for (let g of previous0?.games || []) {
    if (g.manual) continue;
    // a hand-typed score is not ONE's: never carry it over as if it were
    if (g.unofficial) { g = { ...g, finished: false, home: { ...g.home, goals: null }, away: { ...g.away, goals: null } }; delete g.unofficial; }
    if (!prevByRound.has(g.round)) prevByRound.set(g.round, []); prevByRound.get(g.round).push(g);
  }
  const base = await fetchJson(ROUNDS_API);
  const league = base?.league || {};
  const maxRound = 60;
  const all = [];
  let emptyStreak = 0;
  for (let n = 0; n <= maxRound; n++) {
    try {
      const j = await fetchJson(`${ROUNDS_API}&round=${n}`);
      const gs = games(j);
      if (!gs.length) {
        // a round that had games last time and is suddenly empty is a hiccup on ONE's side, not a cancelled round
        if (prevByRound.has(n + 1)) { console.warn("round", n + 1, "came back empty, keeping previous games"); all.push(...prevByRound.get(n + 1)); emptyStreak = 0; }
        else { emptyStreak++; if (emptyStreak >= 5 && all.length) break; }
      } else {
        emptyStreak = 0;
        all.push(...gs.map(normalizeGame));
      }
      await new Promise((r) => setTimeout(r, 100));
    } catch (e) {
      console.warn("round", n + 1, String(e));
      if (prevByRound.has(n + 1)) { console.warn("round", n + 1, "fetch failed, keeping previous games"); all.push(...prevByRound.get(n + 1)); emptyStreak = 0; }
    }
  }

  const byId = new Map();
  for (const g of all) if (g.id) byId.set(g.id, g);
  const list = Array.from(byId.values()).sort((a, b) => (a.date || "").localeCompare(b.date || ""));

  // Hand-typed league results: overrides.results = {"<gameId>": "home:away"}. Shown flagged as unofficial,
  // and the entry is removed as soon as ONE carries a score for that game (ONE always wins).
  try {
    const ovr = JSON.parse(await fs.readFile(path.join(ROOT, "overrides.json"), "utf8"));
    const res = ovr?.results && typeof ovr.results === "object" ? ovr.results : {};
    let dropped = 0;
    for (const [id, v] of Object.entries(res)) {
      const g = byId.get(id), m = /^(\d+):(\d+)$/.exec(String(v).trim());
      if (!g) continue;
      if (g.home.goals !== null && g.away.goals !== null) { delete res[id]; dropped++; continue; }
      if (!m) { console.warn("overrides.results: bad score for", id, v); continue; }
      g.home.goals = +m[1]; g.away.goals = +m[2]; g.finished = true; g.unofficial = true;
      console.log("manual result (unofficial):", g.home.name, v, g.away.name);
    }
    if (dropped) {
      if (!Object.keys(res).length) delete ovr.results;
      await fs.writeFile(path.join(ROOT, "overrides.json"), JSON.stringify(ovr, null, 2) + "\n", "utf8");
      console.log("overrides.json: removed", dropped, "manual result(s) now published by ONE");
    }
  } catch (e) { console.warn("manual results:", String(e)); }

  let standings = [];
  try {
    const st = await fetchJson(STANDINGS_API);
    const group = st?.standings?.[0];
    standings = (group?.teams || []).map((t, i) => ({
      rank: i + 1,
      id: t._id ?? null,
      name: cleanName(t.one?.name),
      games: t.stats?.games ?? 0,
      wins: t.stats?.wins ?? 0,
      draws: t.stats?.draws ?? 0,
      losses: t.stats?.losses ?? 0,
      gf: t.stats?.goals?.for ?? 0,
      ga: t.stats?.goals?.against ?? 0,
      gd: t.stats?.goals?.difference ?? 0,
      points: t.stats?.points ?? 0,
    }));
  } catch (e) {
    console.warn("standings failed:", String(e));
  }

  // A hand-typed result is not in ONE's table yet: add it, and re-rank (points, goal difference, goals for).
  // Only when ONE's own game count for both teams equals their officially scored games, so a table that
  // ONE already updated ahead of the score is never counted twice. Runs on the fresh table only.
  try {
    const official = (id) => list.filter((g) => !g.unofficial && g.home.goals !== null && g.away.goals !== null && (g.home.id === id || g.away.id === id)).length;
    let added = 0;
    for (const g of list.filter((x) => x.unofficial)) {
      const h = standings.find((r) => r.id === g.home.id), a = standings.find((r) => r.id === g.away.id);
      if (!h || !a) continue;
      if (h.games !== official(h.id) || a.games !== official(a.id)) { console.warn("manual result not added to the table (ONE's game count differs):", g.id); continue; }
      const put = (r, f, ag) => { r.games++; r.gf += f; r.ga += ag; r.gd = r.gf - r.ga; if (f > ag) { r.wins++; r.points += 3; } else if (f === ag) { r.draws++; r.points += 1; } else r.losses++; };
      put(h, g.home.goals, g.away.goals); put(a, g.away.goals, g.home.goals);
      added++;
    }
    if (added) {
      standings = standings.map((r, i) => ({ r, i })).sort((x, y) => y.r.points - x.r.points || y.r.gd - x.r.gd || y.r.gf - x.r.gf || x.i - y.i).map((x, i) => ({ ...x.r, rank: i + 1 }));
      console.log("table: added", added, "manual result(s)");
    }
  } catch (e) { console.warn("manual results in table:", String(e)); }

  // IFA: venue + kickoff time for our games (ONE does not publish venues)
  const nameIsMe = (n) => { n = cleanName(n); return !!n && n.includes(CONFIG.team.match) && !(CONFIG.team.exclude && n.includes(CONFIG.team.exclude)); };
  // 24/11/2026: our team is recognised by its fixed IFA number (config.team.pid, which ONE carries as the provider id).
  // The name is only a fallback, so a rename on ONE (like "גליל-גולן" with a hyphen) can no longer lose the team.
  const MY_PID = Number(CONFIG.team.pid) || null;
  const isMeT = (t) => !!t && ((MY_PID && t.pid === MY_PID) || nameIsMe(t.name));
  const ours = (g) => isMeT(g.home) || isMeT(g.away);
  const ourGame = list.find(ours);
  // safety net: no league game of ours means ONE renamed or moved the team. Stop here, so the site keeps the last good
  // data.json and the failed run sends an email (and the Home Assistant "not updating" alert) instead of breaking the site
  if (!ourGame) throw new Error(`our team (pid ${MY_PID}, name "${CONFIG.team.match}") was not found in the league: data.json left unchanged`);
  const meSide = isMeT(ourGame.home) ? ourGame.home : ourGame.away;
  const ourPid = MY_PID || meSide.pid;
  const ifaTeam = CONFIG.ifa?.teamId || ourPid;
  const season = base?.games?.[0]?.season_id || CONFIG.ifa?.seasonId || 28;
  try {
    const rows = await fetchIfaGames(ifaTeam, season);
    const n = attachIfa(list, rows, ours);
    console.log(`IFA: ${rows.length} rows, matched ${n} of our games`);
    const prevIfa = new Map((previous0?.games || []).filter((g) => g.ifa).map((g) => [g.id, g.ifa]));
    for (const g of list) if (!g.ifa && prevIfa.has(g.id)) g.ifa = prevIfa.get(g.id);
  } catch (e) {
    console.warn("IFA fetch failed, keeping previous IFA data:", String(e));
    const prev = new Map((previous0?.games || []).filter((g) => g.ifa).map((g) => [g.id, g.ifa]));
    for (const g of list) if (prev.has(g.id)) g.ifa = prev.get(g.id);
  }

  // Cup (knockout): keep only our games; round names like "סיבוב א"
  let cup = null;
  if (CONFIG.cupLeagueId) {
    try {
      const cupApi = `${BASE}/api/leagues/rounds?league_id=${CONFIG.cupLeagueId}`;
      const cupBase = await fetchJson(cupApi);
      const cg = [];
      // every game of the competition (all rounds), for the "all cup games" list on the cup tab
      const all = [];
      const pairOf = (o) => (o && Number.isFinite(+o.home) && Number.isFinite(+o.away) && +o.home >= 0 && +o.away >= 0 ? [+o.home, +o.away] : null);
      let empty = 0;
      for (let n = 0; n <= 20; n++) {
        const gs = games(await fetchJson(`${cupApi}&round=${n}`));
        if (!gs.length) { if (++empty >= 3) break; continue; }
        empty = 0;
        for (const raw of gs) {
          const g = normalizeGameBase(raw);
          g.roundName = cleanName(raw?.round?.name) || `סיבוב ${g.round}`;
          // slim copy (no mongo team ids) so data.json stays small on phones
          const slim = (t) => ({ pid: t.pid, name: t.name, goals: t.goals });
          const row = { id: g.id, date: g.date, round: g.round, roundName: g.roundName, home: slim(g.home), away: slim(g.away) };
          // a knockout game level after regular time: ONE carries the score after extra time and the shoot-out separately
          const et = pairOf(raw?.extra_time), pk = pairOf(raw?.penalties);
          if (et) row.et = et;
          if (pk) row.pk = pk;
          all.push(row);
          if (!ours(g)) continue;
          cg.push({ ...g, cup: true });
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      const prevCup = (previous0?.cup?.games || []).filter((g) => !g.manual);
      if (!cg.length && prevCup.length) { console.warn("cup came back empty, keeping previous cup games"); cg.push(...prevCup); }
      const prevAll = (previous0?.cup?.all || []).filter((g) => !g.manual);
      if (!all.length && prevAll.length) { console.warn("cup (all games) came back empty, keeping previous list"); all.push(...prevAll); }
      // 01/12/2026: a whole draw (overrides.cupAllManual[<round>] = {roundName, date, pairs: [[homePid, awayPid, date?, time?], ...]}),
      // typed in by hand or, since 24/12/2026, written by the home sync from the IFA page (every round, also after we are out),
      // shown in "all cup games" until ONE publishes that round. Names come from the teams' earlier cup games (by IFA number).
      try {
        const ovrM = JSON.parse(await fs.readFile(path.join(ROOT, "overrides.json"), "utf8")), man = ovrM?.cupAllManual || {};
        const atIsrael = (iso, time) => { const h = +new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hour12: false, hour: "2-digit" }).format(new Date(`${iso}T12:00:00Z`)) - 12; return new Date(`${iso}T${time || "00:00"}:00+0${h}:00`).toISOString(); };
        const nameByPid = new Map(); for (const g of all) for (const t of [g.home, g.away]) nameByPid.set(t.pid, t.name);
        for (const [rd, m] of Object.entries(man)) {
          const r = Number(rd);
          if (!m?.date || !Array.isArray(m.pairs) || all.some((g) => g.round === r)) continue;
          for (const [hp, ap, d, tm] of m.pairs) {
            const side = (pid) => ({ pid, name: nameByPid.get(pid) || String(pid), goals: null });
            const mineHere = hp === MY_PID || ap === MY_PID;
            // our own game also sits in extraGames: same id, so its row opens the game card
            const mineId = mineHere && (ovrM.extraGames || []).find((x) => x.cup && x.round === r)?.id;
            all.push({ id: mineHere ? mineId || `manual-cup-r${r}` : `manual-cup-r${r}-${hp}-${ap}`, date: atIsrael(d || m.date, tm), round: r, roundName: m.roundName || `סיבוב ${r}`, home: side(hp), away: side(ap), manual: true });
          }
          console.log(`cup: round ${r} draw taken from overrides (${m.pairs.length} games) until ONE publishes it`);
        }
      } catch (e) { console.warn("cup manual draw:", String(e)); }
      // Official cup results from the IFA page. The IFA blocks GitHub, so the home sync (scripts/ha/galil_cup_sync.py)
      // writes them to overrides.cupIfa[<round>] as {"<homePid>-<awayPid>": "h:a[ et h:a][ pk h:a]"}; "" = no official result yet.
      // The IFA wins over ONE (ONE is sometimes days late or typed by hand); a result ONE shows that the IFA has not confirmed is flagged.
      try {
        const ci = JSON.parse(await fs.readFile(path.join(ROOT, "overrides.json"), "utf8"))?.cupIfa || {};
        const parse = (v) => { const m = /^(\d+):(\d+)(?: et (\d+):(\d+))?(?: pk (\d+):(\d+))?$/.exec(v || ""); return m ? { r: [+m[1], +m[2]], et: m[3] !== undefined ? [+m[3], +m[4]] : null, pk: m[5] !== undefined ? [+m[5], +m[6]] : null } : null; };
        let fixed = 0, unofficial = 0;
        for (const g of all) {
          const rd = ci[String(g.round)], key = `${g.home.pid}-${g.away.pid}`;
          if (!rd || !(key in rd)) continue;
          const v = parse(rd[key]);
          if (v) {
            if (g.home.goals !== v.r[0] || g.away.goals !== v.r[1]) fixed++;
            g.home.goals = v.r[0]; g.away.goals = v.r[1];
            if (v.et) g.et = v.et; else delete g.et;
            if (v.pk) g.pk = v.pk; else delete g.pk;
          } else if (g.home.goals !== null && g.away.goals !== null) { g.unofficial = true; unofficial++; }
        }
        if (fixed || unofficial) console.log(`cup: ${fixed} result(s) taken from the IFA, ${unofficial} not confirmed by the IFA yet`);
      } catch (e) { console.warn("cup IFA results:", String(e)); }
      const byDate = (a, b) => a.date.localeCompare(b.date) || String(a.id).localeCompare(String(b.id));
      cup = { id: CONFIG.cupLeagueId, name: String(cupBase?.league?.name || previous0?.cup?.name || "גביע").replace(/\s+/g, " ").trim(), games: cg.sort(byDate), all: all.sort(byDate) };
      console.log(`cup: ${cg.length} of our games, ${all.length} in total`);
    } catch (e) {
      console.warn("cup fetch failed, keeping previous cup data:", String(e));
      cup = previous0?.cup ? { ...previous0.cup, games: (previous0.cup.games || []).filter((g) => !g.manual) } : null;
    }
  }

  // Manual fixtures from overrides.json (e.g. a cup draw published as a PDF before ONE loads it).
  // Each is dropped automatically once ONE has a game on the same date against the same opponent.
  try {
    const ovr = JSON.parse(await fs.readFile(path.join(ROOT, "overrides.json"), "utf8"));
    const extras = Array.isArray(ovr?.extraGames) ? ovr.extraGames : [];
    const superseded = new Set();
    const gdFIX = /^(?:מ\.כ\.?|מ\.ס\.?|מ\.ס|מ\.כ|ה\.|מועדון הכדורגל|מועדון כדורגל|מרכז קהילתי|איחוד|הפועל|הפ'|הפ׳|מכבי|בית"ר|בית״ר|ביתר|בני|עירוני|צעירי|מ\.א\.?)\s*/;
    const core = (n) => { let s = cleanName(n).replace(/\s*["״]?צו פיוס["״]?\s*$/, "").trim(); for (let i = 0; i < 5; i++) { const t = s.replace(gdFIX, "").trim(); if (t === s || !t) break; s = t; } return s; };
    const isoOf = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(new Date(d));
    const midnightIsrael = (iso) => { const noon = new Date(`${iso}T12:00:00Z`); const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hour12: false, hour: "2-digit" }).formatToParts(noon); const offset = (+p.find((x) => x.type === "hour").value % 24) - 12; return new Date(new Date(`${iso}T00:00:00Z`).getTime() - offset * 3600000).toISOString(); };
    for (const x of extras) {
      if (!x?.date || !x?.home || !x?.away) continue;
      const pool = x.cup ? (cup?.games || []) : list.filter(ours);
      const opp = ours({ home: { name: x.home }, away: { name: x.away } }) ? (nameIsMe(x.home) ? x.away : x.home) : null;
      if (!opp) { console.warn("manual game skipped, neither side is our team:", x.id || x.date); continue; }
      // same opponent within 10 days counts as the same fixture (the official date or time may differ from the draw)
      const dup = pool.some((g) => Math.abs(new Date(isoOf(g.date) + "T12:00:00Z") - new Date(x.date + "T12:00:00Z")) <= 10 * 86400000 && [g.home.name, g.away.name].some((n) => opp && core(n) === core(opp)));
      if (dup) { console.log("manual game superseded by ONE:", x.id); superseded.add(x); continue; }
      const mk = (n) => ({ id: "manual:" + cleanName(n), pid: null, name: cleanName(n) });
      const g = { id: x.id || `manual-${x.date}`, date: midnightIsrael(x.date), round: x.round ?? 0, finished: false, home: { ...mk(x.home), goals: null }, away: { ...mk(x.away), goals: null }, manual: true, note: x.note || "" };
      if (x.time || x.venue) g.ifa = { date: x.date, time: x.time || null, venue: x.venue || null };
      if (x.cup) { g.cup = true; g.roundName = x.roundName || "גביע"; if (!cup) cup = { id: CONFIG.cupLeagueId || null, name: "גביע", games: [] }; cup.games.push(g); cup.games.sort((a, b) => a.date.localeCompare(b.date)); }
      else list.push(g);
    }
    if (superseded.size) {
      ovr.extraGames = extras.filter((x) => !superseded.has(x));
      if (!ovr.extraGames.length) delete ovr.extraGames;
      await fs.writeFile(path.join(ROOT, "overrides.json"), JSON.stringify(ovr, null, 2) + "\n", "utf8");
      console.log("overrides.json: removed", superseded.size, "superseded manual game(s)");
    }
  } catch (e) { console.warn("manual games:", String(e)); }

  const teams = new Map();
  for (const g of list) for (const s of ["home", "away"]) teams.set(g[s].id, g[s].name);

  let previous = null;
  try { previous = JSON.parse(await fs.readFile(path.join(ROOT, "data.json"), "utf8")); } catch {}
  const prevCount = previous?.games?.length || 0;
  if (!list.length || (prevCount && list.length < prevCount * 0.8)) {
    throw new Error(`refusing to write data.json: fetched ${list.length} games, previous file has ${prevCount}`);
  }
  if (!standings.length && previous?.standings?.length) standings = previous.standings;

  // our place in the table, compared with the previous data.json (notify.js turns a change into a push)

  let rankChange = previous0?.rankChange || null;

  try {

    const meRow = (rows) => (rows || []).find((r) => r.id === meSide.id) || (rows || []).find((r) => nameIsMe(r.name));
    const mineRow = meRow(standings), prevRow = meRow(previous0?.standings);

    if (mineRow && prevRow && mineRow.games > 0 && prevRow.games > 0 && mineRow.rank !== prevRow.rank) rankChange = { from: prevRow.rank, to: mineRow.rank, points: mineRow.points, round: Math.max(0, ...list.filter((g) => g.home.goals !== null).map((g) => g.round)), at: new Date().toISOString() };

  } catch {}


  const out = {

    rankChange,
    // who we are, for the site, notify.js and build-ics.js (by id and number, not by name)
    me: { id: meSide.id, pid: ourPid, name: meSide.name },
    league: {
      id: LEAGUE_ID,
      name: cleanName(league?.name) || CONFIG.leagueName || "",
      currentRound: league?.round?.number ?? null,
    },
    fetchedAt: new Date().toISOString(),
    teams: Array.from(teams, ([id, name]) => ({ id, name })),
    games: list,
    standings,
    cup,
  };

  // keep the old timestamp when nothing but the clock changed, so the workflow's "commit if changed" guard works
  const strip = (o) => JSON.stringify({ ...o, fetchedAt: null });
  if (previous && strip(previous) === strip(out)) {
    console.log("no changes since", previous.fetchedAt);
    await buildIcs(); // overrides.json may have changed even when ONE did not
    return;
  }
  await fs.writeFile(path.join(ROOT, "data.json"), JSON.stringify(out, null, 2), "utf8");
  console.log(`saved data.json: ${list.length} games, ${standings.length} teams in table, round ${out.league.currentRound}`);
  await buildIcs();
}

main().catch(async (e) => {
  console.error("fetch failed:", e);
  // 05/12/2026: ONE not answering (timeout / 5xx) is a passing hiccup: the next run is minutes away and the site keeps the
  // last good data.json. On GitHub we flag it and end the step cleanly, so no "run failed" email goes out; the workflow's
  // last step fails the run only when ONE has been down for several runs in a row. Any other error still fails at once.
  const network = e?.name === "TimeoutError" || e?.name === "AbortError" || /fetch failed|^HTTP (5\d\d|429)/.test(String(e?.message || "")) || !!e?.cause?.code;
  if (network && process.env.GITHUB_OUTPUT) {
    try { await fs.appendFile(process.env.GITHUB_OUTPUT, "one_down=1\n"); console.warn("ONE unreachable: skipping this run"); process.exit(0); } catch {}
  }
  process.exit(1);
});
