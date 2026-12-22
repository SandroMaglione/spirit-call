/**
 * The in-arena HUD (plain DOM): the menu button (top left), what is being
 * played and how far the run is (top center: a mark per wave), the
 * character on the field (bottom center: a thin health bar), the team
 * (right: a row each, as Genshin's party list), skill slots, the wave
 * banner, and the touch pad (icons; the ultimate's button fills with
 * energy). Colors follow the element of
 * the character on the field (`data-element`).
 */
import { matches } from "../features/matches.ts"
import { actionButtons, drawnShare, partyLayout, stickRest, teamKeys, touchLayout } from "../config/input.ts"
import { moveNames } from "../config/keys.ts"
import type { KeyChoices } from "../config/keys.ts"
import { bySlot, skillSlots } from "../content/skills.ts"
import type { Tuning as TuningValue } from "../config/tuning.ts"
import type { SkillSpec } from "../content/skills.ts"
import { view } from "../config/view.ts"
import { Challenge, Controls, Dash, ElementState, EnemyLevel, Energy, Flow, Game, Health, Hit, Member, Passives, Player, RenderClock, RenderHost, Run, Skills, Sounds, Stats, TeamSwitch, TouchPad, Tuning, Tutorial, Waves, BasicAttack } from "../schema.ts"
import type { SkillsValue, TutorialValue, WavesValue } from "../schema.ts"
import type { ChallengeSpec } from "../content/challenges.ts"
import { dashOf, traitsIn } from "../features/build.ts"
import { skillRecharge } from "../features/skills.ts"
import { elementOf } from "../ui/draft.ts"
import { setText } from "./draw.ts"
import { skillIcons, stateIcons, classIcons } from "./icons.ts"
import { setStyle } from "./styles.ts"

/**
 * The on-screen touch controls: the stick under the thumb (or a faint hint
 * where it usually is), the buttons with their cooldowns, and the drag marker
 * of an aiming button. Keyboard-only HUD parts hide while playing by touch.
 */
