import { useEffect, useMemo, useRef, useState } from "react";
import type { ApiClient } from "./api/client";
import type { Track } from "./api/schema";
import { CreatePanel } from "./components/CreatePanel";
import { PlayerBar } from "./components/PlayerBar";
import { ScoreWorkspace } from "./components/ScoreWorkspace";
import { SongLibrary } from "./components/SongLibrary";
import { StudioHeader } from "./components/StudioHeader";
import { usePlayer } from "./hooks/usePlayer";
import { useStudio } from "./hooks/useStudio";
import { lineageOf } from "./lib/trackStore";

export const App = ({ api }: { readonly api: ApiClient }) => {
  const studio = useStudio(api);
  const { player, state: playback } = usePlayer();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const instructionRef = useRef<HTMLInputElement>(null);

  const { tracks, upsert, refreshTrack, syncCount } = studio;
  const flags = studio.health?.feature_flags ?? null;
  const selected = tracks.find((track) => track.id === selectedId) ?? null;
  const lineage = useMemo(
    () => (selected === null ? [] : lineageOf(tracks, selected.root_id)),
    [tracks, selected?.root_id],
  );
  const audibleId = playback.active === "b" ? playback.b : playback.a;

  // The detail endpoint is authoritative for the selected track's lineage. It
  // is read again after each reconciliation with the server.
  useEffect(() => {
    if (selectedId === null) return;
    const controller = new AbortController();
    void refreshTrack(selectedId, controller.signal);
    return () => controller.abort();
  }, [refreshTrack, selectedId, syncCount]);

  // Deselect a track that was deleted here or on another client.
  useEffect(() => {
    if (selectedId !== null && studio.tracksLoaded && selected === null) setSelectedId(null);
  }, [selected, selectedId, studio.tracksLoaded]);

  // Cue the selected track once it can play, without interrupting playback.
  useEffect(() => {
    if (selectedId === null || selected?.status !== "ready") return;
    const current = player.getSnapshot();
    if (current.playing || current.a === selectedId || current.b === selectedId) return;
    player.load(selectedId, api.getAudioUrl(selectedId), false);
  }, [api, player, selectedId, selected?.status]);

  // Release audio whose track was deleted here or on another client.
  useEffect(() => {
    if (!studio.tracksLoaded) return;
    for (const id of [playback.b, playback.a]) {
      if (id !== null && !tracks.some((track) => track.id === id)) player.forget(id);
    }
  }, [player, playback.a, playback.b, studio.tracksLoaded, tracks]);

  const togglePlay = (track: Track) => {
    setSelectedId(track.id);
    if (track.id === audibleId) player.toggle();
    else player.load(track.id, api.getAudioUrl(track.id), true);
  };

  const focusInstruction = () => {
    // The field mounts with the newly selected track.
    requestAnimationFrame(() => {
      // Direct tracks have no instruction field until a score is planned.
      const target = instructionRef.current ?? document.getElementById("score-studio");
      target?.scrollIntoView({ block: "center" });
      instructionRef.current?.focus();
    });
  };

  const compareWith = (target: Track) => {
    const deckA = tracks.find((track) => track.id === playback.a);
    if (deckA === undefined || deckA.root_id !== target.root_id) {
      const base =
        selected?.status === "ready" && selected.id !== target.id && selected.root_id === target.root_id
          ? selected
          : lineageOf(tracks, target.root_id).find((track) => track.id !== target.id && track.status === "ready");
      if (base === undefined) return;
      player.load(base.id, api.getAudioUrl(base.id), false);
    }
    player.setCompare(target.id, api.getAudioUrl(target.id));
  };

  const addAndSelect = (track: Track) => {
    upsert(track);
    setSelectedId(track.id);
  };

  return (
    <div className="flex min-h-full flex-col lg:h-full">
      <StudioHeader health={studio.health} streamStatus={studio.streamStatus} />
      <main className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[330px_minmax(0,1fr)_380px] lg:grid-rows-[minmax(0,1fr)]">
        <CreatePanel
          api={api}
          presets={studio.presets}
          flags={flags}
          selectedTrack={selected}
          onGenerated={addAndSelect}
          onOpenScore={focusInstruction}
        />
        <SongLibrary
          tracks={tracks}
          loaded={studio.tracksLoaded}
          loadError={studio.loadError}
          selectedId={selectedId}
          playingId={playback.playing ? audibleId : null}
          onSelect={setSelectedId}
          onTogglePlay={togglePlay}
          onBranch={(track) => {
            setSelectedId(track.id);
            focusInstruction();
          }}
          onDelete={async (track) => {
            const error = await studio.removeTrack(track.id);
            return error?.message ?? null;
          }}
        />
        <ScoreWorkspace
          api={api}
          track={selected}
          lineage={lineage}
          flags={flags}
          deckA={playback.a}
          deckB={playback.b}
          instructionRef={instructionRef}
          onSelect={setSelectedId}
          onCompare={compareWith}
          onBranched={addAndSelect}
        />
      </main>
      <div className="sticky bottom-0 z-20">
        <PlayerBar
          api={api}
          player={player}
          state={playback}
          tracks={tracks}
          flags={flags}
          onCompare={compareWith}
        />
      </div>
    </div>
  );
};
