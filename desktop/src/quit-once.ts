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

export async function endAfterFailure(steps: { say(): void; end(): Promise<void>; log(error: unknown): void; exit(): void }): Promise<void> {
  try {
    steps.say();
  } catch (e) {
    // The app still ends when the message can't be shown; the log has the error itself.
    steps.log(e);
  }
  try {
    await steps.end();
  } catch (e) {
    // Whatever was still being opened has ended with an error, so nothing is left to wait for.
    steps.log(e);
  }
  steps.exit();
}
