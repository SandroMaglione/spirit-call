/**
 * What gives the fight its peaks: the Gunner's magazine (fire, then reload
 * or switch out), and enemies breaking under pressure.
 */
import * as Inspector from "@typeonce/ritmo/Inspector"
import { matches } from "../src/features/matches.ts"
import { describe, expect, it } from "vitest"

import { defaultTuning, engine, tuningWith } from "../src/config/tuning.ts"
import { Attacker, AttackPhase, Dash, DodgeChain, ElementState, Enemy, Energy, Game, Health, Player, Poise, SlowMotion, Stats, Stunned, Vortex, BasicAttack } from "../src/schema.ts"
import { cursorAt, doubleTap, gunner, placeDummies, start, steps, plainAttack, expectOk } from "./helpers.ts"

const Charge = Game.Inspector("Test/Charge", { queries: { player: Game.Query({ selection: { energy: Game.Query.read(Energy) }, with: [Player] }) } }, ({ queries }) => queries.player.read(matches(queries.player)[0]!, "energy").current)

const Fight = Game.Inspector("Test/Spark", {
  queries: {
    weapon: Game.Query({ selection: { basicAttack: Game.Query.read(BasicAttack) }, with: [Player] }),
    enemies: Game.Query({
      selection: { health: Game.Query.read(Health), state: Game.Query.read(ElementState), poise: Game.Query.read(Poise), stunned: Game.Query.read(Stunned), phase: Game.Query.read(AttackPhase) },
      with: [Enemy]
    }),
    vortices: Game.Query({ selection: { vortex: Game.Query.read(Vortex) } })
  }
}, ({ queries }) => {
  const [weapon] = matches(queries.weapon)
  return {
    weapon: weapon === undefined ? undefined : queries.weapon.read(weapon, "basicAttack"),
    enemies: matches(queries.enemies).map((entity) => ({
      health: queries.enemies.read(entity, "health").current,
      state: queries.enemies.read(entity, "state").current?.id ?? null,
      poise: queries.enemies.read(entity, "poise"),
      stunned: queries.enemies.read(entity, "stunned").remaining,
      phase: queries.enemies.read(entity, "phase")._tag
    })),
    vortices: matches(queries.vortices).map((entity) => queries.vortices.read(entity, "vortex"))
  }
})

/** Clicks every `every` frames from `from`, `count` times. */
const clicks = (from: number, count: number, every: number) =>
  Array.from({ length: count }, (_, index) => [
    { frame: from + index * every, press: ["primary" as const] },
    { frame: from + index * every + 2, release: ["primary" as const] }
  ]).flat()

describe("the Gunner's magazine", () => {
  const magazine = plainAttack(defaultTuning, "gun").magazine!

  it("fires its rounds, then reloads before firing again, full", () => {
    const run = start({ build: gunner, pointer: [{ frame: 0, move: cursorAt({ x: 300, y: 0 }) }, ...clicks(1, 40, 12)] })
    const seen: Array<{ spent: number; reloading: number }> = []
    for (let step = 0; step < steps(5); step++) {
      run.step()
      const weapon = Inspector.run(run.runtime, Fight).weapon!
      seen.push({ spent: weapon.spent, reloading: weapon.reloading })
    }
    expect(Math.max(...seen.map((weapon) => weapon.spent))).toBe(magazine.rounds)
    const reloadStarts = seen.findIndex((weapon) => weapon.reloading > 0)
    expect(reloadStarts).toBeGreaterThan(0)
    // While reloading, nothing more is fired; then the magazine is full again and firing goes on.
    const reload = seen.slice(reloadStarts, reloadStarts + steps(magazine.reload) - 1)
    expect(reload.every((weapon) => weapon.spent === magazine.rounds && weapon.reloading > 0)).toBe(true)
    const after = seen.slice(reloadStarts + steps(magazine.reload) + 1)
    expect(after.some((weapon) => weapon.spent > 0 && weapon.spent < magazine.rounds)).toBe(true)
  })
})

