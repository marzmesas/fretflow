# Fretflow User Guide

## What Fretflow is

Fretflow is a desktop guitar practice app built around play-along chart practice. It combines:

- a local-first practice engine
- bundled drills and chart browsing
- mic or MIDI input
- scoring and session tracking
- loop-based repetition
- guided learning paths
- optional signed-in cloud sync for selected account data

It is designed to feel like a desktop practice studio rather than a lesson website.

## Main areas of the app

The main navigation lives in the left sidebar:

- `Home`: launch point, next actions, momentum, recommendations, learning paths
- `Library`: browse bundled charts, recent items, favorites, collections, imports
- `Practice`: play a chart, score it, loop sections, save presets, review results
- `Settings`: audio input, tuner, latency, MIDI, setup checks
- `Account`: sign-in, billing, cloud sync, profile and recovery tools

The top toolbar also shows:

- account state
- mic monitor status
- MIDI listener status

## Recommended first run

If you are using Fretflow for the first time:

1. Open `Settings`
2. Choose and start your audio input or MIDI source
3. Verify the tuner or MIDI input is responding
4. Run latency calibration if needed
5. Go to `Home` or `Library`
6. Open a starter chart in `Practice`
7. Finish one full scored run

After that, `Home` starts acting more like a returning-user dashboard.

## Home

`Home` has two modes:

- first-time / activation mode
- returning practice mode

### What Home does

- shows the next onboarding step
- surfaces the recommended starting chart
- shows recent practice
- shows daily goal and streak progress
- shows suggested next charts
- shows guided learning paths
- gives a quick way back into the last chart you practiced

### How to use Home

- If you are new, use the main CTA to complete setup or open your recommended first chart.
- If you are returning, use `Resume last chart` or one of the recommendation cards.
- If you want structured progression, use the learning path cards and open the next step from there.

## Library

`Library` is the chart browsing and organization workspace.

### What Library supports

- browse all bundled charts
- filter by:
  - free
  - premium
  - recent
  - favorites
  - collections
  - imported charts
- filter bundled charts by:
  - learning path
  - skill tag
  - technique tag
- mark charts as favorites
- create named collections
- add/remove charts from collections
- see recent-session metadata on chart rows
- see recommendation hints on chart rows
- import your own charts

### Imports

Library supports importing:

- MIDI files
- Fretflow JSON chart files

Imported charts stay local to the current device.

### How to use Library

- Use `All charts` or `Free` if you just want to start quickly.
- Use `Recent` to continue from charts you already practiced.
- Use `Favorites` for a lightweight shortlist.
- Use `Collections` for named sets such as warmups, rhythm drills, or songs to revisit.
- Use the curriculum filters only when you want guided narrowing rather than broad browsing.

### Cloud behavior in Library

If you are signed in with a real cloud identity:

- favorites and collections can sync to the cloud
- cloud library state can hydrate onto a new device

Imported charts do not sync as catalog items.

## Practice

`Practice` is the core play surface.

### What Practice supports

- bundled charts
- demo charts
- imported local charts
- scrolling play-along chart highway
- scoring
- hit/miss tracking
- combo tracking
- speed control
- loop A/B practice
- saved loop bookmarks
- metronome
- backing audio / drone controls
- wait-to-play mode
- density controls
- post-session coaching
- path continuation prompts
- practice preset persistence per chart
- recent session saving

### Inputs

Practice can respond to:

- microphone input
- MIDI input

Input monitoring itself is started from `Settings`.

### How to use Practice

1. Open a chart from `Home` or `Library`
2. Confirm your input is active in the toolbar
3. Play a full run at normal speed or reduced speed
4. Use loop points to isolate a section
5. Save a named loop if you want to revisit it later
6. Review the coaching / momentum panel after the run
7. Reopen the same chart later and your local practice preset will restore

### Practice history and continuity

Practice stores local session history and can also sync progress to the cloud when:

- a service URL is configured
- you are signed in with a non-dev identity

