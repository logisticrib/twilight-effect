// ─── Combat: damage pipeline, attack driver, triggers, prompt arming ────────────
// Moved verbatim from src/store/gameStore.ts (extraction plan, slice 5). The thin
// attack orchestrators (commitAttack / finalizeAttack) stay in the store: they seal
// activation via activationPatch, which the plan keeps store-level (slice 7).
import type { BoardEntity, EquippedItem } from '../types/card';
import type { Effect, Condition, Trigger, Cost } from '../types/effects';
import { CATALOG } from '../data/catalog';
import type { GameState, DamageEvent, PendingDeadPick, ArmorChoiceData, PendingArmor, AttackCtx, PreventItem, PendingPreventOrder } from './state';
import { findEntityAnywhere, updateEntity, setPcHp, destroyEntity, pcIdOf, armNextItemTransfer } from './entities';
import { hasModifier, isCharacter, isPhysicalConstruct, poisonHitPatch, isBaneTarget, grantHitRun } from './stats';
import { resolveActionEffects, actionTargetSpec, eligibleTargets, conditionMet, type EffectCtx } from './interpreter';

// ─── Damage + effect interpreter (shared by combat and Action cards) ───────────

/**
 * Apply `dmg` to one entity: Armor first, then the hpFloor1 modifier, then HP
 * reduction / removal / PC-defeat. Returns the new game and log lines. Reused by
 * resolveAttack and Action-card damage so the rules live in one place.
 *
 * Armor: a hit is fully prevented while any armor piece remains (one counter per
 * hit, on one piece). When the character has 2+ pieces the controlling player
 * chooses which absorbs — the combat driver pauses for that and replays this with
 * `armorPieceId` set. Without a forced id (non-attack damage, or a single piece)
 * the most-worn piece is consumed (spends nearly-sacrificed armor first).
 *
 * INVERTED 2026-08-18 (owner ruling, mirrors Anchor counters): a piece ENTERS with X
 * counters and REMOVES one per prevented instance; it is sacrificed when the last one
 * goes. `counters` therefore means REMAINING, and "most-worn" means FEWEST remaining.
 */
export function armorPiecesOf(ent: BoardEntity): EquippedItem[] {
  const hits = (ent.loadout?.gear.filter((gi): gi is EquippedItem =>
    !!gi && gi.armor !== undefined && (gi.counters ?? 0) > 0)) ?? [];
  // HEAVY armor occupies BOTH gear slots and is stored as the same item in each, so a
  // raw filter yields it twice — which would offer ONE piece as two picker candidates
  // and read as "2+ pieces" to every branch that counts sources. Dedupe by id.
  // (Latent until 2026-08-18: no shipped card was detected as heavy before the
  // Two-Handed Armor / Heavy Armor correction made the path reachable.)
  const seen = new Set<string>();
  return hits.filter(p => !seen.has(p.id) && (seen.add(p.id), true));
}
/** Sentinel piece id standing for a companion's OWN armor counters (universal counter
 *  rule, 2026-08-18). Prefixed so it can never collide with a card id, and carried as a
 *  plain string so the MP wire types (PreventItem / ArmorChoiceData) are unchanged. */
export const SELF_ARMOR_PREFIX = 'self-armor:';
export const selfArmorId = (entityId: string): string => `${SELF_ARMOR_PREFIX}${entityId}`;
export const isSelfArmorId = (id: string): boolean => id.startsWith(SELF_ARMOR_PREFIX);

/** One armor source in picker / prevention-ordering shape. */
export interface ArmorSource { id: string; name: string; counters: number; armor: number }

/** EVERY armor source that can still prevent for `ent`: each equipped armor piece with
 *  counters left, PLUS — per the universal counter rule — the entity's own armor
 *  counters when it has any. How those arrived (printed companion-variant keyword or a
 *  card effect) is deliberately invisible here: the counter's presence IS the ability. */
export function armorCandidatesOf(ent: BoardEntity): ArmorSource[] {
  const out: ArmorSource[] = armorPiecesOf(ent).map(p =>
    ({ id: p.id, name: p.name, counters: p.counters ?? 0, armor: p.armor ?? 0 }));
  const own = ent.armorCounters ?? 0;
  if (own > 0) out.push({ id: selfArmorId(ent.id), name: `${ent.name}'s armor`, counters: own, armor: ent.armorStart ?? own });
  return out;
}

/** Default armor choice when the player doesn't pick: the most-worn piece — under the
 *  inversion that is the piece with the FEWEST counters left (spends nearly-sacrificed
 *  armor first, unchanged intent). */
