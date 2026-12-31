import { describe, expect, test } from '@rstest/core';
import {
  createMachine,
  dataType,
  ExecutionError,
  event,
  ModelError,
  RestoreError,
  StateMachineError,
  setup,
} from '../src/index';

type OrderData = { retries: number; paid: boolean };

function orderSetup() {
  return setup({
    data: dataType<OrderData>(),
    events: {
      PAY: event<{ amount: number }>(),
      CANCEL: event(),
    },
  });
}

function orderDefinition() {
  const s = orderSetup();
  return s.defineMachine({
    initial: 'idle',
    states: {
      idle: {},
      paying: {},
      done: {},
    },
    transitions: [
      s.on('PAY').from('idle').to('paying'),
      s.on('CANCEL').from('paying').to('done'),
    ],
  });
}

describe('basic lifecycle and transitions', () => {
  test('machine starts idle and enters the initial state on start()', () => {
    const def = orderDefinition();
    const machine = createMachine(def, { data: { retries: 0, paid: false } });

    expect(machine.status).toBe('idle');
    expect(machine.state).toEqual([]);
    expect(machine.matches('idle')).toBe(false);
    expect(machine.data).toEqual({ retries: 0, paid: false });

    const result = machine.start();
    expect(result).toEqual({ status: 'started' });
    expect(machine.status).toBe('running');
    expect(machine.state).toEqual(['idle']);
    expect(machine.matches('idle')).toBe(true);
    expect(machine.matches('paying')).toBe(false);
  });

  test('sendEvent transitions and reports accepted', () => {
    const def = orderDefinition();
    const machine = createMachine(def, { data: { retries: 0, paid: false } });
    machine.start();

    const result = machine.sendEvent({ type: 'PAY', payload: { amount: 10 } });
    expect(result.status).toBe('accepted');
    if (result.status === 'accepted') {
      expect(result.transitions).toHaveLength(1);
      expect(result.transitions[0]?.transition.event).toBe('PAY');
      expect(result.transitions[0]?.transition.from).toBe('idle');
      expect(result.transitions[0]?.transition.to).toBe('paying');
    }
    expect(machine.state).toEqual(['paying']);

    const second = machine.sendEvent({ type: 'CANCEL' });
    expect(second.status).toBe('accepted');
    expect(machine.state).toEqual(['done']);
  });

  test('sendEvent before start returns notRunning', () => {
    const def = orderDefinition();
    const machine = createMachine(def, { data: { retries: 0, paid: false } });
    expect(machine.sendEvent({ type: 'PAY', payload: { amount: 1 } })).toEqual({
      status: 'notRunning',
    });
  });

  test('denied without transition reports noTransition', () => {
    const def = orderDefinition();
    const machine = createMachine(def, { data: { retries: 0, paid: false } });
    machine.start();

    expect(machine.sendEvent({ type: 'CANCEL' })).toEqual({
      status: 'denied',
      reason: 'noTransition',
    });
    expect(machine.state).toEqual(['idle']);
  });
});

