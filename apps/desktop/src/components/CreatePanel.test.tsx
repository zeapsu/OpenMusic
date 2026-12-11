import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Effect } from "effect";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";
import { type ApiClient, ApiHttpError } from "../api/client";
import { HEALTH, INVALID, makeTrack, PRESET, VALID } from "../test/fixtures";
import { CreatePanel } from "./CreatePanel";

const setup = (overrides: Partial<ComponentProps<typeof CreatePanel>> = {}) => {
  const track = makeTrack({ status: "queued" });
  const generateTrack = vi.fn<ApiClient["generateTrack"]>(() => Effect.succeed({ track }));
  const validateAbc = vi.fn<ApiClient["validateAbc"]>((abc) =>
    Effect.succeed(abc.includes("@") ? INVALID : VALID),
  );
  const onGenerated = vi.fn();
  render(
    <CreatePanel
      api={{ generateTrack, validateAbc }}
      presets={[PRESET]}
      flags={HEALTH.feature_flags}
      selectedTrack={null}
      onGenerated={onGenerated}
      onOpenScore={vi.fn()}
      {...overrides}
    />,
  );
  return { user: userEvent.setup(), generateTrack, validateAbc, onGenerated, track };
};

const generateButton = () => screen.getByRole("button", { name: "Generate Song" });

