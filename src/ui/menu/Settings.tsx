/** This device's settings: sound and comfort, and how the game is controlled (the keyboard's keys, to change); who is playing (and switching account); about the game (its build, and the open-source licenses it carries); and the way to the discoveries. */
import { useSignal } from "@preact/signals"
import { useEffect } from "preact/hooks"
import { defaultKeys, isDefaultKeys, keyPressed, withKey } from "../../config/keys.ts"
import type { KeyAction } from "../../config/keys.ts"
import { KeyCap, Pill, Slider, Toggle } from "../kit/controls.tsx"
import { Fact, Label, Panel, Row } from "../kit/panel.tsx"
import { Screen, SideTabs, TopBar } from "../kit/shell.tsx"
import type { License, UiActions, UiStore } from "../store.ts"
import type { Nav } from "./screens.ts"

/** Sound on or off, and how loud; also in the pause menu. */
export const SoundSettings = ({ store, actions }: { readonly store: UiStore; readonly actions: UiActions }) => {
  const sound = store.sound.value
  return <div class="settings__rows">
    <Fact tall label="Sound" value={<Toggle on={!sound.muted} label={sound.muted ? "Enable sound" : "Mute sound"} onChange={(on) => actions.setMuted(!on)}>{sound.muted ? "Off" : "On"}</Toggle>} />
    <Fact tall label="Volume" value={<><Slider label="Volume" value={sound.volume} onChange={actions.setVolume} /><output>{Math.round(sound.volume * 100)}%</output></>} />
  </div>
}

const shakeNames = { full: "Full", reduced: "Reduced", off: "Off" } as const
const nextShake = { full: "reduced", reduced: "off", off: "full" } as const

/** Sound, buzzes, how much the screen shakes, reduced motion, and the aim assist. */
const GameSettings = ({ store, actions }: { readonly store: UiStore; readonly actions: UiActions }) => {
  const comfort = store.comfort.value
  const onOff = (on: boolean) => (on ? "On" : "Off")
  return <div class="settings__rows">
    <SoundSettings store={store} actions={actions} />
    <Fact tall label="Vibration" value={<Toggle on={comfort.haptics} label="Vibration" onChange={(haptics) => actions.setComfort({ haptics })}>{onOff(comfort.haptics)}</Toggle>} />
    <Fact tall label="Screen shake" value={<Pill tone="dark" size="small" label={`Screen shake: ${shakeNames[comfort.shake]}`} onClick={() => actions.setComfort({ shake: nextShake[comfort.shake] })}>{shakeNames[comfort.shake]}</Pill>} />
    <Fact tall label="Reduce motion" value={<Toggle on={comfort.reducedMotion} label="Reduce motion" onChange={(reducedMotion) => actions.setComfort({ reducedMotion })}>{onOff(comfort.reducedMotion)}</Toggle>} />
    <Fact tall label="Aim assist (touch)" value={<Toggle on={comfort.aimAssist} label="Aim assist" onChange={(aimAssist) => actions.setComfort({ aimAssist })}>{onOff(comfort.aimAssist)}</Toggle>} />
  </div>
}

const touchControls = [["Move", "Left stick"], ["Attack", "Tap; hold to charge"], ["Dash, special, ultimate", "Their buttons"], ["Switch", "Tap a party member"]] as const
/** What each key does, for the line that asks for a new one. */
const keyNames: { readonly [Action in KeyAction]: string } = {
  up: "Move up", left: "Move left", down: "Move down", right: "Move right", special: "Special", ultimate: "Ultimate", team1: "Switch to the first", team2: "Switch to the second", team3: "Switch to the third"
}

