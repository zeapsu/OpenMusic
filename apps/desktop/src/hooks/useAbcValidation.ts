import { Result } from "effect";
import { useEffect, useState } from "react";
import { type ApiClient, runApi } from "../api/client";
import type { ValidateAbcResponse } from "../api/schema";

export type AbcValidation =
  | { readonly status: "empty" }
  | { readonly status: "checking" }
  | { readonly status: "done"; readonly result: ValidateAbcResponse }
  | { readonly status: "unavailable"; readonly message: string };

export const VALIDATION_DEBOUNCE_MS = 350;

/** Debounced server validation; only the result for the current text is shown. */
export const useAbcValidation = (api: Pick<ApiClient, "validateAbc">, abc: string): AbcValidation => {
  const [settled, setSettled] = useState<{ abc: string; value: AbcValidation } | null>(null);
  const blank = abc.trim() === "";

  useEffect(() => {
    if (blank) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void runApi(api.validateAbc(abc), controller.signal).then((result) => {
        if (result === null || controller.signal.aborted) return;
        setSettled({
          abc,
          value: Result.isSuccess(result)
            ? { status: "done", result: result.success }
            : { status: "unavailable", message: result.failure.message },
        });
      });
    }, VALIDATION_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, abc, blank]);

  if (blank) return { status: "empty" };
  return settled?.abc === abc ? settled.value : { status: "checking" };
};
