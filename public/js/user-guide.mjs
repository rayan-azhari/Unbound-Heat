/**
 * Unbound Heat v4.0.0 — Dual-Edition User Manual & Help Engine
 *
 * Single source of truth for:
 *  1. Plain-English Everyday Homeowner Manual (zero unexplained jargon or equations)
 *  2. Thermal Lab Technical Reference (physics, control theory, equations, exact thresholds & code refs)
 *  3. Complete 36-topic `data-help` deep-link mapping
 *  4. Tokenised search across everyday terms and technical labels
 *  5. Synchronized Markdown generation for docs/USER_GUIDE.md & docs/THERMAL_LAB_GUIDE.md
 */

const srcMod = (name) => `src/${name}.mjs`;

export const GUIDE_CATEGORIES = [
  { id: "all", label: "All" },
  { id: "start", label: "Start Here" },
  { id: "control", label: "Control" },
  { id: "schedule", label: "Schedule" },
  { id: "insights", label: "Insights" },
  { id: "settings", label: "Settings" },
  { id: "faq", label: "Scenarios & FAQ" },
];

export const PRIORITY_LADDER = [
  {
    rank: 1,
    name: "Frost Protection (Always On)",
    labName: "Priority 0 · frost_guard Floor",
    everyday: "Even when heating is Off, on Holiday, or a window is open, Unbound Heat will never let your home drop dangerously close to freezing.",
    lab: "Unconditional safety wrapper (finalizeWithFrostFloor) applied after every decision branch including system_off, open_window, and empc_active.",
  },
  {
    rank: 2,
    name: "System Off or Holiday Mode",
    labName: "Priority 1–2 · system_off & holiday_away",
    everyday: "Turns heating off completely or holds your low Holiday temperature until your scheduled return pre-heating begins.",
    lab: "Sets desiredMode='off' (with frost guard) or holds holidayC; auto-switches to return pre-heat ahead of holidayReturnAt using learned heat-up rate.",
  },
  {
    rank: 3,
    name: "Open Window Pause",
    labName: "Priority 3 · open_window",
    everyday: "Pauses heating for a short spell when a sudden cold draught (or a connected window sensor) shows a window is open, then resumes early once the room warms back up.",
    lab: "Triggered by 0s HA binary contact sensor or dual dT/dt + dew-point drop filter (ignoring hot shower steam); auto-releases early on sustained indoor rise.",
  },
  {
    rank: 4,
    name: "Everyone Away (Auto-Away)",
    labName: "Priority 4 · presence_away",
    everyday: "Drops to your Away temperature once every tracked phone has left the Wi-Fi for longer than your grace period—unless you tap 'Heading Home'.",
    lab: "Local ARP/NDP + mDNS + TCP/62078 phone tracker (OR-fused with HA person.* when bridged), guarded by Overnight Sleep Lock and pre-arrival webhook override.",
  },
  {
    rank: 5,
    name: "Manual Changes & Quick Boost",
    labName: "Priority 5–6 · manual_override & quick_boost",
    everyday: "When you turn the dial, adjust the wall thermostat, or tap a Quick Boost chip, your choice stays in charge until the timer finishes or you tap 'Resume Auto'.",
    lab: "Persisted in SQLite across restarts; wall-dial changes are echo-filtered from local Matter writes; Quick Boost auto-cancels on Auto-Away.",
  },
  {
    rank: 6,
    name: "Eco Mode",
    labName: "Priority 7 · eco_mode",
    everyday: "Holds your gentler Eco temperature (either indefinitely or for the timer you picked) before automatically returning to Auto.",
    lab: "Holds ecoC; supports timed duration (1h–6h, next block, or custom home-timezone datetime) and convex maxU/noPreheat constraints in 24h forecast.",
  },
  {
    rank: 7,
    name: "Your 24-Hour Schedule (or Smart Planner)",
    labName: "Priority 8–9 · schedule / empc_active + Modifiers",
    everyday: "Follows your Weekday, Weekend, or WFH timetable—with gentle weather pre-heating, sunlight trimming, anti-overshoot coasting, or Active Smart Planning when enabled.",
    lab: "Evaluates active timetable + Adaptive Pre-Heat, Optimal Stop, Facade Solar Trim, Grid Shift, Operative Cold-Wall Boost (+0.5°C), Coast-In, Solar PV Dump, eMPC (if promoted), and bounded Follow-Me (±3.0°C).",
  },
];

export const QUICK_SCENARIOS = [
  {
    situation: "I feel chilly right now",
    action: "Tap a Quick Boost chip on the Control tab (like '30 min' or '+1.0°'), or nudge the dial up with '+'. Heating returns to normal automatically afterward.",
    articleId: "quick-boost",
  },
  {
    situation: "The screen says 20°C, but the room still feels chilly",
    action: "After a cold snap or night setback, walls warm up slower than room air. Turn on 'Operative Cold-Wall Comfort Boost' on the Insights tab (in Thermal Lab) to gently add +0.5°C while the walls catch up.",
    articleId: "thermal-twin-and-cold-wall",
  },
  {
    situation: "I'm working from home today (or tomorrow)",
    action: "Flip 'WFH Schedule' on the Control tab for today (it resets at midnight), or choose 'WFH schedule' under 'Tomorrow Override' so tomorrow morning starts warm automatically.",
    articleId: "operating-modes",
  },
  {
    situation: "I'm going away for a few days",
    action: "Tap 'Holiday' in Operating Mode and enter your return date and time. Unbound Heat keeps the flat frost-safe while you are away and warms it up just in time for your arrival.",
    articleId: "operating-modes",
  },
  {
    situation: "I want to cut heating bills without feeling cold",
    action: "Check 'Optimal Settings Advisor' and the '30-Day What-If Savings Coach' on the Insights tab—they test cheaper settings against your real home history before you change anything.",
    articleId: "optimal-settings-advisor",
  },
  {
    situation: "I'm not sure why the boiler is on (or off) right now",
    action: "Tap the small 'Why?' button directly beneath the thermostat dial to see the exact step-by-step reason in plain view.",
    articleId: "priority-order",
  },
];

export const PLAIN_GLOSSARY = [
  {
    term: "Boiler Flow Temperature",
    plain: "How hot the water leaving your boiler is when it travels to your radiators. Turning this dial slightly down (often to 50–58°C) helps modern boilers capture extra heat from exhaust steam and cut gas bills.",
    lab: "Central heating supply temperature T_flow (°C). Governs radiator mean water temperature ΔT_w via BS EN 442 (Φ ∝ ΔT_w^1.3) and return temperature T_ret = T_flow − ΔT_drop.",
  },
  {
    term: "Condensing Efficiency",
    plain: "Modern gas boilers squeeze bonus heat out of hot exhaust vapour—but only when the water coming back from your radiators is cool enough (below about 54°C). Lower radiator water temperatures keep your boiler in this money-saving sweet spot.",
    lab: "Gross Calorific Value (HHV) condensing curve calibrated to Nesta / Salford Energy House (2022): ~84% non-condensing at 70°C flow vs. ~91% at 58°C flow (T_ret ≈ 44°C < 54°C flue dew point).",
  },
  {
    term: "Operative Temperature",
    plain: "What a room actually feels like to your skin, combining both the air temperature and how warm or cold the surrounding walls feel.",
    lab: "T_op = 0.5·T_air + 0.5·MRT, where MRT = (1 − vf)·T_air + vf·T_wall,planar with exterior view factor vf = 0.35.",
  },
  {
    term: "Smart Heating Planner (eMPC)",
    plain: "An optional automatic planner that looks 24 hours ahead at the weather, your schedule, and energy prices to warm your home smoothly and cheaply—instead of reacting only at the last minute.",
    lab: "Receding-horizon Economic Model Predictive Control (12–24h): analytical adjoint backpropagation + Barzilai-Borwein Spectral Projected Gradient (SPG) over the learned 2R2C discrete state-space model.",
  },
  {
    term: "Mould Risk Score (VTT Index)",
    plain: "A 0-to-6 safety score estimating whether moisture has stayed high on your coldest outside wall corner long enough for mould to start growing. Brief steam from a shower will not trigger false alarms.",
    lab: "Ojanen et al. (2010) / ASHRAE 160 two-stage VTT Mould Growth Index M(t) ∈ [0, 6] driven by dynamic cold-corner surface temperature T_surf(t), RH_crit(T_surf), and a 6.0h dry-period decay delay.",
  },
  {
    term: "Heat Loss Rate (HTC / W/K)",
    plain: "How quickly warmth escapes from your home on a chilly day. A lower number means better insulation and slower cooling when the heating switches off.",
    lab: "Whole-home Heat Transfer Coefficient H_loss (Watts per Kelvin of indoor–outdoor ΔT). Estimated independently via 2R2C EKF-MLE (calm HTC ± 95% CI), 7-stage gas calibration, and raw all-weather metered degree-hours.",
  },
  {
    term: "Modulating vs. On/Off Boiler Control",
    plain: "An On/Off thermostat switches the boiler full-on or full-off like a light switch. A Modulating bridge (like EMS-ESP or OpenTherm) acts like a dimmer switch, gently dialling radiator water temperature up or down to match the weather.",
    lab: "relay_tpi (230V switched-live TPI duty cycling) vs. modulating digital bus (EMS-ESP / OpenTherm Inverse-EN442 flow setpoint control with active stale-telemetry fail-safe).",
  },
  {
    term: "TRV (Smart Radiator Valve)",
    plain: "A smart control knob fitted to an individual radiator so each room can hold its own temperature without overheating the rest of the home.",
    lab: "Matter-over-Thread Thermostatic Radiator Valve reporting local temperature, heating setpoint, and piHeatingDemand; supports independent or aggregated master boiler relay firing.",
  },
  {
    term: "Matter over Thread",
    plain: "A modern, local wireless smart-home language. It lets Unbound Heat talk directly to your thermostat over your own home network—no cloud servers, no subscriptions, and it keeps working even if your internet drops.",
    lab: "Matter 1.3 IPv6/UDP (port 5540) mesh bridged locally via python-matter-server on loopback ws://127.0.0.1:5580/ws through your Thread Border Router.",
  },
];

