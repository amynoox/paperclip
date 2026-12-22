# Product name: BlackBird

The studio shows its own product name, BlackBird, wherever a person reads text:
pages, tab titles, the installed app name, help, errors, sign-in, settings, server
emails and notifications, ticket and comment texts, run-start texts, onboarding and
built-in Markdown.

## One place for the name

`studio/brand/brand.json` holds the name and the few exceptions. Nothing else in the
tree names the studio product: the upstream sources keep their text untouched, and
`studio/brand/apply-brand.mjs` puts the name in the built files.

The pass runs at the end of four builds:

- `ui` build: `vite build && node ../studio/brand/apply-brand.mjs dist`
- `server` build: `... && node ../studio/brand/apply-brand.mjs dist` (covers onboarding
  assets, built-ins and the vendored runner copied into `server/dist`)
- root build: `pnpm -r build && node studio/brand/apply-brand.mjs --dists-under packages`
- server runtime bundle (container image): `node scripts/bundle-runtime.mjs && node ../studio/brand/apply-brand.mjs dist-runtime`

It can also run over an installed program, for a pose that copies built files without
running these builds:

```sh
node studio/brand/apply-brand.mjs --check <program>/ui/dist <program>/server/dist --dists-under <program>/packages
node studio/brand/apply-brand.mjs <program>/ui/dist <program>/server/dist --dists-under <program>/packages
```

`--check` writes nothing and exits 1 when a file would change; the pass is idempotent,
so a second run changes nothing. It needs `acorn` from `server/node_modules`.

## What changes and what stays

Changed: the capitalised word `Paperclip` standing alone in JavaScript string literals,
template chunks and JSON string values (found by parsing, never by a blind search), and
in HTML, Markdown, text, SVG and web manifest files. Regular expressions accept both
names, so texts already stored keep matching. Markdown links to `https://paperclip.ing`
lose the link and keep their words. `exactInTextFiles` lists phrases written in another
case (the lower-case wordmark of an SVG).

Kept, because other systems read them (list B):

| Identifier | Read by | Cost of changing it |
| --- | --- | --- |
| `Paperclip Review` check name (and `check_name=Paperclip%20Review`) | GitHub branch protection and the review lookup | every protected repository's required checks must be renamed at the same moment, or merges block |
| `Paperclip/1.0`, `Paperclip/ChatAttachments` user agents | provider billing APIs, remote fetch targets, GitHub attachments | allow-lists on the far side may refuse the new agent |
| `user.name=Paperclip` git author | commits made by agents in game repositories | history and author filters change mid-stream |
| `X-Paperclip-*` headers | the runner, the plugins, webhook senders, the board UI | every sender and reader at once, including Discord and webhook clients |
| `@paperclipai/*` packages, `PAPERCLIP_*` environment variables | the build, the installed program, worker hosts, the plugins | a full rename of packages, services and host settings |
| `Paperclip connections`, `Paperclip projects` runtime gateway names (`keepWholeString`: only a string that is exactly one of them; the words inside a sentence still change) | the Codex adapter, which turns them into the MCP server names `paperclip-connections` and `paperclip-projects` of each run, and the tool approvals of role profiles that name those servers | a role profile that approves `paperclip-connections.*` or `paperclip-projects.*` tools no longer loads (Codex: invalid transport), so every profile changes at the same moment |
| `paperclip` CLI, MCP server name, skill names, `[paperclip]` log prefixes | role prompts, worker configurations, log readers | every role fiche, skill and worker setting |
| `paperclip.dev` schema ids, `http://paperclip.local` | stored documents and the runner protocol | stored data no longer validates |
| lower-case and upper-case forms, the word glued to another word | code identifiers, slugs, database values | not readable text; no change planned |

Known effect: a voice prompt already stored at the voice provider still says
`Paperclip pushes approved task answers`; its diagnostic reads false until the prompt
is provisioned again.

## Help links

The upstream help links (`docs.paperclip.ing`, `paperclip.ing/feedback`, `/ee`, `/tos`)
keep their target in this change. Proposal: point them to a studio help page, or hide
them, in a later change decided by the owner.

## Cost of each upstream merge

1. Upstream text changes need nothing: the pass runs on the built files.
2. A new readable contract (a check name, an agent string, a header read elsewhere) must
   be added to `brand.json` before the merge is posed.
3. Before each pose, `--check` on the built folders and the case-insensitive search of
   the proof must show only list B.
