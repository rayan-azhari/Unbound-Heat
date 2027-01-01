# Thermal Physics & Learning Methodology

Unbound Heat combines **building-physics priors** grounded in UK and European standards with **online empirical learning** so the controller behaves sensibly from day one and steadily calibrates itself to your exact home and boiler.

---

## 1. Directional Wind-Infiltration & Exposed-Facade Model (`src/weather.mjs`)

Wind increases heat loss in exposed and high-rise flats through two mechanisms:

1. **Wind-driven air infiltration (dominant):** Wind pressure on a windward facade scales with $v^2$ ($P_w = \frac{1}{2}\rho C_p v^2$; **ASHRAE Handbook of Fundamentals**, **CIBSE Guide A**, **BS EN 12831**), driving cold outside air through trickle vents, window seals, and envelope cracks. Because wind speed increases with height in the atmospheric boundary layer, upper storeys (such as a 12th-floor flat at ~35 to 40 m) experience higher local wind speeds than the standard 10 m meteorological height (`wind_speed_10m`) reported by weather stations. In modern high-rise flats, infiltration and ventilation typically represent **25% to 40%** of winter space-heating load (higher in leakier or vent-open units, lower in Passivhaus-grade envelopes).
2. **External surface convective resistance (secondary):** Under **BS EN ISO 6946:2017 (Annex C)**, the external convective heat transfer coefficient increases with wind speed ($h_{ce} = 4 + 4v$). On well-insulated walls ($U \approx 0.25\text{ to }0.35\text{ W/m}^2\text{K}$), this changes conductive U-value by only `~1% to 2%` (and `~4% to 7%` through double glazing), so infiltration is the primary physical driver.

Using Open-Meteo wind speed $v_{\text{wind}}$ (km/h at 10 m) and wind bearing $\theta$ (degrees), Unbound Heat dynamically parses `flatProfile.exposedWalls` (any combination of compass directions, with `"long"` walls weighted `1.0`, `"narrow"` walls `0.72`, and standard walls `0.85`) plus a baseline exposure factor (`0.45` for top-floor flats, `0.25` for mid-floor flats):

$$\text{directionalFactor} = \max\!\Big(\text{roofBaseline},\; \max_{w \in \text{walls}} \big(\max(0, \cos(\Delta\theta_w)) \cdot \text{weight}_w\big)\Big)$$

$$f_{\text{height}} = \begin{cases} \min\!\big(1.35,\; (\frac{3 \cdot \text{floor}}{10})^{0.22}\big) & \text{if } \text{floor} \ge 4 \\ 1.0 & \text{otherwise} \end{cases}$$

$$\text{windHeatLossMultiplier} = 1 + \frac{v_{\text{wind}} \cdot f_{\text{height}}}{10} \cdot s_{\text{wind}} \cdot \text{directionalFactor}$$

- This acts as a heuristic control weight (default sensitivity $s_{\text{wind}} = 0.14$), scaling 10 m weather-station wind speed up to high-rise storeys (e.g. `×1.32` at a 12th-floor ~36 m flat under an urban boundary-layer power-law profile).
- Inside adaptive pre-heating, the effective heat-up rate is divided by $\sqrt{\text{windHeatLossMultiplier}}$, producing a realistic `~15% to 22%` longer pre-heat lead time during strong `30 km/h` windward winds without over-reacting in airtight modern buildings.

---

## 2. Boiler Flow Temperature & BS EN 442 Radiator Scaling (`src/automation.mjs`)

Under **BS EN 442-1 / 442-2**, radiator heat output scales nonlinearly with the **logarithmic mean water-to-air temperature difference** ($\Delta T_{\ln}$) to an empirical exponent $n \approx 1.3$ (`1.25 to 1.35` for standard Type 21/22 steel panel convectors):

$$\Delta T_{\ln} = \frac{T_{\text{flow}} - T_{\text{return}}}{\ln\!\left(\frac{T_{\text{flow}} - T_{\text{room}}}{T_{\text{return}} - T_{\text{room}}}\right)}, \qquad \text{flowFactor} = \left(\frac{\Delta T_{\ln}(T_{\text{flow}})}{\Delta T_{\ln}(60\,^\circ\text{C})}\right)^{1.3}$$

$$\text{areaFactor} = \text{clamp}\!\left(\frac{60}{A_{\text{m}^2}}, 0.7, 1.3\right), \qquad R_{\text{prior}} = R_{\text{ref}} \cdot \text{flowFactor} \cdot \text{areaFactor}$$

- Because a relay thermostat does not measure return pipe temperature directly, `simulateFlowTemperature()` solves coupled radiator $\Delta T_w$/LMTD balance via **24-step monotone bisection** ($\Delta T_w \le 14\text{ K}$, baseline-independent $T_{\text{return}}$, and a Second-Law guard enforcing $T_{\text{return}} \le T_{\text{flow}}$ and `emissionRatio = 0` whenever $T_{\text{flow}} \le T_{\text{room}} + 0.5\,^\circ\text{C}$). Online SQLite learning then replaces most of this prior with measured room heat-up rates.

### Condensing Boiler Gross (HHV) Efficiency & Flow Advisor
For natural gas ($\text{CH}_4$) at realistic excess air (`15% to 25%`), the flue-gas water vapour dew point sits around **53 to 55 °C** (**CIBSE Journal**; **Nesta / Salford Energy House 2022**). A condensing boiler only recovers latent heat once return water drops below this threshold.

All efficiency estimates in Unbound Heat use the **Gross Calorific Value (HHV)** basis (the same basis on which UK gas bills are charged, distinct from ErP/LHV figures that can exceed 100%), calibrated to **Nesta & University of Salford Energy House (2022)** lab results (`~84%` at `70 °C` flow, `~88%` at `60 °C` flow, with space-heating gas savings of `~10%` when dropping from `75–80 °C` to `60 °C`, and `~6% to 9%` when dropping from `70 °C` to `58 °C`):

- $T_{\text{return}} \le 35\,^\circ\text{C}$ → `~94%` HHV (peak condensing)
- $T_{\text{return}} \le 42\,^\circ\text{C}$ → `~92%` HHV (deep condensing, e.g. `55 to 56 °C` flow)
- $T_{\text{return}} \le 45\,^\circ\text{C}$ → `~91%` HHV (deep condensing, e.g. `58 °C` flow; `~7.7%` space-heating gas saving vs `70 °C`)
- $T_{\text{return}} \le 50\,^\circ\text{C}$ → `~88%` HHV (condensing, e.g. `60 to 64 °C` flow)
- $T_{\text{return}} \le 54\,^\circ\text{C}$ → `~86%` HHV (marginal condensing)
- $T_{\text{return}} > 54\,^\circ\text{C}$ → `~84%` HHV (non-condensing baseline at `70 °C+` flow)

Exact space-heating fuel reduction relative to the `84%` non-condensing baseline is computed as:

$$\text{fuelSavedPct} = \frac{\eta - 84}{\eta} \times 100\%$$

- **Suggested Flow Temperature:** Uses effective wind-chilled outdoor temperature $T_{\text{eff}} = T_{\text{out}} - (\text{windMult} - 1)\cdot 6$ to suggest `55 °C` (mild), `57 °C` (cool), `60 °C` (cold), or `63 °C` (sub-zero windy snaps).

---

## 3. Adaptive Pre-Heating & Optimal Stop

Salford Energy House testing confirmed that lowering boiler flow temperature slows warm-up (for example, morning warm-up lengthening from `23 min` at `80 °C` to `37 min` at `60 °C`). When the next schedule block (or dated Holiday return) calls for a warmer target ($T_{\text{next}} > T_{\text{current}} + 0.4\,^\circ\text{C}$, after applying any per-room `offsetC`), the engine averages Open-Meteo's **upcoming hourly forecast temperature** ($\bar{T}_{\text{out,fcst}}$) and **directional wind heat-loss multiplier** ($\bar{M}_{\text{wind,fcst}}$) across the actual upcoming warm-up window `[t_target - maxPreheatMinutes, t_target]` (falling back to current weather if the target is beyond the 26-hour forecast horizon).

