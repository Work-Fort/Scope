# Permission editor and Access page: design options

Design for wi_5cbcdbc2. The build is wi_98af52aa. Sample data only; nothing here calls an API.

To try it, run `pnpm dev` in `web/shell` and open `/design-access.html`. The bar at the top switches layout and
colour scheme. The page is not part of the production build. To remake the screenshots, run
`node src/design/access/shots.mjs` while the dev server runs.

Each screenshot is `<name>-<desktop|mobile>-<dark|light>.png`.

| Name | Shows |
|---|---|
| `1-editor-a-table` | Option A |
| `1-editor-b-matrix`, `1-editor-b-matrix-people` (desktop only) | Option B, team columns and people columns |
| `1-editor-c-person`, `1-editor-c-person-list` (mobile only) | Option C, one person, and the list that comes before it on a phone |
| `2-settings-access` | Settings > Access |
| `3-capability-picker` | Adding access |
| `4-checker` | Who can do this? |
| `5-unsaved-changes`, `6-diff-before-saving` | Editing and reviewing |
| `7-history`, `8-rollback` | Versions and going back to one |
| `9-bundles` | Hive bundles, all services in one place |

Screens 2 to 9 are the same for every option. The editor screens among them were taken with option A.

## Recommendation: option C

It is the only layout that answers "what can this person do, and why?" in one place, including access that comes
through a team. The "Who can do this?" tab answers the reverse question, so the matrix is not needed for that.

## Option A: table

One table, grouped by team, person or agent.

- Strong: everything is on one page, easy to search, and the place can be changed in the row.
- Weak: it shows only what was given directly. Jonas has one row here but can use five capabilities. It repeats
  bundle rows and gets long: over 3,600 px on a phone with ten holders.
- Missing in Voidable: grouped rows in `void-table`.

## Option B: matrix

Capabilities down the side; teams, people or agents across.

- Strong: quickest to compare holders and spot gaps. One click gives or removes access. Descriptions are always visible.
- Weak: it stops fitting at roughly eight columns. A tick can't set a place such as `#design`, only show it, so
  limited access has to go through "Add access". A phone can show only one holder at a time.
- Missing in Voidable: grouped rows, and header cells that keep the case of names.

## Option C: by person

Pick a team, person or agent on the left; see all they can do on the right, sorted by where it comes from.

- Strong: shows the full result with its source, and only what can be changed here has controls. The list and the
  detail become two steps on a phone. Long lists of people stay manageable.
- Weak: comparing two people means switching between them, and there is no overview of the whole service.
- Missing in Voidable: a list and detail layout that becomes two steps when narrow.

## Gaps for Voidable (wi_9a90ff45)

1. `void-table`: group header rows that work with sorting, filtering and `stack`.
2. `void-table`: a way to keep header text in its own case. Names such as `flow-lead` are shown in capitals.
3. A list and detail layout that shows one side at a time when narrow, with a back button.
4. `void-multiselect`: a search field, and options with a second line of text. The picker uses a search field and
   checkboxes instead.
5. `void-checkbox`: a description line, with the box aligned to the first line.
6. `void-list`: single selection that assistive technology can read. `selected` is only visual today, so the
   history list needs this before the build.
7. `void-checkbox`: its hidden input is positioned outside a scrolling list that has no `position` of its own, so
   ticking a box low in the list scrolled the whole dialog and hid its title. The mock-up works around it.
8. A bar for unsaved changes that stays at the bottom of the page.

## Assumptions to check against wi_0123c76f

1. Access only adds up. There are no "deny" rules.
2. One entry is one holder, one capability and one place. A place is the whole service or one named resource.
3. Each service supplies a label, a description and a group for every capability, and says which can have a place.
4. Holders are teams, people and agents. Teams do not contain teams.
5. Bundles live in Hive, apply to whole services, and can be given to teams, people or agents.
6. The API can say why someone has access: which bundle or entry, and through which team.
7. Each save makes a numbered version with author, time and note. Rolling back saves an old version as a new one.
8. Bundles have a review step here but no history screen. The item didn't ask for one; Hive would need versions too.

Not covered: who may edit access, two people editing at once, and loading or error states.
