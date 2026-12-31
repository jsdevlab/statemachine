# @jsdevlab/statemachine

A type-safe, synchronous TypeScript state machine inspired by Spring Statemachine.

- Zero runtime dependencies, ESM, works in browsers and Node.js
- Flat, hierarchical and orthogonal states; history (shallow/deep), choice/junction, fork/join, entry/exit points
- Typed events with discriminated-union payloads, typed extended state and `StateContext`
- Guards, transition/entry/exit/stateDo actions and error actions, deferred events, timers, triggerless transitions
- Atomic rollback on errors, listeners, interceptors, build-time model verification, snapshot/restore

## Quick start

```ts
import { createMachine, dataType, event, setup } from '@jsdevlab/statemachine';

type OrderData = { retries: number };

const s = setup({
  data: dataType<OrderData>(),
  events: {
    PAY: event<{ amount: number }>(),
    CANCEL: event(),
  },
});

const orderDef = s.defineMachine({
  id: 'order',
  initial: 'idle',
  states: {
    idle: {},
    paying: {
      initial: 'card',
      entry: (ctx) => ctx.updateData((d) => ({ retries: d.retries + 1 })),
      states: { card: {}, cash: {} },
    },
    done: { type: 'end' },
  },
  transitions: [
    s.on('PAY').from('idle').to('paying'),
    s.on('CANCEL').from('paying').to('done'),
  ],
});

const machine = createMachine(orderDef, { data: { retries: 0 } });
machine.start();

const result = machine.sendEvent({ type: 'PAY', payload: { amount: 99 } });
// result.status === 'accepted', machine.state deep equals ['paying', 'card']
```

## Development

```bash
pnpm install
pnpm test                                  # typecheck src + rstest
pnpm exec tsc --noEmit -p tests/tsconfig.json  # typecheck tests and type contracts
pnpm build                                 # build ESM + declarations
pnpm check                                 # Biome lint/format
```
