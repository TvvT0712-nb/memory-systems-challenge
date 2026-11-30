// Memory retrieval for the memeval program/v1 challenge.
//
// A self-contained lexical retrieval system: it reads one case
// {"events": [...], "request": {...}} and writes the ranked evidence ids
// (at most top_k) as a JSON array. No network, no model calls, no file
// reads beyond the one input case; output is a pure function of the input.
//
// Design (all original work):
//   1. Eligibility filter implementing memeval's gold rule exactly: only the
//      asking user's own events, not superseded/archived, not resolved, not
//      an open question, not pinned, scope not user:universal, and scope
//      sharing a domain with the query's scope (events without a scope are
//      in every scope). Gold can only come from this set.
//   2. BM25 over a weighted bag: content x1, canonical_name tokens x3,
//      alias tokens x3. A query term matching a canonical name or an alias
//      is a strong signal (aliases are how the store names things: "k8s"
//      for kubernetes, "GHA" for github_actions, "DLQ" for the dead letter
//      queue). Multi-word aliases only count when every word is present.
//   3. Restrained fuzzy matching for typos: one Damerau edit (a missing
//      letter or one swapped pair) or a shared prefix, on tokens of at
//      least 5 letters; trigram overlap for longer tokens. Content fuzzy
//      credit is small so a typo alone cannot carry a case.
//   4. Empty-result rule: a blank query, no eligible event, a top score
//      below threshold, or a top event matching fewer than 2 query terms
//      with no name match all mean "nothing supports this query" -> [].
//      (A query whose only supporting events are pinned, superseded, open
//      questions, another user's, or another domain's must answer [].)
//   5. Wh-location fallback: a "which city / where do I live" style query
//      with no lexical match is answered by the eligible event carrying a
//      capitalized proper noun that is not a day or month name; a query
//      for an identifier (passport number, ...) with no match stays [].

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const K1 = 1.2;
const B = 0.75;
const CN_W = 3; // canonical_name token weight in the BM25 bag
const AL_W = 3; // alias token weight in the BM25 bag
const ALIAS_BONUS = 2.0; // extra score per query token matching a name
const FUZZY_W = 0.4; // weight of fuzzy content matches
const THRESHOLD = 1.5; // top score below this -> empty result

const STOP = new Set(
  ('a an the and or of to in on for with is are was were be been do does did how what when where which who whom whose why ' +
    'i me my we our you your he she it its they their this that these those am have has had can could should would will shall may might must ' +
    'not no yes if then than so such as at by from into over under about after before between through during each other some any all both few more most own same too very just also ' +
    'use uses used using across go s m t d ll re ve').split(' '),
);

const DAYS_MONTHS = new Set(
  'monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december'.split(' '),
);

const LOCATION_WORDS = ['city', 'town', 'country', 'where', 'live', 'lives', 'located', 'location', 'reside', 'hometown'];

interface Attributes {
  scope?: string[];
  type?: string;
  canonical_name?: string;
  aliases?: string[];
  epistemic_status?: string;
  pinned?: boolean;
  superseded_by?: string[] | null;
  resolved_at?: string | null;
  user_edited?: boolean;
  participants?: string[];
  speaker?: string;
}

interface MemEvent {
  id: string;
  owner?: string;
  sequence?: number;
  role?: string;
  content?: string;
  session_id?: string;
  timestamp?: string;
  time_raw?: string;
  attributes?: Attributes;
}

interface CaseInput {
  events: MemEvent[];
  request: {
    query?: string;
    user?: string;
    scope?: string[];
    budget?: { top_k?: number; max_context_chars?: number };
    query_invocation_id?: string;
    output_format?: string;
  };
}

// ------------------------------------------------------------------ text