To avoid double-counting winter coldness and wind on heat-up rates that were already learned during cold winter days, the engine blends a learned reference baseline ($\Delta T_{\text{ref}}$ and $M_{\text{wind,ref}}$) from `thermal_samples` using the same weight $w$ as the heat-up rate, and computes closed-form **logarithmic RC warm-up lead time** (`computeRcPreheatLeadMinutes`) accounting for decaying net heating margin as $T_{\text{in}} \to T_{\text{eq}}$:

$$\text{leadMinutes} = \min\!\left(\text{maxPreheatMinutes},\; \left\lceil -\tau \cdot \ln\!\left(1 - \frac{T_{\text{next}} - T_{\text{in}}}{T_{\text{eq}} - T_{\text{in}}}\right) \cdot 60 + 8 \right\rceil\right)$$

Heating begins early precisely when `minutesUntilNext <= leadMinutes` and **latches** until the target schedule block starts so the boiler does not short-cycle if the room reaches within `0.2 °C` early.

### Optimal Stop (Adaptive Pre-Setback Coast-Off)
Before a cooler setback block (such as `23:00` Night setback, where $T_{\text{next}} \le T_{\text{current}} - 1.0\,^\circ\text{C}$), the engine uses your learned **Phase 1 room-air cooldown rate** (`initialCoolRateCPerHr` from the 2-node cooldown learner, falling back to `coolDownRateCPerHour` before episodes accumulate) adjusted for current indoor-outdoor $\Delta T$ and wind to compute whether passive cooling will keep the room within `0.4 °C` of comfort until the setback begins. Separating the fast first-30-minute air-node drop from slow overnight concrete/wall decay prevents Optimal Stop from cutting heating prematurely. When safe to coast (5 to 90 minutes ahead of setback, capped by `maxOptimalStopMinutes`), it stops heating early (`optimal_stop`) and logs avoided fuel.

---

## 4. Facade Solar Anti-Overshoot & Summer Overheating Advisor

**CIBSE TM59** and **UK Building Regulations Approved Document Part O** highlight West-facing glazing in insulated London flats as particularly prone to afternoon solar heat gain, because low-altitude afternoon sun strikes vertical glass closer to normal incidence while indoor heat is retained by insulated envelopes.

Solar gain windows adapt to `flatProfile.exposedWalls` (East morning `07:00–12:00`, South midday `10:00–16:30`, West afternoon `11:30–19:30` local time). Unbound Heat sums area-weighted solar irradiance across all sunlit exposed facades (using live solar azimuth/elevation for corner flats) alongside Open-Meteo's vertical tilted irradiance (`global_tilted_irradiance` at `tilt=90°`), falling back cleanly to `direct_radiation` if unavailable. When vertical irradiance reaches `>= 260 W/m²` (or the upcoming 2-hour forecast exceeds `1.15×` threshold) and the room is within `0.6 °C` of a comfort target (`>= 19.0 °C`), the target is trimmed by `0.5 °C` so the boiler shuts off ahead of free solar gain. In overcast mid-winter weeks, irradiance stays below threshold; its main benefit occurs during clear **late-winter and shoulder-season afternoons (February to May, September to November)**.

During warm weather, the **Summer Overheating & Night-Purge Cooling Advisor** (`computeOverheatingAdvisor`) evaluates the exact **CIBSE TM59** adaptive comfort ceiling $T_{\max} = 0.33\,T_{\text{rm}} + 21.8\,^\circ\text{C}$ (using a 7-day exponentially weighted running mean outdoor temperature $T_{\text{rm}}$ from SQLite readings) plus the `26.0 °C` overnight bedroom limit (`22:00–07:00`), surfacing proactive prompts to close solar-facing blinds before peak West sun and open windows for night-purge ventilation once outdoor air drops below indoor temperature.

---

## 5. Online Thermal Rate Learning

`updateThermalLearning()` continuously monitors live temperature streams for clean heating, cooling, and post-heating overshoot episodes (clearing active trackers immediately on open-window events so draughts never pollute building physics):

| Episode Type | Entry Condition | Capture Threshold | Outlier Bounds |
| :--- | :--- | :--- | :--- |
| **Heat-up** | `mode == "heat"` and `target - indoor >= 0.8 °C` | Duration `>= 24 min` and rise `>= +0.40 °C` | `0.30 – 5.00 °C/hr` |
| **Cool-down** | `mode == "off"` or `indoor - target >= 0.8 °C` | Duration `>= 36 min` and drop `>= 0.25 °C` | `0.08 – 2.50 °C/hr` |
| **Overshoot** | Tracked via `lastHeatupInfo` as room reaches target | 20-minute post-heatup peak vs target (including `0.0 °C` runs) | `0.00 – 2.00 °C` |

Captured samples are persisted to `thermal_samples` in SQLite alongside `delta_t_c`, `wind_kmh`, and the active `boiler_flow_c`. Over a rolling 30-day window, heat-up samples are filtered to within `±5 °C` of your current boiler flow temperature (so changing your boiler from `70 °C` to `58 °C` never pollutes the new curve), and the empirical mean is blended smoothly with the physics prior:

$$w = \min\!\left(0.8,\; \frac{N_{\text{samples}}}{10}\right), \qquad R_{\text{effective}} = (1 - w)\cdot R_{\text{prior}} + w \cdot \bar{R}_{\text{learned}}$$

In multi-room homes with multiple TRVs, `computeHydraulicBalance()` compares per-room heat-up slopes to flag slow, unbalanced, or airlocked radiators.

---

## 6. Per-Room Open Window Detection

Open-window detection runs independently for every paired room (`Map<nodeId, Array>`), so opening a bedroom window only pauses that room's TRV without turning off the rest of the home:

- Buffers 45 minutes of high-resolution (`0.01 °C` and `%` RH) readings in memory per room, seeded from the last 30 minutes of SQLite readings on startup and whenever newly discovered secondary rooms connect over Matter.
- Never alerts or pauses while the thermostat is already `mode === "off"`, and records `openWindowClearedAt` on resume/manual clear so pre-drop buffer peaks cannot immediately re-trigger a pause loop.
- Triggers when `T_in - T_out >= 2.5 °C` and **either**:
  - **Pure temperature drop:** indoor temperature drops by `>= dropThresholdC` (default `0.60 °C`) within `windowMinutes` (default `6 min`), **or**
  - **Temperature + Humidity sensor fusion:** indoor temperature drops by `>= 0.35 °C` (`humidityDropTempC`) **and** relative humidity drops rapidly (`ΔRH <= -2.5%`, filtering out rising bathroom/kettle steam spikes) within the same `6 min` window, catching fresh outdoor draughts 2 to 3 minutes earlier without false triggers.
- Sets that room's thermostat `mode = off` for `pauseMinutes` (default `20 min`).
- **Early Auto-Resume:** Tracks the minimum temperature seen during the pause; after 5 minutes, if temperature climbs back by `>= 0.15 °C`, heating resumes automatically.

---

## 7. Boiler Activity Inference & Comfort Score

- **Heating Inference:** When a thermostat does not report `PIHeatingDemand` over Matter, firing is inferred if `mode === "heat"` and either `T_in <= T_target - 0.15 °C` or `T_in <= T_target + 0.15 °C` while rising (`> +0.05 °C`).
- **24h Comfort Score (0–100):** Rewards tight indoor tracking around target (`|T_in - T_target|`) during occupied heating periods (excluding Away, Holiday, Off, and deliberate setback cooldowns so energy saving is never penalised), with a gentle penalty only when average humidity falls outside the healthy `35–65%` comfort range.

---

## 8. Dew-Point Condensation & Mould Risk Physics (`src/energy.mjs`)

To protect exposed top-floor and North-facing corners from damp and mould, `computeAirHealth()` combines the **Alduchov & Eskridge (1996)** Magnus saturation vapour pressure coefficients (`a = 17.625`, `b = 243.04 °C`, `< 0.4%` error across `-40 °C` to `+60 °C`) with the **BS EN ISO 13788:2012** / **BRE IP 1/06** surface temperature factor ($f_{Rsi}$):

