/**
 * The player's own keys: one for each action of the keyboard that can be
 * changed (Settings, Controls), saved on the device. `bindingsOf` turns them
 * into what the keyboard listens to.
 *
 * Keys are kept by place (`KeyboardEvent.code`, as `keyBindings`), with the
 * name to show for them: what the key typed when it was chosen, so an AZERTY
 * keyboard's A reads A.
 */
import { Keyboard } from "@typeonce/ritmo-browser"

import type { Direction, KeyBindings } from "./input.ts"

/** The actions whose key the player chooses. Esc (the menu, and back everywhere) and Enter stay as they are, and the mouse attacks. */
export const keyActions = ["up", "left", "down", "right", "special", "ultimate", "team1", "team2", "team3"] as const
export type KeyAction = (typeof keyActions)[number]

/** A key by its place, and the name to show for it. */
export interface KeyChoice {
  readonly code: string
  readonly name: string
}
export type KeyChoices = { readonly [Action in KeyAction]: KeyChoice }

/** `keyBindings`, as choices. */
export const defaultKeys: KeyChoices = {
  up: { code: "KeyW", name: "W" },
  left: { code: "KeyA", name: "A" },
  down: { code: "KeyS", name: "S" },
  right: { code: "KeyD", name: "D" },
  special: { code: "Space", name: "Space" },
  ultimate: { code: "ShiftLeft", name: "Shift" },
  team1: { code: "Digit1", name: "1" },
  team2: { code: "Digit2", name: "2" },
  team3: { code: "Digit3", name: "3" }
}

/** Keys that type nothing (or whose name is not what they type), by code: short, to fit the HUD. */
const namedKeys: Readonly<Record<string, string>> = {
  Space: "Space",
  ShiftLeft: "Shift",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Insert: "Ins",
  Delete: "Del",
  Home: "Home",
  End: "End",
  PageUp: "PgUp",
  PageDown: "PgDn",
  NumpadAdd: "Num +",
  NumpadSubtract: "Num -",
  NumpadMultiply: "Num *",
  NumpadDecimal: "Num ."
}

/** Keys named by what they type, by code: the name when they type nothing alone (an accent). */
const typingKeys: Readonly<Record<string, string>> = {
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  Comma: ",",
  Period: ".",
  Slash: "/",
  IntlBackslash: "\\"
}

/** Firefox opens its quick find on these, whatever key types them. */
const quickFind = new Set(["/", "'"])

/**
 * The key a press chooses, or `null` for one the game cannot use: Esc,
 * Enter, and Tab work the menus, Caps Lock is not released as other keys
 * are, and with Ctrl, Alt, or Cmd held the browser takes keys for itself
 * (Ctrl and W closes the tab). Both Shift keys are one.
 */
export const keyPressed = (press: { readonly key: string; readonly code: string; readonly altKey?: boolean }): KeyChoice | null => {
  const code = press.code === "ShiftRight" ? "ShiftLeft" : press.code
  const named = namedKeys[code]
  if (named !== undefined) return { code, name: named }
  const digit = /^(Digit|Numpad)(\d)$/.exec(code)
  if (digit !== null) return { code, name: digit[1] === "Digit" ? digit[2]! : `Num ${digit[2]!}` }
  const fallback = /^Key([A-Z])$/.exec(code)?.[1] ?? typingKeys[code]
  if (fallback === undefined || quickFind.has(press.key)) return null
  // Alt changes what a key types on a Mac (W types "∑").
  const typed = press.key.length === 1 && press.key.trim() !== "" && press.altKey !== true
  return { code, name: typed ? press.key.toUpperCase() : fallback }
}

/** Whether the key at `code` is one of the player's. */
export const keyTaken = (keys: KeyChoices, code: string): boolean => keyActions.some((action) => keys[action].code === code)

/** `keys` with `action` on `key`. An action already on it takes the key `action` had, so none is ever left without one. */
export const withKey = (keys: KeyChoices, action: KeyAction, key: KeyChoice): KeyChoices => {
  const other = keyActions.find((other) => other !== action && keys[other].code === key.code)
  return { ...keys, ...(other === undefined ? {} : { [other]: keys[action] }), [action]: key }
}

/** Whether every action is on its default key. */
export const isDefaultKeys = (keys: KeyChoices): boolean => keyActions.every((action) => keys[action].code === defaultKeys[action].code)

/** The arrow that also moves each way, and the keys that type it (the number pad's, without Num Lock). */
const arrows: { readonly [Way in Direction]: { readonly key: string; readonly codes: ReadonlyArray<string> } } = {
  up: { key: "ArrowUp", codes: ["ArrowUp", "Numpad8"] },
  down: { key: "ArrowDown", codes: ["ArrowDown", "Numpad2"] },
  left: { key: "ArrowLeft", codes: ["ArrowLeft", "Numpad4"] },
  right: { key: "ArrowRight", codes: ["ArrowRight", "Numpad6"] }
}

/**
 * What the keyboard listens to with the player's `keys`. The game's own
 * shortcuts give way to them: an arrow moves, and R plays again, unless the
 * player put an action on that key.
 */
export const bindingsOf = (keys: KeyChoices): Keyboard.Rebinding<KeyBindings> => {
  const chosen = ({ code }: KeyChoice): Keyboard.Keys => (code === "ShiftLeft" ? [Keyboard.code("ShiftLeft"), Keyboard.code("ShiftRight")] : [Keyboard.code(code)])
  const moving = (way: Direction): Keyboard.Keys => {
    const arrow = arrows[way]
    return arrow.codes.some((code) => keyTaken(keys, code)) ? chosen(keys[way]) : [...chosen(keys[way]), arrow.key]
  }
  return {
    up: moving("up"),
    down: moving("down"),
    left: moving("left"),
    right: moving("right"),
    special: chosen(keys.special),
    ultimate: chosen(keys.ultimate),
    team1: chosen(keys.team1),
    team2: chosen(keys.team2),
    team3: chosen(keys.team3),
    // By what it types, as in `keyBindings`.
    restart: keyActions.some((action) => keys[action].name === "R") ? ["Enter"] : ["r", "Enter"],
    menu: ["Escape"]
  }
}

/** The movement keys' names in a line, as hands find them: "W A S D". */
export const moveNames = (keys: KeyChoices): string => [keys.up, keys.left, keys.down, keys.right].map((key) => key.name).join(" ")
