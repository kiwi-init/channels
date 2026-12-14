function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, d[i - 2]![j - 2]! + 1);
      d[i]![j] = best;
    }
  return d[a.length]![b.length]!;
}

export function nearest(word: string, words: Iterable<string>): string | undefined {
  const most = word.length <= 4 ? 1 : 2;
  let found: string | undefined;
  let least = most + 1;
  let tied = false;
  for (const w of words) {
    const d = distance(word.toLowerCase(), w);
    if (d < least) [found, least, tied] = [w, d, false];
    else if (d === least) tied = true;
  }
  return tied ? undefined : found;
}