describe("the Gunner's charged shot", () => {
  // Single shots only (no spread), at a sturdy dummy straight ahead.
  const gun = plainAttack(defaultTuning, "gun")
  const single = gun.combo[0]!
  const tuning = tuningWith({ classes: { gun: { plain: { combo: [single, single, single] } } }, enemies: { dummy: { hp: 500 } } })
  const atk = defaultTuning.characters.gunner.stats.atk
  const rounds = gun.magazine!.rounds
  /** `shots` quick shots, then a press held to a full charge and released. */
  const charged = (shots: number) => {
    const charge = shots * 12 + 4
    const run = start({
      build: gunner,
      tuning,
      pointer: [{ frame: 0, move: cursorAt({ x: 300, y: 0 }) }, ...clicks(1, shots, 12), { frame: charge, press: ["primary"] }, { frame: charge + steps(gun.power!.holdDelay + gun.power!.chargeTime) + 4, release: ["primary"] }]
    })
    expectOk(run.runtime.tick(placeDummies([{ x: 300, y: 0 }], tuning)))
    run.step(charge + steps(2.2))
    return run
  }
  const shot = (atk * single.power) / 100
  const full = (atk * gun.power!.move.power) / 100

  it("deals full damage from a full magazine, and empties it", () => {
    const run = charged(0)
    // The press that starts the charge fires a shot of its own.
    expect(Inspector.run(run.runtime, Fight).enemies[0]!.health).toBeCloseTo(500 - shot - full, 6)
  })

  it("deals the share of the rounds left", () => {
    const run = charged(2)
    // Two shots, then the press's own (which counts toward the charge), and the three rounds left.
    expect(Inspector.run(run.runtime, Fight).enemies[0]!.health).toBeCloseTo(500 - 3 * shot - (full * 4) / rounds, 6)
  })
})

describe("breaking", () => {
  // Dummies that break like a Chaser (training dummies never do), and one that winds up an attack.
  const breakable = tuningWith({ enemies: { dummy: { poise: 0.5, hp: 200 } } })
  const rules = defaultTuning.breaking

  it("breaks an enemy under a pressed attack: stunned, then it recovers with an empty bar", () => {
    const run = start({ tuning: breakable, pointer: [{ frame: 0, move: cursorAt({ x: 60, y: 0 }) }, ...clicks(1, 30, 14)] })
    expectOk(run.runtime.tick(placeDummies([{ x: 60, y: 0 }], breakable)))
    let broke = -1
    for (let step = 0; step < steps(6) && broke < 0; step++) {
      run.step()
      if (Inspector.run(run.runtime, Fight).enemies[0]!.poise.broken > 0) broke = step
    }
    expect(broke).toBeGreaterThan(0)
    expect(Inspector.run(run.runtime, Fight).enemies[0]!.stunned).toBeGreaterThan(0)
    run.step(steps(rules.seconds + rules.hitStop) + 30)
    // Still under attack, it has recovered and fills again from empty.
    expect(Inspector.run(run.runtime, Fight).enemies[0]!.poise.broken).toBe(0)
    expect(Inspector.run(run.runtime, Fight).enemies[0]!.poise.current).toBeLessThan(0.5 * 200)
  })

  it("fills the team's energy when it breaks one, on top of what the blows gave (when breaks give any)", () => {
    const charging = tuningWith({ enemies: { dummy: { poise: 0.5, hp: 200 } }, energy: { break: 15 } })
    const run = start({ tuning: charging, pointer: [{ frame: 0, move: cursorAt({ x: 60, y: 0 }) }, ...clicks(1, 30, 14)] })
    expectOk(run.runtime.tick(placeDummies([{ x: 60, y: 0 }], charging)))
    let before = 0
    for (let step = 0; step < steps(6); step++) {
      before = Inspector.run(run.runtime, Charge)
      run.step()
      if (Inspector.run(run.runtime, Fight).enemies[0]!.poise.broken > 0) break
    }
    expect(Inspector.run(run.runtime, Charge) - before).toBeGreaterThanOrEqual(15)
  })

  it("never breaks from chip damage that lets the bar drain", () => {
    // One click every 2.5 seconds: the bar drains between hits.
    const run = start({ tuning: breakable, pointer: [{ frame: 0, move: cursorAt({ x: 60, y: 0 }) }, ...clicks(1, 6, steps(2.5))] })
    expectOk(run.runtime.tick(placeDummies([{ x: 60, y: 0 }], breakable)))
    let broke = false
    for (let step = 0; step < steps(15); step++) {
      run.step()
      broke ||= Inspector.run(run.runtime, Fight).enemies[0]!.poise.broken > 0
    }
    expect(broke).toBe(false)
  })

  it("cuts off the windup of an enemy that breaks", () => {
    const winding = tuningWith({
      enemies: {
        dummy: {
          poise: 0.5,
          attacks: [{ kind: "melee", id: "swipe", minRange: 0, triggerRange: 400, windup: 2, aimLock: 0.5, active: 0.1, recovery: 0.3, cooldown: 0.5, power: 10, knockback: 0, weight: 1, followUp: null, element: null, lead: 0, read: null, phase: 0, opens: false, reach: 100, arcDegrees: 90 }]
        }
      }
    })
    const run = start({ tuning: winding })
    expectOk(run.runtime.tick(placeDummies([{ x: 200, y: 0 }], winding)))
    run.step(5)
    expect(Inspector.run(run.runtime, Fight).enemies[0]!.phase).toBe("windup")
    const Break = Game.System("Test/Break", { queries: { enemies: Game.Query({ selection: { poise: Game.Query.write(Poise), stunned: Game.Query.write(Stunned) } }) } }, ({ queries }) => {
      for (const entity of matches(queries.enemies)) {
        queries.enemies.write(entity, "poise", { current: 200, broken: 2, quiet: 0 })
        queries.enemies.write(entity, "stunned", { remaining: 2 })
      }
    })
    expectOk(run.runtime.tick(Game.Schedule(Break)))
    run.step(2)
    expect(Inspector.run(run.runtime, Fight).enemies[0]!.phase).toBe("ready")
  })
})

