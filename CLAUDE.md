# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Hypermedia/REST API in front of the Lexicon agronomic reference database. Same resource is served as HTML, JSON, CSV, or GeoJSON by appending an extension to the path (e.g. `/viticulture/vine-varieties.csv`). The HTML responses are full pages — this is the public site at https://lexicon.osfarm.org as well as the API.

Runtime is **Bun + TypeScript**, HTTP is `Bun.serve` directly (not Elysia, despite what `documentation/THINGS-TO-KNOW.md` says — that section is stale). HTML is JSX rendered to string by `@elysiajs/html` (`Html.createElement` JSX factory, see `tsconfig.json`). DB is Postgres via `pg`.

## Commands

```sh
bun install            # install
bun start              # dev server with --hot reload, reads .env
bun run ./bin/tag.ts   # interactive release: bumps package.json, commits, tags, pushes (touches main + origin)
```

Unit tests run with `bun test` (files named `*.test.ts` next to the code). There is **no linter, no typecheck script, no build step**. Formatting is Prettier via `.prettierrc` (no semicolons, 2-space, printWidth 90, trailing commas).

`.env` is required to start — copy `.env.example` and fill `DB_HOST/PORT/USER/PASSWORD/NAME/SCHEMA`. The `DB_SCHEMA` (e.g. `lexicon__6_0_0-ekyviti`) is interpolated raw into queries via `import.meta.env.DB_SCHEMA` in `src/Database.ts`.

Editing `src/assets/translations.csv` requires a manual server restart — `--hot` does not pick it up because the CSV is read once at module load in `src/Translator.ts`.

## Architecture

### Request lifecycle

`src/index.ts` builds one `API` instance, mounts namespaces with `.use(...)`, and calls `.listen(PORT)`. `src/API.ts` is the whole router — namespaces are just other `API` instances whose endpoints get merged in. **`.path()` auto-registers `.json`/`.csv`/`.geojson` variants of every route** (unless the last segment is a `:param`), so do not register them manually.

Each request flows: `Bun.serve` route → `applyRequestConfiguration(path, req)` builds a `Context` (language from `accept-language`, output format from URL extension, Postgres pool, translator, formatters) → handler returns a string (HTML), `Response`, or value → wrapped in `Response` with `text/html` if not already a `Response`.

The `Pool` is a **module-level singleton** in `applyRequestConfiguration.ts` — every request shares it.

### Namespaces

Each namespace under `src/namespaces/` exports an `API.new()...` chain. Larger ones (`GeographicalReferences/`, `Tools/`) are directories with an `index.ts` that composes sub-APIs (one file per resource, typically `<Resource>.ts` for the table/types and `<Resource>API.ts` for the routes). Single-file namespaces (`Phytosanitary.ts`, `Viticulture.ts`, etc.) follow the same pattern inline. The convention for adding a new namespace is documented in `documentation/HOW-TO.md` — follow it.

### The four core abstractions

1. **`Table<T>(definition)(db)`** in `src/Database.ts` — a query builder factory. Returns `{ select, read, example }`. `select()` returns a chainable `Select` (`.where`, `.distinct`, `.groupBy`, `.orderBy`, `.limit`, `.offset`, `.run`, `.count`). **The schema name is hardcoded from `DB_SCHEMA` env var** — table strings in definitions are bare names like `"registered_graphic_parcels"`. `oneToOne` relations flatten both tables' fields into one object (see `documentation/THINGS-TO-KNOW.md`).

2. **`Hypermedia` tagged union** in `src/Hypermedia.ts` — every value rendered to the client is one of `Text | Number | Boolean | Datum | Date | Image | Link | List | Map | Undefined`. Built with `Hypermedia.Text({...})` etc., dispatched with `match()` from `shulk`. Same union serializes to HTML, JSON, and CSV via separate converters in the same file.

3. **`generateTablePage(context, params)`** in `src/page-generators/` — the workhorse. Given a `Select` query, column labels, a per-row `handler` mapping each row to `Hypermedia` values, and optional `form`/`formHandler`/`credits`, it handles pagination (150/page), filtering, output-format dispatch, and credits rendering. Most endpoints are a single call to this. `generateResourcePage` is the single-record equivalent; `generateMapSection` and `generateDocumentation` are specialized.