export const SyncTouchPad = Game.System("Shooter/SyncTouchPad", {
  queries: {
    player: Game.Query({
      selection: { dash: Game.Query.read(Dash), skills: Game.Query.read(Skills), energy: Game.Query.read(Energy), basicAttack: Game.Query.read(BasicAttack), member: Game.Query.read(Member), passives: Game.Query.optional(Passives) },
      with: [Player]
    })
  },
  resources: { controls: Game.System.readResource(Controls), tuning: Game.System.readResource(Tuning) },
  services: { host: Game.System.service(RenderHost), touch: Game.System.service(TouchPad) }
}, ({ queries, resources, services }) => {
  const hud = services.host.hud
  const pad = hud.pad
  const touchMode = resources.controls.get().device === "touch"
  if (pad.root.hidden === touchMode) {
    pad.root.hidden = !touchMode
    for (const element of hud.desktopOnly) element.hidden = touchMode
    hud.root.dataset["device"] = touchMode ? "touch" : "desktop"
  }
  if (!touchMode) return
  const live = services.touch.view()
  // Input refreshes its hit regions on the next touch. At rest, draw the
  // current viewport immediately so rotation never leaves buttons offscreen.
  const layout = live.sticks.move !== null || actionButtons.some((name) => live.buttons[name].held)
    ? live.layout : touchLayout(services.host.size, services.host.safeArea())
  const place = (element: HTMLElement, x: number, y: number, radius: number) => {
    setStyle(element, "transform", `translate(${x - radius}px, ${y - radius}px)`)
    setStyle(element, "width", `${radius * 2}px`)
    setStyle(element, "height", `${radius * 2}px`)
  }
  // The game never hides a control, so a `null` zone is not drawn.
  const stickRadius = layout.sticks.move?.radius ?? 0
  const held = live.sticks.move
  if (held === null) {
    // Where the thumb usually rests: a hint of the floating stick.
    const rest = stickRest(services.host.size, services.host.safeArea())
    place(pad.stick, rest.x, rest.y, stickRadius)
    place(pad.knob, stickRadius, stickRadius, stickRadius * 0.45)
    pad.stick.classList.remove("is-active")
  } else {
    place(pad.stick, held.origin.x, held.origin.y, stickRadius)
    place(pad.knob, stickRadius + held.knob.x - held.origin.x, stickRadius + held.knob.y - held.origin.y, stickRadius * 0.45)
    pad.stick.classList.add("is-active")
  }

  const tuning = resources.tuning.get()
  const [player] = matches(queries.player)
  const slots = player === undefined ? undefined : skillStatus(tuning, queries.player.read(player, "skills"), queries.player.read(player, "energy").current)
  const fill = {
    // The attack recharges between moves.
    attack: player === undefined ? 0 : recharge(queries.player.read(player, "basicAttack")),
    special: slots?.special.recharge ?? 0,
    // Ready while a charge is left; otherwise waiting for the next one.
    dash: player === undefined || queries.player.read(player, "dash").charges > 0
      ? 0
      : queries.player.read(player, "dash").cooldown / dashOf(tuning, queries.player.read(player, "member").character, traitsIn(queries.player.read(player, "passives"))).cooldown,
    ultimate: slots?.ultimate.recharge ?? 1
  }
  // Seconds left, on the buttons that wait for a cooldown (the ultimate waits for energy, the attack only a moment).
  const seconds = {
    attack: 0,
    special: player === undefined || (slots?.special.spec.cooldown ?? 0) <= 0 ? 0 : queries.player.read(player, "skills").special.cooldown,
    dash: player === undefined || queries.player.read(player, "dash").charges > 0 ? 0 : queries.player.read(player, "dash").cooldown,
    ultimate: player === undefined ? 0 : queries.player.read(player, "skills").ultimate.cooldown
  }
  // Icons: the attack's by her class, the skills' by the skill in each slot.
  if (player !== undefined) {
    showIcon(pad.buttons.attack.icon, classIcons, tuning.characters[queries.player.read(player, "member").character].class)
    for (const slot of skillSlots) showIcon(pad.buttons[slot].icon, skillIcons, queries.player.read(player, "skills")[slot].skill)
  }
  for (const name of actionButtons) {
    const zone = layout.buttons[name]
    if (zone === null) continue
    const refs = pad.buttons[name]
    const state = live.buttons[name]
    place(refs.root, zone.center.x, zone.center.y, zone.radius * (drawnShare[name] ?? 1))
    refs.root.classList.toggle("is-held", state.held)
    refs.root.classList.toggle("is-ready", fill[name] <= 0)
    setStyle(refs.cooldown, "--cd", String(Math.max(0, Math.min(1, fill[name]))))
    setText(refs.seconds, seconds[name] > 0.05 ? seconds[name].toFixed(1) : "")
    const aim = state.aim
    setHidden(refs.aim, aim === null || zone.aimRadius === undefined)
    if (aim !== null && zone.aimRadius !== undefined) {
      place(refs.aim, zone.center.x + aim.x * zone.aimRadius, zone.center.y + aim.y * zone.aimRadius, 14)
    }
  }
})

/** Shows `icons[id]` in `place`, touching the page only when it changes. */
const showIcon = <Id extends string>(place: HTMLElement, icons: { readonly [K in Id]: string }, id: Id): void => {
  if (place.dataset["icon"] === id) return
  place.dataset["icon"] = id
  place.innerHTML = icons[id]
}

/** Hides or shows `element`, touching the page only when that changes. */
const setHidden = (element: HTMLElement, hidden: boolean): void => {
  if (element.hidden !== hidden) element.hidden = hidden
}

/** A color as CSS. */
const css = (color: number): string => `#${color.toString(16).padStart(6, "0")}`

/**
 * The team, a row per slot as Genshin's party list: her name and health,
 * and her face in her color (with her switch key on a keyboard, and a dot
 * for her state). The one on the field stands out; a fallen one is grayed;
 * the others fill dark while the next switch waits, and show their
 * ultimate's icon once it is ready. On touch screens each face sits on its
 * switch button.
 */
