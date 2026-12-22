import * as Events from "@typeonce/ritmo/Events"
import * as Inspector from "@typeonce/ritmo/Inspector"
import { matches } from "../src/features/matches.ts"
import { describe, expect, it } from "vitest"
import { Game, Health, Paused, Player, Position, TriggeredEffects, UiRequest } from "../src/schema.ts"
import { ReadFlow, start, expectOk } from "./helpers.ts"

const Wielder = Game.Inspector("Test/RuntimeWielder", {
  queries: { player: Game.Query({ selection: { health: Game.Query.read(Health), position: Game.Query.read(Position) }, with: [Player] }) },
  resources: { paused: Game.System.readResource(Paused) }
}, ({ queries, resources }) => {
  const player = matches(queries.player)[0]!
  return { holder: Game.Entity.handle(player, Position), health: queries.player.read(player, "health"), paused: resources.paused.get().paused }
})
const Wound = Game.System("Test/RuntimeWound", { queries: { player: Game.Query({ selection: { health: Game.Query.write(Health) }, with: [Player] }) } }, ({ queries }) => {
  for (const entity of matches(queries.player)) queries.player.update(entity, "health", ({ max }) => ({ max, current: max / 2 }))
})

describe("bevy-ts runtime integration", () => {
  it("holds a passive event while paused and applies it once after resuming", () => {
    const run = start()
    run.step()
    expectOk(run.runtime.tick(Game.Schedule(Wound)))
    Events.send(run.runtime, UiRequest, { kind: "pause" })
    run.step()
    const before = Inspector.run(run.runtime, Wielder)
    Events.send(run.runtime, TriggeredEffects, { holder: before.holder, effect: { kind: "heal", percent: 25 }, there: { x: 0, y: 0 } })
    run.step(5)
    expect(Inspector.run(run.runtime, Wielder).health).toEqual(before.health)
    Events.send(run.runtime, UiRequest, { kind: "resume" })
    run.step(2)
    const healed = Inspector.run(run.runtime, Wielder).health
    expect(healed.current).toBe(before.health.current + before.health.max / 4)
    run.step(3)
    expect(Inspector.run(run.runtime, Wielder).health).toEqual(healed)
  })

  it("drops a held passive across the menu and a fresh run", () => {
    const run = start()
    run.step()
    Events.send(run.runtime, UiRequest, { kind: "pause" })
    run.step()
    const previous = Inspector.run(run.runtime, Wielder)
    Events.send(run.runtime, TriggeredEffects, { holder: previous.holder, effect: { kind: "heal", percent: 50 }, there: { x: 0, y: 0 } })
    Events.send(run.runtime, UiRequest, { kind: "menu" })
    run.step()
    expect(Inspector.run(run.runtime, ReadFlow)).toBe("Menu")
    Events.send(run.runtime, UiRequest, { kind: "start", team: [{ character: "swordsman" }], challenge: "firstBlood", enemyLevel: 1 })
    run.step()
    expectOk(run.runtime.tick(Game.Schedule(Wound)))
    const before = Inspector.run(run.runtime, Wielder)
    expect(before.holder).not.toBe(previous.holder)
    run.step(3)
    expect(Inspector.run(run.runtime, Wielder).health).toEqual(before.health)
  })

  it("keeps cache ownership visible on both independent runtimes", () => {
    const first = start()
    const second = start()
    first.step(3)
    second.step(2)
    const locals = first.runtime.debug.describe().systems.filter((system) => system.local).map((system) => system.name).sort()
    expect(locals).toEqual(["Shooter/MoveProjectiles", "Shooter/SteerEnemies"])
    expect(Inspector.run(second.runtime, Wielder).holder).toBe(Inspector.run(first.runtime, Wielder).holder)
    expect(Inspector.run(first.runtime, ReadFlow)).toBe("Playing")
    expect(Inspector.run(second.runtime, ReadFlow)).toBe("Playing")
  })
})
