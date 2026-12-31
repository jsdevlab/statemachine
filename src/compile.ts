import { type ModelDiagnostic, ModelError } from './errors';
import { EVENT_TOKEN_BRAND, type EventToken } from './event';
import {
  type AnyFn,
  type CompiledModel,
  type CompiledTransition,
  DRAFT_STATE,
  type DraftState,
  isDescendantOrSelf,
  parentStateOf,
  type RegionModel,
  type StateKind,
  type StateNode,
} from './model';
import { directRegionUnder } from './runtime';
import type { TimerSpec, TransitionKind } from './types';

const PSEUDO_KINDS: ReadonlySet<string> = new Set([
  'history',
  'choice',
  'junction',
  'fork',
  'join',
  'entryPoint',
  'exitPoint',
  'end',
]);

const PSEUDO_FORBIDDEN_FIELDS = [
  'entry',
  'entryError',
  'exit',
  'exitError',
  'stateDo',
  'stateDoError',
  'defer',
  'initial',
  'states',
  'regions',
] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isPseudoKind(kind: StateKind): boolean {
  return PSEUDO_KINDS.has(kind);
}

interface RawDraftView {
  kind: unknown;
  from: unknown;
  to: unknown;
  event: unknown;
  timer: unknown;
  guard: unknown;
  actions: unknown;
  errorAction: unknown;
}

function readDraftView(raw: unknown): RawDraftView | undefined {
  if (!isRecord(raw)) return undefined;
  const hidden = (raw as Record<PropertyKey, unknown>)[DRAFT_STATE] as
    | DraftState
    | undefined;
  if (hidden) {
    return {
      kind: hidden.kind,
      from: hidden.from,
      to: hidden.to,
      event: hidden.event,
      timer: hidden.timer,
      guard: hidden.guard,
      actions: hidden.actions,
      errorAction: hidden.errorAction,
    };
  }
  let to = raw.to;
  if (typeof to === 'function') to = undefined;
  const actions = raw.actions !== undefined ? raw.actions : raw.action;
  return {
    kind: raw.kind === undefined ? 'external' : raw.kind,
    from: raw.from,
    to,
    event: raw.event,
    timer: raw.timer,
    guard: raw.guard,
    actions,
    errorAction: raw.errorAction,
  };
}

