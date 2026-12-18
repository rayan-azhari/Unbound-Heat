# Thermal Physics & Learning Methodology

Unbound Heat combines **building-physics priors** with **online empirical learning** so the system behaves intelligently from day one and steadily refines itself to your exact home and boiler.

---

## 1. Directional Wind-Chill & Exposed-Facade Model (`src/weather.mjs`)

Elevated or corner homes with exposed external walls and roof surfaces lose heat significantly faster in high winds due to convective surface heat transfer and air infiltration.

Using Open-Meteo current wind speed $v_{\text{wind}}$ (km/h) and wind bearing $\theta$ (degrees), Unbound Heat dynamically parses `flatProfile.exposedWalls` (any combination of compass directions, with `"long"` walls weighted `1.0`, `"narrow"` walls `0.72`, and standard walls `0.85`) plus a roof baseline (`0.45` when `isTopFloor` is true, `0.25` otherwise):

$$\text{directionalFactor} = \max\!\Big(\text{roofBaseline},\; \max_{w \in \text{walls}} \big(\max(0, \cos(\Delta\theta_w)) \cdot \text{weight}_w\big)\Big)$$

$$\text{windHeatLossMultiplier} = 1 + \frac{v_{\text{wind}}}{10} \cdot s_{\text{wind}} \cdot \text{directionalFactor}$$

- Calm conditions produce `1.0×`.
- Strong winds blowing directly onto an exposed long wall scale up to `~1.45×–1.55×`, automatically extending adaptive pre-heating lead times.

---

## 2. Boiler Flow Temperature & EN 442 Radiator Scaling (`src/automation.mjs`)

Radiator heat emission varies nonlinearly with excess water temperature according to the **EN 442** radiator exponent ($n \approx 1.3$):

$$\text{flowFactor} = \left(\frac{T_{\text{flow}} - 20}{60 - 20}\right)^{1.3}, \qquad \text{areaFactor} = \text{clamp}\!\left(\frac{60}{A_{\text{m}^2}}, 0.7, 1.3\right)$$

$$R_{\text{prior}} = R_{\text{ref}} \cdot \text{flowFactor} \cdot \text{areaFactor}$$

### Condensing Boiler Efficiency & Flow Advisor
Modern condensing gas boilers only recover latent heat from flue water vapour when the **return water temperature drops below ~54–55 °C**:
- Estimated return temperature: $T_{\text{return}} \approx T_{\text{flow}} - 14\,^\circ\text{C}$.
- Efficiency curve:
  - $T_{\text{return}} \le 35\,^\circ\text{C}$ → ~95% (peak condensing)
  - $T_{\text{return}} \le 45\,^\circ\text{C}$ → ~93% (deep condensing, e.g., 58 °C flow)
  - $T_{\text{return}} \le 52\,^\circ\text{C}$ → ~90% (condensing)
  - $T_{\text{return}} \ge 56\,^\circ\text{C}$ → ~83% (mostly non-condensing, e.g., 70 °C flow)
- **Suggested Flow Temperature:** Uses effective wind-chilled outdoor temperature $T_{\text{eff}} = T_{\text{out}} - (\text{windMult} - 1)\cdot 6$ to suggest `55 °C` (mild), `57 °C` (cool), `60 °C` (cold), or `63 °C` (sub-zero windy snaps).

---

## 3. Adaptive Pre-Heating

When the next schedule block calls for a warmer target ($T_{\text{next}} > T_{\text{current}} + 0.4\,^\circ\text{C}$, after applying any per-room `offsetC`), the engine estimates the effective heat-up rate under current weather:

$$\text{coldPenalty} = \text{clamp}\!\left(\frac{T_{\text{next}} - T_{\text{out}}}{13}, 0.75, 1.45\right)$$

$$R_{\text{eff}} = \max\!\left(0.45,\; \frac{R_{\text{heat}}}{\text{coldPenalty} \cdot \sqrt{\text{windHeatLossMultiplier}}}\right)$$

$$\text{leadMinutes} = \min\!\left(\text{maxPreheatMinutes},\; \left\lceil \frac{T_{\text{next}} - T_{\text{in}}}{R_{\text{eff}}} \cdot 60 + 8 \right\rceil\right)$$

Heating begins early precisely when `minutesUntilNext <= leadMinutes`.

---

## 4. Facade Solar Anti-Overshoot

Solar gain windows adapt automatically to your `flatProfile.exposedWalls` orientation (East morning `07:00–12:00`, South midday `10:00–16:30`, West afternoon `11:30–19:30` local time). When current `direct_radiation ≥ 260 W/m²` (or the upcoming 2-hour forecast exceeds `1.15×` threshold) and the room is already within `0.6 °C` of a comfort target (`≥ 19.0 °C`), the target is trimmed by `0.5 °C` so the boiler shuts off ahead of free solar gain.

---

## 5. Online Thermal Rate Learning

`updateThermalLearning()` continuously monitors live temperature streams for clean heating and cooling runs (excluding open-window events):

