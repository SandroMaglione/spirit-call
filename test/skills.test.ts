import * as Inspector from "@typeonce/ritmo/Inspector"
import { matches } from "../src/features/matches.ts"
import { describe, expect, it } from "vitest"
import { normalizeOr, type Vec2 } from "@typeonce/ritmo-math/Vec2"

import { defaultTuning, tuningWith } from "../src/config/tuning.ts"
import type { Tuning } from "../src/config/tuning.ts"
import { nova } from "../src/content/skills.ts"
import { damageDealt } from "../src/features/build.ts"
import { CastCuts } from "../src/features/skills.ts"
import { projection } from "../src/config/view.ts"
import { screenDirectionToWorld } from "../src/math/iso.ts"
import { BasicAttack, Cast, Companion, ElementState, Enemy, Energy, Game, Ground, Health, Lobbed, Overdriven, Player, Position, Projectile, Skills } from "../src/schema.ts"
import { center, cursorAt, gale, grenadeSkill, gunner, placeDummies, playerLoss, start, steps, swordsman, tidecaller, windCut, withGale, withWindCut, plainAttack, hitBy, volley, withVolley, expectOk } from "./helpers.ts"
import type { StartOptions } from "./helpers.ts"


const World = Game.Inspector("Test/Skills", {
  queries: {
    enemies: Game.Query({ selection: { position: Game.Query.read(Position), health: Game.Query.read(Health), state: Game.Query.read(ElementState) }, with: [Enemy] }),
    player: Game.Query({ selection: { skills: Game.Query.read(Skills), energy: Game.Query.read(Energy) }, with: [Player] }),
    grenades: Game.Query({ selection: { lobbed: Game.Query.read(Lobbed) } }),
    projectiles: Game.Query({ selection: { projectile: Game.Query.read(Projectile) } }),
    pools: Game.Query({ selection: { ground: Game.Query.read(Ground) } })
  }
}, ({ queries }) => ({
  enemies: matches(queries.enemies).map((entity) => ({ position: queries.enemies.read(entity, "position"), health: queries.enemies.read(entity, "health").current, state: queries.enemies.read(entity, "state").current?.id ?? null })),
  skills: queries.player.read(matches(queries.player)[0]!, "skills"),
  energy: queries.player.read(matches(queries.player)[0]!, "energy").current,
  grenades: matches(queries.grenades).map((entity) => queries.grenades.read(entity, "lobbed")),
  projectiles: matches(queries.projectiles).map((entity) => queries.projectiles.read(entity, "projectile")),
  pools: matches(queries.pools).map((entity) => queries.pools.read(entity, "ground"))
}))

/** Cursor position (screen) that points at a world offset from the player at spawn. */

/** Training mode with only the listed dummies (offsets from the player), aiming at `aim`. */
const range = (dummies: ReadonlyArray<Vec2>, aim: Vec2, options: StartOptions = {}) => {
  const tuning = options.tuning ?? defaultTuning
  const run = start({ ...options, pointer: [{ frame: 0, move: cursorAt(aim) }, ...(options.pointer ?? [])] })
  expectOk(run.runtime.tick(placeDummies(dummies, tuning)))
  return { ...run, world: () => Inspector.run(run.runtime, World) }
}

/** Fills the player's energy, as if enough damage had been dealt. */
const FillEnergy = Game.System("Test/FillEnergy", {
  queries: { player: Game.Query({ selection: { energy: Game.Query.write(Energy) }, with: [Player] }) }
}, ({ queries }) => {
  for (const entity of matches(queries.player)) queries.player.write(entity, "energy", { current: defaultTuning.energy.max })
})

const hp = defaultTuning.enemies.dummy.hp
const throwGrenade = (frame: number) => ({ frame, press: ["special" as const], release: ["special" as const] })

/** Gust as shipped: a hop and a dive. */
const plungeOf = (tuning: typeof defaultTuning) => {
  const gust = tuning.skills.bladeWave.effect
  if (gust.kind !== "plunge") throw new Error("Gust is a plunge")
  return gust
}
/** How long Gust keeps her in the air. */
const riseOf = (tuning: typeof defaultTuning): number => plungeOf(tuning).rise + plungeOf(tuning).dive

