export interface QuitSteps {
  stopWork(): void;
  flushKeys(): Promise<void>;
  keysStopped(): void;
  look(): Promise<void>;
  log(error: unknown): void;
  quit(): void;
}

export function quitOnce(steps: QuitSteps): () => boolean {
  let state: "running" | "ending" | "ready" = "running";
  const end = async (): Promise<void> => {
    try {
      steps.stopWork();
    } catch (e) {
      // Work that can't be stopped never keeps the app from ending.
      steps.log(e);
    }
    try {
      await steps.flushKeys();
      steps.keysStopped();
    } catch (e) {
      // The app still ends; the log says that the keys may not be saved.
      steps.log(e);
    }
    try {
      await steps.look();
    } catch (e) {
      // Nobody knows whether the unpacked copy is unused, so it stays.
      steps.log(e);
    }
    state = "ready";
    steps.quit();
  };
  return () => {
    if (state === "ready") return true;
    if (state === "running") {
      state = "ending";
      void end();
    }
    return false;
  };
}
