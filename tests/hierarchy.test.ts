import { describe, expect, test } from '@rstest/core';
import { createMachine, dataType, event, setup } from '../src/index';

function logger() {
  const order: string[] = [];
  const push = (label: string) => () => {
    order.push(label);
  };
  return { order, push };
}

describe('hierarchical states', () => {
  test('enters composite ancestor then initial child; exits child then composite', () => {
    const s = setup({
      events: { START: event(), STEP: event(), DONE: event() },
    });
    const { order, push } = logger();
    const def = s.defineMachine({
      initial: 'idle',
      states: {
        idle: { exit: push('exit:idle') },
        working: {
          entry: push('entry:working'),
          exit: push('exit:working'),
          initial: 'step1',
          states: {
            step1: { entry: push('entry:step1'), exit: push('exit:step1') },
            step2: { entry: push('entry:step2'), exit: push('exit:step2') },
          },
        },
        done: { entry: push('entry:done') },
      },
      transitions: [
        s.on('START').from('idle').to('working'),
        s.on('STEP').from('step1').to('step2'),
        s.on('DONE').from('working').to('done'),
      ],
    });
    const machine = createMachine(def);
    machine.start();
    expect(machine.state).toEqual(['idle']);
    expect(machine.matches('working')).toBe(false);

    expect(machine.sendEvent({ type: 'START' }).status).toBe('accepted');
    expect(machine.state).toEqual(['working', 'step1']);
    expect(machine.matches('working')).toBe(true);
    expect(machine.matches('step1')).toBe(true);
    expect(order).toEqual(['exit:idle', 'entry:working', 'entry:step1']);

    order.length = 0;
    expect(machine.sendEvent({ type: 'STEP' }).status).toBe('accepted');
    expect(machine.state).toEqual(['working', 'step2']);
    expect(order).toEqual(['exit:step1', 'entry:step2']);

    order.length = 0;
    expect(machine.sendEvent({ type: 'DONE' }).status).toBe('accepted');
    expect(machine.state).toEqual(['done']);
    expect(order).toEqual(['exit:step2', 'exit:working', 'entry:done']);
  });

  test('cross-hierarchy transition from nested state exits up to LCA', () => {
    const s = setup({ events: { NEXT: event(), CANCEL: event() } });
    const { order, push } = logger();
    const def = s.defineMachine({
      initial: 'working',
      states: {
        working: {
          initial: 'step1',
          states: {
            step1: { exit: push('exit:step1') },
            step2: { exit: push('exit:step2') },
          },
          exit: push('exit:working'),
        },
        cancelled: { entry: push('entry:cancelled') },
      },
      transitions: [
        s.on('NEXT').from('step1').to('step2'),
        s.on('CANCEL').from('step2').to('cancelled'),
      ],
    });
    const machine = createMachine(def);
    machine.start();
    expect(machine.state).toEqual(['working', 'step1']);
    machine.sendEvent({ type: 'NEXT' });
    expect(machine.state).toEqual(['working', 'step2']);
    order.length = 0;
    expect(machine.sendEvent({ type: 'CANCEL' }).status).toBe('accepted');
    expect(machine.state).toEqual(['cancelled']);
    expect(order).toEqual(['exit:step2', 'exit:working', 'entry:cancelled']);
  });

  test('external self transition exits and re-enters; local does not exit source', () => {
    const s = setup({
      events: { SELF: event(), LOCAL: event(), TO_LOCAL: event() },
    });
    const { order, push } = logger();
    const def = s.defineMachine({
      initial: 'working',
      states: {
        working: {
          entry: push('entry:working'),
          exit: push('exit:working'),
          initial: 'step1',
          states: {
            step1: { entry: push('entry:step1'), exit: push('exit:step1') },
            step2: { entry: push('entry:step2'), exit: push('exit:step2') },
          },
        },
      },
      transitions: [
        s.on('SELF').from('working').to('working'),
        s.on('LOCAL').from('working').to('working').local(),
        s.on('TO_LOCAL').from('working').to('step2').local(),
      ],
    });
    const machine = createMachine(def);
    machine.start();
    expect(machine.state).toEqual(['working', 'step1']);
    order.length = 0;

    expect(machine.sendEvent({ type: 'SELF' }).status).toBe('accepted');
    expect(machine.state).toEqual(['working', 'step1']);
    expect(order).toEqual([
      'exit:step1',
      'exit:working',
      'entry:working',
      'entry:step1',
    ]);

    order.length = 0;
    expect(machine.sendEvent({ type: 'TO_LOCAL' }).status).toBe('accepted');
    expect(machine.state).toEqual(['working', 'step2']);
    expect(order).toEqual(['exit:step1', 'entry:step2']);

    order.length = 0;
    expect(machine.sendEvent({ type: 'LOCAL' }).status).toBe('accepted');
    expect(machine.state).toEqual(['working', 'step1']);
    expect(order).toEqual(['exit:step2', 'entry:step1']);
  });

  test('local transition from leaf to itself behaves like internal', () => {
    const s = setup({
      data: dataType<{ count: number }>(),
      events: { PING: event() },
    });
    const calls: string[] = [];
    const def = s.defineMachine({
      initial: 'a',
      states: {
        a: {
          entry: () => calls.push('entry'),
          exit: () => calls.push('exit'),
        },
      },
      transitions: [
        s
          .on('PING')
          .from('a')
          .to('a')
          .local()
          .action((ctx) => ctx.updateData((d) => ({ count: d.count + 1 }))),
      ],
    });
    const machine = createMachine(def, { data: { count: 0 } });
    machine.start();
    calls.length = 0;
    expect(machine.sendEvent({ type: 'PING' }).status).toBe('accepted');
    expect(machine.data).toEqual({ count: 1 });
    expect(calls).toEqual([]);
    expect(machine.state).toEqual(['a']);
  });
});