| Episode Type | Entry Condition | Capture Threshold | Outlier Bounds |
| :--- | :--- | :--- | :--- |
| **Heat-up** | `mode == "heat"` and `target - indoor >= 0.8 °C` | Duration `≥ 24 min` and rise `≥ +0.40 °C` | `0.30 – 5.00 °C/hr` |
| **Cool-down** | `mode == "off"` or `indoor - target >= 0.8 °C` | Duration `≥ 36 min` and drop `≥ 0.25 °C` | `0.08 – 2.50 °C/hr` |

Captured samples are persisted to `thermal_samples` in SQLite alongside the active `boiler_flow_c`. Over a rolling 30-day window, heat-up samples are filtered to within `±5 °C` of your current boiler flow temperature (so changing your boiler from `70 °C` to `58 °C` never pollutes the new curve), and the empirical mean is blended smoothly with the physics prior:

$$w = \min\!\left(0.8,\; \frac{N_{\text{samples}}}{10}\right), \qquad R_{\text{effective}} = (1 - w)\cdot R_{\text{prior}} + w \cdot \bar{R}_{\text{learned}}$$

---

## 6. Per-Room Open Window Detection

Open-window detection runs independently for every paired room (`Map<nodeId, Array>`), so opening a bedroom window only pauses that room's TRV without turning off the rest of the home:

- Buffers 45 minutes of high-resolution (`0.01 °C`) readings in memory per room.
- Triggers when indoor temperature drops by `≥ dropThresholdC` (default `0.6 °C`) relative to the peak inside the last `windowMinutes` (default `6 min`) while `T_in − T_out ≥ 2.5 °C`.
- Sets that room's thermostat `mode = off` for `pauseMinutes` (default `20 min`).
- **Early Auto-Resume:** Tracks the minimum temperature seen during the pause; after 5 minutes, if temperature climbs back by `≥ 0.15 °C`, heating resumes automatically.

---

## 7. Boiler Activity Inference & Comfort Score

- **Heating Inference:** When a thermostat does not report `PIHeatingDemand` over Matter, firing is inferred if `mode === "heat"` and either `T_in <= T_target − 0.15 °C` or `T_in <= T_target + 0.15 °C` while rising (`> +0.05 °C`).
- **24h Comfort Score (0–100):** Rewards tight indoor tracking around target (`|T_in − T_target|`) during occupied heating periods (excluding Away, Holiday, Off, and deliberate setback cooldowns so energy saving is never penalised), with a gentle penalty only when average humidity falls outside the healthy `35–65%` comfort range.

---

## 8. Dew-Point Condensation & Mould Risk Physics (`src/energy.mjs`)

To protect exposed top-floor and North-facing walls from damp and black mould, `computeAirHealth()` combines the **Magnus-Tetens** saturation vapour pressure equation with the UK Building Regulations surface temperature factor ($f_{Rsi}$):

$$\gamma(T, RH) = \frac{17.625 \cdot T}{243.04 + T} + \ln\!\left(\frac{RH}{100}\right), \qquad T_{\text{dew}} = \frac{243.04 \cdot \gamma}{17.625 - \gamma}$$

$$T_{\text{wall}} = T_{\text{out}} + f_{Rsi} \cdot (T_{\text{in}} - T_{\text{out}})$$

- Uses $f_{Rsi} = 0.72$ for exposed top-floor homes (and $0.78$ otherwise) to approximate cold external corner temperatures.
- Computes relative humidity directly at the cold wall surface: $RH_{\text{wall}} = \frac{e_a(T_{\text{in}}, RH)}{e_s(T_{\text{wall}})} \times 100\%$.
- Classifies indoor air into **Healthy air** (`low`), **Elevated moisture** (`moderate`: wall RH `≥ 68%` or dew-point margin `≤ 3.5 °C`), or **Condensation / mould risk** (`high`: wall RH `≥ 80%`, margin `≤ 1.5 °C`, or room RH `≥ 70%`).

---

## 9. UK Gas Cost, Savings & Boiler Fault Watchdog (`src/energy.mjs`, `src/automation.mjs`)

- **Estimated Energy & Spend:** Multiplies inferred boiler firing hours by the configured average modulated boiler output (`energy.boilerOutputKw`, default `5.5 kW` for a modulated condensing combi in a ~60 m² flat) and prices it at either a fixed `p/kWh` rate or the live **Octopus Energy UK Tracker** unit rate (`api.octopus.energy`, refreshed every 6 hours for the configured UK GSP region).
- **Condensing & Automation Savings:** Compares actual estimated `kWh` against an 83% non-condensing 70 °C baseline to estimate condensing savings, and estimates avoided fuel during logged `away` (`25%` equivalent duty) and `open_window` (`70%` equivalent duty) intervals.
- **Boiler Fault Watchdog:** Whenever a room actively calls for heat (`target - indoor >= 0.8 °C` in `heat` mode with no Open Window pause), the engine monitors temperature rise. If elapsed time reaches `watchdog.heatingCheckMinutes` (default `45 min`) with less than `0.15 °C` rise, a critical fault alert is raised in the UI and sent via configured push channels, clearing automatically once heating recovers.
