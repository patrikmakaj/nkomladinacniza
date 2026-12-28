/**
 * Čitanje turnira s Challongea (API v2.1, `?include=participants,matches`) u
 * pregledniku — dijele ga TV prikaz (`ChallongeTv.astro`) i prikaz uživo na
 * stranici turnira (`ChallongeLive.astro`). Samo podaci i poredak, bez markupa.
 *
 * `sport`:
 *  - "darts": rezultat je zbroj setova (legovi).
 *  - "football": prvi set je rezultat utakmice, drugi (ako postoji) penali.
 *    Bodovi 3 / 2 / 1 / 0 — Challonge to ne zna, pa tablicu računamo sami.
 */

export type Sport = "darts" | "football";

export type P = { id: string; name: string; seed: number; rank: number | null; tb: number; gid: number | null };
export type M = {
  id: string;
  state: string;
  round: number;
  order: number;
  live: boolean;
  consolation: boolean;
  created: number;
  groupAttr: string | null;
  a: string | null;
  b: string | null;
  sa: number | null;
  sb: number | null;
  /** Penali (samo nogomet, drugi set); inače null. */
  pa: number | null;
  pb: number | null;
  winner: string | null;
};

export const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Challonge šalje dugu varijantu stanja; dovoljno nam je ovo. */
export function phase(state: string): string {
  if (state === "pending" || state === "checking_in" || state === "checked_in") return "Uskoro";
  if (state === "group_stages_underway") return "Uživo · Grupna faza";
  if (state === "awaiting_review" || state === "complete") return "Završeno";
  return "Uživo · Eliminacija";
}

export function parse(json: any, sport: Sport) {
  const t = json.data.attributes;
  const inc: any[] = json.included ?? [];
  const people: P[] = [];
  const byId = new Map<string, P>();
  for (const x of inc) {
    if (x.type !== "participant") continue;
    const a = x.attributes ?? {};
    // Nakon „Finalize group stage" Challonge ispale parove označi kao
    // neaktivne — i dalje trebaju za imena u grupama i za fond.
    // tie_break_points = ručno razrješenje izjednačenja (Manual Tie Break na Challongeu).
    const p: P = { id: String(x.id), name: String(a.name ?? "?"), seed: Number(a.seed) || 999, rank: a.final_rank ?? null, tb: Number(a.tie_break_points) || 0, gid: a.group_id != null ? Number(a.group_id) : null };
    people.push(p);
    byId.set(p.id, p);
    // U grupnoj fazi Challonge zna mečeve vezati na „group player" id.
    for (const gid of a.group_player_ids ?? []) byId.set(String(gid), p);
  }
  const matches: M[] = [];
  for (const x of inc) {
    if (x.type !== "match") continue;
    const a = x.attributes ?? {};
    const pts: any[] = a.points_by_participant ?? [];
    // Pikado: zbroj setova = legovi. Nogomet: prvi set je utakmica, drugi penali.
    const sets = (i: number): number[] => (Array.isArray(pts[i]?.scores) ? pts[i].scores.map((v: unknown) => Number(v) || 0) : []);
    // Penali su drugi set samo kad je prvi neriješen (`2-2,5-4`). Više setova
    // bez neriješenog prvog = više utakmica (npr. finale na dvije), pa se zbraja.
    const s0 = sets(0), s1 = sets(1);
    const byPens = sport === "football" && s0.length > 1 && s1.length > 1 && s0[0] === s1[0];
    const legs = (i: number) => {
      const s = sets(i);
      if (!s.length) return null;
      return byPens ? s[0] : s.reduce((n, v) => n + v, 0);
    };
    const pens = (i: number) => (byPens ? sets(i)[1] : null);
    const pid = (i: number) => (pts[i]?.participant_id != null ? byId.get(String(pts[i].participant_id))?.id ?? null : null);
    matches.push({
      id: String(x.id),
      state: a.state,
      round: Number(a.round) || 0,
      order: Number(a.suggested_play_order) || 1e6,
      live: a.state === "open" && !!a.timestamps?.underway_at,
      consolation: !!a.consolation || /3P/i.test(String(a.identifier ?? "")),
      created: Date.parse(a.timestamps?.created_at ?? "") || 0,
      groupAttr: a.group_id != null ? String(a.group_id) : null,
      a: pid(0),
      b: pid(1),
      sa: legs(0),
      sb: legs(1),
      pa: pens(0),
      pb: pens(1),
      winner: a.winner_id != null ? byId.get(String(a.winner_id))?.id ?? null : null,
    });
  }
  return { t, people, byId, matches };
}