export const GUIDE_CHAPTERS = [
  {
    id: "getting-started",
    category: "start",
    title: "1. Getting Started & The Basics",
    subtitle: "How to find your way around, pair your thermostat, and understand which rule wins.",
    articles: [
      {
        id: "getting-started",
        category: "start",
        badge: "Everyday",
        title: "Welcome: Everyday Mode, Thermal Lab & Display Options",
        labTitle: "UI Architecture: Everyday vs. Thermal Lab, Kiosk Mode & Offline PWA",
        keywords: ["everyday", "thermal lab", "dark mode", "light mode", "kiosk", "tablet", "header", "install", "basics", "start"],
        summary: "Keep things calm with Everyday Mode, switch to Thermal Lab when you want deep numbers, or turn a tablet into a wall thermostat.",
        whatItDoes: [
          "Unbound Heat is organised into four simple tabs at the bottom of your screen: Control (adjust heating right now), Insights (grouped into sticky Plan & Climate, Energy & Savings, Boiler & System, and All sub-views), Schedule (your daily timetable), and Settings (one-time setup with a live search filter at the top).",
          "In the top bar, the Everyday / Thermal Lab pill lets you choose how much detail you want to see. Everyday Mode hides technical graphs and keeps only clear, calm summaries. Thermal Lab reveals extra engineering charts (including Home Energy Signature and the eMPC Scorecard), wall-temperature readouts, and advanced tuning controls.",
          "Next to it are quick buttons for the User Guide (?), Wall-Tablet Kiosk Mode (⊞), Light/Dark theme (◐), and your Home / Away badge."
        ],
        whenToUse: [
          "Stay in Everyday Mode for normal day-to-day living—everything you need to stay warm and save money is right there.",
          "Tap 'Everyday' to switch to Thermal Lab whenever you are curious about boiler efficiency, cold-wall comfort, or smart planning details.",
          "Use Wall-Tablet Kiosk Mode (⊞) if you mount an iPad or Android tablet on the wall—it shows a clean two-column layout and dims automatically overnight (11 PM to 6 AM)."
        ],
        howItBehaves: [
          "Your Everyday / Thermal Lab choice and theme preference are saved separately on each phone, tablet, or laptop you use.",
          "Switching between Everyday Mode and Thermal Lab never changes your heating settings or schedules—it only changes what is shown on screen.",
          "Unbound Heat runs 100% locally inside your home, so tapping buttons works instantly even if your broadband goes down."
        ],
        tip: "Install Unbound Heat on your phone's home screen (via Settings → Install as Standalone App) so it opens full-screen like a native app.",
        lab: {
          summary: "Zero-build vanilla ES-module PWA with body.ui-everyday / body.ui-lab class gating, landscape Kiosk mode (?kiosk=1), and stale-while-revalidate offline Service Worker.",
          mechanism: [
            "UI experience state is resolved from URL query parameters (?mode=lab|everyday, ?kiosk=1|0) falling back to localStorage via public/js/kiosk.mjs.",
            "Kiosk mode activates a 2-column grid at viewport width >= 900px and applies .kiosk-night-dim between 23:00 and 06:00 in your configured home timezone (getHomeTz()).",
            "Static assets and all public/js/*.mjs modules are precached in public/sw.js with a 1500ms network timeout to avoid blank screens on Wi-Fi handoffs."
          ],
          thresholds: [
            "Kiosk 2-column breakpoint: >= 900px viewport width; overnight auto-dim window: 23:00–06:00.",
            "SSE live state stream caps at 32 global clients (6 per IP) with 256 KB backpressure guard."
          ],
          sourceFiles: ["public/js/kiosk.mjs", "public/sw.js", "src/server.mjs"]
        },
        related: ["first-time-setup", "priority-order", "settings-backup-and-app"]
      },
      {
        id: "first-time-setup",
        category: "start",
        badge: "Everyday",
        title: "4-Step Setup Wizard, Drivers & Demo Mode",
        labTitle: "Universal ThermostatHub Onboarding, HA Auto-Discovery & Opt-In Demo Simulator",
        keywords: ["pair", "setup", "wizard", "matter", "code", "qr", "tado", "home assistant", "mqtt", "zigbee2mqtt", "esphome", "shelly", "demo", "simulator", "until ended by user", "connect", "first time"],
        summary: "Connect any thermostat locally in four quick steps—Home Assistant, Matter-over-Thread, MQTT (Zigbee2MQTT / ESPHome / Shelly), or try Demo Mode with zero hardware.",
        whatItDoes: [
          "When no thermostat is configured yet (or anytime you tap 'Launch 4-Step Setup Wizard' in Settings), Unbound Heat walks you through 4 quick steps:",
          "• Step 1 — Connect Thermostat(s): Pick Home Assistant (auto-selected with 1-click entity discovery inside the HA Add-on), Matter-over-Thread (QR or 11/21-digit code), MQTT (Zigbee2MQTT, ESPHome, Shelly, generic JSON), or Try Demo Mode.",
          "• Step 2 — Heating System & Home: Choose Gas Boiler, Heat Pump, or Direct Electric plus a generic auto-learn or brand preset, floor area, and wall type.",
          "• Step 3 — Optional Live Bridges (1-Tap Skip): Optionally link a 5-protocol Boiler/Heat-Pump Bus (read-only telemetry by default) or Smart Meter (HA Energy, Generic MQTT, UK Bright).",
          "• Step 4 — Location, Units & Tariff: Search any city or postcode worldwide to auto-suggest timezone, currency (£/€/$/CHF/kr), °C/°F display, and tariff type."
        ],
        whenToUse: [
          "Use the 4-Step Setup Wizard right after installing Unbound Heat, or reopen it anytime from Settings → Rooms & Thermostats.",
          "Want to explore the app before wiring hardware? Pick 'Try Demo Mode' in Step 1—a persistent top banner lets you wipe all simulated telemetry and switch to real hardware in one tap."
        ],
        howItBehaves: [
          "Matter pairing usually takes 20 to 40 seconds over local IPv6/Thread. Home Assistant and MQTT bindings connect immediately once saved.",
          "If your thermostat has its own built-in vendor schedule (such as tado° X, Ecobee, Nest, or Honeywell), either disable it in the vendor app (on tado°, select 'Until ended by user') or set that room's Override Authority to 'Enforce' so Unbound Heat stays in charge."
        ],
        tip: "Never delete a Matter thermostat from its vendor app before pairing—use its built-in Matter commissioning mode to generate a fresh pairing code while keeping your bridge working.",
        lab: {
          summary: "Composite ThermostatHub multiplexing Matter, Home Assistant climate.*, MQTT (Zigbee2MQTT/ESPHome/Shelly/generic JSON), Hybrid, and SimulatedThermostatDriver behind stable integer nodeIds.",
          mechanism: [
            "GET /api/bridges/ha/entities discovers sanitized climate.* and sensor.* entities via SUPERVISOR_TOKEN (in HA Add-on mode) or local LLAT; POST /api/thermostat/bindings persists stable integer nodeId bindings with per-device controlStyle, setpointStepC (0.1/0.5/1.0°C), and manual_hold vs enforce override authority.",
            "Matter-over-Thread commissioning runs over loopback ws://127.0.0.1:5580/ws (optional via Docker --profile matter and HA Add-on thermostat_driver: 'auto') supporting 11/21-digit and MT:... QR payloads.",
            "Opt-in Demo Mode runs an in-memory 2R2C room simulator (src/simulated-thermostat-driver.mjs, flagged demoMode: true). POST /api/setup/exit-demo atomically wipes simulated telemetry tables (readings, thermal_samples, boiler_telemetry, ekf_state, mpc_shadow_runs, fdd_incidents, heating_totals) and resets learned priors while preserving user schedules and location."
          ],
          thresholds: [
            "Shared 15s write-echo window separates Unbound Heat writes from physical/external changes; enforce mode rate-limits re-assertions (30s cooldown) to prevent write loops."
          ],
          sourceFiles: ["src/thermostat-hub.mjs", "src/ha-climate-driver.mjs", "src/mqtt-climate-driver.mjs", "src/simulated-thermostat-driver.mjs", "src/matter-client.mjs", "public/js/qr-scanner.mjs"]
        },
        related: ["settings-rooms-follow-me", "dial-and-manual-hold"]
      },
      {
        id: "priority-order",
        category: "start",
        badge: "Safety",
        title: "Which Rule Wins? (And the 'Why?' Button)",
        labTitle: "Deterministic Priority Stack (P0–P9) & Decision Audit Trail",
        keywords: ["why", "priority", "order", "frost", "guard", "override", "rule", "wins", "heating on", "heating off"],
        summary: "Unbound Heat always follows a clear safety-first order—and tapping 'Why?' under the dial explains the exact reason at any moment.",
        whatItDoes: [
          "Because several smart features can be turned on at once (like schedules, Auto-Away, Open Window, Quick Boost, and Frost Protection), Unbound Heat uses a strict, predictable priority order so rules never clash.",
          "Safety always comes first (Frost Protection), followed by Off/Holiday, Open Window, Away, your Manual changes/Boost, Eco mode, and finally your daily Schedule.",
          "Whenever you wonder why the thermostat chose a specific target temperature, tap the 'Why?' button right below the main dial for a plain breakdown of the active decision."
        ],
        whenToUse: [
          "Tap 'Why?' anytime the target temperature surprises you—for example, if pre-heating started early before a cold morning, or if Auto-Away lowered the target.",
          "Check the priority order whenever you want to know whether a Boost or Eco mode will override your normal schedule."
        ],
        howItBehaves: [
          "Frost Protection never turns off, even in Off or Holiday mode, protecting your pipes in freezing weather.",
          "If everyone leaves home while a Quick Boost is running, Auto-Away automatically cancels the Boost so you do not heat an empty home.",
          "You can always take instant control by turning the dial or tapping 'Resume Auto' to hand control back to your schedule."
        ],
        tip: "Nothing is hidden or mysterious: every single automatic decision is also recorded in Insights → Decision & Activity Log.",
        lab: {
          summary: "Deterministic priority evaluator in HeatingAutomationEngine.computeDecision() wrapped unconditionally by Priority 0 frost_guard and actuator min-on/min-off dwell guards.",
          mechanism: [
            "Evaluates in strict order: P0 frost_guard floor (final wrapper) ← P1 system_off ← P2 holiday_away / return pre-heat ← P3 open_window ← P4 presence_away (unless pre-arrival active) ← P5 manual_override ← P6 quick_boost ← P7 eco_mode ← P8/P9 schedule + modifiers (Adaptive Pre-Heat, Optimal Stop, Facade Solar Trim, Grid Shift, Operative Boost, Coast-In, Solar PV Dump, eMPC active, Follow-Me).",
            "Each step appends a structured explainSteps record surfaced directly in the 'Why?' modal.",
            "Boiler protection dwell guard prevents rapid relay chatter; empc_active automatically reverts to priority_rules if EKF innovation |z| >= 4.0 or solver fails."
          ],
          thresholds: [
            "Priority 0 frost_guard floor clamps final desiredTargetC >= frostGuardC across all branches.",
            "Follow-Me compensation bounded to ±3.0°C with primary-room overheat guard and stall shedder."
          ],
          sourceFiles: ["src/automation.mjs"]
        },
        related: ["dial-and-manual-hold", "operating-modes", "troubleshooting"]
      }
    ]
  },
  {
    id: "everyday-control",
    category: "control",
    title: "2. Everyday Control (Control Tab)",
    subtitle: "Adjusting temperature right now, quick warm-up boosts, operating modes, and Home/Away status.",
    articles: [
      {
        id: "dial-and-manual-hold",
        category: "control",
        badge: "Everyday",
        title: "The Thermostat Dial, Manual Hold & Resume Auto",
        labTitle: "Rotary Dial Control, Echo Filtering & Manual Hold State Machine",
        keywords: ["dial", "temperature", "target", "manual", "hold", "resume", "auto", "plus", "minus", "wall"],
        summary: "Drag the ring or tap − / + to set a temporary temperature. It holds for your chosen hold time, then hands back to your schedule automatically.",
        whatItDoes: [
          "The large circular dial shows your current room temperature in the centre and your target temperature just underneath it. The small dot on the ring marks where the room is right now; the glowing handle shows where heating is aiming.",
          "Drag or tap anywhere around the ring—or use the − and + buttons—to change the target in 0.5°C steps."
        ],
        whenToUse: [
          "Use the dial whenever you want a slightly warmer or cooler room right now without editing your permanent timetable.",
          "Tap 'Resume Auto' below the dial whenever you want to cancel your manual change early and go right back to your normal schedule."
        ],
        howItBehaves: [
          "Any manual change (whether made on this dial, on your physical wall thermostat, or in your thermostat's own app) stays active for your configured Manual Hold duration (default 2 hours) so your schedule does not immediately overwrite you.",
          "Once the hold timer runs out, Unbound Heat smoothly returns to your schedule.",
          "You can adjust how long Manual Hold lasts under Settings → Open Window & Manual Hold."
        ],
        tip: "You can also control the dial with keyboard arrow keys when viewing on a laptop or desktop.",
        lab: {
          summary: "270° SVG rotary slider with 0.5°C quantization, inner dead-radius tap filter, monotonic request guard, and Matter write-echo discrimination.",
          mechanism: [
            "Dial angle maps [135°, 405°] linearly to [5.0°C, 30.0°C] snapped to 0.5°C increments; taps inside the inner readout radius are ignored to prevent accidental setpoint jumps.",
            "createDialRequestGuard() discards stale out-of-order HTTP responses during rapid drags.",
            "External setpoint changes on the physical wall sensor trigger manualOverride persisted in SQLite for manualHoldMinutes without fighting the schedule."
          ],
          thresholds: [
            "Setpoint quantization: 0.5°C; valid range: 5.0°C–30.0°C; configurable manualHoldMinutes: 15–480 min."
          ],
          sourceFiles: ["public/js/dial.mjs", "src/automation.mjs", "src/matter-client.mjs"]
        },
        related: ["quick-boost", "priority-order", "settings-location-window"]
      },
      {
        id: "quick-boost",
        category: "control",
        badge: "Everyday",
        title: "Quick Boost (Smart Timed Warm-Up)",
        labTitle: "Hybrid Physics-Adaptive Quick Boost Presets",
        keywords: ["boost", "quick", "warm up", "30 min", "1 hour", "chilly", "cold", "temporary"],
        summary: "One tap to warm the room up quickly—showing realistic expectations of how warm it will get or how long it will actually take.",
        whatItDoes: [
          "Quick Boost gives you four smart one-tap buttons right below the dial:",
          "• The left two buttons ('30 min' and '1 hour') run the heating for a set time and tell you realistically how many degrees warmer the room is expected to get based on today's weather.",
          "• The right two buttons ('+1.0°' and a cosy target like '22.0°') aim for a specific temperature and automatically calculate how many minutes your heating needs to reach it and hold it briefly."
        ],
        whenToUse: [
          "Use '30 min' or '1 hour' when you just want to take the chill off the room for a short while.",
          "Use '+1.0°' or the target button when you want the room to definitely reach a comfortable temperature—even on a freezing windy evening when warm-up takes longer."
        ],
        howItBehaves: [
          "Tap any boost button to start it; tap 'Resume Auto' under the dial anytime to cancel it early.",
          "Boost timers are safely remembered even if the server restarts, and they cancel automatically if everyone leaves the house (Auto-Away)."
        ],
        tip: "Unlike dumb fixed-time boost buttons, the predicted °C gain and minutes adapt automatically as Unbound Heat learns how fast your home heats up.",
        lab: {
          summary: "Physics-adaptive boost generator combining learned heatUpRateCPerHr, outdoor ΔT derating, wind infiltration factor, and cold-loop ramp lag.",
          mechanism: [
            "buildAdaptiveBoostPresets() computes realistic ΔT gain for fixed-duration chips (30m, 60m) and realistic ETA + brief hold duration for target chips (+1.0°C and cozy setpoint always strictly above indoorC).",
            "Active boost state (targetC, expiresAt) is persisted in SQLite state table and cleared automatically on Auto-Away transition."
          ],
          thresholds: [
            "Cold-loop dead-time & outdoor-temperature scaling adjust effective rise rate; target boost ensures targetC >= roundHalf(indoorC + 0.5)."
          ],
          sourceFiles: ["public/js/status-adapter.mjs", "src/automation.mjs"]
        },
        related: ["dial-and-manual-hold", "learned-physics-and-flow-sim"]
      },
      {
        id: "operating-modes",
        category: "control",
        badge: "Everyday",
        title: "Operating Modes, Timed Eco/Off, Holiday & WFH",
        labTitle: "Operating Mode Controller, Timed Auto-Resume & Calendar Overrides",
        keywords: ["mode", "auto", "eco", "holiday", "off", "timer", "wfh", "work from home", "tomorrow", "return", "vacation"],
        summary: "Switch between Auto, Eco, Holiday, and Off—set optional auto-resume timers for Eco or Off, schedule Holiday return warm-up, or flip WFH for today or tomorrow.",
        whatItDoes: [
          "• Auto (normal): Follows your 24-hour schedule automatically.",
          "• Eco: Holds your lower Eco temperature to save energy while still keeping the home gently comfortable.",
          "• Holiday: Drops to your low Holiday frost-safe temperature while you are away—and lets you pick a return date and time so your home warms up automatically before you walk back in.",
          "• Off: Turns heating completely off (while keeping emergency Frost Protection armed in the background).",
          "• WFH Schedule toggle: Switches to your Work-From-Home timetable for today only, then resets automatically at midnight.",
          "• Tomorrow Override: Queue a one-day schedule swap for tomorrow (WFH, Weekend, or Weekday) without touching today's schedule or your permanent templates."
        ],
        whenToUse: [
          "Use Timed Eco or Timed Off (1h, 2h, 3h, 6h, 'Next block', or a custom date/time) when you are cooking, cleaning, or heading out for the afternoon and do not want to forget to turn heating back on.",
          "Use Holiday + Return Date whenever you travel overnight or for a week so you save maximum fuel and come home to a warm flat.",
          "Use Tomorrow Override the night before a bank holiday or surprise WFH day."
        ],
        howItBehaves: [
          "When you pick a duration for Eco or Off, Unbound Heat shows exactly when Auto will resume and switches back automatically at that time.",
          "Holiday return pre-heating looks at your home's warm-up speed and the weather forecast so it starts heating early enough to hit your Day/Return temperature right on time.",
          "WFH Schedule resets automatically at midnight in your home's timezone, and Tomorrow Override activates at midnight and clears after that one day."
        ],
        tip: "Set a Holiday return time even if you might arrive slightly late—returning to a warm flat costs pennies compared to running heating all week.",
        lab: {
          summary: "Mode state machine with home-timezone DST-safe calendar arithmetic, timed mode expiry (modeUntil), Holiday return pre-heat lead calculation, and convex forecast awareness.",
          mechanism: [
            "Timed Eco/Off stores modeUntil (ISO UTC timestamp resolved from home timezone); automation reverts mode to 'auto' once now >= modeUntil.",
            "Holiday return computes required lead time from (dayTargetC − indoorC) / effectiveHeatRate(outdoorC, windKmh) before holidayReturnAt.",
            "In the 24h Predictive Plan (eMPC), active Eco/Off/Holiday windows impose convex maxU=0 pause or noPreheat strict-hold constraints so the forecast matches mode behavior accurately."
          ],
          thresholds: [
            "Quick mode durations: 0 (Forever), 60m, 120m, 180m, 360m, next schedule block, or custom datetime-local."
          ],
          sourceFiles: [srcMod("automation"), srcMod("empc"), "public/js/time.mjs"]
        },
        related: ["temperature-presets", "daily-schedules", "predictive-plan-empc"]
      },
      {
        id: "rooms-and-grid",
        category: "control",
        badge: "Everyday",
        title: "Rooms Switcher & Whole-Home Room Grid",
        labTitle: "Multi-Zone Room Selector, Telemetry Grid & Battery/Demand Badges",
        keywords: ["rooms", "multi-room", "trv", "radiator", "bedroom", "living room", "grid", "zones", "battery"],
        summary: "See every paired room's temperature, target, and heating activity at a glance—and tap any room to control it.",
        whatItDoes: [
          "If you have one or more thermostats or smart radiator valves paired, the Rooms card shows a neat tile for each room with its current temperature, target, heating bar, and any special alerts (like Open Window or low battery).",
          "Tapping a room card (or the room tabs above the dial) switches the dial and controls to that room."
        ],
        whenToUse: [
          "Use the Room Grid as a quick whole-home dashboard to spot if one room is cooler, warmer, or has a window left open.",
          "Tap a specific room before adjusting the dial or running a Quick Boost just for that room."
        ],
        howItBehaves: [
          "In single-room homes, your main thermostat is always selected automatically.",
          "In multi-room homes, each room can have its own gentle temperature offset (for example, keeping the bedroom 1°C cooler than the living room) configured in Settings → Rooms & Matter Thermostats."
        ],
        tip: "Battery-powered thermostats and radiator valves show a battery indicator on their room card so you know well before batteries run flat.",
        lab: {
          summary: "Pure view-model renderer (public/js/room-grid.mjs) displaying per-node Matter temperature, setpoint, piHeatingDemand bar, battery level, and active fault/window flags.",
          mechanism: [
            "Each Matter node maintains independent Matter state, open-window detector history, manual override, and optional scheduleOffsetC.",
            "When eMPC runs in multi-zone homes with TRVs, minChKw load batching aligns small TRV calls to avoid sub-minimum boiler short-cycling."
          ],
          thresholds: [
            "Low-battery warning flagged via Matter PowerSource cluster (0x002F); stale room sensor excluded automatically from Follow-Me averaging."
          ],
          sourceFiles: ["public/js/room-grid.mjs", srcMod("automation"), srcMod("empc")]
        },
        related: ["settings-rooms-follow-me", "dial-and-manual-hold"]
      },
      {
        id: "home-at-a-glance",
        category: "control",
        badge: "Everyday",
        title: "Home at a Glance & Thermal Lab Hero Scores",
        labTitle: "Everyday Summary vs. Condensing Efficiency, Comfort Score & Past 24h Cost",
        keywords: ["glance", "summary", "boiler efficiency", "comfort score", "24h heating", "past 24h", "cost", "runtime", "score"],
        summary: "A quick snapshot of today's outdoor weather, what heating cost over the past 24 hours, next schedule change, and (in Thermal Lab) efficiency and comfort scores.",
        whatItDoes: [
          "In Everyday Mode, 'Home At a Glance' gives you three calm numbers: outdoor weather, your Past 24h Cost (what you already spent over the last 24 hours), and the next upcoming schedule change—plus an Air Safe badge.",
          "In Thermal Lab mode, this expands into three score tiles at the top: Boiler Efficiency (how effectively your boiler is turning gas into heat), Comfort Score (0–100 on how steadily your room stayed near its target over the past 24 hours), and Past 24h Heating (runtime and estimated spend)."
        ],
        whenToUse: [
          "Glance at this card once a day to check what the past 24 hours cost and confirm everything is healthy.",
          "Check Comfort Score if you are tweaking settings—a high score (85+) means your home stays steady and comfortable without wild swings."
        ],
        howItBehaves: [
          "Past 24h Cost looks backward at actual recorded weather and heating—so it will naturally differ from the forward-looking Next 24h Forecast on Insights whenever tomorrow is colder or milder than yesterday.",
          "Saving energy never lowers your Comfort Score: Away periods, Holiday mode, Off mode, and deliberate night cooldowns are automatically ignored when scoring comfort.",
          "Past 24h cost becomes even more accurate once you connect your UK Smart Meter in Settings."
        ],
        tip: "If Boiler Efficiency shows 'Not condensing', check the Optimal Settings Advisor on the Insights tab—lowering your boiler's radiator dial slightly often saves 6–9% on gas.",
        lab: {
          summary: "Everyday view-model (extractEverydaySummary) vs. Lab tiles: Nesta/Salford HHV condensing efficiency, backward 24h occupied-hour comfort stability score, and backward 24h 3-regime modulated runtime cost.",
          mechanism: [
            "Boiler Efficiency uses BS EN 442 ΔT_w return-temp estimation mapped onto the gross HHV condensing curve (~84% at 70°C flow → ~91% at 58°C flow).",
            "Comfort Score penalises |T_air − T_target| strictly during occupied heating windows over the past 24h plus gentle penalty outside 35–65% RH; setback/away/off/holiday hours are excluded.",
            "Past 24h Heating integrates backward 3-regime boiler modulation (cold-start loop ramp, active warm-up, steady-state TPI maintenance) weighted by your configured gas/elec/ToU tariff (independent of Insights' forward Next 24h Forecast)."
          ],
          thresholds: [
            "Condensing threshold: return water T_ret < ~54°C; healthy humidity band for comfort score: 35%–65% RH."
          ],
          sourceFiles: ["public/js/status-adapter.mjs", "src/energy.mjs", "src/insights.mjs"]
        },
        related: ["climate-chart-and-cost", "learned-physics-and-flow-sim", "weather-and-air-health"]
      },
      {
        id: "weather-and-air-health",
        category: "control",
        badge: "Thermal Lab",
        title: "Local Weather, Sunlight, Air Health & Overheating",
        labTitle: "Open-Meteo Wind/Solar Exposure, ISO 13788 Cold-Wall Dew Point & TM59 Overheating",
        keywords: ["weather", "wind", "solar", "sunlight", "air health", "humidity", "dew point", "condensation", "mould", "summer", "overheating"],
        summary: "Uses live local weather to anticipate windy cold spells and sunny afternoons, warns about damp wall risk in winter, and advises when to open windows in summer.",
        whatItDoes: [
          "Local Weather & Thermal Model shows outdoor temperature, how strong wind increases heat loss from your home, and how much direct sunshine is warming your windows—plus your next pre-heat time and a quick boiler tip.",
          "Air Health & Condensation Risk watches your indoor humidity alongside how cold your outside walls get, warning you if moisture is approaching the level where condensation or mould can form.",
          "In warm weather, the Summer Overheating Advisor appears automatically when indoor rooms get hot and tells you when outdoor air is cool enough for a night-time window purge."
        ],
        whenToUse: [
          "Check Air Health on cold, damp winter mornings or after drying laundry indoors—it tells you whether opening a window will actually remove moisture (based on outside humidity too).",
          "Follow the Summer Overheating banner during heatwaves to cool your flat efficiently once outside air drops below indoor temperature."
        ],
        howItBehaves: [
          "Weather updates automatically in the background from Open-Meteo (free, no account needed) using the postcode or city you entered in Settings.",
          "When wind is strong, Adaptive Pre-Heat automatically starts a little earlier; when bright afternoon sun hits your windows, Facade Solar Anti-Overshoot gently trims heating so rooms do not overheat."
        ],
        tip: "Short 5–10 minute cross-ventilation bursts (opening windows on opposite sides) clear damp air much better than leaving a window cracked all day.",
        lab: {
          summary: "Directional wind-infiltration multiplier, tilted-facade solar irradiance trim, Alduchov-Eskridge dew point, ISO 13788 / BRE IP 1/06 f_Rsi cold-wall estimate, and CIBSE TM59 overheating advisor.",
          mechanism: [
            "Open-Meteo supplies hourly temperature, wind speed/direction, and direct/diffuse solar radiation projected onto exposed building facades.",
            "Dew point uses Alduchov & Eskridge (1996); cold-corner wall surface temperature blends ISO 13788 T_out + f_Rsi·(T_air − T_out) with 2R2C latent fabric lag (0.65·envAnomalyC) adapted to wallConstruction & isTopFloor.",
            "Ventilation advice compares indoor vs. outdoor absolute vapour pressure / dew point so it never advises opening windows when outside air is wetter."
          ],
          thresholds: [
            "Mould-favourable wall surface RH >= 80% (medium_resistant / sensitive) or >= 85% (resistant); dew margin <= 0.3°C with elevated VTT flags high condensation risk."
          ],
          sourceFiles: ["src/weather.mjs", "src/energy.mjs", "src/hygrothermal.mjs", "src/insights.mjs"]
        },
        related: ["thermal-twin-and-cold-wall", "settings-location-window", "settings-home-profile"]
      },
      {
        id: "wifi-presence",
        category: "control",
        badge: "Everyday",
        title: "Wi-Fi Presence (Auto-Away & Heading Home)",
        labTitle: "Multi-Layer Local LAN Presence, Sleep Lock & Pre-Arrival Override",
        keywords: ["presence", "away", "home", "wifi", "phone", "heading home", "auto-away", "force home", "force away"],
        summary: "Automatically turns heating down when everyone leaves the home Wi-Fi—with zero GPS tracking—and lets you tap 'Heading Home' to start warming early.",
        whatItDoes: [
          "Instead of tracking your phone's GPS location through a cloud company, Unbound Heat simply checks whether your household's phones are connected to your home Wi-Fi.",
          "When everyone leaves, heating automatically drops to your Away temperature. As soon as anyone's phone reconnects—or you tap 'Heading Home' while commuting—heating resumes immediately.",
          "At the bottom of the Wi-Fi Presence card (in Thermal Lab), you can also manually switch between Auto Wi-Fi, Force Home (handy when guests or pets are staying in), or Force Away."
        ],
        whenToUse: [
          "Leave Presence on 'Auto Wi-Fi' once you have added your household phones in Settings.",
          "Tap 'Heading Home' (visible when Away) 30–60 minutes before you get back on a cold day so the flat is already cosy when you unlock the door.",
          "Switch temporarily to 'Force Home' if a guest, cleaner, or pet-sitter is home while your own phones are away."
        ],
        howItBehaves: [
          "Unbound Heat waits for your Away Grace Period (e.g., 10–15 minutes) before switching to Away, so quick Wi-Fi dropouts or stepping outside briefly never turn off your heating.",
          "Overnight Sleep Lock (enabled in Settings) ensures phones going into deep Wi-Fi sleep at 3 AM never falsely mark you as Away.",
          "Remember to switch back from Force Home / Force Away to 'Auto Wi-Fi' once your guests leave."
        ],
        tip: "You can also automate 'Heading Home' from an iPhone Shortcut or Android routine using the Geofence Webhook in Settings.",
        lab: {
          summary: "Zero-cloud local presence combining pure-JS multicast mDNS, TCP/62078 iOS wake probes, ICMP ping, and kernel ARP/NDP neighbour table inspection.",
          mechanism: [
            "Evaluates per-phone lastSeen timestamp against awayGraceMin; optional Home Assistant person.* entities OR-fuse with local Wi-Fi detection.",
            "Overnight Sleep Lock suppresses home→away transitions during the configured night window (default 23:00–07:00) unless an explicit geofence exit webhook arrives.",
            "Non-strict MAC binding tolerates iOS 18 rotating Private Wi-Fi addresses via IP/hostname/mDNS continuity."
          ],
          thresholds: [
            "Configurable awayGraceMin: 2–60 min; pre-arrival warm-up hold: 10–180 min."
          ],
          sourceFiles: ["src/presence.mjs", "src/automation.mjs", "src/ha-bridge.mjs"]
        },
        related: ["settings-presence-geofence", "predictive-occupancy", "priority-order"]
      }
    ]
  },
  {
    id: "schedules-and-presets",
    category: "schedule",
    title: "3. Schedules & Presets (Schedule Tab)",
    subtitle: "Setting your comfort temperatures, building daily timetables, and reviewing smart suggestions.",
    articles: [
      {
        id: "temperature-presets",
        category: "schedule",
        badge: "Everyday",
        title: "Temperature Presets (Day, Away, Eco, Holiday)",
        labTitle: "Core Mode Setpoint Presets & Setback Selection",
        keywords: ["presets", "day", "return", "away", "eco", "holiday", "setback", "temperatures"],
        summary: "Four core temperatures used automatically whenever you switch modes, leave home, or return from holiday.",
        whatItDoes: [
          "• Day / Return (°C): Your standard comfortable temperature—used as the target when returning from Holiday or if no schedule block matches.",
          "• Away (°C): The lower energy-saving temperature held automatically while everyone is out.",
          "• Eco (°C): The gentler, money-saving temperature used when you tap Eco mode.",
          "• Holiday (°C): Your low frost-and-damp-safe temperature for extended trips away."
        ],
        whenToUse: [
          "Set these four numbers once during initial setup, and adjust them anytime the seasons change.",
          "Typical comfortable UK values: Day 20–21°C, Eco 18.5–19°C, Away 15.5–16.5°C, Holiday 12–14°C."
        ],
        howItBehaves: [
          "After editing any preset number, tap 'Save Schedules' at the bottom of the Schedule tab to apply it.",
          "Setting Away too low (like 10°C) in a cold, damp flat can save slightly more gas but takes much longer to reheat and increases condensation risk—check the Optimal Settings Advisor for the best balance for your home."
        ],
        tip: "Every 1°C lower on your everyday temperature typically trims around 8–10% off space-heating fuel use.",
        lab: {
          summary: "Stored in config.temperatures (dayC, awayC, ecoC, holidayC); awayC and setback temperatures are evaluated against VTT cold-wall moisture safety by the Optimal Settings Advisor.",
          mechanism: [
            "Advisor enforces a >= 17.5°C night setback floor when VTT Mould Index is elevated to keep cold-corner surface RH below RH_crit.",
            "Holiday return uses dayC (or active schedule target at arrival) as its warm-up destination."
          ],
          thresholds: [
            "Allowed ranges: Day 10–26°C, Away 8–22°C, Eco 10–24°C, Holiday 8–20°C (0.5°C increments)."
          ],
          sourceFiles: ["src/config.mjs", "src/insights.mjs"]
        },
        related: ["daily-schedules", "operating-modes", "optimal-settings-advisor"]
      },
      {
        id: "daily-schedules",
        category: "schedule",
        badge: "Everyday",
        title: "24-Hour Schedules (Weekday, Weekend, WFH)",
        labTitle: "Multi-Profile 24-Hour Timetables, Cross-Midnight Wrap & DST Handling",
        keywords: ["schedule", "timetable", "weekday", "weekend", "wfh", "blocks", "morning", "night", "add block"],
        summary: "Create three separate daily heating timetables—Weekday, Weekend, and Work From Home—shown on a colour-coded 24-hour bar.",
        whatItDoes: [
          "Each timetable is a simple list of time blocks—for example: 06:30 Morning 20.5°C, 09:00 Daytime 17.5°C, 17:30 Evening 21.0°C, 22:30 Night 17.5°C.",
          "The coloured bar above the list lets you visually check all 24 hours at a glance (warmer colours mean higher temperatures, cooler blues mean lower night/day setbacks). Once enough Wi-Fi presence history is collected, an Occupancy Ribbon underneath highlights each hour's typical probability of being home—flagging any hours scheduled warm while the flat is usually empty."
        ],
        whenToUse: [
          "Set Weekday for your normal work/commute routine, Weekend for relaxed mornings and daytime warmth, and WFH for days you stay in on a weekday.",
          "Remember: you do not need to set your morning block 45 minutes early to compensate for cold mornings—if Adaptive Pre-Heating is on, Unbound Heat automatically starts warming earlier on frosty mornings so the room hits your target right at the time you set."
        ],
        howItBehaves: [
          "The last block of the evening (e.g., 22:30 Night 17.5°C) automatically carries over past midnight until your first morning block.",
          "Daylight Saving Time (spring forward / autumn back clock changes) is handled automatically in your home's timezone.",
          "Always tap 'Save Schedules' after adding, editing, or removing blocks."
        ],
        tip: "Set block start times to when you actually want the room to BE warm (e.g., 07:00), not when you want the boiler to turn on—Adaptive Pre-Heat handles the warm-up head start.",
        lab: {
          summary: "Three profile arrays (weekday, weekend, wfh) rendered via buildTimelineSegments() with automatic midnight wrap-around and DST-safe next-day lookahead.",
          mechanism: [
            "Cross-midnight lookahead queries tomorrow's resolved profile (respecting tomorrowOverride and weekend/weekday rollover) so pre-heat and 24h eMPC trajectories transition smoothly across 00:00.",
            "All clock evaluations use Intl home-timezone arithmetic rather than naive UTC offsets."
          ],
          thresholds: [
            "Minimum 1 block per profile; 0.5°C setpoint granularity."
          ],
          sourceFiles: ["public/js/timeline.mjs", "src/automation.mjs", "public/js/time.mjs"]
        },
        related: ["temperature-presets", "schedule-suggestions", "settings-home-profile"]
      },
      {
        id: "schedule-suggestions",
        category: "schedule",
        badge: "Optional",
        title: "Smart Schedule Suggestions",
        labTitle: "21-Day Manual Override Pattern Miner",
        keywords: ["suggestions", "learned", "habits", "manual", "pattern", "apply", "schedule"],
        summary: "If you keep nudging the heating warmer or cooler around the same time of day, Unbound Heat notices and offers to update your schedule for you.",
        whatItDoes: [
          "Over time, if you repeatedly turn up the heating at 06:30 on weekdays or lower it early on Sunday nights, a 'Smart Schedule Suggestions' card appears at the top of the Schedule tab.",
          "It explains the pattern it noticed and offers a one-tap Apply button."
        ],
        whenToUse: [
          "Tap Apply if the suggestion matches your real routine so you stop having to adjust the dial manually.",
          "Ignore or dismiss it if the pattern was just a one-off week (like having visitors or being ill)."
        ],
        howItBehaves: [
          "Suggestions only appear after seeing the same kind of manual adjustment across at least 3 separate days within the last 3 weeks.",
          "Unbound Heat NEVER silently rewrites your schedule—nothing changes unless you explicitly tap Apply."
        ],
        tip: "If the Smart Schedule Suggestions card is hidden, it simply means your current schedule already matches your habits well (or you have fewer than 3 repeated nudges).",
        lab: {
          summary: "SQLite event-log analyser clustering manual overrides and quick boosts over a 21-day rolling window by weekday/weekend bucket and time-of-day.",
          mechanism: [
            "Requires >= 3 distinct calendar days matching a consistent time window and directional temperature delta before emitting a suggestion.",
            "Applies strictly on explicit user confirmation via API."
          ],
          thresholds: [
            "Rolling lookback: 21 days; minimum distinct-day cluster support: >= 3 days."
          ],
          sourceFiles: ["src/insights.mjs"]
        },
        related: ["daily-schedules", "dial-and-manual-hold"]
      }
    ]
  },
  {
    id: "smart-planning-and-savings",
    category: "insights",
    title: "4. Smart Planning, Comfort & Savings (Insights Tab)",
    subtitle: "Looking 24 hours ahead, cold-wall comfort, personalised savings advice, and testing cheaper settings safely.",
    articles: [
      {
        id: "predictive-plan-empc",
        category: "insights",
        badge: "Optional",
        title: "24-Hour Smart Heating Plan (Predictive Plan / eMPC)",
        labTitle: "Receding-Horizon Economic MPC (eMPC), Shadow Mode & Carbon Weight",
        keywords: ["predictive", "plan", "empc", "shadow", "promote", "eco saver", "balanced", "comfort first", "carbon weight", "24h", "forecast"],
        summary: "Plans the smoothest, cheapest 24-hour heating curve ahead of time—and lets you watch it safely in 'Shadow Mode' before letting it control your thermostat.",
        whatItDoes: [
          "The Past 12h → Next 24h chart shows where your room temperature has been (left side) and how Unbound Heat predicts it will behave over the next 24 hours (right side), including when heating will run (bars along the bottom).",
          "By default, your thermostat runs on standard Rules. In Thermal Lab, you can turn on Smart Planning (called eMPC) in two stages:",
          "• Shadow Mode: Quietly calculates what the Smart Planner would do alongside your normal rules—without touching your thermostat—so you can see projected savings risk-free.",
          "• Active Smart Plan (Promote Active eMPC): Hands smooth 24-hour planning to the Smart Planner so it avoids wasteful boiler on/off cycling, coasts naturally into bedtime setbacks, and pre-warms efficiently.",
          "Three plain presets let you pick your priority around your normal schedule: Eco Saver (maximum bill savings—still follows your daily schedule rather than Operating Mode Eco, letting room drift up to 0.6°C cooler near transitions), Balanced (stays within 0.2°C of your schedule while smoothing heating), and Comfort First (strictly hits your target right on time with 0.0°C dip)."
        ],
        whenToUse: [
          "Start in Shadow Mode for a few days so you can watch the predicted curve and see if the savings look worthwhile.",
          "Promote to Active Smart Plan (Balanced is ideal for most homes) once you are happy with its forecasts.",
          "Carbon Weight only matters if you have a heat pump or electric heating—it shifts heating into greener UK electricity periods. If you have a gas boiler, Carbon Weight is safely ignored so you never waste gas."
        ],
        howItBehaves: [
          "The Forecast £ cost and savings beneath the chart look forward across the next 24 hours of forecasted weather and wind—so on a colder night coming up, the Next 24h Forecast can be higher than Past 24h Cost on the Control tab even while saving money compared with standard rules in that same upcoming weather.",
          "Safety always stays in charge: Frost Protection, Open Window shutoff, Auto-Away, Eco/Off/Holiday modes, and Manual Overrides still wrap the Smart Planner unconditionally.",
          "If a room sensor ever acts strangely or the forecast disagrees sharply with reality, Unbound Heat automatically switches back to normal Priority Rules on its own."
        ],
        tip: "Not sure which preset to choose? 'Balanced' gives most of the gas savings while keeping room temperature within 0.2°C of your schedule—virtually unnoticeable.",
        lab: {
          summary: "12–24h convex Receding-Horizon Economic MPC solved via exact analytical adjoint backpropagation + Barzilai-Borwein Spectral Projected Gradient (SPG) with causal-rewind deadbeat warm-start.",
          mechanism: [
            "Optimises burner modulation sequence u[0..N-1] over the learned 2R2C discrete state-space model [T_air, T_env] against forecasted outdoor T_out, solar gain, schedule targets, and dynamic tariffs.",
            "Includes load-dependent condensing & relay-TPI short-cycling efficiency curves (automatically adapting to maxFlowC when direct EMS-ESP modulation is active, plus outdoor-dependent computeHeatPumpCop(T_out, T_flow) and negative Octopus Agile plunge pricing down to −40p/kWh on non-gas homes), anti-ratchet xFreeAir transition-envelope tMax, Follow-Me + boilerBus demand coupling, and convex maxU=0 pause / noPreheat strict-hold mode constraints.",
            "Propagates EKF state covariance forward to render the 95% forecast confidence ribbon; Shadow Mode logs counterfactual savings to mpc_shadow_runs."
          ],
          equations: [
            "min_u  Σ_k [ fuelCost(u_k, T_out, tariff_k) + w_comfort · hinge(T_target,k − T_air,k − tol)² + w_smooth · (u_k − u_{k-1})² ]",
            "Preset comfort dip tolerances: Eco Saver = 0.6°C · Balanced = 0.2°C · Comfort First = 0.0°C"
          ],
          thresholds: [
            "Automatic fail-safe reversion to priority_rules if EKF innovation |z| >= 4.0 (including post-restart live zPrior checks) or solver fails.",
            "Gas boilers force gco2 = 0 so electricity grid carbonWeight never causes pointless gas pre-heating.",
            "Multi-zone TRV mode batches small zone loads toward boiler minChKw to prevent short-cycling."
          ],
          sourceFiles: [srcMod("empc"), srcMod("ekf-2r2c"), srcMod("automation"), "public/js/predictive-timeline.mjs"]
        },
        related: ["thermal-twin-and-cold-wall", "optimal-settings-advisor", "priority-order"]
      },
      {
        id: "thermal-twin-and-cold-wall",
        category: "insights",
        badge: "Thermal Lab",
        title: "Cold-Wall Comfort Boost (+0.5°C) & Damp / Mould Risk",
        labTitle: "2R2C Thermal Twin (EKF-MLE), Operative T_op Comfort Boost & VTT Mould Index",
        keywords: ["cold wall", "operative", "comfort boost", "0.5", "mould", "vtt", "fabric", "walls", "2r2c", "ekf", "htc", "damp"],
        summary: "Tracks how warm your walls really are (not just room air), watches for real mould risk without shower false alarms, and can add +0.5°C when walls feel chilly.",
        whatItDoes: [
          "Room air heats up fast, but brick and concrete exterior walls warm up slowly. That is why a room can say 20°C on the thermostat right after a cold night and still feel slightly chilly.",
          "Unbound Heat tracks both your room air temperature and the hidden warmth stored inside your walls. From that, it powers two helpful tools:",
          "• Operative Cold-Wall Comfort Boost (max +0.5°C): An optional switch. When turned on, if your outside walls are noticeably colder than the room air, Unbound Heat gently nudges your target temperature up by +0.5°C so the room feels just as warm.",
          "• Damp & Mould Risk Score (VTT Mould Index, 0 to 6): Tracks whether moisture is lingering on your coldest exterior wall corner long enough for mould to actually grow—ignoring short, harmless bursts of steam from showers or cooking."
        ],
        whenToUse: [
          "Turn ON 'Operative Cold-Wall Comfort Boost' if your home has solid brick/uninsulated walls, north-facing rooms, or ever feels chilly during cold snaps even when the thermostat hits its target.",
          "Leave it OFF if you are already completely comfortable and want every possible penny of gas savings.",
          "Check the Mould Index periodically in winter: 0.00–0.19 is Safe, 0.20–0.79 is Watch, 0.80+ means it is time to air out the flat or keep night setback slightly warmer."
        ],
        howItBehaves: [
          "On the 24-hour Predictive Plan chart, you will notice the blue dashed Wall Fabric line cools much more gently overnight than orange Forecast Air, and typically bottoms out 30–60 minutes after morning pre-heating starts before slowly recharging through the day—that delay is your walls' thermal mass at work.",
          "There is no fixed timer for Cold-Wall Comfort Boost—it is completely automatic. It only engages during normal heated schedule periods (when your target is 18°C or higher) and only when exterior walls are roughly 2.6°C or more colder than the room air.",
          "As the walls warm up over the next one to a few hours, the +0.5°C boost automatically switches back off. It also turns off immediately at bedtime/away setbacks (< 18°C), Open Window, or Away mode. During a prolonged freezing spell, it may stay on across daytime heated hours while outside walls stay cold.",
          "The Mould Index rises slowly only during sustained dampness and falls back down once walls stay dry for more than 6 hours."
        ],
        tip: "Cold-Wall Comfort Boost is strictly capped at +0.5°C—it will never overheat your room or run up a surprise bill.",
        lab: {
          summary: "Continuous-discrete 2R2C TiTeRia EKF-MLE with two-layer dynamic internal gains (learned SMETS2 electricity/occupancy diurnal schedule + online-only 3-state augmented disturbance observer [T_air, T_env, qDistKw], τ_d = 2.5h), wall-class cE >= k·cI mass ratio & rIe/rTotal resistance-split bounds, telescoping 2-node storage balance, unconstrained Laplace Fisher 95% CI capped at 250, and Kulhavý directional forgetting — driving dynamic cold-corner Ojanen (2010) VTT Mould Index and eMPC-integrated Operative Temperature T_op compensation.",
          mechanism: [
            "Online EKF tracks augmented state [T_air, T_env, qDistKw] with exact block-triangular 3×3 matrix exponential (discretize3State2R2C, Ornstein-Uhlenbeck decay τ_d = 2.5h, 0.25× process-noise damping during unmetered relay-TPI heating / 0.50× on relay-TPI boiler bus, frozen Kalman gain during open_window) layered on top of scheduled internal gain Q_sched(t) (learned 24h median SMETS2 electricity × 0.85 on gas_boiler homes only + presence/sleep metabolic gains, or diurnal occupancy fallback on heat-pump/electric homes). When a direct boiler bus is connected, live & offline burner power passes through an exact energy-conserving 1st-order hydronic radiator-lag buffer (stepHydronicEmitterKw, τ_rad = 10 min) so 230V TPI firing bursts never spike innovations. Offline 14-day identifyEkf2R2C() strictly uses 2-state NLL (enableDisturbance: false) with Q_sched(t) plus 0h-lag post-DCC pure-CH / DHW-cleaned boiler_telemetry slots so qDistKw never masks HTC, cE, aSol, or kWind.",
            "Enforces physical envelope-to-air mass separation (cE >= k·cI with k = 2.2 uninsulated concrete, 2.0 solid brick, 1.8 insulated; widened large-home PARAM_BOUNDS up to 500 m² / 2000 W/K with cE ∈ [0.6, 30.0] kWh/K) and wall-class resistance-split bounds rIe/(rIe+rEa) (preserving rTotal so HTC stays 100% unconstrained), plus overlap-weighted Bayesian updates (dataWeight = freshFraction, skipping < 1.5% static reruns for 0.00% drift) and fixed physical anchors on ln(rIe/rEa), ln(cE/cI), ln(aSol), and ln(kWind). Evaluates unconstrained box-only Laplace Fisher / cross-Hessian 95% CIs at the converged MAP optimum (capped at MAX_FISHER_INFO = 250), persists innovation telemetry and q_dist_kw, and auto-heals legacy locked/inverted/drifted states on Recalibrate (force: true).",
            "Operative Temperature blends room air with room MRT assuming 65% adiabatic interior surfaces at T_air and 35% exposed exterior interior wall/ceiling surface T_wall,planar (anchored to planar ISO 6946 f_Rsi,planar plus 0.75 × dynamic EKF wall-lag anomaly, with steady-state anomaly identically 0°C at rEa/(rIe+rEa)). Under eMPC, Operative Cold-Wall Boost is integrated directly into daytime schedule horizon targets (>= 18.0°C) instead of post-solve addition, while u0 <= 0.04 floors idle coast targets to curAir − 0.6°C on relay_tpi (0.5°C modulating) so TPI boilers stop cleanly.",
            "VTT Mould Index M(t) ∈ [0, 6] integrates Ojanen et al. (2010) / ASHRAE 160 Table 6-2 two-stage growth ODE at full IEEE-754 precision on the conservative 3D cold-corner surface T_surf (f_Rsi = 0.62–0.78) with a 6.0-hour persisted dry-period delay (vtt_dry_hours) before decay."
          ],
          equations: [
            "Q_int(t) = Q_sched(t) + q_dist(t),   dq_dist/dt = −q_dist / τ_d + w_d   (τ_d = 2.5 h; eMPC horizon uses q_dist(0)·e^(−t_k/τ_d))",
            "MRT = 0.65 · T_air + 0.35 · T_wall,planar   (T_wall,planar = T_out + f_Rsi,planar·(T_air − T_out) + 0.75·(T_env − T_env,steady))",
            "T_op = 0.5 · T_air + 0.5 · MRT   ⇒   radiantChillC = max(0, T_air − T_op) = 0.175 · (T_air − T_wall,planar)",
            "T_surf,corner = clamp(T_out + f_Rsi·(T_air − T_out) + 0.65·(T_env − T_env,steady), min, max)   where T_env,steady uses rEa/(rIe+rEa)"
          ],
          thresholds: [
            "Physical bounds: cE >= 2.2·cI & rIe/rTotal ∈ [0.16, 0.33] (uninsulated_concrete), 2.0·cI & [0.16, 0.36] (solid_brick), 1.8·cI & [0.15, 0.40] (insulated); MAX_FISHER_INFO = 250; static batch skip < 1.5% fresh span; summer directional forgetting freezes resistances & wind when active heating slots < 4.",
            "Operative boost triggers at radiantChillC >= 0.45°C (T_air − T_wall,planar >= 2.57°C), quantized via roundHalf() and capped at operativeBoostMaxC (default +0.5°C); active on schedule >= 18.0°C and integrated directly into eMPC daytime horizon targets.",
            "VTT risk levels: safe (< 0.20), watch (>= 0.20), elevated (>= 0.80), high (>= 2.00 or dewMargin <= 0.3°C with M >= 0.50); dry delay = 6.0 hours."
          ],
          sourceFiles: ["src/ekf-2r2c.mjs", "src/hygrothermal.mjs", "src/automation.mjs"]
        },
        related: ["weather-and-air-health", "predictive-plan-empc", "learned-physics-and-flow-sim"]
      },
      {
        id: "predictive-occupancy",
        category: "insights",
        badge: "Optional",
        title: "Predictive Occupancy Pre-Heat",
        labTitle: "96-Slot Exponentially Weighted Occupancy Histograms & Arrival Pre-Heat",
        keywords: ["occupancy", "predictive", "arrival", "commute", "pre-heat", "habit", "home", "away", "14 days"],
        summary: "Quietly learns what times you normally return home on weekdays and weekends, and can optionally start warming the flat shortly before you usually arrive.",
        whatItDoes: [
          "Every day, Unbound Heat privately notes (strictly inside your local database) when your home is occupied vs. empty across weekdays and weekends.",
          "Once it has observed at least 14 days of routine and is at least 75% confident you are about to come home, turning on Predictive Occupancy Pre-Heat lets it warm your home ahead of your usual arrival time—even if you forgot to tap 'Heading Home'."
        ],
        whenToUse: [
          "Turn this ON if you have a fairly regular commute or daily routine and want to walk into a warm home without setting up phone GPS shortcuts.",
          "Leave it OFF if your schedule is completely unpredictable from day to day (or if you prefer using the 'Heading Home' button or a Geofence shortcut)."
        ],
        howItBehaves: [
          "Completely passive and opt-in: it will never pre-heat unless you flip the toggle ON AND it has gathered at least 14 days of data with high confidence.",
          "If it starts pre-heating for your expected return and nobody actually arrives within 30 minutes of the predicted time, it automatically cancels and drops back to Away so fuel is not wasted."
        ],
        tip: "All occupancy patterns stay 100% on your own device—nothing is ever uploaded to any cloud.",
        lab: {
          summary: "Passive 96-slot (15-minute) exponentially weighted weekday/weekend occupancy histograms persisted in occupancy_histograms table.",
          mechanism: [
            "Updates slot occupancy probability via exponential moving average separating weekday vs. weekend routines.",
            "When enabled and currently Away, triggers arrival pre-heat ahead of upcoming slots crossing probability threshold."
          ],
          thresholds: [
            "Activation gate: >= 14 observed days AND slot occupancy probability >= 0.75 (75%); auto-cancels if no arrival within 30 minutes of predicted slot."
          ],
          sourceFiles: ["src/occupancy-learner.mjs", "src/automation.mjs"]
        },
        related: ["wifi-presence", "settings-presence-geofence"]
      },
      {
        id: "optimal-settings-advisor",
        category: "insights",
        badge: "Everyday",
        title: "Optimal Settings Advisor",
        labTitle: "Unified Multi-Factor Cost & Comfort Optimisation Ranker",
        keywords: ["advisor", "optimal", "recommendations", "save money", "settings", "snooze", "1-tap", "boiler dial"],
        summary: "Reviews your real home data and gives you a short, ranked list of the easiest tweaks that lower your bills without making your home feel any colder.",
        whatItDoes: [
          "Instead of making you guess which settings to tune, Optimal Settings Advisor checks your home's actual warm-up speed, boiler efficiency, damp-wall safety, smart-meter tariffs, and Smart Planner results all in one place.",
          "It ranks practical improvements by how much money they can save—and tells you when everything is already well-tuned ('Optimised')."
        ],
        whenToUse: [
          "Check this card every couple of weeks during heating season, or after your first 1–2 weeks of running Unbound Heat once it has learned your home.",
          "Software suggestions (like turning on Optimal Stop or promoting Balanced Smart Planning) can be applied in 1 tap.",
          "Physical suggestions (like lowering your boiler's radiator dial from 65°C to 55°C) tell you to turn the physical dial on your boiler first and then tap to keep Unbound Heat in sync."
        ],
        howItBehaves: [
          "Every boiler dial recommendation is automatically stress-tested against a freezing 0°C winter morning first, so it will never suggest turning your boiler so low that your radiators struggle to warm the flat.",
          "If a suggestion doesn't suit you, tap 'Snooze' to hide it for 14 days (if you later change related settings, the advisor automatically re-checks)."
        ],
        tip: "You never have to accept a suggestion—and every software change is easy to undo in Settings.",
        lab: {
          summary: "Unified decision advisor combining 2R2C HTC, BS EN 442 0°C design-morning radiator adequacy check, eMPC shadow savings, VTT moisture floor, and Tariff Replay.",
          mechanism: [
            "Checks condensing flow temp feasibility against peak 0°C outdoor heat loss before recommending a lower boiler dial.",
            "Computes non-volatile config/strategy-keyed snooze fingerprints persisted in SQLite for 14 days so fluctuating daily £ estimates never re-spam dismissed cards."
          ],
          thresholds: [
            "Design-day adequacy check: 0°C outdoor; VTT setback floor: >= 17.5°C when mould risk elevated; snooze TTL: 14 days."
          ],
          sourceFiles: ["src/insights.mjs", "src/energy.mjs"]
        },
        related: ["what-if-savings-coach", "learned-physics-and-flow-sim", "predictive-plan-empc"]
      },
      {
        id: "what-if-savings-coach",
        category: "insights",
        badge: "Everyday",
        title: "30-Day What-If Savings Coach",
        labTitle: "30-Day Historical Telemetry Counterfactual Replay Simulator",
        keywords: ["what-if", "what if", "coach", "simulator", "sliders", "savings", "replay", "30 day", "bill"],
        summary: "Slide three harmless 'what-if' controls to see how much you would have saved over the last 30 days—before changing a single real setting.",
        whatItDoes: [
          "Lets you experiment with three sliders: shifting your schedule temperature slightly (e.g., −0.5°C), changing your boiler's radiator water temperature (Flow Temp), and adjusting your Away temperature.",
          "Unbound Heat replays up to 30 days of your home's actual recorded weather and indoor temperatures to calculate the realistic monthly £ difference."
        ],
        whenToUse: [
          "Play with the sliders whenever you wonder 'Is turning the schedule down by 0.5°C actually worth it?' or 'How much does lowering my boiler dial to 55°C save per month?'."
        ],
        howItBehaves: [
          "Moving the What-If sliders is 100% read-only—it NEVER changes your real heating, schedule, or boiler settings.",
          "The more days of history Unbound Heat has collected (especially with a smart meter connected), the more accurate the replay becomes."
        ],
        tip: "Try combining a 55°C Flow Temp with a gentle −0.5°C schedule trim—together they often deliver the biggest painless reduction in monthly gas spend.",
        lab: {
          summary: "Counterfactual replay engine (computeWhatIfReplay) integrating up to 30 days of stored SQLite indoor/outdoor telemetry with learned HTC and condensing efficiency curves.",
          mechanism: [
            "Re-evaluates hourly heat loss Q = HTC · max(0, T_sim − T_out) across recorded weather and scales energy input by condensing gross efficiency η(T_flow,sim) vs. η(T_flow,cur) for gas boilers or outdoor-dependent computeHeatPumpCop(T_out, T_flow) for heat pumps (properly preserving off-mode intervals).",
            "Strictly side-effect-free POST /api/simulate/what-if endpoint."
          ],
          thresholds: [
            "Slider bounds: Schedule offset −2.0 to +1.0°C (0.5°C step), Flow Temp 40–75°C (1°C step), Away Setback 12–19°C (0.5°C step)."
          ],
          sourceFiles: ["src/insights.mjs", "src/server.mjs"]
        },
        related: ["optimal-settings-advisor", "learned-physics-and-flow-sim"]
      },
      {
        id: "climate-chart-and-cost",
        category: "insights",
        badge: "Everyday",
        title: "Climate & Boiler Activity Chart & Estimated Heating Cost",
        labTitle: "Dual-Axis Telemetry Chart, Outage Gap Splitting & 3-Regime Cost Breakdown",
        keywords: ["chart", "graph", "history", "today", "7d", "csv", "export", "cost", "savings", "humidity", "boiler activity"],
        summary: "Explore your room temperature, target, outdoor weather, humidity, and boiler firing history across any day or week—plus estimated cost and savings.",
        whatItDoes: [
          "The Climate & Boiler Activity chart plots your indoor temperature (amber), target temperature (dashed line), outdoor temperature (blue), humidity (green), and shaded bands showing when the boiler was actively heating. In multi-room homes, tap 'Compare Rooms' to overlay other rooms' indoor temperatures.",
          "Tap the range buttons (Today, 6h, 24h, 7d), use the ‹ / › day arrows, or pick a calendar date—the Energy & Savings and Boiler Operation Timeline views stay synchronised to the same window.",
          "Under Energy & Savings, the 14d / 30d Daily Energy & Outdoor Temp chart stacks daily Space Heating, Hot Water, and Hob/Other gas use (in £ or kWh) alongside daily outdoor temperature, seamlessly blending live boiler measurements on unsettled DCC days. Under Boiler & System, the Boiler Operation Timeline and 30-Day Boiler Pressure Trend track flow temperature, modulation, hot-water spikes, and system bar drift."
        ],
        whenToUse: [
          "Check the chart to see how quickly your flat warmed up this morning, how slowly it cooled overnight, or whether a sunny afternoon boosted indoor temperature for free.",
          "Tap 'Export All Telemetry (CSV)' anytime if you want to open your raw history in Excel or Google Sheets."
        ],
        howItBehaves: [
          "All telemetry is stored permanently on your own device with unlimited retention.",
          "If your thermostat ever went offline briefly, the chart shows a clean gap rather than drawing a misleading fake line.",
          "Boiler-measured totals cover everything passing through your boiler (Space Heating + Hot Water); if you cook with a gas hob, its estimated allowance is kept separate so numbers remain transparent."
        ],
        tip: "Hover or tap anywhere on the chart to inspect exact temperatures and humidity at that minute.",
        lab: {
          summary: "Canvas dual-axis renderer (public/js/chart.mjs) with 100k-point safe bounds, outage-gap splitting, binary hover search, and per-slot Boiler-Bus / 3-Regime HHV heating & hot-water cost accounting.",
          mechanism: [
            "splitContiguousSegments() breaks polylines across telemetry outages rather than interpolating across missing intervals.",
            "EnergyCostService.computeEnergySummary() blends measured boiler_telemetry CH & DHW Gross (HHV) kWh on covered 30-min slots (20m threshold on past slots, 60% elapsed on the in-progress slot) with 3-regime simulated CH on uncovered slots, priced per-slot against the active tariff.",
            "Compares Space Heating against an 84% HHV 70°C baseline (Condensing Saved, using live measured boiler condensing efficiency when available) plus physics-grounded Away/Window avoided kWh (Total Saved)."
          ],
          thresholds: [
            "Supports Fixed p/kWh, Octopus Tracker (Gas), Octopus Agile (Elec), Octopus Cosy (Heat Pump), and Static 3-Band ToU tariffs; consumptionSource transitions smoothly from 'estimated' -> 'hybrid' -> 'boiler_bus' (>= 90% coverage)."
          ],
          sourceFiles: ["public/js/chart.mjs", "src/energy.mjs", "src/boiler-bus.mjs"]
        },
        related: ["smart-meter-insights", "home-at-a-glance"]
      }
    ]
  },
  {
    id: "meters-and-boiler-health",
    category: "insights",
    title: "5. Smart Meters, Boiler Health & Care (Insights Tab)",
    subtitle: "Seeing real UK smart-meter usage, separating heating from hot water & cooking, and keeping your boiler healthy.",
    articles: [
      {
        id: "smart-meter-insights",
        category: "insights",
        badge: "Optional",
        title: "UK Smart Meter Insights (Bright / DCC)",
        labTitle: "Half-Hourly SMETS2/SMETS1 DCC Sync, Slot Reconciliation & ToU Electricity",
        keywords: ["smart meter", "bright", "dcc", "gas", "electricity", "metered", "actual", "tariff", "tou", "sync"],
        summary: "Shows your real half-hourly gas and electricity usage straight from your UK smart meter, compares actual gas against the app's estimates, and breaks down electricity by tariff band.",
        whatItDoes: [
          "Once you connect the free Hildebrand Bright app in Settings, this card displays your real metered gas and electricity cost and kWh alongside your home's measured heat loss.",
          "The 'Metered vs Estimated Gas' bar comparison shows how closely Unbound Heat's heating model matches your actual gas meter—and helps Unbound Heat calibrate itself automatically to your boiler.",
          "The companion Tariff Benchmarks & 24h Electricity Profile card compares your real electricity and gas bills against UK benchmark tariffs (including the Ofgem Price Cap) with horizontal bars, and charts your typical 24-hour electricity profile by Green / Amber / Red Time-of-Use band alongside its ~85% internal heat gain."
        ],
        whenToUse: [
          "Connect your smart meter if you live in the UK with a SMETS2 (or compatible SMETS1) meter—it unlocks exact real-world cost tracking, boiler gas breakdown, and automatic accuracy calibration.",
          "Tap 'Sync Now' anytime you want to pull the freshest half-hourly readings immediately."
        ],
        howItBehaves: [
          "UK DCC smart-meter readings normally arrive with a 30 to 60 minute delay—or longer during upstream DCC outages. If you also have a Direct Boiler Bus bridge connected, the card shows a live 0-hour-lag Boiler Bus heating & hot-water summary while awaiting DCC.",
          "All synced readings are saved permanently in your local database. If a day had a missing slot, Unbound Heat automatically backfills gaps over the next sync.",
          "Note: 'Metered Heat Loss' includes windy and rainy weather as well as calm days, so it naturally reads a touch higher than the calm-weather heat loss shown in Adaptive Physics."
        ],
        tip: "If you have a gas hob or gas oven on the same gas meter, tick 'Gas Hob / Gas Oven Shares Smart Meter' in Settings so cooking bursts do not confuse your heating estimates.",
        lab: {
          summary: "Glowmarkt Bright DCC API integration with single-source filterPublishedMeterRows(), boiler-bus CH/DHW disaggregation & 0h-lag fallback, 3–7d gap auto-healing, slot-aligned reconciliation, and ToU/Agile/Cosy pricing.",
          mechanism: [
            "Every backend consumer of meter_readings routes through filterPublishedMeterRows() to exclude unpublished/zero-lag trailing DCC slots.",
            "disaggregateGasUsage() uses direct boiler_telemetry CH/DHW ratios on covered slots (matching the FDD disaggregator), while getMeteredSummary() attaches a 0h-lag boilerLiveFallback summary whenever DCC is delayed; Metered vs Estimated reconciliation stays anchored to the thermal simulator so model drift remains visible.",
            "Metered Heat Loss (W/K) computes raw all-weather delivered space-heating energy divided by degree-hours; Adaptive Physics strips wind infiltration and DHW/hob bursts to estimate calm HTC.",
            "Tariff Replay compares your actual half-hourly consumption across alternative tariffs."
          ],
          thresholds: [
            "Typical UK DCC publish lag: 30–60 minutes; automatic gap-healing lookback: 3–7 days."
          ],
          sourceFiles: ["src/smart-meter.mjs", "src/insights.mjs"]
        },
        related: ["settings-smart-meters", "boiler-health-and-fuel", "learned-physics-and-flow-sim"]
      },
      {
        id: "boiler-health-and-fuel",
        category: "insights",
        badge: "Everyday",
        title: "Boiler Health & Multi-Fuel Gas Breakdown",
        labTitle: "7-Day Gas Disaggregation (Space/DHW/Hob/Standby) & 5 CUSUM Fault Detectors",
        keywords: ["boiler health", "fault", "short cycling", "sludge", "trv", "stuck", "gas breakdown", "hot water", "dhw", "hob", "cooking", "cusum"],
        summary: "Watches quietly for early signs of boiler or radiator trouble and (with a smart meter) splits your weekly gas bill into Heating, Hot Water, Cooking, and Standby.",
        whatItDoes: [
          "• Boiler Health Checks: Keeps an eye out for five common heating problems—frequent rapid boiler stop-starting (short-cycling), a stuck-open radiator valve heating a room that didn't ask for heat, sluggish radiators (possible trapped air or sludge), gradual boiler efficiency drop, and sudden new draughts.",
          "• Multi-Fuel Gas Breakdown (with Smart Meter): Splits your last 7 days of metered gas into four clear buckets: Space Heating (radiators), Hot Water (showers/taps), Gas Hob/Oven cooking, and Boiler Standby trickle."
        ],
        whenToUse: [
          "Glance at the green 'Healthy' badge for peace of mind—you only need to take action if a warning appears.",
          "Use the 7-day Gas Breakdown to understand how much of your gas bill is actually keeping your home warm versus taking hot showers or cooking."
        ],
        howItBehaves: [
          "Unbound Heat avoids alert fatigue: only urgent hardware issues (like rapid short-cycling or a stuck-open radiator valve) send an immediate phone alert if notifications are on.",
          "Slow, gradual changes (like minor radiator sluggishness over several weeks) are summarised calmly inside your Weekly Digest instead of waking you up."
        ],
        tip: "If you add a direct boiler bridge (EMS-ESP / OpenTherm) later, the heating vs. hot-water split becomes even sharper because the boiler reports hot-water firing directly.",
        lab: {
          summary: "7-day thermostat-aligned gas disaggregator + 5 statistical CUSUM fault detectors (short-cycling, passing/stuck-open TRV, radiator sludge/airlock, efficiency scale drift, envelope draught leak).",
          mechanism: [
            "Disaggregation aligns half-hourly metered gas intervals with multi-room thermostat heating duty, electricity co-occurrence (detecting hob/oven + extractor/kettle cooking spikes), and baseline standby consumption; overrides cleanly with single-source aggregateBoilerTelemetrySlots() (flow-dependent modulation integration cross-checked against 0.01 kWh nrg_heat_kwh/nrg_dhw_kwh counters) when a boiler bus is connected.",
            "Acute hardware faults (short-cycling — directly counted via hardware heat_starts / 30s boiler_telemetry when connected — and boiler-bus-gated passing valve with 5-minute post-setback thermal-inertia grace) emit immediate push alerts with cooldown deduplication; slow drift detectors (including 2-node settled >= 120m post-shutoff directional-wind-normalized nightly envelope_leak CUSUM over 60-day history) log to fdd_incidents and roll into the Weekly Digest."
          ],
          thresholds: [
            "Disaggregation window: rolling 7 days; envelope_leak lookback: 60 days (>= 120m post-shutoff settled nighttime episodes); resolved fdd_incidents pruned after 365 days."
          ],
          sourceFiles: [srcMod("fdd"), srcMod("boiler-bus")]
        },
        related: ["smart-meter-insights", "grid-carbon-and-care", "settings-notifications"]
      },
      {
        id: "learned-physics-and-flow-sim",
        category: "insights",
        badge: "Thermal Lab",
        title: "Learned Home Heating Speed & Boiler Dial Simulator",
        labTitle: "Adaptive 2-Node Thermal Physics Engine & BS EN 442 Flow Temp Simulator",
        keywords: ["learned", "physics", "heat-up", "cool-down", "recalibrate", "flow temp", "simulator", "boiler dial", "condensing", "return temp", "en442"],
        summary: "Shows how fast your home warms up and cools down—and lets you preview what happens to your gas bills and warm-up speed before turning your boiler's radiator dial.",
        whatItDoes: [
          "• Learned Home Thermal Physics: Automatically measures how fast your home warms up when the boiler fires and how slowly it cools down at night. These real measurements power accurate pre-heating and Quick Boost timers.",
          "• Boiler Flow Temp Simulator (Thermal Lab): Slide the boiler dial preview between 40°C and 75°C to see the expected return-water temperature, condensing efficiency %, warm-up speed, and estimated monthly gas savings—plus an automatic warning if a setting would be too weak on a freezing winter day."
        ],
        whenToUse: [
          "You do not need to touch 'Recalibrate' normally—Unbound Heat updates automatically whenever new cooldowns or smart-meter readings arrive. Tap Recalibrate if you just connected a smart meter or changed your boiler dial and want a fresh pass immediately.",
          "Use the Boiler Flow Temp Simulator before physically adjusting the radiator temperature dial on your boiler so you can pick the lowest efficient setting that still warms your flat comfortably."
        ],
        howItBehaves: [
          "During your first few days, the badge shows 'Prior' (using sensible estimates for your home size). After several overnight cooldowns and heating cycles, confidence rises automatically as real measurements take over.",
          "Moving the Flow Temp Simulator slider is purely a preview—it does not change your boiler or your saved Boiler Flow Temp setting."
        ],
        tip: "For most UK condensing combi boilers in flats, setting the physical central-heating dial around 50–58°C strikes a great balance between cosy warm-up speed and high condensing efficiency.",
        lab: {
          summary: "2-node cooldown 8-iteration MAD-Huber IRLS MAP wind regression + 7-stage orthogonal recursive calibrator (watermark-gated, prequential out-of-sample scoring) + BS EN 442 LMTD/ΔT_w radiator simulator.",
          mechanism: [
            "Cooldown regression strips directional wind infiltration and internal gains to isolate calm HTC and thermal capacitance without drifting on static data (event-driven watermark gate); when a direct boiler bus is connected, aggregateBoilerTelemetrySlots() bridges lagged DCC hours with 0h-lag pure-CH slots and cleans overlapping DCC DHW/hob bursts while keeping Stage 6 non-heating baselines strictly on whole-flat SMETS2 DCC.",
            "simulateFlowTemperature() derives radiatorRatedKwAtDt50 via deriveRadiatorRatedKwAtDt50(), solves coupled radiator ΔT_w / LMTD output Φ = Φ_50 · (ΔT_w / 50)^1.3 via 24-step monotone bisection with Second-Law T_ret <= T_flow guard, evaluates the smooth Nesta/Salford HHV condensing curve, and flags underpowered radiators at cold design conditions."
          ],
          equations: [
            "Φ(T_flow) = Φ_50 · (ΔT_w / 50)^1.3   (BS EN 442 standard radiator exponent n = 1.3)",
            "Condensing zone: T_ret < 54°C  (η_HHV rises from ~84% at 70°C flow to ~91% at 58°C flow)"
          ],
          thresholds: [
            "Simulator range: 40°C–75°C; hydraulic balance advisor also monitors radiator return performance.",
            "POST /api/physics/calibrate with { force: true } refreshes both the 7-stage recursive calibrator and the 2R2C EKF-MLE twin (resetting legacy Fisher lock-in) and immediately invalidates the cached 24h eMPC plan."
          ],
          sourceFiles: ["src/physics-learner.mjs", "src/energy.mjs", "src/insights.mjs"]
        },
        related: ["optimal-settings-advisor", "what-if-savings-coach", "home-at-a-glance"]
      },
      {
        id: "grid-carbon-and-care",
        category: "insights",
        badge: "Everyday",
        title: "Grid Carbon, Heating Care & Decision Log",
        labTitle: "Grid Carbon (UK NESO / HA Carbon Sensor), Maintenance Trackers & SQLite Audit Log",
        keywords: ["grid", "carbon", "electricity maps", "boiler care", "service", "radiator", "bleed", "pressure", "maintenance", "activity log", "history"],
        summary: "Tracks how green local electricity is right now (via UK NESO or a Home Assistant carbon entity), counts down to your annual service and radiator check, and keeps a complete diary of every action.",
        whatItDoes: [
          "• Grid Carbon & Heating Care: Shows how clean regional electricity is right now (in grams of CO₂ per kWh—automatically via UK National Grid ESO for GB postcodes, or via any Home Assistant carbon sensor such as Electricity Maps worldwide), tracks your total heating hours toward a periodic pressure and radiator-bleed check, and counts down to your annual service.",
          "• Decision & Activity Log: A plain chronological diary of every schedule switch, Quick Boost, Auto-Away change, Open Window pause, and alert sent."
        ],
        whenToUse: [
          "Enter your last service date in Settings → Boiler Specs, Tariff & Watchdog so you get a gentle reminder when your yearly service is coming up.",
          "When your runtime reaches your radiator-check milestone (default 500 hours), check system pressure (~1–1.5 bar cold) and bleed any cold radiator tops, then tap 'Mark Boiler Pressure & Radiators Checked'.",
          "Scroll the Decision & Activity Log whenever you want to review what happened earlier today or last night."
        ],
        howItBehaves: [
          "Grid Carbon information is shown for awareness on gas boilers, and automatically shifts heating ONLY on heat pumps or electric tariffs (never wasting gas).",
          "Recent events stay stored locally in SQLite for up to 12 months while your temperature and smart-meter readings are kept with unlimited history."
        ],
        tip: "Bleeding trapped air out of radiators once a winter keeps tops warm and helps your boiler or heat pump run at lower flow temperatures.",
        lab: {
          summary: "Dual-provider Grid Carbon service (GB NESO API + local HA gCO₂/kWh entity via HomeAssistantBridge), cumulative heating-hour maintenance tracker, and SQLite events audit trail.",
          mechanism: [
            "Grid shifting in src/grid.mjs enforces heatingSource !== 'gas_boiler' guard so carbon shifting never burns extra flat-rate gas, and routes gridOpt.provider ('auto' | 'uk_neso' | 'ha_carbon_sensor') cleanly.",
            "Maintenance tracker integrates active heating runtime from heating_totals against maintenance.bleedCheckHours and compares today against maintenance.lastServiceDate + 365d."
          ],
          thresholds: [
            "Default radiator/pressure check interval: 500 heating hours (configurable 100–2000h); annual service reminder: 365 days."
          ],
          sourceFiles: ["src/grid.mjs", "src/db.mjs", "src/automation.mjs"]
        },
        related: ["boiler-health-and-fuel", "settings-boiler-tariff", "priority-order"]
      }
    ]
  },
  {
    id: "settings-comfort-and-automation",
    category: "settings",
    title: "6. Fine-Tuning Comfort & Automation (Settings Tab)",
    subtitle: "Configuring rooms, phones, location, open-window detection, home insulation, and tariffs.",
    articles: [
      {
        id: "settings-rooms-follow-me",
        category: "settings",
        badge: "Everyday",
        title: "Rooms, Thermostat Drivers, Bindings & Follow-Me Steering",
        labTitle: "ThermostatHub Drivers, Integer Bindings, Override Authority, Master Relay & Follow-Me",
        keywords: ["rooms", "pair", "trv", "driver", "home assistant", "mqtt", "hybrid", "binding", "enforce", "manual hold", "offset", "schedule offset", "master relay", "aggregated", "independent", "follow-me", "sensor steering"],
        summary: "Manage Matter, Home Assistant, MQTT, or Hybrid rooms and sensors, pick Manual Hold vs. Enforce override authority, shift individual rooms warmer/cooler, and configure Follow-Me steering.",
        whatItDoes: [
          "• Active Thermostat Driver & Bindings: Switch between Matter-over-Thread, Home Assistant (climate.*), MQTT (Zigbee2MQTT / ESPHome / Shelly), Hybrid (mix multiple drivers in one home), or Demo Mode. Use 'Discover HA Entities' or '+ Add Binding' to link external thermostats or passive room sensors.",
          "• Override Authority (Manual Hold vs. Enforce): 'Manual Hold' (default) respects physical wall-dial or vendor-app changes; 'Enforce' automatically re-asserts Unbound Heat's target on thermostats with stubborn built-in schedules.",
          "• Schedule Offset (°C): Shifts an individual room warmer or cooler relative to your global schedule—for example, +1°C for a chilly bathroom or −1°C for a cooler bedroom. (Keep it at 0 for a single-room home; it does NOT recalibrate the sensor's reading.)",
          "• Master Boiler Relay Mode: Keep on 'Independent' if your thermostats/TRVs already trigger your boiler natively. Choose 'Aggregated' if secondary TRVs need Unbound Heat to fire your main boiler relay.",
          "• Sensor Steering Mode (Follow-Me): Choose whether heating follows only the primary thermostat, averages multiple rooms, or follows your Day Sensors by day and Night Sensors at night."
        ],
        whenToUse: [
          "Single-room home with one thermostat? Leave Schedule Offset at 0, Master Boiler Relay on 'Independent', and Sensor Steering on 'Primary thermostat only'.",
          "Mixing e.g. a Matter main thermostat with Zigbee2MQTT or Home Assistant bedroom sensors? Set Active Driver to 'Hybrid' and add your external bindings."
        ],
        howItBehaves: [
          "Follow-Me automatically ignores any room sensor that goes offline or has an open window, and caps how much it boosts so the main room never overheats.",
          "Adding or removing a binding takes effect immediately; remember to tap 'Save All Settings' after changing driver defaults or Follow-Me options."
        ],
        tip: "Schedule Offset changes what temperature a room aims for—not what temperature it reads.",
        lab: {
          summary: "Composite ThermostatHub binding registry (POST /api/thermostat/bindings) with stable integer nodeIds, per-device controlStyle/deadbandC/setpointStepC (0.1/0.5/1.0°C), manual_hold vs enforce echo handling, aggregated relay orchestration, and bounded Follow-Me steering.",
          mechanism: [
            "Persists external HA/MQTT bindings in config.thermostat.bindings[] with auto-allocated integer nodeIds (101+ for non-Matter bindings in hybrid mode) so SQLite tables and /api/*?nodeId=N require zero schema migrations.",
            "Aggregated relay mode fires the primary boiler node when any secondary TRV reports active heating demand; eMPC adapts quantization stepC and coast-down margins to each device's reported controlStyle.",
            "Follow-Me (_applyFollowMeBounded) shifts the primary setpoint by bounded ±3.0°C to satisfy active day/night sensors while excluding stale/open-window sensors, applying a primary overheat ceiling, and engaging a stall shedder if the followed room stops rising."
          ],
          thresholds: [
            "Follow-Me compensation cap: ±3.0°C; write-echo window: 15s; enforce cooldown: 30s; frost floor unconditionally preserved."
          ],
          sourceFiles: ["src/thermostat-hub.mjs", "src/ha-climate-driver.mjs", "src/mqtt-climate-driver.mjs", "src/automation.mjs", "src/matter-client.mjs"]
        },
        related: ["rooms-and-grid", "first-time-setup"]
      },
      {
        id: "settings-presence-geofence",
        category: "settings",
        badge: "Everyday",
        title: "Wi-Fi Presence Phones, Sleep Lock & Geofence Shortcuts",
        labTitle: "LAN Phone Discovery, Overnight Sleep Lock, iOS 18 MAC Handling & Webhook Auth",
        keywords: ["phones", "scan wifi", "sleep lock", "3 am", "ios", "iphone", "mac", "grace period", "geofence", "webhook", "shortcut"],
        summary: "Pick which household phones control Auto-Away, stop overnight deep-sleep false Away alarms, and optionally hook up phone shortcuts for commute warm-up.",
        whatItDoes: [
          "• Scan Wi-Fi Devices & Add Phone: Finds devices currently on your home Wi-Fi so you can pick the phones belonging to people who live in your home.",
          "• Away Grace Period (min): How many minutes all phones must stay disconnected before heating drops to Away (10–15 minutes is a great sweet spot).",
          "• Overnight Sleep Lock: Keeps you marked as Home during your sleeping hours (default 23:00–07:00) so a phone putting its Wi-Fi to sleep at 3 AM never falsely puts the flat into Away mode.",
          "• Strict MAC Binding: Leave this OFF for modern iPhones (iOS 18+) and Android phones that rotate their private Wi-Fi hardware address.",
          "• Pre-Arrival & Geofence Webhooks (Optional): Gives you a private link you can trigger from Apple Shortcuts or Home Assistant when you head home to start warming before you arrive."
        ],
        whenToUse: [
          "Turn ON Auto-Away and Overnight Sleep Lock, add everyone's primary phone, and leave Strict MAC Binding OFF.",
          "Only set up Geofence Webhooks if you want automatic commute warm-up when leaving work (otherwise the 'Heading Home' button in the app works with zero setup)."
        ],
        howItBehaves: [
          "If at least ONE tracked phone is home, the house stays Home. Auto-Away only engages when EVERY tracked phone is away past the grace period.",
          "If you reserve your phone's IP address in your home router settings, local detection becomes even rock-solid."
        ],
        tip: "Never share your Webhook Secret publicly—if you set one, your Shortcut sends it in the 'X-Webhook-Secret' header.",
        lab: {
          summary: "Multi-layer LAN presence configuration with sleep-lock guard window, rotating-MAC tolerance, dashboard POST /api/presence/heading-home, and external POST /api/presence/arriving & /api/presence/geofence webhooks.",
          mechanism: [
            "Discovery scans ARP/NDP neighbour tables and mDNS; runtime polling layers multicast mDNS, TCP/62078 wake probes, ping, and neighbour tables.",
            "In-app 'Heading Home' triggers POST /api/presence/heading-home using normal dashboard/HA-Ingress session auth and strict same-origin CSRF checks, while external Shortcuts/geofence calls to POST /api/presence/arriving and /api/presence/geofence require X-Webhook-Secret header (never query-string ?secret=) verified with constant-time comparison."
          ],
          thresholds: [
            "awayGraceMin: 2–60 min; arrivalHoldMin: 10–180 min."
          ],
          sourceFiles: ["src/presence.mjs", "src/server.mjs"]
        },
        related: ["wifi-presence", "predictive-occupancy"]
      },
      {
        id: "settings-location-window",
        category: "settings",
        badge: "Everyday",
        title: "Location, Currency, °C/°F Units & Open Window Detection",
        labTitle: "Worldwide Geocoding, Locale/Units Boundary, Dual dT + Dew-Point Draught Filter & Manual Hold",
        keywords: ["location", "postcode", "city", "currency", "euro", "dollar", "fahrenheit", "celsius", "units", "timezone", "open window", "draught", "drop threshold", "lookback", "pause", "manual hold", "shower"],
        summary: "Set any city or postcode worldwide for local weather, pick your currency and °C/°F display, pause heating on open-window draughts, and choose how long manual dial changes last.",
        whatItDoes: [
          "• Location, Locale & Units: Search any city or postcode worldwide via Lookup to set coordinates, IANA timezone, currency (£ / € / $ / C$ / A$ / CHF / kr or custom), and °C vs. °F display.",
          "• Open Window Draught Detection: Watches for a sudden cold draught (a sharp drop in both temperature and moisture) and pauses heating automatically so you do not heat the street.",
          "• Manual Hold (min): Sets how long a manual temperature change on the dial or wall thermostat stays active before returning to your normal schedule."
        ],
        whenToUse: [
          "Always set your Location & Units during initial setup—weather, sunrise/sunset solar models, and cost labels depend on them.",
          "Keep Open Window Detection ON; adjust Drop Threshold slightly higher (e.g., 0.8°C) only if you ever get false pauses, or lower (e.g., 0.5°C) for faster reaction.",
          "Set Manual Hold to whatever feels natural—most people like 60 to 180 minutes (1 to 3 hours)."
        ],
        howItBehaves: [
          "Choosing °F converts all screens, charts, notifications, and the rotary dial cleanly (1°F steps), while keeping internal thermal physics and database storage strictly in precise SI °C.",
          "Because Open Window checks both temperature AND air moisture (dew point), steam from a hot shower or bath will NOT falsely pause your heating—while a chilly rainy draught will.",
          "Once you close the window and room temperature begins climbing again, Unbound Heat automatically resumes heating early instead of waiting for the full pause timer."
        ],
        tip: "If you have magnetic window contact sensors in Home Assistant, connecting the Home Assistant Bridge upgrades this to instant 0-second shutoff the moment a window opens.",
        lab: {
          summary: "Open-Meteo worldwide geocoding (POST /api/location/lookup with locale auto-suggestion), UI/prose-only currency & °C/°F formatting (src/units.mjs & public/js/units.mjs), plus per-room open-window detector.",
          mechanism: [
            "All SQLite tables, 2R2C EKF, eMPC, FDD, and energy accounting remain strictly SI (°C, kW, kWh, minor currency units); currency and °C/°F conversions occur exclusively at the I/O and UI boundaries.",
            "Open Window rejects brief hot-shower humidity/temperature transients by requiring cold-air signature rather than steam dissipation, and auto-releases early on sustained indoor temperature recovery."
          ],
          thresholds: [
            "Drop threshold: 0.2–3.0°C; lookback: 2–30 min; pause duration: 5–120 min; manual hold: 15–480 min."
          ],
          sourceFiles: ["src/units.mjs", "public/js/units.mjs", "src/weather.mjs", "src/automation.mjs", "src/energy.mjs"]
        },
        related: ["dial-and-manual-hold", "weather-and-air-health", "settings-optional-bridges"]
      },
      {
        id: "settings-home-profile",
        category: "settings",
        badge: "Everyday",
        title: "Home Thermal Profile & Smart Saving Toggles",
        labTitle: "Building Fabric Priors (HTC, C_th, f_Rsi) & Control Optimisations",
        keywords: ["thermal profile", "home type", "floor area", "boiler flow", "wall construction", "top floor", "pre-heat", "solar", "coast-in", "anti-overshoot", "optimal stop", "grid shifting"],
        summary: "Tell Unbound Heat a few basic facts about your home and pick which automatic comfort and money-saving helpers you want turned on.",
        whatItDoes: [
          "Describing your home (Flat/House, Floor Area in m², Storey, Wall Construction, Top Floor, and Boiler Flow Temp) gives Unbound Heat a smart starting point from day one—before it even finishes learning from your sensors.",
          "The five smart switches fine-tune everyday comfort and efficiency:",
          "• Adaptive Pre-Heating & Wind Compensation: Starts warming slightly earlier on frosty or windy mornings so your room hits your target right on time.",
          "• Facade Direct Solar Anti-Overshoot: Gently dials heating back on bright sunny afternoons so sunshine warms your room for free without overheating.",
          "• Thermal-Inertia Anti-Overshoot (Coast-In): Stops the boiler a touch early when the room is warming rapidly so hot radiators coast smoothly right onto your target instead of overshooting.",
          "• Optimal Stop (Coast Before Setback): Switches heating off slightly before bedtime or a scheduled drop so your home coasts down naturally using warmth already in the radiators.",
          "• Dynamic Grid Carbon / Agile Thermal Shifting: Only for heat pumps or dynamic electricity tariffs—pre-warms slightly during cheap/green electricity windows."
        ],
        whenToUse: [
          "Fill in your home details accurately once—especially Floor Area, Wall Construction, Top Floor, and Boiler Flow Temp (match the central-heating number shown on your boiler's front display).",
          "Most homes do best with Adaptive Pre-Heat, Facade Solar, Anti-Overshoot Coast-In, and Optimal Stop all turned ON.",
          "Leave Grid Shifting OFF if you have a gas boiler (the app safely ignores it for gas anyway)."
        ],
        howItBehaves: [
          "Max Pre-Heat limits how early morning warm-up is ever allowed to start (so the boiler never fires in the middle of the night).",
          "Solar Trim controls how much (0.5°C–2.0°C) heating backs off during bright direct sun."
        ],
        tip: "Whenever you turn the physical radiator temperature dial on your boiler, update 'Boiler Flow Temp (°C)' here too so cost estimates and efficiency advice stay spot-on.",
        lab: {
          summary: "Sets Bayesian thermal priors (HTC, thermal capacitance C_th, wall f_Rsi for ISO 13788) and gates deterministic schedule modifiers in HeatingAutomationEngine.",
          mechanism: [
            "Wall construction ('insulated' | 'solid_brick' | 'uninsulated_concrete') + isTopFloor select f_RsiMidFloor vs. f_RsiTopFloor for dynamic cold-corner surface temperature.",
            "Coast-In monitors OLS rise slope (rateCPerHr >= 0.8°C/h, netRise >= 0.15°C) within learned overshoot margin, stepping target down 0.5°C with a 12-min latch and 15-min release cooldown.",
            "Optimal Stop computes coast lead time before downward schedule transitions using learned coolDownRateCPerHr."
          ],
          thresholds: [
            "Floor area: 15–500 m²; Boiler flow: 30–80°C; Max pre-heat: 15–240 min; Solar trim: 0.0–3.0°C."
          ],
          sourceFiles: ["src/config.mjs", "src/automation.mjs", "src/energy.mjs", "src/hygrothermal.mjs"]
        },
        related: ["learned-physics-and-flow-sim", "optimal-settings-advisor", "weather-and-air-health"]
      },
      {
        id: "settings-boiler-tariff",
        category: "settings",
        badge: "Everyday",
        title: "Heating System, Global Tariffs, Carbon & Watchdog",
        labTitle: "Heating Source Presets, Global Dynamic Tariff Engine (HA/ToU/Octopus), Carbon & Watchdogs",
        keywords: ["boiler", "preset", "tariff", "nordpool", "tibber", "entsoe", "amber", "gas rate", "standing charge", "octopus", "agile", "cosy", "tou", "watchdog", "gas hob", "valve exercise", "service date", "heat pump", "carbon"],
        summary: "Tell the app what heats your home, pick a neutral or brand preset, configure your local tariff (fixed, ToU, Home Assistant dynamic price sensor, or UK Octopus), and enable safety watchdogs.",
        whatItDoes: [
          "• Heating Source & System Preset: Pick Gas Condensing Boiler, Heat Pump, or Direct Electric—with neutral generic presets (24/30kW Combi, 18kW System, 7/12kW ASHP, Direct Electric) plus major brand presets—and whether your thermostat uses On/Off Relay or Digital Modulating control.",
          "• Tariff Mode & Global Price Sensors: Enter your fixed fuel price and standing charge, configure a 3-Band Time-of-Use schedule, connect a Home Assistant Tariff Sensor (Nord Pool, ENTSO-E, Tibber, Amber Electric) for 24h dynamic price shifting, or select UK Octopus Tracker/Agile/Cosy.",
          "• Grid Carbon Provider: Uses UK National Grid ESO automatically in GB, or connects any Home Assistant gCO₂/kWh entity (e.g., Electricity Maps) worldwide for heat-pump / electric low-carbon shifting.",
          "• Boiler Fault & Offline Watchdog: Alerts you if a room keeps asking for heat without warming (e.g. lost pressure or tripped heat source) or if a thermostat drops offline.",
          "• Gas Hob Flag & Summer TRV Valve Exercise: Separates cooking gas from heating, and gently exercises smart radiator valve pins after 30 idle summer days."
        ],
        whenToUse: [
          "Enter your current gas/electricity tariff from your energy bill (or map your HA price sensor) so every cost and savings figure reflects your real local prices.",
          "Keep Boiler Fault & Offline Watchdog ON—it is one of the best peace-of-mind features in winter.",
          "Turn ON Summer TRV Valve Exercise if you have smart radiator valves (TRVs)."
        ],
        howItBehaves: [
          "Selecting a Generic or brand Preset automatically fills in realistic minimum and maximum heating output (kW) while Unbound Heat learns your home's true response.",
          "UK-specific Ofgem Price Cap / Octopus tariff comparisons are automatically gated to GBP + Great Britain locations so non-UK homes never see irrelevant UK benchmarks."
        ],
        tip: "Not sure what your Thermostat Wiring is? Standard 230V wall relays are 'Relay On/Off (TPI Switched Live)' unless you explicitly wired a modulating OpenTherm, EMS, or eBUS controller.",
        lab: {
          summary: "Configures heatingSource ('gas_boiler'|'heat_pump'|'electric_direct'), neutral/brand BOILER_PRESETS, controlType, global tariff engine (fixed, ha_tariff_sensor, tou_static, octopus_*), gridOpt.provider ('auto'|'uk_neso'|'ha_carbon_sensor'), and watchdogs.",
          mechanism: [
            "ha_tariff_sensor mode parses live state and forecast arrays (raw_today, raw_tomorrow, prices, data) from Nord Pool, ENTSO-E, Tibber, and Amber Electric HA integrations directly into SQLite tariff_rates and eMPC's 24h price vector.",
            "Boiler Fault Watchdog tracks sustained heating demand without positive indoor dT over faultWatchdogMin; Offline Watchdog alerts after offlineAlertMin without thermostat telemetry.",
            "Valve Exercise commands a 3-minute full stroke on idle TRVs after 30 days of zero summer firing."
          ],
          thresholds: [
            "Fault watchdog: 10–240 min; Offline alert: 5–240 min; Radiator check: 100–2000h; Valve exercise trigger: 30d idle → 3m stroke."
          ],
          sourceFiles: ["src/config.mjs", "src/energy.mjs", "src/grid.mjs", "src/automation.mjs"]
        },
        related: ["grid-carbon-and-care", "boiler-health-and-fuel", "settings-notifications"]
      }
    ]
  },
  {
    id: "meters-alerts-and-hardware",
    category: "settings",
    title: "7. Smart Meters, Alerts & Optional Hardware (Settings Tab)",
    subtitle: "Connecting UK smart meters, phone alerts, optional enthusiast bridges, and encrypted backups.",
    articles: [
      {
        id: "settings-smart-meters",
        category: "settings",
        badge: "Optional",
        title: "Connecting UK Smart Meters (Hildebrand Bright)",
        labTitle: "Glowmarkt DCC Smart Meter Setup & Boiler Output Auto-Calibration",
        keywords: ["bright", "hildebrand", "glowmarkt", "smart meter", "smets2", "smets1", "email", "password", "auto-calibrate"],
        summary: "Pull your real UK half-hourly gas and electricity readings through the free Hildebrand Bright app—working with almost any UK energy supplier.",
        whatItDoes: [
          "Connects Unbound Heat directly to your free Hildebrand Bright account (the UK DCC smart-meter service) so the app sees your actual gas and electricity use every 30 minutes.",
          "With 'Auto-calibrate Boiler Output' ticked, Unbound Heat uses your real gas readings to fine-tune its cost estimates automatically."
        ],
        whenToUse: [
          "Great for any UK home with a working SMETS2 (or DCC-enrolled SMETS1) smart meter.",
          "First download the free 'Bright' app by Hildebrand on your phone, verify your meters there, and then enter the same Bright email and password here."
        ],
        howItBehaves: [
          "Tap 'Save Smart Meter & Sync Now'—your Gas and Electricity Resource IDs are discovered automatically, so you can leave those boxes blank.",
          "Your Bright login stays strictly inside your own local database and is hidden (redacted) from the screen once saved."
        ],
        tip: "You do not need to buy any extra hardware for Bright—it works over the internet with your existing smart meter for free.",
        lab: {
          summary: "Glowmarkt DCC REST integration with automatic virtual-entity resource discovery, redacted secret storage, and closed-loop 7-stage kW calibration.",
          mechanism: [
            "Authenticates directly from your local host to Glowmarkt DCC API, stores token/credentials locally with redactConfigSecrets() masking in GET /api/status, and preserves existing secrets on blank UI saves.",
            "Auto-calibration feeds slot-aligned metered gas intervals into src/physics-learner.mjs."
          ],
          thresholds: [
            "Half-hourly interval granularity; credentials never logged or exposed in redacted backups."
          ],
          sourceFiles: ["src/smart-meter.mjs", "src/config.mjs", "src/physics-learner.mjs"]
        },
        related: ["smart-meter-insights", "boiler-health-and-fuel"]
      },
      {
        id: "settings-notifications",
        category: "settings",
        badge: "Optional",
        title: "Push Notifications & Choosing Your Alerts",
        labTitle: "Zero-Dependency Push Dispatcher (ntfy / Telegram / Discord) & SSRF Protection",
        keywords: ["notifications", "alerts", "push", "ntfy", "telegram", "discord", "webhook", "weekly digest", "test alert"],
        summary: "Get helpful alerts on your phone if your boiler has a problem, a window is left open, frost protection kicks in, or you want a weekly summary.",
        whatItDoes: [
          "Sends alerts directly to your phone using your choice of free service: ntfy.sh (easiest—just install the ntfy app and pick a private topic name), Telegram Bot, or Discord / Webhook.",
          "Checkboxes let you choose exactly which events you care about: Boiler fault, Frost guard, Open window, Condensation risk, Offline/Battery, Home/Away, Weekly digest, Pre-arrival, and Maintenance."
        ],
        whenToUse: [
          "Recommended for everyone: enable at least Boiler fault, Frost guard, Offline/Battery, Maintenance, and Weekly digest so you only hear from the app when it genuinely matters.",
          "Leave Home/Away and Open window unchecked if you prefer fewer everyday pings."
        ],
        howItBehaves: [
          "Tap 'Save & Test Alert' to verify your phone receives alerts right away.",
          "Built-in cooldowns stop Unbound Heat from spamming your phone repeatedly about the same event."
        ],
        tip: "ntfy.sh takes about 60 seconds to set up: pick a long random topic name (like 'https://ntfy.sh/flat-heat-9x4k2m') so nobody else can guess it, and subscribe to that same topic in the ntfy phone app.",
        lab: {
          summary: "Zero-dependency outbound push dispatcher with 128-bit IPv6 / RFC 6890 DNS-pinned SSRF protection, exponential failure backoff, and SQLite-persisted cooldown deduplication.",
          mechanism: [
            "Resolves target hostnames before connection and blocks loopback, RFC 1918, link-local, CGNAT, and IPv6 ULA/mapped-IPv4 private ranges to prevent SSRF.",
            "All URLs and tokens are redacted in API responses and clearable via explicit clear flags."
          ],
          thresholds: [
            "Persisted per-event-type cooldowns prevent alert storms across restarts."
          ],
          sourceFiles: ["src/notifications.mjs", "src/config.mjs"]
        },
        related: ["boiler-health-and-fuel", "settings-boiler-tariff"]
      },
      {
        id: "settings-optional-bridges",
        category: "settings",
        badge: "Advanced Hardware",
        title: "Optional Hardware, 5-Protocol Boiler Bus & Global Meter Bridges",
        labTitle: "Local Bridges: MQTT 3.1.1, 5-Protocol Boiler/HP Bus, HA Energy, Generic MQTT Meter, Glow CAD, Octopus, Solar PV & HA",
        keywords: ["bridges", "mqtt", "ems-esp", "opentherm", "ebusd", "vaillant", "worcester", "heat pump", "cop", "ha energy", "p1", "dsmr", "shelly", "glow cad", "octopus", "solar", "pv", "home assistant", "window sensor", "hardware", "optional"],
        summary: "Completely optional local bridges—connect a 5-protocol boiler/heat-pump bus, global Home Assistant or MQTT smart meters (P1/DSMR, Shelly EM, Emporia), Solar PV, or Home Assistant window sensors.",
        whatItDoes: [
          "Everything in this section is 100% optional. Enable only what matches your local home gear:",
          "• Local MQTT 3.1.1 Broker: Zero-dependency broker connection for MQTT thermostats, boiler buses, local meters, or Solar PV inverters.",
          "• Direct Boiler / Heat-Pump Bus (5 Protocols): Connects locally to EMS-ESP (Bosch/Worcester/Buderus), OpenTherm (OTGW/OpenTherm-ESP), eBUSd (Vaillant/Saunier Duval/Glow-worm), Home Assistant Heat Source entities (incl. live Heat-Pump COP), or Generic JSON HTTP/MQTT gateways—powering Live Telemetry cards, 0-hour-lag Space Heating & Hot Water energy accounting, burner-synced dials, and optional opt-in condensing/weather-compensated flow control.",
          "• Home Assistant Energy & Generic MQTT Smart Meters: Pull cumulative gas (kWh/Wh/m³ with editable calorific conversion factor) and electricity readings locally from HA Energy entities, EU P1/DSMR dongles, Shelly EM, Emporia, Tibber Pulse, or CT clamps—plus UK Glow CAD 10s MQTT.",
          "• Octopus Account Sync & Solar PV Excess Export Dump: Automatically imports UK Octopus rates, or stores free surplus Solar PV power as extra warmth on heat-pump / electric homes.",
          "• Home Assistant Bridge: Connects to Home Assistant for instant 0-second window-sensor shutoff, HA person presence, climate.* thermostats, and energy/tariff/carbon entities."
        ],
        whenToUse: [
          "Skip completely if you only want thermostat control—Unbound Heat already works great without any bridges.",
          "Enable only the specific bridge(s) matching hardware you run on your local network."
        ],
        howItBehaves: [
          "Safety first: flow-temperature control is strictly opt-in (read-only telemetry by default). If any Boiler/Heat-Pump Bus loses telemetry or its physical bus disconnects, Unbound Heat immediately hands control back to your heat source's built-in dial/curve, raises a Watchdog alert banner, and sends a push notification.",
          "For security, all local bridges only talk to devices on your own home network (private LAN / localhost / HA Supervisor) by default."
        ],
        tip: "Remember to tap 'Save All Settings' after enabling or editing any bridge.",
        lab: {
          summary: "Zero-dependency local bridge suite: pure-JS MQTT 3.1.1, unified 5-protocol Boiler/HP Bus (ems_esp, opentherm, ebusd, ha_heat_source, generic_json), ha_energy & generic_mqtt_meter 30m SQLite meters, Glow CAD 10s parser, Octopus GraphQL sync, Solar PV mass-dump, and HA WebSocket bridge.",
          mechanism: [
            "Boiler Bus (src/boiler-bus.mjs) normalizes flowTempC, returnTempC (or EN 442 ΔT estimate), modulation %, liveCop (thermalKw / elecKw for heat pumps), heatingActive vs dhwActive, pressure, flue temp, and energy/heat_starts counters across all 5 protocols into the τ_rad=10m hydronic-lagged live EKF, 0h-lag offline EKF & physics calibration, FDD disaggregation & hardware short-cycling detection, and Live Telemetry cards. Supports opt-in absolute flow-temp control (autoModulateFlow: false by default) via EMS-ESP, OpenTherm, eBUSd FlowTempDesired, HA number.set_value/climate.set_temperature, or Generic JSON template, with shared stale fail-safe reversion and 15–30s startup grace.",
            "Local Meter adapters (src/local-meter.mjs) ingest Glow CAD 10s MQTT, ha_energy HA sensors, and generic_mqtt_meter topics (prototype-pollution-safe dot-paths, kWh/Wh/m³ scaling with configurable gasM3ToKwh) into 30-minute SQLite meter_readings.",
            "Home Assistant Bridge (src/ha-bridge.mjs) authenticates via SUPERVISOR_TOKEN (strictly scoped to http://supervisor/core) or LLAT over /api/websocket for 0s binary_sensor window shutoff, person.* OR-fused presence, climate.* control, and GET /api/bridges/ha/entities discovery.",
            "All local bridges enforce RFC 1918 / loopback / .local / supervisor allowlist via DNS-pinned resolvePinnedLocalHost() and pinnedLocalHttpRequest (allowRemote: false by default)."
          ],
          thresholds: [
            "Boiler bus DB persist: jitter-tolerant 80% of HTTP poll (10–25s) / 30s MQTT; startup grace: 15–30s; steady-state flow keep-alive: 60s; hydronic lag τ_rad: 10 min; Solar PV dump skipped strictly when heatingSource === 'gas_boiler'."
          ],
          sourceFiles: ["src/mqtt-client.mjs", "src/boiler-bus.mjs", "src/local-meter.mjs", "src/ha-bridge.mjs"]
        },
        related: ["learned-physics-and-flow-sim", "boiler-health-and-fuel", "settings-location-window"]
      },
      {
        id: "settings-backup-and-app",
        category: "settings",
        badge: "Everyday",
        title: "Backups, Migration, Appearance & Installing as an App",
        labTitle: "UHBK3 AES-256-GCM Streaming Backups, Diagnostics & Standalone PWA",
        keywords: ["backup", "export", "import", "restore", "encrypted", "redacted", "diagnostics", "migrate", "raspberry pi", "appearance", "theme", "pwa", "install"],
        summary: "Safely save a copy of all your schedules, learned home history, and settings—switch themes—or install Unbound Heat onto your phone's home screen.",
        whatItDoes: [
          "• Export Redacted Backup: Saves all your schedules, settings, and history WITHOUT passwords or tokens (safe for sharing or checking).",
          "• Export Encrypted (Secrets): Saves EVERYTHING—including passwords, smart-meter logins, and webhook tokens—locked with a passphrase you choose. Ideal for moving to a new Raspberry Pi or server.",
          "• Import Backup: Restores a saved backup cleanly.",
          "• Diagnostics: Downloads a privacy-safe technical health snapshot if you ever need troubleshooting help.",
          "• Appearance & Install as Standalone App: Choose System, Light, or Dark theme, and install Unbound Heat on your phone so it opens full-screen without a browser address bar."
        ],
        whenToUse: [
          "Take an Encrypted Backup before moving Unbound Heat to a new computer or Raspberry Pi, or once every few months for peace of mind.",
          "Use 'Install Unbound Heat App' on your phone for the cleanest everyday experience."
        ],
        howItBehaves: [
          "Restoring an encrypted backup asks for the exact passphrase you used when creating it—keep that passphrase somewhere safe (like a password manager), because Unbound Heat cannot recover a lost passphrase."
        ],
        tip: "On iPhone/iPad Safari, tap the Share button and choose 'Add to Home Screen' to install as a full-screen app.",
        lab: {
          summary: "Streaming gzipped NDJSON backup/restore with UHBK3 AES-256-GCM authenticated encryption (scrypt key derivation + GCM header AAD) and full SQLite table coverage.",
          mechanism: [
            "Preserves settings, schedules, readings, events, thermal_samples, heating_totals, meter_readings, ekf_state, mpc_shadow_runs, boiler_telemetry, fdd_incidents, occupancy_histograms, and tariff_rates.",
            "Import supports legacy JSON, encrypted JSON, and streaming gzipped UHBK3 NDJSON seamlessly with atomic SQLite ATTACH DATABASE '' AS restore_stage cutover and destination-bound secret clearing on redacted restores."
          ],
          thresholds: [
            "SQLite WAL mode (user_version = 3) with startup PRAGMA quick_check surfaced at GET /healthz (503 on DB failure); unlimited retention for readings/meter_readings/thermal_samples with bounded daily pruning for tariff_rates (> 400d), events & resolved fdd_incidents (> 365d), boiler_telemetry (> 60d), and mpc_shadow_runs (> 30d)."
          ],
          sourceFiles: ["src/db.mjs", "public/js/backup-io.mjs", "src/server.mjs"]
        },
        related: ["getting-started", "troubleshooting"]
      }
    ]
  },
  {
    id: "scenarios-and-faq",
    category: "faq",
    title: "8. Common Scenarios, Troubleshooting & Glossary",
    subtitle: "Quick answers to everyday questions and plain-English translations of technical labels.",
    articles: [
      {
        id: "common-scenarios",
        category: "faq",
        badge: "Everyday",
        title: "Everyday Cheat Sheet: What Should I Tap?",
        labTitle: "Operational Recipes & Recommended Feature Combinations",
        keywords: ["cheat sheet", "scenarios", "cold", "holiday", "wfh", "save money", "guests", "recipes", "how do i"],
        summary: "Quick recipes for the six most common everyday situations—so you always know the fastest button to tap.",
        whatItDoes: [
          "• Feeling chilly right now? Tap a Quick Boost chip ('30 min' or '+1.0°') on the Control tab.",
          "• Room says 20°C but feels cool after a cold night? Switch to Thermal Lab → Insights and turn on 'Operative Cold-Wall Comfort Boost (+0.5°C)'.",
          "• Working from home today or tomorrow? Toggle 'WFH Schedule' for today (resets at midnight) or set 'Tomorrow Override → WFH schedule'.",
          "• Going away on holiday? Tap 'Holiday' in Operating Mode and enter your return date and time so the flat is warm when you walk back in.",
          "• Friends or pets staying while you are out? Switch Wi-Fi Presence to 'Force Home' so Auto-Away does not turn heating off on them.",
          "• Want lower gas bills without sacrificing comfort? Open Insights → Optimal Settings Advisor and the 30-Day What-If Savings Coach."
        ],
        whenToUse: [
          "Bookmark this page mentally whenever you want the quickest way to handle an unusual day without rewriting your permanent schedule."
        ],
        howItBehaves: [
          "All temporary actions (Quick Boost, Manual Hold, WFH today, Tomorrow Override, Timed Eco/Off, and Holiday Return) clean up automatically so your home always returns to normal on its own."
        ],
        tip: "Whenever you want to cancel any boost, hold, or temporary change right away, just tap 'Resume Auto' under the dial.",
        lab: {
          summary: "Recommended baseline configuration for UK condensing gas boiler flats vs. heat pumps.",
          mechanism: [
            "Condensing Gas Boiler baseline: Flow Temp 52–58°C (verified via 0°C design-day check), Adaptive Pre-Heat + Coast-In + Optimal Stop + Facade Solar ON, Grid Shifting OFF, eMPC Shadow → Balanced once validated.",
            "Heat Pump / Dynamic Electric baseline: Low flow temp, Grid Shifting ON (Agile/Cosy), eMPC Balanced/Eco with non-zero Carbon Weight, Solar PV Dump ON if inverter export MQTT is available."
          ],
          thresholds: [
            "Optimal Advisor verifies every recommendation against your learned HTC and VTT safety floor."
          ],
          sourceFiles: [srcMod("insights"), srcMod("empc")]
        },
        related: ["priority-order", "operating-modes", "optimal-settings-advisor"]
      },
      {
        id: "troubleshooting",
        category: "faq",
        badge: "Safety",
        title: "Troubleshooting & Frequently Asked Questions",
        labTitle: "Diagnostic Playbook, Fail-Safes & Offline Resilience",
        keywords: ["troubleshoot", "problem", "faq", "why", "internet", "offline", "3am", "sleep", "delay", "smart meter", "help", "not heating"],
        summary: "Plain answers to the most common surprises: unexpected heating, 3 AM Away glitches, smart-meter delays, and internet outages.",
        whatItDoes: [
          "• Why is my heating on (or off) right now? Tap the 'Why?' button under the dial—it lists the exact active rule (for example: Adaptive Pre-Heat starting early, Optimal Stop coasting into bedtime, Open Window pause, or Auto-Away).",
          "• My phone was marked 'Away' while I was asleep at 3 AM! Turn ON 'Overnight Sleep Lock' and turn OFF 'Strict MAC Binding' under Settings → Wi-Fi Presence Phones.",
          "• Why isn't my Smart Meter showing the gas I used 10 minutes ago? The UK national smart-meter network (DCC / Bright) publishes half-hourly readings with a normal 30 to 60 minute delay. Wait an hour or tap 'Sync Now'.",
          "• What happens if my broadband internet goes down? Your heating keeps working normally! Thermostat control, schedules, Quick Boost, Auto-Away, and Frost Protection all run 100% locally inside your home. Only outdoor weather forecasts and Bright smart-meter sync pause until broadband returns.",
          "• My thermostat's own app keeps changing my temperature back! In the tado° app, open Settings → Rooms & Devices → [Your Room] → Manual control on tado° device and set it to 'Until ended by user'."
        ],
        whenToUse: [
          "Check these quick fixes whenever something behaves unexpectedly before digging into advanced settings."
        ],
        howItBehaves: [
          "If your thermostat ever loses connection to the local bridge, an orange banner appears at the top of the app and Unbound Heat reconnects automatically as soon as the link is back.",
          "The Boiler Fault Watchdog will warn you automatically if heating is calling for warmth for too long without room temperature rising."
        ],
        tip: "Need to inspect recent history? Open Insights → Decision & Activity Log, or download a privacy-safe Diagnostics report in Settings → Data Backup & Migration.",
        lab: {
          summary: "Health verification endpoints (/healthz, /metrics), fail-safe reversions (EKF |z|>=4.0, boilerBus stale reset), and offline local execution.",
          mechanism: [
            "GET /healthz checks Matter WebSocket liveness + SQLite PRAGMA quick_check (returns HTTP 503 on DB failure).",
            "scripts/audit-live.mjs executes 13 read-only runtime invariant checks against http://127.0.0.1:8080.",
            "Every automated bridge and optimizer degrades gracefully: eMPC reverts to priority_rules on |z|>=4.0; boilerBus reverts to local relay/curve on stale telemetry."
          ],
          thresholds: [
            "EKF innovation guard: |z| >= 4.0; DCC publish lag: 30–60 min; Matter heartbeat reconnects automatically."
          ],
          sourceFiles: ["src/server.mjs", "src/automation.mjs", "scripts/audit-live.mjs"]
        },
        related: ["priority-order", "first-time-setup", "settings-presence-geofence"]
      },
      {
        id: "plain-english-glossary",
        category: "faq",
        badge: "Everyday",
        title: "Plain-English Glossary of Heating Terms",
        labTitle: "Technical Glossary: Physical Quantities, Standards & Control Terms",
        keywords: ["glossary", "jargon", "meaning", "what does", "condensing", "flow temp", "empc", "vtt", "htc", "trv", "matter", "operative", "modulating"],
        summary: "Quick, everyday translations for every technical word or label you might spot in the app or on your boiler.",
        whatItDoes: [
          "If you switch into Thermal Lab or read your boiler manual, you might see words like 'Condensing', 'Flow Temp', 'eMPC', 'VTT', 'HTC W/K', or 'Operative Temp'.",
          "The glossary cards below translate every single one into plain everyday English—and in Thermal Lab mode, show the exact formulas and standards behind them."
        ],
        whenToUse: [
          "Use this glossary anytime a label in Thermal Lab or on your boiler catches your eye."
        ],
        howItBehaves: [
          "Switch the toggle at the top of this User Guide between 'Plain English' and 'Thermal Lab' to compare the simple explanation against the engineering definition."
        ],
        tip: "You never need to memorise any of these terms to get the best out of Unbound Heat—Everyday Mode handles everything in plain language.",
        lab: {
          summary: "Full physical definitions and standards referenced throughout Unbound Heat (BS EN 442, ISO 13788, Ojanen 2010 / ASHRAE 160, Nesta/Salford 2022 HHV, CIBSE TM59).",
          mechanism: [
            "See docs/THERMAL_MODEL.md for full mathematical derivations and docs/ARCHITECTURE.md for SQLite schema & REST/SSE API contracts."
          ],
          thresholds: [],
          sourceFiles: ["docs/THERMAL_MODEL.md", "docs/ARCHITECTURE.md"]
        },
        related: ["getting-started", "thermal-twin-and-cold-wall", "predictive-plan-empc"]
      }
    ]
  }
];