describe('guards, actions and context', () => {
  test('guard reads typed data and event payload; rejected guard reports guardRejected', () => {
    const s = setup({
      data: dataType<{ threshold: number }>(),
      events: { PAY: event<{ amount: number }>() },
    });
    const guardContexts: Array<{ amount: number; threshold: number }> = [];
    const def = s.defineMachine({
      initial: 'idle',
      states: { idle: {}, paying: {} },
      transitions: [
        s
          .on('PAY')
          .from('idle')
          .to('paying')
          .guard((ctx) => {
            guardContexts.push({
              amount: ctx.event.payload.amount,
              threshold: ctx.data.threshold,
            });
            return ctx.event.payload.amount > ctx.data.threshold;
          }),
      ],
    });
    const machine = createMachine(def, { data: { threshold: 5 } });
    machine.start();

    const denied = machine.sendEvent({ type: 'PAY', payload: { amount: 3 } });
    expect(denied).toEqual({ status: 'denied', reason: 'guardRejected' });
    expect(machine.state).toEqual(['idle']);
    expect(guardContexts).toEqual([{ amount: 3, threshold: 5 }]);

    const accepted = machine.sendEvent({ type: 'PAY', payload: { amount: 7 } });
    expect(accepted.status).toBe('accepted');
    expect(machine.state).toEqual(['paying']);
    expect(guardContexts).toEqual([
      { amount: 3, threshold: 5 },
      { amount: 7, threshold: 5 },
    ]);
  });

  test('actions update data atomically and see updated data in later actions', () => {
    const s = setup({
      data: dataType<{ log: string[]; retries: number }>(),
      events: { GO: event() },
    });
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, b: {} },
      transitions: [
        s
          .on('GO')
          .from('a')
          .to('b')
          .action([
            (ctx) => {
              ctx.updateData((d) => ({ ...d, log: [...d.log, 'first'] }));
            },
            (ctx) => {
              ctx.setData({
                log: [...ctx.data.log, 'second'],
                retries: ctx.data.retries + 1,
              });
            },
          ]),
      ],
    });
    const machine = createMachine(def, { data: { log: [], retries: 0 } });
    machine.start();

    expect(machine.sendEvent({ type: 'GO' }).status).toBe('accepted');
    expect(machine.data).toEqual({ log: ['first', 'second'], retries: 1 });
  });

  test('context exposes transition metadata and stage', () => {
    const s = setup({
      data: dataType<{ n: number }>(),
      events: { GO: event() },
    });
    const stages: string[] = [];
    const def = s.defineMachine({
      initial: 'a',
      states: {
        a: {
          exit: (ctx) => {
            stages.push(
              `exit:${ctx.stage}:${ctx.state}:${ctx.source}->${ctx.target}`,
            );
          },
        },
        b: {
          entry: (ctx) => {
            stages.push(
              `entry:${ctx.stage}:${ctx.state}:${ctx.source}->${ctx.target}`,
            );
            expect(ctx.transition?.event).toBe('GO');
          },
        },
      },
      transitions: [
        s
          .on('GO')
          .from('a')
          .to('b')
          .action((ctx) => {
            expect(ctx.stage).toBe('transition');
            expect(ctx.source).toBe('a');
            expect(ctx.target).toBe('b');
            expect(ctx.state).toBeUndefined();
            expect(ctx.event.type).toBe('GO');
            stages.push('action:transition');
          }),
      ],
    });
    const machine = createMachine(def, { data: { n: 0 } });
    machine.start();
    expect(machine.sendEvent({ type: 'GO' }).status).toBe('accepted');
    expect(stages).toEqual([
      'exit:stateExit:a:a->b',
      'action:transition',
      'entry:stateEntry:b:a->b',
    ]);
  });

  test('internal transition runs action without exit or entry', () => {
    const s = setup({
      data: dataType<{ count: number }>(),
      events: { PING: event() },
    });
    const events: string[] = [];
    const def = s.defineMachine({
      initial: 'a',
      states: {
        a: {
          exit: () => {
            events.push('exit');
          },
          entry: () => {
            events.push('entry');
          },
        },
      },
      transitions: [
        s
          .on('PING')
          .from('a')
          .internal()
          .action((ctx) => {
            events.push('action');
            ctx.updateData((d) => ({ count: d.count + 1 }));
          }),
      ],
    });
    const machine = createMachine(def, { data: { count: 0 } });
    machine.start();
    expect(events).toEqual(['entry']);

    const result = machine.sendEvent({ type: 'PING' });
    expect(result.status).toBe('accepted');
    if (result.status === 'accepted') {
      expect(result.transitions[0]?.transition.kind).toBe('internal');
    }
    expect(machine.state).toEqual(['a']);
    expect(machine.data).toEqual({ count: 1 });
    expect(events).toEqual(['entry', 'action']);
  });
});