describe("a perfect dodge", () => {
  // A dummy that winds up a wide swipe all around it, long enough to dash at any moment of it.
  const swipe = { kind: "melee" as const, id: "swipe", minRange: 0, triggerRange: 400, windup: 1, aimLock: 0.5, active: 0.1, recovery: 0.5, cooldown: 5, power: 10, knockback: 0, weight: 1, followUp: null, element: null, lead: 0, read: null, phase: 0, opens: false, reach: 130, arcDegrees: 360 }
  const tuning = tuningWith({ enemies: { dummy: { poise: 0.5, attacks: [swipe] } } })
  const Dodger = Game.Inspector("Test/Dodger", {
    queries: { player: Game.Query({ selection: { dash: Game.Query.read(Dash), health: Game.Query.read(Health) }, with: [Player] }) },
    resources: { slow: Game.System.readResource(SlowMotion) }
  }, ({ queries, resources }) => ({ dash: queries.player.read(matches(queries.player)[0]!, "dash"), health: queries.player.read(matches(queries.player)[0]!, "health").current, slow: resources.slow.get() }))

  /** The step the swipe goes off on (the dummy 80 to her right). */
  const landsAt = (() => {
    const dry = start({ tuning })
    expectOk(dry.runtime.tick(placeDummies([{ x: 80, y: 0 }], tuning)))
    for (let step = 1; step < 300; step++) {
      dry.step()
      if (Inspector.run(dry.runtime, Fight).enemies[0]!.phase === "active") return step
    }
    throw new Error("the swipe never went off")
  })()
  /** A run whose dash (away, screen up) starts `early` steps before the swipe goes off (a double tap read on the following steps). */
  const dodging = (early: number | null) => {
    const run = start({ tuning, keys: early === null ? [] : doubleTap("up", landsAt - early - 3, { hold: true }) })
    expectOk(run.runtime.tick(placeDummies([{ x: 80, y: 0 }], tuning)))
    return run
  }
  const hp = defaultTuning.characters.swordsman.stats.hp

  it("rewards a dash at the last moment: a brief slow motion and the dash back, but nothing toward a break", () => {
    const run = dodging(1)
    run.step(landsAt + 3)
    const state = Inspector.run(run.runtime, Dodger)
    expect(state.dash.perfect).toBe(true)
    expect(state.dash.cooldown).toBe(0)
    expect(state.slow.remaining).toBeGreaterThan(0)
    expect(state.slow.remaining).toBeLessThanOrEqual(defaultTuning.perfectDodge.slowSeconds)
    expect(state.health).toBe(hp)
    expect(Inspector.run(run.runtime, Fight).enemies[0]!.poise.current).toBe(0)
  })

  it("grows its reward along a chain of them, one after another, up to the chain's last step", () => {
    const Chain = Game.Inspector("Test/Chain", { resources: { chain: Game.System.readResource(DodgeChain), slow: Game.System.readResource(SlowMotion), stats: Game.System.readResource(Stats) } }, ({ resources }) => ({ chain: resources.chain.get(), slow: resources.slow.get(), longest: resources.stats.get().tally.longestChain }))
    const rules = defaultTuning.perfectDodge
    /** A perfect dodge with `count` already in the chain (and its window still open): the chain after it, and its slow. */
    const after = (count: number) => {
      const run = dodging(1)
      const Seed = Game.System("Test/SeedChain", { resources: { chain: Game.System.writeResource(DodgeChain) } }, ({ resources }) => resources.chain.set({ count, remaining: count > 0 ? 100 : 0 }))
      expectOk(run.runtime.tick(Game.Schedule(Seed)))
      for (let step = 0; step < landsAt + 3 && Inspector.run(run.runtime, Chain).slow.remaining <= 0; step++) run.step()
      return Inspector.run(run.runtime, Chain)
    }
    const first = after(0), second = after(1), last = after(rules.chain.slow.length)
    expect(first.chain.count).toBe(1)
    expect(second.chain.count).toBe(2)
    expect(second.slow.remaining).toBeGreaterThan(first.slow.remaining)
    // Past its last step it holds there.
    expect(last.chain.count).toBe(rules.chain.slow.length)
    expect(last.slow.remaining).toBeCloseTo(rules.slowSeconds * rules.chain.slow.at(-1)!, 1)
    expect(first.chain.remaining).toBeCloseTo(rules.chain.window, 1)
    // The run keeps its longest chain, for stars.
    expect(second.longest).toBe(2)
  })

  it("tallies a perfect dodge for stars, and a blow that lands as a hit taken", () => {
    const Tally = Game.Inspector("Test/Tally", { resources: { stats: Game.System.readResource(Stats) } }, ({ resources }) => resources.stats.get().tally)
    const dodged = dodging(1)
    dodged.step(landsAt + 3)
    expect(Inspector.run(dodged.runtime, Tally)).toMatchObject({ perfectDodges: 1, longestChain: 1, hitsTaken: 0, healthLeft: 100 })
    const struck = dodging(null)
    struck.step(landsAt + 3)
    expect(Inspector.run(struck.runtime, Tally)).toMatchObject({ perfectDodges: 0, longestChain: 0, hitsTaken: 1 })
    expect(Inspector.run(struck.runtime, Tally).healthLeft).toBeLessThan(100)
  })

  it("counts the blow landing where she dashed from, though the dash already carried her out of it", () => {
    const run = dodging(steps(defaultTuning.perfectDodge.window) - 2)
    run.step(landsAt + 3)
    expect(Inspector.run(run.runtime, Dodger).dash.perfect).toBe(true)
  })

  it("allows an earlier practice dodge while keeping normal enemies' timing", () => {
    const early = steps(0.3)
    const normal = dodging(early)
    normal.step(landsAt + 3)
    expect(Inspector.run(normal.runtime, Dodger).dash.perfect).toBe(false)

    // The same swipe and input, with only the practice partner's timing changed.
    const practice = tuningWith({ enemies: { dummy: { poise: 0.5, attacks: [swipe], perfectDodgeWindow: defaultTuning.enemies.sparringDummy.perfectDodgeWindow } } })
    const run = start({ tuning: practice, keys: doubleTap("up", landsAt - early - 3, { hold: true }) })
    expectOk(run.runtime.tick(placeDummies([{ x: 80, y: 0 }], practice)))
    run.step(landsAt + 3)
    expect(Inspector.run(run.runtime, Dodger).dash.perfect).toBe(true)
    expect(Inspector.run(run.runtime, Dodger).health).toBe(hp)
  })

  it("still rejects a practice dash taken before its wider window", () => {
    const practice = tuningWith({ enemies: { dummy: { attacks: [swipe], perfectDodgeWindow: defaultTuning.enemies.sparringDummy.perfectDodgeWindow } } })
    const run = start({ tuning: practice, keys: doubleTap("up", landsAt - steps(0.55) - 3, { hold: true }) })
    expectOk(run.runtime.tick(placeDummies([{ x: 80, y: 0 }], practice)))
    run.step(landsAt + 3)
    expect(Inspector.run(run.runtime, Dodger).dash.perfect).toBe(false)
  })

  it("slows only the enemies: their windup crawls while she runs at full speed", () => {
    const run = start({ tuning, keys: [{ frame: 0, press: ["left"] }] })
    expectOk(run.runtime.tick(placeDummies([{ x: 80, y: 0 }], tuning)))
    run.step(10)
    const Slow = Game.System("Test/Slow", { resources: { slow: Game.System.writeResource(SlowMotion) } }, ({ resources }) => {
      resources.slow.set({ remaining: 1, scale: 0.25, dodge: true })
    })
    expectOk(run.runtime.tick(Game.Schedule(Slow)))
    const before = { at: run.player().position, windup: Inspector.run(run.runtime, Fight).enemies[0]!.phase }
    const AttackerElapsed = Game.Inspector("Test/Elapsed", { queries: { enemies: Game.Query({ selection: { attacker: Game.Query.read(Attacker) } }) } }, ({ queries }) => queries.enemies.read(matches(queries.enemies)[0]!, "attacker").elapsed)
    const start0 = Inspector.run(run.runtime, AttackerElapsed)
    run.step(30)
    expect(before.windup).toBe("windup")
    // Half a second: her run covers her full speed's worth, its windup a quarter of that time.
    expect(Inspector.run(run.runtime, AttackerElapsed) - start0).toBeCloseTo(0.5 * 0.25, 6)
    expect(Math.abs(run.player().position.x - before.at.x) + Math.abs(run.player().position.y - before.at.y)).toBeGreaterThan(0.5 * defaultTuning.characters.swordsman.stats.speed * 0.9)
  })

  it("is only a plain dodge when the dash comes early", () => {
    const run = dodging(steps(0.4))
    run.step(landsAt + 3)
    const state = Inspector.run(run.runtime, Dodger)
    expect(state.dash.perfect).toBe(false)
    expect(state.slow.remaining).toBe(0)
    expect(state.health).toBe(hp)
  })

  it("is a hit without a dash", () => {
    const run = dodging(null)
    run.step(landsAt + 3)
    expect(Inspector.run(run.runtime, Dodger).health).toBeLessThan(hp)
  })
})

