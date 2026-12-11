import { expect, type Locator, type Page, test } from "@playwright/test";

const card = (page: Page, title: string): Locator => page.getByTestId("track-card").filter({ hasText: title });

const uniqueTitle = (name: string) => `${name} ${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

/** Records every track status the page receives over its own event stream. */
const recordStatuses = (page: Page) =>
  page.addInitScript(() => {
    const seen: string[] = [];
    Object.assign(window, { __statuses: seen });
    const Native = window.EventSource;
    window.EventSource = class extends Native {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        this.addEventListener("track_update", (event: MessageEvent<string>) => {
          const { track } = JSON.parse(event.data) as { track: { title: string; version: number; status: string } };
          seen.push(`${track.title}|v${track.version}|${track.status}`);
        });
      }
    };
  });

const statusesOf = (page: Page, key: string): Promise<string[]> =>
  page.evaluate(
    (prefix) =>
      (window as unknown as { __statuses: string[] }).__statuses
        .filter((entry) => entry.startsWith(`${prefix}|`))
        .map((entry) => entry.slice(prefix.length + 1)),
    key,
  );

const openStudio = async (page: Page) => {
  await page.goto("/");
  await expect(page.getByTestId("engine-status")).toContainText(/Synth Preview|YuE2-3B/);
  await expect(page.getByTestId("sse-status")).toHaveAttribute("data-status", "open");
};

const generateFromPreset = async (page: Page, title: string): Promise<string> => {
  await page.getByTestId("preset-strip").getByRole("button").first().click();
  await page.getByLabel("Title (optional)").fill(title);
  await page.getByLabel("Seed", { exact: true }).fill("42");
  await page.getByRole("button", { name: "Generate Song" }).click();
  await expect(card(page, title)).toHaveAttribute("data-status", "ready");
  const id = await card(page, title).getAttribute("data-track-id");
  if (id === null) throw new Error("Track card has no id");
  return id;
};

const player = (page: Page) => page.getByTestId("player-bar");

test.describe("OpenMusic studio", () => {
  test("loads presets, engine health and feature flags", async ({ page }) => {
    await openStudio(page);
    await expect(page.getByTestId("preset-strip").getByRole("button")).not.toHaveCount(0);
    await page.getByRole("button", { name: "Feature flags" }).click();
    await expect(page.getByText("Agentic edit")).toBeVisible();
    await expect(page.getByRole("button", { name: "Generate Song" })).toBeDisabled();
  });

  test("generates from a preset, streams progress, and plays a real WAV", async ({ page, request }) => {
    await recordStatuses(page);
    await openStudio(page);
    const title = uniqueTitle("Playback");
    const id = await generateFromPreset(page, title);

    const statuses = await statusesOf(page, `${title}|v1`);
    expect(statuses.at(-1)).toBe("ready");
    expect(statuses).toEqual(expect.arrayContaining(["planning", "synthesizing"]));

    const audio = await request.get(`/api/v1/tracks/${id}/audio`);
    expect(audio.status()).toBe(200);
    expect(audio.headers()["content-type"]).toContain("audio/wav");
    const bytes = await audio.body();
    expect(bytes.subarray(0, 4).toString("latin1")).toBe("RIFF");
    expect(bytes.subarray(8, 12).toString("latin1")).toBe("WAVE");
    expect(bytes.length).toBeGreaterThan(48_000);

    const range = await request.get(`/api/v1/tracks/${id}/audio`, { headers: { range: "bytes=0-43" } });
    expect(range.status()).toBe(206);
    expect((await range.body()).length).toBe(44);

    await expect(player(page)).toContainText(title);
    await expect(page.getByTestId("player-duration")).not.toHaveText("0:00.0");
    expect(Number(await page.getByTestId("waveform").getAttribute("data-peaks"))).toBeGreaterThan(0);

    await player(page).getByRole("button", { name: "Play", exact: true }).click();
    await expect(page.getByTestId("player-time")).not.toHaveText("0:00.0");
    const waveform = page.getByTestId("waveform");
    const box = await waveform.boundingBox();
    if (box === null) throw new Error("Waveform is not visible");
    await waveform.click({ position: { x: box.width / 2, y: box.height / 2 } });
    const duration = Number(await waveform.getAttribute("aria-valuemax"));
    await expect
      .poll(async () => Number(await waveform.getAttribute("aria-valuenow")))
      .toBeGreaterThanOrEqual(duration * 0.45);
    await player(page).getByRole("button", { name: "Pause", exact: true }).click();
    await expect(player(page).getByRole("alert")).toHaveCount(0);

    const wav = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download audio" }).click();
    expect((await wav).suggestedFilename()).toMatch(/-v1\.wav$/);
    const score = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download ABC score" }).click();
    expect((await score).suggestedFilename()).toMatch(/-v1\.abc$/);
  });

  test("branches v2 from an edit instruction and compares it with v1", async ({ page }) => {
    await openStudio(page);
    const title = uniqueTitle("Agentic");
    await generateFromPreset(page, title);
    const editor = page.getByRole("textbox", { name: "ABC score" });
    await expect(page.getByTestId("abc-valid")).toBeVisible();
    const original = await editor.inputValue();

    await page.getByRole("button", { name: "Transpose +2" }).click();
    await page.getByRole("button", { name: "Branch & Render v2" }).click();

    const lineage = page.getByTestId("version-lineage");
    await expect(lineage.getByTestId("lineage-v2")).toHaveAttribute("data-status", "ready");
    await expect(lineage.getByTestId("lineage-v1")).toBeVisible();
    await expect(editor).not.toHaveValue(original);
    await expect(player(page)).toContainText("v2");

    await player(page).getByRole("button", { name: "Play", exact: true }).click();
    await expect(page.getByTestId("player-time")).not.toHaveText("0:00.0");
    await player(page).getByRole("radio", { name: "B v1" }).click();
    await expect(player(page).getByRole("radio", { name: "B v1" })).toBeChecked();
    const waveform = page.getByTestId("waveform");
    const atSwitch = Number(await waveform.getAttribute("aria-valuenow"));
    expect(atSwitch).toBeGreaterThan(0);
    await expect
      .poll(async () => Number(await waveform.getAttribute("aria-valuenow")))
      .toBeGreaterThan(atSwitch);
    await expect(player(page).getByRole("alert")).toHaveCount(0);
  });

  test("rejects a broken score, then branches a manual edit", async ({ page }) => {
    await openStudio(page);
    await generateFromPreset(page, uniqueTitle("Manual"));
    const editor = page.getByRole("textbox", { name: "ABC score" });
    const branch = page.getByRole("button", { name: "Branch & Render v2" });

    await editor.fill("X:1\nM:4/4\nL:1/8\nQ:1/4=120\nK:C\n\"C\"C2 @ |");
    await expect(page.getByTestId("abc-errors")).toBeVisible();
    await expect(branch).toBeDisabled();

    const score = "X:1\nT:Edited\nM:4/4\nL:1/8\nQ:1/4=120\nK:G\n\"G\"G2 B2 d2 g2 | \"C\"e2 c2 G4 |]";
    await editor.fill(score);
    const facts = page.getByTestId("abc-valid");
    await expect(facts).toContainText("120");
    await branch.click();
    await expect(page.getByTestId("lineage-v2")).toHaveAttribute("data-status", "ready");
    await expect(editor).toHaveValue(score);
    await expect(page.getByTestId("chord-timeline").getByRole("listitem")).toHaveText(["G", "C"]);
  });

  test("covers a pasted melody and deletes the result", async ({ page }) => {
    await openStudio(page);
    const title = uniqueTitle("Cover");
    await page.getByTestId("preset-strip").getByRole("button").first().click();
    await page.getByRole("radio", { name: "Cover" }).click();
    await expect(page.getByRole("radio", { name: "Melody Only" })).toBeChecked();
    await page.getByLabel("Title (optional)").fill(title);
    await page
      .getByRole("textbox", { name: "ABC melody" })
      .fill("X:1\nM:4/4\nL:1/8\nQ:1/4=100\nK:C\nE2 G2 c2 G2 | A2 c2 e2 c2 |]");
    await page.getByRole("button", { name: "Generate Song" }).click();
    await expect(card(page, title)).toHaveAttribute("data-status", "ready");

    await card(page, title).hover();
    await card(page, title).getByRole("button", { name: `Delete ${title}` }).click();
    await card(page, title).getByRole("button", { name: "Delete", exact: true }).click();
    await expect(card(page, title)).toHaveCount(0);
  });

  test("drops a selected track that another client deletes", async ({ page, request }) => {
    await openStudio(page);
    const title = uniqueTitle("Remote");
    const id = await generateFromPreset(page, title);
    await expect(player(page)).toContainText(title);
    expect((await request.delete(`/api/v1/tracks/${id}`)).status()).toBe(204);
    await expect(card(page, title)).toHaveCount(0);
    await expect(player(page)).toContainText("Nothing loaded");
    await expect(page.getByText("Select a track to edit its ABC score")).toBeVisible();
  });

  test("raises the tempo by 16 BPM", async ({ page }) => {
    await openStudio(page);
    await generateFromPreset(page, uniqueTitle("Tempo"));
    const bpm = page.getByTestId("abc-valid").getByText("BPM", { exact: true }).locator("+ dd");
    const before = Number(await bpm.textContent());
    await page.getByRole("button", { name: "Faster +16 BPM" }).click();
    await page.getByRole("button", { name: "Branch & Render v2" }).click();
    await expect(page.getByTestId("lineage-v2")).toHaveAttribute("data-status", "ready");
    await expect(bpm).toHaveText(String(before + 16));
  });

  test("renders a direct track without a score, then plans one for its branch", async ({ page }) => {
    await openStudio(page);
    const title = uniqueTitle("Direct");
    await page.getByTestId("preset-strip").getByRole("button").first().click();
    await page.getByRole("radio", { name: "Direct" }).click();
    await page.getByLabel("Title (optional)").fill(title);
    await page.getByRole("button", { name: "Generate Song" }).click();
    await expect(card(page, title)).toHaveAttribute("data-status", "ready");
    const direct = page.getByTestId("direct-generation");
    await expect(direct).toContainText("no symbolic ABC score");
    await expect(page.getByTestId("abc-errors")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Download ABC score" })).toBeDisabled();

    await direct.getByRole("radio", { name: "Full Score" }).click();
    await page.getByRole("button", { name: "Branch & Render v2" }).click();
    await expect(page.getByTestId("lineage-v2")).toHaveAttribute("data-status", "ready");
    await expect(page.getByRole("textbox", { name: "ABC score" })).toHaveValue(/K:/);
    await expect(page.getByTestId("abc-valid")).toBeVisible();
  });
});
