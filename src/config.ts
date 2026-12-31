import { compileMachine } from './compile';
import type { DataToken, EventMap, EventToken } from './event';
import {
  type AnyFn,
  type CompiledModel,
  DRAFT_STATE,
  type DraftState,
} from './model';
import type {
  AfterFromBuilder,
  AnyDraft,
  EventStart,
  MachineConfigInput,
  SetupResult,
  StateMachineDefinition,
  StateNamesOf,
  TimerSpec,
  TriggerStart,
} from './types';

const MODELS = new WeakMap<object, CompiledModel>();

export function getCompiledModel(def: object): CompiledModel | undefined {
  return MODELS.get(def);
}

function toActionArray(spec: unknown): AnyFn[] {
  if (Array.isArray(spec)) return [...(spec as AnyFn[])];
  if (typeof spec === 'function') return [spec as AnyFn];
  return [spec as AnyFn];
}

function makeAfterFrom(state: DraftState): unknown {
  return Object.freeze({
    kind: state.kind,
    from: state.from,
    to: (to: unknown) => makeComplete({ ...state, to: to as DraftState['to'] }),
    internal: () => makeInternal({ ...state, kind: 'internal', to: undefined }),
    local: () => makeAfterFrom({ ...state, kind: 'local' }),
    [DRAFT_STATE]: state,
  });
}

function makeComplete(state: DraftState): unknown {
  return Object.freeze({
    kind: state.kind,
    from: state.from,
    to: state.to,
    event: state.event,
    timer: state.timer,
    guard: (fn: AnyFn) => makeComplete({ ...state, guard: fn }),
    action: (spec: unknown) =>
      makeComplete({
        ...state,
        actions: [...state.actions, ...toActionArray(spec)],
      }),
    errorAction: (fn: AnyFn) => makeComplete({ ...state, errorAction: fn }),
    local: () => makeComplete({ ...state, kind: 'local' }),
    [DRAFT_STATE]: state,
  });
}

function makeInternal(state: DraftState): unknown {
  return Object.freeze({
    kind: 'internal',
    from: state.from,
    to: undefined,
    event: state.event,
    timer: state.timer,
    guard: (fn: AnyFn) => makeInternal({ ...state, guard: fn }),
    action: (spec: unknown) =>
      makeInternal({
        ...state,
        actions: [...state.actions, ...toActionArray(spec)],
      }),
    errorAction: (fn: AnyFn) => makeInternal({ ...state, errorAction: fn }),
    [DRAFT_STATE]: state,
  });
}

function makeEventStart<D, E extends EventMap, Ev>(
  eventName: string,
): EventStart<D, E, Ev> {
  return {
    from: (from) =>
      makeAfterFrom({
        kind: 'external',
        from,
        event: eventName,
        actions: [],
      }) as AfterFromBuilder<D, E, Ev, typeof from, 'external'>,
  };
}

function makeTriggerStart<D, E extends EventMap>(
  timer?: TimerSpec,
): TriggerStart<D, E> {
  return {
    from: (from) =>
      makeAfterFrom({
        kind: 'external',
        from,
        timer,
        actions: [],
      }) as AfterFromBuilder<D, E, undefined, typeof from, 'external'>,
  };
}

export function setup<D extends object, const E extends EventMap>(spec: {
  readonly data: DataToken<D>;
  readonly events: E;
}): SetupResult<D, E>;
export function setup<const E extends EventMap>(spec: {
  readonly events: E;
}): SetupResult<{}, E>;
export function setup(spec: {
  readonly data?: DataToken<any>;
  readonly events: EventMap;
}): SetupResult<any, any> {
  const eventsSpec: unknown =
    spec && typeof spec === 'object' ? spec.events : undefined;

  const defineMachine = <
    const St extends Record<string, any>,
    const Tr extends readonly AnyDraft[],
  >(
    config: MachineConfigInput<any, any, St, Tr>,
  ): StateMachineDefinition<StateNamesOf<St>, any, any> => {
    const model = compileMachine({
      ...(config as unknown as Record<string, unknown>),
      events: eventsSpec,
    });
    const stateNames = [...model.states.keys()];
    const def = Object.freeze({
      id: model.id,
      autoStartup: model.autoStartup,
      transitionConflictPolicy: model.conflictPolicy,
      stateNames: Object.freeze(stateNames),
    });
    MODELS.set(def, model);
    return def as StateMachineDefinition<StateNamesOf<St>, any, any>;
  };

  const result = {
    defineMachine,
    on: (eventName: string) => makeEventStart<any, any, any>(eventName),
    always: () => makeTriggerStart<any, any>(),
    from: (from: string | readonly string[]) =>
      makeAfterFrom({
        kind: 'external',
        from,
        actions: [],
      }),
    timer: (every: number) => makeTriggerStart<any, any>({ every }),
    timerOnce: (once: number) => makeTriggerStart<any, any>({ once }),
  };
  return result as unknown as SetupResult<any, any>;
}

export type { EventToken };
