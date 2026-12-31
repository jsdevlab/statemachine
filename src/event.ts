export const EVENT_TOKEN_BRAND: unique symbol = Symbol(
  'statemachine.event-token',
);

/** Phantom type carrier for an event declared in an event table. */
export interface EventToken<P = undefined> {
  readonly __payload?: P;
}

/** Declares an event payload type in an event table. */
export function event<P = undefined>(): EventToken<P> {
  const token: Record<PropertyKey, unknown> = {};
  Object.defineProperty(token, EVENT_TOKEN_BRAND, { value: true });
  return Object.freeze(token) as EventToken<P>;
}

export type EventMap = Record<string, EventToken<any>>;
export type EventNameOf<E extends EventMap> = keyof E & string;
export type PayloadOf<E extends EventMap, K extends EventNameOf<E>> =
  E[K] extends EventToken<infer P> ? P : never;

export type EventFor<E extends EventMap, K extends EventNameOf<E>> = [
  PayloadOf<E, K>,
] extends [undefined]
  ? { readonly type: K }
  : { readonly type: K; readonly payload: PayloadOf<E, K> };

export type EventUnion<E extends EventMap> = {
  [K in EventNameOf<E>]: EventFor<E, K>;
}[EventNameOf<E>];

/** Phantom type carrier for the machine data type. */
export interface DataToken<D extends object> {
  readonly __data?: D;
}

/** Declares the machine data type in a setup spec. */
export function dataType<D extends object>(): DataToken<D> {
  return Object.freeze({}) as DataToken<D>;
}