export function pickDefaultArmor<T extends { counters?: number }>(pieces: T[]): T {
  return pieces.reduce((best, p) => ((p.counters ?? 0) < (best.counters ?? 0) ? p : best), pieces[0]);
}
/** Remove one armor counter from `pieceId` (sacrifice it when the last one goes).
 *  Shared by the in-line block in applyDamage and the deferred non-combat choice in
 *  resolveArmor. INVERTED 2026-08-18 — was applyArmorCounter, counting up to X. */
export function removeArmorCounter(game: GameState, entityId: string, pieceId: string): { game: GameState; msgs: string[] } {
  const loc = findEntityAnywhere(game, entityId);
  // A companion's OWN counters (universal counter rule): removing the last one simply
  // ENDS the prevention — canon is explicit that nothing is sacrificed ("it no longer
  // prevents damage via this ability").
  if (loc && isSelfArmorId(pieceId)) {
    const own = loc.ent.armorCounters ?? 0;
    if (own <= 0) return { game, msgs: [] };
    const left = own - 1;
    const msgs = [`${loc.ent.name}'s armor blocks! (${left}/${loc.ent.armorStart ?? own} counters left)`];
    if (left <= 0) msgs.push(`${loc.ent.name} has no armor counters left — it no longer prevents damage.`);
    return { game: updateEntity(game, entityId, { armorCounters: left }), msgs };
  }
  const piece = loc?.ent.loadout?.gear.find(gi => gi?.id === pieceId);
  if (!loc || !piece) return { game, msgs: [] };
  const msgs: string[] = [];
  const newCounters = Math.max(0, (piece.counters ?? 0) - 1);
  msgs.push(`${piece.name} blocks! (${newCounters}/${piece.armor} counters left)`);
  let gear = loc.ent.loadout!.gear.map(gi => gi?.id === pieceId ? { ...gi, counters: newCounters } : gi);
  if (newCounters <= 0) {
    gear = gear.map(gi => gi?.id === pieceId ? null : gi);
    msgs.push(`${piece.name} is destroyed!`);
  }
  return { game: updateEntity(game, entityId, { loadout: { ...loc.ent.loadout!, gear } }), msgs };
}
// ─── Damage prevention (capability arc 2, owner-ratified 2026-07-14) ───────────
/** Board-sourced prevention effects covering `ent` (Reflecting Pool: "When a Wizard
 *  companion you control would take damage, prevent 1 of that damage"). Gathered
 *  aura-style from the controller's in-play permanents' static clauses at damage
 *  time — the auraGrantedKeywords discipline. Prevention scopes are character
 *  scopes: constructs are never covered; 'ownCompanions' never covers the PC. */
export function preventionEffectsFor(game: GameState, ent: BoardEntity, controller: 'p1' | 'p2'): { sourceId: string; sourceName: string; amount: number }[] {
  if (ent.kind === 'construct') return [];
  const out: { sourceId: string; sourceName: string; amount: number }[] = [];
  for (const src of Object.values(game[controller].board)) {
    if (!src) continue;
    const card = CATALOG.find(c => c.name === src.name);
    for (const ce of card?.effects ?? []) {
      if (ce.trigger !== 'static') continue;
      for (const e of ce.effects) {
        if (e.op !== 'preventDamage') continue;
        if (e.scope === 'ownCompanions' && ent.kind !== 'companion') continue;
        if (e.where?.cls && e.where.cls !== ent.cls) continue;
        out.push({ sourceId: src.id, sourceName: src.name, amount: e.amount });
      }
    }
  }
  return out;
}

/** Walk prevention items in the chosen order against one damage instance (R3).
 *  prevent-N cuts the running damage (toast names source + amount — no silent
 *  outcomes); an armor piece reached while damage remains prevents ALL of it and
 *  spends one of its counters; a piece reached at 0 damage never engages (removes no
 *  counter — R3's
 *  canonical consequence). Returns the damage left after all prevention. */
export function applyPreventionOrder(game: GameState, entityId: string, dmg: number, order: PreventItem[]): { game: GameState; remaining: number; msgs: string[] } {
  const entName = findEntityAnywhere(game, entityId)?.ent.name ?? 'the character';
  let g = game;
  let remaining = dmg;
  const msgs: string[] = [];
  for (const item of order) {
    if (item.kind === 'prevent') {
      const cut = Math.min(remaining, item.amount);
      if (cut > 0) { remaining -= cut; msgs.push(`${item.sourceName} prevents ${cut} of the damage to ${entName}`); }
    } else if (remaining > 0) {
      const r = removeArmorCounter(g, entityId, item.pieceId);
      g = r.game; msgs.push(...r.msgs);
      remaining = 0; // armor prevents all of the remaining damage
    }
  }
  return { game: g, remaining, msgs };
}

