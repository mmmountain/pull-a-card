import "react-native-url-polyfill/auto";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { createClient } from "@supabase/supabase-js";
import { SUPABASE_URL, SUPABASE_KEY } from "./config";
import { MAP_LIBRARY, canPlayAt, fitsSpots, installMap, live, newlyMissed, placeCard } from "./maps";
import { filtersFor, DECK_LIBRARY, everydayId, myDecks, SEED_CARDS, BEDTIME_CARD, takeoverActive, nudgedTempo, holdReminder, bufferBlock, bufferMessage, activeLocks, canPlay, dealFrom, lockMessage, markDrawn, myChaos, myDeck, newId, nextTurn, pickCard } from "./model";

export const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

export const configured = !SUPABASE_URL.includes("YOUR-PROJECT") && !SUPABASE_KEY.includes("YOUR-");

/* ---------- local profile (who am I, which room) ---------- */
const PROFILE_KEY = "pac.profile.v1";
export const DEFAULT_PREFS = { everyMins: 120, startHour: 8, endHour: 21, notify: true };

export async function loadProfile() {
  try {
    const raw = await AsyncStorage.getItem(PROFILE_KEY);
    if (raw) return JSON.parse(raw);
  } catch {}
  return null;
}
export async function saveProfile(p) {
  try {
    await AsyncStorage.setItem(PROFILE_KEY, JSON.stringify(p));
  } catch {}
}

/* ---------- room documents: docs(room, coll, id, data) ---------- */
// A tiny document store on one Postgres table, mirroring the web page's collections:
// cards, players, tables (one per player), hands, plays, discards, config/main, game/main.

async function upsert(room, coll, id, data) {
  const { error } = await supabase.from("docs").upsert({ room, coll, id, data, updated_at: new Date().toISOString() });
  if (error) throw new Error(error.message);
}
async function remove(room, coll, id) {
  const { error } = await supabase.from("docs").delete().match({ room, coll, id });
  if (error) throw new Error(error.message);
}
async function getDoc(room, coll, id) {
  const { data, error } = await supabase.from("docs").select("data").match({ room, coll, id }).maybeSingle();
  if (error) throw new Error(error.message);
  return data ? data.data : null;
}
async function listColl(room, coll) {
  const { data, error } = await supabase.from("docs").select("id,data").match({ room, coll });
  if (error) throw new Error(error.message);
  return (data || []).map((r) => ({ id: r.id, ...r.data }));
}

export async function fetchRoom(room) {
  const { data, error } = await supabase.from("docs").select("coll,id,data").eq("room", room);
  if (error) throw new Error(error.message);
  return shape(data || []);
}

export function shape(rows) {
  const s = { maps: [], decks: [], cards: [], players: [], tables: {}, hands: [], plays: [], discards: [], config: { chaos: 30 }, game: { turn: 1, active: null } };
  for (const r of rows) {
    const d = { id: r.id, ...r.data };
    if (r.coll === "maps") s.maps.push(d);
    else if (r.coll === "decks") s.decks.push(d);
    else if (r.coll === "cards") s.cards.push(d);
    else if (r.coll === "players") s.players.push(d);
    else if (r.coll === "tables") s.tables[r.id] = r.data;
    else if (r.coll === "hands") s.hands.push(d);
    else if (r.coll === "plays") s.plays.push(d);
    else if (r.coll === "discards") s.discards.push(d);
    else if (r.coll === "config" && r.id === "main") s.config = { chaos: 30, ...r.data };
    else if (r.coll === "game" && r.id === "main") s.game = { turn: 1, active: null, ...r.data };
  }
  return s;
}

export function subscribeRoom(room, onChange) {
  const ch = supabase
    .channel("room-" + room)
    .on("postgres_changes", { event: "*", schema: "public", table: "docs", filter: "room=eq." + room }, () => onChange())
    .subscribe();
  return () => {
    supabase.removeChannel(ch);
  };
}

/* ---------- raw docs (for the deck library sync) ---------- */
export const putDoc = (room, coll, id, data) => upsert(room, coll, id, data);
export const getDocIn = (room, coll, id) => getDoc(room, coll, id);
export const delDoc = (room, coll, id) => remove(room, coll, id);

