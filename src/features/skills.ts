/**
 * Skills: Space uses the special slot, Shift the ultimate slot (each
 * character's own, see `resolveBuild`; the skills themselves are in
 * `Tuning.skills`). Effects deal their `power` as a percentage of the
 * caster's ATK. A skill may make its user briefly invulnerable (every
 * ultimate does, so it doubles as an escape).
 *
 * `UseSkills` checks each slot's input, cooldown, and energy cost and emits a
 * `Cast`. One system per effect kind carries casts out, reusing the combat
 * pipeline: every effect lands as a `Hitbox`. So a new skill is data, a new
 * kind of effect is one more system here, and anything that emits `Cast`
 * (a future enemy caster) gets the same effects.
 *
 * Landed attacks and specials fill energy from a shared action budget
 * (`ApplyDamage`). Ultimates, burns, pools, and passive effects do not.
 *
 * An ultimate has its moment first (see `UltimateMoment`): the world stands
 * still as she calls it up, then it goes off (`ReleaseUltimates`). A skill
 * that takes her off the ground (a plunge, a leap) keeps her in the air for
 * a moment (`Airborne`), acting on landing (`LandAirborne`).
 */
import * as Command from "@typeonce/ritmo/Command"
import { matches } from "./matches.ts"
import { sweepCircle } from "@typeonce/ritmo-math/Collide2"
import { add, clampLength, length as lengthOf, normalizeOr, rotate, scale, subtract, type Vec2 } from "@typeonce/ritmo-math/Vec2"
import * as Ops from "@typeonce/ritmo/Ops"
import { blast, bySlot, lob, nova } from "../content/skills.ts"
import type { BarrageEffect, SkillEffect, SkillId, SkillSlot, SkillSpec } from "../content/skills.ts"
import {
  Aim,
  Airborne,
  Arrival,
  blow,
  Body,
  Cast,
  Challenge,
  CombatStats,
  Controls,
  Damage,
  Enemy,
  Energy,
  Explosion,
  Facing,
  Game,
  Ground,
  Health,
  Hitbox,
  HitStop,
  Hurtbox,
  Impact,
  Invulnerable,
  Knockback,
  Lobbed,
  Member,
  noUltimateMoment,
  Player,
  Position,
  Projectile,
  RunScope,
  Skills,
  SlowMotion,
  Time,
  Tuning,
  UltimateCalled,
  UltimateMoment,
  Vortex
} from "../schema.ts"
import type { Blow, CastValue, SkillsValue } from "../schema.ts"
import { damageDealt } from "./build.ts"
import { makeGround } from "./ground.ts"
import { hopLanding, knockbackTaken, lowWallBoxes, tallWallBoxes, Walls, wallBoxes } from "./motion.ts"
import { paceOf } from "./time.ts"

export const initialSkills = (build: { readonly skills: { readonly [Slot in SkillSlot]: SkillId } }): SkillsValue =>
  bySlot((slot) => ({ skill: build.skills[slot], cooldown: 0 }))

/**
 * How a skill is aimed: along a direction (reaching `reach`), at a point
 * within `range`, where she faces (as she stands: nothing to aim, so it
 * reads the same with a stick as with a mouse), or not at all (it goes off
 * around the caster).
 */
export type SkillAim =
  | { readonly kind: "direction"; readonly reach: number }
  | { readonly kind: "point"; readonly range: number }
  | { readonly kind: "facing" }
  | { readonly kind: "self" }

