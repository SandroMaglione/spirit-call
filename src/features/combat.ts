/**
 * Projectiles and the damage pipeline.
 *
 * Anything that hurts (projectiles, hitboxes of attacks and skills, burns)
 * emits a `Damage` event. `ApplyDamage` is the one place that decides what
 * damage does: invulnerability, health, hit flash, knockback, death, and
 * the element it applies (see `features/elements.ts`).
 */
import * as Command from "@typeonce/ritmo/Command"
import { matches } from "./matches.ts"
import { Clock } from "@typeonce/ritmo"
import type { QueryMatch } from "@typeonce/ritmo/Query"
import type { QueryHandle } from "@typeonce/ritmo/System"
import { overlapsCircle } from "@typeonce/ritmo-math/Box2"
import { sweepCircle } from "@typeonce/ritmo-math/Collide2"
import { normalizeOr, scale, subtract, type Vec2 } from "@typeonce/ritmo-math/Vec2"
import * as Ops from "@typeonce/ritmo/Ops"
import { DodgeAttackers, dodgeWindowOf } from "./dodge-window.ts"

import type { Tuning as TuningValue } from "../config/tuning.ts"
import { made } from "../physics/sizes.ts"
import * as SpatialGrid from "../physics/spatial-grid.ts"
import {
  Arc,
  Barrier,
  Challenge,
  CombatStats,
  Damage,
  Death,
  Dodged,
  ElementAffinities,
  ElementState,
  Enemy,
  EnemyLevel,
  Energy,
  EnergyLedger,
  Explosion,
  Game,
  Guard,
  Guarded,
  Heal,
  Health,
  Hit,
  Hitbox,
  HitFlash,
  HitStop,
  Hurtbox,
  Immortal,
  Impact,
  Invulnerable,
  Knockback,
  Mantle,
  Member,
  SecondWinds,
  Passives,
  Paused,
  PendingSpawn,
  PlateShatter,
  Player,
  Poise,
  Position,
  PrevPosition,
  Projectile,
  Reaction,
  Renderable,
  Respawns,
  RunScope,
  SlowMotion,
  StateBurst,
  Stats,
  Stunned,
  Time,
  Tuning,
  Velocity,
  Ward,
  Zap
} from "../schema.ts"
import type { Blow, ProjectileValue } from "../schema.ts"
import { knockbackTaken, pushDecay, Walls, wallBoxes } from "./motion.ts"
import { damageTaken, levelGap, traitsIn } from "./build.ts"
import { affinityDamage, afflict, stateDamage } from "./elements.ts"
import { respawnOf } from "./enemies.ts"
import { barrierMeets } from "./barriers.ts"
import { mantleMeets, mantleTaken } from "./windwall.ts"
import { plateTakes } from "./guard.ts"
import { damageBonusPercent, damageTakenPercent, PassiveHolders, secondWindPercent } from "./passives.ts"
import { shieldBlocks, sweepDodgers, sweepTargets, targetOf, Targets } from "./targets.ts"
import { paceOf } from "./time.ts"
import { wardedTaken } from "./wards.ts"
import type { Target } from "./targets.ts"

export const makeProjectile = (at: Vec2, velocity: Vec2, projectile: ProjectileValue) =>
  Game.Command.spawn(
    [Position, at],
    [PrevPosition, at],
    [Velocity, velocity],
    [Projectile, { ...projectile, origin: at }],
    [Renderable, { kind: "projectile", faction: projectile.faction, style: projectile.style, radius: projectile.radius, element: projectile.blow.element?.id ?? null }]
  )

/**
 * Moves projectiles along swept segments. Each step, a projectile's path from
 * its current position to its next one is tested against walls and against
 * the hurtboxes of the other faction (see `sweepTargets`); the earliest
 * contacts win, so nothing fast can pass through what it should hit.
 */
