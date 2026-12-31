import { getCompiledModel } from './config';
import {
  ExecutionError,
  ModelError,
  RestoreError,
  type StateMachineError,
} from './errors';
import type { EventMap, EventNameOf, EventUnion } from './event';
import {
  type AnyFn,
  type CompiledModel,
  type CompiledTransition,
  isDescendantOrSelf,
  lowestCommonAncestor,
  parentStateOf,
  type RegionModel,
  type StateNode,
} from './model';
import {
  activeKey,
  activeStates,
  clearRegions,
  collectRegionStates,
  directRegionUnder,
  type Entries,
  isComplete,
} from './runtime';
import { buildSnapshot, restoreSnapshot } from './snapshot';
import type {
  CommitChanges,
  ContextStage,
  CreateMachineOptions,
  DenyReason,
  FiredTransition,
  LifecycleInfo,
  MachineSnapshot,
  MachineStatus,
  Scheduler,
  SendResult,
  StartResult,
  StateMachine,
  StateMachineDefinition,
  StateMachineInterceptor,
  StateMachineListener,
  TransitionInfo,
  TransitionKind,
} from './types';

const defaultScheduler: Scheduler = {
  setTimeout(fn, ms) {
    const handle = globalThis.setTimeout(fn, ms);
    return () => globalThis.clearTimeout(handle);
  },
};

type QueueItem =
  | { readonly kind: 'event'; readonly event: any }
  | { readonly kind: 'timer'; readonly index: number }
  | { readonly kind: 'start' }
  | { readonly kind: 'stop' };

interface WorkState {
  entries: Entries;
  data: any;
  history: Record<string, readonly string[]>;
}

type Occurrence =
  | { readonly kind: 'stateExited'; readonly state: string }
  | { readonly kind: 'stateEntered'; readonly state: string }
  | { readonly kind: 'transition'; readonly t: FiredTransition };

interface Tx {
  work: WorkState;
  deferred: any[];
  occurrences: Occurrence[];
  fired: FiredTransition[];
  exitedStates: string[];
  enteredStates: string[];
  event: any;
}

class TxAbort {
  constructor(readonly error: ExecutionError) {}
}

function singleSourceOf(tr: CompiledTransition): string | undefined {
  return tr.sources.length === 1 ? tr.sources[0] : undefined;
}

function singleTargetOf(tr: CompiledTransition): string | undefined {
  return typeof tr.to === 'string' ? tr.to : undefined;
}

function diffDataKeys(prev: any, next: any): string[] {
  if (Object.is(prev, next)) return [];
  if (
    typeof prev !== 'object' ||
    prev === null ||
    typeof next !== 'object' ||
    next === null
  ) {
    return [];
  }
  const keys = new Set<string>([
    ...Object.keys(prev as object),
    ...Object.keys(next as object),
  ]);
  const changed: string[] = [];
  for (const key of keys) {
    if (!Object.is((prev as any)[key], (next as any)[key])) changed.push(key);
  }
  return changed;
}

