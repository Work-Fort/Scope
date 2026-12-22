# Permission editor and Access page: design

Design for wi_5cbcdbc2. The build is wi_98af52aa. Sample data only; nothing here calls an API.

To try it, run `pnpm dev` in `web/shell` and open `/design-access.html`. The bar at the top switches the
colour scheme. The page is not part of the production build. To remake the screenshots, run
`node src/design/access/shots.mjs` while the dev server runs.

Each screenshot is `<name>-<desktop|mobile>-<dark|light>.png`.

| Name | Shows |
|---|---|
| `1-editor-c-person`, `1-editor-c-person-list` (mobile only) | One person, and the list that comes before it on a phone |
| `2-settings-access` | Settings > Access |
| `3-capability-picker` | Adding access |
| `4-checker` | Who can do this? |
| `5-unsaved-changes`, `6-diff-before-saving` | Editing and reviewing |
| `7-history`, `8-rollback` | Versions and going back to one |
| `9-bundles` | Hive bundles, all services in one place |

## Layout: by person

Kaz chose this layout (#scope#1676).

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