4. **`Result<E, T>` monad from `shulk`** — the project's deliberate alternative to `try/catch`. Fallible functions return `Result`, callers use `.map`/`.mapErr`/`.flatMap`. **Do not introduce `try/catch`**; the rationale is in `documentation/THINGS-TO-KNOW.md` and it is load-bearing project policy.

### Access control

`src/access/` decides who is served, before any handler runs (`API.listen`). A caller without key is anonymous and limited per IP address; a key (`Authorization: Bearer lex_…` or `X-API-Key`) gets the limits and scopes of its plan. Refusals are `401` (bad key, or a reserved resource without key), `403` (scope not in the plan), `429` (allowance exhausted, with `Retry-After`) and `503` (keys unreadable). Every response carries `RateLimit-*` headers.

- State lives in the Postgres schema `lexicon_access` (`DB_ACCESS_SCHEMA`), created at start by `Schema.ts`; keys and plans are cached in memory and re-read every 30 seconds, usage is flushed every minute. No IP address is ever stored.
- A namespace reserves its paths with `API.new().restrictedTo("members")`; a handler can also test `cxt.identity.scopes` (the parcel identifier hides owners from anonymous callers this way).
- A reserved page can answer a preview to a visitor without a key instead of `401`: `restrictedTo("members", { preview: true })`. The router then calls the handler with `cxt.preview` set and an empty query (no filter, sort nor page, so that nothing can be searched value by value), and counts the request as an open one. Say `preview` only when every handler declared after it reads `cxt.preview`: one that does not would serve the data whole. `generateTablePage` does (ten rows, `src/preview/Preview.ts`: the first two characters of a text, nothing of a figure, a date or a link address), and so does the company record of `/links`. The page draws them in an orange outline (`Reserved` and `Veil` in `src/templates/components/Reserved.tsx`), the blurred part being the same filler for every value. JSON and CSV of a reserved path stay refused.
- `bun run bin/key.ts create|list|revoke` manages keys; a key is printed once and only its hash is stored.
- A key can be narrowed to where it is used from (`Restriction.ts`, columns `allowed_addresses` and `allowed_domains`): IPv4 addresses or ranges, checked against the address the trusted proxy gives, and domains, checked against the `Origin` header (`Referer` otherwise). With neither it works from anywhere; with both, one is enough; a refusal is `403`. An address cannot be forged; a domain is what the caller announces, true from a browser only. The router answers `OPTIONS` and sends `Access-Control-Allow-Origin: *` on the data (never on `/admin`, `/account` nor the contribution tool), so that a page of another site can call with a key.
- The pure parts (`RateLimit.ts`, `AccessControl.ts`, `ApiKey.ts`, `CallerAddress.ts`, `Restriction.ts`) take the time as a parameter and are covered by `bun test`.
- `TRUSTED_PROXIES` (default 1) says how many reverse proxies sit in front: the caller address is read from the `X-Forwarded-For` entry they appended, never from what the caller sent.

### Administration

`src/namespaces/Admin/` serves `/admin`: login, summary, members (open an account, invite again, extend, change plan, close), keys (create, extend, change plan, renew, revoke), plans, usage (with CSV export), datasources in service (read from `lexicon_meta`) and the audit log. Pages are French only and rendered by `AdminLayout`, which loads no third-party script.

- These paths have the scope `admin`: the router skips keys and rate limits for them, and every handler is wrapped by `administered()` (`session.ts`), which requires a session and checks the CSRF token of each `POST`.
- Sessions are a random token in an `HttpOnly`, `SameSite=Strict` cookie limited to `/admin`; only its hash is stored. Login is limited to five attempts per quarter of an hour and per address.
- Administrators are created with `bun run bin/admin.ts create <email>` (password asked, or read from standard input); there is no sign-up.
- JSX children are **not escaped** by `@elysiajs/html`: anything that is not a literal goes through `e()` from `AdminLayout.tsx`.
- Every action is written to `lexicon_access.audit_log`.

### Member area

`src/namespaces/Account/` serves `/account`, where a member of the association manages their own keys: create (five active at most, `MAXIMUM_ACTIVE_KEYS`), name, narrow to addresses and domains, replace (the old key works seven more days) and revoke. A key takes the plan, the extra scopes and the end of membership of its member (`MemberStore.ts`).

