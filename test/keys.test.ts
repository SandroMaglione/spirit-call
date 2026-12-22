import { Keyboard } from "@typeonce/ritmo-browser"
import { describe, expect, it } from "vitest"

import { keyBindings } from "../src/config/input.ts"
import { bindingsOf, defaultKeys, isDefaultKeys, keyActions, keyPressed, moveNames, withKey } from "../src/config/keys.ts"
import type { KeyChoices } from "../src/config/keys.ts"

/** The key a plain press chooses. */
const press = (code: string, key: string) => {
  const chosen = keyPressed({ code, key })
  if (chosen === null) throw new Error(`${code} cannot be chosen`)
  return chosen
}

/** The actions a press of a key starts, with the player's `keys`. */
const starts = (keys: KeyChoices, code: string, key: string): ReadonlyArray<string> => {
  const target = new EventTarget()
  const host: Keyboard.KeyboardHost = {
    addEventListener: (type: string, listener: unknown) => target.addEventListener(type, listener as EventListener),
    removeEventListener: (type: string, listener: unknown) => target.removeEventListener(type, listener as EventListener)
  }
  const keyboard = Keyboard.actions(host, keyBindings)
  keyboard.rebind(bindingsOf(keys))
  target.dispatchEvent(Object.assign(new Event("keydown"), { code, key, repeat: false }))
  const { actions } = keyboard.snapshot()
  keyboard.dispose()
  return Object.entries(actions).filter(([, state]) => state.pressed).map(([name]) => name)
}

describe("the player's own keys", () => {
  it("start as the game's own bindings", () => {
    expect(bindingsOf(defaultKeys)).toEqual(keyBindings)
    expect(isDefaultKeys(defaultKeys)).toBe(true)
  })

  it("put an action on another key, and free the one it had", () => {
    const keys = withKey(defaultKeys, "special", press("KeyE", "e"))
    expect(starts(keys, "KeyE", "e")).toEqual(["special"])
    expect(starts(keys, "Space", " ")).toEqual([])
    expect(isDefaultKeys(keys)).toBe(false)
  })

  it("swap when the key is in use, so every action keeps one of its own", () => {
    const keys = withKey(defaultKeys, "special", press("ShiftRight", "Shift"))
    expect(starts(keys, "ShiftLeft", "Shift")).toEqual(["special"])
    expect(starts(keys, "ShiftRight", "Shift")).toEqual(["special"])
    expect(starts(keys, "Space", " ")).toEqual(["ultimate"])
    expect(new Set(keyActions.map((action) => keys[action].code)).size).toBe(keyActions.length)
    expect(withKey(keys, "special", keys.special)).toEqual(keys)
  })

  it("come before the game's shortcuts: an arrow no longer moves, nor R plays again, with an action on it", () => {
    expect(starts(defaultKeys, "ArrowUp", "ArrowUp")).toEqual(["up"])
    expect(starts(defaultKeys, "KeyR", "r")).toEqual(["restart"])
    const keys = withKey(withKey(withKey(defaultKeys, "special", press("ArrowUp", "ArrowUp")), "team1", press("KeyR", "r")), "team2", press("Numpad4", "4"))
    expect(starts(keys, "ArrowUp", "ArrowUp")).toEqual(["special"])
    expect(starts(keys, "KeyR", "r")).toEqual(["team1"])
    // The number pad without Num Lock types arrows.
    expect(starts(keys, "Numpad4", "ArrowLeft")).toEqual(["team2"])
    expect(starts(keys, "ArrowDown", "ArrowDown")).toEqual(["down"])
    expect(starts(keys, "Enter", "Enter")).toEqual(["restart"])
    // Moving with the arrows as the main keys.
    expect(starts(withKey(defaultKeys, "up", press("ArrowUp", "ArrowUp")), "ArrowUp", "ArrowUp")).toEqual(["up"])
  })

  it("are named by what they type on the player's keyboard", () => {
    expect(press("KeyQ", "a")).toEqual({ code: "KeyQ", name: "A" })
    expect(press("KeyM", ",").name).toBe(",")
    expect(press("Digit1", "&").name).toBe("1")
    expect(press("Numpad4", "ArrowLeft").name).toBe("Num 4")
    expect(press("BracketLeft", "Dead").name).toBe("[")
    expect(keyPressed({ code: "KeyW", key: "∑", altKey: true })?.name).toBe("W")
    expect(moveNames(defaultKeys)).toBe("W A S D")
  })

  it("leave out the keys the menus and the browser need", () => {
    for (const [code, key] of [["Escape", "Escape"], ["Enter", "Enter"], ["NumpadEnter", "Enter"], ["Tab", "Tab"], ["ControlLeft", "Control"], ["AltLeft", "Alt"], ["MetaLeft", "Meta"], ["CapsLock", "CapsLock"], ["F5", "F5"], ["Slash", "/"], ["NumpadDivide", "/"], ["", "a"]] as const) {
      expect(keyPressed({ code, key })).toBeNull()
    }
  })
})
