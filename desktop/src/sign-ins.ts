export const SIGN_IN_CHANGED = "this app's sign-in changed meanwhile: try again";

export interface SignInTurn {
  over(): boolean;
  check(): void;
}

export interface SignIns {
  now(): SignInTurn;
  end(): void;
}

export function signIns(account: () => string = () => ""): SignIns {
  const begin = () => {
    const mine = account();
    let ended = false;
    const over = () => (ended ||= account() !== mine);
    return {
      over,
      check() {
        if (over()) throw new Error(SIGN_IN_CHANGED);
      },
      end: () => void (ended = true),
    };
  };
  let current: ReturnType<typeof begin> | null = null;
  return {
    now() {
      if (current?.over() !== false) current = begin();
      return current;
    },
    end() {
      current?.end();
      current = null;
    },
  };
}
