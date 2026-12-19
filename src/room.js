// Room state and rules. Pure logic: no sockets or timers here, so it can be unit-tested.
// The server calls these methods and schedules timers (grace periods) around them.

import { isTraitorRole } from './config.js';
import { alwaysLoses } from './aliases.js';
import {
  ROLE_COUNTS, MIN_PLAYERS, NAME_MAX, ROLE_NAME_MAX, ROOM_NAME_MAX,
  PLACEMENT_TIMER_OPTIONS, VOTE_TIMER_OPTIONS, maxPlayersFor, minimumPool,
  GAME_TYPES, fundsOptionsFor, CURRENCIES, auctionLotSize,
} from './config.js';
import { parseText, mergeCharacters } from './characters.js';
import { isTier, tierOrDefault } from './tiers.js';
import { Draft, DraftError } from './draft.js';
import { EndPhase } from './endphase.js';
import { Faceoff } from './faceoff.js';
import { Auction } from './auction.js';
import { TradePhase } from './trade.js';
import { isProfane } from './profanity.js';
import { shortId } from './ids.js';

export class GameError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const fold = (s) => clean(s).toLowerCase();

export function validateName(raw) {
  const name = clean(raw);
  if (!name) throw new GameError('NAME_EMPTY', 'Enter a gaming name.');
  if (name.length > NAME_MAX) throw new GameError('NAME_LONG', `Gaming names can be up to ${NAME_MAX} characters.`);
  if (isProfane(name)) throw new GameError('NAME_PROFANE', 'That name isn’t allowed. Pick another.');
  return name;
}

export function validateSettings(input = {}) {
  // R14.1: Wheel spin (the original game) or Auction. Older clients send nothing: wheel.
  const gameType = input.gameType == null || input.gameType === '' ? 'wheel' : input.gameType;
  if (!GAME_TYPES.includes(gameType)) throw new GameError('GAME_TYPE', 'Choose Wheel spin or Auction.');
  const roomName = clean(input.roomName);
  if (!roomName) throw new GameError('ROOM_NAME_EMPTY', 'Give the room a name.');
  if (roomName.length > ROOM_NAME_MAX) throw new GameError('ROOM_NAME_LONG', `Room names can be up to ${ROOM_NAME_MAX} characters.`);
  if (isProfane(roomName)) throw new GameError('ROOM_NAME_PROFANE', 'That room name isn’t allowed.');

  const visibility = input.visibility === 'public' ? 'public' : input.visibility === 'private' ? 'private' : null;
  if (!visibility) throw new GameError('VISIBILITY', 'Choose public or private.');

  const roleCount = Number(input.roleCount);
  if (!ROLE_COUNTS.includes(roleCount)) throw new GameError('ROLE_COUNT', 'Games have 5 or 10 roles.');

  const roles = Array.isArray(input.roles) ? input.roles.map(clean) : [];
  if (roles.length !== roleCount) throw new GameError('ROLES_MISSING', `Name all ${roleCount} roles.`);
  roles.forEach((r, i) => {
    if (!r) throw new GameError('ROLE_EMPTY', `Role ${i + 1} needs a name.`);
    if (r.length > ROLE_NAME_MAX) throw new GameError('ROLE_LONG', `Role ${i + 1} is too long (max ${ROLE_NAME_MAX} characters).`);
    if (isProfane(r)) throw new GameError('ROLE_PROFANE', `Role ${i + 1} isn’t allowed. Pick another name.`);
  });

  const cap = Number(input.cap);
  const maxCap = maxPlayersFor(roleCount);
  if (!Number.isInteger(cap) || cap < MIN_PLAYERS) throw new GameError('CAP_LOW', `The player cap must be at least ${MIN_PLAYERS}.`);
  if (cap > maxCap) throw new GameError('CAP_HIGH', `With ${roleCount} roles the cap can be up to ${maxCap} players.`);

  const turnOrder = input.turnOrder === 'shuffle' ? 'shuffle' : 'join';
  const releasedHoldToBin = Boolean(input.releasedHoldToBin);
  const timerEnabled = Boolean(input.timerEnabled);
  const timerSeconds = Number(input.timerSeconds) || 30;
  if (timerEnabled && !PLACEMENT_TIMER_OPTIONS.includes(timerSeconds)) {
    throw new GameError('TIMER', 'Pick a placement timer from the list.');
  }
  // Face-off voting timer (23 Oct 2026): off by default, like the placement timer. When off, voting
  // waits until everyone has voted (or the host closes it).
  const voteTimerEnabled = Boolean(input.voteTimerEnabled);
  const voteTimerSeconds = Number(input.voteTimerSeconds) || 60;
  if (voteTimerEnabled && !VOTE_TIMER_OPTIONS.includes(voteTimerSeconds)) {
    throw new GameError('VOTE_TIMER', 'Pick a voting timer from the list.');
  }

  // R14.4, R14.5: auction funds (10-20 per role, default the top amount) and the currency shown.
  let funds = null; let currency = null;
  if (gameType === 'auction') {
    const options = fundsOptionsFor(roleCount);
    funds = input.funds == null || input.funds === '' ? options.at(-1) : Number(input.funds);
    if (!options.includes(funds)) throw new GameError('FUNDS', `Pick funds of ${options.slice(0, -1).join(', ')} or ${options.at(-1)}.`);
    currency = input.currency == null || input.currency === '' ? '£' : input.currency;
    if (!CURRENCIES.includes(currency)) throw new GameError('CURRENCY', 'Pick £, $, €, ¥ or Beli.');
  }

  return { gameType, roomName, visibility, roleCount, roles, cap, turnOrder, releasedHoldToBin, timerEnabled, timerSeconds, voteTimerEnabled, voteTimerSeconds, funds, currency };
}