export const skillAim = (effect: SkillEffect): SkillAim => {
  switch (effect.kind) {
    case "cut":
    case "fault":
      return { kind: "direction", reach: effect.length }
    case "barrier":
      // A wall goes up across her aim, ahead of her; a ring around her, with nothing to aim.
      return effect.shape.kind === "wall" ? { kind: "direction", reach: effect.shape.ahead } : { kind: "self" }
    case "blast":
      return { kind: "direction", reach: effect.radius }
    case "plunge":
    case "leap":
      // She sweeps where she faces, or leaps back from it: never toward a cursor or an assisted target.
      return { kind: "facing" }
    case "vortex":
      // A whirl with no range is set down at her feet.
      return effect.maxRange > 0 ? { kind: "point", range: effect.maxRange } : { kind: "self" }
    case "lob":
    case "barrage":
      return { kind: "point", range: effect.maxRange }
    case "nova":
    case "totem":
    // Companions find their own targets.
    case "companions":
    case "thunderclap":
    case "guard":
    // A mantle wraps the one on the field; a lift takes what is around her.
    case "mantle":
    case "lift":
    case "earthrise":
    // A ring of fire around her, a pyre where she stands.
    case "emberRing":
    case "pyre":
    // A dome goes over her, a turn finds the toughest: nothing to aim.
    case "dome":
    case "turn":
    case "quake":
    // Splinters fly every way, from her or from her blows.
    case "splinters":
    // Thunder goes through her, her gun runs hot: nothing to aim.
    case "overcharge":
    case "overdrive":
      return { kind: "self" }
  }
}

/** Where an effect aimed at a point (a lob, a whirl, a volley) from `from` toward `at` goes: `at`, clamped to its range. */
export const lobTarget = (effect: { readonly maxRange: number }, from: Vec2, at: Vec2): Vec2 => {
  const offset = clampLength(subtract(at, from), effect.maxRange)
  return { x: from.x + offset.x, y: from.y + offset.y }
}

/** Where each shell of a volley aimed at `target` (along `direction`) lands: the first on it, the others evenly on a ring `spread` around it. */
export const barrageTargets = (effect: BarrageEffect, target: Vec2, direction: Vec2): ReadonlyArray<Vec2> =>
  Array.from({ length: effect.shells }, (_, index) => {
    if (index === 0) return target
    const around = rotate(scale(direction, effect.spread), ((index - 1) / (effect.shells - 1)) * Math.PI * 2)
    return { x: target.x + around.x, y: target.y + around.y }
  })

/** How far a slot is from ready, 0 (ready) to 1: the larger of the cooldown left and the energy missing. */
export const skillRecharge = (spec: SkillSpec, cooldown: number, energy: number): number => {
  const waiting = spec.cooldown > 0 ? cooldown / spec.cooldown : 0
  const missing = spec.energy > 0 ? Math.max(0, 1 - energy / spec.energy) : 0
  return Math.min(1, Math.max(waiting, missing))
}

/**
 * In practice (the Training Ground, Enemy Practice) every skill is always
 * ready: the team's energy stays full and no cooldown holds, so a kit can
 * be tried over and over.
 */
export const ReadySkillsInPractice = Game.System("Shooter/ReadySkillsInPractice", {
  queries: { team: Game.Query({ selection: { skills: Game.Query.write(Skills), energy: Game.Query.write(Energy) }, with: [Member] }) },
  resources: { tuning: Game.System.readResource(Tuning), challenge: Game.System.readResource(Challenge) }
}, ({ queries, resources }) => {
  const tuning = resources.tuning.get()
  const kind = tuning.challenges[resources.challenge.get()].objective.kind
  if (kind !== "training" && kind !== "practice") return
  const max = tuning.energy.max
  for (const entity of matches(queries.team)) {
    if (queries.team.read(entity, "energy").current < max) queries.team.write(entity, "energy", { current: max })
    const skills = queries.team.read(entity, "skills")
    if (skills.special.cooldown > 0 || skills.ultimate.cooldown > 0) queries.team.write(entity, "skills", bySlot((slot) => ({ ...skills[slot], cooldown: 0 })))
  }
})

/**
 * Uses the skill of each slot pressed this step, once it is off cooldown and
 * the player has the energy for it: not in the air, nor while coming in
 * after a fall. A skill aimed where she faces goes that way; others toward
 * the input's point. An ultimate has its moment first (see
 * `UltimateMoment`): the world stands still, and it goes off after.
 */
