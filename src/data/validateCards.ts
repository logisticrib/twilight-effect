/**
 * Deck-data validator — the data contract for card JSONs, and the MINT-GATE for the
 * card-generation pipeline: a PURE function of (candidate cards, existing card names,
 * keyword contract). Nothing here imports the engine, the store, or the shipped
 * catalog — previously minted names arrive as a PARAMETER (duplicate names are banned;
 * duplicate mechanics are fine). Returns human-readable problems; empty = mintable.
 *
 * HARD BANS enforced here (absolute owner rulings — no exceptions, so they live in
 * the gate, not just in tests that audit the current decks):
 *  - no effect may increase max HP (max HP is fixed; only healing exists);
 *  - no card may reference Initiative in keywords, text, or effects.
 * Softer design constraints (draw limits, mill, token caps…) are generation POLICY,
 * deliberately NOT validator rules.
 *
 * The runtime union mirrors below are kept honest in BOTH directions:
 *  - `satisfies readonly X[]` proves every listed entry is a real union member;
 *  - the exported `AssertNever` aliases prove every union member is listed — this
 *    file FAILS TO COMPILE when types/effects.ts gains a member it doesn't know.
 */
import type { Card } from '../types/card';
import type { Trigger, TargetSpec, Effect, Condition, Cost, Modifier, CardEffect } from '../types/effects';
import { KEYWORDS } from './keywordRegistry';
import { KEYWORD_DEFS } from './keywords';

type AssertNever<T extends never> = T;

const TRIGGERS = [
  'onPlay', 'onEnter', 'equipped', 'static', 'onAttack', 'onDealDamage', 'onDamaged',
  // 'onDeath' RETIRED 2026-08-25 (never had a resolution path) — author on 'onDestroy'.
  'onKill', 'onDestroy', 'onLeave', 'startOfTurn', 'endOfTurn',
  'onOpponentAction', 'activated',
  // Reactive trap windows (trigger-stack arc, owner-ratified 2026-07-12).
  'oppCompanionEnters', 'oppCompanionMovesToFront', 'oppCompanionAttacksCompanion', 'oppCompanionAttacks', 'oppCompanionFlees',
  'ownPlaysMagicalConstruct', 'ownPlaysCompanion', 'ownPhysicalConstructSacrificed', 'onEquippedPlaysMagicAction', 'onEquippedAttacked',
  // Arc D (2026-08-23): the SELF-hosted attacked window and the OWN-SIDE entry window.
  'onAttacked', 'ownCompanionEnters',
  // Requiem Arc F (2026-08-25): the finale's three windows.
  'ownPlaysVocalConstruct', 'ownCompanionDies', 'onEquippedDies',
] as const satisfies readonly Trigger[];
export type _ExhaustiveTriggers = AssertNever<Exclude<Trigger, (typeof TRIGGERS)[number]>>;

const TARGET_SPECS = [
  'anyCharacter', 'enemyCharacter', 'ownCharacter', 'otherCharacter',
  'anyCompanion', 'enemyCompanion', 'ownCompanion',
  'anyConstruct', 'physicalConstruct', 'magicalConstruct', 'vocalConstruct',
  'anyItem', 'targetPlayer',
  // Gear targeting + mass Gear (Arc A, 2026-08-19)
  'anyGear', 'gearOrPhysicalConstruct', 'allGear',
  'self', 'allEnemies', 'allEnemyCompanions', 'ownCompanions', 'ownPhysicalConstructs', 'ownMagicalConstructs',
  'frontLineOwn', 'frontLineEnemy', 'backLineEnemy', 'sameLineAsTarget', 'ownParty',
  'damagedController', 'eventSubject',
] as const satisfies readonly TargetSpec[];
export type _ExhaustiveTargets = AssertNever<Exclude<TargetSpec, (typeof TARGET_SPECS)[number]>>;

const OPS = [
  'damage', 'damageSelfPC', 'heal', 'buff', 'draw', 'discard', 'mill', 'shuffleHandRedraw',
  'deckPeek', 'returnFromDead', 'search', 'move', 'bounce', 'extraAttack', 'forceAttack',
  'anchor', 'sacrifice', 'sacrificeItem', 'equipFromHand', 'animate', 'dieCheck', 'revealHand', 'applyPoison', 'eachPlayerSacrificesOrDiscards',
  'attackDisarm', 'moveAnchor', 'attackBonus', 'magicDamageBonus', 'preventAnchorDecay',
  'lineWard', 'exhaustSelf', 'exhaust', 'modal', 'gainControl', 'suppressKeywords', 'counterAction',
  'grantKeywords', 'backLineAttack', 'preventDamage', 'firstMagicUncounterable', 'restrictAttack', 'restrictMove',
  'forcedSacrifice',
  'destroy',
  'ready',
  'placeArmor',
  // Requiem Arc E (2026-08-25): the Song machinery ops.
  'entryAnchorBonus', 'attackTwice',
  // Requiem Arc F (2026-08-25): the finale ops.
  'bottomFromHand', 'entryExhaust',
] as const satisfies readonly Effect['op'][];
export type _ExhaustiveOps = AssertNever<Exclude<Effect['op'], (typeof OPS)[number]>>;