export function applyDamage(game: GameState, entityId: string, dmg: number, sourceName: string, sourcePlayer: 'p1' | 'p2', sink?: PendingDeadPick[], armorPieceId?: string, armorSink?: ArmorChoiceData[], preventOrder?: PreventItem[]): { game: GameState; msgs: string[] } {
  const loc = findEntityAnywhere(game, entityId);
  if (!loc) return { game, msgs: [] };
  const ent = loc.ent;
  const msgs: string[] = [];
  let g = game;

  // `dmg` arrives as the FORMED dealt amount — deal-side modifiers (Bane doubling,
  // magic damage bonuses) are already applied. Receipt-side prevention consults it
  // from here (R1, owner 2026-07-14).
  const pools = preventOrder ? [] : preventionEffectsFor(game, ent, loc.player);
  if (preventOrder) {
    // Forced plan (resolvePreventOrder resuming a paused combat hit): walk it.
    const w = applyPreventionOrder(g, entityId, dmg, preventOrder);
    g = w.game; msgs.push(...w.msgs); dmg = w.remaining;
    if (dmg <= 0) return { game: g, msgs }; // fully prevented = no damage at all (R2)
  } else if (pools.length) {
    const pieces = armorCandidatesOf(ent);
    if (pools.length === 1 && pieces.length === 0) {
      // Exactly one prevention applies → silently, with its toast (no prompt).
      const w = applyPreventionOrder(g, entityId, dmg, [{ kind: 'prevent', ...pools[0] }]);
      g = w.game; msgs.push(...w.msgs); dmg = w.remaining;
      if (dmg <= 0) return { game: g, msgs }; // fully prevented = no damage at all (R2)
    } else {
      // >1 prevention could apply (R3) — the combat driver pre-pauses in driveAttack
      // and never reaches here, so this is the NON-COMBAT deferral (armorSink
      // discipline). The HP outcome is order-independent — with armor among the
      // items the instance is fully prevented; without, dmg − Σprevent — and lands
      // NOW. The queued choice decides only whether/which armor piece takes the
      // counter, armed at the resolution boundary (armPrompts).
      const total = pools.reduce((s, p) => s + p.amount, 0);
      const outcome = pieces.length ? 0 : Math.max(0, dmg - total);
      g = { ...g, preventOrderQueue: [...(g.preventOrderQueue ?? []), {
        chooser: loc.player, entityId, entityName: ent.name, dmg, sourceName }] };
      msgs.push(`${ent.name}: prevention applies — ${ent.name}'s controller orders the effects`);
      dmg = outcome;
      if (dmg <= 0) return { game: g, msgs }; // fully prevented = no damage at all (R2)
    }
  } else {
    const armorPieces = armorCandidatesOf(ent);
    if (armorPieces.length) {
      // 2+ sources with no forced choice and a sink to defer into → the defender picks
      // which absorbs (armed after this resolution). Damage is fully prevented either way.
      if (armorPieces.length >= 2 && armorSink && !armorPieceId) {
        armorSink.push({ defender: loc.player, entityId, entityName: ent.name,
          candidates: armorPieces });
        msgs.push(`${ent.name}'s armor blocks! (choose which)`);
        return { game, msgs };
      }
      // Single piece, or a forced/auto choice → apply the counter now.
      const piece = armorPieceId ? armorPieces.find(p => p.id === armorPieceId) ?? pickDefaultArmor(armorPieces) : pickDefaultArmor(armorPieces);
      const r = removeArmorCounter(game, entityId, piece.id);
      return { game: r.game, msgs: [...msgs, ...r.msgs] };
    }
  }

  const floor = hasModifier(ent, 'hpFloor1', g) ? 1 : 0; // game passed so a future windowed entry gates correctly (Arc B)
  const newHp = Math.max(floor, ent.hp - dmg);

  // The Player Character's HP is the single source of truth, mirrored to the
  // PlayerState headline HP (stats pane) so combat and the display stay married.
  if (ent.kind === 'pc') {
    const g2 = setPcHp(g, loc.player, entityId, newHp, sourcePlayer);
    msgs.push(newHp <= 0
      ? `💀 ${ent.name} (PC) is defeated!`
      : `${sourceName} hits ${ent.name} for ${dmg} (${newHp} HP left)`);
    return { game: g2, msgs };
  }

  if (newHp <= 0) {
    msgs.push(`${sourceName} destroys ${ent.name}!`);
    const d = destroyEntity(g, entityId, sink, armorSink, 'damage'); // a DAMAGE death — fires death triggers; never on-sacrifice listeners
    msgs.push(...d.msgs);
    return { game: d.game, msgs };
  }
  msgs.push(`${sourceName} hits ${ent.name} for ${dmg} (${newHp} HP left)`);
  return { game: updateEntity(g, entityId, { hp: newHp }), msgs };
}

