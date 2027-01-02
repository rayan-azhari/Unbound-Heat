# Unbound Heat — Everyday User Manual

> A clear, jargon-free guide to every feature in Unbound Heat—what it does, when to use it, and how it works day-to-day.
> Want the full physics, equations, and engineering deep-dive? Read **[docs/THERMAL_LAB_GUIDE.md](THERMAL_LAB_GUIDE.md)** or toggle **Thermal Lab** inside the in-app User Guide (`?`).

## Table of Contents

- [Which Rule Wins? (Priority Order)](#which-rule-wins-priority-order)
- [Quick Everyday Cheat Sheet](#quick-everyday-cheat-sheet)
- [1. Getting Started & The Basics](#1-getting-started-the-basics)
- [2. Everyday Control (Control Tab)](#2-everyday-control-control-tab)
- [3. Schedules & Presets (Schedule Tab)](#3-schedules-presets-schedule-tab)
- [4. Smart Planning, Comfort & Savings (Insights Tab)](#4-smart-planning-comfort-savings-insights-tab)
- [5. Smart Meters, Boiler Health & Care (Insights Tab)](#5-smart-meters-boiler-health-care-insights-tab)
- [6. Fine-Tuning Comfort & Automation (Settings Tab)](#6-fine-tuning-comfort-automation-settings-tab)
- [7. Smart Meters, Alerts & Optional Hardware (Settings Tab)](#7-smart-meters-alerts-optional-hardware-settings-tab)
- [8. Common Scenarios, Troubleshooting & Glossary](#8-common-scenarios-troubleshooting-glossary)
- [Plain-English Glossary](#plain-english-glossary)

---

## Which Rule Wins? (Priority Order)

When more than one feature is active at the same time, Unbound Heat always follows this simple safety-first order (from highest priority to lowest):

| Priority | Rule | How It Works |
| :---: | :--- | :--- |
| 1 | **Frost Protection (Always On)** | Even when heating is Off, on Holiday, or a window is open, Unbound Heat will never let your home drop dangerously close to freezing. |
| 2 | **System Off or Holiday Mode** | Turns heating off completely or holds your low Holiday temperature until your scheduled return pre-heating begins. |
| 3 | **Open Window Pause** | Pauses heating for a short spell when a sudden cold draught (or a connected window sensor) shows a window is open, then resumes early once the room warms back up. |
| 4 | **Everyone Away (Auto-Away)** | Drops to your Away temperature once every tracked phone has left the Wi-Fi for longer than your grace period—unless you tap 'Heading Home'. |
| 5 | **Manual Changes & Quick Boost** | When you turn the dial, adjust the wall thermostat, or tap a Quick Boost chip, your choice stays in charge until the timer finishes or you tap 'Resume Auto'. |
| 6 | **Eco Mode** | Holds your gentler Eco temperature (either indefinitely or for the timer you picked) before automatically returning to Auto. |
| 7 | **Your 24-Hour Schedule (or Smart Planner)** | Follows your Weekday, Weekend, or WFH timetable—with gentle weather pre-heating, sunlight trimming, anti-overshoot coasting, or Active Smart Planning when enabled. |

## Quick Everyday Cheat Sheet

| Situation | What To Do |
| :--- | :--- |
| **I feel chilly right now** | Tap a Quick Boost chip on the Control tab (like '30 min' or '+1.0°'), or nudge the dial up with '+'. Heating returns to normal automatically afterward. |
| **The screen says 20°C, but the room still feels chilly** | After a cold snap or night setback, walls warm up slower than room air. Turn on 'Operative Cold-Wall Comfort Boost' on the Insights tab (in Thermal Lab) to gently add +0.5°C while the walls catch up. |
| **I'm working from home today (or tomorrow)** | Flip 'WFH Schedule' on the Control tab for today (it resets at midnight), or choose 'WFH schedule' under 'Tomorrow Override' so tomorrow morning starts warm automatically. |
| **I'm going away for a few days** | Tap 'Holiday' in Operating Mode and enter your return date and time. Unbound Heat keeps the flat frost-safe while you are away and warms it up just in time for your arrival. |
| **I want to cut heating bills without feeling cold** | Check 'Optimal Settings Advisor' and the '30-Day What-If Savings Coach' on the Insights tab—they test cheaper settings against your real home history before you change anything. |
| **I'm not sure why the boiler is on (or off) right now** | Tap the small 'Why?' button directly beneath the thermostat dial to see the exact step-by-step reason in plain view. |

---

## 1. Getting Started & The Basics

*How to find your way around, pair your thermostat, and understand which rule wins.*

### Welcome: Everyday Mode, Thermal Lab & Display Options

**Level:** `Everyday` — Keep things calm with Everyday Mode, switch to Thermal Lab when you want deep numbers, or turn a tablet into a wall thermostat.

#### What it does
Unbound Heat is organised into four simple tabs at the bottom of your screen: Control (adjust heating right now), Insights (grouped into sticky Plan & Climate, Energy & Savings, Boiler & System, and All sub-views), Schedule (your daily timetable), and Settings (one-time setup with a live search filter at the top).

In the top bar, the Everyday / Thermal Lab pill lets you choose how much detail you want to see. Everyday Mode hides technical graphs and keeps only clear, calm summaries. Thermal Lab reveals extra engineering charts (including Home Energy Signature and the eMPC Scorecard), wall-temperature readouts, and advanced tuning controls.

Next to it are quick buttons for the User Guide (?), Wall-Tablet Kiosk Mode (⊞), Light/Dark theme (◐), and your Home / Away badge.

#### When to use it
- Stay in Everyday Mode for normal day-to-day living—everything you need to stay warm and save money is right there.
- Tap 'Everyday' to switch to Thermal Lab whenever you are curious about boiler efficiency, cold-wall comfort, or smart planning details.
- Use Wall-Tablet Kiosk Mode (⊞) if you mount an iPad or Android tablet on the wall—it shows a clean two-column layout and dims automatically overnight (11 PM to 6 AM).

#### How it works day-to-day
- Your Everyday / Thermal Lab choice and theme preference are saved separately on each phone, tablet, or laptop you use.
- Switching between Everyday Mode and Thermal Lab never changes your heating settings or schedules—it only changes what is shown on screen.
- Unbound Heat runs 100% locally inside your home, so tapping buttons works instantly even if your broadband goes down.

> **Good to know:** Install Unbound Heat on your phone's home screen (via Settings → Install as Standalone App) so it opens full-screen like a native app.

### 4-Step Setup Wizard, Drivers & Demo Mode

**Level:** `Everyday` — Connect any thermostat locally in four quick steps—Home Assistant, Matter-over-Thread, MQTT (Zigbee2MQTT / ESPHome / Shelly), or try Demo Mode with zero hardware.

#### What it does
When no thermostat is configured yet (or anytime you tap 'Launch 4-Step Setup Wizard' in Settings), Unbound Heat walks you through 4 quick steps:

• Step 1 — Connect Thermostat(s): Pick Home Assistant (auto-selected with 1-click entity discovery inside the HA Add-on), Matter-over-Thread (QR or 11/21-digit code), MQTT (Zigbee2MQTT, ESPHome, Shelly, generic JSON), or Try Demo Mode.

• Step 2 — Heating System & Home: Choose Gas Boiler, Heat Pump, or Direct Electric plus a generic auto-learn or brand preset, floor area, and wall type.

• Step 3 — Optional Live Bridges (1-Tap Skip): Optionally link a 5-protocol Boiler/Heat-Pump Bus (read-only telemetry by default) or Smart Meter (HA Energy, Generic MQTT, UK Bright).

• Step 4 — Location, Units & Tariff: Search any city or postcode worldwide to auto-suggest timezone, currency (£/€/$/CHF/kr), °C/°F display, and tariff type.

#### When to use it
- Use the 4-Step Setup Wizard right after installing Unbound Heat, or reopen it anytime from Settings → Rooms & Thermostats.
- Want to explore the app before wiring hardware? Pick 'Try Demo Mode' in Step 1—a persistent top banner lets you wipe all simulated telemetry and switch to real hardware in one tap.

#### How it works day-to-day
- Matter pairing usually takes 20 to 40 seconds over local IPv6/Thread. Home Assistant and MQTT bindings connect immediately once saved.
- If your thermostat has its own built-in vendor schedule (such as tado° X, Ecobee, Nest, or Honeywell), either disable it in the vendor app (on tado°, select 'Until ended by user') or set that room's Override Authority to 'Enforce' so Unbound Heat stays in charge.

> **Good to know:** Never delete a Matter thermostat from its vendor app before pairing—use its built-in Matter commissioning mode to generate a fresh pairing code while keeping your bridge working.

### Which Rule Wins? (And the 'Why?' Button)

**Level:** `Safety` — Unbound Heat always follows a clear safety-first order—and tapping 'Why?' under the dial explains the exact reason at any moment.

#### What it does
Because several smart features can be turned on at once (like schedules, Auto-Away, Open Window, Quick Boost, and Frost Protection), Unbound Heat uses a strict, predictable priority order so rules never clash.

Safety always comes first (Frost Protection), followed by Off/Holiday, Open Window, Away, your Manual changes/Boost, Eco mode, and finally your daily Schedule.

Whenever you wonder why the thermostat chose a specific target temperature, tap the 'Why?' button right below the main dial for a plain breakdown of the active decision.

#### When to use it
- Tap 'Why?' anytime the target temperature surprises you—for example, if pre-heating started early before a cold morning, or if Auto-Away lowered the target.
- Check the priority order whenever you want to know whether a Boost or Eco mode will override your normal schedule.

#### How it works day-to-day
- Frost Protection never turns off, even in Off or Holiday mode, protecting your pipes in freezing weather.
- If everyone leaves home while a Quick Boost is running, Auto-Away automatically cancels the Boost so you do not heat an empty home.
- You can always take instant control by turning the dial or tapping 'Resume Auto' to hand control back to your schedule.

> **Good to know:** Nothing is hidden or mysterious: every single automatic decision is also recorded in Insights → Decision & Activity Log.

## 2. Everyday Control (Control Tab)

*Adjusting temperature right now, quick warm-up boosts, operating modes, and Home/Away status.*

### The Thermostat Dial, Manual Hold & Resume Auto

**Level:** `Everyday` — Drag the ring or tap − / + to set a temporary temperature. It holds for your chosen hold time, then hands back to your schedule automatically.

#### What it does
The large circular dial shows your current room temperature in the centre and your target temperature just underneath it. The small dot on the ring marks where the room is right now; the glowing handle shows where heating is aiming.

Drag or tap anywhere around the ring—or use the − and + buttons—to change the target in 0.5°C steps.

#### When to use it
- Use the dial whenever you want a slightly warmer or cooler room right now without editing your permanent timetable.
- Tap 'Resume Auto' below the dial whenever you want to cancel your manual change early and go right back to your normal schedule.

#### How it works day-to-day
- Any manual change (whether made on this dial, on your physical wall thermostat, or in your thermostat's own app) stays active for your configured Manual Hold duration (default 2 hours) so your schedule does not immediately overwrite you.
- Once the hold timer runs out, Unbound Heat smoothly returns to your schedule.
- You can adjust how long Manual Hold lasts under Settings → Open Window & Manual Hold.

> **Good to know:** You can also control the dial with keyboard arrow keys when viewing on a laptop or desktop.

### Quick Boost (Smart Timed Warm-Up)

**Level:** `Everyday` — One tap to warm the room up quickly—showing realistic expectations of how warm it will get or how long it will actually take.

#### What it does
Quick Boost gives you four smart one-tap buttons right below the dial:

• The left two buttons ('30 min' and '1 hour') run the heating for a set time and tell you realistically how many degrees warmer the room is expected to get based on today's weather.

• The right two buttons ('+1.0°' and a cosy target like '22.0°') aim for a specific temperature and automatically calculate how many minutes your heating needs to reach it and hold it briefly.

#### When to use it
- Use '30 min' or '1 hour' when you just want to take the chill off the room for a short while.
- Use '+1.0°' or the target button when you want the room to definitely reach a comfortable temperature—even on a freezing windy evening when warm-up takes longer.

#### How it works day-to-day
- Tap any boost button to start it; tap 'Resume Auto' under the dial anytime to cancel it early.
- Boost timers are safely remembered even if the server restarts, and they cancel automatically if everyone leaves the house (Auto-Away).

> **Good to know:** Unlike dumb fixed-time boost buttons, the predicted °C gain and minutes adapt automatically as Unbound Heat learns how fast your home heats up.

### Operating Modes, Timed Eco/Off, Holiday & WFH

**Level:** `Everyday` — Switch between Auto, Eco, Holiday, and Off—set optional auto-resume timers for Eco or Off, schedule Holiday return warm-up, or flip WFH for today or tomorrow.

#### What it does
• Auto (normal): Follows your 24-hour schedule automatically.

• Eco: Holds your lower Eco temperature to save energy while still keeping the home gently comfortable.

• Holiday: Drops to your low Holiday frost-safe temperature while you are away—and lets you pick a return date and time so your home warms up automatically before you walk back in.

• Off: Turns heating completely off (while keeping emergency Frost Protection armed in the background).

• WFH Schedule toggle: Switches to your Work-From-Home timetable for today only, then resets automatically at midnight.

• Tomorrow Override: Queue a one-day schedule swap for tomorrow (WFH, Weekend, or Weekday) without touching today's schedule or your permanent templates.

#### When to use it
- Use Timed Eco or Timed Off (1h, 2h, 3h, 6h, 'Next block', or a custom date/time) when you are cooking, cleaning, or heading out for the afternoon and do not want to forget to turn heating back on.
- Use Holiday + Return Date whenever you travel overnight or for a week so you save maximum fuel and come home to a warm flat.
- Use Tomorrow Override the night before a bank holiday or surprise WFH day.

#### How it works day-to-day
- When you pick a duration for Eco or Off, Unbound Heat shows exactly when Auto will resume and switches back automatically at that time.
- Holiday return pre-heating looks at your home's warm-up speed and the weather forecast so it starts heating early enough to hit your Day/Return temperature right on time.
- WFH Schedule resets automatically at midnight in your home's timezone, and Tomorrow Override activates at midnight and clears after that one day.

> **Good to know:** Set a Holiday return time even if you might arrive slightly late—returning to a warm flat costs pennies compared to running heating all week.

### Rooms Switcher & Whole-Home Room Grid

**Level:** `Everyday` — See every paired room's temperature, target, and heating activity at a glance—and tap any room to control it.

#### What it does
If you have one or more thermostats or smart radiator valves paired, the Rooms card shows a neat tile for each room with its current temperature, target, heating bar, and any special alerts (like Open Window or low battery).

Tapping a room card (or the room tabs above the dial) switches the dial and controls to that room.

#### When to use it
- Use the Room Grid as a quick whole-home dashboard to spot if one room is cooler, warmer, or has a window left open.
- Tap a specific room before adjusting the dial or running a Quick Boost just for that room.

#### How it works day-to-day
- In single-room homes, your main thermostat is always selected automatically.
- In multi-room homes, each room can have its own gentle temperature offset (for example, keeping the bedroom 1°C cooler than the living room) configured in Settings → Rooms & Matter Thermostats.

> **Good to know:** Battery-powered thermostats and radiator valves show a battery indicator on their room card so you know well before batteries run flat.

### Home at a Glance & Thermal Lab Hero Scores

**Level:** `Everyday` — A quick snapshot of today's outdoor weather, what heating cost over the past 24 hours, next schedule change, and (in Thermal Lab) efficiency and comfort scores.

#### What it does
In Everyday Mode, 'Home At a Glance' gives you three calm numbers: outdoor weather, your Past 24h Cost (what you already spent over the last 24 hours), and the next upcoming schedule change—plus an Air Safe badge.

In Thermal Lab mode, this expands into three score tiles at the top: Boiler Efficiency (how effectively your boiler is turning gas into heat), Comfort Score (0–100 on how steadily your room stayed near its target over the past 24 hours), and Past 24h Heating (runtime and estimated spend).

#### When to use it
- Glance at this card once a day to check what the past 24 hours cost and confirm everything is healthy.
- Check Comfort Score if you are tweaking settings—a high score (85+) means your home stays steady and comfortable without wild swings.

#### How it works day-to-day
- Past 24h Cost looks backward at actual recorded weather and heating—so it will naturally differ from the forward-looking Next 24h Forecast on Insights whenever tomorrow is colder or milder than yesterday.
- Saving energy never lowers your Comfort Score: Away periods, Holiday mode, Off mode, and deliberate night cooldowns are automatically ignored when scoring comfort.
- Past 24h cost becomes even more accurate once you connect your UK Smart Meter in Settings.

> **Good to know:** If Boiler Efficiency shows 'Not condensing', check the Optimal Settings Advisor on the Insights tab—lowering your boiler's radiator dial slightly often saves 6–9% on gas.

### Local Weather, Sunlight, Air Health & Overheating

**Level:** `Thermal Lab` — Uses live local weather to anticipate windy cold spells and sunny afternoons, warns about damp wall risk in winter, and advises when to open windows in summer.

#### What it does
Local Weather & Thermal Model shows outdoor temperature, how strong wind increases heat loss from your home, and how much direct sunshine is warming your windows—plus your next pre-heat time and a quick boiler tip.

Air Health & Condensation Risk watches your indoor humidity alongside how cold your outside walls get, warning you if moisture is approaching the level where condensation or mould can form.

In warm weather, the Summer Overheating Advisor appears automatically when indoor rooms get hot and tells you when outdoor air is cool enough for a night-time window purge.

#### When to use it
- Check Air Health on cold, damp winter mornings or after drying laundry indoors—it tells you whether opening a window will actually remove moisture (based on outside humidity too).
- Follow the Summer Overheating banner during heatwaves to cool your flat efficiently once outside air drops below indoor temperature.

#### How it works day-to-day
- Weather updates automatically in the background from Open-Meteo (free, no account needed) using the postcode or city you entered in Settings.
- When wind is strong, Adaptive Pre-Heat automatically starts a little earlier; when bright afternoon sun hits your windows, Facade Solar Anti-Overshoot gently trims heating so rooms do not overheat.

> **Good to know:** Short 5–10 minute cross-ventilation bursts (opening windows on opposite sides) clear damp air much better than leaving a window cracked all day.

### Wi-Fi Presence (Auto-Away & Heading Home)

**Level:** `Everyday` — Automatically turns heating down when everyone leaves the home Wi-Fi—with zero GPS tracking—and lets you tap 'Heading Home' to start warming early.

#### What it does
Instead of tracking your phone's GPS location through a cloud company, Unbound Heat simply checks whether your household's phones are connected to your home Wi-Fi.

When everyone leaves, heating automatically drops to your Away temperature. As soon as anyone's phone reconnects—or you tap 'Heading Home' while commuting—heating resumes immediately.

At the bottom of the Wi-Fi Presence card (in Thermal Lab), you can also manually switch between Auto Wi-Fi, Force Home (handy when guests or pets are staying in), or Force Away.

#### When to use it
- Leave Presence on 'Auto Wi-Fi' once you have added your household phones in Settings.
- Tap 'Heading Home' (visible when Away) 30–60 minutes before you get back on a cold day so the flat is already cosy when you unlock the door.
- Switch temporarily to 'Force Home' if a guest, cleaner, or pet-sitter is home while your own phones are away.

#### How it works day-to-day
- Unbound Heat waits for your Away Grace Period (e.g., 10–15 minutes) before switching to Away, so quick Wi-Fi dropouts or stepping outside briefly never turn off your heating.
- Overnight Sleep Lock (enabled in Settings) ensures phones going into deep Wi-Fi sleep at 3 AM never falsely mark you as Away.
- Remember to switch back from Force Home / Force Away to 'Auto Wi-Fi' once your guests leave.

> **Good to know:** You can also automate 'Heading Home' from an iPhone Shortcut or Android routine using the Geofence Webhook in Settings.

## 3. Schedules & Presets (Schedule Tab)

*Setting your comfort temperatures, building daily timetables, and reviewing smart suggestions.*

### Temperature Presets (Day, Away, Eco, Holiday)

**Level:** `Everyday` — Four core temperatures used automatically whenever you switch modes, leave home, or return from holiday.

#### What it does
• Day / Return (°C): Your standard comfortable temperature—used as the target when returning from Holiday or if no schedule block matches.

• Away (°C): The lower energy-saving temperature held automatically while everyone is out.

• Eco (°C): The gentler, money-saving temperature used when you tap Eco mode.

• Holiday (°C): Your low frost-and-damp-safe temperature for extended trips away.

#### When to use it
- Set these four numbers once during initial setup, and adjust them anytime the seasons change.
- Typical comfortable UK values: Day 20–21°C, Eco 18.5–19°C, Away 15.5–16.5°C, Holiday 12–14°C.

#### How it works day-to-day
- After editing any preset number, tap 'Save Schedules' at the bottom of the Schedule tab to apply it.
- Setting Away too low (like 10°C) in a cold, damp flat can save slightly more gas but takes much longer to reheat and increases condensation risk—check the Optimal Settings Advisor for the best balance for your home.

> **Good to know:** Every 1°C lower on your everyday temperature typically trims around 8–10% off space-heating fuel use.

### 24-Hour Schedules (Weekday, Weekend, WFH)

**Level:** `Everyday` — Create three separate daily heating timetables—Weekday, Weekend, and Work From Home—shown on a colour-coded 24-hour bar.

#### What it does
Each timetable is a simple list of time blocks—for example: 06:30 Morning 20.5°C, 09:00 Daytime 17.5°C, 17:30 Evening 21.0°C, 22:30 Night 17.5°C.

The coloured bar above the list lets you visually check all 24 hours at a glance (warmer colours mean higher temperatures, cooler blues mean lower night/day setbacks). Once enough Wi-Fi presence history is collected, an Occupancy Ribbon underneath highlights each hour's typical probability of being home—flagging any hours scheduled warm while the flat is usually empty.

#### When to use it
- Set Weekday for your normal work/commute routine, Weekend for relaxed mornings and daytime warmth, and WFH for days you stay in on a weekday.
- Remember: you do not need to set your morning block 45 minutes early to compensate for cold mornings—if Adaptive Pre-Heating is on, Unbound Heat automatically starts warming earlier on frosty mornings so the room hits your target right at the time you set.

#### How it works day-to-day
- The last block of the evening (e.g., 22:30 Night 17.5°C) automatically carries over past midnight until your first morning block.
- Daylight Saving Time (spring forward / autumn back clock changes) is handled automatically in your home's timezone.
- Always tap 'Save Schedules' after adding, editing, or removing blocks.

> **Good to know:** Set block start times to when you actually want the room to BE warm (e.g., 07:00), not when you want the boiler to turn on—Adaptive Pre-Heat handles the warm-up head start.

### Smart Schedule Suggestions

**Level:** `Optional` — If you keep nudging the heating warmer or cooler around the same time of day, Unbound Heat notices and offers to update your schedule for you.

#### What it does
Over time, if you repeatedly turn up the heating at 06:30 on weekdays or lower it early on Sunday nights, a 'Smart Schedule Suggestions' card appears at the top of the Schedule tab.

It explains the pattern it noticed and offers a one-tap Apply button.

#### When to use it
- Tap Apply if the suggestion matches your real routine so you stop having to adjust the dial manually.
- Ignore or dismiss it if the pattern was just a one-off week (like having visitors or being ill).

#### How it works day-to-day
- Suggestions only appear after seeing the same kind of manual adjustment across at least 3 separate days within the last 3 weeks.
- Unbound Heat NEVER silently rewrites your schedule—nothing changes unless you explicitly tap Apply.

> **Good to know:** If the Smart Schedule Suggestions card is hidden, it simply means your current schedule already matches your habits well (or you have fewer than 3 repeated nudges).

## 4. Smart Planning, Comfort & Savings (Insights Tab)

*Looking 24 hours ahead, cold-wall comfort, personalised savings advice, and testing cheaper settings safely.*

### 24-Hour Smart Heating Plan (Predictive Plan / eMPC)

**Level:** `Optional` — Plans the smoothest, cheapest 24-hour heating curve ahead of time—and lets you watch it safely in 'Shadow Mode' before letting it control your thermostat.

#### What it does
The Past 12h → Next 24h chart shows where your room temperature has been (left side) and how Unbound Heat predicts it will behave over the next 24 hours (right side), including when heating will run (bars along the bottom).

By default, your thermostat runs on standard Rules. In Thermal Lab, you can turn on Smart Planning (called eMPC) in two stages:

• Shadow Mode: Quietly calculates what the Smart Planner would do alongside your normal rules—without touching your thermostat—so you can see projected savings risk-free.

• Active Smart Plan (Promote Active eMPC): Hands smooth 24-hour planning to the Smart Planner so it avoids wasteful boiler on/off cycling, coasts naturally into bedtime setbacks, and pre-warms efficiently.

Three plain presets let you pick your priority around your normal schedule: Eco Saver (maximum bill savings—still follows your daily schedule rather than Operating Mode Eco, letting room drift up to 0.6°C cooler near transitions), Balanced (stays within 0.2°C of your schedule while smoothing heating), and Comfort First (strictly hits your target right on time with 0.0°C dip).

#### When to use it
- Start in Shadow Mode for a few days so you can watch the predicted curve and see if the savings look worthwhile.
- Promote to Active Smart Plan (Balanced is ideal for most homes) once you are happy with its forecasts.
- Carbon Weight only matters if you have a heat pump or electric heating—it shifts heating into greener UK electricity periods. If you have a gas boiler, Carbon Weight is safely ignored so you never waste gas.

#### How it works day-to-day
- The Forecast £ cost and savings beneath the chart look forward across the next 24 hours of forecasted weather and wind—so on a colder night coming up, the Next 24h Forecast can be higher than Past 24h Cost on the Control tab even while saving money compared with standard rules in that same upcoming weather.
- Safety always stays in charge: Frost Protection, Open Window shutoff, Auto-Away, Eco/Off/Holiday modes, and Manual Overrides still wrap the Smart Planner unconditionally.
- If a room sensor ever acts strangely or the forecast disagrees sharply with reality, Unbound Heat automatically switches back to normal Priority Rules on its own.

> **Good to know:** Not sure which preset to choose? 'Balanced' gives most of the gas savings while keeping room temperature within 0.2°C of your schedule—virtually unnoticeable.

### Cold-Wall Comfort Boost (+0.5°C) & Damp / Mould Risk

**Level:** `Thermal Lab` — Tracks how warm your walls really are (not just room air), watches for real mould risk without shower false alarms, and can add +0.5°C when walls feel chilly.

#### What it does
Room air heats up fast, but brick and concrete exterior walls warm up slowly. That is why a room can say 20°C on the thermostat right after a cold night and still feel slightly chilly.

Unbound Heat tracks both your room air temperature and the hidden warmth stored inside your walls. From that, it powers two helpful tools:

• Operative Cold-Wall Comfort Boost (max +0.5°C): An optional switch. When turned on, if your outside walls are noticeably colder than the room air, Unbound Heat gently nudges your target temperature up by +0.5°C so the room feels just as warm.

• Damp & Mould Risk Score (VTT Mould Index, 0 to 6): Tracks whether moisture is lingering on your coldest exterior wall corner long enough for mould to actually grow—ignoring short, harmless bursts of steam from showers or cooking.

#### When to use it
- Turn ON 'Operative Cold-Wall Comfort Boost' if your home has solid brick/uninsulated walls, north-facing rooms, or ever feels chilly during cold snaps even when the thermostat hits its target.
- Leave it OFF if you are already completely comfortable and want every possible penny of gas savings.
- Check the Mould Index periodically in winter: 0.00–0.19 is Safe, 0.20–0.79 is Watch, 0.80+ means it is time to air out the flat or keep night setback slightly warmer.

#### How it works day-to-day
- On the 24-hour Predictive Plan chart, you will notice the blue dashed Wall Fabric line cools much more gently overnight than orange Forecast Air, and typically bottoms out 30–60 minutes after morning pre-heating starts before slowly recharging through the day—that delay is your walls' thermal mass at work.
- There is no fixed timer for Cold-Wall Comfort Boost—it is completely automatic. It only engages during normal heated schedule periods (when your target is 18°C or higher) and only when exterior walls are roughly 2.6°C or more colder than the room air.
- As the walls warm up over the next one to a few hours, the +0.5°C boost automatically switches back off. It also turns off immediately at bedtime/away setbacks (< 18°C), Open Window, or Away mode. During a prolonged freezing spell, it may stay on across daytime heated hours while outside walls stay cold.
- The Mould Index rises slowly only during sustained dampness and falls back down once walls stay dry for more than 6 hours.

> **Good to know:** Cold-Wall Comfort Boost is strictly capped at +0.5°C—it will never overheat your room or run up a surprise bill.

### Predictive Occupancy Pre-Heat

**Level:** `Optional` — Quietly learns what times you normally return home on weekdays and weekends, and can optionally start warming the flat shortly before you usually arrive.

#### What it does
Every day, Unbound Heat privately notes (strictly inside your local database) when your home is occupied vs. empty across weekdays and weekends.

Once it has observed at least 14 days of routine and is at least 75% confident you are about to come home, turning on Predictive Occupancy Pre-Heat lets it warm your home ahead of your usual arrival time—even if you forgot to tap 'Heading Home'.

#### When to use it
- Turn this ON if you have a fairly regular commute or daily routine and want to walk into a warm home without setting up phone GPS shortcuts.
- Leave it OFF if your schedule is completely unpredictable from day to day (or if you prefer using the 'Heading Home' button or a Geofence shortcut).

#### How it works day-to-day
- Completely passive and opt-in: it will never pre-heat unless you flip the toggle ON AND it has gathered at least 14 days of data with high confidence.
- If it starts pre-heating for your expected return and nobody actually arrives within 30 minutes of the predicted time, it automatically cancels and drops back to Away so fuel is not wasted.

> **Good to know:** All occupancy patterns stay 100% on your own device—nothing is ever uploaded to any cloud.

### Optimal Settings Advisor

**Level:** `Everyday` — Reviews your real home data and gives you a short, ranked list of the easiest tweaks that lower your bills without making your home feel any colder.

#### What it does
Instead of making you guess which settings to tune, Optimal Settings Advisor checks your home's actual warm-up speed, boiler efficiency, damp-wall safety, smart-meter tariffs, and Smart Planner results all in one place.

It ranks practical improvements by how much money they can save—and tells you when everything is already well-tuned ('Optimised').

#### When to use it
- Check this card every couple of weeks during heating season, or after your first 1–2 weeks of running Unbound Heat once it has learned your home.
- Software suggestions (like turning on Optimal Stop or promoting Balanced Smart Planning) can be applied in 1 tap.
- Physical suggestions (like lowering your boiler's radiator dial from 65°C to 55°C) tell you to turn the physical dial on your boiler first and then tap to keep Unbound Heat in sync.

#### How it works day-to-day
- Every boiler dial recommendation is automatically stress-tested against a freezing 0°C winter morning first, so it will never suggest turning your boiler so low that your radiators struggle to warm the flat.
- If a suggestion doesn't suit you, tap 'Snooze' to hide it for 14 days (if you later change related settings, the advisor automatically re-checks).

> **Good to know:** You never have to accept a suggestion—and every software change is easy to undo in Settings.

### 30-Day What-If Savings Coach

**Level:** `Everyday` — Slide three harmless 'what-if' controls to see how much you would have saved over the last 30 days—before changing a single real setting.

#### What it does
Lets you experiment with three sliders: shifting your schedule temperature slightly (e.g., −0.5°C), changing your boiler's radiator water temperature (Flow Temp), and adjusting your Away temperature.

Unbound Heat replays up to 30 days of your home's actual recorded weather and indoor temperatures to calculate the realistic monthly £ difference.

#### When to use it
- Play with the sliders whenever you wonder 'Is turning the schedule down by 0.5°C actually worth it?' or 'How much does lowering my boiler dial to 55°C save per month?'.

#### How it works day-to-day
- Moving the What-If sliders is 100% read-only—it NEVER changes your real heating, schedule, or boiler settings.
- The more days of history Unbound Heat has collected (especially with a smart meter connected), the more accurate the replay becomes.

> **Good to know:** Try combining a 55°C Flow Temp with a gentle −0.5°C schedule trim—together they often deliver the biggest painless reduction in monthly gas spend.

### Climate & Boiler Activity Chart & Estimated Heating Cost

**Level:** `Everyday` — Explore your room temperature, target, outdoor weather, humidity, and boiler firing history across any day or week—plus estimated cost and savings.

#### What it does
The Climate & Boiler Activity chart plots your indoor temperature (amber), target temperature (dashed line), outdoor temperature (blue), humidity (green), and shaded bands showing when the boiler was actively heating. In multi-room homes, tap 'Compare Rooms' to overlay other rooms' indoor temperatures.

Tap the range buttons (Today, 6h, 24h, 7d), use the ‹ / › day arrows, or pick a calendar date—the Energy & Savings and Boiler Operation Timeline views stay synchronised to the same window.

Under Energy & Savings, the 14d / 30d Daily Energy & Outdoor Temp chart stacks daily Space Heating, Hot Water, and Hob/Other gas use (in £ or kWh) alongside daily outdoor temperature, seamlessly blending live boiler measurements on unsettled DCC days. Under Boiler & System, the Boiler Operation Timeline and 30-Day Boiler Pressure Trend track flow temperature, modulation, hot-water spikes, and system bar drift.

#### When to use it
- Check the chart to see how quickly your flat warmed up this morning, how slowly it cooled overnight, or whether a sunny afternoon boosted indoor temperature for free.
- Tap 'Export All Telemetry (CSV)' anytime if you want to open your raw history in Excel or Google Sheets.

#### How it works day-to-day
- All telemetry is stored permanently on your own device with unlimited retention.
- If your thermostat ever went offline briefly, the chart shows a clean gap rather than drawing a misleading fake line.
- Boiler-measured totals cover everything passing through your boiler (Space Heating + Hot Water); if you cook with a gas hob, its estimated allowance is kept separate so numbers remain transparent.

> **Good to know:** Hover or tap anywhere on the chart to inspect exact temperatures and humidity at that minute.

## 5. Smart Meters, Boiler Health & Care (Insights Tab)

*Seeing real UK smart-meter usage, separating heating from hot water & cooking, and keeping your boiler healthy.*

### UK Smart Meter Insights (Bright / DCC)

**Level:** `Optional` — Shows your real half-hourly gas and electricity usage straight from your UK smart meter, compares actual gas against the app's estimates, and breaks down electricity by tariff band.

#### What it does
Once you connect the free Hildebrand Bright app in Settings, this card displays your real metered gas and electricity cost and kWh alongside your home's measured heat loss.

The 'Metered vs Estimated Gas' bar comparison shows how closely Unbound Heat's heating model matches your actual gas meter—and helps Unbound Heat calibrate itself automatically to your boiler.

The companion Tariff Benchmarks & 24h Electricity Profile card compares your real electricity and gas bills against UK benchmark tariffs (including the Ofgem Price Cap) with horizontal bars, and charts your typical 24-hour electricity profile by Green / Amber / Red Time-of-Use band alongside its ~85% internal heat gain.

#### When to use it
- Connect your smart meter if you live in the UK with a SMETS2 (or compatible SMETS1) meter—it unlocks exact real-world cost tracking, boiler gas breakdown, and automatic accuracy calibration.
- Tap 'Sync Now' anytime you want to pull the freshest half-hourly readings immediately.

#### How it works day-to-day
- UK DCC smart-meter readings normally arrive with a 30 to 60 minute delay—or longer during upstream DCC outages. If you also have a Direct Boiler Bus bridge connected, the card shows a live 0-hour-lag Boiler Bus heating & hot-water summary while awaiting DCC.
- All synced readings are saved permanently in your local database. If a day had a missing slot, Unbound Heat automatically backfills gaps over the next sync.
- Note: 'Metered Heat Loss' includes windy and rainy weather as well as calm days, so it naturally reads a touch higher than the calm-weather heat loss shown in Adaptive Physics.

> **Good to know:** If you have a gas hob or gas oven on the same gas meter, tick 'Gas Hob / Gas Oven Shares Smart Meter' in Settings so cooking bursts do not confuse your heating estimates.

### Boiler Health & Multi-Fuel Gas Breakdown

**Level:** `Everyday` — Watches quietly for early signs of boiler or radiator trouble and (with a smart meter) splits your weekly gas bill into Heating, Hot Water, Cooking, and Standby.

#### What it does
• Boiler Health Checks: Keeps an eye out for five common heating problems—frequent rapid boiler stop-starting (short-cycling), a stuck-open radiator valve heating a room that didn't ask for heat, sluggish radiators (possible trapped air or sludge), gradual boiler efficiency drop, and sudden new draughts.

• Multi-Fuel Gas Breakdown (with Smart Meter): Splits your last 7 days of metered gas into four clear buckets: Space Heating (radiators), Hot Water (showers/taps), Gas Hob/Oven cooking, and Boiler Standby trickle.

#### When to use it
- Glance at the green 'Healthy' badge for peace of mind—you only need to take action if a warning appears.
- Use the 7-day Gas Breakdown to understand how much of your gas bill is actually keeping your home warm versus taking hot showers or cooking.

#### How it works day-to-day
- Unbound Heat avoids alert fatigue: only urgent hardware issues (like rapid short-cycling or a stuck-open radiator valve) send an immediate phone alert if notifications are on.
- Slow, gradual changes (like minor radiator sluggishness over several weeks) are summarised calmly inside your Weekly Digest instead of waking you up.

> **Good to know:** If you add a direct boiler bridge (EMS-ESP / OpenTherm) later, the heating vs. hot-water split becomes even sharper because the boiler reports hot-water firing directly.

### Learned Home Heating Speed & Boiler Dial Simulator

**Level:** `Thermal Lab` — Shows how fast your home warms up and cools down—and lets you preview what happens to your gas bills and warm-up speed before turning your boiler's radiator dial.

#### What it does
• Learned Home Thermal Physics: Automatically measures how fast your home warms up when the boiler fires and how slowly it cools down at night. These real measurements power accurate pre-heating and Quick Boost timers.

• Boiler Flow Temp Simulator (Thermal Lab): Slide the boiler dial preview between 40°C and 75°C to see the expected return-water temperature, condensing efficiency %, warm-up speed, and estimated monthly gas savings—plus an automatic warning if a setting would be too weak on a freezing winter day.

#### When to use it
- You do not need to touch 'Recalibrate' normally—Unbound Heat updates automatically whenever new cooldowns or smart-meter readings arrive. Tap Recalibrate if you just connected a smart meter or changed your boiler dial and want a fresh pass immediately.
- Use the Boiler Flow Temp Simulator before physically adjusting the radiator temperature dial on your boiler so you can pick the lowest efficient setting that still warms your flat comfortably.

#### How it works day-to-day
- During your first few days, the badge shows 'Prior' (using sensible estimates for your home size). After several overnight cooldowns and heating cycles, confidence rises automatically as real measurements take over.
- Moving the Flow Temp Simulator slider is purely a preview—it does not change your boiler or your saved Boiler Flow Temp setting.

> **Good to know:** For most UK condensing combi boilers in flats, setting the physical central-heating dial around 50–58°C strikes a great balance between cosy warm-up speed and high condensing efficiency.

### Grid Carbon, Heating Care & Decision Log

**Level:** `Everyday` — Tracks how green local electricity is right now (via UK NESO or a Home Assistant carbon entity), counts down to your annual service and radiator check, and keeps a complete diary of every action.

#### What it does
• Grid Carbon & Heating Care: Shows how clean regional electricity is right now (in grams of CO₂ per kWh—automatically via UK National Grid ESO for GB postcodes, or via any Home Assistant carbon sensor such as Electricity Maps worldwide), tracks your total heating hours toward a periodic pressure and radiator-bleed check, and counts down to your annual service.

• Decision & Activity Log: A plain chronological diary of every schedule switch, Quick Boost, Auto-Away change, Open Window pause, and alert sent.

#### When to use it
- Enter your last service date in Settings → Boiler Specs, Tariff & Watchdog so you get a gentle reminder when your yearly service is coming up.
- When your runtime reaches your radiator-check milestone (default 500 hours), check system pressure (~1–1.5 bar cold) and bleed any cold radiator tops, then tap 'Mark Boiler Pressure & Radiators Checked'.
- Scroll the Decision & Activity Log whenever you want to review what happened earlier today or last night.

#### How it works day-to-day
- Grid Carbon information is shown for awareness on gas boilers, and automatically shifts heating ONLY on heat pumps or electric tariffs (never wasting gas).
- Recent events stay stored locally in SQLite for up to 12 months while your temperature and smart-meter readings are kept with unlimited history.

> **Good to know:** Bleeding trapped air out of radiators once a winter keeps tops warm and helps your boiler or heat pump run at lower flow temperatures.

## 6. Fine-Tuning Comfort & Automation (Settings Tab)

*Configuring rooms, phones, location, open-window detection, home insulation, and tariffs.*

### Rooms, Thermostat Drivers, Bindings & Follow-Me Steering

**Level:** `Everyday` — Manage Matter, Home Assistant, MQTT, or Hybrid rooms and sensors, pick Manual Hold vs. Enforce override authority, shift individual rooms warmer/cooler, and configure Follow-Me steering.

#### What it does
• Active Thermostat Driver & Bindings: Switch between Matter-over-Thread, Home Assistant (climate.*), MQTT (Zigbee2MQTT / ESPHome / Shelly), Hybrid (mix multiple drivers in one home), or Demo Mode. Use 'Discover HA Entities' or '+ Add Binding' to link external thermostats or passive room sensors.

• Override Authority (Manual Hold vs. Enforce): 'Manual Hold' (default) respects physical wall-dial or vendor-app changes; 'Enforce' automatically re-asserts Unbound Heat's target on thermostats with stubborn built-in schedules.

• Schedule Offset (°C): Shifts an individual room warmer or cooler relative to your global schedule—for example, +1°C for a chilly bathroom or −1°C for a cooler bedroom. (Keep it at 0 for a single-room home; it does NOT recalibrate the sensor's reading.)

• Master Boiler Relay Mode: Keep on 'Independent' if your thermostats/TRVs already trigger your boiler natively. Choose 'Aggregated' if secondary TRVs need Unbound Heat to fire your main boiler relay.

• Sensor Steering Mode (Follow-Me): Choose whether heating follows only the primary thermostat, averages multiple rooms, or follows your Day Sensors by day and Night Sensors at night.

#### When to use it
- Single-room home with one thermostat? Leave Schedule Offset at 0, Master Boiler Relay on 'Independent', and Sensor Steering on 'Primary thermostat only'.
- Mixing e.g. a Matter main thermostat with Zigbee2MQTT or Home Assistant bedroom sensors? Set Active Driver to 'Hybrid' and add your external bindings.

#### How it works day-to-day
- Follow-Me automatically ignores any room sensor that goes offline or has an open window, and caps how much it boosts so the main room never overheats.
- Adding or removing a binding takes effect immediately; remember to tap 'Save All Settings' after changing driver defaults or Follow-Me options.

> **Good to know:** Schedule Offset changes what temperature a room aims for—not what temperature it reads.

### Wi-Fi Presence Phones, Sleep Lock & Geofence Shortcuts

**Level:** `Everyday` — Pick which household phones control Auto-Away, stop overnight deep-sleep false Away alarms, and optionally hook up phone shortcuts for commute warm-up.

#### What it does
• Scan Wi-Fi Devices & Add Phone: Finds devices currently on your home Wi-Fi so you can pick the phones belonging to people who live in your home.

• Away Grace Period (min): How many minutes all phones must stay disconnected before heating drops to Away (10–15 minutes is a great sweet spot).

• Overnight Sleep Lock: Keeps you marked as Home during your sleeping hours (default 23:00–07:00) so a phone putting its Wi-Fi to sleep at 3 AM never falsely puts the flat into Away mode.

• Strict MAC Binding: Leave this OFF for modern iPhones (iOS 18+) and Android phones that rotate their private Wi-Fi hardware address.

• Pre-Arrival & Geofence Webhooks (Optional): Gives you a private link you can trigger from Apple Shortcuts or Home Assistant when you head home to start warming before you arrive.

#### When to use it
- Turn ON Auto-Away and Overnight Sleep Lock, add everyone's primary phone, and leave Strict MAC Binding OFF.
- Only set up Geofence Webhooks if you want automatic commute warm-up when leaving work (otherwise the 'Heading Home' button in the app works with zero setup).

#### How it works day-to-day
- If at least ONE tracked phone is home, the house stays Home. Auto-Away only engages when EVERY tracked phone is away past the grace period.
- If you reserve your phone's IP address in your home router settings, local detection becomes even rock-solid.

> **Good to know:** Never share your Webhook Secret publicly—if you set one, your Shortcut sends it in the 'X-Webhook-Secret' header.

### Location, Currency, °C/°F Units & Open Window Detection

**Level:** `Everyday` — Set any city or postcode worldwide for local weather, pick your currency and °C/°F display, pause heating on open-window draughts, and choose how long manual dial changes last.

#### What it does
• Location, Locale & Units: Search any city or postcode worldwide via Lookup to set coordinates, IANA timezone, currency (£ / € / $ / C$ / A$ / CHF / kr or custom), and °C vs. °F display.

• Open Window Draught Detection: Watches for a sudden cold draught (a sharp drop in both temperature and moisture) and pauses heating automatically so you do not heat the street.

• Manual Hold (min): Sets how long a manual temperature change on the dial or wall thermostat stays active before returning to your normal schedule.

#### When to use it
- Always set your Location & Units during initial setup—weather, sunrise/sunset solar models, and cost labels depend on them.
- Keep Open Window Detection ON; adjust Drop Threshold slightly higher (e.g., 0.8°C) only if you ever get false pauses, or lower (e.g., 0.5°C) for faster reaction.
- Set Manual Hold to whatever feels natural—most people like 60 to 180 minutes (1 to 3 hours).

#### How it works day-to-day
- Choosing °F converts all screens, charts, notifications, and the rotary dial cleanly (1°F steps), while keeping internal thermal physics and database storage strictly in precise SI °C.
- Because Open Window checks both temperature AND air moisture (dew point), steam from a hot shower or bath will NOT falsely pause your heating—while a chilly rainy draught will.
- Once you close the window and room temperature begins climbing again, Unbound Heat automatically resumes heating early instead of waiting for the full pause timer.

> **Good to know:** If you have magnetic window contact sensors in Home Assistant, connecting the Home Assistant Bridge upgrades this to instant 0-second shutoff the moment a window opens.

### Home Thermal Profile & Smart Saving Toggles

**Level:** `Everyday` — Tell Unbound Heat a few basic facts about your home and pick which automatic comfort and money-saving helpers you want turned on.

#### What it does
Describing your home (Flat/House, Floor Area in m², Storey, Wall Construction, Top Floor, and Boiler Flow Temp) gives Unbound Heat a smart starting point from day one—before it even finishes learning from your sensors.

The five smart switches fine-tune everyday comfort and efficiency:

• Adaptive Pre-Heating & Wind Compensation: Starts warming slightly earlier on frosty or windy mornings so your room hits your target right on time.

• Facade Direct Solar Anti-Overshoot: Gently dials heating back on bright sunny afternoons so sunshine warms your room for free without overheating.

• Thermal-Inertia Anti-Overshoot (Coast-In): Stops the boiler a touch early when the room is warming rapidly so hot radiators coast smoothly right onto your target instead of overshooting.

• Optimal Stop (Coast Before Setback): Switches heating off slightly before bedtime or a scheduled drop so your home coasts down naturally using warmth already in the radiators.

• Dynamic Grid Carbon / Agile Thermal Shifting: Only for heat pumps or dynamic electricity tariffs—pre-warms slightly during cheap/green electricity windows.

#### When to use it
- Fill in your home details accurately once—especially Floor Area, Wall Construction, Top Floor, and Boiler Flow Temp (match the central-heating number shown on your boiler's front display).
- Most homes do best with Adaptive Pre-Heat, Facade Solar, Anti-Overshoot Coast-In, and Optimal Stop all turned ON.
- Leave Grid Shifting OFF if you have a gas boiler (the app safely ignores it for gas anyway).

#### How it works day-to-day
- Max Pre-Heat limits how early morning warm-up is ever allowed to start (so the boiler never fires in the middle of the night).
- Solar Trim controls how much (0.5°C–2.0°C) heating backs off during bright direct sun.

> **Good to know:** Whenever you turn the physical radiator temperature dial on your boiler, update 'Boiler Flow Temp (°C)' here too so cost estimates and efficiency advice stay spot-on.

### Heating System, Global Tariffs, Carbon & Watchdog

**Level:** `Everyday` — Tell the app what heats your home, pick a neutral or brand preset, configure your local tariff (fixed, ToU, Home Assistant dynamic price sensor, or UK Octopus), and enable safety watchdogs.

#### What it does
• Heating Source & System Preset: Pick Gas Condensing Boiler, Heat Pump, or Direct Electric—with neutral generic presets (24/30kW Combi, 18kW System, 7/12kW ASHP, Direct Electric) plus major brand presets—and whether your thermostat uses On/Off Relay or Digital Modulating control.

• Tariff Mode & Global Price Sensors: Enter your fixed fuel price and standing charge, configure a 3-Band Time-of-Use schedule, connect a Home Assistant Tariff Sensor (Nord Pool, ENTSO-E, Tibber, Amber Electric) for 24h dynamic price shifting, or select UK Octopus Tracker/Agile/Cosy.

• Grid Carbon Provider: Uses UK National Grid ESO automatically in GB, or connects any Home Assistant gCO₂/kWh entity (e.g., Electricity Maps) worldwide for heat-pump / electric low-carbon shifting.

• Boiler Fault & Offline Watchdog: Alerts you if a room keeps asking for heat without warming (e.g. lost pressure or tripped heat source) or if a thermostat drops offline.

• Gas Hob Flag & Summer TRV Valve Exercise: Separates cooking gas from heating, and gently exercises smart radiator valve pins after 30 idle summer days.

#### When to use it
- Enter your current gas/electricity tariff from your energy bill (or map your HA price sensor) so every cost and savings figure reflects your real local prices.
- Keep Boiler Fault & Offline Watchdog ON—it is one of the best peace-of-mind features in winter.
- Turn ON Summer TRV Valve Exercise if you have smart radiator valves (TRVs).

#### How it works day-to-day
- Selecting a Generic or brand Preset automatically fills in realistic minimum and maximum heating output (kW) while Unbound Heat learns your home's true response.
- UK-specific Ofgem Price Cap / Octopus tariff comparisons are automatically gated to GBP + Great Britain locations so non-UK homes never see irrelevant UK benchmarks.

> **Good to know:** Not sure what your Thermostat Wiring is? Standard 230V wall relays are 'Relay On/Off (TPI Switched Live)' unless you explicitly wired a modulating OpenTherm, EMS, or eBUS controller.

## 7. Smart Meters, Alerts & Optional Hardware (Settings Tab)

*Connecting UK smart meters, phone alerts, optional enthusiast bridges, and encrypted backups.*

### Connecting UK Smart Meters (Hildebrand Bright)

**Level:** `Optional` — Pull your real UK half-hourly gas and electricity readings through the free Hildebrand Bright app—working with almost any UK energy supplier.

#### What it does
Connects Unbound Heat directly to your free Hildebrand Bright account (the UK DCC smart-meter service) so the app sees your actual gas and electricity use every 30 minutes.

With 'Auto-calibrate Boiler Output' ticked, Unbound Heat uses your real gas readings to fine-tune its cost estimates automatically.

#### When to use it
- Great for any UK home with a working SMETS2 (or DCC-enrolled SMETS1) smart meter.
- First download the free 'Bright' app by Hildebrand on your phone, verify your meters there, and then enter the same Bright email and password here.

#### How it works day-to-day
- Tap 'Save Smart Meter & Sync Now'—your Gas and Electricity Resource IDs are discovered automatically, so you can leave those boxes blank.
- Your Bright login stays strictly inside your own local database and is hidden (redacted) from the screen once saved.

> **Good to know:** You do not need to buy any extra hardware for Bright—it works over the internet with your existing smart meter for free.

### Push Notifications & Choosing Your Alerts

**Level:** `Optional` — Get helpful alerts on your phone if your boiler has a problem, a window is left open, frost protection kicks in, or you want a weekly summary.

#### What it does
Sends alerts directly to your phone using your choice of free service: ntfy.sh (easiest—just install the ntfy app and pick a private topic name), Telegram Bot, or Discord / Webhook.

Checkboxes let you choose exactly which events you care about: Boiler fault, Frost guard, Open window, Condensation risk, Offline/Battery, Home/Away, Weekly digest, Pre-arrival, and Maintenance.

#### When to use it
- Recommended for everyone: enable at least Boiler fault, Frost guard, Offline/Battery, Maintenance, and Weekly digest so you only hear from the app when it genuinely matters.
- Leave Home/Away and Open window unchecked if you prefer fewer everyday pings.

#### How it works day-to-day
- Tap 'Save & Test Alert' to verify your phone receives alerts right away.
- Built-in cooldowns stop Unbound Heat from spamming your phone repeatedly about the same event.

> **Good to know:** ntfy.sh takes about 60 seconds to set up: pick a long random topic name (like 'https://ntfy.sh/flat-heat-9x4k2m') so nobody else can guess it, and subscribe to that same topic in the ntfy phone app.

### Optional Hardware, 5-Protocol Boiler Bus & Global Meter Bridges

**Level:** `Advanced Hardware` — Completely optional local bridges—connect a 5-protocol boiler/heat-pump bus, global Home Assistant or MQTT smart meters (P1/DSMR, Shelly EM, Emporia), Solar PV, or Home Assistant window sensors.

#### What it does
Everything in this section is 100% optional. Enable only what matches your local home gear:

• Local MQTT 3.1.1 Broker: Zero-dependency broker connection for MQTT thermostats, boiler buses, local meters, or Solar PV inverters.

• Direct Boiler / Heat-Pump Bus (5 Protocols): Connects locally to EMS-ESP (Bosch/Worcester/Buderus), OpenTherm (OTGW/OpenTherm-ESP), eBUSd (Vaillant/Saunier Duval/Glow-worm), Home Assistant Heat Source entities (incl. live Heat-Pump COP), or Generic JSON HTTP/MQTT gateways—powering Live Telemetry cards, 0-hour-lag Space Heating & Hot Water energy accounting, burner-synced dials, and optional opt-in condensing/weather-compensated flow control.

• Home Assistant Energy & Generic MQTT Smart Meters: Pull cumulative gas (kWh/Wh/m³ with editable calorific conversion factor) and electricity readings locally from HA Energy entities, EU P1/DSMR dongles, Shelly EM, Emporia, Tibber Pulse, or CT clamps—plus UK Glow CAD 10s MQTT.

• Octopus Account Sync & Solar PV Excess Export Dump: Automatically imports UK Octopus rates, or stores free surplus Solar PV power as extra warmth on heat-pump / electric homes.

• Home Assistant Bridge: Connects to Home Assistant for instant 0-second window-sensor shutoff, HA person presence, climate.* thermostats, and energy/tariff/carbon entities.

#### When to use it
- Skip completely if you only want thermostat control—Unbound Heat already works great without any bridges.
- Enable only the specific bridge(s) matching hardware you run on your local network.

#### How it works day-to-day
- Safety first: flow-temperature control is strictly opt-in (read-only telemetry by default). If any Boiler/Heat-Pump Bus loses telemetry or its physical bus disconnects, Unbound Heat immediately hands control back to your heat source's built-in dial/curve, raises a Watchdog alert banner, and sends a push notification.
- For security, all local bridges only talk to devices on your own home network (private LAN / localhost / HA Supervisor) by default.

> **Good to know:** Remember to tap 'Save All Settings' after enabling or editing any bridge.

### Backups, Migration, Appearance & Installing as an App

**Level:** `Everyday` — Safely save a copy of all your schedules, learned home history, and settings—switch themes—or install Unbound Heat onto your phone's home screen.

#### What it does
• Export Redacted Backup: Saves all your schedules, settings, and history WITHOUT passwords or tokens (safe for sharing or checking).

• Export Encrypted (Secrets): Saves EVERYTHING—including passwords, smart-meter logins, and webhook tokens—locked with a passphrase you choose. Ideal for moving to a new Raspberry Pi or server.

• Import Backup: Restores a saved backup cleanly.

• Diagnostics: Downloads a privacy-safe technical health snapshot if you ever need troubleshooting help.

• Appearance & Install as Standalone App: Choose System, Light, or Dark theme, and install Unbound Heat on your phone so it opens full-screen without a browser address bar.

#### When to use it
- Take an Encrypted Backup before moving Unbound Heat to a new computer or Raspberry Pi, or once every few months for peace of mind.
- Use 'Install Unbound Heat App' on your phone for the cleanest everyday experience.

#### How it works day-to-day
- Restoring an encrypted backup asks for the exact passphrase you used when creating it—keep that passphrase somewhere safe (like a password manager), because Unbound Heat cannot recover a lost passphrase.

> **Good to know:** On iPhone/iPad Safari, tap the Share button and choose 'Add to Home Screen' to install as a full-screen app.

## 8. Common Scenarios, Troubleshooting & Glossary

*Quick answers to everyday questions and plain-English translations of technical labels.*

### Everyday Cheat Sheet: What Should I Tap?

**Level:** `Everyday` — Quick recipes for the six most common everyday situations—so you always know the fastest button to tap.

#### What it does
• Feeling chilly right now? Tap a Quick Boost chip ('30 min' or '+1.0°') on the Control tab.

• Room says 20°C but feels cool after a cold night? Switch to Thermal Lab → Insights and turn on 'Operative Cold-Wall Comfort Boost (+0.5°C)'.

• Working from home today or tomorrow? Toggle 'WFH Schedule' for today (resets at midnight) or set 'Tomorrow Override → WFH schedule'.

• Going away on holiday? Tap 'Holiday' in Operating Mode and enter your return date and time so the flat is warm when you walk back in.

• Friends or pets staying while you are out? Switch Wi-Fi Presence to 'Force Home' so Auto-Away does not turn heating off on them.

• Want lower gas bills without sacrificing comfort? Open Insights → Optimal Settings Advisor and the 30-Day What-If Savings Coach.

#### When to use it
- Bookmark this page mentally whenever you want the quickest way to handle an unusual day without rewriting your permanent schedule.

#### How it works day-to-day
- All temporary actions (Quick Boost, Manual Hold, WFH today, Tomorrow Override, Timed Eco/Off, and Holiday Return) clean up automatically so your home always returns to normal on its own.

> **Good to know:** Whenever you want to cancel any boost, hold, or temporary change right away, just tap 'Resume Auto' under the dial.

### Troubleshooting & Frequently Asked Questions

**Level:** `Safety` — Plain answers to the most common surprises: unexpected heating, 3 AM Away glitches, smart-meter delays, and internet outages.

#### What it does
• Why is my heating on (or off) right now? Tap the 'Why?' button under the dial—it lists the exact active rule (for example: Adaptive Pre-Heat starting early, Optimal Stop coasting into bedtime, Open Window pause, or Auto-Away).

• My phone was marked 'Away' while I was asleep at 3 AM! Turn ON 'Overnight Sleep Lock' and turn OFF 'Strict MAC Binding' under Settings → Wi-Fi Presence Phones.

• Why isn't my Smart Meter showing the gas I used 10 minutes ago? The UK national smart-meter network (DCC / Bright) publishes half-hourly readings with a normal 30 to 60 minute delay. Wait an hour or tap 'Sync Now'.

• What happens if my broadband internet goes down? Your heating keeps working normally! Thermostat control, schedules, Quick Boost, Auto-Away, and Frost Protection all run 100% locally inside your home. Only outdoor weather forecasts and Bright smart-meter sync pause until broadband returns.

• My thermostat's own app keeps changing my temperature back! In the tado° app, open Settings → Rooms & Devices → [Your Room] → Manual control on tado° device and set it to 'Until ended by user'.

#### When to use it
- Check these quick fixes whenever something behaves unexpectedly before digging into advanced settings.

#### How it works day-to-day
- If your thermostat ever loses connection to the local bridge, an orange banner appears at the top of the app and Unbound Heat reconnects automatically as soon as the link is back.
- The Boiler Fault Watchdog will warn you automatically if heating is calling for warmth for too long without room temperature rising.

> **Good to know:** Need to inspect recent history? Open Insights → Decision & Activity Log, or download a privacy-safe Diagnostics report in Settings → Data Backup & Migration.

### Plain-English Glossary of Heating Terms

**Level:** `Everyday` — Quick, everyday translations for every technical word or label you might spot in the app or on your boiler.

#### What it does
If you switch into Thermal Lab or read your boiler manual, you might see words like 'Condensing', 'Flow Temp', 'eMPC', 'VTT', 'HTC W/K', or 'Operative Temp'.

The glossary cards below translate every single one into plain everyday English—and in Thermal Lab mode, show the exact formulas and standards behind them.

#### When to use it
- Use this glossary anytime a label in Thermal Lab or on your boiler catches your eye.

#### How it works day-to-day
- Switch the toggle at the top of this User Guide between 'Plain English' and 'Thermal Lab' to compare the simple explanation against the engineering definition.

> **Good to know:** You never need to memorise any of these terms to get the best out of Unbound Heat—Everyday Mode handles everything in plain language.

---

## Plain-English Glossary

| Term | Meaning |
| :--- | :--- |
| **Boiler Flow Temperature** | How hot the water leaving your boiler is when it travels to your radiators. Turning this dial slightly down (often to 50–58°C) helps modern boilers capture extra heat from exhaust steam and cut gas bills. |
| **Condensing Efficiency** | Modern gas boilers squeeze bonus heat out of hot exhaust vapour—but only when the water coming back from your radiators is cool enough (below about 54°C). Lower radiator water temperatures keep your boiler in this money-saving sweet spot. |
| **Operative Temperature** | What a room actually feels like to your skin, combining both the air temperature and how warm or cold the surrounding walls feel. |
| **Smart Heating Planner (eMPC)** | An optional automatic planner that looks 24 hours ahead at the weather, your schedule, and energy prices to warm your home smoothly and cheaply—instead of reacting only at the last minute. |
| **Mould Risk Score (VTT Index)** | A 0-to-6 safety score estimating whether moisture has stayed high on your coldest outside wall corner long enough for mould to start growing. Brief steam from a shower will not trigger false alarms. |
| **Heat Loss Rate (HTC / W/K)** | How quickly warmth escapes from your home on a chilly day. A lower number means better insulation and slower cooling when the heating switches off. |
| **Modulating vs. On/Off Boiler Control** | An On/Off thermostat switches the boiler full-on or full-off like a light switch. A Modulating bridge (like EMS-ESP or OpenTherm) acts like a dimmer switch, gently dialling radiator water temperature up or down to match the weather. |
| **TRV (Smart Radiator Valve)** | A smart control knob fitted to an individual radiator so each room can hold its own temperature without overheating the rest of the home. |
| **Matter over Thread** | A modern, local wireless smart-home language. It lets Unbound Heat talk directly to your thermostat over your own home network—no cloud servers, no subscriptions, and it keeps working even if your internet drops. |