const MODIFIERS = ['hpFloor1', 'cannotBeMoved', 'cannotAttack', 'doesNotReady'] as const satisfies readonly Modifier[];
export type _ExhaustiveModifiers = AssertNever<Exclude<Modifier, (typeof MODIFIERS)[number]>>;

// 'sacrifice'/'discard' removed from the schema 2026-07-08 (owner ruling — no engine
// payment path existed; re-add with engine support). They now fail as unknown kinds.
const COST_KINDS = ['exhaustSelf', 'exhaustItem', 'sacrificeSelf', 'payHP', 'removeAnchor'] as const satisfies readonly Cost['kind'][];
export type _ExhaustiveCosts = AssertNever<Exclude<Cost['kind'], (typeof COST_KINDS)[number]>>;

const CONDITION_KINDS = [
  'controlsType', 'controlsCount', 'willpowerAtLeast', 'targetIsSubtype',
  'damagedIsEnemyCompanion', 'killedIsCompanion', 'killedIsPhysicalConstruct', 'diedToDamage',
  'untamed',
  'bearerIsSubtype', 'controlsKeyword',
  // Requiem Arc B (2026-08-25): CONTROLLER-scoped board state (inCrescendo) — a
  // board-state kind, legal on any trigger; selfItemStat additionally answers it for
  // item-hosted clauses (the bearer's controller).
  'crescendo',
] as const satisfies readonly Condition['kind'][];
export type _ExhaustiveConditions = AssertNever<Exclude<Condition['kind'], (typeof CONDITION_KINDS)[number]>>;

// ── Condition kind ↔ trigger compatibility (Final Sweep, 2026-08-21) ──────────
// EVERY condition kind has an evaluator, but they live in FOUR different places, each
// holding context the others cannot see. A kind routed to the wrong evaluator used to
// pass SILENTLY (both conditionMet and eventMatches returned true by default) — which
// is how `targetIsSubtype` sat declared-but-unevaluated for a whole arc, unconditional
// on any card that authored it. Both defaults now throw; this table stops a card from
// ever reaching that throw, so authoring errors surface at validate:decks instead.
//
// Board-state kinds are answered by conditionMet, which is reachable from every clause
// path, so they are legal on ANY trigger and in an op-level `if`. The other three
// families are legal only where their evaluator actually runs.
const BOARD_STATE_CONDITIONS = ['controlsType', 'controlsCount', 'willpowerAtLeast', 'untamed', 'controlsKeyword', 'crescendo'];
/** kind → the ONLY triggers whose resolution path reaches its evaluator. */
const CONDITION_TRIGGER_HOME: Readonly<Record<string, readonly string[]>> = {
  // eventMatches, handed the DamageEvent
  damagedIsEnemyCompanion: ['onDealDamage'],
  killedIsCompanion: ['onKill'],
  killedIsPhysicalConstruct: ['onKill'],
  // resolveRemovalTriggers, handed the exit's threaded cause
  diedToDamage: ['onDestroy', 'onLeave'],
  // selfItemStat, the one site holding both the item's clauses and its bearer.
  // Item-hosted only — enforced additionally by the card-type check in validateClause.
  bearerIsSubtype: ['equipped', 'static'],
  // resolveReactiveEntry, handed the event subject
  targetIsSubtype: [
    'oppCompanionEnters', 'oppCompanionMovesToFront', 'oppCompanionAttacksCompanion',
    'oppCompanionAttacks', 'oppCompanionFlees', 'onEquippedAttacked', 'onAttacked',
    'ownPlaysMagicalConstruct', 'ownPlaysCompanion', 'ownCompanionEnters',
    'ownPhysicalConstructSacrificed', 'onEquippedPlaysMagicAction',
  ],
};

/** Report a clause-level `if` that sits on a trigger whose path cannot evaluate it. */
function conditionHomeProblem(kind: string, trigger: string): string | null {
  if (BOARD_STATE_CONDITIONS.includes(kind)) return null;
  const home = CONDITION_TRIGGER_HOME[kind];
  if (!home) return `condition "${kind}" has no evaluator — add one before authoring it`;
  if (!home.includes(trigger)) {
    return `condition "${kind}" cannot be evaluated on trigger "${trigger}" (its evaluator runs only for: ${home.join(', ')})`;
  }
  return null;
}

const AMOUNT_KEYS = ['die', 'halfDie', 'halfDieUp', 'perControlled'] as const;

/** The type line's tokens: " - " separates segments, whitespace separates stacked
 *  modifiers. Hyphenated single tokens ("Two-Handed") survive — only SPACE-hyphen-SPACE
 *  is a separator. Used ONLY to verify authored data, never to derive it at runtime. */
export const subtypeTokens = (sub: string | undefined): string[] =>
  (sub ?? '').split(' - ').flatMap(seg => seg.split(/\s+/)).filter(Boolean);

const CARD_TYPES = ['Companion', 'Item', 'Construct', 'Action'] as const;
const ACTION_COSTS = ['', 'Minor', 'Major', 'Special'] as const;
const ITEM_KINDS = ['Weapon', 'Armor', 'Trinket'] as const;

