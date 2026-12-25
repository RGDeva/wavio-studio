# Honest ambiguous project names: continuation report (Studio side, slice 34)

Branch `feature/honest-ambiguous-names` from `3c28b60`. Uncommitted, for review. The companion's half is on its
`feature/honest-ambiguous-names` (from `aee60f3`); see its `docs/continuation/honest-ambiguous-names.md`.

## Problem

A name that fits two or more projects at `resolveAgentProject`'s deciding step (a quoted "The Wall" with "The Wall" and
"the wall" listed, or a quoted “Cafè” with "Café" and "Cafe" listed, which match only once accents are ignored) left
the composer with "That project name did not match a unique indexed project. Choose a project and make the request
without a name." That reads as if the name were wrong, and it never said which projects fit. The companion said "Which
project? Include its full name in the command", though the full name had been given.

## What shipped

`src/lib/agentIntent.ts`:

- `shownProjectName(name)`: a project name as an answer shows it. `HIDDEN_IN_NAME` dropped (control, bidi, zero-width),
  edge spaces trimmed, capped at 80 code points with "…". Never an id or a path.
- `DUPLICATE_PROJECT_NAME_QUESTION` now reads "More than one project is named “The Wall”. Select the one you mean in
  Wavi Studio, then ask without the name." (was "Select it in Wavi Studio, ..."), and shows the name through
  `shownProjectName`. Selecting the project (composer picker, which is also Studio's selected project for the companion)
  and asking without the name already runs on it, so the answer points there and not to "ask again", which would ask
  the same question.
- `ambiguousProjectNameAnswer(said, listedNames)`: listed names that look the same once shown count once. One left: the
  duplicate question (the name as said when it folds to the listed one, else the listed spelling, so "The Wall." or a
  loose "cafe" for two "Café" names the project as listed). Several: "“Cafè” could be “Café” or “Cafe”. Say the name
  exactly as it is spelled, or select the project in Wavi Studio and ask without the name." Over five: "“cafe” matches
  7 projects: “Café”, “Cafè”, “Cafê”, “Cafë”, “Càfe” and 2 more. Say the name ...".
- `ambiguousProjectAnswer(intent, projects)`: the answer when an intent's name fits two or more projects, following
  `sendPackageProject` for the send package (said name, then without the suffix); undefined when the name fits none.

`src/components/AgentComposer.tsx`: the "Needs detail" answer for a named intent with no project is
`ambiguousProjectAnswer(...)` first, then the old not-found sentence. Nothing else changes: the composer still returns
before `execute`, so nothing runs, nothing is previewed and no approval is offered.

No matcher, receipt, capability or schema change. Receipts unchanged (106).

### Wording per case (identical in the companion)

| Case | Answer |
|---|---|
| Same folded name, unquoted (matcher) or quoted (resolver), every scoped route | More than one project is named “The Wall”. Select the one you mean in Wavi Studio, then ask without the name. |
| Two to five different names that fit loosely | “Cafè” could be “Café” or “Cafe”. Say the name exactly as it is spelled, or select the project in Wavi Studio and ask without the name. |
| More than five | “cafe” matches 7 projects: “Café”, “Cafè”, “Cafê”, “Cafë”, “Càfe” and 2 more. Say the name exactly as it is spelled, or select the project in Wavi Studio and ask without the name. |
| Unquoted different names tying in the matcher | unchanged `WHICH_PROJECT_QUESTION` ("Which project did you mean: ... Put the name in quotes, ...") |

No choice is offered for the loose case: the composer's choice comes from the matcher, and the ambiguity is found later
by the resolver, so a `MeaningChoice` here would need the option commands built by rewriting the sentence's name and
re-routed; the plain listing tells the producer exactly what to type. Possible follow-up.

## Tests

- `src/lib/ambiguousProjectNames.test.ts` (new, added to `vitest.config.ts`): 20 tests. Same-name duplicates quoted and
  unquoted on project changes, recent insights, fix list, send readiness, send package, note follow-up, reply draft,
  Mix Check, Delivery Check and compare; the selected one runs when asked without the name; the dot and loose
  duplicates name the listed spelling; two and three loose names listed; an exact name runs; a name that fits none keeps
  the not-found answer; more than five counted; hostile names (bidi, zero-width, newline, 100 characters) shown
  sanitized and never as ids; names differing only by a hidden character are the duplicate question.
- `src/lib/reachableProjectNames.test.ts`: the duplicate wording.
- `e2e/assistant.e2e.cjs`: the duplicate step also adds "Café" and "Cafe" folders. The quoted "Is "The Wall" ready to
  send?" now must say the duplicate sentence; “Cafè” must name both (either order) with no approval pending and no Wavi
  Outbox change; “Cafe” runs on Cafe.
- `e2e/companion.e2e.cjs`: the quoted duplicate and “Cafè” must show the new sentences in the panel text, post no
  action and keep `error:ambiguous_project`; the unquoted duplicate regexes take the new wording.

Results are in the slice 34 report.

## Limitations

- The phone remote (`electron/remoteReceiver.ts` `matchProjectByName`) has its own substring matcher and candidate list
  ("More than one project matches. Name it more precisely."); not changed.
- Ties stay names only: two projects with one name cannot be told apart in words, so the answer sends the producer to
  the picker.
- Name display counts code points, not graphemes, so a cap can split a combining sequence; the companion counts the same
  way, so both show the same text.
