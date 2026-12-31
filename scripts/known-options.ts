export function onlyKnown(args: readonly string[], known: readonly string[]): void {
  const odd = args.find((arg) => arg.startsWith("-") && !known.includes(arg));
  if (!odd) return;
  console.error(`${odd} isn't an option here. There are ${known.join(", ")}.`);
  process.exit(2);
}