- There is no sign-up: an administrator opens the account under `/admin/members`, and the member receives a link by e-mail to choose a password (`member_tokens`: valid seven days, one hour for a forgotten password, used once, hash only). Keys already delivered to the same address are attached to the account. Extending the membership or changing the plan of a member carries to their keys; closing the account revokes them.
- Mail leaves through `SMTP_URL` from `MAIL_FROM`, and its links start with `PUBLIC_URL`, never with the host a request came through (`Mailer.ts`, nodemailer). Without the three, nothing is mailed: the administrator is shown the link to pass on, and `/account/forgot` says to ask OSFarm.
- The paths have the scope `account` and are wrapped by `membered()` (`Account/session.ts`): a session of their own (cookie `lexicon_member`, limited to `/account`), a CSRF token on each `POST`, login and link requests limited per address. The answer to a forgotten password is the same whether the account exists or not. The pages borrow `AdminLayout` (`area`), so no third-party script runs there either. What a member does is written to the audit log (`member_id`).

### Collections

A member gathers parcels with what the Lexicon knows of each, reworks them on a map and shares them (`src/collections/`, pages in `src/namespaces/Account/Collections.tsx` and `src/namespaces/Collections.tsx`).

- **Gathering** (`Collect.ts`): three guided steps under `/account/collections/new` — a name and a kind (cadastral parcels or parcels declared to the CAP), a zone (a commune, a circle of five kilometres at most around a point, or a list of identifiers, narrowed by a cadastral section or a crop), then the datasets to attach (`DATASETS`: commune, crop, owners, sales, soil, water nearby, zonings, food projects). `collect()` picks at most `MAXIMUM_PARCELS` (2 000) and reads each dataset in one query for all of them (`READERS`); a dataset that is not in service leaves its properties out. The result is a GeoJSON document with flat French property names, frozen at the date of the collection.
- **Storage** (`CollectionStore.ts`): table `collections` of the access schema, the document in a `json` column so that the order of the properties stays the one of the columns; fifty collections per member.
- **Editor** (`Editor.ts`): geojson.io built on free backgrounds by the `editor` service of the `lexicon` repository (`editor/`), relayed under `/collections/editor/` when `EDITOR_URL` is set. It opens a collection by `?collecte=<path>` and asks that path for `/session` (name, whether it may be saved, CSRF token) and `/data` (the document; a `POST` saves it and must carry `X-CSRF-Token`). `featureCollectionIn()` checks what comes back.
- **Sharing**: `share_id`, sixteen random bytes, is the address `/collections/<share_id>` anyone reads the collection at (page, `/data`, `/csv`, and the editor in read-only), never listed by a search engine (`X-Robots-Tag`). Stopping the sharing kills the address. A shared collection carries everything it holds, owners included: the page of the collection says so before the link is made.

### Private bundles

`src/namespaces/Bundles.ts` serves `/bundles/<flavor>/<path>` from the directory `BUNDLES_ROOT`, only to a key carrying the scope `bundle:<flavor>` (or `bundle:*`, see `access/Scope.ts`). The route itself is open so that the handler can answer `401`/`403` per flavor; `fileOfBundle()` refuses any path leaving the bundle. A bundle is a Lexicon repository of packages, downloaded by `./lexicon fetch` on the other side.

### Catalogue, records and MCP

- `src/catalog/Catalog.ts` reads `lexicon_meta.packages` (the manifests of the packages in service) and `lexicon_meta.repository_versions` (what the loader saw in the repository); `src/namespaces/Catalog.tsx` serves `/catalog` and `/catalog/:name`. Download addresses come from `PACKAGES_URL` and are not given for reserved packages.
- `src/links/Links.ts` shapes the pre-joined rows of `link_communes` and `link_enterprises`; `src/namespaces/Links.tsx` serves `/links/communes/:insee` (open) and `/links/enterprises/:siren` (members). The format is part of the last segment (`17387.json`), since `.path()` registers no variant after a `:param`.
- `src/mcp/Mcp.ts` is a stateless MCP server: `handleMcpMessage(message, backend)` answers one JSON-RPC message and knows nothing of HTTP or the database. `src/namespaces/Mcp.ts` gives it its backend at `POST /mcp`. `read_resource` asks the API itself over loopback with the caller's key and address, so that a tool never sees more than the caller would; `jsonPathOf()` refuses `/admin`, `/bundles`, `/mcp` and anything that is not a plain path. A tool that fails answers `isError: true`, not a JSON-RPC error.
- Tables are served as JSON under a `text/plain` content type: do not rely on the header to recognise JSON.
- `/records/<table>.json` (`src/records/`, served by `src/namespaces/Records.ts`) gives Ekylibre the raw rows of the geographic tables it no longer loads: every column under its database name, geometries in EWKT, filtered by `bbox`, `intersects` (+ `buffer` in metres), equality on the columns `RECORD_TABLES` lists, `from`/`to` on hourly weathers; `GET` or `POST` with a JSON body. Columns are read from `pg_attribute` at each request, the scope from the manifest of the package holding the table. With a place, the matching rows are gathered in a `MATERIALIZED` CTE before being sorted: otherwise the planner walks the 94 M cadastral parcels by their key (30 s for a box of a degree). The page size and the statement timeout are those of the plan of the caller (`SET LOCAL` in a read-only transaction); a timeout answers 504.

