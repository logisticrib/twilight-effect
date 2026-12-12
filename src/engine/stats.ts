import type { ActiveBuff, BoardEntity, Card, EquippedItem } from '../types/card';
import type { CardEffect, Condition, Modifier } from '../types/effects';
import type { GameState, PlayerState } from './state';
import type { SlotId } from './geometry';
import { isFront } from './geometry';
import { CATALOG, SUBTYPES_BY_NAME, authoredSubtypesOf } from '../data/catalog';

/**
 * Keyword effect engine.
 *
 * Built around the canonical vocabulary in `Master_Keyword_List.md`, NOT around
 * whichever cards happen to exist — the decks are fixtures that exercise this.
 * Each keyword resolves at one of these lifecycle events, wired into the matching
 * seam in gameStore:
 *
 *   static    — recomputed whenever the board changes (auras)
 *   enter     — a permanent enters the encounter (placeCard / placePc)
 *   attack    — a character resolves an attack (resolveAttack)
 *   damaged   — a character would take damage (applyDamageToEntity)
 *   turnStart — the Ready phase of a controller's turn (endTurn)
 *   oppPlay   — an OPPONENT of the keyword's controller plays a Companion (placeCard;
 *               Paranoia — the controller gets the choice, not the placing player)
 *
 * Status of the full vocabulary lives in KEYWORDS so the gaps stay visible.
 *
 * The registry itself lives in `data/keywordRegistry.ts` (dependency-free, shared with
 * the deck validator / mint-gate) and is re-exported here for engine code.
 */
export { KEYWORDS, type KeywordSpec, type KwEvent } from '../data/keywordRegistry';

/**
 * WARDED AGAINST [X] (Final Sweep, 2026-08-21). Canon (Card_Design_Parameters.md:669):
 * "Warded creatures cannot be targeted, attacked, or damaged by cards of type or
 * subtype [X]." Printed parameterized, so the [X] is parsed off the KEYWORD STRING —
 * structured card data, exactly like "Armor 2" and "[NAME]'s Bane" — never sniffed out
 * of rules prose.
 *
 * NOT TO BE CONFUSED with `wardedLines` further down: that is lineWard, an unrelated
 * Fortification mechanic that protects a LINE. This one protects a creature from a
 * class of CARDS.
 */
export function parseWardedAgainst(keywords: readonly string[]): string[] {
  const out: string[] = [];
  for (const kw of keywords) {
    const m = /^Warded against\s+(.+)$/i.exec(kw.trim());
    if (m) out.push(m[1].trim());
  }
  return out;
}

/** Singular form of a printed ward token ("Actions" -> "Action"), so [X] can be printed
 *  naturally ("Physical Actions") and still match a card's type structurally. */
const singular = (t: string) => (/s$/i.test(t) && !/ss$/i.test(t) ? t.slice(0, -1) : t);

/**
 * Does `card` fall inside the class [X] names? Every token of [X] must match either the
 * card's TYPE or one of its AUTHORED subtypes (the Arc B lookup) — so "Physical Actions"
 * needs subtype Physical AND type Action, while a bare "Undead" needs only the subtype.
 * Structural on both sides: nothing here reads printed rules text.
 */
export function cardMatchesWardClass(card: Card, wardClass: string): boolean {
  const tokens = wardClass.split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  const subs = authoredSubtypesOf(card).map(x => x.toLowerCase());
  const type = card.type.toLowerCase();
  return tokens.every(tok => {
    const t = singular(tok).toLowerCase();
    return t === type || subs.includes(t);
  });
}

/** Is `ent` warded against `card` — i.e. may that card not target it? Reads the entity's
 *  LIVE keywords so a granted/suppressed ward behaves like every other keyword. */
export function isWardedAgainst(ent: BoardEntity, card: Card, game: GameState): boolean {
  return parseWardedAgainst(effectiveKeywords(ent, game)).some(w => cardMatchesWardClass(card, w));
}

/** Transient status marking an entity that may take its Hit & Run bonus move. */
export const HIT_RUN_STATUS = 'hit-run-ready';

function controlsKeyword(ps: PlayerState, kw: string): boolean {
  return Object.values(ps.board).some((e) => !!e && e.keywords.includes(kw));
}

/**
 * Recompute all static auras from current board state. Idempotent — returns the
 * same reference when nothing changed so callers can wrap returns cheaply.
 *
 * Dismay: a player is Dismayed (−1 Willpower, via currentWillpower) while the
 * OPPONENT controls one or more permanents with the Dismay keyword.
 *
 * Inspire (2026-08-18): a player is Inspired (+1 Willpower, via currentWillpower)
 * while THEY THEMSELVES control one or more permanents with the Inspire keyword.
 * Deliberately mirror-inverted from Dismay in both sign and direction — canon reads
 * "under your control, YOU are Inspired" against Dismay's "your OPPONENT is Dismayed".
 * Neither state stacks; both are derived here and nowhere else.
 */
export function recomputeStatics(game: GameState): GameState {
  const p1Dismayed = controlsKeyword(game.p2, 'Dismay');
  const p2Dismayed = controlsKeyword(game.p1, 'Dismay');
  const p1Inspired = controlsKeyword(game.p1, 'Inspire');
  const p2Inspired = controlsKeyword(game.p2, 'Inspire');
  if (game.p1.dismayed === p1Dismayed && game.p2.dismayed === p2Dismayed &&
      (game.p1.inspired ?? false) === p1Inspired && (game.p2.inspired ?? false) === p2Inspired) return game;
  // `inspired` is OPTIONAL and present only when true (fixture-hash discipline,
  // 2026-08-19): an unconditional `inspired: false` re-hashed every pre-Inspire
  // recording — the key is REMOVED when the state clears, never written false.
  const side = (ps: PlayerState, dismayed: boolean, inspired: boolean): PlayerState => {
    const { inspired: _old, ...rest } = ps;
    return inspired ? { ...rest, dismayed, inspired: true } : { ...rest, dismayed };
  };
  return {
    ...game,
    p1: side(game.p1, p1Dismayed, p1Inspired),
    p2: side(game.p2, p2Dismayed, p2Inspired),
  };
}

/**
 * Acrobatics — this character cannot be damaged by any source that does not
 * target it directly (splash/area/indirect). The primary target of an attack is
 * "targeted directly" and is unaffected; only splash (e.g. Cleave) is prevented.
 */
export function isImmuneToSplash(ent: BoardEntity, game: GameState): boolean {
  // effectiveKeywords: item-granted Acrobatics dodges too; suppressed doesn't.
  return effectiveKeywords(ent, game).includes('Acrobatics');
}

/** Add the Hit & Run bonus-move marker to an entity's statuses (no duplicates). */
export function grantHitRun(ent: BoardEntity): string[] {
  return ent.statuses.includes(HIT_RUN_STATUS)
    ? ent.statuses
    : [...ent.statuses, HIT_RUN_STATUS];
}

/**
 * Physical Construct — the only legal target for Reinforce / Dismantle.
 * Per the Master List, Physical Constructs are the Trap and Fortification
 * subtypes (Builders/Rogues), as opposed to Magic (Incantation) or Vocal ones.
 */
export function isPhysicalConstruct(ent: BoardEntity): boolean {
  return ent.kind === 'construct' && (ent.subtype === 'Trap' || ent.subtype === 'Fortification');
}

/**
 * Vocal Constructs (Requiem Arc B, 2026-08-25) — the Master List's Vocal subtype
 * family: Chant/Song (Bard), Rite (Druid), Blessing (Paladin), Utterance/Dirge
 * (Doom-Whisperer). Same one-definition discipline as isPhysicalConstruct above:
 * subtype string equality, the single Vocal classifier for CRESCENDO, the
 * 'vocalConstruct' TargetSpec, and whatever asks next.
 */