/* ---------- undo ---------- */
// Snapshot every doc at your tables before a move and after it; undo puts back only the docs that move changed,
// so a friend's moves in between are left alone.
export async function snapshot(rooms) {
  const { data, error } = await supabase.from("docs").select("room,coll,id,data").in("room", rooms);
  if (error) throw new Error(error.message);
  const m = new Map();
  for (const r of data || []) m.set(r.room + "\u0000" + r.coll + "\u0000" + r.id, JSON.stringify(r.data));
  return m;
}
/** The docs a move changed: [{ key, before }] where before is null for docs the move created. */
export function diffSnap(before, after) {
  const out = [];
  for (const k of new Set([...before.keys(), ...after.keys()])) if (before.get(k) !== after.get(k)) out.push({ key: k, before: before.has(k) ? before.get(k) : null });
  return out;
}
export async function restore(changes) {
  for (const { key, before } of changes) {
    const [room, coll, id] = key.split("\u0000");
    if (before == null) await remove(room, coll, id);
    else await upsert(room, coll, id, JSON.parse(before));
  }
}

/* ---------- joining ---------- */
export async function joinRoom(room, me) {
  const p = await getDoc(room, "players", me.id);
  await upsert(room, "players", me.id, { ...(p || {}), name: me.name, joined: p?.joined || new Date().toISOString() });
  // Everyone gets their own deck. A newcomer starts with the starter cards.
  const [cards, players] = await Promise.all([listColl(room, "cards"), listColl(room, "players")]);
  if (!myDeck(cards, players, me.id).length) {
    for (const c of SEED_CARDS) {
      const { id, ...data } = c;
      await upsert(room, "cards", me.id + "-" + id, { ...data, owner: me.id });
    }
  }
  const g = await getDoc(room, "game", "main");
  if (!g || !g.active) await upsert(room, "game", "main", { turn: g?.turn || 1, active: me.id });
}

/* ---------- moves ---------- */
async function advance(room, me) {
  const [players, game] = await Promise.all([listColl(room, "players"), getDoc(room, "game", "main")]);
  const g = game || { turn: 1, active: me.id };
  if (g.active !== me.id) return;
  await upsert(room, "game", "main", nextTurn(players, g, me.id));
}

export async function draw(room, me, win = {}) {
  const [cards, hands, tables, players, plays, decks, maps] = await Promise.all([listColl(room, "cards"), listColl(room, "hands"), listColl(room, "tables"), listColl(room, "players"), listColl(room, "plays"), listColl(room, "decks"), listColl(room, "maps")]);
  const up = tables.find((t) => t.id === me.id);
  const busy = up && !up.empty ? [up.cardId] : [];
  const k = pickCard(myDeck(cards, players, me.id, decks, maps), busy, myChaos(players, me.id), Date.now(), Math.random, { ...win, plays, meId: me.id, filters: filtersFor(players, me.id) });
  if (!k) return null;
  const t = dealFrom(k, Date.now(), Math.random, win);
  await upsert(room, "tables", me.id, t);
  const { id, ...cd } = k;
  await upsert(room, "cards", id, { ...cd, ...markDrawn(cd, t.drawnAt, t.amount) });
  return t;
}

/** Overwrite your face-up card (used to stamp a cross-table link on it). */
export async function setTop(room, me, t) { await upsert(room, "tables", me.id, t); }

/** Put a specific card (e.g. from a fired notification) face-up, if the table is empty. */
export async function placeOnTable(room, me, t) {
  const cur = await getDoc(room, "tables", me.id);
  if (cur && !cur.empty) return cur;
  await upsert(room, "tables", me.id, t);
  const card = await getDoc(room, "cards", t.cardId);
  if (card) await upsert(room, "cards", t.cardId, { ...card, ...markDrawn(card, t.drawnAt, t.amount) });
  return t;
}

async function logPlay(room, me, t, combo = null, at = null, meta = {}) {
  // Catch-up credit is logged at the time the card was due, and marked so it can be told apart.
  const now = meta.at || new Date().toISOString();
  const game = (await getDoc(room, "game", "main")) || { turn: 1 };
  await upsert(room, "plays", newId(), {
    seat: me.id, cardId: t.cardId, label: t.label, base: t.base || t.label, amount: t.amount ?? null, variant: t.variant || "", suit: t.suit, imm: t.imm, turn: game.turn || 1, at: now, combo,
    ...(meta.catchup ? { catchup: true } : {}),
  });
  const card = await getDoc(room, "cards", t.cardId);
  if (card) await upsert(room, "cards", t.cardId, { ...card, lastPlayed: now, plays: (card.plays || 0) + 1 });
  try { await placeOnMaps(room, me, t, card, at); } catch {}
}