describe('transition selection and conflict policy', () => {
  function conflictSetup(policy: 'CHILD' | 'PARENT') {
    const s = setup({ events: { GO: event() } });
    const def = s.defineMachine({
      initial: 'outer',
      transitionConflictPolicy: policy,
      states: {
        outer: {
          initial: 'child',
          states: { child: {}, sibling: {} },
        },
        outside: {},
      },
      transitions: [
        s.on('GO').from('outer').to('outside'),
        s.on('GO').from('child').to('sibling'),
      ],
    });
    return def;
  }

  test('CHILD policy prefers transitions sourced at the deepest state', () => {
    const machine = createMachine(conflictSetup('CHILD'));
    machine.start();
    const result = machine.sendEvent({ type: 'GO' });
    expect(result.status).toBe('accepted');
    if (result.status === 'accepted') {
      expect(result.transitions).toHaveLength(1);
      expect(result.transitions[0]?.transition.from).toBe('child');
    }
    expect(machine.state).toEqual(['outer', 'sibling']);
  });

  test('PARENT policy prefers transitions sourced at the active parent state', () => {
    const machine = createMachine(conflictSetup('PARENT'));
    machine.start();
    const result = machine.sendEvent({ type: 'GO' });
    expect(result.status).toBe('accepted');
    if (result.status === 'accepted') {
      expect(result.transitions).toHaveLength(1);
      expect(result.transitions[0]?.transition.from).toBe('outer');
    }
    expect(machine.state).toEqual(['outside']);
  });

  test('same-state transitions are tried in declaration order until a guard passes', () => {
    const s = setup({
      data: dataType<{ allow: boolean }>(),
      events: { GO: event() },
    });
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, b: {}, c: {} },
      transitions: [
        s
          .on('GO')
          .from('a')
          .to('b')
          .guard((ctx) => ctx.data.allow),
        s.on('GO').from('a').to('c'),
      ],
    });
    const deniedMachine = createMachine(def, { data: { allow: false } });
    deniedMachine.start();
    expect(deniedMachine.sendEvent({ type: 'GO' }).status).toBe('accepted');
    expect(deniedMachine.state).toEqual(['c']);

    const allowedMachine = createMachine(def, { data: { allow: true } });
    allowedMachine.start();
    expect(allowedMachine.sendEvent({ type: 'GO' }).status).toBe('accepted');
    expect(allowedMachine.state).toEqual(['b']);
  });
});

