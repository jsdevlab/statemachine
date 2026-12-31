# @jsdevlab/statemachine

A type-safe, synchronous TypeScript state machine for modeling application workflows with typed events, guards, and snapshots.

[English](README.md) | [简体中文](README.zh-CN.md)

The English README is authoritative; the Chinese translation is kept in sync.

## Features

- Model flat, hierarchical, and orthogonal states with history, choice/junction, fork/join, and entry/exit points
- Declare typed events and extended state; guards and actions receive narrowed event payloads and typed data
- Run synchronous transitions with guards, entry/exit/stateDo actions, error actions, deferred events, timers, and triggerless transitions
- Get atomic rollback on errors and build-time model validation for unreachable states and malformed configuration
- Observe runs with listeners and interceptors, and persist progress with snapshots that restore without re-running actions
- Zero runtime dependencies; ESM-only package

## Installation

The package is not published on npm. To use it from this repository:

```bash
pnpm install
pnpm build
```

The build produces `dist/index.js` and `dist/index.d.ts`. Run `pnpm pack` to create an installable tarball.

## Quick start

```ts
import { createMachine, dataType, event, setup } from '@jsdevlab/statemachine';

type OrderData = { retries: number };

const s = setup({
  data: dataType<OrderData>(),
  events: {
    PAY: event<{ amount: number }>(),
    SWITCH_TO_CASH: event(),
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
    s
      .on('PAY')
      .from('idle')
      .to('paying')
      .guard((ctx) => ctx.event.payload.amount > 0),
    s.on('SWITCH_TO_CASH').from('card').to('cash'),
    s.on('CANCEL').from('paying').to('done'),
  ],
});

const machine = createMachine(orderDef, { data: { retries: 0 } });
machine.start();

machine.sendEvent({ type: 'PAY', payload: { amount: 99 } });
console.log(machine.state);
// [ 'paying', 'card' ]
console.log(machine.data);
// { retries: 1 }

machine.sendEvent({ type: 'CANCEL' });
console.log(machine.state);
// [ 'done' ]
console.log(machine.status);
// completed
```

## Machine API

- `setup({ data, events })` binds the data type and event table, and returns `defineMachine` and transition combinators (`on`, `always`, `from`, `timer`, `timerOnce`).
- `defineMachine(config)` validates and freezes a definition. Configuration supports `id`, `initial`, `autoStartup`, `transitionConflictPolicy` (`'CHILD'` or `'PARENT'`), `states`, and `transitions`.
- `createMachine(definition, options)` creates an instance. Options include `data`, `snapshot`, `machineId`, `scheduler`, `listeners`, and `interceptors`.
- `machine.sendEvent(event)` returns a `SendResult` with status `accepted`, `deferred`, `denied`, `error`, `queued`, or `notRunning`.
- Inspect the machine with `status`, `state`, `data`, `matches(state)`, and `snapshot()`; restore with `createMachine(definition, { snapshot })`.
- Subscribe to lifecycle and transition callbacks with `machine.subscribe(listener)`, which returns an unsubscribe function.

## Compatibility

- Runtime: ESM-only build with no runtime dependencies and no Node-specific APIs; uses standard ES2022 features such as `Error.cause` and `Object.is`.
- TypeScript: declarations require TypeScript 5.4 or newer (they use `NoInfer` and `const` type parameters).
- Development: Node.js 24.19 or newer, below 27 (see `devEngines` in `package.json`), and pnpm.

## Development

```bash
pnpm install
pnpm test                                      # typecheck src and run tests
pnpm exec tsc --noEmit -p tests/tsconfig.json  # typecheck tests and type contracts
pnpm exec playwright install chromium          # first time only: install the browser binary
pnpm test:browser                              # run tests in Chromium via Playwright
pnpm build                                     # build ESM bundle and declarations
pnpm check                                     # lint and format with Biome
```

## License

[MIT](LICENSE)
