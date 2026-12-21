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

- Because a relay thermostat does not measure return pipe temperature directly, the prior estimates $T_{\text{return}} \approx T_{\text{flow}} - 14\,^\circ\text{C}$ (a mid-range assumption between legacy UK `11 °C` design drops and modern condensing `15 to 20 °C` design drops per **CIBSE / BS EN 12831**; actual `ΔT` narrows as a modulating boiler throttles down). Online SQLite learning then replaces most of this prior with measured room heat-up rates.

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

Salford Energy House testing confirmed that lowering boiler flow temperature slows warm-up (for example, morning warm-up lengthening from `23 min` at `80 °C` to `37 min` at `60 °C`). When the next schedule block (or dated Holiday return) calls for a warmer target ($T_{\text{next}} > T_{\text{current}} + 0.4\,^\circ\text{C}$, after applying any per-room `offsetC`), the engine averages Open-Meteo's **upcoming hourly forecast temperature** ($\bar{T}_{\text{out,fcst}}$) and **directional wind heat-loss multiplier** ($\bar{M}_{\text{wind,fcst}}$) across the actual upcoming warm-up window `[t_target - maxPreheatMinutes, t_target]` (falling back to current weather if the target is beyond the 18-hour forecast horizon).

To avoid double-counting winter coldness and wind on heat-up rates that were already learned during cold winter days, the engine blends a learned reference baseline ($\Delta T_{\text{ref}}$ and $M_{\text{wind,ref}}$) from `thermal_samples` using the same weight $w$ as the heat-up rate:

$$\text{coldPenalty} = \text{clamp}\!\left(\frac{T_{\text{next}} - \bar{T}_{\text{out,fcst}}}{\Delta T_{\text{ref}}}, 0.75, 1.45\right), \qquad \text{relWind} = \text{clamp}\!\left(\sqrt{\frac{\bar{M}_{\text{wind,fcst}}}{M_{\text{wind,ref}}}}, 0.85, 1.35\right)$$

$$R_{\text{eff}} = \max\!\left(0.45,\; \frac{R_{\text{heat}}}{\text{coldPenalty} \cdot \text{relWind}}\right)$$

$$\text{leadMinutes} = \min\!\left(\text{maxPreheatMinutes},\; \left\lceil \frac{T_{\text{next}} - T_{\text{in}}}{R_{\text{eff}}} \cdot 60 + 8 \right\rceil\right)$$

Heating begins early precisely when `minutesUntilNext <= leadMinutes` and **latches** until the target schedule block starts so the boiler does not short-cycle if the room reaches within `0.2 °C` early.

### Optimal Stop (Adaptive Pre-Setback Coast-Off)
Before a cooler setback block (such as `23:00` Night setback, where $T_{\text{next}} \le T_{\text{current}} - 1.0\,^\circ\text{C}$), the engine uses your learned `coolDownRateCPerHour` adjusted for current indoor-outdoor $\Delta T$ and wind to compute whether passive cooling will keep the room within `0.4 °C` of comfort until the setback begins. When safe to coast (10 to 60 minutes ahead of setback), it stops heating early (`optimal_stop`) and logs avoided fuel.

---

## 4. Facade Solar Anti-Overshoot & Summer Overheating Advisor

**CIBSE TM59** and **UK Building Regulations Approved Document Part O** highlight West-facing glazing in insulated London flats as particularly prone to afternoon solar heat gain, because low-altitude afternoon sun strikes vertical glass closer to normal incidence while indoor heat is retained by insulated envelopes.

Solar gain windows adapt to `flatProfile.exposedWalls` (East morning `07:00–12:00`, South midday `10:00–16:30`, West afternoon `11:30–19:30` local time). Unbound Heat requests Open-Meteo's **vertical tilted irradiance** (`global_tilted_irradiance` at `tilt=90°` with `azimuth` auto-derived from your primary sunlit facade, e.g. `+90°` for West, `0°` for South, `-90°` for East), falling back cleanly to `direct_radiation` if unavailable. When vertical irradiance reaches `>= 260 W/m²` (or the upcoming 2-hour forecast exceeds `1.15×` threshold) and the room is within `0.6 °C` of a comfort target (`>= 19.0 °C`), the target is trimmed by `0.5 °C` so the boiler shuts off ahead of free solar gain. In overcast mid-winter weeks, irradiance stays below threshold; its main benefit occurs during clear **late-winter and shoulder-season afternoons (February to May, September to November)**.

During warm weather (`>= 24 °C` indoors or strong afternoon sun), the **Summer Overheating & Night-Purge Cooling Advisor** (`computeOverheatingAdvisor`) surfaces proactive prompts to close solar-facing blinds before peak West sun and open windows for night-purge ventilation once outdoor air drops below indoor temperature.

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