export const UseSkills = Game.System("Shooter/UseSkills", {
  queries: {
    player: Game.Query({
      selection: {
        position: Game.Query.read(Position),
        aim: Game.Query.read(Aim),
        facing: Game.Query.read(Facing),
        member: Game.Query.read(Member),
        skills: Game.Query.write(Skills),
        energy: Game.Query.write(Energy),
        stats: Game.Query.read(CombatStats),
        invulnerable: Game.Query.write(Invulnerable),
        airborne: Game.Query.optional(Airborne)
      },
      with: [Player]
    })
  },
  resources: {
    controls: Game.System.readResource(Controls),
    tuning: Game.System.readResource(Tuning),
    time: Game.System.readResource(Time),
    arrival: Game.System.readResource(Arrival),
    moment: Game.System.writeResource(UltimateMoment),
    hitStop: Game.System.writeResource(HitStop)
  },
  events: { cast: Game.System.writeEvent(Cast), called: Game.System.writeEvent(UltimateCalled) }
}, ({ queries, resources, events }) => {
  const controls = resources.controls.get()
  const tuning = resources.tuning.get()
  const dt = resources.time.get().dt
  const held = resources.arrival.get().remaining > 0
  for (const entity of matches(queries.player)) {
    const from = queries.player.read(entity, "position")
    const slots = queries.player.read(entity, "skills")
    const grounded = queries.player.read(entity, "airborne") === undefined && !held
    let energy = queries.player.read(entity, "energy").current
    queries.player.write(entity, "skills", bySlot((slot) => {
      const { skill } = slots[slot]
      const spec: SkillSpec = tuning.skills[skill]
      const cooldown = Math.max(0, slots[slot].cooldown - dt)
      const input = controls.skills[slot]
      if (!input.pressed || !grounded || cooldown > 0 || energy < spec.energy) return { skill, cooldown }
      energy -= spec.energy
      if (spec.invulnerability > 0) queries.player.update(entity, "invulnerable", (current) => ({ remaining: Math.max(current.remaining, spec.invulnerability) }))
      const facing = skillAim(spec.effect).kind === "facing"
      const direction = facing ? queries.player.read(entity, "facing").direction : normalizeOr(subtract(input.at, from), queries.player.read(entity, "aim"))
      const cast: CastValue = {
        caster: Game.Entity.handle(entity, Position),
        faction: "player",
        atk: queries.player.read(entity, "stats").atk,
        skill,
        effect: spec.effect,
        from,
        at: facing ? { x: from.x + direction.x, y: from.y + direction.y } : input.at,
        direction,
        charges: spec.energy === 0,
        energyAction: spec.energy === 0 ? { key: `${entity}/${resources.time.get().step}/special`, base: tuning.energy.special } : undefined
      }
      const moment = tuning.ultimate.moment
      if (slot === "ultimate" && moment > 0) {
        // Its moment: the world stands still (a hit-stop) while she calls it up; it goes off after (`ReleaseUltimates`).
        const character = queries.player.read(entity, "member").character
        resources.moment.set({ remaining: moment, seconds: moment, cast: { ...cast, called: true }, character })
        resources.hitStop.update(({ remaining }) => ({ remaining: Math.max(remaining, moment) }))
        events.called.emit({ at: from, character, skill })
      } else events.cast.emit(cast)
      return { skill, cooldown: spec.cooldown }
    }))
    queries.player.write(entity, "energy", { current: energy })
  }
})

/**
 * An ultimate's moment running out: once the world moves again (the
 * moment's hit-stop over), the ultimate goes off where she called it. Runs
 * every step of a run not paused, hit-stop or not, right after the
 * hit-stop's own count (see `TickHitStop`), so the cast is carried out by
 * this step's casting systems.
 */
export const ReleaseUltimates = Game.System("Shooter/ReleaseUltimates", {
  resources: {
    moment: Game.System.writeResource(UltimateMoment),
    hitStop: Game.System.readResource(HitStop),
    time: Game.System.readResource(Time)
  },
  events: { cast: Game.System.writeEvent(Cast) }
}, ({ resources, events }) => {
  const moment = resources.moment.get()
  if (moment.cast === null) return
  const remaining = Math.max(0, moment.remaining - resources.time.get().dt)
  if (remaining > 1e-9 || resources.hitStop.get().remaining > 1e-9) {
    resources.moment.set({ ...moment, remaining })
    return
  }
  events.cast.emit(moment.cast)
  resources.moment.set(noUltimateMoment)
})