### Guide of the contributor

`src/namespaces/Contribute.tsx` serves `/contribute`, the guide of `./lexicon contribute` (the review of a tabular contribution on the build side) for someone who proposes a dataset. It is in French, as the command answers in French; only its title and the links to it are translated. Its content (`src/contribute/Guide.ts`) quotes the answers of `Contribution::Review` in the `lexicon` repository: change both together.

The contribution tool itself is served under `/contribute/outil` (`src/contribute/Workshop.ts`). It is not written here: it is the Ruby tool of the `lexicon` repository, run as the `contribute` service of the serving stack (`CONTRIBUTE_URL`, `CONTRIBUTE_SECRET`). The API asks for an API key at `/contribute/outil/cle`, keeps it in a cookie limited to the tool, checks it at each request (`holderOfKey`) and relays the request with the prefix of the key as the name of the workspace and the shared secret. These paths carry the scope `CONTRIBUTE_SCOPE`: like the administration, they check their caller themselves, so neither keys in headers nor rate limits apply (the page of the tool asks every two seconds whether its files changed). Without `CONTRIBUTE_SECRET`, the page says the tool is not available.

### R&D documents and Duke, the assistant

- `src/rd-agri/RdAgri.ts` searches `registered_rd_agri_documents` through its `search` tsvector column. Accents are removed on both sides with the same `translate()` mapping as `lib/datasources/rd_agri.rb` in the lexicon repository: keep the two in step (`src/bsv/Bsv.ts` uses it too, as `bsv` and `bsv_archive` do). `src/namespaces/RdAgri.tsx` serves `/rd-agri/documents`; the MCP tools `search_rd_documents` and `get_rd_document` use the same module.
- `src/assistant/` is Duke: `Conversation.ts` is the loop between the model and the MCP tools and knows nothing of HTTP, of the provider or of the database (its dependencies are injected, see `Assistant.test.ts`); `Provider.ts` speaks "chat completions" to any provider; `ProviderQueue.ts` lets one call through at a time; `McpClient.ts` only knows the messages of the protocol; `Allowance.ts` counts questions per caller in memory; `AssistantStore.ts` keeps daily counts and two settings in `lexicon_access`.
- `src/namespaces/Tools/AssistantController.tsx` is the page and `POST /tools/assistant/ask`, which answers a stream of events. Duke always reads Lexicon **as an anonymous caller**, whoever asks: nothing reserved must reach the provider. The text of a question is never stored nor logged. The sources shown under an answer come from the tool results, never from the text of the model: `sourcesOf` reads those of the R&D tools and of the plant health bulletins (a bulletin of today links to its PDF, a document of the archive to its record).
- Mistral refuses a `user` message after a `tool` message: to make the model answer, `tool_choice: "none"` is used instead.

### Farm inputs and their prices

`src/namespaces/Inputs.ts` serves `/inputs`: the pages are declared as data (`OPEN` and `RESERVED`, one entry per table: path, order, columns, filters) and built by one function. What is open: the reference prices Ekylibre reads (`master_prices`, `master_phytosanitary_prices`, and `master_price_sources`, which says where each price comes from), the price of non-road diesel, and the active substances with their EIQ and HRAC group. What names merchants (readings and monthly prices of fertilisers, seeds and plant protection products) comes after `.restrictedTo(MEMBERS_SCOPE)`. A new table of these datasets is one more entry, plus its translations (`inputs_<last part of the path>_title`, `inputs_field_<column>`).