describe("the dash strike", () => {
  const sword = plainAttack(defaultTuning, "blade")
  const DashWeapon = Game.Inspector("Test/DashWeapon", {
    queries: { player: Game.Query({ selection: { basicAttack: Game.Query.read(BasicAttack) }, with: [Player] }) }
  }, ({ queries }) => queries.player.read(matches(queries.player)[0]!, "basicAttack"))
  /** A dash toward a sturdy dummy, and an attack pressed `after` steps into it. */
  const strike = (after: number) => {
    const tuning = tuningWith({ enemies: { dummy: { hp: 500 } } })
    const run = start({ tuning, pointer: [{ frame: 0, move: cursorAt({ x: 200, y: 0 }) }, ...clicks(3 + after, 1, 1)], keys: doubleTap("right", 0, { hold: true }) })
    expectOk(run.runtime.tick(placeDummies([{ x: 260, y: 0 }], tuning)))
    return run
  }

  it("strikes out of a dash with the weapon's dash move, once per dash", () => {
    const run = strike(2)
    run.step(12)
    expect(Inspector.run(run.runtime, DashWeapon).sinceDashStrike).toBeLessThan(0.2)
    expect(Inspector.run(run.runtime, DashWeapon).recovery).toBe(sword.dash.recovery)
  })

  it("is a plain combo move when pressed long after the dash", () => {
    const run = strike(Math.ceil((defaultTuning.dash.duration + defaultTuning.dash.attackWindow) / engine.step.dt) + 10)
    run.step(60)
    expect(Inspector.run(run.runtime, DashWeapon).sinceDashStrike).toBeNull()
    expect(Inspector.run(run.runtime, DashWeapon).step).toBe(0)
  })
})