const VOCAL_SUBTYPES = new Set(['Chant', 'Song', 'Rite', 'Blessing', 'Utterance', 'Dirge']);
export function isVocalConstruct(ent: BoardEntity): boolean {
  return ent.kind === 'construct' && ent.subtype !== undefined && VOCAL_SUBTYPES.has(ent.subtype);
}

/**
 * CRESCENDO (Requiem Arc B, 2026-08-25) — "While you control a Vocal Construct in the
 * encounter, your characters are in Crescendo" (Master_Keyword_List, ratified
 * 2026-08-25). The isUntamedEncounter pattern with the OPPOSITE scope: derived on
 * read, never stored — and CONTROLLER-scoped by design (your own performance; the
 * opponent's songs never put YOUR characters in Crescendo). Keyword-independent:
 * whenever `side` controls a Vocal Construct, ALL their characters are in Crescendo,
 * and a card may ask without printing CRESCENDO.
 */
export function inCrescendo(game: GameState, side: 'p1' | 'p2'): boolean {
  return Object.values(game[side].board).some(e => !!e && isVocalConstruct(e));
}

/** Arc E (2026-08-25, Song of Hearthlight): the total entryAnchorBonus the
 *  controller's board projects onto a Vocal Construct they are placing. 'Other' is
 *  inherent — the enterer is never on-board as its own source (and the singleton
 *  game means no second copy). Clause-level `if` honored via conditionMet. */
export function vocalEntryAnchorBonus(game: GameState, side: 'p1' | 'p2'): number {
  let sum = 0;
  for (const src of Object.values(game[side].board)) {
    if (!src) continue;
    for (const ce of CATALOG.find(c => c.name === src.name)?.effects ?? []) {
      if (ce.trigger !== 'static') continue;
      if (ce.if && !conditionMet(game, side, ce.if)) continue;
      for (const e of ce.effects) if (e.op === 'entryAnchorBonus') sum += e.amount;
    }
  }
  return sum;
}

/** Arc E (2026-08-25, Vielle): does this entity's CARD carry an attackTwice clause at
 *  all? A cheap SHAPE query — used to decide whether to stamp `attacksUsed` (vanilla
 *  attackers never carry the key, so fixtures stay byte-identical). */
export function hasAttackTwiceClause(ent: BoardEntity): boolean {
  return (CATALOG.find(c => c.name === ent.name)?.effects ?? [])
    .some(ce => ce.effects.some(e => e.op === 'attackTwice'));
}

/** Arc E (2026-08-25, Vielle): may this entity take its SECOND attack right now?
 *  The standing allowance is read AT ATTACK-2 TIME (a live attackTwice clause —
 *  clause-`if`, e.g. crescendo, evaluated against the controller NOW: losing the
 *  song between attacks kills the second) and exactly one attack has been used. */
export function extraAttackAllowed(game: GameState, ent: BoardEntity): boolean {
  if ((ent.attacksUsed ?? 0) !== 1) return false;
  const side = controllerOf(game, ent.id);
  if (!side) return false;
  return (CATALOG.find(c => c.name === ent.name)?.effects ?? [])
    .filter(ce => ce.trigger === 'static')
    .filter(ce => !ce.if || conditionMet(game, side, ce.if))
    .some(ce => ce.effects.some(e => e.op === 'attackTwice'));
}

// --- The Gear universe + UNTAMED (Arc C, owner-ratified 2026-08-23) -----------
// `gearItemsOf` MOVED HERE from engine/entities.ts this date (re-exported there, so
// no call site changed). Reason: `isUntamedEncounter` below must be readable from
// stats.ts -- the LEAF engine module every other one imports -- and a second Gear scan
// living next to the predicate is exactly the drift the Arc A extraction removed.
// One Gear universe, one definition, both consumers reading it.

/** Every Gear item currently equipped, across BOTH boards, as {itemId, bearerId, owner,
 *  name}. Gear only -- weapons are excluded (canon splits Items into Weapons and Gear;
 *  "target Gear" never reaches a weapon). The exclusion is STRUCTURAL, not a filter:
 *  Loadout has a dedicated `weapon` slot and every write path (equipOnto, the Kit-Master
 *  transfer, sacrificeItem) routes by itemProfileOf().isWeapon, so a weapon can never
 *  occupy a gear slot. Deduped by item id: a heavy piece occupies both gear slots but is
 *  ONE item and must be offered once. (Arc A, 2026-08-19; moved to stats.ts Arc C.) */
export function gearItemsOf(game: GameState): { itemId: string; bearerId: string; owner: 'p1' | 'p2'; name: string }[] {
  const out: { itemId: string; bearerId: string; owner: 'p1' | 'p2'; name: string }[] = [];
  for (const side of ['p1', 'p2'] as const) {
    for (const ent of Object.values(game[side].board)) {
      if (!ent?.loadout) continue;
      const seen = new Set<string>();
      for (const gi of ent.loadout.gear) {
        if (!gi || seen.has(gi.id)) continue;
        seen.add(gi.id);
        // Ownership routes zones, never board membership (Arc I ruling 4).
        out.push({ itemId: gi.id, bearerId: ent.id, owner: ent.stolenFrom ?? side, name: gi.name });
      }
    }
  }
  return out;
}

/**
 * UNTAMED -- the canonical condition (Master_Keyword_List.md:133, wording ruled
 * 2026-08-18): "While there are no Gear or Physical Constructs in the encounter,
 * this character is Untamed."
 *
 * Three properties, all owner-ruled and all load-bearing:
 *
 *  - GEAR ONLY. Gear is a strict subset of Items (Items split into Weapons and Gear);
 *    a WEAPON never suppresses Untamed. Enforced structurally by reading only
 *    `loadout.gear` -- see gearItemsOf above.
 *  - ENCOUNTER-WIDE. Both players' Gear and Physical Constructs count, never
 *    controller-only -- hence no `lp` parameter. Passing one would invite a
 *    controller-scoped miscount.
 *  - KEYWORD-INDEPENDENT (owner ruling 2026-08-23). Untamed is a property of the
 *    ENCOUNTER that any character can be asked about; the UNTAMED keyword's only job
 *    is to attach a per-card bonus to the state. This is what lets dd000066 Elder
 *    Shellback ask "if it is Untamed" while printing Guardian and Oathsworn -- its
 *    authored keyword array is CORRECT as printed, and no card face changed.
 *
 * DERIVED ON READ, never stamped. Deliberately NOT part of recomputeStatics: Dismay
 * and Inspire write player flags into GameState because Willpower is a stored number,
 * but Untamed has no stored consumer, and a serialized key would re-hash every
 * recording for a value the board already answers. Nothing about Untamed enters
 * GameState (standing serialization rule).
 */
export function isUntamedEncounter(game: GameState): boolean {
  if (gearItemsOf(game).length > 0) return false;
  for (const side of ['p1', 'p2'] as const) {
    for (const ent of Object.values(game[side].board)) {
      if (ent && isPhysicalConstruct(ent)) return false;
    }
  }
  return true;
}

/**
 * Is a card-clause condition satisfied right now? MOVED HERE from engine/interpreter.ts
 * (Arc C, 2026-08-23; re-exported there, so no call site changed). Reason: the static
 * derive-on-read paths in this file now honour clause-level `if` (see staticBuffsOf),
 * and stats.ts is upstream of interpreter.ts -- evaluating conditions in two places is
 * how the two readings drift apart. ONE evaluator, seven call sites.
 *
 * `default: true` covers the combat-event kinds, which are checked against the
 * damage/kill event by their own gates (combat.ts), never here.
 */