/* ---------- maps ---------- */
const libTonnage = (cardId) => { for (const d of DECK_LIBRARY) for (const c of d.cards) if (c.tonnage && cardId.endsWith("-" + d.key + "-" + c.key)) return c.tonnage; return null; };

/** A played card lands on a map: on the spot you chose, or the best open spot on your active maps. */
async function placeOnMaps(room, me, t, card, at = null) {
  const now = Date.now();
  const maps = (await listColl(room, "maps")).filter((m) => m.owner === me.id && m.active !== false);
  let hit = null;
  if (at) {
    const m = maps.find((x) => x.id === at.mapId), lm = m && live(m, now), sp = lm?.spots[at.spotId];
    if (sp && canPlayAt(lm, sp, t, now)) hit = { map: lm, spot: sp };
  }
  hit = hit || fitsSpots(maps, t, now)[0];
  if (!hit) return null;
  const { id, ...data } = placeCard(hit.map, hit.spot.id, t, { tonnage: card?.tonnage ?? libTonnage(t.cardId) }, now);
  await upsert(room, "maps", id, data);
  return id;
}

/** Play a held card onto a specific spot. */
export async function playToSpot(room, me, handId, mapId, spotId) {
  const h = await getDoc(room, "hands", handId);
  if (!h) return false;
  await guardLock(room, me, [h.cardId]);
  const m = await getDoc(room, "maps", mapId);
  const lm = m && live(m), sp = lm?.spots?.[spotId];
  if (!sp || !canPlayAt(lm, sp, h)) throw new Error("That spot isn't open for this card right now.");
  await remove(room, "hands", handId);
  await logPlay(room, me, h, null, { mapId, spotId });
  await advance(room, me);
  return true;
}

export async function addLibraryMap(room, me, key) {
  const tpl = MAP_LIBRARY.find((m) => m.key === key);
  if (!tpl) throw new Error("That map isn't in the library.");
  const deckId = tpl.deckKey === "everyday" ? everydayId(me.id) : await addLibraryDeck(room, me, tpl.deckKey);
  const cards = (await listColl(room, "cards")).filter((c) => (c.owner || me.id) === me.id);
  const resolve = (k) => {
    if (tpl.deckKey === "everyday") return k === "bed" ? (cards.find((c) => c.id === me.id + "-bed") || cards.find((c) => /go to bed/i.test(c.label)))?.id || null : null;
    const id = me.id + "-" + tpl.deckKey + "-" + k;
    return cards.some((c) => c.id === id) ? id : null;
  };
  const id = me.id + ":" + tpl.key;
  await upsert(room, "maps", id, installMap(tpl, me.id, deckId, resolve));
  await addUseDecks(room, me, [deckId]);
  return id;
}
/**
 * One map at a time per table. Picking a map switches the others off but keeps their spots (a save state).
 * Spots it missed while it was off are marked handled, so coming back doesn't flood your hand.
 * Pass null to play on the plain stack instead.
 */
/** Empty a map's spots now instead of waiting for the next round. Missed spots don't hand you their cards again. */
export async function clearRound(room, me, mapId) {
  const m = await getDoc(room, "maps", mapId);
  if (!m) return;
  const spots = {};
  for (const [id, sp] of Object.entries(m.spots || {})) { const { filled, total, pile, ...rest } = sp; spots[id] = rest; }
  await upsert(room, "maps", mapId, { ...m, spots });
}

