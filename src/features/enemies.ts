/**
 * Enemy archetypes, spawning, and movement. Every enemy appears through a
 * `PendingSpawn` first, whose warning marker is visible on the floor, so
 * nothing appears on top of the player unannounced.
 */
import * as Command from "@typeonce/ritmo/Command"
import { matches } from "./matches.ts"
import { clampLength, length, moveToward, normalizeOr, scale, subtract, zero, type Vec2 } from "@typeonce/ritmo-math/Vec2"
import * as FlowField from "@typeonce/ritmo-math/FlowField"
import * as Ops from "@typeonce/ritmo/Ops"
import { trainingDummies } from "../content/arena.ts"
import type { Tuning as TuningValue } from "../config/tuning.ts"
import { made } from "../physics/sizes.ts"
import * as SpatialGrid from "../physics/spatial-grid.ts"
import { makeBody } from "./bodies.ts"
import { levelScale } from "./build.ts"
import { behaviorOf, currentAttack, hasLineOfSight } from "./moveset.ts"
import { Walls, wallBoxes } from "./motion.ts"
import { keepOut, readPlayer, skirmishTurn, steer, unstickDirection } from "./behaviors.ts"
import { waveLevelBonus } from "./challenges.ts"
import { durationFactor } from "./elements.ts"
import { active } from "./ground.ts"
import { enemyPace } from "./time.ts"
import {
  Attacker,
  AttackPhase,
  Aim,
  Body,
  Brain,
  Challenge,
  CombatStats,
  Enemy,
  EnemyLevel,
  EnemyMode,
  Game,
  Knockback,
  PendingSpawn,
  Player,
  Position,
  Rampage,
  Renderable,
  Respawns,
  RunScope,
  Shield,
  SlowMotion,
  Elite,
  BasicAttack,
  Dash,
  ElementAffinities,
  Ground,
  Poise,
  Stunned,
  Marked,
  Time,
  Tuning,
  Velocity,
  Ward,
  Immortal,
  PracticeUnit,
  Waves,
  Turned
} from "../schema.ts"
import type { EnemyKind } from "../schema.ts"
import type { EliteElement } from "../content/challenges.ts"

/** Where `level` stands between `from` and `to`: 0 at or below `from`, 1 at or above `to`. */
const along = (level: number, from: number, to: number): number => Math.min(1, Math.max(0, (level - from) / Math.max(1, to - from)))

/** `kind`'s HP, ATK, and DEF at `level`, along the characters' stat curve (see `levelScale`); speed as it is. */
export const enemyStats = (tuning: TuningValue, kind: EnemyKind, level: number): { readonly hp: number; readonly atk: number; readonly def: number; readonly speed: number } => {
  const spec = tuning.enemies[kind]
  const scaled = levelScale(tuning.progression.stats, level)
  // Toughness is for what fights in waves (the Training Ground's dummies take blows as their kind's numbers say),
  // growing along the first chapters.
  const rules = tuning.progression.enemies
  const fights = spec.cost > 0
  const share = along(level, 1, rules.fullAt)
  const tough = fights
    ? { health: rules.healthAtFirst + (rules.health - rules.healthAtFirst) * share, atk: rules.atkAtFirst + (rules.atk - rules.atkAtFirst) * share }
    : { health: 1, atk: 1 }
  return { hp: Math.round(spec.hp * scaled * tough.health), atk: Math.round(spec.atk * scaled * tough.atk), def: Math.round(spec.def * scaled), speed: spec.speed }
}


/**
 * A champion's health, ATK, and wait between attacks (as multiples of its
 * kind's) at enemy `level`: chapter one's champion is a first taste, and
 * they grow to `Tuning.champions`' numbers along the main line.
 */
export const championPower = (tuning: TuningValue, level: number): { readonly health: number; readonly atk: number; readonly cooldown: number } => {
  const rules = tuning.champions, early = rules.early, t = along(level, early.level, rules.fullAt)
  return { health: early.health + (rules.health - early.health) * t, atk: early.atk + (rules.atk - early.atk) * t, cooldown: early.cooldown + (rules.cooldown - early.cooldown) * t }
}