export function conditionMet(game: GameState, lp: 'p1' | 'p2', cond: Condition): boolean {
  switch (cond.kind) {
    case 'controlsType': {
      return Object.values(game[lp].board).some(e => {
        if (!e) return false;
        const typeOk = cond.cardType === 'Construct' ? e.kind === 'construct' : e.kind === 'companion';
        return typeOk && (!cond.subtype || e.subtype === cond.subtype);
      });
    }
    case 'controlsCount': {
      const n = Object.values(game[lp].board).filter(e => e && (cond.of === 'companions' ? e.kind === 'companion' : e.kind === 'construct')).length;
      return n >= cond.min;
    }
    case 'willpowerAtLeast': return currentWillpower(game[lp]) >= cond.value;
    // Arc C (2026-08-23): encounter-wide, controller-agnostic -- `lp` is deliberately
    // unused. The five continuous carriers read this on EVERY stat/keyword read; the
    // dd000066 entry-snapshot reads it exactly once, when its enter trigger resolves.
    case 'untamed': return isUntamedEncounter(game);
    // Requiem Arc B (2026-08-25): CONTROLLER-scoped by design — `lp` is the asking
    // clause's controller, threaded at every call site (the mirror image of untamed's
    // deliberately-unused lp).
    case 'crescendo': return inCrescendo(game, lp);
    // Final Sweep (2026-08-21, Call to the Vow): do you control ANY permanent whose
    // keywords include this one? Companion or construct host both count; the OPPONENT's
    // carriers never do (the scan never leaves `lp`'s board). effectiveKeywords, so a
    // granted keyword counts and a suppressed one does not.
    case 'controlsKeyword':
      return Object.values(game[lp].board).some(e => !!e && effectiveKeywords(e, game).includes(cond.keyword));

    // ── EVERY OTHER KIND FAILS LOUDLY (Final Sweep, owner-approved 2026-08-21) ──
    // This used to be `default: return true`, which meant a condition kind with no
    // evaluator here was SILENTLY UNCONDITIONAL. That is not hypothetical: it is
    // exactly how `targetIsSubtype` sat declared-but-never-evaluated for a whole arc,
    // and any card authoring it would have applied its effect with no gate at all.
    //
    // The kinds below DO have evaluators — just not here, because each needs context
    // this function structurally cannot see (it receives only game + side):
    //   · the damage-event kinds  → eventMatches (engine/combat.ts), which is handed
    //     the DamageEvent;
    //   · diedToDamage            → resolveRemovalTriggers, which is handed the exit's
    //     threaded cause;
    //   · targetIsSubtype         → resolveReactiveEntry, which is handed the subject.
    // Reaching one of them HERE means a clause was routed to the wrong evaluator, so
    // the name is reported rather than quietly passed. validateCards refuses this
    // combination at authoring time, so a throw here means a programmatic injection,
    // never a card.
    case 'damagedIsEnemyCompanion':
    case 'killedIsCompanion':
    case 'killedIsPhysicalConstruct':
      throw new Error(`conditionMet: "${cond.kind}" is a damage-EVENT condition — it is answered by eventMatches (engine/combat.ts), which receives the event. A clause carrying it belongs on onDealDamage/onKill.`);
    case 'diedToDamage':
      throw new Error('conditionMet: "diedToDamage" is a death-CAUSE condition — it is answered in resolveRemovalTriggers against the exit\'s threaded cause. A clause carrying it belongs on onDestroy/onLeave.');
    case 'targetIsSubtype':
      throw new Error('conditionMet: "targetIsSubtype" is an event-SUBJECT condition — it is answered in resolveReactiveEntry, which receives the subject. A clause carrying it belongs on a reactive trigger.');
    case 'bearerIsSubtype':
      throw new Error('conditionMet: "bearerIsSubtype" binds to the character an ITEM is equipped to — it is answered in selfItemStat, the one site holding both. A clause carrying it belongs on an Item\'s equipped/static clause.');
    default: {
      // Unknown kind: the union grew and this switch did not. The `never` binding makes
      // that a COMPILE error first; this throw covers runtime injection.
      const bad: never = cond;
      throw new Error(`conditionMet: unknown condition kind ${JSON.stringify(bad)} — add an evaluator before authoring it.`);
    }
  }
}

/** ONE definition of "carries Anchor counters" (Rules Note 2026-07-20 — decay keys
 *  on COUNTERS, not card type): the Ready Phase decay predicate and the UI pip
 *  display both consult this. Constructs always carry counters; an animated
 *  Manifest RETAINS its counters as its remaining lifespan. */
export function hasAnchorCounters(ent: BoardEntity): boolean {
  return ent.anchors != null;
}

/**
 * An on-enter keyword that needs a target chosen from the board. Parsed from the
 * keyword string ("Reinforce 2", "Dismantle 3") so card data stays declarative.
 *   reinforce — add N Anchor counters to a Physical Construct you control
 *   dismantle — remove up to N Anchor counters from an enemy Physical Construct;
 *               if it hits 0 counters it is sacrificed
 */
export type EnterTriggerKind = 'reinforce' | 'dismantle';
export interface EnterTrigger { kind: EnterTriggerKind; n: number; }

// ─── Effective attack ──────────────────────────────────────────────────────────
// Damage everywhere (combat + action cards + display) flows through this so that
// item bonuses, buffs, and auras are honoured in one place. With no card authoring
// the structured-effect lookups all sum to 0, so this returns the printed attack
// (identical to current behaviour) — it lights up as cards are wired.

function effectsOf(name: string): CardEffect[] | undefined {
  return CATALOG.find(c => c.name === name)?.effects;
}

/** Sum of `buff <stat>` with scope 'self' from an item's equipped/static clauses.
 *
 *  `bearer` (Final Sweep, 2026-08-21) is the character the item is equipped to, and it
 *  is what makes a BEARER-conditional bonus possible — Fang of the First Hunt's "+3
 *  instead if the equipped character is a Beast". This is the ONE site that holds both
 *  the item's clauses and the character wearing them, which is why the binding lives
 *  here rather than in conditionMet (which sees neither). */
function selfItemStat(item: EquippedItem, stat: 'atk' | 'hp', bearer: BoardEntity, game?: GameState): number {
  const effects = effectsOf(item.name);
  if (!effects) return 0;
  let sum = 0;
  for (const ce of effects) {
    if (ce.trigger !== 'equipped' && ce.trigger !== 'static') continue;
    if (ce.if?.kind === 'bearerIsSubtype' && !hasSubtype(bearer, ce.if.subtype)) continue;
    // Requiem Arc B (2026-08-25, Gilded Lute "+1 attack while you are in Crescendo"):
    // a BOARD-STATE gate on an item clause, answered for the BEARER'S controller —
    // derive-on-read like every crescendo/untamed gate. `game` is threaded from
    // itemAndAuraStat; a caller without it (none today) fails the gate closed.
    if (ce.if && ce.if.kind !== 'bearerIsSubtype') {
      const side = game ? controllerOf(game, bearer.id) : null;
      if (!side || !conditionMet(game!, side, ce.if)) continue;
    }
    for (const e of ce.effects) {
      // Requiem Arc C: buffAmount folds in derived components (perOwnDeadCompanions)
      // for the BEARER's controller; flat-only clauses are identical to before.
      if (e.op === 'buff' && e.stat === stat && e.scope === 'self') {
        const side = e.perOwnDeadCompanions && game ? controllerOf(game, bearer.id) : null;
        sum += side && game ? buffAmount(e, game, side) : (e.amount ?? 0);
      }
    }
  }
  return sum;
}

function controllerOf(game: GameState, entId: string): 'p1' | 'p2' | null {
  if (Object.values(game.p1.board).some(e => e?.id === entId)) return 'p1';
  if (Object.values(game.p2.board).some(e => e?.id === entId)) return 'p2';
  return null;
}

/** A buff clause's full amount: the flat `amount` plus any DERIVED component
 *  (Requiem Arc C, 2026-08-25 — Conductor of the Unquiet's +1 per companion card in
 *  your Dead Zone). `side` is the clause's controller ("your Dead Zone"); the census
 *  is re-read on every stat read — the derive-on-read discipline, never stamped, so
 *  mills raise it and recursion lowers it the moment they happen. */