export class Room {
  constructor({ id, settings, hostName, hostToken, now = Date.now() }) {
    this.id = id;
    this.settings = validateSettings(settings);
    this.createdAt = now;
    this.phase = 'lobby';
    this.players = []; // ordered by join
    this.requests = []; // pending public join requests
    this.banned = new Set(); // tokens of kicked players
    this.reports = [];
    this.turnOrder = [];
    this.nextJoinIndex = 0;
    this.version = 0; // bumps on every change, handy for clients and tests
    this.characters = []; // [{ id, name, image, verse }] — the original list, kept for restarts
    this.charVersion = 0;
    this.draft = null;
    this.endPhase = null;
    this.faceoff = null;
    this.kickVotes = new Map(); // targetId -> Set of voter ids (R8.8)
    this.random = undefined; // tests can inject a deterministic wheel
    const host = this.#addPlayer(hostToken, validateName(hostName), now);
    this.hostId = host.id;
  }

  // ---------- lookups ----------
  player(id) { return this.players.find((p) => p.id === id); }
  playerByToken(token) { return this.players.find((p) => p.token === token); }
  get host() { return this.player(this.hostId); }
  get connectedPlayers() { return this.players.filter((p) => p.connected); }
  isFull() { return this.players.length >= this.settings.cap; }