$$\gamma(T, RH) = \frac{17.625 \cdot T}{243.04 + T} + \ln\!\left(\frac{RH}{100}\right), \qquad T_{\text{dew}} = \frac{243.04 \cdot \gamma}{17.625 - \gamma}$$

$$T_{\text{wall}} = T_{\text{out}} + f_{Rsi} \cdot (T_{\text{in}} - T_{\text{out}})$$

- Under **BRE IP 1/06** and **Approved Document L**, the UK statutory minimum temperature factor for modern dwellings is **$f_{Rsi} \ge 0.75$**. Because real external corners vary dramatically by wall insulation and thermal bridging, `flatProfile.wallConstruction` (`WALL_CONSTRUCTION_PRESETS`) adapts both $f_{Rsi}$ (for Air Health condensation alerts) and thermal-mass / HTC priors (for the adaptive physics engine):

| Wall Construction (`wallConstruction`) | Top-Floor $f_{Rsi}$ | Mid-Floor $f_{Rsi}$ | $C_{\text{th}}$ Scale & Bounds (`kWh/(K·m²)`) | Calm HTC Prior & Bounds (`W/(K·m²)`) | MAP Wind Prior ($s_{\text{wind}}$) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Insulated / Modern Cavity** (`insulated`) | `0.72` | `0.78` | `1.00×` (`0.025–0.095`) | `1.15` (`0.75–3.8`) | `0.140` |
| **Solid Brick / Uninsulated Cavity** (`solid_brick`) | `0.66` | `0.71` | `1.12×` (`0.035–0.110`) | `1.65` (`0.95–4.2`) | `0.125` |
| **Uninsulated Solid Concrete** (`uninsulated_concrete`) | `0.62` | `0.66` | `1.25×` (`0.045–0.125`) | `1.95` (`1.10–4.5`) | `0.115` |

  - On **uninsulated solid concrete** high-rise walls ($U \approx 1.8\text{ to }2.2\text{ W/m}^2\text{K}$), cold external corners can sit **2 to 3 °C colder** than an insulated wall in winter while storing far more structural thermal mass ($C_{\text{th}}$), and wind infiltration represents a smaller fractional share of total loss because baseline conductive loss is already high.
- Computes relative humidity directly at the cold wall surface: $RH_{\text{wall}} = \frac{e_a(T_{\text{in}}, RH)}{e_s(T_{\text{wall}})} \times 100\%$.
- Under **BS EN ISO 13788** (IEA Annex 14), **sustained** surface RH `>= 80%` (evaluated on a monthly-mean basis in the standard, rather than a brief post-shower spike) creates conditions for mould germination. Unbound Heat classifies real-time risk into **Healthy air** (`low`), **Elevated moisture** (`moderate`: wall RH `>= 68%` or dew-point margin `<= 3.5 °C`), or **Condensation / mould risk** (`high`: wall RH `>= 80%`, margin `<= 1.5 °C`, or room RH `>= 70%`) to prompt early ventilation before damp persists.
- **Outdoor Dew-Point Ventilation Advice:** Using Open-Meteo `relative_humidity_2m`, Unbound Heat also calculates outdoor dew point ($T_{\text{dew,out}}$). When indoor humidity is elevated, it only advises opening windows when outdoor air is genuinely drier in absolute moisture terms ($T_{\text{dew,out}} < T_{\text{dew,in}} - 1.5\,^\circ\text{C}$), and recommends an extractor fan or dehumidifier on muggy shoulder-season days.

---

## 9. 3-Regime Boiler Modulation, RC Thermal Balance, Smart Meter Analytics & Watchdogs (`src/energy.mjs`, `src/smart-meter.mjs`, `src/automation.mjs`)

- **Boiler Hardware Presets & 3-Regime Modulation (`BOILER_PRESETS`, `simulateModulatingBoiler`):** Models UK condensing boiler datasheet profiles — including **Worcester Bosch Greenstar 4000 25kW / 30kW Combi** (`3.0–24.0 kW` CH net output, `1:8` / `1:10` modulation), Greenstar 8000+, Vaillant ecoTEC plus, Viessmann Vitodens 100-W, Ideal Logic Max Combi2, Baxi 800, and Custom — across **Relay On/Off TPI (`relay_tpi`)** and **Digital Modulating (`modulating`, OpenTherm / EMS)** wiring:
  1. **Cold-Start Primary Loop Ramp (`ramp`):** Higher initial burner output (`~1.42×` steady radiator rejection, clamped to `[P_min, P_max]`) during the first `~14 min` after an idle gap while heating cold primary water and radiator steel, with cold-return condensing efficiency gain.
  2. **TPI / Modulated Active Warm-Up (`heatup`):** Smoothly tapers across the TPI proportional bandwidth ($B_p \approx 1.15\,^\circ\text{C}$) between active radiator warm-up power ($P_{\text{warmup,net}}$) and real-time maintenance demand.
  3. **Steady-State TPI / Minimum-Modulation Maintenance (`maintenance`):** Because Matter thermostats like tado° X do not expose `PIHeatingDemand` and hold room temperature within `±0.15 °C` of target via periodic TPI relay bursts, binary threshold inference misses daytime maintenance gas. Unbound Heat derives closed-form first-order RC building parameters ($C_{\text{th}} = \frac{P_{\text{warmup,net}}}{R_{\text{heat}} + R_{\text{cool}}}$, $H = \frac{C_{\text{th}} R_{\text{cool}} \cdot 1000}{\Delta T_{\text{ref}}}$) and evaluates continuous heat-balance demand $Q_{\text{req}} = \max(0,\; H \cdot \Delta T \cdot M_{\text{wind}} - Q_{\text{solar}} + C_{\text{th}}\frac{dT_{\text{in}}}{dt})$, duty-cycling below $P_{\text{min}}$ and converting to **Gross (HHV) gas input** via `computeBoilerCondensingEfficiency()`.

