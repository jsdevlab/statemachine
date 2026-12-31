import { describe, expect, test } from '@rstest/core';
import {
  createMachine,
  dataType,
  ExecutionError,
  event,
  ModelError,
  RestoreError,
  type StateMachineInterceptor,
  setup,
} from '../src/index';

describe('interceptors', () => {
  test('preEvent can rewrite events before selection', () => {
    const s = setup({
      data: dataType<{ seen: number[] }>(),
      events: { PAY: event<{ amount: number }>() },
    });
    const def = s.defineMachine({
      initial: 'idle',
      states: { idle: {}, paid: {} },
      transitions: [
        s
          .on('PAY')
          .from('idle')
          .to('paid')
          .action((ctx) =>
            ctx.updateData((d) => ({
              seen: [...d.seen, ctx.event.payload.amount],
            })),
          ),
      ],
    });
    const machine = createMachine(def, {
      data: { seen: [] },
      interceptors: [
        {
          preEvent: (ev) => ({
            type: 'PAY',
            payload: { amount: ev.payload.amount * 2 },
          }),
        },
      ],
    });
    machine.start();
    expect(
      machine.sendEvent({ type: 'PAY', payload: { amount: 5 } }).status,
    ).toBe('accepted');
    expect(machine.data).toEqual({ seen: [10] });
  });

  test('preEvent returning undefined denies the event as intercepted', () => {
    const s = setup({ events: { GO: event() } });
    const denied: string[] = [];
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, b: {} },
      transitions: [s.on('GO').from('a').to('b')],
    });
    const machine = createMachine(def, {
      listeners: [
        {
          eventNotAccepted: (ev, reason) => denied.push(`${ev.type}:${reason}`),
        },
      ],
      interceptors: [{ preEvent: () => undefined }],
    });
    machine.start();
    expect(machine.sendEvent({ type: 'GO' })).toEqual({
      status: 'denied',
      reason: 'intercepted',
    });
    expect(machine.state).toEqual(['a']);
    expect(denied).toEqual(['GO:intercepted']);
  });

  test('beforeCommit receives the proposed snapshot and can veto by throwing', () => {
    const s = setup({
      data: dataType<{ n: number }>(),
      events: { GO: event() },
    });
    let errorActionRan = 0;
    const errors: string[] = [];
    const def = s.defineMachine({
      initial: 'a',
      states: {
        a: { entry: (ctx) => ctx.updateData((d) => ({ n: d.n + 1 })) },
        b: {},
      },
      transitions: [
        s
          .on('GO')
          .from('a')
          .to('b')
          .errorAction(() => {
            errorActionRan += 1;
          }),
      ],
    });
    const seenNext: Array<{ status: string; states: readonly string[] }> = [];
    let blocking = false;
    const machine = createMachine(def, {
      data: { n: 0 },
      listeners: [{ stateMachineError: (e) => errors.push(e.code) }],
      interceptors: [
        {
          beforeCommit: (next) => {
            seenNext.push({ status: next.status, states: next.states });
            if (blocking) throw new Error('persist failed');
          },
        },
      ],
    });
    machine.start();
    // start also goes through beforeCommit, so reset tracking after start
    seenNext.length = 0;
    errorActionRan = 0;
    errors.length = 0;
    blocking = true;

    const result = machine.sendEvent({ type: 'GO' });
    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.error.code).toBe('INTERCEPTOR_ERROR');
      expect((result.error.cause as Error).message).toBe('persist failed');
    }
    expect(seenNext).toEqual([{ status: 'running', states: ['b'] }]);
    expect(errorActionRan).toBe(1);
    expect(errors).toEqual(['INTERCEPTOR_ERROR']);
    expect(machine.state).toEqual(['a']);
    expect(machine.data).toEqual({ n: 1 });
  });

  test('beforeCommit can persist the next snapshot (persist recipe)', () => {
    const s = setup({
      data: dataType<{ count: number }>(),
      events: { INC: event() },
    });
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, b: {} },
      transitions: [
        s.on('INC').from('a').to('b'),
        s.on('INC').from('b').to('a'),
      ],
    });
    const storage = new Map<string, unknown>();
    const machine = createMachine(def, {
      data: { count: 0 },
      interceptors: [
        {
          beforeCommit: (next) => {
            storage.set('order', next);
          },
        },
      ],
    });
    machine.start();
    machine.sendEvent({ type: 'INC' });
    const stored = storage.get('order') as { states: readonly string[] };
    expect(stored.states).toEqual(['b']);
  });

  test('afterCommit errors are isolated and do not roll back the commit', () => {
    const s = setup({ events: { GO: event() } });
    const errors: string[] = [];
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, b: {} },
      transitions: [s.on('GO').from('a').to('b')],
    });
    let afterCalls = 0;
    const machine = createMachine(def, {
      listeners: [{ stateMachineError: (e) => errors.push(e.code) }],
      interceptors: [
        {
          afterCommit: () => {
            afterCalls += 1;
            if (afterCalls > 1) throw new Error('after boom');
          },
        },
      ],
    });
    machine.start();
    errors.length = 0;
    const result = machine.sendEvent({ type: 'GO' });
    expect(result.status).toBe('accepted');
    expect(machine.state).toEqual(['b']);
    expect(errors).toEqual(['INTERCEPTOR_ERROR']);
  });

  test('deferral commits invoke beforeCommit/afterCommit with the proposed snapshot', () => {
    const s = setup({
      data: dataType<{ log: string[] }>(),
      events: { START: event(), PAY: event<{ n: number }>() },
    });
    const def = s.defineMachine({
      initial: 'idle',
      states: { idle: {}, working: { defer: ['PAY'] } },
      transitions: [s.on('START').from('idle').to('working')],
    });
    const before: Array<{ deferred: readonly unknown[]; event: unknown }> = [];
    let afterCount = 0;
    const machine = createMachine(def, {
      data: { log: [] },
      interceptors: [
        {
          beforeCommit: (next, changes) => {
            before.push({ deferred: next.deferred, event: changes.event });
          },
          afterCommit: () => {
            afterCount += 1;
          },
        },
      ],
    });
    machine.start();
    machine.sendEvent({ type: 'START' });
    before.length = 0;
    afterCount = 0;

    const result = machine.sendEvent({ type: 'PAY', payload: { n: 1 } });
    expect(result).toEqual({ status: 'deferred' });
    expect(before).toEqual([
      {
        deferred: [{ type: 'PAY', payload: { n: 1 } }],
        event: { type: 'PAY', payload: { n: 1 } },
      },
    ]);
    expect(afterCount).toBe(1);
  });

  test('beforeCommit can veto a deferral without changing the deferred queue', () => {
    const s = setup({
      events: { START: event(), PAY: event() },
    });
    const def = s.defineMachine({
      initial: 'idle',
      states: { idle: {}, working: { defer: ['PAY'] } },
      transitions: [s.on('START').from('idle').to('working')],
    });
    let blocking = false;
    let afterCount = 0;
    const errors: string[] = [];
    const machine = createMachine(def, {
      listeners: [{ stateMachineError: (e) => errors.push(e.code) }],
      interceptors: [
        {
          beforeCommit: () => {
            if (blocking) throw new Error('veto defer');
          },
          afterCommit: () => {
            afterCount += 1;
          },
        },
      ],
    });
    machine.start();
    machine.sendEvent({ type: 'START' });
    blocking = true;
    afterCount = 0;
    errors.length = 0;

    const result = machine.sendEvent({ type: 'PAY' });
    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.error.code).toBe('INTERCEPTOR_ERROR');
      expect((result.error.cause as Error).message).toBe('veto defer');
    }
    expect(machine.snapshot().deferred).toEqual([]);
    expect(afterCount).toBe(0);
    expect(errors).toEqual(['INTERCEPTOR_ERROR']);
  });

  test('deferred events are not passed through preEvent twice', () => {
    const s = setup({
      data: dataType<{ seen: number[] }>(),
      events: {
        START: event(),
        NEXT: event(),
        PAY: event<{ amount: number }>(),
      },
    });
    const def = s.defineMachine({
      initial: 'idle',
      states: {
        idle: {},
        working: {
          defer: ['PAY'],
          initial: 'step1',
          states: { step1: {}, step2: {} },
        },
      },
      transitions: [
        s.on('START').from('idle').to('working'),
        s.on('NEXT').from('step1').to('step2'),
        s
          .on('PAY')
          .from('step2')
          .internal()
          .action((ctx) =>
            ctx.updateData((d) => ({
              seen: [...d.seen, ctx.event.payload.amount],
            })),
          ),
      ],
    });
    let interceptCalls = 0;
    const machine = createMachine(def, {
      data: { seen: [] },
      interceptors: [
        {
          preEvent: (ev) => {
            interceptCalls += 1;
            return ev.type === 'PAY'
              ? { type: 'PAY', payload: { amount: ev.payload.amount * 2 } }
              : ev;
          },
        },
      ],
    });
    machine.start();
    machine.sendEvent({ type: 'START' });
    machine.sendEvent({ type: 'PAY', payload: { amount: 5 } });
    expect(interceptCalls).toBe(2);
    machine.sendEvent({ type: 'NEXT' });
    expect(machine.data).toEqual({ seen: [10] });
    expect(interceptCalls).toBe(3);
  });

  test('interceptors run in declaration order and receive onError', () => {
    const s = setup({ events: { GO: event() } });
    const calls: string[] = [];
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, b: {} },
      transitions: [
        s
          .on('GO')
          .from('a')
          .to('b')
          .action(() => {
            throw new Error('action boom');
          }),
      ],
    });
    const interceptor: StateMachineInterceptor<never, never, never> = {
      preEvent: (ev: never) => {
        calls.push('pre');
        return ev;
      },
      onError: (e) => calls.push(`onError:${e.code}`),
    };
    const machine = createMachine(def, {
      interceptors: [
        interceptor as never,
        {
          preEvent: (ev: any) => {
            calls.push('pre2');
            return ev;
          },
          onError: (e: any) => calls.push(`onError2:${e.code}`),
        } as never,
      ],
    });
    machine.start();
    calls.length = 0;
    machine.sendEvent({ type: 'GO' });
    expect(calls).toEqual([
      'pre',
      'pre2',
      'onError:ACTION_ERROR',
      'onError2:ACTION_ERROR',
    ]);
  });
});

