import * as Command from "@typeonce/ritmo/Command"
import * as Events from "@typeonce/ritmo/Events"
import * as Inspector from "@typeonce/ritmo/Inspector"
import { matches } from "../src/features/matches.ts"
import { describe, expect, it } from "vitest"
import type { Vec2 } from "@typeonce/ritmo-math/Vec2"

import { entryKind } from "../src/content/challenges.ts"
import type { Wave } from "../src/content/challenges.ts"

import { defaultTuning, engine, tuningWith } from "../src/config/tuning.ts"
import type { Tuning } from "../src/config/tuning.ts"
import { enemyStats, EnemyOptionalParts, makeEnemy } from "../src/features/enemies.ts"
import { UiRequest, Attacker, AttackPhase, CombatStats, Enemy, Game, RunResult, Health, Invulnerable, Knockback, PendingSpawn, Player, Position, RunScope, Stats, Waves } from "../src/schema.ts"
import type { EnemyKind } from "../src/schema.ts"
import { ReadFlow, doubleTap, plainEnemies, playerLoss, start, swordsman, expectOk } from "./helpers.ts"
import type { StartOptions } from "./helpers.ts"
import { noTally } from "../src/content/stars.ts"

const center = { x: defaultTuning.arena.width / 2, y: defaultTuning.arena.height / 2 }

/** The chaser's swipe, alone in its moveset: tests about one melee attack. */
const swipe = defaultTuning.enemies.chaser.attacks.find((attack) => attack.id === "swipe")!
const swipeOnly = tuningWith({ enemies: { chaser: { attacks: [{ ...swipe, followUp: null }] } } })

/** A scripted wave's enemies, with each entry repeated by its group size (swarmers come in packs). */
const expandWave = (wave: Wave): Array<EnemyKind> =>
  wave.map(entryKind).flatMap((kind) => Array.from({ length: defaultTuning.enemies[kind].group }, () => kind)).sort()

const World = Game.Inspector("Test/Enemies", {
  queries: {
    player: Game.Query({ selection: { position: Game.Query.read(Position), health: Game.Query.read(Health), invulnerable: Game.Query.read(Invulnerable) }, with: [Player] }),
    enemies: Game.Query({ selection: { enemy: Game.Query.read(Enemy), position: Game.Query.read(Position), attacker: Game.Query.read(Attacker), phase: Game.Query.read(AttackPhase) } }),
    pending: Game.Query({ selection: { pending: Game.Query.read(PendingSpawn) } })
  },
  resources: { waves: Game.System.readResource(Waves), stats: Game.System.readResource(Stats) }
}, ({ queries, resources }) => {
  const [player] = matches(queries.player)
  return {
    player: player === undefined ? undefined : {
      position: queries.player.read(player, "position"),
      health: queries.player.read(player, "health").current,
      invulnerable: queries.player.read(player, "invulnerable").remaining
    },
    enemies: matches(queries.enemies).map((entity) => {
      return { kind: queries.enemies.read(entity, "enemy").kind, position: queries.enemies.read(entity, "position"), attacker: { ...queries.enemies.read(entity, "attacker"), phase: queries.enemies.read(entity, "phase")._tag } }
    }),
    pending: matches(queries.pending).map((entity) => queries.pending.read(entity, "pending")),
    waves: resources.waves.get(),
    stats: resources.stats.get()
  }
})

/** Training mode without dummies, plus one enemy of `kind` at `offset` from the player. */
const duel = (kind: EnemyKind, offset: Vec2, options: StartOptions = {}) => {
  const base = plainEnemies(options.tuning ?? defaultTuning)
  const tuning: Tuning = { ...base, enemies: { ...base.enemies } }
  const run = start({ ...options, tuning })
  const Clear = Game.System("Test/Clear", { queries: { enemies: Game.Query({ selection: { enemy: Game.Query.read(Enemy) } }) }, commands: Command.allow(Command.despawns(Enemy)) }, ({ queries, commands }) => {
    for (const entity of matches(queries.enemies)) commands.despawn(entity)
  })
  const Spawn = Game.System("Test/Spawn", { commands: Command.allow(Command.spawns(Enemy, ...EnemyOptionalParts)) }, ({ commands }) => {
    commands.spawnIn(RunScope, makeEnemy(tuning, kind, { x: center.x + offset.x, y: center.y + offset.y }))
  })
  expectOk(run.runtime.tick(Game.Schedule(Clear, Game.Schedule.applyDeferred(), Spawn, Game.Schedule.applyDeferred())))
  return { ...run, world: () => Inspector.run(run.runtime, World) }
}