/** How much longer than its kind an enemy of `level` winds its attacks up (see `Tuning.pacing`): longer at the first levels. */
export const windupOf = (tuning: TuningValue, level: number): number =>
  1 + (tuning.pacing.windupAtFirst - 1) * (1 - along(level, 1, tuning.pacing.fullAt))

/** How much longer than its kind an enemy of `level` waits between attacks (see `Tuning.pacing`), a champion's own wait included. */
export const restOf = (tuning: TuningValue, level: number, champion: boolean): number => {
  const pacing = tuning.pacing
  const early = 1 + (pacing.restAtFirst - 1) * (1 - along(level, 1, pacing.fullAt))
  return early * (champion ? championPower(tuning, level).cooldown : 1)
}

/**
 * An enemy of `kind` at `level` (see `EnemyLevel`); an elite one (see
 * `Tuning.elites`) when `elite` names its element: bigger, tougher, immune
 * to its element; a champion (see `Tuning.champions`) when `champion` too:
 * bigger still, much tougher, stronger, and faster; carrying a frontal
 * shield (see `Tuning.shields`) when `shield`.
 */
/** The components `makeEnemy` adds only to some enemies: elites, champions, shields, warders. */
export const EnemyOptionalParts = [Elite, Rampage, Shield, Ward] as const

export const makeEnemy = (tuning: TuningValue, kind: EnemyKind, at: Vec2, strafe: 1 | -1 = 1, level = 1, elite: EliteElement | null = null, champion = false, shield = false) => {
  const stats = tuning.enemies[kind]
  const base = enemyStats(tuning, kind, level)
  const lead = champion && elite !== null ? tuning.champions : null
  const power = lead === null ? null : championPower(tuning, level)
  // A champion with its own moveset fights through its phases: its own share of a champion's health.
  const own = lead === null ? 1 : tuning.champions.movesets[kind]?.health ?? 1
  const hp = elite === null ? base.hp : Math.round(base.hp * (power === null ? tuning.elites.health : power.health * own))
  const atk = power === null ? base.atk : Math.round(base.atk * power.atk)
  const speed = lead === null ? base.speed : base.speed * lead.speed
  const { def } = base
  const size = elite === null ? 1 : lead?.scale ?? tuning.elites.scale
  const affinities = elite === null ? stats.elements : { ...stats.elements, [elite]: "immune" as const }
  const body = Game.Command.extend(
    makeBody({ at, faction: "enemy", stats: { hp, atk, def, speed }, radius: stats.radius * size, hurtboxRadius: stats.hurtboxRadius * size, affinities }),
    [Enemy, { kind, champion: lead !== null, rest: restOf(tuning, level, lead !== null), windup: windupOf(tuning, level) }],
    [Attacker, { attack: null, elapsed: 0, cooldown: 0, area: null, hit: [] }],
    [Marked, { remaining: 0, heal: 0, every: 0 }],
    [AttackPhase, { _tag: "ready" }],
    [Brain, { strafe, strafeTimer: 0, modeTimer: 0, pressedAt: at, stuck: 0, unstick: null }],
    [EnemyMode, { _tag: "orbit" }],
    [Poise, { current: 0, broken: 0, quiet: 0 }],
    [Renderable, elite === null ? { kind: "enemy", enemy: kind, radius: stats.radius } : { kind: "enemy", enemy: kind, radius: stats.radius * size, elite, ...(lead === null ? {} : { champion: true as const }) }]
  )
  // Staggered, so elites of a wave do not all discharge together.
  const draft = elite === null
    ? body
    : Game.Command.extend(body, [Elite, { element: elite, trail: tuning.elites.trailEvery, discharge: tuning.elites.discharge.every * (0.5 + (at.x % 97) / 194), charging: null }])
  // A champion with its own moveset fights in phases (see content/champions.ts).
  const fighting = lead !== null && tuning.champions.movesets[kind] !== undefined ? Game.Command.extend(draft, [Rampage, { phase: 0, opened: 0, pressure: 0 }]) : draft
  const form = tuning.shields
  const shielded = !shield
    ? fighting
    : Game.Command.extend(fighting, [Shield, { facing: { x: 1, y: 0 }, halfAngle: (form.arcDegrees * Math.PI) / 360, turnRate: (form.turnRate * Math.PI) / 180 }])
  // A warder reaches for an ally as soon as it is out.
  return stats.ward === null ? shielded : Game.Command.extend(shielded, [Ward, { ally: null, formed: 0, wait: 0 }])
}

