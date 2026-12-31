export const knob = (name: string, fallback: number): number => {
  const raw = process.env[name] ?? "";
  return /^[1-9]\d*$/.test(raw) ? Number(raw) : fallback;
};
