import { describe, expect, test } from '@rstest/core';
import {
  createMachine,
  dataType,
  event,
  ModelError,
  setup,
} from '../src/index';

describe('choice and junction states', () => {
  function choiceDef() {
    const s = setup({
      data: dataType<{ mode: 'a' | 'b' | 'other' }>(),
      events: { GO: event() },
    });
    const order: string[] = [];
    const def = s.defineMachine({
      initial: 'idle',
      states: {
        idle: {},
        decide: { type: 'choice' },
        a: { entry: () => order.push('enter:a') },
        b: { entry: () => order.push('enter:b') },
        other: { entry: () => order.push('enter:other') },
      },
      transitions: [
        s.on('GO').from('idle').to('decide'),
        s
          .from('decide')
          .to('a')
          .guard((ctx) => ctx.data.mode === 'a'),
        s
          .from('decide')
          .to('b')
          .guard((ctx) => ctx.data.mode === 'b'),
        s.from('decide').to('other'),
      ],
    });
    return { def, order };
  }

  test('choice evaluates outgoing guards in order and takes the first accepted branch', () => {
    for (const [mode, expected] of [
      ['a', 'a'],
      ['b', 'b'],
      ['other', 'other'],
    ] as const) {
      const { def, order } = choiceDef();
      const machine = createMachine(def, { data: { mode } });
      machine.start();
      const result = machine.sendEvent({ type: 'GO' });
      expect(result.status).toBe('accepted');
      expect(machine.state).toEqual([expected]);
      expect(order).toEqual([`enter:${expected}`]);
    }
  });

  test('choice branch guards see undefined event', () => {
    const s = setup({ events: { GO: event() } });
    const seen: Array<unknown> = [];
    const def = s.defineMachine({
      initial: 'idle',
      states: {
        idle: {},
        decide: { type: 'choice' },
        x: {},
        y: {},
      },
      transitions: [
        s.on('GO').from('idle').to('decide'),
        s
          .from('decide')
          .to('x')
          .guard((ctx) => {
            seen.push(ctx.event);
            return true;
          }),
        s.from('decide').to('y'),
      ],
    });
    const machine = createMachine(def);
    machine.start();
    machine.sendEvent({ type: 'GO' });
    expect(seen).toEqual([undefined]);
    expect(machine.state).toEqual(['x']);
  });

  test('junction states behave like choice states (multiple incoming transitions allowed)', () => {
    const s = setup({
      data: dataType<{ flag: boolean }>(),
      events: { FROM_A: event(), FROM_B: event() },
    });
    const def = s.defineMachine({
      initial: 'a',
      states: {
        a: {},
        b: {},
        hub: { type: 'junction' },
        yes: {},
        no: {},
      },
      transitions: [
        s.on('FROM_A').from('a').to('hub'),
        s.on('FROM_B').from('a').to('b'),
        s.on('FROM_B').from('b').to('hub'),
        s
          .from('hub')
          .to('yes')
          .guard((ctx) => ctx.data.flag),
        s.from('hub').to('no'),
      ],
    });
    const machine = createMachine(def, { data: { flag: true } });
    machine.start();
    expect(machine.sendEvent({ type: 'FROM_A' }).status).toBe('accepted');
    expect(machine.state).toEqual(['yes']);
  });

  test('choice guard errors abort atomically and roll back', () => {
    const s = setup({ events: { GO: event() } });
    const entered: string[] = [];
    const def = s.defineMachine({
      initial: 'idle',
      states: {
        idle: {},
        decide: { type: 'choice' },
        x: { entry: () => entered.push('x') },
      },
      transitions: [
        s.on('GO').from('idle').to('decide'),
        s
          .from('decide')
          .to('x')
          .guard(() => {
            throw new Error('choice guard boom');
          }),
        s.from('decide').to('idle'),
      ],
    });
    const machine = createMachine(def);
    machine.start();
    const result = machine.sendEvent({ type: 'GO' });
    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.error.code).toBe('GUARD_ERROR');
    }
    expect(machine.state).toEqual(['idle']);
    expect(entered).toEqual([]);
  });

  test('choice without an unguarded fallback fails model validation', () => {
    const s = setup({ events: { GO: event() } });
    let error: unknown;
    try {
      s.defineMachine({
        initial: 'a',
        states: { a: {}, choice: { type: 'choice' }, b: {} },
        transitions: [
          s.on('GO').from('a').to('choice'),
          s
            .from('choice')
            .to('b')
            .guard(() => true),
        ],
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ModelError);
    expect((error as ModelError).diagnostics.map((d) => d.code)).toContain(
      'missing-choice-fallback',
    );
  });
});

