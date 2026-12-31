import type { CompiledModel, RegionModel } from './model';

export type Entries = Record<string, string>;

/** Active states in parent -> child, region declaration order. */
export function activeStates(model: CompiledModel, entries: Entries): string[] {
  const out: string[] = [];
  const walk = (region: RegionModel): void => {
    const s = entries[region.id];
    if (s === undefined) return;
    out.push(s);
    const node = model.states.get(s);
    if (!node) return;
    for (const r of node.regions) walk(r);
  };
  walk(model.rootRegion);
  return out;
}

export function activeKey(model: CompiledModel, entries: Entries): string {
  return activeStates(model, entries).join('\u0000');
}

/** Active states inside a region subtree (including the region's active child). */
export function collectRegionStates(
  model: CompiledModel,
  entries: Entries,
  region: RegionModel,
): string[] {
  const out: string[] = [];
  const walk = (r: RegionModel): void => {
    const s = entries[r.id];
    if (s === undefined) return;
    out.push(s);
    const node = model.states.get(s);
    if (!node) return;
    for (const child of node.regions) walk(child);
  };
  walk(region);
  return out;
}

export function isComplete(model: CompiledModel, entries: Entries): boolean {
  const top = entries[model.rootRegion.id];
  if (top === undefined) return false;
  const node = model.states.get(top);
  if (!node) return false;
  if (node.kind === 'end') return true;
  if (node.orthogonal) {
    return node.regions.every((r) => {
      const active = entries[r.id];
      return active !== undefined && model.states.get(active)?.kind === 'end';
    });
  }
  return false;
}

export function clearRegions(
  entries: Entries,
  model: CompiledModel,
  regions: readonly RegionModel[],
): void {
  for (const region of regions) {
    const active = entries[region.id];
    if (active !== undefined) {
      const node = model.states.get(active);
      if (node) clearRegions(entries, model, node.regions);
      delete entries[region.id];
    }
  }
}

/** Region of `state` that is a direct child region of `owner`. */
export function directRegionUnder(
  model: CompiledModel,
  owner: string,
  state: string,
): string | undefined {
  let cur: string | undefined = state;
  let prev: string | undefined;
  while (cur !== undefined) {
    if (cur === owner)
      return prev ? model.states.get(prev)?.parentRegion.id : undefined;
    prev = cur;
    cur = model.states.get(cur)?.parentRegion.owner;
  }
  void model;
  return undefined;
}
