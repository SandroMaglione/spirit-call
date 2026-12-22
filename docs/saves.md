# Saves

The accounts live on the player's device (see [vision.md](vision.md)):
there is no login, and nothing of them is on a server. A device holds as
many accounts as the player makes, each a name with its own progress. The
game resumes the last account entered (`src/ui/Accounts.tsx`), showing the
loading screen until it is ready. With no account yet, pick a name to play.
Settings, Account, "Switch account" opens the list: pick one, make one
(a name, no password), or delete one. The game loads the selected account,
runs every change through the account's rules
(`src/account/account.ts`), and saves the whole account after each one.

## Where things are

- `src/account/account-list.ts`: **the accounts on this device**
  (`AccountList`): their names, and when each was made and last played;
  making and deleting them.
- `src/account/account-store.ts`: **one account's store** (`AccountStore`):
  loads its save (or starts a new account) and saves the account whole, one
  save at a time, in order.
- `src/account/settings.ts`: **the device's settings** (sound,
  comfort, and the keyboard's keys), saved the same way.
- `src/account/stored.ts`: **every shape a save ever had**, as Schemas, and
  the migrations between them.
- `src/account/convert.ts`: between the account as stored (`AccountRecord`,
  every content id a plain string) and the account the game uses.
- `src/app/storage.ts`: **where the device keeps things**: the one
  `KeyValueStore` the stores (and a playtest build's outbox) are given.
- `src/app/app.ts`: the shell. It builds the runtime from these layers and
  gives the UI and the ECS plain functions; neither sees Effect.

## One store, injected

Nothing in the game names where it is kept. The stores read and write
through Effect's `KeyValueStore`, and the runtime is given one, from
`src/app/storage.ts`: the browser's local storage on the web
(`BrowserKeyValueStore.layerLocalStorage`). A build for another target (a
phone app with Capacitor's Preferences, say) points that one module at a
`KeyValueStore` of its own (an alias in its Vite config), and nothing else
changes. Tests give an in-memory one (`KeyValueStore.layerMemory`).

| Key | What |
| --- | --- |
| `shooter.accounts` | The list of accounts: each one's id, name, and when it was made and last played. |
| `shooter.account.<id>` | One account. |
| `shooter.settings` | The device's settings. |
| `shooter.signup` | The email sign-up for the next Typeonce game, on the Results screen (see `src/account/signup.ts`): whether the player signed up (it never shows again), when its chip was last closed (it hides for 24 hours), and how many quests the device cleared (it shows from the second). Device-wide, as one device can hold several accounts. |
| `shooter.playtest.outbox`, `.device`, `.tester` | A playtest build's runs waiting to be sent, and who is playing (see [playtest.md](playtest.md)). |
| `<key>.unreadable`, `<key>.unreadable.2` … `.5` | A save that could not be read, set aside (each copy kept; a later one goes beside it). |

## Loading never loses a save

- **No save**: a new account (the starter set, `content/account.ts`), by
  the id the list gave it.
- **A save that cannot be read** (broken, or from a newer version of the
  game than this one): it is set aside under `shooter.account.<id>.unreadable`
  (or the next free copy beside it), never overwritten, and a new account
  starts, with a notice on the home screen. If it cannot be set aside,
  nothing starts over it: loading fails as below.
- **A read the storage failed** (a phone's storage can fail now and then):
  it is tried again twice; if it still fails, nothing is written, and the
  game says the save could not be read just now and offers to try again.
  A failed read is never taken for "no save", so a new account is never
  saved over one the device could not see.
- **An older save** is brought to the latest shape, one version at a time
  (`migrateAccount`).
- **Content that changed** since it was saved is repaired as it loads
  (`fromRecord`): content that no longer exists is dropped, what depended
  on it is set right, and what the cards it has met give is given. The
  home screen says what was done.

What loading repaired or migrated is saved at once (only ever after a read
that worked).

The list loads the same way: one that cannot be read is set aside
(`shooter.accounts.unreadable`) and the device starts with none; one the
storage failed to read shows "could not be read just now" and a way to try
again, and no account is made or deleted until it is read. Settings the
storage failed to read play as the defaults and are not written until a
change. A device
that played before it could hold several accounts has one save under
`shooter.account`: it joins the list as "Player" the first time the list is
read.

## Changing the save's shape

A save on a player's device can be of any version ever shipped, and there
is no undoing an update, so:

- **Every version keeps its Schema** in `stored.ts` and its place in the
  union, and **a fixture** (`test/saves/v<n>.json`, a save as a device
  holds it) that `test/account-store.test.ts` loads.
- **A new shape** is a new version: its Schema, its step in
  `migrateAccount`, the latest pointed at it, and its fixture.
- **Content changes need no migration** of their own: `fromRecord` repairs
  them. A renamed content id is the exception (see `AGENTS.md`).

## Saved parties

The save's third version remembers the active saved-party slot. A party
edit to that party saves the current selection and slot together. Edits to
another slot save only that slot; Use party switches the current selection
and active slot together, and refuses an empty party. A cleared unused
slot is absent from the saved parties. Versions 1 and 2 migrate with no
active slot, since they never kept which one was selected. New accounts
keep the starter party in Slot 1. An older account with no saved parties keeps its current party in
Slot 1 too. Existing saved parties are never replaced by this default;
an invalid selected slot is cleared when other saved parties remain.

## The tutorial

The save's second version remembers when the tutorial was completed or
skipped, per account. Until then, opening the account starts the tutorial
again from its first step. Saves from version 1 that already recorded a
run are marked done; an account never played starts the tutorial. Playing
it again from Settings changes no rewards, run totals, or party selection.

## One tab per account

Two tabs playing one account would write over each other's progress, so the
tab that picks an account holds it (a Web Lock, `holdAccount`), and another
tab picking it is told it is open elsewhere. Two tabs may play two accounts.
Over a local network's plain HTTP the browser has no Web Locks, and nothing
is held.

## When a save fails

A change always shows at once. If writing it fails (storage full or not
allowed), the player is told once (in the app's words on a phone, the
browser's on the web), and play goes on; the next change saves the whole
account again. Failing saves after the first are not told again until one
works.

## When the game fails

A failure that stops the game (in its loop, drawing the UI, or starting)
shows the crash screen (`src/ui/crash.ts`): what happened in a line, a way
to start again, and the details folded away. It writes nothing: the
account stays as it was last saved (every change is saved as it happens),
and Restart waits for a save going on before the page starts over. A run
going on when it stopped is not counted. A save the storage failed to read
shows here too, with "Try again". The tuning panel's Crash button (dev
builds) fails the next step, to see it.

## Not yet

- **Moving an account** to another device (export and import) is left for
  later.
