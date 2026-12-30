export const WINDOW_SIZE = { width: 1200, height: 800, minHeight: 480 } as const;

export const TRAFFIC_LIGHTS = { x: 19, y: 20 } as const;

export const windowBackground = (dark: boolean): string => (dark ? "#131313" : "#ffffff");
