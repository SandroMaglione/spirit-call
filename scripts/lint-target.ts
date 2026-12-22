/**
 * What `pnpm lint:game` checks (part of `pnpm check`): the simulation's
 * schedules on a headless runtime with idle input, and the render schedule
 * `frame` and the dev panel's `ApplyDevCommands` described without running
 * (their reads and writes count). `UiRequest`
 * is sent by the UI with `runtime.send`.
 *
 *   pnpm lint:game
 *
 * It lives here, not in `src/simulation.ts`, because the simulation may not
 * import the presentation (see `tools/lint/plugin.mjs`), and the render
 * schedule needs the asset loader. The host schedules are imported inside
 * `lintTarget`, so the check that the simulation rules cover every module
 * the simulation loads leaves render code out.
 */
import type * as Debug from "@typeonce/ritmo/Debug"
import { Keyboard, Pointer } from "@typeonce/ritmo-browser"

import { keyBindings, pointerBindings } from "../src/config/input.ts"
import { Game, UiRequest } from "../src/schema.ts"
import { createSimulation } from "../src/simulation.ts"

/** The schedules described without running, and the events the host sends: shared with `scripts/debug.ts`, so its lints match. */
export const hostSide = async () => {
  const [{ ApplyDevCommands }, { frame }] = await Promise.all([import("../src/dev/commands.ts"), import("../src/presentation/schedule.ts")])
  return {
    describe: { frame, dev: Game.Schedule(ApplyDevCommands) },
    hostEvents: [UiRequest]
  }
}

/** Lints about what a saved world would lose or break. `ApplyDevCommands` is described apart but ticks with the simulation, so its random draws are fine too. */
const aboutSaves: ReadonlySet<Debug.Lint["code"]> = new Set(["save-schema-unpinned", "transient-component-never-inserted", "render-writes-saved-world"])

/**
 * The game never saves a world (a run is played to its end; the account is on
 * the server), so lints about saves say nothing about it. A resource read
 * before its writer is told as information, as for components: the engine
 * warns only of the step after a load.
 */
const withoutSaves = (lints: ReadonlyArray<Debug.Lint>): ReadonlyArray<Debug.Lint> =>
  lints.filter((lint) => !aboutSaves.has(lint.code)).map((lint) => lint.code === "read-before-write" ? { ...lint, severity: "info" } : lint)

export const lintTarget = async () => {
  const sim = createSimulation({ keyboard: Keyboard.scripted(keyBindings, []), pointer: Pointer.scripted(pointerBindings, []) })
  const { debug } = sim.runtime
  const describe: typeof debug.describe = () => {
    const described = debug.describe()
    return { ...described, lints: withoutSaves(described.lints) }
  }
  return {
    runtime: { debug: { ...debug, describe } },
    schedules: { setup: sim.setup, fixedUpdate: sim.fixedUpdate },
    ...(await hostSide())
  }
}
