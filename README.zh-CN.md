# @jsdevlab/statemachine

一个类型安全、同步执行的 TypeScript 状态机，用于通过带类型的事件、guard 与快照建模应用工作流。

[English](README.md) | [简体中文](README.zh-CN.md)

英文版为权威版本，中文翻译保持同步。

## 特性

- 支持平面、层级与正交区域状态，以及 history、choice/junction、fork/join 与 entry/exit point
- 声明带类型的事件与扩展状态；guard 与 action 中获得收窄的事件载荷与类型化数据
- 同步执行转移，支持 guard、entry/exit/stateDo action、error action、延迟事件、定时器与 triggerless 转移
- 出错时原子回滚；定义阶段校验不可达状态与错误配置
- 通过 listener 与 interceptor 观察运行，通过快照保存进度且恢复时不重放 action
- 零运行时依赖，仅提供 ESM 包

## 安装

该包尚未发布到 npm。要从本仓库使用：

```bash
pnpm install
pnpm build
```

构建产物为 `dist/index.js` 与 `dist/index.d.ts`。运行 `pnpm pack` 可生成可安装的 tarball。

## 快速开始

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

## 机器 API

- `setup({ data, events })` 绑定数据类型与事件表，返回 `defineMachine` 与转移组合子（`on`、`always`、`from`、`timer`、`timerOnce`）。
- `defineMachine(config)` 校验并冻结定义。配置支持 `id`、`initial`、`autoStartup`、`transitionConflictPolicy`（`'CHILD'` 或 `'PARENT'`）、`states` 与 `transitions`。
- `createMachine(definition, options)` 创建实例。选项包括 `data`、`snapshot`、`machineId`、`scheduler`、`listeners` 与 `interceptors`。
- `machine.sendEvent(event)` 返回 `SendResult`，状态为 `accepted`、`deferred`、`denied`、`error`、`queued` 或 `notRunning`。
- 通过 `status`、`state`、`data`、`matches(state)` 与 `snapshot()` 查询状态；通过 `createMachine(definition, { snapshot })` 恢复。
- 通过 `machine.subscribe(listener)` 订阅生命周期与转移回调，返回取消订阅函数。

## 兼容性

- 运行时：仅 ESM 构建，无运行时依赖，不含 Node 专属 API；使用标准 ES2022 特性（如 `Error.cause`、`Object.is`）。
- TypeScript：类型声明需要 TypeScript 5.4 或更高版本（使用了 `NoInfer` 与 `const` 类型参数）。
- 开发环境：Node.js 24.19 及以上、低于 27（见 `package.json` 的 `devEngines`），以及 pnpm。

## 开发

```bash
pnpm install
pnpm test                                      # src 类型检查 + 运行测试
pnpm exec tsc --noEmit -p tests/tsconfig.json  # tests 与类型契约检查
pnpm exec playwright install chromium          # 仅首次：安装浏览器二进制
pnpm test:browser                              # 使用 Playwright 在 Chromium 中运行测试
pnpm build                                     # 构建 ESM 产物与类型声明
pnpm check                                     # 使用 Biome 检查并格式化
```

## 许可证

[MIT](LICENSE)