/** Where walking right on the screen faces her, on the floor. */
const screenRight = normalizeOr(screenDirectionToWorld(projection, { x: 1, y: 0 }), { x: 1, y: 0 })
const along = (distance: number, side = 0): Vec2 => ({ x: screenRight.x * distance - screenRight.y * side, y: screenRight.y * distance + screenRight.x * side })
/** A step to the right (to face it), then Gust. */
const faceRightThenGust = [{ frame: 0, press: ["right" as const] }, { frame: 3, release: ["right" as const] }, { frame: 8, press: ["special" as const], release: ["special" as const] }]

describe("Gust (Space)", () => {
  const gust = plungeOf(defaultTuning)

  it("hops straight up, untouchable and still, then dives ahead where she faces, striking nothing on the way", () => {
    const run = range([along(gust.distance + gust.radius + 60)], { x: 0, y: 300 }, { keys: faceRightThenGust })
    run.step(10)
    const from = run.player().position
    run.step(steps(gust.rise) - 3)
    expect(run.player().position).toEqual(from)
    expect(run.player().invulnerable).toBeGreaterThan(0)
    run.step(steps(gust.dive) + 6)
    const moved = { x: run.player().position.x - from.x, y: run.player().position.y - from.y }
    const ahead = moved.x * screenRight.x + moved.y * screenRight.y
    expect(ahead).toBeGreaterThan(gust.distance * 0.85)
    expect(ahead).toBeLessThan(gust.distance * 1.15)
    run.step(20)
    // Out of the landing's reach: untouched.
    expect(run.world().enemies[0]!.health).toBe(hp)
  })

  it("lands with a gust all around her, driving what is near back within reach", () => {
    const run = range([along(gust.distance + 120), along(gust.distance - 150), along(gust.distance, 120)], { x: 0, y: 300 }, { keys: faceRightThenGust })
    run.step(10)
    // Right before she lands: nothing struck yet.
    run.step(steps(riseOf(defaultTuning)) - 2)
    const before = run.world().enemies.map((enemy) => enemy.position)
    expect(run.world().enemies.every((enemy) => enemy.health === hp)).toBe(true)
    run.step(40)
    const after = run.world().enemies
    for (const enemy of after) expect(enemy.health).toBeLessThan(hp)
    const pushed = Math.hypot(after[0]!.position.x - before[0]!.x, after[0]!.position.y - before[0]!.y)
    expect(pushed).toBeGreaterThan(30)
    expect(pushed).toBeLessThan(140)
  })

  it("dives where she faces, never toward the cursor", () => {
    const run = range([], { x: -screenRight.x * 300, y: -screenRight.y * 300 }, { keys: faceRightThenGust })
    run.step(10)
    const from = run.player().position
    run.step(steps(riseOf(defaultTuning)) + 10)
    const moved = { x: run.player().position.x - from.x, y: run.player().position.y - from.y }
    expect(moved.x * screenRight.x + moved.y * screenRight.y).toBeGreaterThan(gust.distance * 0.85)
  })
})

describe("a whirl at her feet (the Gale on Space)", () => {
  const tuning = withGale()
  const press = (frame: number) => ({ frame, press: ["special" as const], release: ["special" as const] })
  const distances = (run: ReturnType<typeof range>) => run.world().enemies.map((enemy) => Math.hypot(enemy.position.x - center.x, enemy.position.y - center.y))

  it("whirls at her feet, whatever she aims at, pulling the enemies around her in and grazing them", () => {
    const run = range([{ x: 200, y: 0 }, { x: 0, y: -200 }, { x: -230, y: 60 }], { x: 300, y: 300 }, { tuning, keys: [press(1)] })
    run.step(steps(gale.seconds) + 4)
    for (const distance of distances(run)) expect(distance).toBeLessThan(60)
    for (const enemy of run.world().enemies) expect(enemy.health).toBeLessThan(hp)
  })

  it("hurts little: a whole Gale leaves a Swarmer standing", () => {
    expect((gale.seconds / gale.tick + 1) * damageDealt(80, gale.power)).toBeLessThan(defaultTuning.enemies.swarmer.hp)
  })

  it("leaves what is out of its reach where it is", () => {
    const run = range([{ x: 420, y: 0 }], { x: 200, y: 0 }, { tuning, keys: [press(1)] })
    run.step(60)
    expect(distances(run)[0]).toBeCloseTo(420, 0)
  })

  it("barely moves an enemy that is immune to wind and hard to push", () => {
    const heavy = withGale(tuningWith({ enemies: { dummy: { elements: { wind: "immune" }, knockbackTaken: 0.2 } } }))
    const run = range([{ x: 200, y: 0 }], { x: 200, y: 0 }, { keys: [press(1)], tuning: heavy })
    run.step(80)
    expect(distances(run)[0]).toBeGreaterThan(150)
  })
})