```mermaid
flowchart LR
  Idle["Idle > 20 min\n& gap >= 0.65°C"] --> R1["Regime 1: Cold-Start Ramp\n(0-14 min · P_warmup × rampMult)\nDeep cold-return condensing"]
  R1 --> R2["Regime 2: TPI / Modulated Warm-Up\n(0.15°C < gap < B_p)\nLinear blend Q_req -> P_warmup"]
  R2 --> R3["Regime 3: Steady-State Maintenance\n(-0.35°C < gap <= 0.15°C)\nMatches RC Q_req via TPI duty @ P_min"]
  R3 -->|"Setback / gap <= -0.35°C"| Off["Burner Off / Coast"]
```
- **Split Gas vs Electricity Tariffs & Auxiliary Power:** Gas spending is always priced strictly against gas rates (`getActiveGasUnitRatePence()`, supporting Fixed `p/kWh` or live Octopus Tracker valid for the current timestamp) plus pro-rata daily gas standing charge (`standingChargePence`), while electricity uses `getActiveElectricityUnitRatePence()` (supporting cached half-hourly Octopus Agile/Cosy slots or **3-Band Static Time-of-Use** Green / Amber / Red bands). Estimated boiler auxiliary electricity (preset pump/fan watts while firing + standby watts) is surfaced separately.
- **Smart Meter Disaggregation, Calibration, HTC & Weather-Normalised HDD:** When connected to Hildebrand Bright / Glowmarkt DCC (`src/smart-meter.mjs`), Unbound Heat clamps stale provider `/first-time` dates up to `getFirstNonZeroMeterTs()` via `resolveFuelWatermarkBounds()` and trims trailing unpublished zero-padded DCC slots (preserving genuine post-enrolment `0.0 kWh` holiday/idle slots), auto-widens routine lookbacks (`3–7` days in a single API chunk) to heal DCC lags and internal missing-slot gaps, uses the 3-regime space-heating slot expectation to separate **Domestic Hot Water (DHW) & Gas Hob/Oven** spikes from **space heating** without misclassifying daytime TPI maintenance as DHW, evaluates weather-normalised **`kWh / Heating Degree Day`** (base `15.5 °C`), replays 7-day metered usage against UK Price Cap / Fixed / ToU / Octopus tariffs (`Tariff Replay`), and renders strictly slot-aligned **Metered vs Estimated Gas** reconciliation bars (excluding missing DCC gap slots and reporting `missingMeterSlots`).
- **Condensing & Automation Savings:** Compares actual estimated `kWh` against an `84%` gross (HHV) non-condensing `70 °C` baseline (`(eff - 84) / eff`) to estimate condensing savings, and estimates avoided fuel from SQLite-aggregated `away`, `open_window`, and `optimal_stop` durations.
- **Boiler Fault Watchdog & Summer TRV Valve Exercise:** Whenever a room actively calls for heat (`target - controlTempC >= 0.8 °C` in `heat` mode with no Open Window pause), the engine monitors rise. If elapsed time reaches `watchdog.heatingCheckMinutes` (default `45 min`) with less than `0.15 °C` rise, a critical fault alert is raised and pushed. During extended idle summer periods (`>= 30` days without heating), an opt-in **TRV Anti-Seize Valve Exercise** can run a 3-minute monthly pin stroke to prevent sticking radiator valves.
- **Thermal-Inertia Anti-Overshoot (Coast-In):** Uses a responsive 6 to 8 minute rise slope with hysteresis latching: when rising briskly (`>= 0.8 °C/h`) within the learned coast margin (`0.2 to 0.6 °C` below target, default `0.3 °C`), the controller trims target by `-0.5 °C` (`coast_in`) and holds the latch until the room peaks/levels off so residual radiator heat glides onto target without short-cycling.
- **Follow-Me Active Sensor Steering:** When multiple Matter thermostats or passive Matter temperature sensors (`0x0402`) are paired, `sensorControl` (`average` or time-of-day `schedule`) computes the mean temperature of active sensors across Auto, Eco, Holiday Pre-Heat, and Boost modes, applying a `0.15 °C` deadband and bounded compensation offset (`±3.0 °C`) to prevent Thread radio chatter.
- **Dynamic Grid Carbon & Time-of-Use Tariff Shifting (`src/grid.mjs`):** Polls the UK National Grid ESO Carbon Intensity API by postcode outcode (and cached Octopus Agile / Cosy or static 3-band Green / Amber / Red electricity rates when selected) to optionally pre-warm `+0.5 °C` during clean/off-peak periods and coast `-0.5 °C` during peak windows. For flat-rate gas boilers, leaving grid shifting disabled avoids unnecessary gas heat-loss since boiler auxiliary electricity during peak hours is minimal (`~40 W`).

---

## 10. Closed-Loop Adaptive Physics Engine (`src/physics-learner.mjs`)

Static building priors are only a starting point: every home has different radiator sizing, airtightness, wall thermal mass, TPI relay duty behaviour, and hot-water / cooking patterns. `src/physics-learner.mjs` turns Unbound Heat into a **self-calibrating closed-loop physics engine** that continuously learns and updates its parameters online from live Matter telemetry, Open-Meteo weather, SQLite `thermal_samples`, and UK DCC half-hourly gas smart-meter readings.

Calibration triggers automatically:
- After every routine UK DCC smart-meter sync (`SmartMeterService._runSync()`),
- Once every 24 hours during scheduled maintenance (so homes without a smart meter still learn 2-node cooldown dynamics and wind sensitivity), and
- On demand via `POST /api/physics/calibrate` (or the **Recalibrate** button in **Insights → Learned Flat Thermal Physics**).

### Closed-Loop Learning Pipeline

```mermaid
flowchart TD
  subgraph Inputs["Live Data Sources (SQLite WAL)"]
    TH["Matter Telemetry\n(2-min readings: T_in, T_target, T_out, wind, solar)"]
    TS["thermal_samples\n(60-day clean heatup / cooldown / overshoot runs)"]
    GM["UK DCC Smart Meters\n(14–30d PT30M gas & elec, watermark-trimmed)"]
    BT["Direct Boiler Bus (Optional)\n(30s boiler_telemetry: mod, flow, nrg, starts)"]
  end

  subgraph StageA["2-Node Cooldown Learner (learnEnvelopeDynamics)"]
    EP["Episode Splitter\n(continuous setbacks, gap <= 4.0h)"]
    P1["Phase 1: Fast Room-Air Node\n(first ~45m -> initialCoolRateCPerHr)"]
    P2["Phase 2: Settled Structural Mass\n(>=90m or >=3rd sample -> Huber-IRLS MAP)"]
    EP --> P1
    EP --> P2
  end

  subgraph StageB["Orthogonal 7-Stage Recursive Calibrator (runRecursiveCalibration)"]
    S1["1. MAP Wind Sensitivity\n(non-negative b1 >= 0)"]
    S2["2. Warm-Up Output kW\n(median sustained active slots)"]
    S3["3. Cold-Start Loop Ramp\n(post-idle >=2.5h recovery)"]
    S4["4. 1-Hour Anti-Aliased Calm HTC\n(paired maint windows + whole-period check)"]
    S5["5. TPI Proportional Band\n(inverse-sensitivity gradient on 0.18-1.10°C gaps)"]
    S6["6. Weekday / Weekend DHW & Hob\n(1-hour disaggregated non-heating median)"]
    S7["7. Residual Gain & Diagnostics\n(bounded 0.85-1.15x, 1h slot accuracy & MAE)"]
    S1 --> S2 --> S3 --> S4 --> S5 --> S6 --> S7
  end

  subgraph ClosedLoop["Live Control, Analytics & Simulation Consumers"]
    OS["Optimal Stop\n(uses Phase 1 air-node coast rate)"]
    WX["WeatherService & Pre-Heat\n(uses learned windSensitivity)"]
    EKF["2R2C EKF & Receding-Horizon eMPC\n(3-state online gains, τ_rad=10m lag, 24h plan)"]
    SIM["3-Regime Boiler Simulator\n(uses HTC, kW, ramp, TPI, gain, wkdy/wknd DHW)"]
    UI["Insights & Multi-Day Analytics\n(Adaptive Physics, Daily Energy, Energy Signature)"]
  end

  TS --> EP
  TH --> S2
  GM --> S2
  BT -->|"0h-lag CH bridge & DHW cleaning"| S2
  BT -->|"τ_rad=10m hydronic lag"| EKF
  GM -->|"diurnalElecKw (0.85x heat gain)"| EKF
  P2 --> S1
  P1 --> OS
  S1 --> WX
  S7 --> SIM
  S7 --> EKF
  SIM --> UI
  EKF --> UI
```

### 10.1 2-Node (2R2C) Cooldown Decomposition & Huber-IRLS Bayesian MAP Wind Regression

Real homes do not cool as a single exponential. Immediately after heating stops at `23:00`, warm room air loses heat rapidly to windows and exterior surfaces ($\tau_1 \approx 1\text{ to }2\text{ h}$, e.g. `-0.65 °C/h`), before settling into a much slower decay governed by concrete slabs, brickwork, and furniture thermal mass ($\tau_2 \approx 35\text{ to }55\text{ h}$, e.g. `-0.28 °C/h`).

```mermaid
flowchart LR
  H["Heating Stops (23:00 Setback)"] --> A["Phase 1: Fast Air Node\n(0-60 min · ~0.65°C/h)\n-> Drives Optimal Stop"]
  A --> T["Transition (~60-90 min)"]
  T --> E["Phase 2: Settled Envelope Mass\n(>=90 min · ~0.28°C/h, τ ≈ 43h)\n-> Drives Bayesian MAP Wind Regression"]
```

If a naive linear regression fits `rate / ΔT` against `wind` across all cooldown samples indiscriminately, wind rising later in the night while the fast air transient decays can produce a physically invalid **negative** wind slope. `learnEnvelopeDynamics()` eliminates this confounding:

