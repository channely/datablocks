// The private Site shares browser storage with training projects. Do not run
// saved Javascript, load its packages, or start remote lookups in this build.
export const isSite = import.meta.env.MODE === "sites";
export function supportsBlock(type) {
  return !isSite || !["js", "request", "spreadsheet", "geocode"].includes(type);
}
