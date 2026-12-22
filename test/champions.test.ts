/**
 * Champions (see `Tuning.champions` and docs/enemies.md): an elite pushed
 * further, the hardest enemy of a challenge, that stays across waves and must
 * fall before the challenge clears.
 */
import * as Command from "@typeonce/ritmo/Command"
import * as Events from "@typeonce/ritmo/Events"
import * as Inspector from "@typeonce/ritmo/Inspector"
import { matches } from "../src/features/matches.ts"
import { describe, expect, it } from "vitest"

import { defaultTuning, engine } from "../src/config/tuning.ts"
import type { Tuning } from "../src/config/tuning.ts"
import { champion, clearWaves, entryChampion } from "../src/content/challenges.ts"
import type { ChallengeSpec } from "../src/content/challenges.ts"
import { validateContent } from "../src/content/validate.ts"
import { championPower, enemyStats, restOf } from "../src/features/enemies.ts"
import { knockbackTaken } from "../src/features/motion.ts"
import { movesetOf } from "../src/features/moveset.ts"
import { poiseOf } from "../src/features/poise.ts"
import { UiRequest, Attacker, Body, CombatStats, ElementAffinities, Elite, Enemy, Game, Health, Invulnerable, Player, Waves } from "../src/schema.ts"
import { ReadFlow, plainEnemies, start, expectOk } from "./helpers.ts"

const steps = (seconds: number) => Math.ceil(seconds / engine.step.dt)
const rules = defaultTuning.champions

/** The default tuning with the swarm challenge replaced by `spec`. */
const withChallenge = (spec: Partial<ChallengeSpec>): Tuning => ({
  ...defaultTuning,
  challenges: { ...defaultTuning.challenges, swarm: { ...defaultTuning.challenges.swarm, ...spec } }
})

const Field = Game.Inspector("Test/Champions", {
  queries: {
    enemies: Game.Query({
      selection: {
        enemy: Game.Query.read(Enemy),
        health: Game.Query.read(Health),
        stats: Game.Query.read(CombatStats),
        body: Game.Query.read(Body),
        affinities: Game.Query.read(ElementAffinities),
        elite: Game.Query.optional(Elite),
        attacker: Game.Query.read(Attacker)
      }
    })
  },
  resources: { waves: Game.System.readResource(Waves) }
}, ({ queries, resources }) => ({
  waves: resources.waves.get(),
  enemies: matches(queries.enemies).map((entity) => ({
    id: entity,
    kind: queries.enemies.read(entity, "enemy").kind,
    champion: queries.enemies.read(entity, "enemy").champion,
    health: queries.enemies.read(entity, "health"),
    stats: queries.enemies.read(entity, "stats"),
    radius: queries.enemies.read(entity, "body").radius,
    affinities: queries.enemies.read(entity, "affinities"),
    element: queries.enemies.read(entity, "elite")?.element ?? null,
    cooldown: queries.enemies.read(entity, "attacker").cooldown
  }))
}))

/** Removes every enemy but champions as soon as it appears; with `champions`, champions too. */
const wipe = (champions: boolean) => Game.System("Test/Wipe", { queries: { enemies: Game.Query({ selection: { enemy: Game.Query.read(Enemy) } }) }, commands: Command.allow(Command.despawns(Enemy)) }, ({ queries, commands }) => {
  for (const entity of matches(queries.enemies)) if (champions || !queries.enemies.read(entity, "enemy").champion) commands.despawn(entity)
})

/** Keeps the player untouchable, so only the objective ends the run. */
const Shield = Game.System("Test/Shield", { queries: { player: Game.Query({ selection: { invulnerable: Game.Query.write(Invulnerable) }, with: [Player] }) } }, ({ queries }) => {
  for (const entity of matches(queries.player)) queries.player.write(entity, "invulnerable", { remaining: 10 })
})

/** The swarm challenge (replaced by the test's) with waves on, stepped with the field wiped as it comes. */
const play = (tuning: Tuning) => {
  const run = start({ tuning, waves: true, challenge: "swarm" })
  const flow = () => Inspector.run(run.runtime, ReadFlow)
  const tick = (count: number, champions: boolean) => {
    for (let index = 0; index < count; index++) {
      expectOk(run.runtime.tick(Game.Schedule(Shield, wipe(champions), Game.Schedule.applyDeferred())))
      run.step()
    }
  }
  return { ...run, flow, tick, field: () => Inspector.run(run.runtime, Field) }
}

const timing = defaultTuning.waves
const perWave = timing.breakDuration + timing.spawnInterval * 3 + timing.spawnWarning + 1

