/**
 * Perfect dodges: a dash taken at the last moment, a reward for reading an
 * attack rather than running from it. A dash started at most
 * `perfectDodge.window` seconds before an enemy blow lands where she stood
 * when she dashed, or on her through the dash's invulnerability (see
 * `Dodged`), is perfect; a dash taken earlier is a plain dodge. Practice
 * partners can allow more time through their content's `perfectDodgeWindow`.
 * It rewards once per dash (see `Tuning.perfectDodge`): the enemies slowed, the
 * attacker's break bar, the dash back, energy, a full magazine, and a
 * moment more of invulnerability to strike back in. Perfect dodges one
 * after another make a chain (`DodgeChain`): the slow and the energy grow
 * with it, up to its last step.
 */
import { matches } from "./matches.ts"
import { Dash, DodgeChain, Dodged, Energy, Enemy, Game, Health, Invulnerable, Member, Passives, PerfectDodged, Player, Poise, Position, SlowMotion, Time, Tuning, BasicAttack } from "../schema.ts"
import { dashOf, traitsIn } from "./build.ts"
import { poiseOf } from "./poise.ts"
import { DodgeAttackers, dodgeWindowOf } from "./dodge-window.ts"

const Attackers = Game.Query({ selection: { position: Game.Query.read(Position), enemy: Game.Query.read(Enemy), health: Game.Query.read(Health), poise: Game.Query.write(Poise) } })

export const PerfectDodge = Game.System("Shooter/PerfectDodge", {
  queries: {
    player: Game.Query({
      selection: {
        position: Game.Query.read(Position),
        dash: Game.Query.write(Dash),
        energy: Game.Query.write(Energy),
        basicAttack: Game.Query.write(BasicAttack),
        invulnerable: Game.Query.write(Invulnerable),
        member: Game.Query.read(Member),
        passives: Game.Query.optional(Passives)
      },
      with: [Player]
    }),
    dodgeAttackers: DodgeAttackers,
    attackers: Attackers
  },
  resources: { tuning: Game.System.readResource(Tuning), time: Game.System.readResource(Time), slowMotion: Game.System.writeResource(SlowMotion), chain: Game.System.writeResource(DodgeChain) },
  events: { dodged: Game.System.readEvent(Dodged), perfect: Game.System.writeEvent(PerfectDodged) }
}, ({ queries, resources, events }) => {
  const tuning = resources.tuning.get()
  const rules = tuning.perfectDodge
  // The chain runs out when no perfect dodge joins it in time.
  const before = resources.chain.get()
  const chain = before.remaining > 0 ? { count: before.count, remaining: Math.max(0, before.remaining - resources.time.get().dt) } : { count: 0, remaining: 0 }
  resources.chain.set(chain)
  const dodges = events.dodged.all()
  if (dodges.length === 0) return
  for (const entity of matches(queries.player)) {
    const dash = queries.player.read(entity, "dash")
    if (dash.perfect) continue
    const dodged = dodges.find((dodge) => {
      if (dodge.target !== Game.Entity.handle(entity, Health)) return false
      const attacker = dodge.attacker === null ? undefined : queries.dodgeAttackers.get(dodge.attacker)
      return dash.since !== null && dash.since <= dodgeWindowOf(tuning, attacker?.ok === true ? queries.dodgeAttackers.read(attacker.value, "enemy") : undefined)
    })
    if (dodged === undefined) continue
    // Dashes back (whole charges; all of them back stops the wait for the next).
    const traits = traitsIn(queries.player.read(entity, "passives"))
    const most = dashOf(tuning, queries.player.read(entity, "member").character, traits).charges
    const charges = Math.min(most, dash.charges + rules.dashRefund)
    queries.player.write(entity, "dash", { ...dash, perfect: true, charges, cooldown: charges >= most ? 0 : dash.cooldown })
    // The chain's next step (or a new chain): the slow and the energy grow with it.
    const steps = rules.chain.slow.length
    const count = Math.min(Math.max(1, steps), (chain.remaining > 0 ? chain.count : 0) + 1)
    resources.chain.set({ count, remaining: rules.chain.window })
    const slow = rules.slowSeconds * (rules.chain.slow[count - 1] ?? 1)
    const energy = rules.energy * (rules.chain.energy[count - 1] ?? 1) * traits.energy
    if (slow > 0) resources.slowMotion.set({ remaining: slow, scale: rules.slowScale, dodge: true })
    if (energy > 0) queries.player.update(entity, "energy", ({ current }) => ({ current: Math.min(tuning.energy.max, current + energy) }))
    if (rules.reload) queries.player.update(entity, "basicAttack", (attack) => ({ ...attack, spent: 0, reloading: 0 }))
    queries.player.update(entity, "invulnerable", ({ remaining }) => ({ remaining: remaining + rules.invulnerability }))
    // The attacker's break bar fills (it breaks right after, see `BuildPoise`, if that fills it).
    const attacker = dodged.attacker === null ? undefined : queries.attackers.get(dodged.attacker)
    if (attacker?.ok === true && queries.attackers.read(attacker.value, "poise").broken <= 0) {
      const bar = poiseOf(tuning, queries.attackers.read(attacker.value, "enemy").kind, queries.attackers.read(attacker.value, "health").max, queries.attackers.read(attacker.value, "enemy").champion)
      queries.attackers.update(attacker.value, "poise", (poise) => ({ ...poise, current: Math.min(bar, poise.current + bar * rules.breakFill), quiet: 0 }))
    }
    events.perfect.emit({ at: queries.player.read(entity, "position"), chain: count })
  }
})