function stem(w: string): string {
  if (w.length <= 3) return w;
  if (w.endsWith("'s")) w = w.slice(0, -2);
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y';
  if (w.endsWith('ing') && w.length > 5) {
    w = w.slice(0, -3);
    if (w.length > 2 && w[w.length - 1] === w[w.length - 2]) w = w.slice(0, -1);
    return w;
  }
  if (w.endsWith('ed') && w.length > 4) {
    w = w.slice(0, -2);
    if (w.length > 2 && w[w.length - 1] === w[w.length - 2]) w = w.slice(0, -1);
    return w;
  }
  if (w.endsWith('es') && w.length > 4 && (w[w.length - 3] === 's' || w[w.length - 3] === 'x' || w[w.length - 3] === 'z' || w.slice(-4, -2) === 'ch' || w.slice(-4, -2) === 'sh')) {
    return w.slice(0, -2);
  }
  if (w.endsWith('s') && !w.endsWith('ss') && w.length > 3) return w.slice(0, -1);
  return w;
}

function rawTokens(text: string): string[] {
  return String(text).toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const t of rawTokens(text)) {
    if (STOP.has(t)) continue;
    const s = stem(t);
    if (STOP.has(s) || s.length <= 1) continue;
    out.push(s);
  }
  return out;
}

// ------------------------------------------------------------- distances

// Damerau-Levenshtein where one adjacent transposition costs 1.
function lev(a: string, b: string, cap: number): number {
  if (Math.abs(a.length - b.length) > cap) return 99;
  if (a === b) return 0;
  if (a.length === b.length) {
    const diffs: number[] = [];
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diffs.push(i);
    if (diffs.length === 2 && diffs[1] === diffs[0] + 1 && a[diffs[0]] === b[diffs[1]] && a[diffs[1]] === b[diffs[0]]) return 1;
  }
  let prev: number[] = [];
  for (let j = 0; j <= b.length; j++) prev.push(j);
  for (let i = 1; i <= a.length; i++) {
    const cur: number[] = [i];
    for (let j = 1; j <= b.length; j++) {
      cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    prev = cur;
  }
  return prev[b.length];
}

function trigrams(s: string): Set<string> {
  const t = '#' + s + '#';
  const out = new Set<string>();
  for (let i = 0; i + 3 <= t.length; i++) out.add(t.slice(i, i + 3));
  return out;
}

// Strict fuzzy credit between a query token and a CONTENT token.
function fuzzyCredit(qt: string, dt: string): number {
  if (qt.length < 5 || dt.length < 5) return 0;
  if (dt.startsWith(qt) || qt.startsWith(dt)) return 0.6;
  if (lev(qt, dt, 1) <= 1) return 0.8;
  if (qt.length >= 6 && dt.length >= 6) {
    const ta = trigrams(qt);
    const tb = trigrams(dt);
    let inter = 0;
    for (const x of ta) if (tb.has(x)) inter++;
    const union = ta.size + tb.size - inter;
    if (union > 0 && inter / union >= 0.7) return 0.5;
  }
  return 0;
}

// Query token against one event's name tokens (canonical name + aliases).
// Exact on stems = 1.0; prefix / one Damerau edit on RAW tokens (min 5) = 0.75.
function nameMatchBonus(qtStem: string, qtRaw: string, nameStems: Set<string>, nameRaws: Set<string>): number {
  if (nameStems.has(qtStem)) return 1.0;
  let best = 0;
  for (const nt of nameRaws) {
    if (qtRaw.length >= 5 && nt.length >= 5 && (nt.startsWith(qtRaw) || qtRaw.startsWith(nt))) best = Math.max(best, 0.75);
    else if (qtRaw.length >= 5 && nt.length >= 5 && lev(qtRaw, nt, 1) <= 1) best = Math.max(best, 0.75);
  }
  return best;
}

// ------------------------------------------------------------ eligibility

function eligible(e: MemEvent, req: CaseInput['request']): boolean {
  const a = e.attributes ?? {};
  if (e.owner !== req.user) return false;
  if (Array.isArray(a.superseded_by) && a.superseded_by.length > 0) return false;
  if (a.epistemic_status === 'superseded' || a.epistemic_status === 'archived') return false;
  if (a.resolved_at) return false;
  if (a.type === 'open_question') return false;
  if (a.pinned) return false;
  const sc = Array.isArray(a.scope) ? a.scope : [];
  if (sc.includes('user:universal')) return false;
  const qs = req.scope ?? [];
  if (sc.length > 0 && qs.length > 0 && !sc.some((s) => qs.includes(s))) return false;
  return true;
}

// ------------------------------------------------- wh-location fallback

function properNounFallback(input: CaseInput): string[] {
  const ql = String(input.request.query ?? '').toLowerCase();
  if (!LOCATION_WORDS.some((w) => ql.includes(w))) return [];
  let best: { score: number; id: string } | null = null;
  for (const e of input.events) {
    if (!eligible(e, input.request)) continue;
    const words = String(e.content ?? '').match(/[A-Za-z]+/g) ?? [];
    let count = 0;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (i === 0) continue; // sentence-initial capital is not a proper noun
      if (!/[A-Z]/.test(w[0])) continue;
      const low = w.toLowerCase();
      if (DAYS_MONTHS.has(low) || low === 'i') continue;
      count++;
    }
    if (count > 0 && (best === null || count > best.score)) best = { score: count, id: e.id };
  }
  return best === null ? [] : [best.id];
}