/** The formed dealt amount for a combat hit on `defender` (R1, owner 2026-07-14):
 *  deal-side modifiers (Bane doubling) form the dealt amount BEFORE receipt-side
 *  prevention consults it. Single source for applyCombatHit and the prevention-
 *  ordering pause. */
export function combatDealt(ctx: AttackCtx, defender: BoardEntity): number {
  return isBaneTarget(ctx.banes, defender) ? ctx.dmg * 2 : ctx.dmg;
}

/** Apply one queued combat hit to `ctx.hitQueue[0]`, recording a DamageEvent for
 *  combat triggers (fully-prevented hits are excluded — they deal no HP damage). */
export function applyCombatHit(game: GameState, ctx: AttackCtx, armorPieceId?: string, preventOrder?: PreventItem[]): GameState {
  const entityId = ctx.hitQueue[0];
  const beforeLoc = findEntityAnywhere(game, entityId);
  if (!beforeLoc) { ctx.hitQueue.shift(); return game; }
  const before = beforeLoc.ent;
  // Bane doubles per hit (primary AND Cleave splash), keyed off each defender.
  const bane = isBaneTarget(ctx.banes, before);
  const dmg = combatDealt(ctx, before);
  if (bane) ctx.msgs.push(`${ctx.attackerName} strikes ${before.name} for double damage (Bane)`);
  const r = applyDamage(game, entityId, dmg, ctx.attackerName, ctx.attackerPlayer, ctx.deadSink, armorPieceId, undefined, preventOrder);
  ctx.msgs.push(...r.msgs);
  const after = findEntityAnywhere(r.game, entityId);
  const tookDamage = !after || after.ent.hp < before.hp; // armor-blocked hits don't count
  if (dmg > 0 && tookDamage) ctx.events.push({
    id: entityId, kind: before.kind, owner: beforeLoc.player,
    physical: before.kind === 'construct' && isPhysicalConstruct(before),
    destroyed: !after,
  });
  let g = r.game;
  // Poison (attacker keyword): a damaged CHARACTER that survives is exhausted and
  // gains a counter — the ready-phase Poison check takes it from there. Armor-blocked
  // hits deal no damage, so they don't poison; constructs aren't characters.
  if (ctx.poison && dmg > 0 && tookDamage && after && isCharacter(after.ent)) {
    const n = (after.ent.poison ?? 0) + 1;
    g = updateEntity(g, entityId, poisonHitPatch(after.ent));
    ctx.msgs.push(`${after.ent.name} is Poisoned — exhausted (${n} counter${n === 1 ? '' : 's'})`);
  }
  ctx.hitQueue.shift();
  return g;
}

/** Drive a (possibly resumed) attack to completion, or pause for an Armor choice.
 *  `ctx` is mutated in place — callers pass a fresh/cloned ctx. Returns either the
 *  finished game, or a `PendingArmor` to arm when a 2+armor character is hit. */