describe('orthogonal regions', () => {
  function regionsDefinition() {
    const s = setup({
      events: { A: event(), B: event(), BOTH: event(), LEAVE: event() },
    });
    const order: string[] = [];
    const def = s.defineMachine({
      initial: 'par',
      states: {
        par: {
          entry: () => order.push('entry:par'),
          exit: () => order.push('exit:par'),
          regions: [
            {
              initial: 'a1',
              states: {
                a1: { exit: () => order.push('exit:a1') },
                a2: { entry: () => order.push('entry:a2') },
              },
            },
            {
              initial: 'b1',
              states: {
                b1: { exit: () => order.push('exit:b1') },
                b2: { entry: () => order.push('entry:b2') },
              },
            },
          ],
        },
        done: { entry: () => order.push('entry:done') },
      },
      transitions: [
        s.on('A').from('a1').to('a2'),
        s.on('B').from('b1').to('b2'),
        s.on('BOTH').from('a1').to('a2'),
        s.on('BOTH').from('b1').to('b2'),
        s.on('LEAVE').from('par').to('done'),
      ],
    });
    return { def, order };
  }

  test('entering an orthogonal state activates initial states of all regions in declaration order', () => {
    const { def } = regionsDefinition();
    const machine = createMachine(def);
    machine.start();
    expect(machine.state).toEqual(['par', 'a1', 'b1']);
    expect(machine.matches('par')).toBe(true);
    expect(machine.matches('a1')).toBe(true);
    expect(machine.matches('b2')).toBe(false);
  });

  test('an event transitions every region that accepts it (one transition per region)', () => {
    const { def } = regionsDefinition();
    const machine = createMachine(def);
    machine.start();

    const single = machine.sendEvent({ type: 'A' });
    expect(single.status).toBe('accepted');
    if (single.status === 'accepted') {
      expect(single.transitions).toHaveLength(1);
    }
    expect(machine.state).toEqual(['par', 'a2', 'b1']);

    const second = machine.sendEvent({ type: 'B' });
    expect(second.status).toBe('accepted');
    if (second.status === 'accepted') {
      expect(second.transitions).toHaveLength(1);
    }
    expect(machine.state).toEqual(['par', 'a2', 'b2']);
  });

  test('two regions can transition on the same event in one accepted result', () => {
    const { def } = regionsDefinition();
    const machine = createMachine(def);
    machine.start();
    const result = machine.sendEvent({ type: 'BOTH' });
    expect(result.status).toBe('accepted');
    if (result.status === 'accepted') {
      expect(result.transitions).toHaveLength(2);
      expect(result.transitions.map((t) => t.transition.event)).toEqual([
        'BOTH',
        'BOTH',
      ]);
    }
    expect(machine.state).toEqual(['par', 'a2', 'b2']);
  });

  test('leaving an orthogonal state exits all region states then the state itself', () => {
    const { def, order } = regionsDefinition();
    const machine = createMachine(def);
    machine.start();
    order.length = 0;
    const result = machine.sendEvent({ type: 'LEAVE' });
    expect(result.status).toBe('accepted');
    expect(machine.state).toEqual(['done']);
    expect(order).toEqual(['exit:a1', 'exit:b1', 'exit:par', 'entry:done']);
  });

  test('leaving an orthogonal ancestor from inside one region exits every region bottom-up', () => {
    const s = setup({ events: { ESCAPE: event() } });
    const order: string[] = [];
    const push = (label: string) => () => {
      order.push(label);
    };
    const def = s.defineMachine({
      initial: 'par',
      states: {
        par: {
          exit: push('exit:par'),
          regions: [
            {
              initial: 'a1',
              states: { a1: { exit: push('exit:a1') } },
            },
            {
              initial: 'b1',
              states: { b1: { exit: push('exit:b1') } },
            },
          ],
        },
        done: { entry: push('entry:done') },
      },
      transitions: [s.on('ESCAPE').from('a1').to('done')],
    });
    const machine = createMachine(def);
    machine.start();
    order.length = 0;
    const result = machine.sendEvent({ type: 'ESCAPE' });
    expect(result.status).toBe('accepted');
    expect(machine.state).toEqual(['done']);
    expect(order).toEqual(['exit:a1', 'exit:b1', 'exit:par', 'entry:done']);
  });
});

