import { Cause, Data, Effect, Exit, Result, Schema, SchemaIssue } from "effect";
import {
  BranchTrackRequest,
  GenerateTrackRequest,
  HealthResponse,
  PresetsResponse,
  TrackDetailResponse,
  TrackResponse,
  TracksResponse,
  ValidateAbcResponse,
} from "./schema";

export class ApiNetworkError extends Data.TaggedError("ApiNetworkError")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

export class ApiHttpError extends Data.TaggedError("ApiHttpError")<{
  readonly message: string;
  readonly status: number;
}> {}

export class ApiDecodeError extends Data.TaggedError("ApiDecodeError")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

/** The request breaks the contract, so it was never sent. */
export class ApiRequestError extends Data.TaggedError("ApiRequestError")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

export type ApiError = ApiNetworkError | ApiHttpError | ApiDecodeError | ApiRequestError;

const REQUEST_TIMEOUT = "30 seconds";

const ErrorBody = Schema.Union([
  Schema.Struct({ error: Schema.String }),
  Schema.Struct({ message: Schema.String }),
  Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }),
]);
const decodeErrorBody = Schema.decodeUnknownExit(Schema.fromJsonString(ErrorBody));

const describeHttpError = (status: number, body: string): string => {
  const parsed = decodeErrorBody(body);
  if (Exit.isSuccess(parsed)) {
    const value = parsed.value;
    if ("message" in value) return value.message;
    return typeof value.error === "string" ? value.error : value.error.message;
  }
  const text = body.trim();
  return text !== "" && text.length <= 300 && !text.startsWith("<")
    ? text
    : `The server answered with HTTP ${status}.`;
};

type Method = "GET" | "POST" | "DELETE";

const networkError = (cause: unknown) =>
  new ApiNetworkError({ message: "The OpenMusic server is not reachable.", cause });

/** Sends a request and resolves with the raw body text of a 2xx response. */
const send = (url: string, method: Method, body?: unknown) =>
  Effect.gen(function* () {
    const { response, text } = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(url, {
          method,
          signal,
          headers: {
            accept: "application/json",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { response, text: await response.text() };
      },
      catch: networkError,
    });
    if (!response.ok) {
      return yield* new ApiHttpError({
        status: response.status,
        message: describeHttpError(response.status, text),
      });
    }
    return text;
  }).pipe(
    Effect.timeoutOrElse({
      duration: REQUEST_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new ApiNetworkError({ message: "The OpenMusic server took too long to answer.", cause: "timeout" }),
        ),
    }),
  );

const requestJson = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  url: string,
  method: Method = "GET",
  body?: unknown,
): Effect.Effect<S["Type"], ApiError> =>
  Effect.gen(function* () {
    const text = yield* send(url, method, body);
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
      Effect.mapError(
        (cause) =>
          new ApiDecodeError({
            message: "The server sent a response this app does not understand.",
            cause,
          }),
      ),
    );
  });

const describeIssue = SchemaIssue.makeFormatterStandardSchemaV1();

/** Checks a request body against the contract before posting it. */
const postChecked = <B extends Schema.ConstraintDecoder<unknown>, S extends Schema.ConstraintDecoder<unknown>>(
  bodySchema: B,
  body: B["Type"],
  schema: S,
  url: string,
): Effect.Effect<S["Type"], ApiError> =>
  Schema.decodeUnknownEffect(bodySchema)(body).pipe(
    Effect.mapError(
      (cause) =>
        new ApiRequestError({
          message: describeIssue(cause.issue).issues[0]?.message ?? "This request is not valid.",
          cause,
        }),
    ),
    Effect.andThen(requestJson(schema, url, "POST", body)),
  );

export const makeApiClient = (apiBaseUrl: string) => {
  const base = `${apiBaseUrl.replace(/\/+$/, "")}/api/v1`;
  const trackUrl = (id: string) => `${base}/tracks/${encodeURIComponent(id)}`;
  return {
    baseUrl: apiBaseUrl,
    getHealth: () => requestJson(HealthResponse, `${base}/health`),
    getPresets: () => requestJson(PresetsResponse, `${base}/presets`),
    listTracks: () => requestJson(TracksResponse, `${base}/tracks`),
    getTrackDetail: (id: string) => requestJson(TrackDetailResponse, trackUrl(id)),
    generateTrack: (request: GenerateTrackRequest) =>
      postChecked(GenerateTrackRequest, request, TrackResponse, `${base}/tracks/generate`),
    branchTrack: (id: string, request: BranchTrackRequest) =>
      postChecked(BranchTrackRequest, request, TrackResponse, `${trackUrl(id)}/branch`),
    validateAbc: (abcScore: string) =>
      requestJson(ValidateAbcResponse, `${base}/abc/validate`, "POST", { abc_score: abcScore }),
    deleteTrack: (id: string): Effect.Effect<void, ApiError> => send(trackUrl(id), "DELETE").pipe(Effect.asVoid),
    getAudioUrl: (id: string) => `${trackUrl(id)}/audio`,
    getScoreUrl: (id: string) => `${trackUrl(id)}/score.abc`,
  };
};

export type ApiClient = ReturnType<typeof makeApiClient>;

/**
 * Runs an API effect for React callers. Resolves to a `Result` instead of
 * rejecting, or to `null` when the signal interrupted the request.
 */
export const runApi = async <A>(
  effect: Effect.Effect<A, ApiError>,
  signal?: AbortSignal,
): Promise<Result.Result<A, ApiError> | null> => {
  const exit = await Effect.runPromiseExit(effect, signal === undefined ? undefined : { signal });
  if (Exit.isSuccess(exit)) return Result.succeed(exit.value);
  if (signal?.aborted) return null;
  const failure = Cause.findError(exit.cause);
  return Result.isSuccess(failure) ? Result.fail(failure.success) : Result.fail(networkError(Cause.squash(exit.cause)));
};
