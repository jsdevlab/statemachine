import { describe, expect, test } from '@rstest/core';
import {
  createMachine,
  dataType,
  event,
  type Scheduler,
  setup,
} from '../src/index';

describe('triggerless transitions', () => {
  test('triggerless chain runs automatically after an event and reports all firings', () => {
    const s = setup({
      data: dataType<{ trace: string[] }>(),
      events: { GO: event() },
    });
    const def = s.defineMachine({
      initial: 'a',
      states: {
        a: {
          exit: (ctx) =>
            ctx.updateData((d) => ({ trace: [...d.trace, 'exit:a'] })),
        },
        b: {},
        c: {
          entry: (ctx) =>
            ctx.updateData((d) => ({ trace: [...d.trace, 'enter:c'] })),
        },
        d: {},
      },
      transitions: [
        s.on('GO').from('a').to('b'),
        s.always().from('b').to('c'),
        s.always().from('c').to('d'),
      ],
    });
    const machine = createMachine(def, { data: { trace: [] } });
    machine.start();
    const result = machine.sendEvent({ type: 'GO' });
    expect(result.status).toBe('accepted');
    if (result.status === 'accepted') {
      expect(result.transitions).toHaveLength(3);
      expect(result.transitions.map((t) => t.transition.event)).toEqual([
        'GO',
        undefined,
        undefined,
      ]);
    }
    expect(machine.state).toEqual(['d']);
    expect(machine.data).toEqual({ trace: ['exit:a', 'enter:c'] });
  });

  test('triggerless transitions run on start', () => {
    const s = setup({ events: {} });
    const order: string[] = [];
    const def = s.defineMachine({
      initial: 'a',
      states: {
        a: { entry: () => order.push('enter:a') },
        b: { entry: () => order.push('enter:b') },
      },
      transitions: [s.always().from('a').to('b')],
    });
    const machine = createMachine(def);
    expect(machine.start()).toEqual({ status: 'started' });
    expect(machine.state).toEqual(['b']);
    expect(order).toEqual(['enter:a', 'enter:b']);
  });

  test('triggerless guards select in declaration order', () => {
    const s = setup({
      data: dataType<{ allow: boolean }>(),
      events: { GO: event() },
    });
    const def = s.defineMachine({
      initial: 'idle',
      states: { idle: {}, b: {}, c: {}, d: {} },
      transitions: [
        s.on('GO').from('idle').to('b'),
        s
          .always()
          .from('b')
          .to('c')
          .guard((ctx) => ctx.data.allow),
        s.always().from('b').to('d'),
      ],
    });
    const machine = createMachine(def, { data: { allow: false } });
    machine.start();
    machine.sendEvent({ type: 'GO' });
    expect(machine.state).toEqual(['d']);
  });

  test('a non-progressing triggerless cycle is detected and rolled back atomically', () => {
    const s = setup({ events: { GO: event() } });
    const errors: string[] = [];
    const def = s.defineMachine({
      initial: 'idle',
      states: { idle: {}, a: {}, b: {} },
      transitions: [
        s.on('GO').from('idle').to('a'),
        s.always().from('a').to('b'),
        s.always().from('b').to('a'),
      ],
    });
    const machine = createMachine(def, {
      listeners: [{ stateMachineError: (e) => errors.push(e.code) }],
    });
    machine.start();
    const result = machine.sendEvent({ type: 'GO' });
    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.error.code).toBe('TRIGGERLESS_LOOP');
    }
    expect(machine.state).toEqual(['idle']);
    expect(errors).toEqual(['TRIGGERLESS_LOOP']);
  });
});

