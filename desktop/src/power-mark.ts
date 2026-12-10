const HOT = new Set(["serious", "critical"]);

export const powerOf = (thermal: string): "low" | "full" => (HOT.has(thermal) ? "low" : "full");

export const powerScript = (thermal: string): string => `document.documentElement.dataset.power = ${JSON.stringify(powerOf(thermal))}`;
