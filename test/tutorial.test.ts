import * as Events from "@typeonce/ritmo/Events"
import * as Inspector from "@typeonce/ritmo/Inspector"
import { matches } from "../src/features/matches.ts"
import { describe, expect, it } from "vitest"

import type { Touch } from "@typeonce/ritmo-browser"
import type { Vec2 } from "@typeonce/ritmo-math/Vec2"

import type { TouchButton } from "../src/config/input.ts"
import { defaultTuning } from "../src/config/tuning.ts"
import { tutorialSteps } from "../src/content/tutorial.ts"
import { tutorialSpot, tutorialSuccessSeconds } from "../src/features/tutorial.ts"
import { UiRequest, AttackPhase, Enemy, Game, Health, Immortal, PerfectDodged, Player, Position, PrevPosition, RunResult, SlowMotion, Tutorial, tutorialStart } from "../src/schema.ts"
import { doubleTap, start, steps, expectOk } from "./helpers.ts"

const World = Game.Inspector("Test/Tutorial", {
  queries: {
    enemies: Game.Query({ selection: { enemy: Game.Query.read(Enemy), position: Game.Query.read(Position), health: Game.Query.read(Health), immortal: Game.Query.optional(Immortal) } }),
    player: Game.Query({ selection: { position: Game.Query.read(Position), health: Game.Query.read(Health) }, with: [Player] })
  },
  resources: { tutorial: Game.System.readResource(Tutorial), result: Game.System.readResource(RunResult), slow: Game.System.readResource(SlowMotion) }
}, ({ queries, resources }) => ({
  step: resources.tutorial.get().step,
  count: resources.tutorial.get().count,
  result: resources.result.get(),
  slow: resources.slow.get().remaining,
  enemies: matches(queries.enemies).map((entity) => {
    return { kind: queries.enemies.read(entity, "enemy").kind, position: queries.enemies.read(entity, "position"), immortal: queries.enemies.read(entity, "immortal") !== undefined, health: queries.enemies.read(entity, "health").current }
  }),
  player: matches(queries.player).map((entity) => queries.player.read(entity, "position"))[0]
}))

/** Puts the player at `at` (a test's shortcut for walking there). */
const putAt = (at: Vec2) => Game.Schedule(Game.System("Test/PutPlayer", {
  queries: { player: Game.Query({ selection: { position: Game.Query.write(Position), previous: Game.Query.write(PrevPosition) }, with: [Player] }) }
}, ({ queries }) => {
  for (const entity of matches(queries.player)) {
    queries.player.write(entity, "position", at)
    queries.player.write(entity, "previous", at)
  }
}))

const PerfectDodge = Game.Schedule(Game.System("Test/PerfectDodge", { events: { perfect: Game.System.writeEvent(PerfectDodged) } }, ({ events }) => {
  events.perfect.emit({ at: { x: 0, y: 0 }, chain: 1 })
}))

/** A tap of `button` at `frame`. */
const tap = (button: TouchButton, frame: number): Touch.Timeline<TouchButton> => [{ frame, press: [button] }, { frame: frame + 1, release: [button] }]