/**
 * Spawn warnings for one wave slot: the enemy's whole `group`, clustered
 * around `at`; an elite slot's first one is the elite, a shielded slot's
 * first one carries the shield; a champion comes alone.
 */
export const makeGroupSpawns = (tuning: TuningValue, kind: EnemyKind, at: Vec2, delay: number, elite: EliteElement | null = null, champion = false, shield = false) => {
  if (champion && elite !== null) return [makePendingSpawn(kind, at, delay, elite, undefined, true, shield)]
  const count = tuning.enemies[kind].group
  const spread = count === 1 ? 0 : tuning.enemies[kind].radius * 3
  return Array.from({ length: count }, (_, index) => {
    const angle = (index / count) * Math.PI * 2
    return makePendingSpawn(kind, { x: at.x + Ops.cos(angle) * spread, y: at.y + Ops.sin(angle) * spread }, delay, index === 0 ? elite : null, undefined, false, index === 0 && shield)
  })
}

/**
 * A spawn warning that becomes an enemy of `kind` (an elite, when `elite`
 * names its element; a champion, when `champion` too; shielded, when
 * `shield`) at `at` after `delay`; holding Enemy Practice's spot `slot`,
 * when given.
 */
export const makePendingSpawn = (kind: EnemyKind, at: Vec2, delay: number, elite: EliteElement | null = null, slot?: number, champion = false, shield = false) =>
  Game.Command.spawn([PendingSpawn, { kind, at, remaining: delay, duration: delay, elite, ...(champion ? { champion: true } : {}), ...(shield ? { shield: true } : {}), ...(slot === undefined ? {} : { slot }) }])

/** The pending spawn that brings a killed respawning enemy back. */
export const respawnOf = (kind: EnemyKind, respawns: { readonly at: Vec2; readonly delay: number }) =>
  makePendingSpawn(kind, respawns.at, respawns.delay)

/**
 * Dummies to practice on. The Training Ground's (see the `training`
 * objective) never fall (`Immortal`) and stand at the run's enemy level, so
 * blows land as they would on enemies of the team's own level. Training
 * mode (waves disabled, a dev tool and the tests'): dummies that come back
 * when destroyed.
 */
export const SpawnTrainingDummies = Game.System("Shooter/SpawnTrainingDummies", {
  resources: { tuning: Game.System.readResource(Tuning), challenge: Game.System.readResource(Challenge), level: Game.System.readResource(EnemyLevel) },
  commands: Command.allow(Command.spawns(Enemy, ...EnemyOptionalParts, Immortal, Respawns))
}, ({ resources, commands }) => {
  const tuning = resources.tuning.get()
  const objective = tuning.challenges[resources.challenge.get()].objective
  if (tuning.waves.enabled && objective.kind === "training") {
    for (const dummy of objective.dummies) {
      const at = { x: dummy.x * tuning.arena.width, y: dummy.y * tuning.arena.height }
      commands.spawnIn(RunScope, Game.Command.extend(makeEnemy(tuning, dummy.kind, at, 1, resources.level.get()), [Immortal, {}]))
    }
    return
  }
  if (tuning.waves.enabled) return
  for (const spot of trainingDummies) {
    const at = { x: spot.x * tuning.arena.width, y: spot.y * tuning.arena.height }
    const draft = Game.Command.extend(makeEnemy(tuning, "dummy", at), [Respawns, { at, delay: tuning.enemies.dummy.respawnDelay }])
    commands.spawnIn(RunScope, draft)
  }
})

