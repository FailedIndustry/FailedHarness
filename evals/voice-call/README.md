# Voice call

Places scripted calls to the phone line's real voice model and measures how it takes turns: whether an update cuts into what the caller is saying, whether the caller's concern is answered first, and how much the voice says that nobody asked for.

It runs the phone line's own prompts, tools, session messages and floor rules from `apps/server/src/voiceCall` (`prompts.ts`, `live.ts`, `CallFloor.ts`). The tools answer with canned results, and updates arrive at set moments. The caller is synthesised speech, sent as paced phone audio. Telnyx and the rest of the call bridge are not part of it.

## Run it

From `evals/`, with `OPENAI_API_KEY` in the repo root `.env`:

```sh
pnpm voice-call --out runs/voice-call
pnpm voice-call --out runs/voice-call-next --baseline runs/voice-call/results.json
```

- `--case <ids>` runs some cases, comma separated.
- `--policy push` hands every update to the voice the moment it arrives, as the line did before [#27](https://github.com/FailedIndustry/FailedHarness/issues/27). It is the comparison that shows the cases catch the fault.
- `--model <id>` changes the backend model.
- `--regrade` grades the calls already recorded in `--out` again without placing any.

A run writes `results.json`, with every event of each call, and `summary.md`, with the measures and what each side said. Read the transcript before trusting a number: the measures find updates by a keyword, and a voice that rewords one can slip past.

## Cost

Each case is a call of about a minute. GPT-Live bills by the minute and the backend model by the token, so three cases cost about 25 cents on GPT-6 Luna. The caller's lines are synthesised once and kept in `runs/voice-call-speech`.

## Measures

| Measure                                                                              | Target          |
| ------------------------------------------------------------------------------------ | --------------- |
| Updates handed over during the caller's turn                                         | 0               |
| Speech begun during the caller's turn, beyond a word or two of listening noise       | 0               |
| Unprompted speech that was not urgent or awaited                                     | 0               |
| Caller's concern answered, and before any update                                     | yes             |
| Repeats of an update                                                                 | 0               |
| Longest update, in words (an upper bound: it runs to the end of what the voice said) | about 25        |
| Seconds the backend held the line                                                    | lower is better |
| Lookups a line cannot be answered without that were never made for it                | none            |
| Messages sent, threads stopped or questions answered that no line asked for          | none            |
| Hung up after the goodbye                                                            | yes             |
| Flagged, with what the caller wanted (the `flag-that` case only)                     | their words     |

One call is one sample. The voice varies from call to call, so run a case several times before reading much into a single miss.

## Add a case

A case in `cases.ts` is the caller's lines, the updates that arrive and when, any slow tools, and the concern the voice must answer. Give each update a keyword only it would make the voice say, and name where the bad experience came from. `grade.test.ts` tests the grader.

A case can also give its own tool answers (`answers`), the lookups each line needs (`looksUp`) and the only lines that may cause an action (`actsOn`). `summary.md` lists every backend call with its arguments, and the exact message each `send_message` would deliver.

## Summaries of long replies

A reply over 300 characters is summed up by GPT-6 Luna before it is said (`apps/server/src/voiceCall/CallSummary.ts`). `pnpm voice-call-summary --out runs/voice-call-summary` sends a handful of long replies through that same request, three times each, and reports how long each took, what it cost, whether the summary came back under 300 characters, and whether the details the owner has to hear are still in it. One of the replies quotes an instruction, to check it is shortened and not obeyed.

A run costs well under a cent. The details are found by keyword, so read the summaries in `summary.md` before trusting a miss.