function buffAmount(e: { amount?: number; perOwnDeadCompanions?: number }, game: GameState, side: 'p1' | 'p2'): number {
  const derived = e.perOwnDeadCompanions
    ? e.perOwnDeadCompanions * game[side].dead.filter(c => c.type === 'Companion').length
    : 0;
  return (e.amount ?? 0) + derived;
}

/** Static `buff` effects projected by a source permanent: its own card's static
 *  clauses plus those of its equipped items (e.g. a Banner trinket's team aura).
 *
 *  CONDITIONAL STATICS (Arc C, 2026-08-23): a static clause may carry `if`, and the
 *  gate is evaluated HERE, on every read. That is the whole of "continuous while-state"
 *  -- The Long Green Silence's +2 is not stamped anywhere, so an opponent equipping Gear
 *  drops it and Rust and Root destroying that Gear returns it, with no event to listen
 *  for and nothing to clean up. Swept 2026-08-23: ZERO static clauses across all four
 *  decks carried `if` before this arc, so every pre-existing aura reads byte-identically.
 *
 *  `srcSide` is the SOURCE's controller -- the side the condition is asked about. For
 *  the encounter-wide `untamed` kind it makes no difference; for a controller-scoped
 *  kind (controlsType/controlsCount) the projecting permanent's own controller is the
 *  only defensible reading. */
function staticBuffsOf(src: BoardEntity, game: GameState, srcSide: 'p1' | 'p2'): import('../types/effects').Effect[] {
  const lists = [effectsOf(src.name)];
  const lo = src.loadout;
  if (lo) for (const it of [lo.weapon, ...lo.gear]) if (it) lists.push(effectsOf(it.name));
  const out: import('../types/effects').Effect[] = [];
  for (const effs of lists) {
    if (!effs) continue;
    for (const ce of effs) {
      if (ce.trigger !== 'static') continue;
      if (ce.if && !conditionMet(game, srcSide, ce.if)) continue;
      for (const e of ce.effects) if (e.op === 'buff') out.push(e);
    }
  }
  return out;
}

/** +stat from static-aura permanents you control (e.g. "your companions have +1
 *  attack", "your Warrior companions have +1 attack while in the front line"). */
function staticAuraStat(ent: BoardEntity, game: GameState, stat: 'atk' | 'hp'): number {
  const side = controllerOf(game, ent.id);
  if (!side) return 0;
  const isCompanion = ent.kind === 'companion';
  const slot = (Object.entries(game[side].board).find(([, e]) => e?.id === ent.id) ?? [])[0] as string | undefined;
  const entLine = slot ? (slot[0] === 'f' ? 'front' : 'back') : null;
  let sum = 0;
  for (const src of Object.values(game[side].board)) {
    if (!src) continue;
    for (const e of staticBuffsOf(src, game, side)) {
      if (e.op !== 'buff' || e.stat !== stat) continue;
      // Arc C (2026-08-23): scope 'self' -- "UNTAMED: THIS character gets +1 attack"
      // (Bristlemane Boar, Ashfen Lynx). The source loop already visits `ent` itself,
      // so a self-scoped static needs no separate pass: it is the ordinary aura scan
      // with the source-is-recipient case admitted. Same derive-on-read liveness as
      // every other static -- nothing stamped, nothing to strip.
      const scopeHit = e.scope === 'ownParty' || (e.scope === 'ownCompanions' && isCompanion)
        || (e.scope === 'self' && src.id === ent.id);
      if (!scopeHit) continue;
      if (e.where?.line && e.where.line !== entLine) continue;
      if (e.where?.cls && e.where.cls !== ent.cls) continue;
      // Arc B (2026-08-19): "Beasts you control get +1 attack". Set membership over
      // authored tokens. This scan re-derives from the board on EVERY read, so a Beast
      // entering after the aura is already in play is covered, and the aura dies with
      // its source — no stamping, nothing to clean up.
      if (e.where?.subtype && !hasSubtype(ent, e.where.subtype)) continue;
      sum += buffAmount(e, game, side); // Requiem Arc C: flat + derived (census) amounts
    }
  }
  // Hostile auras (Arc B, 2026-07-23 — Pale Confessor): the OPPONENT's static buff
  // clauses with scope 'allEnemyCompanions' hit this companion. where.line is the
  // AFFECTED entity's own line, read live — moving out of the line sheds the
  // debuff, moving back regains it, and the aura dies with its source (this scan
  // re-derives from the board every read; nothing is stamped).
  if (isCompanion) {
    const opp: 'p1' | 'p2' = side === 'p1' ? 'p2' : 'p1';
    for (const src of Object.values(game[opp].board)) {
      if (!src) continue;
      for (const e of staticBuffsOf(src, game, opp)) {
        if (e.op !== 'buff' || e.stat !== stat || e.scope !== 'allEnemyCompanions') continue;
        if (e.where?.line && e.where.line !== entLine) continue;
        if (e.where?.cls && e.where.cls !== ent.cls) continue;
        sum += buffAmount(e, game, opp); // clause controller = the aura's side
      }
    }
  }
  return sum;
}

/** Is a buff entry LIVE right now? (Arc B, 2026-07-23.) Shipped entries — no
 *  window, no pending flag — are always live. A pendingUntilTurnOf entry is dormant
 *  until its boundary clears the flag; an activeDuring entry applies only while
 *  that player is active (Doubt's "during its controller's next turn"). */
export function buffActive(b: ActiveBuff, game: GameState): boolean {
  if (b.pendingUntilTurnOf) return false;
  return !b.activeDuring || game.activePlayer === b.activeDuring;
}

/** Sum of temporary +stat buffs on an entity (Action-card buffs etc.). */
function buffStat(ent: BoardEntity, stat: 'atk' | 'hp', game: GameState): number {
  return ent.buffs?.reduce((s, b) => s + (stat === 'atk' && buffActive(b, game) ? (b.atk ?? 0) : 0), 0) ?? 0;
}

/** Combined +stat from items + static auras (no base, no temp). */
function itemAndAuraStat(ent: BoardEntity, game: GameState, stat: 'atk' | 'hp'): number {
  let sum = 0;
  const lo = ent.loadout;
  if (lo) {
    if (lo.weapon) sum += selfItemStat(lo.weapon, stat, ent, game);
    for (const g of lo.gear) if (g) sum += selfItemStat(g, stat, ent, game);
  }
  return sum + staticAuraStat(ent, game, stat);
}

/**
 * The attack value used for all damage: printed base + equipped item bonuses +
 * static auras you control + temporary buffs.
 */
export function effectiveAttack(ent: BoardEntity, game: GameState): number {
  // SUM-THEN-CLAMP IS CANON (owner-ruled 2026-07-23; GRU §Core Mechanics, Attack
  // Modifiers): modifiers accumulate on the raw value — which may go negative —
  // and every READ of attack is max(0, sum). A raw −1 given +1 later reads 0.
  // Rationale: order-independence (paper tallies modifiers, clamps once at read).
  return Math.max(0, (ent.atk ?? 0) + itemAndAuraStat(ent, game, 'atk') + buffStat(ent, 'atk', game));
}

/**
 * The max HP used for healing caps + display: printed maxHp + equipped item +HP +
 * static aura +HP. (Per rules, HP bonuses only come as continuous statics; there
 * are no temporary +HP buffs.)
 */
export function effectiveMaxHp(ent: BoardEntity, game: GameState): number {
  return Math.max(1, ent.maxHp + itemAndAuraStat(ent, game, 'hp'));
}

/** Combat keywords an equipped item grants to its bearer (rules: "Equipped
 *  character has CLEAVE/RANGED/…"). Excludes item-bookkeeping keywords like
 *  Armor X and the equip-variant Kit-Master. Poison added Arc D (2026-07-23,
 *  Venom-Slicked Dagger — the combat hook already reads effectiveKeywords, so
 *  the whitelist was the only blocker). */
