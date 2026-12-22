/**
 * The controlled character (the team member on the field, see
 * `features/team.ts`): running at her speed, aiming, facing, and dashing.
 */
import { matches } from "./matches.ts"
import { clampLength, length, moveToward, normalizeOr, scale, subtract } from "@typeonce/ritmo-math/Vec2"
import { Action, Aim, Airborne, Arrival, CombatStats, Controls, Dash, Facing, Game, Invulnerable, Member, Overcharged, Passives, Player, Position, Raising, Time, Tuning, Velocity, BasicAttack } from "../schema.ts"
import { charging } from "./basic-attack.ts"
import { attackOf, dashOf, traitsIn } from "./build.ts"

/**
 * Turns controls into aim, facing, and velocity. She aims at the cursor
 * (or the touch aim) but faces where she runs, as in Death's Door, except
 * while an attack or a skill holds her facing the way it went (see
 * `Facing`). While a move recovers she runs slower, or stands for a heavy
 * one (see `BasicAttackValue.slowed`), and stands while raising a guard
 * (see `Raising`), in the air (see `Airborne`), or held coming in after a
 * fall (see `Arrival`): no dash then, and a dash press is dropped, not kept
 * for later. A dash moves the player a fixed distance
 * over a fixed time in a committed direction: the movement input, or the
 * way she faces when standing still. Its displacement is exact regardless
 * of the step length, because the last dash step only covers the time left.
 */
export const ControlPlayer = Game.System("Shooter/ControlPlayer", {
  queries: {
    player: Game.Query({
      selection: {
        position: Game.Query.read(Position),
        velocity: Game.Query.write(Velocity),
        aim: Game.Query.write(Aim),
        facing: Game.Query.write(Facing),
        dash: Game.Query.write(Dash),
        invulnerable: Game.Query.write(Invulnerable),
        basicAttack: Game.Query.read(BasicAttack),
        stats: Game.Query.read(CombatStats),
        raising: Game.Query.optional(Raising),
        airborne: Game.Query.optional(Airborne),
        overcharged: Game.Query.optional(Overcharged),
        member: Game.Query.read(Member),
        passives: Game.Query.optional(Passives)
      },
      with: [Player]
    })
  },
  resources: {
    controls: Game.System.readResource(Controls),
    tuning: Game.System.readResource(Tuning),
    time: Game.System.readResource(Time),
    arrival: Game.System.readResource(Arrival)
  },
  events: { action: Game.System.writeEvent(Action) }
}, ({ queries, resources, events }) => {
  const controls = resources.controls.get()
  const tuning = resources.tuning.get()
  const dt = resources.time.get().dt
  for (const entity of matches(queries.player)) {
    // Her own dash (see `dashOf`): how many, how far, how soon back, how long untouchable.
    const own = dashOf(tuning, queries.player.read(entity, "member").character, traitsIn(queries.player.read(entity, "passives")))
    const dashSpeed = own.distance / own.duration
    // Overcharged (see `OverchargeEffect`): quicker, and a spent dash comes back all but at once.
    const surge = queries.player.read(entity, "overcharged")?.effect ?? null
    const recharge = surge === null ? own.cooldown : Math.min(own.cooldown, surge.dash)
    const position = queries.player.read(entity, "position")
    const aim = normalizeOr(subtract(controls.aimPoint, position), queries.player.read(entity, "aim"))
    queries.player.write(entity, "aim", aim)
    const facing = queries.player.read(entity, "facing")
    const hold = Math.max(0, facing.hold - dt)
    const faces = hold <= 0 && length(controls.move) > 0 ? normalizeOr(controls.move, facing.direction) : facing.direction
    queries.player.write(entity, "facing", { direction: faces, hold })

    const dash = queries.player.read(entity, "dash")
    let remaining = dash.remaining
    let direction = dash.direction
    // Spent charges come back one at a time.
    let charges = Math.min(own.charges, dash.charges)
    let cooldown = charges < own.charges ? Math.min(dash.cooldown, recharge) - dt : 0
    if (charges < own.charges && cooldown <= 0) {
      charges += 1
      cooldown = charges < own.charges ? cooldown + recharge : 0
    }
    // Raising a guard, in the air, or held coming in after a fall, she stands: a dash under way stops, and a press is dropped.
    const rooted = queries.player.read(entity, "raising") !== undefined || queries.player.read(entity, "airborne") !== undefined || resources.arrival.get().remaining > 0
    if (rooted) remaining = 0
    let buffered = rooted ? 0 : controls.dashPressed ? own.inputBuffer : Math.max(0, dash.buffered - dt)
    let since = dash.since === null ? null : dash.since + dt
    let perfect = dash.perfect
    let from = dash.from

    if (remaining <= 0 && buffered > 0 && charges > 0) {
      direction = normalizeOr(controls.move, faces)
      remaining = own.duration
      events.action.emit({ kind: "dash", at: position })
      if (cooldown <= 0) cooldown = recharge
      charges -= 1
      buffered = 0
      since = 0
      perfect = false
      from = position
      const invulnerable = queries.player.read(entity, "invulnerable").remaining
      queries.player.write(entity, "invulnerable", { remaining: Math.max(invulnerable, own.invulnerability) })
    }

    if (remaining > 0) {
      const covered = Math.min(dt, remaining)
      remaining -= covered
      queries.player.write(entity, "velocity", scale(direction, dashSpeed * covered / dt))
    } else {
      // Leaving a dash keeps some momentum, then normal running takes over.
      const runSpeed = queries.player.read(entity, "stats").speed * (surge === null ? 1 : surge.speed)
      const carried = clampLength(queries.player.read(entity, "velocity"), Math.max(runSpeed, dashSpeed * own.exitSpeedFactor))
      // Charging a power attack slows the player down, and so does a move recovering.
      const attack = queries.player.read(entity, "basicAttack")
      const spec = attackOf(tuning, attack.attack)
      const charge = spec.power !== null && charging(spec, attack) ? spec.power.moveSpeedMultiplier : 1
      const air = queries.player.read(entity, "airborne") ?? null
      // Gliding down (see `SoarSpec`), she steers as she runs, at the glide's speed.
      const gliding = air !== null && air.glide !== null && air.remaining > 0 && air.remaining <= air.glide.seconds + 1e-9
      const speed = gliding ? air.glide!.speed : rooted ? 0 : runSpeed * charge * (attack.cooldown > 0 ? attack.slowed : 1)
      const target = scale(controls.move, speed)
      const rate = length(controls.move) > 0 ? tuning.player.acceleration : tuning.player.deceleration
      // In the air, what she was running with stops at once (a leap's push still carries her); diving, she flies
      // to where she lands, arriving on the last step of the dive (a step at landing is a step on the ground).
      const diving = air !== null && air.dive !== null && air.remaining > 0 && air.remaining <= air.dive.seconds + 1e-9
      const flying = diving ? Math.max(1, Math.ceil(air.remaining / dt - 1e-6)) * dt : 0
      queries.player.write(entity, "velocity", air === null || gliding ? moveToward(carried, target, rate * dt) : diving ? scale(subtract(air.dive!.to, position), 1 / flying) : { x: 0, y: 0 })
    }

    queries.player.write(entity, "dash", { remaining, charges, cooldown, buffered, direction, since, perfect, from })
  }
})
