import type { ContextStage, TransitionInfo } from './types';

export type ErrorCode =
  | 'MODEL_INVALID'
  | 'RESTORE_INVALID'
  | 'GUARD_ERROR'
  | 'ACTION_ERROR'
  | 'TRIGGERLESS_LOOP'
  | 'LISTENER_ERROR'
  | 'INTERCEPTOR_ERROR';

export type ExecutionErrorCode = Extract<
  ErrorCode,
  | 'GUARD_ERROR'
  | 'ACTION_ERROR'
  | 'TRIGGERLESS_LOOP'
  | 'LISTENER_ERROR'
  | 'INTERCEPTOR_ERROR'
>;

export interface ModelDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly state?: string;
  readonly transition?: number;
}

export class StateMachineError extends Error {
  readonly code: ErrorCode;

  constructor(message: string, code: ErrorCode, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

export class ModelError extends StateMachineError {
  declare readonly code: 'MODEL_INVALID';
  readonly diagnostics: readonly ModelDiagnostic[];

  constructor(diagnostics: readonly ModelDiagnostic[]) {
    super(formatModelMessage(diagnostics), 'MODEL_INVALID');
    this.diagnostics = diagnostics;
  }
}

export class RestoreError extends StateMachineError {
  declare readonly code: 'RESTORE_INVALID';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, 'RESTORE_INVALID', options);
  }
}

export interface ExecutionErrorOptions {
  readonly code: ExecutionErrorCode;
  readonly message: string;
  readonly cause?: unknown;
  readonly event?: unknown;
  readonly state?: string;
  readonly transition?: TransitionInfo;
  readonly stage?: ContextStage;
  readonly failedStage?: ContextStage;
  readonly secondaryError?: unknown;
}

export class ExecutionError extends StateMachineError {
  declare readonly code: ExecutionErrorCode;
  declare readonly cause: unknown;
  readonly event?: unknown;
  readonly state?: string;
  readonly transition?: TransitionInfo;
  readonly stage?: ContextStage;
  readonly failedStage?: ContextStage;
  readonly secondaryError?: unknown;

  constructor(options: ExecutionErrorOptions) {
    super(options.message, options.code, { cause: options.cause });
    this.code = options.code;
    this.event = options.event;
    this.state = options.state;
    this.transition = options.transition;
    this.stage = options.stage;
    this.failedStage = options.failedStage;
    this.secondaryError = options.secondaryError;
  }
}

function formatModelMessage(diagnostics: readonly ModelDiagnostic[]): string {
  const head = diagnostics.slice(0, 5).map((d) => d.message);
  const more =
    diagnostics.length > 5 ? ` (+${diagnostics.length - 5} more)` : '';
  return `Invalid state machine model: ${head.join('; ')}${more}`;
}