const ITEM_GRANTED_KEYWORDS = new Set(['Cleave', 'Ranged', 'Hit & Run', 'Guardian', 'Evasive', 'Reckless', 'Zealous', 'Acrobatics', 'Poison',
  // Haunt added Requiem Arc C (2026-08-25, Crown of the Unquiet King) — the death-time
  // check reads effectiveKeywords on the PRE-removal entity, so the grant is visible
  // while the Crown is still equipped; the Memory counter does all once-tracking.
  'Haunt']);

/** Whitelist membership incl. the ONE parameterized form (Arc D, 2026-07-23):
 *  "[NAME]'s Bane" cannot live in an exact-match set — the prefix allowance
 *  passes the FULL string through, so parseBanes keeps the prey name
 *  (Wolfsbane Knife's "Druid's Bane" reaches isBaneTarget intact). */
const isItemGrantedKeyword = (k: string) => ITEM_GRANTED_KEYWORDS.has(k) || /'s Bane$/.test(k);

/** Is this companion under an opposing keyword-suppression aura (Binding Sigil)? */
function isKeywordSuppressed(ent: BoardEntity, game: GameState): boolean {
  if (ent.kind !== 'companion') return false;
  const side = controllerOf(game, ent.id);
  if (!side) return false;
  const opp: 'p1' | 'p2' = side === 'p1' ? 'p2' : 'p1';
  const slot = (Object.entries(game[side].board).find(([, e]) => e?.id === ent.id) ?? [])[0] as string | undefined;
  const entLine = slot ? (slot[0] === 'f' ? 'front' : 'back') : null;
  for (const src of Object.values(game[opp].board)) {
    if (!src) continue;
    for (const ce of effectsOf(src.name) ?? []) {
      if (ce.trigger !== 'static') continue;
      for (const e of ce.effects) {
        if (e.op !== 'suppressKeywords') continue;
        if (e.scope !== 'allEnemyCompanions') continue;     // affects the source's opponents
        if (e.where?.line && e.where.line !== entLine) continue;
        return true;
      }
    }
  }
  return false;
}

/**
 * Lines (front/back) a player's `lineWard` Fortifications protect: opposing
 * companions cannot attack the controller's characters on the line OPPOSITE the
 * ward. A Wall on the Front Line shields the Back Line, and vice-versa.
 */
export function wardedLines(board: PlayerState['board']): Set<'front' | 'back'> {
  const out = new Set<'front' | 'back'>();
  for (const [slot, ent] of Object.entries(board)) {
    if (!ent || ent.kind !== 'construct') continue;
    const hasWard = (effectsOf(ent.name) ?? []).some(ce => ce.trigger === 'static' && ce.effects.some(e => e.op === 'lineWard'));
    if (!hasWard) continue;
    out.add(slot[0] === 'f' ? 'back' : 'front'); // protects the opposite line
  }
  return out;
}

/** Keywords granted to `ent` by friendly static `grantKeywords` auras (Bastion Wall:
 *  "Your front-line companions have GUARDIAN"). Scope covers own companions/party,
 *  optionally line-filtered by the AFFECTED entity's position. */
function auraGrantedKeywords(ent: BoardEntity, game: GameState): string[] {
  if (ent.kind === 'construct') return [];
  const side = controllerOf(game, ent.id);
  if (!side) return [];
  const slot = (Object.entries(game[side].board).find(([, e]) => e?.id === ent.id) ?? [])[0] as string | undefined;
  const entLine = slot ? (slot[0] === 'f' ? 'front' : 'back') : null;
  const out: string[] = [];
  for (const src of Object.values(game[side].board)) {
    if (!src) continue;
    for (const ce of effectsOf(src.name) ?? []) {
      if (ce.trigger !== 'static') continue;
      // Arc C (2026-08-23): the CONDITIONAL keyword grant -- "UNTAMED: this character
      // gains Hit & Run" (Mistfur Fox) / "gains Guardian" (Stonefern Wyrm). Same
      // derive-on-read gate as the stat auras: the grant is not a stamped buff entry,
      // so it appears and disappears with the encounter, with no toggle to clean up.
      if (ce.if && !conditionMet(game, side, ce.if)) continue;
      for (const e of ce.effects) {
        if (e.op !== 'grantKeywords') continue;
        // scope 'self' -- the source IS the recipient (the aura loop already visits it).
        if (e.scope === 'self') { if (src.id !== ent.id) continue; }
        else {
          if (e.scope === 'ownCompanions' && ent.kind !== 'companion') continue;
          if (e.scope !== 'ownCompanions' && e.scope !== 'ownParty') continue;
        }
        if (e.where?.line && e.where.line !== entLine) continue;
        out.push(...e.keywords);
      }
    }
  }
  return out;
}

/** Keywords currently in effect: printed + granted by buffs + granted by items +
 *  granted by friendly static auras, unless suppressed by an opposing aura (then none). */
export function effectiveKeywords(ent: BoardEntity, game: GameState): string[] {
  if (isKeywordSuppressed(ent, game)) return [];
  const set = new Set(ent.keywords);
  if (ent.buffs) for (const b of ent.buffs) if (buffActive(b, game)) (b.grant ?? []).forEach(k => set.add(k));
  const lo = ent.loadout;
  if (lo) {
    for (const it of [lo.weapon, ...lo.gear]) {
      if (!it) continue;
      const card = CATALOG.find(c => c.name === it.name);
      card?.keywords.forEach(k => { if (isItemGrantedKeyword(k)) set.add(k); });
    }
  }
  auraGrantedKeywords(ent, game).forEach(k => set.add(k));
  return [...set];
}

/** Watchtower — "Your back-line companions may attack as if they had Ranged": a
 *  static permission for ATTACK ELIGIBILITY only. Deliberately NOT a Ranged grant —
 *  cards do what they say, and Watchtower's text grants attack permission, not the
 *  keyword itself (textual fidelity). RATIONALE CORRECTED 2026-07-16: the ruling
 *  stands, but the old comment justified it via a defender-Ranged targetability
 *  downside — that targeting clause was a documentation error removed on this
 *  date (canon RANGED is offensive only; a defender's keywords never affect its
 *  targetability). Eligibility-only remains correct on textual grounds alone. */
export function hasBackLineAttackAura(game: GameState, side: 'p1' | 'p2'): boolean {
  return Object.values(game[side].board).some(src => !!src
    && (effectsOf(src.name) ?? []).some(ce => ce.trigger === 'static'
      && ce.effects.some(e => e.op === 'backLineAttack')));
}

// ─── Attack targeting: the single shared gate (bugfix, owner-reported 2026-07-20) ──
// CommandZone shipped (initial commit) with its OWN copies of attack-position
// eligibility and target legality; the store's rules then evolved (Watchtower
// 2026-07-08, Guardian legality 2026-07-15, Ranged excision 2026-07-16) and the
// copies did not — a Watchtower-granted back-line attacker armed a targeting
// prompt with ZERO highlights. These helpers are now the ONE source of truth:
// beginAttack / resolveAttack and the UI highlight computation all consult them,
// so the prompt and the reducer cannot disagree (ab8a5b0 single-gate discipline).

/** Position eligibility to INITIATE an attack: Front Line, Ranged (canon:
 *  "This character can attack from the Back Line"), or a Watchtower-style aura
 *  covering the controller's back-line COMPANIONS. Uses effectiveKeywords —
 *  item-granted Ranged counts, suppressed Ranged doesn't. */
export function canAttackFromPosition(game: GameState, ent: BoardEntity, controller: 'p1' | 'p2', slot: SlotId): boolean {
  return isFront(slot) || effectiveKeywords(ent, game).includes('Ranged')
    || (ent.kind === 'companion' && hasBackLineAttackAura(game, controller));
}

