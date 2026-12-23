# Astrolinks

A self-hosted start page for your homelab: your services, your bookmarks and your Docker host at a glance, in one keyboard-friendly dashboard, light or dark.

![The Astrolinks dashboard: Docker host stats along the top, a centered "Astrolinks" title with "10 of 12 services online", a grid of service cards with status badges, and four groups of bookmarks](docs/screenshot.png)

## Features

- **Icons:** each card can show an icon from [Dashboard Icons](https://github.com/homarr-labs/dashboard-icons), the service's own favicon, an image URL or a file of your own.
- **Services:** a card per app with its address, a short description and a live status badge (online, degraded or offline). Astrolinks checks each service's address every 30 seconds, even when nobody has the dashboard open.
- **Bookmarks:** links sorted into groups.
- **Search and launcher:** press `/` (or `Ctrl+K` / `Cmd+K`) and type to filter services and bookmarks, use the arrow keys to pick one, and `Enter` to open it.
- **Edit in the browser:** sign in, then click **Edit** to add, change or remove services and bookmarks, and drag them (or bookmark groups) into a new order, also by touch or keyboard. Changes are saved on the server, so every device sees the same dashboard.
- **Plain YAML config:** everything lives in one readable file that you can also edit by hand. Comments and ordering survive saves from the dashboard.
- **Live Docker stats:** running containers, CPU, memory, network traffic, images and host uptime along the top, refreshed every few seconds.
- **Light, dark or system theme**, five accent colours and a compact layout.
- **Works on any screen:** responsive from phones to desktops, usable with the keyboard alone, and it respects reduced-motion settings.

## Quick start with Docker Compose

This is the recommended way to run Astrolinks. You need Docker with the Compose plugin.

```sh
git clone https://github.com/seanrobmerriam/astrolinks.git
cd astrolinks
docker compose up -d
```

Then open `http://<server-ip>:4321`.

The dashboard starts **read-only**. To edit it in the browser, set a password (see [Signing in](#signing-in)):

```sh
docker compose run --rm astrolinks node scripts/hash-password.ts
```

Put the printed hash in `ASTROLINKS_PASSWORD_HASH` in `compose.yaml`, then run `docker compose up -d` again.

[`compose.yaml`](compose.yaml) runs two containers:

- **astrolinks:** the dashboard. Your config is kept in the `astrolinks-data` volume, so it survives updates.
- **docker-proxy:** a [read-only proxy](https://github.com/Tecnativa/docker-socket-proxy) in front of the Docker socket. Astrolinks reads its stats through it and never touches the socket itself. The proxy refuses everything except the few read-only requests the stats need, so Astrolinks can't start, stop or remove containers. It has no published port, so only Astrolinks can reach it.

To update later:

```sh
git pull
docker compose up -d --build
```

To edit the config file by hand, open a shell in the container, or bind-mount a folder instead of the volume. The container runs as user `1000`, so the folder must be writable by that user:

```yaml
    volumes:
      - ./data:/data   # then: sudo chown 1000:1000 ./data
```

## Quick start without Docker

You need [Node.js](https://nodejs.org) 22.23 or newer, and [Bun](https://bun.sh) to install dependencies.

```sh
bun install
bun run build
HOST=0.0.0.0 bun run start
```

Then open <http://localhost:4321>, or `http://<server-ip>:4321` from another device. Without `HOST=0.0.0.0` the server only accepts connections from the machine it runs on.

To edit in the browser, run `bun run hash-password` and start the server with `ASTROLINKS_PASSWORD_HASH=<the hash>` (see [Signing in](#signing-in)).

On first start, Astrolinks creates `config/astrolinks.yaml` with some example services and bookmarks for you to replace.

Docker stats are read from `/var/run/docker.sock` by default, which needs a user allowed to use Docker. Without access, the stats bar says why it can't show stats, and the rest of the dashboard works normally.

## Configuration

### Environment variables

| Variable            | Default                  | Purpose                                                       |
| :------------------ | :----------------------- | :------------------------------------------------------------ |
| `ASTROLINKS_CONFIG` | `config/astrolinks.yaml` | Path to the config file, relative to the directory you start the server in. In the Docker image: `/data/astrolinks.yaml`. |
| `ASTROLINKS_PASSWORD_HASH` | | Password for editing, as printed by `bun run hash-password`. |
| `ASTROLINKS_PASSWORD` | | Password for editing in plain text. Prefer `ASTROLINKS_PASSWORD_HASH`. |
| `ASTROLINKS_SESSION_SECRET` | generated | Key that signs session cookies. When unset, one is generated and kept in `.session-secret` next to the config file. Changing it signs everyone out. |
| `ASTROLINKS_AUTH_HEADER` | | Header with the signed-in user, set by an auth proxy, such as `Remote-User`. Needs `ASTROLINKS_TRUSTED_PROXIES`. |
| `ASTROLINKS_TRUSTED_PROXIES` | | Comma-separated addresses (or IPv4 ranges like `172.16.0.0/12`) of the auth proxy. The header is ignored on requests from anywhere else. |
| `ASTROLINKS_AUTH` | | `none` lets anyone edit, with no login (the behaviour before logins existed). |
| `ASTROLINKS_PRIVATE` | `false` | `true` requires signing in to view the dashboard too. `/api/health` stays public for the container health check. |
| `ASTROLINKS_BACKUPS` | `10` | How many earlier versions of the config file to keep in `backups/` next to it. `0` turns backups off. |
| `ASTROLINKS_ICON_CDN` | `https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons` | Where `di:` icons are downloaded from. |
| `ASTROLINKS_CHECK_INTERVAL` | `30` | Seconds between automatic status checks (at least 5). |
| `DOCKER_HOST`       | `unix:///var/run/docker.sock` | Where to read Docker stats: a socket (`unix:///path`) or a TCP address (`tcp://host:port`, such as the socket proxy). TLS connections aren't supported. |
| `HOST`              | `localhost`              | Address to listen on. Use `0.0.0.0` to allow other devices. The Docker image uses `0.0.0.0`. |
| `PORT`              | `4321`                   | Port to listen on.                                            |

To keep the config somewhere else, such as a mounted Docker volume:

```sh
ASTROLINKS_CONFIG=/data/astrolinks.yaml bun run start
```

### The config file

```yaml
services:
  # Shown as a card in the Services grid
  - id: jellyfin                          # optional: derived from the name if left out
    name: Jellyfin
    url: http://jellyfin.home.lan
    description: Movies, shows and music  # optional
    check: true                           # check the URL automatically (default: true)
    status: online                        # shown when check is false: online, degraded or offline
    checkUrl: http://jellyfin:8096/health # optional: probe this URL instead of url
    expectStatus: "200-299"               # optional: HTTP codes that count as up, e.g. 200, [200, 204] or "200-299, 401"
    timeoutMs: 10000                      # optional: how long a check waits (default 5000)
    icon: di:jellyfin                     # optional: see "Icons" below
    container: jellyfin                   # optional: Docker container name, for its CPU and memory on the card

bookmarkGroups:
  - id: development                       # optional
    title: Development
    links:
      - id: github                        # optional
        label: GitHub
        url: https://github.com
```

- URLs must be full addresses starting with `http://` or `https://`.
- Optional web search for the search box, used when nothing on the dashboard matches:

  ```yaml
  search:
    engine: https://duckduckgo.com/?q={query}
  ```
- **Reordering:** in edit mode, drag an item by its grip handle, use its **Move up** / **Move down** buttons, or focus the handle and press `Space`, the arrow keys (`←` / `→` move a bookmark to the previous or next group), and `Space` again (`Esc` cancels). Comments stay with items that are reordered; a bookmark moved to another group loses the comments it had in the file.
- After editing the file by hand, reload the page to see your changes. An editor tab that was open before your hand edit can't overwrite it: its next save is refused and the tab reloads the current dashboard. The same happens when two devices edit at once.
- If the file has a mistake, the dashboard shows exactly what's wrong (for example `services[0].url: must be a full URL starting with http:// or https://`) instead of loading. It also refuses to save until the file is fixed, so your hand edits are never overwritten.
- `config/` is git-ignored because it holds your own data.

### Icons

Set `icon` on a service (in the editor or the file) to show an icon instead of the first letter of its name:

| Value | Icon |
| :-- | :-- |
| `di:jellyfin` | An icon from [Dashboard Icons](https://github.com/homarr-labs/dashboard-icons) by its name. Browse the names on that project's site. |
| `favicon` | The service's own icon, found in its page or at `/favicon.ico`. |
| `https://…/logo.png` | Any image URL. |
| `local:router.png` | A file in the `icons/` folder next to the config file (`/data/icons/` in Docker). |

- **Fetched by the server and cached** for a week in `cache/icons/` next to the config file, so your browser never contacts third-party sites, and services with self-signed certificates work.
- **Accepted images:** SVG, PNG, WebP, ICO and JPEG, up to 512 KB. Icons are shown as images, so scripts inside an SVG never run.
- **Mirrors:** set `ASTROLINKS_ICON_CDN` to use another copy of Dashboard Icons, for example `https://raw.githubusercontent.com/homarr-labs/dashboard-icons/main`.
- If an icon can't be loaded, the card keeps showing the first letter.

### Appearance

- **Light, dark or system:** the theme button next to **Edit** cycles through them. The choice is kept in each browser.
- **Accent colour and density:** in edit mode, click **Appearance**. These are saved in the config, so every device shows the same:

  ```yaml
  appearance:
    accent: amber        # amber, blue, green, violet or rose
    density: compact     # comfortable (default) or compact
  ```

Every theme and accent meets WCAG AA contrast for text; a test checks this.

### Backups

Before each save that changes the config file, Astrolinks copies the old version into a `backups/` folder next to it (`/data/backups/` in Docker), named like `astrolinks.2026-12-23T03-55-00.123Z.yaml`. The newest 10 are kept (`ASTROLINKS_BACKUPS`). If a backup can't be written, the save fails instead of going ahead without one.

**Restore from the dashboard:** sign in, click **Edit**, then **History**, and choose **Restore** next to a version. The current version is backed up first, and other open editor tabs reload on their next save.

**Restore by hand:** copy a backup over the config file, then reload the page.

```sh
docker compose exec astrolinks ls /data/backups
docker compose exec astrolinks cp /data/backups/astrolinks.2026-12-23T03-55-00.123Z.yaml /data/astrolinks.yaml
```

## Service status

Every 30 seconds (`ASTROLINKS_CHECK_INTERVAL`), Astrolinks sends a request to each service's URL and shows the result. Checks run on the server whether or not anyone has the dashboard open.

| Badge    | When                                                                                     |
| :------- | :--------------------------------------------------------------------------------------- |
| Online   | The service answered within 2 seconds. Any answer counts, including a login page (401/403) or a redirect. |
| Degraded | It answered, but took longer than 2 seconds or returned a server error (HTTP 500).       |
| Offline  | No answer within 5 seconds (refused, unreachable, unknown host), or a reverse proxy reported the app behind it as down (HTTP 502, 503 or 504). |

Hover over a badge to see the details, such as `HTTP 200 in 84 ms` or `no response: connection refused`.

- **History:** under each checked service's address, a small line shows its response times over the last hour (120 checks), with offline checks marked in red, and its uptime over that time, such as `99.2% · 1 h`. The history is kept in `history.json` next to the config, so it survives restarts. Changing a service's URL starts a fresh history.
- **One dropped request isn't an outage.** A service that was up is shown as offline only after two failed checks in a row; in between, its badge keeps its status and the details say the last check failed.
- **Check options:** `checkUrl` probes a different address than the one the card opens (such as a `/health` endpoint), `expectStatus` lists the HTTP codes that count as up (anything else is Offline, and the default rules above no longer apply), and `timeoutMs` changes the 5 second limit. All three are optional and can only be set in the config file; the editor keeps them when you change other settings.

- **Self-signed certificates are fine.** Certificate errors are ignored, because this only checks whether the service answers.
- **The check runs from the Astrolinks server, not your browser.** In Docker, `localhost` means the Astrolinks container itself. Use addresses that the container can reach, such as the host's LAN IP or a hostname.
- **Setting a status by hand:** choose **Always online / degraded / offline** in the editor (or set `check: false` in the config) for services that can't be checked from the server, or that you'd rather label yourself.

## Docker stats

| Stat    | What it shows                                                                   |
| :------ | :------------------------------------------------------------------------------ |
| Running | Running containers, out of all containers.                                      |
| CPU     | CPU used by all running containers, as a share of the whole host.               |
| Memory  | Memory used by all running containers (as `docker stats` counts it), out of the host's total. |
| Network | Combined download and upload rate of all containers. Containers using `network_mode: host` aren't included. |
| Images  | Number of images on the host.                                                   |
| Uptime  | How long the host has been running.                                             |

**Containers:** open **Containers** under the stats for a table of every container with its state, CPU, memory and network rate. It's sorted by CPU; click a column heading to sort by it. Stopped containers are listed too.

**Linking a service to its container:** set `container` on a service (or **Docker container** in the editor) to the container's name. The card then shows that container's CPU and memory, and while the container is stopped the service is shown as Offline without being checked.

**Suggestions from container labels:** give a container Astrolinks labels and it's offered in edit mode under **Discovered in Docker**, with **Add** and **Ignore**. Nothing is added to your config until you click **Add**; **Ignore** hides it for good (saved as `ignoredContainers` in the config).

```yaml
    labels:
      astrolinks.enable: "true"            # required
      astrolinks.name: "Jellyfin"          # default: the container name
      astrolinks.url: "https://jellyfin.home.lan"
      astrolinks.description: "Movies, shows and music"
      astrolinks.icon: "di:jellyfin"
```

Without `astrolinks.url`, a Traefik rule with a single `Host(...)` is used as `https://<host>`. Labels with invalid values (such as a URL that isn't http or https) are skipped. Added services are linked to their container.

The server checks Docker at most once every few seconds, however many people have the dashboard open, and the page stops refreshing while its tab is in the background. If Docker can't be reached, the stats bar explains why, and the dashboard keeps working.

## Signing in

**Breaking change:** Astrolinks used to let anyone who could reach it edit the dashboard. Now editing needs a login, and with no login configured the dashboard is read-only. Pick one:

| Mode | Settings | What happens |
| :-- | :-- | :-- |
| Password | `ASTROLINKS_PASSWORD_HASH` (or `ASTROLINKS_PASSWORD`) | **Sign in** asks for the password. You stay signed in for 30 days on that browser. **Sign out** is next to **Done** in edit mode. |
| Auth proxy | `ASTROLINKS_AUTH_HEADER` and `ASTROLINKS_TRUSTED_PROXIES` | Authelia, Authentik, oauth2-proxy and similar sign you in and pass your user name in a header. Astrolinks believes that header only on requests from the listed proxy addresses, so nobody can fake it by talking to port 4321 directly. Can be combined with a password. |
| No login | `ASTROLINKS_AUTH=none` | Anyone who can reach the dashboard can edit it, as before. A warning is logged at startup. |

To create a password hash:

```sh
bun run hash-password                                          # from a checkout
docker compose run --rm astrolinks node scripts/hash-password.ts   # with Docker
```

The hash has no `$` signs, so it can go into `compose.yaml` as it is.

- **Sessions** are signed cookies (`HttpOnly`, `SameSite=Strict`, and `Secure` over HTTPS). Changing the password or `ASTROLINKS_SESSION_SECRET` signs everyone out.
- **Wrong passwords:** after 5 wrong tries in a minute from one address, sign-in is refused for the rest of that minute.
- **HTTPS:** plain HTTP is fine on your home network. If someone signs in over plain HTTP from outside it, the server logs a warning, because the password could be read on the way.
- **Private dashboards:** with `ASTROLINKS_PRIVATE=true`, visitors who aren't signed in see only a sign-in page, and the API answers `401`.

## Security

Only signed-in users can change the dashboard. Every request that changes something must come from the dashboard's own page (requests from other sites are refused) and carry a valid session or trusted proxy header.

Status checks send requests from the Astrolinks server to the URLs in your config. Anyone who can edit the dashboard can therefore find out which addresses that server can reach. Give edit access only to people you trust, and use `ASTROLINKS_PRIVATE=true` if the dashboard is reachable from outside your network.

Avoid mounting the Docker socket straight into the Astrolinks container. Full socket access can control every container on the host, which effectively means root. Use the read-only proxy from `compose.yaml` instead.

## Development

```sh
bun install
bun dev   # http://localhost:4321, reloads as you edit
```

| Command         | What it does                                                    |
| :-------------- | :-------------------------------------------------------------- |
| `bun dev`       | Start the development server with hot reload.                   |
| `bun run build` | Build the production server into `dist/`.                       |
| `bun run start` | Run the built server (`dist/server/entry.mjs`).                 |
| `bun preview`   | Preview the production build locally.                           |
| `bun run test`  | Run the tests (Vitest).                                         |
| `bun run check` | Type-check the project (`astro check`).                         |
| `bun run hash-password` | Print a password hash for `ASTROLINKS_PASSWORD_HASH`.   |
| `bun astro ...` | Run Astro CLI commands, such as `bun astro check`.              |
| `docker compose up -d --build` | Build the image and run it with the Docker proxy. |

### How it's built

[Astro](https://astro.build) renders each page on the server with the [`@astrojs/node`](https://docs.astro.build/en/guides/integrations-guide/node/) adapter, and [Tailwind CSS](https://tailwindcss.com) v4 handles styling.

```text
src/
├── components/     Page sections (Header, Hero, Services, Bookmarks, Editor) and ui/ building blocks
├── data/           Starter content for new config files
├── layouts/        The HTML page shell
├── lib/            Config schema and YAML file handling, service status checks, the Docker stats client, shared helpers
├── middleware.ts   Works out who is signed in, guards the write API, and loads the config for each page request
├── pages/          index.astro, signin.astro (private dashboards), and api/ routes (config, login, logout, status, docker)
├── scripts/        Browser code for edit mode, live service status and the stats bar
└── styles/         Design tokens (colors, fonts, radii) and global styles
```

Contributor conventions (design tokens, components, accessibility) are in [AGENTS.md](AGENTS.md).