/**
 * Explicit 1-to-1 deep-link mapping from every `data-help` key in public/index.html
 * to its corresponding full article ID in GUIDE_CHAPTERS.
 */
export const HELP_TOPIC_TO_GUIDE_ID = {
  dial: "dial-and-manual-hold",
  boilerEfficiency: "learned-physics-and-flow-sim",
  comfortScore: "home-at-a-glance",
  heating24h: "home-at-a-glance",
  quickBoost: "quick-boost",
  operatingMode: "operating-modes",
  tomorrowOverride: "operating-modes",
  weatherModel: "weather-and-air-health",
  airHealth: "weather-and-air-health",
  presence: "wifi-presence",
  empcPlan: "predictive-plan-empc",
  empcPresets: "predictive-plan-empc",
  ekfLab: "thermal-twin-and-cold-wall",
  boilerTelemetry: "settings-optional-bridges",
  fddCard: "boiler-health-and-fuel",
  optimalAdvisor: "optimal-settings-advisor",
  whatIfCoach: "what-if-savings-coach",
  tempChart: "climate-chart-and-cost",
  energyCost: "climate-chart-and-cost",
  dailyEnergy: "climate-chart-and-cost",
  smartMeter: "smart-meter-insights",
  tariffVisual: "smart-meter-insights",
  energySignature: "thermal-twin-and-cold-wall",
  empcScorecard: "predictive-plan-empc",
  learnedPhysics: "learned-physics-and-flow-sim",
  flowSim: "learned-physics-and-flow-sim",
  gridCare: "grid-carbon-and-care",
  activityLog: "grid-carbon-and-care",
  suggestions: "schedule-suggestions",
  presets: "temperature-presets",
  schedule24h: "daily-schedules",
  roomsMatter: "settings-rooms-follow-me",
  presencePhones: "settings-presence-geofence",
  location: "settings-location-window",
  openWindow: "settings-location-window",
  thermalBoiler: "settings-home-profile",
  tariffWatchdog: "settings-boiler-tariff",
  smartMeterSettings: "settings-smart-meters",
  localBridges: "settings-optional-bridges",
  notifications: "settings-notifications",
  backupMigration: "settings-backup-and-app",
};

