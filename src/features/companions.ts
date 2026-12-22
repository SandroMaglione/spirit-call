/**
 * Companions (see `CompanionsEffect`): echoes of the caster called up
 * beside her. Each walks after the one on the field, whoever she is, on the
 * floor (stopped and turned aside by walls like any body), slower than she
 * runs, and stays a little way off her. Every tick, from where it is, it
 * throws a disc at the nearest enemy within its reach (there and back, like
 * the Disc's own, see `features/discs.ts`), or, with none, heals her if she
 * is hurt and close to it. Each leaves once its throws have dealt its
 * share, or when its time is up.
 */
import * as Command from "@typeonce/ritmo/Command"
import { matches } from "./matches.ts"
import { normalizeOr, subtract, type Vec2 } from "@typeonce/ritmo-math/Vec2"
import * as Ops from "@typeonce/ritmo/Ops"
import { Body, Cast, Companion, Game, Heal, Health, Hurtbox, Invulnerable, Member, Player, Position, PrevPosition, Renderable, RunScope, Time, Velocity, Zap, Disc } from "../schema.ts"
import { makeDisc } from "./discs.ts"
import { castBlow } from "./skills.ts"

/** How far off the one on the field a companion stops (world units), and its body's radius. */
const keep = { distance: 70, radius: 14 }
/** Its disc: radius, and how far past its reach it flies out. */
const disc = { radius: 15, beyond: 80 }

/** Where the `index`th of `count` companions appears, beside a caster at `at` facing `direction`: behind her, spread out. */
export const companionStart = (at: Vec2, direction: Vec2, index: number, count: number): Vec2 => {
  const angle = Ops.atan2(-direction.y, -direction.x) + (count > 1 ? ((index / (count - 1)) - 0.5) * Math.PI * 0.8 : 0)
  return { x: at.x + Ops.cos(angle) * keep.distance * 0.8, y: at.y + Ops.sin(angle) * keep.distance * 0.8 }
}

/** Who calls (for whose echo it is). */
const Callers = Game.Query({ selection: { position: Game.Query.read(Position), member: Game.Query.read(Member) } })

/** Companions: called up behind the caster, in her likeness; they act one after the other, the first a moment after the call. */
export const CastCompanions = Game.System("Shooter/CastCompanions", {
  queries: { callers: Callers },
  events: { cast: Game.System.readEvent(Cast) },
  commands: Command.allow(Command.spawns(Position, PrevPosition, Velocity, Body, Companion, Renderable))
}, ({ queries, events, commands }) => {
  for (const cast of events.cast.all()) {
    const effect = cast.effect
    if (effect.kind !== "companions") continue
    const caller = queries.callers.get(cast.caster)
    if (!caller.ok) continue
    const character = queries.callers.read(caller.value, "member").character
    const blow = castBlow(cast, effect)
    for (let index = 0; index < effect.count; index++) {
      const at = companionStart(cast.from, cast.direction, index, effect.count)
      commands.spawnIn(RunScope, Game.Command.spawn(
        [Position, at],
        [PrevPosition, at],
        [Velocity, { x: 0, y: 0 }],
        [Body, { radius: keep.radius }],
        [Companion, { faction: cast.faction, effect, blow, skill: cast.skill, index, remaining: effect.seconds, nextTick: 0.6 + (index * effect.tick) / effect.count, dealt: 0, facing: cast.direction }],
        [Renderable, { kind: "companion", character, radius: keep.radius }]
      ))
    }
  }
})

/** Every body a companion could throw at: on the field, with health. */
const Shootable = Game.Query({
  selection: { position: Game.Query.read(Position), hurtbox: Game.Query.read(Hurtbox), invulnerable: Game.Query.optional(Invulnerable) },
  with: [Health]
})

/**
 * Companions walk after the one on the field (their velocity: the bodies'
 * move carries them, see `IntegrateBodies`) and act every tick, from where
 * they are: the nearest enemy within reach (edge to edge) has a disc thrown
 * at it; with none, she is healed if hurt and close. One leaves once it has
 * dealt its share, or its time is up.
 */