describe('atomic error handling', () => {
  test('action error rolls back state and data and runs transition errorAction', () => {
    const s = setup({
      data: dataType<{ log: string[] }>(),
      events: { GO: event() },
    });
    let errorActionData: string[] | undefined;
    let errorActionStage: string | undefined;
    let errorActionError: unknown;
    const def = s.defineMachine({
      initial: 'a',
      states: {
        a: {
          exit: (ctx) => {
            ctx.updateData((d) => ({ log: [...d.log, 'exit'] }));
          },
        },
        b: {
          entry: (ctx) => {
            ctx.updateData((d) => ({ log: [...d.log, 'entry'] }));
          },
        },
      },
      transitions: [
        s
          .on('GO')
          .from('a')
          .to('b')
          .action((ctx) => {
            ctx.updateData((d) => ({ log: [...d.log, 'action'] }));
            throw new Error('boom');
          })
          .errorAction((ctx) => {
            errorActionData = [...ctx.data.log];
            errorActionStage = ctx.failedStage;
            errorActionError = ctx.error;
            ctx.updateData((d) => ({ log: [...d.log, 'error-action'] }));
          }),
      ],
    });
    const machine = createMachine(def, { data: { log: [] } });
    machine.start();

    const result = machine.sendEvent({ type: 'GO' });
    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.error).toBeInstanceOf(ExecutionError);
      expect(result.error.code).toBe('ACTION_ERROR');
      expect((result.error.cause as Error).message).toBe('boom');
    }
    // error action sees working data at point of failure
    expect(errorActionData).toEqual(['exit', 'action']);
    expect(errorActionStage).toBe('transition');
    expect((errorActionError as Error).message).toBe('boom');
    // everything rolled back
    expect(machine.state).toEqual(['a']);
    expect(machine.data).toEqual({ log: [] });
    expect(machine.status).toBe('running');
  });

  test('guard error aborts atomically without running errorAction', () => {
    const s = setup({ events: { GO: event() } });
    let errorActions = 0;
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, b: {} },
      transitions: [
        s
          .on('GO')
          .from('a')
          .to('b')
          .guard(() => {
            throw new Error('guard failed');
          })
          .errorAction(() => {
            errorActions += 1;
          }),
      ],
    });
    const machine = createMachine(def);
    machine.start();

    const result = machine.sendEvent({ type: 'GO' });
    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.error.code).toBe('GUARD_ERROR');
      expect((result.error.cause as Error).message).toBe('guard failed');
    }
    expect(errorActions).toBe(0);
    expect(machine.state).toEqual(['a']);
  });

  test('entry error runs state entry errorAction and rolls back', () => {
    const s = setup({
      data: dataType<{ n: number }>(),
      events: { GO: event() },
    });
    let entryErrorRan = 0;
    const def = s.defineMachine({
      initial: 'a',
      states: {
        a: {},
        b: {
          entry: () => {
            throw new Error('entry failed');
          },
          entryError: (ctx) => {
            entryErrorRan += 1;
            expect(ctx.failedStage).toBe('stateEntry');
            expect(ctx.state).toBe('b');
            expect((ctx.error as Error).message).toBe('entry failed');
          },
        },
      },
      transitions: [s.on('GO').from('a').to('b')],
    });
    const machine = createMachine(def, { data: { n: 0 } });
    machine.start();
    const result = machine.sendEvent({ type: 'GO' });
    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.error.code).toBe('ACTION_ERROR');
    }
    expect(entryErrorRan).toBe(1);
    expect(machine.state).toEqual(['a']);
  });
});