describe("CreatePanel", () => {
  it("applies a preset and submits it", async () => {
    const { user, generateTrack, onGenerated, track } = setup();
    expect(generateButton()).toBeDisabled();
    await user.click(screen.getByRole("button", { name: /Warm Piano Pop/ }));
    expect(screen.getByLabelText("Style prompt")).toHaveValue("Warm piano pop, light drums, 88 BPM");
    expect(screen.getByLabelText("BPM")).toHaveValue(88);
    expect(screen.getByRole("radio", { name: "Full Score" })).toBeChecked();

    const seed = screen.getByLabelText("Seed");
    await user.clear(seed);
    await user.type(seed, "7");
    await user.click(generateButton());
    expect(generateTrack).toHaveBeenCalledExactlyOnceWith({
      title: "Warm Piano Pop",
      mode: "create",
      style: "Warm piano pop, light drums, 88 BPM",
      lyrics: "[Verse]\nSlow light",
      cot: "full",
      cfg_scale: 1,
      seed: 7,
      abc_score: null,
    });
    expect(onGenerated).toHaveBeenCalledWith(track);
  });

  it("toggles style chips and inserts section tags at the caret", async () => {
    const { user } = setup();
    await user.click(screen.getByRole("button", { name: "Nu-Disco" }));
    await user.click(screen.getByRole("button", { name: "88 BPM" }));
    await user.click(screen.getByRole("button", { name: "124 BPM" }));
    expect(screen.getByLabelText("Style prompt")).toHaveValue("Nu-Disco, 124 BPM");
    await user.click(screen.getByRole("button", { name: "Nu-Disco" }));
    expect(screen.getByLabelText("Style prompt")).toHaveValue("124 BPM");

    const lyrics = screen.getByLabelText("Lyrics");
    await user.click(screen.getByRole("button", { name: "[Verse]" }));
    await user.type(lyrics, "Neon");
    await user.click(screen.getByRole("button", { name: "[Chorus]" }));
    expect(lyrics).toHaveValue("[Verse]\nNeon\n[Chorus]\n");
  });

  it("edits the tempo from the BPM field", async () => {
    const { user } = setup();
    await user.type(screen.getByLabelText("Style prompt"), "Pop, 92 BPM");
    const bpm = screen.getByLabelText("BPM");
    await user.clear(bpm);
    await user.type(bpm, "124");
    expect(bpm).toHaveValue(124);
    expect(screen.getByLabelText("Style prompt")).toHaveValue("Pop, 124 BPM");
  });

  it("switches Cover to melody planning and requires a valid melody", async () => {
    const { user, generateTrack } = setup();
    await user.click(screen.getByRole("button", { name: /Warm Piano Pop/ }));
    await user.click(screen.getByRole("radio", { name: "Cover" }));
    expect(screen.getByRole("radio", { name: "Melody Only" })).toBeChecked();
    expect(generateButton()).toBeDisabled();

    const melody = screen.getByRole("textbox", { name: "ABC melody" });
    await user.type(melody, "@");
    expect(await screen.findByRole("alert")).toHaveTextContent("unexpected character");
    expect(generateButton()).toBeDisabled();

    await user.clear(melody);
    await user.type(melody, "X:1");
    await screen.findByTestId("abc-valid");
    await user.click(generateButton());
    expect(generateTrack.mock.calls[0]?.[0]).toMatchObject({ mode: "cover", cot: "melody", abc_score: "X:1" });
  });

  it("hides Cover when the server turns it off and explains Edit", async () => {
    const { user } = setup({ flags: { ...HEALTH.feature_flags, cover_mode: false } });
    expect(screen.getByRole("radio", { name: "Cover" })).toBeDisabled();
    await user.click(screen.getByRole("radio", { name: "Edit" }));
    expect(screen.getByText(/Select a track in the library/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Generate Song" })).not.toBeInTheDocument();
  });

  it("shows the server's message when submitting fails", async () => {
    const { user } = setup({
      api: {
        generateTrack: () => Effect.fail(new ApiHttpError({ status: 400, message: "style is too long" })),
        validateAbc: () => Effect.succeed(VALID),
      },
    });
    await user.click(screen.getByRole("button", { name: /Warm Piano Pop/ }));
    await user.click(generateButton());
    expect(await screen.findByRole("alert")).toHaveTextContent("style is too long");
    expect(generateButton()).toBeEnabled();
  });

  it("rejects a seed outside 32 bits", async () => {
    const { user } = setup();
    await user.click(screen.getByRole("button", { name: /Warm Piano Pop/ }));
    const seed = screen.getByLabelText("Seed");
    await user.clear(seed);
    await user.type(seed, "99999999999");
    expect(generateButton()).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Randomize seed" }));
    expect(generateButton()).toBeEnabled();
  });

  it("never sends a melody with direct generation and restores it for planning", async () => {
    const { user, generateTrack } = setup();
    await user.click(screen.getByRole("button", { name: /Warm Piano Pop/ }));
    await user.click(screen.getByRole("radio", { name: "Cover" }));
    await user.type(screen.getByRole("textbox", { name: "ABC melody" }), "X:1@");
    expect(await screen.findByTestId("abc-errors")).toBeInTheDocument();
    expect(generateButton()).toBeDisabled();

    await user.click(screen.getByRole("radio", { name: "Direct" }));
    expect(screen.queryByRole("textbox", { name: "ABC melody" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("abc-errors")).not.toBeInTheDocument();
    expect(screen.getByText(/the melody is not sent/)).toBeInTheDocument();
    await user.click(generateButton());
    expect(generateTrack.mock.calls[0]?.[0]).toMatchObject({ mode: "cover", cot: "off", abc_score: null });

    await user.click(screen.getByRole("radio", { name: "Melody Only" }));
    expect(screen.getByRole("textbox", { name: "ABC melody" })).toHaveValue("X:1@");
  });

  it("submits a direct song without a score", async () => {
    const { user, generateTrack } = setup();
    await user.click(screen.getByRole("button", { name: /Warm Piano Pop/ }));
    await user.click(screen.getByRole("radio", { name: "Direct" }));
    await user.click(generateButton());
    expect(generateTrack.mock.calls[0]?.[0]).toMatchObject({ mode: "create", cot: "off", abc_score: null });
  });

  it("limits the title to 200 characters", async () => {
    const { user, generateTrack } = setup({ presets: [{ ...PRESET, name: "x".repeat(201) }] });
    expect(screen.getByLabelText("Title (optional)")).toHaveAttribute("maxlength", "200");
    // Presets set the title in code, which maxlength does not limit.
    await user.click(screen.getByRole("button", { name: /^x+/ }));
    expect(screen.getByText("Title is over 200 characters.")).toBeInTheDocument();
    expect(generateButton()).toBeDisabled();
    expect(generateTrack).not.toHaveBeenCalled();
  });
});
