import test from "node:test";
import assert from "node:assert/strict";
import { ChatEventTransform } from "../src/grok-service-tier-compat.mjs";
import { mistralChatBody } from "../src/mistral-chat-content.mjs";

test("Mistral keeps reasoning separate across fragmented UTF-8 events", async () => {
  const stream = new ChatEventTransform(mistralChatBody);
  const delta = {content:[{type:"thinking",thinking:[{text:"reason"}]}, {type:"text",text:"你好"}]};
  const input = Buffer.from("data: " + JSON.stringify({choices:[{delta}]}) + "\n\ndata: [DONE]\n\n");
  for (const byte of input) stream.write(Buffer.from([byte]));
  stream.end();
  let result = "";
  for await (const chunk of stream) result += chunk.toString();
  assert.deepEqual(JSON.parse(result.split("\n")[0].slice(6)).choices[0].delta,
    {content:"你好",reasoning_content:"reason"});
  assert.ok(result.endsWith("data: [DONE]\n\n"));
});

test("malformed input, unknown blocks and ordinary strings pass unchanged", () => {
  for (const value of ["{", '{"choices":[{"delta":{"content":[{"type":"unknown"}]}}]}',
    '{"choices":[{"delta":{"content":"OK"}}]}']) {
    const body = Buffer.from(value);
    assert.equal(mistralChatBody(body).body, body);
  }
});