function createMachineInternal(
  model: CompiledModel,
  options: CreateMachineOptions<any, any, any>,
): StateMachine<any, any, any> {
  if (options.snapshot !== undefined && options.data !== undefined) {
    throw new RestoreError(
      'createMachine() cannot receive both snapshot and data',
    );
  }

  let status: MachineStatus;
  let entries: Entries;
  let data: any;
  let history: Record<string, readonly string[]>;
  let deferred: any[];

  let processing = false;
  const queue: QueueItem[] = [];
  const listeners: StateMachineListener<any, any, any>[] = [
    ...(options.listeners ?? []),
  ];
  const interceptors: StateMachineInterceptor<any, any, any>[] = [
    ...(options.interceptors ?? []),
  ];
  const scheduler: Scheduler = options.scheduler ?? defaultScheduler;
  const machineId = options.machineId;
  const timers = new Map<
    number,
    { cancel: () => void; source: string; every: boolean }
  >();

  // -------------------------------------------------------------------------
  // Context helpers
  // -------------------------------------------------------------------------
  interface ContextParams {
    event: any;
    source?: string;
    target?: string;
    transition?: TransitionInfo;
    state?: string;
    stage: ContextStage;
  }

  function eventOf(tx: Tx, tr: CompiledTransition | undefined): any {
    return tr && tr.event !== undefined ? tx.event : undefined;
  }

  function makeGuardContext(tx: Tx, tr: CompiledTransition): any {
    const ctx: any = {
      event: eventOf(tx, tr),
      source: singleSourceOf(tr),
      target: singleTargetOf(tr),
      transition: tr.info,
      state: undefined,
      stage: 'guard',
    };
    Object.defineProperty(ctx, 'data', {
      enumerable: true,
      get: () => tx.work.data,
    });
    return ctx;
  }

  function makeActionContext(
    tx: Tx,
    params: ContextParams,
    extra?: { error?: unknown; failedStage?: ContextStage },
  ): any {
    const ctx: any = {
      event: params.event,
      source: params.source,
      target: params.target,
      transition: params.transition,
      state: params.state,
      stage: params.stage,
      updateData: (next: any) => {
        tx.work.data =
          typeof next === 'function'
            ? (next as (prev: any) => any)(tx.work.data)
            : next;
      },
      setData: (next: any) => {
        tx.work.data = next;
      },
    };
    Object.defineProperty(ctx, 'data', {
      enumerable: true,
      get: () => tx.work.data,
    });
    if (extra) {
      ctx.error = extra.error;
      ctx.failedStage = extra.failedStage;
    }
    return ctx;
  }

  function guardEval(tx: Tx, tr: CompiledTransition): boolean {
    if (!tr.guard) return true;
    try {
      return Boolean(tr.guard(makeGuardContext(tx, tr)));
    } catch (err) {
      throw new TxAbort(
        new ExecutionError({
          code: 'GUARD_ERROR',
          message: `Guard of transition #${tr.index} threw`,
          cause: err,
          event: tx.event,
          transition: tr.info,
          stage: 'guard',
        }),
      );
    }
  }

  function runStageAction(
    tx: Tx,
    fn: AnyFn,
    params: ContextParams,
    errorAction: AnyFn | undefined,
    failedStage: ContextStage,
    tr: CompiledTransition | undefined,
  ): void {
    try {
      fn(makeActionContext(tx, params));
    } catch (err) {
      let secondary: unknown;
      if (errorAction) {
        try {
          errorAction(
            makeActionContext(
              tx,
              { ...params, stage: 'errorAction' },
              { error: err, failedStage },
            ),
          );
        } catch (err2) {
          secondary = err2;
        }
      }
      throw new TxAbort(
        new ExecutionError({
          code: 'ACTION_ERROR',
          message: `${failedStage} action threw`,
          cause: err,
          event: tx.event,
          state: params.state,
          transition: params.transition ?? tr?.info,
          stage: failedStage,
          failedStage,
          secondaryError: secondary,
        }),
      );
    }
  }

  interface ResolvedAction {
    readonly fn: AnyFn;
    readonly tr: CompiledTransition;
  }

  function runTransitionActions(
    tx: Tx,
    actions: readonly ResolvedAction[],
  ): void {
    for (const action of actions) {
      const params: ContextParams = {
        event: eventOf(tx, action.tr),
        source: singleSourceOf(action.tr),
        target: singleTargetOf(action.tr),
        transition: action.tr.info,
        state: undefined,
        stage: 'transition',
      };
      runStageAction(
        tx,
        action.fn,
        params,
        action.tr.errorAction,
        'transition',
        action.tr,
      );
    }
  }

  function runEntryAndDo(
    tx: Tx,
    node: StateNode,
    entryInfo: { tr?: CompiledTransition },
  ): void {
    const tr = entryInfo.tr;
    const base = {
      event: eventOf(tx, tr),
      source: tr ? singleSourceOf(tr) : undefined,
      target: tr ? singleTargetOf(tr) : undefined,
      transition: tr?.info,
      state: node.name,
    };
    for (const fn of node.entryActions) {
      runStageAction(
        tx,
        fn,
        { ...base, stage: 'stateEntry' },
        node.entryError,
        'stateEntry',
        tr,
      );
    }
    for (const fn of node.stateDoActions) {
      runStageAction(
        tx,
        fn,
        { ...base, stage: 'stateDo' },
        node.stateDoError,
        'stateDo',
        tr,
      );
    }
    tx.enteredStates.push(node.name);
    tx.occurrences.push({ kind: 'stateEntered', state: node.name });
  }

  // -------------------------------------------------------------------------
  // Enter helpers
  // -------------------------------------------------------------------------
  function enterRegionInitial(
    tx: Tx,
    region: RegionModel,
    entryInfo: { tr?: CompiledTransition },
  ): void {
    if (tx.work.entries[region.id] !== undefined) return;
    enterChain(tx, [region.initial], entryInfo);
  }

  function enterChain(
    tx: Tx,
    chain: readonly string[],
    entryInfo: { tr?: CompiledTransition },
    lastHandler?: (
      tx: Tx,
      lastState: string,
      entryInfo: { tr?: CompiledTransition },
    ) => void,
  ): void {
    if (chain.length === 0) return;
    const step = (idx: number): void => {
      const state = chain[idx]!;
      const node = model.states.get(state)!;
      tx.work.entries[node.parentRegion.id] = state;
      runEntryAndDo(tx, node, entryInfo);
      if (idx === chain.length - 1) {
        if (lastHandler) {
          lastHandler(tx, state, entryInfo);
          return;
        }
        for (const region of node.regions) {
          enterRegionInitial(tx, region, entryInfo);
        }
        return;
      }
      const next = chain[idx + 1]!;
      for (const region of node.regions) {
        if (model.states.get(next)!.parentRegion.id === region.id)
          step(idx + 1);
        else enterRegionInitial(tx, region, entryInfo);
      }
    };
    step(0);
  }

  function fillMissingRoot(
    tx: Tx,
    entryInfo: { tr?: CompiledTransition },
  ): void {
    const walk = (region: RegionModel): void => {
      const active = tx.work.entries[region.id];
      if (active === undefined) return;
      const node = model.states.get(active)!;
      for (const r of node.regions) {
        if (tx.work.entries[r.id] === undefined) {
          enterRegionInitial(tx, r, entryInfo);
        } else {
          walk(r);
        }
      }
    };
    walk(model.rootRegion);
  }

  function chainBetween(boundary: string | undefined, state: string): string[] {
    const chain: string[] = [];
    let cur: string | undefined = state;
    while (cur !== undefined && cur !== boundary) {
      chain.unshift(cur);
      cur = parentStateOf(model, cur);
    }
    return chain;
  }

  function enterNormalTarget(
    tx: Tx,
    boundary: string | undefined,
    target: string,
    entryInfo: { tr?: CompiledTransition },
  ): void {
    const chain = chainBetween(boundary, target);
    if (chain.length > 0) enterChain(tx, chain, entryInfo);
    fillMissingRoot(tx, entryInfo);
  }

  function parseDeepEntries(
    region: RegionModel,
    list: readonly string[],
  ): Record<string, string> {
    const out: Record<string, string> = {};
    let idx = 0;
    const walk = (r: RegionModel): void => {
      const s = list[idx];
      idx += 1;
      if (s === undefined) return;
      out[r.id] = s;
      const node = model.states.get(s);
      if (!node) return;
      for (const childR of node.regions) walk(childR);
    };
    walk(region);
    return out;
  }

  function applyHistoryInside(
    tx: Tx,
    owner: string,
    historyState: string,
    entryInfo: { tr?: CompiledTransition },
  ): void {
    const hNode = model.states.get(historyState)!;
    const region = hNode.parentRegion;
    clearRegions(tx.work.entries, model, [region]);
    const record = tx.work.history[historyState];
    if (record && record.length > 0) {
      if (hNode.historyKind === 'shallow') {
        enterChain(tx, [record[0]!], entryInfo);
      } else {
        const restored = parseDeepEntries(region, record);
        for (const [regionId, state] of Object.entries(restored)) {
          tx.work.entries[regionId] = state;
        }
        for (const stateName of record) {
          const node = model.states.get(stateName)!;
          // restore entries & run entry/stateDo actions in pre-order
          runEntryAndDo(tx, node, entryInfo);
        }
      }
    } else {
      const def = model.historyDefaults.get(historyState);
      if (def) {
        const params: ContextParams = {
          event: eventOf(tx, def),
          source: singleSourceOf(def),
          target: singleTargetOf(def),
          transition: def.info,
          state: undefined,
          stage: 'transition',
        };
        for (const fn of def.actions) {
          runStageAction(tx, fn, params, def.errorAction, 'transition', def);
        }
        const target = def.targets![0]!;
        const chain = chainBetween(owner, target);
        if (chain.length > 0) enterChain(tx, chain, entryInfo);
      }
    }
  }

  function enterHistoryTarget(
    tx: Tx,
    boundary: string | undefined,
    historyState: string,
    entryInfo: { tr?: CompiledTransition },
  ): void {
    const hNode = model.states.get(historyState)!;
    const owner = hNode.parentRegion.owner!;
    const chain = chainBetween(boundary, owner);
    const apply = (): void => {
      applyHistoryInside(tx, owner, historyState, entryInfo);
    };
    if (chain.length > 0) {
      enterChain(tx, chain, entryInfo, () => apply());
    } else {
      apply();
    }
    fillMissingRoot(tx, entryInfo);
  }

  function resolveForkPlan(
    tx: Tx,
    targets: readonly string[],
  ): { anchor: string; regionTargets: Map<string, string> } {
    const candidates: string[] = [];
    let cur: string | undefined = targets[0]!;
    while (cur !== undefined) {
      candidates.push(cur);
      cur = parentStateOf(model, cur);
    }
    for (const c of candidates) {
      const node = model.states.get(c)!;
      if (!node.orthogonal) continue;
      if (targets.every((t) => t !== c && isDescendantOrSelf(model, t, c))) {
        const map = new Map<string, string>();
        let ok = true;
        for (const t of targets) {
          const regionId = directRegionUnder(model, c, t);
          if (!regionId || map.has(regionId)) {
            ok = false;
            break;
          }
          map.set(regionId, t);
        }
        if (ok) return { anchor: c, regionTargets: map };
      }
    }
    throw new TxAbort(
      new ExecutionError({
        code: 'ACTION_ERROR',
        message: `Fork targets [${targets.join(', ')}] do not map to distinct regions of an orthogonal state`,
        event: tx.event,
      }),
    );
  }

  function enterForkTarget(
    tx: Tx,
    boundary: string | undefined,
    plan: { anchor: string; regionTargets: Map<string, string> },
    entryInfo: { tr?: CompiledTransition },
  ): void {
    const chain = chainBetween(boundary, plan.anchor);
    const apply = (): void => {
      const anchorNode = model.states.get(plan.anchor)!;
      for (const region of anchorNode.regions) {
        const target = plan.regionTargets.get(region.id);
        if (target !== undefined) {
          const chain2 = chainBetween(plan.anchor, target);
          if (chain2.length > 0) enterChain(tx, chain2, entryInfo);
        } else {
          enterRegionInitial(tx, region, entryInfo);
        }
      }
    };
    if (chain.length > 0) {
      enterChain(tx, chain, entryInfo, () => apply());
    } else {
      apply();
    }
    fillMissingRoot(tx, entryInfo);
  }

  // -------------------------------------------------------------------------
  // Exit helpers
  // -------------------------------------------------------------------------
  function collectPostOrder(
    region: RegionModel,
    sourceEntries: Entries,
    out: string[],
  ): void {
    const active = sourceEntries[region.id];
    if (active === undefined) return;
    const node = model.states.get(active)!;
    for (const r of node.regions) collectPostOrder(r, sourceEntries, out);
    out.push(active);
  }

  function exitPhase(
    tx: Tx,
    tr: CompiledTransition | undefined,
    sourceStates: readonly string[],
    boundary: string | undefined,
  ): void {
    const entriesAtStart = { ...tx.work.entries };
    const postOrder: string[] = [];
    collectPostOrder(model.rootRegion, entriesAtStart, postOrder);

    // Subtree roots whose active descendants are exited. Ancestors of the
    // source up to the boundary are included so that exiting a composite or
    // orthogonal ancestor also exits sibling regions.
    const roots = new Set<string>();
    for (const source of sourceStates) {
      let cur: string | undefined = source;
      while (cur !== undefined && cur !== boundary) {
        roots.add(cur);
        cur = parentStateOf(model, cur);
      }
    }
    if (boundary !== undefined && sourceStates.includes(boundary)) {
      roots.add(boundary);
    }
    const isSourceSide = (state: string): boolean => {
      for (const root of roots) {
        if (isDescendantOrSelf(model, state, root)) return true;
      }
      return false;
    };
    const isStrictDescendantOfBoundary = (state: string): boolean =>
      boundary === undefined
        ? true
        : state !== boundary && isDescendantOrSelf(model, state, boundary);

    const ordered = postOrder.filter(
      (s) => isSourceSide(s) && isStrictDescendantOfBoundary(s),
    );
    if (ordered.length === 0) return;

    // record history before any entries are mutated
    for (const s of ordered) {
      const node = model.states.get(s)!;
      for (const region of node.regions) {
        const hName = region.historyState;
        if (!hName) continue;
        const activeChild = entriesAtStart[region.id];
        if (activeChild === undefined) continue;
        const hNode = model.states.get(hName)!;
        const record =
          hNode.historyKind === 'shallow'
            ? [activeChild]
            : collectRegionStates(model, entriesAtStart, region);
        tx.work.history = { ...tx.work.history, [hName]: record };
      }
    }

    for (const s of ordered) {
      const node = model.states.get(s)!;
      tx.exitedStates.push(s);
      const params: ContextParams = {
        event: eventOf(tx, tr),
        source: tr ? singleSourceOf(tr) : undefined,
        target: tr ? singleTargetOf(tr) : undefined,
        transition: tr?.info,
        state: s,
        stage: 'stateExit',
      };
      for (const fn of node.exitActions) {
        runStageAction(tx, fn, params, node.exitError, 'stateExit', tr);
      }
      tx.occurrences.push({ kind: 'stateExited', state: s });
      if (tx.work.entries[node.parentRegion.id] === s) {
        delete tx.work.entries[node.parentRegion.id];
      }
      clearRegions(tx.work.entries, model, node.regions);
    }
  }

  // -------------------------------------------------------------------------
  // Transition execution
  // -------------------------------------------------------------------------
  function regionOfTransition(tr: CompiledTransition): string {
    const source =
      tr.sources.length === 1
        ? tr.sources[0]!
        : (tr.joinAnchor ?? tr.sources[0]!);
    return model.states.get(source)!.parentRegion.id;
  }

  function selectChoiceEdge(tx: Tx, choiceName: string): CompiledTransition {
    const edges = model.choiceEdges.get(choiceName) ?? [];
    for (const edge of edges) {
      if (guardEval(tx, edge)) return edge;
    }
    throw new TxAbort(
      new ExecutionError({
        code: 'ACTION_ERROR',
        message: `Choice state "${choiceName}" has no matching branch`,
        event: tx.event,
      }),
    );
  }

  function executeTransition(tx: Tx, tr: CompiledTransition): void {
    const firedInfo: FiredTransition = {
      transition: tr.info,
      region: regionOfTransition(tr),
    };

    if (tr.kind === 'internal') {
      tx.occurrences.push({ kind: 'transition', t: firedInfo });
      runTransitionActions(
        tx,
        tr.actions.map((fn) => ({ fn, tr })),
      );
      tx.fired.push(firedInfo);
      return;
    }

    const actions: ResolvedAction[] = tr.actions.map((fn) => ({ fn, tr }));
    let target: string | undefined;
    let historyState: string | undefined;
    let forkPlan:
      | { anchor: string; regionTargets: Map<string, string> }
      | undefined;
    let anchorForBoundary: string | undefined;
    const sourceForBoundary: string[] =
      tr.sources.length > 1 ? [tr.joinAnchor!] : [tr.sources[0]!];
    const effectiveKind: TransitionKind = tr.kind;

    if (tr.sources.length > 1) {
      target = tr.targets![0]!;
      anchorForBoundary = target;
    } else {
      let curTarget = tr.targets![0]!;
      for (let hops = 0; hops < 100; hops += 1) {
        const node = model.states.get(curTarget)!;
        if (node.kind === 'choice' || node.kind === 'junction') {
          const edge = selectChoiceEdge(tx, node.name);
          actions.push(...edge.actions.map((fn) => ({ fn, tr: edge })));
          curTarget = edge.targets![0]!;
          continue;
        }
        if (node.kind === 'entryPoint') {
          const cont = model.entryContinuations.get(node.name)!;
          actions.push(...cont.actions.map((fn) => ({ fn, tr: cont })));
          curTarget = cont.targets![0]!;
          continue;
        }
        if (node.kind === 'exitPoint') {
          const cont = model.exitContinuations.get(node.name)!;
          actions.push(...cont.actions.map((fn) => ({ fn, tr: cont })));
          curTarget = cont.targets![0]!;
          continue;
        }
        if (node.kind === 'history') {
          historyState = node.name;
          anchorForBoundary = node.parentRegion.owner!;
          break;
        }
        if (node.kind === 'fork') {
          const edge = model.forkEdges.get(node.name)!;
          const edgeTargets = edge.targets!;
          actions.push(...edge.actions.map((fn) => ({ fn, tr: edge })));
          if (edgeTargets.length === 1) {
            curTarget = edgeTargets[0]!;
            continue;
          }
          forkPlan = resolveForkPlan(tx, edgeTargets);
          anchorForBoundary = forkPlan.anchor;
          break;
        }
        target = curTarget;
        anchorForBoundary = curTarget;
        break;
      }
      if (
        target === undefined &&
        historyState === undefined &&
        forkPlan === undefined
      ) {
        throw new TxAbort(
          new ExecutionError({
            code: 'ACTION_ERROR',
            message: `Transition #${tr.index} could not resolve a target`,
            event: tx.event,
            transition: tr.info,
          }),
        );
      }
    }

    const src = sourceForBoundary[0]!;
    const lca = lowestCommonAncestor(model, src, anchorForBoundary!);
    let boundary: string | undefined;
    if (effectiveKind === 'local') {
      boundary = lca;
    } else if (lca === src || lca === anchorForBoundary) {
      boundary = parentStateOf(model, lca!);
    } else {
      boundary = lca;
    }

    exitPhase(tx, tr, sourceForBoundary, boundary);
    tx.occurrences.push({ kind: 'transition', t: firedInfo });
    runTransitionActions(tx, actions);

    const entryInfo = { tr };
    if (historyState !== undefined) {
      enterHistoryTarget(tx, boundary, historyState, entryInfo);
    } else if (forkPlan !== undefined) {
      enterForkTarget(tx, boundary, forkPlan, entryInfo);
    } else {
      enterNormalTarget(tx, boundary, target!, entryInfo);
    }
    fillMissingRoot(tx, entryInfo);
    tx.fired.push(firedInfo);
  }

  // -------------------------------------------------------------------------
  // Selection
  // -------------------------------------------------------------------------
  function hasDeferBelow(
    node: StateNode,
    currentEntries: Entries,
    eventType: string,
  ): boolean {
    for (const region of node.regions) {
      const active = currentEntries[region.id];
      if (active === undefined) continue;
      const child = model.states.get(active)!;
      if (child.defer.has(eventType)) return true;
      if (hasDeferBelow(child, currentEntries, eventType)) return true;
    }
    return false;
  }

  function selectEvent(
    tx: Tx,
    eventType: string,
  ): { fired: CompiledTransition[]; guardRejected: boolean; defers: boolean } {
    let guardRejected = false;
    const policy = model.conflictPolicy;

    const tryOwn = (stateName: string): CompiledTransition | undefined => {
      const list = model.transitionsBySource.get(stateName) ?? [];
      for (const tr of list) {
        if (tr.event !== eventType) continue;
        if (guardEval(tx, tr)) return tr;
        guardRejected = true;
      }
      return undefined;
    };

    const visitRegion = (
      region: RegionModel,
    ): { fired: CompiledTransition[]; defers: boolean } => {
      const active = tx.work.entries[region.id];
      if (active === undefined) return { fired: [], defers: false };
      const node = model.states.get(active)!;
      const ownDefers = node.defer.has(eventType);

      if (policy === 'PARENT') {
        const childDefers = hasDeferBelow(node, tx.work.entries, eventType);
        if (!childDefers) {
          const own = tryOwn(active);
          if (own) return { fired: [own], defers: false };
        }
        const fired: CompiledTransition[] = [];
        let defers = ownDefers || childDefers;
        for (const r of node.regions) {
          const res = visitRegion(r);
          fired.push(...res.fired);
          defers = defers || res.defers;
        }
        return { fired, defers };
      }

      const fired: CompiledTransition[] = [];
      let childDefers = false;
      for (const r of node.regions) {
        const res = visitRegion(r);
        fired.push(...res.fired);
        childDefers = childDefers || res.defers;
      }
      if (fired.length > 0) {
        return { fired, defers: ownDefers || childDefers };
      }
      if (!childDefers) {
        const own = tryOwn(active);
        if (own) return { fired: [own], defers: ownDefers };
      }
      return { fired: [], defers: ownDefers || childDefers };
    };

    const result = visitRegion(model.rootRegion);
    return { ...result, guardRejected };
  }

  function selectTriggerless(tx: Tx): CompiledTransition | undefined {
    const active = new Set(activeStates(model, tx.work.entries));
    const candidates: CompiledTransition[] = [];
    for (const tr of model.triggerlessTransitions) {
      if (tr.sources.length > 1) {
        if (!tr.sources.every((s) => active.has(s))) continue;
      } else if (!active.has(tr.sources[0]!)) {
        continue;
      }
      candidates.push(tr);
    }
    const depthOf = (tr: CompiledTransition): number => {
      if (tr.sources.length > 1 && tr.joinAnchor) {
        return model.states.get(tr.joinAnchor)?.depth ?? 0;
      }
      return model.states.get(tr.sources[0]!)?.depth ?? 0;
    };
    candidates.sort((a, b) => {
      const da = depthOf(a);
      const db = depthOf(b);
      if (da !== db) {
        return model.conflictPolicy === 'CHILD' ? db - da : da - db;
      }
      return a.index - b.index;
    });
    for (const tr of candidates) {
      if (guardEval(tx, tr)) return tr;
    }
    return undefined;
  }

  function runTriggerlessLoop(tx: Tx): void {
    const visited: Array<{ key: string; data: any }> = [
      { key: activeKey(model, tx.work.entries), data: tx.work.data },
    ];
    let steps = 0;
    for (;;) {
      const tr = selectTriggerless(tx);
      if (!tr) break;
      executeTransition(tx, tr);
      steps += 1;
      const key = activeKey(model, tx.work.entries);
      const dataRef = tx.work.data;
      if (visited.some((v) => v.key === key && v.data === dataRef)) {
        throw new TxAbort(
          new ExecutionError({
            code: 'TRIGGERLESS_LOOP',
            message: 'Triggerless transition chain does not make progress',
            event: tx.event,
          }),
        );
      }
      if (steps > 10_000) {
        throw new TxAbort(
          new ExecutionError({
            code: 'TRIGGERLESS_LOOP',
            message: 'Triggerless transition chain exceeded safety limit',
            event: tx.event,
          }),
        );
      }
      visited.push({ key, data: dataRef });
    }
  }

  // -------------------------------------------------------------------------
  // Listeners / errors
  // -------------------------------------------------------------------------
  function emitToListeners(
    fn: (listener: StateMachineListener<any, any, any>) => void,
    errorPass = false,
  ): void {
    for (const listener of [...listeners]) {
      try {
        fn(listener);
      } catch (err) {
        if (errorPass) continue;
        const listenerError = new ExecutionError({
          code: 'LISTENER_ERROR',
          message: 'Listener callback threw',
          cause: err,
        });
        notifyError(listenerError, false);
      }
    }
  }

  function notifyError(
    error: StateMachineError,
    callInterceptorOnError = true,
  ): void {
    if (callInterceptorOnError) {
      for (const ic of [...interceptors]) {
        try {
          ic.onError?.(error);
        } catch {
          /* interceptor errors are isolated */
        }
      }
    }
    emitToListeners((l) => l.stateMachineError?.(error), true);
  }

  // -------------------------------------------------------------------------
  // Timers
  // -------------------------------------------------------------------------
  function armTimer(tr: CompiledTransition): void {
    const timer = tr.timer;
    if (!timer) return;
    const source = tr.sources[0]!;
    const every = 'every' in timer;
    const delay = every ? timer.every : timer.once;
    let cancelled = false;
    const cancel = scheduler.setTimeout(() => {
      if (cancelled) return;
      handleTimerFired(tr.index);
    }, delay);
    timers.set(tr.index, {
      cancel: () => {
        cancelled = true;
        cancel();
      },
      source,
      every,
    });
  }

  function cancelAllTimers(): void {
    for (const handle of timers.values()) handle.cancel();
    timers.clear();
  }

  function armAllActiveTimers(): void {
    const active = new Set(activeStates(model, entries));
    for (const tr of model.timerTransitions) {
      if (active.has(tr.sources[0]!) && !timers.has(tr.index)) armTimer(tr);
    }
  }

  function reconcileTimers(
    exited: readonly string[],
    entered: readonly string[],
    nextStatus: MachineStatus,
  ): void {
    if (nextStatus !== 'running') {
      cancelAllTimers();
      return;
    }
    const exitedSet = new Set(exited);
    for (const [index, handle] of [...timers]) {
      if (exitedSet.has(handle.source)) {
        handle.cancel();
        timers.delete(index);
      }
    }
    const enteredSet = new Set(entered);
    for (const tr of model.timerTransitions) {
      const source = tr.sources[0]!;
      if (enteredSet.has(source) && !timers.has(tr.index)) {
        armTimer(tr);
      }
    }
  }

  function rearmPeriodicTimer(index: number): void {
    const tr = model.transitions[index];
    if (!tr?.timer || !('every' in tr.timer)) return;
    if (status !== 'running') return;
    if (timers.has(index)) return;
    const source = tr.sources[0]!;
    if (!activeStates(model, entries).includes(source)) return;
    armTimer(tr);
  }

  function handleTimerItem(index: number): void {
    if (status !== 'running') return;
    const tr = model.transitions[index];
    if (!tr || !tr.timer) return;
    const source = tr.sources[0]!;
    if (!activeStates(model, entries).includes(source)) return;
    const tx = newTx(undefined);
    try {
      if (guardEval(tx, tr)) {
        executeTransition(tx, tr);
        runTriggerlessLoop(tx);
        finalizeCommit(tx, false);
      }
    } catch (err) {
      handleTxError(err, tx, undefined);
    }
    rearmPeriodicTimer(index);
  }

  function handleTimerFired(index: number): void {
    const handle = timers.get(index);
    if (!handle) return;
    timers.delete(index);
    if (status !== 'running') return;
    if (processing) {
      queue.push({ kind: 'timer', index });
      return;
    }
    withTopLevel(() => {
      handleTimerItem(index);
    });
  }

  // -------------------------------------------------------------------------
  // Tx + commit
  // -------------------------------------------------------------------------
  function newTx(event: any): Tx {
    return {
      work: {
        entries: { ...entries },
        data,
        history: { ...history },
      },
      deferred: [...deferred],
      occurrences: [],
      fired: [],
      exitedStates: [],
      enteredStates: [],
      event,
    };
  }

  function handleTxError(err: unknown, tx: Tx, event?: any): SendResult {
    let error: ExecutionError;
    if (err instanceof TxAbort) {
      error = err.error;
    } else if (err instanceof ExecutionError) {
      error = err;
    } else {
      error = new ExecutionError({
        code: 'ACTION_ERROR',
        message: 'Unexpected execution error',
        cause: err,
        event,
      });
    }
    void tx;
    notifyError(error);
    return { status: 'error', error };
  }

  function finalizeCommit(tx: Tx, started: boolean): void {
    const prevStates = activeStates(model, entries);
    const prevData = data;
    const prevStatus = status;
    const prevSnapshot = buildSnapshot(
      model,
      prevStatus,
      entries,
      data,
      history,
      deferred,
    );
    const completing = isComplete(model, tx.work.entries);
    const nextStatus: MachineStatus = completing ? 'completed' : 'running';
    const nextStates = activeStates(model, tx.work.entries);
    const nextSnapshot = buildSnapshot(
      model,
      nextStatus,
      tx.work.entries,
      tx.work.data,
      tx.work.history,
      tx.deferred,
    );
    const dataChangedKeys = diffDataKeys(prevData, tx.work.data);
    const changes: CommitChanges<any> = {
      event: tx.event,
      transitions: [...tx.fired],
      exited: [...tx.exitedStates],
      entered: [...tx.enteredStates],
      dataChanged: dataChangedKeys.length > 0,
    };

    for (const ic of [...interceptors]) {
      if (!ic.beforeCommit) continue;
      try {
        ic.beforeCommit(nextSnapshot as any, changes);
      } catch (err) {
        let secondary: unknown;
        for (const ft of tx.fired) {
          const tr = model.transitions[ft.transition.index];
          if (tr?.errorAction) {
            try {
              tr.errorAction(
                makeActionContext(
                  tx,
                  {
                    event: eventOf(tx, tr),
                    source: singleSourceOf(tr),
                    target: singleTargetOf(tr),
                    transition: tr.info,
                    state: undefined,
                    stage: 'errorAction',
                  },
                  { error: err, failedStage: 'transition' },
                ),
              );
            } catch (err2) {
              secondary = err2;
            }
          }
        }
        throw new TxAbort(
          new ExecutionError({
            code: 'INTERCEPTOR_ERROR',
            message: 'beforeCommit interceptor threw',
            cause: err,
            event: tx.event,
            stage: 'transition',
            secondaryError: secondary,
          }),
        );
      }
    }

    entries = tx.work.entries;
    data = tx.work.data;
    history = tx.work.history;
    deferred = tx.deferred;
    status = nextStatus;

    for (const ic of [...interceptors]) {
      if (!ic.afterCommit) continue;
      try {
        ic.afterCommit(prevSnapshot as any, nextSnapshot as any);
      } catch (err) {
        notifyError(
          new ExecutionError({
            code: 'INTERCEPTOR_ERROR',
            message: 'afterCommit interceptor threw',
            cause: err,
            event: tx.event,
          }),
          false,
        );
      }
    }

    reconcileTimers(tx.exitedStates, tx.enteredStates, nextStatus);

    const lifecycleInfo: LifecycleInfo<any> = {
      ...(machineId !== undefined ? { machineId } : {}),
      status: completing ? 'completed' : 'running',
      state: nextStates,
    };

    if (started) {
      emitToListeners((l) => l.stateMachineStarted?.(lifecycleInfo));
    }
    for (const occ of tx.occurrences) {
      if (occ.kind === 'stateExited') {
        emitToListeners((l) => l.stateExited?.(occ.state));
      } else if (occ.kind === 'stateEntered') {
        emitToListeners((l) => l.stateEntered?.(occ.state));
      } else {
        emitToListeners((l) => l.transition?.(occ.t));
      }
    }
    emitToListeners((l) => l.stateChanged?.(prevStates, nextStates));
    for (const key of dataChangedKeys) {
      emitToListeners((l) =>
        l.extendedStateChanged?.(key as any, (tx.work.data as any)?.[key]),
      );
    }
    if (completing) {
      emitToListeners((l) =>
        l.stateMachineStopped?.({ ...lifecycleInfo, status: 'completed' }),
      );
    }
  }

  // -------------------------------------------------------------------------
  // Event processing
  // -------------------------------------------------------------------------
  function processEventNow(
    event: any,
    options?: { readonly fromDeferred?: boolean },
  ): SendResult {
    const fromDeferred = options?.fromDeferred === true;
    let ev = event;
    if (!fromDeferred) {
      for (const ic of [...interceptors]) {
        if (!ic.preEvent) continue;
        let out: any;
        try {
          out = ic.preEvent(ev);
        } catch (err) {
          const error = new ExecutionError({
            code: 'INTERCEPTOR_ERROR',
            message: 'preEvent interceptor threw',
            cause: err,
            event: ev,
          });
          notifyError(error);
          return { status: 'error', error };
        }
        if (out === undefined) {
          emitToListeners((l) => l.eventNotAccepted?.(ev, 'intercepted'));
          return { status: 'denied', reason: 'intercepted' };
        }
        ev = out;
      }
    }

    const tx = newTx(ev);
    try {
      const { fired, guardRejected, defers } = selectEvent(tx, ev?.type);
      if (fired.length === 0) {
        if (defers) {
          if (fromDeferred) return { status: 'deferred' };
          const prevSnapshot = buildSnapshot(
            model,
            status,
            entries,
            data,
            history,
            deferred,
          );
          const nextDeferred = [...deferred, ev];
          const nextSnapshot = buildSnapshot(
            model,
            status,
            entries,
            data,
            history,
            nextDeferred,
          );
          const changes: CommitChanges<any> = {
            event: ev,
            transitions: [],
            exited: [],
            entered: [],
            dataChanged: false,
          };
          for (const ic of [...interceptors]) {
            if (!ic.beforeCommit) continue;
            try {
              ic.beforeCommit(nextSnapshot as any, changes);
            } catch (err) {
              const error = new ExecutionError({
                code: 'INTERCEPTOR_ERROR',
                message: 'beforeCommit interceptor threw',
                cause: err,
                event: ev,
                stage: 'transition',
              });
              notifyError(error);
              return { status: 'error', error };
            }
          }
          deferred = nextDeferred;
          for (const ic of [...interceptors]) {
            if (!ic.afterCommit) continue;
            try {
              ic.afterCommit(prevSnapshot as any, nextSnapshot as any);
            } catch (err) {
              notifyError(
                new ExecutionError({
                  code: 'INTERCEPTOR_ERROR',
                  message: 'afterCommit interceptor threw',
                  cause: err,
                  event: ev,
                }),
                false,
              );
            }
          }
          return { status: 'deferred' };
        }
        const reason: DenyReason = guardRejected
          ? 'guardRejected'
          : 'noTransition';
        emitToListeners((l) => l.eventNotAccepted?.(ev, reason));
        return { status: 'denied', reason };
      }
      for (const tr of fired) executeTransition(tx, tr);
      runTriggerlessLoop(tx);
      finalizeCommit(tx, false);
      return {
        status: 'accepted',
        transitions: tx.fired as FiredTransition<any, any>[],
      };
    } catch (err) {
      return handleTxError(err, tx, ev);
    }
  }

  function releaseOneDeferred(): boolean {
    if (deferred.length === 0) return false;
    const snapshotDeferred = deferred;
    for (let i = 0; i < snapshotDeferred.length; i += 1) {
      const ev = snapshotDeferred[i];
      const remaining = [
        ...snapshotDeferred.slice(0, i),
        ...snapshotDeferred.slice(i + 1),
      ];
      deferred = remaining;
      const result = processEventNow(ev, { fromDeferred: true });
      if (result.status === 'deferred') {
        deferred = snapshotDeferred;
        continue;
      }
      return true;
    }
    return false;
  }

  function drainQueues(): void {
    for (;;) {
      if (status === 'running' && releaseOneDeferred()) continue;
      if (queue.length === 0) break;
      const item = queue.shift()!;
      if (item.kind === 'start') {
        startInternal();
        continue;
      }
      if (item.kind === 'stop') {
        stopInternal();
        continue;
      }
      if (status !== 'running') continue;
      if (item.kind === 'event') processEventNow(item.event);
      else handleTimerItem(item.index);
    }
  }

  function withTopLevel<T>(fn: () => T): T {
    processing = true;
    try {
      const result = fn();
      drainQueues();
      return result;
    } finally {
      processing = false;
    }
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------
  function startInternal(): StartResult {
    if (status === 'running') return { status: 'started' };
    const tx = newTx(undefined);
    tx.work.entries = {};
    tx.work.history = {};
    tx.deferred = [];
    try {
      enterChain(tx, [model.rootRegion.initial], { tr: undefined });
      fillMissingRoot(tx, { tr: undefined });
      runTriggerlessLoop(tx);
      finalizeCommit(tx, true);
      return { status: 'started' };
    } catch (err) {
      const res = handleTxError(err, tx, undefined);
      return res.status === 'error'
        ? { status: 'error', error: res.error }
        : { status: 'started' };
    }
  }

  function stopInternal(): void {
    if (status !== 'running') return;
    cancelAllTimers();
    queue.length = 0;
    const info: LifecycleInfo<any> = {
      ...(machineId !== undefined ? { machineId } : {}),
      status: 'stopped',
      state: activeStates(model, entries),
    };
    status = 'stopped';
    deferred = [];
    history = {};
    emitToListeners((l) => l.stateMachineStopped?.(info));
  }

  function start(): StartResult {
    if (processing) {
      queue.push({ kind: 'start' });
      return { status: 'started' };
    }
    return withTopLevel(() => startInternal());
  }

  function stop(): void {
    if (processing) {
      queue.push({ kind: 'stop' });
      return;
    }
    withTopLevel(() => stopInternal());
  }

  function sendEvent(event: any): SendResult {
    if (status !== 'running') return { status: 'notRunning' };
    if (processing) {
      queue.push({ kind: 'event', event });
      return { status: 'queued' };
    }
    return withTopLevel(() => processEventNow(event));
  }

  function subscribe(
    listener: StateMachineListener<any, any, any>,
  ): () => void {
    listeners.push(listener);
    return () => {
      const idx = listeners.indexOf(listener);
      if (idx >= 0) listeners.splice(idx, 1);
    };
  }

  function snapshot(): MachineSnapshot<any, any, any> {
    return buildSnapshot(model, status, entries, data, history, deferred);
  }

  // -------------------------------------------------------------------------
  // Initial state / restore
  // -------------------------------------------------------------------------
  if (options.snapshot !== undefined) {
    const restored = restoreSnapshot(model, options.snapshot);
    status = restored.status;
    entries = restored.entries;
    data = restored.data;
    history = restored.history;
    deferred = restored.deferred;
    if (status === 'running') armAllActiveTimers();
  } else {
    status = 'idle';
    entries = {};
    data = options.data !== undefined ? options.data : {};
    history = {};
    deferred = [];
  }

  const machine: StateMachine<any, any, any> = {
    get status() {
      return status;
    },
    get state() {
      return activeStates(model, entries);
    },
    get data() {
      return data;
    },
    matches(state: string) {
      return activeStates(model, entries).includes(state);
    },
    snapshot,
    subscribe,
    start,
    stop,
    sendEvent,
  };

  if (options.snapshot === undefined && model.autoStartup) {
    const result = start();
    if (result.status === 'error') throw result.error;
  }

  return machine;
}

export function createMachine<
  S extends string,
  D extends object,
  E extends EventMap,
>(
  def: StateMachineDefinition<S, D, E>,
  ...args: {} extends D
    ? [options?: CreateMachineOptions<NoInfer<S>, NoInfer<D>, NoInfer<E>>]
    : [options: CreateMachineOptions<NoInfer<S>, NoInfer<D>, NoInfer<E>>]
): StateMachine<S, D, E> {
  const model = getCompiledModel(def);
  if (!model) {
    throw new ModelError([
      {
        code: 'invalid-definition',
        message:
          'createMachine() requires a definition returned by defineMachine()',
      },
    ]);
  }
  const options =
    (args[0] as CreateMachineOptions<any, any, any> | undefined) ?? {};
  return createMachineInternal(model, options) as StateMachine<S, D, E>;
}

export type { EventNameOf, EventUnion };
