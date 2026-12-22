import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fetchFromLast, restoreMessages, type Message } from './restoreMessages.ts';

const message = (seq: number, text = `메시지 ${seq}`): Message => ({
  seq,
  author: seq % 2 ? 'user' : 'assistant',
  text,
});
const seqs = (messages: Message[]) => messages.map((m) => m.seq);

describe('reopen', () => {
  test('다시 열어도 마지막 메시지를 한 번만 보여 준다', () => {
    const server = [message(1), message(2)];
    const cached = [message(1), message(2)];
    const restored = restoreMessages(cached, fetchFromLast(cached, server));
    assert.equal(restored.length, 2);
  });

  test('저장된 메시지가 없으면 처음부터 받는다', () => {
    assert.deepEqual(seqs(fetchFromLast([], [message(1), message(2)])), [1, 2]);
  });

  test('저장된 마지막 순번부터 받는다', () => {
    const server = [message(1), message(2), message(3)];
    assert.deepEqual(seqs(fetchFromLast([message(1), message(2)], server)), [2, 3]);
  });

  test('서버에 메시지가 없으면 받을 것도 없다', () => {
    assert.deepEqual(fetchFromLast([message(1)], []), []);
  });

  test('받아 올 때 서버 목록을 바꾸지 않는다', () => {
    const server = [message(1), message(2)];
    fetchFromLast([message(2)], server);
    assert.deepEqual(seqs(server), [1, 2]);
  });

  test('저장된 메시지만 있으면 그대로 보여 준다', () => {
    assert.deepEqual(restoreMessages([message(1), message(2)], []), [message(1), message(2)]);
  });

  test('받은 메시지만 있으면 그대로 보여 준다', () => {
    assert.deepEqual(restoreMessages([], [message(1), message(2)]), [message(1), message(2)]);
  });

  test('양쪽이 비어 있으면 빈 목록이다', () => {
    assert.deepEqual(restoreMessages([], []), []);
  });

  test('새로 받은 메시지를 저장된 메시지 뒤에 붙인다', () => {
    assert.deepEqual(seqs(restoreMessages([message(1)], [message(2), message(3)])), [1, 2, 3]);
  });

  test('받은 순서가 섞여도 순번대로 보여 준다', () => {
    assert.deepEqual(seqs(restoreMessages([message(2)], [message(4), message(1), message(3)])), [1, 2, 3, 4]);
  });

  test('보낸 사람과 본문을 바꾸지 않는다', () => {
    const [only] = restoreMessages([], [message(1, '안녕하세요')]);
    assert.deepEqual(only, { seq: 1, author: 'user', text: '안녕하세요' });
  });

  test('합칠 때 저장된 목록을 바꾸지 않는다', () => {
    const cached = [message(1)];
    restoreMessages(cached, [message(2)]);
    assert.deepEqual(seqs(cached), [1]);
  });
});
