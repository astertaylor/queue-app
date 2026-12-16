# Queue

A due-date and duration weighted task queue, as an installable web app (PWA).
Everything runs in the browser; tasks live in `localStorage`.

## GitHub sync

Optionally, the app keeps its task list in one JSON file in a **private** GitHub
repo, so the list can be read and edited from somewhere other than the phone.
`localStorage` stays the working copy and works offline; the file is synced to it.

Setup (tap the cloud icon in the header):

1. Create a private repo for the data (keep it separate from this public app repo).
2. Create a fine-grained personal access token limited to that one repo, with
   **Contents: Read and write** (nothing else needed).
3. Enter `owner/name`, the file path (default `tasks.json`), and the token.
   **Save & sync**. If the file doesn't exist yet, the phone's current data is
   uploaded; if it does, the two are merged. Local data is never wiped.

The token and settings are stored only in the browser. The cloud icon's dot
shows the state: green synced, blue syncing, grey offline, red problem.

When it syncs: on open, when the app returns to the foreground, when the phone
comes back online, and about 1.5 s after any change.

### Merging

`sync.js` does a three-way merge, by `id`, between the file as last synced
(kept in `localStorage`), this device, and the file now:

- changed on one side only → that side's version;
- changed on both → the higher `updatedAt` wins (tie → the file);
- deleted on one side and untouched on the other → deleted;
- deleted on one side and edited on the other → the edit is kept.

Settings merge key by key. Saves send the file's last-seen `sha`, so if the file
changed in between, GitHub refuses the write and the app re-reads and re-merges.

Tests: `node test/sync.test.js` (Node 18+, no dependencies).

### File format (`tasks.json`)

```json
{
  "schema": 1,
  "updatedAt": "2026-12-16T12:00:00.000Z",
  "tasks": [ ... ],
  "projects": [ ... ],
  "settings": { "weight": 0.5, "tau": 5, "overdueCap": 50, "undatedGrace": 7, "undatedRate": 0.5 }
}
```

`updatedAt` at the top is informational. Unknown fields are kept as-is.

**Task**

| field | type | meaning |
|---|---|---|
| `id` | string | unique; any new unique string works |
| `title` | string | |
| `notes` | string | optional details |
| `projectId` | string | `id` of a project |
| `dueDate` | `"YYYY-MM-DD"` or null | null = no due date |
| `dueTime` | `"HH:MM"` or null | 24-hour; null = end of day |
| `durationMin` | number | estimated minutes (0 if unknown) |
| `startDate` | `"YYYY-MM-DD"` or null | hidden until this date |
| `prereqIds` | string[] | task ids that must be done first |
| `backburner` | bool | parked; scored separately |
| `recurs` | bool | repeats (needs a `dueDate`) |
| `recurFreq` | `"daily"` \| `"workdays"` \| `"weekly"` \| `"monthly"` | |
| `done` | bool | |
| `completedAt` | ms timestamp or null | |
| `createdAt` | ms timestamp | undated tasks age from this |
| `highlighted` | bool, optional | manual pin; absent = automatic |
| `highlightSetOn` | `"YYYY-MM-DD"`, optional | when the pin was last toggled |
| `updatedAt` | ms timestamp | last change; set it to `Date.now()` when editing |

Completing a repeating task in the app marks it done and adds the next
occurrence as a new task.

**Project**

| field | type | meaning |
|---|---|---|
| `id` | string | unique |
| `name` | string | |
| `color` | `"#RRGGBB"` | |
| `backburner` | bool, optional | park the whole project |
| `backburnerUntil` | `"YYYY-MM-DD"` or null | un-park automatically on this date |
| `updatedAt` | ms timestamp | |

Array order of `projects` is the display order.

**Settings**: the five priority-settings sliders (`weight`, `tau`,
`overdueCap`, `undatedGrace`, `undatedRate`).

**Editing the file by hand**: change it in place and commit. Bumping
`updatedAt` on items you touch is good practice (it decides ties if the phone
changed the same item at the same time), but edits are picked up without it.
To delete a task, remove it from the array.