export const SyncTeam = Game.System("Shooter/SyncTeam", {
  queries: {
    members: Game.Query({
      selection: {
        member: Game.Query.read(Member),
        health: Game.Query.read(Health),
        skills: Game.Query.read(Skills),
        energy: Game.Query.read(Energy),
        state: Game.Query.read(ElementState),
        player: Game.Query.optional(Player)
      }
    })
  },
  resources: { tuning: Game.System.readResource(Tuning), teamSwitch: Game.System.readResource(TeamSwitch), controls: Game.System.readResource(Controls) },
  services: { host: Game.System.service(RenderHost), touch: Game.System.service(TouchPad) }
}, ({ queries, resources, services }) => {
  const tuning = resources.tuning.get()
  const team = services.host.hud.team
  const touchMode = resources.controls.get().device === "touch"
  team.root.classList.toggle("is-touch", touchMode)
  const wait = resources.teamSwitch.get().cooldown
  const waiting = wait > 0
  // The switch's wait, as the share of it left (it fills each face that waits).
  setStyle(team.root, "--wait", String(Math.min(1, wait / tuning.team.switchCooldown)))
  const members = matches(queries.members)
  // A team of one has nothing to switch to.
  const shown = members.length > 1
  const rows = touchMode ? partyLayout(services.host.size, services.host.safeArea()) : undefined
  team.members.forEach((refs, slot) => {
    const found = shown ? members.find((member) => queries.members.read(member, "member").slot === slot) : undefined
    setHidden(refs.root, found === undefined)
    if (found === undefined) return
    const character = queries.members.read(found, "member").character
    const health = queries.members.read(found, "health")
    const fallen = health.current <= 0
    const ultimate = queries.members.read(found, "skills").ultimate
    const ready = skillRecharge(tuning.skills[ultimate.skill], ultimate.cooldown, queries.members.read(found, "energy").current) <= 0
    const state = queries.members.read(found, "state").current
    refs.root.classList.toggle("is-field", queries.members.read(found, "player") !== undefined)
    refs.root.classList.toggle("is-fallen", fallen)
    refs.root.classList.toggle("is-waiting", waiting && queries.members.read(found, "player") === undefined && !fallen)
    refs.root.classList.toggle("is-ready", ready && !fallen)
    // Her ultimate's icon left of her row once it is ready, as Genshin's: worth switching to her.
    showIcon(refs.burst, skillIcons, ultimate.skill)
    setStyle(refs.root, "--color", css(view.characters[character]))
    const element = elementOf(tuning, character)
    if (element === null) delete refs.root.dataset["element"]
    else if (refs.root.dataset["element"] !== element) refs.root.dataset["element"] = element
    if (refs.portrait.dataset["portrait"] !== character) refs.portrait.dataset["portrait"] = character
    setText(refs.face.querySelector("kbd"), services.host.keys[teamKeys[slot]!].name)
    const initial = tuning.characters[character].name.charAt(0)
    if (refs.face.dataset["initial"] !== initial) refs.face.dataset["initial"] = initial
    setText(refs.name, tuning.characters[character].name)
    setStyle(refs.health, "width", `${(100 * health.current) / health.max}%`)
    const stateClass = state === null ? "" : `team__state--${state.id}`
    if (refs.state.className !== stateClass) refs.state.className = stateClass
    // On touch, as Genshin's party list: the rows down the right side, each face at its row's place.
    const zone = rows?.[slot]
    if (zone === undefined) {
      setStyle(refs.root, "top", "")
      setStyle(refs.root, "right", "")
      setStyle(refs.face, "width", "")
      setStyle(refs.face, "height", "")
      return
    }
    setStyle(refs.root, "top", `${zone.center.y - zone.radius}px`)
    setStyle(refs.root, "right", `${services.host.size.width - zone.center.x - zone.radius}px`)
    setStyle(refs.face, "width", `${zone.radius * 2}px`)
    setStyle(refs.face, "height", `${zone.radius * 2}px`)
  })
})

/** Each slot's skill and how far it is from ready (0..1, see `skillRecharge`). */
const skillStatus = (tuning: TuningValue, skills: SkillsValue, energy: number) =>
  bySlot((slot) => {
    const spec: SkillSpec = tuning.skills[skills[slot].skill]
    return { spec, recharge: skillRecharge(spec, skills[slot].cooldown, energy) }
  })

/**
 * Progress toward a challenge's objective, in a few characters, for the
 * objectives the wave marks do not show: for lasting until the fall the wave against the goal (then the wave alone,
 * past it), practice the enemies defeated, and the tutorial its step. Clearing waves shows its marks only;
 * training, nothing.
 */