/** Steps until `predicate` holds; returns how many steps it took. */
const stepUntil = (run: { step: (count?: number) => void }, predicate: () => boolean, limit = 600): number => {
  for (let step = 1; step <= limit; step++) {
    run.step()
    if (predicate()) return step
  }
  throw new Error("condition never held")
}

describe("telegraphed attacks", () => {
  it("a chaser walks up, telegraphs, and hits a player who stands still exactly once", () => {
    const run = duel("chaser", { x: 300, y: 0 }, { tuning: swipeOnly })
    const windupAt = stepUntil(run, () => run.world().enemies[0]?.attacker.phase === "windup")
    // The telegraph is a cone aimed at the player, covering them.
    const area = run.world().enemies[0]!.attacker.area
    expect(area?.kind).toBe("cone")
    expect(run.world().player!.health).toBe(swordsman.hp)

    run.step(Math.ceil(swipe.windup / engine.step.dt) + 2)
    const hit = run.world().player!
    expect(hit.health).toBe(swordsman.hp - playerLoss(defaultTuning, "chaser", swipe.power))
    expect(hit.invulnerable).toBeGreaterThan(0)
    expect(windupAt).toBeGreaterThan(0)
  })

  it("dashing out after the telegraph appears avoids the hit (the attack does not track)", () => {
    const dry = duel("chaser", { x: 300, y: 0 })
    const windupAt = stepUntil(dry, () => dry.world().enemies[0]?.attacker.phase === "windup")
    // React 0.2 s into the telegraph: dash screen-down (world +x+y, away from the cone's axis).
    const react = windupAt + Math.round(0.2 / engine.step.dt)
    const run = duel("chaser", { x: 300, y: 0 }, { keys: [...doubleTap("down", react - 3, { hold: true }), { frame: react + 20, release: ["down"] }] })
    run.step(windupAt + 60)
    expect(run.world().player!.health).toBe(swordsman.hp)
  })

  it("a swing goes with its attacker: pushed away as it winds up, it lands far from the player", () => {
    const run = duel("chaser", { x: 300, y: 0 }, { tuning: swipeOnly })
    stepUntil(run, () => run.world().enemies[0]?.attacker.phase === "windup")
    // Past its aim lock, a gust throws the chaser away from her (world +x).
    run.step(Math.ceil((swipe.windup - swipe.aimLock) / engine.step.dt) + 1)
    const Push = Game.System("Test/Push", { queries: { enemies: Game.Query({ selection: { knockback: Game.Query.write(Knockback) }, with: [Enemy] }) } }, ({ queries }) => {
      for (const entity of matches(queries.enemies)) queries.enemies.write(entity, "knockback", { x: 1500, y: 0 })
    })
    expectOk(run.runtime.tick(Game.Schedule(Push)))
    run.step(Math.ceil(swipe.windup / engine.step.dt) + Math.ceil(swipe.active / engine.step.dt) + 4)
    const world = run.world()
    expect(world.player!.health).toBe(swordsman.hp)
    const enemy = world.enemies[0]!
    expect(enemy.position.x - world.player!.position.x).toBeGreaterThan(swipe.kind === "melee" ? swipe.reach * 1.5 : Infinity)
  })

  it("dash invulnerability negates damage even without moving out", () => {
    const tuning = tuningWith({ dash: { distance: 0.01, invulnerability: 5, cooldown: 10 } })
    const run = duel("chaser", { x: 200, y: 0 }, { tuning, keys: doubleTap("right", 0) })
    // The chaser closes in and attacks while the player is still invulnerable.
    const activeAt = stepUntil(run, () => run.world().enemies[0]?.attacker.phase === "active")
    expect(activeAt).toBeLessThan(Math.round(5 / engine.step.dt))
    run.step(30)
    expect(run.world().player!.health).toBe(tuning.characters.swordsman.stats.hp)
  })

  it("a brute's slam lands where the player stood when the windup began", () => {
    const run = duel("brute", { x: 200, y: 0 })
    stepUntil(run, () => run.world().enemies[0]?.attacker.phase === "windup")
    const area = run.world().enemies[0]!.attacker.area
    const player = run.world().player!.position
    expect(area?.kind).toBe("circle")
    if (area?.kind !== "circle") return
    expect(area.center.x).toBeCloseTo(player.x, 6)
    expect(area.center.y).toBeCloseTo(player.y, 6)
  })

  it("a shooter's aim tracks the player, then locks before firing", () => {
    const run = duel("shooter", { x: 450, y: 0 }, { keys: [{ frame: 0, press: ["up"] }] })
    stepUntil(run, () => run.world().enemies[0]?.attacker.phase === "windup")
    const direction = () => {
      const area = run.world().enemies[0]!.attacker.area
      return area?.kind === "line" ? area.direction : undefined
    }
    const spec = defaultTuning.enemies.shooter.attacks[0]!
    const early = direction()
    run.step(5)
    expect(direction()).not.toEqual(early) // tracking the moving player
    run.step(Math.ceil((spec.windup - (spec.kind === "volley" ? spec.aimLock : 0)) / engine.step.dt) - 4)
    const locked = direction()
    run.step(3)
    expect(direction()).toEqual(locked)
  })
})

