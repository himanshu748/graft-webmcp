# Graft

[![CI](https://github.com/himanshu748/graft-webmcp/actions/workflows/ci.yml/badge.svg)](https://github.com/himanshu748/graft-webmcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

[Live demo](https://graft-webmcp.vercel.app) · [Technical spec](docs/TECHNICAL_SPEC.md) · [Contributing](CONTRIBUTING.md) · [Report a bug](https://github.com/himanshu748/graft-webmcp/issues/new/choose)

**A governed tool layer for websites that never shipped one.**

Graft gives site owners and agents an inspectable migration path from semantic HTML to reviewed WebMCP contracts.

Paste any public URL. Graft reads that page once on the server, strips every script, frame and network attribute, then compiles what is left into typed WebMCP tool candidates. Each candidate carries a confidence score with its reasons, so you can see why a contract is trustworthy before you register it. Ambiguous tools are held for review instead of being registered silently, and the reviewed result exports as a single self-contained adapter: the runtime ships inside it, so every reviewed read-only tool runs against the owner's live DOM with no handler code to write.

**Live:** https://graft-webmcp.vercel.app

## What it does

- **Live intake.** Any public HTML page. Authentication, banking, mail and government domains are refused by policy, private and link-local addresses are refused at every redirect hop, and `robots.txt` is honoured.
- **Verify what you shipped, and detect drift.** `graft_verify_url` opens a deployed site in a headless browser, reads the tools it actually registers, and reports whether the contracts are well formed and uniquely named. Pass the tool names you reviewed and shipped and it reports drift: what is missing, what is new. This closes the loop from discover to review to ship to verify to maintain.
- **Graft is agent-operable itself.** Alongside the tools it derives, Graft registers its own control surface: `graft_status`, `graft_compile_url`, `graft_list_candidates`, `graft_inspect_candidate`, `graft_set_candidate`, `graft_export_adapter` and `graft_verify_url`. An agent can ask Graft to compile a URL, read the scored evidence behind a candidate, publish a held one and export the reviewed contract, without touching the interface. The `graft_` prefix is load-bearing: compiling Graft's own page derives a `list_tool_candidates`, and two tools cannot share a name.
- **Live search, not just snapshot filtering.** When a page's search form declares a GET endpoint, the derived tool replays the query against the live site and returns fresh results the snapshot never held. `search_this_site("asyncio")` on python.org returns 20 real results. The replay goes through the same intake endpoint, so it inherits every host check, the denylist, robots and the size caps.
- **Semantic derivation.** Search forms, repeated content regions and data tables become typed tools. An owner can mark related sections with `data-graft-section="capability"`; Graft then emits `list_capabilities` plus a bounded `show_capability` viewport action and suppresses noisy nested lists. Site chrome such as navigation, table-of-contents and footers is excluded, because a nav bar repeats exactly like content does.
- **Explainable confidence.** A name lifted from a class attribute is not an accessible name, and the difference is scored. Every tool shows the evidence behind its number.
- **Human repair.** Rename a tool, rewrite its description, then register it. Edits are stored per source and outrank re-derivation.
- **Governed execution.** Read-only tools carry `readOnlyHint`, all snapshot-derived tools carry `untrustedContentHint`, and every call appears in a visible timeline with its exact arguments and result.
- **Reviewed export.** Download one file. It carries the manifest, the reviewed contracts and Graft's runtime inlined, so `await registerGraftTools()` registers every approved generated handler with no owner code and no dependency on Graft's host. Any single tool can still be replaced with `registerGraftTools({ handlers })`.

For an exact owner build, compile the final HTML file rather than copying descriptors by hand:

```bash
npm run build:runtime
npx vite-node scripts/build-adapter-from-html.ts \
  /path/to/site/index.html https://owner.example/ /path/to/site/graft-adapter.js
```

The adapter manifest records hashes for the source HTML, sanitized snapshot, runtime and exported tool set plus the Graft revision that produced it.

## What it proves

- Useful WebMCP contracts can be proposed from semantic forms, repeated content and tables on pages nobody wrote for agents.
- Confidence should be inspectable. Ambiguous tools are held instead of silently registered.
- Snapshot-derived output can be registered with `untrustedContentHint` and safe tools with `readOnlyHint`.
- A reviewed tool can execute through the browser's WebMCP surface with exact arguments and results visible in a local timeline.
- Generated contracts are most useful as an owner-reviewed migration artifact, not as unexamined production code.

## The loop, demonstrated

Discover, review, ship, verify, maintain. The ship step is a real deployment on an origin Graft does not serve:

**https://graft-owner-example.vercel.app**

That site was not compiled by Graft at runtime. It ships `graft-adapter.js`, generated by Graft's export from the Signal Cabinet page. Its five read-only tools need no handler code at all: the inlined runtime resolves the same selectors the compiler scored against the live DOM. After `npm ci`, regenerate the runtime and adapter from a clean clone with `npm run build:owner-adapter`. `npm run check:owner-adapter` fails if the checked-in adapter differs from a fresh export.

Graft held `add_to_demo_cart` rather than registering it, because a derived write contract is never registered automatically. The owner read it, decided it was right, and bound a handler. That promotion is the review gate working, not a workaround for it.

Verified from Graft, across origins:

```
graft_verify_url("https://graft-owner-example.vercel.app",
                 expect: "get_page_summary,get_page_outline,search_catalog,list_products,get_product,add_to_demo_cart")
  → pass (5/5 decisive checks)
  → 6 tools live, all contracts well formed, no collisions
  → drift: exact expected-name match
```

And the tools act, rather than describing a copy:

```
search_catalog(query: "switcher")  → "1 of 6 products match"   (6 visible → 1)
get_product("Palm Relay")          → "Palm Relay, $118, In stock"
add_to_demo_cart("palm-relay", 2)  → cart goes "Empty" → "2 x Palm Relay ($118)"
```

## OmniDev Agent Lab

**Live:** https://omnidev-flame.vercel.app/agent-lab/

**Public source:** [site/agent-lab](https://github.com/himanshu748/omnidev/tree/main/site/agent-lab)

OmniDev Agent Lab is a second independent WebMCP origin that Graft verifies end to end. It registers exactly eight tools:

```
get_page_summary
get_page_outline
list_files
get_file
list_patches
get_patch
list_test_results
apply_patch
```

The first seven inspect a deterministic in-memory repository fixture. `apply_patch` changes only that fixture and requires explicit confirmation, so the demo cannot read a real filesystem or make a network request. Graft's live verifier reports 8 tools, 5/5 decisive checks passed, no contract findings and an exact expected-name match.

## Case study: the two owners this is for

**Owner one has semantic HTML and no agent interface.** This is most of the web. Signal Cabinet is that owner, and the loop completes:

| Step | What happens | Evidence |
| --- | --- | --- |
| Discover | Graft reads the page once, server side, scripts stripped | 7 candidates from search form, product articles and a cart form |
| Review | Each candidate scored with its reasons | 5 auto, 1 held (`add_to_demo_cart`, a write), 1 rejected (`list_device_controls`, a false positive at 35) |
| Ship | Owner drops in one file | 5 read-only tools registered by the bundled runtime, the held write promoted by hand with its reviewed contract intact |
| Verify | Graft opens the deployed site and reads what it really registers | 6 tools live on an origin Graft does not serve, contracts well formed, no collisions |
| Maintain | Drift reported against the contract that was shipped | all six reviewed tool names live, exact match |

The gate is on what ships, not on how much code the owner writes. Read-only contracts run on the bundled runtime; nothing that mutates a page reaches production without a person approving it, which is why the write tool needed a human and the false positive never left the manifest.

**Owner two already shipped WebMCP, and cannot tell whether it is correct.** Shopify has rolled WebMCP out to storefronts, so this owner already exists at scale. `graft_verify_url("https://www.allbirds.com")` on a production storefront nobody involved here controls:

```
Verdict: fail (3/4 decisive checks, 0 inconclusive)
Tools registered: 10 (search_catalog, browse_store, get_product, show_variant, get_cart,
                      update_cart, cancel_cart, proceed_to_checkout, manage_orders,
                      search_shop_policies_and_faqs)
PASS  The site registers at least one tool
FAIL  Every contract is well formed: 10 of 10 contracts have issues
PASS  Tool names are unique

get_product   description is 903 chars, over 500; schema allows additional properties
browse_store  description is 891 chars, over 500; schema allows additional properties
update_cart   description is 633 chars, over 500; parameter "cart" has no description
```

Ten for ten, against Chrome's own published budgets. That is not a knock on Shopify, it is the point: the standard is new enough that a careful production implementation still drifts from the guidance, and nothing in the platform tells an owner so. A verifier that runs against a URL, from outside, with no cooperation from the site, is the cheapest way to find out.

The two owners need opposite halves of the same tool. One needs contracts proposed. The other needs contracts checked. Graft is the same pipeline read in both directions, which is why `graft_verify_url` exists alongside `graft_compile_url`.

## Verified native surface

`CHROME_PATH=/path/to/chrome node scripts/verify-native.mjs [url]` drives the deployed site, or an optional URL, in a real Chrome and prints what actually happens. `CHROME_PATH` is optional when Chrome is installed in a standard system location. Recorded run, 2026-08-27:

```
12 tools registered natively:
  graft_status, graft_compile_url, graft_list_candidates, graft_inspect_candidate,
  graft_set_candidate, graft_export_adapter, graft_verify_url,
  get_page_summary, get_page_outline, get_product, list_navigation, list_products

graft_status              -> books.toscrape.com, 6 candidates (5 auto, 1 held), 5 registered
graft_compile_url(python.org) -> 10 candidates, 10 registered
graft_inspect_candidate   -> schema, annotations and the four scored reasons
search_this_site(q=asyncio)   -> 20 results from python.org/search/?q=asyncio
list_latest_news(limit=3) -> 3 of 5 rows, with pagination guidance
graft_export_adapter      -> graft-https-www-python-org.js, 10 of 10 eligible
```

The verifier reports what it can prove and nothing more. A check the browser cannot answer is marked inconclusive rather than failed, and a schema that a listing does not expose is never asserted to be missing. Chrome 149 lists tools without some fields that Chrome 152 exposes, so the same site can be fully checkable in one build and only partly checkable in another. Saying so is the difference between a verifier and a guess.

Two implementation notes worth knowing if you build against this API. Chrome takes the arguments to `executeTool` as a JSON string and returns the result as one, and the object form throws rather than coercing. The `execute` callback you register, however, receives a parsed object.

## Verified export loop

A green `graft_export_adapter` only proves the click happened. `node scripts/smoke-export.mjs [graft-url] [target-url]` proves the file works: it compiles a page, exports the adapter, checks a file actually landed on disk, then serves that untouched file from a throwaway origin that knows nothing about Graft, registers every exported read tool with no owner handlers, then proves an owner override still wins. Set `GRAFT_CHROME_PATH` if Chrome is not where the script looks. Fresh owner-site run, 2026-09-01:

```
graft_compile_url(owner site) -> 7 candidates (5 auto, 1 rejected, 1 held)
graft_export_adapter          -> 5 of 7 eligible
downloaded                    -> one self-contained file, 5 contracts parsed back out
registerGraftTools            -> 5 registered, 0 missing handlers, 0 failures
Chrome getTools()             -> exactly those 5 tools on an origin Graft does not serve
owner override                -> received the declared search arguments unchanged
```

The last two lines are the ones that matter. Chrome's own registry lists every approved read tool without owner code, and the arguments the exported schema declares still arrive unchanged when an owner overrides a generated handler. Held writes are not in `graftTools`, so they never register as broken or invented stubs. The script exits non-zero when any check fails, including against a page that registers no Graft tools at all.

The command for that proof is:

```
node scripts/smoke-export.mjs https://graft-webmcp.vercel.app/ https://graft-owner-example.vercel.app/
```

The gap between the 7 candidates found and the 5 exported is the review layer, not a shortfall:

```
get_page_summary      auto      100  R9  read-only
get_page_outline      auto      100  R9  read-only
search_catalog        auto      100  R1  read-only
get_product           auto       95  R3  read-only
list_products         auto       75  R3  read-only
list_device_controls  rejected   35  R3  read-only
add_to_demo_cart      held       55  R7  write
```

`add_to_demo_cart` mutates the page, so it is held rather than published and is excluded from `graftTools`, shipping in `graftManifest` as reviewed metadata. Graft does not hand an agent a write tool on a confidence score of 55. `list_device_controls` is a false positive Graft found in its own example's markup and rejected. The deployed owner site still ends up with 6 live tools, because `owner.js` reads the held candidate back out of `graftManifest`, ships its reviewed name, description, schema and annotations verbatim rather than re-declaring them, and binds a real handler to it. Graft proposes, a person ships. That promotion is a decision the export deliberately refuses to make on the owner's behalf.

`node scripts/smoke-owner-site.mjs` covers the other direction, executing all 6 live tools with arguments built from each tool's own declared schema. Recorded run, 2026-08-28, 6 of 6 passing:

```
add_to_demo_cart  {"product_id":"palm-relay","quantity":1}  -> Added 1 x Palm Relay to the cart.
get_page_outline  {}                                        -> Heading outline for this page.
get_page_summary  {}                                        -> Signal Cabinet, 6 products listed.
get_product       {"product_id":"palm-relay"}               -> Palm Relay, $118, In stock.
list_products     {"offset":0,"limit":10}                   -> Returned 6 of 6 products from offset 0.
search_catalog    {"category":"all","in_stock":false}       -> 6 of 6 products match.
```

Hand-picked arguments are how a handler and its contract drift apart unnoticed, so every value above comes from the schema the tool itself publishes.

## Judge path, under 60 seconds

1. Open https://graft-webmcp.vercel.app in the ChatGPT desktop in-app browser. Alternatively, use Chrome 149 or later with `chrome://flags/#enable-webmcp-testing` enabled.
2. The page compiles `books.toscrape.com` on load. No setup, no sign-in, no key.
3. Inspect `list_products`, including its schema, confidence reasons and annotations.
4. Ask the agent: **"List the products on this page and tell me which one is cheapest."**
5. Expand the successful call to see its arguments and returned data.
6. Paste a URL of your own into the intake field and compile it.
7. Open **https://graft-owner-example.vercel.app**. That is an ordinary site on an origin Graft does not serve, running an adapter Graft generated. Ask the agent to search it and add something to the cart, and watch the page change.
8. Back in Graft, call `graft_verify_url` with `url: "https://graft-owner-example.vercel.app"` and `expect: "get_page_summary,get_page_outline,search_catalog,list_products,get_product,add_to_demo_cart"`. It reports 6 tools live, contracts well formed and an exact expected-name match.
9. Export the reviewed contract, and switch to **Owned fixture** to see the same compiler run offline.

The interface remains usable when native WebMCP is unavailable, but it reports that state clearly and does not claim tools were registered.

## Visual proof

These stills come from the same live surfaces used in the judge path.

| Graft's own WebMCP control surface | Explainable candidate contract |
| --- | --- |
| ![Seven live Graft control tools](docs/screenshots/01-control-tools.png) | ![List products schema, annotations and confidence evidence](docs/screenshots/04-confidence-evidence.png) |

| Native tool execution | Separate owner site called through WebMCP |
| --- | --- |
| ![Successful WebMCP call with arguments and result](docs/screenshots/05-execution-timeline.png) | ![ChatGPT WebMCP call to the owner adapter for Palm Relay](docs/screenshots/09-owner-site-cart.png) |

## Forcing a render

Intake renders automatically when the server returns a shell. `?render=1` on `/api/fetch` forces it for a page that returns plenty of HTML but assembles its content in the browser.

Measured on real commercial storefronts, rendering rarely helps: an Allbirds collection page yields 2 useful candidates from HTML and 3 rendered, and the homepages of Allbirds and Gymshark yield the same either way. Those sites are not held back by JavaScript, they are held back by markup with no semantic structure to read. That is why the retry is opt-in rather than automatic: 10 to 20 seconds for one extra held candidate is a bad default.

## Honest limits

Measured against real pages, not asserted:

- Semantic sites compile well. `python.org` yields `search_this_site`, `list_latest_news` and `list_upcoming_events`. `arxiv.org` yields `search_arxiv` and `list_recent_submissions`.
- Sites behind bot protection refuse the read. Stack Overflow answers 403 and Allrecipes answers 402. Graft reports what happened instead of showing a spinner.
- Heavily client-rendered pages give up little, because the server receives a shell rather than content. `github.com/trending` produces no useful list tool.
- Where derivation is weak, the confidence gate holds or rejects the candidate rather than registering a tool an agent cannot aim.

Graft never forwards cookies or credentials, never caches target content and never executes target scripts. Only the reviewed tool metadata is stored, in your own browser.

## Bundled fixtures

These ship with Graft so the compiler can be demonstrated offline, and so a judge is never blocked by a network failure. All fixture names, copy, marks and CSS are original.

| Fixture | Semantic input | Expected tools |
| --- | --- | --- |
| **Signal Cabinet** | Search form, repeated product articles, product details and a local demo-cart output | `search_catalog`, `list_products`, `get_product`, `add_to_demo_cart` |
| **Mossbank Field Guide** | Search form, topic navigation, knowledge articles and glossary details | `search_field_guide`, `list_entries`, `read_entry` |
| **Basin Ledger** | Filter form, captioned data table, typed values and dated records | `filter_batches`, `list_batches`, `get_batch` |
| **Harbor Bench** | Repeated product listing and local anchor pagination navigation | `list_products`, `get_product` |

Fixtures are static, inline and asset-free.

## How it works

```text
owned fixture
  -> inert snapshot and sanitizer report
  -> semantic recipes
  -> typed candidates with confidence evidence
  -> local review and validation
  -> auto/published gate
  -> document.modelContext.registerTool()
  -> visible execution timeline
  -> reviewed export
```

The compiler core is source-agnostic. Live URL intake, pasted markup and bundled fixtures all enter the same pipeline at the same point, which is why a fixture is a useful offline fallback rather than a separate code path.

Local repair is intentionally bounded to a unique snake-case tool name and a 20 to 500 character description. Graft saves those fields plus publication status in a versioned fixture-scoped envelope. The downloaded adapter includes the full reviewed manifest, the eligible contracts and Graft's runtime inlined, plus an async `registerGraftTools()` helper. It awaits native registration, reports failures, rolls back partial registration and exposes cleanup. Read-only tools run on the bundled runtime; owners still own every write handler and its tests, and can override any tool by name.

## WebMCP contract

Graft prefers the current `document.modelContext` surface. It checks `navigator.modelContext` only for Chrome 149 compatibility.

```ts
const context = document.modelContext ?? navigator.modelContext
const registration = new AbortController()

await context.registerTool({
  name: 'list_products',
  description: 'List products visible on the compiled page.',
  inputSchema: {
    type: 'object',
    properties: {
      offset: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1, maximum: 25 },
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    untrustedContentHint: true,
  },
  execute: async (input, { signal }) => {
    signal.throwIfAborted()
    return listCompiledProducts(input)
  },
}, { signal: registration.signal })
```

Execution returns a plain JSON-serializable value. The registration signal removes the tool when the candidate set changes. The execution signal cancels in-flight work when the user or agent cancels the call.

Chrome recommends concise contracts: up to 30 characters for a name, 500 for a tool description, 150 for a parameter description and about 1.5K characters for one tool output. Graft treats those values as current guidance, not WebMCP specification limits. The core executor defaults to that output budget. The bounded owned-fixture judge path explicitly passes an 8K-character ceiling so its six-record proof call stays complete without changing the core default.

## Local development

### Requirements

- Node.js 20.19 or later
- npm 10 or later
- A current ChatGPT desktop app or Chrome 149 or later for native WebMCP verification

### Install and run

```bash
npm install
npm run dev
```

Open `http://127.0.0.1:4173`, or use the local URL printed by Vite if that port is already occupied.

### Test and build

```bash
npm test
npm run build
npm run check:owner-adapter
npm run preview
```

`npm run dev` mounts the real `api/fetch.ts` and `api/verify.ts` handlers, so a local clone can exercise compilation and deployment verification without a second mock server. The verification endpoint launches Chrome on the server side. Point `GRAFT_CHROME_PATH` at a locally installed WebMCP-capable Chrome before starting Vite:

```bash
GRAFT_CHROME_PATH=/absolute/path/to/chrome npm run dev
```

On macOS with Chrome in its default location:

```bash
GRAFT_CHROME_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npm run dev
```

`CHROME_PATH` is used by `scripts/verify-native.mjs`; the development API handlers specifically read `GRAFT_CHROME_PATH`.

### Testing your WebMCP tools

For unit tests and local development without a WebMCP-enabled browser, [`src/test/webmcp.ts`](src/test/webmcp.ts) provides a test- and dev-only local `ModelContext` helper. It is never imported by the production app or exported adapters and is opt-in only.

```ts
import { createLocalModelContext, installLocalModelContext } from "./src/test/webmcp";

// Unit tests: isolated in-memory ModelContext with getTools, executeTool, toolchange and AbortSignal.
const context = createLocalModelContext();
const controller = new AbortController();

await context.registerTool(
  {
    name: "list_books",
    description: "List books visible on the page.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => ({ content: [{ type: "text", text: "3 books" }] }),
  },
  { signal: controller.signal },
);

const tools = await context.getTools(); // [{ name: "list_books", ... }]
const result = await context.executeTool("list_books", {});
controller.abort(); // unregisters list_books and dispatches toolchange
context.dispose();

// Dev-only local polyfill: attaches to document.modelContext only if no native surface exists.
const local = installLocalModelContext();
// ...exercise registration or exported adapters locally...
local.cleanup(); // disposes the local context and restores document
```

`installLocalModelContext()` never clobbers an existing native `document.modelContext` or Chrome 149 `navigator.modelContext`: if one is already present, it returns `{ installed: false, modelContext, surface, cleanup }` and `cleanup()` leaves the native surface untouched. Duplicate tool names reject with `InvalidStateError`, unknown or unregistered tools reject with `NotFoundError`, and aborted calls reject with `AbortError`. For end-to-end browser verification, still use `scripts/verify-native.mjs` against Chrome with WebMCP enabled.

### Security headers when self-hosting

The Vercel deployment applies the response headers in [`vercel.json`](vercel.json) to the app, static assets, and API routes. When hosting Graft elsewhere, configure the same headers at the reverse proxy or application server: Content-Security-Policy, Referrer-Policy, X-Content-Type-Options, X-Frame-Options, and Permissions-Policy. In particular, the CSP restricts scripts and API connections to the app's own origin and blocks embedding the app in another site's frame.

The workbench uses React inline style attributes, so `style-src` permits inline **styles** while `script-src` deliberately does **not** permit inline scripts. The sanitized source preview is a sandboxed `srcdoc` iframe with its own restrictive CSP. Preserve these distinctions when adapting the policy. Vite's local development server does not apply Vercel's production headers; validate the actual deployed origin (including the sanitized preview and WebMCP runbook) and check the browser console for CSP violations.

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the Vite development server |
| `npm test` | Run deterministic Vitest coverage once |
| `npm run test:watch` | Run Vitest in watch mode |
| `npm run build` | Type-check and create the production bundle |
| `npm run build:owner-adapter` | Rebuild the runtime and checked-in owner-site adapter |
| `npm run check:owner-adapter` | Regenerate the owner-site adapter and fail if it changed |
| `npm run preview` | Serve the static production bundle locally; use `npm run dev` when API routes are required |

## Browser setup

### ChatGPT desktop

Open the running app in ChatGPT's in-app browser. The challenge documents this as a supported judge path with WebMCP available by default.

### Chrome

1. Install Chrome 149 or later.
2. Open `chrome://flags/#enable-webmcp-testing`.
3. Set the flag to **Enabled**.
4. Restart Chrome completely.
5. Open Graft and confirm its WebMCP diagnostic reports an available producer surface.

An origin trial token is not required for either official local judge path. Origin trials are time-limited and optional for a separate public Chrome deployment strategy.

## Project map

```text
public/fixtures/       original static fixture pages
src/data/              fixture metadata and bundled source
src/sanitize.ts        active-content removal and inert snapshot serialization
src/lib/               snapshot, derivation, confidence, execution and registration
src/App.tsx            workbench, inspector, timeline, confirmation and export UI
docs/PRD.md             product behavior and scored acceptance criteria
docs/TECHNICAL_SPEC.md  trust boundaries, compiler contracts and verification
docs/DEMO_RUNBOOK.md    exact sub-three-minute recording path
```

## Safety model

For trust boundaries, mitigations, known limitations and review guidance, see
the [threat model](docs/THREAT_MODEL.md).

- Intake reads a page, it does not proxy one. Nothing is re-served under Graft's origin and the target's own scripts never run in your tab
- Target content is never cached. The intake response is `no-store` at the edge and nothing is written to disk
- Pages that need JavaScript are rendered by a headless Chromium in the serverless function, with credentials off, downloads off, dialogs dismissed, and every request host resolved and checked against private and link-local ranges before it is allowed out. Nothing rendered there reaches your browser as executable code, because the result goes through the same sanitizer
- That Chromium runs with `--no-sandbox`, which is how it runs at all in a serverless container. Isolation comes from the function boundary, not from the Chromium process sandbox, and the residual risk is DNS rebinding: Chromium resolves names independently of our check, so a record that answers differently to each is not closed by anything short of network-level egress control. Set `GRAFT_RENDER=0` to turn rendering off entirely
- Every outbound fetch, including each external stylesheet, revalidates the host on every redirect hop against private and link-local ranges
- No imported scripts, inline event handlers, embedded documents or active form destinations
- No cookies, credentials, authenticated state or remote registry
- Snapshot text is bounded and always treated as untrusted content
- Derived contracts map only to built-in recipe executors, never `eval` or imported behavior
- Ambiguous tools are held and stale bindings fail closed
- `add_to_demo_cart` is the only mutation: allowlisted fixture product, quantity 1 to 3, human confirmation and in-memory state only
- A write contract derived from a page Graft does not own is always held, never registered automatically, and returns an explicit unbound-handler error if called
- Export is a reviewed migration starting point and still requires owner implementation, security review and integration tests

## Challenge fit

The official rules use four equally weighted Stage Two criteria:

| Criterion | Evidence in Graft |
| --- | --- |
| **WebMCP Leverage** | Typed runtime contracts, direct annotations, registration lifecycle, cancellation and live execution |
| **Execution** | Coherent first-run flow, three deterministic fixtures, honest browser diagnostics and tested failure states |
| **Potential Impact** | Two owners, both real. The migration loop completes end to end on a separate origin, and on a production Shopify storefront 10 of 10 contracts trigger quality warnings against Chrome's current guidance. See [Case study](#case-study-the-two-owners-this-is-for) |
| **Creativity & Ambition** | A DOM compiler and repair bench that previews the agent surface before source integration |

Stage One is pass or fail on viability, theme fit and meaningful API use. The submission must also include a working live URL, a public repository with a visible OSS license, an English write-up and a public YouTube demo under three minutes with audio.

## Documentation

- [Product requirements](docs/PRD.md)
- [Technical specification](docs/TECHNICAL_SPEC.md)
- [Demo runbook](docs/DEMO_RUNBOOK.md)

## Official references

- [WebMCP Challenge overview](https://webmcp.devpost.com/)
- [WebMCP Challenge official rules](https://webmcp.devpost.com/rules)
- [WebMCP draft specification](https://webmachinelearning.github.io/webmcp/)
- [Chrome WebMCP overview](https://developer.chrome.com/docs/ai/webmcp)
- [Chrome imperative API](https://developer.chrome.com/docs/ai/webmcp/imperative-api)
- [Chrome best practices](https://developer.chrome.com/docs/ai/webmcp/best-practices)
- [Chrome tool security](https://developer.chrome.com/docs/ai/webmcp/secure-tools)
- [Chrome WebMCP evals](https://developer.chrome.com/docs/ai/webmcp/evals)

## Contributing

Contributions are welcome! Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md), then browse [open issues](https://github.com/himanshu748/graft-webmcp/issues) — look for `good first issue`. Report security vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