describe('listener details and lifecycle edge cases', () => {
  test('lifecycle info includes machineId and state', () => {
    const s = setup({ events: { GO: event() } });
    const infos: string[] = [];
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, b: {} },
      transitions: [s.on('GO').from('a').to('b')],
    });
    const machine = createMachine(def, {
      machineId: 'order-1',
      listeners: [
        {
          stateMachineStarted: (info) =>
            infos.push(
              `start:${info.machineId}:${info.status}:${info.state.join(',')}`,
            ),
          stateMachineStopped: (info) =>
            infos.push(
              `stop:${info.machineId}:${info.status}:${info.state.join(',')}`,
            ),
        },
      ],
    });
    machine.start();
    machine.sendEvent({ type: 'GO' });
    machine.stop();
    expect(infos).toEqual([
      'start:order-1:running:a',
      'stop:order-1:stopped:b',
    ]);
  });

  test('multiple listeners are called in registration order for each occurrence', () => {
    const s = setup({ events: { GO: event() } });
    const calls: string[] = [];
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, b: {} },
      transitions: [s.on('GO').from('a').to('b')],
    });
    const machine = createMachine(def);
    machine.subscribe({ stateEntered: (st) => calls.push(`L1:${st}`) });
    machine.subscribe({ stateEntered: (st) => calls.push(`L2:${st}`) });
    machine.start();
    machine.sendEvent({ type: 'GO' });
    expect(calls).toEqual(['L1:a', 'L2:a', 'L1:b', 'L2:b']);
  });

  test('extendedStateChanged reports added, changed and removed top-level keys', () => {
    const s = setup({
      data: dataType<{ a: number; b?: number; c: string }>(),
      events: { GO: event() },
    });
    const changes: string[] = [];
    const def = s.defineMachine({
      initial: 's1',
      states: { s1: {}, s2: {} },
      transitions: [
        s
          .on('GO')
          .from('s1')
          .to('s2')
          .action((ctx) =>
            ctx.setData({ a: 1, c: 'x' } as {
              a: number;
              b?: number;
              c: string;
            }),
          ),
      ],
    });
    const machine = createMachine(def, {
      data: { a: 1, b: 2, c: 'y' },
      listeners: [
        {
          extendedStateChanged: (key, value) =>
            changes.push(`${String(key)}=${String(value)}`),
        },
      ],
    });
    machine.start();
    machine.sendEvent({ type: 'GO' });
    expect(changes).toEqual(['b=undefined', 'c=x']);
  });

  test('start failure returns error, stays idle and does not emit stateMachineStarted', () => {
    const s = setup({ events: {} });
    const calls: string[] = [];
    const def = s.defineMachine({
      initial: 'a',
      states: {
        a: {
          entry: () => {
            throw new Error('start boom');
          },
        },
      },
      transitions: [],
    });
    const machine = createMachine(def, {
      listeners: [
        {
          stateMachineStarted: () => calls.push('started'),
          stateMachineError: (e) => calls.push(`error:${e.code}`),
        },
      ],
    });
    const result = machine.start();
    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.error.code).toBe('ACTION_ERROR');
      expect((result.error.cause as Error).message).toBe('start boom');
    }
    expect(machine.status).toBe('idle');
    expect(machine.state).toEqual([]);
    expect(calls).toEqual(['error:ACTION_ERROR']);
  });

  test('autoStartup failure throws ExecutionError from createMachine', () => {
    const s = setup({ events: {} });
    const def = s.defineMachine({
      initial: 'a',
      autoStartup: true,
      states: {
        a: {
          entry: () => {
            throw new Error('auto boom');
          },
        },
      },
      transitions: [],
    });
    expect(() => createMachine(def)).toThrow(ExecutionError);
  });

  test('stop requested inside an action takes effect at the queue boundary and drops later queued events', () => {
    const s = setup({ events: { FIRST: event(), SECOND: event() } });
    let machineRef:
      | { stop(): void; sendEvent(e: { type: 'SECOND' }): unknown }
      | undefined;
    let queued: unknown;
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, b: {}, c: {} },
      transitions: [
        s
          .on('FIRST')
          .from('a')
          .to('b')
          .action(() => {
            machineRef?.stop();
            queued = machineRef?.sendEvent({ type: 'SECOND' });
          }),
        s.on('SECOND').from('b').to('c'),
      ],
    });
    const machine = createMachine(def);
    machineRef = machine;
    machine.start();
    const result = machine.sendEvent({ type: 'FIRST' });
    expect(result.status).toBe('accepted');
    expect(queued).toEqual({ status: 'queued' });
    expect(machine.status).toBe('stopped');
    expect(machine.state).toEqual(['b']);
  });

  test('start from completed restarts from the initial state', () => {
    const s = setup({ events: { FINISH: event() } });
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, end: { type: 'end' } },
      transitions: [s.on('FINISH').from('a').to('end')],
    });
    const machine = createMachine(def);
    machine.start();
    machine.sendEvent({ type: 'FINISH' });
    expect(machine.status).toBe('completed');
    expect(machine.start()).toEqual({ status: 'started' });
    expect(machine.status).toBe('running');
    expect(machine.state).toEqual(['a']);
  });
});