export function driveAttack(game: GameState, ctx: AttackCtx):
  | { done: true; game: GameState; ctx: AttackCtx }
  | { done: false; game: GameState; pendingArmor?: PendingArmor; pendingPreventOrder?: PendingPreventOrder } {
  let g = game;

  if (ctx.phase === 'damage') {
    while (ctx.hitQueue.length > 0) {
      const entityId = ctx.hitQueue[0];
      const loc = findEntityAnywhere(g, entityId);
      if (!loc) { ctx.hitQueue.shift(); continue; } // already removed by an earlier hit
      const pieces = armorCandidatesOf(loc.ent);
      const pools = preventionEffectsFor(g, loc.ent, loc.player);
      if (pools.length && pools.length + pieces.length >= 2) {
        // >1 prevention effect could apply to this hit → PAUSE: the affected
        // character's controller orders them (R3, owner 2026-07-14). Each armor
        // piece is its own orderable item — placing a piece first both engages
        // armor AND picks the piece, so this pause subsumes the legacy piece-pick
        // whenever board prevention is present. The head of the queue stays put so
        // resolvePreventOrder resolves it. Gathered per hit — each Cleave splash
        // hit on a covered character gets its own prevention (per-hit application).
        return { done: false, game: g, pendingPreventOrder: {
          chooser: loc.player, entityId, entityName: loc.ent.name,
          dmg: combatDealt(ctx, loc.ent), sourceName: ctx.attackerName,
          items: [
            ...pools.map(p => ({ kind: 'prevent' as const, ...p })),
            ...pieces.map(p => ({ kind: 'armor' as const, pieceId: p.id, pieceName: p.name, counters: p.counters, armor: p.armor })),
          ],
          picked: [], ctx,
        } };
      }
      if (!pools.length && pieces.length >= 2) {
        // Armor-only (legacy, unchanged): the defender chooses which piece absorbs
        // this hit. The head of the queue stays put so the choice resolves it.
        return { done: false, game: g, pendingArmor: {
          defender: loc.player, entityId, entityName: loc.ent.name,
          candidates: pieces,
          ctx,
        } };
      }
      g = applyCombatHit(g, ctx); // 0 or 1 prevention → resolve immediately (a single pool applies silently with its toast)
    }
    ctx.phase = 'after';
  }

  // After-phase (runs once, never pauses): post-damage combat triggers, Reckless,
  // Hit & Run. onAttack is NOT fired here — R2 (owner 2026-07-12): "when/whenever X
  // attacks" is a DECLARATION-window trigger and resolves during the attack step
  // BEFORE damage is ever queued (the store's commitAttack fires it pre-damage).
  const attLoc = findEntityAnywhere(g, ctx.charId);
  if (attLoc) {
    const attacker = attLoc.ent;
    if (combatTriggerEffects(attacker, 'onDealDamage').length || combatTriggerEffects(attacker, 'onKill').length) {
      const ct = resolveCombatTriggers(g, attacker, ctx.attackerPlayer, ctx.events, ctx.armorSink, ['onDealDamage', 'onKill']);
      g = ct.game; ctx.msgs.push(...ct.msgs);
    }
  }
  if (ctx.reckless) {
    const aLoc = findEntityAnywhere(g, ctx.charId);
    if (aLoc) {
      // RE-RULED (owner 2026-07-14): Reckless recoil is damage the character takes —
      // it routes through the damage chokepoint, so the prevention family (armor
      // included) applies. Supersedes the 2026-07-03 engine reading that recoil
      // bypassed armor. A pools+armor collision here takes applyDamage's NON-COMBAT
      // deferral (this after-phase never pauses); the attacker's own opponent keeps
      // game-over credit when recoil defeats a PC (unchanged attribution).
      ctx.msgs.push(`${ctx.attackerName} takes 1 damage (Reckless)`);
      const opp: 'p1' | 'p2' = aLoc.player === 'p1' ? 'p2' : 'p1';
      const r = applyDamage(g, ctx.charId, 1, 'Reckless', opp, ctx.deadSink, undefined, ctx.armorSink);
      g = r.game; ctx.msgs.push(...r.msgs);
    }
  }
  if (ctx.hitRun) {
    const aLoc = findEntityAnywhere(g, ctx.charId);
    if (aLoc) { g = updateEntity(g, ctx.charId, { statuses: grantHitRun(aLoc.ent) }); ctx.msgs.push(`${ctx.attackerName} may move again (Hit & Run)`); }
  }
  return { done: true, game: g, ctx };
}

/** An optional "you may pay HP from your PC: +N attack damage" on-attack ability
 *  (Mara, the Sworn Sword). Returns the cost + bonus if the controller can pay, else null. */
export function optionalAttackAbility(attacker: BoardEntity, game: GameState, side: 'p1' | 'p2'): { sourceName: string; payHP: number; bonus: number } | null {
  for (const clause of combatTriggerEffects(attacker, 'onAttack')) {
    if (!clause.optional || clause.cost?.kind !== 'payHP') continue;
    const bonus = clause.effects.reduce((sum, e) => e.op === 'attackBonus' ? sum + e.amount : sum, 0);
    if (bonus <= 0) continue;
    const pcLoc = pcIdOf(game, side);
    const pc = pcLoc ? findEntityAnywhere(game, pcLoc)?.ent : null;
    if (!pc || pc.hp <= clause.cost.amount) continue; // must keep ≥1 HP — never pay a lethal cost
    return { sourceName: clause.sourceName, payHP: clause.cost.amount, bonus };
  }
  return null;
}

// ─── Attacker-side combat triggers (onAttack / onDealDamage / onKill) ──────────
/** A clause (effects + gate + label) drawn from an entity's combat triggers. */
export interface CombatClause { effects: Effect[]; if?: Condition; sourceName: string; optional?: boolean; cost?: Cost }

/** A deferred combat-trigger target choice (Requiem Arc B, 2026-08-25): the clause
 *  whose interactive target the ATTACKER's controller must pick — armed as the
 *  game-level `pendingCombatPick` by the 'ownAttack' stack handler, which pauses the
 *  stack (the pendingForcedSacrifice discipline: the declared attack sits beneath and
 *  resumes on resolution). */