`src/input-prices/InputPrices.ts` answers "what does this input cost": it searches the open price tables by the name of a product, an active substance or an article, without accents, and gives the latest price with its date, its origin and whether it is old (`stale`). The MCP tool `get_input_price` uses it; when nothing has a price it says which authorised products matched without one, so that an empty answer is not read as "this does not exist". Only open tables are read: the tool answers the same to everyone, Duke included.

### History of the CAP parcels

`src/cap-history/CapHistory.ts` answers "what was declared at this point, campaign after campaign": it reads `registered_graphic_parcels` (latest campaign) and `registered_graphic_parcels_history` (earlier ones) by place, since parcel ids change every campaign, and takes the label of a crop code for the year of the campaign. Served at `/geographical-references/cap-parcels/history`, shown by the parcel identifier, and given to agents as the MCP tool `get_crop_history`. Where the history table is absent, the latest campaign alone is answered.

### CAP subsidies, year by year

`registered_cap_beneficiaries` and `registered_cap_subsidies` hold several years. Amounts of different years are never added up: `src/cap-subsidies/CapSubsidies.ts` (`subsidiesByYear`) groups them, the enterprise page and the parcel identifier show the latest year, and the enterprise record (`/links/enterprises/:siren`, MCP `get_enterprise`) gives `cap-by-year`.

### Interface

- **Style**: `public/style.css` is the whole stylesheet: tokens at the top (`--ink`, `--lexicon`, the three family colours of the logo), then components. Ubuntu is served from `public/fonts/`. Components carry classes, not inline styles. Static files are addressed through `asset()` (`src/templates/Assets.ts`), whose stamp changes at each start: browsers cache `/public/*` for a day.
- **Layout**: `src/templates/layouts/Layout.tsx` draws the header, the menu and the footer. The current menu entry is told by the breadcrumbs (`sectionOf`), and "Explore" is inserted in the breadcrumbs of the pages of data (`shownBreadcrumbs`): namespaces do not know about it. A top-level page whose breadcrumbs only hold the home page passes `section` itself. The administration has its own layout, same stylesheet, `body.admin`.
- **Language**: `languageOf` in `applyRequestConfiguration.ts`. The cookie `lang` (set by `/language/:code`) comes first; without it a page is in French, while JSON and CSV still follow `Accept-Language`. The translator carries its language (`t.language`).
- **Home page**: `src/home/Weave.ts` holds, by hand, the datasets and the keys linking them; `Weave.test.ts` keeps it consistent, but only a look at the schema tells whether a knot is true. Figures come from the catalogue. `src/templates/components/Weave.tsx` renders it as a real table (readable without styles nor scripts), `public/weave.js` adds the hovering. `/explore` holds what the home page used to list. A dataset enters the picture only through a key it really carries: `bsv` is knotted on `production` (its risks carry `production_names`), `bsv_archive` stays out (former regions, no commune).
- `/public/*` only serves files of the `public` folder (`publicFileOf` in `API.ts`).

### What the MCP server gives a model

`src/mcp/Mcp.ts` declares the tools, `backendFor` in `src/namespaces/Mcp.ts` does the work with the rights of the caller. Duke (`/tools/assistant`) uses the same tools, always as an anonymous reader, and keeps 12 000 characters of each result (`shortened` says when a result was cut, so that the model does not take the start of a list for the whole list).