export const MoveProjectiles = Game.System("Shooter/MoveProjectiles", {
    local: () => ({ grid: made(SpatialGrid.make(96)), targets: new Array<Target>(), nearby: new Array<Target>() }),
    queries: {
      projectiles: Game.Query({
        selection: { position: Game.Query.write(Position), velocity: Game.Query.read(Velocity), projectile: Game.Query.write(Projectile) }
      }),
      targets: Targets,
      walls: Walls,
      barriers: Game.Query({ selection: { barrier: Game.Query.read(Barrier) } }),
      dodgeAttackers: DodgeAttackers
    },
    resources: { time: Game.System.readResource(Time), tuning: Game.System.readResource(Tuning), slowMotion: Game.System.readResource(SlowMotion), mantle: Game.System.readResource(Mantle) },
    events: { damage: Game.System.writeEvent(Damage), impact: Game.System.writeEvent(Impact), dodged: Game.System.writeEvent(Dodged), zap: Game.System.writeEvent(Zap), guarded: Game.System.writeEvent(Guarded), explosion: Game.System.writeEvent(Explosion) },
    commands: Command.allow(Command.spawns(Hitbox), Command.despawns(Projectile))
  }, ({ queries, resources, events, commands, local }) => {
    const { grid, targets, nearby } = local
    const dt = resources.time.get().dt
    /** A shot that bursts where it stops (see `OverdriveEffect`): its blast there. */
    const burst = (projectile: ProjectileValue, at: Vec2): void => {
      const blast = projectile.blast
      if (blast === undefined || blast === null) return
      commands.spawnIn(RunScope, Game.Command.spawn([Hitbox, { area: { kind: "circle", center: at, radius: blast.radius }, faction: projectile.faction, blow: blast.blow, remaining: 0.06, hit: [] }]))
      events.explosion.emit({ at, radius: blast.radius, faction: projectile.faction, kind: "blast", heavy: false, element: blast.blow.element?.id ?? null, skill: blast.skill })
    }
    const tuning = resources.tuning.get()
    const boxes = wallBoxes(queries.walls)

    grid.clear()
    targets.length = 0
    for (const entity of matches(queries.targets)) {
      const target = targetOf(entity, queries.targets)
      grid.insert(targets.length, target.at.x, target.at.y, target.radius)
      targets.push(target)
    }
    // Bodies that just dashed: a shot through where they stood dodged them, wherever they are now.
    const dashers = targets.filter((target) => target.dashed !== undefined)
    const barriers = matches(queries.barriers).map((entity) => queries.barriers.read(entity, "barrier"))
    const mantle = resources.mantle.get()

    for (const entity of matches(queries.projectiles)) {
      const projectile = queries.projectiles.read(entity, "projectile")
      const source = projectile.blow.source?.attacker
      const attacker = source === undefined ? undefined : queries.dodgeAttackers.get(source)
      const window = dodgeWindowOf(tuning, attacker?.ok === true ? queries.dodgeAttackers.read(attacker.value, "enemy") : undefined)
      const origin = queries.projectiles.read(entity, "position")
      const velocity = queries.projectiles.read(entity, "velocity")
      const speed = Ops.hypot(velocity.x, velocity.y)
      // Enemy shots fly at the enemies' pace (slower in slow motion).
      const travel = Math.min(speed * dt * paceOf(resources.slowMotion.get(), projectile.faction), projectile.range)
      const delta = speed > 0 ? scale(velocity, travel / speed) : velocity
      const r = projectile.radius

      // Earliest wall contact along the path (or right away if it starts inside one).
      const inWall = boxes.some((box) => overlapsCircle(box, origin, r))
      const wall = inWall ? { time: 0 } : sweepCircle(origin, delta, r, { boxes })

      nearby.length = 0
      grid.forEachIn(
        Math.min(origin.x, origin.x + delta.x) - r,
        Math.min(origin.y, origin.y + delta.y) - r,
        Math.max(origin.x, origin.x + delta.x) + r,
        Math.max(origin.y, origin.y + delta.y) + r,
        (index) => void nearby.push(targets[index]!)
      )
      const contacts = sweepTargets(origin, delta, r, nearby, projectile.faction, projectile.hit, wall?.time ?? Infinity)

      // A barrier of the other side met before any body or wall: the shot breaks on it.
      let barred = Infinity
      for (const barrier of barriers) {
        if (barrier.faction === projectile.faction) continue
        barred = Math.min(barred, barrierMeets(barrier, origin, delta, r) ?? Infinity)
      }
      // The team's mantle of wind absorbs the other side's shots that reach it (see `features/windwall.ts`).
      barred = Math.min(barred, mantleMeets(mantle, projectile.faction, origin, delta, r) ?? Infinity)
      if (barred < (wall?.time ?? Infinity) && barred <= (contacts[0]?.time ?? Infinity)) {
        const at = { x: origin.x + delta.x * barred, y: origin.y + delta.y * barred }
        queries.projectiles.write(entity, "position", at)
        events.impact.emit({ at, faction: projectile.faction, wall: false, shielded: true })
        events.guarded.emit({ at, kind: "barred" })
        commands.despawn(entity)
        continue
      }

      const direction = speed > 0 ? scale(velocity, 1 / speed) : { x: 0, y: 0 }
      let pierce = projectile.pierce
      const hit = [...projectile.hit]
      // Passing through a body that cannot be touched (dashing): dodged, once; it flies on.
      const candidates = dashers.length === 0 ? nearby : [...new Set([...nearby, ...dashers])]
      for (const dodger of sweepDodgers(origin, delta, r, candidates, projectile.faction, projectile.hit, window, wall?.time ?? Infinity)) {
        events.dodged.emit({ target: dodger.id, at: dodger.at, attacker: projectile.blow.source?.attacker ?? null })
        hit.push(dodger.id)
      }
      let stopAt: number | undefined
      let shieldedAt: Vec2 | undefined
      for (const contact of contacts) {
        // A shield facing the shot absorbs it, pierce or not.
        if (shieldBlocks(contact.target, contact.at)) {
          shieldedAt = contact.at
          break
        }
        events.damage.emit({ target: Game.Entity.handle(contact.target.entity, Health), faction: projectile.faction, direction, blow: projectile.blow })
        hit.push(contact.target.id)
        // A blow that jumps: on to the nearest other body of that side in range, with its share of the damage.
        const chain = projectile.blow.chain
        if (chain !== null) {
          let next: Target | undefined
          const gap = (other: Target) => Ops.hypot(other.at.x - contact.target.at.x, other.at.y - contact.target.at.y) - other.radius - contact.target.radius
          for (const other of targets) {
            if (other.id === contact.target.id || other.faction !== contact.target.faction || other.invulnerable || gap(other) > chain.range) continue
            if (next === undefined || gap(other) < gap(next)) next = other
          }
          if (next !== undefined) {
            const jump = { ...projectile.blow, damage: projectile.blow.damage * chain.share, chain: null, hitStop: 0 }
            events.damage.emit({ target: Game.Entity.handle(next.entity, Health), faction: projectile.faction, direction: normalizeOr(subtract(next.at, contact.target.at), direction), blow: jump })
            events.zap.emit({ path: [contact.at, next.at], heal: false })
          }
        }
        if (pierce === 0) {
          stopAt = contact.time
          break
        }
        pierce -= 1
      }

      if (shieldedAt !== undefined) {
        queries.projectiles.write(entity, "position", shieldedAt)
        burst(projectile, shieldedAt)
        events.impact.emit({ at: shieldedAt, faction: projectile.faction, wall: false, shielded: true })
        commands.despawn(entity)
        continue
      }
      if (stopAt !== undefined) {
        queries.projectiles.write(entity, "position", { x: origin.x + delta.x * stopAt, y: origin.y + delta.y * stopAt })
        burst(projectile, { x: origin.x + delta.x * stopAt, y: origin.y + delta.y * stopAt })
        commands.despawn(entity)
        continue
      }
      if (wall !== undefined) {
        const at = { x: origin.x + delta.x * wall.time, y: origin.y + delta.y * wall.time }
        queries.projectiles.write(entity, "position", at)
        events.impact.emit({ at, faction: projectile.faction, wall: true, shielded: false })
        burst(projectile, at)
        commands.despawn(entity)
        continue
      }
      const at = { x: origin.x + delta.x, y: origin.y + delta.y }
      queries.projectiles.write(entity, "position", at)
      const range = projectile.range - travel
      if (range <= 1e-6) {
        events.impact.emit({ at, faction: projectile.faction, wall: false, shielded: false })
        burst(projectile, at)
        commands.despawn(entity)
        continue
      }
      queries.projectiles.write(entity, "projectile", { ...projectile, range, pierce, hit })
    }
})