export function compileMachine(config: unknown): CompiledModel {
  const diagnostics: ModelDiagnostic[] = [];
  const add = (
    code: string,
    message: string,
    extra?: { state?: string; transition?: number },
  ): void => {
    diagnostics.push({ code, message, ...extra });
  };

  const fail = (): never => {
    throw new ModelError(diagnostics);
  };

  const cfg: Record<string, unknown> = isRecord(config) ? config : {};
  if (!isRecord(config)) {
    add('invalid-config', 'Machine configuration must be an object');
    fail();
  }

  // ---- events ----
  const eventNames = new Set<string>();
  const eventTokens: Record<string, EventToken<any>> = {};
  if (!isRecord(cfg.events)) {
    add(
      'invalid-events',
      'Machine configuration must declare an "events" object',
    );
  } else {
    for (const [name, token] of Object.entries(cfg.events)) {
      eventNames.add(name);
      if (
        !isRecord(token) ||
        (token as Record<PropertyKey, unknown>)[EVENT_TOKEN_BRAND] !== true
      ) {
        add(
          'invalid-event-token',
          `Event "${name}" must be declared with event<P>()`,
          { state: undefined },
        );
      } else {
        eventTokens[name] = token as unknown as EventToken<any>;
      }
    }
  }

  // ---- states ----
  const states = new Map<string, StateNode>();
  const modelRef = { states } as unknown as CompiledModel;
  const rootRegion: RegionModel = {
    id: 'root',
    owner: undefined,
    initial: typeof cfg.initial === 'string' ? cfg.initial : '',
    states: [],
  };

  const readActions = (
    value: unknown,
    label: string,
    stateName: string,
  ): AnyFn[] => {
    if (value === undefined) return [];
    if (typeof value === 'function') return [value as AnyFn];
    if (Array.isArray(value)) {
      const out: AnyFn[] = [];
      for (const fn of value) {
        if (typeof fn !== 'function') {
          add(
            'invalid-action',
            `${label} of state "${stateName}" must consist of functions`,
            { state: stateName },
          );
        } else {
          out.push(fn as AnyFn);
        }
      }
      return out;
    }
    add(
      'invalid-action',
      `${label} of state "${stateName}" must be a function or array of functions`,
      {
        state: stateName,
      },
    );
    return [];
  };

  const readErrorAction = (
    value: unknown,
    label: string,
    stateName: string,
  ): AnyFn | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== 'function') {
      add(
        'invalid-error-action',
        `${label} of state "${stateName}" must be a function`,
        {
          state: stateName,
        },
      );
      return undefined;
    }
    return value as AnyFn;
  };

  const validateRegionInitial = (
    region: RegionModel,
    ownerName: string,
  ): void => {
    if (!region.initial) {
      add(
        'missing-initial',
        `Region of state "${ownerName}" is missing an initial state`,
        {
          state: ownerName,
        },
      );
      return;
    }
    if (!region.states.includes(region.initial)) {
      add(
        'initial-not-found',
        `Initial state "${region.initial}" is not a direct child of state "${ownerName}"`,
        { state: ownerName },
      );
      return;
    }
    const initNode = states.get(region.initial);
    if (initNode && isPseudoKind(initNode.kind)) {
      add(
        'invalid-initial',
        `Initial state "${region.initial}" of "${ownerName}" cannot be a pseudo state`,
        { state: ownerName },
      );
    }
  };

  const parseRegionStates = (
    region: RegionModel,
    input: unknown,
    depth: number,
  ): void => {
    if (!isRecord(input)) {
      add(
        'invalid-states',
        region.owner
          ? `Nested states of "${region.owner}" must be an object`
          : 'Machine "states" must be an object',
        { state: region.owner },
      );
      return;
    }

    for (const [name, rawCfg] of Object.entries(input)) {
      if (states.has(name)) {
        add('duplicate-state', `State "${name}" is declared more than once`, {
          state: name,
        });
        continue;
      }
      if (!isRecord(rawCfg)) {
        add('invalid-state', `State "${name}" must be an object`, {
          state: name,
        });
        continue;
      }
      const sc = rawCfg;

      let kind: StateKind;
      let orthogonal = false;
      let regions: RegionModel[] = [];
      let historyKind: 'shallow' | 'deep' | undefined;
      let pseudoInvalid = false;

      const hasStates = sc.states !== undefined;
      const hasRegions = sc.regions !== undefined;

      if (sc.type !== undefined) {
        if (typeof sc.type !== 'string' || !PSEUDO_KINDS.has(sc.type)) {
          add(
            'invalid-pseudo-type',
            `State "${name}" has an invalid pseudo state type`,
            {
              state: name,
            },
          );
          pseudoInvalid = true;
          kind = 'state';
        } else {
          kind = sc.type as StateKind;
          for (const field of PSEUDO_FORBIDDEN_FIELDS) {
            if (sc[field] !== undefined) {
              add(
                'pseudo-state-options',
                `Pseudo state "${name}" cannot declare "${field}"`,
                { state: name },
              );
              break;
            }
          }
          if (hasStates || hasRegions) {
            add(
              'pseudo-state-options',
              `Pseudo state "${name}" cannot have nested states`,
              {
                state: name,
              },
            );
          }
          if (kind === 'history') {
            if (sc.kind === 'shallow' || sc.kind === 'deep') {
              historyKind = sc.kind;
            } else {
              add(
                'history-kind-missing',
                `History state "${name}" requires kind "shallow" or "deep"`,
                {
                  state: name,
                },
              );
            }
            if (region.owner === undefined) {
              add(
                'history-top-level',
                `History state "${name}" must be nested inside a composite state`,
                {
                  state: name,
                },
              );
            } else if (region.historyState !== undefined) {
              add(
                'multiple-history',
                `Region of "${region.owner}" declares more than one history state`,
                { state: name },
              );
            } else {
              region.historyState = name;
            }
          } else if (
            (kind === 'entryPoint' || kind === 'exitPoint') &&
            region.owner === undefined
          ) {
            add(
              'pseudo-state-top-level',
              `${kind} "${name}" must be nested inside a composite state`,
              {
                state: name,
              },
            );
          }
          if (sc.kind !== undefined && kind !== 'history') {
            add(
              'unexpected-kind',
              `State "${name}" of type "${kind}" cannot declare "kind"`,
              {
                state: name,
              },
            );
          }
        }
      } else if (hasStates && hasRegions) {
        add(
          'state-both-states-and-regions',
          `State "${name}" cannot declare both "states" and "regions"`,
          { state: name },
        );
        kind = 'state';
      } else if (hasRegions) {
        kind = 'orthogonal';
        orthogonal = true;
        if (sc.initial !== undefined) {
          add(
            'unexpected-initial',
            `Orthogonal state "${name}" declares initials per region, not on the state`,
            {
              state: name,
            },
          );
        }
        if (!Array.isArray(sc.regions) || sc.regions.length === 0) {
          add(
            'invalid-regions',
            `Orthogonal state "${name}" must declare at least one region`,
            {
              state: name,
            },
          );
        } else {
          let regionIndex = 0;
          for (const rawRegion of sc.regions) {
            if (!isRecord(rawRegion)) {
              add(
                'invalid-regions',
                `Region #${regionIndex} of state "${name}" must be an object`,
                {
                  state: name,
                },
              );
              regionIndex += 1;
              continue;
            }
            const rInitial =
              typeof rawRegion.initial === 'string' ? rawRegion.initial : '';
            if (typeof rawRegion.initial !== 'string') {
              add(
                'missing-initial',
                `Region #${regionIndex} of state "${name}" is missing an initial state`,
                {
                  state: name,
                },
              );
            }
            regions.push({
              id: `${name}#${regionIndex}`,
              owner: name,
              initial: rInitial,
              states: [],
            });
            regionIndex += 1;
          }
        }
      } else if (hasStates) {
        kind = 'composite';
        if (typeof sc.initial !== 'string') {
          add(
            'missing-initial',
            `Composite state "${name}" is missing an initial state`,
            {
              state: name,
            },
          );
        }
        regions = [
          {
            id: `${name}#0`,
            owner: name,
            initial: typeof sc.initial === 'string' ? sc.initial : '',
            states: [],
          },
        ];
      } else {
        kind = 'state';
        if (sc.initial !== undefined) {
          add(
            'unexpected-initial',
            `State "${name}" cannot declare "initial" without nested states`,
            {
              state: name,
            },
          );
        }
        if (sc.kind !== undefined) {
          add('unexpected-kind', `State "${name}" cannot declare "kind"`, {
            state: name,
          });
        }
      }

      const isPseudo = !pseudoInvalid && isPseudoKind(kind);
      let entryActions: AnyFn[] = [];
      let exitActions: AnyFn[] = [];
      let stateDoActions: AnyFn[] = [];
      let entryError: AnyFn | undefined;
      let exitError: AnyFn | undefined;
      let stateDoError: AnyFn | undefined;
      const defer = new Set<string>();

      if (!isPseudo) {
        const pseudoTypeDeclared = sc.type !== undefined;
        if (!pseudoTypeDeclared) {
          entryActions = readActions(sc.entry, 'entry', name);
          exitActions = readActions(sc.exit, 'exit', name);
          stateDoActions = readActions(sc.stateDo, 'stateDo', name);
          entryError = readErrorAction(sc.entryError, 'entryError', name);
          exitError = readErrorAction(sc.exitError, 'exitError', name);
          stateDoError = readErrorAction(sc.stateDoError, 'stateDoError', name);
          if (sc.defer !== undefined) {
            if (!Array.isArray(sc.defer)) {
              add(
                'invalid-defer',
                `defer of state "${name}" must be an array of event names`,
                {
                  state: name,
                },
              );
            } else {
              for (const ev of sc.defer) {
                if (typeof ev !== 'string' || !eventNames.has(ev)) {
                  add(
                    'unknown-defer-event',
                    `State "${name}" defers unknown event "${String(ev)}"`,
                    {
                      state: name,
                    },
                  );
                } else {
                  defer.add(ev);
                }
              }
            }
          }
        }
      }

      const node: StateNode = {
        name,
        kind,
        parentRegion: region,
        regions,
        entryActions,
        entryError,
        exitActions,
        exitError,
        stateDoActions,
        stateDoError,
        defer,
        historyKind,
        depth,
        orthogonal,
      };
      states.set(name, node);
      region.states.push(name);

      if (pseudoInvalid) continue;

      if (kind === 'composite') {
        parseRegionStates(regions[0]!, sc.states, depth + 1);
        if (regions[0]!.states.length === 0) {
          add(
            'empty-region',
            `Composite state "${name}" has no nested states`,
            { state: name },
          );
        }
        validateRegionInitial(regions[0]!, name);
      } else if (kind === 'orthogonal') {
        if (Array.isArray(sc.regions) && regions.length > 0) {
          let idx = 0;
          for (const rawRegion of sc.regions) {
            if (!isRecord(rawRegion)) continue;
            const regionModel = regions[idx];
            if (regionModel) {
              parseRegionStates(regionModel, rawRegion.states, depth + 1);
              if (regionModel.states.length === 0) {
                add(
                  'empty-region',
                  `Region #${idx} of state "${name}" has no states`,
                  {
                    state: name,
                  },
                );
              }
              validateRegionInitial(regionModel, name);
            }
            idx += 1;
          }
        }
      }
    }
  };

  parseRegionStates(rootRegion, cfg.states ?? {}, 1);
  if (!isRecord(cfg.states)) {
    // diagnostic already added by parseRegionStates
  } else if (rootRegion.states.length === 0) {
    add('no-states', 'Machine must declare at least one state');
  }
  if (typeof cfg.initial !== 'string' || cfg.initial.length === 0) {
    add('missing-initial', 'Machine is missing a top-level initial state');
  } else if (!rootRegion.states.includes(cfg.initial)) {
    add(
      'initial-not-found',
      `Top-level initial state "${cfg.initial}" is not a declared state`,
      {
        state: cfg.initial,
      },
    );
  } else {
    const initNode = states.get(cfg.initial);
    if (initNode && isPseudoKind(initNode.kind)) {
      add(
        'invalid-initial',
        `Top-level initial state "${cfg.initial}" cannot be a pseudo state`,
        {
          state: cfg.initial,
        },
      );
    }
  }

  const checkRegionEnds = (region: RegionModel): void => {
    let endCount = 0;
    for (const stateName of region.states) {
      if (states.get(stateName)?.kind === 'end') endCount += 1;
    }
    if (endCount > 1) {
      add(
        'multiple-end-states',
        region.owner
          ? `Region of state "${region.owner}" declares ${endCount} end states; at most one is allowed`
          : `Top-level region declares ${endCount} end states; at most one is allowed`,
        region.owner ? { state: region.owner } : undefined,
      );
    }
  };
  checkRegionEnds(rootRegion);
  for (const node of states.values()) {
    for (const region of node.regions) checkRegionEnds(region);
  }

  // ---- transitions ----
  const transitions: CompiledTransition[] = [];
  const transitionsBySource = new Map<string, CompiledTransition[]>();
  const choiceEdges = new Map<string, CompiledTransition[]>();
  const historyDefaults = new Map<string, CompiledTransition>();
  const forkEdges = new Map<string, CompiledTransition>();
  const entryContinuations = new Map<string, CompiledTransition>();
  const exitContinuations = new Map<string, CompiledTransition>();
  const joinTransitions: CompiledTransition[] = [];
  const triggerlessTransitions: CompiledTransition[] = [];
  const timerTransitions: CompiledTransition[] = [];

  const addBySource = (source: string, tr: CompiledTransition): void => {
    const list = transitionsBySource.get(source);
    if (list) list.push(tr);
    else transitionsBySource.set(source, [tr]);
  };

  const rawTransitions = cfg.transitions;
  const transitionList: unknown[] = Array.isArray(rawTransitions)
    ? rawTransitions
    : [];
  if (!Array.isArray(rawTransitions)) {
    add(
      'invalid-transitions',
      'Machine configuration must declare a "transitions" array',
    );
  }

  for (let i = 0; i < transitionList.length; i += 1) {
    const view = readDraftView(transitionList[i]);
    if (!view) {
      add(
        'invalid-transition',
        `Transition #${i} must be a transition builder or draft object`,
        {
          transition: i,
        },
      );
      continue;
    }

    // kind
    const kindRaw = view.kind;
    if (
      kindRaw !== 'external' &&
      kindRaw !== 'internal' &&
      kindRaw !== 'local'
    ) {
      add('invalid-transition-kind', `Transition #${i} has an invalid kind`, {
        transition: i,
      });
      continue;
    }
    const kind: TransitionKind = kindRaw;

    // sources
    let sources: string[];
    let fromValue: string | readonly string[];
    if (typeof view.from === 'string') {
      sources = [view.from];
      fromValue = view.from;
    } else if (
      Array.isArray(view.from) &&
      view.from.length > 0 &&
      view.from.every((v) => typeof v === 'string')
    ) {
      sources = [...(view.from as string[])];
      fromValue = [...sources];
    } else {
      add(
        'invalid-transition-source',
        `Transition #${i} has an invalid source`,
        {
          transition: i,
        },
      );
      continue;
    }
    let sourceOk = true;
    for (const s of sources) {
      if (!states.has(s)) {
        add(
          'unknown-state',
          `Transition #${i} references unknown source state "${s}"`,
          {
            state: s,
            transition: i,
          },
        );
        sourceOk = false;
      }
    }
    if (!sourceOk) continue;

    // targets
    let targets: string[] | undefined;
    let toValue: string | readonly string[] | undefined;
    if (view.to === undefined) {
      targets = undefined;
      toValue = undefined;
    } else if (typeof view.to === 'string') {
      targets = [view.to];
      toValue = view.to;
    } else if (
      Array.isArray(view.to) &&
      view.to.length > 0 &&
      view.to.every((v) => typeof v === 'string')
    ) {
      targets = [...(view.to as string[])];
      toValue = [...targets];
    } else {
      add(
        'invalid-transition-target',
        `Transition #${i} has an invalid target`,
        {
          transition: i,
        },
      );
      continue;
    }
    if (targets) {
      let targetOk = true;
      for (const t of targets) {
        if (!states.has(t)) {
          add(
            'unknown-state',
            `Transition #${i} references unknown target state "${t}"`,
            {
              state: t,
              transition: i,
            },
          );
          targetOk = false;
        }
      }
      if (!targetOk) continue;
    }

    // triggers
    let event: string | undefined;
    if (view.event !== undefined) {
      if (typeof view.event !== 'string') {
        add('invalid-event', `Transition #${i} has an invalid event`, {
          transition: i,
        });
        continue;
      }
      if (!eventNames.has(view.event)) {
        add(
          'unknown-event',
          `Transition #${i} references unknown event "${view.event}"`,
          {
            transition: i,
          },
        );
      }
      event = view.event;
    }

    let timer: TimerSpec | undefined;
    let timerOk = true;
    if (view.timer !== undefined) {
      const t = view.timer;
      if (!isRecord(t)) {
        add('invalid-timer', `Transition #${i} has an invalid timer`, {
          transition: i,
        });
        timerOk = false;
      } else {
        const hasEvery = t.every !== undefined;
        const hasOnce = t.once !== undefined;
        if (hasEvery === hasOnce) {
          add(
            'invalid-timer',
            `Transition #${i} timer must specify exactly one of every/once`,
            {
              transition: i,
            },
          );
          timerOk = false;
        } else if (
          typeof (hasEvery ? t.every : t.once) !== 'number' ||
          !Number.isFinite(
            hasEvery ? (t.every as number) : (t.once as number),
          ) ||
          (hasEvery ? (t.every as number) : (t.once as number)) <= 0
        ) {
          add(
            'invalid-timer',
            `Transition #${i} timer duration must be a finite number > 0`,
            {
              transition: i,
            },
          );
          timerOk = false;
        } else {
          timer = hasEvery
            ? { every: t.every as number }
            : { once: t.once as number };
        }
      }
    }
    if (!timerOk) continue;
    if (event !== undefined && timer !== undefined) {
      add(
        'multiple-triggers',
        `Transition #${i} cannot combine event and timer triggers`,
        {
          transition: i,
        },
      );
      continue;
    }

    // guard / actions / errorAction
    let guard: AnyFn | undefined;
    if (view.guard !== undefined) {
      if (typeof view.guard !== 'function') {
        add('invalid-guard', `Transition #${i} guard must be a function`, {
          transition: i,
        });
        continue;
      }
      guard = view.guard as AnyFn;
    }
    const actions: AnyFn[] = [];
    if (view.actions !== undefined) {
      const rawActions = Array.isArray(view.actions)
        ? view.actions
        : [view.actions];
      let actionsOk = true;
      for (const fn of rawActions) {
        if (typeof fn !== 'function') {
          add('invalid-action', `Transition #${i} actions must be functions`, {
            transition: i,
          });
          actionsOk = false;
        } else {
          actions.push(fn as AnyFn);
        }
      }
      if (!actionsOk) continue;
    }
    let errorAction: AnyFn | undefined;
    if (view.errorAction !== undefined) {
      if (typeof view.errorAction !== 'function') {
        add(
          'invalid-error-action',
          `Transition #${i} errorAction must be a function`,
          {
            transition: i,
          },
        );
        continue;
      }
      errorAction = view.errorAction as AnyFn;
    }

    const isTriggerless = event === undefined && timer === undefined;
    const sourceNodes = sources.map((s) => states.get(s)!);
    const singleSourceNode =
      sourceNodes.length === 1 ? sourceNodes[0]! : undefined;

    if (sources.length === 1 && targets !== undefined) {
      const srcNode = singleSourceNode!;
      let orthoAncestor: string | undefined;
      let curAnc = parentStateOf(modelRef, srcNode.name);
      while (curAnc !== undefined) {
        if (states.get(curAnc)?.orthogonal) {
          orthoAncestor = curAnc;
          break;
        }
        curAnc = parentStateOf(modelRef, curAnc);
      }
      if (orthoAncestor !== undefined) {
        const sourceRegion = directRegionUnder(
          modelRef,
          orthoAncestor,
          srcNode.name,
        );
        let crosses = false;
        for (const t of targets) {
          if (!isDescendantOrSelf(modelRef, t, orthoAncestor)) continue;
          const targetRegion = directRegionUnder(modelRef, orthoAncestor, t);
          if (
            t === orthoAncestor ||
            targetRegion === undefined ||
            targetRegion !== sourceRegion
          ) {
            crosses = true;
            break;
          }
        }
        if (crosses) {
          add(
            'transition-crosses-region',
            `Transition #${i} may not cross between regions of orthogonal state "${orthoAncestor}"; its target must stay in the same region or leave "${orthoAncestor}"`,
            { state: srcNode.name, transition: i },
          );
          continue;
        }
      }
    }

    const build = (
      extra?: Partial<CompiledTransition>,
    ): CompiledTransition => ({
      index: i,
      kind,
      from: fromValue,
      sources,
      to: toValue,
      targets,
      event,
      timer,
      guard,
      actions,
      errorAction,
      info: {
        kind,
        from: fromValue,
        to: toValue,
        event,
        timer,
        index: i,
      },
      ...extra,
    });

    // ---- pseudo / multi-source rules ----
    if (sources.length > 1) {
      if (!isTriggerless || kind === 'internal' || targets?.length !== 1) {
        add(
          'join-invalid-transition',
          `Join transition #${i} must be a single-target triggerless external transition`,
          { transition: i },
        );
        continue;
      }
      const targetNode = states.get(targets[0]!)!;
      if (targetNode.kind !== 'join') {
        add(
          'join-invalid-target',
          `Join transition #${i} must target a join state`,
          {
            transition: i,
          },
        );
        continue;
      }
      // find lowest common orthogonal ancestor
      let anchor: string | undefined;
      for (const node of sourceNodes) {
        let cur: string | undefined = node.name;
        while (cur !== undefined) {
          const c = states.get(cur)!;
          if (
            c.orthogonal &&
            sourceNodes.every((sn) =>
              isDescendantOrSelf(modelRef, sn.name, cur!),
            )
          ) {
            anchor = cur;
            break;
          }
          cur = parentStateOf(modelRef, cur);
        }
        if (anchor) break;
      }
      if (!anchor) {
        add(
          'join-invalid-sources',
          `Join transition #${i} sources must belong to one orthogonal state`,
          { transition: i },
        );
        continue;
      }
      // sources must live in distinct regions of the anchor orthogonal state
      const seenRegionIds = new Set<string>();
      let distinctOk = true;
      for (const node of sourceNodes) {
        let direct: string | undefined = node.name;
        while (
          direct !== undefined &&
          parentStateOf(modelRef, direct) !== anchor
        ) {
          direct = parentStateOf(modelRef, direct);
        }
        const regionId =
          direct !== undefined
            ? states.get(direct)!.parentRegion.id
            : undefined;
        if (regionId === undefined || seenRegionIds.has(regionId)) {
          distinctOk = false;
        } else {
          seenRegionIds.add(regionId);
        }
      }
      if (!distinctOk) {
        add(
          'join-invalid-sources',
          `Join transition #${i} sources must be in distinct regions of the orthogonal state`,
          { transition: i },
        );
        continue;
      }
      const tr = build({ joinAnchor: anchor });
      transitions.push(tr);
      joinTransitions.push(tr);
      triggerlessTransitions.push(tr);
      continue;
    }

    // single source
    const src = singleSourceNode!;
    if (src.kind === 'end') {
      add(
        'transition-from-end',
        `Transition #${i} cannot originate from end state "${src.name}"`,
        {
          state: src.name,
          transition: i,
        },
      );
      continue;
    }

    if (src.kind === 'history') {
      if (
        !isTriggerless ||
        kind === 'internal' ||
        targets?.length !== 1 ||
        guard !== undefined
      ) {
        add(
          'invalid-history-transition',
          `History state "${src.name}" requires one unguarded triggerless transition with a target`,
          {
            state: src.name,
            transition: i,
          },
        );
        continue;
      }
      const historyOwner = src.parentRegion.owner;
      if (historyOwner !== undefined) {
        const defaultTarget = targets[0]!;
        if (
          defaultTarget === historyOwner ||
          !isDescendantOrSelf(modelRef, defaultTarget, historyOwner)
        ) {
          add(
            'history-default-target-outside',
            `History default transition #${i} target "${defaultTarget}" must be inside "${historyOwner}"`,
            { state: src.name, transition: i },
          );
          continue;
        }
      }
      if (historyDefaults.has(src.name)) {
        add(
          'multiple-history-default',
          `History state "${src.name}" declares more than one default transition`,
          {
            state: src.name,
            transition: i,
          },
        );
        continue;
      }
      const tr = build();
      transitions.push(tr);
      historyDefaults.set(src.name, tr);
      continue;
    }

    if (src.kind === 'choice' || src.kind === 'junction') {
      if (!isTriggerless || kind === 'internal' || targets?.length !== 1) {
        add(
          'invalid-choice-edge',
          `Transition #${i} from ${src.kind} state "${src.name}" must be a triggerless single-target transition`,
          {
            state: src.name,
            transition: i,
          },
        );
        continue;
      }
      const tr = build();
      transitions.push(tr);
      const list = choiceEdges.get(src.name);
      if (list) list.push(tr);
      else choiceEdges.set(src.name, [tr]);
      continue;
    }

    if (src.kind === 'fork') {
      if (
        !isTriggerless ||
        kind !== 'external' ||
        !targets ||
        targets.length === 0 ||
        guard !== undefined
      ) {
        add(
          'invalid-fork-transition',
          `Fork state "${src.name}" requires an unguarded triggerless transition with targets`,
          {
            state: src.name,
            transition: i,
          },
        );
        continue;
      }
      if (forkEdges.has(src.name)) {
        add(
          'multiple-fork-transitions',
          `Fork state "${src.name}" declares more than one transition`,
          {
            state: src.name,
            transition: i,
          },
        );
        continue;
      }
      if (targets.length > 1) {
        let forkAnchor: string | undefined;
        const firstTarget = states.get(targets[0]!)!;
        let cur: string | undefined = firstTarget.name;
        while (cur !== undefined) {
          const c = states.get(cur)!;
          if (
            c.orthogonal &&
            targets.every(
              (t) => t !== cur && isDescendantOrSelf(modelRef, t, cur!),
            )
          ) {
            const regionIds = new Set<string>();
            let ok = true;
            for (const t of targets) {
              const regionId = directRegionUnder(modelRef, cur, t);
              if (!regionId || regionIds.has(regionId)) {
                ok = false;
                break;
              }
              regionIds.add(regionId);
            }
            if (ok) {
              forkAnchor = cur;
              break;
            }
          }
          cur = parentStateOf(modelRef, cur);
        }
        if (forkAnchor === undefined) {
          add(
            'fork-invalid-targets',
            `Fork transition #${i} targets must map to distinct regions of one orthogonal state`,
            { state: src.name, transition: i },
          );
          continue;
        }
      }
      const tr = build();
      transitions.push(tr);
      forkEdges.set(src.name, tr);
      continue;
    }

    if (src.kind === 'entryPoint') {
      if (
        !isTriggerless ||
        kind === 'internal' ||
        targets?.length !== 1 ||
        guard !== undefined
      ) {
        add(
          'invalid-entry-continuation',
          `Entry point "${src.name}" requires one unguarded triggerless transition with a target`,
          {
            state: src.name,
            transition: i,
          },
        );
        continue;
      }
      if (entryContinuations.has(src.name)) {
        add(
          'multiple-entry-continuations',
          `Entry point "${src.name}" declares more than one transition`,
          {
            state: src.name,
            transition: i,
          },
        );
        continue;
      }
      const owner = src.parentRegion.owner;
      if (
        owner === undefined ||
        !isDescendantOrSelf(modelRef, targets[0]!, owner)
      ) {
        add(
          'entry-point-target-outside',
          `Entry point "${src.name}" target "${targets[0]}" must be inside "${owner ?? '?'}"`,
          {
            state: src.name,
            transition: i,
          },
        );
        continue;
      }
      const tr = build();
      transitions.push(tr);
      entryContinuations.set(src.name, tr);
      continue;
    }

    if (src.kind === 'exitPoint') {
      if (
        !isTriggerless ||
        kind === 'internal' ||
        targets?.length !== 1 ||
        guard !== undefined
      ) {
        add(
          'invalid-exit-continuation',
          `Exit point "${src.name}" requires one unguarded triggerless transition with a target`,
          {
            state: src.name,
            transition: i,
          },
        );
        continue;
      }
      if (exitContinuations.has(src.name)) {
        add(
          'multiple-exit-continuations',
          `Exit point "${src.name}" declares more than one transition`,
          {
            state: src.name,
            transition: i,
          },
        );
        continue;
      }
      const owner = src.parentRegion.owner;
      if (
        owner !== undefined &&
        isDescendantOrSelf(modelRef, targets[0]!, owner)
      ) {
        add(
          'exit-point-target-inside',
          `Exit point "${src.name}" target "${targets[0]}" must leave "${owner}"`,
          {
            state: src.name,
            transition: i,
          },
        );
        continue;
      }
      const tr = build();
      transitions.push(tr);
      exitContinuations.set(src.name, tr);
      continue;
    }

    if (src.kind === 'join') {
      if (!isTriggerless || kind === 'internal' || targets?.length !== 1) {
        add(
          'invalid-join-outgoing',
          `Join state "${src.name}" requires triggerless single-target transitions`,
          {
            state: src.name,
            transition: i,
          },
        );
        continue;
      }
      const tr = build();
      transitions.push(tr);
      addBySource(src.name, tr);
      triggerlessTransitions.push(tr);
      continue;
    }

    // normal state / composite / orthogonal
    if (kind === 'internal') {
      if (targets !== undefined) {
        add(
          'internal-with-target',
          `Internal transition #${i} cannot have a target`,
          {
            transition: i,
          },
        );
        continue;
      }
      if (isTriggerless) {
        add(
          'triggerless-internal',
          `Triggerless transition #${i} must have a target`,
          {
            transition: i,
          },
        );
        continue;
      }
    } else {
      if (targets === undefined || targets.length === 0) {
        add('missing-target', `Transition #${i} must have a target`, {
          transition: i,
        });
        continue;
      }
      if (Array.isArray(toValue)) {
        add(
          'invalid-target-list',
          `Transition #${i} only fork transitions may declare multiple targets`,
          {
            transition: i,
          },
        );
        continue;
      }
      if (isTriggerless && targets.length !== 1) {
        add(
          'invalid-target-list',
          `Triggerless transition #${i} must have a single target`,
          {
            transition: i,
          },
        );
        continue;
      }
    }

    const tr = build();
    transitions.push(tr);
    addBySource(src.name, tr);
    if (timer !== undefined) timerTransitions.push(tr);
    if (isTriggerless) triggerlessTransitions.push(tr);
  }

  // ---- pseudo state post checks ----
  for (const node of states.values()) {
    if (node.kind === 'choice' || node.kind === 'junction') {
      const edges = choiceEdges.get(node.name) ?? [];
      if (edges.length === 0) {
        add(
          'missing-choice-fallback',
          `${node.kind} state "${node.name}" has no outgoing transitions`,
          {
            state: node.name,
          },
        );
      } else if (edges[edges.length - 1]!.guard !== undefined) {
        add(
          'missing-choice-fallback',
          `${node.kind} state "${node.name}" must end with an unguarded fallback transition`,
          {
            state: node.name,
          },
        );
      }
    } else if (node.kind === 'fork') {
      if (!forkEdges.has(node.name)) {
        add(
          'missing-fork-transition',
          `Fork state "${node.name}" has no outgoing transition`,
          {
            state: node.name,
          },
        );
      }
    } else if (node.kind === 'entryPoint') {
      if (!entryContinuations.has(node.name)) {
        add(
          'missing-entry-continuation',
          `Entry point "${node.name}" has no continuation transition`,
          {
            state: node.name,
          },
        );
      }
    } else if (node.kind === 'exitPoint') {
      if (!exitContinuations.has(node.name)) {
        add(
          'missing-exit-continuation',
          `Exit point "${node.name}" has no continuation transition`,
          {
            state: node.name,
          },
        );
      }
    } else if (node.kind === 'join') {
      const outgoing = transitionsBySource.get(node.name) ?? [];
      if (outgoing.length === 0) {
        add(
          'missing-join-outgoing',
          `Join state "${node.name}" has no outgoing transition`,
          {
            state: node.name,
          },
        );
      }
    }
  }

  // ---- reachability ----
  const reachableStates = new Set<string>();
  const reachableTransitions = new Set<number>();
  const worklist: string[] = [];

  const markState = (name: string): void => {
    if (!states.has(name) || reachableStates.has(name)) return;
    reachableStates.add(name);
    worklist.push(name);
    let p = parentStateOf(modelRef, name);
    while (p !== undefined) {
      if (reachableStates.has(p)) break;
      reachableStates.add(p);
      worklist.push(p);
      p = parentStateOf(modelRef, p);
    }
  };

  const markAllUnder = (owner: string): void => {
    const node = states.get(owner);
    if (!node) return;
    const visit = (n: StateNode): void => {
      for (const region of n.regions) {
        for (const childName of region.states) {
          markState(childName);
          const child = states.get(childName);
          if (child) visit(child);
        }
      }
    };
    visit(node);
  };

  const markTargets = (tr: CompiledTransition): void => {
    for (const t of tr.targets ?? []) markState(t);
  };

  const drainWorklist = (): void => {
    while (worklist.length > 0) {
      const name = worklist.shift()!;
      const node = states.get(name)!;
      if (node.kind === 'choice' || node.kind === 'junction') {
        for (const edge of choiceEdges.get(name) ?? []) {
          reachableTransitions.add(edge.index);
          markTargets(edge);
        }
      } else if (node.kind === 'history') {
        const def = historyDefaults.get(name);
        if (def) {
          reachableTransitions.add(def.index);
          markTargets(def);
        }
        const owner = node.parentRegion.owner;
        if (owner !== undefined) markAllUnder(owner);
      } else if (node.kind === 'entryPoint') {
        const cont = entryContinuations.get(name);
        if (cont) {
          reachableTransitions.add(cont.index);
          markTargets(cont);
        }
      } else if (node.kind === 'exitPoint') {
        const cont = exitContinuations.get(name);
        if (cont) {
          reachableTransitions.add(cont.index);
          markTargets(cont);
        }
      } else if (node.kind === 'fork') {
        const edge = forkEdges.get(name);
        if (edge) {
          reachableTransitions.add(edge.index);
          markTargets(edge);
        }
      } else {
        if (node.kind === 'composite' || node.kind === 'orthogonal') {
          for (const region of node.regions) markState(region.initial);
        }
        for (const tr of transitionsBySource.get(name) ?? []) {
          reachableTransitions.add(tr.index);
          markTargets(tr);
        }
      }
    }
  };

  if (rootRegion.initial && rootRegion.states.includes(rootRegion.initial)) {
    markState(rootRegion.initial);
  }
  drainWorklist();

  let changed = true;
  while (changed) {
    changed = false;
    for (const jt of joinTransitions) {
      if (reachableTransitions.has(jt.index)) continue;
      if (jt.sources.every((s) => reachableStates.has(s))) {
        reachableTransitions.add(jt.index);
        markTargets(jt);
        drainWorklist();
        changed = true;
      }
    }
  }

  for (const name of states.keys()) {
    if (!reachableStates.has(name)) {
      add(
        'unreachable-state',
        `State "${name}" is not reachable from the initial configuration`,
        {
          state: name,
        },
      );
    }
  }
  for (const tr of transitions) {
    if (!reachableTransitions.has(tr.index)) {
      add('dead-transition', `Transition #${tr.index} is never triggered`, {
        transition: tr.index,
      });
    }
  }

  if (diagnostics.length > 0) fail();

  if (cfg.transitionConflictPolicy !== undefined) {
    if (
      cfg.transitionConflictPolicy !== 'CHILD' &&
      cfg.transitionConflictPolicy !== 'PARENT'
    ) {
      add(
        'invalid-conflict-policy',
        'transitionConflictPolicy must be "CHILD" or "PARENT"',
      );
      fail();
    }
  }
  if (cfg.autoStartup !== undefined && typeof cfg.autoStartup !== 'boolean') {
    add('invalid-auto-startup', 'autoStartup must be a boolean');
    fail();
  }
  if (cfg.id !== undefined && typeof cfg.id !== 'string') {
    add('invalid-id', 'id must be a string');
    fail();
  }

  const model: CompiledModel = {
    id: typeof cfg.id === 'string' ? cfg.id : undefined,
    autoStartup: cfg.autoStartup === true,
    conflictPolicy:
      cfg.transitionConflictPolicy === 'PARENT' ? 'PARENT' : 'CHILD',
    eventNames,
    eventTokens,
    rootRegion,
    states,
    transitions,
    transitionsBySource,
    choiceEdges,
    historyDefaults,
    forkEdges,
    entryContinuations,
    exitContinuations,
    joinTransitions,
    triggerlessTransitions,
    timerTransitions,
  };
  return model;
}
