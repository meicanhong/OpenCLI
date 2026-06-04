import type { Result } from './protocol';

export const CLOUD_CONFIG_KEY = 'opencli_cloud_config_v1';
export const CLOUD_OUTBOX_KEY = 'opencli_cloud_outbox_v1';
export const CLOUD_COMPLETED_TASKS_KEY = 'opencli_cloud_completed_tasks_v1';

const COMPLETED_TASK_LIMIT = 200;

export type CloudConfig = {
  cloudUrl: string;
  wsUrl: string;
  deviceId: string;
  deviceToken: string;
  deviceName?: string;
  userLabel?: string;
};

export type CloudOutboxEntry = {
  taskId: string;
  traceId?: string;
  payload: CloudResultMessage;
  createdAt: number;
  attempts: number;
};

export type CompletedTaskRecord = {
  taskId: string;
  completedAt: number;
  payload?: CloudResultMessage;
};

export type CloudResultMessage = {
  type: 'result';
  task_id: string;
  trace_id?: string;
  ok: boolean;
  result?: Result;
  error_code?: string;
  error?: string;
  finished_at: number;
};

async function getLocal<T>(key: string, fallback: T): Promise<T> {
  const local = chrome.storage?.local;
  if (!local) return fallback;
  const raw = await local.get(key) as Record<string, unknown>;
  return (raw[key] as T | undefined) ?? fallback;
}

export async function loadCloudConfig(): Promise<CloudConfig | null> {
  return getLocal<CloudConfig | null>(CLOUD_CONFIG_KEY, null);
}

export async function saveCloudConfig(config: CloudConfig): Promise<void> {
  await chrome.storage.local.set({ [CLOUD_CONFIG_KEY]: config });
}

export async function clearCloudConfig(): Promise<void> {
  await chrome.storage.local.remove?.(CLOUD_CONFIG_KEY);
  if (!chrome.storage.local.remove) await chrome.storage.local.set({ [CLOUD_CONFIG_KEY]: null });
}

export async function loadOutbox(): Promise<CloudOutboxEntry[]> {
  return getLocal<CloudOutboxEntry[]>(CLOUD_OUTBOX_KEY, []);
}

export async function upsertOutboxEntry(entry: CloudOutboxEntry): Promise<void> {
  const entries = await loadOutbox();
  const next = entries.filter((item) => item.taskId !== entry.taskId);
  next.push(entry);
  await chrome.storage.local.set({ [CLOUD_OUTBOX_KEY]: next });
}

export async function removeOutboxEntry(taskId: string): Promise<void> {
  const entries = await loadOutbox();
  await chrome.storage.local.set({
    [CLOUD_OUTBOX_KEY]: entries.filter((item) => item.taskId !== taskId),
  });
}

export async function markTaskCompleted(taskId: string, payload?: CloudResultMessage): Promise<void> {
  const completed = await getCompletedTasks();
  const next = completed.filter((item) => item.taskId !== taskId);
  next.unshift({ taskId, completedAt: Date.now(), payload });
  await chrome.storage.local.set({
    [CLOUD_COMPLETED_TASKS_KEY]: next.slice(0, COMPLETED_TASK_LIMIT),
  });
}

export async function getCompletedTask(taskId: string): Promise<CompletedTaskRecord | null> {
  return (await getCompletedTasks()).find((item) => item.taskId === taskId) ?? null;
}

async function getCompletedTasks(): Promise<CompletedTaskRecord[]> {
  return getLocal<CompletedTaskRecord[]>(CLOUD_COMPLETED_TASKS_KEY, []);
}