/** Mečevi grupne faze i grupe (povezane cjeline svatko-sa-svakim). */
export function splitStages(matches: M[], people: P[]) {
  if (!matches.length) return { groups: [] as { name: string; ids: string[]; ms: M[] }[], ko: [] as M[] };
  let gm: M[];
  if (matches.some((m) => m.groupAttr)) {
    gm = matches.filter((m) => m.groupAttr);
  } else {
    // Grupni mečevi nastanu odjednom na startu; eliminacija tek kad se grupe zaključe.
    const first = Math.min(...matches.map((m) => m.created));
    gm = matches.filter((m) => m.created - first < 120_000);
  }
  const ko = matches.filter((m) => !gm.includes(m));
  // Union-find po sudionicima.
  const parent = new Map<string, string>();
  const find = (x: string): string => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x)!)), parent.get(x)!));
  for (const m of gm) for (const id of [m.a, m.b]) if (id && !parent.has(id)) parent.set(id, id);
  for (const m of gm) if (m.a && m.b) parent.set(find(m.a), find(m.b));
  const sets = new Map<string, string[]>();
  for (const id of parent.keys()) {
    const r = find(id);
    sets.set(r, [...(sets.get(r) ?? []), id]);
  }
  // Slova po Challongeovom group_id (stalan); nositelji se nakon finaliziranja mijenjaju.
  const seed = (id: string) => people.find((p) => p.id === id)?.seed ?? 999;
  const gid = (id: string) => people.find((p) => p.id === id)?.gid ?? Infinity;
  const key = (ids: string[]) => Math.min(...ids.map(gid));
  const groups = [...sets.values()]
    .sort((x, y) => key(x) - key(y) || Math.min(...x.map(seed)) - Math.min(...y.map(seed)))
    .map((ids, i) => ({
      name: String.fromCharCode(65 + i),
      ids,
      ms: gm.filter((m) => (m.a && ids.includes(m.a)) || (m.b && ids.includes(m.b))),
    }));
  // Grupna faza bez ijednog meča s poznatim igračima → nema grupa.
  return { groups: groups.filter((g) => g.ids.length > 1), ko };
}

export type Row = { id: string; w: number; l: number; d: number; pw: number; pl: number; lf: number; la: number; pts: number };

/** Je li meč odlučen penalima (nogomet: drugi set postoji). */
export const onPens = (m: M) => m.pa != null && m.pb != null;

/** Bodovi koje je `id` dobio u meču `m` (nogomet: 3 / 2 / 1 / 0, remi bez penala 1). */
export function pointsFor(m: M, id: string): number {
  if (!m.winner) return 1;
  if (m.winner === id) return onPens(m) ? 2 : 3;
  return onPens(m) ? 1 : 0;
}

export function standings(ids: string[], ms: M[], tb: (id: string) => number, sport: Sport): Row[] {
  const row = new Map(ids.map((id) => [id, { id, w: 0, l: 0, d: 0, pw: 0, pl: 0, lf: 0, la: 0, pts: 0 } as Row]));
  const done = ms.filter((m) => m.state === "complete" && m.a && m.b);
  for (const m of done) {
    const A = row.get(m.a!)!, B = row.get(m.b!)!;
    A.lf += m.sa ?? 0; A.la += m.sb ?? 0; B.lf += m.sb ?? 0; B.la += m.sa ?? 0;
    const [W, L] = m.winner === m.a ? [A, B] : m.winner === m.b ? [B, A] : [null, null];
    if (!W || !L) { A.d++; B.d++; }
    else if (sport === "football" && onPens(m)) { W.pw++; L.pl++; }
    else { W.w++; L.l++; }
    A.pts += pointsFor(m, A.id); B.pts += pointsFor(m, B.id);
  }
  const rows = [...row.values()];
  if (sport === "football") {
    // Bodovi → bodovi u utakmicama među izjednačenima → gol-razlika → golovi → ručni tie break.
    const mini = new Map(
      rows.map((r) => {
        const tied = new Set(rows.filter((o) => o.pts === r.pts && o.id !== r.id).map((o) => o.id));
        const p = done.filter((m) => (m.a === r.id && tied.has(m.b!)) || (m.b === r.id && tied.has(m.a!))).reduce((n, m) => n + pointsFor(m, r.id), 0);
        return [r.id, p];
      }),
    );
    return rows.sort(
      (x, y) => y.pts - x.pts || mini.get(y.id)! - mini.get(x.id)! || (y.lf - y.la) - (x.lf - x.la) || y.lf - x.lf || tb(y.id) - tb(x.id),
    );
  }
  // „Wins vs tied" kao na Challongeu: pobjede protiv SVIH s istim brojem
  // pobjeda. Usporedba par po par ne valja kad se troje vrti u krug.
  const vsTied = new Map(
    rows.map((r) => {
      const tied = new Set(rows.filter((o) => o.w === r.w && o.id !== r.id).map((o) => o.id));
      const wins = done.filter((m) => m.winner === r.id && tied.has(m.winner === m.a ? m.b! : m.a!)).length;
      return [r.id, wins];
    }),
  );
  // Pobjede → pobjede protiv izjednačenih → razlika legova → legovi → ručni tie break (veći ide gore).
  return rows.sort(
    (x, y) => y.w - x.w || vsTied.get(y.id)! - vsTied.get(x.id)! || (y.lf - y.la) - (x.lf - x.la) || y.lf - x.lf || tb(y.id) - tb(x.id),
  );
}

/** „3:1" ili „2:2 (5:4 p)" — prvo pobjednik. */
export function scoreText(m: M): { w: string | null; l: string | null; sc: string } {
  const flip = m.winner === m.b;
  const [w, l, sw, sl, pw, pl] = flip ? [m.b, m.a, m.sb, m.sa, m.pb, m.pa] : [m.a, m.b, m.sa, m.sb, m.pa, m.pb];
  return { w, l, sc: `${sw ?? ""}:${sl ?? ""}${pw != null && pl != null ? ` (${pw}:${pl} p)` : ""}` };
}

/** Opis turnira s Challongea kao obican tekst (zna doci kao HTML). */
export function plain(html: unknown): string {
  const doc = new DOMParser().parseFromString(String(html ?? ""), "text/html");
  return (doc.body.textContent ?? "").replace(/\s+/g, " ").trim();
}