describe("the tutorial", () => {
  it("asks each thing in turn, counting what the player does, and stands up dummies that never fall", () => {
    const run = start({
      challenge: "tutorial",
      waves: true,
      device: "touch",
      touch: [
        ...tap("dash", 10), ...tap("dash", 40),
        ...tap("attack", 80), ...tap("attack", 110), ...tap("attack", 140), ...tap("attack", 170), ...tap("attack", 200), ...tap("attack", 230),
        ...tap("special", 300),
        ...tap("ultimate", 400)
      ]
    })
    const world = () => Inspector.run(run.runtime, World)
    expect(world().step).toBe(0)
    expect(world().enemies).toEqual([])

    // Move: into the circle.
    const move = tutorialSteps[0]
    if (move?.kind !== "move") throw new Error("the tutorial starts by moving")
    expectOk(run.runtime.tick(putAt(tutorialSpot(defaultTuning, move.to))))
    run.step(2)
    expect(world().step).toBe(1)

    // Dash, twice.
    run.step(60)
    expect(world().step).toBe(2)
    // A dummy to hit, which never falls.
    expect(world().enemies).toMatchObject([{ kind: "sparringDummy", immortal: true }])
    const dummy = world().enemies[0]!.position
    const player = world().player!
    expect(Math.hypot(dummy.x - player.x, dummy.y - player.y)).toBeLessThanOrEqual(220)

    // Attack: four blows on it.
    expectOk(run.runtime.tick(putAt({ x: dummy.x - 50, y: dummy.y })))
    run.step(200)
    expect(world().step).toBe(3)

    // The special, then the ultimate (its energy filled for it).
    run.step(100)
    expect(world().step).toBe(4)
    run.step(100)
    expect(world().step).toBe(5)
    // A sparring dummy to dodge, in the dummy's place.
    run.step(2)
    expect(world().enemies.map((enemy) => enemy.kind)).toEqual(["sparringDummy"])

    // The perfect dodge: then the tutorial is done.
    expectOk(run.runtime.tick(PerfectDodge))
    run.step(2)
    expect(world().step).toBe(tutorialSteps.length)
    expect(world().player).toBeDefined()
    expect(run.runtime.debug.dump().machines["Shooter/Flow"]?.current._tag).toBe("Playing")
    expect(world().result).toBeNull()
    run.step(steps(tutorialSuccessSeconds))
    expect(run.runtime.debug.dump().machines["Shooter/Flow"]?.current._tag).toBe("Cleared")
    expect(world().result).toMatchObject({ cleared: true, challenge: "tutorial" })
    // The clear stays for the player's choice, even after the former automatic exit time.
    run.step(steps(5))
    expect(run.runtime.debug.dump().machines["Shooter/Flow"]?.current._tag).toBe("Cleared")

    // Starting the first quest uses the normal results-to-quest path and clears the tutorial state.
    Events.send(run.runtime, UiRequest, { kind: "start", team: [{ character: "swordsman" }], challenge: "firstBlood", enemyLevel: 1 })
    run.step(2)
    expect(run.runtime.debug.dump().machines["Shooter/Flow"]?.current._tag).toBe("Playing")
    expect(world().result).toBeNull()
    expect(world().step).toBe(0)
  })

  it("never lets the team fall, and has no waves", () => {
    const run = start({ challenge: "tutorial", waves: true })
    run.step(600)
    expect(Inspector.run(run.runtime, World).enemies).toEqual([])
    expect(run.player()).toBeDefined()
  })

  it.each([defaultTuning.perfectDodge.slowSeconds, 1.2])("lets a real dummy dodge's %s-second slow motion finish before results", (slowSeconds) => {
    const BeginDodge = Game.Schedule(Game.System("Test/BeginTutorialDodge", { resources: { tutorial: Game.System.writeResource(Tutorial) } }, ({ resources }) => {
      resources.tutorial.set({ ...tutorialStart, step: 5 })
    }))
    const Phase = Game.Inspector("Test/TutorialDummyPhase", { queries: { enemies: Game.Query({ selection: { phase: Game.Query.read(AttackPhase) } }) } }, ({ queries }) => matches(queries.enemies).map((entity) => queries.enemies.read(entity, "phase")._tag)[0])
    const prepare = (run: ReturnType<typeof start>) => {
      expectOk(run.runtime.tick(BeginDodge))
      run.step(2)
      const dummy = Inspector.run(run.runtime, World).enemies[0]!.position
      expectOk(run.runtime.tick(putAt({ x: dummy.x - 60, y: dummy.y })))
    }
    const dry = start({ challenge: "tutorial", waves: true, toughness: true })
    prepare(dry)
    let landsAt = 2
    while (landsAt < 300 && Inspector.run(dry.runtime, Phase) !== "active") {
      dry.step()
      landsAt++
    }
    expect(landsAt).toBeLessThan(300)
    const tuning = { ...defaultTuning, perfectDodge: { ...defaultTuning.perfectDodge, slowSeconds } }
    const run = start({ challenge: "tutorial", tuning, waves: true, toughness: true, keys: doubleTap("up", landsAt - steps(0.3) - 3, { hold: true }) })
    prepare(run)
    run.step(landsAt + 3 - 2)
    expect(Inspector.run(run.runtime, World).step).toBe(tutorialSteps.length)
    expect(Inspector.run(run.runtime, World).slow).toBeGreaterThan(0)
    const flow = () => run.runtime.debug.dump().machines["Shooter/Flow"]?.current._tag
    // Success stays on the floor through the actual slow motion, then a little longer.
    while (Inspector.run(run.runtime, World).slow > 0) {
      expect(flow()).toBe("Playing")
      expect(Inspector.run(run.runtime, World).result).toBeNull()
      run.step()
    }
    run.step(steps(tutorialSuccessSeconds / 2))
    expect(flow()).toBe("Playing")
    expect(Inspector.run(run.runtime, World).result).toBeNull()
    run.step(steps(tutorialSuccessSeconds / 2) + 2)
    expect(flow()).toBe("Cleared")
    expect(Inspector.run(run.runtime, World).result).toMatchObject({ cleared: true, challenge: "tutorial" })
  })

  it("leaves without results, then replays from the first step", () => {
    const run = start({ challenge: "tutorial", waves: true })
    const move = tutorialSteps[0]!
    if (move.kind !== "move") throw new Error("the tutorial starts by moving")
    expectOk(run.runtime.tick(putAt(tutorialSpot(defaultTuning, move.to))))
    run.step(2)
    expect(Inspector.run(run.runtime, World).step).toBe(1)
    Events.send(run.runtime, UiRequest, { kind: "leave" })
    run.step(2)
    expect(run.runtime.debug.dump().machines["Shooter/Flow"]?.current._tag).toBe("Menu")
    expect(Inspector.run(run.runtime, World).result).toBeNull()

    Events.send(run.runtime, UiRequest, { kind: "start", team: [{ character: "swordsman" }], challenge: "tutorial", enemyLevel: 1 })
    run.step(2)
    expect(Inspector.run(run.runtime, World)).toMatchObject({ step: 0, count: 0, enemies: [], result: null })
    expect(run.player()).toBeDefined()
  })
})
