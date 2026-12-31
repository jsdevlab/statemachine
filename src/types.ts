import type { ExecutionError, StateMachineError } from './errors';
import type { EventFor, EventMap, EventNameOf, EventUnion } from './event';

export type MachineStatus = 'idle' | 'running' | 'stopped' | 'completed';

export type ContextStage =
  | 'guard'
  | 'transition'
  | 'stateEntry'
  | 'stateExit'
  | 'stateDo'
  | 'errorAction';

export type DenyReason = 'noTransition' | 'guardRejected' | 'intercepted';

export type TransitionKind = 'external' | 'internal' | 'local';

export type TimerSpec = { readonly every: number } | { readonly once: number };

export interface TransitionInfo<
  S extends string = string,
  EN extends string = string,
> {
  readonly kind: TransitionKind;
  readonly from: S | readonly S[];
  readonly to?: S | readonly S[];
  readonly event?: EN;
  readonly timer?: TimerSpec;
  /** Declaration index in the machine's transitions array. */
  readonly index: number;
}

export interface FiredTransition<
  S extends string = string,
  EN extends string = string,
> {
  readonly transition: TransitionInfo<S, EN>;
  readonly region: string;
}

export interface LifecycleInfo<S extends string = string> {
  readonly machineId?: string;
  readonly status: MachineStatus;
  readonly state: readonly S[];
}

export interface BaseStateContext<
  S extends string = string,
  D = unknown,
  Ev = unknown,
> {
  readonly event: Ev;
  readonly data: Readonly<D>;
  readonly source: S | undefined;
  readonly target: S | undefined;
  readonly transition: TransitionInfo<S> | undefined;
  readonly state: S | undefined;
  readonly stage: ContextStage;
}

export interface GuardContext<
  S extends string = string,
  D = unknown,
  Ev = unknown,
> extends BaseStateContext<S, D, Ev> {}

export interface ActionContext<
  S extends string = string,
  D = unknown,
  Ev = unknown,
> extends BaseStateContext<S, D, Ev> {
  updateData(next: D | ((prev: Readonly<D>) => D)): void;
  setData(next: D): void;
}

export interface ErrorActionContext<
  S extends string = string,
  D = unknown,
  Ev = unknown,
> extends ActionContext<S, D, Ev> {
  readonly error: unknown;
  readonly failedStage: ContextStage;
}

export type GuardFn<S extends string = string, D = unknown, Ev = unknown> = (
  ctx: GuardContext<S, D, Ev>,
) => boolean;

export type ActionFn<S extends string = string, D = unknown, Ev = unknown> = (
  ctx: ActionContext<S, D, Ev>,
) => void;

export type ErrorActionFn<
  S extends string = string,
  D = unknown,
  Ev = unknown,
> = (ctx: ErrorActionContext<S, D, Ev>) => void;

export type ActionSpec<S extends string = string, D = unknown, Ev = unknown> =
  | ActionFn<S, D, Ev>
  | readonly ActionFn<S, D, Ev>[];

export type MachineStateType =
  | 'history'
  | 'choice'
  | 'junction'
  | 'fork'
  | 'join'
  | 'entryPoint'
  | 'exitPoint'
  | 'end';

export type FlowEvent<E extends EventMap> = EventUnion<E> | undefined;

export type StatesInput<D, E extends EventMap> = Readonly<
  Record<string, StateInput<D, E>>
>;

export interface RegionInput<D, E extends EventMap> {
  readonly initial: string;
  readonly states: StatesInput<D, E>;
}

export interface StateInput<D, E extends EventMap> {
  readonly initial?: string;
  readonly states?: StatesInput<D, E>;
  readonly regions?: readonly RegionInput<D, E>[];
  readonly entry?: ActionSpec<string, D, FlowEvent<E>>;
  readonly entryError?: ErrorActionFn<string, D, FlowEvent<E>>;
  readonly exit?: ActionSpec<string, D, FlowEvent<E>>;
  readonly exitError?: ErrorActionFn<string, D, FlowEvent<E>>;
  readonly stateDo?: ActionSpec<string, D, FlowEvent<E>>;
  readonly stateDoError?: ErrorActionFn<string, D, FlowEvent<E>>;
  readonly defer?: readonly EventNameOf<E>[];
  readonly type?: MachineStateType;
  readonly kind?: 'shallow' | 'deep';
}