1. **Episode Grouping:** Groups nighttime `cooldown` samples (`delta_t_c >= 4.0 °C`, `solar_wm2 <= 25 W/m²` so daytime sun does not bias envelope loss) into continuous episodes separated by gaps `> 4.0 h`.
2. **Phase 1 (`initial_air`):** Takes sample index `0` from each episode, normalizes to $\Delta T = 13\,^\circ\text{C}$, and shrinks toward `1.15 × priorCool` to produce `initialCoolRateCPerHr` — feeding **Optimal Stop** so 15–30 minute coast-offs match actual room-air cooling rather than slow overnight masonry decay.
3. **Phase 2 (`settled_envelope`):** Retains only samples with `idx >= 2` or elapsed time `>= 90 min` from episode start. Applies a nighttime sleeper + standby internal-gains correction ($Q_{\text{int}} = 2.5\text{ W/m}^2$ divided by $C_{\text{th}}$), computes actual directional wind exposure $x_i$ using each sample's persisted `wind_dir` bearing (falling back to isotropic compass average only when `wind_dir` is absent) and normalized decay constant $y_i = (\text{rate}_i + Q_{\text{int}}/C_{\text{th}}) / \Delta T_i\ [\text{h}^{-1}]$, weighted with an exponential recency half-life of ~21 days ($w_{\text{age}} = \max(0.15,\, e^{-\text{ageDays}/30.3})$).
4. **8-Iteration MAD-Huber IRLS Bayesian Ridge MAP:** Fits $y_i = b_0 + b_1 x_i$ initialized robustly from medians and anchored to `flatProfile` priors ($b_{0,\text{prior}} = (0.72\,R_{\text{cool,prior}} + Q_{\text{int}}/C_{\text{th}})/13$, $b_{1,\text{prior}} = b_{0,\text{prior}} \cdot s_{\text{wind,prior}}$, ridge weights $\lambda_0 = 1.5$, $\lambda_1 = 2.5$), requiring unbiased Huber-WLS parameter significance ($t\text{-stat} \ge 1.2$) before overriding the wind prior:

$$\begin{bmatrix} \sum w_i + \lambda_0 & \sum w_i x_i \\ \sum w_i x_i & \sum w_i x_i^2 + \lambda_1 \end{bmatrix} \begin{bmatrix} b_0 \\ b_1 \end{bmatrix} = \begin{bmatrix} \sum w_i y_i + \lambda_0 b_{0,\text{prior}} \\ \sum w_i x_i y_i + \lambda_1 b_{1,\text{prior}} \end{bmatrix}$$

- **Physical Non-Negativity:** If unconstrained $b_1 < 0$, clamps $b_1 = 0$ and re-solves $b_0$ so wind can never reduce predicted heat loss.
- **Outlier Resistance:** Re-weights residuals using adaptive MAD-scaled Huber loss ($\delta = \max(0.003,\, 1.345 \times 1.4826 \times \text{MAD})$) so an isolated open door or window spike cannot corrupt the fit.
- **Extracted Physical Constants:**
  - Structural envelope time constant: $\tau_{\text{env}} = 1 / b_0\ [\text{h}]$
  - Calm settled envelope cooling rate at $\Delta T = 13\,^\circ\text{C}$: $R_{\text{env}} = 13\,b_0\ [^\circ\text{C/h}]$
  - Learned wind infiltration sensitivity: $\hat{s}_{\text{wind}} = b_1 / b_0$ (with confidence scaling across settled sample count, episode count, and `p90 − p10` wind-speed spread).

### 10.2 Why 1-Hour Anti-Aliasing Matters on UK SMETS2 + Relay TPI Systems

On 230V Relay TPI thermostats paired with UK SMETS2 gas smart meters, relay duty cycles (~10–20 min ON/OFF) and asynchronous 30-minute SMETS2 wakeup ticks frequently straddle `:00` / `:30` clock boundaries. A steady `1.8 kWh/h` daytime maintenance load often appears in half-hourly DCC readings as an alternating sawtooth (e.g. `0.55 kWh`, `1.25 kWh`, `0.60 kWh`, `1.20 kWh`).

If calibration or DHW disaggregation inspects raw 30-minute slots in isolation, the `:30` peaks look like hot-water spikes while lower quantiles lock onto the `:00` troughs and underestimate HTC. `src/physics-learner.mjs` pairs consecutive clean slots into **1-hour energy-balance windows** across calm-HTC identification, non-heating disaggregation, and rolling accuracy scoring — cancelling boundary sawtooth jitter while preserving true multi-kWh shower/hob bursts.

### 10.3 Orthogonal 7-Parameter Reference & Safety Bounds

Each stage in `runRecursiveCalibration()` depends only on upstream physical regimes (zero circular feedback loops), applies robust quantile/median estimators, and updates persisted parameters through bounded damped EWMA steps:

| Stage & Config Key | Physical Meaning | Regime / Estimator | Damping Gain & Max Step | Clamped Bounds |
| :--- | :--- | :--- | :--- | :--- |
| **1. `energy.learned.windSensitivity`** | Wind infiltration slope $s_{\text{wind}}$ | Phase 2 settled cooldowns (`>= 6` samples, `>= 2` nights, `conf >= 0.20`) via Huber MAP | Gain `0.35`, max `±0.03` | `[0.03, 0.35]` |
| **2. `energy.boilerOutputKw`** | Sustained active warm-up gas input (kW) | Median `kWh / heatHr` across non-cold-start warm-up slots (`heatMin >= 14m`, `gap >= 0.45 °C`) | Gain `0.35`, max `±1.0 kW`, snapped to `0.5 kW` | `[minChKw, 24.0]` kW |
| **3. `energy.learned.rampMultiplier`** | Cold-start water-loop power multiplier | Median excess over steady `boilerOutputKw` on post-idle (`>= 2.5 h`) recoveries (`>= 2` starts) | Gain `0.30`, max `±0.12` | `[1.05, 1.85]×` |
| **4. `energy.boiler.calibratedHtcWPerK`** | Calm-wind building Heat Transfer Coefficient (W/K) | 1-hour paired maintenance energy balance (q42 with gas hob, q50 without) blended 72/28 with whole-period calm HTC | Gain `0.32`, max `±14 W/K` | Wall-adapted `[min·A, max·A]` (e.g. `1.1–4.5·A` concrete, `0.75–3.8·A` insulated) |
| **5. `energy.learned.tpiBandwidthC`** | TPI proportional tapering band $B_p$ (°C) | Inverse-sensitivity step from median signed residual on partial-gap slots (`0.18–1.10 °C`, `>= 4` slots) | Proportional `−0.22 × relErr`, max `±0.10 °C` | `[0.60, 1.85] °C` |
| **6. `energy.learned.nonHeating*KwhPerDay`** | Daily DHW + gas hob/oven baseline (overall, weekday, weekend) | 15% trimmed mean of 1-hour disaggregated non-heating daily totals (`>= 16 h` coverage/day) | Gain `0.30` (`0.20` for single weekend day), max `±1.2 kWh/d` | `[0.5, 25.0]` kWh/d |
| **7. `energy.learned.residualGain`** | Final bounded systemic trim (pipe losses / calorific drift) | Engaged only when `>= 30` slots and `|rawBias| > 7%`; relaxes 15% toward `1.0` once physical parameters converge | Gain `0.25`, max `±0.04` | `[0.85, 1.15]×` |

### 10.4 Convergence Confidence Tiers, Watermark Gate & Honest Prequential Diagnostics

To guarantee zero parameter drift on static smart-meter history, `runRecursiveCalibration()` tracks `energy.learned.calibrationWatermarkTs` and skips routine re-updates until at least **6 hours** of new gas meter or direct boiler-bus CH data arrive (`skippedStaticBatch: true`; manual `force: true` uses idempotent prior-anchored estimates). When an EMS-ESP / OpenTherm bridge is connected, `aggregateBoilerTelemetrySlots()` bridges upstream Bright DCC publishing lags with **0-hour-lag** post-DCC pure-CH slots (and removes measured DHW/gas-hob bursts from overlapping DCC slots) for Stages 2–5 and 7, while keeping Stage 6 (`nonHeating*` and `standbyTrickle`) strictly isolated to whole-flat SMETS2 DCC readings (using idempotent prior-anchored updates when DCC lags behind the boiler-bus watermark so there is zero EWMA ratcheting).

