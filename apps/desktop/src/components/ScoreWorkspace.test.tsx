import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Effect } from "effect";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";
import { type ApiClient, ApiNetworkError } from "../api/client";
import { ABC, HEALTH, INVALID, makeTrack, VALID } from "../test/fixtures";
import { ScoreWorkspace } from "./ScoreWorkspace";

const v1 = makeTrack();
const v2 = makeTrack({ id: "trk_2", parent_id: "trk_1", version: 2, mode: "edit" });

const setup = (overrides: Partial<ComponentProps<typeof ScoreWorkspace>> = {}) => {
  const branched = makeTrack({ id: "trk_3", parent_id: "trk_1", version: 3, status: "queued" });
  const branchTrack = vi.fn<ApiClient["branchTrack"]>(() => Effect.succeed({ track: branched }));
  const validateAbc = vi.fn<ApiClient["validateAbc"]>((abc) =>
    Effect.succeed(abc.includes("@") ? INVALID : VALID),
  );
  const props: ComponentProps<typeof ScoreWorkspace> = {
    api: { branchTrack, validateAbc },
    track: v1,
    lineage: [v1, v2],
    flags: HEALTH.feature_flags,
    deckA: "trk_1",
    deckB: null,
    instructionRef: null,
    onSelect: vi.fn(),
    onCompare: vi.fn(),
    onBranched: vi.fn(),
    ...overrides,
  };
  const view = render(<ScoreWorkspace {...props} />);
  return {
    user: userEvent.setup(),
    branchTrack,
    validateAbc,
    branched,
    props,
    rerender: (next: Partial<typeof props>) => view.rerender(<ScoreWorkspace {...props} {...next} />),
  };
};

const editor = () => screen.getByRole("textbox", { name: "ABC score" });
const branchButton = () => screen.getByRole("button", { name: "Branch & Render v3" });