describe("champions", () => {
  it("come alone, bigger, much tougher, stronger, faster, and carrying their element like an elite", () => {
    const run = start({ tuning: withChallenge({ objective: clearWaves(), waves: { scripted: [[champion("chaser", "fire")]], endless: null } }), waves: true, challenge: "swarm" })
    run.step(steps(timing.firstDelay + timing.spawnWarning) + 3)
    const [one, ...rest] = Inspector.run(run.runtime, Field).enemies
    // Chasers come in groups; a champion comes alone.
    expect(rest).toEqual([])
    const base = enemyStats(plainEnemies(defaultTuning), "chaser", 1)
    expect(one).toMatchObject({ kind: "chaser", champion: true, element: "fire" })
    const power = championPower(defaultTuning, 1)
    // A champion with its own moveset has its own share of a champion's health on top (see content/champions.ts).
    expect(one!.health.max).toBe(Math.round(base.hp * power.health * (rules.movesets.chaser?.health ?? 1)))
    expect(one!.stats.atk).toBe(Math.round(base.atk * power.atk))
    expect(one!.stats.speed).toBeCloseTo(base.speed * rules.speed, 6)
    expect(one!.radius).toBeCloseTo(defaultTuning.enemies.chaser.radius * rules.scale, 6)
    expect(one!.affinities.fire).toBe("immune")
  })

  it("are pushed less, and break on a smaller share of their health", () => {
    expect(knockbackTaken(defaultTuning, "brute", true)).toBeCloseTo(knockbackTaken(defaultTuning, "brute") * rules.knockback, 9)
    expect(poiseOf(defaultTuning, "brute", 1000, true)).toBeCloseTo(poiseOf(defaultTuning, "brute", 1000) * rules.poise, 9)
  })

  it("grow along the main line: a first taste in chapter one, the full numbers from the late chapters", () => {
    const first = championPower(defaultTuning, rules.early.level), full = championPower(defaultTuning, rules.fullAt)
    expect(first).toEqual({ health: rules.early.health, atk: rules.early.atk, cooldown: rules.early.cooldown })
    expect(full).toEqual({ health: rules.health, atk: rules.atk, cooldown: rules.cooldown })
    expect(championPower(defaultTuning, 40)).toEqual(full)
    const middle = championPower(defaultTuning, (rules.early.level + rules.fullAt) / 2)
    expect(middle.health).toBeGreaterThan(first.health)
    expect(middle.health).toBeLessThan(full.health)
  })

  it("wait their cooldown times their share, with their kind's telegraphs", () => {
    // A brute champion next to the player: after its first attack, it waits its cooldown times its share at the run's level.
    const run = start({ tuning: withChallenge({ objective: clearWaves(), waves: { scripted: [[champion("brute", "thunder")]], endless: null } }), waves: true, challenge: "swarm" })
    expectOk(run.runtime.tick(Game.Schedule(Shield)))
    let longest = 0
    for (let step = 0; step < steps(12); step++) {
      expectOk(run.runtime.tick(Game.Schedule(Shield)))
      run.step()
      const brute = Inspector.run(run.runtime, Field).enemies.find((enemy) => enemy.champion)
      if (brute !== undefined) longest = Math.max(longest, brute.cooldown)
    }
    const slowest = Math.max(...movesetOf(defaultTuning, { kind: "brute", champion: true }).map((attack) => attack.cooldown))
    expect(longest).toBeGreaterThan(0)
    expect(longest).toBeLessThanOrEqual(slowest * restOf(defaultTuning, 1, true) + 1e-9)
    // Later on, a champion waits less than its kind.
    expect(restOf(defaultTuning, rules.fullAt, true)).toBeLessThan(restOf(defaultTuning, rules.fullAt, false))
  })

  it("stay across waves: the next wave comes while the champion stands, and the challenge clears only once it has fallen", () => {
    const run = play(withChallenge({ objective: clearWaves(), waves: { scripted: [[champion("brute", "fire"), "chaser"], ["chaser"], ["chaser"]], endless: null } }))
    // Every other enemy falls at once: the waves go on around the champion.
    run.tick(steps(timing.firstDelay + perWave * 3), false)
    const field = run.field()
    expect(field.waves.number).toBe(3)
    expect(field.enemies.map((enemy) => enemy.champion)).toEqual([true])
    // The last wave is down, but the champion stands: not cleared.
    expect(field.waves.phase).toBe("fighting")
    expect(run.flow()).toBe("Playing")
    run.tick(steps(perWave), true)
    expect(run.flow()).toBe("Cleared")
  })

  it("ship in each chapter's finale, never as a kind that keeps its distance", () => {
    // Every chapter ends with a champion's quest, and each brings a kind's champion in.
    const finales = Object.keys(defaultTuning.chapters).map((chapter) => Object.values(defaultTuning.quests).findLast((quest) => quest.chapter === chapter)!)
    for (const quest of finales) {
      expect(defaultTuning.challenges[quest.challenge].waves.scripted.flat().filter(entryChampion)).toHaveLength(1)
      expect(quest.introduces?.novelty.kind).toBe("champion")
    }
    expect(validateContent(defaultTuning)).toEqual([])
    const sniper = withChallenge({ objective: clearWaves(), waves: { scripted: [[champion("sniper", "thunder")]], endless: null } })
    expect(validateContent(sniper)).toContain("challenge swarm: wave 1 has a champion sniper, which keeps its distance (champions are melee or area kinds)")
  })

  it("join Enemy Practice when asked: a champion of the first pick that fights up close, with the others", () => {
    const run = start({ flow: "Menu", waves: true })
    Events.send(run.runtime, UiRequest, { kind: "start", team: [{ character: "swordsman" }], challenge: "practice", enemyLevel: 1, practice: { kinds: ["sniper", "chaser"], elites: false, champion: true } })
    run.step(steps(timing.firstDelay + 10 * timing.spawnInterval + timing.spawnWarning) + 3)
    const champions = Inspector.run(run.runtime, Field).enemies.filter((enemy) => enemy.champion)
    expect(champions.map((enemy) => enemy.kind)).toEqual(["chaser"])
    expect(champions[0]!.element).not.toBeNull()
  })
})

describe("pacing", () => {
  it("lets low levels breathe between attacks, easing to their kind's own wait", () => {
    const pacing = defaultTuning.pacing
    expect(restOf(defaultTuning, 1, false)).toBeCloseTo(pacing.restAtFirst, 9)
    expect(restOf(defaultTuning, pacing.fullAt, false)).toBe(1)
    expect(restOf(defaultTuning, 30, false)).toBe(1)
    expect(restOf(defaultTuning, 5, false)).toBeLessThan(pacing.restAtFirst)
    expect(restOf(defaultTuning, 5, false)).toBeGreaterThan(1)
  })
})
