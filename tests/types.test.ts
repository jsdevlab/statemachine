import { describe, expect, test } from '@rstest/core';
import {
  createMachine,
  dataType,
  ExecutionError,
  event,
  setup,
} from '../src/index';

describe('type safety contracts', () => {
  test('inferred states, events, data and context types compile and run', () => {
    const s = setup({
      data: dataType<{ retries: number; log: string[] }>(),
      events: {
        PAY: event<{ amount: number }>(),
        RETRY: event(),
      },
    });

    const def = s.defineMachine({
      initial: 'idle',
      states: {
        idle: {
          entry: (ctx) => {
            const retries: number = ctx.data.retries;
            const ev:
              | {
                  readonly type: 'PAY';
                  readonly payload: { readonly amount: number };
                }
              | { readonly type: 'RETRY' }
              | undefined = ctx.event;
            ctx.updateData((d) => ({ ...d, retries: retries + 1 }));
            void ev;
          },
        },
        paying: {
          stateDo: (ctx) => {
            ctx.setData({
              retries: ctx.data.retries,
              log: [...ctx.data.log, 'do'],
            });
          },
        },
      },
      transitions: [
        s
          .on('PAY')
          .from('idle')
          .to('paying')
          .guard((ctx) => {
            const amount: number = ctx.event.payload.amount;
            const retries: number = ctx.data.retries;
            return amount > retries;
          })
          .action((ctx) => {
            const type: 'PAY' = ctx.event.type;
            void type;
            // @ts-expect-error action on PAY is narrowed to the PAY event
            const wrong: 'RETRY' = ctx.event.type;
            void wrong;
            // @ts-expect-error updateData must produce the declared data type
            ctx.updateData({ retries: 'nope', log: [] });
          }),
        s
          .on('RETRY')
          .from('paying')
          .internal()
          .action((ctx) => {
            const type: 'RETRY' = ctx.event.type;
            void type;
            // @ts-expect-error RETRY declares no payload
            void ctx.event.payload;
          }),
      ],
    });

    const machine = createMachine(def, { data: { retries: 0, log: [] } });
    machine.start();
    expect(
      machine.sendEvent({ type: 'PAY', payload: { amount: 5 } }).status,
    ).toBe('accepted');
    expect(machine.state).toEqual(['paying']);

    // ---- compile-time negative checks (never executed) ----
    const compileOnlyChecks = (): void => {
      // @ts-expect-error unknown event name
      s.on('NOPE');
      s.defineMachine({
        initial: 'idle',
        states: { idle: {} },
        // @ts-expect-error unknown source state
        transitions: [s.on('PAY').from('nope').to('idle')],
      });
      s.defineMachine({
        initial: 'idle',
        states: { idle: {} },
        // @ts-expect-error unknown target state
        transitions: [s.on('PAY').from('idle').to('nope')],
      });
      s.defineMachine({
        initial: 'idle',
        // @ts-expect-error unknown defer event
        states: { idle: { defer: ['NOPE'] } },
        transitions: [],
      });
      s.defineMachine({
        initial: 'idle',
        states: { idle: {} },
        transitions: [
          s
            .on('RETRY')
            .from('idle')
            .to('idle')
            .guard((ctx) => {
              // @ts-expect-error guard context has no updateData
              void ctx.updateData;
              return true;
            }),
        ],
      });
      // @ts-expect-error missing required data at creation
      createMachine(def);
      // @ts-expect-error wrong payload type
      machine.sendEvent({ type: 'PAY', payload: { amount: 'five' } });
      // @ts-expect-error missing payload
      machine.sendEvent({ type: 'PAY' });
      // @ts-expect-error unknown event
      machine.sendEvent({ type: 'NOPE' });
      // @ts-expect-error data is readonly
      machine.data.retries = 2;

      // events map with no payload inferred correctly; D defaults to {}
      const sNoData = setup({ events: { GO: event() } });
      const defNoData = sNoData.defineMachine({
        initial: 'a',
        states: { a: {} },
        transitions: [],
      });
      createMachine(defNoData);
    };
    void compileOnlyChecks;
  });

  test('createMachine option types enforce data vs snapshot exclusivity', () => {
    const s = setup({
      data: dataType<{ n: number }>(),
      events: { GO: event() },
    });
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, b: {} },
      transitions: [s.on('GO').from('a').to('b')],
    });
    const machine = createMachine(def, { data: { n: 0 } });
    machine.start();
    const snap = machine.snapshot();
    const restored = createMachine(def, { snapshot: snap });
    void restored;
    const compileOnlyChecks = (): void => {
      // @ts-expect-error snapshot and data are mutually exclusive
      createMachine(def, { snapshot: snap, data: { n: 1 } });
      const wrongStates = { ...snap, states: ['nope'] };
      // @ts-expect-error snapshot state names are checked against the definition
      createMachine(def, { snapshot: wrongStates });
    };
    void compileOnlyChecks;
  });

  test('ExecutionError exposes a required cause property', () => {
    const err = new ExecutionError({ code: 'GUARD_ERROR', message: 'x' });
    const cause: unknown = err.cause;
    void cause;
    type RequiredCause =
      {} extends Pick<ExecutionError, 'cause'> ? false : true;
    const required: RequiredCause = true;
    expect(required).toBe(true);
  });

  test('error action and listener contexts are typed', () => {
    const s = setup({ events: { GO: event() } });
    s.defineMachine({
      initial: 'a',
      states: { a: {}, b: {} },
      transitions: [
        s
          .on('GO')
          .from('a')
          .to('b')
          .errorAction((ctx) => {
            const err: unknown = ctx.error;
            const stage: typeof ctx.failedStage = ctx.failedStage;
            void err;
            void stage;
          }),
      ],
    });
    const machine = createMachine(
      s.defineMachine({
        initial: 'a',
        states: { a: {}, b: {} },
        transitions: [s.on('GO').from('a').to('b')],
      }),
    );
    machine.subscribe({
      eventNotAccepted: (ev, reason) => {
        const type = ev.type;
        const r: 'noTransition' | 'guardRejected' | 'intercepted' = reason;
        void type;
        void r;
      },
    });
    expect(true).toBe(true);
  });
});