describe("ScoreWorkspace", () => {
  it("shows validated key, meter, BPM, note count and chords", async () => {
    setup();
    const facts = await screen.findByTestId("abc-valid");
    for (const [name, value] of [["Key", "C"], ["Meter", "4/4"], ["BPM", "92"], ["Notes", "8"]] as const) {
      expect(within(facts).getByText(name).nextElementSibling).toHaveTextContent(value);
    }
    expect(within(screen.getByTestId("chord-timeline")).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "C",
      "Am",
    ]);
  });

  it("shows inline diagnostics, blocks branching, and recovers on revert", async () => {
    const { user } = setup();
    fireEvent.change(editor(), { target: { value: `${ABC}@` } });
    expect(await screen.findByTestId("abc-errors")).toHaveTextContent("line 7: unexpected character '@'");
    expect(editor()).toHaveAttribute("aria-invalid", "true");
    expect(branchButton()).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Revert score" }));
    expect(editor()).toHaveValue(ABC);
    expect(await screen.findByTestId("abc-valid")).toBeInTheDocument();
  });

  it("debounces validation to the last edit", async () => {
    const { validateAbc } = setup();
    fireEvent.change(editor(), { target: { value: `${ABC}a` } });
    fireEvent.change(editor(), { target: { value: `${ABC}ab` } });
    await screen.findByTestId("abc-valid");
    expect(validateAbc).toHaveBeenCalledExactlyOnceWith(`${ABC}ab`);
  });

  it("says so when the score cannot be checked", async () => {
    setup({
      api: {
        branchTrack: vi.fn(),
        validateAbc: () => Effect.fail(new ApiNetworkError({ message: "Not reachable.", cause: null })),
      },
    });
    expect(await screen.findByText("Score not checked. Not reachable.")).toBeInTheDocument();
  });

  it("combines transforms into one instruction and sends only what changed", async () => {
    const { user, branchTrack, branched, props } = setup();
    await screen.findByTestId("abc-valid");
    expect(branchButton()).toBeDisabled();
    for (const name of ["Jazz Reharmonize", "Transpose +2", "Transpose -2", "Faster +16 BPM"]) {
      await user.click(screen.getByRole("button", { name }));
    }
    expect(screen.getByLabelText("Edit instruction")).toHaveValue("reharmonize to jazz, transpose -2, 108 BPM");
    await user.click(branchButton());
    expect(branchTrack).toHaveBeenCalledExactlyOnceWith("trk_1", {
      edit_instruction: "reharmonize to jazz, transpose -2, 108 BPM",
    });
    expect(props.onBranched).toHaveBeenCalledWith(branched);
    expect(screen.getByLabelText("Edit instruction")).toHaveValue("");
  });

  it("sends an edited score and style", async () => {
    const { user, branchTrack } = setup();
    fireEvent.change(editor(), { target: { value: `${ABC} c8 |` } });
    await screen.findByTestId("abc-valid");
    fireEvent.change(screen.getByLabelText("Target style"), { target: { value: "Jazz trio" } });
    await user.click(branchButton());
    expect(branchTrack).toHaveBeenCalledExactlyOnceWith("trk_1", { abc_score: `${ABC} c8 |`, style: "Jazz trio" });
  });

  it("keeps unsaved edits when switching versions", () => {
    const { rerender } = setup();
    fireEvent.change(editor(), { target: { value: `${ABC}x` } });
    rerender({ track: v2 });
    expect(editor()).toHaveValue(ABC);
    rerender({ track: v1 });
    expect(editor()).toHaveValue(`${ABC}x`);
  });

  it("follows the score of a track that is still rendering", () => {
    const { rerender } = setup({ track: makeTrack({ status: "planning", abc_score: null }) });
    expect(editor()).toHaveValue("");
    expect(editor()).toHaveAttribute("readonly");
    expect(branchButton()).toBeDisabled();
    rerender({ track: v1 });
    expect(editor()).toHaveValue(ABC);
  });

  it("lists the lineage for switching and A/B comparison", async () => {
    const { user, props } = setup();
    const tree = within(screen.getByTestId("version-lineage"));
    await user.click(tree.getByRole("button", { name: /^v2/ }));
    expect(props.onSelect).toHaveBeenCalledWith("trk_2");
    expect(tree.queryByRole("button", { name: "Compare with v1" })).not.toBeInTheDocument();
    await user.click(tree.getByRole("button", { name: "Compare with v2" }));
    expect(props.onCompare).toHaveBeenCalledWith(v2);
  });

  it("removes agentic and compare controls when their flags are off", () => {
    setup({ flags: { ...HEALTH.feature_flags, agentic_edit: false, ab_compare: false } });
    expect(screen.queryByLabelText("Edit instruction")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Compare with/ })).not.toBeInTheDocument();
  });
});