Before applying parameter updates, `runRecursiveCalibration()` scores the **previous** model's out-of-sample (prequential) fidelity on the incoming data — reporting honest **`outOfSampleAccuracyPct`**, true 30-minute **`maeKwhPerSlot`**, 1-hour **`maeKwhPerHour`**, and signed **`biasPct`** — assigning a convergence badge displayed in **Insights → Learned Flat Thermal Physics**:

- **`prior`:** Fewer than 6 evaluated smart-meter slots and fewer than 6 settled cooldown samples; BS EN 442 and datasheet priors govern control.
- **`learning`:** `>= 6` evaluated slots or `>= 6` settled cooldown samples; 2-node air/envelope rates and initial parameters are active.
- **`calibrating`:** `>= 24` evaluated slots; multi-pass damped adaptation actively pulling HTC, ramp, TPI band, and DHW baselines onto measured behaviour.
- **`calibrated`:** `>= 60` evaluated slots with `>= 75%` fidelity across `>= 2` passes (or `>= 80` slots at `>= 72%`); full closed-loop convergence achieved, continuing gentle online adaptation as seasons and weather shift.

---

## 11. v3.1–v3.6 Grey-Box 2R2C `TiTeRia` EKF-MLE, Ojanen VTT Mould, eMPC, CUSUM FDD, Inverse-EN442 & Energy Signature

### 11.1 Continuous-Discrete 2R2C `TiTeRia` Grey-Box EKF-MLE (`src/ekf-2r2c.mjs`)

Instead of independent scalar heating/cooling rates, Unbound Heat maintains a coupled **Bacher & Madsen `TiTeRia`** continuous-time 2R2C state-space model of room air ($T_i$) and latent building fabric/walls ($T_e$), routing wind-driven air infiltration directly through the indoor air conductance $G_{ia}(v_{\text{wind}})$:

$$C_i \frac{dT_i}{dt} = \frac{T_e - T_i}{R_{ie}} + G_{ia}(v_{\text{wind}})(T_{\text{out}} - T_i) + Q_{\text{heat}} + Q_{\text{int}} + g_s A_{\text{sol}} I_{\text{sol}}$$

$$C_e \frac{dT_e}{dt} = \frac{T_i - T_e}{R_{ie}} + \frac{T_{\text{out}} - T_e}{R_{ea}} + (1 - g_s) A_{\text{sol}} I_{\text{sol}}$$

- **Exact Closed-Form Discretization & Slow Eigenvalue:** Transitions over arbitrary irregular time intervals $\Delta t$ use the exact $2 \times 2$ matrix exponential $\Phi(\Delta t) = e^{A\Delta t}$, affine input integral $\Gamma(\Delta t) = (\Phi - I)A^{-1}b$, exponentially bounded process noise $Q_d(\Delta t)$, and exact open-loop slow eigenvalue time constant $\tau_{\text{env}} = -1/\lambda_{\text{slow}}$.
- **Wall-Class Envelope Mass-Ratio, Resistance-Split & Large-Home Invariants:** `sanitizeEkfParams()` and MAP projections enforce $C_e \ge k \cdot C_i$ (`resolveMinEnvelopeMassRatio()`: `2.2` for `uninsulated_concrete`, `2.0` for `solid_brick`, `1.8` for `insulated`) and wall-class indoor-to-fabric resistance bounds $R_{ie}/(R_{ie}+R_{ea})$ (`resolveResistanceSplitBounds()`: `[0.16, 0.33]` concrete, `[0.16, 0.36]` solid brick, `[0.15, 0.40]` insulated) at constant $R_{\text{tot}}$ so `HTC` stays unconstrained while preserving realistic thermal-mass lag and interior wall temperatures. Widened `PARAM_BOUNDS` support large homes up to `500 m²` / `2000 W/K` (`cE ∈ [0.6, 30.0] kWh/K`, `cI <= 5.0 kWh/K`, `rIe >= 0.08`, `rEa >= 0.28`, `aSol <= 16.0`, `qIntKw <= 2.0`).
- **Hydronic Radiator-Loop Emitter Lag Buffer & 0h-Lag Boiler-Backed Identification:** On 230V Relay-TPI thermostats paired with an EMS-ESP / OpenTherm bridge, burner modulation bursts (e.g., `7.4 kW` net for `4.5 min`, then `0 kW` for `10 min`) heat the radiator water loop before releasing energy into room air. Feeding raw instantaneous burner power directly into `C_i` causes artificial negative innovation spikes during bursts and positive innovations during off-cycles. Unbound Heat passes measured CH burner power through an exact energy-conserving 1st-order hydronic emitter lag buffer (`stepHydronicEmitterKw`, $\tau_{\text{rad}} = 10\,\text{min}$, $dQ_{\text{emit}}/dt = (Q_{\text{burner,net}} - Q_{\text{emit}})/\tau_{\text{rad}}$): online via the 30-second `_boilerHydronic` accumulator (with `0.50×` `isRelayTpiBus` disturbance damping while firing), and offline via O(N+M) precomputed step powers in `replayHistoryIntoEkf()` and `identifyEkf2R2C()`. In the slot-level energy likelihood, `aggregateBoilerTelemetrySlots()` supplies exact DHW/hob cleaning on overlapping DCC slots and **0-hour-lag** pure-CH slots after the latest published DCC slot.
- **Telescoping 2-Node Energy Balance, Dual-Fuel Gating & Anti-Ratchet Identification:** `evaluateSequenceNll()` pairs exact instantaneous 2-node heat loss $G_{ia}(v_{\text{wind}})(T_i - T_{\text{out}}) + (T_e - T_{\text{out}})/R_{ea}$ with slot-level telescoping 2-node storage $(C_i \Delta T_i + C_e \Delta T_e)/\Delta t$ against weekday/weekend DHW/hob/standby-subtracted smart-meter gas slots and/or boiler-bus CH slots (strictly gated off for non-gas `heat_pump` / `electric_direct` heating sources so cooking-only gas meters never corrupt electric thermal models), while scaling correlated high-frequency Matter readings by span density `nEffScale`. `identifyEkf2R2C()` tracks cross-restart window overlap (`identifiedWindowEndTs` / `ekfLastIdentifiedAt`), skips `< 1.5%` static reruns (`0.00%` drift), and weights sliding-window batch likelihood by `freshFraction` alongside fixed physical anchors on $\ln(R_{ie}/R_{ea})$, $\ln(C_e/C_i)$, $\ln(A_{\text{sol}})$, and $\ln(k_{\text{wind}})$ (leaving total `HTC` unanchored).
- **Two-Layer Dynamic Internal Gains & Online 3-State Augmented EKF Disturbance Observer:** Rather than a constant 24/7 internal heat gain, $Q_{\text{int}}(t) = Q_{\text{sched}}(t) + q_{\text{dist}}(t)$ combines:
  1. *Layer 1 ($Q_{\text{sched}}(t)$):* A learned 24-hour home-timezone median electricity-to-heat profile (`learnDiurnalElecHeatProfile()`, `0.85×` SMETS2 electricity strictly on `gas_boiler` homes so electric/heat-pump heating is never double-counted, capped at `1.5 kW` per slot against EV/shower spikes, blended with live Glow CAD watts when available) plus presence/sleep-weighted metabolic gains (`computeScheduledInternalGainKw()`), with a diurnal occupancy fallback for non-gas or unmetered homes.
  2. *Layer 2 ($q_{\text{dist}}(t)$):* An online-only exact block-triangular $3\times 3$ augmented EKF (`discretize3State2R2C()`, state $x = [T_i, T_e, q_{\text{dist}}]^T$, Ornstein-Uhlenbeck decay $\tau_d = 2.5\text{ h}$, area-scaled clamp bounds, `0.25×` process-noise damping during unmetered relay-TPI firing, frozen Kalman gain during `open_window`). Offline 14-day `identifyEkf2R2C()` strictly runs 2-state NLL (`enableDisturbance: false`) with Layer 1 $Q_{\text{sched}}(t)$ so $q_{\text{dist}}$ never masks `HTC`, `cE`, `aSol`, or `kWind`, while preserving the live $q_{\text{dist}}$ across identification passes and SQLite persistence (`ekf_state.q_dist_kw`).