const Damageable = Game.Query({
  selection: {
    position: Game.Query.read(Position),
    health: Game.Query.write(Health),
    hurtbox: Game.Query.read(Hurtbox),
    flash: Game.Query.write(HitFlash),
    knockback: Game.Query.write(Knockback),
    invulnerable: Game.Query.write(Invulnerable),
    stats: Game.Query.read(CombatStats),
    state: Game.Query.write(ElementState),
    affinities: Game.Query.read(ElementAffinities),
    player: Game.Query.optional(Player),
    enemy: Game.Query.optional(Enemy),
    respawns: Game.Query.optional(Respawns),
    poise: Game.Query.optional(Poise),
    stunned: Game.Query.optional(Stunned),
    immortal: Game.Query.optional(Immortal),
    member: Game.Query.optional(Member),
    passives: Game.Query.optional(Passives)
  }
})


/** A team member on the bench: no body, so only a fire she carries off reaches her (see `TickStates`). */
/** A team member dealing a blow: her level, for the level gap. */
const Leveled = Game.Query({ selection: { position: Game.Query.read(Position), member: Game.Query.read(Member) } })

/** Whoever dealt a blow, for the state it is in (a soaked one's blows are weaker, see `stateDamage`). */
const Dealer = Game.Query({ selection: { position: Game.Query.read(Position), state: Game.Query.read(ElementState) } })

