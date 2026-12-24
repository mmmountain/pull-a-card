// Pure game logic. No React, no network — tested with node.

export const SUIT = { body: "●", home: "●", mind: "●", work: "●" }; // no card suits: a plain dot, told apart by colour
export const SUITS = ["body", "home", "mind", "work"];

// Dealt from 9:30 PM, takes over the screen at 10:30 PM until you play it.
export const BEDTIME_CARD = { id: "bed", label: "Go to bed", suit: "mind", imm: 5, active: true, plays: 0, quota: { n: 1, per: "day" }, opensAt: "21:30", takeover: "22:30" };

export const SEED_CARDS = [
  { id: "water", label: "Drink water", suit: "body", imm: 5, active: true, plays: 0, lockAt: 3, quota: { n: 8, per: "day" } },
  { id: "squats", label: "squats", amounts: [5, 10, 20], suit: "body", imm: 3, active: true, plays: 0, quota: { n: 50, per: "day" } },
  { id: "clean", label: "Clean for an hour", suit: "home", imm: 1, active: true, plays: 0, quota: { n: 3, per: "week" } },
  BEDTIME_CARD,
];

export const hoursSince = (ts, now = Date.now()) => (ts ? (now - Date.parse(ts)) / 36e5 : 999);

export function ago(ts, now = Date.now()) {
  const h = hoursSince(ts, now);
  if (h < 1) return Math.max(1, Math.round(h * 60)) + "m";
  if (h < 48) return Math.round(h) + "h";
  return Math.round(h / 24) + "d";
}

/** Same weighting as the web page: overdue × immediacy, flattened by chaos. */
export function pickCard(cards, excludeIds, chaos, now = Date.now(), rand = Math.random, win = {}) {
  const ex = new Set(excludeIds);
  // Scheduled deals stop while a "No notifications" block is on. Takeover cards (Go to bed) ignore filters.
  if (win.onlyDue && notifyBlocked(win.filters, now, win)) return null;
  const pool = cards.filter((c) => c.active !== false && !ex.has(c.id) && quotaState(c, now, win).open && !notOpenYet(c, now, win) && !closedNow(c, now, win)
    && !(win.plays && bufferBlock(c, win.plays, win.meId, now)) && (takeoverActive(c, now, win) || cardAllowed(c, win.filters, now, win)));
  if (!pool.length) return null;
  const urgent = pool.find((c) => takeoverActive(c, now, win));
  if (urgent) return urgent;
  // Scheduled deals (win.onlyDue) only happen when some card has fallen at least half a deal behind its pace.
  if (win.onlyDue && !pool.some((k) => isDue(k, now, win))) return null;
  const c = chaos / 100;
  const scored = pool.map((k) => ({ k, d: dueScore(k, now, win) * (1 + ((k.imm || 3) - 1) * 0.2) }));
  if (c < 0.05) return scored.sort((a, b) => b.d - a.d)[0].k;
  const exp = (1 - c) * 4;
  const w = scored.map((s) => Math.pow(Math.min(s.d, 20), exp));
  let r = rand() * w.reduce((a, b) => a + b, 0);
  for (let i = 0; i < w.length; i++) {
    r -= w[i];
    if (r <= 0) return scored[i].k;
  }
  return scored[scored.length - 1].k;
}

/* ---------- quotas: exactly N per hour / day / week ---------- */
// card.quota = { n, per: "hour" | "day" | "week" }. Counts how many times the card was dealt.
export const PERIODS = { day: "today", week: "this week", month: "this month", hour: "this hour" };
export const PERIOD_NAMES = { day: "Daily", week: "Weekly", month: "Monthly" };

// Period math runs on the player's clock. Phones use their own time zone;
// the server dealer passes win.tz (e.g. "America/Chicago").
function tzOffsetMs(now, tz) {
  if (!tz) return -new Date(now).getTimezoneOffset() * 6e4;
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(now)).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(now / 1000) * 1000;
  } catch { return -new Date(now).getTimezoneOffset() * 6e4; }
}

export function periodStart(per, now = Date.now(), win = {}) {
  const off = tzOffsetMs(now, win.tz);
  const d = new Date(now + off); // UTC fields of d = local wall clock
  if (per === "hour") d.setUTCMinutes(0, 0, 0);
  else {
    d.setUTCHours(0, 0, 0, 0);
    if (per === "week") d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); // weeks start Monday
    if (per === "month") d.setUTCDate(1);
  }
  return new Date(d.getTime() - off);
}

/** How far through the period we are, 0..1. Days and weeks only count waking hours. */
function periodProgress(per, now, win) {
  const t = new Date(now + tzOffsetMs(now, win.tz));
  if (per === "hour") return t.getUTCMinutes() / 60;
  const start = win.startHour ?? 8, end = win.endHour ?? 21;
  const h = t.getUTCHours() + t.getUTCMinutes() / 60;
  const dayFrac = Math.min(1, Math.max(0, (h - start) / Math.max(1, end - start)));
  if (per === "day") return dayFrac;
  if (per === "month") {
    const days = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
    return (t.getUTCDate() - 1 + dayFrac) / days;
  }
  return (((t.getUTCDay() + 6) % 7) + dayFrac) / 7;
}

/** Every card has a target. Old cards with only "comes up every N hours" get one worked out from that. */
export function effectiveQuota(card, win = {}) {
  const q = card.quota;
  if (q && q.n > 0 && PERIODS[q.per]) return card.tempo && card.tempo !== 1 ? { ...q, n: Math.max(1, Math.round(q.n * card.tempo)), base: q.n } : q;
  const every = card.every || 4;
  const awake = Math.max(1, (win.endHour ?? 21) - (win.startHour ?? 8));
  const avg = mean(card.amounts) || 1;
  if (every <= awake) return { n: Math.max(1, Math.round(awake / every)) * avg, per: "day" };
  return { n: Math.max(1, Math.round((7 * 24) / every)) * avg, per: "week" };
}
const mean = (xs) => { const v = (xs || []).filter((x) => x > 0); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; };

/** Rough hours between deals, used for how fast a held card "heats up". */
export function intervalHours(card, win = {}) {
  const q = effectiveQuota(card, win);
  const deals = Math.max(1, q.n / (mean(card.amounts) || 1));
  const awake = Math.max(1, (win.endHour ?? 21) - (win.startHour ?? 8));
  const hours = { hour: 1, day: awake, week: awake * 7, month: awake * 30 }[q.per] || awake;
  return Math.max(0.25, hours / deals);
}

const logAmount = (e) => (typeof e === "string" ? 1 : e?.n || 1);
const logTime = (e) => Date.parse(typeof e === "string" ? e : e?.at);