export async function useMap(room, me, mapId) {
  const now = Date.now();
  for (const m0 of (await listColl(room, "maps")).filter((m) => m.owner === me.id)) {
    const on = m0.id === mapId;
    const { id, ...data } = m0;
    if (!on) { if (m0.active !== false) await upsert(room, "maps", id, { ...data, active: false }); continue; }
    const m = live(data, now), miss = new Set(newlyMissed(m, now).map((sp) => sp.id));
    const spots = { ...m.spots };
    for (const sid of miss) spots[sid] = { ...spots[sid], dealtMiss: true };
    const { fresh, ...rest } = m;
    await upsert(room, "maps", id, { ...rest, spots, active: true });
  }
}
async function patchMe(room, me, patch) {
  const p = (await getDoc(room, "players", me.id)) || { name: me.name, joined: new Date().toISOString() };
  await upsert(room, "players", me.id, { ...p, ...patch });
}
/** The plain stack: plays pile up by card for the day, week or month. */
export const setStackPer = (room, me, per) => patchMe(room, me, { stackPer: per });
/** Which of your decks this table deals from (null = all of them). */
export const setUseDecks = (room, me, ids) => patchMe(room, me, { useDecks: ids });
/**
 * Reset one deck at this table: every card of it in your hand (and face up) goes back in the deck.
 * With `counts`, also forget how many times its cards were dealt, so their pace starts over.
 * Plays already made stay in the table's history. Returns how many held cards went back.
 */
export async function resetDeck(room, me, deckId, counts = false) {
  const [cards, hands, top] = await Promise.all([listColl(room, "cards"), listColl(room, "hands"), getDoc(room, "tables", me.id)]);
  const ids = new Set(cards.filter((c) => (c.owner || me.id) === me.id && (c.deck || everydayId(me.id)) === deckId).map((c) => c.id));
  const n = await returnHeld(room, me, hands.filter((h) => h.seat === me.id && ids.has(h.cardId)).map((h) => h.id));
  if (top && !top.empty && ids.has(top.cardId)) await upsert(room, "tables", me.id, { empty: true });
  if (counts) for (const c of cards) if (ids.has(c.id)) { const { id, ...d } = c; await upsert(room, "cards", id, { ...d, drawLog: [], lastDrawn: null, dueAt: null }); }
  return n;
}

/**
 * Put held cards back in their decks without playing them (all of yours here, or just `handIds`).
 * Each one's deal is taken back off its card's count, so it's owed again and comes back around.
 * A held card is only: which card, the words as dealt, when you held it, and any reminder. Nothing else is lost.
 */
export async function returnHeld(room, me, handIds = null) {
  const hands = (await listColl(room, "hands")).filter((h) => h.seat === me.id && (!handIds || handIds.includes(h.id)));
  if (!hands.length) return 0;
  const cards = new Map((await listColl(room, "cards")).map((c) => [c.id, c]));
  const touched = new Set();
  for (const h of hands) {
    await remove(room, "hands", h.id);
    const c = cards.get(h.cardId);
    if (!c || !h.drawnAt) continue;
    const log = [...(c.drawLog || [])];
    const i = log.map((e) => (typeof e === "string" ? e : e.at)).lastIndexOf(h.drawnAt);
    if (i >= 0) { log.splice(i, 1); cards.set(c.id, { ...c, drawLog: log }); touched.add(c.id); }
  }
  for (const id of touched) { const { id: _, ...d } = cards.get(id); await upsert(room, "cards", id, d); }
  return hands.length;
}

/** Save a list of filters: yours (in your library room) or this table's. */
export const setFilters = (room, me, list) => patchMe(room, me, { filters: list });
/** Turn decks on at this table (when a map that uses them is put on). */
export async function addUseDecks(room, me, ids) {
  const p = await getDoc(room, "players", me.id);
  if (!p || !Array.isArray(p.useDecks)) return; // already dealing every deck
  const next = [...new Set([...p.useDecks, ...ids.filter(Boolean)])];
  if (next.length !== p.useDecks.length) await upsert(room, "players", me.id, { ...p, useDecks: next });
}

/** Save a map from the editor. New maps become the table's map. Returns its id. */
export async function saveMap(room, me, mapId, draft) {
  const id = mapId || me.id + ":" + newId();
  const old = mapId ? await getDoc(room, "maps", mapId) : null;
  const { id: _i, fresh, ...d } = draft;
  // Keep what's been played this round on spots that still exist.
  const spots = {};
  for (const [sid, sp] of Object.entries(d.spots || {})) {
    const prev = old?.spots?.[sid];
    spots[sid] = prev ? { ...sp, filled: prev.filled, total: prev.total, pile: prev.pile, dealtMiss: prev.dealtMiss } : sp;
  }
  await upsert(room, "maps", id, { ...(old || {}), ...d, spots, owner: me.id, since: old?.since || new Date().toISOString(), active: old ? old.active : true });
  if (!old) await useMap(room, me, id);
  // Put on the decks of the cards this map asks for.
  const cards = await listColl(room, "cards");
  const want = new Set(Object.values(spots).filter((sp) => sp.accepts?.startsWith("card:")).map((sp) => sp.accepts.slice(5)));
  await addUseDecks(room, me, cards.filter((c) => want.has(c.id)).map((c) => c.deck || everydayId(me.id)));
  return id;
}

