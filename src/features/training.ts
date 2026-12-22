/**
 * The Training Ground (see the `training` objective): the team cannot fall
 * there (see `ApplyDamage`), and out of the fire each member's health comes
 * back, so practice never stops for long.
 */
import { matches } from "./matches.ts"
import { Challenge, ElementState, Game, Health, Member, Time, Tuning } from "../schema.ts"

/** The share of her health a member regains each second while not burning. */
const mendPerSecond = 0.25

export const MendInTraining = Game.System("Shooter/MendInTraining", {
  queries: { members: Game.Query({ selection: { health: Game.Query.write(Health), state: Game.Query.read(ElementState) }, with: [Member] }) },
  resources: { tuning: Game.System.readResource(Tuning), challenge: Game.System.readResource(Challenge), time: Game.System.readResource(Time) }
}, ({ queries, resources }) => {
  const tuning = resources.tuning.get()
  if (!tuning.waves.enabled || tuning.challenges[resources.challenge.get()].objective.kind !== "training") return
  const dt = resources.time.get().dt
  for (const entity of matches(queries.members)) {
    if (queries.members.read(entity, "state").current?.id === "burning") continue
    const health = queries.members.read(entity, "health")
    if (health.current >= health.max) continue
    queries.members.write(entity, "health", { current: Math.min(health.max, health.current + health.max * mendPerSecond * dt), max: health.max })
  }
})
