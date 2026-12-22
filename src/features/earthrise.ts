/**
 * Earthrises (see `EarthriseEffect`): rocks erupting around the caster, under
 * the toughest bodies of the other side near her (champions first, then
 * elites, then the most health, then the nearest), the rocks left over on a
 * ring around her. Each rock's crack follows its target for a moment (`Rock`),
 * then the rock erupts where the crack is: its blow on every body of the
 * other side it catches, thrown away from it, stunned, and its break bar
 * filled (a full one breaks, see `BuildPoise`). A fault (see `FaultEffect`)
 * raises its rocks down a line toward the aim; a quake (see `QuakeEffect`)
 * slams around the caster, each slam a rock under her, wider than the last.
 */
import * as Command from "@typeonce/ritmo/Command"
import { matches } from "./matches.ts"
import { sweepCircle } from "@typeonce/ritmo-math/Collide2"
import { normalizeOr, rotate, scale, subtract, type Vec2 } from "@typeonce/ritmo-math/Vec2"
import * as Ops from "@typeonce/ritmo/Ops"
import { earthrise } from "../content/skills.ts"
import type { EarthriseEffect, FaultEffect, QuakeEffect } from "../content/skills.ts"
import { Cast, Damage, Elite, Enemy, Explosion, Game, Health, Hurtbox, Invulnerable, Poise, Position, Rock, RunScope, Stunned, Time, Tuning } from "../schema.ts"
import type { Faction } from "../schema.ts"
import { Walls, wallBoxes } from "./motion.ts"
import { poiseOf } from "./poise.ts"
import { castBlow } from "./skills.ts"

/** A body a rock can rise under. */
export interface RockTarget {
  readonly id: number
  readonly at: Vec2
  readonly radius: number
  readonly faction: Faction
  readonly champion: boolean
  readonly elite: boolean
  readonly maxHealth: number
}

/**
 * Where the rocks of `effect` cast from `from` (aiming along `direction`)
 * rise: under the toughest of `bodies` of the other side within reach (edge
 * to edge), toughest first, then on a ring around her for the ones left over
 * (spread evenly, starting ahead of her).
 */
export const earthriseTargets = (
  effect: EarthriseEffect,
  faction: Faction,
  from: Vec2,
  direction: Vec2,
  bodies: ReadonlyArray<RockTarget>
): ReadonlyArray<{ readonly at: Vec2; readonly target: number | null }> => {
  const gap = (body: RockTarget) => Ops.hypot(body.at.x - from.x, body.at.y - from.y) - body.radius
  const toughest = bodies
    .filter((body) => body.faction !== faction && gap(body) <= effect.radius)
    .sort((left, right) =>
      Number(right.champion) - Number(left.champion) ||
      Number(right.elite) - Number(left.elite) ||
      right.maxHealth - left.maxHealth ||
      gap(left) - gap(right))
    .slice(0, effect.rocks)
  const spare = effect.rocks - toughest.length
  const ring = Array.from({ length: spare }, (_, index) => {
    const around = rotate(scale(direction, effect.ring), (index / spare) * Math.PI * 2)
    return { at: { x: from.x + around.x, y: from.y + around.y }, target: null }
  })
  return [...toughest.map((body) => ({ at: body.at, target: body.id })), ...ring]
}

const Bodies = Game.Query({
  selection: {
    position: Game.Query.read(Position),
    hurtbox: Game.Query.read(Hurtbox),
    health: Game.Query.read(Health),
    enemy: Game.Query.optional(Enemy),
    elite: Game.Query.optional(Elite)
  }
})

/** Earthrises cast: a rock for each target, its crack following it, one after the other. */
export const CastEarthrise = Game.System("Shooter/CastEarthrise", {
  queries: { bodies: Bodies },
  events: { cast: Game.System.readEvent(Cast) },
  commands: Command.allow(Command.spawns(Rock))
}, ({ queries, events, commands }) => {
  for (const cast of events.cast.all()) {
    const effect = cast.effect
    if (effect.kind !== "earthrise") continue
    const all = matches(queries.bodies)
    const bodies = all.map((entity) => ({
      id: entity,
      at: queries.bodies.read(entity, "position"),
      radius: queries.bodies.read(entity, "hurtbox").radius,
      faction: queries.bodies.read(entity, "hurtbox").faction,
      champion: queries.bodies.read(entity, "enemy")?.champion === true,
      elite: queries.bodies.read(entity, "elite") !== undefined,
      maxHealth: queries.bodies.read(entity, "health").max
    }))
    const blow = castBlow(cast, effect)
    earthriseTargets(effect, cast.faction, cast.from, cast.direction, bodies).forEach(({ at, target }, index) => {
      const body = target === null ? undefined : all.find((entity) => entity === target)
      commands.spawnIn(RunScope, Game.Command.spawn([Rock, {
        at,
        target: body === undefined ? null : Game.Entity.handle(body, Position),
        remaining: effect.warning + index * effect.interval,
        effect,
        faction: cast.faction,
        blow
      }]))
    })
  }
})

const Struck = Game.Query({
  selection: {
    position: Game.Query.read(Position),
    hurtbox: Game.Query.read(Hurtbox),
    invulnerable: Game.Query.optional(Invulnerable)
  },
  with: [Health]
})

/** Enemies a rock holds: stunned, their break bars filled. */
const Holdable = Game.Query({ selection: { enemy: Game.Query.read(Enemy), health: Game.Query.read(Health), poise: Game.Query.write(Poise), stunned: Game.Query.write(Stunned) } })