describe("a cut of wind (Space)", () => {
  const wave = windCut
  const tuning = withWindCut()
  const cut = (frame: number) => ({ frame, press: ["special" as const], release: ["special" as const] })

  it("cuts everything along its line toward the cursor, once each, and nothing beside it", () => {
    const run = range([{ x: 100, y: 0 }, { x: 260, y: 0 }, { x: 150, y: 120 }], { x: 200, y: 0 }, { keys: [cut(1)], tuning })
    run.step(4)
    expect(run.world().enemies.map((enemy) => enemy.health)).toEqual([hp - hitBy("swordsman", wave.power), hp - hitBy("swordsman", wave.power), hp])
    expect(run.player().aim.x).toBeCloseTo(1, 6)
  })

  it("sweeps what it hits back along the cut in a glide: light, pushed further, its push dying down slowly while it is swept", () => {
    const run = range([{ x: 100, y: 0 }], { x: 200, y: 0 }, { keys: [cut(1)], tuning })
    run.step(120)
    const [dummy] = run.world().enemies
    // Gliding at the swept decay while swept, then at the usual one.
    const { decay, seconds, knockback: light } = defaultTuning.elements.swept
    const push = wave.knockback * light
    const left = Math.exp(-decay * seconds)
    const glide = (push / decay) * (1 - left) + (push * left) / defaultTuning.knockback.decay
    expect(dummy!.position.x - center.x - 100).toBeCloseTo(glide, -1)
    expect(glide).toBeGreaterThan(2 * (wave.knockback / defaultTuning.knockback.decay))
  })

  it("respects its cooldown", () => {
    const again = steps(defaultTuning.skills.bladeWave.cooldown) - 10
    const run = range([{ x: 100, y: 0 }], { x: 200, y: 0 }, { keys: [cut(1), cut(again)], tuning })
    run.step(again + 3)
    expect(run.world().enemies[0]!.health).toBe(hp - hitBy("swordsman", wave.power))
  })
})

describe("grenade (Space)", () => {
  it("lands at the cursor (clamped to max range), over walls", () => {
    const run = range([], { x: 0, y: -2000 }, { build: gunner, keys: [throwGrenade(1)] })
    run.step(3)
    const [grenade] = run.world().grenades
    expect(grenade!.to.x).toBeCloseTo(center.x, 6)
    expect(center.y - grenade!.to.y).toBeCloseTo(grenadeSkill.effect.maxRange, 6)
  })

  it("damages everything within its radius, once, after the fuse", () => {
    const spec = grenadeSkill.effect
    const run = range([{ x: 200, y: spec.radius - 10 }, { x: 200, y: -(spec.radius + 30) }], { x: 200, y: 0 }, { build: gunner, keys: [throwGrenade(1)] })
    run.step(steps(spec.flightTime + spec.fuse) - 2)
    expect(run.world().enemies.map((enemy) => enemy.health)).toEqual([hp, hp])
    run.step(6)
    expect(run.world().enemies.map((enemy) => enemy.health)).toEqual([hp - hitBy("gunner", spec.power), hp])
    expect(run.world().grenades).toEqual([])
  })

  it("respects its cooldown", () => {
    const again = steps(grenadeSkill.cooldown) - 10
    const run = range([], { x: 200, y: 0 }, { build: gunner, keys: [throwGrenade(1), throwGrenade(again)] })
    run.step(again + 2)
    expect(run.world().skills.special.cooldown).toBeGreaterThan(0)
    expect(run.world().grenades).toEqual([])
  })

  it("does not dash", () => {
    const run = range([], { x: 200, y: 0 }, { build: gunner, keys: [throwGrenade(1)] })
    run.step(3)
    expect(run.player().dash.remaining).toBe(0)
  })
})

