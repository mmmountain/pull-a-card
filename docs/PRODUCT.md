# Prompter — product notes

What the app is for, where it's going, and decisions already made. Read this before changing how the app looks,
onboards people, or sends notifications. Keep it current when a decision changes.

## The idea

Prompter hands you **one simple, timely prompt at a time**, as a card. You answer by swiping. The back end is
complicated; what people meet should feel as simple as the end result.

Three ways to use it (setup should make the difference clear):

1. **In the background** — notifications that keep the things that matter happening. Everyday lives here.
2. **As a reference** — decks you open to flip through: a routine, a practice, your goals.
3. **As a live prompt machine** — shuffle a deck of your own ideas and pull one for a spark; share decks and play
   together. Cue cards (random prompts during an activity) belong here.

## Versions and apps

| App | Branch | Package | Updates channel |
|---|---|---|---|
| **Prompter** (everyday app) | `main` | `com.scott.pullacard` | `production` |
| **Prompter Dev** (new work, installs beside it) | `dev` | `com.scott.pullacard.dev` | `dev` |

- `v1.0` is saved as the **branch** `v1.0` (tag pushes are blocked from the agent environment).
- New work goes to `dev` first; it moves to `main` only when Scott says so.
- Both apps share the same Supabase tables: a card played in Dev is played for real.
- `app.config.js` switches name, package and channel on `APP_VARIANT=dev`; CI does this for the `dev` branch.
- An app name, icon, or native dependency change needs a new APK (the fingerprint changes); JS and assets go OTA.

## Design rules

- **Colour matters a lot.** Show colour options as rendered images (sent as files: inline widgets don't show in his
  phone app) and let him pick; don't assume defaults are fine.
- **No playing-card suits** as design elements (♠ ♣ ♥ ♦, and the old ■ ▲ ◆ suit marks). Use a plain dot/circle.
- **Icon** (on `dev`): a stepped stack of four cards (violet, coral, blue, mint) on slate `#363d4a`, the top card
  sunflower `#ffc928` lifting off, tilted ~10°, with a white four-point spark. Notification/themed icon: just the
  tilted card with the spark cut out. Sources: `tools/icon/`.
- Swipe answer labels stay **hidden until the card is touched**; at rest, faint edge ticks and an occasional arrow
  pulse from the centre say "swipe me". Side labels' arrows point sideways.
- One standard **⋯ menu bubble** in the corner of every view: help, change areas, skip ahead, start over.

## Guided setup (the "deck for building decks")

Playable prototype: https://claude.ai/artifact/RxaBSFmhXS4nY3imDRbb9p — the spec for the in-app version.

- Plays like quick play, cards in a fixed order, each card labels its own edges. One mode, not the whole app.
- **Long and swipeable on purpose** (~60–70 cards, mostly one-swipe "Okay"), but **few cards to sort** (~14 ideas).
  Granular intro: any-direction Okay → Okay/Back → Back moves left → four answers.
- Order: how cards work → three ways to use Prompter ("which sounds most like you?") → life areas (one swipe card
  each) → what a deck is → sort ideas into **Everyday** (↑ every day · ↓ not for me · → decide later = your hand)
  → round it out → your hand (what it is, keep it light, play it) → your day (wake/sleep) → the Everyday deck with
  times (tap to change) → notifications → how playing works + a practice card → what's next (by chosen way).
- Bailout: "these prompts aren't for me" lives in ⋯ and backs up to the areas.
- First run asks only your name and makes a private table code; joining a friend's table is a secondary link.

## Everyday deck and notifications

- **Everyday = notifications by default.** In-app-only is for cue prompts and to-do style decks.
- Each card arrives pre-set (how often, when, how pushy); setup shows one "here's how it works" summary and only
  changed cards go through questions.
- Scheduling: **at set times** or **spread out** (every N hours between two times). **"When I wake up" and "before
  bed"** are anchors that follow your day (bed = 30 min before sleep). Example: Brush and floss = wake up & before bed.
- How it reaches you: notification, urgent, or alarm at a set time (screen takeover; needs Android's full-screen
  permission, so ask only when someone picks Alarm).
- Ask for notification permission **after** Everyday is built, not at the start.
- The old behaviour flooded him (a deal every 2 h, 8–9 PM). Move toward fewer: a daily cap, and cards that quiet
  down as you keep playing them on your own. Setup's count showed ~17/day for ten cards — too many.
- Focus mode full alerts are vibrate-only; lock alarms are muted in Focus.

## Game ideas agreed, not built yet

- **Earn-it unlocks**: simplified app after setup; tables, hands, quick play, Focus, more decks unlock by meeting
  goals. Water is the root prerequisite. Cue cards are behind water only, barely.
- **"Too late"** as a third answer to a dealt card (neither played nor held; counts as missed).
- Data shape: cards are just words + area in a library; settings live on the card's place in a deck; the hand is
  per person; suggested decks (Home reset, Workday, Connection) from areas with 3+ non-Everyday picks.

## Quick play

- Swipes today: ↑ do it (Stay on track: ↑ start, ↑ done) · ← skip, less like this · → later · ↓ to your hand.
  He asked whether ↓ should mean "not doing it" — open question.
- **House clean** library deck: 100 room-by-room tasks, added **paused** (never dealt at tables) for quick play,
  Stay on track + In order. Worked well in real use.
- Useful pattern: a photo of a space → five ~3-minute cards in a sensible order (trash and tarps first, sweep last).

## Focus scene (Frutiger Aero look)

Art pipeline and manifest: `tools/aero/README.md`. Keep the Classic desk look as an option.
