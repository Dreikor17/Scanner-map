<div align="center">

# 📡 Scanner Map

### Live map of emergency-scanner calls: transcribed, geocoded, and plotted

Send radio calls from **SDRTrunk**, **TrunkRecorder**, or any **rdio-scanner-compatible** source. Scanner Map transcribes each call, picks out the address, looks it up, and puts the call **live on a map** you can play back.

![Node](https://img.shields.io/badge/Node-%E2%89%A518-339933?logo=node.js&logoColor=white)
![Python](https://img.shields.io/badge/Python-3.9–3.12-3776AB?logo=python&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-one%20container-2496ED?logo=docker&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-green)

</div>

---

This is a revival of [poisonednumber/Scanner-map](https://github.com/poisonednumber/Scanner-map), which is no longer maintained. What changed:

| | |
|---|---|
| 🐳 **One container** | `docker compose up -d --build` and a web setup wizard. Settings, database and API keys live in one volume, so updates keep them. |
| 🆓 **Free address lookups** | No API key and no bill: house-number addresses go to the **US Census Geocoder**, intersections and places to **OpenStreetMap**. Google and LocationIQ are still there if you want them, with a daily cap so they can't run up a bill. |
| 🛰️ **Talkgroups set themselves up** | Your radio software sends each talkgroup's name with every call, so talkgroups appear on their own. Tick the ones to map; changes apply without a restart. A RadioReference CSV import is optional. |
| ✂️ **No Discord** | The Discord bot is gone. Summaries and everything else live on the map. |

---

## 🧠 How it works

```
┌──────────────┐   call + audio   ┌───────────────┐   transcribe   ┌───────────────┐
│  SDRTrunk /  │ ───────────────► │  Bot server   │ ─────────────► │ faster-whisper│
│ TrunkRecorder│  (HTTP upload)   │   (bot.js)    │                │ / OpenAI / …  │
│ rdio-scanner │                  └──────┬────────┘                └───────────────┘
└──────────────┘                         │ transcript
                                         ▼
                                  ┌───────────────┐  address  ┌──────────────────────┐
                                  │ geocoding.js  │ ────────► │ US Census + OpenStreet│
                                  │ (AI finds the │ ◄──────── │ Map (free), or Google │
                                  │   address)    │  coords   │ / LocationIQ          │
                                  └──────┬────────┘           └──────────────────────┘
                                         ▼
                                  ┌───────────────┐  live (Socket.IO)  ┌──────────┐
                                  │  Web server   │ ─────────────────► │  Browser │
                                  │ map • API •   │                    │   map    │
                                  │  settings     │                    └──────────┘
                                  └───────────────┘
```

Two Node processes run from one launcher and share one SQLite database: the **bot** (call uploads, transcription, address lookup, summaries) and the **web server** (map, API, setup wizard, settings).

An AI model finds the address in each transcript: **Ollama** (free, runs on your own machine or another one on your network) or **OpenAI**.

**Which town.** With free geocoding, the address is looked up in one town at a time, and a match somewhere else does not count: first a town the call names as a place ("in the city of Riverton"), then the town the talkgroup serves (from its area or name in your talkgroup list, such as "Riverton PD 1", or the town set for its area in Settings), then other towns the call names ("Riverton Engine 1"). A house number found in any of these towns beats just the street in an earlier one. A town inside a street name ("Riverton Road") is not a town. With no town at all (a county-wide channel that names none), a house number is plotted only if that street exists in one town.

**Incidents.** Calls about the same place are shown as one marker. A call joins a marker when its address is within 200 m of it and the marker had a call in the last hour, on any channel; the marker's popup lists every call with its own audio, and a small number on the marker shows how many it holds. A call that could belong to two markers starts its own, because a wrong link is worse than a missing one. Moving or deleting a marker as admin acts on all of its calls.

**Follow-ups.** On fire and EMS talkgroups, radio traffic from the units sent to an incident is listed in its marker too, although those calls carry no address. A unit is tied to the incident when it answers the page by name ("Engine 9 responding"), and its radio is then followed until it says it is done, goes quiet for 20 minutes or answers another page. Dispatchers are never followed, and law talkgroups are left out, because an officer moves from one call to the next. This needs a radio recorder that sends the radio ID with each call.

**Marker icons.** A marker's icon follows the tag of the talkgroup of its first call: a tag that starts with "Law" gets the blue police pin (shield), "Fire" the red fire pin (flame) and "EMS" the green medical pin (cross). Talkgroups with no such tag are matched by name, and anything left gets the grey pin. Fire and EMS often share a dispatch channel, so a call on a fire talkgroup whose category is medical ("Medical Emergency", "Breathing Problems"), or whose category is "Other" but whose dispatcher says "Medical Incident", gets the medical pin, and a vehicle crash ("Vehicle Collision", "MVC") gets the orange crash pin (car) on any talkgroup. The rules are in `public/config.js` under `markerClassification`.

**Search.** The search box filters the pins to the calls whose words, category, channel or address contain what you type. Under it, it lists the matching calls of the chosen time range, with a Play button, also the ones with no pin (no address in the call, or one that could not be found). It also matches the AI summary's words, so a word only the summary uses still finds its call, and a call named in the summary ticker opens on a click.

**Live Feed.** Pick channels to listen to (the Live Feed button, or "Add to Live Feed" in a pin's popup). Each new call on them, also one that gets no pin, plays out loud, one call after another, and is listed in a bar at the bottom of the map with Play and, once it has a pin, Show. The bar says what it is doing (waiting, playing, how many are waiting) and has Channels and Stop buttons. The picks are kept in that browser. "Mute New Calls" silences the Live Feed too. A browser may hold the sound until the page is clicked once; the bar says so.

**Sound on phones.** Phones play nothing by itself until the page has been tapped once. After that first tap, a new call that Track New Calls brings up plays by itself, and so does a call that joins an incident whose popup is open. These calls play on a normal audio player, so an iPhone on silent plays them too, as it does the Play buttons. If a call comes in before the first tap, the map shows "Tap the map once to hear new calls." A Play button says "Pause" only while its call is really playing.

**One call at a time.** A call that comes in while another is playing waits its turn: Track New Calls goes to it when the playing call ends or is paused. Up to 10 calls wait; older ones are skipped and stay on the map.

---

## 🐳 Install with Docker (recommended)

You need Docker with Compose, and an Ollama server or an OpenAI key for the AI step.

```bash
git clone https://github.com/Dreikor17/Scanner-map.git
cd Scanner-map
docker compose up -d --build
```

Open **http://&lt;this-machine&gt;:8080** and follow the setup wizard. Then point your radio software at port **3306** (see [Connecting your radio source](#-connecting-your-radio-source)).

- **Your data** is in Docker volumes: `scanner_data` (settings, database, API keys), `scanner_audio` (call audio), `scanner_models` (downloaded Whisper models).
- **Update:** `git pull && docker compose up -d --build`. Settings and calls are kept.
- **Other ports:** change the left-hand numbers under `ports:` in `docker-compose.yml`.
- **NVIDIA GPU:** set `TORCH_VARIANT: cu124` in `docker-compose.yml`, uncomment the `deploy:` block, install the NVIDIA Container Toolkit, and pick **cuda** as the transcription device. The default image transcribes on the CPU, which works but is slow with large models; a remote faster-whisper server or OpenAI are the other options.

---

## 💻 Install without Docker

Prerequisites: **Node.js ≥ 18**, **FFmpeg** on your `PATH`, and **Python 3.9–3.12** if you transcribe locally.

```bash
git clone https://github.com/Dreikor17/Scanner-map.git
cd Scanner-map
```

| OS | Start |
|----|-------|
| **Windows** | double-click **`start.bat`** |
| **Linux / macOS** | `bash start.sh` |

The launcher installs what it needs and opens the setup wizard at **http://localhost:8080/setup**. When you finish, it restarts into the map (default port **80**).

---

## 🧙 The setup wizard

1. **Welcome & API key**: creates the key your radio software uses to upload calls. Copy it.
2. **Map**: your location and default zoom.
3. **Geocoding**: **Free** (recommended) or a paid provider, plus the **counties and cities** you cover. Only calls in those places are plotted. **Auto-fetch cities** fills in every city, village, town and township in your counties from the Census Bureau's lists (US only).
4. **Transcription**: local faster-whisper, a remote faster-whisper server, OpenAI, or ICAD. Optionally transcribe only some talkgroups.
5. **AI**: Ollama or OpenAI, for finding addresses and writing summaries.
6. **Audio storage**: local disk, S3 / R2 / B2 / MinIO, or the database.
7. **Network & access**: ports (outside Docker) and an optional login.
8. **Talkgroups**: they fill in as calls arrive. Tick the ones to map; **"Check dispatch only"** picks the dispatch channels, which is where addresses are announced. With nothing ticked, every talkgroup is mapped.

Everything can be changed later under **Settings** on the map (`/settings`), which also has API keys, users and sessions, manual plotting of calls that didn't geocode, call purge, database backup, logs, and updates.

---

## 📍 Address lookups

| Provider | Key | Cost | Notes |
|----------|-----|------|-------|
| **Free** (default) | none | free | Census for `123 Main St`, OpenStreetMap road data for `Main St & Oak Ave`, OpenStreetMap search for places. US addresses only for the Census part. |
| **LocationIQ** | yes | paid after the free tier | Stops for the day after `GEOCODING_PAID_DAILY_LIMIT` lookups (default 500). |
| **Google** | yes | paid | Same daily cap. The key never reaches the browser. |

The public OpenStreetMap servers allow about one lookup per second, which is plenty for one county. For more, run your own [Nominatim](https://nominatim.org/) and [Overpass](https://overpass-api.de/) servers and set `NOMINATIM_URL` / `OVERPASS_URL`.

The map's address search runs when you press **Enter**, not on every keystroke.

---

## 📡 Connecting your radio source

Use the **API key** from setup and the **upload port** (default `3306`).

### SDRTrunk
`Playlist → Streaming → +rdio-scanner`: server `http://<server>:3306`, your **API key**, and turn on streaming for the aliases you want. The **system name** you set in SDRTrunk is what Scanner Map files each talkgroup under.

### TrunkRecorder
TrunkRecorder sends every call; use the transcription whitelist to limit what gets transcribed.

```json
"uploadServer": "http://<server>:3306",
"uploadServerKey": "<your-api-key>",
"shortName": "<your-system-name>"
```

### rdio-scanner (downstream)
Add Scanner Map as a downstream server: URL `http://<server>:3306` and your API key.

---

## 🔧 Settings reference

Settings live in `.env` (written by the wizard; in Docker it's in the `scanner_data` volume). The main ones:

| Key | Purpose |
|-----|---------|
| `GEOCODING_PROVIDER` | `free` \| `locationiq` \| `google` |
| `GEOCODING_PAID_DAILY_LIMIT` | Daily cap on paid lookups (default 500) |
| `NOMINATIM_URL` / `OVERPASS_URL` | Your own OpenStreetMap servers (optional) |
| `GEOCODING_TARGET_COUNTIES` / `TARGET_CITIES_LIST` | Where calls are allowed to plot |
| `GEOCODING_AREA_TOWNS` | Talkgroup areas that are not a town but are served from one, as `area=town` pairs (e.g. `State University=Riverton`); see **Which town** |
| `MAPPED_TALK_GROUPS` | Talkgroups to map (`id` or `system:id`); empty = all |
| `TRANSCRIPTION_MODE` | `local` \| `remote` \| `openai` \| `icad` |
| `TRANSCRIBE_MODE` / `TRANSCRIBE_TALK_GROUPS` | `all` \| `whitelist` \| `blacklist` + the talkgroup list |
| `AI_PROVIDER` | `ollama` \| `openai` |
| `STORAGE_MODE` | `local` \| `s3` \| `r2` \| `b2` \| `minio` \| `db` |
| `WEBSERVER_PORT` / `BOT_PORT` | Web and upload ports (outside Docker) |
| `PUBLIC_DOMAIN` | Public URL for shared audio links; blank for local use |
| `ENABLE_AUTH` | `false` = public map, `true` = login required to view it (see **Logins** below) |
| `PAGE_TONES` | `cut` \| `quiet` \| `off`: what to do with pager tones before a page |
| `INCIDENT_RADIUS_M` / `INCIDENT_QUIET_MINUTES` / `INCIDENT_MAX_HOURS` | When calls share a marker: how close (default 200 m), how recent the marker's last call (60 min), and the longest one marker can run (12 h) |
| `INCIDENT_FOLLOW_TAGS` / `INCIDENT_FOLLOW_QUIET_MINUTES` / `INCIDENT_DISPATCH_RADIOS` | Follow-ups: the talkgroup tags whose unit traffic is linked to incidents (default `Fire,EMS`; empty turns it off), how long a unit's radio is followed without a call (20 min), and radio IDs of dispatchers that are not recognised on their own |

### Logins

Setup always creates an **admin** account (password of at least 8 characters). Only the admin can open Settings, manage users, and edit or delete calls. Upgrading from a version without one? Settings asks for the password before it saves anything else.

Then choose who can view the map, under **Settings → Network & Auth → Map access** (restart to apply):

- **Public:** anyone with the link sees the map, the live feed and call audio. There is no sign-in button: the admin goes to `/admin` (for example `http://<this-host>:8080/admin`), enters the admin password, and lands on the map with the Settings menu.
- **Login required:** everything except `/api/health` needs the admin or an account you add under **Settings → Users** (view only), call audio included. Set `PROTECT_AUDIO=false` to let anyone with a link play it.

Uploads from SDRTrunk use their API key either way.

---

## 🗂️ Project layout

```
Scanner-map/
├─ Dockerfile / docker-compose.yml   # the one-container install
├─ start.js / start.bat / start.sh   # launcher for installs without Docker
├─ bot.js                            # call uploads, transcription, summaries
├─ webserver.js                      # map, REST API, settings
├─ geocoding.js                      # address extraction + lookup
├─ transcribe.py / tone_detect.py    # local Whisper + two-tone detection
├─ src/
│  ├─ geo/        # free (Census + OpenStreetMap) and paid lookup providers
│  ├─ setup/      # setup wizard server, routes, settings writer, maintenance
│  ├─ db/         # migrations
│  ├─ storage/    # local / S3-compatible / database audio storage
│  └─ security/   # logins, sessions, API keys
├─ public/        # map, setup wizard, settings page
└─ scripts/       # migrate, reset-setup, update, syntax-check
```

---

## 🛠️ Troubleshooting

| Symptom | Fix |
|---------|-----|
| Calls arrive but nothing is plotted | Check the call's town is in your target counties/cities, and that the talkgroup is ticked (or nothing is ticked). The log says why each address was skipped. |
| Intersections don't plot | The public OpenStreetMap road servers (Overpass) may be busy, down, or may have blocked your address; Scanner Map tries backup mirrors and retries a few minutes later. Your own Overpass server avoids this. |
| Local transcription is slow | Use a smaller `WHISPER_MODEL`, a GPU build, or a remote faster-whisper server. |
| Port 80 won't bind (without Docker) | Use another `WEBSERVER_PORT`, or free the port. |
| Redo first-time setup | `node scripts/reset-setup.js` (`--hard` also wipes the database). |
| Logs | Settings → Maintenance, or `docker compose logs -f`. |

---

## 🤝 Contributing

Issues and pull requests are welcome on [GitHub](https://github.com/Dreikor17/Scanner-map). Thanks to **poisonednumber** for the original project.

## 📜 License

MIT, as declared by the original project in `package.json`.