/** Front-Line-priority legality of ONE target id for `attacker` (corrected rule
 *  2026-07-16): legal iff the target stands in the front line, the front line
 *  holds no characters, or the attacker has Evasive — the defender's keywords
 *  play no role in its targetability. An id not on the opposing board passes
 *  through (outside this rule's scope), matching the gate's prior behavior. */
export function isLegalAttackTarget(game: GameState, attacker: BoardEntity, attackerSide: 'p1' | 'p2', targetId: string): boolean {
  const oppBoard = game[attackerSide === 'p1' ? 'p2' : 'p1'].board;
  const entries = Object.entries(oppBoard) as [SlotId, BoardEntity | undefined][];
  const sl = entries.find(([, e]) => e?.id === targetId)?.[0];
  if (!sl) return true;
  if (isFront(sl)) return true;
  const frontLineOccupied = entries.some(([s, e]) => e && e.kind !== 'construct' && isFront(s));
  return !frontLineOccupied || effectiveKeywords(attacker, game).includes('Evasive');
}

/** Ready opposing Guardians that BIND `attacker` — canon GUARDIAN (quoted
 *  verbatim): "While this character is ready (not exhausted) and a legal
 *  target, opponents must attack it before any other character." Guardian
 *  applies WITHIN the legal set (05b31af). */
export function bindingGuardianIds(game: GameState, attacker: BoardEntity, attackerSide: 'p1' | 'p2'): string[] {
  const oppBoard = game[attackerSide === 'p1' ? 'p2' : 'p1'].board;
  return (Object.values(oppBoard) as (BoardEntity | undefined)[])
    .filter((e): e is BoardEntity => !!e && !e.exhausted && e.kind !== 'construct'
      && effectiveKeywords(e, game).includes('Guardian')
      && isLegalAttackTarget(game, attacker, attackerSide, e.id))
    .map(e => e.id);
}

/** The COMPLETE legal-target set for `attacker` right now. Characters only —
 *  canon (GRU §Targeting Rules, verbatim): "Constructs cannot be attacked and
 *  do not satisfy or interfere with Front Line priority." Composes the same
 *  primitives resolveAttack refuses with: Front-Line-priority legality,
 *  Guardian binding within the legal set, and the Fortification ward filter
 *  (companion attackers only). The UI highlights exactly this set. */
export function legalAttackTargetIds(game: GameState, attacker: BoardEntity, attackerSide: 'p1' | 'p2'): Set<string> {
  const oppBoard = game[attackerSide === 'p1' ? 'p2' : 'p1'].board;
  const binding = bindingGuardianIds(game, attacker, attackerSide);
  const warded = attacker.kind === 'companion' ? wardedLines(oppBoard) : new Set<'front' | 'back'>();
  const ids = new Set<string>();
  for (const [slot, e] of Object.entries(oppBoard) as [SlotId, BoardEntity | undefined][]) {
    if (!e || e.kind === 'construct') continue;
    if (!isLegalAttackTarget(game, attacker, attackerSide, e.id)) continue;
    if (binding.length > 0 && !binding.includes(e.id)) continue;
    if (warded.has(isFront(slot) ? 'front' : 'back')) continue;
    ids.add(e.id);
  }
  return ids;
}

// ─── Standing-restriction auras (arc 3, owner-ratified 2026-07-15) ─────────────
// "Cannot" beats "can" (R1): the legality gates call these AFTER every permission
// (Ranged, Watchtower coverage, Zealous, …), so a restriction always has the final
// word — a structural property of the gate order, not a per-card special case.
// Aura-style detection at check time from the OPPOSING side's in-play statics
// (the preventionEffectsFor / auraGrantedKeywords discipline — no cached state, so
// the restriction lives and dies with its source, R4).

/** The opposing static aura restricting `ent` (a companion in `slot`, controlled by
 *  `controller`) from ATTACKING right now — returns the source card's name for the
 *  player-facing reason, or null when unrestricted. */
export function attackRestrictedBy(game: GameState, ent: BoardEntity, controller: 'p1' | 'p2', slot: SlotId): string | null {
  if (ent.kind !== 'companion') return null; // engine-supported scope: opposing COMPANIONS
  // Arc B (Doubt): a LIVE cannotAttack modifier refuses by its source's name — this
  // is the single attacker-side gate, so beginAttack, resolveAttack, and the
  // LoadoutPanel button all inherit it. buffActive keeps a dormant ("controller's
  // NEXT turn", cast mid-turn) or off-window entry inert.
  // RETURN VALUE (labeled 2026-07-23): the full display reason incl. its kind —
  // "<source> (cannot attack)" for modifiers, "<source> (opposing aura)" for
  // restriction auras — so consumers stop hardcoding the aura suffix (the Arc B
  // cosmetic mislabel: Doubt is a modifier, not an aura).
  const ca = ent.buffs?.find(b => b.modifiers?.includes('cannotAttack') && buffActive(b, game));
  if (ca) return `${ca.source ?? 'an effect'} (cannot attack)`;
  const opp: 'p1' | 'p2' = controller === 'p1' ? 'p2' : 'p1';
  for (const src of Object.values(game[opp].board)) {
    if (!src) continue;
    for (const ce of effectsOf(src.name) ?? []) {
      if (ce.trigger !== 'static') continue;
      for (const e of ce.effects) {
        if (e.op !== 'restrictAttack') continue;
        if (e.where?.line && (e.where.line === 'front') !== isFront(slot)) continue;
        return `${src.name} (opposing aura)`;
      }
    }
  }
  // (The Arc H 'attackToll' pay-to-break branch lived here for part of 2026-08-04 —
  // REMOVED same session by the owner's rewording 2026-08-11 brief turn: The Final
  // Word is now a TRIGGERED mandatory sacrifice in the declaration window
  // ('oppCompanionAttacks' + forcedSacrifice), not a conditional restriction. An
  // attack under it is always legal to declare; the cost is owed after declaring.)
  return null;
}

/** The opposing static aura restricting `ent` from MOVING from `fromSlot` to
 *  `toSlot` — returns the source card's name, or null. Only movement BETWEEN the
 *  front and back lines can be restricted (R4: lateral within-line repositioning is
 *  not "between" lines; entering the encounter is not movement and never consults
 *  this). Covers ALL movement forms — chosen moves and effect-driven repositioning
 *  alike (R3): every mover-execution path calls this. */
export function moveRestrictedBy(game: GameState, ent: BoardEntity, controller: 'p1' | 'p2', fromSlot: SlotId, toSlot: SlotId): string | null {
  if (ent.kind !== 'companion') return null; // engine-supported scope: opposing COMPANIONS
  if (isFront(fromSlot) === isFront(toSlot)) return null; // lateral — not "between" lines
  const opp: 'p1' | 'p2' = controller === 'p1' ? 'p2' : 'p1';
  for (const src of Object.values(game[opp].board)) {
    if (!src) continue;
    for (const ce of effectsOf(src.name) ?? []) {
      if (ce.trigger !== 'static') continue;
      for (const e of ce.effects) {
        if (e.op === 'restrictMove' && e.between === 'lines') return src.name;
      }
    }
  }
  return null;
}

/** Whether a flag modifier (e.g. 'hpFloor1') is currently active on an entity. */
export function hasModifier(ent: BoardEntity, m: Modifier, game?: GameState): boolean {
  // Window gate (Arc B): entries with a dormancy/window field count only when
  // `game` is supplied and says they are live. Without `game`, windowed entries
  // are conservatively SKIPPED (every shipped entry is window-less, so legacy
  // callers are unchanged either way).
  return !!ent.buffs?.some(b => b.modifiers?.includes(m)
    && (b.pendingUntilTurnOf || b.activeDuring ? !!game && buffActive(b, game) : true));
}

