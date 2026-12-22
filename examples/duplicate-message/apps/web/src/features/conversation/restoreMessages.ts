export type Message = { seq: number; author: 'user' | 'assistant'; text: string };

/** 끊긴 동안 마지막 메시지의 내용이 바뀌었을 수 있어 저장된 마지막 순번부터 다시 받는다. */
export function fetchFromLast(cached: Message[], server: Message[]): Message[] {
  const last = cached.at(-1)?.seq ?? 0;
  return server.filter((m) => m.seq >= last);
}

/**
 * 작업창을 다시 열 때 저장해 둔 메시지와 서버에서 받은 메시지를 합친다.
 */
export function restoreMessages(cached: Message[], fetched: Message[]): Message[] {
  const merged = [...cached, ...fetched];
  return merged.sort((a, b) => a.seq - b.seq);
}