describe('listeners', () => {
  test('listeners observe committed transitions in deterministic order', () => {
    const s = setup({
      data: dataType<{ paid: boolean }>(),
      events: { PAY: event(), CANCEL: event() },
    });
    const def = s.defineMachine({
      initial: 'idle',
      states: {
        idle: {},
        paying: {
          entry: (ctx) => {
            ctx.updateData((d) => ({ ...d, paid: true }));
          },
        },
        done: {},
      },
      transitions: [
        s.on('PAY').from('idle').to('paying'),
        s.on('CANCEL').from('paying').to('done'),
      ],
    });
    const calls: string[] = [];
    const machine = createMachine(def, {
      data: { paid: false },
      listeners: [
        {
          stateMachineStarted: () => calls.push('started'),
          stateExited: (state) => calls.push(`exit:${state}`),
          transition: (t) => calls.push(`transition:${t.transition.event}`),
          stateEntered: (state) => calls.push(`enter:${state}`),
          stateChanged: (from, to) =>
            calls.push(`changed:${from.join(',')}>${to.join(',')}`),
          extendedStateChanged: (key, value) =>
            calls.push(`data:${String(key)}=${String(value)}`),
          stateMachineStopped: () => calls.push('stopped'),
          eventNotAccepted: (e, reason) =>
            calls.push(`denied:${e.type}:${reason}`),
          stateMachineError: (e) => calls.push(`error:${e.code}`),
        },
      ],
    });
    machine.start();
    expect(calls).toEqual(['started', 'enter:idle', 'changed:>idle']);

    calls.length = 0;
    machine.sendEvent({ type: 'CANCEL' });
    expect(calls).toEqual(['denied:CANCEL:noTransition']);

    calls.length = 0;
    machine.sendEvent({ type: 'PAY' });
    expect(calls).toEqual([
      'exit:idle',
      'transition:PAY',
      'enter:paying',
      'changed:idle>paying',
      'data:paid=true',
    ]);
  });

  test('subscribe returns unsubscribe; listener exceptions are isolated and surfaced', () => {
    const s = setup({ events: { GO: event() } });
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, b: {} },
      transitions: [s.on('GO').from('a').to('b')],
    });
    const errors: string[] = [];
    const calls: string[] = [];
    const machine = createMachine(def, {
      listeners: [
        {
          stateEntered: () => {
            throw new Error('listener boom');
          },
          stateMachineError: (e) => errors.push(e.code),
          transition: () => calls.push('transition'),
        },
      ],
    });
    machine.start();
    // listener error did not prevent start
    expect(machine.status).toBe('running');
    expect(errors).toEqual(['LISTENER_ERROR']);

    errors.length = 0;
    const unsubscribe = machine.subscribe({
      stateMachineError: (e) => errors.push(`sub:${e.code}`),
      transition: () => calls.push('sub-transition'),
    });
    machine.sendEvent({ type: 'GO' });
    expect(machine.state).toEqual(['b']);
    expect(errors).toContain('LISTENER_ERROR');
    expect(calls).toContain('sub-transition');

    calls.length = 0;
    unsubscribe();
    machine.sendEvent({ type: 'GO' });
    expect(calls).not.toContain('sub-transition');
  });
});

describe('reentrancy queue', () => {
  test('sendEvent called inside an action is queued and processed after the current event', () => {
    const s = setup({
      data: dataType<{ trace: string[] }>(),
      events: { FIRST: event(), SECOND: event() },
    });
    let machineRef:
      | { sendEvent(event: { type: 'SECOND' }): unknown }
      | undefined;
    let queuedResult: unknown;
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, b: {}, c: {} },
      transitions: [
        s
          .on('FIRST')
          .from('a')
          .to('b')
          .action((ctx) => {
            ctx.updateData((d) => ({ trace: [...d.trace, 'first-action'] }));
            queuedResult = machineRef?.sendEvent({ type: 'SECOND' });
          }),
        s
          .on('SECOND')
          .from('b')
          .to('c')
          .action((ctx) => {
            ctx.updateData((d) => ({ trace: [...d.trace, 'second-action'] }));
          }),
      ],
    });
    const machine = createMachine(def, { data: { trace: [] } });
    machineRef = machine;
    const trace: string[] = [];
    machine.subscribe({
      transition: (t) => trace.push(`transition:${t.transition.event}`),
    });
    machine.start();

    const result = machine.sendEvent({ type: 'FIRST' });
    expect(result.status).toBe('accepted');
    expect(queuedResult).toEqual({ status: 'queued' });
    expect(machine.state).toEqual(['c']);
    expect(machine.data).toEqual({ trace: ['first-action', 'second-action'] });
    expect(trace).toEqual(['transition:FIRST', 'transition:SECOND']);
  });
});

