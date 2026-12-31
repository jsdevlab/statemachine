import type { EventToken } from './event';
import type { TimerSpec, TransitionInfo, TransitionKind } from './types';

export const DRAFT_STATE = Symbol('statemachine.draft-state');

export interface DraftState {
  readonly kind: TransitionKind;
  readonly from: string | readonly string[];
  readonly to?: string | readonly string[];
  readonly event?: string;
  readonly timer?: TimerSpec;
  readonly guard?: (ctx: any) => boolean;
  readonly actions: readonly ((ctx: any) => void)[];
  readonly errorAction?: (ctx: any) => void;
}

export type StateKind =
  | 'state'
  | 'composite'
  | 'orthogonal'
  | 'history'
  | 'choice'
  | 'junction'
  | 'fork'
  | 'join'
  | 'entryPoint'
  | 'exitPoint'
  | 'end';

export type AnyFn = (ctx: any) => any;

export interface RegionModel {
  readonly id: string;
  readonly owner: string | undefined;
  readonly initial: string;
  readonly states: string[];
  historyState?: string;
}

export interface StateNode {
  readonly name: string;
  readonly kind: StateKind;
  readonly parentRegion: RegionModel;
  readonly regions: RegionModel[];
  readonly entryActions: AnyFn[];
  readonly entryError?: AnyFn;
  readonly exitActions: AnyFn[];
  readonly exitError?: AnyFn;
  readonly stateDoActions: AnyFn[];
  readonly stateDoError?: AnyFn;
  readonly defer: Set<string>;
  readonly historyKind?: 'shallow' | 'deep';
  readonly depth: number;
  readonly orthogonal: boolean;
}

export interface CompiledTransition {
  readonly index: number;
  readonly kind: TransitionKind;
  readonly from: string | readonly string[];
  readonly sources: readonly string[];
  readonly to?: string | readonly string[];
  readonly targets?: readonly string[];
  readonly event?: string;
  readonly timer?: TimerSpec;
  readonly guard?: AnyFn;
  readonly actions: readonly AnyFn[];
  readonly errorAction?: AnyFn;
  readonly joinAnchor?: string;
  readonly info: TransitionInfo;
}

export interface CompiledModel {
  readonly id?: string;
  readonly autoStartup: boolean;
  readonly conflictPolicy: 'CHILD' | 'PARENT';
  readonly eventNames: Set<string>;
  readonly eventTokens: Record<string, EventToken<any>>;
  readonly rootRegion: RegionModel;
  readonly states: Map<string, StateNode>;
  readonly transitions: CompiledTransition[];
  readonly transitionsBySource: Map<string, CompiledTransition[]>;
  readonly choiceEdges: Map<string, CompiledTransition[]>;
  readonly historyDefaults: Map<string, CompiledTransition>;
  readonly forkEdges: Map<string, CompiledTransition>;
  readonly entryContinuations: Map<string, CompiledTransition>;
  readonly exitContinuations: Map<string, CompiledTransition>;
  readonly joinTransitions: CompiledTransition[];
  readonly triggerlessTransitions: CompiledTransition[];
  readonly timerTransitions: CompiledTransition[];
}

export function parentStateOf(
  model: CompiledModel,
  state: string,
): string | undefined {
  return model.states.get(state)?.parentRegion.owner;
}

export function isDescendantOrSelf(
  model: CompiledModel,
  state: string,
  ancestor: string,
): boolean {
  let cur: string | undefined = state;
  while (cur !== undefined) {
    if (cur === ancestor) return true;
    cur = parentStateOf(model, cur);
  }
  return false;
}

/** Lowest state that is ancestor-or-self of both states, if any. */
export function lowestCommonAncestor(
  model: CompiledModel,
  a: string,
  b: string,
): string | undefined {
  const ancestors = new Set<string>();
  let cur: string | undefined = a;
  while (cur !== undefined) {
    ancestors.add(cur);
    cur = parentStateOf(model, cur);
  }
  cur = b;
  while (cur !== undefined) {
    if (ancestors.has(cur)) return cur;
    cur = parentStateOf(model, cur);
  }
  return undefined;
}