describe('history states', () => {
  function historyDef(kind: 'shallow' | 'deep') {
    const s = setup({
      events: {
        START: event(),
        NEXT: event(),
        PAUSE: event(),
        RESUME: event(),
      },
    });
    const order: string[] = [];
    const push = (label: string) => () => {
      order.push(label);
    };
    const def = s.defineMachine({
      initial: 'idle',
      states: {
        idle: {},
        active: {
          entry: push('entry:active'),
          exit: push('exit:active'),
          initial: 'sub',
          states: {
            sub: {
              initial: 'x',
              states: {
                x: { entry: push('entry:x'), exit: push('exit:x') },
                y: { entry: push('entry:y'), exit: push('exit:y') },
              },
              entry: push('entry:sub'),
              exit: push('exit:sub'),
            },
            other: { entry: push('entry:other') },
            history: { type: 'history', kind },
          },
        },
        paused: {},
      },
      transitions: [
        s.on('START').from('idle').to('active'),
        s.on('NEXT').from('x').to('y'),
        s.on('PAUSE').from('y').to('paused'),
        s.on('RESUME').from('paused').to('history'),
      ],
    });
    return { def, order };
  }

  test('shallow history restores the direct child state (initializing its nested state)', () => {
    const { def, order } = historyDef('shallow');
    const machine = createMachine(def);
    machine.start();
    machine.sendEvent({ type: 'START' });
    machine.sendEvent({ type: 'NEXT' });
    expect(machine.state).toEqual(['active', 'sub', 'y']);

    order.length = 0;
    machine.sendEvent({ type: 'PAUSE' });
    expect(machine.state).toEqual(['paused']);
    expect(order).toEqual(['exit:y', 'exit:sub', 'exit:active']);

    order.length = 0;
    machine.sendEvent({ type: 'RESUME' });
    expect(machine.state).toEqual(['active', 'sub', 'x']);
    expect(order).toEqual(['entry:active', 'entry:sub', 'entry:x']);
  });

  test('deep history restores the full nested active configuration', () => {
    const { def, order } = historyDef('deep');
    const machine = createMachine(def);
    machine.start();
    machine.sendEvent({ type: 'START' });
    machine.sendEvent({ type: 'NEXT' });
    expect(machine.state).toEqual(['active', 'sub', 'y']);

    machine.sendEvent({ type: 'PAUSE' });
    expect(machine.state).toEqual(['paused']);

    order.length = 0;
    machine.sendEvent({ type: 'RESUME' });
    expect(machine.state).toEqual(['active', 'sub', 'y']);
    expect(order).toEqual(['entry:active', 'entry:sub', 'entry:y']);
  });

  test('history default transition is used when no history was recorded', () => {
    const s = setup({ events: { RESUME: event() } });
    const def = s.defineMachine({
      initial: 'idle',
      states: {
        idle: {},
        active: {
          initial: 'a',
          states: {
            a: {},
            b: {},
            history: { type: 'history', kind: 'shallow' },
          },
        },
      },
      transitions: [
        s.on('RESUME').from('idle').to('history'),
        s.from('history').to('b'),
      ],
    });
    const machine = createMachine(def);
    machine.start();
    expect(machine.sendEvent({ type: 'RESUME' }).status).toBe('accepted');
    expect(machine.state).toEqual(['active', 'b']);
  });

  test('history without record or default enters the composite normally', () => {
    const s = setup({ events: { RESUME: event() } });
    const def = s.defineMachine({
      initial: 'idle',
      states: {
        idle: {},
        active: {
          initial: 'a',
          states: {
            a: {},
            b: {},
            history: { type: 'history', kind: 'shallow' },
          },
        },
      },
      transitions: [s.on('RESUME').from('idle').to('history')],
    });
    const machine = createMachine(def);
    machine.start();
    expect(machine.sendEvent({ type: 'RESUME' }).status).toBe('accepted');
    expect(machine.state).toEqual(['active', 'a']);
  });

  test('history records are part of snapshots and are restored with the machine', () => {
    const { def } = historyDef('shallow');
    const machine = createMachine(def);
    machine.start();
    machine.sendEvent({ type: 'START' });
    machine.sendEvent({ type: 'NEXT' });
    machine.sendEvent({ type: 'PAUSE' });
    const snap = machine.snapshot();
    expect(snap.history).toEqual({ history: ['sub'] });

    const restored = createMachine(def, {
      snapshot: JSON.parse(JSON.stringify(snap)),
    });
    expect(restored.state).toEqual(['paused']);
    restored.sendEvent({ type: 'RESUME' });
    expect(restored.state).toEqual(['active', 'sub', 'x']);
  });
});