export function quotaState(card, now = Date.now(), win = {}) {
  const q = effectiveQuota(card, win);
  const since = periodStart(q.per, now, win).getTime();
  const dealt = (card.drawLog || []).filter((e) => { const x = logTime(e); return x >= since && x <= now; }).reduce((a, e) => a + logAmount(e), 0);
  const progress = periodProgress(q.per, now, win);
  const expected = q.n * progress;
  const unit = mean(card.amounts) || 1;
  return { on: true, n: q.n, per: q.per, drawn: dealt, remaining: Math.max(0, q.n - dealt), expected, progress, unit, open: dealt < q.n };
}

/** How many deals behind its pace a card is (negative = ahead). */
export function behindBy(k, now = Date.now(), win = {}) {
  const q = quotaState(k, now, win);
  return (q.expected - q.drawn) / q.unit;
}
export const DUE_AT = 0.5;
/** Due: half a deal behind pace, or anything still owed in the last stretch of the period. */
export function isDue(k, now = Date.now(), win = {}) {
  if (k.dueAt && now >= Date.parse(k.dueAt)) return true; // "not now, bring it back soon"
  if (k.opensAt && !notOpenYet(k, now, win) && quotaState(k, now, win).open) return true; // deal it as soon as it opens
  const q = quotaState(k, now, win);
  return q.open && ((q.expected - q.drawn) / q.unit >= DUE_AT || q.progress >= 0.9);
}

/** Weight for picking: cards further behind pace are much more likely. */
function dueScore(k, now, win) {
  const q = quotaState(k, now, win);
  const opened = k.opensAt && !notOpenYet(k, now, win) && q.open;
  const b = (q.expected - q.drawn) / q.unit + (q.progress >= 0.9 ? q.remaining / q.unit : 0) + (k.dueAt && now >= Date.parse(k.dueAt) ? 4 : 0) + (opened ? 6 : 0);
  return Math.max(0.02, Math.min(20, b >= 0 ? (b + 0.5) ** 2 : Math.exp(b * 3) * 0.25));
}

/** Fields to save on a card when it's dealt. Keeps about five weeks of history (enough for monthly targets). */
export function markDrawn(card, at = new Date().toISOString(), amount = null) {
  const cutoff = Date.parse(at) - 35 * 864e5;
  const log = [...(card.drawLog || []).filter((e) => logTime(e) >= cutoff), { at, n: amount || 1 }].slice(-500);
  return { lastDrawn: at, drawLog: log, dueAt: null };
}

export function quotaLabel(card, now = Date.now(), win = {}) {
  const q = quotaState(card, now, win);
  return `${q.drawn}/${q.n} ${PERIODS[q.per]}`;
}

/** Deal a card: pick an amount (if it has amounts) that moves toward its target without overshooting. */
export function dealFrom(card, now = Date.now(), rand = Math.random, win = {}) {
  const vs = (card.variants || []).filter(Boolean);
  const amounts = (card.amounts || []).filter((x) => x > 0);
  let amount = null;
  if (amounts.length) {
    const q = quotaState(card, now, win);
    const fits = q.on ? amounts.filter((x) => x <= q.remaining) : amounts;
    amount = fits.length ? fits[Math.floor(rand() * fits.length)] : Math.max(1, q.remaining || Math.min(...amounts));
  }
  const covers = COVERS.get(card);
  return {
    cardId: card.id,
    ...(covers?.length ? { covers } : {}),
    base: card.label,
    label: amountLabel(card.label, amount),
    amount,
    variant: vs.length ? vs[Math.floor(rand() * vs.length)] : "",
    suit: card.suit || "body",
    imm: card.imm || 3,
    beef: card.beef || null,
    each: card.each || null,
    every: intervalHours(card, win),
    drawnAt: new Date(now).toISOString(),
  };
}

/** "squats" + 10 → "10 squats"; "Drink # glasses" + 2 → "Drink 2 glasses". */
export function amountLabel(label, amount) {
  if (amount == null) return label;
  return label.includes("#") ? label.replace("#", String(amount)) : `${amount} ${label}`;
}

export function cardLine(t) {
  return `${SUIT[t.suit] || "●"} ${t.label}${t.variant ? " — " + t.variant : ""}`;
}

/** How "hot" a held card is, from how long it has sat versus its immediacy. */
export function heat(h, now = Date.now()) {
  const a = hoursSince(h.heldAt, now);
  const lim = ((h.every || 4) * (6 - (h.imm || 3))) / 2;
  return a > lim ? "hot" : a > lim / 2 ? "warm" : "";
}

/** Seat order = join order. Returns {turn, active} after `who` moves. */
export function nextTurn(players, game, who) {
  const order = [...players].sort((a, b) => (a.joined || "").localeCompare(b.joined || "")).map((p) => p.id);
  if (!order.length) return game;
  const i = order.indexOf(who);
  if (i < 0) return game;
  const next = order[(i + 1) % order.length];
  const turn = i + 1 >= order.length ? (game.turn || 1) + 1 : game.turn || 1;
  return { turn, active: next };
}

/**
 * Parse "3pm", "3:30 pm", "15:30", "830", "in 2h", "in 45m", "+1h" into a Date today.
 * Returns null if unparseable. Bare hours 1-7 without am/pm are read as pm.
 */
export function parseLater(text, now = new Date()) {
  if (!text) return null;
  let s = String(text).trim().toLowerCase().replace(/\s+/g, " ");
  if (s === "noon") s = "12pm";
  const rel = s.match(/^(?:in |\+)?(\d+(?:\.\d+)?) ?(h|hr|hrs|hour|hours|m|min|mins|minute|minutes)$/);
  if (rel && (s.startsWith("in") || s.startsWith("+") || /[a-z]/.test(s))) {
    const n = parseFloat(rel[1]);
    const ms = rel[2].startsWith("h") ? n * 36e5 : n * 6e4;
    return new Date(now.getTime() + ms);
  }
  const m = s.match(/^(\d{1,2})(?::?(\d{2}))? ?(am|pm|a|p)?$/);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = m[2] ? parseInt(m[2], 10) : 0;
  const ap = m[3];
  if (min > 59 || h > 23) return null;
  if (ap) {
    if (h > 12) return null;
    if (ap.startsWith("p") && h < 12) h += 12;
    if (ap.startsWith("a") && h === 12) h = 0;
  } else if (h >= 1 && h <= 7) {
    h += 12;
  }
  const d = new Date(now);
  d.setHours(h, min, 0, 0);
  return d;
}

export function fmtTime(d) {
  const dt = d instanceof Date ? d : new Date(d);
  let h = dt.getHours();
  const m = dt.getMinutes();
  const ap = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return `${h}:${String(m).padStart(2, "0")} ${ap}`;
}

/** Check times for the next stretch: every `stepMins` inside the waking window [startHour, endHour). */
export function planChecks({ now = new Date(), stepMins = 20, startHour = 8, endHour = 21, hours = 24 }) {
  const out = [];
  const end = now.getTime() + hours * 36e5;
  for (let t = Math.ceil(now.getTime() / (stepMins * 6e4)) * stepMins * 6e4 + 6e4; t < end; t += stepMins * 6e4) {
    const d = new Date(t), h = d.getHours() + d.getMinutes() / 60;
    if (h >= startHour && h < endHour) out.push(d);
  }
  return out;
}