const ALL_ARTICLES = GUIDE_CHAPTERS.flatMap((chapter) =>
  chapter.articles.map((article) => ({
    ...article,
    chapterId: chapter.id,
    chapterTitle: chapter.title,
  }))
);

const ARTICLE_BY_ID = new Map(ALL_ARTICLES.map((a) => [a.id, a]));

export function getAllGuideArticles() {
  return ALL_ARTICLES;
}

export function getGuideArticleById(id) {
  if (!id || typeof id !== "string") return null;
  return ARTICLE_BY_ID.get(id) || null;
}

export function getGuideArticleForHelpTopic(topicKey) {
  if (!topicKey || typeof topicKey !== "string") return null;
  const targetId = HELP_TOPIC_TO_GUIDE_ID[topicKey];
  return targetId ? getGuideArticleById(targetId) : null;
}

export function getAdjacentGuideArticles(id) {
  const idx = ALL_ARTICLES.findIndex((a) => a.id === id);
  if (idx < 0) return { prev: null, next: null };
  return {
    prev: idx > 0 ? ALL_ARTICLES[idx - 1] : null,
    next: idx < ALL_ARTICLES.length - 1 ? ALL_ARTICLES[idx + 1] : null,
  };
}

/**
 * Search articles across plain-English text AND Thermal Lab terms/equations.
 * Returns articles ordered by relevance score (or chapter order when query is empty).
 */