describe('snapshot and restore edge cases', () => {
  test('snapshot of an idle machine is restorable and has no definitionId without id', () => {
    const s = setup({ events: { GO: event() } });
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, b: {} },
      transitions: [s.on('GO').from('a').to('b')],
    });
    const machine = createMachine(def);
    const snap = machine.snapshot();
    expect(snap).toEqual({
      status: 'idle',
      states: [],
      data: {},
      history: {},
      deferred: [],
    });
    expect('definitionId' in snap).toBe(false);
    const restored = createMachine(def, { snapshot: snap });
    expect(restored.status).toBe('idle');
    expect(restored.start()).toEqual({ status: 'started' });
    expect(restored.state).toEqual(['a']);
  });

  test('restores orthogonal active configurations', () => {
    const s = setup({ events: { GO: event() } });
    const def = s.defineMachine({
      initial: 'par',
      states: {
        par: {
          regions: [
            { initial: 'a1', states: { a1: {}, a2: {} } },
            { initial: 'b1', states: { b1: {}, b2: {} } },
          ],
        },
      },
      transitions: [
        s.on('GO').from('a1').to('a2'),
        s.on('GO').from('b1').to('b2'),
      ],
    });
    const machine = createMachine(def);
    machine.start();
    machine.sendEvent({ type: 'GO' });
    expect(machine.state).toEqual(['par', 'a2', 'b2']);
    const restored = createMachine(def, {
      snapshot: JSON.parse(JSON.stringify(machine.snapshot())),
    });
    expect(restored.state).toEqual(['par', 'a2', 'b2']);
  });

  test('stopped snapshot preserves last states and data; restart enters initial; history and deferred are cleared', () => {
    const s = setup({
      data: dataType<{ n: number }>(),
      events: { START: event(), NEXT: event(), PAY: event() },
    });
    const def = s.defineMachine({
      initial: 'idle',
      states: {
        idle: {},
        working: {
          defer: ['PAY'],
          initial: 'step1',
          states: { step1: {}, step2: {} },
        },
      },
      transitions: [
        s.on('START').from('idle').to('working'),
        s.on('NEXT').from('step1').to('step2'),
      ],
    });
    const machine = createMachine(def, { data: { n: 1 } });
    machine.start();
    machine.sendEvent({ type: 'START' });
    machine.sendEvent({ type: 'PAY' });
    machine.stop();
    const snap = machine.snapshot();
    expect(snap).toMatchObject({
      status: 'stopped',
      states: ['working', 'step1'],
      data: { n: 1 },
      history: {},
      deferred: [],
    });

    const restored = createMachine(def, {
      snapshot: JSON.parse(JSON.stringify(snap)),
    });
    expect(restored.status).toBe('stopped');
    expect(restored.state).toEqual(['working', 'step1']);
    restored.start();
    expect(restored.status).toBe('running');
    expect(restored.state).toEqual(['idle']);
    expect(restored.data).toEqual({ n: 1 });
  });

  test('restoring completed snapshots keeps completed status and allows restart', () => {
    const s = setup({ events: { FINISH: event() } });
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, end: { type: 'end' } },
      transitions: [s.on('FINISH').from('a').to('end')],
    });
    const machine = createMachine(def);
    machine.start();
    machine.sendEvent({ type: 'FINISH' });
    const restored = createMachine(def, {
      snapshot: JSON.parse(JSON.stringify(machine.snapshot())),
    });
    expect(restored.status).toBe('completed');
    expect(restored.state).toEqual(['end']);
    expect(restored.sendEvent({ type: 'FINISH' })).toEqual({
      status: 'notRunning',
    });
    restored.start();
    expect(restored.state).toEqual(['a']);
  });

  test('status and active configuration must agree on restore', () => {
    const s = setup({ events: { FINISH: event() } });
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, end: { type: 'end' } },
      transitions: [s.on('FINISH').from('a').to('end')],
    });
    const machine = createMachine(def);
    machine.start();
    const runningSnap = JSON.parse(JSON.stringify(machine.snapshot()));
    machine.sendEvent({ type: 'FINISH' });
    const completedSnap = JSON.parse(JSON.stringify(machine.snapshot()));

    expect(() =>
      createMachine(def, {
        snapshot: { ...completedSnap, status: 'running' },
      }),
    ).toThrow(RestoreError);
    expect(() =>
      createMachine(def, {
        snapshot: { ...runningSnap, status: 'completed' },
      }),
    ).toThrow(RestoreError);
  });

  test('invalid snapshots are rejected with RestoreError', () => {
    const s = setup({
      events: { GO: event(), PAY: event() },
    });
    const def = s.defineMachine({
      initial: 'active',
      states: {
        active: {
          initial: 'sub',
          states: {
            sub: {
              initial: 'x',
              states: { x: {}, y: {} },
            },
            history: { type: 'history', kind: 'shallow' },
          },
        },
      },
      transitions: [
        s.on('GO').from('x').to('y'),
        s.on('PAY').from('y').to('history'),
        s.from('history').to('x'),
      ],
    });
    const machine = createMachine(def);
    machine.start();
    const valid = JSON.parse(JSON.stringify(machine.snapshot()));

    expect(() =>
      createMachine(def, { snapshot: { ...valid, history: { nope: ['x'] } } }),
    ).toThrow(RestoreError);
    expect(() =>
      createMachine(def, {
        snapshot: { ...valid, history: { history: ['sub', 'x'] } },
      }),
    ).toThrow(RestoreError);
    expect(() =>
      createMachine(def, {
        snapshot: { ...valid, deferred: [{ type: 'UNKNOWN' }] },
      }),
    ).toThrow(RestoreError);
    const missingData = { ...valid };
    delete missingData.data;
    expect(() => createMachine(def, { snapshot: missingData })).toThrow(
      RestoreError,
    );
    expect(() =>
      createMachine(def, { snapshot: valid, data: {} as never }),
    ).toThrow(RestoreError);
    expect(() =>
      createMachine(def, { snapshot: { ...valid, states: ['active', 'sub'] } }),
    ).toThrow(RestoreError);
  });
});