describe('stop, restart and notRunning behavior', () => {
  test('stop keeps last state for queries, cancels running and restarts from initial', () => {
    const def = orderDefinition();
    const machine = createMachine(def, { data: { retries: 0, paid: false } });
    const calls: string[] = [];
    machine.subscribe({
      stateMachineStarted: () => calls.push('started'),
      stateMachineStopped: () => calls.push('stopped'),
      stateEntered: (s) => calls.push(`enter:${s}`),
      stateExited: (s) => calls.push(`exit:${s}`),
    });
    machine.start();
    machine.sendEvent({ type: 'PAY', payload: { amount: 1 } });
    expect(machine.state).toEqual(['paying']);

    calls.length = 0;
    machine.stop();
    expect(machine.status).toBe('stopped');
    expect(machine.state).toEqual(['paying']);
    expect(machine.data).toEqual({ retries: 0, paid: false });
    // stop does not execute exit actions
    expect(calls).toEqual(['stopped']);
    expect(machine.sendEvent({ type: 'CANCEL' })).toEqual({
      status: 'notRunning',
    });

    calls.length = 0;
    expect(machine.start()).toEqual({ status: 'started' });
    expect(machine.status).toBe('running');
    expect(machine.state).toEqual(['idle']);
    expect(calls).toEqual(['started', 'enter:idle']);
  });

  test('start when already running is idempotent', () => {
    const def = orderDefinition();
    const machine = createMachine(def, { data: { retries: 0, paid: false } });
    let started = 0;
    machine.subscribe({ stateMachineStarted: () => (started += 1) });
    machine.start();
    expect(machine.start()).toEqual({ status: 'started' });
    expect(started).toBe(1);
  });

  test('autoStartup starts the machine on creation', () => {
    const s = orderSetup();
    const def = s.defineMachine({
      initial: 'idle',
      autoStartup: true,
      states: { idle: {} },
      transitions: [],
    });
    const machine = createMachine(def, { data: { retries: 0, paid: false } });
    expect(machine.status).toBe('running');
    expect(machine.state).toEqual(['idle']);
  });
});