describe("ultimates (Shift)", () => {
  const ultimate = (frame: number) => ({ frame, press: ["ultimate" as const], release: ["ultimate" as const] })
  const sturdy = tuningWith({ enemies: { dummy: { hp: 1000 } } })

  it("fills with a fixed amount per landed attack", () => {
    const run = range([{ x: 100, y: 0 }], { x: 200, y: 0 }, { pointer: [{ frame: 1, press: ["primary"] }, { frame: 4, release: ["primary"] }] })
    run.step(20)
    const dealt = hp - run.world().enemies[0]!.health
    expect(dealt).toBeGreaterThan(0)
    expect(run.world().energy).toBe(defaultTuning.energy.attack * plainAttack(defaultTuning, "blade").combo[0]!.recovery)
  })

  it("caps a crowded special and gives the same energy at high level", () => {
    const dummies = [{ x: 100, y: 0 }, { x: -100, y: 0 }, { x: 0, y: 100 }, { x: 0, y: -100 }]
    for (const level of [1, 40]) {
      const run = range(dummies, { x: 200, y: 0 }, { tuning: sturdy, build: { character: "swordsman", level }, keys: [{ frame: 1, press: ["special"], release: ["special"] }] })
      run.step(steps(riseOf(defaultTuning)) + 20)
      expect(run.world().energy).toBe(defaultTuning.energy.special * defaultTuning.energy.targetCap)
    }
  })

  it("shares one budget across repeated vortex ticks and does not charge from burns", () => {
    const tuning = withGale(sturdy)
    const run = range([{ x: 120, y: 0 }], { x: 200, y: 0 }, { tuning, keys: [{ frame: 1, press: ["special"], release: ["special"] }] })
    run.step(steps(gale.seconds) + 10)
    expect(run.world().energy).toBe(defaultTuning.energy.special)
    const fire = range([{ x: 90, y: 0 }], { x: 200, y: 0 }, { tuning: sturdy, build: gunner, keys: [throwGrenade(1)] })
    fire.step(steps(5))
    expect(fire.world().energy).toBeLessThanOrEqual(defaultTuning.energy.special * defaultTuning.energy.targetCap)
  })

  it("does nothing without full energy", () => {
    const run = range([{ x: 200, y: 0 }], { x: 200, y: 0 }, { keys: [ultimate(1)] })
    run.step(10)
    expect(run.world().enemies[0]!.health).toBe(hp)
    expect(run.player().invulnerable).toBe(0)
  })

  it("makes every character briefly invulnerable as hers goes off, and spends the energy", () => {
    for (const character of ["swordsman", "gunner", "tidecaller"] as const) {
      const run = range([], { x: 200, y: 0 }, { build: { character }, keys: [ultimate(1)] })
      expectOk(run.runtime.tick(Game.Schedule(FillEnergy)))
      run.step(2)
      const spec = defaultTuning.skills[defaultTuning.characters[character].skills.ultimate]
      expect(spec.invulnerability).toBeGreaterThan(0)
      expect(run.player().invulnerable, character).toBeGreaterThan(spec.invulnerability - 0.05)
      expect(run.player().invulnerable, character).toBeLessThanOrEqual(spec.invulnerability)
      expect(run.world().energy).toBe(defaultTuning.energy.max - spec.energy)
    }
  })

  describe("the Swordsman's Cyclone", () => {
    const spec = defaultTuning.skills.cyclone.effect

    it("pulls everything within its reach toward her feet, striking each tick, and leaves the rest alone", () => {
      const at = { x: 0, y: 0 }
      const inside = [{ x: at.x + 130, y: 0 }, { x: at.x, y: -120 }]
      const outside = { x: at.x, y: spec.radius + 80 }
      const run = range([...inside, outside], at, { tuning: sturdy, keys: [ultimate(1)] })
      expectOk(run.runtime.tick(Game.Schedule(FillEnergy)))
      run.step(steps(spec.seconds) + 10)
      const [right, up, far] = run.world().enemies
      const toCenter = (position: Vec2) => Math.hypot(position.x - center.x - at.x, position.y - center.y - at.y)
      expect(toCenter(right!.position)).toBeLessThan(130 / 2)
      expect(toCenter(up!.position)).toBeLessThan(120 / 2)
      const ticks = Math.floor(spec.seconds / spec.tick)
      expect(right!.health).toBeLessThanOrEqual(1000 - ticks * hitBy("swordsman", spec.power))
      expect(far!.health).toBe(1000)
      expect(far!.position).toEqual({ x: center.x + outside.x, y: center.y + outside.y })
    })

    it("runs out after its time", () => {
      const run = range([{ x: 200, y: 0 }], { x: 200, y: 0 }, { tuning: sturdy, keys: [ultimate(1)] })
      expectOk(run.runtime.tick(Game.Schedule(FillEnergy)))
      run.step(steps(spec.seconds) + 5)
      const struck = run.world().enemies[0]!.health
      run.step(60)
      expect(run.world().enemies[0]!.health).toBe(struck)
    })
  })

  describe("the Gunner's Overdrive", () => {
    const spec = defaultTuning.skills.barrage.effect
    if (spec.kind !== "overdrive") throw new Error("the Barrage is an Overdrive")
    const Gun = Game.Inspector("Test/Gun", {
      queries: { player: Game.Query({ selection: { basicAttack: Game.Query.read(BasicAttack), overdriven: Game.Query.optional(Overdriven) }, with: [Player] }) }
    }, ({ queries }) => {
      const player = matches(queries.player)[0]!
      return { reloading: queries.player.read(player, "basicAttack").reloading, spent: queries.player.read(player, "basicAttack").spent, overdriven: queries.player.read(player, "overdriven") !== undefined }
    })
    /** Taps of the trigger, one every `every` steps from `from`. */
    const taps = (count: number, from: number, every: number) => Array.from({ length: count }, (_, index) => [{ frame: from + index * every, press: ["primary" as const] }, { frame: from + index * every + 1, release: ["primary" as const] }]).flat()

    it("runs her gun hot a while: her magazine never runs dry, then it wears off", () => {
      const run = range([], { x: 300, y: 0 }, { build: gunner, keys: [ultimate(1)], pointer: taps(10, 6, 7) })
      expectOk(run.runtime.tick(Game.Schedule(FillEnergy)))
      run.step(4)
      expect(Inspector.run(run.runtime, Gun).overdriven).toBe(true)
      run.step(80)
      expect(Inspector.run(run.runtime, Gun).reloading).toBe(0)
      expect(Inspector.run(run.runtime, Gun).spent).toBe(0)
      run.step(steps(spec.seconds))
      expect(Inspector.run(run.runtime, Gun).overdriven).toBe(false)
    })

    it("sets what her shots hit alight, and each shot bursts on what it hits, catching what stands by", () => {
      const run = range([{ x: 300, y: 0 }, { x: 300, y: spec.blast.radius - 5 }], { x: 300, y: 0 }, { tuning: sturdy, build: gunner, keys: [ultimate(1)], pointer: taps(1, 8, 7) })
      expectOk(run.runtime.tick(Game.Schedule(FillEnergy)))
      run.step(40)
      const [aimed, beside] = run.world().enemies
      expect(aimed!.state).toBe("burning")
      expect(beside!.health).toBeLessThan(1000)
    })
  })

  describe("a volley (the Gunner's Barrage before the Overdrive)", () => {
    const spec = volley

    it("lobs its shells one after the other around the cursor, each blasting and leaving a fire pool", () => {
      const run = range([{ x: 250, y: 0 }], { x: 250, y: 0 }, { tuning: withVolley(sturdy), build: gunner, keys: [ultimate(1)] })
      expectOk(run.runtime.tick(Game.Schedule(FillEnergy)))
      run.step(3)
      const shells = run.world().grenades
      expect(shells).toHaveLength(spec.shells)
      // The first one out lands on the cursor (give or take the camera's lead toward it); the others, each a little later, on a ring around it.
      const [first, ...rest] = [...shells].sort((left, right) => right.elapsed - left.elapsed)
      expect(Math.hypot(first!.to.x - center.x - 250, first!.to.y - center.y)).toBeLessThan(defaultTuning.camera.maxAimLead)
      for (const shell of rest) {
        expect(shell.elapsed).toBeLessThan(first!.elapsed)
        expect(Math.hypot(shell.to.x - first!.to.x, shell.to.y - first!.to.y)).toBeCloseTo(spec.spread, 6)
      }
      run.step(steps(spec.flightTime + spec.fuse + spec.interval * spec.shells) + 5)
      expect(run.world().grenades).toEqual([])
      expect(run.world().pools).toHaveLength(spec.shells)
      expect(run.world().enemies[0]!.health).toBeLessThanOrEqual(1000 - spec.power)
    })
  })

  describe("an ultimate's moment", () => {
    // A shockwave for an ultimate (the Tide before the Tidal Echo): what it hits says when it went off.
    const tide = nova({ radius: 280, power: 50, element: "water", knockback: 950, active: 0.12, clearsProjectiles: true, hitStop: 0, heavy: true })
    const novaTide: Tuning = { ...sturdy, skills: { ...sturdy.skills, tide: { ...sturdy.skills.tide, effect: tide } } }
    const moment = defaultTuning.ultimate.moment

    it("stands the world still as she calls it up, then goes off where she called it", () => {
      expect(moment).toBeGreaterThan(0)
      // She also holds a direction: nothing moves while the world stands still.
      const run = range([{ x: tide.radius - 20, y: 0 }], { x: 200, y: 0 }, { tuning: novaTide, build: tidecaller, moments: true, keys: [ultimate(1), { frame: 2, press: ["right"] }] })
      expectOk(run.runtime.tick(Game.Schedule(FillEnergy)))
      run.step(3)
      const from = run.player().position
      expect(run.world().energy).toBe(defaultTuning.energy.max - defaultTuning.skills.tide.energy)
      run.step(steps(moment) - 4)
      expect(run.world().enemies[0]!.health).toBe(1000)
      expect(run.player().position).toEqual(from)
      run.step(6)
      expect(run.world().enemies[0]!.health).toBe(1000 - hitBy("tidecaller", tide.power))
      expect(run.world().enemies[0]!.state).toBe("soaked")
    })

    it("leaves her untouchable as it goes off", () => {
      const run = range([], { x: 200, y: 0 }, { tuning: sturdy, build: tidecaller, moments: true, keys: [ultimate(1)] })
      expectOk(run.runtime.tick(Game.Schedule(FillEnergy)))
      run.step(steps(moment) + 2)
      expect(run.player().invulnerable).toBeGreaterThan(0)
    })
  })

  describe("the Tidecaller's Tidal Echo", () => {
    const spec = defaultTuning.skills.tide.effect
    if (spec.kind !== "companions") throw new Error("the Tide calls companions")
    const Companions = Game.Inspector("Test/Companions", { queries: { companions: Game.Query({ selection: { companion: Game.Query.read(Companion) } }) } }, ({ queries }) => queries.companions.count())

    it("calls up her echo, throwing at the nearest enemy within its reach, soaking it; never one beyond", () => {
      const run = range([{ x: 150, y: 0 }, { x: -(spec.radius + 300), y: 0 }], { x: 200, y: 0 }, { tuning: sturdy, build: tidecaller, keys: [ultimate(1)] })
      expectOk(run.runtime.tick(Game.Schedule(FillEnergy)))
      run.step(steps(1.05))
      expect(Inspector.run(run.runtime, Companions)).toBe(spec.count)
      const [near, far] = run.world().enemies
      expect(near!.health).toBeLessThan(1000)
      expect(near!.state).toBe("soaked")
      expect(far!.health).toBe(1000)
      expect(run.world().energy).toBe(defaultTuning.energy.max - defaultTuning.skills.tide.energy)
    })

    it("each leaves once it has dealt its share, or when its time is up", () => {
      const shots = Math.ceil(spec.budget / spec.power)
      const fighting = range([{ x: 150, y: 0 }], { x: 200, y: 0 }, { tuning: tuningWith({ enemies: { dummy: { hp: 1_000_000 } } }), build: tidecaller, keys: [ultimate(1)] })
      expectOk(fighting.runtime.tick(Game.Schedule(FillEnergy)))
      // The last of them acts a tick's share after the first.
      fighting.step(steps(0.6 + spec.tick * shots + 0.2))
      expect(Inspector.run(fighting.runtime, Companions)).toBe(0)
      const idle = range([], { x: 200, y: 0 }, { build: tidecaller, keys: [ultimate(1)] })
      expectOk(idle.runtime.tick(Game.Schedule(FillEnergy)))
      idle.step(steps(spec.seconds - 0.5))
      expect(Inspector.run(idle.runtime, Companions)).toBe(spec.count)
      idle.step(steps(1))
      expect(Inspector.run(idle.runtime, Companions)).toBe(0)
    })
  })
})