- Under **BRE IP 1/06** and **Approved Document L**, the UK statutory minimum temperature factor for dwellings is **$f_{Rsi} \ge 0.75$**. Unbound Heat uses **$f_{Rsi} = 0.72$** as a conservative cold-corner / thermal-bridge early-warning proxy for exposed top-floor junctions (and `0.78` for non-top-floor walls).
- Computes relative humidity directly at the cold wall surface: $RH_{\text{wall}} = \frac{e_a(T_{\text{in}}, RH)}{e_s(T_{\text{wall}})} \times 100\%$.
- Under **BS EN ISO 13788** (IEA Annex 14), **sustained** surface RH `>= 80%` (evaluated on a monthly-mean basis in the standard, rather than a brief post-shower spike) creates conditions for mould germination. Unbound Heat classifies real-time risk into **Healthy air** (`low`), **Elevated moisture** (`moderate`: wall RH `>= 68%` or dew-point margin `<= 3.5 °C`), or **Condensation / mould risk** (`high`: wall RH `>= 80%`, margin `<= 1.5 °C`, or room RH `>= 70%`) to prompt early ventilation before damp persists.
- **Outdoor Dew-Point Ventilation Advice:** Using Open-Meteo `relative_humidity_2m`, Unbound Heat also calculates outdoor dew point ($T_{\text{dew,out}}$). When indoor humidity is elevated, it only advises opening windows when outdoor air is genuinely drier in absolute moisture terms ($T_{\text{dew,out}} < T_{\text{dew,in}} - 1.5\,^\circ\text{C}$), and recommends an extractor fan or dehumidifier on muggy shoulder-season days.

---

## 9. 3-Regime Boiler Modulation, RC Thermal Balance, Smart Meter Analytics & Watchdogs (`src/energy.mjs`, `src/smart-meter.mjs`, `src/automation.mjs`)

- **Boiler Hardware Presets & 3-Regime Modulation (`BOILER_PRESETS`, `simulateModulatingBoiler`):** Models UK condensing boiler datasheet profiles — including **Worcester Bosch Greenstar 4000 25kW / 30kW Combi** (`3.0–24.0 kW` CH net output, `1:8` / `1:10` modulation), Greenstar 8000+, Vaillant ecoTEC plus, Viessmann Vitodens 100-W, Ideal Logic Max Combi2, Baxi 800, and Custom — across **Relay On/Off TPI (`relay_tpi`)** and **Digital Modulating (`modulating`, OpenTherm / EMS)** wiring:
  1. **Cold-Start Primary Loop Ramp (`ramp`):** Higher initial burner output (`~1.42×` steady radiator rejection, clamped to `[P_min, P_max]`) during the first `~14 min` after an idle gap while heating cold primary water and radiator steel, with cold-return condensing efficiency gain.
  2. **TPI / Modulated Active Warm-Up (`heatup`):** Smoothly tapers across the TPI proportional bandwidth ($B_p \approx 1.15\,^\circ\text{C}$) between active radiator warm-up power ($P_{\text{warmup,net}}$) and real-time maintenance demand.
  3. **Steady-State TPI / Minimum-Modulation Maintenance (`maintenance`):** Because Matter thermostats like tado° X do not expose `PIHeatingDemand` and hold room temperature within `±0.15 °C` of target via periodic TPI relay bursts, binary threshold inference misses daytime maintenance gas. Unbound Heat derives closed-form first-order RC building parameters ($C_{\text{th}} = \frac{P_{\text{warmup,net}}}{R_{\text{heat}} + R_{\text{cool}}}$, $H = \frac{C_{\text{th}} R_{\text{cool}} \cdot 1000}{\Delta T_{\text{ref}}}$) and evaluates continuous heat-balance demand $Q_{\text{req}} = \max(0,\; H \cdot \Delta T \cdot M_{\text{wind}} - Q_{\text{solar}} + C_{\text{th}}\frac{dT_{\text{in}}}{dt})$, duty-cycling below $P_{\text{min}}$ and converting to **Gross (HHV) gas input** via `computeBoilerCondensingEfficiency()`.