export function parseEnterTrigger(keywords: string[]): EnterTrigger | null {
  for (const kw of keywords) {
    const m = /^(Reinforce|Dismantle)\s+(\d+)$/.exec(kw);
    if (m) return { kind: m[1].toLowerCase() as EnterTriggerKind, n: parseInt(m[2], 10) };
  }
  return null;
}

/**
 * Bane — printed as "X's Bane" (Goblin's Bane, Undead's Bane…): this character
 * deals double damage to Companions of the named subtype or class. Parsed from
 * the keyword string, like Reinforce/Dismantle, so card data stays declarative.
 * Returns every named prey (a character could carry more than one Bane).
 */
export function parseBanes(keywords: string[]): string[] {
  const out: string[] = [];
  for (const kw of keywords) {
    const m = /^(.+)'s Bane$/.exec(kw);
    if (m) out.push(m[1]);
  }
  return out;
}

/** Whether an attack carrying these Bane subjects doubles against this defender.
 *  Companions only (per the Master List); matches subtype OR class. */
export function isBaneTarget(banes: string[], defender: BoardEntity): boolean {
  if (defender.kind !== 'companion') return false;
  // Arc B (owner ruling 2026-08-20): match the type line by SET MEMBERSHIP, not by
  // whole-string equality. Before this, "Crow's Bane" missed a `Beast Crow` entirely —
  // latent since the 2026-08-18 Beast re-cut, and invisible only because both shipped
  // Bane carriers key to a CLASS. Canon reads "Companions whose subtype or class is
  // [NAME]", and with modifiers stacking a Beast Crow IS a Crow.
  return banes.some(b => hasSubtype(defender, b) || b === defender.cls);
}

/**
 * Animate Magic — printed "Animate Magic X": when this enters, a Magical
 * (Incantation) Construct you control becomes an X/X Manifest companion.
 * Parsed from the keyword string like Reinforce/Dismantle; returns X, or null
 * when the keyword is absent (or printed without its parameter).
 */
export function parseAnimateMagic(keywords: string[]): number | null {
  for (const kw of keywords) {
    const m = /^Animate Magic\s+(\d+)$/.exec(kw);
    if (m) return parseInt(m[1], 10);
  }
  return null;
}

/**
 * Armor X on a COMPANION (the companion variant, canon re-cut 2026-08-18: "This
 * companion enters the encounter with X armor counters"). Parsed from the keyword
 * string like Reinforce/Dismantle/Animate Magic, so card data stays declarative.
 * Returns X, or null when the keyword is absent or printed without its parameter.
 *
 * Items do NOT come through here: an equipped piece carries its own counters and
 * derives X in equipOnto (lifecycle.ts), from printed text.
 */
export function parseArmorKeyword(keywords: string[]): number | null {
  for (const kw of keywords) {
    const m = /^Armor\s+(\d+)$/.exec(kw);
    if (m) return parseInt(m[1], 10);
  }
  return null;
}

/**
 * ENTOMB N (Requiem Arc A, 2026-08-25): "When this enters the encounter, put the top
 * N cards of your deck into your Dead Zone." Parsed from the keyword string like
 * Reinforce/Dismantle/Animate Magic/Armor, so card data stays declarative. Returns N,
 * or null when the keyword is absent (or printed without its parameter).
 */
export function parseEntomb(keywords: string[]): number | null {
  for (const kw of keywords) {
    const m = /^Entomb\s+(\d+)$/.exec(kw);
    if (m) return parseInt(m[1], 10);
  }
  return null;
}

// (Paranoia needs no parser: the canonical keyword is bare — see docs/Master_Keyword_List.md.
//  It is not an on-enter trigger of the printed card at all; placeCard checks the OPPONENT's
//  board for permanents whose effectiveKeywords include 'Paranoia' when a Companion is played.)

/** Status marking a character that holds Poison counters (`poison` > 0). */
export const POISONED_STATUS = 'Poisoned';

/**
 * Poison — a character damaged by a Poison attacker is exhausted and gains a
 * Poison counter (one per damaging hit; they stack). It does NOT ready at its
 * controller's Ready phase: the start-of-turn Poison check (PoisonModal →
 * resolvePoison) either cleanses it — counters removed, readied — or keeps it
 * exhausted and damages the controller 1 per counter. This is the entity patch
 * for one damaging hit.
 */
export function poisonHitPatch(ent: BoardEntity): Partial<BoardEntity> {
  return {
    poison: (ent.poison ?? 0) + 1,
    statuses: ent.statuses.includes(POISONED_STATUS) ? ent.statuses : [...ent.statuses, POISONED_STATUS],
    tapped: 'major',
    exhausted: true,
  };
}

// ─── Subtype matching (Arc B, owner-ratified 2026-08-20) ──────────────────────
/**
 * The structured type-line tokens for a board entity.
 *
 * Read from the entity's CARD, where they are authored — deliberately NOT stored on
 * BoardEntity: an always-present new key on every entity would re-hash every recorded
 * snapshot, the exact trap that cost fixtures t8/t9 when `inspired` was written
 * unconditionally (2026-08-19).
 *
 * When a type-changing effect has rewritten the entity's live subtype (Animate Magic
 * stamps 'Manifest'), the LIVE value wins and stands alone — it is a single token, so
 * nothing is parsed here either.
 */
export function subtypesOf(ent: BoardEntity): readonly string[] {
  const card = CATALOG.find(c => c.name === ent.name);
  if (card && card.subtype === ent.subtype) return SUBTYPES_BY_NAME.get(ent.name) ?? [];
  // Name not in the catalog (a synthetic test seed), or a type-changing effect rewrote
  // the live subtype (Animate Magic stamps 'Manifest'): the live value stands alone. It
  // is a single token, so nothing is parsed here either. Documented consequence: tests
  // seed REAL card names, which exercises the authored data end to end.
  return ent.subtype ? [ent.subtype] : [];
}

/**
 * Does this entity's type line carry `want`?
 *
 * SET MEMBERSHIP over authored tokens — never a substring test, never derived from the
 * organism. Canon (owner, 2026-08-18): Beast is PRINTED. A griffin is a Beast because
 * its type line says so; an Angel never is; "Beast" inside a NAME means nothing. Case
 * matters as authored, matching every other subtype comparison in the engine.
 */
export function hasSubtype(ent: BoardEntity, want: string): boolean {
  return subtypesOf(ent).includes(want);
}

/** Same test against a CARD (Dead Zone recovery, hand/pool queries). */
export function cardHasSubtype(card: Card, want: string): boolean {
  return authoredSubtypesOf(card).includes(want);
}

/** Characters (not constructs) can hold items and be Kit-Master endpoints. */
export function isCharacter(ent: BoardEntity): boolean {
  return ent.kind === 'companion' || ent.kind === 'pc';
}

/**
 * A character's lead item: weapon first, else the first occupied gear slot.
 * Used where a single item is taken without a choice (e.g. Disarming Blow's
 * sacrifice). Kit-Master uses {@link allItemsOf} so the player picks when 2+.
 */
export function firstItemOf(ent: BoardEntity): { item: EquippedItem; isWeapon: boolean } | null {
  const lo = ent.loadout;
  if (!lo) return null;
  if (lo.weapon) return { item: lo.weapon, isWeapon: true };
  const g = lo.gear.find((x): x is EquippedItem => !!x);
  return g ? { item: g, isWeapon: false } : null;
}

/** Every equipped item on a character (weapon first, then occupied gear slots),
 *  deduplicated by id so a `heavy` item — stored in both gear slots — appears once.
 *  Drives the Kit-Master player-choice picker when a source holds 2+ items. */
export function allItemsOf(ent: BoardEntity): { item: EquippedItem; isWeapon: boolean }[] {
  const lo = ent.loadout;
  if (!lo) return [];
  const out: { item: EquippedItem; isWeapon: boolean }[] = [];
  const seen = new Set<string>();
  if (lo.weapon) { out.push({ item: lo.weapon, isWeapon: true }); seen.add(lo.weapon.id); }
  for (const g of lo.gear) if (g && !seen.has(g.id)) { out.push({ item: g, isWeapon: false }); seen.add(g.id); }
  return out;
}