/**
 * In the air: once a body lands, what it carried goes off where it is (see
 * `Airborne`); one that left the field (switched out, fallen) loses it.
 * Runs first among the run's systems, so what lands is cast this step.
 */
export const LandAirborne = Game.System("Shooter/LandAirborne", {
  queries: {
    airborne: Game.Query({ selection: { airborne: Game.Query.write(Airborne), player: Game.Query.optional(Player), position: Game.Query.optional(Position) }, with: [Member] })
  },
  resources: { time: Game.System.readResource(Time) },
  events: { cast: Game.System.writeEvent(Cast) },
  commands: Command.allow(Command.removes(Airborne))
}, ({ queries, resources, events, commands }) => {
  const dt = resources.time.get().dt
  for (const entity of matches(queries.airborne)) {
    const airborne = queries.airborne.read(entity, "airborne")
    const remaining = airborne.remaining - dt
    if (remaining > 1e-9 && queries.airborne.read(entity, "player") !== undefined) {
      queries.airborne.write(entity, "airborne", { ...airborne, remaining })
      continue
    }
    // Landed: no more flying this step (see `ControlPlayer`).
    queries.airborne.write(entity, "airborne", { ...airborne, remaining: 0 })
    commands.remove(entity, Airborne)
    const at = queries.airborne.read(entity, "position")
    if (queries.airborne.read(entity, "player") === undefined || at === undefined) continue
    for (const cast of airborne.landing) events.cast.emit({ ...cast, from: at, at: { x: at.x + cast.direction.x, y: at.y + cast.direction.y }, landing: true })
  }
})

/** The blow of `effect` cast by `cast`'s caster: its power from their ATK, their passives behind it. */
export const castBlow = (cast: CastValue, effect: SkillEffect): Blow =>
  blow({
    damage: damageDealt(cast.atk, effect.power),
    knockback: effect.knockback,
    charges: cast.charges,
    energyAction: cast.energyAction,
    hitStop: effect.hitStop,
    heavy: effect.heavy,
    source: { attacker: cast.caster, ...(cast.skill === null ? {} : { label: { kind: "skill", skill: cast.skill } }) },
    element: effect.element === null ? null : { id: effect.element, atk: cast.atk }
  })

/** Casters that turn toward what they cut (facing it a moment too). */
const Turning = Game.Query({ selection: { position: Game.Query.read(Position), aim: Game.Query.write(Aim) } })
const Facers = Game.Query({ selection: { position: Game.Query.read(Position), facing: Game.Query.write(Facing) } })
/** Casters thrown along (a leap back, a dart), bodies that hop over low walls, and team members (who take to the air). */
const Leapers = Game.Query({ selection: { position: Game.Query.read(Position), knockback: Game.Query.write(Knockback) } })
const Hoppers = Game.Query({ selection: { position: Game.Query.read(Position), body: Game.Query.read(Body) } })
const TeamMembers = Game.Query({ selection: { position: Game.Query.read(Position), member: Game.Query.read(Member) } })

/** Cuts: a lane toward the aim that hits everything along it once, shortened by walls. */
export const CastCuts = Game.System("Shooter/CastCuts", {
  queries: { walls: Walls, turning: Turning, facers: Facers, leapers: Leapers },
  resources: { tuning: Game.System.readResource(Tuning) },
  events: { cast: Game.System.readEvent(Cast) },
  commands: Command.allow(Command.spawns(Ground, Hitbox))
}, ({ queries, resources, events, commands }) => {
  for (const cast of events.cast.all()) {
    const effect = cast.effect
    if (effect.kind !== "cut") continue
    const { from, direction } = cast
    const blocked = sweepCircle(from, scale(direction, effect.length), effect.width / 4, { boxes: wallBoxes(queries.walls) })
    const length = effect.length * (blocked?.time ?? 1)
    // What it leaves along its way: pools spaced down the lane, from a little ahead of the caster.
    if (effect.leaves !== null) {
      const spacing = effect.leaves.radius * 1.6
      for (let along = effect.leaves.radius; along <= length; along += spacing) {
        commands.spawnIn(RunScope, makeGround(effect.leaves, { x: from.x + direction.x * along, y: from.y + direction.y * along }, cast.atk, cast.charges))
      }
    }
    commands.spawnIn(RunScope, Game.Command.spawn([Hitbox, {
      area: { kind: "lane", origin: from, direction, length, halfWidth: effect.width / 2 },
      faction: cast.faction,
      blow: castBlow(cast, effect),
      remaining: effect.active,
      hit: [],
      pushAlong: direction
    }]))
    const caster = queries.turning.get(cast.caster)
    if (caster.ok) queries.turning.write(caster.value, "aim", direction)
    const facer = queries.facers.get(cast.caster)
    if (facer.ok) queries.facers.write(facer.value, "facing", { direction, hold: effect.active + 0.2 })
    // A dart: she is carried along it (a push, as a lunge is), as far as the cut reaches before a wall.
    const carried = Math.min(effect.carries, Math.max(0, length - effect.width / 4))
    const pushed = carried > 0 ? queries.leapers.get(cast.caster) : undefined
    if (pushed?.ok === true) {
      const push = scale(direction, carried * resources.tuning.get().knockback.decay)
      queries.leapers.update(pushed.value, "knockback", (knockback) => ({ x: knockback.x + push.x, y: knockback.y + push.y }))
    }
  }
})