- **Joseph-Form EKF, Unconstrained Fisher CIs, Heartbeats & Live `zPrior` Fail-Safe:** Updates $x = [T_i, T_e, q_{\text{dist}}]^T$ and covariance $P$ with Joseph-form numerical stability gated on fresh Matter temperature reports (`lastTempReportAt`) plus 60-second steady-temperature heartbeats, applies **Kulhavý directional forgetting** (freezing resistances & wind during summer batches with `< 4` active space-heating slots), evaluates unconstrained box-only finite-difference Laplace Fisher / cross-Hessian 95% credible intervals (`fromLogVecUnconstrained`, capped at `MAX_FISHER_INFO = 250` so boundary clamping cannot corrupt curvature), persists `last_innovation_c`/`last_innovation_z`/`last_obs_ts`/`q_dist_kw` for live post-restart `zPrior` fail-safe checks, automatically self-heals legacy locked/inverted/drifted states, and respects `force: true` via `POST /api/physics/calibrate` (invalidating cached eMPC plans immediately).

### 11.2 Ojanen (2010) VTT Mould Growth Index & Party-Wall Operative Comfort (`src/hygrothermal.mjs`)

- **ISO 13788-Anchored Dynamic Cold-Corner Surface Temperature (`tSurfC`):** Driven by latent wall mass $T_e$, the EKF's exact steady-state envelope fraction $R_{ea}/(R_{ie}+R_{ea})$ (so steady-state anomaly is identically `0.00 °C`), and conservative 3D thermal-bridge $f_{Rsi}$ (`0.62` concrete top floor, `0.66` solid brick, `0.72` insulated) strictly for VTT mould safety.
- **Ojanen et al. (2010) Table 2 VTT Mould Index $M(t) \in [0, 6]$:** Uses full floating-point integration (preventing rounding stalls on 1-minute live ticks), exact Table 2 sensitivity-class coefficients `(A, B, C, k1Pre, k1Post, cDecline)`, and the **6-hour dry delay** before drying decline begins, keeping alerts immune to 20-minute shower/cooking spikes while accurately catching sustained dampness.
- **Planar Interior Surface & Party-Wall Operative Temperature ($T_{\text{op}}$):** Computes dynamic planar exterior wall/ceiling surface temperature `tWallPlanarC` anchored to area-weighted ISO 6946 $f_{Rsi,\text{planar}}$ (`0.75` concrete top floor, `0.77` solid brick, `0.80` insulated) plus $0.75 \times (T_e - T_{e,\text{steady}})$ lag anomaly, then computes flat-aware mean radiant temperature ($T_{\text{mrt}} = f_{\text{ext}} T_{\text{wall,planar}} + (1 - f_{\text{ext}}) T_{\text{air}}$, default `exteriorViewFactor = 0.35`) and $T_{\text{op}} = 0.5\,T_{\text{air}} + 0.5\,T_{\text{mrt}}$; when the opt-in **Operative Cold-Wall Boost** is enabled, gently elevates the air setpoint (hard-capped at `+0.5 °C`) on genuinely cold days or chilly morning wall-recharge lag without over-boosting mild steady days.

### 11.3 Receding-Horizon Economic MPC (`src/empc.mjs`)

Solves a convex 12–24h horizon ($H = 96$ 15-minute steps) over the precomputed 2R2C affine transition matrices fed by Open-Meteo's 26-hour `upcoming` forecast:

$$\min_{u \in [0, 1]^H} \sum_{k=0}^{H-1} \left[\frac{p_k + w_{\text{CO}_2}\cdot 0.04\cdot c_k}{\eta_k} P_{\max} u_k \Delta t + \lambda_{\text{low}}\max(0, T_{\min,k} - T_{i,k+1})^2 + \lambda_{\text{high}}\max(0, T_{i,k+1} - T_{\max,k})^2 + \lambda_{\text{sw}}(u_k - u_{k-1})^2\right]$$

- **Exact Adjoint Backpropagation + Barzilai-Borwein SPG:** Computes exact $\nabla_u J$ in $O(H)$ time with zero-allocation inner loops, bounded $O(H)$ causal-rewind 2R2C deadbeat warm-start, alternating Barzilai-Borwein spectral step lengths and non-monotone Armijo line search (up to `180` iterations), heating-only transition-envelope upper bounds $T_{\max,k}$ (anchored to passive zero-heat `xFreeAir` so negative Agile plunge pricing down to `-40.0p/kWh` on non-gas homes can charge safely without ratcheting above comfort caps, while never penalizing night setback cooldown or morning pre-heat ramps), per-step dynamic internal gains $Q_{\text{int},k} = Q_{\text{sched},k} + q_{\text{dist}}(0) e^{-t_k/\tau_d}$, multi-facade forecast solar parity in `WeatherService`, 15-minute step-end schedule alignment (`dryRun: true`), load-dependent boiler efficiency curves (`computeStepFuelAndDeriv`: convex modulating condensing curve scaled to `maxFlowC` when EMS-ESP/OpenTherm `autoModulateFlow` is active, outdoor-dependent `computeHeatPumpCop(T_out, T_flow)` for heat pumps, vs rational part-load short-cycling penalty below `minChKw` on fixed-flow relay TPI), steady-hold upward `plannedCeilingC` clamping, sensor-aligned coast-down shutoff (`floorHalf(curAir - 0.55 °C)` enter / `0.45 °C` hold on `relay_tpi`, `0.45 / 0.35 °C` modulating) with `u0` hysteresis (`<= 0.04` / `>= 0.08`), `±0.10 °C` steady quantization hysteresis with persistent `lastEmpcAction` history across soft weather/EKF refreshes, and real EKF covariance `P` propagation (including decaying $q_{\text{dist}}$ variance) into `tAirLow95C`/`tAirHigh95C` bands across 3 presets (**Eco Saver** `0.6 °C` lower tol, **Balanced** `0.2 °C` aligned to `0.5 °C` Matter quantization, **Comfort First** `0.0 °C` floor).
- **Mode-, Override- & Operative-Boost-Aware 24h Forecasting (`maxU` & `noPreheat`):** `buildEmpcHorizonSteps()` mirrors `computeDecision()` Priorities 1–8 per 15-minute step across `off`, `openWindow`, `boost`, `manualHold`, `holiday` (`holidayReturnAt` with return pre-heat vs timed `modeUntil`), explicit `forceState: "away"`, `eco`, and `auto` (leaving transient Wi-Fi Auto-Away on the underlying schedule), and integrates opt-in **Operative Cold-Wall Comfort Boost** directly into daytime schedule targets (`>= 18.0 °C`) rather than bolting it on post-solve (eliminating coast-down override firing and ramp stacking). Convex per-step box bounds $u_k \in [0, u_{\max,k}]$ clamp burner duty to `0` during timed Off / Open Window pauses, while strict-hold `noPreheat` bounds anchor timed Eco / Holiday windows to the passive zero-heat trajectory $x_{\text{free}}$ so the forecast never pre-heats above Eco prior to `modeUntil` while preserving exact analytical $O(H)$ adjoint gradients.
- **Gas-Boiler Carbon Safety:** Sets $c_k = 0$ whenever `heatingSource === "gas_boiler"` so electricity grid carbon never wastes mains gas.
- **Fail-Safe Guard, Priority Handoff & TRV Load Batching:** Runs safely in `empc_shadow` until manually promoted (gated in Advisor on preset comfort RMSE), unconditionally wrapped by Priority 0 Frost Guard, Open Window, Dwell Guards, `pre_arrival`, and `solarPvDump` (with `operativeBoostC` integrated directly into the eMPC horizon), automatically reverting to `priority_rules` on EKF $|z| \ge 4.0$, stale EKF/Matter telemetry, or non-finite solver inputs, and synchronizes sub-`minChKw` multi-zone TRV calls via `batchMultiZoneDemand()`.