export interface CombatPickRequest {
  source: string;          // the clause's card (prompt/hold label)
  lp: 'p1' | 'p2';         // who picks — the attacker's controller
  sourceId: string;        // the attacker (effect source for resolveActionEffects)
  effects: Effect[];
  eligibleIds: string[];   // own-side eligible targets, evaluated at the window
}

/** Combat-trigger clauses from an entity's own card AND its equipped items. */
export function combatTriggerEffects(ent: BoardEntity, trigger: Trigger): CombatClause[] {
  const out: CombatClause[] = [];
  const collect = (name: string) => {
    const card = CATALOG.find(c => c.name === name);
    for (const ce of card?.effects ?? [])
      if (ce.trigger === trigger) out.push({ effects: ce.effects, if: ce.if, sourceName: name, optional: ce.optional, cost: ce.cost });
  };
  collect(ent.name);
  const lo = ent.loadout;
  if (lo) for (const it of [lo.weapon, ...lo.gear]) if (it) collect(it.name);
  return out;
}

/** Does a combat-trigger event satisfy a clause's `if` gate? */
export function eventMatches(cond: Condition | undefined, ev: DamageEvent, attackerOwner: 'p1' | 'p2'): boolean {
  if (!cond) return true;
  switch (cond.kind) {
    case 'damagedIsEnemyCompanion': return ev.kind === 'companion' && ev.owner !== attackerOwner;
    case 'killedIsCompanion': return ev.kind === 'companion';
    case 'killedIsPhysicalConstruct': return ev.kind === 'construct' && ev.physical;

    // ── The symmetric half of conditionMet's guard (Final Sweep, 2026-08-21) ──────
    // This default USED to return true for "board-state conditions don't gate combat
    // events" — the same silent pass, mirrored. A card reading "when this kills a
    // companion, if you control a Construct, …" would have ignored the second half
    // entirely. No card authors that combination today (swept, all four decks), and
    // validateCards now refuses it, so this throw names the gap for whoever writes the
    // first one instead of shipping them a half-working card.
    //
    // The honest fix when that card arrives is to thread `game` in and DELEGATE to
    // conditionMet here — not to widen this switch.
    case 'controlsType':
    case 'controlsCount':
    case 'willpowerAtLeast':
    case 'untamed':
    case 'controlsKeyword':
    case 'crescendo':
      throw new Error(`eventMatches: "${cond.kind}" is a BOARD-STATE condition, which this gate cannot answer — it receives only the damage event. To combine a board-state gate with a combat-event trigger, thread GameState in and delegate to conditionMet.`);
    case 'diedToDamage':
      throw new Error('eventMatches: "diedToDamage" is answered in resolveRemovalTriggers, not here.');
    case 'targetIsSubtype':
      throw new Error('eventMatches: "targetIsSubtype" is answered in resolveReactiveEntry, not here.');
    case 'bearerIsSubtype':
      throw new Error('eventMatches: "bearerIsSubtype" is answered in selfItemStat, not here.');
    default: {
      const bad: never = cond;
      throw new Error(`eventMatches: unknown condition kind ${JSON.stringify(bad)} — add an evaluator before authoring it.`);
    }
  }
}

/**
 * Fire an attacker's onAttack/onDealDamage/onKill triggers. `which` selects the
 * window: onAttack is a DECLARATION-window trigger — R2 (owner 2026-07-12) has it
 * resolve during the attack step before damage is queued — while the per-event
 * triggers fire after damage, once per matching damage event. Interactive targets
 * are auto-picked to the attacker's
 * own side (no mid-combat prompt). `attacker` is a snapshot, so a queued onAttack
 * still resolves if the attacker died to a trap above it on the stack (R1).
 */