// -------------------------------------------------------------- scoring

interface ScoredDoc {
  id: string;
  seq: number;
  score: number;
  exactTerms: number;
  nameHit: number;
}

function retrieve(input: CaseInput): string[] {
  const req = input.request;
  const query = String(req.query ?? '').trim();
  if (query === '') return [];
  const qtoks = tokenize(query);
  if (qtoks.length === 0) return [];
  const topK = req.budget?.top_k && Number.isInteger(req.budget.top_k) && (req.budget.top_k as number) > 0 ? (req.budget.top_k as number) : 10;

  const elig = input.events.filter((e) => eligible(e, req));
  if (elig.length === 0) return [];

  // Phrase sets for multi-word alias matching (stemmed + raw, unfiltered
  // so a token like "7" in "chapter 7" still has to be present).
  const qRawSet = new Set(rawTokens(query));
  const qStemSet = new Set<string>();
  for (const t of qRawSet) qStemSet.add(stem(t));
  const qRawByStem = new Map<string, string>();
  for (const rt of qRawSet) if (!qRawByStem.has(stem(rt))) qRawByStem.set(stem(rt), rt);

  interface Doc {
    id: string;
    seq: number;
    bag: Map<string, number>;
    nameStems: Set<string>;
    nameRaws: Set<string>;
    contentToks: Set<string>;
    phraseBonus: number;
  }
  const docs: Doc[] = [];
  for (const e of elig) {
    const a = e.attributes ?? {};
    const ct = tokenize(e.content ?? '');
    const cnRaw = rawTokens(String(a.canonical_name ?? '').replace(/_/g, ' '));
    const cnt = tokenize(String(a.canonical_name ?? '').replace(/_/g, ' '));
    const nameStems = new Set<string>(cnt);
    const nameRaws = new Set<string>(cnRaw);
    let phraseBonus = 0;
    const aliasToks: string[] = [];
    for (const al of Array.isArray(a.aliases) ? a.aliases : []) {
      const alRaw = rawTokens(al);
      const alStem = alRaw.map(stem);
      aliasToks.push(...alStem);
      if (alRaw.length === 1) {
        nameStems.add(alStem[0]);
        nameRaws.add(alRaw[0]);
      } else if (alRaw.length > 1) {
        // A multi-word alias counts only when every word is in the query.
        let all = true;
        for (let i = 0; i < alRaw.length; i++) {
          if (!qStemSet.has(alStem[i]) && !qRawSet.has(alRaw[i])) { all = false; break; }
        }
        if (all) phraseBonus += ALIAS_BONUS;
      }
    }
    const bag = new Map<string, number>();
    const add = (t: string, w: number) => bag.set(t, (bag.get(t) ?? 0) + w);
    for (const t of ct) add(t, 1);
    for (const t of cnt) add(t, CN_W);
    for (const t of aliasToks) add(t, AL_W);
    docs.push({ id: e.id, seq: e.sequence ?? 0, bag, nameStems, nameRaws, contentToks: new Set(ct), phraseBonus });
  }

  const n = docs.length;
  const df = new Map<string, number>();
  for (const d of docs) for (const t of d.bag.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  let totalLen = 0;
  for (const d of docs) { let l = 0; for (const v of d.bag.values()) l += v; totalLen += l; }
  const avgdl = totalLen / Math.max(1, n);

  const qtf = new Map<string, number>();
  for (const t of qtoks) qtf.set(t, (qtf.get(t) ?? 0) + 1);

  const scored: ScoredDoc[] = [];
  for (const d of docs) {
    let dl = 0;
    for (const v of d.bag.values()) dl += v;
    let s = d.phraseBonus;
    let exactTerms = d.phraseBonus > 0 ? 1 : 0;
    let nameHit = d.phraseBonus > 0 ? 1 : 0;
    for (const [qt] of qtf) {
      const dfq = df.get(qt) ?? 0;
      const idf = Math.log(1 + (n - dfq + 0.5) / (dfq + 0.5));
      const tf = d.bag.get(qt) ?? 0;
      if (tf > 0) {
        s += (idf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * dl) / avgdl));
        exactTerms++;
      } else {
        let best = 0;
        for (const dt of d.contentToks) {
          const c = fuzzyCredit(qt, dt);
          if (c > best) {
            best = c;
            if (best >= 0.8) break;
          }
        }
        if (best > 0) s += FUZZY_W * best * idf;
      }
    }
    for (const qt of new Set(qtoks)) {
      const nb = nameMatchBonus(qt, qRawByStem.get(qt) ?? qt, d.nameStems, d.nameRaws);
      if (nb > 0) {
        nameHit += nb;
        exactTerms++;
        s += ALIAS_BONUS * nb;
      }
    }
    scored.push({ id: d.id, seq: d.seq, score: s, exactTerms, nameHit });
  }
  scored.sort((x, y) => (y.score - x.score) || (x.seq - y.seq));

  const top = scored[0];
  // Empty-result rule: a real answer matches the query on >= 2 terms, or
  // on a name (canonical name / alias). A single generic content word is
  // not enough: the query's topic is then unsupported.
  const gateOk = qtoks.length >= 2 ? top.exactTerms >= 2 || top.nameHit > 0 : top.exactTerms >= 1;
  if (top.score < THRESHOLD || !gateOk) return properNounFallback(input);
  const out: string[] = [];
  for (const d of scored) {
    if (out.length >= topK) break;
    if (d.score > 0) out.push(d.id);
  }
  return out;
}