/** Blasts: a cone fanning out from the caster toward the aim, driving what it hits away from her; she turns that way. */
export const CastBlasts = Game.System("Shooter/CastBlasts", {
  queries: { turning: Turning, facers: Facers },
  events: { cast: Game.System.readEvent(Cast) },
  commands: Command.allow(Command.spawns(Hitbox))
}, ({ queries, events, commands }) => {
  for (const cast of events.cast.all()) {
    const effect = cast.effect
    if (effect.kind !== "blast") continue
    const { from, direction } = cast
    commands.spawnIn(RunScope, Game.Command.spawn([Hitbox, {
      area: { kind: "cone", origin: from, direction, radius: effect.radius, halfAngle: (effect.arcDegrees * Math.PI) / 360 },
      faction: cast.faction,
      blow: castBlow(cast, effect),
      remaining: effect.active,
      hit: []
    }]))
    const caster = queries.turning.get(cast.caster)
    if (caster.ok) queries.turning.write(caster.value, "aim", direction)
    const facer = queries.facers.get(cast.caster)
    if (facer.ok) queries.facers.write(facer.value, "facing", { direction, hold: effect.active + 0.2 })
  }
})

/**
 * Plunges: she goes up, straight, then dives ahead where she faces (in
 * the air all the while, see `Airborne`), carrying the blast that goes off
 * as she lands (or the nova, see `PlungeEffect.lands`; see `LandAirborne`);
 * she keeps facing that way.
 */
export const CastPlunges = Game.System("Shooter/CastPlunges", {
  queries: { walls: Walls, facers: Facers, hoppers: Hoppers },
  events: { cast: Game.System.readEvent(Cast) },
  commands: Command.allow(Command.inserts(Airborne))
}, ({ queries, events, commands }) => {
  for (const cast of events.cast.all()) {
    const effect = cast.effect
    if (effect.kind !== "plunge") continue
    const { power, element, knockback, hitStop, heavy, radius, active, rise, dive, distance, lands } = effect
    const landing = lands === null
      ? blast({ radius, arcDegrees: 360, active, power, element, knockback, hitStop, heavy })
      : nova({ radius, active, power, element, knockback, hitStop, heavy, clearsProjectiles: lands.clearsProjectiles, heals: lands.heals })
    const caster = queries.facers.get(cast.caster)
    if (!caster.ok) continue
    const seconds = rise + dive
    queries.facers.write(caster.value, "facing", { direction: cast.direction, hold: seconds + active + 0.2 })
    // Where she comes down: over low walls in her way, never past a tall one or the arena's edge.
    const body = queries.hoppers.get(cast.caster)
    const to = body.ok
      ? hopLanding(cast.from, cast.direction, distance, queries.hoppers.read(body.value, "body").radius, tallWallBoxes(queries.walls), lowWallBoxes(queries.walls))
      : add(cast.from, scale(cast.direction, distance))
    commands.insert(caster.value, [Airborne, {
      remaining: seconds,
      seconds,
      kind: "plunge",
      dive: dive > 0 ? { seconds: dive, velocity: scale(subtract(to, cast.from), 1 / dive), to } : null,
      glide: null,
      landing: [{ ...cast, effect: landing }]
    }])
  }
})

