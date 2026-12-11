// Face-off (R9, R10): a random knockout bracket. Matches are played one at a time, role vs role.
// Neutral players vote on every pairing in one go; the two battlers sit out.
//  - One side's role empty: the other side wins that pairing automatically. Both empty: nobody scores.
//  - R9.8: a character who always loses (Satan) counts like an empty role in this: no vote; if both sides lose, nobody scores.
//  - Voting timer is a host setting (23 Oct 2026). Off: voting closes when every neutral player has voted;
//    if the only ones left are disconnected, it closes 30 s later. On: it also closes when the time runs
//    out. Either way the host can close voting once at least one vote is in. Missing ballots are filled by the host's ballot (or another neutral's if the host is
//    battling or didn't vote).
//  - Tied pairings, then a level match, go to a judge: the host if neutral; otherwise the lone neutral
//    (3 players) or a randomly appointed neutral (4+). A judge who doesn't answer is replaced.
//  - Odd number of teams in a round: one gets a bye, rotating so nobody gets two while others have none.

import { randomInt } from 'node:crypto';
import { DraftError } from './draft.js';

export const RESULT_MS = 12_000; // how long a match result stays up before the next match
export const JUDGE_MS = 60_000;
export const ABSENT_VOTER_MS = 30_000; // how long voting waits for voters who are disconnected

export class Faceoff {
  // ctx: { players: () => [{ id, connected }], hostId: () => id }
  constructor({ order, teams, roleCount, ctx, voteSeconds = 0, traitorRoles = [], alwaysLoses = [], random = (n) => randomInt(n) }) {
    this.roleCount = roleCount;
    // R9.7: in a Traitor role the stronger character loses. Voters and judges still pick the stronger one;
    // the result is flipped when scoring. An empty Traitor role still loses (a gap never scores).
    this.traitor = new Set(traitorRoles);
    this.losers = new Set(alwaysLoses);
    this.voteLimitMs = voteSeconds > 0 ? voteSeconds * 1000 : 0; // 0 = no voting timer
    this.voteMs = this.voteLimitMs || ABSENT_VOTER_MS;
    this.ctx = ctx;
    this.random = random;
    this.teams = new Map(order.map((p) => [p, [...(teams.get(p) || Array(roleCount).fill(null))]]));
    this.alive = new Set(order);
    this.seedOrder = [...order];
    this.byes = new Map(order.map((p) => [p, 0]));
    this.rounds = [];
    this.roundIdx = -1;
    this.matchIdx = 0;
    this.match = null;
    this.champion = null;
    this.finished = false;
    this.matchCount = 0;
    this.log = [];
  }