export async function setMapActive(room, me, mapId, active) {
  const m = await getDoc(room, "maps", mapId);
  if (m) await upsert(room, "maps", mapId, { ...m, active });
}
export async function deleteMap(room, me, mapId) { await remove(room, "maps", mapId); }

/** New round → empty the map. Missed spots hand you their card once, to play elsewhere or discard. Returns how many. */
export async function syncMaps(room, me) {
  const now = Date.now();
  const maps = (await listColl(room, "maps")).filter((m) => m.owner === me.id && m.active !== false);
  if (!maps.length) return 0;
  const cards = await listColl(room, "cards");
  let n = 0;
  for (const m0 of maps) {
    const m = live(m0, now), miss = newlyMissed(m, now);
    if (!miss.length && !m.fresh) continue;
    const spots = { ...m.spots };
    for (const sp of miss) {
      const card = cards.find((c) => "card:" + c.id === sp.accepts);
      if (card) {
        const t = dealFrom(card, now, Math.random, {});
        await upsert(room, "hands", newId(), { ...t, seat: me.id, heldAt: new Date(now).toISOString(), remindAt: null, fromMap: m.name });
        n++;
      }
      spots[sp.id] = { ...sp, dealtMiss: true };
    }
    const { id, fresh, ...data } = m;
    await upsert(room, "maps", m0.id, { ...data, spots });
  }
  return n;
}

/** Throws if a lock card in your hand blocks playing these cards. */
async function guardLock(room, me, cardIds) {
  const [cards, hands, plays] = await Promise.all([listColl(room, "cards"), listColl(room, "hands"), listColl(room, "plays")]);
  const locks = activeLocks(cards, hands, me.id);
  if (!canPlay(locks, cardIds)) throw new Error(lockMessage(locks));
  for (const id of cardIds) {
    const card = cards.find((c) => c.id === id);
    const block = card && bufferBlock(card, plays, me.id);
    if (block) throw new Error(`Not yet: ${card.label}. ${bufferMessage(block)}`);
  }
}

async function clearTableIf(room, me, cardId) {
  const cur = await getDoc(room, "tables", me.id);
  if (cur && !cur.empty && (!cardId || cur.cardId === cardId)) await upsert(room, "tables", me.id, { empty: true });
}

export async function playCard(room, me, t, meta = {}) {
  if (!meta.catchup) await guardLock(room, me, [t.cardId]);
  await logPlay(room, me, t, null, null, meta);
  await clearTableIf(room, me, t.cardId);
  await advance(room, me);
}

export async function holdCard(room, me, t, remindAt = null, handId = newId()) {
  const { empty, id, ...card } = t;
  await upsert(room, "hands", handId, { ...card, seat: me.id, heldAt: new Date().toISOString(), remindAt: remindAt ? remindAt.toISOString() : null });
  await clearTableIf(room, me, t.cardId);
  await advance(room, me);
  return handId;
}

export async function playFromHand(room, me, handId) {
  const h = await getDoc(room, "hands", handId);
  if (h) await guardLock(room, me, [h.cardId]);
  if (!h) return false;
  await remove(room, "hands", handId);
  await logPlay(room, me, h);
  await advance(room, me);
  return true;
}

export async function discardFromHand(room, me, handId) {
  const h = await getDoc(room, "hands", handId);
  if (!h) return false;
  await remove(room, "hands", handId);
  await upsert(room, "discards", newId(), { seat: me.id, label: h.label, suit: h.suit, at: new Date().toISOString() });
  return true;
}

export async function setRemind(room, handId, at) {
  const h = await getDoc(room, "hands", handId);
  if (!h) return false;
  await upsert(room, "hands", handId, { ...h, remindAt: at ? at.toISOString() : null });
  return true;
}