/** Counts spawn warnings down and replaces each with its enemy. */
export const ProcessPendingSpawns = Game.System("Shooter/ProcessPendingSpawns", {
  queries: { pending: Game.Query({ selection: { pending: Game.Query.write(PendingSpawn) } }) },
  resources: {
    tuning: Game.System.readResource(Tuning),
    time: Game.System.readResource(Time),
    level: Game.System.readResource(EnemyLevel),
    waves: Game.System.readResource(Waves),
    challenge: Game.System.readResource(Challenge)
  },
  commands: Command.allow(Command.spawns(Enemy, ...EnemyOptionalParts, PracticeUnit, Respawns), Command.despawns(PendingSpawn))
}, ({ queries, resources, commands }) => {
  const tuning = resources.tuning.get()
  const dt = resources.time.get().dt
  // Lasting until the team falls, each wave comes in stronger (see `waveLevelBonus`).
  const level = resources.level.get() + waveLevelBonus(tuning.challenges[resources.challenge.get()].objective, resources.waves.get().number)
  for (const entity of matches(queries.pending)) {
    const pending = queries.pending.read(entity, "pending")
    const remaining = pending.remaining - dt
    if (remaining > 0) {
      queries.pending.write(entity, "pending", { ...pending, remaining })
      continue
    }
    commands.despawn(entity)
    // Alternate strafing directions so groups of shooters spread out.
    const made = makeEnemy(tuning, pending.kind, pending.at, entity % 2 === 0 ? 1 : -1, level, pending.elite, pending.champion === true, pending.shield === true)
    // Enemy Practice's: it holds its spot (see `KeepPracticeField`).
    const draft = pending.slot === undefined ? made : Game.Command.extend(made, [PracticeUnit, { slot: pending.slot }])
    commands.spawnIn(RunScope, pending.kind === "dummy"
      ? Game.Command.extend(draft, [Respawns, { at: pending.at, delay: tuning.enemies.dummy.respawnDelay }])
      : draft)
  }
})

/**
 * Enemy movement: each archetype's behavior gives a desired velocity toward
 * or around the player (see `features/behaviors.ts`), finding the way
 * around walls when she is out of sight (see `FlowField`), plus separation
 * so crowds do not stack. Enemies stand still while an attack is in
 * progress: attacks are commitments.
 */