const challengeProgress = (challenge: ChallengeSpec, waves: WavesValue, kills: number, tutorial: TutorialValue): string => {
  const objective = challenge.objective
  switch (objective.kind) {
    case "clearWaves":
      return ""
    case "endure":
      return waves.number <= objective.goal ? `Wave ${waves.number} / ${objective.goal}` : `Wave ${waves.number}`
    case "training":
      return ""
    case "practice":
      return `${kills} defeated`
    case "tutorial":
      return tutorial.step < objective.steps.length ? `${tutorial.step + 1} / ${objective.steps.length} · ${objective.steps[tutorial.step]!.text}` : "Done"
  }
}

/** A mark per wave of `total` (none for 0): cleared ones full, the one going on half. */
const showWaves = (marks: HTMLElement, total: number, waves: WavesValue): void => {
  while (marks.children.length < total) marks.append(document.createElement("i"))
  while (marks.children.length > total) marks.lastElementChild!.remove()
  const done = waves.phase === "break" || waves.phase === "complete" ? waves.number : waves.number - 1
  for (let index = 0; index < total; index++) {
    const mark = marks.children[index]!
    mark.className = index < done ? "is-done" : index === done && waves.number > 0 ? "is-current" : ""
  }
}

/** How much of the current move's recovery is left, 0..1. */
const recharge = (attack: { readonly cooldown: number; readonly recovery: number }): number =>
  attack.recovery <= 0 ? 0 : attack.cooldown / attack.recovery

/** Every key of a run, in a line. */
const keyHint = (keys: KeyChoices): string =>
  `${moveNames(keys)} move · double-tap dash · Click attack · ${keys.special.name} special · ${keys.ultimate.name} ultimate · ${teamKeys.map((key) => keys[key].name).join(" ")} switch · Esc menu`

