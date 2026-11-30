// Manual shortcuts only. These values are never used to fill missing model metadata.
const CONTEXT_WINDOWS = [32_768, 65_536, 128_000, 200_000, 262_144, 1_000_000] as const;

export function contextWindowSteps(current?: number, maxOutput = 0) {
  const usable = CONTEXT_WINDOWS.filter((value) => value >= maxOutput);
  return {
    left: current === undefined ? usable.at(-1) : usable.filter((value) => value < current).at(-1),
    right: current === undefined ? usable[0] : usable.find((value) => value > current),
  };
}
