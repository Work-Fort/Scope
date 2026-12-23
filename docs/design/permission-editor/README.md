# Permission editor and Access page: design

Design for wi_5cbcdbc2. Sample data only; nothing here calls an API. What was built (wi_98af52aa) is described in
[`docs/frontend/permission-editor.md`](../../frontend/permission-editor.md).

Kaz chose the layout by person (#scope#1676): pick a team, person or agent, and see all they can do and why.
Every screen has to work with at least 1,000 users and agents (#scope#1681).

To try it, run `pnpm dev` in `web/shell` and open `/design-access.html`. The bar at the top switches the colour
scheme. The page is not part of the production build. To remake the screenshots, run
`node src/design/access/shots.mjs` while the dev server runs.

## Sample data

`data.ts` generates it from a fixed seed, so it is the same every time: 960 people, 240 agents, 60 teams, 6 Hive
bundles, and 40 Combine capabilities in 7 groups. In Combine, 153 teams, people and agents have access set, over 128
versions.

## Screenshots

Each file is `<name>-<desktop|mobile>-<dark|light>.png`. Phones are dark only.

| Name | Shows |
|---|---|
| `1-editor` | One person: what is set here, and what is inherited |
| `1-editor-list` (phone only) | The list that comes before the person on a phone |
| `1-editor-search` | Finding someone among everyone |
| `1-editor-inherited` | Searching what a person can do; access through teams, split by source |
| `2-settings-access` | Settings > Access |
| `3-add-who`, `3-add-capabilities` | Add access: finding someone, and picking capabilities with a repository and branch |
| `3-add-privileged` | A privileged capability turns "Where" off |
| `3-add-bundle` | Giving a Hive bundle, limited to a branch |
| `3-change-where` | Changing where an entry applies |
| `4-checker`, `4-checker-source` | Who can do this? 1,168 results, and the results from one source |
| `5-unsaved-changes`, `6-diff-before-saving` | Editing and reviewing |
| `7-history`, `8-rollback` | Versions, and going back to one |
| `9-bundles` | Hive bundles |

## How each screen behaves with 1,000+ users and agents

Only the visible page of a list is in the document. On the sample data the slowest key press in any people or place
search took 60 ms (development build, headless Chromium).

- **List on the left:** search comes first and always looks through everyone, by name or team. Below it is a
  Teams, People and Agents filter. Without a search, the list shows only those with access set in this service, 8 at
  a time. "Everyone" in the menu above the list shows all 1,260, also 8 at a time.
- **One person:** what is set here comes first, with controls. Inherited access is one closed section per bundle or
  team, with a count. A search over capabilities opens the sections that match.
- **Add access, who:** type to search. It shows the first 5 matches and how many there are, never a full list.
- **Add access, what:** capabilities are grouped and searchable in a list of fixed height. Those already held say
  where they come from.
- **Who can do this?:** a count, then what gives the access (5 sources at a time, with a count each). Choosing a source
  narrows the results. Results have a search, a People and Agents filter, and 8 per page. People who can do it only in
  some places are listed apart and not counted.
- **Review and roll back:** changes are grouped by who they affect, 5 at a time, with a total.
- **History:** search by note, author or number; 8 versions per page.
- **Bundles, "Given to":** shows who has the bundle, 6 at a time. A search looks through everyone, with Give or Remove
  on each result. Capabilities are one section per service, with a search across all of them.
- **Settings > Access:** one row per service. It does not grow with people.

## How it follows the contract (wi_0123c76f)

- **Where:** one field per scope key; Combine has Repository and Branch. Each takes a name or a pattern such as
  `release/*`. Empty means everything, and entries say so ("all branches", "Everywhere in Combine").
- **A limit that doesn't fit:** in the contract, a grant with a scope key the capability doesn't have gives nothing.
  So with a branch filled in, capabilities without a branch can't be picked and say why. A bundle says how many of
  its capabilities it would give.
- **Privileged:** marked with a badge. Picking one turns "Where" off, and filling in "Where" turns them off.
- **Bundles:** a service can give a Hive bundle itself. Labels keep the two apart: "Release manager bundle, set in
  Combine" and "Release manager bundle, from Hive".
- **Roll back:** its own dialog with a "Roll back" button, because it is its own API call. It takes effect
  straight away and says when unsaved changes would be lost.

## Left for the build (wi_98af52aa)

- `group:` holders, everyone (`*`), wildcard grants, teams a service can't resolve, `service_settings`, failed tests on
  save, the `comments_dropped` warning, `409` conflicts and read-only mode.
- Loading and error states.
- Search, filters and paging on the server. The mock-up does them in the browser. The contract's `eval` has no paging, so a
  "Who can do this?" answer arrives whole; check its size with real data.
- Editing bundles needs Hive's own API; the contract can only read them. A bundle history would need versions in Hive.

## Gaps for Voidable (wi_9a90ff45)

1. A picker for long lists: `void-combobox` filters only the options already in the page, by exact substring. It needs
   a way to supply results while typing, and a line such as "5 of 130 matches". `void-multiselect` needs a search field.
2. `void-tree` or `void-list`: a selectable list with a second line per item. The tree has one line per row (the
   mock-up sets a taller row); `selected` on a list item is only visual, which History needs before the build.
3. A list and detail layout that shows one side at a time when narrow, with a back button.
4. `void-dialog`: actions that stay in view while a long dialog scrolls.
5. `void-checkbox` and `void-radio`: a description line, with the box aligned to the first line.
6. `void-checkbox`: its hidden input is positioned outside a scrolling list that has no `position` of its own, so
   ticking a box low in the list can scroll the whole dialog. The mock-up works around it.
7. A bar for unsaved changes that stays at the bottom of the page.
