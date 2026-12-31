import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { writeFileAtomically } from "../../lib/atomic-file";

class CheckInStateError extends Schema.TaggedError<CheckInStateError>()("CheckInStateError", {
  cause: Schema.Defect(),
}) {}

const MAX_ALERTED = 50;

const CheckInState = Schema.Struct({
  /** When the app was last on screen: what finished before then has been seen. */
  leftAt: Schema.optionalKey(Schema.String),
  /** Each environment's own time of its last brief. */
  briefedAt: Schema.Record(Schema.String, Schema.String),
  /** Requests already alerted, so a dismissed alert does not return every check. */
  alerted: Schema.Array(Schema.String),
});
type CheckInState = typeof CheckInState.Type;

const EMPTY: CheckInState = { briefedAt: {}, alerted: [] };
const StoredState = Schema.fromJsonString(CheckInState);
const decode = Schema.decodeUnknownEffect(StoredState);
const encode = Schema.encodeEffect(StoredState);

const stateFile = async () => {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, "background-check-in.json");
};

export const readCheckInState = Effect.tryPromise({
  try: async () => {
    const file = await stateFile();
    return file.exists ? await file.text() : null;
  },
  catch: (cause) => new CheckInStateError({ cause }),
}).pipe(
  Effect.flatMap((raw) => (raw === null ? Effect.succeed(EMPTY) : decode(raw))),
  Effect.orElseSucceed(() => EMPTY),
);

const write = (state: CheckInState) =>
  encode(state).pipe(
    Effect.flatMap((contents) =>
      Effect.tryPromise({
        try: async () => writeFileAtomically(await stateFile(), contents),
        catch: (cause) => new CheckInStateError({ cause }),
      }),
    ),
    Effect.ignore,
  );

export const recordAppLeft = (at: string) =>
  readCheckInState.pipe(
    Effect.flatMap(({ alerted }) => write({ leftAt: at, briefedAt: {}, alerted })),
  );

export const recordBriefs = (
  briefs: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly asOf: string }>,
  alerted: ReadonlyArray<string>,
) =>
  briefs.length === 0
    ? Effect.void
    : readCheckInState.pipe(
        Effect.flatMap((state) =>
          write({
            ...state,
            briefedAt: {
              ...state.briefedAt,
              ...Object.fromEntries(briefs.map(({ environmentId, asOf }) => [environmentId, asOf])),
            },
            alerted: [...new Set([...state.alerted, ...alerted])].slice(-MAX_ALERTED),
          }),
        ),
      );