export const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

/* ---------- personal decks ---------- */
// A card belongs to card.owner. Cards from before decks were personal have no owner;
// they belong to whoever sat at the table first.
const firstPlayer = (players) => [...(players || [])].sort((a, b) => (a.joined || "").localeCompare(b.joined || ""))[0]?.id;
export function deckOwner(card, players) {
  return card.owner || firstPlayer(players);
}
/**
 * Your cards. Pass `decks` to keep only what this table deals: cards from decks that are switched on
 * and that this table uses (your player doc's useDecks; unset = all), plus any card the table's current
 * map needs (pass `maps`), even if its deck is off.
 */
export function myDeck(cards, players, meId, decks = null, maps = null) {
  const first = firstPlayer(players);
  const mine = cards.filter((c) => (c.owner || first) === meId);
  if (!decks) return mine;
  const use = (players || []).find((p) => p.id === meId)?.useDecks;
  const on = new Set(myDecks(decks, meId).filter((d) => d.active && (!Array.isArray(use) || use.includes(d.id))).map((d) => d.id));
  const need = new Set();
  for (const m of maps || []) if (m.owner === meId && m.active !== false) for (const sp of Object.values(m.spots || {})) if (sp.accepts?.startsWith("card:")) need.add(sp.accepts.slice(5));
  const dealt = mine.filter((c) => on.has(deckOf(c, meId)) || need.has(c.id));
  // Drop cards another deck already covers (two "water" cards from two decks): the covering card is dealt
  // instead, and it fills map spots meant for the covered one.
  const cov = coverage(dealt, meId, decks);
  for (const c of dealt) COVERS.set(c, []);
  for (const [id, by] of cov) COVERS.get(by)?.push(id);
  return dealt.filter((c) => !cov.has(c.id));
}

/* ---------- the same card in two decks ---------- */
// "Drink water" (Everyday) and "ml water" (Powerlifting) are the same habit. A card's topic is its label
// without amounts, units and filler words; cards in different decks with the same topic overlap.
// The card in the higher deck wins: Everyday first, then the rest by name. Set card.keepDup to deal both.
const FILLER = new Set(["drink", "drinks", "have", "take", "do", "eat", "a", "an", "the", "of", "some", "more", "your", "my",
  "glass", "glasses", "cup", "cups", "bottle", "bottles", "ml", "l", "oz", "g", "gram", "grams", "mg", "x", "min", "mins", "minute", "minutes", "hour", "hours", "for", "to", "and"]);
