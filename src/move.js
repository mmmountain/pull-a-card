// Prompter — moving to a new phone.
// Who you are is an id made on your first phone; your cards, decks and hand hang off it. The old phone leaves a
// short note in your library room (tables, settings) and shows the id as a code. Typing the code on the new phone
// reads the note and becomes that same person. A code works once; showing it again makes it work again.
import * as S from "./store";
import * as M from "./multi";
import { everydayId } from "./model";

const NOTE = ["move", "main"];

/** Old phone: leave the note, get the code. */
export async function makeMoveCode(profile) {
  const { me, room, rooms = [], paused = [], prefs = {} } = profile;
  await S.putDoc(M.libRoom(me.id), ...NOTE, { name: me.name, room, rooms: [...new Set([...rooms, room])], paused, prefs, at: new Date().toISOString() });
  return formatMoveCode(me.id);
}
/** "mjk2a8x0q1z9rt" → "MJK2-A8X0-Q1Z9-RT", easier to read across two phones. */
export const formatMoveCode = (id) => id.toUpperCase().match(/.{1,4}/g).join("-");
export const readMoveCode = (text) => String(text || "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** New phone: turn a code into the old phone's profile. `current` is whoever this phone is now, if anyone. */
export async function useMoveCode(text, current = null) {
  const id = readMoveCode(text);
  if (id.length < 8) throw new Error("Enter the whole code from your old phone.");
  if (id === current?.me?.id) throw new Error("This phone already has that account.");
  const note = await S.getDocIn(M.libRoom(id), ...NOTE);
  if (!note?.room) throw new Error("That code didn't work. Show a fresh one on your old phone and try again.");
  const me = { id, name: note.name };
  if (current?.me) await bringAlong(current, me, note.rooms);
  const profile = { room: note.room, rooms: note.rooms, paused: note.paused || [], me, prefs: { ...S.DEFAULT_PREFS, ...(note.prefs || {}) } };
  await S.saveProfile(profile);
  await S.delDoc(M.libRoom(id), ...NOTE).catch(() => {});
  return profile;
}

/** Decks made on the new phone before the move come along (not its starter Everyday deck). */
async function bringAlong(current, me, rooms) {
  const was = current.me.id;
  const rename = (id) => (id.startsWith(was) ? me.id + id.slice(was.length) : id);
  // Newly made decks normally sit in the library already; this catches any that only reached a table.
  await M.syncLibrary([...new Set([...(current.rooms || []), current.room].filter(Boolean))], was);
  const [from, to] = await Promise.all([S.fetchRoom(M.libRoom(was)), S.fetchRoom(M.libRoom(me.id))]);
  const have = new Set(to.decks.map((d) => d.id));
  for (const { id, ...deck } of from.decks) {
    if (deck.owner !== was || id === everydayId(was) || have.has(rename(id))) continue;
    for (const { id: cardId, ...card } of from.cards) {
      if (card.deck === id) await S.putDoc(M.libRoom(me.id), "cards", rename(cardId), { ...card, owner: me.id, deck: rename(id) });
    }
    await S.putDoc(M.libRoom(me.id), "decks", rename(id), { ...deck, owner: me.id });
  }
  // If the new phone sat down at one of your own tables, get that second you out of the turn order.
  for (const r of rooms) {
    const st = await S.fetchRoom(r);
    if (!st.players.some((p) => p.id === was)) continue;
    if (st.game.active === was) { const { id, ...game } = st.game; await S.putDoc(r, "game", "main", { ...game, active: me.id }); }
    await S.delDoc(r, "tables", was);
    await S.delDoc(r, "players", was);
  }
}