describe('snapshots', () => {
  test('snapshot captures status, states and data; restore is silent hydration', () => {
    const s = setup({
      data: dataType<{ paid: boolean }>(),
      events: { PAY: event() },
    });
    let entryCalls = 0;
    const def = s.defineMachine({
      id: 'order',
      initial: 'idle',
      states: {
        idle: { entry: () => (entryCalls += 1) },
        paying: { entry: () => (entryCalls += 2) },
      },
      transitions: [s.on('PAY').from('idle').to('paying')],
    });
    const machine = createMachine(def, { data: { paid: false } });
    machine.start();
    machine.sendEvent({ type: 'PAY' });
    const entriesBeforeSnapshot = entryCalls;
    const snap = machine.snapshot();
    expect(snap).toEqual({
      definitionId: 'order',
      status: 'running',
      states: ['paying'],
      data: { paid: false },
      history: {},
      deferred: [],
    });

    const calls: string[] = [];
    const restored = createMachine(def, {
      snapshot: JSON.parse(JSON.stringify(snap)),
      listeners: [
        {
          stateEntered: (st) => calls.push(`enter:${st}`),
          stateMachineStarted: () => calls.push('started'),
          stateMachineStopped: () => calls.push('stopped'),
        },
      ],
    });
    expect(restored.status).toBe('running');
    expect(restored.state).toEqual(['paying']);
    expect(restored.data).toEqual({ paid: false });
    expect(entryCalls).toBe(entriesBeforeSnapshot);
    expect(calls).toEqual([]);
    // restored running machine accepts events
    expect(restored.sendEvent({ type: 'PAY' })).toEqual({
      status: 'denied',
      reason: 'noTransition',
    });
  });

  test('restoring a snapshot from a definition with different id throws RestoreError', () => {
    const s = setup({ events: { GO: event() } });
    const defA = s.defineMachine({
      id: 'a',
      initial: 's',
      states: { s: {} },
      transitions: [],
    });
    const defB = s.defineMachine({
      id: 'b',
      initial: 's',
      states: { s: {} },
      transitions: [],
    });
    const machine = createMachine(defA);
    machine.start();
    const snap = machine.snapshot();
    expect(() => createMachine(defB, { snapshot: snap })).toThrow(RestoreError);
  });

  test('invalid snapshots throw RestoreError', () => {
    const s = setup({ events: { GO: event() } });
    const def = s.defineMachine({
      initial: 's',
      states: { s: {} },
      transitions: [],
    });
    const machine = createMachine(def);
    machine.start();
    const snap = machine.snapshot();
    expect(() =>
      createMachine(def, {
        snapshot: { ...snap, states: ['unknown' as never] },
      }),
    ).toThrow(RestoreError);
    expect(() =>
      createMachine(def, { snapshot: { ...snap, status: 'bogus' as never } }),
    ).toThrow(RestoreError);
  });
});

describe('model validation', () => {
  test('missing initial state throws ModelError with diagnostics', () => {
    const s = setup({ events: { GO: event() } });
    let error: unknown;
    try {
      s.defineMachine({
        initial: 'missing',
        states: { a: {} },
        transitions: [],
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ModelError);
    expect((error as ModelError).code).toBe('MODEL_INVALID');
    const codes = (error as ModelError).diagnostics.map((d) => d.code);
    expect(codes).toContain('initial-not-found');
  });

  test('unreachable states are rejected', () => {
    const s = setup({ events: { GO: event() } });
    let error: unknown;
    try {
      s.defineMachine({
        initial: 'a',
        states: { a: {}, lonely: {} },
        transitions: [],
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ModelError);
    const codes = (error as ModelError).diagnostics.map((d) => d.code);
    expect(codes).toContain('unreachable-state');
    expect(
      (error as ModelError).diagnostics.some((d) => d.state === 'lonely'),
    ).toBe(true);
  });

  test('transformers must not mix event and timer triggers (runtime guard for JS callers)', () => {
    const s = setup({ events: { GO: event() } });
    const badDraft = {
      kind: 'external',
      from: 'a',
      to: 'b',
      event: 'GO',
      timer: { every: 10 },
      actions: [],
    };
    expect(() =>
      s.defineMachine({
        initial: 'a',
        states: { a: {}, b: {} },
        transitions: [badDraft as never],
      }),
    ).toThrow(ModelError);
  });
});

describe('error classes', () => {
  test('StateMachineError hierarchy', () => {
    const modelError = new ModelError([{ code: 'x', message: 'bad' }]);
    expect(modelError).toBeInstanceOf(StateMachineError);
    expect(modelError.code).toBe('MODEL_INVALID');
    const restoreError = new RestoreError('nope');
    expect(restoreError).toBeInstanceOf(StateMachineError);
    expect(restoreError.code).toBe('RESTORE_INVALID');
    const execError = new ExecutionError({
      code: 'GUARD_ERROR',
      message: 'boom',
      cause: new Error('x'),
    });
    expect(execError).toBeInstanceOf(StateMachineError);
    expect(execError.code).toBe('GUARD_ERROR');
  });
});