export function resolveCombatTriggers(game: GameState, attacker: BoardEntity, attackerOwner: 'p1' | 'p2', events: DamageEvent[], armorSink?: ArmorChoiceData[], which: ('onAttack' | 'onDealDamage' | 'onKill')[] = ['onAttack', 'onDealDamage', 'onKill'], pickSink?: CombatPickRequest[]): { game: GameState; msgs: string[] } {
  let g = game;
  const msgs: string[] = [];
  const run = (clause: CombatClause, ctx?: EffectCtx) => {
    let targetId: string | undefined;
    const spec = actionTargetSpec(clause.effects);
    if (spec) {
      const elig = eligibleTargets(g, attackerOwner, spec).filter(id => findEntityAnywhere(g, id)?.player === attackerOwner);
      if (elig.length === 0) return; // no own target — fizzle
      // Requiem Arc B (owner-ruled 2026-08-25, Satyr of the Reel): when the caller
      // supplies a pickSink, an interactive-spec clause DEFERS to a real player
      // choice instead of auto-picking elig[0]. Only the 'ownAttack' declaration
      // window passes a sink today — the attack stays paused on the stack beneath the
      // pick, and resolveCombatPick resumes it. onKill/onDealDamage keep the
      // documented auto-pick (Mason's Hammer, shipped) — unify only with an owner
      // ruling AND a fixture audit, because deferring a clause moves its interpreter
      // die draw and would shift recorded RNG cadence.
      if (pickSink) {
        pickSink.push({ source: clause.sourceName, lp: attackerOwner, sourceId: attacker.id,
          effects: clause.effects, eligibleIds: elig });
        return;
      }
      targetId = elig[0];
    }
    const r = resolveActionEffects(g, attackerOwner, clause.sourceName, clause.effects, targetId, attacker.id, ctx, undefined, armorSink);
    g = r.game;
    if (r.msgs.length) msgs.push(`${clause.sourceName}: ${r.msgs.join(' | ')}`);
  };

  if (which.includes('onAttack'))
    // Optional clauses (Mara's pay-HP) resolve here as no-ops — their attackBonus
    // effects do nothing in the interpreter (the real choice happened via
    // pendingAttackChoice pre-commit). Kept deliberately: each clause invocation
    // draws the interpreter's per-resolution die, and dropping them would shift the
    // recorded RNG cadence of every committed replay fixture containing such attacks.
    for (const clause of combatTriggerEffects(attacker, 'onAttack'))
      if (!clause.if || conditionMet(g, attackerOwner, clause.if)) run(clause);
  if (which.includes('onDealDamage'))
    for (const clause of combatTriggerEffects(attacker, 'onDealDamage'))
      for (const ev of events) if (eventMatches(clause.if, ev, attackerOwner)) run(clause, { damagedOwner: ev.owner });
  if (which.includes('onKill'))
    for (const clause of combatTriggerEffects(attacker, 'onKill'))
      for (const ev of events) if (ev.destroyed && eventMatches(clause.if, ev, attackerOwner)) run(clause);

  return { game: g, msgs };
}

/**
 * Fire an entity's onDestroy/onLeave triggers (its own card + equipped items, e.g.
 * Memory Stone) as it is removed. Resolved for the entity's controller; interactive
 * targets auto-pick the first own-side eligible. Called from applyDamage's destroy
 * branch (other removal paths — bounce/sacrifice — are not yet hooked).
 */
export function resolveRemovalTriggers(game: GameState, ent: BoardEntity, controller: 'p1' | 'p2', sink: PendingDeadPick[] | undefined, armorSink: ArmorChoiceData[] | undefined, cause: 'damage' | 'sacrifice' | 'destroy'): { game: GameState; msgs: string[] } {
  let g = game;
  const msgs: string[] = [];
  for (const trig of ['onDestroy', 'onLeave'] as const) {
    for (const clause of combatTriggerEffects(ent, trig)) {
      // Death-cause gate (Arc C, 2026-07-23 — "if it died to damage", Cult Fanatic):
      // checked HERE against the exit's threaded cause, like combat's eventMatches —
      // NEVER via conditionMet, whose default-true covers board-state kinds only.
      // Flee/decay/Coercion/cost sacrifices ('sacrifice') never fire it.
      if (clause.if?.kind === 'diedToDamage') {
        if (cause !== 'damage') continue;
      } else if (clause.if && !conditionMet(g, controller, clause.if)) continue;
      let targetId: string | undefined;
      const spec = actionTargetSpec(clause.effects);
      if (spec) {
        const elig = eligibleTargets(g, controller, spec).filter(id => findEntityAnywhere(g, id)?.player === controller);
        if (elig.length === 0) continue;
        targetId = elig[0];
      }
      const r = resolveActionEffects(g, controller, clause.sourceName, clause.effects, targetId, ent.id, undefined, sink, armorSink);
      g = r.game;
      if (r.msgs.length) msgs.push(`${clause.sourceName}: ${r.msgs.join(' | ')}`);
    }
  }
  return { game: g, msgs };
}

/** Does this entity have any removal trigger (onDestroy/onLeave) on its card or items? */
export function hasRemovalTrigger(ent: BoardEntity): boolean {
  return combatTriggerEffects(ent, 'onDestroy').length > 0 || combatTriggerEffects(ent, 'onLeave').length > 0;
}

/** +damage on this attacker's attacks from `attackBonus` onAttack clauses (Scorching Brand). */
export function attackDamageBonus(attacker: BoardEntity, game: GameState, side: 'p1' | 'p2'): number {
  let sum = 0;
  for (const clause of combatTriggerEffects(attacker, 'onAttack')) {
    if (clause.optional) continue; // "you may pay…" bonuses are added only if the player opts in
    if (clause.if && !conditionMet(game, side, clause.if)) continue;
    for (const e of clause.effects) if (e.op === 'attackBonus') sum += e.amount;
  }
  return sum;
}