describe("ScoreWorkspace tempo transform", () => {
  const faster = () => screen.getByRole("button", { name: "Faster +16 BPM" });
  const instruction = () => screen.getByLabelText("Edit instruction");

  it.each([
    ["+16 BPM", "108 BPM"],
    ["transpose +2, +8 bpm", "transpose +2, 108 BPM"],
    ["-16 BPM, shift to minor", "108 BPM, shift to minor"],
    ["120 BPM", "108 BPM"],
  ])("replaces a typed tempo in %j and keeps its sign out of the result", async (typed, expected) => {
    const { user } = setup();
    await screen.findByTestId("abc-valid");
    await user.type(instruction(), typed);
    await user.click(faster());
    expect(instruction()).toHaveValue(expected);
    expect(faster()).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps the target within the ABC tempo limit", async () => {
    const { user } = setup({
      api: { branchTrack: vi.fn(), validateAbc: () => Effect.succeed({ ...VALID, bpm: 390 }) },
    });
    await screen.findByTestId("abc-valid");
    await user.click(faster());
    expect(instruction()).toHaveValue("400 BPM");
  });

  it("asks for a relative change when the tempo is not known yet", async () => {
    const { user, branchTrack } = setup({ track: makeTrack({ abc_score: null, bpm: null }) });
    await user.click(faster());
    expect(instruction()).toHaveValue("+16 BPM");
    expect(faster()).toHaveAttribute("aria-pressed", "true");
    await user.click(branchButton());
    expect(branchTrack).toHaveBeenCalledExactlyOnceWith("trk_1", { edit_instruction: "+16 BPM" });
  });

  it("limits the instruction to 1,000 characters", async () => {
    const { user, branchTrack } = setup();
    await screen.findByTestId("abc-valid");
    expect(instruction()).toHaveAttribute("maxlength", "1000");
    fireEvent.change(instruction(), { target: { value: "x".repeat(995) } });
    expect(branchButton()).toBeEnabled();
    // Chips append in code, which maxlength does not limit.
    await user.click(screen.getByRole("button", { name: "Transpose +2" }));
    expect(screen.getByText("Instruction is over 1000 characters.")).toBeInTheDocument();
    expect(branchButton()).toBeDisabled();
    expect(branchTrack).not.toHaveBeenCalled();
  });
});

describe("ScoreWorkspace on a direct track", () => {
  const direct = makeTrack({ cot: "off", abc_score: "", chords: [], bpm: null });

  it("explains the missing score without any validation", async () => {
    const { validateAbc } = setup({ track: direct });
    expect(screen.getByText("Direct generation — no symbolic ABC score")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "ABC score" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Edit instruction")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(branchButton()).toBeDisabled();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(validateAbc).not.toHaveBeenCalled();
  });

  it.each([
    ["Full Score", "full"],
    ["Melody Only", "melody"],
  ])("plans a score with %s when branching", async (label, cot) => {
    const { user, branchTrack } = setup({ track: direct });
    await user.click(screen.getByRole("radio", { name: label }));
    expect(editor()).toHaveValue("");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.click(branchButton());
    expect(branchTrack).toHaveBeenCalledExactlyOnceWith("trk_1", { cot });
  });

  it("sends a score written for the planned version", async () => {
    const { user, branchTrack } = setup({ track: direct });
    await user.click(screen.getByRole("radio", { name: "Full Score" }));
    fireEvent.change(editor(), { target: { value: ABC } });
    await screen.findByTestId("abc-valid");
    await user.click(branchButton());
    expect(branchTrack).toHaveBeenCalledExactlyOnceWith("trk_1", { cot: "full", abc_score: ABC });
  });

  it("branches when a written score is cleared again", async () => {
    const { user } = setup({ track: direct });
    await user.click(screen.getByRole("radio", { name: "Full Score" }));
    fireEvent.change(editor(), { target: { value: ABC } });
    fireEvent.change(editor(), { target: { value: "" } });
    expect(screen.queryByText(/The score is empty/)).not.toBeInTheDocument();
    expect(branchButton()).toBeEnabled();
  });

  it("never sends a score or instruction left over from before switching back", async () => {
    const { user, branchTrack } = setup({ track: direct });
    await user.click(screen.getByRole("radio", { name: "Full Score" }));
    fireEvent.change(editor(), { target: { value: `${ABC}@` } });
    await user.click(screen.getByRole("button", { name: "Jazz Reharmonize" }));
    expect(await screen.findByTestId("abc-errors")).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "Direct" }));
    expect(screen.queryByTestId("abc-errors")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Target style"), { target: { value: "Jazz trio" } });
    await user.click(branchButton());
    expect(branchTrack).toHaveBeenCalledExactlyOnceWith("trk_1", { style: "Jazz trio" });
  });

  it("shows the same state while a direct track is rendering", () => {
    setup({ track: { ...direct, status: "semantic", abc_score: null } });
    expect(screen.getByTestId("direct-generation")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Waiting for symbolic planning")).not.toBeInTheDocument();
  });
});
