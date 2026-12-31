# @jsdevlab/statemachine

参考 Spring Statemachine 实现的类型安全、同步的 TypeScript 状态机。

- 零运行时依赖、ESM，浏览器与 Node.js 通用
- 平面/层级/正交区域状态；浅/深 history、choice/junction、fork/join、entry/exit point
- 判别联合事件载荷、强类型扩展状态与 `StateContext`
- guard、transition/entry/exit/stateDo action 与 errorAction、延迟事件、定时器、triggerless 转移
- 原子失败回滚、listener、interceptor、构建期模型校验、快照/恢复

## 快速开始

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
// result.status === 'accepted'，machine.state 为 ['paying', 'card']
```

## 开发命令

```bash
pnpm install
pnpm test                                      # src 类型检查 + rstest
pnpm exec tsc --noEmit -p tests/tsconfig.json  # tests 及类型契约检查
pnpm build                                     # 构建 ESM 与类型声明
pnpm check                                     # Biome 检查/格式化
```