describe('deferred events', () => {
  function deferredDef() {
    const s = setup({
      data: dataType<{ log: string[] }>(),
      events: {
        START: event(),
        NEXT: event(),
        PAY: event<{ n: number }>(),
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
        done: {},
      },
      transitions: [
        s.on('START').from('idle').to('working'),
        s.on('NEXT').from('step1').to('step2'),
        s
          .on('PAY')
          .from('step2')
          .to('done')
          .action((ctx) => {
            ctx.updateData((d) => ({
              log: [...d.log, `pay:${ctx.event.payload.n}`],
            }));
          }),
      ],
    });
    return { def, s };
  }

  test('event is deferred while a state defers it, then released on entering a state that does not', () => {
    const { def } = deferredDef();
    const transitions: string[] = [];
    const machine = createMachine(def, {
      data: { log: [] },
      listeners: [
        { transition: (t) => transitions.push(t.transition.event ?? '?') },
      ],
    });
    machine.start();
    machine.sendEvent({ type: 'START' });
    machine.sendEvent({ type: 'NEXT' });
    // return to step1 equivalent scenario: use a fresh machine for clean check
    expect(machine.state).toEqual(['working', 'step2']);

    const fresh = createMachine(def, { data: { log: [] } });
    fresh.subscribe({
      transition: (t) => transitions.push(`fresh:${t.transition.event}`),
    });
    fresh.start();
    fresh.sendEvent({ type: 'START' });

    const deferred = fresh.sendEvent({ type: 'PAY', payload: { n: 7 } });
    expect(deferred).toEqual({ status: 'deferred' });
    expect(fresh.state).toEqual(['working', 'step1']);
    expect(fresh.snapshot().deferred).toEqual([
      { type: 'PAY', payload: { n: 7 } },
    ]);

    const next = fresh.sendEvent({ type: 'NEXT' });
    expect(next.status).toBe('accepted');
    if (next.status === 'accepted') {
      // only the NEXT transition is part of the returned result
      expect(next.transitions).toHaveLength(1);
    }
    expect(fresh.state).toEqual(['done']);
    expect(fresh.data).toEqual({ log: ['pay:7'] });
    expect(fresh.snapshot().deferred).toEqual([]);
  });

  test('multiple deferred events are released in FIFO order', () => {
    const s = setup({
      data: dataType<{ log: number[] }>(),
      events: { START: event(), NEXT: event(), PAY: event<{ n: number }>() },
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
            ctx.updateData((d) => ({ log: [...d.log, ctx.event.payload.n] })),
          ),
      ],
    });
    const machine = createMachine(def, { data: { log: [] } });
    machine.start();
    machine.sendEvent({ type: 'START' });
    expect(machine.sendEvent({ type: 'PAY', payload: { n: 1 } })).toEqual({
      status: 'deferred',
    });
    expect(machine.sendEvent({ type: 'PAY', payload: { n: 2 } })).toEqual({
      status: 'deferred',
    });
    machine.sendEvent({ type: 'NEXT' });
    expect(machine.data).toEqual({ log: [1, 2] });
    expect(machine.state).toEqual(['working', 'step2']);
  });

  test('acceptance takes precedence over deferral in the same active configuration', () => {
    const s = setup({
      events: { PAY: event() },
    });
    const def = s.defineMachine({
      initial: 'working',
      states: {
        working: {
          defer: ['PAY'],
          initial: 'step2',
          states: { step2: {} },
        },
        done: {},
      },
      transitions: [s.on('PAY').from('step2').to('done')],
    });
    const machine = createMachine(def);
    machine.start();
    expect(machine.state).toEqual(['working', 'step2']);
    expect(machine.sendEvent({ type: 'PAY' })).toEqual({
      status: 'accepted',
      transitions: expect.any(Array),
    });
    expect(machine.state).toEqual(['done']);
  });

  test('a substate deferring an event takes precedence over a superstate transition', () => {
    const s = setup({
      events: { START: event(), PAY: event(), NEXT: event() },
    });
    const def = s.defineMachine({
      initial: 'idle',
      states: {
        idle: {},
        working: {
          initial: 'step1',
          states: {
            step1: { defer: ['PAY'] },
            step2: {},
          },
        },
        paid: {},
      },
      transitions: [
        s.on('START').from('idle').to('working'),
        s.on('NEXT').from('step1').to('step2'),
        s.on('PAY').from('working').to('paid'),
        s.on('PAY').from('step2').to('paid'),
      ],
    });
    const machine = createMachine(def);
    machine.start();
    machine.sendEvent({ type: 'START' });
    // step1 defers PAY, so the superstate transition working -> paid must not fire
    expect(machine.sendEvent({ type: 'PAY' })).toEqual({ status: 'deferred' });
    expect(machine.state).toEqual(['working', 'step1']);
  });

  test('deferred events survive snapshot and restore', () => {
    const { def } = deferredDef();
    const machine = createMachine(def, { data: { log: [] } });
    machine.start();
    machine.sendEvent({ type: 'START' });
    machine.sendEvent({ type: 'PAY', payload: { n: 9 } });
    const snap = JSON.parse(JSON.stringify(machine.snapshot()));
    expect(snap.deferred).toEqual([{ type: 'PAY', payload: { n: 9 } }]);

    const restored = createMachine(def, { snapshot: snap });
    restored.sendEvent({ type: 'NEXT' });
    expect(restored.state).toEqual(['done']);
    expect(restored.data).toEqual({ log: ['pay:9'] });
  });
});