/** Rocks: the crack follows its target while it stands, then the rock erupts. */
export const UpdateRocks = Game.System("Shooter/UpdateRocks", {
  queries: { rocks: Game.Query({ selection: { rock: Game.Query.write(Rock) } }), bodies: Struck, holdable: Holdable },
  resources: { tuning: Game.System.readResource(Tuning), time: Game.System.readResource(Time) },
  events: { damage: Game.System.writeEvent(Damage), explosion: Game.System.writeEvent(Explosion) },
  commands: Command.allow(Command.despawns(Rock))
}, ({ queries, resources, events, commands }) => {
  const dt = resources.time.get().dt
  const tuning = resources.tuning.get()
  for (const entity of matches(queries.rocks)) {
    const rock = queries.rocks.read(entity, "rock")
    const followed = rock.target === null ? undefined : queries.bodies.get(rock.target)
    const at = followed?.ok === true ? queries.bodies.read(followed.value, "position") : rock.at
    const remaining = rock.remaining - dt
    if (remaining > 1e-9) {
      queries.rocks.write(entity, "rock", { ...rock, at, remaining })
      continue
    }
    commands.despawn(entity)
    const { effect } = rock
    const caught = new Set<number>()
    for (const body of matches(queries.bodies)) {
      const hurtbox = queries.bodies.read(body, "hurtbox")
      if (hurtbox.faction === rock.faction) continue
      if ((queries.bodies.read(body, "invulnerable")?.remaining ?? 0) > 0) continue
      const there = queries.bodies.read(body, "position")
      if (Ops.hypot(there.x - at.x, there.y - at.y) - hurtbox.radius > effect.size) continue
      caught.add(body)
      events.damage.emit({
        target: Game.Entity.handle(body, Health),
        faction: rock.faction,
        direction: normalizeOr(subtract(there, at), { x: 0, y: 1 }),
        blow: rock.blow
      })
    }
    // An enemy it catches is held: stunned a while (never a champion: skills do not hold the fight's own), its break
    // bar filled (unless broken already).
    for (const held of matches(queries.holdable)) {
      if (!caught.has(held)) continue
      if (effect.stun > 0 && !queries.holdable.read(held, "enemy").champion) queries.holdable.update(held, "stunned", ({ remaining }) => ({ remaining: Math.max(remaining, effect.stun) }))
      const bar = poiseOf(tuning, queries.holdable.read(held, "enemy").kind, queries.holdable.read(held, "health").max, queries.holdable.read(held, "enemy").champion)
      if (bar > 0 && effect.breakFill > 0 && queries.holdable.read(held, "poise").broken <= 0) {
        queries.holdable.update(held, "poise", (poise) => ({ ...poise, current: Math.min(bar, poise.current + bar * effect.breakFill), quiet: 0 }))
      }
    }
    events.explosion.emit({ at, radius: effect.size, faction: rock.faction, kind: "eruption", heavy: effect.heavy, element: effect.element })
  }
})

/** The rock a fault or a slam raises: an Earthrise's, of `size`, holding what it catches as `stun` and `breakFill` say. */
const rockOf = (effect: FaultEffect | QuakeEffect, size: number, warning: number, stun: number, breakFill: number): EarthriseEffect =>
  earthrise({ radius: 0, rocks: 1, warning, interval: 0, size, ring: 0, stun, breakFill, power: effect.power, element: effect.element, knockback: effect.knockback, hitStop: effect.hitStop, heavy: effect.heavy })

/** Where the rocks of a fault `length` long (already shortened by walls) rise: evenly down it, the last at its end. */
export const faultPoints = (effect: FaultEffect, from: Vec2, direction: Vec2, length: number): ReadonlyArray<Vec2> =>
  Array.from({ length: effect.rocks }, (_, index) => scale(direction, (length * (index + 1)) / effect.rocks)).map((along) => ({ x: from.x + along.x, y: from.y + along.y }))

/** Faults cast: their rocks down a line toward the aim, shortened by walls, one after the other. */
export const CastFaults = Game.System("Shooter/CastFaults", {
  queries: { walls: Walls },
  events: { cast: Game.System.readEvent(Cast) },
  commands: Command.allow(Command.spawns(Rock))
}, ({ queries, events, commands }) => {
  for (const cast of events.cast.all()) {
    const effect = cast.effect
    if (effect.kind !== "fault") continue
    const blocked = sweepCircle(cast.from, scale(cast.direction, effect.length), effect.size / 4, { boxes: wallBoxes(queries.walls) })
    const length = effect.length * (blocked?.time ?? 1)
    const rock = rockOf(effect, effect.size, effect.warning, effect.stun, effect.breakFill)
    const blow = castBlow(cast, effect)
    faultPoints(effect, cast.from, cast.direction, length).forEach((at, index) => {
      commands.spawnIn(RunScope, Game.Command.spawn([Rock, { at, target: null, remaining: effect.warning + index * effect.interval, effect: rock, faction: cast.faction, blow }]))
    })
  }
})

/** Quakes cast: a slam under her for each, following her, wider each time; the last holds what it catches. */
export const CastQuakes = Game.System("Shooter/CastQuakes", {
  events: { cast: Game.System.readEvent(Cast) },
  commands: Command.allow(Command.spawns(Rock))
}, ({ events, commands }) => {
  for (const cast of events.cast.all()) {
    const effect = cast.effect
    if (effect.kind !== "quake") continue
    const blow = castBlow(cast, effect)
    for (let slam = 0; slam < effect.slams; slam++) {
      const last = slam === effect.slams - 1
      const rock = rockOf(effect, effect.first + slam * effect.growth, effect.interval, last ? effect.stun : 0, last ? effect.breakFill : 0)
      commands.spawnIn(RunScope, Game.Command.spawn([Rock, { at: cast.from, target: cast.caster, remaining: slam * effect.interval, effect: rock, faction: cast.faction, blow }]))
    }
  }
})