describe('end states and completion', () => {
  test('reaching a top-level end state completes the machine and stops it', () => {
    const s = setup({ events: { FINISH: event() } });
    const calls: string[] = [];
    const def = s.defineMachine({
      initial: 'a',
      states: { a: {}, finished: { type: 'end' } },
      transitions: [s.on('FINISH').from('a').to('finished')],
    });
    const machine = createMachine(def, {
      listeners: [
        {
          stateMachineStopped: (info) => calls.push(`stopped:${info.status}`),
          stateEntered: (st) => calls.push(`enter:${st}`),
        },
      ],
    });
    machine.start();
    calls.length = 0;
    const result = machine.sendEvent({ type: 'FINISH' });
    expect(result.status).toBe('accepted');
    expect(machine.status).toBe('completed');
    expect(machine.state).toEqual(['finished']);
    expect(calls).toEqual(['enter:finished', 'stopped:completed']);
    expect(machine.sendEvent({ type: 'FINISH' })).toEqual({
      status: 'notRunning',
    });
  });

  test('an end state inside a nested composite does not complete the top-level machine', () => {
    const s = setup({ events: { GO: event() } });
    const def = s.defineMachine({
      initial: 'outer',
      states: {
        outer: {
          initial: 'x',
          states: { x: {}, y: { type: 'end' } },
        },
      },
      transitions: [s.on('GO').from('x').to('y')],
    });
    const machine = createMachine(def);
    machine.start();
    expect(machine.sendEvent({ type: 'GO' }).status).toBe('accepted');
    expect(machine.state).toEqual(['outer', 'y']);
    expect(machine.status).toBe('running');
  });

  test('top-level orthogonal state completes when all its regions reach end states', () => {
    const s = setup({
      events: { A: event(), B: event() },
    });
    const stopped: string[] = [];
    const def = s.defineMachine({
      initial: 'par',
      states: {
        par: {
          regions: [
            {
              initial: 'a',
              states: { a: {}, af: { type: 'end' } },
            },
            {
              initial: 'b',
              states: { b: {}, bf: { type: 'end' } },
            },
          ],
        },
      },
      transitions: [s.on('A').from('a').to('af'), s.on('B').from('b').to('bf')],
    });
    const machine = createMachine(def, {
      listeners: [
        {
          stateMachineStopped: (info) => stopped.push(info.status),
        },
      ],
    });
    machine.start();
    expect(machine.sendEvent({ type: 'A' }).status).toBe('accepted');
    expect(machine.state).toEqual(['par', 'af', 'b']);
    expect(machine.status).toBe('running');
    expect(machine.sendEvent({ type: 'B' }).status).toBe('accepted');
    expect(machine.state).toEqual(['par', 'af', 'bf']);
    expect(machine.status).toBe('completed');
    expect(stopped).toEqual(['completed']);
  });
});

describe('stateDo and error actions on states', () => {
  test('stateDo runs synchronously after entry actions', () => {
    const s = setup({ events: { GO: event() } });
    const order: string[] = [];
    const def = s.defineMachine({
      initial: 'a',
      states: {
        a: {
          entry: [() => order.push('a-entry-1'), () => order.push('a-entry-2')],
          stateDo: () => order.push('a-do'),
        },
        b: {
          entry: () => order.push('b-entry'),
          stateDo: () => order.push('b-do'),
        },
      },
      transitions: [s.on('GO').from('a').to('b')],
    });
    const machine = createMachine(def);
    machine.start();
    expect(order).toEqual(['a-entry-1', 'a-entry-2', 'a-do']);
    order.length = 0;
    machine.sendEvent({ type: 'GO' });
    expect(order).toEqual(['b-entry', 'b-do']);
  });

  test('exit error action runs and rolls back the transition', () => {
    const s = setup({ events: { GO: event() } });
    const order: string[] = [];
    const def = s.defineMachine({
      initial: 'a',
      states: {
        a: {
          exit: () => {
            order.push('exit-throw');
            throw new Error('exit boom');
          },
          exitError: (ctx) => {
            order.push(`exit-error:${ctx.failedStage}:${ctx.state}`);
          },
        },
        b: { entry: () => order.push('enter:b') },
      },
      transitions: [s.on('GO').from('a').to('b')],
    });
    const machine = createMachine(def);
    machine.start();
    order.length = 0;
    const result = machine.sendEvent({ type: 'GO' });
    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.error.code).toBe('ACTION_ERROR');
    }
    expect(order).toEqual(['exit-throw', 'exit-error:stateExit:a']);
    expect(machine.state).toEqual(['a']);
  });
});