- `read_resource` answers a page through `compactPage` (`src/mcp/Compact.ts`): size and filter names first, column names once, one array per row. A page of 150 rows is about 12 000 characters instead of 60 000. `full: true` gives the page as the API serves it.
- A question a table cannot answer in one page gets a tool of its own, written in SQL in its own module: `get_parcel` (`src/mcp/Parcel.ts`, a summary of the parcel identifier page), `get_crop_figures` (`src/crop-figures/`, yields and prices by department), `search_phytosanitary_products` (`src/phytosanitary/ProductSearch.ts`, by substance, crop or target; when a crop finds nothing it names the crops the rest of the query finds, E-Phy filing many usages under groups such as « Céréales à paille »).
- Purchases of plant protection products (`src/phytosanitary/Purchases.ts`, package `phytosanitary_purchases`): `communePurchases` feeds the commune page of `/links` and `get_commune` (five years, by function and hazard class, the ten substances bought most), `substancePurchases` feeds `get_phytosanitary_purchases` (a substance in France, the departments and communes that buy most). The quantity per hectare is worked out here, from the farmland of the commune outside grassland in the latest CAP campaign (`farmlandOf`), and withheld under 50 ha. These are purchases estimated at the postal code of the buyer, not uses: every answer carries `PURCHASES_CAVEAT`, and so must any new page showing these figures.
- Documentation of productions (package `production_documentations`): `documentationsOf` in `src/crop-figures/CropFigures.ts` gives the page of a production on the wiki Triple Performance. `/production/productions` shows it in a column and `get_crop_figures` carries it; in the compact form of a table a link keeps its address when it leaves the API (`cellOf` in `src/mcp/Compact.ts`).
- Farming and food of a commune (`src/territory/Territory.ts`, packages `quality_and_origin_signs`, `organic_farming`, `hve_farms`, `canteens`, `agricultural_schools`): `territoryOf` reads the five, each part `undefined` when its package is not in service, each with a `caveat`. `TerritorySections` (`src/templates/components/Territory.tsx`, in French) shows them on `/links/communes/:insee` and in the parcel identifier, which adds the zones of AOC wine holding the point (`qualityZonesAt`) and the owners in the HVE directory (`hveBySiren`). The count of HVE farms is open, their names are for members. `/tools/trainings` (`src/territory/Trainings.ts`) finds schools by place, diploma, speciality and route. Collections have four more datasets: `signes`, `bio`, `hve`, `cantines`.
- Territorial food projects (`src/food-projects/FoodProjects.ts`, package `pat`): `foodProjectsOf` gives the projects covering a commune, the smallest territory first; an empty list means none does, `undefined` that the package is not in service. The parcel identifier shows them under the commune, `get_parcel` carries them, and `/geographical-references/food-projects` lists them. Their farming figures describe the whole territory of a project, not the commune. `through` names the co-holding intercommunality a commune comes by when the sheet of the project forgot to list it; the page says so.
- Plant health bulletins (`src/bsv/Bsv.ts`, packages `bsv` and `bsv_archive`; pages in `src/namespaces/Bsv.tsx`): `risksOf` takes the department of a commune (`departmentOf`, three digits overseas) and gives, for the latest bulletin of each edition (region, sector, subsector and zone, compared without case nor accents) covering it and speaking of the crop, published within `RECENT_DAYS` (21) of the date, its risks from the most severe, and the lines of stage apart; when none is that recent the latest one comes alone with `stale: true`. A crop is matched by production reference names (`production_names`) or by its words without accents. `searchBulletins` searches the pages of today's bulletins (best page per bulletin) and the archive of 1955–2016 in one list, the bulletins of today first whatever the rank of the archive, each corpus `null` in `corpora` when its package is not in service. The risks were read from the PDF by an AI model on the build side: every page and answer showing them carries the caveat (`bsv_caveat`, `BSV_CAVEAT`), and `registered_bsv_risk_places` is never served. Routes `/bsv/risks`, `/bsv/search`, `/bsv/bulletins/:id`, `/bsv/archive/:id`; MCP `get_crop_health_risks` (a place resolved by `placeOf`) and `search_plant_health_bulletins`. The tool gives the risks through `risksForAgents`, made to fit the 12 000 characters Duke reads (`AGENT_BUDGET`): texts cut to 200, then 100, then 60 characters, then the lowest risks left out, `omitted-risks` saying how many. In service since 1.7.0 (2026-11-15).
- `src/assistant/Prompt.ts` tells Duke which tool answers which question: add a line there with a new tool.

`src/parcel-context/ParcelContext.ts` holds what the parcel identifier shows around the parcel and about its crop: water within about 500 m (distance from the parcel; lines, areas and points such as springs), buildings with their ground area, what stands around the cadastral parcel (`surroundingsOf`: dwellings within 100 m and the closest one, metres of hedge within 5 m, woods, vines and orchards on it or within 100 m — all from the `hydrography` package, the BD TOPO of the IGN, and only when the point falls in a cadastral parcel). Since the BD TOPO of September 2026 the package says more, and `columnsOf` lets the same code read the older tables: a stretch of water carries `permanent`, `ditch`, `water_police` and `width_class`, a dwelling is a residential building or one with `dwellings_count > 0`, and `registered_area_items` holds `sensitive_site`, `protected_area`, `public_forest` and `power_line` with a `kind`. `zonesAt` reads the areas a point falls in without their shapes, some of which are as large as a regional park, and for the production of the CAP code the selling price (paid to farmers before a MATIF quotation, the department before France), authorised usages (through the TFI label of the production), R&D documents (the department, its region when none), technical workflows. Its functions answer `undefined` when a table is not in service.

