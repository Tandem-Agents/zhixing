import { AsyncLocalStorage } from 'node:async_hooks';
import ts from 'typescript';
import { ConfigurationEditPendingError } from '@zhixing-ai/providers/configuration';
import { RpcClientError } from '@zhixing-ai/server/client';
import { isCommittedLifecyclePendingRpcData, terminalStorageFullMessage } from '../failure.js';

// 所有抽取 TerminalApplication.#background 的用例共用生产错误类型与判定函数。
export function backgroundFixture(source: string, ports: Record<string, unknown>) {
  const bindings = {
    AsyncLocalStorage, ConfigurationEditPendingError, RpcClientError,
    isCommittedLifecyclePendingRpcData, terminalStorageFullMessage,
    terminalEnvironment: () => undefined,
    ...ports,
  };
  const body = ts.transpile(source, { target: ts.ScriptTarget.ES2022 });
  return new Function(...Object.keys(bindings), body)(...Object.values(bindings));
}
