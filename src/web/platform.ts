export function isCapacitor(): boolean {
  return typeof window !== "undefined" && "Capacitor" in window;
}

export function isElectron(): boolean {
  return !!(
    window as unknown as { process?: { versions?: { electron?: string } } }
  ).process?.versions?.electron;
}

export function isNative(): boolean {
  return isCapacitor() || isElectron();
}

export function platformName(): string {
  if (isCapacitor()) return "Capacitor";
  if (isElectron()) return "Electron";
  return "Browser";
}