describe('fork and join', () => {
  function forkJoinDef() {
    const s = setup({
      events: { GO: event(), A_DONE: event(), B_DONE: event() },
    });
    const def = s.defineMachine({
      initial: 'start',
      states: {
        start: {},
        fork: { type: 'fork' },
        par: {
          regions: [
            {
              initial: 'a1',
              states: {
                a1: {},
                a2: {},
                aEnd: { type: 'end' },
              },
            },
            {
              initial: 'b1',
              states: {
                b1: {},
                b2: {},
                bEnd: { type: 'end' },
              },
            },
          ],
        },
        joined: { type: 'join' },
        done: {},
      },
      transitions: [
        s.on('GO').from('start').to('fork'),
        s.from('fork').to(['a2', 'b2']),
        s.on('A_DONE').from('a2').to('aEnd'),
        s.on('B_DONE').from('b2').to('bEnd'),
        s.from(['aEnd', 'bEnd']).to('joined'),
        s.from('joined').to('done'),
      ],
    });
    return def;
  }

  test('fork enters multiple region targets and join waits for all sources before continuing', () => {
    const machine = createMachine(forkJoinDef());
    machine.start();
    expect(machine.state).toEqual(['start']);

    const go = machine.sendEvent({ type: 'GO' });
    expect(go.status).toBe('accepted');
    expect(machine.state).toEqual(['par', 'a2', 'b2']);

    machine.sendEvent({ type: 'A_DONE' });
    expect(machine.state).toEqual(['par', 'aEnd', 'b2']);

    const finish = machine.sendEvent({ type: 'B_DONE' });
    expect(finish.status).toBe('accepted');
    expect(machine.state).toEqual(['done']);
  });

  test('fork to an orthogonal super state enters all region initial states', () => {
    const s = setup({ events: { GO: event() } });
    const def = s.defineMachine({
      initial: 'start',
      states: {
        start: {},
        fork: { type: 'fork' },
        par: {
          regions: [
            { initial: 'a', states: { a: {} } },
            { initial: 'b', states: { b: {} } },
          ],
        },
      },
      transitions: [
        s.on('GO').from('start').to('fork'),
        s.from('fork').to('par'),
      ],
    });
    const machine = createMachine(def);
    machine.start();
    machine.sendEvent({ type: 'GO' });
    expect(machine.state).toEqual(['par', 'a', 'b']);
  });
});

describe('entry and exit point states', () => {
  function entryExitDef() {
    const s = setup({
      events: { ENTER: event(), LEAVE: event(), NORMAL: event() },
    });
    const order: string[] = [];
    const push = (label: string) => () => {
      order.push(label);
    };
    const def = s.defineMachine({
      initial: 's1',
      states: {
        s1: { exit: push('exit:s1') },
        s2: {
          initial: 's21',
          entry: push('entry:s2'),
          exit: push('exit:s2'),
          states: {
            s21: { entry: push('entry:s21') },
            s22: { entry: push('entry:s22'), exit: push('exit:s22') },
            ENTRY: { type: 'entryPoint' },
            EXIT: { type: 'exitPoint' },
          },
        },
        s3: { entry: push('entry:s3') },
      },
      transitions: [
        s.on('ENTER').from('s1').to('ENTRY'),
        s.from('ENTRY').to('s22'),
        s.on('LEAVE').from('s22').to('EXIT'),
        s.from('EXIT').to('s3'),
        s.on('NORMAL').from('s1').to('s2'),
      ],
    });
    return { def, order };
  }

  test('entry point routes into the composite at a controlled substate', () => {
    const { def, order } = entryExitDef();
    const machine = createMachine(def);
    machine.start();
    order.length = 0;
    const result = machine.sendEvent({ type: 'ENTER' });
    expect(result.status).toBe('accepted');
    expect(machine.state).toEqual(['s2', 's22']);
    expect(order).toEqual(['exit:s1', 'entry:s2', 'entry:s22']);
  });

  test('exit point routes out of the composite from a controlled substate', () => {
    const { def, order } = entryExitDef();
    const machine = createMachine(def);
    machine.start();
    machine.sendEvent({ type: 'ENTER' });
    order.length = 0;
    const result = machine.sendEvent({ type: 'LEAVE' });
    expect(result.status).toBe('accepted');
    expect(machine.state).toEqual(['s3']);
    expect(order).toEqual(['exit:s22', 'exit:s2', 'entry:s3']);
  });

  test('normal transitions into the composite still enter its initial state', () => {
    const { def, order } = entryExitDef();
    const machine = createMachine(def);
    machine.start();
    order.length = 0;
    expect(machine.sendEvent({ type: 'NORMAL' }).status).toBe('accepted');
    expect(machine.state).toEqual(['s2', 's21']);
    expect(order).toEqual(['exit:s1', 'entry:s2', 'entry:s21']);
  });
});
