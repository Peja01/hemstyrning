# Hemstyrning

Styr en NIBE-värmepump och två elbilsladdare (Charge Amps Halo och Zaptec Go) efter
spotpris (SE2), effekttariff (E.ON) och SMHI:s väderprognos. Realtidseffekten kommer
från Tibber Pulse.

## Så fungerar det

| Del | Vad den gör | Källa |
|---|---|---|
| Priser | Hämtar dagens och morgondagens spotpriser (15-minutersperioder) | elprisetjustnu.se, fungerar utan Tibber-avtal |
| Väder | Temperaturprognos för din position | SMHI SNOW1gv1 |
| Effekt | Effekt och fasströmmar i realtid | Tibber Pulse (websocket) |
| Planerare | Väljer billigaste laddperioderna före "klar senast", och värmekurvans förskjutning per period | `planner.py` |
| Effektvakt | Räknar timmens medeleffekt och sänker eller pausar laddarna så att du håller dig under målet. Tar också hänsyn till huvudsäkringen | `peakguard.py`, `tariff.py` |
| Enheter | Zaptec Cloud API, Charge Amps eAPI, myUplink API | `devices/` |
| Webb | Status, prisgraf, plan och knappar för Auto / Ladda nu / Stoppa | http://<pi>:8080 |

**Laddning:** bilarna får de billigaste perioderna före sin "klar kl". De planeras tillsammans
inom `charging_capacity_kw`, så att båda inte laddar fullt samtidigt. Den **prioriterade bilen**
(stjärnan i gränssnittet) planeras först och får ström först när effekten är begränsad. Perioder
inom effektfönstret får ett påslag (0,5 kr/kWh) så att natten föredras. "Ladda nu" tvingar på
laddningen, men effektvakten kan fortfarande sänka strömmen om taket skulle överskridas.

**Innetemperatur:** pumpens rumsgivare (BT50) läses via myUplink. Under lägsta innetemperatur
höjs värmen alltid och elpatronen får gå, oavsett pris och effekt. Nära gränsen sänks värmen
aldrig, och över maxgränsen förvärms det inte. Läget **Komfort** sänker aldrig värmen.

**Elpatron:** i Auto blockeras den när elen är dyr eller när effekttoppen är nära. Den kan också
tvingas till Tillåt eller Blockera. Kräver att `addition_param` pekar på pumpens parameter för
elpatronens max effekt.

**Extra varmvatten:** knappen på Hem och under Värmepump slår på pumpens extra varmvatten
(NIBE "Tillfällig lyx", som värmer med elspetsen) i 3, 6 eller 12 timmar, eller stänger av det.
Under tiden får elpatronen gå även om Auto annars hade blockerat den (Blockera vinner ändå).
Påslaget skickas igen varannan timme medan det pågår, och avstängningen när tiden är slut.
Ställ in parametern under Inställningar, Avancerat: `48132` på F-serien (värde 1 = 3 timmar,
4 = engångshöjning) eller `50004` på S-serien (värde 1 = på). Tomt = styrs inte.

**Värmepump:** billigaste fjärdedelen av perioderna höjer förskjutningen (upp till +2 när det
är kallare än 5 °C), dyraste fjärdedelen sänker den (−3, men bara −1 under −15 °C). Är
prisskillnaden liten görs inget.

**Effektmål:** om månaden redan har sina N toppar över målet höjs målet till den lägsta av
dem, eftersom det inte lönar sig att hålla sig längre ner.

## Elbilarnas batterinivå (Kia EV6, Citroën ë-C4)

Bilarna läses via **Tibber Data API**, Tibbers officiella och kostnadsfria API. Tibber har redan avtal med biltillverkarna,
så vi slipper inofficiella Kia Connect- och MyCitroën-gränssnitt som ofta slutar fungera. Inget Tibber-elavtal krävs.

1. Lägg till bilarna i Tibber-appen (Kia Connect- respektive MyCitroën-inloggning). Stäng av Tibbers egen smartladdning för dem,
   annars styr två system samma bil.
2. Logga in på https://data-api.tibber.com/clients/manage och skapa en klient. Som *Redirect URI* anges adressen som visas
   i appen under Inställningar → Elbilar via Tibber (`https://<projekt>.supabase.co/functions/v1/hem-api/tibber/callback`).
3. Klistra in klient-id och klienthemlighet i appen, spara och tryck **Logga in hos Tibber**.

`hem-tick` hämtar batterinivå, räckvidd och om kabeln sitter i var 10:e minut. Bilen kopplas till laddaren efter bilmärke
(eller välj under Avancerat). När batterinivån är känd ställer man in "Ladda till 80 %" i stället för kWh, och planen räknar
ut energin som behövs: (mål − nu) × batteri ÷ 0,9. Är nivån äldre än 12 timmar används inställda kWh som förut.

## Loggning

Allt sparas i `data/historik.db` (SQLite):

| Tabell | Innehåll |
|---|---|
| `prices` | Alla spotpriser som hämtats, per kvart |
| `power` | Medeleffekt, maxeffekt och fasströmmar per minut från Pulse |
| `energy` | Förbrukning per kvart med spotpris och kostnad |
| `events` | Allt som skickats till laddare, värmepump och elpatron, med orsak |

Fliken Historik i appen visar månadens förbrukning och kostnad, de senaste dygnen och händelser.
CSV för Excel: `/api/export/energy.csv`, `power.csv`, `prices.csv` och `events.csv`
(välj period med `?start=2026-12-01&end=2027-01-01`).

## Android-app

Installera appen genom att öppna
https://github.com/peja01/hemstyrning/releases/latest/download/hemstyrning.apk på telefonen.
Steg för steg finns i [android/README.md](android/README.md).

## Kom igång (Raspberry Pi eller annan dator med Docker)

```bash
cp config.example.yaml config.yaml   # justera position, laddare, tariff
cp .env.example .env                 # fyll i tokens och lösenord
docker compose up -d --build
```

Öppna sedan http://<datorns-ip>:8080. Appen startar i **torrkörning** (`dry_run: true`): den
räknar och visar allt men skickar inget till enheterna. Sätt `dry_run: false` när planen ser rimlig ut.

### Det här behövs

- **Tibber:** token från developer.tibber.com och ditt home id.
- **Zaptec:** inloggningen till Zaptec-portalen. Laddaren får inte stå i "stand-alone mode".
- **Charge Amps:** inloggning plus en API-nyckel som du begär hos Charge Amps support.
- **myUplink:** skapa en app på dev.myuplink.com. För att skriva till pumpen krävs Premium (Manage).
  Kör `docker compose run --rm hemstyrning python -m hemstyrning.main --config /config/config.yaml --list-params`
  för att hitta rätt parameter-id för värmekurvans förskjutning på din modell.

## Att kontrollera

- E.ON:s effektavgift gäller från 1 september 2026, men exakta regler (fönster, månader, antal
  toppar, pris) behöver bekräftas mot din faktura eller Mina sidor. Allt går att ändra under `tariff:`.
- Bilarnas laddnivå (Kia Connect, Citroën/Stellantis) är inte inkopplad ännu. Laddbehovet anges
  som `energy_kwh` per laddare.

## Utveckling

```bash
pip install -e '.[dev]'
pytest
```