/**
 * Leaps: a burst around the caster (driving what it hits away), the pool
 * left where she stood, and the caster thrown back, away from where she
 * faces (a push that carries her `distance`, see `Tuning.knockback`), in
 * the air meanwhile.
 */
export const CastLeaps = Game.System("Shooter/CastLeaps", {
  queries: { leapers: Leapers, teamMembers: TeamMembers, facers: Facers },
  resources: { tuning: Game.System.readResource(Tuning) },
  events: { cast: Game.System.readEvent(Cast), explosion: Game.System.writeEvent(Explosion) },
  commands: Command.allow(Command.spawns(Ground, Hitbox), Command.inserts(Airborne))
}, ({ queries, resources, events, commands }) => {
  const decay = resources.tuning.get().knockback.decay
  for (const cast of events.cast.all()) {
    const effect = cast.effect
    if (effect.kind !== "leap") continue
    const at = cast.from
    commands.spawnIn(RunScope, Game.Command.spawn([Hitbox, {
      area: { kind: "circle", center: at, radius: effect.radius },
      faction: cast.faction,
      blow: castBlow(cast, effect),
      remaining: effect.active,
      hit: []
    }]))
    if (effect.leaves !== null) commands.spawnIn(RunScope, makeGround(effect.leaves, at, cast.atk, cast.charges))
    events.explosion.emit({ at, radius: effect.radius, faction: cast.faction, kind: "nova", heavy: effect.heavy, element: effect.element, skill: cast.skill })
    const caster = queries.leapers.get(cast.caster)
    if (caster.ok) {
      const away = scale(cast.direction, -effect.distance * decay)
      queries.leapers.update(caster.value, "knockback", (push) => ({ x: push.x + away.x, y: push.y + away.y }))
      if (effect.air > 0 && queries.teamMembers.get(cast.caster).ok) commands.insert(caster.value, [Airborne, { remaining: effect.air, seconds: effect.air, kind: "leap", dive: null, glide: null, landing: [] }])
      // She keeps facing the way she was as she flies back.
      const facer = queries.facers.get(cast.caster)
      if (facer.ok) queries.facers.write(facer.value, "facing", { direction: cast.direction, hold: effect.air + 0.1 })
    }
  }
})

/** Lobbed skills: thrown toward the aim, clamped to their range, over walls. */
export const CastLobs = Game.System("Shooter/CastLobs", {
  events: { cast: Game.System.readEvent(Cast) },
  commands: Command.allow(Command.spawns(Lobbed))
}, ({ events, commands }) => {
  for (const cast of events.cast.all()) {
    const effect = cast.effect
    if (effect.kind !== "lob") continue
    commands.spawnIn(RunScope, Game.Command.spawn([Lobbed, {
      from: cast.from,
      to: lobTarget(effect, cast.from, cast.at),
      faction: cast.faction,
      effect,
      blow: castBlow(cast, effect),
      elapsed: 0
    }]))
  }
})

/**
 * Volleys: a shell lobbed at each of their targets (see `barrageTargets`),
 * one after the other, each landing and exploding like a lobbed skill.
 */
export const CastBarrages = Game.System("Shooter/CastBarrages", {
  events: { cast: Game.System.readEvent(Cast) },
  commands: Command.allow(Command.spawns(Lobbed))
}, ({ events, commands }) => {
  for (const cast of events.cast.all()) {
    const effect = cast.effect
    if (effect.kind !== "barrage") continue
    const { power, element, knockback, hitStop, heavy, flightTime, fuse, radius, leaves } = effect
    const blow = castBlow(cast, effect)
    barrageTargets(effect, lobTarget(effect, cast.from, cast.at), cast.direction).forEach((to, index) => {
      // Each shell is already aimed: its range is just how far it flies.
      const shell = lob({ power, element, knockback, hitStop, heavy, flightTime, fuse, radius, leaves, maxRange: lengthOf(subtract(to, cast.from)) })
      commands.spawnIn(RunScope, Game.Command.spawn([Lobbed, { from: cast.from, to, faction: cast.faction, effect: shell, blow, elapsed: -index * effect.interval }]))
    })
  }
})