### 11.4 Multi-Fuel Disaggregation, CUSUM FDD & LMTD Inverse-EN442 (`src/fdd.mjs`, `src/boiler-bus.mjs`)

- **Cross-Fuel Disaggregation:** Separates thermostat-aligned 7-day metered gas (bounded by `resolveFuelWatermarkBounds()` and aligned to multi-room `mergeMultiRoomTelemetry()` thermostat coverage so pre-enrolment zeros and pre-install backfilled gas are never misattributed to DHW) into Space Heating (from `simulateModulatingBoiler`), Boiler Standby Trickle (overnight idle baseline), Gas Hob/Oven (local-timezone meal-hour electricity co-occurrence above baseline), and Domestic Hot Water (remaining non-heating bursts). When EMS-ESP/OpenTherm is connected, single-source `aggregateBoilerTelemetrySlots()` (integrating flow-dependent modulation kWh and cross-checking `0.01 kWh` hardware `nrg_heat_kwh`/`nrg_dhw_kwh` deltas with midnight-reset safety) takes precedence for CH/DHW/hob separation, while live burner power passes through the `τ_rad = 10 min` hydronic emitter buffer into EKF.
- **5 CUSUM Fault Detectors:** Flags `short_cycling` (preferring hardware `heat_starts` deltas / 30-second burner transitions from `boiler_telemetry` over `>= 1h` active spans when connected, falling back to 2-minute `readings`) and `passing_trv` (gated on live `boilerBus.checkFailSafe().healthy` & `.latest` with 5-minute post-setback thermal-inertia grace) as acute immediate pushes, and slow drift in $\Delta T$-normalized `radiator_sludge`, `boiler_scale` (daily-median clean-slot ratio over 30d), and `envelope_leak` (nightly 2-node settled $\ge 120\text{m}$ post-shutoff directional-wind-normalized CUSUM over 60-day history; Weekly Digest / Thermal Lab).
- **LMTD-Inverted EMS-ESP / OpenTherm Flow Control & Hardware Resilience:** Derives the home's BS EN 442 `radiatorRatedKwAtDt50` from calibrated `warmupGasKw` & `boilerFlowTempC`, accepts direct `requiredKw = u0 * pMaxNetKw` under `empc_active` or wind-compensated thermal-mass proportional glide-slope demand (`Q_req = 1.02 · Q_steady,wind + min(Q_surplus,max, max(0, gap - 0.15) · C_th · k_ramp)`, with dedicated sprint headroom for `manual_hold`/`boost`/`frost_guard` and COP-protective gains on heat pumps) via a single-source `_computeLiveBoilerBusFlow()` helper shared by both hardware writes and `/api/status` (keeping wind-compensated steady-state condensing flow + `60s` Worcester/Bosch `selflowtemp` keep-alive active during daytime hold while smoothly tapering flow into target with zero step discontinuity), detects physical EMS bus disconnects via `/api/system/info` (`bus.busStatus`), suppresses spurious startup disconnect alerts with a `15–30s` boot grace window, persists rich Greenstar 4000 counters (`sel_flow_c`, sanitized `exhaust_c`, `pump_mod_pct`, `gas_heat_kwh`, `gas_dhw_kwh`, `nrg_heat_kwh`, `nrg_dhw_kwh`, `heat_starts`) with jitter-tolerant HTTP throttling (`80%` of poll interval), surfaces firing-only condensing efficiency & flue temperature (`exhaustTempC`) in `liveMetrics`, and executes a retryable active `selflowtemp` reset to `flatProfile.boilerFlowTempC` (`55 °C`) on stale telemetry, toggle-off, or `SIGTERM`.

### 11.5 Multi-Day Energy Disaggregation & Net-Thermal Home Energy Signature (`src/insights.mjs`)

- **Daily Hybrid Energy Series (`buildDailyEnergySeries()`):** Aggregates 14–30 DST-safe calendar days using `disaggregateMultiFuelUsage()` backed by `simulateModulatingBoiler()` (`expectedSpaceBySlot`) and `isBoilerSlotCovered()`-gated `boiler_telemetry` slots so relay-TPI steady-hold gas is never misattributed to DHW/hob. On unsettled days awaiting UK DCC publication, partial `boiler_live` days blend live CH/DHW measurements on covered slots with simulated CH on uncovered slots, while flagging in-progress days (`isPartialDay`) for clean exclusion from averages and regressions.
- **Net-Thermal Building Energy Signature (`computeEnergySignature()`):** Fits an ordinary least-squares line of daily space-heating energy $E_{\text{space},d}\ [\text{kWh/day}]$ against mean outdoor temperature $\bar{T}_{\text{out},d}$ across complete heating days (`isPartialDay !== true`), converting gross gas slope into net delivered thermal heat-loss rate for direct comparison against EKF calm HTC:

$$\text{HTC}_{\text{sig}} = \frac{-m \cdot \eta_{\text{eff}} \cdot 1000}{24}\ [\text{W/K}], \qquad T_{\text{bal}} = -\frac{b}{m}\ [^\circ\text{C}]$$

where $m < 0$ is the daily slope ($\text{kWh}/^\circ\text{C}$), $\eta_{\text{eff}}$ is the home's effective boiler condensing efficiency (or `1.0` for electric/heat-pump delivered heat), and days with residual $|r_d| > \max(2.5,\; 2\sigma)$ are flagged as wind/window/guest outliers.

- **Consistent Diurnal Electricity & Internal Heat Gains (`buildDiurnalElectricityProfile()`):** Computes the 24-hour median electrical load profile (kW, preferring raw watermarked SMETS2 `elecRows` and converting back from `0.85×` thermal `diurnalElecKw` when falling back) tagged by active Green/Amber/Red ToU band, surfacing both true electrical kW/kWh and the `85%` thermal internal heat gain (`heatGainKw`) without conflating units.

---

## 12. Primary Standards & References

- **Ojanen, T. et al. (2010, VTT Technical Research Centre of Finland):** *Mold growth modeling of building structures using sensitivity classes of materials* (ASHRAE Buildings XI).
- **Bacher, P., & Madsen, H. (2011):** *Identifying suitable models for the heat dynamics of buildings*, Energy and Buildings, 43(7), 1511–1522 (Continuous-Discrete Grey-Box 2R2C RC identification).
- **Nesta & University of Salford Energy House (2022):** *Money Saving Boiler Challenge* technical testing of domestic condensing combi boiler flow temperatures (`80 °C / 75 °C / 70 °C` vs `60 °C`).
- **BS EN 442-1 & BS EN 442-2:** *Radiators and convectors: Technical specifications, test methods and thermal output rating* ($\Delta T_{\ln}$ and characteristic exponent $n$).
- **BS EN ISO 6946:2017 (Annex C):** *Building components and building elements: Thermal resistance and thermal transmittance* (external surface convective heat transfer).
- **ASHRAE Handbook of Fundamentals & CIBSE Guide A (Environmental Design) & BS EN 12831:** Wind pressure coefficients, atmospheric boundary-layer height profiles, and building infiltration heat loss.
- **CIBSE TM59 & UK Approved Document Part O (2021):** Assessment of residential solar gain and West-facing overheating risk in London flats.
- **Alduchov, O. A., & Eskridge, R. E. (1996):** *Improved Magnus Form Approximation of Saturation Vapor Pressure*, Journal of Applied Meteorology, 35(4), 601–609.
- **BS EN ISO 13788:2012 & BRE Information Paper IP 1/06:** Internal surface temperature factor ($f_{Rsi} \ge 0.75$ for UK dwellings) and critical surface humidity (`80%` sustained RH) to avoid mould growth.