export function cardTopic(label) {
  const words = String(label || "").toLowerCase().replace(/#/g, " ").replace(/[^a-z\s]/g, " ").split(/\s+/).filter((w) => w && !FILLER.has(w));
  return [...new Set(words)].sort().join(" ");
}
const COVERS = new WeakMap(); // card object → ids of the cards it stands in for (set by myDeck, read by dealFrom)
/** Map of covered card id → the card covering it, among cards that are on and in active decks. */
export function coverage(cards, meId, decks) {
  const ds = myDecks(decks || [], meId);
  const rank = (c) => { const id = deckOf(c, meId); if (id === everydayId(meId)) return -1; const i = ds.filter((d) => d.id !== everydayId(meId)).sort((a, b) => (a.name || "").localeCompare(b.name || "")).findIndex((d) => d.id === id); return i < 0 ? 999 : i; };
  const on = cards.filter((c) => c.active !== false && ds.find((d) => d.id === deckOf(c, meId))?.active !== false);
  const first = new Map(), out = new Map();
  for (const c of [...on].sort((a, b) => rank(a) - rank(b))) {
    const t = cardTopic(c.label);
    if (!t) continue;
    const by = first.get(t);
    if (!by) { first.set(t, c); continue; }
    if (deckOf(by, meId) !== deckOf(c, meId) && !c.keepDup) out.set(c.id, by);
  }
  return out;
}
export function myChaos(players, meId, fallback = 30) {
  const p = (players || []).find((x) => x.id === meId);
  return typeof p?.chaos === "number" ? p.chaos : fallback;
}

/* ---------- table stacks ---------- */
// Plays of the same card (any variation) stack together, Solitaire-style.
// Stacks are grouped by suit, then ordered by label.
export function stackPlays(plays) {
  const by = new Map();
  for (const p of [...plays].sort((a, b) => (a.at || "").localeCompare(b.at || ""))) {
    const key = p.cardId || (p.label || "").toLowerCase();
    if (!by.has(key)) by.set(key, { key, label: p.base || p.label, suit: p.suit || "body", cards: [], total: 0 });
    const s = by.get(key);
    s.cards.push(p);
    s.label = p.base || p.label;
    s.imm = p.imm;
    if (p.amount) s.total += p.amount;
  }
  return [...by.values()].sort((a, b) => SUITS.indexOf(a.suit) - SUITS.indexOf(b.suit) || a.label.localeCompare(b.label));
}

/** The most recent move: one play, or every card played together with it. */
export function lastMove(plays) {
  const last = plays.reduce((a, p) => (!a || p.at > a.at ? p : a), null);
  if (!last) return [];
  return last.combo ? plays.filter((p) => p.combo === last.combo) : [last];
}

/** Cards you could pull right now: your active cards not already in a hand or face up. */
export function drawable(cards, players, hands, tables, meId, decks = null, maps = null) {
  // Repeats are allowed: a card you're holding can be pulled again. Only the face-up card is out.
  const up = tables?.[meId];
  return myDeck(cards, players, meId, decks || [], maps).filter((c) => c.active !== false && !(up && !up.empty && up.cardId === c.id));
}

/* ---------- lock rule ---------- */
// A card with lockAt = N: while you hold N or more copies of it, it's the only card you can play.
export function activeLocks(cards, hands, meId, now = Date.now(), win = {}) {
  const counts = {};
  for (const h of hands) if (h.seat === meId) counts[h.cardId] = (counts[h.cardId] || 0) + 1;
  const held = cards.filter((c) => c.lockAt > 0 && (counts[c.id] || 0) >= c.lockAt)
    .map((c) => ({ cardId: c.id, label: c.label, count: counts[c.id], lockAt: c.lockAt }));
  const urgent = cards.filter((c) => (!c.owner || c.owner === meId) && takeoverActive(c, now, win))
    .map((c) => ({ cardId: c.id, label: c.label, takeover: c.takeover }));
  return [...urgent, ...held];
}
export function canPlay(locks, cardIds) {
  if (!locks.length) return true;
  const ok = new Set(locks.map((l) => l.cardId));
  return cardIds.length > 0 && cardIds.every((id) => ok.has(id));
}
export function lockMessage(locks) {
  if (!locks.length) return "";
  const t = locks.find((l) => l.takeover);
  if (t) return `It's past ${fmtTime(hmDate(t.takeover))}: ${t.label} is the only card you can play.`;
  const names = locks.map((l) => `${l.count} × ${l.label}`).join(" and ");
  return `Locked: you're holding ${names}. Play ${locks.map((l) => l.label).join(" or ")} first.`;
}

/* ---------- waits between plays ---------- */
// card.buffer = { self, suit, any } in minutes. A card can't be played (or dealt) until
// that long after your last play of: this same card, any card of its suit, or any card at all.
export const BUFFER_STEPS = [[0, "Off"], [15, "15m"], [30, "30m"], [60, "1h"], [120, "2h"], [180, "3h"], [240, "4h"]];
const SUIT_WORD = { body: "body", home: "home", mind: "mind", work: "work" };
export function bufferBlock(card, plays, meId, now = Date.now()) {
  const b = card?.buffer || {};
  if (!(b.self > 0 || b.suit > 0 || b.any > 0)) return null;
  const mine = (plays || []).filter((p) => p.seat === meId && p.at);
  const lastAt = (pred) => mine.reduce((a, p) => (pred(p) && (!a || p.at > a) ? p.at : a), null);
  let best = null;
  for (const [mins, pred, why] of [
    [b.self, (p) => p.cardId === card.id, `since your last ${card.label}`],
    [b.suit, (p) => p.suit === card.suit, `since your last ${SUIT[card.suit] || ""} ${SUIT_WORD[card.suit] || ""} card`],
    [b.any, () => true, "since your last card"],
  ]) {
    if (!(mins > 0)) continue;
    const at = lastAt(pred);
    if (!at) continue;
    const until = Date.parse(at) + mins * 6e4;
    if (until > now && (!best || until > best.until)) best = { until, mins, why };
  }
  return best;
}
export function bufferMessage(block) {
  if (!block) return "";
  const m = block.mins, span = m >= 60 ? `${+(m / 60).toFixed(1)} h` : `${m} min`;
  return `Ready at ${fmtTime(new Date(block.until))} (${span} ${block.why}).`;
}

/* ---------- swiping the top card ---------- */
// Up/down picks the action, leaning right means "sooner / more", leaning left "later / less".
//   up: play (lean = how often it should come)   down: hold (lean = when to remind you)
//   right: snooze, back in 30 min                left: less often (skip it, deal it a bit less)
export function swipeIntent(dx, dy, min = 80) {
  if (Math.hypot(dx, dy) < min) return null;
  const a = (Math.atan2(dx, -dy) * 180) / Math.PI; // 0 = up, 90 = right, ±180 = down
  const lean = (x) => (Math.abs(x) < 0.12 ? 0 : Math.max(-1, Math.min(1, x)));
  if (Math.abs(a) <= 60) return { kind: "play", tilt: lean(a / 55) };
  if (Math.abs(a) >= 120) return { kind: "hold", tilt: lean((a > 0 ? 180 - a : -(180 + a)) / 55) };
  return a > 0 ? { kind: "soon", tilt: 0 } : { kind: "later", tilt: 0 };
}
export function swipeLabel(it) {
  if (!it) return "";
  const amt = Math.abs(it.tilt) > 0.55 ? "" : "a bit ";
  if (it.kind === "play") return it.tilt > 0 ? `Play · ${amt}more often` : it.tilt < 0 ? `Play · ${amt}less often` : "Play";
  if (it.kind === "hold") return it.tilt > 0 ? "Hold · remind me in 1 h" : it.tilt < 0 ? "Hold · remind me tonight" : "Hold";
  return it.kind === "soon" ? "Snooze · back in 30 min" : "Less often · skip it";
}
/** How a swipe changes the card's pace: up to ±15% per play swipe, −10% for "too soon". Stays within ½× to 2×. */
export function nudgedTempo(tempo, it) {
  const d = it.kind === "play" ? it.tilt * 0.15 : it.kind === "later" ? -0.1 : 0;
  return Math.round(Math.max(0.5, Math.min(2, (tempo || 1) * (1 + d))) * 100) / 100;
}
export function holdReminder(it, now = new Date()) {
  if (it.kind !== "hold" || !it.tilt) return null;
  if (it.tilt > 0) return new Date(now.getTime() + 60 * 6e4);
  const t = new Date(now); t.setHours(20, 0, 0, 0);
  return t.getTime() - now.getTime() > 30 * 6e4 ? t : new Date(now.getTime() + 2 * 36e5);
}

/* ---------- card timing: when it can be dealt, when it takes over the screen ---------- */
// card.opensAt / card.takeover are "HH:MM" on the player's clock.
export const hmMinutes = (hm) => (hm ? +hm.slice(0, 2) * 60 + +hm.slice(3, 5) : null);
export const hmDate = (hm, now = new Date()) => { const d = new Date(now); d.setHours(+hm.slice(0, 2), +hm.slice(3, 5), 0, 0); return d; };
export const toHM = (d) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
function localMinutes(now, win = {}) {
  const t = new Date(now + tzOffsetMs(now, win.tz));
  return t.getUTCHours() * 60 + t.getUTCMinutes();
}
export function notOpenYet(card, now = Date.now(), win = {}) {
  return !!card.opensAt && localMinutes(now, win) < hmMinutes(card.opensAt);
}
/** Past its "deal until" time today (Morning pages: until 11 AM). */
export function closedNow(card, now = Date.now(), win = {}) {
  return !!card.closesAt && localMinutes(now, win) >= hmMinutes(card.closesAt);
}

/* ---------- time blocks & filters ---------- */
// A filter says what can be dealt: "No <thing>" or "Only <thing>", for a suit, a deck, one card,
// or (No only) notifications. Each runs always, until a time ("for now"), or on a weekly schedule.
//   { id, on, mode: "no"|"only", what: "notify"|"suit:body"|"deck:<id>"|"card:<id>",
//     when: { kind: "always" } | { kind: "until", at } | { kind: "sched", days: [0-6] | null, from: "HH:MM", to: "HH:MM" } }
// Yours (Me page) are copied to every table as player.myFilters; a table's own are player.filters.
export function filterLive(f, now = Date.now(), win = {}) {
  if (!f || f.on === false) return false;
  const w = f.when || { kind: "always" };
  if (w.kind === "until") return now < Date.parse(w.at);
  if (w.kind !== "sched") return true;
  const d = new Date(now + tzOffsetMs(now, win.tz));
  const m = d.getUTCHours() * 60 + d.getUTCMinutes(), day = d.getUTCDay();
  const a = hmMinutes(w.from || "00:00"), b = hmMinutes(w.to || "00:00");
  const okDay = (x) => !w.days || !w.days.length || w.days.includes(x);
  if (a < b) return m >= a && m < b && okDay(day);
  return (m >= a && okDay(day)) || (m < b && okDay((day + 6) % 7)); // overnight, e.g. 10 PM to 7 AM
}
export function filtersFor(players, meId) {
  const p = (players || []).find((x) => x.id === meId) || {};
  return [...(p.myFilters || []), ...(p.filters || [])];
}
function filterHits(what, c, meId) {
  if (what.startsWith("suit:")) return c.suit === what.slice(5);
  if (what.startsWith("deck:")) return deckOf(c, meId) === what.slice(5);
  if (what.startsWith("card:")) return c.id === what.slice(5) || c.cardId === what.slice(5);
  return false;
}
export function cardAllowed(c, filters, now = Date.now(), win = {}) {
  const live = (filters || []).filter((f) => f.what !== "notify" && filterLive(f, now, win));
  if (live.some((f) => f.mode === "no" && filterHits(f.what, c, win.meId))) return false;
  const only = live.filter((f) => f.mode === "only");
  return !only.length || only.some((f) => filterHits(f.what, c, win.meId));
}
export const notifyBlocked = (filters, now = Date.now(), win = {}) => (filters || []).some((f) => f.what === "notify" && f.mode === "no" && filterLive(f, now, win));
/** Past its takeover time today and still owed: it's the only card you can play. */
export function takeoverActive(card, now = Date.now(), win = {}) {
  return !!card.takeover && card.active !== false && localMinutes(now, win) >= hmMinutes(card.takeover) && !playedToday(card, now, win);
}
/** Played since midnight (on the player's clock)? Dealing or holding it doesn't count. */
export function playedToday(card, now = Date.now(), win = {}) {
  return !!card.lastPlayed && Date.parse(card.lastPlayed) >= periodStart("day", now, win).getTime();
}

/* ---------- several decks ---------- */
// Deck docs live in the "decks" collection: { owner, name, active, key? }. Cards carry card.deck.
// Cards with no deck belong to your Everyday deck, which exists even before it has a doc.
export const everydayId = (meId) => meId + ":everyday";
export const deckOf = (card, meId) => card.deck || everydayId(meId);
export function myDecks(decks, meId) {
  const mine = (decks || []).filter((d) => d.owner === meId);
  const list = mine.some((d) => d.id === everydayId(meId)) ? [] : [{ id: everydayId(meId), owner: meId, name: "Everyday", active: true }];
  return [...list, ...mine].map((d) => ({ ...d, active: d.active !== false }));
}

/** A deck's little logo: the emoji you picked, else a default for the built-in decks. */
const DECK_EMOJI = { everyday: "☀️", powerlifting: "🏋️", mindful: "🧘", artists: "🎨", selfcare: "🌿" };
export function deckEmoji(deck) {
  if (!deck) return "";
  if (deck.emoji) return deck.emoji;
  if (deck.key && DECK_EMOJI[deck.key]) return DECK_EMOJI[deck.key];
  return /:everyday$/.test(deck.id || "") ? DECK_EMOJI.everyday : "";
}
/** Emojis of every deck that has a card with this name (a card can sit in more than one deck). */
export function cardEmojis(state, meId, label) {
  if (!state) return [];
  const want = String(label || "").trim().toLowerCase();
  const decks = myDecks(state.decks, meId);
  const ids = new Set(myDeck(state.cards, state.players, meId).filter((c) => c.label.trim().toLowerCase() === want).map((c) => deckOf(c, meId)));
  return [...new Set(decks.filter((d) => ids.has(d.id)).map(deckEmoji).filter(Boolean))];
}

/** Ready-made decks you can add from the library. Targets are per day or week; tweak them after adding. */
export const DECK_LIBRARY = [
  {
    key: "houseclean",
    name: "House clean",
    emoji: "🧹",
    paused: true,
    about: "100 cleaning tasks, room by room: kitchen, living room, bathroom, bedroom, laundry, floors, entry, desk, outside. Made for quick play (Stay on track, in order); it's added paused so your tables never deal it.",
    cards: [
      { key: "c001", label: "Clear the kitchen counters", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 1 },
      { key: "c002", label: "Load the dishwasher", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 2 },
      { key: "c003", label: "Hand-wash what's left", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 3 },
      { key: "c004", label: "Unload the dishwasher", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 4 },
      { key: "c005", label: "Wipe the kitchen counters", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 5 },
      { key: "c006", label: "Clean the stovetop", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 6 },
      { key: "c007", label: "Wipe out the microwave", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 7 },
      { key: "c008", label: "Wipe the front of the fridge", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 8 },
      { key: "c009", label: "Toss old food from the fridge", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 9 },
      { key: "c010", label: "Wipe the fridge shelves", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 10 },
      { key: "c011", label: "Wipe the cabinet fronts", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 11 },
      { key: "c012", label: "Scrub the kitchen sink", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 12 },
      { key: "c013", label: "Shine the faucet", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 13 },
      { key: "c014", label: "Wipe the small appliances", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 14 },
      { key: "c015", label: "Empty the toaster crumbs", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 15 },
      { key: "c016", label: "Take out the trash", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 16 },
      { key: "c017", label: "Take out the recycling", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 17 },
      { key: "c018", label: "Put a new bag in the bin", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 18 },
      { key: "c019", label: "Sweep the kitchen floor", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 19 },
      { key: "c020", label: "Mop the kitchen floor", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 20 },
      { key: "c021", label: "Pick up everything that doesn't belong", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 21 },
      { key: "c022", label: "Fold the blankets", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 22 },
      { key: "c023", label: "Straighten the cushions", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 23 },
      { key: "c024", label: "Clear the coffee table", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 24 },
      { key: "c025", label: "Dust the shelves", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 25 },
      { key: "c026", label: "Dust the TV and electronics", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 26 },
      { key: "c027", label: "Wipe the remotes", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 27 },
      { key: "c028", label: "Wipe the light switches", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 28 },
      { key: "c029", label: "Water the plants", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 29 },
      { key: "c030", label: "Straighten books and magazines", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 30 },
      { key: "c031", label: "Vacuum the couch", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 31 },
      { key: "c032", label: "Vacuum under the cushions", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 32 },
      { key: "c033", label: "Vacuum the living room rug", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 33 },
      { key: "c034", label: "Open the windows for ten minutes", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 34 },
      { key: "c035", label: "Clear the bathroom counter", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 35 },
      { key: "c036", label: "Clean the mirror", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 36 },
      { key: "c037", label: "Scrub the bathroom sink", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 37 },
      { key: "c038", label: "Scrub the toilet bowl", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 38 },
      { key: "c039", label: "Wipe the toilet seat and outside", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 39 },
      { key: "c040", label: "Scrub the shower or tub", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 40 },
      { key: "c041", label: "Clean the shower glass or curtain", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 41 },
      { key: "c042", label: "Wipe the tiles", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 42 },
      { key: "c043", label: "Hang fresh towels", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 43 },
      { key: "c044", label: "Restock toilet paper", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 44 },
      { key: "c045", label: "Empty the bathroom bin", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 45 },
      { key: "c046", label: "Wipe the bathroom cabinets", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 46 },
      { key: "c047", label: "Shake out the bath mat", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 47 },
      { key: "c048", label: "Mop the bathroom floor", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 48 },
      { key: "c049", label: "Make the bed", suit: "mind", imm: 2, quota: { n: 1, per: "week" }, order: 49 },
      { key: "c050", label: "Strip the bed", suit: "mind", imm: 2, quota: { n: 1, per: "week" }, order: 50 },
      { key: "c051", label: "Put on fresh sheets", suit: "mind", imm: 2, quota: { n: 1, per: "week" }, order: 51 },
      { key: "c052", label: "Start the sheets in the wash", suit: "mind", imm: 2, quota: { n: 1, per: "week" }, order: 52 },
      { key: "c053", label: "Put away clean clothes", suit: "mind", imm: 2, quota: { n: 1, per: "week" }, order: 53 },
      { key: "c054", label: "Hang up what's on the chair", suit: "mind", imm: 2, quota: { n: 1, per: "week" }, order: 54 },
      { key: "c055", label: "Clear the nightstand", suit: "mind", imm: 2, quota: { n: 1, per: "week" }, order: 55 },
      { key: "c056", label: "Dust the dresser", suit: "mind", imm: 2, quota: { n: 1, per: "week" }, order: 56 },
      { key: "c057", label: "Gather the dirty laundry", suit: "mind", imm: 2, quota: { n: 1, per: "week" }, order: 57 },
      { key: "c058", label: "Clear out under the bed", suit: "mind", imm: 2, quota: { n: 1, per: "week" }, order: 58 },
      { key: "c059", label: "Vacuum the bedroom", suit: "mind", imm: 2, quota: { n: 1, per: "week" }, order: 59 },
      { key: "c060", label: "Open the curtains and air it out", suit: "mind", imm: 2, quota: { n: 1, per: "week" }, order: 60 },
      { key: "c061", label: "Start a load of laundry", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 61 },
      { key: "c062", label: "Move the load to the dryer", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 62 },
      { key: "c063", label: "Fold a load", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 63 },
      { key: "c064", label: "Put a load away", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 64 },
      { key: "c065", label: "Match the socks", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 65 },
      { key: "c066", label: "Clean the dryer lint trap", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 66 },
      { key: "c067", label: "Wash the towels", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 67 },
      { key: "c068", label: "Hang the delicates to dry", suit: "home", imm: 2, quota: { n: 1, per: "week" }, order: 68 },
      { key: "c069", label: "Sweep the hallway", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 69 },
      { key: "c070", label: "Vacuum the stairs", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 70 },
      { key: "c071", label: "Mop the hallway", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 71 },
      { key: "c072", label: "Shake out the doormats", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 72 },
      { key: "c073", label: "Wipe the door handles", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 73 },
      { key: "c074", label: "Wipe the baseboards in one room", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 74 },
      { key: "c075", label: "Dust the ceiling fan", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 75 },
      { key: "c076", label: "Dust the window sills", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 76 },
      { key: "c077", label: "Clean one window", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 77 },
      { key: "c078", label: "Dust the light fixtures", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 78 },
      { key: "c079", label: "Empty all the small bins", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 79 },
      { key: "c080", label: "Vacuum the rugs", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 80 },
      { key: "c081", label: "Clear the entryway", suit: "work", imm: 2, quota: { n: 1, per: "week" }, order: 81 },
      { key: "c082", label: "Put the shoes away", suit: "work", imm: 2, quota: { n: 1, per: "week" }, order: 82 },
      { key: "c083", label: "Hang up coats and bags", suit: "work", imm: 2, quota: { n: 1, per: "week" }, order: 83 },
      { key: "c084", label: "Sort the mail", suit: "work", imm: 2, quota: { n: 1, per: "week" }, order: 84 },
      { key: "c085", label: "Recycle old papers", suit: "work", imm: 2, quota: { n: 1, per: "week" }, order: 85 },
      { key: "c086", label: "Tidy one closet shelf", suit: "work", imm: 2, quota: { n: 1, per: "week" }, order: 86 },
      { key: "c087", label: "Clear the desk", suit: "work", imm: 2, quota: { n: 1, per: "week" }, order: 87 },
      { key: "c088", label: "Wipe the desk", suit: "work", imm: 2, quota: { n: 1, per: "week" }, order: 88 },
      { key: "c089", label: "File or toss loose papers", suit: "work", imm: 2, quota: { n: 1, per: "week" }, order: 89 },
      { key: "c090", label: "Wipe the keyboard and mouse", suit: "work", imm: 2, quota: { n: 1, per: "week" }, order: 90 },
      { key: "c091", label: "Tame the cables", suit: "work", imm: 2, quota: { n: 1, per: "week" }, order: 91 },
      { key: "c092", label: "Empty the desk bin", suit: "work", imm: 2, quota: { n: 1, per: "week" }, order: 92 },
      { key: "c093", label: "Sweep the porch", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 93 },
      { key: "c094", label: "Take the bins to the curb", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 94 },
      { key: "c095", label: "Wipe out the trash can", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 95 },
      { key: "c096", label: "Empty the vacuum", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 96 },
      { key: "c097", label: "Clear out the car", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 97 },
      { key: "c098", label: "Change the air filter", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 98 },
      { key: "c099", label: "Test the smoke alarms", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 99 },
      { key: "c100", label: "Put the cleaning stuff away", suit: "body", imm: 2, quota: { n: 1, per: "week" }, order: 100 },
    ],
  },
  {
    key: "powerlifting",
    name: "Powerlifting sprint",
    about: "A month of squat, bench and deadlift with accessories, cardio, fuel and recovery. Body is training, home is fuel, mind is recovery, work is tracking.",
    cards: [
      { key: "squat", label: "Squat 5×5", suit: "body", imm: 3, quota: { n: 1, per: "week" }, tonnage: 5625 },
      { key: "bench", label: "Bench 5×5", suit: "body", imm: 3, quota: { n: 1, per: "week" }, tonnage: 4125 },
      { key: "dead", label: "Deadlift 3×5", suit: "body", imm: 3, quota: { n: 1, per: "week" }, tonnage: 4125 },
      { key: "pull", label: "Pull-ups", suit: "body", imm: 2, quota: { n: 1, per: "week" } },
      { key: "row", label: "Barbell rows 4×8", suit: "body", imm: 2, quota: { n: 1, per: "week" } },
      { key: "lunge", label: "Walking lunges", suit: "body", imm: 2, quota: { n: 1, per: "week" } },
      { key: "core", label: "Core circuit", suit: "body", imm: 2, quota: { n: 1, per: "week" } },
      { key: "z2", label: "Zone 2 cardio 30 min", suit: "body", imm: 2, quota: { n: 2, per: "week" } },
      { key: "protein", label: "g protein", amounts: [20, 30, 40], suit: "home", imm: 4, quota: { n: 160, per: "day" }, buffer: { self: 120 } },
      { key: "water", label: "ml water", amounts: [250, 500], suit: "home", imm: 4, quota: { n: 3000, per: "day" }, buffer: { self: 30 } },
      { key: "creatine", label: "Creatine 5 g", suit: "home", imm: 2, quota: { n: 1, per: "day" } },
      { key: "stretch", label: "Stretch 10 min", suit: "mind", imm: 2, quota: { n: 1, per: "day" } },
      { key: "roll", label: "Foam roll", suit: "mind", imm: 2, quota: { n: 3, per: "week" } },
      { key: "breath", label: "Breathing 5 min", suit: "mind", imm: 2, quota: { n: 1, per: "day" } },
      { key: "heat", label: "Hot shower or sauna", suit: "mind", imm: 1, quota: { n: 3, per: "week" }, opensAt: "17:00" },
      { key: "weigh", label: "Weigh in", suit: "work", imm: 3, quota: { n: 1, per: "week" } },
      { key: "log", label: "Log the session", suit: "work", imm: 2, quota: { n: 1, per: "week" } },
      { key: "rm_s", label: "Squat 1-rep max", suit: "body", imm: 3, quota: { n: 1, per: "month" } },
      { key: "rm_b", label: "Bench 1-rep max", suit: "body", imm: 3, quota: { n: 1, per: "month" } },
      { key: "rm_d", label: "Deadlift 1-rep max", suit: "body", imm: 3, quota: { n: 1, per: "month" } },
    ],
  },
  {
    key: "mindful",
    name: "Mindful day",
    about: "Slow, offline things: sitting, journaling, walking, reading. Goes with the Mindful day map.",
    cards: [
      { key: "meditate", label: "Meditate 10 min", suit: "mind", imm: 3, quota: { n: 1, per: "day" } },
      { key: "journal", label: "Journal one page", suit: "mind", imm: 2, quota: { n: 1, per: "day" } },
      { key: "tea", label: "Tea and nothing else", suit: "home", imm: 2, quota: { n: 1, per: "day" } },
      { key: "walk", label: "Walk outside 20 min", suit: "body", imm: 3, quota: { n: 1, per: "day" } },
      { key: "phone", label: "Phone in a drawer for an hour", suit: "mind", imm: 3, quota: { n: 2, per: "day" }, buffer: { self: 180 } },
      { key: "stretch", label: "Slow stretch", suit: "body", imm: 2, quota: { n: 1, per: "day" } },
      { key: "read", label: "Read 20 min", suit: "mind", imm: 2, quota: { n: 1, per: "day" } },
      { key: "gratitude", label: "Write three good things", suit: "mind", imm: 2, quota: { n: 1, per: "day" } },
    ],
  },
  {
    key: "selfcare",
    name: "Self-care",
    about: "The body stuff that slips while you work: bathroom, stretching, walking, eating. Focus mode shows these (and Drink water) as a little desk scene.",
    cards: [
      { key: "bathroom", label: "Bathroom break", suit: "body", imm: 3, beef: 1, quota: { n: 6, per: "day" } },
      { key: "stretch", label: "Stretch", variants: ["Neck and shoulders", "Stand up, reach high", "Hips and hamstrings", "Wrists and hands"], suit: "body", imm: 2, beef: 1, quota: { n: 8, per: "day" } },
      { key: "walk", label: "Take a walk", variants: ["Around the block", "Five minutes outside", "Up and down the stairs"], suit: "body", imm: 2, beef: 2, quota: { n: 4, per: "day" } },
      { key: "eat", label: "Eat something", variants: ["A real meal", "A snack with protein", "Some fruit"], suit: "body", imm: 3, beef: 2, quota: { n: 3, per: "day" } },
    ],
  },
  {
    key: "artists",
    name: "The Artist's Way",
    about: "Julia Cameron's 12-week creativity course: three longhand pages every morning, a solo artist date each week, the week's chapter and exercises, and a check-in.",
    cards: [
      { key: "pages", label: "Morning pages", variants: ["Three pages, longhand, no rereading", "Three pages: whatever's on your mind", "Three pages before anything else"], suit: "mind", imm: 4, beef: 3, quota: { n: 1, per: "day" }, opensAt: "05:00", closesAt: "11:00" },
      { key: "date", label: "Artist date", variants: ["An hour or two, alone, somewhere that delights you", "Go somewhere new, by yourself", "Fill the well: wander, look, listen"], suit: "mind", imm: 2, beef: 4, quota: { n: 1, per: "week" } },
      { key: "chapter", label: "Read this week's chapter", suit: "work", imm: 2, beef: 2, quota: { n: 1, per: "week" } },
      { key: "task", label: "Do one of this week's exercises", suit: "work", imm: 2, beef: 2, quota: { n: 3, per: "week" } },
      { key: "walk", label: "Walk alone 20 min", suit: "body", imm: 1, beef: 1, quota: { n: 1, per: "week" } },
      { key: "checkin", label: "Weekly check-in", variants: ["Pages every day this week? Artist date? What came up?"], suit: "work", imm: 3, beef: 1, quota: { n: 1, per: "week" } },
    ],
  },
];

/* ---------- making many cards at once ---------- */
// One card per line. A plain line is just its name; anything after "|" is optional, in any order:
//   Wipe the mirror
//   Clean the toilet | 2/week
//   squats | 20/day | body | 5,10,20 | beef 3
//   Morning pages | 1/day | mind | from 5am | until 11am | v: three pages; no rereading | note: longhand
// Targets: "2/week", "3 a day", "daily", "weekly", "monthly". Suits: body, home, mind, work (or ● ■ ▲ ◆).
// Amounts: numbers with commas. "beef 3" or "b3". "v:" variations split by ";". "note:" a note.
// Lines starting with "#", "//" or "```" are skipped, and so are list bullets and numbering ("- ", "1. ").
const SUIT_WORDS = { body: "body", home: "home", mind: "mind", work: "work", "●": "body", "■": "home", "▲": "mind", "◆": "work" };
const PER_WORDS = { d: "day", day: "day", days: "day", daily: "day", w: "week", wk: "week", week: "week", weeks: "week", weekly: "week", m: "month", mo: "month", month: "month", months: "month", monthly: "month" };
function readClock(t) {
  const m = String(t).trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?$/);
  if (!m) return null;
  let h = +m[1]; const min = +(m[2] || 0);
  if (m[3]) { h = h % 12 + (m[3][0] === "p" ? 12 : 0); }
  if (h > 23 || min > 59) return null;
  return String(h).padStart(2, "0") + ":" + String(min).padStart(2, "0");
}
export function parseCardList(text, defaults = {}) {
  const base = { suit: defaults.suit || "body", quota: defaults.quota || { n: 1, per: "day" }, imm: 3 };
  const out = [], bad = [];
  String(text || "").split(/\r?\n/).forEach((raw, i) => {
    let line = raw.replace(/\t/g, " | ").trim();
    if (!line || /^(#|\/\/|```)/.test(line)) return;
    line = line.replace(/^([-*•]|\d+[.)])\s+/, "");
    const [name0, ...parts] = line.split("|").map((x) => x.trim());
    const name = (defaults.prefix ? defaults.prefix.trim() + " " : "") + name0 + (defaults.suffix ? " " + defaults.suffix.trim() : "");
    if (!name0) { bad.push({ line: i + 1, text: raw, why: "no name" }); return; }
    const c = { label: name.trim(), suit: base.suit, imm: base.imm, quota: { ...base.quota }, active: true, plays: 0 };
    for (const p0 of parts) {
      const p = p0.toLowerCase();
      if (!p) continue;
      let m;
      if (SUIT_WORDS[p]) c.suit = SUIT_WORDS[p];
      else if ((m = p.match(/^(\d+)\s*(?:\/|x|times|per|a|an|every)?\s*(?:a |an |per |\/)?\s*([a-z]+)$/)) && PER_WORDS[m[2]]) c.quota = { n: +m[1], per: PER_WORDS[m[2]] };
      else if (PER_WORDS[p] && p.length > 2) c.quota = { n: 1, per: PER_WORDS[p] };
      else if ((m = p.match(/^(?:beef|b)\s*([1-7])$/))) c.beef = +m[1];
      else if ((m = p.match(/^(?:imm|!)\s*([1-5])$/))) c.imm = +m[1];
      else if (/^\d+(\s*,\s*\d+)+$/.test(p)) c.amounts = p.split(",").map((x) => +x.trim()).filter((x) => x > 0);
      else if ((m = p0.match(/^(?:v|variations?)\s*:\s*(.+)$/i))) c.variants = m[1].split(";").map((x) => x.trim()).filter(Boolean);
      else if ((m = p0.match(/^(?:note|notes)\s*:\s*(.+)$/i))) c.notes = m[1].trim();
      else if ((m = p.match(/^(?:from|after)\s+(.+)$/)) && readClock(m[1])) c.opensAt = readClock(m[1]);
      else if ((m = p.match(/^(?:until|before|by)\s+(.+)$/)) && readClock(m[1])) c.closesAt = readClock(m[1]);
      else bad.push({ line: i + 1, text: p0, why: "didn't understand" });
    }
    out.push(c);
  });
  return { cards: out, bad };
}
/** Pasted cards keep the order they were pasted in, after any ordered cards the deck already has. */
export function inPastedOrder(list, deckCards = []) {
  const last = Math.max(0, ...deckCards.map((c) => c.order || 0));
  return list.map((c, i) => ({ ...c, order: last + 1 + i }));
}
/** "Play ___ in open D" × ["I–IV–V", "ii–V–I"] → one line per fill. "___" or "{}" marks the blank. */
export function seriesLines(template, fills) {
  const t = String(template || "").trim();
  const list = String(fills || "").split(/\r?\n|;/).map((x) => x.trim()).filter(Boolean);
  if (!t || !list.length) return "";
  return list.map((f) => (/___|\{\}/.test(t) ? t.replace(/___|\{\}/, f) : t + " " + f)).join("\n");
}
/** Instructions to paste into any AI chat so its answer drops straight into "Paste a list". */
export function aiDeckPrompt(topic = "") {
  return `You're writing cards for Prompter, a phone app that deals one short prompt at a time as a card. I swipe each card to answer it (done, not now, later). A deck is a themed set of cards, like "Self-care" or "House clean". The app spreads each card's deals across the day or week to hit its target, so cards should be things I can actually do when they show up.

## PURPOSE (fill this in)
- Make: a whole deck
- About: ${topic || "[the goal or theme, e.g. \"getting back into guitar\"]"}
- Who it's for / context: [e.g. "me, working from home, 20 min free most evenings"]
- How many cards: 15–30
- Anything to avoid: [optional]

## OUTPUT FORMAT (follow exactly)
Reply with ONLY the lines below, in one plain-text code block. No intro, no explanation after.

First line, a comment with the deck's name and one emoji (the app skips lines starting with #; I type these in myself):
# Deck: <Name> <emoji>

Then one card per line:
Card name | target | suit | options

Rules:
1. Card name: the words on the card. Short (2–6 words, max ~40 characters), sentence case, no full stop. Start with a verb when it's a task. Never put a "|" in it, and don't start it with "#", "-" or a number followed by "." or ")".
2. target: how often it should come up. Write it as N/day, N/week or N/month (e.g. 1/day, 3/week, 2/month). No hourly targets.
3. suit: exactly one of body, home, mind, work. Always include it.
   - body: movement, food, water, sleep, health
   - home: chores, errands, the house, cooking
   - mind: rest, reflection, creativity, learning, people
   - work: job tasks, admin, planning, tracking, check-ins
   (A themed deck may give the four suits its own meanings; if so, say how in the comment line.)
4. options: add only when they help, each after its own "|", in any order:
   - beef N: how big a job it is, 1 (tiny) to 7 (huge). Shows as a big number on the card. Leave it off for small things.
   - imm N: how pushy the reminder is, 1 to 5. Default is 3. Use 4 or 5 only for things that must not be missed (they ring louder and show on the lock screen). Most cards should be 1–3.
   - from 7am / until 11am: only deal it inside this window (17:00 style times work too).
   - v: variation one; variation two; variation three
     Different ways to do the same card. One is picked at random and shown under the name. Split with ";". Keep each short.
   - note: one short tip. Plain text, no "|".
   - Amounts (counted things only): give the unit as the card name with no number, e.g. "squats", and list 2+ numbers like 5,10,20. Each deal picks one ("10 squats"). The target is then the TOTAL units, e.g. squats | 50/day | body | 5,10,20. To put the number mid-sentence use #: "Drink # glasses".

## WRITING GUIDANCE
- One concrete action per card, small enough to start right away. "Wipe the mirror", not "Clean the bathroom".
- Say the size when it helps: "Walk outside 20 min", "Journal one page", "Squat 5×5".
- Plain, friendly words. No hype, no exclamation marks, no emoji in card names.
- Keep the pace gentle. Add up the targets: a whole deck should come to roughly 3–8 deals a day, not 20. Weekly is fine for most chores; daily only for real daily habits.
- No two cards that mean the same thing.
- Use variations instead of near-duplicate cards ("Stretch" with v: neck and shoulders; hips and hamstrings).
- For a quick-play or checklist deck (work through it in one go), list cards in the order they'd be done and give them all 1/week.

## EXAMPLE (a small deck)
# Deck: Kitchen reset 🧽
Clear the counters | 3/week | home
Load the dishwasher | 1/day | home | from 6pm
Wipe the stovetop | 2/week | home
Toss old food from the fridge | 1/week | home | beef 2
Scrub the sink | 1/week | home | v: with baking soda; just hot water and soap
Take out the trash | 2/week | home | note: check recycling too
Drink # glasses of water | 8/day | body | 1,2
Plan three dinners | 1/week | work | beef 2

A single card is the same format, on one line:
Morning pages | 1/day | mind | from 5am | until 11am | beef 3 | v: three pages, longhand; whatever's on your mind`;
}