describe("kits", () => {
  it("gives every character her own special and ultimate", () => {
    for (const character of ["swordsman", "gunner", "tidecaller"] as const) {
      const run = range([], { x: 200, y: 0 }, { build: { character } })
      const { skills } = run.world()
      expect(skills.special.skill).toBe(defaultTuning.characters[character].skills.special)
      expect(skills.ultimate.skill).toBe(defaultTuning.characters[character].skills.ultimate)
    }
  })

  it("carries out a cast from any caster: an enemy's cut hits the player", () => {
    const PlayerHealth = Game.Inspector("Test/PlayerHealth", {
      queries: { player: Game.Query({ selection: { health: Game.Query.read(Health) }, with: [Player] }) }
    }, ({ queries }) => queries.player.read(matches(queries.player)[0]!, "health").current)
    const run = range([{ x: 200, y: 0 }], { x: 200, y: 0 })
    const EnemyCasts = Game.System("Test/EnemyCasts", {
      queries: { enemies: Game.Query({ selection: { position: Game.Query.read(Position) }, with: [Enemy] }) },
      events: { cast: Game.System.writeEvent(Cast) }
    }, ({ queries, events }) => {
      for (const entity of matches(queries.enemies)) {
        const from = queries.enemies.read(entity, "position")
        const effect = windCut
        events.cast.emit({ caster: Game.Entity.handle(entity, Position), faction: "enemy", atk: defaultTuning.enemies.dummy.atk, skill: "bladeWave", effect, from, at: center, direction: { x: -1, y: 0 }, charges: false })
      }
    })
    expectOk(run.runtime.tick(Game.Schedule(EnemyCasts, CastCuts, Game.Schedule.applyDeferred())))
    run.step(2)
    expect(Inspector.run(run.runtime, PlayerHealth)).toBe(swordsman.hp - playerLoss(defaultTuning, "dummy", windCut.power))
  })
})