describe("enemy stats", () => {
  it("walk at the speed in their stats, so what changes stats changes it", () => {
    const run = duel("chaser", { x: 400, y: 0 })
    const Slow = Game.System("Test/Slow", { queries: { enemies: Game.Query({ selection: { stats: Game.Query.write(CombatStats) }, with: [Enemy] }) } }, ({ queries }) => {
      for (const entity of matches(queries.enemies)) queries.enemies.update(entity, "stats", (stats) => ({ ...stats, speed: stats.speed / 2 }))
    })
    expectOk(run.runtime.tick(Game.Schedule(Slow)))
    run.step(40)
    const before = run.world().enemies[0]!.position
    run.step(10)
    const after = run.world().enemies[0]!.position
    const speed = Math.hypot(after.x - before.x, after.y - before.y) / (10 * engine.step.dt)
    expect(speed).toBeCloseTo(defaultTuning.enemies.chaser.speed / 2, 0)
  })
})

describe("enemy levels", () => {
  it("scale HP, ATK, and DEF along the characters' stat curve, not speed", () => {
    const chaser = defaultTuning.enemies.chaser
    const { band, at } = defaultTuning.progression.stats
    const plain = plainEnemies(defaultTuning)
    expect(enemyStats(plain, "chaser", 1)).toEqual({ hp: chaser.hp, atk: chaser.atk, def: chaser.def, speed: chaser.speed })
    expect(enemyStats(plain, "chaser", at)).toEqual({ hp: chaser.hp * band, atk: chaser.atk * band, def: chaser.def * band, speed: chaser.speed })
    // On top, every enemy that fights in waves is as tough as `progression.enemies` says; a training dummy is not.
    const tough = defaultTuning.progression.enemies
    // Growing along the first chapters (its blows gentler than its kind's at first), all of it from `fullAt`.
    expect(enemyStats(defaultTuning, "chaser", 1)).toMatchObject({ hp: Math.round(chaser.hp * tough.healthAtFirst), atk: Math.round(chaser.atk * tough.atkAtFirst) })
    const full = enemyStats(plain, "chaser", tough.fullAt)
    const tougher = enemyStats(defaultTuning, "chaser", tough.fullAt)
    expect(Math.abs(tougher.hp - full.hp * tough.health)).toBeLessThanOrEqual(1)
    expect(Math.abs(tougher.atk - full.atk * tough.atk)).toBeLessThanOrEqual(1)
    expect(enemyStats(defaultTuning, "dummy", 1).hp).toBe(defaultTuning.enemies.dummy.hp)
  })

  it("spawn every enemy of a run at the level the arena was entered with", () => {
    const Enemies = Game.Inspector("Test/EnemyStats", {
      queries: { enemies: Game.Query({ selection: { stats: Game.Query.read(CombatStats), kind: Game.Query.read(Enemy) } }) }
    }, ({ queries }) => matches(queries.enemies).map((entity) => ({ kind: queries.enemies.read(entity, "kind").kind, stats: queries.enemies.read(entity, "stats") })))
    const run = start({ flow: "Menu", waves: true })
    Events.send(run.runtime, UiRequest, { kind: "start", team: [{ character: "swordsman" }], challenge: "swarm", enemyLevel: 12 })
    run.step(240)
    const spawned = Inspector.run(run.runtime, Enemies)
    expect(spawned.length).toBeGreaterThan(0)
    for (const enemy of spawned) expect(enemy.stats).toEqual(enemyStats(plainEnemies(defaultTuning), enemy.kind, 12))
  })
})