export const getHand = (room, handId) => getDoc(room, "hands", handId);

/* ---------- deck editing ---------- */
export const deleteCard = (room, id) => remove(room, "cards", id);
export async function saveCard(room, me, card) {
  const { id, ...data } = card;
  await upsert(room, "cards", id || me.id + "-" + newId(), { ...data, owner: data.owner || me.id });
}
export async function setChaos(room, me, chaos) {
  const p = (await getDoc(room, "players", me.id)) || { name: me.name, joined: new Date().toISOString() };
  await upsert(room, "players", me.id, { ...p, chaos });
}

/** Play several held cards at once, as one move. */
export async function playCombo(room, me, handIds) {
  const held = (await listColl(room, "hands")).filter((h) => handIds.includes(h.id));
  await guardLock(room, me, held.map((h) => h.cardId));
  const combo = handIds.length > 1 ? newId() : null;
  for (const id of handIds) {
    const h = await getDoc(room, "hands", id);
    if (!h) continue;
    await remove(room, "hands", id);
    await logPlay(room, me, h, combo);
  }
  await advance(room, me);
}

/** Give a player starter cards if they have no deck of their own yet. */
export async function ensureDeck(room, me) {
  const [cards, players] = await Promise.all([listColl(room, "cards"), listColl(room, "players")]);
  const meP = players.find((p) => p.id === me.id);
  if (!meP) return false;
  const mine = myDeck(cards, players, me.id);
  // One-time: everyone gets a Go to bed card (delete it if you don't want it; it won't come back).
  if (mine.length && !meP.bedSeeded) {
    if (!mine.some((c) => /go to bed/i.test(c.label))) { const { id, ...data } = BEDTIME_CARD; await upsert(room, "cards", me.id + "-bed", { ...data, owner: me.id }); }
    const { id: _pid, ...pd } = meP;
    await upsert(room, "players", me.id, { ...pd, bedSeeded: true });
  }
  if (mine.length) {
    // One-time: Drink water locks at 3 unless you've set something else.
    for (const c of mine) if (c.lockAt === undefined && /drink water/i.test(c.label)) { const { id, ...d } = c; await upsert(room, "cards", id, { ...d, owner: d.owner || me.id, lockAt: 3 }); }
    return false;
  }
  for (const c of SEED_CARDS) {
    const { id, ...data } = c;
    await upsert(room, "cards", me.id + "-" + id, { ...data, owner: me.id });
  }
  return true;
}

/** Act on a swipe of the top card. Returns { handId, remindAt } for holds so the app can set a reminder. */
export async function swipeTop(room, me, t, it, handId = newId()) {
  const card = await getDoc(room, "cards", t.cardId);
  const saveCard = async (patch) => { if (card) await upsert(room, "cards", t.cardId, { ...card, ...patch }); };
  // Undo the deal in the card's count, so "not now" doesn't eat into today's target.
  const unDeal = () => {
    const log = [...(card?.drawLog || [])];
    const i = log.map((e) => (typeof e === "string" ? e : e.at)).lastIndexOf(t.drawnAt);
    if (i >= 0) log.splice(i, 1);
    return { drawLog: log };
  };
  if (it.kind === "play") {
    await playCard(room, me, t);
    if (it.tilt) { const fresh = await getDoc(room, "cards", t.cardId); if (fresh) await upsert(room, "cards", t.cardId, { ...fresh, tempo: nudgedTempo(fresh.tempo, it) }); }
    return {};
  }
  if (it.kind === "hold") {
    const remindAt = holdReminder(it);
    await holdCard(room, me, t, remindAt, handId);
    return { handId, remindAt };
  }
  await upsert(room, "tables", me.id, { empty: true });
  if (it.kind === "soon") await saveCard({ ...unDeal(), dueAt: new Date(Date.now() + 30 * 6e4).toISOString() });
  if (it.kind === "later") await saveCard({ ...unDeal(), tempo: nudgedTempo(card?.tempo, it), dueAt: null });
  return {};
}