Live practice stays local-first while you are playing. Cloud sync happens after scored runs.

## Settings

`Settings` is the setup and calibration area.

### What Settings supports

- audio input selection
- input monitoring
- tuner verification
- latency calibration
- MIDI port readiness
- MIDI listening
- setup guidance
- advanced stream / diagnostic details

### How to use Settings

- Start with the setup guidance rail.
- If using a mic:
  - start input monitoring
  - verify the tuner detects notes
  - run latency calibration
- If using MIDI:
  - start MIDI listening
  - verify incoming notes appear

You usually only need to revisit Settings when:

- changing input devices
- recalibrating timing
- checking why input is not being detected

## Account

`Account` is where billing, sign-in, and cloud state live.

### What Account supports

- email-based sign-in
- plan and subscription status
- plan comparison
- checkout / billing recovery entry points
- service URL configuration
- cloud profile preview
- cloud profile save / conflict review
- cloud library recovery tools
- cloud progress recovery tools
- analytics delivery controls

### What currently syncs through the account/cloud layer

- online profile fields:
  - display name
  - practice goal
  - recommended learning path
  - recommended chart
  - daily goal target
- favorites and collections
- practice history and learning-path progress

### What stays local

- imported charts themselves
- device/audio/MIDI choices
- latency calibration
- some rollout and recovery preferences

### How to use Account

- Sign in if you want continuity across devices.
- Check plan status and billing there.
- Use recovery tools if local and cloud state diverge.
- Use it to inspect whether cloud profile, library, and progress are in sync.

## Learning paths

Fretflow currently includes three guided learning paths:

- `Starter path`
- `Rhythm builder`
- `Technique ladder`

### How pathing works

- Each path is a fixed sequence of bundled charts.
- Progress is based on your recorded session accuracy.
- A step is considered cleared when it reaches its mastery threshold.
- Practice can suggest whether to stay on the current step or move forward.

## Daily goals and streaks

The app tracks a daily session goal and streak state.

### What it does

- counts completed practice runs
- shows whether today’s goal is met
- tracks streak days

The daily goal target can now also sync as part of the cloud profile.

## Typical workflows

### Quick practice workflow

1. Open `Home`
2. Resume the last chart or open a recommendation
3. Practice one section in `Practice`
4. Save a loop bookmark if needed
5. End the run and review coaching

### Structured learning workflow

1. Open `Home`
2. Pick a learning path
3. Open the next path step
4. Practice until you clear the target accuracy
5. Follow the continuation prompt to the next step

### Library organization workflow

1. Open `Library`
2. Favorite the charts you want to keep handy
3. Create collections such as `Warmups` or `Songs`
4. Add charts to the active collection
5. Use `Recent` to jump back into what you practiced last

### New device workflow

1. Configure the service URL in `Account`
2. Sign in
3. Let cloud library / profile / progress hydrate where allowed
4. Reconfigure local device input in `Settings`
5. Resume practice from `Home` or `Library`

## Current product notes

These behaviors are important to understand in the current version:

- The app is desktop-first and works best in Tauri, not as a plain browser tab.
- The remote catalog exists, but it is still in migration from the built-in seed catalog.
- Some cloud features are production-shaped but still scaffolded around the current local-first model.
- Local fallback still exists for offline or not-signed-in use.

## Troubleshooting

### I cannot score notes

Check:

- input monitoring is active in `Settings`
- MIDI listening is active if using MIDI
- latency is calibrated
- the toolbar shows the expected input status

### My imported chart is not on another device

Imported charts are local to the current device. Favorites, collections, and progress can sync, but the imported chart file itself does not currently become part of the cloud catalog.

### The cloud state does not match this device

Go to `Account` and review:

- profile conflict state
- library sync/recovery state
- progress sync/recovery state

## Short version

If you only need the fastest way to use the app:

1. Set up input in `Settings`
2. Open a chart from `Home` or `Library`
3. Practice in `Practice`
4. Use `Account` only when you want sign-in, billing, or cloud continuity