  #shuffle(list) {
    const a = [...list];
    for (let i = a.length - 1; i > 0; i -= 1) { const j = this.random(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }

  begin(now) { this.#nextRound(now); }

  #nextRound(now) {
    const teams = this.seedOrder.filter((p) => this.alive.has(p));
    if (teams.length <= 1) { this.#crown(teams[0] ?? null, now); return; }
    let entrants = this.#shuffle(teams);
    let bye = null;
    if (entrants.length % 2 === 1) {
      const fewest = Math.min(...entrants.map((p) => this.byes.get(p)));
      const options = entrants.filter((p) => this.byes.get(p) === fewest);
      bye = options[this.random(options.length)];
      this.byes.set(bye, this.byes.get(bye) + 1);
      entrants = entrants.filter((p) => p !== bye);
    }
    const matches = [];
    for (let i = 0; i < entrants.length; i += 2) {
      this.matchCount += 1;
      matches.push({ id: this.matchCount, a: entrants[i], b: entrants[i + 1], winner: null, score: null, walkover: false });
    }
    this.rounds.push({ number: this.rounds.length + 1, matches, bye });
    this.roundIdx = this.rounds.length - 1;
    this.matchIdx = 0;
    this.#startMatch(now);
  }

  get currentMeta() { return this.rounds[this.roundIdx]?.matches[this.matchIdx]; }

  #startMatch(now) {
    const meta = this.currentMeta;
    if (!meta) { this.#nextRound(now); return; }
    const { a, b } = meta;
    if (!this.alive.has(a) || !this.alive.has(b)) {
      this.#finish(this.alive.has(a) ? a : this.alive.has(b) ? b : null, now, { walkover: true });
      return;
    }
    const ta = this.teams.get(a); const tb = this.teams.get(b);
    const pairings = Array.from({ length: this.roleCount }, (_, i) => {
      const ca = ta[i]; const cb = tb[i];
      const aOut = ca == null || this.losers.has(ca);
      const bOut = cb == null || this.losers.has(cb);
      const auto = !aOut && !bOut ? null : aOut && bOut ? 'none' : aOut ? 'b' : 'a';
      const doomed = [ca, cb].filter((c) => c != null && this.losers.has(c));
      return { role: i, a: ca, b: cb, auto, winner: auto === 'none' ? null : auto, votes: null, traitor: this.traitor.has(i), stronger: null, doomed };
    });
    this.match = { id: meta.id, a, b, stage: 'voting', pairings, ballots: new Map(), deadline: null, voteEndsAt: this.voteLimitMs ? now + this.voteLimitMs : null, judge: null, startedAt: now, paused: null };
    if (!pairings.some((p) => p.auto === null)) this.#resolveVotes(now);
    else this.refresh(now);
  }

  eligibleVoters() {
    if (!this.match) return [];
    return this.ctx.players().map((p) => p.id).filter((id) => id !== this.match.a && id !== this.match.b);
  }

  vote(pid, picks, now) {
    const m = this.match;
    if (!m || m.stage !== 'voting') throw new DraftError('NOT_VOTING', 'There’s nothing to vote on right now.');
    if (pid === m.a || pid === m.b) throw new DraftError('BATTLER_VOTE', 'You can’t vote on your own match.');
    if (!this.eligibleVoters().includes(pid)) throw new DraftError('NOT_VOTER', 'You can’t vote on this match.');
    if (m.ballots.has(pid)) throw new DraftError('ALREADY_VOTED', 'You’ve already voted on this match.');
    const ballot = {};
    for (const p of m.pairings.filter((x) => x.auto === null)) {
      const choice = picks?.[p.role];
      if (choice !== 'a' && choice !== 'b') throw new DraftError('INCOMPLETE', 'Vote on every pairing before submitting.');
      ballot[p.role] = choice;
    }
    m.ballots.set(pid, ballot);
    this.#checkVoting(now);
  }

  // Voting closes once everyone who can vote has voted. If the only ones left are disconnected, it waits
  // ABSENT_VOTER_MS for them to come back (their ballot is then filled by a stand-in). Nobody online is
  // ever rushed: while a connected player is still choosing, there is no deadline.
  #checkVoting(now) {
    const m = this.match;
    if (!m || m.stage !== 'voting' || m.paused) return;
    const missing = this.eligibleVoters().filter((v) => !m.ballots.has(v));
    if (!missing.length) { this.#resolveVotes(now); return; }
    const online = new Set(this.ctx.players().filter((p) => p.connected).map((p) => p.id));
    const waitingOnline = missing.some((v) => online.has(v));
    let due = null;
    if (!waitingOnline && m.ballots.size) due = m.deadline ?? now + ABSENT_VOTER_MS;
    if (m.voteEndsAt != null) due = due == null ? m.voteEndsAt : Math.min(due, m.voteEndsAt);
    m.deadline = due;
  }

  // Host: stop waiting and count the votes that are in (at least one).
  closeVoting(now) {
    const m = this.match;
    if (!m || m.stage !== 'voting') throw new DraftError('NOT_VOTING', 'There’s nothing to vote on right now.');
    if (!m.ballots.size) throw new DraftError('NO_VOTES', 'Wait for at least one vote before closing voting.');
    this.#resolveVotes(now);
  }

  #resolveVotes(now) {
    const m = this.match;
    const voters = this.eligibleVoters();
    const missing = voters.filter((v) => !m.ballots.has(v));
    if (missing.length) {
      // The host stands in for missing voters; if the host is battling or didn't vote, another neutral who voted does.
      const host = this.ctx.hostId();
      const voted = voters.filter((v) => m.ballots.has(v));
      const stand = voted.includes(host) ? host : voted.length ? voted[this.random(voted.length)] : null;
      if (stand) for (const v of missing) m.ballots.set(v, { ...m.ballots.get(stand), standIn: stand });
      m.standIn = stand ? { by: stand, count: missing.length } : null;
    }
    const ties = [];
    for (const p of m.pairings) {
      if (p.auto !== null) continue;
      let a = 0; let b = 0;
      for (const ballot of m.ballots.values()) { if (ballot[p.role] === 'a') a += 1; else if (ballot[p.role] === 'b') b += 1; }
      p.votes = { a, b };
      p.stronger = a > b ? 'a' : b > a ? 'b' : null;
      p.winner = this.#fromStronger(p, p.stronger);
      if (a === b) ties.push(p.role);
    }
    if (ties.length) this.#askJudge('pairings', ties, now);
    else this.#score(now);
  }

  #fromStronger(p, side) { return side && p.traitor ? (side === 'a' ? 'b' : 'a') : side; }

  #score(now) {
    const m = this.match;
    const a = m.pairings.filter((p) => p.winner === 'a').length;
    const b = m.pairings.filter((p) => p.winner === 'b').length;
    m.score = { a, b };
    if (a === b) this.#askJudge('team', [], now);
    else this.#finish(a > b ? m.a : m.b, now);
  }