/**
 * Whirls: set down at the aim, clamped to their range; their first strike
 * comes at once. One she soars on (see `SoarSpec`), used as a skill, carries
 * her up into the air above it, to glide down where she steers.
 */
export const CastVortices = Game.System("Shooter/CastVortices", {
  queries: { teamMembers: TeamMembers },
  events: { cast: Game.System.readEvent(Cast) },
  commands: Command.allow(Command.spawns(Vortex), Command.inserts(Airborne))
}, ({ queries, events, commands }) => {
  for (const cast of events.cast.all()) {
    const effect = cast.effect
    if (effect.kind !== "vortex") continue
    const soar = effect.soar
    const rider = soar !== null && cast.skill !== null && cast.landing !== true ? queries.teamMembers.get(cast.caster) : undefined
    if (soar !== null && rider?.ok === true) {
      const seconds = soar.rise + soar.hang + soar.glide
      commands.insert(rider.value, [Airborne, { remaining: seconds, seconds, kind: "soar", dive: null, glide: { rise: soar.rise, seconds: soar.glide, speed: soar.speed }, landing: [] }])
    }
    commands.spawnIn(RunScope, Game.Command.spawn([Vortex, {
      center: lobTarget(effect, cast.from, cast.at),
      faction: cast.faction,
      effect,
      blow: castBlow(cast, effect),
      remaining: effect.seconds,
      nextTick: 0
    }]))
  }
})

/**
 * Whirls strike every tick: each body of the other side within reach is
 * pulled toward the center, and takes the blow when the whirl has power.
 * The pull is a push toward it sized to close `pull` of the distance (with
 * the glide of a swept body, see `Tuning.elements.swept.decay`; a body that
 * is pushed less, or not swept, comes less far), so bodies gather without
 * being flung past the center. A whirl with no power lands no blow at all
 * (no flash, no number): only the pull.
 */
export const UpdateVortices = Game.System("Shooter/UpdateVortices", {
  queries: {
    vortices: Game.Query({ selection: { vortex: Game.Query.write(Vortex) } }),
    targets: Game.Query({
      selection: {
        position: Game.Query.read(Position),
        hurtbox: Game.Query.read(Hurtbox),
        invulnerable: Game.Query.optional(Invulnerable),
        knockback: Game.Query.write(Knockback),
        enemy: Game.Query.optional(Enemy)
      },
      with: [Health]
    })
  },
  resources: { tuning: Game.System.readResource(Tuning), time: Game.System.readResource(Time) },
  events: { damage: Game.System.writeEvent(Damage) },
  commands: Command.allow(Command.despawns(Vortex))
}, ({ queries, resources, events, commands }) => {
  const dt = resources.time.get().dt
  const tuning = resources.tuning.get()
  const decay = tuning.elements.swept.decay
  for (const entity of matches(queries.vortices)) {
    const vortex = queries.vortices.read(entity, "vortex")
    const { effect, center } = vortex
    // What its strikes carry: the element it took on, else its own.
    const struck: Blow = { ...vortex.blow, knockback: 0 }
    let nextTick = vortex.nextTick - dt
    if (nextTick <= 1e-9) {
      nextTick += effect.tick
      for (const target of matches(queries.targets)) {
        const hurtbox = queries.targets.read(target, "hurtbox")
        if (hurtbox.faction === vortex.faction) continue
        const invulnerable = queries.targets.read(target, "invulnerable")
        if (invulnerable !== undefined && invulnerable.remaining > 0) continue
        const at = queries.targets.read(target, "position")
        const distance = Ops.hypot(center.x - at.x, center.y - at.y)
        if (distance > effect.radius + hurtbox.radius) continue
        const direction = normalizeOr(subtract(center, at), { x: 0, y: 0 })
        const found = queries.targets.read(target, "enemy")
        const enemy = found !== undefined ? found.kind : undefined
        const push = effect.pull * distance * decay * knockbackTaken(tuning, enemy, found !== undefined && found.champion)
        queries.targets.update(target, "knockback", (current) => ({ x: current.x + direction.x * push, y: current.y + direction.y * push }))
        if (effect.power <= 0) continue
        events.damage.emit({ target: Game.Entity.handle(target, Health), faction: vortex.faction, direction, blow: struck })
      }
    }
    const remaining = vortex.remaining - dt
    if (remaining <= 0) commands.despawn(entity)
    else queries.vortices.write(entity, "vortex", { ...vortex, remaining, nextTick })
  }
})