export const SyncHud = Game.System("Shooter/SyncHud", {
  queries: {
    player: Game.Query({
      selection: { health: Game.Query.read(Health), skills: Game.Query.read(Skills), energy: Game.Query.read(Energy), state: Game.Query.read(ElementState), member: Game.Query.read(Member) },
      with: [Player]
    })
  },
  resources: {
    waves: Game.System.readResource(Waves),
    run: Game.System.readResource(Run),
    tuning: Game.System.readResource(Tuning),
    challenge: Game.System.readResource(Challenge),
    enemyLevel: Game.System.readResource(EnemyLevel),
    stats: Game.System.readResource(Stats),
    tutorial: Game.System.readResource(Tutorial)
  },
  machines: { flow: Game.System.machine(Flow) },
  services: { host: Game.System.service(RenderHost), clock: Game.System.service(RenderClock), sounds: Game.System.service(Sounds) }
}, ({ queries, resources, machines, services }) => {
  const hud = services.host.hud
  const waves = resources.waves.get()
  const feedback = services.host.feedback
  const tuning = resources.tuning.get()
  const challenge = tuning.challenges[resources.challenge.get()]
  if (waves.number !== feedback.bannerWave) {
    feedback.bannerWave = waves.number
    if (waves.number > 0) {
      services.sounds.play("waveStart")
      hud.banner.textContent = challenge.objective.kind === "clearWaves" ? `WAVE ${waves.number} / ${challenge.waves.scripted.length}` : `WAVE ${waves.number}`
      hud.banner.classList.remove("is-showing")
      void hud.banner.offsetWidth // restart the CSS animation
      hud.banner.classList.add("is-showing")
    }
  }
  // The HUD belongs to a run going on: hidden on the menu and on the results screen (in src/ui), which says how it went.
  const away = machines.flow.get()._tag !== "Playing"
  if (hud.root.hidden !== away) hud.root.hidden = away

  const stats = services.host.stats
  stats.sinceHud += services.clock.frameSeconds
  if (stats.sinceHud < 0.1) return
  stats.sinceHud = 0
  setText(hud.hint, keyHint(services.host.keys))
  const player = queries.player.singleOptional()
  const field = player.ok ? player.value : undefined
  if (field !== undefined) {
    // Each slot drains as its cooldown runs down and as energy fills up.
    const slots = skillStatus(tuning, queries.player.read(field, "skills"), queries.player.read(field, "energy").current)
    for (const slot of skillSlots) {
      const refs = hud.skills[slot]
      setText(refs.root.querySelector("kbd"), services.host.keys[slot].name)
      setText(refs.root.querySelector("span"), slots[slot].spec.name)
      setStyle(refs.cooldown, "height", `${100 * slots[slot].recharge}%`)
      refs.root.classList.toggle("is-ready", slots[slot].recharge <= 0)
    }
    const element = elementOf(tuning, queries.player.read(field, "member").character)
    if ((hud.root.dataset["element"] ?? null) !== element) {
      if (element === null) delete hud.root.dataset["element"]
      else hud.root.dataset["element"] = element
    }
    const health = queries.player.read(field, "health")
    setStyle(hud.health, "width", `${(100 * health.current) / health.max}%`)
    setText(hud.healthText, `${Math.ceil(health.current)} / ${Math.ceil(health.max)}`)
  } else {
    setStyle(hud.health, "width", "0%")
    setText(hud.healthText, "")
  }
  // Her state, as Genshin's: its icon over the left end of her health bar, a ring inside it running down with its time.
  const state = (field === undefined ? undefined : queries.player.read(field, "state").current) ?? null
  const clock = services.host.feedback.stateClock
  setHidden(hud.state, state === null)
  if (state === null) clock.id = null
  else {
    if (clock.id !== state.id || state.remaining > clock.full) {
      clock.id = state.id
      clock.full = state.remaining
    }
    showIcon(hud.state, stateIcons, state.id)
    const stateClass = `hud__state hud__state--${state.id}`
    if (hud.state.className !== stateClass) hud.state.className = stateClass
    setStyle(hud.state, "--left", String(clock.full <= 0 ? 0 : Math.min(1, state.remaining / clock.full)))
  }
  // What is being played, and how far the run is: small, out of the way.
  if (!tuning.waves.enabled) {
    setText(hud.quest, "Training")
    setText(hud.progress, "")
    showWaves(hud.waves, 0, waves)
    return
  }
  setText(hud.quest, challenge.name)
  showWaves(hud.waves, challenge.objective.kind === "clearWaves" ? challenge.waves.scripted.length : 0, waves)
  setText(hud.progress, challengeProgress(challenge, waves, resources.stats.get().kills, resources.tutorial.get()))
})

/** The damage and the hits a second are over this many seconds. */
const rateWindow = 5

/**
 * The Extras' damage readout (training and practice), on one line under the
 * header: the damage a second and the hits a second, both over the last few
 * seconds. Blows on enemies only, as landed (a dummy that never falls shows
 * the blow as dealt).
 */
export const SyncDamageMeter = Game.System("Shooter/SyncDamageMeter", {
  resources: { tuning: Game.System.readResource(Tuning), challenge: Game.System.readResource(Challenge), run: Game.System.readResource(Run) },
  events: { hit: Game.System.readEvent(Hit) },
  services: { host: Game.System.service(RenderHost), clock: Game.System.service(RenderClock) }
}, ({ resources, events, services }) => {
  const refs = services.host.hud.meter
  const tuning = resources.tuning.get()
  const kind = tuning.challenges[resources.challenge.get()].objective.kind
  const shown = tuning.waves.enabled && (kind === "training" || kind === "practice")
  if (refs.root.hidden === shown) refs.root.hidden = !shown
  const recent = services.host.feedback.meter.recent
  // A new run starts it over.
  if (resources.run.get().time <= 0) recent.length = 0
  const hits = events.hit.all().filter((hit) => hit.faction === "enemy" && hit.amount > 0)
  if (!shown) return
  const dt = services.clock.frameSeconds
  for (const entry of recent) entry.age += dt
  while (recent.length > 0 && recent[0]!.age > rateWindow) recent.shift()
  for (const hit of hits) recent.push({ age: 0, amount: hit.amount })
  const damage = recent.reduce((sum, entry) => sum + entry.amount, 0) / rateWindow
  setText(refs.damage, `${Math.round(damage)} dmg/s`)
  setText(refs.hits, `${(recent.length / rateWindow).toFixed(1)} hits/s`)
})