describe("game over and restart", () => {
  it("freezes the world when the player dies and restarts cleanly", () => {
    const tuning = tuningWith({ characters: { swordsman: { stats: { hp: 5 } } } })
    const restartAt = 400
    const run = duel("chaser", { x: 150, y: 0 }, { tuning, keys: [{ frame: restartAt, press: ["restart"], release: ["restart"] }] })
    stepUntil(run, () => run.world().player === undefined)
    expect(Inspector.run(run.runtime, ReadFlow)).toBe("GameOver")
    const Result = Game.Inspector("Test/Result", { resources: { result: Game.System.readResource(RunResult) } }, ({ resources }) => resources.result.get())
    expect(Inspector.run(run.runtime, Result)).toMatchObject({ cleared: false })

    const frozen = run.world().enemies
    run.step(30)
    expect(run.world().enemies).toEqual(frozen)

    stepUntil(run, () => run.world().player !== undefined)
    expect(Inspector.run(run.runtime, ReadFlow)).toBe("Playing")
    const fresh = run.world()
    expect(fresh.player!.health).toBe(tuning.characters.swordsman.stats.hp)
    expect(fresh.player!.position).toEqual(center)
    expect(fresh.stats).toEqual({ kills: 0, shots: 0, reactions: [], tally: noTally })
    // The duel chaser belonged to the old run; training mode has no dummies here.
    expect(fresh.enemies.map((enemy) => enemy.kind).every((kind) => kind === "dummy")).toBe(true)
  })
})

describe("waves", () => {
  const firstWave = () => {
    const run = start({ waves: true })
    const world = () => Inspector.run(run.runtime, World)
    stepUntil(run, () => world().waves.phase === "fighting")
    stepUntil(run, () => world().pending.length === 0)
    return { run, world }
  }

  it("spawns the scripted first wave behind warnings, away from the player", () => {
    const { world } = firstWave()
    const now = world()
    expect(now.waves.number).toBe(1)
    expect(now.enemies.map((enemy) => enemy.kind).sort()).toEqual(expandWave(defaultTuning.challenges.gauntlet3.waves.scripted[0]!))
    for (const enemy of now.enemies) {
      expect(Math.hypot(enemy.position.x - center.x, enemy.position.y - center.y)).toBeGreaterThan(defaultTuning.waves.minSpawnDistance - 200)
    }
  })

  it("is deterministic: two runs spawn the same enemies at the same places", () => {
    expect(firstWave().world().enemies).toEqual(firstWave().world().enemies)
  })

  it("starts the next wave after the current one is cleared", () => {
    const { run, world } = firstWave()
    const Clear = Game.System("Test/ClearWave", { queries: { enemies: Game.Query({ selection: { enemy: Game.Query.read(Enemy) } }) }, commands: Command.allow(Command.despawns(Enemy)) }, ({ queries, commands }) => {
      for (const entity of matches(queries.enemies)) commands.despawn(entity)
    })
    expectOk(run.runtime.tick(Game.Schedule(Clear, Game.Schedule.applyDeferred())))
    stepUntil(run, () => world().waves.number === 2)
    stepUntil(run, () => world().waves.phase === "fighting")
    const wave = [...world().pending.map((pending) => pending.kind), ...world().enemies.map((enemy) => enemy.kind)]
    expect(wave.sort()).toEqual(expandWave(defaultTuning.challenges.gauntlet3.waves.scripted[1]!))
  })
})