export const SteerEnemies = Game.System("Shooter/SteerEnemies", {
    local: () => ({ grid: made(SpatialGrid.make(64)), bodies: new Array<{ x: number; y: number; r: number; id: number }>(), paths: made(FlowField.make(30)) }),
    queries: {
      enemies: Game.Query({
        selection: {
          position: Game.Query.read(Position),
          velocity: Game.Query.write(Velocity),
          body: Game.Query.read(Body),
          stats: Game.Query.read(CombatStats),
          enemy: Game.Query.read(Enemy),
          brain: Game.Query.write(Brain),
          attacker: Game.Query.read(Attacker),
          phase: Game.Query.read(AttackPhase),
          knockback: Game.Query.read(Knockback),
          mode: Game.Query.write(EnemyMode),
          stunned: Game.Query.read(Stunned),
          affinities: Game.Query.read(ElementAffinities),
          turned: Game.Query.optional(Turned)
        }
      }),
      pools: Game.Query({ selection: { ground: Game.Query.read(Ground) } }),
      shields: Game.Query({ selection: { position: Game.Query.read(Position), shield: Game.Query.write(Shield) } }),
      player: Game.Query({
        selection: { position: Game.Query.read(Position), body: Game.Query.read(Body), aim: Game.Query.read(Aim), basicAttack: Game.Query.read(BasicAttack), dash: Game.Query.read(Dash) },
        with: [Player]
      }),
      walls: Walls
    },
    resources: { tuning: Game.System.readResource(Tuning), time: Game.System.readResource(Time), slowMotion: Game.System.readResource(SlowMotion) }
  }, ({ queries, resources, local }) => {
    const { grid, bodies } = local
    let { paths } = local
    const tuning = resources.tuning.get()
    const dt = resources.time.get().dt
    // Enemies walk at their pace (slow motion), which tells how far one should have got in a step.
    const pace = enemyPace(resources.slowMotion.get())
    const [player] = matches(queries.player)
    const target = player === undefined ? undefined : queries.player.read(player, "position")
    // What the enemies make of her: open to a rush, or a threat to keep out of reach of (see `readPlayer`).
    const herRead = player === undefined || target === undefined
      ? undefined
      : readPlayer(tuning, { at: target, aim: queries.player.read(player, "aim"), attack: queries.player.read(player, "basicAttack"), dashes: queries.player.read(player, "dash").charges })
    const boxes = wallBoxes(queries.walls)
    // Pools enemies keep out of: fire anywhere, and the arena's basins (each enemy minds those it is not immune to).
    // The arena's hazards they also path around, as if walls (they are not: a push still sends them in).
    const pools = matches(queries.pools).map((pool) => queries.pools.read(pool, "ground")).filter((pool) => active(pool) && (pool.element === "fire" || pool.timer === null))
    const laid = pools.flatMap((pool) => (pool.timer === null && pool.half !== null
      ? [{ minX: pool.center.x - pool.half.x, minY: pool.center.y - pool.half.y, maxX: pool.center.x + pool.half.x, maxY: pool.center.y + pool.half.y }]
      : []))
    const avoided = laid.length === 0 ? boxes : [...boxes, ...laid]
    // A cell size being edited live may pass through zero: keep the field until it is positive again.
    if (paths.cellSize !== tuning.paths.cellSize) {
      const remade = FlowField.make(tuning.paths.cellSize)
      if (remade.ok) local.paths = paths = remade.value
    }
    paths.setWalls(avoided, tuning.paths.clearance)
    if (target !== undefined) paths.setGoal(target)

    grid.clear()
    bodies.length = 0
    const enemies = matches(queries.enemies)
    for (const entity of enemies) {
      const position = queries.enemies.read(entity, "position")
      const r = queries.enemies.read(entity, "body").radius
      grid.insert(bodies.length, position.x, position.y, r + tuning.crowd.spacing)
      bodies.push({ x: position.x, y: position.y, r, id: entity })
    }
    if (player !== undefined && target !== undefined) {
      const r = queries.player.read(player, "body").radius
      grid.insert(bodies.length, target.x, target.y, r + tuning.crowd.spacing)
      bodies.push({ x: target.x, y: target.y, r, id: player })
    }

    // Engagement slots: free ones go to the circling skirmishers nearest the player.
    if (target !== undefined) {
      let engaged = 0
      const waiting: Array<{
        readonly distance: number
        readonly entity: (typeof enemies)[number]
      }> = []
      for (const entity of enemies) {
        if (behaviorOf(tuning, queries.enemies.read(entity, "enemy")).kind !== "skirmish") continue
        const mode = queries.enemies.read(entity, "mode")._tag
        if (mode === "engage") engaged += 1
        // Open, she gets the circling ones at once.
        else if (mode === "orbit" && (herRead?.opening === true || queries.enemies.read(entity, "brain").modeTimer >= tuning.crowd.minOrbitSeconds)) {
          const position = queries.enemies.read(entity, "position")
          waiting.push({ distance: Ops.hypot(position.x - target.x, position.y - target.y), entity })
        }
      }
      waiting.sort((left, right) => left.distance - right.distance)
      for (const candidate of waiting.slice(0, Math.max(0, tuning.crowd.engagers - engaged))) {
        queries.enemies.transition(candidate.entity, "mode", { from: "orbit", to: "engage" })
        queries.enemies.update(candidate.entity, "brain", (brain) => ({ ...brain, modeTimer: 0 }))
      }
    }

    // Enemies turned to her side (see `Turned`) and those still against her: each goes for the nearest of the other.
    const sides = enemies.map((entity) => ({ id: entity, at: queries.enemies.read(entity, "position"), turned: queries.enemies.read(entity, "turned") !== undefined }))
    /** Where an enemy goes: a turned one, to the nearest still against her; the others, to her or a turned one, the nearer. */
    const goalOf = (id: number, at: Vec2, turned: boolean): { readonly at: Vec2; readonly her: boolean } | undefined => {
      const others = sides.filter((side) => side.id !== id && side.turned !== turned).map((side) => ({ at: side.at, her: false }))
      const all = turned || target === undefined ? others : [{ at: target, her: true }, ...others]
      return all.reduce<(typeof all)[number] | undefined>((best, next) =>
        best === undefined || Ops.hypot(next.at.x - at.x, next.at.y - at.y) < Ops.hypot(best.at.x - at.x, best.at.y - at.y) ? next : best, undefined)
    }

    for (const entity of enemies) {
      const kind = queries.enemies.read(entity, "enemy").kind
      const spec = tuning.enemies[kind]
      const chase = goalOf(entity, queries.enemies.read(entity, "position"), queries.enemies.read(entity, "turned") !== undefined)
      // What it makes of the one it goes for: only she is read (see `readPlayer`).
      const read = chase?.her === true ? herRead : undefined
      // Speed is a stat, so what changes stats (levels) changes it.
      // Closing in on her while she is open, a melee enemy rushes.
      const behavior = behaviorOf(tuning, queries.enemies.read(entity, "enemy"))
      const closing = behavior.kind === "chase" || (behavior.kind === "skirmish" && queries.enemies.read(entity, "mode")._tag === "engage")
      const speed = queries.enemies.read(entity, "stats").speed * (closing && read?.opening === true ? tuning.reading.rushSpeed : 1)
      const position = queries.enemies.read(entity, "position")
      const radius = queries.enemies.read(entity, "body").radius
      const attacker = queries.enemies.read(entity, "attacker")
      const phase = queries.enemies.read(entity, "phase")._tag

      // Stunned: it stands where it is (a push still slides it).
      if (queries.enemies.read(entity, "stunned").remaining > 0) {
        queries.enemies.write(entity, "velocity", zero)
        continue
      }

      // A charge moves straight down its lane at full speed, ignoring crowding.
      const attack = currentAttack(tuning, queries.enemies.read(entity, "enemy"), attacker)
      if (attack?.kind === "charge" && phase === "active" && attacker.area?.kind === "lane") {
        queries.enemies.write(entity, "velocity", scale(attacker.area.direction, attack.speed))
        continue
      }

      // Skirmish turns: an attack (its recovery) or a long engagement sends the enemy back; retreats end in circling.
      let mode = queries.enemies.read(entity, "mode")._tag
      if (behavior.kind === "skirmish") {
        const before = mode
        const turn = skirmishTurn(behavior, mode, phase, queries.enemies.read(entity, "brain").modeTimer + dt)
        mode = turn.mode
        if (before === "engage" && mode === "retreat") queries.enemies.transition(entity, "mode", { from: "engage", to: "retreat" })
        else if (before === "retreat" && mode === "orbit") queries.enemies.transition(entity, "mode", { from: "retreat", to: "orbit" })
        queries.enemies.update(entity, "brain", (brain) => ({ ...brain, modeTimer: turn.modeTimer }))
      }

      // Staggered: while a hit's push is strong, the enemy slides with it instead of walking.
      if (length(queries.enemies.read(entity, "knockback")) > tuning.knockback.staggerSpeed) {
        queries.enemies.write(entity, "velocity", zero)
        continue
      }

      // Attacks are commitments: it stands its ground from the windup to the end of the recovery,
      // unmoved by the crowd too, so the attack lands where its telegraph showed.
      if (phase !== "ready") {
        queries.enemies.write(entity, "velocity", zero)
        continue
      }
      let desired: Vec2 = zero
      if (chase !== undefined) {
        const toward = normalizeOr(subtract(chase.at, position), zero)
        // Straight at her when nothing is in between; around the walls (and the arena's hazards) otherwise (the
        // paths lead to her: one going for a turned enemy heads straight for it).
        const way = hasLineOfSight(position, chase.at, radius, avoided) || !chase.her ? toward : (paths.way(position) ?? toward)
        // Seeing her over the arena's pools counts (shots fly over them); only walls hide her.
        const sight = way === toward || hasLineOfSight(position, chase.at, radius, boxes)
        const distance = length(subtract(chase.at, position))
        const steering = steer(tuning, behavior, mode, queries.enemies.read(entity, "brain"), { toward, way, sight, distance, speed, dt })
        // Under her threat, a skirmisher whose turn it is keeps just out of her reach, circling, until it runs out of patience.
        const wary = behavior.kind === "skirmish" && mode === "engage" && read !== undefined && read.threatens(position) && queries.enemies.read(entity, "brain").modeTimer < tuning.reading.patience
        const side = { x: -toward.y * queries.enemies.read(entity, "brain").strafe, y: toward.x * queries.enemies.read(entity, "brain").strafe }
        const backing = read !== undefined && distance < read.reach ? 1 : 0
        const holding = wary ? normalizeOr({ x: side.x - toward.x * backing, y: side.y - toward.y * backing }, side) : null
        // Never into a pool it would take harm from: along its edge instead, and out at once if pushed in.
        const affinities = queries.enemies.read(entity, "affinities")
        const minded = pools.filter((pool) => durationFactor(tuning, affinities[pool.element]) > 0)
        const wanted = holding === null ? steering.desired : scale(holding, speed * tuning.crowd.orbitSpeed)
        // Pressed into a corner, getting nowhere: it follows the wall out for a while (see `Tuning.unstick`).
        const rules = tuning.unstick
        const brain = queries.enemies.read(entity, "brain")
        let { pressedAt, stuck, unstick } = brain
        let goal = wanted
        if (unstick !== null && unstick.remaining > 0) {
          goal = scale(unstick.direction, speed)
          unstick = { ...unstick, remaining: unstick.remaining - dt }
        } else {
          // Out of a corner a while ago: forgotten.
          if (unstick !== null) unstick = unstick.remaining > -rules.memory ? { ...unstick, remaining: unstick.remaining - dt } : null
          const wants = length(wanted)
          const obstacles = wants > 1
            ? [
              ...boxes.map((box) => ({ box, reach: rules.reach })),
              ...minded.flatMap((pool) => (pool.timer === null && pool.half !== null
                ? [{ box: { minX: pool.center.x - pool.half.x, minY: pool.center.y - pool.half.y, maxX: pool.center.x + pool.half.x, maxY: pool.center.y + pool.half.y }, reach: tuning.crowd.hazardMargin + rules.reach }]
                : []))
            ]
            : []
          const out = obstacles.length === 0 ? undefined : unstickDirection(position, radius, obstacles, way, brain.strafe, unstick?.direction)
          if (out === undefined) {
            pressedAt = position
            stuck = 0
          } else if ((stuck += dt) >= rules.after) {
            // Pressed against walls for a while: stuck if it got barely anywhere of the way it wanted to go.
            if (length(subtract(position, pressedAt)) < wants * pace * rules.after * rules.progress) {
              unstick = { direction: out, remaining: rules.seconds }
              goal = scale(out, speed)
            }
            pressedAt = position
            stuck = 0
          }
        }
        desired = minded.length === 0 ? goal : keepOut(goal, position, radius, speed, minded, tuning.crowd.hazardMargin)
        queries.enemies.write(entity, "brain", { ...steering.brain, pressedAt, stuck, unstick })
      }

      // Separation from nearby bodies (other enemies and the player).
      let pushX = 0
      let pushY = 0
      const reach = radius + tuning.crowd.spacing
      grid.forEachIn(position.x - reach, position.y - reach, position.x + reach, position.y + reach, (index) => {
        const other = bodies[index]!
        if (other.id === entity) return
        const dx = position.x - other.x
        const dy = position.y - other.y
        const distance = Ops.hypot(dx, dy)
        const minimum = radius + other.r + tuning.crowd.spacing
        if (distance >= minimum) return
        const overlap = minimum - distance
        const nx = distance > 1e-6 ? dx / distance : (entity % 2 === 0 ? 1 : -1)
        const ny = distance > 1e-6 ? dy / distance : 0
        pushX += nx * overlap * tuning.crowd.separation
        pushY += ny * overlap * tuning.crowd.separation
      })

      // Leaving a charge drops the charge speed at once.
      const velocity = clampLength(queries.enemies.read(entity, "velocity"), Math.max(speed, 1))
      const steered = moveToward(velocity, desired, Math.max(spec.acceleration, 1) * dt)
      queries.enemies.write(entity, "velocity", { x: steered.x + pushX * dt * 10, y: steered.y + pushY * dt * 10 })
    }

    // Shields turn toward the player at their turn rate.
    if (target !== undefined) {
      for (const entity of matches(queries.shields)) {
        const shield = queries.shields.read(entity, "shield")
        const position = queries.shields.read(entity, "position")
        const want = Ops.atan2(target.y - position.y, target.x - position.x)
        const have = Ops.atan2(shield.facing.y, shield.facing.x)
        let delta = want - have
        while (delta > Math.PI) delta -= Math.PI * 2
        while (delta < -Math.PI) delta += Math.PI * 2
        const step = Math.max(-shield.turnRate * dt, Math.min(shield.turnRate * dt, delta))
        queries.shields.write(entity, "shield", { ...shield, facing: { x: Ops.cos(have + step), y: Ops.sin(have + step) } })
      }
    }
})
