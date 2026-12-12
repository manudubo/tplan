// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { SseOverflowError, SseParser } from '../src/modules/ai/sse';

function feedAll(chunks: string[]): string[] {
  const p = new SseParser();
  const out: string[] = [];
  for (const c of chunks) for (const e of p.push(c)) out.push(e.data);
  for (const e of p.finish()) out.push(e.data);
  return out;
}

describe('SseParser', () => {
  it('parses simple events', () => {
    expect(feedAll(['data: a\n\ndata: b\n\n'])).toEqual(['a', 'b']);
  });

  it('gives the same events however the stream is cut', () => {
    const text = 'data: {"a":1}\r\n\r\n: keep-alive\n\ndata: {"b":2}\n\n';
    const whole = feedAll([text]);
    expect(whole).toEqual(['{"a":1}', '{"b":2}']);
    for (let i = 1; i < text.length; i++) expect(feedAll([text.slice(0, i), text.slice(i)])).toEqual(whole);
    expect(feedAll(Array.from(text))).toEqual(whole);
  });

  it('joins multi-line data with a newline, drops one leading space, ignores unknown fields', () => {
    expect(feedAll(['id: 7\nretry: 5\nevent: x\ndata: one\ndata:  two\ndata\n\n'])).toEqual(['one\n two\n']);
  });

  it('ignores comments and a BOM; blank lines alone make no event', () => {
    expect(feedAll(['﻿: OPENROUTER PROCESSING\n\n\n\ndata: ok\n\n'])).toEqual(['ok']);
  });

  it('delivers an unterminated last event at the end of the stream', () => {
    expect(feedAll(['data: tail'])).toEqual(['tail']);
    expect(feedAll(['data: tail\r'])).toEqual(['tail']);
  });

  it('treats a lone CR as a line end', () => {
    expect(feedAll(['data: a\r\rdata: b\r\r'])).toEqual(['a', 'b']);
  });

  it('refuses a line that never ends', () => {
    const p = new SseParser(100);
    expect(() => p.push('data: ' + 'x'.repeat(200))).toThrow(SseOverflowError);
  });
});