  #nameTaken(name, exceptToken) {
    const f = fold(name);
    return this.players.some((p) => p.token !== exceptToken && fold(p.name) === f)
      || this.requests.some((r) => r.token !== exceptToken && fold(r.name) === f);
  }

  #requireHost(byId) {
    if (byId !== this.hostId) throw new GameError('NOT_HOST', 'Only the host can do that.');
  }

  #requireLobby() {
    if (this.phase !== 'lobby') throw new GameError('GAME_STARTED', 'This game has already started.');
  }

  #addPlayer(token, name, now) {
    const p = { id: shortId(), token, name, joinIndex: this.nextJoinIndex++, connected: true, disconnectedAt: null, joinedAt: now };
    this.players.push(p);
    this.#touch();
    return p;
  }

  #touch() { this.version += 1; }

  // ---------- joining ----------
  // Returns { player, reconnected }. Existing tokens always reattach, even mid-game (NF2).
  join(token, rawName, now = Date.now()) {
    if (!token) throw new GameError('NO_TOKEN', 'Something went wrong. Refresh and try again.');
    if (this.banned.has(token)) throw new GameError('KICKED', 'You were removed from this game by the host.');
    const existing = this.playerByToken(token);
    if (existing) {
      existing.connected = true;
      existing.disconnectedAt = null;
      this.#syncFaceoff(now);
      this.#touch();
      return { player: existing, reconnected: true };
    }
    this.#requireLobby();
    if (this.settings.visibility === 'public') {
      throw new GameError('NEEDS_ADMISSION', 'This is a public game. Ask the host to let you in.');
    }
    if (this.isFull()) throw new GameError('ROOM_FULL', 'This room is full.');
    const name = validateName(rawName);
    if (this.#nameTaken(name, token)) throw new GameError('NAME_TAKEN', `“${name}” is already taken in this room. Pick another name.`);
    return { player: this.#addPlayer(token, name, now), reconnected: false };
  }

  // Public games: ask the host to be let in (R6.2).
  requestJoin(token, rawName, now = Date.now()) {
    if (!token) throw new GameError('NO_TOKEN', 'Something went wrong. Refresh and try again.');
    if (this.banned.has(token)) throw new GameError('KICKED', 'You were removed from this game by the host.');
    this.#requireLobby();
    if (this.isFull()) throw new GameError('ROOM_FULL', 'This room is full.');
    const name = validateName(rawName);
    if (this.#nameTaken(name, token)) throw new GameError('NAME_TAKEN', `“${name}” is already taken in this room. Pick another name.`);
    this.requests = this.requests.filter((r) => r.token !== token);
    const req = { id: shortId(), token, name, at: now };
    this.requests.push(req);
    this.#touch();
    return req;
  }

  cancelRequest(token) {
    const before = this.requests.length;
    this.requests = this.requests.filter((r) => r.token !== token);
    if (this.requests.length !== before) this.#touch();
  }

  admit(byId, requestId, now = Date.now()) {
    this.#requireHost(byId);
    this.#requireLobby();
    const req = this.requests.find((r) => r.id === requestId);
    if (!req) throw new GameError('NO_REQUEST', 'That request is no longer waiting.');
    if (this.isFull()) throw new GameError('ROOM_FULL', 'The room is full. Raise the cap or remove someone first.');
    this.requests = this.requests.filter((r) => r.id !== requestId);
    const player = this.#addPlayer(req.token, req.name, now);
    return { player, token: req.token };
  }

  decline(byId, requestId) {
    this.#requireHost(byId);
    const req = this.requests.find((r) => r.id === requestId);
    if (!req) throw new GameError('NO_REQUEST', 'That request is no longer waiting.');
    this.requests = this.requests.filter((r) => r.id !== requestId);
    this.#touch();
    return req;
  }

  // ---------- host moderation ----------
  kick(byId, targetId) {
    this.#requireHost(byId);
    if (targetId === byId) throw new GameError('KICK_SELF', 'You can’t remove yourself.');
    const target = this.player(targetId);
    if (!target) throw new GameError('NO_PLAYER', 'That player has already left.');
    this.banned.add(target.token);
    this.#removePlayer(targetId);
    return target;
  }

  // R8.8: players vote to remove an inactive player. A majority of the other connected players decides.
  voteKick(voterId, targetId, now = Date.now()) {
    if (this.phase === 'lobby') throw new GameError('LOBBY_KICK', 'In the lobby, only the host can remove players.');
    if (voterId === targetId) throw new GameError('KICK_SELF', 'You can’t vote to remove yourself.');
    if (!this.player(voterId)) throw new GameError('NOT_IN_ROOM', 'You’re not in this game.');
    const target = this.player(targetId);
    if (!target) throw new GameError('NO_PLAYER', 'That player has already left.');
    const votes = this.kickVotes.get(targetId) || new Set();
    votes.add(voterId);
    this.kickVotes.set(targetId, votes);
    const { needed } = this.kickTally(targetId);
    this.#touch();
    if (votes.size >= needed) {
      this.banned.add(target.token);
      this.#removePlayer(targetId, now);
      if (targetId === this.hostId) this.#handOverHost(targetId);
      return { kicked: true, target };
    }
    return { kicked: false, votes: votes.size, needed };
  }

  kickTally(targetId) {
    const eligible = this.players.filter((p) => p.id !== targetId && p.connected).length;
    const votes = [...(this.kickVotes.get(targetId) || [])].filter((v) => this.player(v));
    return { votes: votes.length, voters: votes, needed: Math.floor(eligible / 2) + 1 };
  }

  report(byId, targetId, reason, now = Date.now()) {
    this.#requireHost(byId);
    const target = this.player(targetId);
    if (!target) throw new GameError('NO_PLAYER', 'That player has already left.');
    const text = clean(reason).slice(0, 300);
    if (!text) throw new GameError('REPORT_EMPTY', 'Say briefly what happened.');
    const report = { id: shortId(), roomId: this.id, roomName: this.settings.roomName, reporter: this.host.name, target: target.name, reason: text, at: now };
    this.reports.push(report);
    return report;
  }

  // ---------- leaving, disconnects and host handover ----------
  leave(playerId) {
    const p = this.player(playerId);
    if (!p) return;
    if (this.phase === 'lobby') this.#removePlayer(playerId);
    else { p.connected = false; p.disconnectedAt = Date.now(); this.#touch(); }
    if (playerId === this.hostId) this.#handOverHost(playerId);
  }

  disconnect(playerId, now = Date.now()) {
    const p = this.player(playerId);
    if (!p || !p.connected) return false;
    p.connected = false;
    p.disconnectedAt = now;
    this.#syncFaceoff(now);
    this.#touch();
    return true;
  }

  // Connection changes: the face-off pauses while nobody who can vote or judge is connected; an auction
  // winner who drops is placed for; trade offers with someone who dropped are cancelled.
  #syncFaceoff(now = Date.now()) {
    if (this.phase === 'faceoff' && this.faceoff) this.faceoff.refresh(now);
    else if (this.phase === 'auction' && this.auction) this.auction.refresh(now);
    else if (this.phase === 'trade' && this.trade) this.trade.refresh(now);
    else return;
    this.#afterDraftChange(now);
  }

  // Called by the server when a player's 30-second grace period ends (R6.7, R6.8).
  // removeFromLobby: false keeps a dropped player's place in the lobby for longer (their phone may just
  // have locked); the host role still passes on after the grace period so the game isn't held up.
  expireGrace(playerId, { removeFromLobby = true } = {}) {
    const p = this.player(playerId);
    if (!p || p.connected) return false; // came back in time: nothing happens
    const wasHost = playerId === this.hostId;
    if (this.phase === 'lobby' && removeFromLobby) this.#removePlayer(playerId);
    if (wasHost) this.#handOverHost(playerId);
    this.#syncFaceoff();
    this.#touch();
    return true;
  }

  // Host passes to the most senior connected player by join order.
  #handOverHost(oldHostId) {
    const next = this.players
      .filter((p) => p.id !== oldHostId && p.connected)
      .sort((a, b) => a.joinIndex - b.joinIndex)[0];
    if (next) this.hostId = next.id;
    this.#touch();
  }

  #removePlayer(id, now = Date.now()) {
    this.players = this.players.filter((p) => p.id !== id);
    this.turnOrder = this.turnOrder.filter((t) => t !== id);
    this.kickVotes.delete(id);
    for (const votes of this.kickVotes.values()) votes.delete(id);
    if (this.phase === 'draft' && this.draft && !this.draft.finished) {
      this.draft.removePlayer(id, now);
      this.#afterDraftChange(now);
    } else if (this.phase === 'endphase') {
      this.endPhase.removePlayer(id, now);
      this.#afterDraftChange(now);
    } else if (this.phase === 'faceoff') {
      this.faceoff.removePlayer(id, now);
      this.#afterDraftChange(now);
    } else if (this.phase === 'auction') {
      this.auction.removePlayer(id, now);
      this.#afterDraftChange(now);
    } else if (this.phase === 'trade') {
      this.trade.removePlayer(id, now);
      this.#afterDraftChange(now);
    }
    this.#touch();
  }

  isEmpty() { return this.connectedPlayers.length === 0; }

  // ---------- characters (host only, before the draft) ----------
  addCharacters(byId, { text, source = 'paste', verse = '' } = {}) {
    this.#requireHost(byId);
    this.#requireLobby();
    const listName = clean(verse).slice(0, 40);
    let parsed;
    let merged;
    try {
      parsed = parseText(text, { source: source === 'csv' ? 'csv' : 'paste' });
      if (!parsed.entries.length) throw new GameError('NO_CHARACTERS', 'No characters found. Put one name per line, or separate names with commas.');
      merged = mergeCharacters(this.characters, parsed.entries, { verse: listName });
    } catch (err) {
      if (err instanceof GameError) throw err;
      throw new GameError(err.code || 'BAD_LIST', err.message);
    }
    for (const c of merged.added) this.characters.push({ id: shortId(), ...c });
    this.charVersion += 1;
    this.#touch();
    return { added: merged.added.length, duplicates: merged.duplicates, notes: parsed.notes, total: this.characters.length };
  }

  // Loads verses from the community pool: groups = [{ verse, characters: [{ name, image }] }].
  // All or nothing: if the total would pass 500, nothing is added.
  addPoolCharacters(byId, groups) {
    this.#requireHost(byId);
    this.#requireLobby();
    const staged = [...this.characters];
    const added = [];
    const duplicates = [];
    const verses = [];
    try {
      for (const g of groups) {
        const res = mergeCharacters(staged, g.characters, { verse: clean(g.verse).slice(0, 40) });
        staged.push(...res.added);
        added.push(...res.added);
        duplicates.push(...res.duplicates);
        verses.push({ verse: g.verse, added: res.added.length });
      }
    } catch (err) {
      if (err.code === 'TOO_MANY') throw new GameError('TOO_MANY', `That would take the list past 500 characters (you have ${this.characters.length}). Load fewer verses, or remove some first.`);
      throw err;
    }
    for (const c of added) this.characters.push({ id: shortId(), ...c });
    this.charVersion += 1;
    this.#touch();
    return { added: added.length, duplicates, verses, total: this.characters.length };
  }

  removeCharacter(byId, charId) {
    this.#requireHost(byId);
    this.#requireLobby();
    const before = this.characters.length;
    this.characters = this.characters.filter((c) => c.id !== charId);
    if (this.characters.length === before) throw new GameError('NO_CHARACTER', 'That character is already gone.');
    this.charVersion += 1;
    this.#touch();
  }

  clearCharacters(byId, verse) {
    this.#requireHost(byId);
    this.#requireLobby();
    this.characters = verse === undefined ? [] : this.characters.filter((c) => c.verse !== verse);
    this.charVersion += 1;
    this.#touch();
  }

  // R15.5: the host can change a character's tier in the lobby.
  setTier(byId, charId, tier) {
    this.#requireHost(byId);
    this.#requireLobby();
    if (!isTier(tier)) throw new GameError('BAD_TIER', 'Pick Diamond, Gold, Silver or Bronze.');
    const c = this.characters.find((x) => x.id === charId);
    if (!c) throw new GameError('NO_CHARACTER', 'That character is no longer in the list.');
    c.tier = tier;
    this.charVersion += 1;
    this.#touch();
  }

  charactersPayload() {
    return { version: this.charVersion, list: this.characters.map(({ id, name, image, verse, tier }) => ({ id, name, image, verse, tier: tierOrDefault(tier) })) };
  }

  // ---------- starting ----------
  // Wheel: R5.6 minimum. Auction: the lot size (R14.7), since the auction only draws that many.
  charactersNeeded(players) {
    return this.settings.gameType === 'auction'
      ? auctionLotSize(players, this.settings.roleCount)
      : minimumPool(players, this.settings.roleCount);
  }

  startBlockers() {
    const reasons = [];
    const n = this.connectedPlayers.length;
    if (n < MIN_PLAYERS) reasons.push(`Waiting for players: ${n} of at least ${MIN_PLAYERS}.`);
    const need = this.charactersNeeded(Math.max(n, MIN_PLAYERS));
    if (this.characters.length < need) {
      reasons.push(`Add more characters: ${this.characters.length} of ${need} needed for ${Math.max(n, MIN_PLAYERS)} players.`);
    }
    return reasons;
  }

  // A player still away from the lobby after the longer hold is removed (26 Oct 2026).
  dropAwayFromLobby(playerId) {
    const p = this.player(playerId);
    if (!p || p.connected || this.phase !== 'lobby') return false;
    this.#removePlayer(playerId);
    return true;
  }

  start(byId, rng = Math.random, now = Date.now()) {
    this.#requireHost(byId);
    this.#requireLobby();
    const blockers = this.startBlockers();
    if (blockers.length) throw new GameError('CANT_START', blockers[0]);
    // Anyone whose phone is still locked when the game starts sits this one out (they can join the next).
    for (const p of this.players.filter((x) => !x.connected)) this.#removePlayer(p.id, now);
    const order = this.connectedPlayers.sort((a, b) => a.joinIndex - b.joinIndex).map((p) => p.id);
    if (this.settings.turnOrder === 'shuffle') {
      for (let i = order.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
    }
    this.turnOrder = order;
    this.requests = [];
    this.nameCache = Object.fromEntries(this.players.map((p) => [p.id, p.name])); // names survive players leaving
    if (this.settings.gameType === 'auction') { this.#startAuction(order, rng, now); return; }
    this.phase = 'draft';
    this.draft = new Draft({
      characterIds: this.characters.map((c) => c.id),
      turnOrder: order,
      roleCount: this.settings.roleCount,
      timerSeconds: this.settings.timerEnabled ? this.settings.timerSeconds : 0,
      releasedHoldToBin: this.settings.releasedHoldToBin,
      ...(this.random ? { random: this.random } : {}),
    });
    this.draft.begin(now);
    this.#touch();
  }

  // ---------- the auction (iteration 2) ----------
  // R14.7 (changed 19 Dec 2026): every loaded character goes on the wheel; the number of spins is
  // roles x players + 50%. The spins are decided here, in secret, with at least one Diamond per player
  // (or every Diamond, if there are fewer).
  #startAuction(order, rng, now) {
    const shuffle = (list) => { for (let i = list.length - 1; i > 0; i -= 1) { const j = Math.floor(rng() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; } return list; };
    const spins = auctionLotSize(order.length, this.settings.roleCount);
    const isDiamond = (c) => tierOrDefault(c.tier) === 'Diamond';
    const diamonds = shuffle(this.characters.filter(isDiamond)).slice(0, Math.min(order.length, spins));
    const picked = new Set(diamonds.map((c) => c.id));
    const rest = shuffle(this.characters.filter((c) => !picked.has(c.id))).slice(0, spins - diamonds.length);
    const lot = shuffle([...diamonds, ...rest]);
    this.phase = 'auction';
    this.auction = new Auction({
      lot: lot.map((c) => c.id),
      wheel: this.characters.map((c) => c.id),
      tiers: Object.fromEntries(this.characters.map((c) => [c.id, tierOrDefault(c.tier)])),
      order,
      roleCount: this.settings.roleCount,
      funds: this.settings.funds,
      placementMs: this.settings.timerEnabled ? this.settings.timerSeconds * 1000 : 0,
      ctx: { connected: (pid) => Boolean(this.player(pid)?.connected) },
      ...(this.random ? { random: this.random } : {}),
    });
    this.auction.begin(now);
    this.#touch();
  }

  auctionAction(playerId, action, payload = {}, now = Date.now()) {
    if (this.phase !== 'auction' && !(this.phase === 'trade' && action === 'move')) throw new GameError('NOT_AUCTION', 'The auction isn’t running.');
    const a = this.auction;
    this.#wrap(() => {
      switch (action) {
        case 'bid': a.bid(playerId, payload.amount, now); break;
        case 'place': a.place(playerId, payload.area, payload.index, now); break;
        case 'move': a.move(playerId, payload.from, payload.to); break;
        case 'sell': a.sell(playerId, payload.slot, now); break;
        default: throw new GameError('BAD_ACTION', 'Unknown action.');
      }
    });
    this.#afterDraftChange(now);
    this.#touch();
  }

  tradeAction(playerId, action, payload = {}, now = Date.now()) {
    if (this.phase !== 'trade') throw new GameError('NOT_TRADING', 'Trading isn’t open.');
    const t = this.trade;
    let result;
    this.#wrap(() => {
      switch (action) {
        case 'propose': result = t.propose(playerId, payload.to, payload, now); break;
        case 'cancel': t.cancel(playerId); break;
        case 'respond': result = t.respond(playerId, payload.from, Boolean(payload.accept), now); break;
        case 'buy': t.buy(playerId, payload.charId, payload.swap, now); break;
        case 'sell': t.sell(playerId, payload.slot, now); break;
        case 'done': t.setDone(playerId, payload.done !== false, now); break;
        case 'end': this.#requireHost(playerId); t.hostEnd(now); break;
        default: throw new GameError('BAD_ACTION', 'Unknown action.');
      }
    });
    this.#afterDraftChange(now);
    this.#touch();
    return result;
  }

  // ---------- the draft (phase 3) ----------
  draftAction(playerId, action, payload = {}, now = Date.now()) {
    if (this.phase !== 'draft' || !this.draft) throw new GameError('NOT_DRAFTING', 'The draft isn’t running.');
    try {
      switch (action) {
        case 'spin': this.draft.spin(playerId, now); break;
        case 'place': this.draft.place(playerId, payload.role, now); break;
        case 'hold': this.draft.hold(playerId, now); break;
        case 'bin': this.draft.bin(playerId, now); break;
        case 'keep': this.draft.keep(playerId, payload.choice, payload.role, now); break;
        default: throw new GameError('BAD_ACTION', 'Unknown action.');
      }
    } catch (err) {
      if (err instanceof DraftError) throw new GameError(err.code, err.message);
      throw err;
    }
    this.#afterDraftChange(now);
    this.#touch();
  }

  // Moves the game on: draft -> end phase -> face-off -> finished.
  #afterDraftChange(now = Date.now()) {
    if (this.phase === 'draft' && this.draft?.finished) {
      this.phase = 'endphase';
      this.endPhase = new EndPhase(this.draft, this.random ? { random: this.random } : {});
      this.endPhase.begin(now);
    }
    if (this.phase === 'auction' && this.auction.finished) {
      this.phase = 'trade';
      this.trade = new TradePhase(this.auction, { now, ctx: { connected: (pid) => Boolean(this.player(pid)?.connected) } });
    }
    // R17.11: only characters in roles go into the tournament; the bench is not used.
    const auctionDone = this.phase === 'trade' && this.trade.finished;
    if ((this.phase === 'endphase' && this.endPhase.finished) || auctionDone) {
      const teams = auctionDone
        ? new Map([...this.auction.players].map(([pid, p]) => [pid, [...p.roles]]))
        : this.draft.teams;
      const order = (auctionDone ? this.turnOrder : this.draft.order).filter((id) => this.player(id) && teams.has(id));
      this.phase = 'faceoff';
      this.faceoff = new Faceoff({
        order,
        teams,
        roleCount: this.settings.roleCount,
        voteSeconds: this.settings.voteTimerEnabled ? this.settings.voteTimerSeconds : 0,
        traitorRoles: this.settings.roles.flatMap((name, i) => (isTraitorRole(name) ? [i] : [])),
        alwaysLoses: this.characters.filter((c) => alwaysLoses(c.name)).map((c) => c.id),
        ctx: { players: () => this.players.map((p) => ({ id: p.id, connected: p.connected })), hostId: () => this.hostId },
        ...(this.random ? { random: this.random } : {}),
      });
      this.faceoff.begin(now);
    }
    if (this.phase === 'faceoff' && this.faceoff.finished) this.phase = 'finished';
  }

  // ---------- restart (R11.2) ----------
  // Host only, once a champion is crowned. Same players (those still here), same roles, same original
  // character list; the bin, teams and tokens are cleared, and a fresh draft starts straight away.
  restart(byId, rng = Math.random, now = Date.now()) {
    this.#requireHost(byId);
    if (this.phase !== 'finished') throw new GameError('NOT_FINISHED', 'You can restart once the game has a champion.');
    const here = this.connectedPlayers.length;
    if (here < MIN_PLAYERS) throw new GameError('CANT_RESTART', `A rematch needs at least ${MIN_PLAYERS} players. ${here} ${here === 1 ? 'is' : 'are'} here.`);
    for (const p of this.players.filter((x) => !x.connected)) this.#removePlayer(p.id, now);
    this.phase = 'lobby';
    this.draft = null; this.endPhase = null; this.faceoff = null; this.auction = null; this.trade = null;
    this.kickVotes.clear();
    this.turnOrder = [];
    this.games = (this.games || 1) + 1;
    this.start(byId, rng, now);
  }

  // ---------- end phase (phase 4) ----------
  endAction(playerId, action, payload = {}, now = Date.now()) {
    if (this.phase !== 'endphase') throw new GameError('NOT_END_PHASE', 'The end phase isn’t running.');
    const e = this.endPhase;
    this.#wrap(() => {
      switch (action) {
        case 'swap': e.swap(playerId, payload.roleA, payload.roleB, now); break;
        case 'binPick': e.pickFromBin(playerId, payload.charId, payload.role, now); break;
        case 'extraSpin': e.extraSpin(playerId, now); break;
        case 'keepExtra': e.keepExtra(playerId, payload.role, now); break;
        case 'declineExtra': e.declineExtra(playerId, now); break;
        case 'endDone': e.done(playerId, now); break;
        default: throw new GameError('BAD_ACTION', 'Unknown action.');
      }
    });
    this.#afterDraftChange(now);
    this.#touch();
  }

  // ---------- face-off (phase 5) ----------
  faceoffAction(playerId, action, payload = {}, now = Date.now()) {
    if (this.phase !== 'faceoff') throw new GameError('NOT_FACEOFF', 'The face-off isn’t running.');
    const f = this.faceoff;
    this.#wrap(() => {
      switch (action) {
        case 'vote': f.vote(playerId, payload.picks, now); break;
        case 'judge': f.judge(playerId, payload.decision, now); break;
        case 'nextMatch': this.#requireHost(playerId); f.next(now); break;
        case 'closeVoting': this.#requireHost(playerId); f.closeVoting(now); break;
        default: throw new GameError('BAD_ACTION', 'Unknown action.');
      }
    });
    this.#afterDraftChange(now);
    this.#touch();
  }

  #wrap(fn) {
    try { fn(); } catch (err) {
      if (err instanceof DraftError) throw new GameError(err.code, err.message);
      throw err;
    }
  }

  // When the server should next check the current turn (timer or inactive player), or null.
  turnDueAt() {
    if (this.phase === 'endphase') return this.endPhase.dueAt();
    if (this.phase === 'auction') return this.auction.dueAt();
    if (this.phase === 'trade') return this.trade.dueAt();
    if (this.phase === 'faceoff') return this.faceoff.dueAt();
    if (this.phase !== 'draft' || !this.draft?.turn) return null;
    const active = this.player(this.draft.turn.playerId);
    return this.draft.dueAt({ activeConnected: active?.connected ?? false, activeDisconnectedAt: active?.disconnectedAt ?? null });
  }

  // Applies a timeout if the current turn is due. Returns true if anything changed.
  tick(now = Date.now()) {
    const due = this.turnDueAt();
    if (due == null || now < due) return false;
    if (this.phase === 'endphase') this.endPhase.timeout(now);
    else if (this.phase === 'auction') this.auction.timeout(now);
    else if (this.phase === 'trade') this.trade.timeout(now);
    else if (this.phase === 'faceoff') this.faceoff.timeout(now);
    else this.draft.timeout(now, this.draft.turn.deadline ? 'timer' : 'inactive');
    this.#afterDraftChange(now);
    this.#touch();
    return true;
  }

  // ---------- what each person is allowed to see ----------
  viewFor(playerId) {
    const isHost = playerId === this.hostId;
    return {
      id: this.id,
      code: this.code ?? null,
      version: this.version,
      phase: this.phase,
      settings: this.settings,
      hostId: this.hostId,
      you: playerId,
      isHost,
      players: this.players.map((p) => ({ id: p.id, name: p.name, connected: p.connected, isHost: p.id === this.hostId })),
      requests: isHost ? this.requests.map((r) => ({ id: r.id, name: r.name, at: r.at })) : [],
      turnOrder: this.turnOrder,
      startBlockers: this.startBlockers(),
      characterCount: this.characters.length,
      charVersion: this.charVersion,
      poolNeeded: this.charactersNeeded(Math.max(this.connectedPlayers.length, MIN_PLAYERS)),
      poolForCap: this.charactersNeeded(this.settings.cap),
      draft: this.draft ? this.draft.view(Date.now()) : null,
      charNames: this.#referencedNames(),
      charTiers: this.#referencedTiers(),
      end: this.endPhase ? this.endPhase.view() : null,
      auction: this.auction ? this.auction.view() : null,
      trade: this.trade ? this.trade.view(playerId) : null,
      faceoff: this.faceoff ? this.faceoff.view(playerId) : null,
      game: this.games || 1,
      names: { ...(this.nameCache || {}), ...Object.fromEntries(this.players.map((p) => [p.id, p.name])) },
      kickVotes: this.phase === 'lobby' ? {} : Object.fromEntries(this.players.map((p) => [p.id, this.kickTally(p.id)]).filter(([, t]) => t.votes > 0)),
    };
  }

  // Names for every character the screens might show right now (landed, held, teams, bin, feed,
  // face-off), so a player's view never depends on their own copy of the full list.
  // Tiers for the same characters, so cards show their tier colour on any page (R15.2).
  #referencedTiers() {
    const names = this.#referencedNames();
    const byId = new Map(this.characters.map((c) => [c.id, c.tier]));
    return Object.fromEntries(Object.keys(names).map((id) => [id, tierOrDefault(byId.get(id))]));
  }

  #referencedNames() {
    if (!this.draft && !this.auction) return {};
    const byId = new Map(this.characters.map((c) => [c.id, c.name]));
    const ids = new Set();
    const add = (id) => { if (id != null) ids.add(id); };
    const d = this.draft;
    if (d) {
      const t = d.turn;
      if (t) { add(t.landed); add(t.held); add(t.spin?.landed); }
      for (const team of d.teams.values()) team.forEach(add);
      d.binned.forEach(add);
      for (const e of d.log) { add(e.charId); add(e.released); add(e.replaced); add(e.returned); }
    }
    if (this.auction) this.auction.referenced().forEach(add);
    if (this.endPhase) for (const p of this.endPhase.players.values()) { add(p.landed); add(p.spin?.landed); }
    if (this.faceoff) for (const team of this.faceoff.teams.values()) team.forEach(add);
    const out = {};
    for (const id of ids) if (byId.has(id)) out[id] = byId.get(id);
    return out;
  }

  publicSummary() {
    return {
      id: this.id,
      roomName: this.settings.roomName,
      host: this.host?.name ?? '',
      players: this.players.length,
      cap: this.settings.cap,
      roleCount: this.settings.roleCount,
      full: this.isFull(),
    };
  }
}