describe('additional model validation', () => {
  const s = setup({
    data: dataType<{ n: number }>(),
    events: { GO: event() },
  });

  function codes(fn: () => unknown): string[] {
    try {
      fn();
    } catch (e) {
      expect(e).toBeInstanceOf(ModelError);
      return (e as ModelError).diagnostics.map((d) => d.code);
    }
    return [];
  }

  test('duplicate state names across branches are rejected', () => {
    const found = codes(() =>
      s.defineMachine({
        initial: 'a',
        states: {
          a: { initial: 'x', states: { x: {} } },
          b: { initial: 'x', states: { x: {} } },
        },
        transitions: [s.on('GO').from('a').to('b')],
      }),
    );
    expect(found).toContain('duplicate-state');
  });

  test('structural pseudo and transition errors', () => {
    expect(
      codes(() =>
        s.defineMachine({
          initial: 'a',
          states: { a: { initial: 'a', states: { a: {} } } },
          transitions: [],
        }),
      ),
    ).toContain('duplicate-state');

    expect(
      codes(() =>
        s.defineMachine({
          initial: 'a',
          states: {
            a: {
              initial: 'x',
              states: { x: {}, h: { type: 'history' } },
            },
          },
          transitions: [],
        }),
      ),
    ).toContain('history-kind-missing');

    expect(
      codes(() =>
        s.defineMachine({
          initial: 'a',
          states: { a: {}, h: { type: 'history', kind: 'shallow' } },
          transitions: [],
        }),
      ),
    ).toContain('history-top-level');

    expect(
      codes(() =>
        s.defineMachine({
          initial: 'a',
          states: {
            a: {
              initial: 'x',
              states: {
                x: {},
                y: {},
                h1: { type: 'history', kind: 'shallow' },
                h2: { type: 'history', kind: 'deep' },
              },
            },
          },
          transitions: [],
        }),
      ),
    ).toContain('multiple-history');

    expect(
      codes(() =>
        s.defineMachine({
          initial: 'a',
          states: { a: {}, f: { type: 'fork' } },
          transitions: [],
        }),
      ),
    ).toContain('missing-fork-transition');

    expect(
      codes(() =>
        s.defineMachine({
          initial: 's1',
          states: {
            s1: {},
            s2: {
              initial: 'a',
              states: { a: {}, ENTRY: { type: 'entryPoint' } },
            },
          },
          transitions: [s.on('GO').from('s1').to('ENTRY')],
        }),
      ),
    ).toContain('missing-entry-continuation');

    expect(
      codes(() =>
        s.defineMachine({
          initial: 'a',
          states: { a: {}, b: {} },
          transitions: [s.timer(0).from('a').to('b')],
        }),
      ),
    ).toContain('invalid-timer');

    expect(
      codes(() =>
        s.defineMachine({
          initial: 'a',
          states: { a: { defer: ['NOPE' as never] } },
          transitions: [],
        }),
      ),
    ).toContain('unknown-defer-event');

    const internalWithTarget = {
      kind: 'internal',
      from: 'a',
      to: 'b',
      event: 'GO',
      actions: [],
    };
    expect(
      codes(() =>
        s.defineMachine({
          initial: 'a',
          states: { a: {}, b: {} },
          transitions: [internalWithTarget as never],
        }),
      ),
    ).toContain('internal-with-target');

    const triggerlessInternal = {
      kind: 'internal',
      from: 'a',
      actions: [],
    };
    expect(
      codes(() =>
        s.defineMachine({
          initial: 'a',
          states: { a: {} },
          transitions: [triggerlessInternal as never],
        }),
      ),
    ).toContain('triggerless-internal');

    const triggerlessNoTarget = {
      kind: 'external',
      from: 'a',
      actions: [],
    };
    expect(
      codes(() =>
        s.defineMachine({
          initial: 'a',
          states: { a: {} },
          transitions: [triggerlessNoTarget as never],
        }),
      ),
    ).toContain('missing-target');

    expect(
      codes(() =>
        s.defineMachine({
          initial: 'a',
          states: { a: {}, end: { type: 'end' } },
          transitions: [
            s.on('GO').from('a').to('end'),
            s.on('GO').from('end').to('a'),
          ],
        }),
      ),
    ).toContain('transition-from-end');

    expect(
      codes(() =>
        s.defineMachine({
          initial: 'a',
          states: { a: {}, b: {} },
          transitions: [s.on('GO').from('b').to('a')],
        }),
      ),
    ).toContain('dead-transition');
  });

  test('invalid fork targets are rejected', () => {
    const found = codes(() =>
      s.defineMachine({
        initial: 'start',
        states: {
          start: {},
          fork: { type: 'fork' },
          x: {},
          y: {},
        },
        transitions: [
          s.on('GO').from('start').to('fork'),
          s.from('fork').to(['x', 'y']),
        ],
      }),
    );
    expect(found).toContain('fork-invalid-targets');
  });

  test('events must be declared with event()', () => {
    const bad = setup({
      events: { GO: 'not-a-token' as never },
    });
    const found = codes(() =>
      bad.defineMachine({
        initial: 'a',
        states: { a: {} },
        transitions: [],
      }),
    );
    expect(found).toContain('invalid-event-token');
  });

  test('at most one end state is allowed per region', () => {
    const s2 = setup({ events: { A: event(), B: event() } });
    const found = codes(() =>
      s2.defineMachine({
        initial: 'a',
        states: {
          a: {},
          e1: { type: 'end' },
          e2: { type: 'end' },
        },
        transitions: [
          s2.on('A').from('a').to('e1'),
          s2.on('B').from('a').to('e2'),
        ],
      }),
    );
    expect(found).toContain('multiple-end-states');
  });

  test('transitions may not cross into a sibling region', () => {
    const s3 = setup({
      events: { A: event(), B: event(), CROSS: event() },
    });
    const found = codes(() =>
      s3.defineMachine({
        initial: 'par',
        states: {
          par: {
            regions: [
              { initial: 'a1', states: { a1: {}, a2: {} } },
              { initial: 'b1', states: { b1: {}, b2: {} } },
            ],
          },
        },
        transitions: [
          s3.on('A').from('a1').to('a2'),
          s3.on('B').from('b1').to('b2'),
          s3.on('CROSS').from('a1').to('b2'),
        ],
      }),
    );
    expect(found).toContain('transition-crosses-region');
  });

  test('join states must have an outgoing transition', () => {
    const s3 = setup({ events: { A: event(), B: event() } });
    const found = codes(() =>
      s3.defineMachine({
        initial: 'par',
        states: {
          par: {
            regions: [
              {
                initial: 'a',
                states: { a: {}, aEnd: { type: 'end' } },
              },
              {
                initial: 'b',
                states: { b: {}, bEnd: { type: 'end' } },
              },
            ],
          },
          joined: { type: 'join' },
        },
        transitions: [
          s3.on('A').from('a').to('aEnd'),
          s3.on('B').from('b').to('bEnd'),
          s3.from(['aEnd', 'bEnd']).to('joined'),
        ],
      }),
    );
    expect(found).toContain('missing-join-outgoing');
  });
});