describe("movement grace", () => {
  const grace = defaultTuning.player.movementGrace

  it("keeps moving briefly after all movement keys are released, then stops", () => {
    const run = range([], { x: 200, y: 0 }, { keys: [{ frame: 0, press: ["right"] }, { frame: 30, release: ["right"] }] })
    run.step(31)
    const moving = run.player().velocity
    expect(Math.hypot(moving.x, moving.y)).toBeCloseTo(swordsman.speed, 6)
    run.step(steps(grace) - 1)
    expect(Math.hypot(run.player().velocity.x, run.player().velocity.y)).toBeCloseTo(swordsman.speed, 6)
    run.step(30)
    expect(run.player().velocity).toEqual({ x: 0, y: 0 })
  })

  it("bridges a one-frame slip without slowing down", () => {
    const run = range([], { x: 200, y: 0 }, { keys: [{ frame: 0, press: ["right"] }, { frame: 30, release: ["right"] }, { frame: 32, press: ["right"] }] })
    let slowest = Infinity
    for (let step = 0; step < 50; step++) {
      run.step()
      if (step > 10) slowest = Math.min(slowest, Math.hypot(run.player().velocity.x, run.player().velocity.y))
    }
    expect(slowest).toBeCloseTo(swordsman.speed, 6)
  })

  it("can be turned off", () => {
    const run = range([], { x: 200, y: 0 }, { tuning: tuningWith({ player: { movementGrace: 0 } }), keys: [{ frame: 0, press: ["right"] }, { frame: 30, release: ["right"] }] })
    run.step(32)
    expect(Math.hypot(run.player().velocity.x, run.player().velocity.y)).toBeLessThan(swordsman.speed)
  })
})