export type StateNamesOf<St> =
  St extends Record<string, any>
    ? {
        [K in keyof St & string]: St[K] extends { readonly states: infer Sub }
          ? K | StateNamesOf<Sub>
          : St[K] extends { readonly regions: readonly (infer R)[] }
            ? K | StateNamesOfRegions<R>
            : K;
      }[keyof St & string]
    : never;

type StateNamesOfRegions<R> = R extends { readonly states: infer Sub }
  ? StateNamesOf<Sub>
  : never;

export interface DraftBase {
  readonly kind: TransitionKind;
  readonly from: string | readonly string[];
  readonly to?: string | readonly string[];
}

export type AnyDraft = DraftBase;

export interface AfterFromBuilder<
  D,
  E extends EventMap,
  Ev,
  F extends string | readonly string[],
  K extends 'external' | 'local' = 'external',
> {
  readonly kind: K;
  readonly from: F;
  to<const T extends string | readonly string[]>(
    to: T,
  ): CompleteBuilder<D, E, Ev, F, T, K>;
  internal(): InternalBuilder<D, E, Ev, F>;
  local(): AfterFromBuilder<D, E, Ev, F, 'local'>;
}

export interface CompleteBuilder<
  D,
  E extends EventMap,
  Ev,
  F extends string | readonly string[],
  T extends string | readonly string[],
  K extends 'external' | 'local' = 'external',
> {
  readonly kind: K;
  readonly from: F;
  readonly to: T;
  guard(
    fn: (ctx: GuardContext<string, D, Ev>) => boolean,
  ): CompleteBuilder<D, E, Ev, F, T, K>;
  action(fn: ActionSpec<string, D, Ev>): CompleteBuilder<D, E, Ev, F, T, K>;
  errorAction(
    fn: ErrorActionFn<string, D, Ev>,
  ): CompleteBuilder<D, E, Ev, F, T, K>;
  local(): CompleteBuilder<D, E, Ev, F, T, 'local'>;
}

export interface InternalBuilder<
  D,
  E extends EventMap,
  Ev,
  F extends string | readonly string[],
> {
  readonly kind: 'internal';
  readonly from: F;
  readonly to: undefined;
  guard(
    fn: (ctx: GuardContext<string, D, Ev>) => boolean,
  ): InternalBuilder<D, E, Ev, F>;
  action(fn: ActionSpec<string, D, Ev>): InternalBuilder<D, E, Ev, F>;
  errorAction(fn: ErrorActionFn<string, D, Ev>): InternalBuilder<D, E, Ev, F>;
}

export interface EventStart<D, E extends EventMap, Ev> {
  from<const F extends string | readonly string[]>(
    from: F,
  ): AfterFromBuilder<D, E, Ev, F, 'external'>;
}

export type TriggerStart<D, E extends EventMap> = EventStart<D, E, undefined>;

export interface SetupResult<D extends object, E extends EventMap> {
  defineMachine<
    const St extends Record<string, any>,
    const Tr extends readonly AnyDraft[],
  >(
    config: MachineConfigInput<D, E, St, Tr>,
  ): StateMachineDefinition<StateNamesOf<St>, D, E>;
  on<K extends EventNameOf<E>>(event: K): EventStart<D, E, EventFor<E, K>>;
  always(): TriggerStart<D, E>;
  from<const F extends string | readonly string[]>(
    from: F,
  ): AfterFromBuilder<D, E, undefined, F, 'external'>;
  timer(every: number): TriggerStart<D, E>;
  timerOnce(once: number): TriggerStart<D, E>;
}

type AllStatesIn<X, S extends string> = X extends readonly (infer U)[]
  ? U extends S
    ? true
    : false
  : X extends S
    ? true
    : false;

type ValidateDraft<T extends AnyDraft, S extends string> = T extends {
  readonly from: infer F;
  readonly to?: infer To;
}
  ? AllStatesIn<F, S> extends true
    ? [To] extends [undefined]
      ? T
      : AllStatesIn<NonNullable<To>, S> extends true
        ? T
        : never
    : never
  : never;

type ValidateTransitions<Tr extends readonly AnyDraft[], S extends string> = {
  [K in keyof Tr]: ValidateDraft<Tr[K], S>;
};

export interface MachineConfigInput<
  D,
  E extends EventMap,
  St extends Record<string, any>,
  Tr extends readonly AnyDraft[],
> {
  readonly id?: string;
  readonly autoStartup?: boolean;
  readonly transitionConflictPolicy?: 'CHILD' | 'PARENT';
  readonly initial: string;
  readonly states: St & StatesInput<D, E>;
  readonly transitions: Tr & ValidateTransitions<Tr, StateNamesOf<St>>;
}