describe('context event semantics', () => {
  test('event is undefined for start/triggerless/timer actions and narrowed for event transitions', () => {
    const s = setup({
      data: dataType<{ log: string[] }>(),
      events: { GO: event<{ n: number }>() },
    });
    const log: string[] = [];
    const def = s.defineMachine({
      initial: 'a',
      states: {
        a: {
          entry: (ctx) =>
            log.push(
              ctx.event === undefined
                ? 'a-entry:undefined'
                : `a-entry:${ctx.event.type}`,
            ),
        },
        b: {
          entry: (ctx) =>
            log.push(
              ctx.event === undefined
                ? 'b-entry:undefined'
                : `b-entry:${ctx.event.type}`,
            ),
        },
        c: {
          entry: (ctx) =>
            log.push(
              ctx.event === undefined
                ? 'c-entry:undefined'
                : `c-entry:${ctx.event.type}`,
            ),
        },
      },
      transitions: [
        s
          .on('GO')
          .from('a')
          .to('b')
          .action((ctx) =>
            log.push(`action:${ctx.event.type}:${ctx.event.payload.n}`),
          ),
        s
          .always()
          .from('b')
          .to('c')
          .guard((ctx) => {
            log.push(
              ctx.event === undefined
                ? 'always-guard:undefined'
                : 'always-guard:unexpected',
            );
            return true;
          })
          .action((ctx) => {
            log.push(
              ctx.event === undefined
                ? 'always-action:undefined'
                : 'always-action:unexpected',
            );
          }),
      ],
    });
    const machine = createMachine(def, { data: { log: [] } });
    machine.start();
    expect(log).toEqual(['a-entry:undefined']);
    log.length = 0;
    machine.sendEvent({ type: 'GO', payload: { n: 3 } });
    expect(log).toEqual([
      'action:GO:3',
      'b-entry:GO',
      'always-guard:undefined',
      'always-action:undefined',
      'c-entry:undefined',
    ]);
  });
});