const Benched = Game.Query({
  selection: { health: Game.Query.write(Health), stats: Game.Query.read(CombatStats), state: Game.Query.write(ElementState), member: Game.Query.read(Member) },
  with: [Member],
  without: [Player]
})

/**
 * Applies damage requests: the single place where hits become consequences.
 * The attacker's passives raise each request's amount (see
 * `damageBonusPercent`), its element scales it (see `elementDamageFactor`),
 * then the target's DEF reduces it (see `damageTaken`). A blow's element
 * then applies to a target that survives (see `afflict`). Burns (periodic
 * blows) land through invulnerability and give none, with no hit-stop or
 * push; they are the only blows that reach a team member on the bench.
 *
 * A stone plate (see `GuardEffect`) takes an enemy's blow on the one on the
 * field whole: nothing of it lands, and the plate shatters (`PlateShatter`).
 *
 * A team member who falls stays in the team, fallen (`SwitchCharacter`
 * brings in the next one); an enemy that dies is gone. Energy from damage
 * the team deals goes to the one on the field, and a share of it to each
 * one on the bench still standing (see `Tuning.team.benchEnergyShare`).
 */
export const ApplyDamage = Game.System("Shooter/ApplyDamage", {
  queries: {
    energies: Game.Query({ selection: { energy: Game.Query.write(Energy), health: Game.Query.read(Health), player: Game.Query.optional(Player), member: Game.Query.read(Member), passives: Game.Query.optional(Passives) } }),
    wards: Game.Query({ selection: { ward: Game.Query.read(Ward), enemy: Game.Query.read(Enemy) } }),
    leveled: Leveled,
    damageable: Damageable,
    benched: Benched,
    holders: PassiveHolders,
    dealers: Dealer
  },
  events: {
    damage: Game.System.thisTick(Game.System.readEvent(Damage)),
    hit: Game.System.writeEvent(Hit),
    death: Game.System.writeEvent(Death),
    reaction: Game.System.writeEvent(Reaction),
    heal: Game.System.writeEvent(Heal)
  },
  resources: {
    tuning: Game.System.readResource(Tuning),
    stats: Game.System.writeResource(Stats),
    energyLedger: Game.System.writeResource(EnergyLedger),
    secondWinds: Game.System.writeResource(SecondWinds),
    time: Game.System.readResource(Time),
    hitStop: Game.System.writeResource(HitStop),
    challenge: Game.System.readResource(Challenge),
    guard: Game.System.writeResource(Guard),
    mantle: Game.System.readResource(Mantle),
    enemyLevel: Game.System.readResource(EnemyLevel)
  },
  commands: Command.allow(Command.spawns(PlateShatter, StateBurst, Arc, PendingSpawn), Command.despawns(Health))
}, ({ queries, events, resources, commands }) => {
  const tuning = resources.tuning.get()
  // The level gap (see `levelGap`): a blow the team deals lands by its dealer's level (the one on the field when it is
  // no member's, a totem's or a pool's), an enemy's by the level of the member it lands on.
  const enemyLevel = resources.enemyLevel.get()
  const onField = matches(queries.energies).find((entity) => queries.energies.read(entity, "player") !== undefined)
  const fielded = onField === undefined ? enemyLevel : queries.energies.read(onField, "member").level
  const dealerLevel = (blow: Blow): number => {
    const dealer = blow.source === null ? undefined : queries.leveled.get(blow.source.attacker)
    return dealer?.ok === true ? queries.leveled.read(dealer.value, "member").level : fielded
  }
  // In the Training Ground (and the tutorial) the team cannot fall (only the fire hurts, and never to the end).
  const objectiveKind = tuning.challenges[resources.challenge.get()].objective.kind
  const training = tuning.waves.enabled && (objectiveKind === "training" || objectiveKind === "tutorial")
  // Enemies a warder's tether holds take only a share (see `features/wards.ts`).
  const warded = wardedTaken(tuning, matches(queries.wards).map((entity) => ({ kind: queries.wards.read(entity, "enemy").kind, ward: queries.wards.read(entity, "ward") })))
  const dead = new Set<number>()
  let kills = 0
  let energy = 0
  const now = Clock.elapsed(resources.time.get())
  const ledger = Object.fromEntries(Object.entries(resources.energyLedger.get()).filter(([, value]) => value.expires > now))
  let hitStop = 0
  for (const damage of events.damage.all()) {
    const found = queries.damageable.get(damage.target)
    if (!found.ok) {
      const benched = queries.benched.get(damage.target)
      if (benched.ok && damage.blow.periodic) burnOnBench(tuning, benched.value, queries.benched, damage.blow, levelGap(tuning, queries.benched.read(benched.value, "member").level, enemyLevel).taken)
      continue
    }
    if (dead.has(found.value)) continue
    const entity = found.value
    if (queries.damageable.read(entity, "hurtbox").faction === damage.faction) continue
    const { blow } = damage
    const invulnerable = queries.damageable.read(entity, "invulnerable").remaining
    if (invulnerable > 0 && !blow.periodic) continue
    const guard = resources.guard.get()
    if (plateTakes(guard, queries.damageable.read(entity, "player") !== undefined, damage.faction, blow.periodic) && guard.effect !== null) {
      resources.guard.set({ ...guard, plates: guard.plates - 1 })
      // Untouchable for the usual moment after, so one flurry does not spend every plate.
      queries.damageable.write(entity, "invulnerable", { remaining: tuning.player.hitInvulnerability })
      hitStop = Math.max(hitStop, guard.effect.hitStop)
      commands.spawnIn(RunScope, Game.Command.spawn([PlateShatter, { at: queries.damageable.read(entity, "position"), attacker: blow.source?.attacker ?? null, effect: guard.effect, atk: guard.atk, charges: guard.charges }]))
      continue
    }

    const health = queries.damageable.read(entity, "health")
    const holder = blow.source === null ? undefined : queries.holders.get(blow.source.attacker)
    const state = queries.damageable.read(entity, "state").current
    const held = (queries.damageable.read(entity, "stunned")?.remaining ?? 0) > 0 || (queries.damageable.read(entity, "poise")?.broken ?? 0) > 0
    const wielder = holder?.ok === true ? queries.holders.read(holder.value, "health") : undefined
    const bonus = holder?.ok === true ? damageBonusPercent(queries.holders.read(holder.value, "passives"), blow.source?.move, { ...health, state: state?.id ?? null, held }, wielder) : 0
    // What her trade-offs cost: blows on her deal more (see `damageTakenPercent`).
    const passives = queries.damageable.read(entity, "passives")
    const cost = queries.damageable.read(entity, "player") !== undefined && passives !== undefined ? damageTakenPercent(passives) : 0
    const enemy = queries.damageable.read(entity, "enemy")?.kind
    const affinity = blow.element === null ? undefined : queries.damageable.read(entity, "affinities")[blow.element.id]
    const factor = blow.element === null ? 1 : affinityDamage(tuning, affinity)
    // The blow's element takes hold (a burn only burns): its state, bursting another first (see `afflict`).
    const afflicted = blow.element !== null && !blow.periodic ? afflict(tuning, state, blow.element, blow.charges, affinity) : null
    // A broken enemy takes more (see `Tuning.breaking`).
    // Armor (see `ArmorSpec`) holds until the break bar fills: a share of the damage, and no push.
    const armored = enemy !== undefined && tuning.enemies[enemy].armor !== null && !((queries.damageable.read(entity, "poise")?.broken ?? 0) > 0)
    const armor = armored ? tuning.enemies[enemy].armor!.taken : 1
    const broken = armor * ((queries.damageable.read(entity, "poise")?.broken ?? 0) > 0 ? tuning.breaking.damageTaken : 1)
    const member = queries.damageable.read(entity, "member")
    const gap = damage.faction === "enemy"
      ? (member !== undefined ? levelGap(tuning, member.level, enemyLevel).taken : 1)
      : enemy !== undefined ? levelGap(tuning, dealerLevel(blow), enemyLevel).dealt : 1
    // A soaked dealer's blows are weaker (not its burns: a burn's strength was set as it caught).
    const dealer = blow.source === null || blow.periodic ? undefined : queries.dealers.get(blow.source.attacker)
    const soaked = dealer?.ok === true ? stateDamage(tuning, queries.dealers.read(dealer.value, "state")) : 1
    // Under the team's mantle of wind, blows on the one on the field land weaker (see `features/windwall.ts`).
    const mantled = mantleTaken(resources.mantle.get(), queries.damageable.read(entity, "player") !== undefined, damage.faction, blow.periodic)
    const amount = damageTaken(tuning, blow.damage * (1 + bonus / 100) * (1 + cost / 100) * factor * broken * gap * soaked * mantled * (warded.get(entity) ?? 1), queries.damageable.read(entity, "stats").def)
    // A dummy that never falls keeps its health (the blow still shows); a training team keeps one point of it.
    let current = queries.damageable.read(entity, "immortal") !== undefined
      ? health.current
      : training && queries.damageable.read(entity, "player") !== undefined ? Math.max(Math.min(1, health.current), health.current - amount) : Math.max(0, health.current - amount)
    // A second wind (the Survival slot's): once a run, a blow that would fell her leaves her standing, untouchable a moment.
    const wind = queries.damageable.read(entity, "player") !== undefined && member !== undefined && passives !== undefined ? secondWindPercent(passives) : null
    const slot = member !== undefined ? member.slot : -1
    let caught = false
    if (current <= 0 && wind !== null && !resources.secondWinds.get().includes(slot)) {
      current = Math.max(1, (health.max * wind) / 100)
      caught = true
      resources.secondWinds.set([...resources.secondWinds.get(), slot])
      events.heal.emit({ at: queries.damageable.read(entity, "position"), amount: current })
    }
    // Only landed attacks and specials charge energy; damage and level do not set the award.
    const landed = queries.damageable.read(entity, "immortal") !== undefined ? Math.min(amount, health.current) : health.current - current
    if (landed > 0 && blow.charges && !blow.periodic && blow.energyAction !== undefined && queries.damageable.read(entity, "hurtbox").faction === "enemy") {
      const action = blow.energyAction
      const entry = ledger[action.key] ?? { targets: [], gained: 0, expires: now + 60 }
      if (!entry.targets.includes(Game.Entity.handle(entity, Health))) {
        const gain = Math.max(0, Math.min(action.base / Ops.pow(2, entry.targets.length), action.base * tuning.energy.targetCap - entry.gained))
        energy += gain
        ledger[action.key] = { ...entry, targets: [...entry.targets, Game.Entity.handle(entity, Health)], gained: entry.gained + gain }
      }
    }
    queries.damageable.write(entity, "health", { current, max: health.max })
    if (!blow.periodic) {
      queries.damageable.write(entity, "flash", { remaining: tuning.feedback.hitFlash })
      // One mistake costs one hit: the player is briefly untouchable afterwards.
      if (queries.damageable.read(entity, "player") !== undefined) {
        queries.damageable.write(entity, "invulnerable", { remaining: tuning.player.hitInvulnerability * (caught ? 2 : 1) })
        hitStop = Math.max(hitStop, tuning.feedback.hitStopOnPlayerHit)
      }
      // A swept body is light: pushed further (see `elementRules.swept`).
      const light = (afflicted?.state ?? state)?.id === "swept" ? tuning.elements.swept.knockback : 1
      const push = armored ? 0 : blow.knockback * knockbackTaken(tuning, enemy, queries.damageable.read(entity, "enemy")?.champion === true, member?.character, traitsIn(passives).weight) * light
      queries.damageable.update(entity, "knockback", (current) => ({ x: current.x + damage.direction.x * push, y: current.y + damage.direction.y * push }))
      // Each landed blow pauses the game for its own hit-stop (heavier moves longer).
      if (enemy !== undefined) hitStop = Math.max(hitStop, blow.hitStop)
    }

    const at = queries.damageable.read(entity, "position")
    const killed = current <= 0
    events.hit.emit({
      source: blow.source,
      entity: Game.Entity.handle(entity, Health),
      at,
      direction: damage.direction,
      amount,
      // An enemy's side, even turned (see `Turned`): a blow on it is never one on the team (tallies, falls, the hurt).
      faction: enemy !== undefined ? "enemy" : queries.damageable.read(entity, "hurtbox").faction,
      killed,
      heavy: blow.heavy,
      periodic: blow.periodic,
      element: blow.element?.id ?? null,
      state: state?.id ?? null
    })
    // The state it held bursts, even on the blow that ends it; the new state holds on a body that survives.
    const side = queries.damageable.read(entity, "hurtbox").faction
    if (afflicted?.burst != null) {
      commands.spawnIn(RunScope, Game.Command.spawn([StateBurst, { at, state: afflicted.burst, target: entity, side, by: damage.faction, direction: damage.direction }]))
    }
    if (afflicted !== null && !killed) {
      queries.damageable.write(entity, "state", { current: afflicted.state })
      if (afflicted.state !== null && afflicted.state.id !== state?.id) events.reaction.emit({ at, kind: "apply", state: afflicted.state.id, faction: damage.faction })
    }
    // A blow on a charged body arcs on to the next (an arc or a burn never does).
    const charged = afflicted === null ? state : afflicted.state
    if (!blow.periodic && !blow.arc && damage.faction !== null && charged?.id === "charged" && charged.nextTick <= 0 && amount > 0) {
      commands.spawnIn(RunScope, Game.Command.spawn([Arc, { from: entity, at, side, by: damage.faction, damage: blow.damage * tuning.elements.charged.arcShare, atk: charged.atk, charges: false }]))
      if (!killed) queries.damageable.write(entity, "state", { current: { ...charged, nextTick: tuning.elements.charged.arcEvery } })
    }
    if (!killed) continue

    dead.add(entity)
    events.death.emit({ at, faction: queries.damageable.read(entity, "hurtbox").faction, enemy, atk: queries.damageable.read(entity, "stats").atk })
    // A fallen team member stays (out of the fight); everything else is gone.
    if (queries.damageable.read(entity, "player") !== undefined) queries.damageable.write(entity, "state", { current: null })
    else commands.despawn(entity)
    if (queries.damageable.read(entity, "hurtbox").faction === "enemy") {
      kills += 1
      hitStop = Math.max(hitStop, tuning.feedback.hitStopOnKill)
    }
    const respawns = queries.damageable.read(entity, "respawns")
    if (respawns !== undefined && enemy !== undefined) {
      commands.spawnIn(RunScope, respawnOf(enemy, respawns))
    }
  }
  if (kills > 0) resources.stats.update((stats) => ({ ...stats, kills: stats.kills + kills }))
  resources.energyLedger.set(ledger)
  if (energy > 0) {
    for (const entity of matches(queries.energies)) {
      if (queries.energies.read(entity, "health").current <= 0) continue
      const gained = (queries.energies.read(entity, "player") !== undefined ? energy : energy * tuning.team.benchEnergyShare) * traitsIn(queries.energies.read(entity, "passives")).energy
      queries.energies.update(entity, "energy", ({ current }) => ({ current: Math.min(tuning.energy.max, current + gained) }))
    }
  }
  if (hitStop > 0) resources.hitStop.update(({ remaining }) => ({ remaining: Math.max(remaining, hitStop) }))
})