/** Lobbed skills fly to their target, sit out the fuse, then explode into a circular hitbox, leaving their pool, if any. */
export const UpdateLobbed = Game.System("Shooter/UpdateLobbed", {
  queries: { lobbed: Game.Query({ selection: { lobbed: Game.Query.write(Lobbed) } }) },
  resources: { time: Game.System.readResource(Time), slowMotion: Game.System.readResource(SlowMotion) },
  events: { explosion: Game.System.writeEvent(Explosion) },
  commands: Command.allow(Command.spawns(Ground, Hitbox), Command.despawns(Lobbed))
}, ({ queries, resources, events, commands }) => {
  const dt = resources.time.get().dt
  for (const entity of matches(queries.lobbed)) {
    const lobbed = queries.lobbed.read(entity, "lobbed")
    const { effect } = lobbed
    // An enemy's bomb flies at the enemies' pace (slower in slow motion).
    const elapsed = lobbed.elapsed + dt * paceOf(resources.slowMotion.get(), lobbed.faction)
    if (elapsed < effect.flightTime + effect.fuse) {
      queries.lobbed.write(entity, "lobbed", { ...lobbed, elapsed })
      continue
    }
    commands.despawn(entity)
    commands.spawnIn(RunScope, Game.Command.spawn([Hitbox, {
      area: { kind: "circle", center: lobbed.to, radius: effect.radius },
      faction: lobbed.faction,
      blow: lobbed.blow,
      remaining: 0.05,
      hit: []
    }]))
    if (effect.leaves !== null) commands.spawnIn(RunScope, makeGround(effect.leaves, lobbed.to, lobbed.blow.element?.atk ?? 0, lobbed.faction === "player"))
    events.explosion.emit({ at: lobbed.to, radius: effect.radius, faction: lobbed.faction, kind: "blast", heavy: effect.heavy, element: effect.element, ...(lobbed.skill == null ? {} : { skill: lobbed.skill }) })
  }
})

/**
 * Novas: a blast around the caster that knocks everything back, and can
 * clear the other side's projectiles inside it.
 */
export const CastNovas = Game.System("Shooter/CastNovas", {
  queries: { projectiles: Game.Query({ selection: { position: Game.Query.read(Position), projectile: Game.Query.read(Projectile) } }) },
  events: { cast: Game.System.readEvent(Cast), explosion: Game.System.writeEvent(Explosion), impact: Game.System.writeEvent(Impact) },
  commands: Command.allow(Command.spawns(Hitbox), Command.despawns(Projectile))
}, ({ queries, events, commands }) => {
  for (const cast of events.cast.all()) {
    const effect = cast.effect
    if (effect.kind !== "nova") continue
    const at = cast.from
    commands.spawnIn(RunScope, Game.Command.spawn([Hitbox, {
      area: { kind: "circle", center: at, radius: effect.radius },
      faction: cast.faction,
      blow: castBlow(cast, effect),
      remaining: effect.active,
      hit: []
    }]))
    events.explosion.emit({ at, radius: effect.radius, faction: cast.faction, kind: "nova", heavy: effect.heavy, element: effect.element, skill: cast.skill })
    if (!effect.clearsProjectiles) continue
    for (const entity of matches(queries.projectiles)) {
      const projectile = queries.projectiles.read(entity, "projectile")
      if (projectile.faction === cast.faction) continue
      const position = queries.projectiles.read(entity, "position")
      if ((position.x - at.x) ** 2 + (position.y - at.y) ** 2 > effect.radius * effect.radius) continue
      commands.despawn(entity)
      events.impact.emit({ at: position, faction: projectile.faction, wall: false, shielded: false })
    }
  }
})