export function searchGuideArticles(query = "", { category = "all", level = "everyday" } = {}) {
  const cleanCat = category && category !== "all" ? String(category) : "all";
  const pool = cleanCat === "all"
    ? ALL_ARTICLES
    : ALL_ARTICLES.filter((a) => a.category === cleanCat);

  const tokens = String(query || "")
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (tokens.length === 0) return pool;

  const scored = [];
  for (const article of pool) {
    const titleText = `${article.title} ${article.labTitle || ""}`.toLowerCase();
    const keywordText = (article.keywords || []).join(" ").toLowerCase();
    const summaryText = `${article.summary} ${article.lab?.summary || ""}`.toLowerCase();
    const bodyText = [
      ...(article.whatItDoes || []),
      ...(article.whenToUse || []),
      ...(article.howItBehaves || []),
      article.tip || "",
      ...(article.lab?.mechanism || []),
      ...(article.lab?.equations || []),
      ...(article.lab?.thresholds || []),
      ...(article.lab?.sourceFiles || []),
    ].join(" ").toLowerCase();

    let score = 0;
    let allMatched = true;
    for (const tok of tokens) {
      let tokScore = 0;
      if (titleText.includes(tok)) tokScore += 10;
      if (keywordText.includes(tok)) tokScore += 7;
      if (summaryText.includes(tok)) tokScore += 4;
      if (bodyText.includes(tok)) tokScore += 2;
      if (level === "lab" && article.labTitle?.toLowerCase().includes(tok)) tokScore += 3;
      if (tokScore === 0) {
        allMatched = false;
        break;
      }
      score += tokScore;
    }

    if (allMatched && score > 0) {
      scored.push({ article, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((entry) => entry.article);
}

function slugifyHeading(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

/**
 * Render either the Plain-English User Manual ("everyday") or the
 * Thermal Lab Technical Guide ("lab") as clean GitHub-Flavored Markdown.
 */
export function renderUserGuideMarkdown({ level = "everyday" } = {}) {
  const isLab = level === "lab";
  const lines = [];

  if (isLab) {
    lines.push("# Unbound Heat — Thermal Lab Technical Guide");
    lines.push("");
    lines.push("> Feature-by-feature physics, control-theory, estimator equations, exact trigger thresholds, and code references for engineers and enthusiasts.");
    lines.push("> Looking for the friendly, jargon-free homeowner version? Read **[docs/USER_GUIDE.md](USER_GUIDE.md)** instead. For full mathematical derivations and REST/SQLite specs, see **[docs/THERMAL_MODEL.md](THERMAL_MODEL.md)** and **[docs/ARCHITECTURE.md](ARCHITECTURE.md)**.");
  } else {
    lines.push("# Unbound Heat — Everyday User Manual");
    lines.push("");
    lines.push("> A clear, jargon-free guide to every feature in Unbound Heat—what it does, when to use it, and how it works day-to-day.");
    lines.push("> Want the full physics, equations, and engineering deep-dive? Read **[docs/THERMAL_LAB_GUIDE.md](THERMAL_LAB_GUIDE.md)** or toggle **Thermal Lab** inside the in-app User Guide (`?`).");
  }

  lines.push("");
  lines.push("## Table of Contents");
  lines.push("");
  lines.push("- [Which Rule Wins? (Priority Order)](#which-rule-wins-priority-order)");
  if (!isLab) {
    lines.push("- [Quick Everyday Cheat Sheet](#quick-everyday-cheat-sheet)");
  }
  for (const ch of GUIDE_CHAPTERS) {
    lines.push(`- [${ch.title}](#${slugifyHeading(ch.title)})`);
  }
  lines.push(`- [${isLab ? "Technical Glossary & Standards" : "Plain-English Glossary"}](#${slugifyHeading(isLab ? "Technical Glossary & Standards" : "Plain-English Glossary")})`);
  lines.push("");
  lines.push("---");
  lines.push("");

  lines.push("## Which Rule Wins? (Priority Order)");
  lines.push("");
  lines.push(
    isLab
      ? "Every evaluation pass in `HeatingAutomationEngine.computeDecision()` resolves competing inputs in this strict deterministic order:"
      : "When more than one feature is active at the same time, Unbound Heat always follows this simple safety-first order (from highest priority to lowest):"
  );
  lines.push("");
  lines.push("| Priority | Rule | How It Works |");
  lines.push("| :---: | :--- | :--- |");
  for (const row of PRIORITY_LADDER) {
    const label = isLab ? `**${row.labName}**` : `**${row.name}**`;
    const desc = isLab ? row.lab : row.everyday;
    lines.push(`| ${row.rank} | ${label} | ${desc} |`);
  }
  lines.push("");

  if (!isLab) {
    lines.push("## Quick Everyday Cheat Sheet");
    lines.push("");
    lines.push("| Situation | What To Do |");
    lines.push("| :--- | :--- |");
    for (const sc of QUICK_SCENARIOS) {
      lines.push(`| **${sc.situation}** | ${sc.action} |`);
    }
    lines.push("");
  }

  lines.push("---");
  lines.push("");

  for (const ch of GUIDE_CHAPTERS) {
    lines.push(`## ${ch.title}`);
    lines.push("");
    lines.push(`*${ch.subtitle}*`);
    lines.push("");

    for (const art of ch.articles) {
      const heading = isLab && art.labTitle ? art.labTitle : art.title;
      lines.push(`### ${heading}`);
      lines.push("");
      lines.push(`**Level:** \`${art.badge}\` — ${isLab && art.lab?.summary ? art.lab.summary : art.summary}`);
      lines.push("");

      if (isLab && art.lab) {
        if (art.lab.mechanism?.length) {
          lines.push("#### Model, Control & Architecture");
          for (const p of art.lab.mechanism) lines.push(`- ${p}`);
          lines.push("");
        }
        if (art.lab.equations?.length) {
          lines.push("#### Key Equations");
          lines.push("```text");
          for (const eq of art.lab.equations) lines.push(eq);
          lines.push("```");
          lines.push("");
        }
        if (art.lab.thresholds?.length) {
          lines.push("#### Exact Thresholds & Guardrails");
          for (const th of art.lab.thresholds) lines.push(`- ${th}`);
          lines.push("");
        }
        if (art.whenToUse?.length) {
          lines.push("#### Operational Guidance");
          for (const w of art.whenToUse) lines.push(`- ${w}`);
          lines.push("");
        }
        if (art.lab.sourceFiles?.length) {
          lines.push(`**Source Modules:** ${art.lab.sourceFiles.map((f) => `\`${f}\``).join(" · ")}`);
          lines.push("");
        }
      } else {
        if (art.whatItDoes?.length) {
          lines.push("#### What it does");
          for (const p of art.whatItDoes) {
            lines.push(p);
            lines.push("");
          }
        }
        if (art.whenToUse?.length) {
          lines.push("#### When to use it");
          for (const w of art.whenToUse) lines.push(`- ${w}`);
          lines.push("");
        }
        if (art.howItBehaves?.length) {
          lines.push("#### How it works day-to-day");
          for (const h of art.howItBehaves) lines.push(`- ${h}`);
          lines.push("");
        }
        if (art.tip) {
          lines.push(`> **Good to know:** ${art.tip}`);
          lines.push("");
        }
      }
    }
  }

  lines.push("---");
  lines.push("");
  lines.push(isLab ? "## Technical Glossary & Standards" : "## Plain-English Glossary");
  lines.push("");
  lines.push("| Term | Meaning |");
  lines.push("| :--- | :--- |");
  for (const g of PLAIN_GLOSSARY) {
    const def = isLab ? `${g.lab} *(Everyday: ${g.plain})*` : g.plain;
    lines.push(`| **${g.term}** | ${def} |`);
  }
  lines.push("");

  return lines.join("\n");
}