/** Turn a sink of deferred Dead-Zone picks into a store patch: arm the first, queue the
 *  rest. Returns `{}` when empty so spreading it never clobbers an existing prompt. */
export function armDeadPicks(sink: PendingDeadPick[]): { pendingDeadPick?: PendingDeadPick; pendingDeadPickQueue?: PendingDeadPick[] } {
  return sink.length ? { pendingDeadPick: sink[0], pendingDeadPickQueue: sink.slice(1) } : {};
}

/** Arm the next deferred non-combat Armor choice, re-deriving candidates against the
 *  current board (a piece sacrificed by an earlier choice drops out; a lone remaining
 *  piece auto-absorbs with no prompt). Returns the updated game + the PendingArmor to
 *  show, or null when the queue is exhausted. */
export function armNextArmorChoice(game: GameState, queue: ArmorChoiceData[]): { game: GameState; pendingArmor: PendingArmor | null } {
  let g = game;
  const rest = [...queue];
  while (rest.length) {
    const c = rest.shift()!;
    const loc = findEntityAnywhere(g, c.entityId);
    if (!loc) continue; // entity gone since
    const pieces = armorCandidatesOf(loc.ent);
    if (pieces.length >= 2) {
      return { game: g, pendingArmor: {
        defender: c.defender, entityId: c.entityId, entityName: loc.ent.name,
        candidates: pieces,
        queue: rest,
      } };
    }
    if (pieces.length === 1) g = removeArmorCounter(g, c.entityId, pieces[0].id).game; // no choice left
    // 0 pieces → nothing to absorb with; skip
  }
  return { game: g, pendingArmor: null };
}

/** Arm the next deferred non-combat prevention ordering from game.preventOrderQueue,
 *  re-deriving items against the current board (the armNextArmorChoice discipline:
 *  a source destroyed since damage time drops out). The HP outcome already landed at
 *  damage time; a collapsed choice leaves at most one mechanical residue: a lone
 *  remaining armor piece must have engaged (the instance was fully prevented), so it
 *  auto-takes its counter. Clears the queue field to undefined when drained (replay-
 *  hash neutrality for prevention-free games). */
export function armNextPreventOrder(game: GameState): { game: GameState; pendingPreventOrder: PendingPreventOrder | undefined; msgs: string[] } {
  let g = game;
  const msgs: string[] = [];
  const rest = [...(g.preventOrderQueue ?? [])];
  while (rest.length) {
    const c = rest.shift()!;
    const loc = findEntityAnywhere(g, c.entityId);
    if (!loc) continue; // entity gone since
    const pools = preventionEffectsFor(g, loc.ent, loc.player);
    const pieces = armorCandidatesOf(loc.ent);
    const items: PreventItem[] = [
      ...pools.map(p => ({ kind: 'prevent' as const, ...p })),
      ...pieces.map(p => ({ kind: 'armor' as const, pieceId: p.id, pieceName: p.name, counters: p.counters, armor: p.armor })),
    ];
    if (items.length >= 2) {
      const q = rest.length ? rest : undefined;
      return { game: { ...g, preventOrderQueue: q }, pendingPreventOrder: { ...c, items, picked: [] }, msgs };
    }
    if (items.length === 1 && items[0].kind === 'armor') {
      const r = removeArmorCounter(g, c.entityId, items[0].pieceId);
      g = r.game; msgs.push(...r.msgs);
    }
    // a lone prevent (or nothing) → no residue to place
  }
  return { game: { ...g, preventOrderQueue: undefined }, pendingPreventOrder: undefined, msgs };
}

/** End-of-resolution patch arming any deferred Dead-Zone + Armor + prevention prompts. */
export function armPrompts(game: GameState, deadSink: PendingDeadPick[], armorSink: ArmorChoiceData[]): GameState {
  const a = armNextArmorChoice(game, armorSink);
  let g: GameState = { ...a.game, ...armDeadPicks(deadSink), pendingArmor: a.pendingArmor };
  // Deferred prevention orderings arm behind an armor prompt (resolveArmor re-arms
  // when it drains) — dialogs never stack.
  if (!g.pendingArmor && g.preventOrderQueue?.length) {
    const p = armNextPreventOrder(g);
    g = { ...p.game, pendingPreventOrder: p.pendingPreventOrder };
  }
  // Item Transfer windows queued by destroyEntity during this resolution arm LAST —
  // armNextItemTransfer holds itself back while the dead-pick/armor/prevention prompts
  // just armed are up (their resolvers re-call it when they drain).
  return armNextItemTransfer(g);
}
