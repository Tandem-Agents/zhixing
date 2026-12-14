const DEVICE_EXECUTOR_PREFIX = "executor:";

/** A paired device signs with its device key. A standalone signer names the executor directly. */
export function executorIdForDevice(deviceId: string): string {
  return DEVICE_EXECUTOR_PREFIX + deviceId;
}

export function assertExecutorSigner(executorId: string, keyId: string): void {
  const expected = executorId.startsWith(DEVICE_EXECUTOR_PREFIX) ? executorIdForDevice(keyId) : keyId;
  if (executorId !== expected) throw new TypeError("Interaction settlement stream proof signer is not its executor");
}