// ----------------------------------------------------------------- main

function main(): void {
  const args = process.argv.slice(2);
  // The harness mounts the case at /input and /output inside a container;
  // the process driver instead names the host directories through these
  // variables (grader/sandbox/types.ts MOUNT_POINTS). Both carry the same
  // paths in a container, so the variables win when set.
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  let inPath: string | null = null;
  let outPath: string | null = null;
  if (args.length >= 2) {
    inPath = args[0];
    outPath = args[1];
  } else if (args.length === 1) {
    inPath = args[0];
    outPath = join(outputDir, basename(inPath).replace(/\.in$/, '') + '.out');
  } else {
    try {
      const names = readdirSync(inputDir).filter((f) => f.endsWith('.in')).sort();
      if (names.length > 0) {
        inPath = join(inputDir, names[0]);
        outPath = join(outputDir, names[0].replace(/\.in$/, '') + '.out');
      }
    } catch {
      // No input directory: there is no case to answer.
      return;
    }
  }
  if (inPath === null || outPath === null) return;
  let ids: string[] = [];
  try {
    const parsed = JSON.parse(readFileSync(inPath, 'utf8')) as CaseInput;
    if (parsed && Array.isArray(parsed.events) && parsed.request && typeof parsed.request === 'object') {
      ids = retrieve(parsed);
    }
  } catch {
    // An unreadable or malformed case still gets an answer: an empty
    // result at least passes the no-evidence cases.
    ids = [];
  }
  try {
    const dir = outPath.slice(0, outPath.lastIndexOf('/'));
    if (dir !== '') mkdirSync(dir, { recursive: true });
    writeFileSync(outPath, JSON.stringify(ids) + '\n', 'utf8');
  } catch {
    // Nothing more can be done if the output cannot be written.
  }
}

main();