/* ---------- catching up ---------- */
// For cards that piled up while you were away. A "note" is a deal notification still in the shade (never put
// on the table, so not yet counted); a "top" is your face-up card (already counted when it was dealt).
async function countDeal(room, t, at) {
  const card = await getDoc(room, "cards", t.cardId);
  if (card) await upsert(room, "cards", t.cardId, { ...card, ...markDrawn(card, at, t.amount) });
}
/** You did it (more or less): counted as dealt and played, at the time it came in. */
export async function creditNote(room, me, t, at) {
  await countDeal(room, t, at);
  await logPlay(room, me, { ...t, drawnAt: at }, null, null, { at, catchup: true });
}
/** Played right now without being dealt first (focus mode): counted as dealt and played. */
export async function playNow(room, me, t) {
  const at = new Date().toISOString();
  await countDeal(room, t, at);
  await logPlay(room, me, { ...t, drawnAt: at });
}
/** Into your hand. */
export async function holdNote(room, me, t, at) {
  await countDeal(room, t, at);
  const { empty, id, ...card } = t;
  await upsert(room, "hands", newId(), { ...card, drawnAt: at, seat: me.id, heldAt: new Date().toISOString(), remindAt: null });
}
/** Let it go: counted as dealt, so it isn't owed again, but not played. */
export const dropNote = (room, t, at) => countDeal(room, t, at);
/** Face-up card back in the deck: off the table, and its deal taken back so it's owed again. */
export async function returnTop(room, me, t) {
  await clearTableIf(room, me, t.cardId);
  const card = await getDoc(room, "cards", t.cardId);
  if (!card) return;
  const log = [...(card.drawLog || [])];
  const i = log.map((e) => (typeof e === "string" ? e : e.at)).lastIndexOf(t.drawnAt);
  if (i >= 0) { log.splice(i, 1); await upsert(room, "cards", t.cardId, { ...card, drawLog: log }); }
}
/** Face-up card let go: off the table, still counted as dealt. */
export const dropTop = (room, me, t) => clearTableIf(room, me, t.cardId);

/** If a takeover card is due and nothing is face up, put it on the table. */
export async function claimTakeover(room, me, win = {}) {
  const [cards, players, table, decks, maps] = await Promise.all([listColl(room, "cards"), listColl(room, "players"), getDoc(room, "tables", me.id), listColl(room, "decks"), listColl(room, "maps")]);
  if (table && !table.empty) return null;
  if (!myDeck(cards, players, me.id, decks, maps).some((c) => takeoverActive(c, Date.now(), win))) return null;
  return draw(room, me, win);
}

/* ---------- decks ---------- */
export async function addLibraryDeck(room, me, key) {
  const tpl = DECK_LIBRARY.find((d) => d.key === key);
  if (!tpl) throw new Error("That deck isn't in the library.");
  const deckId = me.id + ":" + key;
  await upsert(room, "decks", deckId, { owner: me.id, name: tpl.name, key, active: !tpl.paused, ...(tpl.emoji ? { emoji: tpl.emoji } : {}) }); // paused decks are for quick play only
  const existing = new Set((await listColl(room, "cards")).map((c) => c.id));
  for (const c of tpl.cards) {
    const { key: ck, ...data } = c;
    const id = me.id + "-" + key + "-" + ck;
    if (!existing.has(id)) await upsert(room, "cards", id, { ...data, owner: me.id, deck: deckId, active: true, plays: 0 });
  }
  return deckId;
}
export async function setDeckActive(room, me, deck, active) {
  const { id, ...data } = deck;
  await upsert(room, "decks", id, { ...data, owner: me.id, name: deck.name, active });
}
export async function setDeckEmoji(room, me, deck, emoji) {
  const { id, ...data } = deck;
  await upsert(room, "decks", id, { ...data, owner: me.id, name: deck.name, emoji: emoji || null });
}
export async function renameDeck(room, me, deck, name) {
  const { id, ...data } = deck;
  await upsert(room, "decks", id, { ...data, owner: me.id, name });
}
export async function newDeck(room, me, name) {
  const id = me.id + ":" + newId();
  await upsert(room, "decks", id, { owner: me.id, name, active: true });
  return id;
}
/** Deletes the deck and its cards. Your Everyday deck can't be deleted. */
export async function deleteDeck(room, me, deck) {
  if (deck.id === everydayId(me.id)) throw new Error("The Everyday deck can't be deleted.");
  for (const c of await listColl(room, "cards")) if (c.deck === deck.id) await remove(room, "cards", c.id);
  await remove(room, "decks", deck.id);
}