/** The keyboard and mouse: a key pressed here waits for the key to put in its place, Esc or a press elsewhere leaving it as it was. */
const KeySettings = ({ store, actions }: { readonly store: UiStore; readonly actions: UiActions }) => {
  /** The action waiting for its new key, and whether the last key pressed could not be used. */
  const asking = useSignal<{ readonly action: KeyAction; readonly refused: boolean } | null>(null)
  useEffect(() => {
    // Listening from the start, so a key pressed right after the press that asks for it is never missed.
    // Before anything else on the page: the key pressed is only an answer (Esc does not go back, M does not mute, Space presses no button).
    let answered: string | null = null
    const key = (event: KeyboardEvent) => {
      const action = asking.peek()?.action
      if (action === undefined) return
      const shortcut = (event.ctrlKey || event.metaKey) && event.key !== "Control" && event.key !== "Meta"
      if (shortcut) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.repeat) return
      answered = event.code
      if (event.key === "Escape") { asking.value = null; return }
      const pressed = keyPressed(event)
      if (pressed === null) { asking.value = { action, refused: true }; return }
      actions.setKeys(withKey(store.keys.peek(), action, pressed))
      asking.value = null
    }
    // Firefox presses the focused button as Space comes up, whatever its press was told.
    const keyUp = (event: KeyboardEvent) => {
      if (event.code !== answered) return
      event.preventDefault()
      answered = null
    }
    const elsewhere = (event: PointerEvent) => {
      if (!(event.target instanceof Element && event.target.closest(".key-cap"))) asking.value = null
    }
    window.addEventListener("keydown", key, true)
    window.addEventListener("keyup", keyUp, true)
    window.addEventListener("pointerdown", elsewhere, true)
    return () => {
      window.removeEventListener("keydown", key, true)
      window.removeEventListener("keyup", keyUp, true)
      window.removeEventListener("pointerdown", elsewhere, true)
    }
  }, [])
  const row = (label: string, keys: ReadonlyArray<KeyAction>) => {
    const asked = asking.value !== null && keys.includes(asking.value.action) ? asking.value : null
    return <Fact tall
      label={<span aria-live="polite">{asked === null ? label : asked.refused ? `${keyNames[asked.action]}: that key cannot be used` : `${keyNames[asked.action]}: press a key, Esc to cancel`}</span>}
      value={<span class="key-caps">{keys.map((key) => <KeyCap key={key} name={store.keys.value[key].name} label={keyNames[key]} waiting={asked?.action === key}
        onClick={() => (asking.value = asking.peek()?.action === key ? null : { action: key, refused: false })} />)}</span>} />
  }
  return <>
    {row("Move · double-tap to dash", ["up", "left", "down", "right"])}
    <Fact tall label="Attack" value="Mouse; hold to charge" />
    {row("Special · Ultimate", ["special", "ultimate"])}
    {row("Switch", ["team1", "team2", "team3"])}
  </>
}

/** The game's build, and every open-source package it contains: a package opens to its license's notice. */
const About = ({ actions }: { readonly actions: UiActions }) => {
  const licenses = useSignal<ReadonlyArray<License> | null>(null)
  const open = useSignal<string | null>(null)
  useEffect(() => {
    void actions.licenses().then((listed) => (licenses.value = listed))
  }, [])
  return <Panel class="settings__about" title="Spirit Call" detail={`Build ${SHOOTER_BUILD}`}>
    <Label end={licenses.value === null ? undefined : licenses.value.length}>Open-source licenses</Label>
    <span class="dim">Spirit Call is made with these open-source packages, under their licenses.</span>
    {licenses.value?.length === 0 && <span class="dim">A built game lists them here.</span>}
    {licenses.value?.map((p) => <div key={p.name} class="settings__license">
      <Row selected={open.value === p.name} end={p.license} onClick={() => (open.value = open.value === p.name ? null : p.name)}>{p.name} {p.version}</Row>
      {open.value === p.name && <pre class="settings__notice">{p.text === "" ? `Licensed under ${p.license}.` : p.text}</pre>}
    </div>)}
  </Panel>
}

export const Settings = ({ store, actions, nav }: { readonly store: UiStore; readonly actions: UiActions; readonly nav: Nav }) => {
  const tab = useSignal<"game" | "controls" | "account" | "about">("game")
  return <Screen name="settings">
    <TopBar icon="settings" title="Settings" close={nav.back}
      end={tab.value === "controls" && store.device.value !== "touch" && !isDefaultKeys(store.keys.value) ? <Pill tone="dark" size="small" icon="retry" onClick={() => actions.setKeys(defaultKeys)}>Default keys</Pill> : undefined} />
    <SideTabs label="Settings" current={tab.value} onChange={(id) => (id === "discoveries" ? nav.go({ kind: "discoveries" }) : (tab.value = id))}
      tabs={[{ id: "game", label: "Game" }, { id: "controls", label: "Controls" }, { id: "account", label: "Account" }, { id: "about", label: "About" }, { id: "discoveries", label: "Discoveries" }]} />
    <div class="settings__content in-right" key={tab.value}>{tab.value === "game" ? <GameSettings store={store} actions={actions} /> : tab.value === "about" ? <About actions={actions} /> : tab.value === "account" ? <div class="settings__rows">
      <Fact tall label="Playing as" value={store.accountName} />
      <Fact tall label="On this device" value={<Pill tone="dark" size="small" onClick={actions.switchAccount}>Switch account</Pill>} />
    </div> : <div class="settings__rows">
      <Fact tall label="Tutorial" value={<Pill tone="dark" size="small" icon="play" onClick={actions.playTutorial}>Play the tutorial</Pill>} />
      {store.device.value === "touch" ? touchControls.map(([what, how]) => <Fact tall key={what} label={what} value={how} />) : <KeySettings store={store} actions={actions} />}
      <Fact tall label="In the menu" value="Drag a spirit to turn it" />
    </div>}</div>
  </Screen>
}