describe('timers and scheduler', () => {
  interface FakeScheduler extends Scheduler {
    pendingCount(): number;
    delays(): number[];
    fireNext(): void;
  }

  function fakeScheduler(): FakeScheduler {
    let nextId = 1;
    const pending = new Map<number, { fn: () => void; ms: number }>();
    return {
      setTimeout(fn, ms) {
        const id = nextId;
        nextId += 1;
        pending.set(id, { fn, ms });
        return () => {
          pending.delete(id);
        };
      },
      pendingCount: () => pending.size,
      delays: () => [...pending.values()].map((p) => p.ms),
      fireNext() {
        const first = pending.entries().next();
        if (first.done) throw new Error('no pending timer');
        const [id, item] = first.value;
        pending.delete(id);
        item.fn();
      },
    };
  }

  test('timerOnce fires once and transitions', () => {
    const s = setup({ events: { START: event() } });
    const scheduler = fakeScheduler();
    const timerEvents: unknown[] = [];
    const def = s.defineMachine({
      initial: 'idle',
      states: { idle: {}, waiting: {}, timedOut: {} },
      transitions: [
        s.on('START').from('idle').to('waiting'),
        s
          .timerOnce(100)
          .from('waiting')
          .to('timedOut')
          .action((ctx) => timerEvents.push(ctx.event)),
      ],
    });
    const transitions: string[] = [];
    const machine = createMachine(def, {
      scheduler,
      listeners: [
        {
          transition: (t) =>
            transitions.push(
              t.transition.timer && 'once' in t.transition.timer
                ? String(t.transition.timer.once)
                : (t.transition.event ?? '?'),
            ),
        },
      ],
    });
    machine.start();
    expect(scheduler.pendingCount()).toBe(0);
    machine.sendEvent({ type: 'START' });
    expect(machine.state).toEqual(['waiting']);
    expect(scheduler.pendingCount()).toBe(1);
    expect(scheduler.delays()).toEqual([100]);
    transitions.length = 0;

    scheduler.fireNext();
    expect(machine.state).toEqual(['timedOut']);
    expect(scheduler.pendingCount()).toBe(0);
    expect(transitions).toEqual(['100']);
    expect(timerEvents).toEqual([undefined]);
  });

  test('periodic timer internal transition repeats until stopped or left', () => {
    const s = setup({
      data: dataType<{ count: number }>(),
      events: { START: event() },
    });
    const scheduler = fakeScheduler();
    const def = s.defineMachine({
      initial: 'idle',
      states: { idle: {}, ticking: {} },
      transitions: [
        s.on('START').from('idle').to('ticking'),
        s
          .timer(50)
          .from('ticking')
          .internal()
          .action((ctx) => ctx.updateData((d) => ({ count: d.count + 1 }))),
      ],
    });
    const machine = createMachine(def, {
      data: { count: 0 },
      scheduler,
    });
    machine.start();
    machine.sendEvent({ type: 'START' });
    expect(scheduler.pendingCount()).toBe(1);
    expect(scheduler.delays()).toEqual([50]);

    scheduler.fireNext();
    expect(machine.data).toEqual({ count: 1 });
    expect(scheduler.pendingCount()).toBe(1);

    scheduler.fireNext();
    expect(machine.data).toEqual({ count: 2 });
    expect(scheduler.pendingCount()).toBe(1);

    machine.stop();
    expect(scheduler.pendingCount()).toBe(0);
    expect(machine.status).toBe('stopped');
  });

  test('timers are cancelled when the source state is exited by an event', () => {
    const s = setup({
      events: { START: event(), SKIP: event() },
    });
    const scheduler = fakeScheduler();
    const def = s.defineMachine({
      initial: 'idle',
      states: { idle: {}, waiting: {}, finished: {} },
      transitions: [
        s.on('START').from('idle').to('waiting'),
        s.on('SKIP').from('waiting').to('finished'),
        s.timerOnce(100).from('waiting').to('finished'),
      ],
    });
    const machine = createMachine(def, { scheduler });
    machine.start();
    machine.sendEvent({ type: 'START' });
    expect(scheduler.pendingCount()).toBe(1);
    machine.sendEvent({ type: 'SKIP' });
    expect(machine.state).toEqual(['finished']);
    expect(scheduler.pendingCount()).toBe(0);
  });

  test('restoring a running snapshot re-arms timers for active states with full duration', () => {
    const s = setup({
      events: { START: event() },
    });
    const scheduler1 = fakeScheduler();
    const def = s.defineMachine({
      initial: 'idle',
      states: { idle: {}, waiting: {}, done: {} },
      transitions: [
        s.on('START').from('idle').to('waiting'),
        s.timerOnce(100).from('waiting').to('done'),
      ],
    });
    const machine = createMachine(def, { scheduler: scheduler1 });
    machine.start();
    machine.sendEvent({ type: 'START' });
    const snap = JSON.parse(JSON.stringify(machine.snapshot()));
    expect(snap.status).toBe('running');

    const scheduler2 = fakeScheduler();
    const restored = createMachine(def, {
      snapshot: snap,
      scheduler: scheduler2,
    });
    expect(restored.state).toEqual(['waiting']);
    expect(scheduler2.pendingCount()).toBe(1);
    expect(scheduler2.delays()).toEqual([100]);
    scheduler2.fireNext();
    expect(restored.state).toEqual(['done']);

    // restoring a stopped snapshot does not arm timers
    const stoppedSnap = JSON.parse(
      JSON.stringify({ ...snap, status: 'stopped' }),
    );
    const scheduler3 = fakeScheduler();
    createMachine(def, { snapshot: stoppedSnap, scheduler: scheduler3 });
    expect(scheduler3.pendingCount()).toBe(0);
  });

  test('periodic timer sourced at a state that is re-entered by its own transition keeps ticking', () => {
    const s = setup({
      events: { START: event() },
    });
    const scheduler = fakeScheduler();
    let fires = 0;
    const def = s.defineMachine({
      initial: 'idle',
      states: { idle: {}, tick: {} },
      transitions: [
        s.on('START').from('idle').to('tick'),
        s
          .timer(30)
          .from('tick')
          .to('tick')
          .action(() => {
            fires += 1;
          }),
      ],
    });
    const machine = createMachine(def, { scheduler });
    machine.start();
    machine.sendEvent({ type: 'START' });
    scheduler.fireNext();
    expect(fires).toBe(1);
    expect(machine.state).toEqual(['tick']);
    expect(scheduler.pendingCount()).toBe(1);
    scheduler.fireNext();
    expect(fires).toBe(2);
  });

  test('periodic timer with a rejecting guard re-arms; once timer is consumed', () => {
    const s = setup({
      data: dataType<{ allow: boolean }>(),
      events: { START: event() },
    });
    const scheduler = fakeScheduler();
    const def = s.defineMachine({
      initial: 'idle',
      states: { idle: {}, ticking: {} },
      transitions: [
        s.on('START').from('idle').to('ticking'),
        s
          .timer(20)
          .from('ticking')
          .internal()
          .guard((ctx) => ctx.data.allow),
      ],
    });
    const machine = createMachine(def, {
      data: { allow: false },
      scheduler,
    });
    machine.start();
    machine.sendEvent({ type: 'START' });
    expect(scheduler.pendingCount()).toBe(1);
    scheduler.fireNext();
    expect(machine.state).toEqual(['ticking']);
    expect(scheduler.pendingCount()).toBe(1);

    const s2 = setup({ events: { START: event() } });
    const scheduler2 = fakeScheduler();
    const def2 = s2.defineMachine({
      initial: 'idle',
      states: { idle: {}, waiting: {}, done: {} },
      transitions: [
        s2.on('START').from('idle').to('waiting'),
        s2
          .timerOnce(20)
          .from('waiting')
          .to('done')
          .guard(() => false),
      ],
    });
    const m2 = createMachine(def2, { scheduler: scheduler2 });
    m2.start();
    m2.sendEvent({ type: 'START' });
    expect(scheduler2.pendingCount()).toBe(1);
    scheduler2.fireNext();
    expect(m2.state).toEqual(['waiting']);
    expect(scheduler2.pendingCount()).toBe(0);
  });

  test('timer action errors roll back atomically and report stateMachineError', () => {
    const s = setup({
      data: dataType<{ n: number }>(),
      events: { START: event() },
    });
    const scheduler = fakeScheduler();
    const errors: string[] = [];
    const def = s.defineMachine({
      initial: 'idle',
      states: { idle: {}, waiting: {}, done: {} },
      transitions: [
        s.on('START').from('idle').to('waiting'),
        s
          .timerOnce(20)
          .from('waiting')
          .to('done')
          .action((ctx) => {
            ctx.updateData({ n: 99 });
            throw new Error('timer boom');
          }),
      ],
    });
    const machine = createMachine(def, {
      data: { n: 0 },
      scheduler,
      listeners: [{ stateMachineError: (e) => errors.push(e.code) }],
    });
    machine.start();
    machine.sendEvent({ type: 'START' });
    scheduler.fireNext();
    expect(machine.state).toEqual(['waiting']);
    expect(machine.data).toEqual({ n: 0 });
    expect(errors).toEqual(['ACTION_ERROR']);
  });
});