/** A burn on a team member on the bench: it lands like any burn (her DEF), and she falls when it ends her. */
const burnOnBench = (
  tuning: TuningValue,
  entity: QueryMatch<typeof Benched>,
  benched: QueryHandle<typeof Benched>,
  struck: Blow,
  gap: number
): void => {
  const health = benched.read(entity, "health")
  if (health.current <= 0) return
  const current = Math.max(0, health.current - damageTaken(tuning, struck.damage * gap, benched.read(entity, "stats").def))
  benched.write(entity, "health", { current, max: health.max })
  if (current <= 0) benched.write(entity, "state", { current: null })
}

/** Counts a hit-stop down; gameplay resumes once it reaches zero (see `frozen`). */
export const TickHitStop = Game.System("Shooter/TickHitStop", {
  resources: { hitStop: Game.System.writeResource(HitStop), time: Game.System.readResource(Time), paused: Game.System.readResource(Paused) }
}, ({ resources }) => {
  if (resources.paused.get().paused) return
  const remaining = resources.hitStop.get().remaining
  if (remaining > 0) resources.hitStop.set({ remaining: Math.max(0, remaining - resources.time.get().dt) })
})

/** Counts down short-lived combat timers. */
export const TickCombatTimers = Game.System("Shooter/TickCombatTimers", {
  queries: {
    invulnerable: Game.Query({ selection: { invulnerable: Game.Query.write(Invulnerable) } }),
    flashes: Game.Query({ selection: { flash: Game.Query.write(HitFlash) } })
  },
  resources: { time: Game.System.readResource(Time) }
}, ({ queries, resources }) => {
  const dt = resources.time.get().dt
  // Each body on its own, so in any order (see `matches`).
  for (const { count, invulnerable } of queries.invulnerable.each()) {
    for (let i = 0; i < count; i++) {
      const { remaining } = invulnerable[i]!
      if (remaining > 0) invulnerable[i] = { remaining: Math.max(0, remaining - dt) }
    }
  }
  for (const { count, flash } of queries.flashes.each()) {
    for (let i = 0; i < count; i++) {
      const { remaining } = flash[i]!
      if (remaining > 0) flash[i] = { remaining: Math.max(0, remaining - dt) }
    }
  }
})

/** Knockback velocity decays exponentially (frame-rate independent), slower while the body is swept (see `pushDecay`). */
export const DecayKnockback = Game.System("Shooter/DecayKnockback", {
  queries: { pushed: Game.Query({ selection: { knockback: Game.Query.write(Knockback), state: Game.Query.optional(ElementState) } }) },
  resources: { tuning: Game.System.readResource(Tuning), time: Game.System.readResource(Time) }
}, ({ queries, resources }) => {
  const tuning = resources.tuning.get()
  const dt = resources.time.get().dt
  for (const { count, knockback, state } of queries.pushed.each()) {
    for (let i = 0; i < count; i++) {
      const current = knockback[i]!
      if (current.x === 0 && current.y === 0) continue
      const next = scale(current, Ops.exp(-pushDecay(tuning, state?.[i]?.current) * dt))
      knockback[i] = Ops.hypot(next.x, next.y) < 0.5 ? { x: 0, y: 0 } : next
    }
  }
})
