/**
 * Guards (see `GuardEffect` and docs/elements.md, "Guarding"): a ring of
 * stone bursts out as it is cast, then a guard is raised over a moment, its
 * caster rooted (`Raising`: she cannot dash, and she can be hit; lost if she
 * leaves the field), then the team holds stone plates (`Guard`), worn by
 * whoever is on the field. `ApplyDamage` spends a plate on an enemy blow on
 * her (burns and bursts pass through), which takes nothing of it and
 * shatters (a `PlateShatter`, carried out by `ShatterPlates`): its blow lands
 * around her, and the attacker's break bar fills.
 */
import * as Command from "@typeonce/ritmo/Command"
import { matches } from "./matches.ts"
import { blow, Cast, Enemy, Explosion, Game, Guard, Guarded, Health, Hitbox, Member, Player, Poise, PlateShatter, Position, Raising, RunScope, Time, Tuning } from "../schema.ts"
import type { Faction, GuardValue } from "../schema.ts"
import { damageDealt } from "./build.ts"
import { poiseOf } from "./poise.ts"
import { castBlow } from "./skills.ts"

/** No plates: how a run starts. */
export const noGuard: GuardValue = { plates: 0, effect: null, atk: 0, charges: false }

const Casters = Game.Query({ selection: { position: Game.Query.read(Position) }, with: [Member] })

/** Guards cast: a ring of stone bursts out around the caster, throwing back what crowds her, and she starts raising (casting again while raising starts over). */
export const CastGuards = Game.System("Shooter/CastGuards", {
  queries: { casters: Casters },
  events: { cast: Game.System.readEvent(Cast), explosion: Game.System.writeEvent(Explosion) },
  commands: Command.allow(Command.spawns(Hitbox), Command.inserts(Raising))
}, ({ queries, events, commands }) => {
  for (const cast of events.cast.all()) {
    const effect = cast.effect
    if (effect.kind !== "guard") continue
    const { shove } = effect
    commands.spawnIn(RunScope, Game.Command.spawn([Hitbox, {
      area: { kind: "circle", center: cast.from, radius: shove.radius },
      faction: cast.faction,
      blow: castBlow(cast, { ...effect, power: shove.power, knockback: shove.knockback }),
      remaining: 0.08,
      hit: []
    }]))
    events.explosion.emit({ at: cast.from, radius: shove.radius, faction: cast.faction, kind: "upheaval", heavy: effect.heavy, element: effect.element })
    const caster = queries.casters.get(cast.caster)
    if (!caster.ok) continue
    commands.insert(caster.value, [Raising, { remaining: effect.raise, effect, atk: cast.atk, charges: cast.charges }])
  }
})

/**
 * Raising guards: rooted while the stone gathers (see `ControlPlayer` and
 * `UseBasicAttack`; she cannot dash meanwhile); once raised, the team holds
 * the guard's plates. A member who left the field loses it.
 */
export const RaiseGuards = Game.System("Shooter/RaiseGuards", {
  queries: {
    raising: Game.Query({
      selection: { raising: Game.Query.write(Raising), player: Game.Query.optional(Player), position: Game.Query.optional(Position) },
      with: [Member]
    })
  },
  resources: { time: Game.System.readResource(Time), guard: Game.System.writeResource(Guard) },
  events: { guarded: Game.System.writeEvent(Guarded) },
  commands: Command.allow(Command.removes(Raising))
}, ({ queries, resources, events, commands }) => {
  const dt = resources.time.get().dt
  for (const entity of matches(queries.raising)) {
    const raising = queries.raising.read(entity, "raising")
    const position = queries.raising.read(entity, "position")
    const lost = queries.raising.read(entity, "player") === undefined || position === undefined
    const remaining = raising.remaining - dt
    if (lost || remaining <= 1e-9) commands.remove(entity, Raising)
    if (lost) continue
    if (remaining > 1e-9) {
      queries.raising.write(entity, "raising", { ...raising, remaining })
      continue
    }
    resources.guard.set({ plates: raising.effect.plates, effect: raising.effect, atk: raising.atk, charges: raising.charges })
    events.guarded.emit({ at: position, kind: "raised" })
  }
})

/** Whether a plate takes `blow` on a body: an enemy's blow (not a burn or a burst) on the one on the field, with plates left. */
export const plateTakes = (guard: GuardValue, onField: boolean, faction: Faction | null, periodic: boolean): boolean =>
  onField && faction === "enemy" && !periodic && guard.plates > 0 && guard.effect !== null

const Breakable = Game.Query({ selection: { position: Game.Query.read(Position), enemy: Game.Query.read(Enemy), health: Game.Query.read(Health), poise: Game.Query.write(Poise) } })

/** Plates shattering: their blow lands around where they broke, and the attacker's break bar fills (a full one breaks, see `BuildPoise`). */
export const ShatterPlates = Game.System("Shooter/ShatterPlates", {
  queries: { shatters: Game.Query({ selection: { shatter: Game.Query.read(PlateShatter) } }), breakable: Breakable },
  resources: { tuning: Game.System.readResource(Tuning) },
  events: { guarded: Game.System.writeEvent(Guarded) },
  commands: Command.allow(Command.spawns(Hitbox), Command.despawns(PlateShatter))
}, ({ queries, resources, events, commands }) => {
  const tuning = resources.tuning.get()
  for (const entity of matches(queries.shatters)) {
    commands.despawn(entity)
    const { at, effect, atk, charges, attacker } = queries.shatters.read(entity, "shatter")
    commands.spawnIn(RunScope, Game.Command.spawn([Hitbox, {
      area: { kind: "circle", center: at, radius: effect.radius },
      faction: "player",
      blow: blow({
        damage: damageDealt(atk, effect.power),
        knockback: effect.knockback,
        charges,
        hitStop: effect.hitStop,
        heavy: effect.heavy,
        element: effect.element === null ? null : { id: effect.element, atk }
      }),
      remaining: 0.05,
      hit: []
    }]))
    events.guarded.emit({ at, kind: "shattered" })
    if (attacker === null || effect.breakFill <= 0) continue
    const struck = queries.breakable.get(attacker)
    if (!struck.ok) continue
    const target = struck.value
    const bar = poiseOf(tuning, queries.breakable.read(target, "enemy").kind, queries.breakable.read(target, "health").max, queries.breakable.read(target, "enemy").champion)
    if (bar > 0 && queries.breakable.read(target, "poise").broken <= 0) queries.breakable.update(target, "poise", (current) => ({ ...current, current: Math.min(bar, current.current + bar * effect.breakFill), quiet: 0 }))
  }
})