export interface StateMachineDefinition<
  S extends string = string,
  D extends object = object,
  E extends EventMap = EventMap,
> {
  readonly id?: string;
  readonly autoStartup: boolean;
  readonly transitionConflictPolicy: 'CHILD' | 'PARENT';
  readonly stateNames: readonly S[];
  /** Phantom carrier for inferred types; never present at runtime. */
  readonly __types?: {
    readonly state: S;
    readonly data: D;
    readonly events: E;
  };
}

export interface MachineSnapshot<
  S extends string = string,
  D = unknown,
  Ev = unknown,
> {
  readonly definitionId?: string;
  readonly status: MachineStatus;
  readonly states: readonly S[];
  readonly data: D;
  readonly history: Readonly<Record<string, readonly S[]>>;
  readonly deferred: readonly Ev[];
}

export type SendResult<S extends string = string, EN extends string = string> =
  | {
      readonly status: 'accepted';
      readonly transitions: FiredTransition<S, EN>[];
    }
  | { readonly status: 'deferred' }
  | { readonly status: 'denied'; readonly reason: DenyReason }
  | { readonly status: 'error'; readonly error: ExecutionError }
  | { readonly status: 'queued' }
  | { readonly status: 'notRunning' };

export type StartResult =
  | { readonly status: 'started' }
  | { readonly status: 'error'; readonly error: ExecutionError };

export interface StateMachineListener<
  S extends string = string,
  D = unknown,
  Ev = unknown,
> {
  readonly stateMachineStarted?: (info: LifecycleInfo<S>) => void;
  readonly stateMachineStopped?: (info: LifecycleInfo<S>) => void;
  readonly stateChanged?: (from: readonly S[], to: readonly S[]) => void;
  readonly stateEntered?: (state: S) => void;
  readonly stateExited?: (state: S) => void;
  readonly transition?: (t: FiredTransition<S>) => void;
  readonly eventNotAccepted?: (event: Ev, reason: DenyReason) => void;
  readonly extendedStateChanged?: (key: keyof D, value: unknown) => void;
  readonly stateMachineError?: (error: StateMachineError) => void;
}

export interface CommitChanges<S extends string = string> {
  readonly event?: unknown;
  readonly transitions: readonly FiredTransition<S>[];
  readonly exited: readonly S[];
  readonly entered: readonly S[];
  readonly dataChanged: boolean;
}

export interface StateMachineInterceptor<
  S extends string = string,
  D = unknown,
  Ev = unknown,
> {
  readonly preEvent?: (event: Ev) => Ev | undefined;
  readonly beforeCommit?: (
    next: MachineSnapshot<S, D, Ev>,
    changes: CommitChanges<S>,
  ) => void;
  readonly afterCommit?: (
    prev: MachineSnapshot<S, D, Ev>,
    next: MachineSnapshot<S, D, Ev>,
  ) => void;
  readonly onError?: (error: StateMachineError) => void;
}

export interface Scheduler {
  setTimeout(fn: () => void, ms: number): () => void;
}

export interface StateMachine<
  S extends string = string,
  D extends object = object,
  E extends EventMap = EventMap,
> {
  readonly status: MachineStatus;
  readonly state: readonly S[];
  readonly data: Readonly<D>;
  matches(state: S): boolean;
  snapshot(): MachineSnapshot<S, D, EventUnion<E>>;
  subscribe(listener: StateMachineListener<S, D, EventUnion<E>>): () => void;
  start(): StartResult;
  stop(): void;
  sendEvent(event: EventUnion<E>): SendResult<S, EventNameOf<E>>;
}

type DataOption<D extends object> = {} extends D
  ? { readonly data?: D }
  : { readonly data: D };

export type CreateMachineOptions<
  S extends string,
  D extends object,
  E extends EventMap,
> = {
  readonly machineId?: string;
  readonly scheduler?: Scheduler;
  readonly listeners?: readonly StateMachineListener<S, D, EventUnion<E>>[];
  readonly interceptors?: readonly StateMachineInterceptor<
    S,
    D,
    EventUnion<E>
  >[];
} & (
  | {
      readonly snapshot: MachineSnapshot<S, D, EventUnion<E>>;
      readonly data?: never;
    }
  | ({ readonly snapshot?: undefined } & DataOption<D>)
);

export type { EventFor };