export const UpdateCompanions = Game.System("Shooter/UpdateCompanions", {
  queries: {
    companions: Game.Query({ selection: { companion: Game.Query.write(Companion), position: Game.Query.read(Position), velocity: Game.Query.write(Velocity) } }),
    field: Game.Query({ selection: { position: Game.Query.read(Position), health: Game.Query.write(Health) }, with: [Player] }),
    bodies: Shootable
  },
  resources: { time: Game.System.readResource(Time) },
  events: { heal: Game.System.writeEvent(Heal), zap: Game.System.writeEvent(Zap) },
  commands: Command.allow(Command.spawns(Disc), Command.despawns(Companion))
}, ({ queries, resources, events, commands }) => {
  const dt = resources.time.get().dt
  const companions = matches(queries.companions)
  if (companions.length === 0) return
  const [field] = matches(queries.field)
  const bodies = matches(queries.bodies)
  for (const entity of companions) {
    const companion = queries.companions.read(entity, "companion")
    const { effect } = companion
    const at = queries.companions.read(entity, "position")
    // Walking after her, never faster than `follow`, easing to a stop a little way off her.
    let facing = companion.facing
    if (field !== undefined) {
      const away = subtract(queries.field.read(field, "position"), at)
      const distance = Ops.hypot(away.x, away.y)
      const speed = Math.min(effect.follow, Math.max(0, distance - keep.distance) * 4)
      const direction = normalizeOr(away, facing)
      queries.companions.write(entity, "velocity", { x: direction.x * speed, y: direction.y * speed })
      if (speed > 1) facing = direction
    } else queries.companions.write(entity, "velocity", { x: 0, y: 0 })
    let nextTick = companion.nextTick - dt
    let dealt = companion.dealt
    if (nextTick <= 1e-9 && field !== undefined) {
      nextTick += effect.tick
      const her = queries.field.read(field, "position")
      let target: (typeof bodies)[number] | undefined
      let nearest = Infinity
      for (const body of bodies) {
        const hurtbox = queries.bodies.read(body, "hurtbox")
        if (hurtbox.faction === companion.faction) continue
        const invulnerable = queries.bodies.read(body, "invulnerable")
        if (invulnerable !== undefined && invulnerable.remaining > 0) continue
        const where = queries.bodies.read(body, "position")
        const gap = Ops.hypot(where.x - at.x, where.y - at.y) - hurtbox.radius
        if (gap <= effect.radius && gap < nearest) {
          target = body
          nearest = gap
        }
      }
      if (target !== undefined) {
        const where = queries.bodies.read(target, "position")
        const toward = normalizeOr(subtract(where, at), facing)
        commands.spawnIn(RunScope, makeDisc(at, {
          thrower: Game.Entity.handle(entity, Position),
          faction: companion.faction,
          radius: disc.radius,
          blow: companion.blow,
          speed: effect.shotSpeed,
          direction: toward,
          phase: "out",
          range: effect.radius + disc.beyond,
          hover: 0,
          hoverTick: 0,
          nextTick: 0,
          back: 0,
          hit: [],
          bounces: 0
        }))
        events.zap.emit({ path: [at, where], heal: false, skill: companion.skill })
        facing = toward
        dealt += effect.power
      } else {
        const health = queries.field.read(field, "health")
        const close = Ops.hypot(her.x - at.x, her.y - at.y) <= effect.healRadius
        if (effect.heal > 0 && close && health.current > 0 && health.current < health.max) {
          const amount = Math.min(health.max - health.current, (health.max * effect.heal) / 100)
          queries.field.write(field, "health", { current: health.current + amount, max: health.max })
          events.heal.emit({ at: her, amount })
          events.zap.emit({ path: [at, her], heal: true, skill: companion.skill })
        }
      }
    }
    const remaining = companion.remaining - dt
    if (remaining <= 0 || dealt >= effect.budget - 1e-9) commands.despawn(entity)
    else queries.companions.write(entity, "companion", { ...companion, remaining, nextTick, dealt, facing })
  }
})
