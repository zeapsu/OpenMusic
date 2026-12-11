import { useEffect, useState, useSyncExternalStore } from "react";
import { AudioPlayer, type PlayerState } from "../lib/player";

export const usePlayer = (): { readonly player: AudioPlayer; readonly state: PlayerState } => {
  const [player] = useState(() => new AudioPlayer());
  useEffect(() => {
    player.attach();
    return () => player.dispose();
  }, [player]);
  return { player, state: useSyncExternalStore(player.subscribe, player.getSnapshot) };
};