Owners on the parcel identifier: shown to a key carrying the members scope, and to no one else (there is no `EXPOSE_OWNERS` switch any more). The file lists legal persons only; `isNameable` still withholds the name of co-owners and partners known by no SIREN (groups 7 and 8), showing their group instead. A caller without a key gets `owners-preview`: the first two characters of each value (`previewOf`), drawn in an orange outline with the rest blurred (`renderReserved`, class `reserved`). The blurred part is the same filler for everyone: nothing of the value but its start is ever in the page. `owners-note` says why no owner is listed: `members-only` for a caller without a key, `no-legal-person` when the parcel belongs to private persons.

### The documentation page

`/documentation` is an OpenAPI document written by hand in `src/page-generators/generateDocumentation.ts` (rendered by Scalar): a route that is not listed in `Paths` is not documented, so add it there when adding a route. The pages of `/inputs` are the exception, drawn from `INPUT_RESOURCES` with their filters. `reserved: "<scope>"` marks an endpoint that needs an API key. The example of the parcel identifier (`src/assets/examples/`) is the answer of the local API for the default point, lists cut to two items.

### The two tools

`/tools/parcel-identifier` (`ParcelIdentifierController.ts`, `templates/pages/ParcelIdentifier.tsx`) is a record of a point: the map (`PlacePicker`, `public/place-picker.js`: a click, a drag or typed coordinates put the point; the wheel scrolls the page until the map is clicked), a line that names the parcel, then sections in the colours of the four families. Its one loud element is the rotation, the crops of the place campaign after campaign. Three rules of method: a CAP code that also stands for a seed production is named by the crop itself (`ORDER BY is_seed`); the weather window ends at the latest report of the station, not today; in Paris, Lyon and Marseille the point is told by its arrondissement. The JSON keeps its keys; `rotation`, `point`, and the `distance` and `until` of the weather were added.

`/tools/assistant` (Duke) shows, between the question and the answer, the thread of what was read in the Lexicon: each MCP call is a knot that unfolds, named in plain words (`STEPS`). The answer is put in the page as text nodes, with the few marks a model writes (bold, lists, links) rendered by the script: nothing a model or a dataset wrote is ever inserted as markup.

### Templates

`src/templates/` contains JSX components (pages, views, layouts, components). These render **server-side to HTML strings** — no React, no client state, no hooks. JSX factory is `Html.createElement` from `@elysiajs/html`. SVG icons live in `public/icons/` and are referenced as `/public/icons/<name>.svg`; the `/public/*` route in `API.ts` serves them with a 1-day cache.

### Translations

`src/assets/translations.csv` is the i18n source (columns: `key,fr,en,...`). Use `context.t("some_key")` — missing keys return the key string unchanged. New strings go in the CSV; the server must be restarted to pick them up.

## Conventions worth knowing

- **No semicolons, no `var`, prefer `const`.** Avoid `switch`/`break`/`continue` — use `match()` from `shulk` instead. `documentation/CODING-GUIDELINES.md` is enforced informally but consistently.
- **Endpoint paths and JSON keys are `kebab-case`.** Types are `PascalCase`, variables/functions `camelCase`, constructors (`Table`, `Hypermedia.Text`, ...) `PascalCase`.
- **API versioning is avoided on principle** ("user land is sacred", per the coding guidelines). Don't break public endpoint shapes or response keys without an explicit conversation about it.
- **Releases are tagged from `main` via `bun run ./bin/tag.ts`** — that script pushes to `origin/main` and creates a `v<version>` tag. Do not run it without being asked. Where Bun is only in Docker (the build machine `ionosphere-ia`), its steps are run with git by hand: pull `main`, change `version` in `package.json`, commit « Change current version from X to Y in package.json », push, `git tag -a vY -m "Production version Y"`, push the tag. The deployment is then started in Dokploy.