const has = (list: readonly string[], v: unknown): boolean => typeof v === 'string' && list.includes(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/** Keyword base word — "Armor 2" / "Reinforce 3" carry a printed parameter;
 *  "Goblin's Bane" names its prey and resolves to the Bane contract entry. */
const keywordBase = (kw: string) =>
  /'s Bane$/.test(kw) ? 'Bane'
  // "Warded against Physical Actions" -> "Warded" (2026-08-19): the parameter is the
  // warded-against type/subtype, stripped exactly as Bane's prey name is.
  : /^Warded against /i.test(kw) ? 'Warded'
  : kw.replace(/ \d+$/, '');

function validAmount(a: unknown): boolean {
  if (typeof a === 'number') return Number.isFinite(a);
  if (!a || typeof a !== 'object') return false;
  const keys = Object.keys(a);
  if (keys.length !== 1 || !has(AMOUNT_KEYS, keys[0])) return false;
  const v = (a as Record<string, unknown>)[keys[0]];
  // 'constructs' removed from the contract 2026-07-03 — see the Amount type note.
  if (keys[0] === 'perControlled') return v === 'companions';
  return isInt(v) && (v as number) >= 1;
}

function validCondition(c: unknown): boolean {
  return !!c && typeof c === 'object' && has(CONDITION_KINDS, (c as { kind?: unknown }).kind);
}

/* validCost: 'sacrifice'/'discard' shapes were removed from the schema (2026-07-08). */
function validCost(c: unknown): boolean {
  if (!c || typeof c !== 'object') return false;
  const cost = c as Record<string, unknown>;
  if (!has(COST_KINDS, cost.kind)) return false;
  if (cost.kind === 'payHP' && !isInt(cost.amount)) return false;
  if (cost.kind === 'removeAnchor' && !isInt(cost.count)) return false;
  return true;
}

function validateEffect(e: Effect, path: string, p: (msg: string) => void, keywords: Readonly<Record<string, unknown>>, trigger?: string): void {
  const raw = e as unknown as Record<string, unknown>;
  if (!has(OPS, raw.op)) { p(`${path}: unknown op "${String(raw.op)}"`); return; }
  const target = (field: string) => {
    if (field in raw && !has(TARGET_SPECS, raw[field])) p(`${path}(${e.op}): bad ${field} "${String(raw[field])}"`);
  };
  const amount = () => { if (!validAmount(raw.amount)) p(`${path}(${e.op}): bad amount ${JSON.stringify(raw.amount)}`); };
  const count = (field: string, min = 1) => {
    if (!isInt(raw[field]) || (raw[field] as number) < min) p(`${path}(${e.op}): ${field} must be an integer ≥ ${min}`);
  };

  switch (e.op) {
    case 'damage':
      amount(); target('target');
      if (e.splash !== undefined && e.splash !== 'line' && e.splash !== 'board') p(`${path}(damage): bad splash "${String(e.splash)}"`);
      break;
    case 'damageSelfPC': amount(); break;
    case 'heal': amount(); target('target'); break;
    case 'buff':
      target('scope');
      // HARD BAN: nothing may increase max HP — max HP is fixed, only healing exists
      // (owner ruling 2026-06-22, re-confirmed 2026-07-03). No exceptions.
      if (e.stat === 'hp') p(`${path}(buff): +HP effects are BANNED — max HP is fixed, only healing exists`);
      else if (e.stat !== undefined && e.stat !== 'atk') p(`${path}(buff): bad stat "${String(e.stat)}"`);
      if (!['endOfTurn', 'while', 'untilYourNextTurn', 'controllersNextTurn', 'controllersNextTurnStart'].includes(e.duration)) p(`${path}(buff): bad duration "${String(e.duration)}"`);
      // The timed durations (Arc B; + the Arc H turn-start window) are STAMPED — the
      // contract only advertises the scopes the interpreter stamps (own groups, all
      // enemy companions, or one interactive pick). 'while' stays aura-read;
      // 'endOfTurn' keeps its shipped contract untouched.
      if ((e.duration === 'untilYourNextTurn' || e.duration === 'controllersNextTurn' || e.duration === 'controllersNextTurnStart')
        && !['ownParty', 'ownCompanions', 'allEnemyCompanions', 'anyCompanion', 'enemyCompanion', 'ownCompanion',
          'anyCharacter', 'enemyCharacter', 'ownCharacter', 'otherCharacter'].includes(e.scope)) {
        p(`${path}(buff): scope "${String(e.scope)}" is not stampable for a timed duration`);
      }
      for (const m of e.modifiers ?? []) if (!has(MODIFIERS, m)) p(`${path}(buff): unknown modifier "${String(m)}"`);
      for (const g of e.grant ?? []) if (!(keywordBase(g) in keywords)) p(`${path}(buff): grants unknown keyword "${g}"`);
      if (e.where?.line !== undefined && e.where.line !== 'front' && e.where.line !== 'back') p(`${path}(buff): bad where.line`);
      if (e.where?.subtype !== undefined && typeof e.where.subtype !== 'string') p(`${path}(buff): bad where.subtype`);
      break;
    case 'draw':
      // perDestroyed (Arc A, 2026-08-19) supplies the count at resolution — how many
      // permanents THIS resolution destroyed — so the authored `count` is inert and
      // the >=1 floor would be meaningless. Everything else still needs a real count.
      if (e.perDestroyed) {
        if (e.count !== 0) p(`${path}(draw): perDestroyed supplies the count — author count: 0`);
      } else count('count');
      if (e.if !== undefined && !validCondition(e.if)) p(`${path}(draw): bad condition ${JSON.stringify(e.if)}`);
      // An OP-level `if` is evaluated by the interpreter through conditionMet, so it is
      // BOARD-STATE only regardless of the hosting trigger (Final Sweep, 2026-08-21).
      else if (e.if !== undefined && !BOARD_STATE_CONDITIONS.includes(e.if.kind)) {
        p(`${path}(draw): an op-level condition is evaluated by conditionMet — "${e.if.kind}" is not a board-state kind and would throw${trigger ? ` (trigger "${trigger}")` : ''}`);
      }
      break;
    case 'discard':
      count('count');
      // Engine-supported victim scopes only (Arc A 2026-07-22; the preventDamage
      // precedent — the contract must not advertise unimplemented coverage).
      // 'self' added Arc F (2026-08-25, Glimmerwood Teller): the controller's OWN
      // choice — the victim-owned prompt with victim = the controller.
      if (e.target !== 'targetPlayer' && e.target !== 'damagedController' && e.target !== 'eventSubject' && e.target !== 'self') {
        p(`${path}(discard): target must be targetPlayer, damagedController, eventSubject, or self`);
      }
      if (e.random) p(`${path}(discard): random discards are not engine-supported (the chooser is the discarding player)`);
      break;
    case 'mill': count('count'); target('target'); break;
    case 'shuffleHandRedraw':
      if (e.offset !== undefined && !isInt(e.offset)) p(`${path}(shuffleHandRedraw): offset must be an integer`);
      break;
    case 'deckPeek': {
      count('look');
      const dests = Array.isArray(e.dests) ? e.dests : [];
      if (!dests.length || dests.some(d => !['hand', 'top', 'bottom'].includes(d))) p(`${path}(deckPeek): bad dests`);
      if (e.deck !== undefined && e.deck !== 'any' && e.deck !== 'opp') p(`${path}(deckPeek): bad deck "${String(e.deck)}"`);
      // Reorder peeks return everything to the TOP in a chosen order — dests other
      // than ['top'] would advertise choices resolvePeekOrder never offers.
      if (e.reorder && (dests.length !== 1 || dests[0] !== 'top')) p(`${path}(deckPeek): a reorder peek must use dests ['top']`);
      break;
    }
    case 'revealHand':
      if (e.pick !== undefined && e.pick !== 'toBottomDraw') p(`${path}(revealHand): bad pick "${String(e.pick)}"`);
      break;
    case 'applyPoison':
      count('count');
      // Engine-supported scope only (Arc D 2026-07-23; the preventDamage precedent).
      if (e.target !== 'eventSubject') p(`${path}(applyPoison): target must be eventSubject (trap windows)`);
      break;
    case 'entryAnchorBonus':
      if (!isInt(e.amount) || e.amount < 1) p(`${path}(entryAnchorBonus): amount must be an integer ≥ 1`);
      break;
    case 'placeArmor':
      count('count');
      // Engine-supported scopes only (Arc C 2026-08-23; the applyPoison precedent —
      // the contract must not advertise design space the interpreter cannot resolve).
      if (e.target !== 'ownCompanions' && e.target !== 'ownParty') {
        p(`${path}(placeArmor): target must be ownCompanions or ownParty (auto-scoped groups)`);
      }
      if (e.subtype !== undefined && typeof e.subtype !== 'string') p(`${path}(placeArmor): bad subtype`);
      break;
    case 'returnFromDead':
      if (e.to !== 'hand' && e.to !== 'encounter') p(`${path}(returnFromDead): bad to "${String(e.to)}"`);
      if (e.itemKind !== undefined && !has(ITEM_KINDS, e.itemKind)) p(`${path}(returnFromDead): bad itemKind "${String(e.itemKind)}"`);
      // Arc D (2026-08-25): the reanimation family's fields.
      if (e.levelAtMost !== undefined && (!isInt(e.levelAtMost) || e.levelAtMost < 1)) p(`${path}(returnFromDead): levelAtMost must be an integer ≥ 1`);
      if (e.max !== undefined && (!isInt(e.max) || e.max < 2)) p(`${path}(returnFromDead): max must be an integer ≥ 2 (omit for a single return)`);
      if (e.levelAtMost !== undefined && e.levelFromDestroyed) p(`${path}(returnFromDead): levelAtMost and levelFromDestroyed are mutually exclusive caps`);
      if ((e.exhausted !== undefined || e.max !== undefined) && e.to !== 'encounter') p(`${path}(returnFromDead): exhausted/max only make sense with to:'encounter'`);
      break;
    case 'search':
      if (typeof e.cardType !== 'string' || !e.cardType) p(`${path}(search): cardType required`);
      break;
    case 'move':
      // STANDING REQUIREMENT (owner 2026-07-15, restriction-aura arc): the
      // interpreter's forced-movement 'move' op is still unimplemented (flagged in
      // arc 1). WHEN IT LANDS it MUST consult moveRestrictedBy — "cannot move
      // between lines" covers effect-driven/forced movement too (R3). Also recorded
      // in tasks/HANDOFF.md Conventions.
      target('target');
      if (e.to !== 'anySlot' && e.to !== 'adjacent') p(`${path}(move): bad to "${String(e.to)}"`);
      break;
    case 'bounce':
      target('target');
      // Arc H (2026-08-04, Shade Puppeteer): current-HP eligibility gate.
      if (e.hpAtMost !== undefined && (!isInt(e.hpAtMost) || e.hpAtMost < 1)) p(`${path}(bounce): hpAtMost must be an integer ≥ 1`);
      // Requiem Arc B (2026-08-25, Duskmere Siren): printed-level eligibility gate.
      if (e.levelAtMost !== undefined && (!isInt(e.levelAtMost) || e.levelAtMost < 1)) p(`${path}(bounce): levelAtMost must be an integer ≥ 1`);
      break;
    case 'ready':
      target('target');
      // Requiem Arc B (2026-08-25, Standing Ovation): "up to N" cap + its runtime gate.
      if (e.max !== undefined && (!isInt(e.max) || e.max < 2)) p(`${path}(ready): max must be an integer ≥ 2 (omit it for a single ready)`);
      if (e.maxIf !== undefined) {
        if (e.max === undefined) p(`${path}(ready): maxIf without max gates nothing`);
        if (!BOARD_STATE_CONDITIONS.includes(e.maxIf.kind)) p(`${path}(ready): maxIf must be a board-state condition (got "${e.maxIf.kind}") — it is evaluated by conditionMet at the second-pick arm site`);
      }
      break;
    case 'extraAttack': case 'sacrifice': case 'sacrificeItem': case 'equipFromHand':
    case 'exhaust':
      target('target'); break;
    case 'bottomFromHand':
      if (!isInt(e.count) || e.count < 1) p(`${path}(bottomFromHand): count must be an integer ≥ 1`);
      break;
    // Arc F (2026-08-25): destroy's two level caps — mutually exclusive. (destroy had
    // no dedicated case before this; its target is checked by the generic sweep.)
    case 'destroy':
      target('target');
      if (e.levelAtMost !== undefined && (!isInt(e.levelAtMost) || e.levelAtMost < 1)) p(`${path}(destroy): levelAtMost must be an integer ≥ 1`);
      if (e.levelAtMost !== undefined && e.levelBelowOwnDeadCompanions) p(`${path}(destroy): levelAtMost and levelBelowOwnDeadCompanions are mutually exclusive caps`);
      break;
    case 'forceAttack': target('attackers'); target('target'); break;
    case 'anchor':
      if (!isInt(e.delta) || e.delta === 0) p(`${path}(anchor): delta must be a non-zero integer`);
      target('target'); break;
    case 'animate':
      if (!isInt(e.atk) || e.atk < 0 || !isInt(e.hp) || e.hp < 1) p(`${path}(animate): atk/hp invalid`);
      if (e.max !== undefined && (!isInt(e.max) || e.max < 1)) p(`${path}(animate): bad max`);
      target('target'); break;
    case 'dieCheck':
      if (!isInt(e.threshold) || e.threshold < 1 || e.threshold > 6) p(`${path}(dieCheck): threshold must be 1–6`);
      e.onPass.forEach((sub, i) => validateEffect(sub, `${path}.onPass[${i}]`, p, keywords));
      e.onFail.forEach((sub, i) => validateEffect(sub, `${path}.onFail[${i}]`, p, keywords));
      break;
    case 'attackDisarm': target('attacker'); target('target'); break;
    case 'moveAnchor': count('count'); break;
    case 'attackBonus': case 'magicDamageBonus':
      if (!isInt(e.amount) || e.amount < 1) p(`${path}(${e.op}): amount must be an integer ≥ 1`);
      break;
    case 'preventAnchorDecay': case 'lineWard': case 'exhaustSelf': case 'counterAction':
    case 'eachPlayerSacrificesOrDiscards':
      break; // no fields
    case 'modal':
      if (!Array.isArray(e.options) || !e.options.length) p(`${path}(modal): options required`);
      else e.options.forEach((o, oi) => o.effects.forEach((sub, i) => validateEffect(sub, `${path}.options[${oi}][${i}]`, p, keywords)));
      break;
    case 'gainControl':
      target('target');
      // Arc I (2026-08-11): 'endOfTurn' = the implemented turn-bound theft (Command
      // the Broken); 'while' stays declared for a future permanent-linked shape.
      if (e.duration !== 'while' && e.duration !== 'endOfTurn') p(`${path}(gainControl): duration must be "while" or "endOfTurn"`);
      if (e.hpAtMost !== undefined && (!isInt(e.hpAtMost) || e.hpAtMost < 1)) p(`${path}(gainControl): hpAtMost must be an integer ≥ 1`);
      break;
    case 'suppressKeywords':
      target('scope');
      if (e.where?.line !== undefined && e.where.line !== 'front' && e.where.line !== 'back') p(`${path}(suppressKeywords): bad where.line`);
      break;
    case 'grantKeywords':
      target('scope');
      if (!Array.isArray(e.keywords) || e.keywords.length === 0) p(`${path}(grantKeywords): needs at least one keyword`);
      for (const g of e.keywords ?? []) if (!(keywordBase(g) in keywords)) p(`${path}(grantKeywords): grants unknown keyword "${g}"`);
      if (e.where?.line !== undefined && e.where.line !== 'front' && e.where.line !== 'back') p(`${path}(grantKeywords): bad where.line`);
      break;
    case 'backLineAttack': case 'firstMagicUncounterable':
      break; // no parameters
    case 'preventDamage':
      // Engine-supported scopes only — the contract must not advertise coverage the
      // damage pipeline doesn't gather (perControlled precedent, 2026-07-03).
      if (!isInt(e.amount) || e.amount < 1) p(`${path}(preventDamage): amount must be an integer ≥ 1`);
      if (e.scope !== 'ownCompanions' && e.scope !== 'ownParty') p(`${path}(preventDamage): scope must be ownCompanions or ownParty`);
      if (e.where?.cls !== undefined && (typeof e.where.cls !== 'string' || !e.where.cls)) p(`${path}(preventDamage): bad where.cls`);
      break;
    case 'restrictAttack':
      // Engine-supported scope only (the legality gates scan for opposing companions).
      if (e.scope !== 'oppCompanions') p(`${path}(restrictAttack): scope must be oppCompanions`);
      if (e.where?.line !== undefined && e.where.line !== 'front' && e.where.line !== 'back') p(`${path}(restrictAttack): bad where.line`);
      break;
    case 'restrictMove':
      if (e.scope !== 'oppCompanions') p(`${path}(restrictMove): scope must be oppCompanions`);
      if (e.between !== 'lines') p(`${path}(restrictMove): between must be "lines"`);
      break;
    case 'forcedSacrifice':
      // Owner rewording 2026-08-11 (The Final Word): engine-supported chooser only —
      // the event subject's controller pays (the declaration-window gather binds
      // the subject; no other chooser is modeled).
      if (e.chooser !== 'eventSubjectController') p(`${path}(forcedSacrifice): chooser must be eventSubjectController`);
      break;
  }
}

// ── Prose completeness (2026-07-08) ────────────────────────────────────────────
/** Comparison tokens: lowercase words of ≥3 letters (digits/punctuation dropped, so
 *  keyword parameters like "Armor 2" / "Reinforce 3" never affect matching). */
const proseTokens = (s: string): string[] =>
  s.toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(w => w.length > 2);

/** Remove every keyword NAME (registry-wide) plus the text-parsed item properties
 *  (Heavy / Two-Handed / One-Handed) from a sentence — what survives is candidate
 *  rules prose. Case-insensitive literal removal (no regex-escaping pitfalls). */
function stripKeywordNames(sentence: string, printed: readonly string[] = []): string {
  // "X's Bane" first (2026-07-22): the parameterized Bane NAME must be stripped as a
  // phrase BEFORE the literal loop removes the "Bane" token and breaks the pattern
  // (latent ordering flaw — unreachable while no card printed a Bane keyword line;
  // the dev deck's Paladin's/Druid's Bane carriers exposed it).
  let t = ` ${sentence} `.replace(/\b\w+'s bane\b/gi, ' ');
  // The card's OWN printed keyword strings come out FIRST, verbatim and longest-first
  // (Final Sweep, 2026-08-21). This generalizes the Bane phrase-strip above to EVERY
  // parameterized keyword: "Warded against Physical Actions" has to go as one phrase,
  // because stripping the registry's bare "Warded" leaves "against Physical Actions"
  // behind, which then reads as un-honoured rules prose. Longest-first so a keyword that
  // is a prefix of another cannot eat it.
  const own = [...printed].sort((x, y) => y.length - x.length);
  for (const n of [...own, ...Object.keys(KEYWORD_DEFS), 'Heavy', 'Two-Handed', 'One-Handed']) {
    const low = n.toLowerCase();
    for (;;) {
      const i = t.toLowerCase().indexOf(low);
      if (i < 0) break;
      t = t.slice(0, i) + ' ' + t.slice(i + n.length);
    }
  }
  return t.replace(/\b\w+'s bane\b/gi, ' ');
}

/**
 * A card whose rules text implies behavior beyond its keywords MUST carry effects, or
 * an explicit owner-approved `effectsFlag` — added 2026-07-08 after Pyre of the
 * Unbound shipped with rich rules text and NO effects field, invisible to every
 * effects-driven audit (a prose-only card must never mint silently again).
 *
 * Reminder text is exempt: parentheticals always; otherwise a sentence counts as
 * reminder iff ≥75% of its vocabulary is contained in one of the card's DECLARED
 * keywords' CANONICAL definitions (KEYWORD_DEFS quotes Master_Keyword_List.md
 * verbatim — that being canon is load-bearing here, not cosmetic). Clause-level
 * completeness of cards that DO carry effects is not mechanically decidable — that
 * remains human triage (see the 2026-07-08 authoring-gap sweep).
 */
/** Canonical definition for one declared keyword ON THIS CARD.
 *
 *  Armor is the one keyword with two canonical wordings: the ITEM clause ends
 *  "sacrifice this item", the COMPANION variant ends "it no longer prevents damage via
 *  this ability" (Master_Keyword_List §Item & Equipment Keywords). Which one a card may
 *  print is decided by its HOST TYPE, so the reminder-text check is keyed off it too.
 *  Added 2026-08-19: the single item-only entry failed every companion-armor card at
 *  45% on its third sentence, which would have blocked the first companion-armor cards
 *  on import. Every other keyword has exactly one wording and falls through unchanged. */
export const ARMOR_COMPANION_DEF = 'Armor (companion variant)';
function keywordDefFor(base: string, card: Card): string | undefined {
  if (base === 'Armor' && card.type === 'Companion') return KEYWORD_DEFS[ARMOR_COMPANION_DEF];
  return KEYWORD_DEFS[base];
}

function proseCompletenessProblems(card: Card, p: (msg: string) => void): void {
  if ((card.effects?.length ?? 0) > 0) return;
  if (card.effectsFlag) return;
  const text = (card.text ?? '').replace(/\([^)]*\)/g, ' ');
  const defs = (card.keywords ?? [])
    .map(k => keywordDefFor(keywordBase(k), card))
    .filter((d): d is string => !!d)
    .map(d => new Set(proseTokens(d)));
  const offending = text.split(/(?<=[.!?])\s+/)
    .map(s => s.trim())
    .filter(sen => {
      const toks = proseTokens(stripKeywordNames(sen, card.keywords ?? []));
      if (toks.length === 0) return false; // keyword names / parameters only
      return !defs.some(def => toks.filter(w => def.has(w)).length / toks.length >= 0.75);
    });
  if (offending.length) {
    p(`prose-only: rules text implies behavior beyond its keywords but the card has NO effects — author them or add an owner-approved effectsFlag. Offending: "${offending[0]}"${offending.length > 1 ? ` (+${offending.length - 1} more)` : ''}`);
  }
}

function validateClause(clause: CardEffect, idx: number, p: (msg: string) => void, keywords: Readonly<Record<string, unknown>>, cardType?: string): void {
  const path = `effects[${idx}]`;
  if (!has(TRIGGERS, clause.trigger)) p(`${path}: unknown trigger "${String(clause.trigger)}"`);
  if (clause.trigger === 'activated' && !clause.cost && !clause.oncePerTurn) {
    p(`${path}: activated ability needs a cost or oncePerTurn (§11 guard)`);
  }
  // exhaustItem (2026-07-15): the cost exhausts the hosting ITEM — Item cards only.
  if (clause.cost?.kind === 'exhaustItem' && cardType !== 'Item') {
    p(`${path}: an exhaustItem cost is only valid on an Item card`);
  }
  // actionCost (2026-07-15): character action economy of an activated clause.
  if (clause.actionCost !== undefined) {
    if (clause.trigger !== 'activated') p(`${path}: actionCost is only valid on an activated clause`);
    if (clause.actionCost !== 'minor' && clause.actionCost !== 'major') p(`${path}: bad actionCost "${String(clause.actionCost)}"`);
  }
  // (2026-07-08 owner ruling: 'sacrifice'/'discard' were removed from the Cost schema
  //  entirely — they now fail this shape check as unknown kinds.)
  if (clause.cost !== undefined && !validCost(clause.cost)) p(`${path}: bad cost ${JSON.stringify(clause.cost)}`);
  // The clause `if` must sit on a trigger whose resolution path reaches its evaluator
  // (Final Sweep, 2026-08-21) — otherwise it would hit a runtime throw, and before this
  // arc it would have passed SILENTLY as unconditional.
  if (clause.if) {
    if (!has(CONDITION_KINDS, clause.if.kind)) p(`${path}: unknown condition kind "${String(clause.if.kind)}"`);
    else {
      const problem = conditionHomeProblem(clause.if.kind, clause.trigger);
      if (problem) p(`${path}: ${problem}`);
      // The bearer binding only exists where an item HAS a bearer.
      if (clause.if.kind === 'bearerIsSubtype' && cardType !== 'Item') {
        p(`${path}: "bearerIsSubtype" is only meaningful on an Item card (it binds to the equipped character)`);
      }
    }
  }
  (clause.effects ?? []).forEach((e, i) => validateEffect(e, `${path}.effects[${i}]`, p, keywords, clause.trigger));
}

/**
 * Validate a candidate card set. Empty result = mintable; each problem names the card.
 * `existingNames` = names of previously minted cards — a candidate colliding with one is
 * rejected (unique names are the identity rule; duplicated MECHANICS are fine).
 * `keywords` = the keyword contract (defaults to the canonical registry).
 */
export function validateCards(
  cards: readonly Card[],
  existingNames: Iterable<string> = [],
  keywords: Readonly<Record<string, unknown>> = KEYWORDS,
): string[] {
  const problems: string[] = [];
  const ids = new Map<string, string>();
  const minted = new Set(existingNames);
  const names = new Set<string>();
  for (const card of cards) {
    const p = (msg: string) => problems.push(`${card.name}: ${msg}`);
    if (ids.has(card.id)) p(`duplicate id "${card.id}" (also used by ${ids.get(card.id)})`);
    else ids.set(card.id, card.name);
    // Arc B (2026-08-20): `subtypes` is AUTHORED in the card DATA, so it can drift from
    // the display string — this is the sync check that makes hand-authoring safe.
    //
    // Checked whenever the card under validation CARRIES the authored array: the raw deck
    // data and any mint candidate, which is exactly where drift can be introduced. Runtime
    // Cards deliberately no longer carry it (it lives in catalog's SUBTYPES_BY_ID, so
    // nothing new serializes into recordings), so validating CATALOG skips this leg — the
    // raw files have their own dedicated pin. Keeping the check object-local also avoids
    // coupling the mint gate to the shipped catalog.
    const authoredSubs = (card as { subtypes?: readonly string[] }).subtypes;
    if (authoredSubs) {
      const wantSubs = subtypeTokens(card.subtype);
      if (wantSubs.length !== authoredSubs.length || wantSubs.some((t, i) => t !== authoredSubs[i])) {
        p(`subtypes ${JSON.stringify(authoredSubs)} do not match the type line ${JSON.stringify(card.subtype)} (expected ${JSON.stringify(wantSubs)})`);
      }
    }
    if (minted.has(card.name)) p('name already taken by a previously minted card (names are unique; mechanics may repeat)');
    else if (names.has(card.name)) p('duplicate name within this set (name-keyed lookups would silently pick the wrong card)');
    else names.add(card.name);

    // HARD BANS: Initiative (undefined in the rules) and Exile (forbidden — the Dead
    // Zone is the only discard pile, Card_Design_Parameters §7) were stripped from the
    // game; no card may reference either. DELIBERATELY BROAD: the sweep covers name,
    // flavor, keywords, rules text, and effects JSON. If a thematic card name ever
    // legitimately needs one of these words, scoping this down to rules-text-only is
    // the intended loosening — until then, broad catches more mistakes.
    const hay = [card.name ?? '', card.flavor ?? '', (card.keywords ?? []).join(' '), card.text ?? '', JSON.stringify(card.effects ?? [])].join(' ');
    if (/initiative/i.test(hay)) p('references Initiative — a banned mechanic');
    if (/exile/i.test(hay)) p('references Exile — a banned mechanic (the Dead Zone is the only discard pile)');

    if (!has(CARD_TYPES, card.type)) p(`unknown card type "${card.type}"`);
    if (!isInt(card.level) || card.level < 1 || card.level > 5) p(`level out of range: ${card.level}`);
    if (card.type === 'Action') {
      if (!has(ACTION_COSTS, card.actionSub)) p(`bad actionSub "${card.actionSub}"`);
      if (!has(ACTION_COSTS, card.actionPM)) p(`bad actionPM "${card.actionPM}"`);
    }
    if (card.type === 'Item' && !has(ITEM_KINDS, card.itemKind)) {
      p(`item needs a classification — itemKind "${card.itemKind}" not in ${ITEM_KINDS.join('/')}`);
    }
    if (card.type === 'Construct' && (!isInt(card.anchor) || (card.anchor as number) < 1)) {
      p(`construct needs anchor ≥ 1, got ${card.anchor}`);
    }
    if (card.type === 'Companion') {
      if (!isInt(card.attack) || (card.attack as number) < 0) p(`companion attack invalid: ${card.attack}`);
      if (!isInt(card.hp) || (card.hp as number) < 1) p(`companion hp must be ≥ 1, got ${card.hp}`);
    }
    for (const kw of card.keywords ?? []) {
      if (!(keywordBase(kw) in keywords)) p(`unknown keyword "${kw}"`);
    }
    // ── TRIBUTE authoring guard (Arc E, 2026-08-23) ───────────────────────────
    // Canon (Master_Keyword_List.md:65): "Angel (Paladin) Companion Exclusive".
    // EXCLUSIVITY is checkable on any card — keywords and the type line are always
    // present, on runtime Cards and mint candidates alike.
    const printsTribute = (card.keywords ?? []).some(kw => keywordBase(kw) === 'Tribute');
    if (printsTribute && (card.type !== 'Companion' || !subtypeTokens(card.subtype).includes('Angel'))) {
      p('TRIBUTE is Angel-companion exclusive (Master_Keyword_List.md:65)');
    }
    // COST AGREEMENT is object-local, on the same tell as the `subtypes` check above:
    // raw deck data and mint candidates carry the authored fields; runtime Cards
    // deliberately carry neither (normalize drops both, so nothing rides into a
    // recording), and validating CATALOG therefore skips this leg exactly as the
    // subtype-sync check does. The raw files get a dedicated pin in the arc tests.
    // Both directions matter: TRIBUTE with no authored cost is a FREE play (the engine
    // would find nothing to charge), and an authored cost with no printed keyword
    // charges something the card face never announces.
    const authoredTribute = (card as { tribute?: { sacrificeSubtype?: unknown } }).tribute;
    if ((card as { subtypes?: readonly string[] }).subtypes) {
      if (printsTribute && (typeof authoredTribute?.sacrificeSubtype !== 'string' || !authoredTribute.sacrificeSubtype)) {
        p('prints TRIBUTE but authors no `tribute.sacrificeSubtype` — the cost would be free');
      }
      if (!printsTribute && authoredTribute) {
        p('authors a `tribute` cost but does not print the TRIBUTE keyword');
      }
    }
    proseCompletenessProblems(card, p);
    (card.effects ?? []).forEach((clause, i) => validateClause(clause, i, p, keywords, card.type));
  }
  return problems;
}
