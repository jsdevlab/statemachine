import { RestoreError } from './errors';
import type { CompiledModel, RegionModel, StateKind } from './model';
import { activeStates, type Entries, isComplete } from './runtime';
import type { MachineSnapshot, MachineStatus } from './types';

const VALID_STATUSES: ReadonlySet<string> = new Set([
  'idle',
  'running',
  'stopped',
  'completed',
]);

const TRANSIENT_KINDS: ReadonlySet<StateKind> = new Set([
  'history',
  'choice',
  'junction',
  'fork',
  'entryPoint',
  'exitPoint',
]);

export interface RestoredSnapshot {
  readonly status: MachineStatus;
  readonly entries: Entries;
  readonly data: any;
  readonly history: Record<string, readonly string[]>;
  readonly deferred: any[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function buildSnapshot(
  model: CompiledModel,
  status: MachineStatus,
  entries: Entries,
  data: any,
  history: Record<string, readonly string[]>,
  deferred: readonly unknown[],
): MachineSnapshot<any, any, any> {
  const historyOut: Record<string, readonly string[]> = {};
  for (const key of Object.keys(history)) {
    historyOut[key] = [...(history[key] ?? [])];
  }
  const snap: {
    definitionId?: string;
    status: MachineStatus;
    states: readonly string[];
    data: any;
    history: Record<string, readonly string[]>;
    deferred: readonly unknown[];
  } = {
    status,
    states: activeStates(model, entries),
    data,
    history: historyOut,
    deferred: [...deferred],
  };
  if (model.id !== undefined) snap.definitionId = model.id;
  return snap as MachineSnapshot<any, any, any>;
}

function parseRegion(
  model: CompiledModel,
  region: RegionModel,
  list: readonly string[],
  cursor: { value: number },
  entries: Entries,
): void {
  if (cursor.value >= list.length) {
    throw new RestoreError(
      `Snapshot is missing an active state for region "${region.id}"`,
    );
  }
  const state = list[cursor.value]!;
  cursor.value += 1;
  if (!region.states.includes(state)) {
    throw new RestoreError(
      `State "${state}" is not a valid active state for region "${region.id}"`,
    );
  }
  const node = model.states.get(state)!;
  if (TRANSIENT_KINDS.has(node.kind)) {
    throw new RestoreError(
      `Pseudo state "${state}" cannot be active in a snapshot`,
    );
  }
  entries[region.id] = state;
  for (const child of node.regions) {
    parseRegion(model, child, list, cursor, entries);
  }
}

function parseActiveList(
  model: CompiledModel,
  region: RegionModel,
  list: readonly string[],
): Entries {
  const entries: Entries = {};
  const cursor = { value: 0 };
  parseRegion(model, region, list, cursor, entries);
  if (cursor.value !== list.length) {
    throw new RestoreError(
      'Snapshot contains unexpected trailing active states',
    );
  }
  return entries;
}

export function restoreSnapshot(
  model: CompiledModel,
  snapshot: unknown,
): RestoredSnapshot {
  if (!isRecord(snapshot)) {
    throw new RestoreError('Snapshot must be an object');
  }
  if (model.id !== undefined && snapshot.definitionId !== model.id) {
    throw new RestoreError(
      `Snapshot definitionId ${JSON.stringify(snapshot.definitionId)} does not match definition "${model.id}"`,
    );
  }
  const status = snapshot.status;
  if (typeof status !== 'string' || !VALID_STATUSES.has(status)) {
    throw new RestoreError(
      `Snapshot has invalid status ${JSON.stringify(status)}`,
    );
  }
  if (
    !Array.isArray(snapshot.states) ||
    !snapshot.states.every((s) => typeof s === 'string')
  ) {
    throw new RestoreError('Snapshot states must be an array of state names');
  }
  const stateList = snapshot.states as string[];
  if (!('data' in snapshot)) {
    throw new RestoreError('Snapshot is missing data');
  }
  if (!isRecord(snapshot.history)) {
    throw new RestoreError('Snapshot history must be an object');
  }
  if (!Array.isArray(snapshot.deferred)) {
    throw new RestoreError('Snapshot deferred must be an array');
  }

  const history: Record<string, readonly string[]> = {};
  for (const [key, value] of Object.entries(snapshot.history)) {
    const node = model.states.get(key);
    if (!node || node.kind !== 'history') {
      throw new RestoreError(
        `Snapshot history key "${key}" is not a history state`,
      );
    }
    if (!Array.isArray(value) || !value.every((s) => typeof s === 'string')) {
      throw new RestoreError(
        `Snapshot history entry "${key}" must be an array of state names`,
      );
    }
    const list = value as string[];
    if (node.historyKind === 'shallow') {
      if (list.length !== 1) {
        throw new RestoreError(
          `Shallow history "${key}" must record exactly one child state`,
        );
      }
      const child = list[0]!;
      if (!node.parentRegion.states.includes(child)) {
        throw new RestoreError(
          `Shallow history "${key}" records invalid child state "${child}"`,
        );
      }
      const childNode = model.states.get(child)!;
      if (TRANSIENT_KINDS.has(childNode.kind)) {
        throw new RestoreError(
          `Shallow history "${key}" cannot record pseudo state "${child}"`,
        );
      }
    } else {
      parseActiveList(model, node.parentRegion, list);
    }
    history[key] = [...list];
  }

  const deferred: unknown[] = [];
  for (const item of snapshot.deferred) {
    if (!isRecord(item) || typeof item.type !== 'string') {
      throw new RestoreError(
        'Snapshot deferred events must be event objects with a type',
      );
    }
    if (!model.eventNames.has(item.type)) {
      throw new RestoreError(
        `Snapshot deferred event references unknown event "${item.type}"`,
      );
    }
    deferred.push(item);
  }

  let entries: Entries = {};
  if (status === 'idle') {
    if (stateList.length !== 0) {
      throw new RestoreError('Idle snapshot must not have active states');
    }
  } else if (status === 'running') {
    if (stateList.length === 0) {
      throw new RestoreError('Running snapshot must have active states');
    }
    entries = parseActiveList(model, model.rootRegion, stateList);
  } else if (stateList.length > 0) {
    entries = parseActiveList(model, model.rootRegion, stateList);
  }

  if (status === 'running' && isComplete(model, entries)) {
    throw new RestoreError(
      'Running snapshot has a completed active configuration',
    );
  }
  if (status === 'completed' && !isComplete(model, entries)) {
    throw new RestoreError(
      'Completed snapshot must have a completed active configuration',
    );
  }

  return {
    status: status as MachineStatus,
    entries,
    data: snapshot.data,
    history,
    deferred,
  };
}