- **Split Gas vs Electricity Tariffs & Auxiliary Power:** Gas spending is always priced strictly against gas rates (`getActiveGasUnitRatePence()`, supporting Fixed `p/kWh` or live Octopus Tracker valid for the current timestamp) plus pro-rata daily gas standing charge (`standingChargePence`), while electricity uses `getActiveElectricityUnitRatePence()` (supporting cached half-hourly Octopus Agile/Cosy slots or **3-Band Static Time-of-Use** Green / Amber / Red bands). Estimated boiler auxiliary electricity (preset pump/fan watts while firing + standby watts) is surfaced separately.
- **Smart Meter Disaggregation, Calibration, HTC & Weather-Normalised HDD:** When connected to Hildebrand Bright / Glowmarkt DCC (`src/smart-meter.mjs`), Unbound Heat trims unpublished trailing zero-padded DCC slots, uses the 3-regime space-heating slot expectation to separate **Domestic Hot Water (DHW) & Gas Hob/Oven** spikes from **space heating** without misclassifying daytime TPI maintenance as DHW, auto-calibrates both `boilerOutputKw` and `calibratedHtcWPerK` (`W/K`), evaluates weather-normalised **`kWh / Heating Degree Day`** (base `15.5 °C`), replays 7-day metered usage against UK Price Cap / Fixed / ToU / Octopus tariffs (`Tariff Replay`), and renders strictly overlapping **Metered vs Estimated Gas** reconciliation bars.
- **Condensing & Automation Savings:** Compares actual estimated `kWh` against an `84%` gross (HHV) non-condensing `70 °C` baseline (`(eff - 84) / eff`) to estimate condensing savings, and estimates avoided fuel from SQLite-aggregated `away`, `open_window`, and `optimal_stop` durations.
- **Boiler Fault Watchdog & Summer TRV Valve Exercise:** Whenever a room actively calls for heat (`target - controlTempC >= 0.8 °C` in `heat` mode with no Open Window pause), the engine monitors rise. If elapsed time reaches `watchdog.heatingCheckMinutes` (default `45 min`) with less than `0.15 °C` rise, a critical fault alert is raised and pushed. During extended idle summer periods (`>= 30` days without heating), an opt-in **TRV Anti-Seize Valve Exercise** can run a 3-minute monthly pin stroke to prevent sticking radiator valves.
- **Thermal-Inertia Anti-Overshoot (Coast-In):** Uses a responsive 6 to 8 minute rise slope with hysteresis latching: when rising briskly (`>= 0.8 °C/h`) within the learned coast margin (`0.2 to 0.6 °C` below target, default `0.3 °C`), the controller trims target by `-0.5 °C` (`coast_in`) and holds the latch until the room peaks/levels off so residual radiator heat glides onto target without short-cycling.
- **Follow-Me Active Sensor Steering:** When multiple Matter thermostats or passive Matter temperature sensors (`0x0402`) are paired, `sensorControl` (`average` or time-of-day `schedule`) computes the mean temperature of active sensors across Auto, Eco, Holiday Pre-Heat, and Boost modes, applying a `0.15 °C` deadband and bounded compensation offset (`±3.0 °C`) to prevent Thread radio chatter.
- **Dynamic Grid Carbon & Time-of-Use Tariff Shifting (`src/grid.mjs`):** Polls the UK National Grid ESO Carbon Intensity API by postcode outcode (and cached Octopus Agile / Cosy or static 3-band Green / Amber / Red electricity rates when selected) to optionally pre-warm `+0.5 °C` during clean/off-peak periods and coast `-0.5 °C` during peak windows. For flat-rate gas boilers, leaving grid shifting disabled avoids unnecessary gas heat-loss since boiler auxiliary electricity during peak hours is minimal (`~40 W`).

---

## 10. Primary Standards & References

- **Nesta & University of Salford Energy House (2022):** *Money Saving Boiler Challenge* technical testing of domestic condensing combi boiler flow temperatures (`80 °C / 75 °C / 70 °C` vs `60 °C`).
- **BS EN 442-1 & BS EN 442-2:** *Radiators and convectors: Technical specifications, test methods and thermal output rating* ($\Delta T_{\ln}$ and characteristic exponent $n$).
- **BS EN ISO 6946:2017 (Annex C):** *Building components and building elements: Thermal resistance and thermal transmittance* (external surface convective heat transfer).
- **ASHRAE Handbook of Fundamentals & CIBSE Guide A (Environmental Design) & BS EN 12831:** Wind pressure coefficients, atmospheric boundary-layer height profiles, and building infiltration heat loss.
- **CIBSE TM59 & UK Approved Document Part O (2021):** Assessment of residential solar gain and West-facing overheating risk in London flats.
- **Alduchov, O. A., & Eskridge, R. E. (1996):** *Improved Magnus Form Approximation of Saturation Vapor Pressure*, Journal of Applied Meteorology, 35(4), 601–609.
- **BS EN ISO 13788:2012 & BRE Information Paper IP 1/06:** Internal surface temperature factor ($f_{Rsi} \ge 0.75$ for UK dwellings) and critical surface humidity (`80%` sustained RH) to avoid mould growth.