/** A character carries one weapon and up to two gear (a `heavy` item takes both
 *  gear slots). These mirror the placement rules in `equipOnto`. */
export const GEAR_CAP = 2;
export function gearFreeSlots(ent: BoardEntity): number {
  const gear = ent.loadout?.gear ?? [];
  const occ = gear.filter((g): g is EquippedItem => !!g).length;
  return Math.max(0, GEAR_CAP - occ);
}
/** Can `ent` receive an item of the given kind without exceeding its slot capacity? */
export function canHoldItem(ent: BoardEntity, isWeapon: boolean, heavy: boolean): boolean {
  if (isWeapon) return !ent.loadout?.weapon;        // one weapon slot, no swap on transfer
  return gearFreeSlots(ent) >= (heavy ? 2 : 1);
}

// ─── Action economy ───────────────────────────────────────────────────────────
// The cost a card charges when played from hand. The decks author the Minor/Major
// flag in `actionPM` (`actionSub` — same domain plus 'Special' — takes precedence if
// ever set; it is empty on every current card). Unauthored cards default to 'Major' —
// the canonical category for spells and combat maneuvers.
export type ActionCost = 'Minor' | 'Major' | 'Special';
export function actionTypeOf(card: Card): ActionCost {
  const s = card.actionSub || card.actionPM;
  if (s === 'Minor' || s === 'Major' || s === 'Special') return s;
  return 'Major';
}

/** True if a character is equipped with a Two-Handed weapon (blocks Magic Actions). */
export function hasTwoHanded(ent: BoardEntity): boolean {
  return ent.loadout?.weapon?.hands === 2;
}

/**
 * THE one "current Willpower" (owner ruling 2026-07-04, extended 2026-08-18 for
 * Inspire): the Class-Zone card count (player.willpower — face-down cards still count;
 * Special Actions don't lower it) minus 1 while Dismayed, plus 1 while Inspired,
 * floored at 0. EVERY Willpower reader goes through this accessor — the play-from-hand
 * level gate, the Poison check, the fleeing check, and card conditions
 * (willpowerAtLeast). Never read player.willpower raw in a check; that field is the
 * base stat, not the current value.
 *
 * Both modifiers are added HERE, at the one read site, rather than as separate read
 * paths — which is what makes the owner's netting ruling fall out for free: a player
 * who is both Dismayed and Inspired reads their printed Class-Zone count. Neither
 * state stacks (they are booleans, not tallies).
 *
 * A consequence the owner ruled intended: Dismay pressure alone can push companions
 * over the fleeing threshold. The symmetric consequence on the Inspire side —
 * Inspire can KEEP a companion from fleeing — is flagged for ratification in
 * Game_Rules_Updated §Companion Fleeing (2026-08-18).
 */
export function currentWillpower(player: PlayerState): number {
  return Math.max(0, player.willpower - (player.dismayed ? 1 : 0) + (player.inspired ? 1 : 0));
}

/**
 * Whether a card's required classes are present in the player's Class Zone. An
 * empty class slot imposes no requirement (the generic/cross-class pool). Dual-class
 * cards require BOTH classes to be present.
 */
export function classInZone(player: PlayerState, card: Card): boolean {
  const classes = new Set(player.classZone.map(c => c.cls));
  if (card.class1 && !classes.has(card.class1)) return false;
  if (card.class2 && !classes.has(card.class2)) return false;
  return true;
}

/**
 * The single action-economy gate for playing an Action card from hand, shared by
 * the store (playAction) and the UI (HandFan / LoadoutPanel) so they never disagree.
 * `ent` is the activating character whose budget is spent.
 */
/**
 * Gate for a SPECIAL ACTION play — placing a Companion/Construct from hand (Rules
 * Note 2026-07-15: Special Actions are part of the Player Character's atomic
 * activation; §24 atomicity is policed across characters, not within the PC's own
 * activation). Returns the PC's entity id (the acting character — callers apply
 * the activation patch with it, which also seals a companion mid-activation) plus
 * a refusal reason when the PC's activation is already sealed. Shared by the store
 * reducers AND the hand UI so the two can never disagree. Special-cost ACTION
 * cards need no extra wiring: they route through canPlayActionCard with the PC as
 * actor (Specials are PC-only) and playAction applies the activation patch.
 */
/**
 * The single legality gate for a MINOR ACTION (owner-ratified 2026-07-15 —
 * §24 "During activation, in order" is STRICT): a character that has taken its
 * Major (or is otherwise at 90°/exhausted) has no 45° state left to enter —
 * rotation only advances, so a Minor after the Major is untrackable and illegal.
 * Shared by every Minor-cost path (equip, Minor Action cards, Minor activated
 * abilities) so no reducer can disagree. Returns the refusal reason or null.
 */
export function minorActionReason(ent: BoardEntity): string | null {
  if (ent.acts.major || ent.tapped === 'major' || ent.exhausted) {
    return 'Already fully exhausted — Minor Actions must come before the Major';
  }
  if (ent.acts.minor) return 'Minor action already used';
  return null;
}

export function specialActionActor(game: GameState, lp: 'p1' | 'p2'): { pcId: string | null; reason?: string } {
  const pc = (Object.values(game[lp].board) as (BoardEntity | undefined)[]).find(e => e?.kind === 'pc');
  if (!pc) return { pcId: null }; // no PC on the board (setup edges) — nothing to seal
  if (game.finishedActors.includes(pc.id)) return { pcId: pc.id, reason: 'Activation already finished' };
  return { pcId: pc.id };
}

export function canPlayActionCard(
  game: GameState,
  lp: 'p1' | 'p2',
  ent: BoardEntity,
  card: Card,
): { ok: boolean; reason?: string } {
  if (!isCharacter(ent)) return { ok: false, reason: 'Only a character can play an action' };

  // Atomic activation: a character whose activation is sealed cannot act again.
  if (game.finishedActors.includes(ent.id)) return { ok: false, reason: 'Activation already finished' };

  // Class requirement (always applies).
  if (!classInZone(game[lp], card)) {
    const need = card.class2 ? `${card.class1} & ${card.class2}` : card.class1;
    return { ok: false, reason: `Needs ${need} in Class Zone` };
  }
  // Willpower requirement: must have Willpower ≥ the card's Level to play it.
  const wp = currentWillpower(game[lp]);
  if (wp < card.level) return { ok: false, reason: `Willpower ${wp} < level ${card.level}` };
  // Two-Handed weapon blocks Magic Actions (Major or Special).
  if (card.subtype === 'Magic' && hasTwoHanded(ent)) {
    return { ok: false, reason: '2H weapon blocks Magic Actions' };
  }

  const cost = actionTypeOf(card);
  if (cost === 'Special') {
    if (ent.kind !== 'pc') return { ok: false, reason: 'Special Actions are Player Character only' };
    if (!game[lp].classZone.some(c => !c.faceDown)) {
      return { ok: false, reason: 'No face-up Class Zone card to spend' };
    }
    return { ok: true };
  }
  if (cost === 'Minor') {
    const reason = minorActionReason(ent); // strict §24 order (2026-07-15): no Minor after the Major
    if (reason) return { ok: false, reason };
    return { ok: true };
  }
  // Major (default): consumes the character's Major; needs them ready & settled in.
  const isExhausted = ent.tapped === 'major' || ent.exhausted;
  if (ent.fresh) return { ok: false, reason: 'No Major Actions on its entry turn' };
  if (ent.acts.major) return { ok: false, reason: 'Major action already used' };
  if (isExhausted) return { ok: false, reason: 'Exhausted' };
  return { ok: true };
}