  // Players who aren't in the current match (connected or not).
  #neutrals({ connectedOnly = false } = {}) {
    const m = this.match;
    return this.ctx.players().filter((p) => p.id !== m.a && p.id !== m.b && (!connectedOnly || p.connected)).map((p) => p.id);
  }

  // A match can only be voted on or judged by someone who isn't in it. If every such player is
  // disconnected, the match pauses (keeping its remaining time) until one of them is back.
  // Called whenever someone disconnects, reconnects or leaves.
  refresh(now) {
    const m = this.match;
    if (!m || (m.stage !== 'voting' && m.stage !== 'judging')) return false;
    const online = this.#neutrals({ connectedOnly: true });
    if (!this.#neutrals().length) { this.#noJudgePossible(now); return true; }
    if (!online.length && !m.paused) {
      m.paused = { since: now, remaining: m.deadline == null ? null : Math.max(15_000, m.deadline - now),
        voteLeft: m.voteEndsAt == null ? null : Math.max(15_000, m.voteEndsAt - now) };
      m.deadline = null;
      return true;
    }
    if (online.length && m.paused) {
      const { remaining, voteLeft: remainingVote } = m.paused;
      m.paused = null;
      m.deadline = remaining == null ? null : now + remaining;
      if (m.stage === 'judging' && !online.includes(m.judge?.id)) this.#askJudge(m.judge.kind, m.judge.roles, now, { fresh: true });
      if (m.stage === 'voting') { m.deadline = null; if (m.paused === null && remainingVote != null) m.voteEndsAt = now + remainingVote; this.#checkVoting(now); }
      return true;
    }
    if (m.stage === 'judging' && m.judge?.id && !online.includes(m.judge.id)) {
      this.#askJudge(m.judge.kind, m.judge.roles, now); // judge dropped: ask the next one straight away
      return true;
    }
    if (m.stage === 'voting') { const before = m.deadline; this.#checkVoting(now); return m.deadline !== before || m.stage !== 'voting'; }
    return false;
  }

  // R10: who breaks ties.
  #judgeCandidates() {
    const m = this.match;
    const host = this.ctx.hostId();
    const neutrals = this.#neutrals({ connectedOnly: true });
    const hostNeutral = neutrals.includes(host);
    const others = this.#shuffle(neutrals.filter((id) => id !== host));
    return hostNeutral ? [host, ...others] : others;
  }

  #askJudge(kind, roles, now, { fresh = false } = {}) {
    const m = this.match;
    m.stage = 'judging';
    if (!this.#neutrals().length) { m.judge = { id: null, kind, roles, tried: [] }; this.#noJudgePossible(now); return; }
    let tried = fresh ? [] : m.judge?.tried || [];
    const candidates = this.#judgeCandidates();
    let next = candidates.find((id) => !tried.includes(id));
    if (!next && candidates.length) { tried = []; [next] = candidates; } // everyone online has had a turn: start again
    m.judge = { id: next ?? null, kind, roles, tried: next ? [...tried, next] : tried };
    if (next) { m.paused = null; m.deadline = now + JUDGE_MS; return; }
    // Nobody who can judge is online: wait for them.
    m.paused = { since: now, remaining: JUDGE_MS };
    m.deadline = null;
  }

  // Only when nobody outside the match is left in the game at all (they were removed), so no one can
  // ever vote or judge it. Tied pairings score for nobody; a level match goes to the team with more
  // filled roles, then a coin toss. Never decided by who joined first.
  #noJudgePossible(now) {
    const m = this.match;
    this.log.push({ kind: 'noJudge', matchId: m.id, at: now });
    const a = m.pairings.filter((p) => p.winner === 'a').length;
    const b = m.pairings.filter((p) => p.winner === 'b').length;
    m.score = { a, b };
    if (a !== b) { this.#finish(a > b ? m.a : m.b, now, { noJudge: true }); return; }
    const filled = (p) => this.teams.get(p).filter((x) => x != null).length;
    if (filled(m.a) !== filled(m.b)) { this.#finish(filled(m.a) > filled(m.b) ? m.a : m.b, now, { noJudge: true }); return; }
    this.#finish(this.random(2) === 0 ? m.a : m.b, now, { noJudge: true, coinToss: true });
  }

  judge(pid, decision, now) {
    const m = this.match;
    if (!m || m.stage !== 'judging') throw new DraftError('NOT_JUDGING', 'There’s nothing to decide right now.');
    if (m.judge.id !== pid) throw new DraftError('NOT_JUDGE', 'You’re not the judge for this decision.');
    if (m.judge.kind === 'pairings') {
      for (const r of m.judge.roles) if (decision?.[r] !== 'a' && decision?.[r] !== 'b') throw new DraftError('INCOMPLETE', 'Decide every tied pairing.');
      for (const r of m.judge.roles) { const p = m.pairings[r]; p.stronger = decision[r]; p.winner = this.#fromStronger(p, decision[r]); p.judged = true; }
      m.judge.decided = true;
      this.#score(now);
    } else {
      if (decision !== 'a' && decision !== 'b') throw new DraftError('INCOMPLETE', 'Pick the winning team.');
      m.judge.decided = true;
      this.#finish(decision === 'a' ? m.a : m.b, now, { judged: true });
    }
  }

  #finish(winner, now, extra = {}) {
    const meta = this.currentMeta;
    const m = this.match || { id: meta.id, a: meta.a, b: meta.b, pairings: [] };
    const loser = winner === meta.a ? meta.b : meta.a;
    meta.winner = winner;
    meta.score = m.score || null;
    Object.assign(meta, extra);
    if (winner) this.alive.delete(loser); else { this.alive.delete(meta.a); this.alive.delete(meta.b); }
    this.match = { ...m, stage: 'result', winner, deadline: now + RESULT_MS, ...extra };
    this.log.push({ kind: 'matchResult', matchId: meta.id, winner, loser, at: now, ...extra });
  }

  // Result shown: move to the next match (on the timer, or when the host presses next).
  next(now) {
    if (this.match?.stage !== 'result') throw new DraftError('NOT_DONE', 'This match isn’t finished.');
    this.matchIdx += 1;
    this.match = null;
    if (this.matchIdx >= this.rounds[this.roundIdx].matches.length) this.#nextRound(now);
    else this.#startMatch(now);
  }

  #crown(pid, now) {
    this.champion = pid;
    this.finished = true;
    this.match = null;
    this.log.push({ kind: 'champion', playerId: pid, at: now });
  }

  dueAt() { return this.match?.paused ? null : this.match?.deadline ?? null; }

  timeout(now) {
    const m = this.match;
    if (!m || m.paused) return false;
    if (m.stage === 'voting') this.#resolveVotes(now);
    else if (m.stage === 'judging') this.#askJudge(m.judge.kind, m.judge.roles, now);
    else if (m.stage === 'result') this.next(now);
    return true;
  }

  // A player removed mid-face-off forfeits; if they're battling now, the opponent wins by walkover.
  removePlayer(pid, now) {
    if (!this.alive.has(pid) && !this.teams.has(pid)) return;
    const m = this.match;
    this.alive.delete(pid);
    if (m && m.stage !== 'result' && (m.a === pid || m.b === pid)) { this.#finish(m.a === pid ? m.b : m.a, now, { walkover: true }); return; }
    if (m?.stage === 'voting') {
      m.ballots.delete(pid);
      if (!this.#neutrals().length) { this.#noJudgePossible(now); return; }
      this.#checkVoting(now);
      if (m.stage !== 'voting') return;
    }
    if (m?.stage === 'judging' && m.judge.id === pid) { this.#askJudge(m.judge.kind, m.judge.roles, now); return; }
    this.refresh(now);
  }

  view(forPlayer) {
    const m = this.match;
    const showVotes = m && m.stage !== 'voting';
    return {
      rounds: this.rounds.map((r) => ({ number: r.number, bye: r.bye, matches: r.matches.map((x) => ({ ...x })) })),
      teams: Object.fromEntries(this.teams),
      alive: [...this.alive],
      champion: this.champion,
      finished: this.finished,
      voteMs: m && m.voteEndsAt != null && m.deadline === m.voteEndsAt ? this.voteLimitMs : ABSENT_VOTER_MS,
      voteTimer: this.voteLimitMs,
      match: m && {
        id: m.id, a: m.a, b: m.b, stage: m.stage, deadline: m.paused ? null : m.deadline, winner: m.winner ?? null,
        offlineWait: m.stage === 'voting' && m.deadline != null && m.deadline !== m.voteEndsAt,
        paused: Boolean(m.paused), waitingFor: m.paused ? this.#neutrals() : [],
        noJudge: Boolean(m.noJudge), coinToss: Boolean(m.coinToss),
        score: m.score ?? null, walkover: Boolean(m.walkover), judged: Boolean(m.judged),
        pairings: m.pairings.map((p) => ({ role: p.role, a: p.a, b: p.b, auto: p.auto, doomed: p.doomed || [], traitor: Boolean(p.traitor), stronger: showVotes ? p.stronger ?? null : null, winner: showVotes ? p.winner : null, votes: showVotes ? p.votes : null, judged: Boolean(p.judged) })),
        voted: [...(m.ballots?.keys() || [])].filter((id) => !m.ballots.get(id).standIn),
        voters: this.eligibleVoters(),
        myBallot: m.ballots?.get(forPlayer) && !m.ballots.get(forPlayer).standIn ? m.ballots.get(forPlayer) : null,
        standIn: showVotes ? m.standIn ?? null : null,
        judge: m.judge ? { id: m.judge.id, kind: m.judge.kind, roles: m.judge.roles } : null,
      },
    };
  }
}
